// The panel's text and timing rules, kept free of React and the DOM so they can
// be unit-tested. App.tsx only wires them up. The design source is the Figma
// frame "Board 10: Plugin UI, final states".

/** "Nothing selected", "1 node", "3 nodes". */
export function formatSelection(count: number): string {
  if (count === 0) return "Nothing selected";
  return count === 1 ? "1 node" : `${count} nodes`;
}

/** The address the plugin dials, connection type included: `ws://localhost:1994`. */
export function relayAddress(wsUrl: string): string {
  try {
    const url = new URL(wsUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return wsUrl;
  }
}

/** The port the plugin dials, or "" when the URL can't be read. */
export function relayPort(wsUrl: string): string {
  try {
    return new URL(wsUrl).port;
  } catch {
    return "";
  }
}

/** `stable`, or `dev:<slot>:<port>` for a Dev slot build; the relay's list_files shows it. */
export function buildLabel(slot: string | undefined, port: string): string {
  return slot ? `dev:${slot}:${port}` : "stable";
}

export interface SocketIdentity {
  fileKey: string;
  fileName: string;
  editorType?: string;
  pluginVersion: string;
  build: string;
  /** One id per plugin run: tells a reconnect from a second copy of the file. */
  session?: string;
  /**
   * This connection attempt's number, going up within the run: the relay refuses an older
   * attempt that reaches it after the one that replaced it.
   */
  attempt?: number;
  /** False when the key lasts only this plugin run. */
  durable?: boolean;
  /** Why a non-durable key lasts only this session. */
  keyReason?: "duplicate" | "readonly";
}

/** A random run of base36 characters. */
const base36 = (length: number): string => {
  let out = "";
  while (out.length < length) out += Math.random().toString(36).slice(2);
  return out.slice(0, length);
};

/** One per panel, used when the plugin gives no session id. */
let fallbackSessionKey: string | undefined;

/**
 * A session key (`unsaved-<time>-<random>`, the shape 0.12 plugins used) for this run: built from
 * the session id (`relay-<time>-<random>`), so a reconnect sends the same one.
 */
function sessionKeyFor(session: string | undefined): string {
  if (session?.startsWith("relay-")) return `unsaved-${session.slice("relay-".length)}`;
  fallbackSessionKey ??= `unsaved-${Date.now().toString(36)}-${base36(8)}`;
  return fallbackSessionKey;
}

/**
 * The WebSocket URL: the file's identity plus the plugin's version and build.
 *
 * A `relay-…` key (stored in the document, or a second window's) goes in `relayKey`, which only a
 * leader from 0.13.0 on reads, and it then files the plugin under that key with its duplicate-key
 * checks. `fileKey` carries a session key instead, so a 0.12 leader, which routes by `fileKey`
 * alone and would let two copies holding one stored key displace each other, never sees the
 * stored key at all.
 */
export function relaySocketUrl(base: string, identity: SocketIdentity): string {
  const relayKey = identity.fileKey.startsWith("relay-") ? identity.fileKey : undefined;
  const query = new URLSearchParams({
    fileKey: relayKey ? sessionKeyFor(identity.session) : identity.fileKey,
    fileName: identity.fileName,
    editorType: identity.editorType ?? "",
    relayStatus: "1",
    // This panel understands `relay-settled` frames: a relay may acknowledge job answers.
    settledAcks: "1",
    build: identity.build,
  });
  if (relayKey) query.set("relayKey", relayKey);
  if (identity.session) query.set("session", identity.session);
  if (identity.attempt !== undefined) query.set("attempt", String(identity.attempt));
  if (identity.durable !== undefined) query.set("durable", identity.durable ? "1" : "0");
  if (identity.durable === false && identity.keyReason) {
    query.set("keyReason", identity.keyReason);
  }
  // An unset build-time version is left out, not sent empty.
  if (identity.pluginVersion) query.set("pluginVersion", identity.pluginVersion);
  return `${base}?${query.toString()}`;
}

export function relayRowText(address: string, connected: boolean): string {
  return connected ? address : `${address} (no answer)`;
}

/** How long to wait before each reconnect attempt; the last value repeats. */
export const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000] as const;

