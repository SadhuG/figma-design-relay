import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { EDITOR_TYPES } from "./types.js";
import { ActivityLog } from "./activity.js";
import type { CallOrigin } from "./activity.js";
import {
  ABSOLUTE_CEILING_MS,
  HARD_CEILING_MS,
  STALL_MS,
  JOB_TRACKED_TOOLS,
  JobStore,
  resolveWaitLimit,
  canonicalParamsHash,
  jobPreview,
} from "./jobs.js";
import type { FileJobsStatus, JobRecord } from "./jobs.js";
import { randomBytes } from "node:crypto";
import type { BridgeRequest, BridgeResponse, ConnectedFile, EditorType } from "./types.js";

/** How long a request may wait for the plugin before the relay stops waiting. */
export const REQUEST_TIMEOUT_MS = 180_000;

/**
 * The error for a request the relay stopped waiting on. The plugin is not told, so the work may
 * still finish: say so, to keep agents from re-running a script and duplicating its output.
 */
export function timeoutMessage(requestType: string, requestId: string): string {
  const id = requestType === "run_script" ? ` Request id: ${requestId}.` : "";
  return (
    "Request timed out (3 minutes). It may have waited in the plugin's queue behind a running " +
    "job (get_job lists them), or Figma may still be running it, and its edits may continue " +
    "to appear. Do not re-run the same call blindly: inspect the result first (the ids you " +
    "planned to create, or the page) before retrying." +
    id
  );
}

interface PendingRequest {
  resolve: (resp: BridgeResponse) => void;
  /** `state` is how a tracked job ends; it defaults to failed before an answer, lost after. */
  reject: (err: Error, state?: "failed" | "lost") => void;
  timeout: ReturnType<typeof setTimeout>;
  /** A tracked call's hard-ceiling timer; it outlives the wait limit. */
  ceiling?: ReturnType<typeof setTimeout>;
  /** A tracked call's way to move its ceiling check to `ms` from now. */
  rescheduleCeiling?: (ms: number) => void;
  ws: WebSocket;
  /** The file the request went to: a lost job's answer must come from the same file. */
  fileKey: string;
  /** The plugin run it went to; a hello from another run (a relaunch) ends a lost job. */
  session?: string;
}

/** A tracked job's request kept after its socket closed, so a late answer can still settle it. */
interface LostPending {
  pending: PendingRequest;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectionEntry {
  ws: WebSocket;
  fileKey: string;
  fileName: string;
  editorType?: EditorType;
  pluginVersion?: string;
  build?: string;
  isAlive: boolean;
  /** Per-plugin-run id; tells a reconnect from a second copy of the file. Absent on older plugins. */
  session?: string;
  /** False when the key lasts only this plugin run. Absent on older plugins. */
  durable?: boolean;
  keyReason?: "duplicate" | "readonly";
  /** Dialled with `relayStatus=1`: the plugin understands `relay-status` frames. */
  wantsStatus: boolean;
  connectedAt: number;
  lastCallAt?: number;
}

const MAX_LABEL_LENGTH = 64;

const LABEL_PATTERN = new RegExp(String.raw`^[\w.:+-]{1,${MAX_LABEL_LENGTH}}$`);

/** A version or build label from the socket URL: untrusted, so anything but a plain token is dropped. */
function cleanLabel(value: string | undefined): string | undefined {
  return value !== undefined && LABEL_PATTERN.test(value) ? value : undefined;
}

/**
 * What to do with a plugin dialling a key. `replace`: a reconnect of the same session, or the old
 * socket is dead. `rekey`: a different live copy of the file already holds the key.
 */
export function connectionDecision(
  existing: { session: string; isAlive: boolean } | undefined,
  session: string
): "accept" | "replace" | "rekey" {
  if (!existing) return "accept";
  if (existing.session === session || !existing.isAlive) return "replace";
  return "rekey";
}

/** How long a lost job's pending entry stays findable: the panel's buffer holds answers as long. */
export const LOST_PENDING_RETENTION_MS = 300_000;

/** The most frames held for a newcomer while the rekey probe runs. */
const HELD_FRAME_LIMIT = 50;

/** How long a possible duplicate's existing socket gets to answer before it counts as dead. */
export const REKEY_PROBE_MS = 2000;

/** Ping a socket: true if it pongs or sends anything in time, false if it closes or stays silent. */
function probeAlive(ws: WebSocket, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (ws.readyState !== WebSocket.OPEN) return resolve(false);
    const finish = (alive: boolean) => {
      clearTimeout(timer);
      ws.off("pong", onAlive);
      ws.off("message", onAlive);
      ws.off("close", onDead);
      resolve(alive);
    };
    const onAlive = () => finish(true);
    const onDead = () => finish(false);
    const timer = setTimeout(onDead, timeoutMs);
    ws.on("pong", onAlive);
    ws.on("message", onAlive);
    ws.on("close", onDead);
    try {
      ws.ping();
    } catch {
      finish(false);
    }
  });
}

/** Tools the leader's bridge answers itself, without a plugin round trip. */
export const LOCAL_TOOLS: ReadonlySet<string> = new Set(["list_files", "get_job", "cancel_job"]);

const LOST_REASON =
  "unknown to this relay — it may have restarted, or another relay session took over. The script may have finished: inspect the file (get_node, get_screenshot) before re-running.";

/** Why a relaunch ended a lost job: the new plugin run is not running it. */
export const RELAUNCHED_REASON =
  "The plugin restarted, so this job is no longer running. Inspect the file before re-running.";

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
  "Cancelled by request. Changes made before the cancel remain; one undo removes them.";

/** cancel_job's answer when the plugin did not confirm in time: Figma is still in the script. */
export const CANCEL_BUSY_MESSAGE =
  "Figma is busy running the script, so the cancel couldn't be confirmed. It is queued and takes effect only if the script pauses (about 20 ms) between batches and then calls figma; a script without such pauses runs to the end. The job keeps running; call get_job.";

