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
 *
 * The TCP fallback is late, and only ever in the safe direction. A FIN or RST without a close
 * frame (ws sets CLOSING itself, without calling `close()`) is stamped only when Node delivers
 * 'close' or 'error', and event-loop work can stretch that delay. A stamp pushed past the
 * deadline makes a socket that really left before it look alive then, so the hold re-keys a
 * newcomer that was a legitimate relaunch (it reconnects under another key). It can never give
 * a second copy the durable key: a late stamp only moves the departure later, never earlier.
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

/** When each plugin socket's latest frame (a message or a pong) reached it, monotonic. */
const heardAt = new WeakMap<WebSocket, number>();

/**
 * Stamp each message and pong as it reaches a registered plugin socket. Installed before the
 * socket's other 'message' and 'pong' listeners, so the stamp is the arrival, not the moment
 * a later listener runs: a stall in the response parser cannot make an on-time answer late.
 */
function watchHeard(ws: WebSocket): void {
  const stamp = () => heardAt.set(ws, performance.now());
  ws.on("message", stamp);
  ws.on("pong", stamp);
}

/**
 * The facts a hold is decided by. Each is recorded synchronously, on the monotonic clock
 * (`performance.now()`), by the event handler that saw it happen, never by a timer or a
 * promise continuation, so the order in which callbacks run cannot change them.
 */
export interface HoldFacts {
  /** When the hold must be decided: the newcomer's arrival plus `REKEY_HOLD_MS`. */
  deadline: number;
  /**
   * The newcomer's first hold, against the socket it found on the key. False once a reconnect
   * of that incumbent took the key over mid-hold (a re-hold): a socket that has only just
   * connected need not answer to count as alive.
   */
  firstHold: boolean;
  /** When the incumbent first answered the probe: its pong, or any message (`'pong'` handler). */
  answeredAt?: number;
  /** When the incumbent first left OPEN (`leftOpenAt`). */
  leftOpenAt?: number;
}

/**
 * The one hold decision, pure. "rekey": the newcomer is a second copy of an open file and is
 * told to take another key. "file": the newcomer is a relaunch and takes the key.
 * - The incumbent is alive at the deadline if it had not left OPEN by then (`leftOpenAt`
 *   undefined or later than the deadline). Not alive: "file".
 * - A first hold whose incumbent had not answered the probe by the deadline (`answeredAt`
 *   undefined or later) counts it dead: "file".
 * - Otherwise "rekey".
 * The bridge applies decisions per key in deadline order, with one more rule there
 * (`applyHold`): a newcomer is only ever filed over its hold's incumbent, so a "file" that finds
 * the key already given to someone else (an earlier copy, or an older plugin's session-less
 * reconnect) re-keys instead.
 */
export function decideHold(facts: HoldFacts): "rekey" | "file" {
  const { deadline, firstHold, answeredAt, leftOpenAt } = facts;
  if (leftOpenAt !== undefined && leftOpenAt <= deadline) return "file";
  if (firstHold && (answeredAt === undefined || answeredAt > deadline)) return "file";
  return "rekey";
}

/**
 * A hold's decision at `now`, once it can no longer change; undefined while it can. From the
 * deadline on, it is `decideHold`. Before it, only an incumbent that has already left OPEN
 * fixes the outcome (it cannot have been alive at the deadline): the newcomer is a relaunch
 * and takes the key at once.
 */
export function holdDecisionAt(facts: HoldFacts, now: number): "rekey" | "file" | undefined {
  if (now >= facts.deadline) return decideHold(facts);
  if (facts.leftOpenAt !== undefined && facts.leftOpenAt <= now) return decideHold(facts);
  return undefined;
}

/**
 * How many re-keyed newcomer sessions the bridge remembers (`Bridge.rekeyedSessions`), so a
 * late retry of one is re-keyed again. Only seconds of memory are needed; the cap bounds it.
 */
export const MAX_REKEYED_SESSIONS = 256;

function rekeyedSessionKey(fileKey: string, session: string): string {
  return `${fileKey}\n${session}`;
}

