// The panel's connection, state, text and timing, free of React and the DOM: main.tsx feeds it the
// plugin's messages, App.tsx draws its `view`. The design source is the Figma frame "Board 10:
// Plugin UI, final states".
import { nextOverride, parseThemeOverride, type Theme, type ThemeOverride } from "../theme";

/** How long to wait before each reconnect attempt; the last value repeats. */
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000];
/** How long one connection attempt may take before it counts as failed. */
export const CONNECT_TIMEOUT_MS = 5000;
/** An open socket counts as Live after this long without a `relay-status` (leaders before 0.11). */
export const LIVE_FALLBACK_MS = 3000;
/** An agent counts as working while a request runs and for this long after it ends. */
export const WORKING_WINDOW_MS = 10_000;
/** Selection sent: shown once the working state ends, for this long. */
export const SENT_WINDOW_MS = 10_000;
/** Diagram drawn: shown for this long unless another request starts first. */
export const DIAGRAM_WINDOW_MS = 60_000;
/** Progress shows only once a read or job has run this long, so quick ones don't flash. */
export const SYNC_DELAY_MS = 500;
/** Answers kept for a relay that hasn't acknowledged them: how many, and how long. */
const UNDELIVERED_LIMIT = 20;
const UNDELIVERED_MS = 300_000;
/** The chip is about 200 px wide, so an agent name longer than this is cut with an ellipsis. */
const JOB_AGENT_MAX = 11;

/**
 * Readable names for the names MCP clients send in `initialize` (`clientInfo.name`). Any other
 * name is shown as sent. Check a new entry against the "MCP client:" line the relay logs.
 */
const AGENT_DISPLAY_NAMES = new Map([
  ["claude-code", "Claude Code"],
  ["cursor-vscode", "Cursor"],
  ["Visual Studio Code", "VS Code"],
  ["codex-mcp-client", "Codex"],
]);

// Same tools as JOB_NAMES in server/dashboard/render.js, which spells out "HTML import"; the
// chip is too narrow for that. Change both together.
const JOB_NAMES = new Map([
  ["run_script", "Script"],
  // A script with fonts to load, by the request type the panel sees.
  ["run_script_fonts", "Script"],
  ["import_html_layers", "HTML"],
  ["render_diagram", "Diagram"],
  ["search_design_system", "Search"],
]);

/** A job the plugin is running, as its status reports it. */
interface RunningJob {
  requestId: string;
  type: string;
  startedAt: number;
  /** Its place in the plugin's edit queue, 0 once it runs; absent from older plugins. */
  queuePosition?: number;
  /** The plugin's queue moved on from it while it still runs: not shown in the chip. */
  released?: boolean;
}

interface PluginStatus {
  fileName: string;
  fileKey: string;
  editorType?: string;
  /** One id per plugin run: tells a reconnect from a second copy of the file. */
  session?: string;
  /** False when the key lasts only this plugin run, and why. */
  durable?: boolean;
  keyReason?: "duplicate" | "readonly";
  /** Whether the file holds file_notes entries. */
  hasNotes?: boolean;
  selectionCount: number;
  selectionIds?: string[];
  runningJobs?: RunningJob[];
}

type ChipTone =
  "connecting" | "live" | "working" | "lost" | "syncing" | "diagram" | "sent" | "leader";

/** `text` is for the open panel, `short` for the collapsed bar. */
export interface Chip {
  tone: ChipTone;
  text: string;
  short: string;
}

const JOB_COUNTERS = ["percent", "done", "total"] as const;
interface Job {
  tool: string;
  agent: string | null;
  startedAt: number;
  /** Set once progress or the plugin's running list names it; plain calls never show as jobs. */
  tracked: boolean;
  progress: { percent?: number; done?: number; total?: number; queuePosition?: number };
}

/** "45%" from a percent or a done/total pair, "120 done" without a total, else nothing. */
function jobAmount({ percent, done, total = 0 }: Job["progress"]): string {
  if (percent !== undefined) return ` ${Math.round(percent)}%`;
  if (done === undefined) return "";
  return total > 0 ? ` ${Math.min(100, Math.floor((done / total) * 100))}%` : ` ${done} done`;
}

