import { WebSocketServer, WebSocket } from "ws";
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  BLANK_FILE_KEY,
  EDITOR_TYPES,
  isBlankFileKey,
  isReservedRelayKey,
  isWindowKey,
  NO_STORED_JOB_CODE,
  publicToolName,
  RUN_SCRIPT_FONTS,
  withFile,
} from "./types.js";
import { ActivityLog } from "./activity.js";
import { isReadRequest } from "./reads.js";
import { withOlderPluginAdvice } from "./older-plugin.js";
import type { CallOrigin, FinishHow } from "./activity.js";
import {
  ABSOLUTE_CEILING_MS,
  HARD_CEILING_MS,
  STALL_MS,
  WAIT_LIMIT_MS as FULL_WAIT_MS,
  JOB_TRACKED_TOOLS,
  JobStore,
  resolveWaitLimit,
  canonicalParamsHash,
  RELAY_PARAMS_HASH,
  jobPreview,
  RETENTION_MS,
  jobKeys,
  routeKey,
  RESULT_DROPPED_MESSAGE,
} from "./jobs.js";
import type { FileJobsStatus, JobRecord } from "./jobs.js";
import type {
  BridgeRequest,
  BridgeResponse,
  ConnectedFile,
  EditorType,
  ListedFile,
  MatchedBy,
  SendOptions,
} from "./types.js";
import { classifyError } from "./history.js";
import { socketRefusal } from "./versions.js";
import type { ErrorKind } from "./history.js";

/** What the activity log and call history call a request, and whether they hear of it at all. */
interface LogAs {
  label: string;
  /** `false` for the relay's own housekeeping (the ceiling's cancel_job). */
  record?: boolean;
  /** See `SendOptions.historyAs`. */
  historyAs?: string | false;
}

/** A repeated requestKey's answer from its job, or the refusal of a key used for another call. */
interface KeyedAnswer {
  job: JobRecord;
  answer: BridgeResponse;
  /** The answer carries the job's stored outcome. */
  delivers: boolean;
  /** The same call again, so a second run was prevented. */
  duplicate: boolean;
}

/**
 * Tag an error the relay made itself with its kind for the call history. A plugin's answer is
 * never tagged: it counts as the plugin's, whatever its text says.
 */
function relayError<E extends Error>(err: E, kind: ErrorKind): E {
  return Object.assign(err, { errorKind: kind });
}

/**
 * The kind of an error the relay threw or rejected with: its tag, else (for an untagged error
 * from the relay's own code, never a plugin's text) the kind its words name.
 */
function relayKind(err: Error): ErrorKind {
  const tag = (err as Error & { errorKind?: unknown }).errorKind;
  return typeof tag === "string" ? (tag as ErrorKind) : classifyError(err.message);
}

/** How long a request may wait for the plugin before the relay stops waiting. */
export const REQUEST_TIMEOUT_MS = 180_000;

/**
 * The error for a request the relay stopped waiting on. The plugin is not told, so the work may
 * still finish: say so, to keep agents from re-running a script and duplicating its output.
 */
export function timeoutMessage(requestType: string, requestId: string): string {
  const id =
    requestType === "run_script" || requestType === RUN_SCRIPT_FONTS
      ? ` Request id: ${requestId}.`
      : "";
  const waited =
    "Request timed out (3 minutes). It may have waited in the plugin's queue behind a running " +
    "job (get_job lists them), or Figma may still be running it, and its edits may continue " +
    "to appear. Do not re-run the same call blindly: ";
  // A quick edit has no job to ask about.
  if (!isReadRequest(requestType) && !JOB_TRACKED_TOOLS.has(requestType)) {
    return `${waited}${CHECK_QUICK_EDIT}`;
  }
  return `${waited}inspect the result first (the ids you planned to create, or the page) before retrying.${id}`;
}

/**
 * What to do about a quick edit whose answer is lost. The edit is ended first: a read can run
 * before it finishes, and an older plugin has no queue to wait in. A copy of the file can take
 * the key meanwhile, and there the edit would only look missing.
 */
const CHECK_QUICK_EDIT =
  "make sure it has ended (closing or relaunching the plugin in the window it went to ends it), and that the file open now is that document, not a copy of it (ask the user if unsure). Then look for the edit there, and retry only if it is missing.";

interface PendingRequest {
  resolve: (resp: BridgeResponse) => void;
  /** `state` is how a tracked job ends; it defaults to failed before an answer, lost after. */
  reject: (err: Error, state?: "failed" | "lost") => void;
  timeout: ReturnType<typeof setTimeout>;
  /** A tracked call's hard-ceiling timer; it outlives the wait limit. */
  ceiling?: ReturnType<typeof setTimeout>;
  /** A tracked call's way to move its ceiling check to `ms` from now. */
  rescheduleCeiling?: (ms: number) => void;
  /** Runs a tracked call's ceiling check now, for one already due whose timer has yet to fire. */
  checkCeiling?: () => void;
  ws: WebSocket;
  /** The file the request went to: a lost job's answer must come from the same file. */
  fileKey: string;
  /** The plugin run it went to; a hello from another run (a relaunch) ends a lost job. */
  session?: string;
  /** The request type sent, so a refusal can be matched to it. */
  type: string;
  /** A tracked job's 60-minute cap: its dispatch time plus ABSOLUTE_CEILING_MS. */
  capAt?: number;
}

/**
 * Whether a cancel nobody waits on left: `sent` once written to the socket, `no` when it never
 * was, `unsure` when the socket had it but nothing says it went out.
 */
type CancelDelivery = "sent" | "unsure" | "no";

/**
 * How far an untracked request got, kept up to date as it goes: `unsent` (or its write failed),
 * `handed` to the socket (it may still go out), or `written`. Only the plugin's answer says it
 * arrived.
 */
interface SendWatch {
  stage: "unsent" | "handed" | "written";
  onWritten?: () => void;
  /** Called with the plugin's answer if it comes after the caller was told it had not. */
  onLate?: (resp: BridgeResponse) => void;
}

/** What a job whose kept request expired still needs: who may be asked to stop it, and when. */
interface ExpiredLost {
  fileKey: string;
  session?: string;
  /** The request type sent: only an answer of this type (from this run) is its answer. */
  type: string;
  capAt: number;
  /**
   * Before the cap, set once its run reported it: the cap's check, pinned to that run. After
   * the cap (`capped`), the end of the time its record is kept for a cancel retry.
   */
  timer?: ReturnType<typeof setTimeout>;
  /** The cap passed and the job ended: only the cancel is left, retried on each new socket. */
  capped?: boolean;
  /**
   * The socket its cancel last went to, and whether it left: one cancel per socket, and one that
   * could not be sent is forgotten.
   */
  cancel?: { ws: WebSocket; sent: Promise<CancelDelivery> };
  /** The run's latest word on its place in line, for the cap's reason. */
  queuePosition?: number;
  /** The run reported work: it had started. */
  worked?: boolean;
}

/** Expired lost jobs remembered for a cancel after their cap, at most (the oldest go first). */
const MAX_EXPIRED_LOST = 500;

/**
 * How long past its cap an expired job's record stays, so a run that was unreachable at the cap
 * is still asked to stop when it reconnects.
 */
const EXPIRED_CANCEL_RETRY_MS = 60 * 60_000;

/** A tracked job's request kept after its socket closed, so a late answer can still settle it. */
interface LostPending {
  pending: PendingRequest;
  timer: ReturnType<typeof setTimeout>;
  /** When its recovery window ends: the timer may run later than this. */
  until: number;
}

interface ConnectionEntry {
  ws: WebSocket;
  fileKey: string;
  fileName: string;
  editorType?: EditorType;
  pluginVersion?: string;
  build?: string;
  isAlive: boolean;
  /**
   * Per-plugin-run id; tells a reconnect from a second copy of the file. A plugin before 0.13.0
   * sends none, and gets a token the leader made for this connection (`legacySession`).
   */
  session?: string;
  /** The session is a leader-made token: the plugin sent none, so it is replaced as before. */
  legacySession?: boolean;
  /** The panel's number for this connection attempt; it only goes up within a session. */
  attempt?: number;
  /** False when the key lasts only this plugin run. Absent on older plugins. */
  durable?: boolean;
  keyReason?: "duplicate" | "readonly";
  /** From the plugin's relay-file-state frame; absent until one arrives (older plugins never send it). */
  hasNotes?: boolean;
  /** Dialled with `relayStatus=1`: the plugin understands `relay-status` frames. */
  wantsStatus: boolean;
  connectedAt: number;
  /**
   * Its key's FIRST connection's place in the bridge's event order (see `Bridge.firstSeen`),
   * kept across reconnects of the same key.
   */
  connectSeq: number;
  lastCallAt?: number;
}

const MAX_LABEL_LENGTH = 64;

const LABEL_PATTERN = new RegExp(String.raw`^[\w.:+-]{1,${MAX_LABEL_LENGTH}}$`);

/** A version or build label from the socket URL: untrusted, so anything but a plain token is dropped. */
function cleanLabel(value: string | undefined): string | undefined {
  return value !== undefined && LABEL_PATTERN.test(value) ? value : undefined;
}

/**
 * What to do with a plugin dialling a key, decided once, on arrival:
 * - `accept`: nothing holds the key.
 * - `replace`: a reconnect of the same session, or the key's socket is no longer open (the file
 *   was closed, so this is its relaunch).
 * - `rekey`: another session holds the key on an open socket. Two plugin runs are live at once,
 *   so the newcomer is a second copy or window and must take a key of its own. It is never left
 *   waiting to see whether the holder goes: whatever the holder does next, a copy that was open
 *   beside it must not inherit its key. Figma closes a file's old plugin run before it starts
 *   the new one, so a relaunch finds the key free.
 * - `obsolete`: an older attempt of the session, reaching the relay after the one that replaced
 *   it. The panel has already given it up.
 *
 * The heartbeat's `isAlive` flag is not consulted: it is false between a ping and its pong, and
 * a newcomer arriving then must not evict a live original. An old socket that died without a
 * close therefore keeps the key until the heartbeat drops it; a relaunch in that time is
 * re-keyed, which is safe, and the next one gets the key back.
 */
export function connectionDecision(
  existing: { session: string; open: boolean; attempt?: number } | undefined,
  session: string,
  attempt?: number
): "accept" | "replace" | "rekey" | "obsolete" {
  if (!existing) return "accept";
  if (existing.session === session) {
    const older =
      attempt !== undefined && existing.attempt !== undefined && attempt < existing.attempt;
    return older ? "obsolete" : "replace";
  }
  return existing.open ? "rekey" : "replace";
}

/**
 * How many re-keyed plugin runs the bridge remembers (`Bridge.rekeyedRuns`). A run that missed
 * its re-key dials again within seconds, so the cap only bounds the memory.
 */
export const MAX_REKEYED_RUNS = 1024;

/**
 * The read whose routing rules a job lookup by file follows (get_job, by requestKey or listing):
 * a record is only read, so a stale key or a file's name is forgiven as for any read.
 */
const JOB_LOOKUP_AS = "get_node";

/** How long a lost job's pending entry stays findable: the panel's buffer holds answers as long. */
export const LOST_PENDING_RETENTION_MS = 300_000;

/** A panel's connection attempt number from the socket URL; anything but digits is dropped. */
function attemptNumber(value: string | undefined): number | undefined {
  return value !== undefined && /^[0-9]{1,15}$/.test(value) ? Number(value) : undefined;
}

/** What a plugin connected with, beyond its key, name and editor. */
type ConnectionVersions = {
  pluginVersion?: string;
  build?: string;
  session?: string;
  attempt?: number;
  durable?: boolean;
  keyReason?: "duplicate" | "readonly";
  /** The panel understands `relay-settled`: tell it when a tracked job's answer arrived. */
  settledAcks?: boolean;
};

/** How many disconnected files the bridge remembers, and for how long. */
export const MAX_DEPARTED = 64;
export const DEPARTED_TTL_MS = 60 * 60 * 1000;
/** How many file keys' first-connection places the bridge keeps (`Bridge.firstSeen`). */
export const MAX_FIRST_SEEN = 1024;

/**
 * Files that disconnected recently, by key, with their names. A tool that makes several
 * requests (a tree, then its assets, then a screenshot) must not have its later requests
 * answered by another file after the first one closes; this is how the bridge tells such a
 * key from one it has never seen.
 */
export interface DepartedFile {
  fileName: string;
  /** When its connection was opened. */
  connectedAt: number;
  /** When it disconnected. */
  at: number;
  /** As the plugin reported it; absent on older plugins. */
  durable?: boolean;
  keyReason?: ConnectedFile["keyReason"];
  /** Its editor, when the plugin said; a relaunch must be in the same one. */
  editorType?: EditorType;
  /**
   * Its departure's place in the bridge's event order. Only a connection made after it can be
   * the file relaunched: one that opened while this file was still open is a second file.
   */
  departSeq?: number;
}

/** How the file connected, as the plugin reported it: its key's make and its editor. */
export interface KeyIdentity {
  durable?: boolean;
  keyReason?: ConnectedFile["keyReason"];
  editorType?: EditorType;
}

export class DepartedFiles {
  private files = new Map<string, DepartedFile>();

  constructor(private now: () => number = Date.now) {}

  remember(
    fileKey: string,
    fileName: string,
    connectedAt = 0,
    identity: KeyIdentity = {},
    departSeq?: number
  ): void {
    this.files.delete(fileKey);
    this.files.set(fileKey, {
      fileName,
      connectedAt,
      at: this.now(),
      ...(departSeq === undefined ? {} : { departSeq }),
      ...(identity.durable === undefined ? {} : { durable: identity.durable }),
      ...(identity.keyReason ? { keyReason: identity.keyReason } : {}),
      ...(identity.editorType ? { editorType: identity.editorType } : {}),
    });
    // A Map iterates in insertion order, so the first key is the oldest.
    while (this.files.size > MAX_DEPARTED) {
      this.files.delete(this.files.keys().next().value!);
    }
  }

  forget(fileKey: string): void {
    this.files.delete(fileKey);
  }

  /** The keys still remembered as departed (within the hour), oldest first. */
  keys(): string[] {
    return [...this.files.keys()].filter((key) => this.get(key) !== undefined);
  }

  get(fileKey: string): DepartedFile | undefined {
    const file = this.files.get(fileKey);
    if (file && this.now() - file.at > DEPARTED_TTL_MS) {
      this.files.delete(fileKey);
      return undefined;
    }
    return file;
  }

  get size(): number {
    return this.files.size;
  }
}

/**
 * The connected files that may answer for a disconnected file's key: the same document, back
 * under another key.
 * - A durable key, or a `<key>-w…` session key, is answered only by that exact key reconnecting
 *   (an exact match, so it never reaches here): nothing else qualifies. The `-w` suffix is given
 *   to any second plugin session holding the same stored id, which may be a second window of the
 *   document or a copy of it, so `<key>` and `<key>-w…` never stand in for each other.
 * - Any other key (an `unsaved-…` key, a view-only file's session key, or an older plugin that
 *   reports neither) may be answered by a same-named file in the same editor that connected
 *   after it disconnected. A same-named file that was already open before then (two "Untitled"
 *   files), or one in another editor, is a different file. "After" is the bridge's event order:
 *   the key's first connection (`connectSeq`, kept across its reconnects) against the
 *   departure (`departSeq`), so neither a clock tie nor a reconnect of an older file passes.
 *   The bridge sends such a candidate reads only, and declines it when evictions from its
 *   first-connection cache leave the order uncertain.
 */
export function relaunchCandidates<
  T extends {
    fileKey: string;
    fileName: string;
    connectedAt: number;
    editorType?: EditorType;
    connectSeq?: number;
  },
>(departedKey: string, departed: DepartedFile, connected: T[]): T[] {
  // A window key is exact-only by its shape too, even when its connection reported no make.
  const keyed =
    departed.durable === true || departed.keyReason === "duplicate" || isWindowKey(departedKey);
  if (keyed) return [];
  const connectedSince = (file: T): boolean =>
    file.connectSeq !== undefined && departed.departSeq !== undefined
      ? file.connectSeq > departed.departSeq
      : file.connectedAt > departed.at;
  return connected.filter(
    (file) =>
      file.fileName === departed.fileName &&
      file.editorType === departed.editorType &&
      connectedSince(file)
  );
}

/** Tools the leader's bridge answers itself, without a plugin round trip. */
export const LOCAL_TOOLS: ReadonlySet<string> = new Set(["list_files", "get_job", "cancel_job"]);

/**
 * Said of every script whose end the relay has not heard of: an inspection while it may still
 * run proves nothing, because it can go on editing afterwards. A copy of the file can take its key
 * meanwhile, and there the work would only look missing.
 */
