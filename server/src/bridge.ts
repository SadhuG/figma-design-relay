import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  BLANK_FILE_KEY,
  EDITOR_TYPES,
  isBlankFileKey,
  isReservedRelayKey,
  isWindowKey,
  publicToolName,
  RUN_SCRIPT_FONTS,
  withFile,
} from "./types.js";
import { ActivityLog } from "./activity.js";
import { isReadRequest } from "./reads.js";
import { withOlderPluginAdvice } from "./older-plugin.js";
import type { CallOrigin } from "./activity.js";
import type {
  BridgeRequest,
  BridgeResponse,
  ConnectedFile,
  EditorType,
  ListedFile,
  MatchedBy,
  SendOptions,
} from "./types.js";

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
  return (
    "Request timed out (3 minutes). Figma may still be running it, and its edits may continue " +
    "to appear. Do not re-run the same call blindly: inspect the result first (the ids you " +
    "planned to create, or the page) before retrying." +
    id
  );
}

interface PendingRequest {
  resolve: (resp: BridgeResponse) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  ws: WebSocket;
  /** The request type sent, so a refusal can be matched to it. */
  type: string;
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
  /** False when the key lasts only this plugin run. Absent on older plugins. */
  durable?: boolean;
  keyReason?: "duplicate" | "readonly";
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
 * What to do with a plugin dialling a key. `replace`: a reconnect of the same session, or the old
 * socket is no longer open. `rekey`: a different session holds the key on an open socket, so it
 * is probed before anything changes. The heartbeat's `isAlive` flag is not consulted: it is
 * false between a ping and its pong, and a newcomer arriving then must not evict a live original.
 */
export function connectionDecision(
  existing: { session: string; open: boolean } | undefined,
  session: string
): "accept" | "replace" | "rekey" {
  if (!existing) return "accept";
  if (existing.session === session || !existing.open) return "replace";
  return "rekey";
}

/** How long a possible duplicate's existing socket gets to answer before it counts as dead. */
export const REKEY_PROBE_MS = 2000;

/**
 * The quick-relaunch window: a newcomer with a live duplicate's key is held this long from its
 * arrival, unlisted (nothing is routed to it; the key keeps answering from the incumbent). If
 * the incumbent closes within it, the newcomer is a relaunch and takes the key at once; if the
 * incumbent is still open when it ends, the newcomer is a second copy and is asked to re-key.
 */
export const REKEY_HOLD_MS = 2000;

/** When each plugin socket first stopped being OPEN, on the monotonic clock. */
const leftOpen = new WeakMap<WebSocket, number>();
/** Sockets whose departure is already watched (`watchLeavingOpen`). */
const watchedLeaving = new WeakSet<WebSocket>();

/** Stamp the moment a socket stopped being OPEN; only the first stamp counts. */
export function markLeftOpen(ws: WebSocket, at = performance.now()): void {
  if (!leftOpen.has(ws)) leftOpen.set(ws, at);
}

/** When a socket first stopped being OPEN (`performance.now()`), or undefined while it is. */
export function leftOpenAt(ws: WebSocket): number | undefined {
  return leftOpen.get(ws);
}

/**
 * Stamp a registered plugin socket the moment it first stops being OPEN, whichever side ends
 * it. Node's ws (8.19.0) calls the socket's own public `close()` when a peer's close frame
 * arrives (`receiverOnConclude`, lib/websocket.js lines 1166-1167), before the readyState
 * leaves OPEN, so wrapping `close()` and `terminate()` stamps both our closes and the peer's.
 * Bun's server socket never calls `close()` for a peer close: it goes from OPEN straight to
 * CLOSED and emits 'close', which the fallback stamps, as it does an error or a dropped TCP
 * connection on either runtime.
 */
function watchLeavingOpen(ws: WebSocket): void {
  if (watchedLeaving.has(ws)) return;
  watchedLeaving.add(ws);
  const close = ws.close;
  const terminate = ws.terminate;
  ws.close = function (this: WebSocket, ...args: Parameters<WebSocket["close"]>) {
    markLeftOpen(ws);
    return close.apply(ws, args);
  };
  ws.terminate = function () {
    markLeftOpen(ws);
    return terminate.call(ws);
  };
  ws.on("close", () => markLeftOpen(ws));
  ws.on("error", () => markLeftOpen(ws));
}

/** A duplicate-key newcomer's hold, while it is pending (`Bridge.held`). */
interface PendingHold {
  fileKey: string;
  /** `performance.now()` at which the hold must be decided. */
  deadline: number;
  /** Aborted when the hold settles early or the bridge closes: its timer and listeners go. */
  cancel: AbortController;
  /** Decide the hold as of its deadline, synchronously (`aliveAtDeadline`). */
  settle: () => void;
}

/**
 * The one fact every hold decision rests on: a socket was alive at a deadline if it had not
 * left OPEN by then. Which close callback happens to run first does not change it.
 */
export function aliveAtDeadline(ws: WebSocket, deadline: number): boolean {
  const left = leftOpenAt(ws);
  return left === undefined || left > deadline;
}

/**
 * Settles when the socket closes (true) or `ms` pass (false), whichever comes first. Aborting
 * `signal` clears the timer and the listener at once, and settles false.
 */
function closedWithin(ws: WebSocket, ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const done = (closed: boolean) => {
      clearTimeout(timer);
      ws.off("close", onClose);
      signal.removeEventListener("abort", onAbort);
      resolve(closed);
    };
    const onClose = () => done(true);
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(false), ms);
    ws.on("close", onClose);
    signal.addEventListener("abort", onAbort);
  });
}