const agentName = (raw: string | null): string | null =>
  raw && (AGENT_DISPLAY_NAMES.get(raw) ?? raw);

/** The part of the relay's address a URL can't be read for comes back empty. */
const parseUrl = (url: string): Partial<URL> => {
  try {
    return new URL(url);
  } catch {
    return {};
  }
};

/** True when both lists hold the same node ids, in any order. Nothing sent is never a match. */
const sameNodes = (a: readonly string[], b: readonly string[] = []): boolean =>
  a.length > 0 && a.length === b.length && b.every((id) => a.includes(id));

export class PanelState {
  collapsed = false;
  override: ThemeOverride = null;
  status: PluginStatus = { fileName: "Unknown file", fileKey: "", selectionCount: 0 };

  private readonly port: string;
  private readonly address: string;
  private socket?: WebSocket;
  /** The relay has filed this panel: an open socket alone may be a second copy's, to be re-keyed. */
  private live = false;
  /** An attempt has failed or a connection dropped; until then the panel is just connecting. */
  private failed = false;
  /** Followers the leader heard from in the last minute. */
  private followers = 0;
  /** Connection attempts this plugin run has made; also names the current socket. */
  private dials = 0;
  private retries = 0;
  /** When the pending retry fires; unset while an attempt is under way. */
  private retryAt?: number;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private redrawTimer?: ReturnType<typeof setTimeout>;
  /** The hasNotes last sent on the current socket. */
  private notesSent?: boolean;
  /** Used in place of the plugin's session id by one that gives none. */
  private readonly ownSession = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  /** The current socket's requests, kept a while after they finish. */
  private requests = new Map<
    string,
    { agent: string | null; startedAt: number; finishedAt?: number; percent?: number }
  >();
  private jobs = new Map<string, Job>();
  /** What an agent just read or drew, one of each. */
  private notices: Partial<
    Record<"sent" | "diagram", { requestId: string; nodeIds: string[]; expiresAt: number }>
  > = {};
  /**
   * The jobs the relay has heard of on this socket: each one's place in line as last announced, or
   * null for one that arrived here, whose progress reaches the relay directly.
   */
  private announced = new Map<string, number | undefined | null>();
  /**
   * Tracked jobs' answers, until the relay says it settled them: a socket that died but still
   * reads open swallows a frame, so each reconnect sends them again.
   */
  private undelivered: Array<{ requestId: string; frame: string; at: number }> = [];

  /**
   * @param post - Sends a message to the plugin's main thread.
   * @param render - Draws the panel; called on every change, timed ones included.
   */
  constructor(
    private readonly config: { wsUrl: string; version: string; slot?: string },
    private readonly post: (message: Record<string, unknown>) => void,
    private readonly render: () => void
  ) {
    const { port = "", protocol, host } = parseUrl(config.wsUrl);
    this.port = port;
    this.address = host === undefined ? config.wsUrl : `${protocol}//${host}`;
  }

  /** Redraws now, and again when the next timed change is due. */
  private changed(): void {
    this.render();
    const now = Date.now();
    const due = [
      ...[...this.requests.values(), ...this.jobs.values()].map((r) => r.startedAt + SYNC_DELAY_MS),
      ...[...this.requests.values()].map((r) => (r.finishedAt ?? Infinity) + WORKING_WINDOW_MS),
      ...Object.values(this.notices).map((notice) => notice.expiresAt),
      // The countdown's next whole second.
      ...(this.retryAt === undefined ? [] : [now + ((this.retryAt - now - 1) % 1000) + 1]),
    ].filter((at) => at > now && at < Infinity);
    clearTimeout(this.redrawTimer);
    if (due.length > 0) {
      this.redrawTimer = setTimeout(() => this.changed(), Math.min(...due) - now);
    }
  }