const MAY_STILL_RUN =
  "Figma may still be running it: make sure it has ended (closing or relaunching the plugin in its window ends it, and any other job there) and that the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file before re-running.";

/** Said of a quick edit whose connection dropped before its answer. */
const EDIT_MAY_FINISH = `The edit may already be under way in Figma and may still finish. Before retrying, ${CHECK_QUICK_EDIT}`;

/** How a relay before 0.14 words a connection that dropped under a call, with no code or advice. */
const BARE_DROP = /^(Plugin disconnected: |Plugin connection error \(|Bridge closed(\n|$))/;

/** What a leader from 0.14 on adds to it: the job to ask about, or a quick edit's advice. */
const CURRENT_DROP = /\(job [\w-]+; call get_job|\. The edit may already be under way in Figma/;

/**
 * An older leader's bare disconnect error with what may still be running added, since that leader
 * doesn't say it. A current leader's own error (it names a job, or says so already), a tool's
 * (it has a code) and a read's stand as they are.
 */
export function withDropAdvice(error: string, code: string | undefined, type: string): string {
  if (code !== undefined || isReadRequest(type) || LOCAL_TOOLS.has(type)) return error;
  if (!BARE_DROP.test(error) || CURRENT_DROP.test(error)) return error;
  // It can end in a routing notice, which has its own full stop.
  return `${error}${/[.!?]$/.test(error) ? "" : "."} ${JOB_TRACKED_TOOLS.has(type) ? MAY_STILL_RUN : EDIT_MAY_FINISH}`;
}

/** What a caller does when its call went out and the relay closed before the answer came. */
export function afterRelayClosed(requestType: string): string {
  if (isReadRequest(requestType) || LOCAL_TOOLS.has(requestType)) {
    return requestType === "cancel_job"
      ? "Whether the cancel arrived is not known: check in Figma whether the script stopped."
      : "It changes nothing in the file: send it again.";
  }
  return JOB_TRACKED_TOOLS.has(requestType)
    ? `A new relay session would not know this call, so sending it again, even with the same requestKey, could run it twice. ${MAY_STILL_RUN}`
    : EDIT_MAY_FINISH;
}

/** What replaces MAY_STILL_RUN once the plugin has answered after all. */
const HAS_ENDED =
  "The script has since ended: make sure the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file before re-running.";

/** A lost job's reason once its run has answered after all, too late for its result to be kept. */
const LOST_ENDED_REASON =
  "The relay lost track of this job while it ran, and its answer came too late to be kept.";

/**
 * A job's reason as it stands now: a late answer proves the script is over. A ceiling's reason
 * keeps its account of why and drops the advice to end the run; every other reason the relay
 * gives a job it stopped following (a disconnect, another run on its key) is out of date.
 */
function reasonNow(job: JobRecord): string | undefined {
  if (job.endedAt === undefined || job.response || job.reason === undefined) return job.reason;
  if (job.reason.includes(MAY_STILL_RUN)) return job.reason.replace(MAY_STILL_RUN, HAS_ENDED);
  return job.lostTrack ? LOST_ENDED_REASON : job.reason;
}

/** A search edits nothing, so whether it still runs never matters to a retry. */
function editsNothing(job: JobRecord): boolean {
  return job.tool === "search_design_system";
}

/**
 * Whether a job's requestKey may start a new run: its record has expired, and it edits nothing or
 * the plugin said how it ended at least the retention time ago. That can be long after the relay
 * gave the job up (which is what expired the record). With no end heard, the first run may still
 * be editing, so the key is kept.
 */
function keyIsFree(job: JobRecord, now: number): boolean {
  if (job.state !== "expired") return false;
  if (editsNothing(job)) return true;
  return job.endedAt !== undefined && now - job.endedAt >= RETENTION_MS;
}

/** What to do before a different call under a key some job used: that job may still be editing. */
function beforeOtherCall(job: JobRecord): string {
  if (editsNothing(job) || job.endedAt !== undefined) return "";
  if (!FINISHED_STATES.has(job.state)) {
    return ` That job is still ${job.state === "queued" ? "queued" : "running"}: wait for it with get_job, then inspect the file.`;
  }
  return ` ${MAY_STILL_RUN}`;
}

const LOST_REASON = `unknown to this relay — it may have restarted, or another relay session took over. The script may have finished. ${MAY_STILL_RUN}`;

/**
 * A lost job's reason once another run of the plugin took its file's key. A relaunch in the same
 * window and a copy of the file in another window look the same then, so the job stays its own
 * run's to take back until its recovery window closes.
 */
export const RELAUNCHED_REASON =
  "Another run of the plugin took this file's key: the plugin restarted (then this job is no longer running), or the file was opened in another window (then its script may still be running there, and the job may still finish if that window reconnects within 5 minutes). Call get_job. Before re-running, make sure the old run has ended (close the other window or relaunch the plugin in it) and that the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file.";

/** Read once at startup: the env var can only lower the 170 s default. */
const WAIT_LIMIT_MS = resolveWaitLimit(process.env);

/** get_job's waitMs stops this far short of the wait limit, so its answer beats a client timeout. */
const GET_JOB_WAIT_MARGIN_MS = 5_000;

const LIST_LIMIT = 20;

/**
 * How long cancel_job waits for the plugin to confirm. The plugin reads the cancel only when
 * the script pauses (about 20 ms, between batches) and then calls figma, so a script busy in a
 * loop keeps it waiting.
 */
export const CANCEL_TIMEOUT_MS = 10_000;

/** The error a cancelled job's late answer carries, and the reason its record keeps. */
export const CANCELLED_MESSAGE =
  "Cancelled by request. Changes made before the cancel remain. One undo removes them only if it made any edits (a script stopped before its first one leaves nothing to undo, and an undo would take back earlier work), nothing else (another window of the file included) edited the file while it ran or since and the script never called figma.commitUndo(); otherwise inspect the file before undoing.";

/**
 * A cancelled job the plugin had released from its queue while it ran: its edits can't be told
 * from the next job's, so no single undo is known to remove them.
 */
export const CANCELLED_RELEASED_MESSAGE =
  "Cancelled by request. Changes made before the cancel remain. This job was released from the queue while it ran, so its changes can't be told apart from the next job's and no single undo is known to remove them: inspect the file before undoing or re-running.";

/** A cancelled job that ran beside an earlier one its file's queue had released. */
export const CANCELLED_OVERLAPPED_MESSAGE =
  "Cancelled by request. Changes made before the cancel remain. An earlier job the queue had released was still running beside this one, so no single undo is known to remove only this job's changes: inspect the file before undoing or re-running.";

/** What an unconfirmed cancel can still do, said whenever the relay can't tell if it arrived. */
const CANCEL_IF_RECEIVED =
  "If the plugin receives it, a job still waiting in the queue is removed before it starts, and a running script stops only if it pauses (about 20 ms) between batches and then calls figma; without such pauses it runs to the end, as does a running search, import or diagram. Call get_job: it shows cancelRequested: true once the plugin confirms.";

/** cancel_job's answer when the plugin did not confirm in time: Figma is probably still busy. */
export const CANCEL_BUSY_MESSAGE = `The cancel was sent, but Figma has not confirmed the cancel within 10 seconds (it is probably busy with the job), so whether it will stop is not known. ${CANCEL_IF_RECEIVED}`;

/** The same when the socket has not finished writing the cancel by then. */
const CANCEL_UNWRITTEN_MESSAGE = `The connection to Figma has not finished sending the cancel after 10 seconds. It may still go out, so whether the job will stop is not known. ${CANCEL_IF_RECEIVED}`;

/** cancel_job's answer once the plugin confirmed: the job stops later, not now. */
const CANCEL_SENT_MESSAGE =
  "Cancel sent. The script stops at its next call into figma; property writes on layers it already holds continue until then. Changes made before then remain. One undo removes them only if it made any edits (a script stopped before its first one leaves nothing to undo, and an undo would take back earlier work), nothing else (another window of the file included) edited the file while it ran or since, the script never called figma.commitUndo() and get_job does not report its changes as unreliable; otherwise inspect the file before undoing. The job reads running until it stops: call get_job for the final state.";

/** get_job's line for a job whose cancel the plugin confirmed. */
const CANCEL_REQUESTED_LINE =
  "The plugin has confirmed a cancel: it takes effect at the script's next call into figma.";

/** The note a job keeps when a cancel was asked for but the script was not stopped by it. */
export const CANCEL_TOO_LATE_NOTE =
  "A cancel was requested, but the script ended on its own: it may have finished first, or stopped early on relay.cancelled(), so check whether its work is complete.";

/** The words a stopped script's error carries (the plugin's guard throws them). */
const CANCELLED_BY_REQUEST = /Cancelled by request/;
/** The plugin's words for a queued job removed before it ran; they already say nothing changed. */
const CANCELLED_BEFORE_START = /^Cancelled before it started/;

/**
 * Why the 60-minute cap ended a job the plugin last reported as queued. The plugin refuses to
 * start it from 10 s before this point and would have answered "Not run ... Nothing was
 * changed"; no such answer came, so whether it ran is not known.
 */
const QUEUED_CAP_REASON = `Waited in the queue for 60 minutes with no start reported. The plugin should have refused to start it by now, but that is not confirmed (an older plugin, or a lost message), so it may have run. ${MAY_STILL_RUN}`;

/** What the plugin says when a cancel removes a job still waiting in its queue. */
const REMOVED_FROM_QUEUE_MESSAGE = "Removed from the queue before it started. Nothing was changed.";

const FINISHED_STATES: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled",
  "lost",
  "expired",
]);

/** Where a queued job stands: the job it waits behind, when the plugin named it, and its place. */
function queuedLine(job: JobRecord | undefined): string {
  const behind = job?.progress?.waitingBehind;
  const where = behind
    ? `behind job ${behind.jobId} (${behind.tool})`
    : "behind other editing calls";
  return `${where}, position ${job?.progress?.queuePosition ?? "?"}`;
}

/** The answer text of a job still in Figma: queued (naming what it waits behind) or running. */
/** The same for a caller whose relay is from before jobs: it has no get_job to call. */
const noJobToolsMessage = (jobId: string): string =>
  `Figma has not finished this call after 170 seconds; it goes on as job ${jobId}, which get_job follows. Do not re-run it: that could repeat its edits.`;

/**
 * An error for a caller whose relay is from before jobs. One that points to a job tool also says
 * the caller has none, and how to get it.
 */
export const withoutJobTools = (error: string): string =>
  /\b(?:get|cancel)_job\b/.test(error)
    ? `${error}\n\nThis AI tool's relay session is older than the one it goes through, so it has no get_job: restart this AI tool so both run the same relay version, then call it. Or make sure the work in Figma has ended and the file open now is the one it ran in, not a copy, then inspect the file.`
    : error;

function stillInFigma(jobId: string, job: JobRecord | undefined): string {
  const where =
    job?.state === "queued"
      ? `Waiting in Figma as job ${jobId}, ${queuedLine(job)}.`
      : `Still running in Figma as job ${jobId}.`;
  return `${where} Call get_job with this jobId before changing these layers or re-running.`;
}

/** Wrap a stored answer so the caller can tell it from a fresh run. */
function markDuplicate(data: unknown): Record<string, unknown> {
  return data && typeof data === "object" && !Array.isArray(data)
    ? { ...(data as Record<string, unknown>), duplicate: true }
    : { duplicate: true, data };
}

/** What a retry of a failed or cancelled job should do next: its edits may still be there. */
function afterFailure(job: JobRecord): string {
  const rerun = "Use a new requestKey to run it again.";
  // A search edits nothing, and a call that never started changed nothing.
  const code = job.response?.code ?? job.code;
  if (editsNothing(job) || code === NOT_STARTED_CODE) return rerun;
  // No answer from the plugin: the relay gave up on it, and it may go on editing.
  if (job.endedAt === undefined) {
    return `${MAY_STILL_RUN} Remove or finish what it made, then use a new requestKey.`;
  }
  const ids = job.resultDropped ? " Its list of changed layers is no longer kept." : "";
  return `Any edits it made before it ended remain.${ids} Before running it again, inspect the file (get_node, get_screenshot) and remove or finish that work, then use a new requestKey.`;
}

/** What to do about a lost job: its outcome is unknown, and its script may outlive the relay's wait. */
function lostNext(job: JobRecord): string {
  if (editsNothing(job)) {
    return `Its outcome is unknown; a search changes nothing, so it can be run again. Job ${job.jobId}.`;
  }
  if (job.endedAt !== undefined) return HAS_ENDED;
  return `Its outcome is unknown. The relay takes it back only if the plugin reconnects within 5 minutes: call get_job with jobId ${job.jobId} until then. After that, ${MAY_STILL_RUN}`;
}

/** What to do about an expired job: its record no longer says how it went. */
function expiredNext(job: JobRecord): string {
  if (editsNothing(job)) return "A search changes nothing, so it can be run again.";
  if (job.endedAt !== undefined) {
    return "It had ended: make sure the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file for its outcome before re-running.";
  }
  return `The relay never heard how it ended. ${MAY_STILL_RUN}`;
}

/** The answer a repeated requestKey gets: the first job's current answer, marked duplicate. */
function duplicateAnswer(tool: string, job: JobRecord, now: number): BridgeResponse {
  const requestId = job.jobId;
  if (job.state === "done" && job.resultDropped) {
    return {
      type: tool,
      requestId,
      data: {
        state: "done",
        jobId: job.jobId,
        resultDropped: true,
        message: `${RESULT_DROPPED_MESSAGE} Nothing was sent to Figma: requestKey "${job.requestKey}" matched job ${job.jobId}.`,
        duplicate: true,
      },
    };
  }
  if (job.state === "done") {
    return { type: tool, requestId, data: markDuplicate(job.response?.data) };
  }
  if (job.state === "failed" || job.state === "cancelled" || job.state === "lost") {
    const why = job.response?.error ?? reasonNow(job) ?? `the job ${job.state}`;
    const next =
      job.state === "lost"
        ? `${lostNext(job)} Only if its work is missing, use a new requestKey.`
        : afterFailure(job);
    const code = job.response?.code ?? job.code;
    return {
      type: tool,
      requestId,
      ...(code === undefined ? {} : { code }),
      error: `${why}

This was a duplicate call: requestKey "${job.requestKey}" matched job ${job.jobId}, which ${job.state === "lost" ? "was lost" : job.state}. Nothing was sent to Figma. ${next}`,
    };
  }
  // Answered once expired only while its key is kept (see keyIsFree).
  if (job.state === "expired") {
    return {
      type: tool,
      requestId,
      error: `This was a duplicate call: requestKey "${job.requestKey}" matched job ${job.jobId}, whose record has expired. Nothing was sent to Figma. ${expiredNext(job)} Only if its work is missing, use a new requestKey.`,
    };
  }
  return {
    type: tool,
    requestId,
    data: {
      state: job.state === "stalled" ? "running" : job.state,
      ...(job.state === "queued" ? { queuePosition: job.progress?.queuePosition } : {}),
      jobId: job.jobId,
      elapsedMs: now - (job.startedAt ?? job.createdAt),
      message: stillInFigma(job.jobId, job),
      ...(job.cancelRequested ? { cancelRequested: true } : {}),
      duplicate: true,
    },
  };
}