/** cancel_job's answer once the plugin confirmed: the job stops later, not now. */
const CANCEL_SENT_MESSAGE =
  "Cancel sent. The script stops at its next call into figma; property writes on layers it already holds continue until then. Changes made before then remain, and one undo removes them. The job reads running until it stops: call get_job for the final state.";

/** get_job's line for a job with a cancel requested, confirmed or still queued. */
const CANCEL_REQUESTED_LINE =
  "A cancel was requested: it takes effect at the script's next call into figma, once Figma gets a moment to receive it.";

/** The note a job keeps when a cancel was asked for but the script answered first. */
export const CANCEL_TOO_LATE_NOTE = "A cancel was requested, but the script finished first.";

/** The words a stopped script's error carries (the plugin's guard throws them). */
const CANCELLED_BY_REQUEST = /Cancelled by request/;
/** The plugin's words for a queued job removed before it ran; they already say nothing changed. */
const CANCELLED_BEFORE_START = /^Cancelled before it started/;

/**
 * Why the 60-minute cap ended a job the plugin last reported as queued. The plugin refuses to
 * start it from 10 s before this point and would have answered "Not run ... Nothing was
 * changed"; no such answer came, so whether it ran is not known.
 */
const QUEUED_CAP_REASON =
  "Waited in the queue for 60 minutes with no start reported. The plugin should have refused to start it by now, but that is not confirmed (an older plugin, or a lost message), so it may have run: inspect the file before re-running.";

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