  /** Everything the panel shows, as of `now`. */
  view(now = Date.now()) {
    const agents = new Set(
      [...this.requests.values()]
        .filter(({ finishedAt = now }) => now - finishedAt < WORKING_WINDOW_MS)
        .map(({ agent }) => agent)
    );
    const { sent, diagram } = this.notices;
    const chip = this.chip(now, [...agents].map(agentName));
    const sentNodes = chip.tone === "sent" ? sent?.nodeIds : undefined;
    const { selectionCount: count, selectionIds, fileName } = this.status;
    const selection = count === 0 ? "Nothing selected" : count === 1 ? "1 node" : `${count} nodes`;
    const lost = !this.live && this.failed;
    return {
      chip,
      chipTitle:
        chip.tone === "working" && agents.size > 1
          ? [...agents].map((agent) => agentName(agent) ?? "Unnamed agent").join(", ")
          : this.config.wsUrl,
      live: this.live,
      lost,
      fileName,
      selection:
        sentNodes && sameNodes(sentNodes, selectionIds)
          ? `${selection} · sent just now`
          : selection,
      relay: lost ? `${this.address} (no answer)` : this.address,
      sentNodes,
      diagramNodes: chip.tone === "diagram" ? diagram?.nodeIds : undefined,
    };
  }

  private chip(now: number, agents: Array<string | null>): Chip {
    const chip = (tone: ChipTone, text: string, short = text): Chip => ({ tone, text, short });
    // Connecting beats lost, so a launch doesn't flash "Relay lost".
    if (!this.live && !this.failed) return chip("connecting", "Connecting…");
    if (!this.live) {
      const wait = Math.ceil(((this.retryAt ?? now) - now) / 1000);
      const retry = wait > 0 ? `retry in ${wait} s` : "retrying…";
      return chip("lost", `Relay lost · ${retry}`, "Retrying…");
    }

    const jobs = [...this.jobs.values()].filter((job) => job.tracked);
    const queued = (job: Job) => (job.progress.queuePosition ?? 0) > 0;
    const running = jobs.find((job) => !queued(job) && now - job.startedAt >= SYNC_DELAY_MS);
    if (running) {
      const { tool, progress } = running;
      const short =
        (JOB_NAMES.get(tool) ?? tool.charAt(0).toUpperCase() + tool.slice(1)) + jobAmount(progress);
      const agent = agentName(running.agent) ?? "";
      const waiting = jobs.filter(queued).length;
      const parts = [
        short,
        agent.length > JOB_AGENT_MAX ? `${agent.slice(0, JOB_AGENT_MAX - 1)}…` : agent,
        waiting > 0 ? `+${waiting}` : "",
      ];
      return chip("syncing", parts.filter(Boolean).join(" · "), short);
    }
    const reads = [...this.requests.values()].flatMap(({ startedAt, finishedAt, percent }) =>
      percent === undefined || finishedAt !== undefined || now - startedAt < SYNC_DELAY_MS
        ? []
        : [percent]
    );
    if (reads.length > 0) {
      const percent = `${Math.min(...reads)}%`;
      return chip("syncing", `Reading the layer tree… ${percent}`, `Syncing ${percent}`);
    }
    const { diagram, sent } = this.notices;
    if (diagram && now < diagram.expiresAt) {
      return chip("diagram", "Diagram drawn on this page", "Diagram drawn");
    }
    if (agents.length > 1) return chip("working", `${agents.length} agents working`);
    if (agents.length === 1) {
      return chip("working", agents[0] ? `${agents[0]} is working` : "Agent working");
    }
    if (sent && now < sent.expiresAt) return chip("sent", "Sent to your agent", "Sent");
    if (this.followers > 0) {
      const followers = `${this.followers} ${this.followers === 1 ? "follower" : "followers"}`;
      return chip("leader", `Leader · ${followers}`, `Leader +${this.followers}`);
    }
    return this.port
      ? chip("live", `Live on port ${this.port}`, `Live · ${this.port}`)
      : chip("live", "Live");
  }

  toggleCollapsed(): void {
    this.collapsed = !this.collapsed;
    this.post({ type: "set-ui-collapsed", collapsed: this.collapsed });
    this.changed();
  }