export class Bridge {
  private wss: WebSocketServer;
  private connections = new Map<string, ConnectionEntry>();
  private pending = new Map<string, PendingRequest>();
  /** Tracked jobs whose socket closed: the file's next socket may still answer them. */
  private lostPending = new Map<string, LostPending>();
  /**
   * Jobs a cancel was sent for and not yet confirmed (or not confirmed in time). A script that
   * answers "Cancelled by request" meanwhile still ends as cancelled.
   */
  private cancelsSent = new Set<string>();
  /**
   * Lost jobs whose kept request expired (their answer is no longer wanted), remembered so a
   * script that reports in after its cap is still asked to stop.
   */
  private expiredLost = new Map<string, ExpiredLost>();
  /**
   * Plugin runs told to re-key, as key and session, oldest first, at most `MAX_REKEYED_RUNS`.
   * A panel can miss the frame (a dropped socket, Retry now) and dial the old key again after
   * the original has closed. That run was open beside the original, so it is re-keyed again.
   * In memory only: a relay that takes over in that moment has never seen either run, and
   * meets the copy as any copy that connects while the original is not connected.
   */
  private rekeyedRuns = new Set<string>();
  private counter = 0;
  /** Four hex digits per bridge, so two relays never mint the same request id. */
  // 64 random bits: a leader that took over within the same second restarts the counter, and
  // a replayed answer from the old leader's run must never match one of this leader's ids.
  private readonly idTag = randomBytes(8).toString("hex");
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private followerCount = 0;
  /** Told when a file's live socket is gone for good, so caches keyed on the file can let go. */
  onFileClosed?: (fileKey: string) => void;
  private departed = new DepartedFiles();
  /**
   * Counts connects and departures in the order the bridge saw them. Clock times can tie or
   * step backwards; this cannot, so it decides whether a file opened after another closed.
   */
  private events = 0;
  /**
   * Each file key's FIRST connection's place in that order, kept across socket replacements and
   * reconnects of the same key: a file open before another left stays older than that departure
   * however often it reconnects, so only a key first seen afterwards can be a relaunch. Bounded;
   * the oldest keys not connected now are forgotten first.
   */
  private firstSeen = new Map<string, number>();
  /**
   * Each eviction from `firstSeen`: the key's first-connection place (`orig`) and when it was
   * evicted (`at`), in event order. A key evicted then reconnected looks new, so a same-named
   * file first seen after an eviction of an older key may really be that old file. Bounded:
   * once records are dropped, nothing is known about them, so `evictionsForgottenFrom` keeps
   * the EARLIEST dropped `at` (set once, never moved): every candidate first seen after it is
   * treated as uncertain. Keeping the latest instead would let churn drop a newer record and
   * clear a candidate an earlier dropped record still made uncertain.
   */
  private evictions: Array<{ orig: number; at: number }> = [];
  private evictionsForgottenFrom = 0;

  /**
   * @param activity - The call log the dashboard reads.
   * @param jobs - The job store for tracked tools; a test passes its own.
   * @param waitLimitMs - How long a tracked call waits before answering `running`.
   * @param maxFirstSeen - The first-connection cache's cap; small only in tests.
   */
  constructor(
    private activity: ActivityLog = new ActivityLog(),
    /** Jobs for tracked tools: they outlive the wait limit and keep the plugin's late answer. */
    readonly jobs: JobStore = new JobStore(),
    private readonly waitLimitMs: number = WAIT_LIMIT_MS,
    private maxFirstSeen: number = MAX_FIRST_SEEN
  ) {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("error", (err) => {
      console.error("WebSocketServer error:", err);
    });

    this.pingTimer = setInterval(() => this.heartbeat(), 30_000);
    // A lost job whose request is kept may still be answered: the per-file limit keeps it.
    this.jobs.keepLost = (jobId) => this.lostPending.has(jobId);
  }

