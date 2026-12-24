import { WebSocketServer, WebSocket } from "ws";
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { ActivityLog } from "./activity.js";
import type { CallFinish, CallOrigin, FinishHow } from "./activity.js";
import {
  connectionDecision,
  Connections,
  readDialled,
  relayError,
  relayKind,
  trimOldest,
} from "./connections.js";
import type { Connection, Dialled } from "./connections.js";
import {
  afterRelayClosed,
  beforeOtherCall,
  CANCEL_BUSY_MESSAGE,
  CANCEL_REQUESTED_LINE,
  CANCEL_SENT_MESSAGE,
  CANCEL_TOO_LATE_NOTE,
  CANCEL_UNWRITTEN_MESSAGE,
  CANCELLED_MESSAGE,
  cancelOutcome,
  capReason,
  ceilingReason,
  duplicateAnswer,
  EDIT_MAY_FINISH,
  editsNothing,
  expiredNext,
  lateAnswerReason,
  LOST_REASON,
  lostNext,
  MAY_STILL_RUN,
  noJobToolsMessage,
  NOT_STARTED_CODE,
  queuedLine,
  reasonNow,
  RELAUNCHED_REASON,
  REMOVED_FROM_QUEUE_MESSAGE,
  stillInFigma,
  timeoutMessage,
} from "./job-messages.js";
import {
  ABSOLUTE_CEILING_MS,
  canonicalParamsHash,
  HARD_CEILING_MS,
  isFinished,
  JOB_TRACKED_TOOLS,
  jobKeys,
  jobPreview,
  JobStore,
  RELAY_PARAMS_HASH,
  resolveWaitLimit,
  RESULT_DROPPED_MESSAGE,
  RETENTION_MS,
  routeKey,
  STALL_MS,
  WAIT_LIMIT_MS as FULL_WAIT_MS,
} from "./jobs.js";
import type { FileJobsStatus, JobRecord } from "./jobs.js";
import { withOlderPluginAdvice } from "./older-plugin.js";
import { isReadRequest } from "./reads.js";
import { compact, errorText, NO_STORED_JOB_CODE, publicToolName, withFile } from "./types.js";
import type { BridgeRequest, BridgeResponse, FileIdentity, SendOptions } from "./types.js";
import { socketRefusal } from "./versions.js";

/** How long a request may wait for the plugin before the relay stops waiting. */
export const REQUEST_TIMEOUT_MS = 180_000;
/** The plugin reads a cancel only when the script pauses and then calls figma. */
export const CANCEL_TIMEOUT_MS = 10_000;
/** How long a lost job's answer is still taken: the panel's buffer holds answers as long. */
export const LOST_PENDING_RETENTION_MS = 300_000;
/** How long past its cap a job's run is still asked to stop when it reconnects. */
const CANCEL_RETRY_MS = 60 * 60_000;
/** Bounds on what is remembered: jobs past recovery, and runs told to re-key. */
const MAX_GIVEN_UP = 500;
export const MAX_REKEYED_RUNS = 1024;
/** get_job's waitMs stops this far short of the wait limit, to beat a client's timeout. */
const GET_JOB_WAIT_MARGIN_MS = 5_000;
const LIST_LIMIT = 20;
const WAIT_LIMIT_MS = resolveWaitLimit(process.env);

/** Whether a cancel nobody waits on left: `unsure` when the socket had it and nothing says more. */
type CancelDelivery = "sent" | "unsure" | "no";

/** How far an untracked request got. Only the plugin's answer says it arrived. */
interface SendWatch {
  stage: "unsent" | "handed" | "written";
  onWritten?: () => void;
  /** The plugin's answer, if it comes after the caller was told it had not. */
  onLate?: (resp: BridgeResponse) => void;
}

/** A plugin run a cancel can be sent to. */
interface CancelTarget {
  id: string;
  fileKey: string;
  session?: string;
  /** The socket its cancel last went to: one per socket. */
  cancel?: { ws: WebSocket; sent: Promise<CancelDelivery> };
}

/** A request sent to a plugin, for as long as the relay cares how it ends. */
interface Call extends CancelTarget {
  /**
   * `live`: waiting for its answer. The rest only a tracked job reaches. `lost`: its socket
   * closed, and the run may take it back for 5 minutes. `expired`: past that, so its answer is
   * no longer wanted. `capped`: a ceiling ended it, and its run is still asked to stop.
   */
  phase: "live" | "lost" | "expired" | "capped";
  ws: WebSocket;
  /** The wire type sent: only an answer of the same type is its answer. */
  type: string;
  tracked: boolean;
  /** When the 60-minute cap, counted from its sending, ends it. */
  capAt: number;
  resolve: (resp: BridgeResponse) => void;
  /** `state` is how a tracked job ends; by default failed before an answer, lost after. */
  reject: (err: Error, state?: "failed" | "lost") => void;
  /** The caller's wait limit. */
  wait?: ReturnType<typeof setTimeout>;
  /** What ends its phase. */
  timer?: ReturnType<typeof setTimeout>;
  /** When a lost call's window ends: the timer may run later. */
  until?: number;
  /** cancel_job sent a cancel the plugin has not refused. */
  cancelSent?: boolean;
  /** An expired job's run has spoken since: its place in line, or that it works. */
  report?: Report;
}

/** What a frame says of a job. */
interface Report {
  queuePosition?: number;
  worked?: boolean;
}

/** A repeated requestKey's answer from its job, or the refusal of a key used for another call. */
interface KeyedAnswer {
  job: JobRecord;
  answer: BridgeResponse;
  duplicate: boolean;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const position = (value: unknown): number | undefined =>
  finite(value) && value >= 0 ? Math.floor(value) : undefined;
const quote = (text: string): string => JSON.stringify(text);

/** Only the plugin's code counts: a script can throw the same words after it ran. */
const isPreStartRefusal = (resp: BridgeResponse): boolean =>
  resp.code === NOT_STARTED_CODE && resp.data === undefined && typeof resp.error === "string";

function isAnswer(frame: unknown): frame is BridgeResponse {
  const { requestId, type, error, code } = (frame ?? {}) as Record<string, unknown>;
  const optional = (value: unknown) => value === undefined || typeof value === "string";
  return (
    typeof requestId === "string" && typeof type === "string" && optional(error) && optional(code)
  );
}

export class Bridge {
  private wss = new WebSocketServer({ noServer: true });
  private connections: Connections;
  private calls = new Map<string, Call>();
  /**
   * Plugin runs told to re-key, as key and session. A panel can miss the frame and dial the old
   * key again after the original closed: it was open beside it, so it is re-keyed again.
   */
  private rekeyedRuns = new Set<string>();
  private counter = 0;
  /** So that an answer replayed from another leader's run never matches one of these ids. */
  private readonly idTag = randomBytes(8).toString("hex");
  private pingTimer = setInterval(() => this.heartbeat(), 30_000);
  private followerCount = 0;
  /** Told when a file's live socket is gone, so caches keyed on the file can let go. */
  onFileClosed?: (fileKey: string) => void;