/**
 * Ping a socket: "answered" if it pongs or sends anything in time, "closed" if it closes (or
 * cannot be pinged), "timeout" if it stays silent for `timeoutMs`. Aborting `signal` clears the
 * timer and every listener at once, and settles "closed".
 */
function probeAlive(
  ws: WebSocket,
  timeoutMs: number,
  signal: AbortSignal
): Promise<"answered" | "closed" | "timeout"> {
  return new Promise((resolve) => {
    if (signal.aborted || ws.readyState !== WebSocket.OPEN) return resolve("closed");
    const finish = (result: "answered" | "closed" | "timeout") => {
      clearTimeout(timer);
      ws.off("pong", onAlive);
      ws.off("message", onAlive);
      ws.off("close", onDead);
      signal.removeEventListener("abort", onDead);
      resolve(result);
    };
    const onAlive = () => finish("answered");
    const onDead = () => finish("closed");
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    ws.on("pong", onAlive);
    ws.on("message", onAlive);
    ws.on("close", onDead);
    signal.addEventListener("abort", onDead);
    try {
      ws.ping();
    } catch {
      finish("closed");
    }
  });
}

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

export class Bridge {
  private wss: WebSocketServer;
  private connections = new Map<string, ConnectionEntry>();
  private pending = new Map<string, PendingRequest>();
  /**
   * Newcomers held, unlisted, while a duplicate-key probe of the incumbent runs, each with its
   * hold: the key, the deadline (monotonic, `performance.now()`), the controller that cancels
   * it, and how to settle it at the deadline.
   */
  private held = new Map<WebSocket, PendingHold>();
  /** Keys whose overdue holds are being settled right now (`flushOverdueHolds`). */
  private flushing = new Set<string>();
  /** Held newcomers whose error guard is installed: once per socket, however many holds. */
  private guarded = new WeakSet<WebSocket>();
  private counter = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private followerCount = 0;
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
   * @param maxFirstSeen - The first-connection cache's cap; small only in tests.
   */
  constructor(
    private activity: ActivityLog = new ActivityLog(),
    private maxFirstSeen: number = MAX_FIRST_SEEN
  ) {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("error", (err) => {
      console.error("WebSocketServer error:", err);
    });

    this.pingTimer = setInterval(() => this.heartbeat(), 30_000);
  }