  /** One heartbeat tick: drop sockets that missed the last ping, then ping the rest. */
  heartbeat(): void {
    this.jobs.sweep();
    for (const [fileKey, entry] of this.connections) {
      if (!entry.isAlive) {
        entry.ws.terminate();
        this.dropConnection(fileKey, entry.ws);
        console.error(`Plugin dead (no pong): ${entry.fileName} (${fileKey})`);
        continue;
      }
      entry.isAlive = false;
      entry.ws.ping();
    }
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (request.url == undefined) {
      console.error("Plugin connected without url, rejecting");
      socket.destroy();
      return;
    }

    const url = new URL(request.url, "http://localhost");
    const {
      fileKey: sentKey,
      relayKey,
      fileName = "Unknown",
      editorType,
      relayStatus,
      settledAcks,
      session,
      attempt,
      durable,
      keyReason,
      pluginVersion,
      build,
    } = Object.fromEntries(url.searchParams);
    // A plugin from 0.13.0 on sends its relay- key here and a session key as fileKey, which is
    // all a 0.12 leader reads: such a leader cannot keep two copies with one stored key apart.
    // This leader can, so it files the plugin under the relay- key.
    // Stored trimmed, as every lookup trims the key it is given.
    const trimmedRelayKey = relayKey?.trim();
    const fileKey = trimmedRelayKey?.startsWith("relay-") ? trimmedRelayKey : sentKey?.trim();
    const editor = EDITOR_TYPES.find((known) => known === editorType);

    if (!fileKey) {
      console.error("Plugin connected without fileKey, rejecting");
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.handleConnection(ws, fileKey, fileName, editor, relayStatus === "1", {
        pluginVersion: cleanLabel(pluginVersion),
        build: cleanLabel(build),
        session: cleanLabel(session),
        attempt: attemptNumber(attempt),
        durable: durable === "1" ? true : durable === "0" ? false : undefined,
        keyReason: keyReason === "duplicate" || keyReason === "readonly" ? keyReason : undefined,
        settledAcks: settledAcks === "1",
      });
    });
  }

  private handleConnection(
    ws: WebSocket,
    fileKey: string,
    fileName: string,
    editorType: EditorType | undefined,
    wantsStatus: boolean,
    versions: ConnectionVersions = {}
  ): void {
    const { session, attempt } = versions;
    const existing = this.connections.get(fileKey);
    // An older plugin sends no session: keep replacing, as before.
    const decision = this.wasRekeyed(fileKey, session)
      ? "rekey"
      : existing &&
          session !== undefined &&
          existing.session !== undefined &&
          !existing.legacySession
        ? connectionDecision(
            {
              session: existing.session,
              open: existing.ws.readyState === WebSocket.OPEN,
              attempt: existing.attempt,
            },
            session,
            attempt
          )
        : "replace";
    if (decision === "obsolete" || decision === "rekey") {
      // Never filed, so it has no error handler yet; its errors must not crash the relay.
      ws.on("error", () => {});
      if (decision === "obsolete") return ws.close();
      this.rememberRekeyed(fileKey, session!);
      console.error(`Duplicate file key, asking the newcomer to re-key: ${fileName} (${fileKey})`);
      ws.send(JSON.stringify({ type: "relay-rekey" }), () => ws.close());
      return;
    }
    this.registerConnection(ws, fileKey, fileName, editorType, wantsStatus, versions);
  }

  /**
   * Whether a frame from the socket of plugin run `runSession`, filed under `fileKey`, speaks for
   * a call recorded with `owner`'s key and run. Only the same run counts, never a match by
   * absence: a plugin that sends no session has the token the relay made for its connection,
   * so it answers its own calls and no one else's. A run the relay told to re-key off the
   * call's key reports from its new key, and still owns the call.
   */
  private ownsRun(
    owner: { fileKey: string; session?: string },
    fileKey: string,
    runSession: string | undefined
  ): boolean {
    if (runSession === undefined || owner.session !== runSession) return false;
    return owner.fileKey === fileKey || this.wasRekeyed(owner.fileKey, runSession);
  }

  /**
   * A call's own run reported from another key (the relay re-keyed it): the call is reached
   * there from now on, and its job is found there too.
   */
  private follow(id: string, owner: { fileKey: string }, fileKey: string): void {
    if (owner.fileKey === fileKey) return;
    owner.fileKey = fileKey;
    this.jobs.follow(id, fileKey);
  }

  /**
   * Run `session`, which the relay told to re-key off one or more keys, connected under
   * `fileKey`: everything of that run on those keys (calls pending, lost or expired, and job
   * records, settled ones included) follows it here.
   */
  private adoptRekeyedRun(fileKey: string, session: string): void {
    const suffix = `\n${session}`;
    const from: string[] = [];
    for (const entry of this.rekeyedRuns) {
      if (entry.endsWith(suffix)) from.push(entry.slice(0, -suffix.length));
    }
    if (from.length === 0 || from.includes(fileKey)) return;
    for (const [id, p] of this.pending) {
      if (p.session === session && from.includes(p.fileKey)) this.follow(id, p, fileKey);
    }
    for (const [id, kept] of this.lostPending) {
      const p = kept.pending;
      if (p.session === session && from.includes(p.fileKey)) this.follow(id, p, fileKey);
    }
    for (const [id, gone] of this.expiredLost) {
      if (gone.session === session && from.includes(gone.fileKey)) this.follow(id, gone, fileKey);
    }
    this.jobs.followRun(session, from, fileKey);
  }

  private wasRekeyed(fileKey: string, session: string | undefined): boolean {
    return session !== undefined && this.rekeyedRuns.has(`${fileKey}\n${session}`);
  }

  private rememberRekeyed(fileKey: string, session: string): void {
    this.rekeyedRuns.add(`${fileKey}\n${session}`);
    // A Set iterates in insertion order, so the first entry is the oldest.
    if (this.rekeyedRuns.size > MAX_REKEYED_RUNS) {
      this.rekeyedRuns.delete(this.rekeyedRuns.values().next().value!);
    }
  }

  /** File a plugin socket under its key, replacing the key's current socket if any. */
  private registerConnection(
    ws: WebSocket,
    fileKey: string,
    fileName: string,
    editorType: EditorType | undefined,
    wantsStatus: boolean,
    versions: ConnectionVersions
  ): void {
    const { session, attempt, durable, keyReason, settledAcks, ...labels } = versions;
    const existing = this.connections.get(fileKey);
    // Another run of the plugin replaces this one: end the old run's jobs now, before its
    // socket's close (which can come after this run's hello) makes them recoverable `lost`.
    if (existing && session !== undefined && existing.session !== session) {
      this.endPriorRun(fileKey, session);
    }
    this.departed.forget(fileKey);
    // A run the relay re-keyed: its calls and jobs move to this key before anything can reach
    // it here, so a keyed retry to this key finds them.
    if (session !== undefined) this.adoptRekeyedRun(fileKey, session);
    // A plugin before 0.13.0 sends no session. Pinned follow-ups (the search fan-out, a
    // screenshot batch, Code Connect writes) need one, so the leader makes a token for this
    // connection; a socket that replaces it gets a new one, so a pin to the old is refused.
    const runSession = session ?? `conn-${randomUUID()}`;
    this.connections.set(fileKey, {
      ws,
      fileKey,
      fileName,
      editorType,
      ...labels,
      session: runSession,
      ...(session === undefined ? { legacySession: true } : {}),
      ...(attempt === undefined ? {} : { attempt }),
      ...(durable === undefined ? {} : { durable }),
      ...(durable === false && keyReason ? { keyReason } : {}),
      isAlive: true,
      wantsStatus,
      connectedAt: Date.now(),
      connectSeq: this.firstSeenSeq(fileKey),
    });
    console.error(`Plugin connected: ${fileName} (${fileKey})`);
    // Replace the existing connection for the same file only once this one is filed. Its own
    // close handler then drops nothing, since the key no longer names its socket.
    if (existing) existing.ws.close();
    if (wantsStatus) this.sendStatus(ws);

    ws.on("pong", () => {
      const entry = this.connections.get(fileKey);
      if (entry && entry.ws === ws) entry.isAlive = true;
    });

    ws.on("message", (data) => {
      try {
        const parsed: unknown = JSON.parse(data.toString());
        // Progress is not a response: it never settles a request, and an unknown job is ignored.
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed as { type?: unknown }).type === "relay-progress"
        ) {
          this.handleProgress(
            ws,
            fileKey,
            parsed as { jobId?: unknown; progress?: unknown },
            runSession
          );
          return;
        }
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed as { type?: unknown }).type === "relay-hello"
        ) {
          this.handleHello(ws, fileKey, (parsed as { running?: unknown }).running, runSession);
          return;
        }
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed as { type?: unknown }).type === "relay-file-state"
        ) {
          const entry = this.connections.get(fileKey);
          const hasNotes = (parsed as { hasNotes?: unknown }).hasNotes;
          if (entry && entry.ws === ws && typeof hasNotes === "boolean") entry.hasNotes = hasNotes;
          return;
        }
        const resp = parsed as BridgeResponse;
        if (
          !resp ||
          typeof resp !== "object" ||
          typeof resp.requestId !== "string" ||
          typeof resp.type !== "string" ||
          (resp.error !== undefined && typeof resp.error !== "string") ||
          (resp.code !== undefined && typeof resp.code !== "string")
        ) {
          throw new Error("Malformed plugin response");
        }
        // Any socket of the request's file may answer: after a reconnect, the old socket's close
        // can arrive after the new socket's flushed answers.
        // An answer is its request's only when the type matches too: an id from another leader
        // that matched by chance names some other call.
        const pending = this.pending.get(resp.requestId);
        if (pending && pending.type === resp.type && this.ownsRun(pending, fileKey, runSession)) {
          this.follow(resp.requestId, pending, fileKey);
          clearTimeout(pending.timeout);
          clearTimeout(pending.ceiling);
          this.pending.delete(resp.requestId);
          // Past the 60-minute cap its ceiling ends it, even when the timer has yet to fire. Not
          // so its 15 minutes: they bound silence, and a result in hand beats "outcome unknown",
          // as it does for a job lost meanwhile.
          // A refusal to start is the plugin's own word that nothing ran: it settles the job as is.
          const job = pending.rescheduleCeiling ? this.jobs.get(resp.requestId) : undefined;
          if (job && pastCap(job, this.jobs.time()) && !isPreStartRefusal(resp)) {
            this.cancelsSent.delete(resp.requestId);
            this.jobs.runEnded(resp.requestId);
            const capped = absoluteCapReason(job.createdAt, job.ranFrom, this.jobs.time());
            const reason = capped.replace(MAY_STILL_RUN, HAS_ENDED);
            this.jobs.fail(resp.requestId, "failed", reason);
            pending.reject(relayError(new Error(reason), "timeout"), "failed");
            this.ackSettled(ws, fileKey, resp.requestId, settledAcks, runSession);
            return;
          }
          if (resp.error !== undefined) {
            resp.error = withOlderPluginAdvice(resp.error, resp.code, pending.type);
          }
          pending.resolve(resp);
          this.ackSettled(ws, fileKey, resp.requestId, settledAcks, runSession);
          return;
        }
        // A lost job's answer, from the same file's new socket (or a flush after reconnecting).
        const lost = this.recoverable(resp.requestId);
        if (
          lost &&
          lost.pending.type === resp.type &&
          this.ownsRun(lost.pending, fileKey, runSession)
        ) {
          this.follow(resp.requestId, lost.pending, fileKey);
          this.dropLost(resp.requestId);
          // Past the 60-minute cap the job ends failed: a disconnect never extends the cap.
          const job = this.jobs.get(resp.requestId);
          if (job && pastCap(job, this.jobs.time()) && !isPreStartRefusal(resp)) {
            this.cancelsSent.delete(resp.requestId);
            this.jobs.runEnded(resp.requestId);
            this.jobs.failLost(resp.requestId, LATE_ANSWER_CAP_REASON);
            this.ackSettled(ws, fileKey, resp.requestId, settledAcks, runSession);
            return;
          }
          if (resp.error !== undefined) {
            resp.error = withOlderPluginAdvice(resp.error, resp.code, lost.pending.type);
          }
          lost.pending.resolve(resp);
        }
        // A job whose kept request expired, or that a ceiling ended, has finished: its cap check
        // and cancel retries are no longer needed. If a ceiling ended it and the plugin now says
        // its work never started, that word replaces the ceiling's guess (it stays failed). Only
        // the job's own run speaks for it: a socket without a session (another run's) never does.
        const gone = this.expiredLost.get(resp.requestId);
        if (gone && gone.type === resp.type && this.ownsRun(gone, fileKey, runSession)) {
          this.follow(resp.requestId, gone, fileKey);
          if (gone.capped && isPreStartRefusal(resp)) this.jobs.notStarted(resp.requestId, resp);
          this.forgetExpired(resp.requestId);
        }
        // Whatever the relay still keeps of the call, an answer to it from the job's own run says
        // the script is over. One of another type answers some other call.
        const answered = this.jobs.get(resp.requestId);
        if (
          answered?.session !== undefined &&
          answered.tool === publicToolName(resp.type) &&
          answered.session === runSession &&
          FINISHED_STATES.has(answered.state) &&
          !this.lostPending.has(resp.requestId) &&
          (jobKeys(answered).includes(fileKey) || this.wasRekeyed(answered.fileKey, runSession))
        ) {
          this.jobs.runEnded(resp.requestId);
        }
        // Answered now, or already settled (a copy the panel kept and resent): it can stop.
        this.ackSettled(ws, fileKey, resp.requestId, settledAcks, runSession);
      } catch {
        console.error("Invalid response from plugin");
      }
    });

    ws.on("close", () => {
      if (this.dropConnection(fileKey, ws)) {
        console.error(`Plugin disconnected: ${fileName} (${fileKey})`);
      }
      this.rejectPendingForSocket(ws, `Plugin disconnected: ${fileName} (${fileKey})`);
    });

    ws.on("error", (err) => {
      console.error("WebSocket error:", err.message);
      this.dropConnection(fileKey, ws);
      this.rejectPendingForSocket(ws, `Plugin connection error (${fileName}): ${err.message}`);
    });
  }

  /** A file key's first connection's place in the event order, recorded on first sight. */
  private firstSeenSeq(fileKey: string): number {
    const seen = this.firstSeen.get(fileKey);
    if (seen !== undefined) return seen;
    const seq = ++this.events;
    this.firstSeen.set(fileKey, seq);
    this.pruneFirstSeen(fileKey);
    return seq;
  }

  /**
   * Brings the first-connection cache back to its cap, forgetting the oldest keys that are not
   * connected now. Run on connect and on disconnect: while every key is connected none can go,
   * so a burst that closes must prune too.
   * @param keep - A key just recorded, kept even before its connection is registered.
   */
  private pruneFirstSeen(keep?: string): void {
    // A Map iterates in insertion order, so the first keys are the oldest.
    for (const [key, orig] of this.firstSeen) {
      if (this.firstSeen.size <= this.maxFirstSeen) break;
      if (this.connections.has(key) || key === keep) continue;
      this.firstSeen.delete(key);
      this.evictions.push({ orig, at: ++this.events });
      if (this.evictions.length > this.maxFirstSeen) {
        const dropped = this.evictions.shift()!;
        if (this.evictionsForgottenFrom === 0) this.evictionsForgottenFrom = dropped.at;
      }
    }
  }

  /**
   * Whether eviction leaves it unknown if a file first seen at `candidateSeq` opened after a
   * departure at `departSeq`: a key older than the departure was evicted before the candidate
   * was first seen, so the candidate may be that key reconnecting, not a relaunch.
   */
  private orderUncertain(departSeq: number, candidateSeq: number): boolean {
    if (this.evictionsForgottenFrom > 0 && this.evictionsForgottenFrom < candidateSeq) {
      return true;
    }
    return this.evictions.some((e) => e.orig < departSeq && e.at < candidateSeq);
  }

  /**
   * Removes a file's connection when `ws` is still the one serving it, and remembers the file
   * as disconnected. A socket that a newer connection already replaced changes nothing.
   * @returns Whether the connection was removed.
   */
  private dropConnection(fileKey: string, ws: WebSocket): boolean {
    const current = this.connections.get(fileKey);
    if (current?.ws !== ws) return false;
    this.connections.delete(fileKey);
    this.onFileClosed?.(fileKey);
    this.departed.remember(
      fileKey,
      current.fileName,
      current.connectedAt,
      {
        durable: current.durable,
        keyReason: current.keyReason,
        editorType: current.editorType,
      },
      ++this.events
    );
    this.pruneFirstSeen();
    return true;
  }

  /**
   * A `relay-progress` frame: record it on the job, if the sending socket owns a live one. The
   * id rides as `jobId`, never `requestId`, so an older leader can't take the frame for an
   * answer. A frame with nothing usable in it neither records nor extends anything.
   */
  private handleProgress(
    ws: WebSocket,
    fileKey: string,
    frame: { jobId?: unknown; progress?: unknown },
    session?: string
  ): void {
    const { jobId, progress } = frame;
    if (typeof jobId !== "string" || !progress || typeof progress !== "object") return;
    const p = progress as Record<string, unknown>;
    if (p.released === true) {
      this.handleReleased(ws, fileKey, jobId, session);
      return;
    }
    const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    const update = {
      ...(finite(p.done) ? { done: p.done } : {}),
      ...(finite(p.total) ? { total: p.total } : {}),
      ...(finite(p.percent) ? { percent: Math.max(0, Math.min(100, p.percent)) } : {}),
      ...(typeof p.note === "string" ? { note: p.note.slice(0, 200) } : {}),
      ...(finite(p.queuePosition) && p.queuePosition >= 0
        ? { queuePosition: Math.floor(p.queuePosition) }
        : {}),
      ...this.waitingBehind(p.waitingBehind),
    };
    if (Object.keys(update).length === 0) return;
    // A job the reconnect's hello left out (forwarded just before the drop, started after the
    // hello): the same run's word on it, from the socket serving the file, proves it runs, so
    // it re-attaches here.
    const serving = this.connections.get(fileKey)?.ws === ws;
    // Work reported (not just a place in line): the job has started.
    const worked = ["done", "total", "percent", "note"].some((field) => field in update);
    const lost = this.recoverable(jobId);
    if (lost && serving && this.ownsRun(lost.pending, fileKey, session)) {
      this.reattachLost(jobId, ws, fileKey, update.queuePosition, worked);
    }
    const live = this.pending.get(jobId);
    // Still pending on the socket this one replaced (its close not seen yet): the run's word on
    // it, from the socket serving the file, moves it here, as a hello would.
    if (live && live.ws !== ws && serving && this.ownsRun(live, fileKey, session)) {
      live.ws = ws;
      this.follow(jobId, live, fileKey);
    }
    // A re-attached job's entry is kept apart: its file's new socket may report it.
    const kept = this.lostPending.get(jobId)?.pending;
    const pending = live ?? (kept && this.ownsRun(kept, fileKey, session) ? kept : undefined);
    if (!pending) {
      if (serving) {
        this.cancelExpiredPastCap(jobId, fileKey, update.queuePosition, worked);
      }
      return;
    }
    if (live && live.ws !== ws) return;
    // Past its cap (the timer may lag): it ends now, before a start stamped at this frame could
    // claim it ran from here.
    if (live && live.capAt !== undefined && live.capAt <= this.jobs.time()) {
      this.endLivePastCap(jobId, live, update.queuePosition, worked);
      return;
    }
    // The same for its 15 minutes: a job due to end (silent, or quiet past its stall window) is
    // not revived by the first report after them. One back in line is the queue's word, not work.
    if (!((update.queuePosition ?? 0) > 0) && this.ceilingDue(jobId)) {
      pending.checkCeiling?.();
      return;
    }
    const wasQueued = this.jobs.get(jobId)?.state === "queued";
    this.jobs.progress(jobId, update);
    // A queued job just began to run: its 15 minutes count from now, so check then rather than
    // at the 60-minute cap the ceiling timer was parked on while it waited.
    const job = this.jobs.get(jobId);
    if (wasQueued && job?.ranFrom !== undefined) {
      pending.rescheduleCeiling?.(
        Math.min(job.ranFrom + HARD_CEILING_MS, job.createdAt + ABSOLUTE_CEILING_MS) -
          this.jobs.time()
      );
    }
  }

  /**
   * The plugin's queue moved on from this job while it still runs: the status page stops showing
   * it as the file's running one. Only the socket serving the job's own run is believed.
   */
  private handleReleased(
    ws: WebSocket,
    fileKey: string,
    jobId: string,
    session: string | undefined
  ): void {
    if (this.connections.get(fileKey)?.ws !== ws) return;
    const pending = this.pending.get(jobId) ?? this.lostPending.get(jobId)?.pending;
    if (pending && this.ownsRun(pending, fileKey, session)) this.jobs.release(jobId);
  }

  /**
   * Whether a running job's 15 minutes are up with no fresh progress to extend them, so its
   * ceiling check would end it now.
   */
  private ceilingDue(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || (job.state !== "running" && job.state !== "stalled")) return false;
    const now = this.jobs.time();
    if (now < (job.ranFrom ?? job.startedAt ?? job.createdAt) + HARD_CEILING_MS) return false;
    const quiet = this.jobs.quietSince(jobId);
    return quiet === undefined || quiet + STALL_MS <= now;
  }

  /**
   * Tell a panel that asked (`settledAcks=1`) that this file's tracked job is settled, so it can
   * drop the copy of its answer it keeps for resending. A job still running (or not this file's,
   * or untracked) gets nothing; an older panel never hears the frame.
   */
  private ackSettled(
    ws: WebSocket,
    fileKey: string,
    jobId: string,
    settledAcks: boolean | undefined,
    runSession: string
  ): void {
    if (!settledAcks || ws.readyState !== WebSocket.OPEN) return;
    const job = this.jobs.get(jobId);
    if (!job) return;
    // A socket of a file the job is found under, or the job's own run after the relay re-keyed
    // it (replaying an answer settled before it moved).
    const owner = { fileKey: job.fileKey, ...(job.session ? { session: job.session } : {}) };
    if (!jobKeys(job).includes(fileKey) && !this.ownsRun(owner, fileKey, runSession)) return;
    if (job.state === "running" || job.state === "stalled" || job.state === "queued") return;
    ws.send(JSON.stringify({ type: "relay-settled", jobId }));
  }

  private rejectPendingForSocket(ws: WebSocket, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.ws === ws) {
        clearTimeout(p.timeout);
        clearTimeout(p.ceiling);
        this.pending.delete(id);
        // The outcome is unknown, so a tracked job reads `lost`, never `failed`. A quick edit has
        // no job to ask about: its caller hears that it may still be finished.
        const edit = !p.rescheduleCeiling && p.type !== "cancel_job" && !isReadRequest(p.type);
        p.reject(
          relayError(new Error(edit ? `${reason}. ${EDIT_MAY_FINISH}` : reason), "not-connected"),
          "lost"
        );
        // Its entry stays findable: the file's next socket may still deliver the answer.
        if (p.rescheduleCeiling) this.keepLost(id, p);
      }
    }
  }

  /** Keep a tracked job's request for LOST_PENDING_RETENTION_MS after its socket closed. */
  private keepLost(id: string, pending: PendingRequest): void {
    this.dropLost(id);
    const timer = setTimeout(() => this.expireLost(id), LOST_PENDING_RETENTION_MS);
    timer.unref?.();
    const until = this.jobs.time() + LOST_PENDING_RETENTION_MS;
    this.lostPending.set(id, { pending, timer, until });
  }

  /** A lost job's kept request, while its recovery window is open by the clock. */
  private recoverable(id: string): LostPending | undefined {
    const kept = this.lostPending.get(id);
    if (!kept || this.jobs.time() < kept.until) return kept;
    this.expireLost(id);
    return undefined;
  }

  /**
   * The recovery window ended: the job's answer is no longer kept. Who ran it is remembered, so
   * if the script reports in after its cap it is still asked to stop.
   */
  private expireLost(id: string): void {
    const kept = this.lostPending.get(id);
    if (!kept) return;
    this.dropLost(id);
    this.cancelsSent.delete(id);
    const { fileKey, session, capAt, type } = kept.pending;
    if (capAt === undefined) return;
    this.expiredLost.set(id, {
      fileKey,
      type,
      capAt,
      ...(session === undefined ? {} : { session }),
    });
    if (this.expiredLost.size > MAX_EXPIRED_LOST) {
      this.forgetExpired(this.expiredLost.keys().next().value!);
    }
  }

  /**
   * A job whose kept request expired was reported by the run that had it, from the socket
   * serving its file: past its cap it ends `failed` (if still `lost`) and is asked to stop.
   */
  private cancelExpiredPastCap(
    id: string,
    fileKey: string,
    queuePosition: number | undefined,
    worked: boolean
  ): void {
    const gone = this.expiredLost.get(id);
    // The serving socket's own run, never a match by absence: a socket with no session (an
    // older plugin's) has a token of its own, so it never speaks for another run's job.
    const serving = this.connections.get(fileKey);
    if (!gone || !serving || !this.ownsRun(gone, fileKey, serving.session)) return;
    // A run the relay re-keyed: its cancel retries go to its new key.
    this.follow(id, gone, fileKey);
    // Already ended at its cap: only its cancel is left, sent again on a socket that has not
    // carried one (the run may have been unreachable when it went out).
    if (gone.capped) {
      this.retryExpiredCancel(id, gone);
      return;
    }
    // The run's latest word, kept for the cap's reason: work means it started.
    if (worked) {
      gone.worked = true;
      delete gone.queuePosition;
    } else if (queuePosition !== undefined && !gone.worked) {
      gone.queuePosition = queuePosition;
    }
    const untilCap = gone.capAt - this.jobs.time();
    if (untilCap > 0) {
      // Still running before its cap: the cap's check is armed for it (once), as its ceiling
      // timer would have been, and its answer disarms it.
      if (gone.timer === undefined) {
        gone.timer = setTimeout(() => this.expiredCapDue(id), untilCap);
        gone.timer.unref?.();
      }
      return;
    }
    this.endExpired(id, gone);
  }

  /** An expired job's armed cap check: it ends `failed` and its run is asked to stop. */
  private expiredCapDue(id: string): void {
    const gone = this.expiredLost.get(id);
    if (!gone || gone.capped) return;
    this.endExpired(id, gone);
  }

  /**
   * An expired job reached its cap: it ends `failed` (if still `lost`) by its run's last word,
   * and its run is asked to stop. The record stays, bounded in time, so a run unreachable now
   * is asked again when it reconnects.
   */
  private endExpired(id: string, gone: ExpiredLost): void {
    const job = this.jobs.get(id);
    if (job) {
      this.jobs.failLost(
        id,
        capReason(job, gone.queuePosition, gone.worked === true, this.jobs.time())
      );
    }
    this.keepCeilingCancel(id, gone.fileKey, gone.session, gone.type);
  }

  /**
   * A ceiling ended a job that may still be running: its run is asked to stop now, if its file's
   * socket serves that run, and again on each new socket it reports the job from, for
   * EXPIRED_CANCEL_RETRY_MS (a cancel sent on a socket that then dropped may never have arrived,
   * and the ended job can no longer be cancelled with cancel_job). Its answer, or a relaunch,
   * ends the retries.
   */
  private keepCeilingCancel(
    id: string,
    fileKey: string,
    session: string | undefined,
    type: string
  ): void {
    let gone = this.expiredLost.get(id);
    if (gone) {
      clearTimeout(gone.timer);
    } else {
      gone = {
        fileKey,
        type,
        capAt: this.jobs.time(),
        ...(session === undefined ? {} : { session }),
      };
      this.expiredLost.set(id, gone);
      if (this.expiredLost.size > MAX_EXPIRED_LOST) {
        this.forgetExpired(this.expiredLost.keys().next().value!);
      }
    }
    gone.capped = true;
    gone.timer = setTimeout(() => this.forgetExpired(id), EXPIRED_CANCEL_RETRY_MS);
    gone.timer.unref?.();
    this.retryExpiredCancel(id, gone);
  }

  /**
   * Send an ended expired job's cancel on its file's socket, once per socket, to its run only.
   * Resolves to whether a cancel left on the socket that serves the run now.
   */
  private async retryExpiredCancel(id: string, gone: ExpiredLost): Promise<CancelDelivery> {
    const serving = this.connections.get(gone.fileKey);
    if (!serving || gone.session === undefined || serving.session !== gone.session) return "no";
    if (gone.cancel?.ws !== serving.ws) {
      const cancel = {
        ws: serving.ws,
        sent: this.sendCeilingCancel(id, gone.fileKey, gone.session),
      };
      gone.cancel = cancel;
      void cancel.sent.then((sent) => {
        if (sent === "no" && gone.cancel === cancel) delete gone.cancel;
      });
    }
    const sent = await gone.cancel!.sent;
    // Written, but the socket has since closed: whether the plugin got it is not known.
    return sent === "sent" && serving.ws.readyState !== WebSocket.OPEN ? "unsure" : sent;
  }

  private forgetExpired(id: string): void {
    const gone = this.expiredLost.get(id);
    if (!gone) return;
    clearTimeout(gone.timer);
    this.expiredLost.delete(id);
  }

  /**
   * A live job reported after its cap (its timer may lag): it ends `failed` now, by what the
   * report says of it, and its run is asked to stop.
   */
  private endLivePastCap(
    id: string,
    live: PendingRequest,
    queuePosition: number | undefined,
    worked: boolean
  ): void {
    clearTimeout(live.timeout);
    clearTimeout(live.ceiling);
    this.pending.delete(id);
    this.cancelsSent.delete(id);
    const job = this.jobs.get(id);
    const reason = job
      ? capReason(job, queuePosition, worked, this.jobs.time())
      : STARTED_UNSEEN_CAP_REASON;
    this.jobs.fail(id, "failed", reason);
    this.keepCeilingCancel(id, live.fileKey, live.session, live.type);
    live.reject(relayError(new Error(reason), "timeout"), "failed");
  }

  private dropLost(id: string): void {
    const kept = this.lostPending.get(id);
    if (!kept) return;
    clearTimeout(kept.timer);
    clearTimeout(kept.pending.ceiling);
    this.lostPending.delete(id);
  }

  /**
   * A `relay-hello` frame: the plugin lists the jobs it is still running. Each one this relay
   * knows as `lost` goes back to `running`, with its ceiling restarted; a job still pending on
   * the file's previous socket (its close not yet seen) moves to this socket. Unknown,
   * finished, cancelled and expired ids are ignored.
   */
  private handleHello(ws: WebSocket, fileKey: string, running: unknown, session?: string): void {
    if (!Array.isArray(running)) return;
    // Only the socket serving the file speaks for it: a late hello from one it replaced must
    // never take a job back (that socket's close would then lose it).
    if (this.connections.get(fileKey)?.ws !== ws) return;
    if (running.length === 0) this.markRelaunched(fileKey, session);
    for (const item of running) {
      const id = (item as { requestId?: unknown } | null)?.requestId;
      if (typeof id !== "string") continue;
      // The job's place in the plugin's queue now (0: running); absent from older plugins.
      const position = (item as { queuePosition?: unknown }).queuePosition;
      const queuePosition =
        typeof position === "number" && Number.isFinite(position) && position >= 0
          ? Math.floor(position)
          : undefined;
      // Released while the socket was down, or before: only its own run's word counts.
      if ((item as { released?: unknown }).released === true) {
        this.handleReleased(ws, fileKey, id, session);
      }
      const live = this.pending.get(id);
      if (live) {
        if (!this.ownsRun(live, fileKey, session)) continue;
        // Still pending on the file's previous socket: it moves here first, so a cancel past
        // its cap reaches the run where it is. The hello's word on its place in line replaces
        // what the old socket last said, and its ceiling follows.
        live.ws = ws;
        this.follow(id, live, fileKey);
        if (live.capAt !== undefined && live.capAt <= this.jobs.time()) {
          this.endLivePastCap(id, live, queuePosition, false);
          continue;
        }
        if (live.rescheduleCeiling && queuePosition !== undefined) {
          this.jobs.progress(id, { queuePosition });
          this.restartCeiling(id, live);
        }
        continue;
      }
      const kept = this.recoverable(id);
      if (!kept) {
        this.cancelExpiredPastCap(id, fileKey, queuePosition, false);
        continue;
      }
      if (!this.ownsRun(kept.pending, fileKey, session)) continue;
      this.reattachLost(id, ws, fileKey, queuePosition, false);
    }
  }

  /**
   * Move a lost job back onto the live path on `ws`, which then owns it (a later close loses it
   * again), with its ceiling restarted. A job already past the 60-minute cap ends instead.
   */
  private reattachLost(
    id: string,
    ws: WebSocket,
    fileKey: string,
    queuePosition?: number,
    worked = false
  ): void {
    const kept = this.lostPending.get(id);
    if (!kept) return;
    // A run the relay re-keyed reports from its new key: the job is reached there from now on,
    // its cancel past the cap included.
    this.follow(id, kept.pending, fileKey);
    const job = this.jobs.get(id);
    if (job && pastCap(job, this.jobs.time())) {
      // Past the 60-minute cap: it ends failed, and since the plugin says it still has the job,
      // it is asked to stop, as the ceiling's timer would have asked (this run only).
      this.dropLost(id);
      this.cancelsSent.delete(id);
      this.jobs.failLost(id, capReason(job, queuePosition, worked, this.jobs.time()));
      this.keepCeilingCancel(id, kept.pending.fileKey, kept.pending.session, kept.pending.type);
      return;
    }
    if (!this.jobs.reattach(id, queuePosition)) return;
    clearTimeout(kept.timer);
    this.lostPending.delete(id);
    kept.pending.ws = ws;
    this.pending.set(id, kept.pending);
    this.restartCeiling(id, kept.pending);
  }

  /**
   * Best effort: stop a job the ceiling ended that may still be going. Nobody waits on the
   * plugin's answer. Only the job's own file and plugin session are asked: never another file or
   * a later run. Resolves to whether the cancel left on the socket, as soon as that is known.
   */
  private sendCeilingCancel(
    jobId: string,
    fileKey: string,
    session: string | undefined
  ): Promise<CancelDelivery> {
    let settle!: (left: CancelDelivery) => void;
    const left = new Promise<CancelDelivery>((resolve) => (settle = resolve));
    const watch: SendWatch = { stage: "unsent", onWritten: () => settle("sent") };
    this.sendWithParams(
      "cancel_job",
      undefined,
      { jobId },
      fileKey,
      undefined,
      { kind: "local" },
      {
        exact: true,
        record: false,
        timeoutMs: CANCEL_TIMEOUT_MS,
        ...(session === undefined ? {} : { session }),
      },
      watch
    ).catch(() => settle(watch.stage === "unsent" ? "no" : "unsure"));
    return left;
  }

  /**
   * Set a tracked job's ceiling check by the usual rules for its state now: 15 minutes from when
   * it began to run, and never past the 60-minute cap; a queued job only has the cap.
   */
  private restartCeiling(id: string, pending: PendingRequest): void {
    const job = this.jobs.get(id);
    if (!job) return;
    const cap = job.createdAt + ABSOLUTE_CEILING_MS;
    const limit =
      job.state === "queued"
        ? cap
        : Math.min((job.ranFrom ?? job.startedAt ?? job.createdAt) + HARD_CEILING_MS, cap);
    pending.rescheduleCeiling?.(limit - this.jobs.time());
  }

  /**
   * A new run of the file's plugin (`session`) replaced an older one whose socket is still
   * closing: that run's tracked jobs end `lost` now, as its close would make them, so its hello
   * from wherever it reconnects can take them back. A relaunch and a copy of the file in another
   * window can't be told apart here, so nothing is ended for good.
   */
  private endPriorRun(fileKey: string, session: string): void {
    for (const [id, p] of [...this.pending]) {
      if (p.fileKey !== fileKey || p.session === undefined || p.session === session) continue;
      if (!p.rescheduleCeiling) continue; // Untracked: its socket's close rejects it.
      clearTimeout(p.timeout);
      clearTimeout(p.ceiling);
      this.pending.delete(id);
      p.reject(relayError(new Error(RELAUNCHED_REASON), "not-connected"), "lost");
      this.keepLost(id, p);
    }
    this.markRelaunched(fileKey, session);
  }

  /**
   * Another run of the file's plugin (a hello with nothing running, or one that replaced the
   * old run's socket) took the key: the jobs lost with the earlier run say so, and stay that
   * run's to take back (it may be a copy in another window) until their recovery window closes.
   */
  private markRelaunched(fileKey: string, session: string | undefined): void {
    if (session === undefined) return;
    for (const [id, kept] of this.lostPending) {
      const was = kept.pending;
      if (was.fileKey !== fileKey || was.session === undefined || was.session === session) {
        continue;
      }
      this.jobs.endLost(id, RELAUNCHED_REASON);
    }
  }

  /**
   * Resolve which connection to use.
   * - A known fileKey selects that connection.
   * - With `exact`, any other key is refused, relaunchCandidates included, and a connected key
   *   now held by another plugin session than `options.session` is refused too: a tool's
   *   follow-up requests name the file that answered its first one, and must never reach a
   *   different file.
   * - Any other key is forgiven only for a read (`isReadRequest`): a request that changes the
   *   file or the editor is refused, listing the connected files.
   * - For a read, the key of a file that disconnected: a durable or `-w` key is answered only by
   *   itself reconnecting (relaunchCandidates is empty for it), so it is refused. Any other key
   *   selects the one file with its name and editor that connected since (assumed to be it,
   *   relaunched); no single such file refuses.
   * - For a read, any other unknown fileKey: a `relay-` key is refused; any other falls back to
   *   the only connected file, or to the one file whose name matches (see matchFile), with a
   *   notice.
   * - With no fileKey, one connected file is used; several throw with a helpful message.
   */
  private resolveConnection(
    requestType: string,
    fileKey?: string,
    options: SendOptions = {}
  ): { entry: ConnectionEntry; notice?: string; matchedBy?: MatchedBy } {
    // Present but blank names no file; read as omitted it would reach the only open file.
    if (isBlankFileKey(fileKey)) throw relayError(new Error(BLANK_FILE_KEY), "validation");
    // A supplied session pins the call to one plugin run, so it is exact whatever `exact` says.
    if (options.session !== undefined && !options.exact) options = { ...options, exact: true };
    // Exact means "this file, by key": with no key, the sole-file default would be a guess.
    if (options.exact && !fileKey) {
      throw relayError(
        new Error(
          "Exact routing needs a fileKey, and none was given, so this request was not sent to a guessed file. Call the tool again; pass a fileKey from list_files if several files are open."
        ),
        "validation"
      );
    }
    // Every key lookup (connected, departed, relaunch, exactness) uses the trimmed key, as Code
    // Connect does; only the name match keeps the caller's own text (`requested`).
    const requested = fileKey;
    fileKey = fileKey?.trim();
    if (fileKey) {
      const exact = this.connections.get(fileKey);
      if (exact && options.session !== undefined) {
        // The key may have passed to another plugin session since the first answer: the
        // original closed and a copy holding the same stored id connected under it.
        if (exact.session !== options.session) {
          throw new Error(
            `${JSON.stringify(exact.fileName)} (fileKey: ${fileKey}) is now another plugin session than the one that answered this call's first request (the file was closed and reopened, or a copy took its key), so this request was not sent. Check the file with list_files, then call the tool again.`
          );
        }
      }
      if (exact) return { entry: exact, matchedBy: "key" };
      const available = this.listConnectedFiles();
      const listing = available.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ");
      const departed = this.departed.get(fileKey);
      if (options.exact) {
        const file = departed
          ? `${JSON.stringify(departed.fileName)} (fileKey: ${fileKey})`
          : `The file with fileKey "${fileKey}"`;
        throw new Error(
          `${file} is no longer connected, so this request was not sent to another file. Relaunch the relay plugin in that file, then call the tool again. ${
            available.length > 0
              ? `Connected files: ${listing}.`
              : "No files are currently connected."
          }`
        );
      }
      // Forgiveness is for reads alone. A request that changes the file or the editor (an edit,
      // the selection, the viewport) is never sent to a file the relay only guessed.
      if (!isReadRequest(requestType)) {
        const gone = departed
          ? `${JSON.stringify(departed.fileName)} (fileKey: ${fileKey}) disconnected. `
          : "";
        throw new Error(
          `${gone}No file is connected with fileKey "${fileKey}" right now, and ${requestType} changes the file or the editor, so the relay will not guess which file you meant (a stale key, a file's name or the only open file are forgiven for reads only). ${
            available.length > 0
              ? `Call list_files and pass the exact fileKey of the file to change. Connected files: ${listing}.`
              : "No files are currently connected. Open the relay plugin in the target file, then pass the exact fileKey from list_files."
          }`
        );
      }
      if (departed) {
        // A durable or -w key gets no candidates (it answers only to itself); any other key gets
        // the same-named files in its editor first seen after it left (relaunchCandidates).
        // Even a match is only assumed to be the same file, which is why only reads come this far.
        const departSeq = departed.departSeq ?? Number.POSITIVE_INFINITY;
        const relaunched = relaunchCandidates(fileKey, departed, [...this.connections.values()]);
        const name = JSON.stringify(departed.fileName);
        // After evictions from the first-connection cache, a candidate that looks new may be an
        // old file reconnecting. Then the order is unknown, and the guess is declined.
        const uncertain = relaunched.some((entry) =>
          this.orderUncertain(departSeq, entry.connectSeq)
        );
        if (relaunched.length === 1 && !uncertain) {
          const [entry] = relaunched;
          return {
            entry,
            matchedBy: "relaunch",
            notice: `Note: ${name} (fileKey: ${fileKey}) disconnected. ${name} (fileKey: ${entry.fileKey}) connected since, in the same editor, and is assumed to be the same file relaunched, so this read used it. Pass fileKey "${entry.fileKey}" next time if it is.`,
          };
        }
        const which =
          relaunched.length > 1
            ? ` Several connected files are named ${name}, so the relay cannot tell which one it is; call list_files and pass the right fileKey.`
            : uncertain
              ? ` The relay cannot tell whether the connected file named ${name} opened after it left; call list_files and pass the right fileKey.`
              : "";
        throw new Error(
          `${JSON.stringify(departed.fileName)} (fileKey: ${fileKey}) disconnected, so this call was not sent to another file. Relaunch the relay plugin in ${JSON.stringify(departed.fileName)}, then retry.${which} ${
            available.length > 0
              ? `Connected files: ${listing}.`
              : "No files are currently connected."
          }`
        );
      }
      // Never seen (or forgotten): an unknown relay- key is refused, others may fall back.
      // The caller's own text, so an exact displayed name still matches first.
      const { file, notice, error, by } = matchFile(available, requested!);
      if (error) throw new Error(error);
      const matched = file && this.connections.get(file.fileKey);
      if (matched) return { entry: matched, notice, ...(by ? { matchedBy: by } : {}) };
      const hint =
        available.length > 0
          ? ` Connected files: ${listing}. Call list_files and pass one of these fileKeys.`
          : " No files are currently connected. Open the relay plugin in the target file and retry.";
      throw new Error(`No plugin connected for fileKey "${fileKey}".${hint}`);
    }

    if (this.connections.size === 0) {
      throw relayError(
        new Error("No plugin connected. Open a Figma file and run the relay plugin."),
        "not-connected"
      );
    }

    if (this.connections.size === 1) {
      return { entry: this.connections.values().next().value! };
    }

    const files = this.listConnectedFiles();
    // The caller must name the file: an input to fix, not a missing plugin.
    throw relayError(
      new Error(
        `Multiple files connected. Specify a fileKey to choose which file to query. Connected files: ${files.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ")}. Use the list_files tool to see all connected files.`
      ),
      "validation"
    );
  }

  /** The leader's follower count changed: tell every plugin that asked. */
  setFollowerCount(count: number): void {
    if (count === this.followerCount) return;
    this.followerCount = count;
    for (const entry of this.connections.values()) {
      if (entry.wantsStatus) this.sendStatus(entry.ws);
    }
  }

  private sendStatus(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "relay-status", followers: this.followerCount }));
  }

  /** Expose this bridge's bounded completed-call history to the leader's status snapshot. */
  getActivity(): ActivityLog {
    return this.activity;
  }

  /** Return connection and latest-dispatch times for dashboard cards, without changing list_files. */
  describeConnections(): Array<
    ConnectedFile & { connectedAt: number; lastCallAt?: number; jobs: FileJobsStatus }
  > {
    return [...this.connections.values()].map((entry) => ({
      fileKey: entry.fileKey,
      fileName: entry.fileName,
      ...(entry.editorType ? { editorType: entry.editorType } : {}),
      connectedAt: entry.connectedAt,
      ...(entry.lastCallAt === undefined ? {} : { lastCallAt: entry.lastCallAt }),
      jobs: this.fileJobs(entry.fileKey),
    }));
  }

  /**
   * Jobs now, by state: running, queued, stalled and lost. Every job the relay still holds
   * counts, connected file or not: a job lost with its file's socket is exactly one to show.
   */
  jobCounts(): Record<"running" | "queued" | "stalled" | "lost", number> {
    const counts = { running: 0, queued: 0, stalled: 0, lost: 0 };
    for (const summary of this.jobs.list()) {
      if (summary.state in counts) counts[summary.state as keyof typeof counts] += 1;
    }
    return counts;
  }

  /** The file's running job (with its agent and progress) and how many jobs wait behind it. */
  private fileJobs(fileKey: string): FileJobsStatus {
    let running: FileJobsStatus["running"];
    let queued = 0;
    // The row of the connection the job's run is on now: a re-keyed run took it to its new key.
    for (const job of this.jobs.routedTo(fileKey)) {
      // Its queue moved on from a released job, which may hang forever: the next one runs.
      if (job.released) continue;
      if (job.state === "queued") queued += 1;
      else if (!running && (job.state === "running" || job.state === "stalled")) {
        running = {
          jobId: job.jobId,
          tool: job.tool,
          ...(job.agent ? { agent: job.agent } : {}),
          ...(job.progress ? { progress: job.progress } : {}),
        };
      }
    }
    return { ...(running ? { running } : {}), queued };
  }

  /**
   * The keys of files the bridge saw disconnect (within the hour): the same record it refuses a
   * departed key with. Code Connect reads it to tell a closed session from an unknown key.
   */
  departedKeys(): string[] {
    return this.departed.keys();
  }

  /**
   * Return public file identities and editor types, omitting dashboard timing fields. With
   * `withSessions`, each file also carries its plugin `session`: an internal listing for a tool
   * that dispatches against it (search's fan-out), never shown by list_files.
   */
  listConnectedFiles(withSessions = false): ListedFile[] {
    return [...this.connections.values()].map((entry) => ({
      fileKey: entry.fileKey,
      fileName: entry.fileName,
      ...(entry.editorType ? { editorType: entry.editorType } : {}),
      ...(entry.pluginVersion ? { pluginVersion: entry.pluginVersion } : {}),
      ...(entry.build ? { build: entry.build } : {}),
      ...(entry.durable === undefined ? {} : { durable: entry.durable }),
      ...(entry.keyReason ? { keyReason: entry.keyReason } : {}),
      ...(entry.hasNotes === undefined ? {} : { hasNotes: entry.hasNotes }),
      ...(withSessions && entry.session !== undefined ? { session: entry.session } : {}),
    }));
  }

  /**
   * Answer a LOCAL_TOOLS call from the bridge's own state. Jobs outlive a disconnect, so
   * `get_job` never needs its file to be connected.
   */
  async handleLocal(
    tool: string,
    params: Record<string, unknown> | undefined,
    fileKey?: string,
    options: SendOptions = {}
  ): Promise<BridgeResponse> {
    const requestId = "";
    if (tool === "list_files") {
      return { type: tool, requestId, data: this.listConnectedFiles() };
    }
    if (tool === "cancel_job") return this.cancelJob(params?.jobId, fileKey);
    let jobId = typeof params?.jobId === "string" && params.jobId ? params.jobId : undefined;
    const requestKey =
      typeof params?.requestKey === "string" && params.requestKey ? params.requestKey : undefined;
    if (jobId !== undefined && requestKey !== undefined) {
      return {
        type: tool,
        requestId,
        error:
          "Pass jobId or requestKey, not both: jobId reads that job; requestKey (with fileKey) finds the job a call with that key started.",
      };
    }
    // Says which file a requestKey given by name or stale key was resolved to.
    let keyNotice: string | undefined;
    /** The key a requestKey was looked up under. */
    let askedKey: string | undefined;
    // By requestKey: the file's newest job a call with that key started (a retry's way back to
    // its job when it has no jobId); the file need not be connected.
    if (jobId === undefined && requestKey !== undefined) {
      if (!fileKey) {
        return {
          type: tool,
          requestId,
          error:
            "get_job with requestKey needs the fileKey the call went to: keys are per file. Pass fileKey (list_files shows the open files).",
        };
      }
      // The exact key first: a record outlives its file's connection. A `relay-` key names one
      // document, so with no record there is nothing else to resolve it to; any other key may
      // be a name or a stale key, resolved as the other tools do.
      let key: string | undefined = fileKey.trim();
      // `storedJobOf` is a tool asking for its own call's job: never another file's.
      const forgiving = options.storedJobOf === undefined && !/^relay-/.test(key);
      if (forgiving && !this.jobs.findByKey(key, requestKey)) {
        try {
          ({ key, notice: keyNotice } = this.jobsFileKey(fileKey));
        } catch (err) {
          return { type: tool, requestId, error: (err as Error).message };
        }
      }
      const found = key === undefined ? undefined : this.jobs.findByKey(key, requestKey);
      const otherTool = options.storedJobOf !== undefined && found?.tool !== options.storedJobOf;
      if (!found || found.state === "expired" || otherTool) {
        const expired = found && !otherTool ? found : undefined;
        return {
          type: tool,
          requestId,
          data: {
            state: "none",
            requestKey,
            message: expired
              ? `Job ${expired.jobId}, which this requestKey started, has expired: the relay drops a job's record 30 minutes after it finished or was given up. ${expiredNext(expired)}`
              : `No job in this file has this requestKey: the call never reached this relay, or its record is gone (removed, or the relay restarted since). If the call may have been sent, ${MAY_STILL_RUN}`,
          },
          ...(keyNotice ? { notice: keyNotice } : {}),
        };
      }
      jobId = found.jobId;
      askedKey = key;
    }
    if (jobId === undefined) {
      try {
        const { key, notice } = this.jobsFileKey(fileKey);
        const all = this.jobs.list(key, (k) => this.connections.get(k));
        return {
          type: tool,
          requestId,
          data: { total: all.length, jobs: all.slice(-LIST_LIMIT).reverse() },
          ...(notice ? { notice } : {}),
        };
      } catch (err) {
        return { type: tool, requestId, error: (err as Error).message };
      }
    }
    const waitMs = Math.min(
      typeof params?.waitMs === "number" ? params.waitMs : 0,
      this.waitLimitMs - GET_JOB_WAIT_MARGIN_MS
    );
    let record;
    try {
      record = waitMs > 0 ? await this.jobs.waitFor(jobId, waitMs) : this.jobs.get(jobId);
    } catch {
      record = undefined;
    }
    if (!record) {
      return { type: tool, requestId, data: { state: "lost", reason: LOST_REASON } };
    }
    const {
      response,
      paramsHash: _paramsHash,
      movedTo: _movedTo,
      delivered: _d,
      endedAt: _e,
      lostTrack: _l,
      ...view
    } = record;
    const reason = reasonNow(record);
    // Its caller now has the result.
    if (response) this.jobs.markDelivered(jobId);
    // Whose node ids a stored outcome holds, when not simply the open file's.
    const notice =
      (response || record.resultDropped ? this.jobRunNotice(record, askedKey) : undefined) ??
      keyNotice;
    const running =
      record.state === "running" || record.state === "stalled" || record.state === "queued"
        ? {
            elapsedMs: this.jobs.time() - (record.startedAt ?? record.createdAt),
            message: `${record.state === "queued" ? `Waiting in Figma ${queuedLine(record)}` : "Still running in Figma"}${record.state === "stalled" ? " (no progress reported for 2 minutes; this is not a failure)" : ""}.${record.cancelRequested ? ` ${CANCEL_REQUESTED_LINE}` : ""} Do not re-run it; call get_job again with this jobId.`,
          }
        : {};
    return {
      type: tool,
      requestId,
      data: {
        ...view,
        // The key its run is on now, for follow-up calls; the one it was sent to, if it moved.
        fileKey: routeKey(record),
        ...(record.movedTo ? { sentToFileKey: record.fileKey } : {}),
        ...(reason === undefined ? {} : { reason }),
        ...running,
        ...(record.state === "lost" ? { message: lostNext(record) } : {}),
        ...(record.state === "expired" ? { message: expiredNext(record) } : {}),
        ...(response?.error === undefined ? {} : { error: response.error }),
        // A failed or cancelled job's full change record; a success carries it in data.changes.
        ...(response?.changes === undefined ? {} : { changes: response.changes }),
        ...(response && response.error === undefined ? { data: response.data } : {}),
        ...(record.resultDropped ? { message: RESULT_DROPPED_MESSAGE } : {}),
      },
      ...(notice ? { notice } : {}),
    };
  }

  /**
   * Stop a running job: ask the job's file to cancel it. A confirmed cancel marks the job
   * `cancelRequested` and leaves it running: the script stops only if it pauses (about 20 ms)
   * between batches and then calls figma, and its answer then settles the job (see sendWithParams' resolve). A finished job
   * answers with its state unchanged; the plugin is only asked about a job still running here.
   */
  private async cancelJob(rawJobId: unknown, fileKey?: string): Promise<BridgeResponse> {
    const type = "cancel_job";
    const requestId = "";
    if (typeof rawJobId !== "string" || rawJobId === "") {
      return { type, requestId, error: "cancel_job requires a jobId. Call get_job to list jobs." };
    }
    const jobId = rawJobId;
    const answer = (
      state: string,
      message: string,
      extra: Record<string, unknown> = {}
    ): BridgeResponse => ({
      type,
      requestId,
      data: { jobId, state, ...extra, message },
    });
    const visible = (job: JobRecord | undefined): string =>
      job ? (job.state === "stalled" ? "running" : job.state) : "lost";
    const record = this.jobs.get(jobId);
    if (!record) return answer("lost", LOST_REASON);
    // The jobId is enough, but a file named beside it must be the job's: one of the two is
    // wrong otherwise, and guessing could stop another file's work.
    const asked = fileKey?.trim();
    if (asked && !this.namesJobsRun(record, asked)) {
      const key = routeKey(record);
      const pass = this.namesJobsRun(record, key)
        ? `fileKey ${JSON.stringify(key)}, or none`
        : "no fileKey";
      return {
        type,
        requestId,
        error: `Job ${jobId} was sent to ${JSON.stringify(record.fileName)} (now fileKey ${JSON.stringify(key)}). ${JSON.stringify(asked)} names another file, another run of the plugin or several open files, so no cancel was sent. Check the jobId with get_job; to cancel this job, pass ${pass}.`,
      };
    }
    if (FINISHED_STATES.has(record.state)) {
      return answer(record.state, await this.cancelFinished(record));
    }

    // The job's own plugin session: a run that took its key since (a relaunch, or an older
    // plugin replacing a socket still closing) must never receive this cancel.
    const route = this.pending.get(jobId) ?? this.lostPending.get(jobId)?.pending;
    const session = route?.session;
    this.cancelsSent.add(jobId);
    // The plugin's word on the cancel, on time or late: only `cancelled` puts it on the job.
    const recordOutcome = (outcome: unknown): void => {
      if (outcome === "cancelled") this.jobs.requestCancel(jobId);
      else this.cancelsSent.delete(jobId);
    };
    const watch: SendWatch = {
      stage: "unsent",
      onLate: (late) => recordOutcome((late.data as { outcome?: unknown } | undefined)?.outcome),
    };
    let reply: BridgeResponse;
    try {
      reply = await this.sendWithParams(
        "cancel_job",
        undefined,
        { jobId },
        // Where its run is now: a run the relay re-keyed took its jobs to its new key.
        route?.fileKey ?? record.fileKey,
        undefined,
        { kind: "local" },
        // Only the job's own file and run: no forgiving lookup, no other plugin session.
        {
          exact: true,
          timeoutMs: CANCEL_TIMEOUT_MS,
          ...(session === undefined ? {} : { session }),
        },
        watch
      );
    } catch (err) {
      const now = this.jobs.get(jobId);
      // A file that disconnected has already failed its jobs as lost: say so.
      if (now && FINISHED_STATES.has(now.state)) {
        // A lost job may still be cancelled by its late answer: keep the cancel on record.
        if (now.state !== "lost" || watch.stage === "unsent") this.cancelsSent.delete(jobId);
        const why = now.reason ?? `Job ${jobId} already ${now.state}.`;
        if (now.state !== "lost") return answer(now.state, why);
        const cancel =
          watch.stage === "unsent"
            ? "The cancel could not be sent."
            : "Whether the cancel arrived is not known.";
        return answer(now.state, `${why} ${cancel} ${lostNext(now)}`);
      }
      if (watch.stage === "unsent") {
        this.cancelsSent.delete(jobId);
        return {
          type,
          requestId,
          error: `The cancel for job ${jobId} could not be sent: ${(err as Error).message} The job is unchanged; call get_job to check on it.`,
        };
      }
      // From here the cancel may arrive, or have arrived, but the plugin has not said so: it
      // stays in `cancelsSent`, and the job shows no cancel until the plugin confirms one.
      const state = visible(now);
      if ((err as Error).message.startsWith(CANCEL_BUSY_MESSAGE)) {
        return answer(
          state,
          watch.stage === "written" ? CANCEL_BUSY_MESSAGE : CANCEL_UNWRITTEN_MESSAGE
        );
      }
      // The job is still followed: its run reconnected, or the wait was cut short.
      return answer(
        state,
        `The connection dropped before the plugin confirmed the cancel, so whether it arrived is not known. The job reads ${state}: call get_job to see whether it stops, and cancel again if it does not.`
      );
    }
    if (reply.error !== undefined) {
      this.cancelsSent.delete(jobId);
      return { type, requestId, error: reply.error };
    }

    const confirmed = reply.data as { outcome?: unknown; message?: unknown } | undefined;
    recordOutcome(confirmed?.outcome);
    // Re-read: the job may have finished while the plugin was answering.
    const now = this.jobs.get(jobId);
    const state = visible(now);
    if (confirmed?.outcome === "cancelled") {
      // Waiting in the queue: it never started, so nothing was changed.
      if (state === "queued") {
        return answer(
          state,
          typeof confirmed.message === "string" && /Nothing was changed/.test(confirmed.message)
            ? confirmed.message
            : REMOVED_FROM_QUEUE_MESSAGE,
          { cancelRequested: true }
        );
      }
      if (state === "running") {
        return answer(state, CANCEL_SENT_MESSAGE, { cancelRequested: true });
      }
      if (state === "cancelled") return answer(state, now?.reason ?? CANCELLED_MESSAGE);
      if (now && now.endedAt === undefined) return answer(state, await this.cancelFinished(now));
      return answer(state, `Job ${jobId} is ${state}. ${CANCEL_TOO_LATE_NOTE}`);
    }
    return answer(
      state,
      typeof confirmed?.message === "string" ? confirmed.message : `Job ${jobId} is ${state}.`
    );
  }

  /**
   * cancel_job's answer for a job the relay no longer follows. Once the plugin has answered there
   * is nothing left to stop. Otherwise the relay only gave up on it (a ceiling, a disconnect), and
   * its script may still be editing: it is asked to stop if its run can be reached.
   */
  private async cancelFinished(job: JobRecord): Promise<string> {
    const { jobId, state } = job;
    if (job.endedAt !== undefined) {
      return `Job ${jobId} already ${state}; there is nothing to cancel.`;
    }
    if (editsNothing(job)) {
      return `Job ${jobId} already ${state}. A search cannot be stopped, and it changes nothing.`;
    }
    const recoverable = this.lostPending.has(jobId);
    const sent = await this.cancelGivenUp(job, recoverable);
    const cancel =
      sent !== "no"
        ? `${sent === "sent" ? "A cancel has been sent to it" : "A cancel may have reached it (the connection did not say whether it went out)"}, which a script obeys only if it pauses (about 20 ms) between batches and then calls figma.`
        : `No cancel could be sent: the relay cannot reach the plugin run that has it${recoverable ? " (if get_job shows the job running again within 5 minutes, call cancel_job then)" : ""}.`;
    return `The relay stopped following job ${jobId} (${state}) without hearing that its script ended. ${cancel} ${MAY_STILL_RUN}`;
  }

  /**
   * A progress frame's `waitingBehind`, kept only for a job this relay has: the plugin can still
   * be running one from before a relay restart, which get_job could not look up.
   */
  private waitingBehind(value: unknown): { waitingBehind?: { jobId: string; tool: string } } {
    const v = value as { jobId?: unknown; tool?: unknown } | null | undefined;
    if (!v || typeof v !== "object") return {};
    if (typeof v.jobId !== "string" || typeof v.tool !== "string") return {};
    if (!this.jobs.get(v.jobId)) return {};
    return { waitingBehind: { jobId: v.jobId, tool: v.tool.slice(0, 80) } };
  }

  /**
   * Whether `asked` (a file key or name) means the job's own run and nothing else. A key the job
   * had can belong to a copy or a relaunch by now, and open files can share a name.
   */
  private namesJobsRun(job: JobRecord, asked: string): boolean {
    const isItsRun = (entry: ConnectionEntry): boolean =>
      job.session === undefined ? entry.fileKey === routeKey(job) : entry.session === job.session;
    const holder = this.connections.get(asked);
    if (holder) return isItsRun(holder);
    if (jobKeys(job).includes(asked)) return true;
    if (asked !== job.fileName.trim()) return false;
    return [...this.connections.values()]
      .filter((entry) => entry.fileName.trim() === asked)
      .every(isItsRun);
  }

  /** Ask the run of a job the relay no longer follows to stop; whether the cancel left. */
  private async cancelGivenUp(job: JobRecord, recoverable: boolean): Promise<CancelDelivery> {
    const gone = this.expiredLost.get(job.jobId);
    if (gone) return this.retryExpiredCancel(job.jobId, gone);
    const key = routeKey(job);
    if (job.session === undefined || this.connections.get(key)?.session !== job.session) {
      return "no";
    }
    // Its late answer may still settle it: as cancelled, if the cancel got there.
    if (recoverable) this.cancelsSent.add(job.jobId);
    const sent = await this.sendCeilingCancel(job.jobId, key, job.session);
    if (sent === "no") this.cancelsSent.delete(job.jobId);
    return sent;
  }

  /**
   * The key whose jobs to list. A key the store already knows wins (jobs outlive a disconnect);
   * otherwise the same lookup as the other tools, notice included.
   */
  private jobsFileKey(fileKey?: string): { key?: string; notice?: string } {
    // Keys are compared trimmed, as dispatch does (a name match trims too).
    const trimmed = fileKey?.trim();
    if (!fileKey || !trimmed) return { key: fileKey };
    if (this.connections.has(trimmed) || this.jobs.list(trimmed).length > 0) {
      return { key: trimmed };
    }
    // Nothing open to resolve it to: the key is looked up as given (and finds no record).
    if (this.connections.size === 0) return { key: fileKey };
    // A job record is read like any other read: a disconnected durable key answers only to
    // itself, and a stale key or a name is forgiven by the same rules, with the same notice.
    const { entry, notice } = this.resolveConnection(JOB_LOOKUP_AS, fileKey);
    return { key: entry.fileKey, notice };
  }

  /** Send a local request without params or an agent label, using the normal activity tracking. */
  send(requestType: string, nodeIds?: string[], fileKey?: string): Promise<BridgeResponse> {
    return this.sendWithParams(requestType, nodeIds, undefined, fileKey);
  }

  /**
   * Dispatch to the selected file and record one outcome, including timeout or disconnect errors.
   * Agent labels travel to the plugin; origin metadata stays in the leader's activity history.
   * `watch` follows an untracked request past its answer: how far it got, and a late answer.
   */
  sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    agent?: string,
    origin: CallOrigin = { kind: "local" },
    options: SendOptions = {},
    watch?: SendWatch
  ): Promise<BridgeResponse> {
    // The activity log (the dashboard) and the jobs name the public tool (run_script
    // with fonts is still a run_script job); dispatch keeps the wire name.
    const jobTool = publicToolName(requestType);
    const log: LogAs = {
      label: options.label ?? jobTool,
      record: options.record,
      historyAs: options.historyAs,
    };
    const tracked = JOB_TRACKED_TOOLS.has(jobTool);
    // A handler that rewrites its payload may name the call itself (import_html_layers: the
    // agent's params plus the source file's hash), so a retry whose images loaded differently is
    // still the same call, and ~80 MB of layers is never hashed. The plugin never sees it.
    const suppliedHash = params?.[RELAY_PARAMS_HASH];
    if (params && RELAY_PARAMS_HASH in params) {
      const { [RELAY_PARAMS_HASH]: _supplied, ...rest } = params;
      params = rest;
    }
    return new Promise((resolveCall, rejectCall) => {
      // A tracked call that repeats a requestKey is answered from its first job, never re-sent.
      const requestKey =
        tracked && typeof params?.requestKey === "string" ? params.requestKey : undefined;
      const paramsHash =
        requestKey === undefined
          ? ""
          : typeof suppliedHash === "string"
            ? suppliedHash
            : canonicalParamsHash(params, nodeIds);
      // A retry naming the exact file key finds its job even while that file is disconnected (a
      // lost job's retry usually is): the answer comes from the record, so no socket is needed.
      // Not for a call pinned to a plugin session: the pin is checked against the connection
      // first (below), so a copy that took the key never gets the original's answer.
      const exactKey = fileKey?.trim();
      if (requestKey !== undefined && exactKey && options.session === undefined) {
        const known = this.keyedAnswer(jobTool, exactKey, requestKey, paramsHash);
        if (known) {
          resolveCall(this.storedReply(known, log, origin, { key: exactKey }));
          return;
        }
      }
      // Asked for the stored answer only: with none, nothing is sent.
      if (options.storedOnly) {
        resolveCall({
          type: requestType,
          requestId: "",
          code: NO_STORED_JOB_CODE,
          error: `No stored ${jobTool} job has requestKey "${requestKey ?? ""}" in file ${exactKey ?? "(none)"}; nothing was sent.`,
        });
        return;
      }

      let entry: ConnectionEntry;
      let notice: string | undefined;
      let matchedBy: MatchedBy | undefined;
      try {
        ({ entry, notice, matchedBy } = this.resolveConnection(requestType, fileKey, options));
      } catch (err) {
        // Untagged, it is about which file is open; the rest name the input to fix.
        const kind = (err as { errorKind?: ErrorKind }).errorKind ?? "not-connected";
        relayError(err as Error, kind);
        this.activity.start(
          log.label,
          origin,
          null,
          log
        )((err as Error).message, {
          errorKind: kind,
        });
        rejectCall(err);
        return;
      }

      // The same stored-answer check for a file found by name or as the only one connected.
      const known =
        requestKey === undefined
          ? undefined
          : this.keyedAnswer(jobTool, entry.fileKey, requestKey, paramsHash);
      // A call pinned to a plugin session gets only that session's job: an earlier session's
      // answer would be passed off as this one's (it was closed and reopened, or a copy took
      // the key since).
      const otherSession =
        known !== undefined &&
        options.session !== undefined &&
        known.job.session !== undefined &&
        known.job.session !== options.session;
      if (known && !otherSession) {
        resolveCall(
          this.storedReply(known, log, origin, {
            key: entry.fileKey,
            session: entry.session,
            notice,
            matchedBy,
          })
        );
        return;
      }

      // Every way this promise settles goes through these two, so each call is
      // logged exactly once, timeouts and disconnects included.
      const finish = this.activity.start(
        log.label,
        origin,
        { fileKey: entry.fileKey, fileName: entry.fileName },
        log
      );
      // `bridgeNotice` is the relay's own note (a cancel that came too late), unlike a notice in
      // the plugin's reply, which is dropped.
      const resolveLogged = (
        plugin: BridgeResponse,
        how?: FinishHow,
        bridgeNotice?: string
      ): void => {
        // A refused image hash is only create_image's first try: the bytes that follow are the call.
        const interim = jobTool === "create_image" && plugin.code === "image-missing";
        finish(plugin.error, interim ? { ...how, interim } : how);
        // Named by the bridge, not the plugin: the file this request was actually sent to, its
        // plugin session, and how the request's fileKey found it. Routing metadata comes only
        // from the bridge's own decision: a plugin reply's notice, matchedBy or session is
        // dropped, never passed on. Its data and error are kept.
        const {
          notice: _pluginNotice,
          matchedBy: _pluginMatchedBy,
          session: _pluginSession,
          ...fromPlugin
        } = plugin as BridgeResponse & Record<string, unknown>;
        const resp: BridgeResponse = {
          ...fromPlugin,
          type: plugin.type,
          requestId: plugin.requestId,
          fileKey: entry.fileKey,
          fileName: entry.fileName,
          ...(entry.session === undefined ? {} : { session: entry.session }),
          ...(matchedBy ? { matchedBy } : {}),
        };
        const notes = [notice, bridgeNotice].filter((n): n is string => n !== undefined);
        if (notes.length === 0) return resolveCall(resp);
        // The error text survives the follower hop, so the routing notice rides in it too.
        resolveCall({
          ...resp,
          notice: notes.join("\n\n"),
          ...(resp.error && notice
            ? {
                error: `${resp.error}

${notice}`,
              }
            : {}),
        });
      };
      // A failure after the file was chosen still names it, so a tool can stay on that file.
      // A rejection is always the relay's own error (a plugin's answer resolves), so it carries
      // its kind on to the caller, who acts on that and on a structured code, not on the text.
      const rejectLogged = (err: Error, kind: ErrorKind = relayKind(err), lost?: boolean): void => {
        finish(err.message, { errorKind: kind, ...(lost ? { lost } : {}) });
        relayError(err, kind);
        const file = {
          fileKey: entry.fileKey,
          fileName: entry.fileName,
          matchedBy,
          ...(entry.session === undefined ? {} : { session: entry.session }),
        };
        if (!notice) return rejectCall(withFile(err, file));
        const { code } = err as Error & { code?: unknown };
        const withNotice = Object.assign(
          relayError(
            new Error(`${err.message}

${notice}`),
            kind
          ),
          typeof code === "string" ? { code } : {}
        );
        withNotice.cause = err;
        rejectCall(withFile(withNotice, file));
      };
      const conn = entry.ws;

      if (known && otherSession) {
        rejectLogged(
          new Error(
            `requestKey "${requestKey}" belongs to job ${known.job.jobId}, which another plugin session of ${JSON.stringify(entry.fileName)} ran (the file was closed and reopened, or a copy took its key), so its answer is not this session's and nothing was sent.${beforeOtherCall(known.job)} Check the file with list_files, then call the tool again with a new requestKey.`
          ),
          "validation"
        );
        return;
      }
      // Keys are per file, so a keyed edit with no fileKey went to whichever file was the only
      // one connected. If another file's job holds the key, this is most likely that job's retry
      // after its file closed: running it here would make the edit twice, in two files.
      if (requestKey !== undefined && !exactKey && jobTool !== "search_design_system") {
        const now = this.jobs.time();
        const elsewhere = this.jobs
          .findByKeyElsewhere(entry.fileKey, requestKey)
          .find((job) => !keyIsFree(job, now));
        if (elsewhere) {
          const runKey = routeKey(elsewhere);
          rejectLogged(
            new Error(
              `requestKey "${requestKey}" belongs to job ${elsewhere.jobId}, which ran in file ${JSON.stringify(elsewhere.fileName)} (fileKey ${JSON.stringify(runKey)}), not in ${JSON.stringify(entry.fileName)}, the only file connected now; nothing was sent.${beforeOtherCall(elsewhere)} To repeat that job, pass fileKey ${JSON.stringify(runKey)}. To run this call in ${JSON.stringify(entry.fileName)}, pass its fileKey ${JSON.stringify(entry.fileKey)} with a new requestKey.`
            ),
            "validation"
          );
          return;
        }
      }
      // The last check, on the socket itself: an older plugin would drop a newer parameter
      // (targetNodeId makes a rectangle, `use` runs the script without its helpers). Refused
      // before anything is sent, so it is a validation refusal a caller may act on.
      const tooOld = socketRefusal(requestType, params, entry);
      if (tooOld) {
        rejectLogged(new Error(tooOld), "validation");
        return;
      }

      // The key is the relay's own: the plugin never needs it.
      if (requestKey !== undefined) {
        const { requestKey: _own, ...forwarded } = params!;
        params = forwarded;
      }

      if (conn.readyState !== WebSocket.OPEN) {
        rejectLogged(relayError(new Error("Plugin not connected"), "not-connected"));
        return;
      }

      // Connection state outlives the bounded completed-call log, and updates
      // when a request leaves rather than when concurrent calls finish.
      entry.lastCallAt = Date.now();

      const requestId = this.nextId();
      // One start time for the record, the wire's startBy, the ceiling and every cap check.
      const startedAt = this.jobs.time();
      let answered = false;
      if (tracked) {
        this.jobs.create({
          createdAt: startedAt,
          jobId: requestId,
          tool: jobTool,
          fileKey: entry.fileKey,
          fileName: entry.fileName,
          ...(agent ? { agent } : {}),
          ...(requestKey === undefined ? {} : { requestKey }),
          ...(entry.session === undefined ? {} : { session: entry.session }),
          paramsHash,
          preview: jobPreview(jobTool, params),
        });
      }
      // A tracked job also records how the call ended; a call already answered `running`
      // keeps only the job record, because the caller has its answer. The call history gets
      // that job's end (`jobEnded`), once, timed from the call's start.
      const resolve = (resp: BridgeResponse): void => {
        let cancelled = false;
        let bridgeNotice: string | undefined;
        // A caller still waiting gets this answer itself: it counts as read from the start.
        const delivered = !answered;
        if (tracked) {
          // The plugin's own cancel answer ends the job as cancelled, in the relay's words, even
          // when the relay no longer knows of a cancel (its confirmation was lost in a reconnect).
          // Any other answer, with a cancel confirmed or sent, means the script got there first.
          // Only the plugin's code counts, never the words: a script can throw either message
          // after changing the file.
          const sent = this.cancelsSent.delete(requestId);
          const cancelling = sent || this.jobs.get(requestId)?.cancelRequested === true;
          if (
            resp.error !== undefined &&
            resp.code === NOT_STARTED_CODE &&
            CANCELLED_BEFORE_START.test(resp.error)
          ) {
            cancelled = true;
            this.jobs.settle(requestId, resp, { cancelled: resp.error, delivered });
          } else if (
            resp.error !== undefined &&
            resp.code === CANCELLED_CODE &&
            CANCELLED_BY_REQUEST.test(resp.error)
          ) {
            // The relay's words, then the plugin's line of what the script changed before it
            // stopped; a released job's changes can't be listed, so its note stands instead.
            const released = releasedNote(resp.changes);
            const message =
              released !== undefined
                ? CANCELLED_RELEASED_MESSAGE
                : ranBesideReleased(resp.changes)
                  ? CANCELLED_OVERLAPPED_MESSAGE
                  : CANCELLED_MESSAGE;
            const changesLine =
              released === undefined
                ? (/\nChanges: [^\n]*/.exec(resp.error)?.[0] ?? "")
                : released && `\n${released}`;
            resp = { ...resp, error: `${message}${changesLine}` };
            cancelled = true;
            this.jobs.settle(requestId, resp, { cancelled: message, delivered });
          } else {
            this.jobs.settle(requestId, resp, {
              ...(cancelling ? { note: CANCEL_TOO_LATE_NOTE } : {}),
              delivered,
            });
            // A caller still waiting hears it too, beside the result rather than inside it.
            if (cancelling && resp.error === undefined) bridgeNotice = CANCEL_TOO_LATE_NOTE;
          }
        }
        if (answered) {
          finish.jobEnded(resp.error, { cancelled });
          return;
        }
        answered = true;
        resolveLogged(resp, { cancelled }, bridgeNotice);
      };
      const reject = (err: Error, state?: "failed" | "lost"): void => {
        // Read before a lost job's error is reworded below.
        const kind = relayKind(err);
        const endState = state ?? (answered ? "lost" : "failed");
        const lost = tracked && endState === "lost";
        if (tracked) {
          // A job lost with its socket may still be cancelled by its late answer.
          if (state !== "lost") this.cancelsSent.delete(requestId);
          this.jobs.fail(requestId, endState, err.message);
          if (state === "lost") {
            err = new Error(
              `${err.message} (job ${requestId}; call get_job: it may still finish if the plugin reconnects)`
            );
          }
        }
        if (answered) {
          // A lost job is recorded as lost; its late answer, if any, is not recorded again.
          finish.jobEnded(err.message, { errorKind: kind, ...(lost ? { lost } : {}) });
          return;
        }
        answered = true;
        rejectLogged(err, kind, lost);
      };

      const request: BridgeRequest = {
        type: requestType,
        requestId,
      };
      if (nodeIds && nodeIds.length > 0) {
        request.nodeIds = nodeIds;
      }
      if (agent) {
        request.agent = agent;
      }
      if (params && Object.keys(params).length > 0) {
        request.params = params;
      }
      // A caller without job tools gets the full limit: it can't come back for the result.
      const jobWaitMs = options.noJobTools ? FULL_WAIT_MS : this.waitLimitMs;
      const waitMs = tracked ? jobWaitMs : (options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      request.waitBudgetMs = waitMs;
      // Same machine, same clock: the plugin compares this to its own Date.now().
      if (!tracked) request.deadlineAt = Date.now() + waitMs;
      // A tracked job may wait in the plugin's queue, but never start past the 60-minute cap.
      else request.startBy = startedAt + ABSOLUTE_CEILING_MS;

      const timeout = setTimeout(() => {
        if (!tracked) {
          this.pending.delete(requestId);
          if (watch?.onLate) this.awaitLate(requestId, entryPending, watch.onLate);
          // A cancel waits on the script's next await, not on a 3-minute call: say that.
          reject(
            relayError(
              new Error(
                requestType === "cancel_job"
                  ? CANCEL_BUSY_MESSAGE
                  : timeoutMessage(requestType, requestId)
              ),
              "timeout"
            )
          );
          return;
        }
        // The pending entry stays: the plugin's late answer settles the job.
        if (answered) return;
        answered = true;
        const now = this.jobs.get(requestId);
        if (options.noJobTools) {
          rejectLogged(relayError(new Error(noJobToolsMessage(requestId)), "timeout"));
          return;
        }
        resolveLogged(
          {
            type: requestType,
            requestId,
            data: {
              ...(now?.state === "queued"
                ? { state: "queued", queuePosition: now.progress?.queuePosition }
                : { state: "running" }),
              jobId: requestId,
              elapsedMs: this.jobs.time() - startedAt,
              message: stillInFigma(requestId, now),
              ...(now?.cancelRequested ? { cancelRequested: true } : {}),
            },
          },
          // Not the call's outcome: the history records the job's end when it comes.
          { running: true }
        );
      }, waitMs);

      const entryPending: PendingRequest = {
        resolve,
        reject,
        timeout,
        ws: conn,
        fileKey: entry.fileKey,
        type: requestType,
        ...(entry.session === undefined ? {} : { session: entry.session }),
        ...(tracked ? { capAt: startedAt + ABSOLUTE_CEILING_MS } : {}),
      };
      if (tracked) {
        // The job fails at 15 minutes from its start, or, while it keeps reporting progress, once
        // that has been quiet for the stall window. Nothing runs past ABSOLUTE_CEILING_MS.
        const checkCeiling = (): void => {
          // The timer was set for 15 minutes from the start, so that much has passed. Past it,
          // the job lives only while progress is fresh, and never beyond the absolute cap.
          const job = this.jobs.get(requestId);
          const lastProgressAt = this.jobs.quietSince(requestId);
          // The 60-minute cap counts from when the call was sent and comes first: neither a late
          // start nor fresh progress moves it.
          const untilAbsolute = startedAt + ABSOLUTE_CEILING_MS - this.jobs.time();
          const pastAbsolute = untilAbsolute <= 0;
          if (!pastAbsolute) {
            // A job waiting in the queue is not running: only the 60-minute cap ends it.
            if (job?.state === "queued") {
              entryPending.ceiling = setTimeout(checkCeiling, untilAbsolute);
              return;
            }
            if (job?.ranFrom !== undefined) {
              // The 15 minutes count from when it began to run, not from when it joined the queue.
              const untilLimit = job.ranFrom + HARD_CEILING_MS - this.jobs.time();
              if (untilLimit > 0) {
                entryPending.ceiling = setTimeout(
                  checkCeiling,
                  Math.min(untilLimit, untilAbsolute)
                );
                return;
              }
            }
            const remaining =
              lastProgressAt === undefined
                ? 0
                : Math.min(lastProgressAt + STALL_MS - this.jobs.time(), untilAbsolute);
            if (remaining > 0) {
              entryPending.ceiling = setTimeout(checkCeiling, remaining);
              return;
            }
          }
          this.pending.delete(requestId);
          this.dropLost(requestId);
          this.cancelsSent.delete(requestId);
          const reason =
            job?.state === "queued"
              ? QUEUED_CAP_REASON
              : pastAbsolute
                ? absoluteCapReason(startedAt, job?.ranFrom, this.jobs.time())
                : ceilingReason(job?.ranFrom ?? startedAt, lastProgressAt, this.jobs.time());
          this.jobs.fail(requestId, "failed", reason);
          if (answered) finish.jobEnded(reason, { errorKind: "timeout" });
          // Where the job's run is now: a re-keyed run took the call to its new key.
          this.keepCeilingCancel(
            requestId,
            entryPending.fileKey,
            entryPending.session,
            entryPending.type
          );
          // Never reached the wait limit (cannot happen with these constants): still answer.
          if (!answered) {
            reject(relayError(new Error(timeoutMessage(requestType, requestId)), "timeout"));
          }
        };
        entryPending.ceiling = setTimeout(checkCeiling, HARD_CEILING_MS);
        entryPending.checkCeiling = () => {
          clearTimeout(entryPending.ceiling);
          checkCeiling();
        };
        entryPending.rescheduleCeiling = (ms) => {
          clearTimeout(entryPending.ceiling);
          entryPending.ceiling = setTimeout(checkCeiling, Math.max(0, ms));
        };
      }
      this.pending.set(requestId, entryPending);

      if (watch) watch.stage = "handed";
      conn.send(JSON.stringify(request), (err) => {
        if (err) {
          if (watch) watch.stage = "unsent";
          clearTimeout(timeout);
          clearTimeout(entryPending.ceiling);
          this.pending.delete(requestId);
          // The socket would not take the request: it is closing or gone.
          reject(relayError(err, "not-connected"));
          return;
        }
        if (watch) watch.stage = "written";
        watch?.onWritten?.();
      });
    });
  }

  /** Keep listening for the answer to a request whose caller has been told it did not come. */
  private awaitLate(
    requestId: string,
    entry: PendingRequest,
    onLate: (resp: BridgeResponse) => void
  ): void {
    const timeout = setTimeout(() => this.pending.delete(requestId), ABSOLUTE_CEILING_MS);
    timeout.unref?.();
    // Its socket closing only ends the wait: nobody is left to tell.
    this.pending.set(requestId, { ...entry, timeout, resolve: onLate, reject: () => {} });
  }

  /**
   * What a caller must know before using a stored job's node ids: they belong to the job's own
   * run. Said when the call named another key (`askedKey`) than the one that run is on now, and
   * when another run holds the job's key (a relaunch, or a copy opened meanwhile: the relay
   * can't tell which). Undefined when the ids are simply the open file's.
   */
  private jobRunNotice(job: JobRecord, askedKey?: string): string | undefined {
    const key = routeKey(job);
    const ranIn = `Note: this answer is from job ${job.jobId}, which ran in ${JSON.stringify(job.fileName)} (fileKey: ${key})`;
    const holder = this.connections.get(key);
    const retaken =
      holder !== undefined && job.session !== undefined && holder.session !== job.session;
    if (retaken) {
      return `${ranIn}. That key is now held by another run of the plugin: the plugin was relaunched, or a copy of the file was opened. A copy holds the same node ids, so finding them there proves nothing: ask the user whether the open file is the one the job ran in before using them.`;
    }
    if (askedKey !== undefined && askedKey !== key) {
      return `${ranIn}, not in the file that has fileKey "${askedKey}" now. Its node ids belong to the first: pass fileKey "${key}" to work on them.`;
    }
    return undefined;
  }

  /**
   * A stored answer as its caller gets it, logged and marked delivered. It is labelled with the
   * job's own run (file, key and session), not with the connection the call found, and says so
   * when the two differ (see jobRunNotice), beside the job's own note. `asked` is the key the call
   * named, or the one a
   * name or stale key resolved to, with that connection's session and routing notice.
   */
  private storedReply(
    known: KeyedAnswer,
    log: LogAs,
    origin: CallOrigin,
    asked: { key: string; session?: string; notice?: string; matchedBy?: MatchedBy }
  ): BridgeResponse {
    const { job, answer, delivers } = known;
    const where = { fileKey: routeKey(job), fileName: job.fileName };
    // A job that returned after a cancel may have done only part of its work.
    const notes = [
      delivers ? job.note : undefined,
      this.jobRunNotice(job, asked.key) ?? asked.notice,
    ];
    const notice = notes.filter((n) => n !== undefined).join("\n\n") || undefined;
    const session = job.session ?? asked.session;
    if (delivers) this.jobs.markDelivered(job.jobId);
    // Nothing reached Figma: the history counts a repeat as a duplicate prevented, not a call.
    this.activity.start(
      log.label,
      origin,
      where,
      log
    )(answer.error, known.duplicate ? { duplicate: true } : { errorKind: "validation" });
    return {
      ...answer,
      ...where,
      ...(session === undefined ? {} : { session }),
      ...(asked.matchedBy ? { matchedBy: asked.matchedBy } : {}),
      ...(notice === undefined ? {} : { notice }),
      // The error text survives the follower hop, so the notice rides in it too.
      ...(answer.error === undefined || notice === undefined
        ? {}
        : { error: `${answer.error}\n\n${notice}` }),
    };
  }

  /**
   * The answer a repeated requestKey gets from the file's newest job with that key: a
   * duplicate, or a refusal when the parameters differ. Undefined when no job holds it: an expired
   * one does only while its run may still be going (see keyIsFree).
   * `delivers` says the answer carries the job's stored outcome: the caller that returns it
   * marks the job delivered (a refusal shows nothing of it).
   */
  private keyedAnswer(
    requestType: string,
    fileKey: string,
    requestKey: string,
    paramsHash: string
  ): KeyedAnswer | undefined {
    const job = this.jobs.findByKey(fileKey, requestKey);
    if (!job || keyIsFree(job, this.jobs.time())) return undefined;
    // Keys are per file, not per tool: a key a script used is not a search's.
    if (job.tool !== requestType) {
      return {
        job,
        delivers: false,
        duplicate: false,
        answer: {
          type: requestType,
          requestId: job.jobId,
          error: `requestKey "${requestKey}" was already used for job ${job.jobId}, a ${job.tool} call, not ${requestType}.${beforeOtherCall(job)} Use a new requestKey for this call, or call get_job with jobId ${job.jobId}.`,
        },
      };
    }
    if (job.paramsHash !== paramsHash) {
      return {
        job,
        delivers: false,
        duplicate: false,
        answer: {
          type: requestType,
          requestId: job.jobId,
          error: `requestKey "${requestKey}" was already used for job ${job.jobId} with different parameters.${beforeOtherCall(job)} Use a new requestKey for a different call, or call get_job with jobId ${job.jobId}.`,
        },
      };
    }
    return {
      job,
      answer: duplicateAnswer(requestType, job, this.jobs.time()),
      delivers: job.response !== undefined,
      duplicate: true,
    };
  }

  private nextId(): string {
    this.counter++;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    return `req-${hh}${mm}${ss}-${this.counter}-${this.idTag}`;
  }

  close(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    // Reject all pending requests
    for (const [id, { reject, timeout, ceiling, type }] of this.pending) {
      clearTimeout(timeout);
      clearTimeout(ceiling);
      reject(
        relayError(
          new Error(
            `Bridge closed: the relay stopped before it had an answer. ${afterRelayClosed(type)}`
          ),
          "not-connected"
        )
      );
    }
    this.pending.clear();
    for (const id of [...this.lostPending.keys()]) this.dropLost(id);
    for (const id of [...this.expiredLost.keys()]) this.forgetExpired(id);

    for (const [, entry] of this.connections) {
      entry.ws.close();
    }
    this.connections.clear();
    this.wss.close();
  }
}