  constructor(
    private activity: ActivityLog = new ActivityLog(),
    readonly jobs: JobStore = new JobStore(),
    private readonly waitLimitMs: number = WAIT_LIMIT_MS,
    maxFirstSeen?: number
  ) {
    this.connections = new Connections(maxFirstSeen);
    this.wss.on("error", (err) => console.error("WebSocketServer error:", err));
    this.jobs.keepLost = (jobId) => this.calls.get(jobId)?.phase === "lost";
  }

  /** Drop sockets that missed the last ping, then ping the rest. */
  heartbeat(): void {
    this.jobs.sweep();
    for (const entry of [...this.connections.values()]) {
      if (entry.isAlive) {
        entry.isAlive = false;
        entry.ws.ping();
        continue;
      }
      entry.ws.terminate();
      this.dropConnection(entry);
      console.error(`Plugin dead (no pong): ${entry.fileName} (${entry.fileKey})`);
    }
  }

  // ---------------------------------------------------------------- plugin sockets

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const dialled = request.url === undefined ? undefined : readDialled(request.url);
    if (!dialled) {
      console.error("Plugin connected without fileKey, rejecting");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => this.handleConnection(ws, dialled));
  }

  private handleConnection(ws: WebSocket, dialled: Dialled): void {
    const { fileKey, fileName, session, attempt } = dialled;
    const existing = this.connections.get(fileKey);
    let decision: ReturnType<typeof connectionDecision> = "replace";
    if (this.wasRekeyed(fileKey, session)) decision = "rekey";
    // A plugin that sends no session keeps replacing, and being replaced.
    else if (existing && !existing.legacySession && session !== undefined) {
      const open = existing.ws.readyState === WebSocket.OPEN;
      decision = connectionDecision({ ...existing, open }, session, attempt);
    }
    if (decision === "obsolete" || decision === "rekey") {
      ws.on("error", () => {}); // Never filed, and its errors must not crash the relay.
      if (decision === "obsolete") return ws.close();
      this.rememberRekeyed(fileKey, session!);
      console.error(`Duplicate file key, asking the newcomer to re-key: ${fileName} (${fileKey})`);
      ws.send(JSON.stringify({ type: "relay-rekey" }), () => ws.close());
      return;
    }
    // End the old run's jobs before its close, which can come after this run's hello.
    if (existing && session !== undefined && existing.session !== session) {
      this.markRelaunched(fileKey, session);
    }
    if (session !== undefined) this.adoptRekeyedRun(fileKey, session);
    const entry = this.connections.open(ws, dialled, `conn-${randomUUID()}`);
    console.error(`Plugin connected: ${fileName} (${fileKey})`);
    existing?.ws.close();
    this.sendStatus(entry);

    ws.on("pong", () => (entry.isAlive = true));
    ws.on("message", (data) => {
      try {
        this.handleFrame(entry, JSON.parse(data.toString()));
      } catch {
        console.error("Invalid response from plugin");
      }
    });
    ws.on("close", () => {
      if (this.dropConnection(entry)) {
        console.error(`Plugin disconnected: ${fileName} (${fileKey})`);
      }
      this.loseCalls(ws, `Plugin disconnected: ${fileName} (${fileKey})`);
    });
    ws.on("error", (err) => {
      console.error("WebSocket error:", err.message);
      this.dropConnection(entry);
      this.loseCalls(ws, `Plugin connection error (${fileName}): ${err.message}`);
    });
  }

  private dropConnection(entry: Connection): boolean {
    const dropped = this.connections.drop(entry);
    if (dropped) this.onFileClosed?.(entry.fileKey);
    return dropped;
  }

  /** Whether this socket is the one serving its file now. */
  private serves(conn: Connection): boolean {
    return this.connections.get(conn.fileKey) === conn;
  }

  private rememberRekeyed(fileKey: string, session: string): void {
    this.rekeyedRuns.add(`${fileKey}\n${session}`);
    trimOldest(this.rekeyedRuns, MAX_REKEYED_RUNS);
  }

  private wasRekeyed(fileKey: string, session: string | undefined): boolean {
    return session !== undefined && this.rekeyedRuns.has(`${fileKey}\n${session}`);
  }

  /** Whether a connection is the run a call or job was sent to, re-keyed since or not. */
  private isRunOf(conn: Connection, owner: { fileKey: string; session?: string }): boolean {
    return (
      owner.session === conn.session &&
      (owner.fileKey === conn.fileKey || this.wasRekeyed(owner.fileKey, conn.session))
    );
  }

  /** A call's own run reported from another key: the call, and its job, are reached there now. */
  private follow(call: Call, fileKey: string): void {
    if (call.fileKey === fileKey) return;
    call.fileKey = fileKey;
    this.jobs.follow(call.id, fileKey);
  }

  /** A run the relay re-keyed connected: its calls and jobs move here before anything else. */
  private adoptRekeyedRun(fileKey: string, session: string): void {
    const from = [...this.rekeyedRuns]
      .filter((run) => run.endsWith(`\n${session}`))
      .map((run) => run.slice(0, -session.length - 1));
    if (from.includes(fileKey)) return;
    for (const call of this.calls.values()) {
      if (call.session === session && from.includes(call.fileKey)) this.follow(call, fileKey);
    }
    this.jobs.followRun(session, from, fileKey);
  }

  private handleFrame(conn: Connection, frame: unknown): void {
    const { type, jobId, progress, running, hasNotes } = (frame ?? {}) as Record<string, unknown>;
    if (type === "relay-progress") {
      if (typeof jobId === "string" && progress && typeof progress === "object") {
        this.handleProgress(conn, jobId, progress as Record<string, unknown>);
      }
    } else if (type === "relay-hello") {
      if (Array.isArray(running)) this.handleHello(conn, running);
    } else if (type === "relay-file-state") {
      if (typeof hasNotes === "boolean") conn.hasNotes = hasNotes;
    } else if (isAnswer(frame)) {
      this.handleAnswer(conn, frame);
    } else {
      throw new Error("Malformed plugin response");
    }
  }

  // ---------------------------------------------------------------- answers and reports