  flipTheme(figma: Theme): void {
    this.override = nextOverride(figma, this.override);
    this.post({ type: "set-theme-override", override: this.override });
    this.changed();
  }

  /** Show in canvas zooms to the nodes just sent. */
  showSent(nodeIds: string[]): void {
    this.post({ type: "show-nodes", nodeIds, select: false });
  }

  /** Select it zooms to the diagram and selects it. */
  selectDiagram(nodeIds: string[]): void {
    this.post({ type: "show-nodes", nodeIds, select: true });
    delete this.notices.diagram;
    this.changed();
  }

  retryNow(): void {
    this.retries = 0;
    this.connect();
    this.changed();
  }

  /** A message from the plugin's main thread: its status, an event, or a request's answer. */
  onPluginMessage(msg: Record<string, any>): void {
    const now = Date.now();
    switch (msg.type) {
      case "plugin-status":
        this.onStatus(msg.payload);
        break;
      case "ui-collapse-state":
        this.collapsed = msg.payload?.collapsed === true;
        break;
      case "ui-theme-override":
        if (this.config.slot) this.override = parseThemeOverride(msg.payload?.override);
        break;
      case "job-released":
        // The plugin moved on from a job that still runs (a cancelled script that hung). The panel
        // and the status page stop showing it; the relay still hears of it in hellos.
        if (typeof msg.requestId !== "string") return;
        this.finish(msg.requestId, now);
        this.sendProgress(msg.requestId, { released: true });
        break;
      case "read-progress": {
        const read = this.requests.get(msg.requestId);
        if (read) read.percent = Math.min(100, Math.max(0, Math.floor(msg.percent)));
        break;
      }
      case "job-progress":
        if (typeof msg.jobId !== "string") return;
        this.noteProgress(this.jobs.get(msg.jobId), msg.progress);
        this.sendProgress(msg.jobId, msg.progress);
        break;
      case "selection-sent":
      case "diagram-drawn": {
        // Only this socket's requests count: the agent never gets a lost one's answer.
        const { requestId, nodeIds = [] } = msg;
        const request = this.requests.get(requestId);
        if (!request) return;
        const { finishedAt = Infinity } = request;
        this.notices[msg.type === "diagram-drawn" ? "diagram" : "sent"] = {
          requestId,
          nodeIds,
          expiresAt:
            msg.type === "diagram-drawn"
              ? now + DIAGRAM_WINDOW_MS
              : finishedAt + WORKING_WINDOW_MS + SENT_WINDOW_MS,
        };
        break;
      }
      default:
        if (!("requestId" in msg)) return;
        this.onAnswer(msg, now);
    }
    this.changed();
  }

  private onStatus(status: PluginStatus): void {
    const running = Array.isArray(status.runningJobs) ? status.runningJobs : [];
    for (const { requestId, type, startedAt, queuePosition, released } of running) {
      if (released) continue;
      const job = this.jobs.get(requestId);
      if (job) job.tracked = true;
      else {
        // Forgotten when the socket dropped: its agent is no longer known.
        const progress = typeof queuePosition === "number" ? { queuePosition } : {};
        this.jobs.set(requestId, { tool: type, agent: null, startedAt, tracked: true, progress });
      }
    }
    const { fileKey, fileName, editorType } = this.status;
    this.status = { ...status, runningJobs: running };
    if (this.socket?.readyState === WebSocket.OPEN) {
      // A job forwarded just before a reconnect can start after its hello, and the frame saying a
      // queued one started may have been lost in the drop: tell the relay now.
      const fresh = running.filter(({ requestId, queuePosition }) => {
        const last = this.announced.get(requestId);
        return !this.announced.has(requestId) || (last !== null && last !== queuePosition);
      });
      if (fresh.length > 0) this.sendHello(fresh);
      this.sendNotes();
    }
    if (
      fileKey !== status.fileKey ||
      fileName !== status.fileName ||
      editorType !== status.editorType
    ) {
      this.live = this.failed = false;
      this.retries = 0;
      this.connect();
    }
  }