/** A second window's generated key (defined beside the other key shapes in types.ts). */
export { isWindowKey };

/**
 * Pick the connected file a call meant when its fileKey is not connected.
 * An exact key wins silently. Otherwise the only connected file, or the one file whose name
 * matches (any case), is used with a notice. Two or more candidates pick nothing.
 * An unknown `relay-` key, or a second window's generated key (`isWindowKey`, on a Figma key
 * too), is refused with `error`: it names a document or window that is not open.
 */
/**
 * The one connected file a name means, by the relay's one precedence (shared with Code
 * Connect's filter): the name exactly as displayed first; then names compared trimmed and in
 * any case on both sides. Two files that still tie are `"ambiguous"`; no match is undefined.
 */
export function matchFileName(
  files: readonly ConnectedFile[],
  requested: string
): ConnectedFile | "ambiguous" | undefined {
  const wanted = requested.trim().toLowerCase();
  if (!wanted) return undefined;
  const displayed = files.filter((f) => f.fileName === requested);
  if (displayed.length === 1) return displayed[0];
  const named = files.filter((f) => f.fileName.trim().toLowerCase() === wanted);
  if (named.length === 1) return named[0];
  return named.length > 1 ? "ambiguous" : undefined;
}

export function matchFile(
  files: ConnectedFile[],
  requested: string
): { file?: ConnectedFile; notice?: string; error?: string; by?: MatchedBy } {
  const exact = files.find((f) => f.fileKey === requested);
  if (exact) return { file: exact, by: "key" };
  // A durable relay key names one document, and a second window's key one window of it: never
  // route either to some other open file, not even for a read.
  if (isReservedRelayKey(requested.trim())) {
    const list = files.length
      ? files.map((f) => `${f.fileName} (${f.fileKey})`).join(", ")
      : "none";
    return {
      error: `That file is not open in Figma. Connected files: ${list}. Open the file and launch the relay plugin, or pass one of these fileKeys.`,
    };
  }
  const used = (
    f: ConnectedFile,
    why: string,
    by: MatchedBy
  ): { file: ConnectedFile; notice: string; by: MatchedBy } => ({
    file: f,
    by,
    notice: `Note: ${JSON.stringify(requested)} is not a connected fileKey, so this call used ${JSON.stringify(f.fileName)} (fileKey: ${f.fileKey}) ${why}. Pass fileKey "${f.fileKey}" next time.`,
  });
  // A name match is said as one even with a single file open: the caller's text was a name,
  // and must never be used as a key. Two files that tie pick nothing, not the only-file default.
  const named = matchFileName(files, requested);
  if (named === "ambiguous") return {};
  if (named) return used(named, "because its name matches", "name");
  if (files.length === 1) {
    return used(files[0], "because it is the only connected file", "only-file");
  }
  return {};
}