  /** One heartbeat tick: drop sockets that missed the last ping, then ping the rest. */
  heartbeat(): void {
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
      session,
      durable,
      keyReason,
      pluginVersion,
      build,
    } = Object.fromEntries(url.searchParams);
    // A plugin from 0.13.0 on sends its relay- key here and a session key as fileKey, which is
    // all a 0.12 leader reads: such a leader cannot keep two copies with one stored key apart.
    // This leader can, so it files the plugin under the relay- key.
    const fileKey = relayKey?.startsWith("relay-") ? relayKey : sentKey;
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
    } = {},
    /**
     * A held newcomer resuming: when it was first held (`performance.now()`; a re-hold keeps
     * that deadline, never restarts it), and whether the hold ended because that deadline came.
     */
    hold?: { since: number; expired: boolean }
  ): void {
    // A connection about to take or share this key is an event that changes who owns it:
    // overdue holds on the key are settled first, against the key as it stood at their
    // deadline. (A resuming newcomer's own hold has already left `held`.)
    this.flushOverdueHolds(fileKey);
    const { session, durable, keyReason, ...labels } = versions;
    const existing = this.connections.get(fileKey);
    // An older plugin sends no session: keep replacing, as before.
    const decision =
      existing && session !== undefined && existing.session !== undefined && !existing.legacySession
        ? connectionDecision(
            {
              session: existing.session,
              // A held newcomer is decided by the key's socket as of its deadline: alive if it
              // had not left OPEN by then, however late its close callbacks run. A fresh
              // arrival is decided by the socket as it is now.
              open: hold
                ? aliveAtDeadline(existing.ws, hold.since + REKEY_HOLD_MS)
                : existing.ws.readyState === WebSocket.OPEN,
            },
            session
          )
        : existing
          ? "replace"
          : "accept";
    if (decision === "rekey") {
      // A relaunch can reach us before the old socket's close does, so probe first. The newcomer
      // is held, unlisted, while the old socket answers or times out.
      const old = existing!;
      // The relaunch window runs from the newcomer's arrival: an incumbent that reconnects
      // mid-hold holds it again, against the same deadline.
      // Monotonic: a wall-clock step must not move a deadline.
      const now = performance.now();
      const heldSince = hold?.since ?? now;
      const deadline = heldSince + REKEY_HOLD_MS;
      const rehold = hold !== undefined;
      // The deadline's one decision point (the hold's `settle` lands here): resumed at or after
      // the deadline, with another session's socket alive on the key at that deadline (decision
      // "rekey" says so), the newcomer is a second copy. Decide at once: any wait, even a
      // zero-delay one, leaves a gap in which that socket could close and hand the durable key
      // to the duplicate. (Not "rekey": the accept/replace path below files the newcomer.)
      if (rehold && (hold.expired || now >= deadline)) {
        if (ws.readyState === WebSocket.OPEN) this.rekeyNewcomer(ws, fileName, fileKey);
        return;
      }
      // Once per socket: an incumbent that reconnects mid-hold holds the same newcomer again.
      if (!this.guarded.has(ws)) {
        this.guarded.add(ws);
        ws.on("error", () => {});
      }
      // Shutdown, or an early settle, aborts this: the hold's timer and listeners go at once.
      const cancel = new AbortController();
      // Which wait the hold is in: probing the incumbent, or (answered) the rest of the window.
      let phase: "probe" | "wait" = "probe";
      // The hold leaves `held` only when it settles, never when the newcomer closes: the probe
      // of the incumbent runs on, and shutdown must still be able to stop it. True for the one
      // caller that settles it.
      const finished = (): boolean => {
        if (this.held.get(ws) !== pending) return false;
        this.held.delete(ws);
        return true;
      };
      const resume = (expired: boolean) => {
        if (ws.readyState !== WebSocket.OPEN) return; // The newcomer gave up meanwhile.
        this.handleConnection(ws, fileKey, fileName, editorType, wantsStatus, versions, {
          since: heldSince,
          expired,
        });
      };
      // The hold's one deadline decision, synchronous, never behind a timer. It runs from the
      // hold's own timers, or earlier from flushOverdueHolds, when an event that changes the
      // key's owner is handled past the deadline (a busy loop can run that before the timer).
      // Either way the resume decides by `aliveAtDeadline`: the key's socket re-keys the
      // newcomer if it had not left OPEN by the deadline, and otherwise the newcomer is filed.
      const settle = () => {
        if (!finished()) return; // Settled already.
        cancel.abort();
        if (phase === "probe" && !rehold) {
          // Silent until the deadline on the first hold: the incumbent is dead.
          this.dropConnection(fileKey, old.ws);
          old.ws.terminate();
        }
        resume(true);
      };
      const pending: PendingHold = { fileKey, deadline, cancel, settle };
      this.held.set(ws, pending);
      // Said at once, so the panel waits for relay-status (or the re-key) instead of calling an
      // open socket Live on its timer while it is held unlisted. Sent on each hold.
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "relay-pending" }));
      // A re-hold probes only until the original deadline, so a late reconnect cannot stretch
      // the window: a fresh full probe of a reconnect that pongs late (or never) would outlast
      // it and hand the durable key to the newcomer. Before the deadline (checked above), so
      // never zero.
      const probeMs = rehold ? deadline - now : REKEY_PROBE_MS;
      const probeReachesDeadline = rehold || REKEY_PROBE_MS >= REKEY_HOLD_MS;
      void probeAlive(old.ws, probeMs, cancel.signal).then(async (result) => {
        if (cancel.signal.aborted) return; // Settled early, or the bridge closed.
        if (result === "answered" && old.ws.readyState === WebSocket.OPEN) {
          // A socket that answers and then closes (ws pongs on its own, then the old window
          // goes) is no live duplicate: hold the newcomer for the rest of the relaunch window,
          // taking the key at once if the incumbent closes, before pushing it off the key. An
          // answer handled at or past the deadline is settled now, with the incumbent open.
          phase = "wait";
          const wait = deadline - performance.now();
          if (wait <= 0) return settle();
          const closed = await closedWithin(old.ws, wait, cancel.signal);
          if (cancel.signal.aborted) return;
          if (!closed) return settle();
        } else if (result === "timeout" && probeReachesDeadline) {
          return settle();
        }
        // The incumbent is gone before the deadline (a close past it settles the hold first,
        // in dropConnection): the newcomer is a relaunch and takes the key, unless another
        // session's socket holds it by now (a reconnect), which holds it again until the same
        // deadline.
        if (!finished()) return;
        this.dropConnection(fileKey, old.ws);
        old.ws.terminate();
        resume(false);
      });
      return;
    }
    // First of all its listeners, so the stamp is set before any other close handler runs.
    watchLeavingOpen(ws);
    this.departed.forget(fileKey);
    this.connections.set(fileKey, {
      ws,
      fileKey,
      fileName,
      editorType,
      ...labels,
      // A plugin before 0.13.0 sends no session. Pinned follow-ups (the search fan-out, a
      // screenshot batch, Code Connect writes) need one, so the leader makes a token for this
      // connection; a socket that replaces it gets a new one, so a pin to the old is refused.
      session: session ?? `conn-${randomUUID()}`,
      ...(session === undefined ? { legacySession: true } : {}),
      ...(durable === undefined ? {} : { durable }),
      ...(durable === false && keyReason ? { keyReason } : {}),
      isAlive: true,
      wantsStatus,
      connectedAt: Date.now(),
      connectSeq: this.firstSeenSeq(fileKey),
    });
    console.error(`Plugin connected: ${fileName} (${fileKey})`);
    // Replace the existing connection for the same file only once this one is filed: its close
    // can run other work at once (a held newcomer's check, on some runtimes), which must see
    // this connection holding the key, never an empty slot. Its own close handler then drops
    // nothing, since the key no longer names its socket.
    if (existing) existing.ws.close();
    if (wantsStatus) this.sendStatus(ws);

    ws.on("pong", () => {
      const entry = this.connections.get(fileKey);
      if (entry && entry.ws === ws) entry.isAlive = true;
    });

    ws.on("message", (data) => {
      try {
        const resp: BridgeResponse = JSON.parse(data.toString());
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
        const pending = this.pending.get(resp.requestId);
        if (pending && pending.ws === ws) {
          clearTimeout(pending.timeout);
          this.pending.delete(resp.requestId);
          if (resp.error !== undefined) {
            resp.error = withOlderPluginAdvice(resp.error, resp.code, pending.type);
          }
          pending.resolve(resp);
        }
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
  /** Ask a held newcomer, a second copy of an open file, to take another key; then close it. */
  private rekeyNewcomer(ws: WebSocket, fileName: string, fileKey: string): void {
    console.error(`Duplicate file key, asking the newcomer to re-key: ${fileName} (${fileKey})`);
    ws.send(JSON.stringify({ type: "relay-rekey" }), () => ws.close());
  }

  /**
   * Settle every hold on `fileKey` whose deadline has passed, before an event that changes who
   * owns the key is handled. A busy event loop can run such an event (a close, a new
   * connection) before a hold's own timer, though it happened after the deadline; each hold
   * is decided against the key as it stood before this event, by when its socket left OPEN
   * (`aliveAtDeadline`). One flush per key settles them in deadline order: settling a hold
   * resumes its newcomer through handleConnection and may drop a socket, and those internal
   * steps apply their own decisions without starting another flush (`flushing`), so a later
   * copy is never decided ahead of an earlier one.
   */
  private flushOverdueHolds(fileKey: string): void {
    if (this.flushing.has(fileKey)) return;
    const now = performance.now();
    const overdue = [...this.held.values()]
      .filter((pending) => pending.fileKey === fileKey && now >= pending.deadline)
      .sort((a, b) => a.deadline - b.deadline);
    if (overdue.length === 0) return;
    this.flushing.add(fileKey);
    try {
      for (const pending of overdue) pending.settle();
    } finally {
      this.flushing.delete(fileKey);
    }
  }

  private dropConnection(fileKey: string, ws: WebSocket): boolean {
    // Every departure (close, error, heartbeat) passes here before it changes the key's owner.
    this.flushOverdueHolds(fileKey);
    const current = this.connections.get(fileKey);
    if (current?.ws !== ws) return false;
    this.connections.delete(fileKey);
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

  private rejectPendingForSocket(ws: WebSocket, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.ws === ws) {
        clearTimeout(p.timeout);
        this.pending.delete(id);
        p.reject(new Error(reason));
      }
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
    if (isBlankFileKey(fileKey)) throw new Error(BLANK_FILE_KEY);
    // Exact means "this file, by key": with no key, the sole-file default would be a guess.
    if (options.exact && !fileKey) {
      throw new Error(
        "Exact routing needs a fileKey, and none was given, so this request was not sent to a guessed file. Call the tool again; pass a fileKey from list_files if several files are open."
      );
    }
    // Every key lookup (connected, departed, relaunch, exactness) uses the trimmed key, as Code
    // Connect does; only the name match keeps the caller's own text (`requested`).
    const requested = fileKey;
    fileKey = fileKey?.trim();
    if (fileKey) {
      const exact = this.connections.get(fileKey);
      if (exact && options.exact && options.session !== undefined) {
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
  describeConnections(): Array<ConnectedFile & { connectedAt: number; lastCallAt?: number }> {
    return [...this.connections.values()].map((entry) => ({
      fileKey: entry.fileKey,
      fileName: entry.fileName,
      ...(entry.editorType ? { editorType: entry.editorType } : {}),
      connectedAt: entry.connectedAt,
      ...(entry.lastCallAt === undefined ? {} : { lastCallAt: entry.lastCallAt }),
    }));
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
      ...(withSessions && entry.session !== undefined ? { session: entry.session } : {}),
    }));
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
    options: SendOptions = {}
  ): Promise<BridgeResponse> {
    // The activity log (the dashboard) names the public tool; dispatch keeps the wire name.
    const logged = publicToolName(requestType);
    return new Promise((resolveCall, rejectCall) => {
      let entry: ConnectionEntry;
      let notice: string | undefined;
      let matchedBy: MatchedBy | undefined;
      try {
        ({ entry, notice, matchedBy } = this.resolveConnection(requestType, fileKey, options));
      } catch (err) {
        this.activity.start(logged, origin, null)((err as Error).message);
        rejectCall(err);
        return;
      }

      // Every way this promise settles goes through these two, so each call is
      // logged exactly once, timeouts and disconnects included.
      const finish = this.activity.start(logged, origin, {
        fileKey: entry.fileKey,
        fileName: entry.fileName,
      });
      const resolve = (plugin: BridgeResponse): void => {
        finish(plugin.error);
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
        if (!notice) return resolveCall(resp);
        // The error text survives the follower hop, so the notice rides in it too.
        resolveCall({
          ...resp,
          notice,
          ...(resp.error
            ? {
                error: `${resp.error}

${notice}`,
              }
            : {}),
        });
      };
      // A failure after the file was chosen still names it, so a tool can stay on that file.
      const reject = (err: Error): void => {
        finish(err.message);
        const file = {
          fileKey: entry.fileKey,
          fileName: entry.fileName,
          matchedBy,
          ...(entry.session === undefined ? {} : { session: entry.session }),
        };
        if (!notice) return rejectCall(withFile(err, file));
        const withNotice = new Error(`${err.message}

${notice}`);
        withNotice.cause = err;
        rejectCall(withFile(withNotice, file));
      };
      const conn = entry.ws;

      if (conn.readyState !== WebSocket.OPEN) {
        reject(new Error("Plugin not connected"));
        return;
      }

      // Connection state outlives the bounded completed-call log, and updates
      // when a request leaves rather than when concurrent calls finish.
      entry.lastCallAt = Date.now();

      const requestId = this.nextId();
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

      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(timeoutMessage(requestType, requestId)));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(requestId, { resolve, reject, timeout, ws: conn, type: requestType });

      conn.send(JSON.stringify(request), (err) => {
        if (err) {
          clearTimeout(timeout);
          this.pending.delete(requestId);
          reject(err);
        }
      });
    });
  }

  private nextId(): string {
    this.counter++;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    return `req-${hh}${mm}${ss}-${this.counter}`;
  }

  close(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    // Reject all pending requests
    for (const [id, { reject, timeout }] of this.pending) {
      clearTimeout(timeout);
      reject(new Error("Bridge closed"));
    }
    this.pending.clear();

    for (const [, entry] of this.connections) {
      entry.ws.close();
    }
    this.connections.clear();
    // Cancel every hold first: its timer and probe listeners go now, not when the peer closes
    // or the deadline passes, and its newcomer is never filed.
    for (const [ws, hold] of this.held) {
      hold.cancel.abort();
      ws.close();
    }
    this.held.clear();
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