/** One socket of a held newcomer, and what it connected with. */
interface HoldCandidate {
  ws: WebSocket;
  fileName: string;
  editorType: EditorType | undefined;
  wantsStatus: boolean;
  versions: ConnectionVersions;
}

/**
 * Which of a hold's candidates speaks for the newcomer: the most recently arrived one that is
 * still OPEN, or none when every one has gone.
 */
function representative(hold: PendingHold): HoldCandidate | undefined {
  for (let k = hold.candidates.length - 1; k >= 0; k--) {
    if (hold.candidates[k].ws.readyState === WebSocket.OPEN) return hold.candidates[k];
  }
  return undefined;
}

/** A duplicate-key newcomer's hold, while it is pending (`Bridge.held`). */
interface PendingHold {
  fileKey: string;
  /** The held newcomer's plugin session: every candidate's. */
  session: string;
  /**
   * The newcomer's sockets, in the order they reached the relay: its first, then any retry
   * of the same session. Each comes with what it connected with, to file it if it is a
   * relaunch. The representative is the newest one still OPEN (`representative`).
   */
  candidates: HoldCandidate[];
  /** The socket on the key the newcomer is held against; a reconnect of it takes over. */
  incumbent: WebSocket;
  deadline: number;
  firstHold: boolean;
  /** Set by the answer handler on `incumbent`, synchronously. */
  answeredAt?: number;
  /** Takes the answer handlers off `incumbent` (when the hold ends or moves to a reconnect). */
  unlisten: () => void;
  /**
   * The fallback that flushes the key at the deadline when no other event comes first. Set only
   * by `Bridge.armHoldTimer`; live for as long as the hold is registered.
   */
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** What a plugin connected with, beyond its key, name and editor. */
type ConnectionVersions = {
  pluginVersion?: string;
  build?: string;
  session?: string;
  durable?: boolean;
  keyReason?: "duplicate" | "readonly";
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

export class Bridge {
  private wss: WebSocketServer;
  private connections = new Map<string, ConnectionEntry>();
  private pending = new Map<string, PendingRequest>();
  /**
   * Holds of newcomers held, unlisted, against a live-looking duplicate's key: each with its
   * newcomer's sockets, the incumbent, the deadline (monotonic) and the facts recorded so far.
   * At most one per key and newcomer session. A hold ends only in `flushHolds`, or is
   * cancelled by `close()`.
   */
  private held = new Set<PendingHold>();
  /** Keys whose holds are being decided right now (`flushHolds`). */
  private flushing = new Set<string>();
  /**
   * Newcomer sessions whose hold on a key ended in a re-key (`rekeyedSessionKey`), oldest
   * first, bounded by `MAX_REKEYED_SESSIONS`. A session is one plugin run, and a re-keyed run
   * never asks for that key again, so a socket of it that arrives later is a delayed retry:
   * it inherits the re-key instead of taking the durable key.
   */
  private rekeyedSessions = new Set<string>();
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
    versions: ConnectionVersions = {}
  ): void {
    // Taken on arrival, before anything is settled: the moment this connection came, and the
    // key's holder then. Settling can drop that holder or stall, and must change neither.
    const cutoff = performance.now();
    const { session } = versions;
    const incumbent = this.connections.get(fileKey);
    if (session !== undefined) {
      const retried = [...this.held].find(
        (hold) => hold.fileKey === fileKey && hold.session === session
      );
      if (retried) {
        // A held newcomer's panel retrying. The new socket joins its hold before anything is
        // settled, so a decision already due is delivered to the live socket, not an obsolete one.
        this.joinHold(retried, { ws, fileName, editorType, wantsStatus, versions });
        this.flushHolds(fileKey, { cutoff });
        this.flushHolds(fileKey);
        return;
      }
      if (this.rekeyedSessions.has(rekeyedSessionKey(fileKey, session))) {
        // Its hold was already decided a re-key: the retry inherits that decision, and can
        // never fall through to the durable key.
        this.guardHeld(ws);
        this.rekeyNewcomer(ws, fileName, fileKey);
        return;
      }
    }
    // A new connection changes who may own this key. Holds already due when it came are
    // decided first, against the key as it stood before this connection.
    this.flushHolds(fileKey, { cutoff });
    const holder = this.connections.get(fileKey);
    const ownSession =
      session !== undefined &&
      incumbent &&
      !incumbent.legacySession &&
      incumbent.session === session;
    // No copy took the key while the due holds were settled: it is the incumbent's, or empty.
    if (ownSession && (holder === undefined || holder.ws === incumbent.ws)) {
      // The key's own plugin reconnecting: it is the incumbent, back, even while its old socket
      // is still CLOSING or a settled hold has just dropped it. It takes the key before a hold
      // that was not yet due can be decided against the leaving socket, and those holds move
      // to it with their deadlines (`moveHoldsTo`); only then is anything else decided.
      this.registerConnection(ws, fileKey, fileName, editorType, wantsStatus, versions);
      this.flushHolds(fileKey);
      return;
    }
    this.flushHolds(fileKey);
    const existing = this.connections.get(fileKey);
    // An older plugin sends no session: keep replacing, as before.
    const decision =
      existing && session !== undefined && existing.session !== undefined && !existing.legacySession
        ? connectionDecision(
            { session: existing.session, open: existing.ws.readyState === WebSocket.OPEN },
            session
          )
        : existing
          ? "replace"
          : "accept";
    if (decision === "rekey") {
      // `connectionDecision` re-keys only a newcomer with a session.
      this.holdNewcomer(existing!.ws, fileKey, session!, {
        ws,
        fileName,
        editorType,
        wantsStatus,
        versions,
      });
      return;
    }
    this.registerConnection(ws, fileKey, fileName, editorType, wantsStatus, versions);
  }

  /**
   * Hold a newcomer, unlisted, against the open socket of another plugin session on its key. A
   * relaunch can reach the relay before the old socket's close does, so the incumbent is
   * probed, and the hold is decided by `decideHold` from the facts recorded as they happen:
   * whether the incumbent answered by the deadline, and whether it left OPEN by then. The hold
   * ends only in `flushHolds`, which runs on every event that can change who owns the key and,
   * as a fallback, on this hold's own deadline timer; `close()` cancels it.
   */
  private holdNewcomer(
    incumbent: WebSocket,
    fileKey: string,
    session: string,
    candidate: HoldCandidate
  ): void {
    const ws = candidate.ws;
    this.guardHeld(ws);
    // Monotonic: a wall-clock step must not move a deadline.
    const deadline = performance.now() + REKEY_HOLD_MS;
    const hold: PendingHold = {
      fileKey,
      session,
      candidates: [candidate],
      incumbent,
      deadline,
      firstHold: true,
      unlisten: () => {},
      timer: undefined,
    };
    this.held.add(hold);
    this.armHoldTimer(hold);
    this.listenForAnswer(hold);
    // Said at once, so the panel waits for relay-status (or the re-key) instead of calling an
    // open socket Live on its timer while it is held unlisted. Sent on each hold.
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "relay-pending" }));
    try {
      incumbent.ping();
    } catch {
      // Unpingable: it will not answer, and its leaving is recorded when it goes.
    }
  }

  /**
   * A hold's deadline timer, the fallback that flushes its key when no other event comes first.
   * The one place a hold's timer is set: while the hold is registered it always has a live
   * timer. A timer can fire a little before the monotonic deadline (the clocks differ), so a
   * hold its flush leaves pending is re-armed here for the time left, at least 1 ms.
   */
  private armHoldTimer(hold: PendingHold): void {
    clearTimeout(hold.timer);
    const left = Math.max(1, hold.deadline - performance.now());
    hold.timer = setTimeout(() => {
      hold.timer = undefined;
      this.flushHolds(hold.fileKey);
      if (this.held.has(hold)) this.armHoldTimer(hold);
    }, left);
  }

  /** Once per socket: a held newcomer's own errors must not crash the relay. */
  private guardHeld(ws: WebSocket): void {
    if (this.guarded.has(ws)) return;
    this.guarded.add(ws);
    ws.on("error", () => {});
  }

  /**
   * A held newcomer's plugin connected again (same key, same session) before its hold ended:
   * the new socket joins the same hold as another candidate, and the hold keeps its deadline,
   * incumbent and the facts recorded so far. Nothing is closed here. Without a client attempt
   * number the relay cannot tell which of a panel's sockets is its latest attempt (a delayed
   * older upgrade can arrive after a newer one), so it keeps every live attempt and never lets
   * a superseded one strand the key: the newest candidate still OPEN represents the newcomer
   * when the hold is settled, and if it has gone the next newest open one does. The others
   * end silently then (`applyHold`).
   */
  private joinHold(hold: PendingHold, candidate: HoldCandidate): void {
    this.guardHeld(candidate.ws);
    hold.candidates.push(candidate);
    if (candidate.ws.readyState === WebSocket.OPEN) {
      candidate.ws.send(JSON.stringify({ type: "relay-pending" }));
    }
  }

  /**
   * Record the incumbent's first answer (a pong, or any message) on the hold, in the handler.
   * The time is the frame's arrival (`watchHeard`, which runs before the socket's parser), not
   * when this listener, installed after it, gets to run.
   */
  private listenForAnswer(hold: PendingHold): void {
    const incumbent = hold.incumbent;
    const onAnswer = () => {
      hold.answeredAt ??= heardAt.get(incumbent) ?? performance.now();
    };
    incumbent.on("pong", onAnswer);
    incumbent.on("message", onAnswer);
    hold.unlisten = () => {
      incumbent.off("pong", onAnswer);
      incumbent.off("message", onAnswer);
    };
  }

  /**
   * A socket took the key over from a held newcomer's incumbent (that incumbent's plugin
   * reconnecting): the hold now waits on the new socket, against the same deadline, as a
   * re-hold. Not for an older plugin's session-less socket or the newcomer's own session:
   * those holds stay on their old incumbent, which is leaving, and a newcomer is never filed
   * over a socket that is not its incumbent (`applyHold`).
   */
  private moveHoldsTo(fileKey: string, entry: ConnectionEntry): void {
    for (const hold of this.held) {
      if (hold.fileKey !== fileKey || hold.incumbent === entry.ws) continue;
      if (entry.legacySession || entry.session === hold.session) continue;
      hold.unlisten();
      hold.incumbent = entry.ws;
      hold.firstHold = false;
      hold.answeredAt = undefined;
      this.listenForAnswer(hold);
      for (const { ws } of hold.candidates) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "relay-pending" }));
      }
    }
  }

  /**
   * The one exit for holds. Decide every hold on `fileKey` whose outcome is fixed by now
   * (`holdDecisionAt`: due, or its incumbent has left OPEN), all against the facts as they
   * stand before anything is applied, then apply them in deadline order (`applyHold`). It runs
   * on every event that can change the key's owner (a new connection, any drop) and on each
   * hold's own deadline timer. The steps it applies (filing a newcomer, dropping a dead
   * incumbent) never start another flush of the key (`flushing`); afterwards it looks again,
   * since a filing can move other holds onto the new socket.
   * @param cutoff - Decide only holds whose deadline is at or before this time, each by
   *   `decideHold` (its facts as of its own deadline): a new connection's first step, with
   *   the time it arrived, so a reconnect of the incumbent can still take over a hold that was
   *   not yet due then. Fixed for the whole pass: however long settling takes (a stalled
   *   send, say), a hold due after the cutoff is never settled in it.
   */
  private flushHolds(fileKey: string, { cutoff }: { cutoff?: number } = {}): void {
    if (this.flushing.has(fileKey)) return;
    this.flushing.add(fileKey);
    try {
      for (;;) {
        const now = cutoff ?? performance.now();
        const decided: Array<[PendingHold, "rekey" | "file"]> = [];
        for (const hold of [...this.held].sort((a, b) => a.deadline - b.deadline)) {
          if (hold.fileKey !== fileKey) continue;
          if (cutoff !== undefined && hold.deadline > cutoff) continue;
          const decision = holdDecisionAt(this.holdFacts(hold), now);
          if (decision) decided.push([hold, decision]);
        }
        if (decided.length === 0) return;
        // Every decision is made before any is applied; only then do the holds end.
        for (const [hold] of decided) this.endHold(hold);
        for (const [hold, decision] of decided) this.applyHold(hold, decision);
      }
    } finally {
      this.flushing.delete(fileKey);
    }
  }

  private holdFacts(hold: PendingHold): HoldFacts {
    return {
      deadline: hold.deadline,
      firstHold: hold.firstHold,
      answeredAt: hold.answeredAt,
      leftOpenAt: leftOpenAt(hold.incumbent),
    };
  }

  /** Take a hold out of `held` and off its incumbent, and stop its timer. */
  private endHold(hold: PendingHold): void {
    this.held.delete(hold);
    hold.unlisten();
    clearTimeout(hold.timer);
  }

  /**
   * Carry out a decided hold. "file": the incumbent is dead or gone, so if it still holds the
   * key it is dropped (the newcomer present or not), and the newcomer takes the key; but a key
   * already given to someone else (an earlier copy in this flush, or an older plugin's
   * session-less reconnect) is not taken from them, and the newcomer is re-keyed instead.
   * "rekey": the newcomer is a second copy of an open file. The decision goes to the
   * newcomer's representative (`representative`); its other candidates are closed silently,
   * never filed or sent relay-status.
   */
  private applyHold(hold: PendingHold, decision: "rekey" | "file"): void {
    const { fileKey } = hold;
    const chosen = representative(hold);
    for (const { ws } of hold.candidates) if (ws !== chosen?.ws) ws.close();
    const holder = this.connections.get(fileKey);
    const keyIsIncumbents = holder === undefined || holder.ws === hold.incumbent;
    if (decision === "file" && holder?.ws === hold.incumbent) {
      this.dropConnection(fileKey, hold.incumbent);
      hold.incumbent.terminate();
    }
    const rekey = decision === "rekey" || !keyIsIncumbents;
    // Remembered whether or not the newcomer is still here: its retry inherits the re-key.
    if (rekey) this.rememberRekeyed(fileKey, hold.session);
    if (!chosen) return; // The newcomer gave up meanwhile: every candidate has gone.
    if (rekey) return this.rekeyNewcomer(chosen.ws, chosen.fileName, fileKey);
    // The newcomer is a relaunch and keeps the key.
    const { ws, fileName, editorType, wantsStatus, versions } = chosen;
    this.registerConnection(ws, fileKey, fileName, editorType, wantsStatus, versions);
  }

  private rememberRekeyed(fileKey: string, session: string): void {
    const key = rekeyedSessionKey(fileKey, session);
    this.rekeyedSessions.delete(key);
    this.rekeyedSessions.add(key);
    // A Set iterates in insertion order, so the first entries are the oldest.
    for (const oldest of this.rekeyedSessions) {
      if (this.rekeyedSessions.size <= MAX_REKEYED_SESSIONS) break;
      this.rekeyedSessions.delete(oldest);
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
    const { session, durable, keyReason, ...labels } = versions;
    const existing = this.connections.get(fileKey);
    // First of all its listeners, so the stamps are set before any other handler runs.
    watchLeavingOpen(ws);
    watchHeard(ws);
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
    // Holds against the socket this one replaces now wait on this one, before the old socket
    // is closed below: its close must find them re-held here, not decide them against itself.
    this.moveHoldsTo(fileKey, this.connections.get(fileKey)!);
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

  private dropConnection(fileKey: string, ws: WebSocket): boolean {
    // Every departure (close, error, heartbeat) passes here before it changes the key's owner.
    this.flushHolds(fileKey);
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

    // Cancel every hold first: its timer and answer listeners go now, not when the peer closes
    // or the deadline passes, and its newcomer is never filed, even by the closes below.
    for (const hold of [...this.held]) {
      this.endHold(hold);
      for (const { ws } of hold.candidates) ws.close();
    }
    this.held.clear();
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