/**
 * Why the ceiling ended a job: how long it ran, and which bound won. Progress fresh at
 * 15 minutes moves the end to its stall window, capped at 60 minutes; otherwise the plain
 * 15-minute limit applies.
 */
function ceilingReason(startedAt: number, lastProgressAt: number | undefined, now: number): string {
  const inspect = MAY_STILL_RUN;
  if (lastProgressAt === undefined) return `exceeded 15 minutes. ${inspect}`;
  const minutes = (ms: number): number => Math.round(ms / 60_000);
  const ran = `ran for ${minutes(now - startedAt)} minutes and`;
  const stallEnd = lastProgressAt + STALL_MS;
  if (stallEnd <= startedAt + HARD_CEILING_MS) {
    return `${ran} hit the 15-minute limit; no progress for ${minutes(now - lastProgressAt)} minutes. ${inspect}`;
  }
  if (stallEnd >= startedAt + ABSOLUTE_CEILING_MS) {
    return `${ran} reached the 60-minute limit, which progress cannot extend. ${inspect}`;
  }
  return `${ran} stopped reporting progress (none for 2 minutes after the 15-minute limit). ${inspect}`;
}

/** Why the absolute cap ended a job that began to run (a job that never ran has its own words). */
/** Whether a job's 60-minute cap, counted from when its call was sent, has passed. */
function pastCap(job: JobRecord, now: number): boolean {
  return job.createdAt + ABSOLUTE_CEILING_MS <= now;
}