/** The answer a repeated requestKey gets: the first job's current answer, marked duplicate. */
function duplicateAnswer(tool: string, job: JobRecord): BridgeResponse {
  const requestId = job.jobId;
  if (job.state === "done") {
    return { type: tool, requestId, data: markDuplicate(job.response?.data) };
  }
  if (job.state === "failed" || job.state === "cancelled" || job.state === "lost") {
    const why = job.response?.error ?? job.reason ?? `the job ${job.state}`;
    // A lost job's outcome is unknown: its script may have finished, or may still finish.
    const next =
      job.state === "lost"
        ? `Its outcome is unknown: it may have finished, or may still finish if the plugin reconnects. Call get_job with jobId ${job.jobId}, then inspect the file (get_node, get_screenshot) before re-running; only if its work is missing, use a new requestKey.`
        : "Use a new requestKey to run it again.";
    return {
      type: tool,
      requestId,
      error: `${why}

This was a duplicate call: requestKey "${job.requestKey}" matched job ${job.jobId}, which ${job.state === "lost" ? "was lost" : job.state}. Nothing was sent to Figma. ${next}`,
    };
  }
  return {
    type: tool,
    requestId,
    data: {
      state: job.state === "stalled" ? "running" : job.state,
      ...(job.state === "queued" ? { queuePosition: job.progress?.queuePosition } : {}),
      jobId: job.jobId,
      elapsedMs: Date.now() - (job.startedAt ?? job.createdAt),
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
  private counter = 0;
  /** Four hex digits per bridge, so two relays never mint the same request id. */
  private readonly idTag = randomBytes(2).toString("hex");
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private followerCount = 0;

  constructor(
    private activity: ActivityLog = new ActivityLog(),
    /** Jobs for tracked tools: they outlive the wait limit and keep the plugin's late answer. */
    readonly jobs: JobStore = new JobStore(),
    private readonly waitLimitMs: number = WAIT_LIMIT_MS
  ) {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("error", (err) => {
      console.error("WebSocketServer error:", err);
    });

    this.pingTimer = setInterval(() => {
      this.jobs.sweep();
      for (const [fileKey, entry] of this.connections) {
        if (!entry.isAlive) {
          entry.ws.terminate();
          this.connections.delete(fileKey);
          console.error(`Plugin dead (no pong): ${entry.fileName} (${fileKey})`);
          continue;
        }
        entry.isAlive = false;
        entry.ws.ping();
      }
    }, 30_000);
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (request.url == undefined) {
      console.error("Plugin connected without url, rejecting");
      socket.destroy();
      return;
    }

    const url = new URL(request.url, "http://localhost");
    const {
      fileKey,
      fileName = "Unknown",
      editorType,
      relayStatus,
      settledAcks,
      session,
      durable,
      keyReason,
      pluginVersion,
      build,
    } = Object.fromEntries(url.searchParams);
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
    versions: {
      pluginVersion?: string;
      build?: string;
      session?: string;
      durable?: boolean;
      keyReason?: "duplicate" | "readonly";
      /** The panel understands `relay-settled`: tell it when a tracked job's answer arrived. */
      settledAcks?: boolean;
    } = {}
  ): void {
    const { session, durable, keyReason, settledAcks, ...labels } = versions;
    const existing = this.connections.get(fileKey);
    // An older plugin sends no session: keep replacing, as before.
    const decision =
      existing && session !== undefined && existing.session !== undefined
        ? connectionDecision({ session: existing.session, isAlive: existing.isAlive }, session)
        : existing
          ? "replace"
          : "accept";
    if (decision === "rekey") {
      // A relaunch can reach us before the old socket's close does, so probe first. The newcomer
      // is held, unlisted, while the old socket answers or times out.
      const old = existing!;
      ws.on("error", () => {});
      // The newcomer may speak first (relay-hello): keep its frames until it has a listener.
      const held: unknown[] = [];
      const hold = (data: unknown) => {
        if (held.length < HELD_FRAME_LIMIT) held.push(data);
      };
      ws.on("message", hold);
      void probeAlive(old.ws, REKEY_PROBE_MS).then((alive) => {
        if (!alive) {
          // The old socket is dead, whether or not the newcomer is still here to take its key.
          if (this.connections.get(fileKey) === old) this.connections.delete(fileKey);
          old.ws.terminate();
        }
        if (ws.readyState !== WebSocket.OPEN) return; // The newcomer gave up meanwhile.
        if (alive) {
          // A second copy of the file is open right now. Tell it to take another key; the copy
          // already connected keeps its socket.
          console.error(
            `Duplicate file key, asking the newcomer to re-key: ${fileName} (${fileKey})`
          );
          ws.send(JSON.stringify({ type: "relay-rekey" }), () => ws.close());
          return;
        }
        ws.off("message", hold);
        // Revalidate: the key may have a new owner by now (the old run reconnected on another
        // socket while the probe ran). Then decide afresh against it, ending nothing. Only a
        // newcomer that takes a free key is a relaunch, whose old run's jobs can never answer.
        const owner = this.connections.get(fileKey);
        if (owner === undefined && session !== undefined) this.endPriorRun(fileKey, session);
        this.handleConnection(ws, fileKey, fileName, editorType, wantsStatus, versions);
        for (const data of held) ws.emit("message", data as never, false);
      });
      return;
    }
    // Replace existing connection for the same file
    if (existing) {
      // Another run of the plugin replaces this one: end the old run's jobs now, before its
      // socket's close (which can come after this run's hello) makes them recoverable `lost`.
      if (session !== undefined && existing.session !== undefined && existing.session !== session) {
        this.endPriorRun(fileKey, session);
      }
    }
    this.connections.set(fileKey, {
      ws,
      fileKey,
      fileName,
      editorType,
      ...labels,
      ...(session === undefined ? {} : { session }),
      ...(durable === undefined ? {} : { durable }),
      ...(durable === false && keyReason ? { keyReason } : {}),
      isAlive: true,
      wantsStatus,
      connectedAt: Date.now(),
    });
    // Closed only once the new entry owns the key: the close (and anything it settles, such as
    // a duplicate's probe of that socket) can run at once, and must see the key taken.
    existing?.ws.close();
    console.error(`Plugin connected: ${fileName} (${fileKey})`);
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
          this.handleProgress(ws, fileKey, parsed as { jobId?: unknown; progress?: unknown });
          return;
        }
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed as { type?: unknown }).type === "relay-hello"
        ) {
          this.handleHello(ws, fileKey, (parsed as { running?: unknown }).running, session);
          return;
        }
        const resp = parsed as BridgeResponse;
        if (
          !resp ||
          typeof resp !== "object" ||
          typeof resp.requestId !== "string" ||
          typeof resp.type !== "string" ||
          (resp.error !== undefined && typeof resp.error !== "string")
        ) {
          throw new Error("Malformed plugin response");
        }
        // Any socket of the request's file may answer: after a reconnect, the old socket's close
        // can arrive after the new socket's flushed answers.
        const pending = this.pending.get(resp.requestId);
        if (pending && pending.fileKey === fileKey) {
          clearTimeout(pending.timeout);
          clearTimeout(pending.ceiling);
          this.pending.delete(resp.requestId);
          if (resp.error?.includes(UNKNOWN_REQUEST) && !resp.error.includes(OLD_PLUGIN_ADVICE)) {
            resp.error = `${resp.error} ${OLD_PLUGIN_ADVICE}`;
          }
          pending.resolve(resp);
          this.ackSettled(ws, fileKey, resp.requestId, settledAcks);
          return;
        }
        // A lost job's answer, from the same file's new socket (or a flush after reconnecting).
        const lost = this.lostPending.get(resp.requestId);
        if (lost && lost.pending.fileKey === fileKey) {
          this.dropLost(resp.requestId);
          if (resp.error?.includes(UNKNOWN_REQUEST) && !resp.error.includes(OLD_PLUGIN_ADVICE)) {
            resp.error = `${resp.error} ${OLD_PLUGIN_ADVICE}`;
          }
          lost.pending.resolve(resp);
        }
        // Answered now, or already settled (a copy the panel kept and resent): it can stop.
        this.ackSettled(ws, fileKey, resp.requestId, settledAcks);
      } catch {
        console.error("Invalid response from plugin");
      }
    });

    ws.on("close", () => {
      const current = this.connections.get(fileKey);
      if (current?.ws === ws) {
        this.connections.delete(fileKey);
        console.error(`Plugin disconnected: ${fileName} (${fileKey})`);
      }
      this.rejectPendingForSocket(ws, `Plugin disconnected: ${fileName} (${fileKey})`);
    });

    ws.on("error", (err) => {
      console.error("WebSocket error:", err.message);
      const current = this.connections.get(fileKey);
      if (current?.ws === ws) {
        this.connections.delete(fileKey);
      }
      this.rejectPendingForSocket(ws, `Plugin connection error (${fileName}): ${err.message}`);
    });
  }

  /**
   * A `relay-progress` frame: record it on the job, if the sending socket owns a live one. The
   * id rides as `jobId`, never `requestId`, so an older leader can't take the frame for an
   * answer. A frame with nothing usable in it neither records nor extends anything.
   */
  private handleProgress(
    ws: WebSocket,
    fileKey: string,
    frame: { jobId?: unknown; progress?: unknown }
  ): void {
    const { jobId, progress } = frame;
    if (typeof jobId !== "string" || !progress || typeof progress !== "object") return;
    const live = this.pending.get(jobId);
    // A re-attached job's entry is kept apart: its file's new socket may report it.
    const kept = this.lostPending.get(jobId)?.pending;
    const pending = live ?? (kept?.fileKey === fileKey ? kept : undefined);
    if (!pending || (live && live.ws !== ws)) return;
    const p = progress as Record<string, unknown>;
    const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    const update = {
      ...(finite(p.done) ? { done: p.done } : {}),
      ...(finite(p.total) ? { total: p.total } : {}),
      ...(finite(p.percent) ? { percent: Math.max(0, Math.min(100, p.percent)) } : {}),
      ...(typeof p.note === "string" ? { note: p.note.slice(0, 200) } : {}),
      ...(finite(p.queuePosition) && p.queuePosition >= 0
        ? { queuePosition: Math.floor(p.queuePosition) }
        : {}),
      ...waitingBehind(p.waitingBehind),
    };
    if (Object.keys(update).length === 0) return;
    const wasQueued = this.jobs.get(jobId)?.state === "queued";
    this.jobs.progress(jobId, update);
    // A queued job just began to run: its 15 minutes count from now, so check then rather than
    // at the 60-minute cap the ceiling timer was parked on while it waited.
    const job = this.jobs.get(jobId);
    if (wasQueued && job?.ranFrom !== undefined) {
      pending.rescheduleCeiling?.(
        Math.min(job.ranFrom + HARD_CEILING_MS, job.createdAt + ABSOLUTE_CEILING_MS) - Date.now()
      );
    }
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
    settledAcks: boolean | undefined
  ): void {
    if (!settledAcks || ws.readyState !== WebSocket.OPEN) return;
    const job = this.jobs.get(jobId);
    if (!job || job.fileKey !== fileKey) return;
    if (job.state === "running" || job.state === "stalled" || job.state === "queued") return;
    ws.send(JSON.stringify({ type: "relay-settled", jobId }));
  }

  private rejectPendingForSocket(ws: WebSocket, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.ws === ws) {
        clearTimeout(p.timeout);
        clearTimeout(p.ceiling);
        this.pending.delete(id);
        // The outcome is unknown, so a tracked job reads `lost`, never `failed`.
        p.reject(new Error(reason), "lost");
        // Its entry stays findable: the file's next socket may still deliver the answer.
        if (p.rescheduleCeiling) this.keepLost(id, p);
      }
    }
  }

  /** Keep a tracked job's request for LOST_PENDING_RETENTION_MS after its socket closed. */
  private keepLost(id: string, pending: PendingRequest): void {
    this.dropLost(id);
    const timer = setTimeout(() => {
      this.lostPending.delete(id);
      this.cancelsSent.delete(id);
    }, LOST_PENDING_RETENTION_MS);
    timer.unref?.();
    this.lostPending.set(id, { pending, timer });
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
    if (running.length === 0) this.endRelaunchedJobs(fileKey, session);
    for (const item of running) {
      const id = (item as { requestId?: unknown } | null)?.requestId;
      if (typeof id !== "string") continue;
      // The job's place in the plugin's queue now (0: running); absent from older plugins.
      const position = (item as { queuePosition?: unknown }).queuePosition;
      const queuePosition =
        typeof position === "number" && Number.isFinite(position) && position >= 0
          ? Math.floor(position)
          : undefined;
      const live = this.pending.get(id);
      if (live) {
        if (live.fileKey !== fileKey) continue;
        // Still pending on the file's previous socket: the hello's word on its place in line
        // replaces what the old socket last said, and its ceiling follows.
        live.ws = ws;
        if (live.rescheduleCeiling && queuePosition !== undefined) {
          this.jobs.progress(id, { queuePosition });
          this.restartCeiling(id, live);
        }
        continue;
      }
      const kept = this.lostPending.get(id);
      if (!kept || kept.pending.fileKey !== fileKey || !this.jobs.reattach(id, queuePosition)) {
        continue;
      }
      // Back on the live path: this socket owns it, so a later close loses it again.
      clearTimeout(kept.timer);
      this.lostPending.delete(id);
      kept.pending.ws = ws;
      this.pending.set(id, kept.pending);
      this.restartCeiling(id, kept.pending);
    }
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
    pending.rescheduleCeiling?.(limit - Date.now());
  }

  /**
   * A new run of the file's plugin (`session`) replaced an older one: that run's tracked jobs
   * can never answer, so they end `lost` with RELAUNCHED_REASON, out of reach of a re-attach.
   * Both those still pending on its socket (its close not seen yet) and those already lost.
   */
  private endPriorRun(fileKey: string, session: string): void {
    for (const [id, p] of [...this.pending]) {
      if (p.fileKey !== fileKey || p.session === undefined || p.session === session) continue;
      if (!p.rescheduleCeiling) continue; // Untracked: its socket's close rejects it.
      clearTimeout(p.timeout);
      clearTimeout(p.ceiling);
      this.pending.delete(id);
      this.cancelsSent.delete(id);
      this.jobs.fail(id, "lost", RELAUNCHED_REASON);
      // A caller still waiting hears the same; the job is already settled, so this keeps it.
      p.reject(new Error(RELAUNCHED_REASON), "failed");
    }
    this.endRelaunchedJobs(fileKey, session);
  }

  /**
   * A hello with nothing running, from a new run of the file's plugin (a relaunch): the jobs
   * lost with the previous run can never answer, so they end now rather than after five
   * minutes. A hello from the same run keeps them: their answers may follow it, flushed from
   * the panel's buffer. Without a session on either side, nothing is ended.
   */
  private endRelaunchedJobs(fileKey: string, session: string | undefined): void {
    if (session === undefined) return;
    for (const [id, kept] of [...this.lostPending]) {
      const was = kept.pending;
      if (was.fileKey !== fileKey || was.session === undefined || was.session === session) {
        continue;
      }
      this.dropLost(id);
      this.cancelsSent.delete(id);
      this.jobs.endLost(id, RELAUNCHED_REASON);
    }
  }

  /**
   * Resolve which connection to use.
   * - A known fileKey selects that connection.
   * - An unknown fileKey falls back to the only connected file, or to the one file whose
   *   name matches (see matchFile); the notice says which file was used.
   * - With no fileKey, one connected file is used; several throw with a helpful message.
   */
  private resolveConnection(fileKey?: string): { entry: ConnectionEntry; notice?: string } {
    if (fileKey) {
      const exact = this.connections.get(fileKey);
      if (exact) return { entry: exact };
      const available = this.listConnectedFiles();
      const { file, notice, error } = matchFile(available, fileKey);
      if (error) throw new Error(error);
      const matched = file && this.connections.get(file.fileKey);
      if (matched) return { entry: matched, notice };
      const hint =
        available.length > 0
          ? ` Connected files: ${available.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ")}. Call list_files and pass one of these fileKeys.`
          : " No files are currently connected.";
      throw new Error(`No plugin connected for fileKey "${fileKey}".${hint}`);
    }

    if (this.connections.size === 0) {
      throw new Error("No plugin connected. Open a Figma file and run the relay plugin.");
    }

    if (this.connections.size === 1) {
      return { entry: this.connections.values().next().value! };
    }

    const files = this.listConnectedFiles();
    throw new Error(
      `Multiple files connected. Specify a fileKey to choose which file to query. Connected files: ${files.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ")}. Use the list_files tool to see all connected files.`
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

  /** The file's running job (with its agent and progress) and how many jobs wait behind it. */
  private fileJobs(fileKey: string): FileJobsStatus {
    let running: FileJobsStatus["running"];
    let queued = 0;
    for (const summary of this.jobs.list(fileKey)) {
      if (summary.state === "queued") queued += 1;
      else if (!running && (summary.state === "running" || summary.state === "stalled")) {
        const job = this.jobs.get(summary.jobId);
        if (!job) continue;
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

  /** Return public file identities and editor types, omitting dashboard timing fields. */
  listConnectedFiles(): ConnectedFile[] {
    return [...this.connections.values()].map((entry) => ({
      fileKey: entry.fileKey,
      fileName: entry.fileName,
      ...(entry.editorType ? { editorType: entry.editorType } : {}),
      ...(entry.pluginVersion ? { pluginVersion: entry.pluginVersion } : {}),
      ...(entry.build ? { build: entry.build } : {}),
      ...(entry.durable === undefined ? {} : { durable: entry.durable }),
      ...(entry.keyReason ? { keyReason: entry.keyReason } : {}),
    }));
  }

  /**
   * Answer a LOCAL_TOOLS call from the bridge's own state. Jobs outlive a disconnect, so
   * `get_job` never needs its file to be connected.
   */
  async handleLocal(
    tool: string,
    params: Record<string, unknown> | undefined,
    fileKey?: string
  ): Promise<BridgeResponse> {
    const requestId = "";
    if (tool === "list_files") {
      return { type: tool, requestId, data: this.listConnectedFiles() };
    }
    if (tool === "cancel_job") return this.cancelJob(params?.jobId);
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
      let key: string | undefined = fileKey;
      if (!this.jobs.findByKey(fileKey, requestKey) && !/^relay-/.test(fileKey.trim())) {
        try {
          ({ key, notice: keyNotice } = this.jobsFileKey(fileKey));
        } catch (err) {
          return { type: tool, requestId, error: (err as Error).message };
        }
      }
      const found = key === undefined ? undefined : this.jobs.findByKey(key, requestKey);
      if (!found || found.state === "expired") {
        return {
          type: tool,
          requestId,
          data: {
            state: "none",
            requestKey,
            message:
              "No unexpired job in this file has this requestKey: the call never reached this relay, or its record expired (30 minutes after it finished).",
          },
          ...(keyNotice ? { notice: keyNotice } : {}),
        };
      }
      jobId = found.jobId;
    }
    if (jobId === undefined) {
      try {
        const { key, notice } = this.jobsFileKey(fileKey);
        const all = this.jobs.list(key);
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
    const { response, paramsHash: _paramsHash, ...view } = record;
    const running =
      record.state === "running" || record.state === "stalled" || record.state === "queued"
        ? {
            elapsedMs: Date.now() - (record.startedAt ?? record.createdAt),
            message: `${record.state === "queued" ? `Waiting in Figma ${queuedLine(record)}` : "Still running in Figma"}${record.state === "stalled" ? " (no progress reported for 2 minutes; this is not a failure)" : ""}.${record.cancelRequested ? ` ${CANCEL_REQUESTED_LINE}` : ""} Do not re-run it; call get_job again with this jobId.`,
          }
        : {};
    return {
      type: tool,
      requestId,
      data: {
        ...view,
        ...running,
        ...(response?.error === undefined ? {} : { error: response.error }),
        // A failed or cancelled job's full change record; a success carries it in data.changes.
        ...(response?.changes === undefined ? {} : { changes: response.changes }),
        ...(response && response.error === undefined ? { data: response.data } : {}),
      },
      ...(keyNotice ? { notice: keyNotice } : {}),
    };
  }

  /**
   * Stop a running job: ask the job's file to cancel it. A confirmed cancel marks the job
   * `cancelRequested` and leaves it running: the script stops only if it pauses (about 20 ms)
   * between batches and then calls figma, and its answer then settles the job (see sendWithParams' resolve). A finished job
   * answers with its state unchanged; the plugin is only asked about a job still running here.
   */
  private async cancelJob(rawJobId: unknown): Promise<BridgeResponse> {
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
    if (FINISHED_STATES.has(record.state)) {
      return answer(
        record.state,
        `Job ${jobId} already ${record.state}; there is nothing to cancel.`
      );
    }

    this.cancelsSent.add(jobId);
    let reply: BridgeResponse;
    try {
      reply = await this.sendWithParams(
        "cancel_job",
        undefined,
        { jobId },
        record.fileKey,
        undefined,
        { kind: "local" },
        CANCEL_TIMEOUT_MS
      );
    } catch (err) {
      const now = this.jobs.get(jobId);
      // A file that disconnected has already failed its jobs as lost: say so.
      if (now && FINISHED_STATES.has(now.state)) {
        // A lost job may still be cancelled by its late answer: keep the cancel on record.
        if (now.state !== "lost") this.cancelsSent.delete(jobId);
        return answer(now.state, now.reason ?? `Job ${jobId} already ${now.state}.`);
      }
      // The plugin reads the cancel once the script yields: it is queued, not lost.
      if ((err as Error).message.startsWith(CANCEL_BUSY_MESSAGE)) {
        this.jobs.requestCancel(jobId);
        const state = visible(this.jobs.get(jobId));
        return answer(
          state,
          CANCEL_BUSY_MESSAGE,
          state === "running" || state === "queued" ? { cancelRequested: true } : {}
        );
      }
      this.cancelsSent.delete(jobId);
      return {
        type,
        requestId,
        error: `Could not reach the file to cancel job ${jobId}: ${(err as Error).message} The job is unchanged; call get_job to check on it.`,
      };
    }
    if (reply.error !== undefined) {
      this.cancelsSent.delete(jobId);
      return { type, requestId, error: reply.error };
    }

    const confirmed = reply.data as { outcome?: unknown; message?: unknown } | undefined;
    if (confirmed?.outcome === "cancelled") {
      this.jobs.requestCancel(jobId);
    } else {
      this.cancelsSent.delete(jobId);
    }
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
      return answer(state, `Job ${jobId} ${state} before the cancel reached the script.`);
    }
    return answer(
      state,
      typeof confirmed?.message === "string" ? confirmed.message : `Job ${jobId} is ${state}.`
    );
  }

  /**
   * The key whose jobs to list. A key the store already knows wins (jobs outlive a disconnect);
   * otherwise the same lookup as the other tools, notice included.
   */
  private jobsFileKey(fileKey?: string): { key?: string; notice?: string } {
    if (!fileKey || this.connections.has(fileKey) || this.jobs.list(fileKey).length > 0) {
      return { key: fileKey };
    }
    const { file, notice, error } = matchFile(this.listConnectedFiles(), fileKey);
    if (error) throw new Error(error);
    return file ? { key: file.fileKey, notice } : { key: fileKey };
  }

  /** Send a local request without params or an agent label, using the normal activity tracking. */
  send(requestType: string, nodeIds?: string[], fileKey?: string): Promise<BridgeResponse> {
    return this.sendWithParams(requestType, nodeIds, undefined, fileKey);
  }

  /**
   * Dispatch to the selected file and record one outcome, including timeout or disconnect errors.
   * Agent labels travel to the plugin; origin metadata stays in the leader's activity history.
   */
  sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    agent?: string,
    origin: CallOrigin = { kind: "local" },
    /** Replaces the default timeout of an untracked call. */
    timeoutMs?: number
  ): Promise<BridgeResponse> {
    return new Promise((resolveCall, rejectCall) => {
      // A tracked call that repeats a requestKey is answered from its first job, never re-sent.
      const requestKey =
        JOB_TRACKED_TOOLS.has(requestType) && typeof params?.requestKey === "string"
          ? params.requestKey
          : undefined;
      const paramsHash = requestKey === undefined ? "" : canonicalParamsHash(params, nodeIds);
      // A retry naming the exact file key finds its job even while that file is disconnected (a
      // lost job's retry usually is): the answer comes from the record, so no socket is needed.
      if (requestKey !== undefined && fileKey !== undefined) {
        const known = this.keyedAnswer(requestType, fileKey, requestKey, paramsHash);
        if (known) {
          this.activity.start(requestType, origin, {
            fileKey,
            fileName: known.job.fileName,
          })(known.answer.error);
          resolveCall(known.answer);
          return;
        }
      }

      let entry: ConnectionEntry;
      let notice: string | undefined;
      try {
        ({ entry, notice } = this.resolveConnection(fileKey));
      } catch (err) {
        this.activity.start(requestType, origin, null)((err as Error).message);
        rejectCall(err);
        return;
      }

      // Every way this promise settles goes through these two, so each call is
      // logged exactly once, timeouts and disconnects included.
      const finish = this.activity.start(requestType, origin, {
        fileKey: entry.fileKey,
        fileName: entry.fileName,
      });
      const resolveLogged = (resp: BridgeResponse): void => {
        finish(resp.error);
        if (!notice) return resolveCall(resp);
        // The error text survives the follower hop, so the notice rides in it too.
        resolveCall({
          ...resp,
          notice: resp.notice ? `${notice}\n\n${resp.notice}` : notice,
          ...(resp.error
            ? {
                error: `${resp.error}

${notice}`,
              }
            : {}),
        });
      };
      const rejectLogged = (err: Error): void => {
        finish(err.message);
        if (!notice) return rejectCall(err);
        const withNotice = new Error(`${err.message}

${notice}`);
        withNotice.cause = err;
        rejectCall(withNotice);
      };
      const conn = entry.ws;

      // The same check for a file found by name or as the only one connected.
      if (requestKey !== undefined) {
        const known = this.keyedAnswer(requestType, entry.fileKey, requestKey, paramsHash);
        if (known) {
          resolveLogged(known.answer);
          return;
        }
      }
      // The key is the relay's own: the plugin never needs it.
      if (requestKey !== undefined) {
        const { requestKey: _own, ...forwarded } = params!;
        params = forwarded;
      }

      if (conn.readyState !== WebSocket.OPEN) {
        rejectLogged(new Error("Plugin not connected"));
        return;
      }

      // Connection state outlives the bounded completed-call log, and updates
      // when a request leaves rather than when concurrent calls finish.
      entry.lastCallAt = Date.now();

      const requestId = this.nextId();
      const tracked = JOB_TRACKED_TOOLS.has(requestType);
      const startedAt = Date.now();
      let answered = false;
      if (tracked) {
        this.jobs.create({
          jobId: requestId,
          tool: requestType,
          fileKey: entry.fileKey,
          fileName: entry.fileName,
          ...(agent ? { agent } : {}),
          ...(requestKey === undefined ? {} : { requestKey }),
          paramsHash,
          preview: jobPreview(requestType, params),
        });
      }
      // A tracked job also records how the call ended; a call already answered `running`
      // keeps only the job record, because the caller has its answer.
      const resolve = (resp: BridgeResponse): void => {
        if (tracked) {
          // A cancel was confirmed (or sent and still unconfirmed): the script's "Cancelled by
          // request" ends the job as cancelled, in the relay's words; any other answer means
          // the script got there first.
          const sent = this.cancelsSent.delete(requestId);
          const cancelling = sent || this.jobs.get(requestId)?.cancelRequested === true;
          if (cancelling && resp.error !== undefined && CANCELLED_BEFORE_START.test(resp.error)) {
            this.jobs.settle(requestId, resp, { cancelled: resp.error });
          } else if (
            cancelling &&
            resp.error !== undefined &&
            CANCELLED_BY_REQUEST.test(resp.error)
          ) {
            // The relay's words, then the plugin's line of what the script changed before it stopped.
            const changesLine = /\nChanges: [^\n]*/.exec(resp.error)?.[0] ?? "";
            resp = { ...resp, error: `${CANCELLED_MESSAGE}${changesLine}` };
            this.jobs.settle(requestId, resp, { cancelled: CANCELLED_MESSAGE });
          } else {
            this.jobs.settle(requestId, resp, cancelling ? { note: CANCEL_TOO_LATE_NOTE } : {});
            // A caller still waiting hears it too, beside the result rather than inside it.
            if (cancelling && resp.error === undefined) {
              resp = {
                ...resp,
                notice: resp.notice
                  ? `${resp.notice}\n\n${CANCEL_TOO_LATE_NOTE}`
                  : CANCEL_TOO_LATE_NOTE,
              };
            }
          }
        }
        if (answered) return;
        answered = true;
        resolveLogged(resp);
      };
      const reject = (err: Error, state?: "failed" | "lost"): void => {
        if (tracked) {
          // A job lost with its socket may still be cancelled by its late answer.
          if (state !== "lost") this.cancelsSent.delete(requestId);
          this.jobs.fail(requestId, state ?? (answered ? "lost" : "failed"), err.message);
          if (state === "lost") {
            err = new Error(
              `${err.message} (job ${requestId}; call get_job: it may still finish if the plugin reconnects)`
            );
          }
        }
        if (answered) return;
        answered = true;
        rejectLogged(err);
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
      const waitMs = tracked ? this.waitLimitMs : (timeoutMs ?? REQUEST_TIMEOUT_MS);
      request.waitBudgetMs = waitMs;
      // Same machine, same clock: the plugin compares this to its own Date.now().
      if (!tracked) request.deadlineAt = Date.now() + waitMs;
      // A tracked job may wait in the plugin's queue, but never start past the 60-minute cap.
      else request.startBy = startedAt + ABSOLUTE_CEILING_MS;

      const timeout = setTimeout(() => {
        if (!tracked) {
          this.pending.delete(requestId);
          // A cancel waits on the script's next await, not on a 3-minute call: say that.
          reject(
            new Error(
              requestType === "cancel_job"
                ? CANCEL_BUSY_MESSAGE
                : timeoutMessage(requestType, requestId)
            )
          );
          return;
        }
        // The pending entry stays: the plugin's late answer settles the job.
        if (answered) return;
        answered = true;
        resolveLogged({
          type: requestType,
          requestId,
          data: {
            ...(() => {
              const now = this.jobs.get(requestId);
              return now?.state === "queued"
                ? { state: "queued", queuePosition: now.progress?.queuePosition }
                : { state: "running" };
            })(),
            jobId: requestId,
            elapsedMs: Date.now() - startedAt,
            message: stillInFigma(requestId, this.jobs.get(requestId)),
            ...(this.jobs.get(requestId)?.cancelRequested ? { cancelRequested: true } : {}),
          },
        });
      }, waitMs);

      const entryPending: PendingRequest = {
        resolve,
        reject,
        timeout,
        ws: conn,
        fileKey: entry.fileKey,
        ...(entry.session === undefined ? {} : { session: entry.session }),
      };
      if (tracked) {
        // The job fails at 15 minutes from its start, or, while it keeps reporting progress, once
        // that has been quiet for the stall window. Nothing runs past ABSOLUTE_CEILING_MS.
        const checkCeiling = (): void => {
          // The timer was set for 15 minutes from the start, so that much has passed. Past it,
          // the job lives only while progress is fresh, and never beyond the absolute cap.
          const job = this.jobs.get(requestId);
          const lastProgressAt = job?.lastProgressAt;
          // The 60-minute cap counts from when the call was sent and comes first: neither a late
          // start nor fresh progress moves it.
          const untilAbsolute = startedAt + ABSOLUTE_CEILING_MS - Date.now();
          const pastAbsolute = untilAbsolute <= 0;
          if (!pastAbsolute) {
            // A job waiting in the queue is not running: only the 60-minute cap ends it.
            if (job?.state === "queued") {
              entryPending.ceiling = setTimeout(checkCeiling, untilAbsolute);
              return;
            }
            if (job?.ranFrom !== undefined) {
              // The 15 minutes count from when it began to run, not from when it joined the queue.
              const untilLimit = job.ranFrom + HARD_CEILING_MS - Date.now();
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
                : Math.min(lastProgressAt + STALL_MS - Date.now(), untilAbsolute);
            if (remaining > 0) {
              entryPending.ceiling = setTimeout(checkCeiling, remaining);
              return;
            }
          }
          this.pending.delete(requestId);
          this.dropLost(requestId);
          this.cancelsSent.delete(requestId);
          this.jobs.fail(
            requestId,
            "failed",
            job?.state === "queued"
              ? QUEUED_CAP_REASON
              : pastAbsolute
                ? absoluteCapReason(startedAt, job?.ranFrom)
                : ceilingReason(job?.ranFrom ?? startedAt, lastProgressAt)
          );
          // Best effort: stop a script that is still going. Nobody waits on the answer.
          this.sendWithParams(
            "cancel_job",
            undefined,
            { jobId: requestId },
            entry.fileKey,
            undefined,
            { kind: "local" },
            CANCEL_TIMEOUT_MS
          ).catch(() => {});
          // Never reached the wait limit (cannot happen with these constants): still answer.
          if (!answered) reject(new Error(timeoutMessage(requestType, requestId)));
        };
        entryPending.ceiling = setTimeout(checkCeiling, HARD_CEILING_MS);
        entryPending.rescheduleCeiling = (ms) => {
          clearTimeout(entryPending.ceiling);
          entryPending.ceiling = setTimeout(checkCeiling, Math.max(0, ms));
        };
      }
      this.pending.set(requestId, entryPending);

      conn.send(JSON.stringify(request), (err) => {
        if (err) {
          clearTimeout(timeout);
          clearTimeout(entryPending.ceiling);
          this.pending.delete(requestId);
          reject(err);
        }
      });
    });
  }

  /**
   * The answer a repeated requestKey gets from the file's newest job with that key: a
   * duplicate, or a refusal when the parameters differ. Undefined when no unexpired job has it.
   */
  private keyedAnswer(
    requestType: string,
    fileKey: string,
    requestKey: string,
    paramsHash: string
  ): { job: JobRecord; answer: BridgeResponse } | undefined {
    const job = this.jobs.findByKey(fileKey, requestKey);
    if (!job || job.state === "expired") return undefined;
    // Keys are per file, not per tool: a key a script used is not a search's.
    if (job.tool !== requestType) {
      return {
        job,
        answer: {
          type: requestType,
          requestId: job.jobId,
          error: `requestKey "${requestKey}" was already used for job ${job.jobId}, a ${job.tool} call, not ${requestType}. Use a new requestKey for this call, or call get_job with jobId ${job.jobId}.`,
        },
      };
    }
    if (job.paramsHash !== paramsHash) {
      return {
        job,
        answer: {
          type: requestType,
          requestId: job.jobId,
          error: `requestKey "${requestKey}" was already used for job ${job.jobId} with different parameters. Use a new requestKey for a different call, or call get_job with jobId ${job.jobId}.`,
        },
      };
    }
    return { job, answer: duplicateAnswer(requestType, job) };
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
    for (const [id, { reject, timeout, ceiling }] of this.pending) {
      clearTimeout(timeout);
      clearTimeout(ceiling);
      reject(new Error("Bridge closed"));
    }
    this.pending.clear();
    for (const id of [...this.lostPending.keys()]) this.dropLost(id);

    for (const [, entry] of this.connections) {
      entry.ws.close();
    }
    this.connections.clear();
    this.wss.close();
  }
}

/**
 * Why the ceiling ended a job: how long it ran, and which bound won. Progress fresh at
 * 15 minutes moves the end to its stall window, capped at 60 minutes; otherwise the plain
 * 15-minute limit applies.
 */
function ceilingReason(startedAt: number, lastProgressAt: number | undefined): string {
  const inspect = "Figma may still be running it; inspect the file before re-running.";
  if (lastProgressAt === undefined) return `exceeded 15 minutes. ${inspect}`;
  const now = Date.now();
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
function absoluteCapReason(sentAt: number, ranFrom: number | undefined): string {
  const minutes = (ms: number): number => Math.round(ms / 60_000);
  const inspect = "Figma may still be running it; inspect the file before re-running.";
  if (ranFrom !== undefined && ranFrom > sentAt) {
    return `ran for ${minutes(Date.now() - ranFrom)} minutes after waiting ${minutes(ranFrom - sentAt)} in the queue, and reached the 60-minute limit, counted from when the call was sent, which neither the queue nor progress can extend. ${inspect}`;
  }
  return `ran for ${minutes(Date.now() - sentAt)} minutes and reached the 60-minute limit, counted from when the call was sent, which progress cannot extend. ${inspect}`;
}

/** A progress frame's `waitingBehind`, kept only as two short strings. */
function waitingBehind(value: unknown): { waitingBehind?: { jobId: string; tool: string } } {
  const v = value as { jobId?: unknown; tool?: unknown } | null | undefined;
  if (!v || typeof v !== "object") return {};
  if (typeof v.jobId !== "string" || typeof v.tool !== "string") return {};
  return { waitingBehind: { jobId: v.jobId.slice(0, 80), tool: v.tool.slice(0, 80) } };
}

/** What an older plugin answers for a tool it does not know. */
const UNKNOWN_REQUEST = "Unknown request type";
const OLD_PLUGIN_ADVICE =
  "This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version.";

/**
 * Pick the connected file a call meant when its fileKey is not connected.
 * An exact key wins silently. Otherwise the only connected file, or the one file whose name
 * matches (any case), is used with a notice. Two or more candidates pick nothing.
 * An unknown `relay-` key is refused with `error`: it names a document that is not open.
 */
export function matchFile(
  files: ConnectedFile[],
  requested: string
): { file?: ConnectedFile; notice?: string; error?: string } {
  const exact = files.find((f) => f.fileKey === requested);
  if (exact) return { file: exact };
  // A durable relay key names one document: never route it to some other open file.
  if (/^relay-/.test(requested.trim())) {
    const list = files.length
      ? files.map((f) => `${f.fileName} (${f.fileKey})`).join(", ")
      : "none";
    return {
      error: `That file is not open in Figma. Connected files: ${list}. Open the file and launch the relay plugin, or pass one of these fileKeys.`,
    };
  }
  const used = (f: ConnectedFile, why: string): { file: ConnectedFile; notice: string } => ({
    file: f,
    notice: `Note: ${JSON.stringify(requested)} is not a connected fileKey, so this call used ${JSON.stringify(f.fileName)} (fileKey: ${f.fileKey}) ${why}. Pass fileKey "${f.fileKey}" next time.`,
  });
  if (files.length === 1) return used(files[0], "because it is the only connected file");
  const wanted = requested.trim().toLowerCase();
  if (!wanted) return {};
  const named = files.filter((f) => f.fileName.toLowerCase() === wanted);
  if (named.length === 1) return used(named[0], "because its name matches");
  return {};
}