/** Attempt 0 is the first retry after a drop. */
export function retryDelayMs(attempt: number): number {
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
}

export type ChipTone =
  "connecting" | "live" | "working" | "lost" | "syncing" | "diagram" | "sent" | "leader";

export type ChipInput = {
  /** From ReadProgressLog.percent; null when no long read is showing progress. */
  syncingPercent?: number | null;
  /** From JobProgressLog.line; a running job wins over a read's progress in the shared row. */
  job?: { text: string; short: string } | null;
  /** The notice to show, from NoticeBoard; diagram wins when both are current. */
  notice?: NoticeKind | null;
  /** Followers the leader heard from in the last minute. */
  followers?: number;
  connected: boolean;
  /** Not connected yet, but no attempt has failed either: the first dial after launch. */
  connecting?: boolean;
  /** "" when the relay URL can't be read. */
  port: string;
  /** From workingLabel; null when no agent is working. */
  workingLabel: string | null;
  /** Seconds until the next attempt; null or 0 while an attempt is under way. */
  retryInSeconds: number | null;
};

/**
 * `text` is for the open panel, `short` for the collapsed bar. Connecting beats lost, so a launch
 * doesn't flash "Relay lost"; then lost > job > syncing > diagram > working > sent > leader > live.
 */
export function chipState(input: ChipInput): { tone: ChipTone; text: string; short: string } {
  if (!input.connected && input.connecting) {
    return { tone: "connecting", text: "Connecting…", short: "Connecting…" };
  }
  if (!input.connected) {
    // Short enough to sit beside Retry now in the system font; Inter isn't available in the iframe.
    const text = input.retryInSeconds
      ? `Relay lost · retry in ${input.retryInSeconds} s`
      : "Relay lost · retrying…";
    return { tone: "lost", text, short: "Retrying…" };
  }
  if (input.job) {
    return { tone: "syncing", text: input.job.text, short: input.job.short };
  }
  if (input.syncingPercent != null) {
    const percent = `${input.syncingPercent}%`;
    return {
      tone: "syncing",
      text: `Reading the layer tree… ${percent}`,
      short: `Syncing ${percent}`,
    };
  }
  if (input.notice === "diagram") {
    return { tone: "diagram", text: "Diagram drawn on this page", short: "Diagram drawn" };
  }
  if (input.workingLabel) {
    return { tone: "working", text: input.workingLabel, short: input.workingLabel };
  }
  if (input.notice === "sent") {
    return { tone: "sent", text: "Sent to your agent", short: "Sent" };
  }
  const followers = input.followers ?? 0;
  if (followers > 0) {
    return {
      tone: "leader",
      text: `Leader · ${followers} ${followers === 1 ? "follower" : "followers"}`,
      short: `Leader +${followers}`,
    };
  }
  if (!input.port) return { tone: "live", text: "Live", short: "Live" };
  return { tone: "live", text: `Live on port ${input.port}`, short: `Live · ${input.port}` };
}

/** An agent counts as working while a request runs and for this long after it ends. */
export const WORKING_WINDOW_MS = 10_000;

type Activity = { agent: string | null; finishedAt: number | null };

/** Which agents are working: requests in flight, or finished within WORKING_WINDOW_MS. */
export class ActivityLog {
  private entries = new Map<string, Activity>();

  start(requestId: string, agent: string | null, _now: number): void {
    this.entries.set(requestId, { agent, finishedAt: null });
  }

  finish(requestId: string, now: number): void {
    const entry = this.entries.get(requestId);
    if (entry) entry.finishedAt = now;
  }

  /** The socket closed: responses for in-flight requests will never arrive. */
  clear(): void {
    this.entries.clear();
  }