/**
 * Why a job the plugin reported after its cap ended: still queued (by this frame, or by the last
 * word when this one says nothing of the queue or its work), started at an unknown time (last
 * seen queued, now working), or ran from a known start.
 */
function capReason(
  job: JobRecord,
  queuePosition: number | undefined,
  worked: boolean,
  now: number
): string {
  const lastQueued = (job.progress?.queuePosition ?? 0) > 0;
  const queued = queuePosition !== undefined ? queuePosition > 0 : !worked && lastQueued;
  if (queued) return QUEUED_CAP_REASON;
  if (lastQueued && job.ranFrom === undefined) return STARTED_UNSEEN_CAP_REASON;
  return absoluteCapReason(job.createdAt, job.ranFrom, now);
}

/** A job last seen queued reported work after its cap: it started, but when is unknown. */
const STARTED_UNSEEN_CAP_REASON = `reached the 60-minute limit, counted from when the call was sent, while the plugin was disconnected; it had started by then (when is unknown). ${MAY_STILL_RUN}`;

/**
 * Whether an answer is the plugin's refusal to start the call: its own word that nothing ran,
 * which outranks any cap wording. Only the plugin's `not-started` code counts, never the words:
 * a script can throw the same text after it ran. A plugin from before 0.14 sends no such code,
 * so its refusals keep the cautious cap wording.
 */