  private finish(requestId: string, now: number): void {
    this.jobs.delete(requestId);
    const request = this.requests.get(requestId);
    if (!request || now - (request.finishedAt ?? now) >= WORKING_WINDOW_MS) return;
    if (request.finishedAt === undefined && this.notices.sent) {
      this.notices.sent.expiresAt = now + WORKING_WINDOW_MS + SENT_WINDOW_MS;
    }
    request.finishedAt = now;
    for (const [id, { finishedAt = now }] of this.requests) {
      if (now - finishedAt > DIAGRAM_WINDOW_MS) this.requests.delete(id);
    }
  }

  /**
   * An untracked answer goes back only on the socket that brought its request, since a restarted
   * older leader can reuse the id for a new call. A tracked one goes on whatever socket is open,
   * where the relay may have re-attached its job, and is kept until the relay settles it.
   */
  private onAnswer(msg: Record<string, any>, now: number): void {
    const { panelSeq, panelTracked, ...answer } = msg;
    const { requestId } = answer;
    this.finish(requestId, now);
    this.announced.delete(requestId);
    const frame = JSON.stringify(answer);
    if (panelTracked === true) {
      this.undelivered.push({ requestId, frame, at: now });
      this.undelivered = this.undelivered.slice(-UNDELIVERED_LIMIT);
    }
    if (panelTracked === true || panelSeq === this.dials) this.send(frame);
  }

  private noteProgress(job: Job | undefined, update: unknown): void {
    if (!job || typeof update !== "object" || update === null) return;
    const numbers = Object.fromEntries(
      Object.entries(update).filter(([, value]) => Number.isFinite(value))
    ) as Job["progress"];
    // One report's counters replace the last one's as a group; a queue update leaves them.
    if (JOB_COUNTERS.some((key) => key in numbers)) {
      for (const key of JOB_COUNTERS) delete job.progress[key];
    }
    Object.assign(job.progress, numbers);
    job.tracked = true;
  }