  /** A call the relay still knows. A lost one whose window has closed expires here. */
  private callOf(id: string): Call | undefined {
    const call = this.calls.get(id);
    if (call?.phase === "lost" && this.jobs.time() >= call.until!) this.expire(call);
    return call;
  }

  /** Any socket of the call's own run may answer it: a flush can beat the old socket's close. */
  private handleAnswer(conn: Connection, resp: BridgeResponse): void {
    const id = resp.requestId;
    const call = this.callOf(id);
    if (call?.type === resp.type && this.isRunOf(conn, call)) {
      this.follow(call, conn.fileKey);
      this.forget(call);
      const job = call.tracked ? this.jobs.get(id) : undefined;
      if (call.phase === "capped" && isPreStartRefusal(resp)) this.jobs.notStarted(id, resp);
      if (call.phase === "live" || call.phase === "lost") {
        // Past its 60-minute cap it ends failed, unless nothing ran. Not so past its 15 minutes:
        // they bound silence, and a result in hand beats "outcome unknown".
        if (job && this.jobs.time() >= call.capAt && !isPreStartRefusal(resp)) {
          const reason = lateAnswerReason(job, call.phase === "lost", this.jobs.time());
          this.jobs.fail(id, "failed", reason);
          if (call.phase === "live") call.reject(relayError(reason, "timeout"), "failed");
        } else {
          if (resp.error !== undefined) {
            resp.error = withOlderPluginAdvice(resp.error, resp.code, call.type);
          }
          call.resolve(resp);
        }
      }
    }
    // Whatever is still kept of the call, an answer from its own run says the script is over.
    const job = this.jobs.get(id);
    if (!job) return;
    const found = jobKeys(job).includes(conn.fileKey);
    const ownRun = job.session === conn.session && (found || this.isRunOf(conn, job));
    const own = ownRun && job.tool === publicToolName(resp.type);
    const awaited = this.calls.get(id)?.phase === "lost"; // Its own answer is still to come.
    if (own && isFinished(job) && !awaited) this.jobs.runEnded(id);
    // Settled, now or before: the panel can drop the copy it keeps for resending.
    if (conn.settledAcks && isFinished(job) && (found || ownRun)) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.send(JSON.stringify({ type: "relay-settled", jobId: id }));
      }
    }
  }

  private handleProgress(conn: Connection, id: string, p: Record<string, unknown>): void {
    if (p.released === true) return this.handleReleased(conn, id);
    const behind = p.waitingBehind as { jobId?: unknown; tool?: unknown } | null | undefined;
    // Kept only for a job this relay has: get_job could not look up any other.
    const known = typeof behind?.jobId === "string" && this.jobs.get(behind.jobId);
    const work = compact({
      done: finite(p.done) ? p.done : undefined,
      total: finite(p.total) ? p.total : undefined,
      percent: finite(p.percent) ? Math.max(0, Math.min(100, p.percent)) : undefined,
      note: typeof p.note === "string" ? p.note.slice(0, 200) : undefined,
    });
    const update = compact({
      ...work,
      queuePosition: position(p.queuePosition),
      waitingBehind:
        known && typeof behind?.tool === "string"
          ? { jobId: known.jobId, tool: behind.tool.slice(0, 80) }
          : undefined,
    });
    if (Object.keys(update).length === 0) return;
    const { queuePosition } = update;
    const call = this.reported(conn, id, {
      queuePosition,
      worked: Object.keys(work).length > 0,
    });
    if (!call) return;
    // Due to end at its 15 minutes: the first report after them does not revive it, unless it is
    // the queue's word.
    const state = this.jobs.get(id)?.state;
    if (state !== "queued" && !queuePosition && this.jobs.time() >= this.ceilingAt(call)) {
      return this.endAtCeiling(call);
    }
    this.jobs.progress(id, update);
    if (state === "queued") this.armCeiling(call); // Its 15 minutes may have begun.
  }

  /** The plugin lists the jobs it still runs. Only the socket serving the file is believed. */
  private handleHello(conn: Connection, running: unknown[]): void {
    if (!this.serves(conn)) return;
    if (running.length === 0) this.markRelaunched(conn.fileKey, conn.session);
    for (const item of running) {
      const { requestId: id, released, ...at } = (item ?? {}) as Record<string, unknown>;
      if (typeof id !== "string") continue;
      if (released === true) this.handleReleased(conn, id);
      const queuePosition = position(at.queuePosition);
      const call = this.reported(conn, id, { queuePosition });
      if (!call?.tracked || queuePosition === undefined) continue;
      this.jobs.progress(id, { queuePosition });
      this.armCeiling(call);
    }
  }

  /** The plugin's queue moved on from a job that still runs. */
  private handleReleased(conn: Connection, id: string): void {
    const call = this.calls.get(id);
    if (call && this.serves(conn) && this.isRunOf(conn, call)) this.jobs.release(id);
  }

  /**
   * A job's run says it still has it. A lost job is taken back, one pending on the socket this one
   * replaced moves here, and one past its cap ends. Returns the call when it is live here.
   */
  private reported(conn: Connection, id: string, report: Report): Call | undefined {
    const call = this.callOf(id);
    if (!call) return undefined;
    if (call.phase !== "live" || call.ws !== conn.ws) {
      if (!this.serves(conn) || !this.isRunOf(conn, call)) return undefined;
    }
    this.follow(call, conn.fileKey);
    if (call.phase === "capped") {
      void this.stopRun(call);
      return undefined;
    }
    if (call.tracked && this.jobs.time() >= call.capAt) {
      this.endAtCeiling(call, report);
      return undefined;
    }
    if (call.phase === "expired") {
      // Its cap check is armed once, and goes by the run's latest word: work means it started.
      if (report.worked) call.report = { worked: true };
      else if (report.queuePosition !== undefined && !call.report?.worked) call.report = report;
      if (!call.timer) {
        this.arm(call, call.capAt - this.jobs.time(), () => this.endAtCeiling(call, call.report));
      }
      return undefined;
    }
    call.ws = conn.ws;
    if (call.phase === "lost") {
      if (!this.jobs.reattach(id, report.queuePosition)) return undefined;
      call.phase = "live";
      this.armCeiling(call);
    }
    return call;
  }

  // ---------------------------------------------------------------- how a call's phase ends

  /** Set what ends the call's phase, in place of what did. */
  private arm(call: Call, ms: number, action: () => void): void {
    clearTimeout(call.timer);
    call.timer = setTimeout(action, Math.max(0, ms));
    call.timer.unref?.();
  }

  private forget(call: Call): void {
    clearTimeout(call.wait);
    clearTimeout(call.timer);
    this.calls.delete(call.id);
  }

  /** The relay no longer follows the job; bounded, the oldest such records going first. */
  private giveUp(call: Call, phase: "expired" | "capped"): void {
    call.phase = phase;
    call.cancelSent = false;
    clearTimeout(call.wait);
    clearTimeout(call.timer);
    call.timer = undefined;
    this.calls.delete(call.id);
    this.calls.set(call.id, call);
    const kept = [...this.calls.values()].filter(
      (c) => c.phase === "expired" || c.phase === "capped"
    );
    if (kept.length > MAX_GIVEN_UP) this.forget(kept[0]);
  }

  private expire(call: Call): void {
    this.giveUp(call, "expired");
  }

  /** A socket is gone: its calls' outcomes are unknown, and tracked ones wait for their run. */
  private loseCalls(ws: WebSocket, reason: string): void {
    for (const call of [...this.calls.values()]) {
      if (call.phase !== "live" || call.ws !== ws) continue;
      const quickEdit = !call.tracked && call.type !== "cancel_job" && !isReadRequest(call.type);
      this.lose(call, quickEdit ? `${reason}. ${EDIT_MAY_FINISH}` : reason);
    }
  }

  private lose(call: Call, reason: string): void {
    this.forget(call);
    call.reject(relayError(reason, "not-connected"), "lost");
    if (!call.tracked) return;
    call.phase = "lost";
    call.until = this.jobs.time() + LOST_PENDING_RETENTION_MS;
    this.calls.set(call.id, call);
    this.arm(call, LOST_PENDING_RETENTION_MS, () => this.expire(call));
  }

  /**
   * Another run of the plugin took the key: the earlier run's jobs are lost, and stay its own to
   * take back. A relaunch and a copy in another window can't be told apart here.
   */
  private markRelaunched(fileKey: string, session: string): void {
    for (const call of [...this.calls.values()]) {
      if (call.fileKey !== fileKey || call.session === session || !call.tracked) continue;
      if (call.phase === "live") this.lose(call, RELAUNCHED_REASON);
      if (call.phase === "lost") this.jobs.endLost(call.id, RELAUNCHED_REASON);
    }
  }

  /**
   * When a job's ceiling ends it: 15 minutes after it began to run, or its stall window's end
   * while it keeps reporting, and never past the 60-minute cap, which alone ends a queued job.
   */
  private ceilingAt(call: Call): number {
    const job = this.jobs.get(call.id);
    if (!job) return call.capAt;
    if (job.state === "queued") return call.capAt;
    const limit = (job.ranFrom ?? job.createdAt) + HARD_CEILING_MS;
    const quiet = (this.jobs.quietSince(call.id) ?? -Infinity) + STALL_MS;
    return Math.min(Math.max(limit, quiet), call.capAt);
  }

  private armCeiling(call: Call): void {
    this.arm(call, this.ceilingAt(call) - this.jobs.time(), () => {
      if (this.jobs.time() < this.ceilingAt(call)) this.armCeiling(call);
      else this.endAtCeiling(call);
    });
  }

  /**
   * A ceiling ends a job that may still be running: it fails, and its run is asked to stop, now
   * and on each new socket it reports the job from (cancel_job no longer can).
   */
  private endAtCeiling(call: Call, report?: Report): void {
    const { id } = call;
    const now = this.jobs.time();
    const wasLive = call.phase === "live";
    const job = this.jobs.get(id);
    const from = job?.ranFrom ?? job?.createdAt ?? now;
    const reason =
      job && now >= call.capAt
        ? capReason(job, now, report)
        : ceilingReason(from, this.jobs.quietSince(id), now);
    this.giveUp(call, "capped");
    this.jobs.fail(id, "failed", reason);
    this.arm(call, CANCEL_RETRY_MS, () => this.forget(call));
    void this.stopRun(call);
    if (wasLive) call.reject(relayError(reason, "timeout"), "failed");
  }

  /** Ask a run to stop, once per socket. Only that run is asked: never another file or session. */
  private async stopRun(target: CancelTarget): Promise<CancelDelivery> {
    const { id: jobId, fileKey, session } = target;
    const serving = this.connections.get(fileKey);
    if (!serving || serving.session !== session) return "no";
    if (target.cancel?.ws !== serving.ws) {
      const sent = new Promise<CancelDelivery>((settle) => {
        const watch: SendWatch = { stage: "unsent", onWritten: () => settle("sent") };
        const options = { session, record: false, timeoutMs: CANCEL_TIMEOUT_MS };
        this.sendWithParams(
          ...(["cancel_job", undefined, { jobId }, fileKey, undefined, undefined] as const),
          options,
          watch
        ).catch(() => settle(watch.stage === "unsent" ? "no" : "unsure"));
      });
      const cancel = { ws: serving.ws, sent };
      target.cancel = cancel;
      void sent.then((left) => {
        if (left === "no" && target.cancel === cancel) delete target.cancel;
      });
    }
    const left = await target.cancel!.sent;
    // Written, but the socket has since closed: whether the plugin got it is not known.
    return left === "sent" && serving.ws.readyState !== WebSocket.OPEN ? "unsure" : left;
  }

  // ---------------------------------------------------------------- the dashboard's and tools' views

  setFollowerCount(count: number): void {
    if (count === this.followerCount) return;
    this.followerCount = count;
    for (const entry of this.connections.values()) this.sendStatus(entry);
  }

  private sendStatus({ ws, wantsStatus }: Connection): void {
    if (!wantsStatus || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "relay-status", followers: this.followerCount }));
  }

  getActivity(): ActivityLog {
    return this.activity;
  }

  /** The dashboard's file cards. */
  describeConnections() {
    return [...this.connections.values()].map((entry) => {
      const { fileKey, fileName, editorType, connectedAt, lastCallAt } = entry;
      const jobs = this.fileJobs(fileKey);
      return compact({ fileKey, fileName, editorType, connectedAt, lastCallAt, jobs });
    });
  }

  /** Jobs now, by state, connected file or not. */
  jobCounts(): Record<"running" | "queued" | "stalled" | "lost", number> {
    const counts = { running: 0, queued: 0, stalled: 0, lost: 0 };
    for (const { state } of this.jobs.list()) {
      if (state in counts) counts[state as keyof typeof counts] += 1;
    }
    return counts;
  }

  /** The file's running job and how many wait behind it; a released job holds nothing up. */
  private fileJobs(fileKey: string): FileJobsStatus {
    const jobs = this.jobs.routedTo(fileKey).filter((job) => !job.released);
    const queued = jobs.filter((job) => job.state === "queued").length;
    const job = jobs.find(({ state }) => state === "running" || state === "stalled");
    if (!job) return { queued };
    const { jobId, tool, agent, progress } = job;
    return { running: compact({ jobId, tool, agent, progress }), queued };
  }

  departedKeys(): string[] {
    return this.connections.departedKeys();
  }

  listConnectedFiles(withSessions = false) {
    return this.connections.files(withSessions);
  }

  // ---------------------------------------------------------------- list_files, get_job, cancel_job

  /** Answer a LOCAL_TOOLS call from the relay's own state: jobs outlive a disconnect. */
  async handleLocal(
    type: string,
    params: Record<string, unknown> | undefined,
    fileKey?: string,
    options: SendOptions = {}
  ): Promise<BridgeResponse> {
    const reply = { type, requestId: "" };
    try {
      if (type === "list_files") return { ...reply, data: this.listConnectedFiles() };
      const answer =
        type === "cancel_job"
          ? { data: await this.cancelJob(params?.jobId, fileKey) }
          : await this.getJob(params ?? {}, fileKey, options);
      return { ...reply, ...answer };
    } catch (err) {
      return { ...reply, error: errorText(err) };
    }
  }

  private async getJob(
    params: Record<string, unknown>,
    fileKey: string | undefined,
    { storedJobOf }: SendOptions
  ): Promise<{ data: unknown; notice?: string }> {
    const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
    let jobId = text(params.jobId);
    const requestKey = text(params.requestKey);
    if (jobId && requestKey) {
      throw new Error(
        "Pass jobId or requestKey, not both: jobId reads that job; requestKey (with fileKey) finds the job a call with that key started."
      );
    }
    if (!jobId && !requestKey) {
      const { key, notice } = this.jobsFileKey(fileKey);
      const all = this.jobs.list(key, (k) => this.connections.get(k));
      return compact({
        data: { total: all.length, jobs: all.slice(-LIST_LIMIT).reverse() },
        notice,
      });
    }
    let askedKey: string | undefined;
    let keyNotice: string | undefined;
    if (requestKey) {
      if (!fileKey) {
        throw new Error(
          "get_job with requestKey needs the fileKey the call went to: keys are per file. Pass fileKey (list_files shows the open files)."
        );
      }
      // The exact key first: a record outlives its file's connection. A relay- key names one
      // document, and a tool asking for its own call's job never means another file's.
      askedKey = fileKey.trim();
      const forgiving = storedJobOf === undefined && !askedKey.startsWith("relay-");
      if (forgiving && !this.jobs.findByKey(askedKey, requestKey)) {
        ({ key: askedKey = askedKey, notice: keyNotice } = this.jobsFileKey(fileKey));
      }
      const found = this.jobs.findByKey(askedKey, requestKey);
      const job = storedJobOf === undefined || found?.tool === storedJobOf ? found : undefined;
      if (!job || job.state === "expired") {
        const message = job
          ? `Job ${job.jobId}, which this requestKey started, has expired: the relay drops a job's record 30 minutes after it finished or was given up. ${expiredNext(job)}`
          : `No job in this file has this requestKey: the call never reached this relay, or its record is gone (removed, or the relay restarted since). If the call may have been sent, ${MAY_STILL_RUN}`;
        return compact({ data: { state: "none", requestKey, message }, notice: keyNotice });
      }
      jobId = job.jobId;
    }
    const waitMs = Math.min(Number(params.waitMs) || 0, this.waitLimitMs - GET_JOB_WAIT_MARGIN_MS);
    const record = waitMs > 0 ? await this.jobs.waitFor(jobId!, waitMs) : this.jobs.get(jobId!);
    if (!record) return { data: { state: "lost", reason: LOST_REASON } };
    return this.describeJob(record, askedKey, keyNotice);
  }

  /** get_job's answer for one record; its caller now has the result. */
  private describeJob(record: JobRecord, askedKey?: string, keyNotice?: string) {
    const { response, paramsHash: _hash, movedTo, delivered: _d, endedAt: _e, ...rest } = record;
    const { lostTrack: _l, ...view } = rest;
    if (response) this.jobs.markDelivered(record.jobId);
    const { state } = record;
    let message: string | undefined;
    if (!isFinished(record)) {
      const where =
        state === "queued" ? `Waiting in Figma ${queuedLine(record)}` : "Still running in Figma";
      const stalled =
        state === "stalled" ? " (no progress reported for 2 minutes; this is not a failure)" : "";
      const cancel = record.cancelRequested ? ` ${CANCEL_REQUESTED_LINE}` : "";
      message = `${where}${stalled}.${cancel} Do not re-run it; call get_job again with this jobId.`;
    } else if (record.resultDropped) message = RESULT_DROPPED_MESSAGE;
    else if (state === "lost") message = lostNext(record);
    else if (state === "expired") message = expiredNext(record);
    const elapsedMs = isFinished(record)
      ? undefined
      : this.jobs.time() - (record.startedAt ?? record.createdAt);
    const ids = response || record.resultDropped ? this.jobRunNotice(record, askedKey) : undefined;
    return compact({
      data: compact({
        ...view,
        fileKey: routeKey(record),
        sentToFileKey: movedTo && record.fileKey,
        reason: reasonNow(record),
        elapsedMs,
        message,
        error: response?.error,
        changes: response?.changes,
        ...(response && response.error === undefined ? { data: response.data } : {}),
      }),
      notice: ids ?? keyNotice,
    });
  }

  /** The key whose jobs to list: one the store knows, else as for any read, notice included. */
  private jobsFileKey(fileKey?: string): { key?: string; notice?: string } {
    const key = fileKey?.trim();
    if (!key || this.connections.has(key) || this.jobs.list(key).length > 0) {
      return { key: key || fileKey };
    }
    if (this.connections.size === 0) return { key: fileKey };
    const { entry, notice } = this.connections.resolve("get_node", fileKey);
    return { key: entry.fileKey, notice };
  }

  /**
   * Ask the job's own run to stop. A confirmed cancel leaves the job running: the script stops
   * only if it pauses between batches and then calls figma, and its answer settles the job.
   */
  private async cancelJob(jobId: unknown, fileKey?: string): Promise<Record<string, unknown>> {
    if (typeof jobId !== "string" || !jobId) {
      throw new Error("cancel_job requires a jobId. Call get_job to list jobs.");
    }
    const answer = (state: string, message: string, extra = {}) => ({
      jobId,
      state,
      ...extra,
      message,
    });
    const visible = (job: JobRecord | undefined): string =>
      job?.state === "stalled" ? "running" : (job?.state ?? "lost");
    const record = this.jobs.get(jobId);
    if (!record) return answer("lost", LOST_REASON);
    // A file named beside the jobId must be the job's: guessing could stop another's work.
    const asked = fileKey?.trim();
    if (asked && !this.namesJobsRun(record, asked)) {
      const key = routeKey(record);
      const pass = this.namesJobsRun(record, key) ? `fileKey ${quote(key)}, or none` : "no fileKey";
      throw new Error(
        `Job ${jobId} was sent to ${quote(record.fileName)} (now fileKey ${quote(key)}). ${quote(asked)} names another file, another run of the plugin or several open files, so no cancel was sent. Check the jobId with get_job; to cancel this job, pass ${pass}.`
      );
    }
    if (isFinished(record)) return answer(record.state, await this.cancelFinished(record));

    const call = this.calls.get(jobId);
    if (call) call.cancelSent = true;
    /** The plugin's word on the cancel, on time or late. */
    const confirm = (data: unknown): { outcome?: unknown; message?: unknown } => {
      const word = (data ?? {}) as { outcome?: unknown; message?: unknown };
      if (word.outcome === "cancelled") this.jobs.requestCancel(jobId);
      else if (call) call.cancelSent = false;
      return word;
    };
    const watch: SendWatch = { stage: "unsent", onLate: (late) => confirm(late.data) };
    const reply = await this.sendWithParams(
      ...(["cancel_job", undefined, { jobId }] as const),
      call?.fileKey ?? record.fileKey,
      undefined,
      undefined,
      { exact: true, timeoutMs: CANCEL_TIMEOUT_MS, ...compact({ session: call?.session }) },
      watch
    ).catch((err: Error) => err);
    // Re-read: the job may have ended meanwhile.
    const now = this.jobs.get(jobId);
    const state = visible(now);
    if (reply instanceof Error) {
      const unsent = watch.stage === "unsent";
      if (now && isFinished(now)) {
        // A lost job's late answer may still say it was cancelled.
        if (call && (state !== "lost" || unsent)) call.cancelSent = false;
        const why = now.reason ?? `Job ${jobId} already ${state}.`;
        if (state !== "lost") return answer(state, why);
        const sent = unsent
          ? "The cancel could not be sent."
          : "Whether the cancel arrived is not known.";
        return answer(state, `${why} ${sent} ${lostNext(now)}`);
      }
      if (unsent) {
        if (call) call.cancelSent = false;
        throw new Error(
          `The cancel for job ${jobId} could not be sent: ${reply.message} The job is unchanged; call get_job to check on it.`
        );
      }
      if (reply.message.startsWith(CANCEL_BUSY_MESSAGE)) {
        return answer(
          state,
          watch.stage === "written" ? CANCEL_BUSY_MESSAGE : CANCEL_UNWRITTEN_MESSAGE
        );
      }
      return answer(
        state,
        `The connection dropped before the plugin confirmed the cancel, so whether it arrived is not known. The job reads ${state}: call get_job to see whether it stops, and cancel again if it does not.`
      );
    }
    if (reply.error !== undefined) {
      if (call) call.cancelSent = false;
      throw new Error(reply.error);
    }
    const { outcome, message } = confirm(reply.data);
    const said = typeof message === "string" ? message : undefined;
    if (outcome !== "cancelled") return answer(state, said ?? `Job ${jobId} is ${state}.`);
    if (state === "queued") {
      // It never started, so nothing was changed.
      const words = said && /Nothing was changed/.test(said) ? said : REMOVED_FROM_QUEUE_MESSAGE;
      return answer(state, words, { cancelRequested: true });
    }
    if (state === "running") return answer(state, CANCEL_SENT_MESSAGE, { cancelRequested: true });
    if (state === "cancelled") return answer(state, now?.reason ?? CANCELLED_MESSAGE);
    if (now && now.endedAt === undefined) return answer(state, await this.cancelFinished(now));
    return answer(state, `Job ${jobId} is ${state}. ${CANCEL_TOO_LATE_NOTE}`);
  }

  /** A job the relay no longer follows may still be editing: its run is asked to stop. */
  private async cancelFinished(job: JobRecord): Promise<string> {
    const { jobId, state } = job;
    if (job.endedAt !== undefined) {
      return `Job ${jobId} already ${state}; there is nothing to cancel.`;
    }
    if (editsNothing(job)) {
      return `Job ${jobId} already ${state}. A search cannot be stopped, and it changes nothing.`;
    }
    const call = this.calls.get(jobId);
    const lost = call?.phase === "lost";
    // Its late answer may still settle it: as cancelled, if the cancel got there.
    if (lost) call.cancelSent = true;
    const { session } = job;
    const sent = await this.stopRun(call ?? { id: jobId, fileKey: routeKey(job), session });
    if (sent === "no" && call) call.cancelSent = false;
    const cancel =
      sent === "no"
        ? `No cancel could be sent: the relay cannot reach the plugin run that has it${lost ? " (if get_job shows the job running again within 5 minutes, call cancel_job then)" : ""}.`
        : `${sent === "sent" ? "A cancel has been sent to it" : "A cancel may have reached it (the connection did not say whether it went out)"}, which a script obeys only if it pauses (about 20 ms) between batches and then calls figma.`;
    return `The relay stopped following job ${jobId} (${state}) without hearing that its script ended. ${cancel} ${MAY_STILL_RUN}`;
  }

  /** Whether a file key or name means the job's own run and nothing else. */
  private namesJobsRun(job: JobRecord, asked: string): boolean {
    const isItsRun = (entry: Connection): boolean =>
      job.session === undefined ? entry.fileKey === routeKey(job) : entry.session === job.session;
    const holder = this.connections.get(asked);
    if (holder) return isItsRun(holder);
    if (jobKeys(job).includes(asked)) return true;
    const named = [...this.connections.values()].filter((e) => e.fileName.trim() === asked);
    return asked === job.fileName.trim() && named.every(isItsRun);
  }

  // ---------------------------------------------------------------- sending

  send(requestType: string, nodeIds?: string[], fileKey?: string): Promise<BridgeResponse> {
    return this.sendWithParams(requestType, nodeIds, undefined, fileKey);
  }

  /**
   * Dispatch to the selected file and record one outcome, whatever it is. A tracked call that
   * repeats a requestKey is answered from its first job, never sent again.
   */
  async sendWithParams(
    type: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    agent?: string,
    origin: CallOrigin = { kind: "local" },
    options: SendOptions = {},
    watch?: SendWatch
  ): Promise<BridgeResponse> {
    const tool = publicToolName(type);
    const tracked = JOB_TRACKED_TOOLS.has(tool);
    const { [RELAY_PARAMS_HASH]: ownHash, ...sent } = params ?? {};
    const requestKey = tracked && typeof sent.requestKey === "string" ? sent.requestKey : undefined;
    let paramsHash = "";
    if (requestKey !== undefined) {
      paramsHash = typeof ownHash === "string" ? ownHash : canonicalParamsHash(sent, nodeIds);
      delete sent.requestKey; // The relay's own: the plugin never needs it.
    }
    const start = (file: Parameters<ActivityLog["start"]>[2]): CallFinish =>
      this.activity.start(options.label ?? tool, origin, file, options);
    const keyed = (key: string): KeyedAnswer | undefined =>
      requestKey === undefined ? undefined : this.keyedAnswer(tool, key, requestKey, paramsHash);

    // The record answers even while its file is disconnected. Not for a pinned call: the pin is
    // checked against the connection first, so a copy never gets the original's answer.
    const askedKey = fileKey?.trim();
    const stored = askedKey && options.session === undefined ? keyed(askedKey) : undefined;
    if (stored) return this.storedReply(stored, start, { fileKey: askedKey! });
    if (options.storedOnly) {
      return {
        type,
        requestId: "",
        code: NO_STORED_JOB_CODE,
        error: `No stored ${tool} job has requestKey "${requestKey ?? ""}" in file ${askedKey ?? "(none)"}; nothing was sent.`,
      };
    }

    let found: ReturnType<Connections["resolve"]>;
    try {
      found = this.connections.resolve(type, fileKey, options);
    } catch (err) {
      start(null)(errorText(err), { errorKind: relayKind(err as Error) });
      throw err;
    }
    const { entry, notice, matchedBy } = found;
    const { fileName, session, ws } = entry;
    const file = { fileKey: entry.fileKey, fileName, session, matchedBy };
    // The same check for a file found by name or as the only one connected. A pinned call gets
    // only its session's job.
    const known = keyed(entry.fileKey);
    const otherRun = options.session !== undefined && known?.job.session !== options.session;
    if (known && !otherRun) return this.storedReply(known, start, { ...file, notice });

    const finish = start(file);
    /** Log a failure, and name the file it reached; the error text survives the follower hop. */
    const failed = (err: Error, how?: FinishHow): Error => {
      const errorKind = relayKind(err);
      finish(err.message, { errorKind, ...how });
      if (notice) err.message = `${err.message}\n\n${notice}`;
      return withFile(Object.assign(err, { errorKind }), file);
    };
    const refusal = known
      ? `requestKey "${requestKey}" belongs to job ${known.job.jobId}, which another plugin session of ${quote(fileName)} ran (the file was closed and reopened, or a copy took its key), so its answer is not this session's and nothing was sent.${beforeOtherCall(known.job)} Check the file with list_files, then call the tool again with a new requestKey.`
      : (!askedKey && this.keyHeldElsewhere(tool, entry, requestKey)) ||
        socketRefusal(type, sent, entry);
    if (refusal) throw failed(relayError(refusal, "validation"));
    if (ws.readyState !== WebSocket.OPEN) {
      throw failed(relayError("Plugin not connected", "not-connected"));
    }

    entry.lastCallAt = Date.now();
    const id = this.nextId();
    const sentAt = this.jobs.time();
    const capAt = sentAt + ABSOLUTE_CEILING_MS;
    if (tracked) {
      this.jobs.create({
        createdAt: sentAt,
        jobId: id,
        tool,
        fileKey: entry.fileKey,
        fileName,
        session,
        ...compact({ agent, requestKey }),
        paramsHash,
        preview: jobPreview(tool, sent),
      });
    }
    const jobWaitMs = options.noJobTools ? FULL_WAIT_MS : this.waitLimitMs;
    const waitMs = tracked ? jobWaitMs : (options.timeoutMs ?? REQUEST_TIMEOUT_MS);

    return new Promise((resolveCall, rejectCall) => {
      /** Hand the caller an answer, named by the bridge: a plugin can't supply routing metadata. */
      const deliver = (resp: BridgeResponse, how: FinishHow = {}, note?: string): void => {
        // A refused image hash is only create_image's first try.
        const interim = tool === "create_image" && resp.code === "image-missing";
        finish(resp.error, interim ? { ...how, interim } : how);
        const { notice: _n, matchedBy: _m, session: _s, ...own } = resp;
        const notes = [notice, note].filter((n) => n !== undefined).join("\n\n");
        const answer: BridgeResponse = { ...own, ...compact(file) };
        if (notes) answer.notice = notes;
        if (resp.error && notice) answer.error = `${resp.error}\n\n${notice}`;
        resolveCall(answer);
      };
      // A caller already answered `running` keeps the job record; the history gets the job's end.
      let answered = false;
      const call: Call = {
        id,
        type,
        tracked,
        fileKey: entry.fileKey,
        session,
        ws,
        capAt,
        phase: "live",
        resolve: (resp) => {
          const cancelling = call.cancelSent || this.jobs.get(id)?.cancelRequested === true;
          const ended = tracked ? cancelOutcome(resp, cancelling) : { resp };
          const cancelled = ended.cancelled !== undefined;
          if (tracked) this.jobs.settle(id, ended.resp, { ...ended, delivered: !answered });
          if (answered) return finish.jobEnded(resp.error, { cancelled });
          answered = true;
          deliver(ended.resp, { cancelled }, resp.error === undefined ? ended.note : undefined);
        },
        reject: (err, state = answered ? "lost" : "failed") => {
          const errorKind = relayKind(err);
          const lost = tracked && state === "lost" ? true : undefined;
          if (tracked) this.jobs.fail(id, state, err.message);
          if (lost) {
            err.message += ` (job ${id}; call get_job: it may still finish if the plugin reconnects)`;
          }
          if (answered) return finish.jobEnded(err.message, compact({ errorKind, lost }));
          answered = true;
          rejectCall(failed(err, compact({ lost })));
        },
      };
      call.wait = setTimeout(() => {
        if (!tracked) {
          this.calls.delete(id);
          if (watch?.onLate) this.awaitLate(call, watch.onLate);
          const isCancel = type === "cancel_job";
          const message = isCancel ? CANCEL_BUSY_MESSAGE : timeoutMessage(type, id);
          return call.reject(relayError(message, "timeout"));
        }
        // The call stays: the plugin's late answer settles the job.
        if (answered) return;
        answered = true;
        if (options.noJobTools) {
          return rejectCall(failed(relayError(noJobToolsMessage(id), "timeout")));
        }
        const data = stillInFigma(this.jobs.get(id)!, this.jobs.time());
        deliver({ type, requestId: id, data }, { running: true });
      }, waitMs);
      this.calls.set(id, call);
      if (tracked) this.armCeiling(call);

      const request: BridgeRequest = {
        type,
        requestId: id,
        waitBudgetMs: waitMs,
        ...(tracked ? { startBy: capAt } : { deadlineAt: Date.now() + waitMs }),
        ...(nodeIds?.length ? { nodeIds } : {}),
        ...(agent ? { agent } : {}),
        ...(Object.keys(sent).length > 0 ? { params: sent } : {}),
      };
      if (watch) watch.stage = "handed";
      ws.send(JSON.stringify(request), (err) => {
        if (watch) watch.stage = err ? "unsent" : "written";
        if (!err) return watch?.onWritten?.();
        this.forget(call);
        call.reject(relayError(err.message, "not-connected"));
      });
    });
  }

  /** Keep listening for an answer whose caller has been told it did not come. */
  private awaitLate(call: Call, resolve: Call["resolve"]): void {
    const late = { ...call, resolve, reject: () => {} };
    this.calls.set(call.id, late);
    this.arm(late, ABSOLUTE_CEILING_MS, () => this.forget(late));
  }

  /**
   * Whether a job's requestKey may start a new run: its record has expired, and it edits nothing
   * or was heard to end long enough ago. With no end heard, the first run may still be editing.
   */
  private keyIsFree(job: JobRecord): boolean {
    if (job.state !== "expired") return false;
    return editsNothing(job) || this.jobs.time() - (job.endedAt ?? Infinity) >= RETENTION_MS;
  }

  /**
   * A keyed edit with no fileKey went to the only file open. If another file's job holds the key,
   * it is most likely that job's retry after its file closed: it would edit twice, in two files.
   */
  private keyHeldElsewhere(
    tool: string,
    { fileKey, fileName }: Connection,
    requestKey: string | undefined
  ): string | undefined {
    if (requestKey === undefined || tool === "search_design_system") return undefined;
    const others = this.jobs.findByKeyElsewhere(fileKey, requestKey);
    const job = others.find((other) => !this.keyIsFree(other));
    if (!job) return undefined;
    const runKey = quote(routeKey(job));
    return `requestKey "${requestKey}" belongs to job ${job.jobId}, which ran in file ${quote(job.fileName)} (fileKey ${runKey}), not in ${quote(fileName)}, the only file connected now; nothing was sent.${beforeOtherCall(job)} To repeat that job, pass fileKey ${runKey}. To run this call in ${quote(fileName)}, pass its fileKey ${quote(fileKey)} with a new requestKey.`;
  }

  /** What a repeated requestKey gets from the file's newest job with that key, if any. */
  private keyedAnswer(
    type: string,
    fileKey: string,
    requestKey: string,
    paramsHash: string
  ): KeyedAnswer | undefined {
    const job = this.jobs.findByKey(fileKey, requestKey);
    if (!job || this.keyIsFree(job)) return undefined;
    const { jobId } = job;
    const used = `requestKey "${requestKey}" was already used for job ${jobId}`;
    let error: string;
    if (job.tool !== type) {
      error = `${used}, a ${job.tool} call, not ${type}.${beforeOtherCall(job)} Use a new requestKey for this call`;
    } else if (job.paramsHash !== paramsHash) {
      error = `${used} with different parameters.${beforeOtherCall(job)} Use a new requestKey for a different call`;
    } else {
      return { job, answer: duplicateAnswer(job, this.jobs.time()), duplicate: true };
    }
    error += `, or call get_job with jobId ${jobId}.`;
    return { job, answer: { type, requestId: jobId, error }, duplicate: false };
  }

  /** A stored answer, labelled with the job's own run, not with the connection the call found. */
  private storedReply(
    { job, answer, duplicate }: KeyedAnswer,
    start: (file: FileIdentity) => CallFinish,
    asked: {
      fileKey: string;
      session?: string;
      notice?: string;
      matchedBy?: FileIdentity["matchedBy"];
    }
  ): BridgeResponse {
    const delivers = duplicate && job.response !== undefined;
    if (delivers) this.jobs.markDelivered(job.jobId);
    const where = { fileKey: routeKey(job), fileName: job.fileName };
    // Nothing reached Figma: the history counts a repeat as a duplicate prevented, not a call.
    start(where)(answer.error, duplicate ? { duplicate } : { errorKind: "validation" });
    const ids = this.jobRunNotice(job, asked.fileKey) ?? asked.notice;
    const notice = [delivers ? job.note : undefined, ids].filter(Boolean).join("\n\n") || undefined;
    return compact({
      ...answer,
      ...where,
      session: job.session ?? asked.session,
      matchedBy: asked.matchedBy,
      notice,
      error: answer.error && notice ? `${answer.error}\n\n${notice}` : answer.error,
    });
  }

  /** Whose node ids a stored answer holds, when not simply the open file's. */
  private jobRunNotice(job: JobRecord, askedKey?: string): string | undefined {
    const key = routeKey(job);
    const ranIn = `Note: this answer is from job ${job.jobId}, which ran in ${quote(job.fileName)} (fileKey: ${key})`;
    const holder = this.connections.get(key);
    if (holder && job.session !== undefined && holder.session !== job.session) {
      return `${ranIn}. That key is now held by another run of the plugin: the plugin was relaunched, or a copy of the file was opened. A copy holds the same node ids, so finding them there proves nothing: ask the user whether the open file is the one the job ran in before using them.`;
    }
    if (askedKey === undefined || askedKey === key) return undefined;
    return `${ranIn}, not in the file that has fileKey "${askedKey}" now. Its node ids belong to the first: pass fileKey "${key}" to work on them.`;
  }

  private nextId(): string {
    const time = new Date().toTimeString().slice(0, 8).replaceAll(":", "");
    return `req-${time}-${++this.counter}-${this.idTag}`;
  }

  close(): void {
    clearInterval(this.pingTimer);
    for (const call of [...this.calls.values()]) {
      this.forget(call);
      if (call.phase !== "live") continue;
      const message = `Bridge closed: the relay stopped before it had an answer. ${afterRelayClosed(call.type)}`;
      call.reject(relayError(message, "not-connected"));
    }
    for (const entry of this.connections.values()) entry.ws.close();
    this.connections.clear();
    this.wss.close();
  }
}