function isPreStartRefusal(resp: BridgeResponse): boolean {
  return (
    resp.code === NOT_STARTED_CODE && resp.data === undefined && typeof resp.error === "string"
  );
}

/**
 * A released job's change note (plugin change-record.ts), or undefined when its changes were
 * listed. An empty string marks a released record that carried no note.
 */
function releasedNote(changes: unknown): string | undefined {
  if (!changes || typeof changes !== "object") return undefined;
  const record = changes as { unreliable?: unknown; overlapped?: unknown; note?: unknown };
  if (record.unreliable !== true || ranBesideReleased(changes)) return undefined;
  return typeof record.note === "string" ? record.note.slice(0, 500) : "";
}

/** Whether a job's change record says an earlier, released job was still running beside it. */
function ranBesideReleased(changes: unknown): boolean {
  if (!changes || typeof changes !== "object") return false;
  const record = changes as { unreliable?: unknown; overlapped?: unknown };
  return record.unreliable === true && record.overlapped === true;
}

/** The plugin's code for a call it refused before its work began (plugin edit-queue.ts). */
const NOT_STARTED_CODE = "not-started";

/** The plugin's code for a script its guard stopped on a cancel (plugin script-guard.ts). */
const CANCELLED_CODE = "cancelled";

/** A lost job's answer came after its cap; when it started is unknown, so no running time. */
const LATE_ANSWER_CAP_REASON =
  "Its answer arrived after the 60-minute limit, counted from when the call was sent (the plugin was disconnected meanwhile), so the job ended failed, not done. The script may have run to the end: make sure the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file before re-running.";

function absoluteCapReason(sentAt: number, ranFrom: number | undefined, now: number): string {
  const minutes = (ms: number): number => Math.round(ms / 60_000);
  const inspect = MAY_STILL_RUN;
  if (ranFrom !== undefined && ranFrom > sentAt) {
    return `ran for ${minutes(now - ranFrom)} minutes after waiting ${minutes(ranFrom - sentAt)} in the queue, and reached the 60-minute limit, counted from when the call was sent, which neither the queue nor progress can extend. ${inspect}`;
  }
  return `ran for ${minutes(now - sentAt)} minutes and reached the 60-minute limit, counted from when the call was sent, which progress cannot extend. ${inspect}`;
}