  /** Distinct agents, in first-seen order. `null` is an agent whose name is unknown. */
  activeAgents(now: number): (string | null)[] {
    this.prune(now);
    return [...new Set([...this.entries.values()].map((entry) => entry.agent))];
  }

  /** Milliseconds until the oldest finished request leaves the window, or null if none will. */
  nextExpiry(now: number): number | null {
    this.prune(now);
    let next: number | null = null;
    for (const { finishedAt } of this.entries.values()) {
      if (finishedAt === null) continue;
      const left = finishedAt + WORKING_WINDOW_MS - now;
      if (next === null || left < next) next = left;
    }
    return next;
  }

  private prune(now: number): void {
    for (const [id, { finishedAt }] of this.entries) {
      if (finishedAt !== null && now - finishedAt >= WORKING_WINDOW_MS) this.entries.delete(id);
    }
  }
}

/** The chip text for the working agents, or null when none is working. */
export function workingLabel(agents: (string | null)[]): string | null {
  if (agents.length === 0) return null;
  if (agents.length > 1) return `${agents.length} agents working`;
  return agents[0] === null ? "Agent working" : `${agents[0]} is working`;
}

/**
 * Readable names for the names MCP clients send in `initialize` (`clientInfo.name`). Any other
 * name is shown as sent. Check a new entry against the "MCP client:" line the relay logs.
 */
export const AGENT_DISPLAY_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  "cursor-vscode": "Cursor",
  "Visual Studio Code": "VS Code",
  "codex-mcp-client": "Codex",
};

export function agentDisplayName(raw: string | null): string | null {
  if (raw === null) return null;
  // hasOwn, so a client named "constructor" doesn't pick up Object.prototype's.
  return Object.prototype.hasOwnProperty.call(AGENT_DISPLAY_NAMES, raw)
    ? AGENT_DISPLAY_NAMES[raw]
    : raw;
}

/** The working chip's tooltip when two or more agents are working, else null. */
export function agentTooltip(agents: (string | null)[]): string | null {
  if (agents.length < 2) return null;
  return agents.map((agent) => agentDisplayName(agent) ?? "Unnamed agent").join(", ");
}

/** How long one connection attempt may take before it counts as failed. */
export const CONNECT_TIMEOUT_MS = 5000;

/**
 * How long an open socket waits for the leader's first `relay-status` before it counts as Live
 * anyway, for leaders before 0.11 that never send the frame.
 */
export const LIVE_FALLBACK_MS = 3000;

/**
 * Whether the panel shows Live. A leader can accept a socket only to re-key it (a second copy of
 * an open file), so an open socket is Live once the leader's first `relay-status` frame says it
 * has filed it. Without one (a leader before 0.11) it counts as Live after `LIVE_FALLBACK_MS`.
 */
export function isRelayLive(socket: {
  open: boolean;
  statusSeen: boolean;
  openForMs: number;
}): boolean {
  return socket.open && (socket.statusSeen || socket.openForMs >= LIVE_FALLBACK_MS);
}

/** Selection sent: shown once the working state ends, for this long. */
export const SENT_WINDOW_MS = 10_000;
/** Diagram drawn: shown for this long unless another request starts first. */
export const DIAGRAM_WINDOW_MS = 60_000;

export type NoticeKind = "sent" | "diagram";
export type Notice = { kind: NoticeKind; requestId: string; nodeIds: string[] };
type Held = { notice: Notice; expiresAt: number | null };

/**
 * What the agent just read or drew, from the main thread's `selection-sent` and `diagram-drawn`
 * messages. One notice per kind; a new one replaces the old. Only requests seen starting on the
 * current socket count: when it closes, a request still running in the main thread sends its
 * event and response late, and the agent never gets that answer.
 */
export class NoticeBoard {
  private held: Record<NoticeKind, Held | null> = { sent: null, diagram: null };
  /** Requests started on the current socket and not finished yet. */
  private running = new Set<string>();
  /** Recent finishes, so an event that arrives after its own response still gets its clock. */
  private finished = new Map<string, number>();