  private send(frame: string): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(frame);
  }

  /** The id rides as `jobId`, so an older leader can't take the frame for the job's answer. */
  private sendProgress(jobId: string, progress: unknown): void {
    this.send(JSON.stringify({ type: "relay-progress", jobId, progress }));
  }

  /** Lists jobs the plugin is running, so the relay re-attaches the ones it marked lost. */
  private sendHello(running: RunningJob[]): void {
    for (const job of running) this.announced.set(job.requestId, job.queuePosition);
    this.send(JSON.stringify({ type: "relay-hello", running }));
  }

  /** Says whether the file has notes, when that changed: an older relay logs each such frame. */
  private sendNotes(): void {
    const { hasNotes } = this.status;
    if (typeof hasNotes !== "boolean" || hasNotes === this.notesSent) return;
    this.notesSent = hasNotes;
    this.send(JSON.stringify({ type: "relay-file-state", hasNotes }));
  }

  /**
   * The WebSocket URL: the file's identity plus the plugin's version and build. A stored `relay-…`
   * key goes in `relayKey`, which only a leader from 0.13.0 on reads, with its duplicate-key
   * checks; a 0.12 leader sees only a session key (`unsaved-…`) in `fileKey`, steady across
   * reconnects, so two copies holding one stored key never displace each other there.
   */
  private url(): string {
    const { fileKey, fileName, editorType = "", session, durable, keyReason } = this.status;
    const { wsUrl, slot, version } = this.config;
    const stored = fileKey.startsWith("relay-");
    const run = session?.startsWith("relay-") ? session.slice("relay-".length) : this.ownSession;
    const query = new URLSearchParams({
      fileKey: stored ? `unsaved-${run}` : fileKey,
      fileName,
      editorType,
      relayStatus: "1",
      settledAcks: "1",
      build: slot ? `dev:${slot}:${this.port}` : "stable",
      ...(stored ? { relayKey: fileKey } : {}),
      ...(session ? { session } : {}),
      // Goes up within the run: the relay refuses an older attempt that reaches it late.
      attempt: String(this.dials),
      ...(durable === undefined ? {} : { durable: durable ? "1" : "0" }),
      ...(durable === false && keyReason ? { keyReason } : {}),
      ...(version ? { pluginVersion: version } : {}),
    });
    return `${wsUrl}?${query}`;
  }

  /**
   * Forgets every request of the socket that is going away: their callers were told the plugin
   * disconnected. Tracked jobs outlive it: the plugin's next status puts them back.
   */
  private forgetRequests(): void {
    this.post({ type: "relay-socket-gone" });
    this.requests.clear();
    this.jobs.clear();
    this.notices = {};
    this.followers = 0;
  }

  /** Dials the relay, replacing any socket there is. */
  private connect(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectTimer);
    this.retryAt = undefined;
    const previous = this.socket;
    this.socket = undefined;
    previous?.close();
    this.forgetRequests();
    if (!this.status.fileKey) return;

    this.dials++;
    const ws = new WebSocket(this.url());
    this.socket = ws;
    // Something on the port that accepts TCP but never answers would otherwise hang the panel.
    this.connectTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) ws.close();
    }, CONNECT_TIMEOUT_MS);
    /** Handles an event only while this is the current socket. */
    const on =
      <E>(handle: (event: E) => void) =>
      (event: E) => {
        if (this.socket !== ws) return;
        handle(event);
        this.changed();
      };
    ws.onopen = on(() => this.onOpen(ws));
    ws.onmessage = on((event: MessageEvent) => this.onRelayMessage(ws, JSON.parse(event.data)));
    ws.onclose = on(() => {
      clearTimeout(this.connectTimer);
      this.forgetRequests();
      this.live = false;
      this.failed = true;
      const delay = RETRY_DELAYS_MS[Math.min(this.retries++, RETRY_DELAYS_MS.length - 1)];
      this.retryAt = Date.now() + delay;
      this.retryTimer = setTimeout(() => {
        this.connect();
        this.changed();
      }, delay);
    });
  }

  private onOpen(ws: WebSocket): void {
    this.retries = 0;
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      this.live = ws.readyState === WebSocket.OPEN;
      this.changed();
    }, LIVE_FALLBACK_MS);
    // First the hello, so the relay re-attaches jobs it marked lost; then the answers it has not
    // settled.
    this.announced.clear();
    this.sendHello(this.status.runningJobs ?? []);
    this.notesSent = undefined;
    this.sendNotes();
    const now = Date.now();
    this.undelivered = this.undelivered.filter(({ at }) => now - at <= UNDELIVERED_MS);
    for (const { frame } of this.undelivered) ws.send(frame);
    this.post({ type: "ui-ready" });
  }

  /** A frame from the relay: about itself, or a request for the plugin. */
  private onRelayMessage(ws: WebSocket, payload: Record<string, any>): void {
    switch (payload.type) {
      case "relay-rekey":
        // Another live copy of this file holds our key: the plugin takes a session key and
        // re-sends its status, which reconnects this panel.
        return this.post({ type: "relay-rekey" });
      case "relay-status":
        this.followers = typeof payload.followers === "number" ? payload.followers : 0;
        clearTimeout(this.connectTimer);
        this.live = ws.readyState === WebSocket.OPEN;
        return;
      case "relay-settled":
        this.undelivered = this.undelivered.filter((item) => item.requestId !== payload.jobId);
        return;
    }
    const { requestId, type: tool } = payload;
    const agent = typeof payload.agent === "string" && payload.agent ? payload.agent : null;
    const startedAt = Date.now();
    this.requests.set(requestId, { agent, startedAt });
    this.jobs.set(requestId, { tool, agent, startedAt, tracked: false, progress: {} });
    this.announced.set(requestId, null);
    // Any other request starting means the agent has moved on from the diagram.
    if (this.notices.diagram?.requestId !== requestId) delete this.notices.diagram;
    this.post({
      type: "server-request",
      payload: {
        ...payload,
        // An older relay stamps no deadline: an edit's wait counts from here.
        panelReceivedAt: startedAt,
        // The plugin echoes these on the answer. Only a relay that keeps jobs sends `startBy`.
        panelSeq: this.dials,
        panelTracked: Number.isFinite(payload.startBy),
      },
    });
  }
}