  /** Accept notices only for this socket's known requests; start diagram expiry immediately. */
  record(kind: NoticeKind, requestId: string, nodeIds: string[], now: number): void {
    if (!this.running.has(requestId) && !this.finished.has(requestId)) return;
    const notice = { kind, requestId, nodeIds };
    if (kind === "diagram") {
      this.held.diagram = { notice, expiresAt: now + DIAGRAM_WINDOW_MS };
      return;
    }
    const finishedAt = this.finished.get(requestId);
    this.held.sent = {
      notice,
      expiresAt: finishedAt === undefined ? null : finishedAt + WORKING_WINDOW_MS + SENT_WINDOW_MS,
    };
  }

  /** Any other request starting means the agent has moved on from the diagram. */
  requestStarted(requestId: string, _now: number): void {
    this.running.add(requestId);
    if (this.held.diagram && this.held.diagram.notice.requestId !== requestId) {
      this.held.diagram = null;
    }
  }

  /** Sent lasts until the working state that follows the latest finish has ended, plus its window. */
  requestFinished(requestId: string, now: number): void {
    if (!this.running.delete(requestId)) return;
    this.finished.set(requestId, now);
    for (const [id, at] of this.finished) {
      if (now - at > DIAGRAM_WINDOW_MS) this.finished.delete(id);
    }
    const sent = this.held.sent;
    if (sent) {
      const until = now + WORKING_WINDOW_MS + SENT_WINDOW_MS;
      sent.expiresAt = sent.expiresAt === null ? until : Math.max(sent.expiresAt, until);
    }
  }

  dismiss(kind: NoticeKind): void {
    this.held[kind] = null;
  }

  /** The socket closed. */
  clear(): void {
    this.held = { sent: null, diagram: null };
    this.running.clear();
    this.finished.clear();
  }

  /** Return unexpired notices; sent notices may have no expiry until a tracked request finishes. */
  current(now: number): { diagram: Notice | null; sent: Notice | null } {
    this.prune(now);
    return {
      diagram: this.held.diagram?.notice ?? null,
      sent: this.held.sent?.notice ?? null,
    };
  }

  /** Milliseconds until the nearest notice expires, or null if no clock is running. */
  nextExpiry(now: number): number | null {
    this.prune(now);
    let next: number | null = null;
    for (const held of Object.values(this.held)) {
      if (!held || held.expiresAt === null) continue;
      const left = held.expiresAt - now;
      if (next === null || left < next) next = left;
    }
    return next;
  }

  private prune(now: number): void {
    for (const kind of ["sent", "diagram"] as const) {
      const held = this.held[kind];
      if (held && held.expiresAt !== null && now >= held.expiresAt) this.held[kind] = null;
    }
  }
}

/** A read shows its progress only once it has run this long, so quick reads don't flash. */
export const SYNC_DELAY_MS = 500;

/** Long layer-tree reads and their latest percent, from the main thread's `read-progress`. */
export class ReadProgressLog {
  private reads = new Map<string, { startedAt: number; percent: number | null }>();

  start(requestId: string, now: number): void {
    this.reads.set(requestId, { startedAt: now, percent: null });
  }

  /** Clamp progress to an integer percentage; ignore updates for untracked requests. */
  progress(requestId: string, percent: number): void {
    const read = this.reads.get(requestId);
    if (read) read.percent = Math.min(100, Math.max(0, Math.floor(percent)));
  }

  finish(requestId: string): void {
    this.reads.delete(requestId);
  }

  clear(): void {
    this.reads.clear();
  }

  /** The lowest percent among reads past SYNC_DELAY_MS that have reported one, else null. */
  percent(now: number): number | null {
    let lowest: number | null = null;
    for (const { startedAt, percent } of this.reads.values()) {
      if (percent === null || now - startedAt < SYNC_DELAY_MS) continue;
      if (lowest === null || percent < lowest) lowest = percent;
    }
    return lowest;
  }

  /** Milliseconds until the next running read crosses SYNC_DELAY_MS, or null. */
  nextReveal(now: number): number | null {
    let next: number | null = null;
    for (const { startedAt } of this.reads.values()) {
      const left = startedAt + SYNC_DELAY_MS - now;
      if (left > 0 && (next === null || left < next)) next = left;
    }
    return next;
  }
}

/** The Selection row; `sentNow` adds the 04 suffix. */
export function selectionRowText(count: number, sentNow: boolean): string {
  const text = formatSelection(count);
  return sentNow ? `${text} · sent just now` : text;
}

/** True when both lists hold the same node ids, in any order. Nothing sent is never a match. */
export function sameNodes(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

/**
 * The WebSocket frame that carries a job's progress to the relay. The id rides as `jobId`,
 * never `requestId`, so an older leader logs the frame as invalid instead of taking it for
 * the job's answer.
 */
export function relayProgressFrame(jobId: string, progress: unknown): string {
  return JSON.stringify({ type: "relay-progress", jobId, progress });
}

/**
 * A relay request as the panel hands it to the sandbox: stamped with when the panel received
 * it, so an edit from an older relay (which stamps no deadline) counts its wait from here, not
 * from whenever a busy Figma let the sandbox read it.
 */
export function stampPanelReceipt<T extends object>(
  request: T,
  now: number
): T & { panelReceivedAt: number } {
  return { ...request, panelReceivedAt: now };
}

/** The jobs the plugin is running, as its status reports them. */
export interface RunningJob {
  requestId: string;
  type: string;
  startedAt: number;
  /** Its place in the plugin's edit queue, 0 once it runs; absent from older plugins. */
  queuePosition?: number;
  /** The plugin's queue moved on from it while it still runs: not shown in the chip. */
  released?: boolean;
}

/**
 * The frame a reconnected panel sends first: the jobs it is still running, so the relay can
 * re-attach the ones it marked lost when the socket dropped.
 */
export function relayHelloFrame(running: readonly RunningJob[]): string {
  return JSON.stringify({ type: "relay-hello", running });
}

/**
 * The frame that tells the relay what the file holds beyond its identity: whether it has notes
 * (file_notes), for list_files. Sent after the hello, and again whenever the answer changes.
 */
export function relayFileStateFrame(hasNotes: boolean): string {
  return JSON.stringify({ type: "relay-file-state", hasNotes });
}

/**
 * Whether a status update's hasNotes needs a frame: only a known value that differs from the one
 * last sent on this socket. Status arrives on every selection change, and an older relay logs each
 * frame it doesn't know, so an unchanged value is never re-sent.
 */
export function fileStateChanged(
  lastSent: boolean | undefined,
  next: boolean | undefined
): boolean {
  return next !== undefined && next !== lastSent;
}

/**
 * Which running jobs the relay has heard of on the current socket. The hello lists the jobs the
 * plugin reported before the reconnect; a request forwarded on the old socket just before it
 * dropped can start after that, so the plugin's next status names a job the hello left out. It
 * then goes out in a follow-up hello, once, so the relay re-attaches it instead of leaving it
 * `lost`. A job announced this way is announced again when its place in line changes: the
 * frame saying it started may have been lost in the drop. A request that arrived on this
 * socket is the relay's own (its progress reaches the relay directly) and is never announced.
 */
export class AnnouncedJobs<S> {
  private socket: S | undefined;
  /** Each known job's place in line as last announced; null for one that arrived here. */
  private readonly known = new Map<string, number | undefined | null>();

  /** The hello on a new socket: returns the jobs to list in it. */
  hello(socket: S, running: readonly RunningJob[]): RunningJob[] {
    this.socket = socket;
    this.known.clear();
    for (const job of running) this.known.set(job.requestId, job.queuePosition);
    return [...running];
  }

  /** A request arrived on `socket`: the relay already knows its job is there. */
  arrived(socket: S, requestId: string): void {
    if (socket === this.socket) this.known.set(requestId, null);
  }

  /** A request was answered: nothing more to announce about it. */
  answered(requestId: string): void {
    this.known.delete(requestId);
  }

  /** How many requests it remembers (for tests). */
  get size(): number {
    return this.known.size;
  }

  /**
   * The running jobs the relay hasn't heard of on `socket`, or whose place in line changed since
   * they were announced, marked as announced; empty when `socket` has had no hello (it can't
   * carry a follow-up before its first hello).
   */
  missing(socket: S, running: readonly RunningJob[]): RunningJob[] {
    if (socket !== this.socket) return [];
    const fresh = running.filter((job) => {
      if (!this.known.has(job.requestId)) return true;
      const last = this.known.get(job.requestId);
      return last !== null && last !== job.queuePosition;
    });
    for (const job of fresh) this.known.set(job.requestId, job.queuePosition);
    return fresh;
  }
}

const UNDELIVERED_LIMIT = 20;
const UNDELIVERED_MS = 300_000;

/** Where an answer from the plugin goes; see AnswerRouter. */
export type AnswerRoute<S> =
  { to: "socket"; socket: S; tracked: boolean } | { to: "keep" } | { to: "drop" };

/** Untracked requests awaiting an answer, at most; the oldest is forgotten past it. */
const OPEN_REQUEST_LIMIT = 1000;

/** Whether the relay marked a request tracked: it sent `startBy`, which only a relay with jobs sends. */
const isTrackedRequest = (request: { startBy?: unknown }): boolean =>
  typeof request.startBy === "number" && Number.isFinite(request.startBy);

/**
 * The panel's own tag for a request, sent to the plugin with it and echoed on its answer: its
 * sequence number, and whether the relay marked it tracked. Always set from the request's
 * `startBy`, never from a `panelTracked` the relay may have sent.
 */
export const panelTag = (
  request: { startBy?: unknown },
  panelSeq: number
): { panelSeq: number; panelTracked: boolean } => ({
  panelSeq,
  panelTracked: isTrackedRequest(request),
});

/**
 * Ties each untracked request to the socket it arrived on, by a panel-local sequence number the
 * plugin echoes on its answer (`panelSeq`). The wire `requestId` alone can't: a 0.13 leader
 * restarted within the same second can mint the same id again, and must not get the old call's
 * answer. An untracked answer goes back only on its request's socket, else it is dropped.
 * A tracked answer (the relay sent `startBy`; the plugin echoes the panel's `panelTracked`) goes
 * on whatever socket is open now: the relay may have re-attached the job there, and its ids are
 * its own (never reused), so it can't pass for a new call's. With no socket open it waits in the
 * replay buffer for the next hello. Nothing is kept for a tracked request, so a job that never
 * answers (one released after a cancel) leaves nothing behind.
 */
export class AnswerRouter<S> {
  private seq = 0;
  private readonly open = new Map<number, S>();

  /** A request arrived on `socket`: returns the `panelSeq` to send to the plugin with it. */
  noteRequest(request: { startBy?: unknown }, socket: S): number {
    this.seq += 1;
    if (isTrackedRequest(request)) return this.seq;
    this.open.set(this.seq, socket);
    // The oldest untracked request goes first (a Map iterates in insertion order).
    if (this.open.size > OPEN_REQUEST_LIMIT) {
      this.open.delete(this.open.keys().next().value as number);
    }
    return this.seq;
  }

  /** Untracked requests still awaiting an answer. */
  get openCount(): number {
    return this.open.size;
  }

  /** Where the plugin's answer goes, with `current` the panel's socket now. Each seq routes once. */
  route(
    answer: { panelSeq?: unknown; panelTracked?: unknown },
    current: S | undefined
  ): AnswerRoute<S> {
    if (answer.panelTracked === true) {
      return current !== undefined
        ? { to: "socket", socket: current, tracked: true }
        : { to: "keep" };
    }
    const seq = answer.panelSeq;
    const socket = typeof seq === "number" ? this.open.get(seq) : undefined;
    if (socket === undefined) return { to: "drop" };
    this.open.delete(seq as number);
    return current !== undefined && socket === current
      ? { to: "socket", socket: current, tracked: false }
      : { to: "drop" };
  }
}

/**
 * Responses that finished while the socket was down: up to 20, for 5 minutes. The panel sends
 * them after its hello on the next connection, so a job's late answer still settles it.
 */
export class UndeliveredResponses {
  private items: Array<{ frame: string; at: number; requestId?: string }> = [];
  /**
   * Keep a tracked job's answer, before it is sent: a socket that died but still reads open
   * swallows a frame without a word. It stays until the relay says it settled the job (or it
   * expires). `tracked` is the plugin's echo of the panel's own tag (panelTag): only a request
   * the relay marked tracked (`startBy`, which only a relay with jobs sends) is kept and
   * replayed. A 0.13 relay keeps no jobs, and one restarted within the same second can reuse a
   * request id, so a replayed answer could pass for a new call's result. Nothing is remembered
   * per request, so a job that never answers leaves nothing behind.
   */
  keep(requestId: string, frame: string, now: number, tracked: boolean): void {
    if (!tracked) return;
    this.add(frame, now, requestId);
  }

  /** The relay settled this job (`relay-settled`): its kept answer is no longer needed. */
  settled(requestId: string): void {
    this.items = this.items.filter((item) => item.requestId !== requestId);
  }

  add(frame: string, now: number, requestId?: string): void {
    this.items.push({ frame, at: now, ...(requestId === undefined ? {} : { requestId }) });
    if (this.items.length > UNDELIVERED_LIMIT) {
      this.items.splice(0, this.items.length - UNDELIVERED_LIMIT);
    }
  }

  /**
   * The frames still fresh at `now`, oldest first, to send on a new socket. They stay kept until
   * they expire: that socket can drop before carrying them, so each reconnect sends them again,
   * and the relay ignores an answer for a job it has already settled. Expired ones are dropped.
   */
  take(now: number): string[] {
    this.items = this.items.filter((item) => now - item.at <= UNDELIVERED_MS);
    return this.items.map((item) => item.frame);
  }
}

/** What a tracked job's line says about it; every field is optional. */
export interface JobView {
  tool: string;
  agent?: string;
  percent?: number;
  done?: number;
  total?: number;
}

// Same tools as JOB_NAMES in server/dashboard/render.js, which spells out "HTML import"; the
// chip is too narrow for that, so it says "HTML". Change both together.
const JOB_NAMES: Record<string, string> = {
  run_script: "script",
  // A script with fonts to load, by the request type the panel sees; the status page gets run_script.
  run_script_fonts: "script",
  import_html_layers: "HTML",
  render_diagram: "diagram",
  search_design_system: "search",
};

/** The panel chip's label for a tool: capitalised, so "script" reads "Script". */
function jobName(tool: string): string {
  const name = Object.prototype.hasOwnProperty.call(JOB_NAMES, tool) ? JOB_NAMES[tool] : tool;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The chip is about 200 px wide, so an agent name longer than this is cut with an ellipsis. */
export const JOB_AGENT_MAX = 11;

function shortAgent(agent: string): string {
  return agent.length > JOB_AGENT_MAX ? `${agent.slice(0, JOB_AGENT_MAX - 1)}…` : agent;
}

/** "45%" from a percent or a done/total pair, "120 done" without a total, else null. */
function jobAmount(job: JobView): string | null {
  if (typeof job.percent === "number") return `${Math.round(job.percent)}%`;
  if (typeof job.done === "number" && typeof job.total === "number" && job.total > 0) {
    return `${Math.min(100, Math.floor((job.done / job.total) * 100))}%`;
  }
  if (typeof job.done === "number") return `${job.done} done`;
  return null;
}

/**
 * The progress row's text for the running job, for example `Script 45% · Claude Code · +1`. It
 * has to fit the chip (about 32 characters), so there is no "Running" (the tone says it) and
 * the queue is `+N`.
 */
export function jobLine(job: JobView, waiting: number): string {
  const parts = [[jobName(job.tool), jobAmount(job)].filter(Boolean).join(" ")];
  if (job.agent) parts.push(shortAgent(job.agent));
  if (waiting > 0) parts.push(`+${waiting}`);
  return parts.join(" · ");
}

/** The collapsed bar's version of the job line: tool and amount only. */
export function jobShort(job: JobView): string {
  return [jobName(job.tool), jobAmount(job)].filter(Boolean).join(" ");
}

interface TrackedJob {
  tool: string;
  agent: string | null;
  startedAt: number;
  tracked: boolean;
  progress: { percent?: number; done?: number; total?: number; queuePosition?: number };
}

/**
 * The jobs this panel's plugin is running or has queued, from `job-progress` and the status's
 * running list. A request only counts once either names it, so plain calls never show here.
 */
export class JobProgressLog {
  private jobs = new Map<string, TrackedJob>();

  /** Every request starts here; it becomes a job when progress or the running list names it. */
  start(requestId: string, tool: string, agent: string | null, now: number): void {
    this.jobs.set(requestId, { tool, agent, startedAt: now, tracked: false, progress: {} });
  }

  /** Merge a `job-progress` payload; ignore updates for requests this log never saw. */
  progress(jobId: string, update: unknown): void {
    const job = this.jobs.get(jobId);
    if (!job || typeof update !== "object" || update === null) return;
    const next = update as Record<string, unknown>;
    const number = (key: string): number | undefined => {
      const value = next[key];
      return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    };
    // One report's counters replace the last one's as a group: "1 done" after "100 of 100" must
    // not still read 100%. A queue update leaves them.
    const counters = ["percent", "done", "total"] as const;
    if (counters.some((key) => number(key) !== undefined)) {
      for (const key of counters) delete job.progress[key];
    }
    for (const key of [...counters, "queuePosition"] as const) {
      const value = number(key);
      if (value !== undefined) job.progress[key] = value;
    }
    job.tracked = true;
  }

  /**
   * The plugin's own list of tracked jobs: mark each as a job. A job the log doesn't know (it
   * was forgotten when the socket dropped, and the relay re-attached it) is added again, from
   * the plugin's start time and queue place; its agent is no longer known.
   */
  noteRunning(running: readonly RunningJob[]): void {
    for (const { requestId, type, startedAt, queuePosition } of running) {
      const job = this.jobs.get(requestId);
      if (job) {
        job.tracked = true;
        continue;
      }
      this.jobs.set(requestId, {
        tool: type,
        agent: null,
        startedAt,
        tracked: true,
        progress: typeof queuePosition === "number" ? { queuePosition } : {},
      });
    }
  }

  finish(requestId: string): void {
    this.jobs.delete(requestId);
  }

  clear(): void {
    this.jobs.clear();
  }

  /** The running job's line plus the queue length, once past SYNC_DELAY_MS; else null. */
  line(now: number): { text: string; short: string } | null {
    let running: TrackedJob | null = null;
    let waiting = 0;
    for (const job of this.jobs.values()) {
      if (!job.tracked) continue;
      if ((job.progress.queuePosition ?? 0) > 0) waiting += 1;
      else if (!running && now - job.startedAt >= SYNC_DELAY_MS) running = job;
    }
    if (!running) return null;
    const view: JobView = {
      tool: running.tool,
      ...(running.agent ? { agent: agentDisplayName(running.agent) ?? undefined } : {}),
      ...running.progress,
    };
    return { text: jobLine(view, waiting), short: jobShort(view) };
  }

  /** Milliseconds until the next job crosses SYNC_DELAY_MS, or null. */
  nextReveal(now: number): number | null {
    let next: number | null = null;
    for (const { startedAt } of this.jobs.values()) {
      const left = startedAt + SYNC_DELAY_MS - now;
      if (left > 0 && (next === null || left < next)) next = left;
    }
    return next;
  }
}
