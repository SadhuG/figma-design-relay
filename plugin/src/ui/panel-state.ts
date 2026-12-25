// The panel's connection, state, text and timing: main.tsx feeds it the plugin's messages, App.tsx
// draws its `view`. The design source is the Figma frame "Board 10: Plugin UI, final states".
import { nextOverride, parseThemeOverride, type Theme, type ThemeOverride } from "../theme";

/** How long to wait before each reconnect attempt; the last value repeats. */
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000];
/** How long one connection attempt may take before it counts as failed. */
export const CONNECT_TIMEOUT_MS = 5000;
/** An open socket counts as Live after this long without a `relay-status` (leaders before 0.11). */
export const LIVE_FALLBACK_MS = 3000;
/** An agent counts as working for this long after its request ends; "sent" shows after that. */
export const WORKING_WINDOW_MS = 10_000;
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

// Same tools as JOB_NAMES in server/dashboard/render.js, shorter for the chip. Change both together.
const JOB_NAMES = new Map([
  ["run_script", "Script"],
  ["run_script_fonts", "Script"], // a script with fonts to load
  ["import_html_layers", "HTML"],
  ["render_diagram", "Diagram"],
  ["search_design_system", "Search"],
]);

/** A job the plugin is running, as its status reports it. */
interface RunningJob {
  requestId: string;
  type: string;
  startedAt: number;
  /** Its place in the plugin's edit queue, 0 once it runs. */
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
export type Chip = { tone: ChipTone; text: string; short: string };

interface Request {
  agent: string | null;
  startedAt: number;
  finishedAt?: number;
  percent?: number;
}

type Notice = { requestId: string; nodeIds: string[]; expiresAt: number };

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

/** True when both lists hold the same node ids, in any order. Nothing sent is never a match. */
const sameNodes = (a: readonly string[], b: readonly string[] = []): boolean =>
  a.length > 0 && a.length === b.length && b.every((id) => a.includes(id));

export class PanelState {
  collapsed = false;
  override: ThemeOverride = null;
  status: PluginStatus = { fileName: "Unknown file", fileKey: "", selectionCount: 0 };

  private readonly port: string = "";
  private readonly address: string;
  private socket?: WebSocket;
  /** The relay has filed this panel: an open socket alone may be a second copy's, to be re-keyed. */
  private live = false;
  /** An attempt has failed or a connection dropped; until then the panel is just connecting. */
  private failed = false;
  /** Followers the leader heard from in the last minute. */
  private followers = 0;
  /** Connection attempts this plugin run has made. */
  private dials = 0;
  private requestSeq = 0;
  /** This socket's untracked requests that still have no answer. */
  private readonly asked = new Set<number>();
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
  private requests = new Map<string, Request>();
  private jobs = new Map<string, Job>();
  /** What an agent just read or drew, one of each. */
  private notices: { sent?: Notice; diagram?: Notice } = {};
  /** The jobs the relay knows on this socket: each one's announced place, null if it came here. */
  private announced = new Map<string, number | undefined | null>();
  /** Tracked jobs' answers, re-sent on each reconnect until the relay says it settled them. */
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
    this.address = config.wsUrl;
    try {
      const { port, protocol, host } = new URL(config.wsUrl);
      this.port = port;
      this.address = `${protocol}//${host}`;
    } catch {
      // Not a URL: shown as it is.
    }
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
      now + (((this.retryAt ?? NaN) - now - 1) % 1000) + 1,
    ].filter((at) => at > now && at < Infinity);
    clearTimeout(this.redrawTimer);
    if (due.length > 0) {
      this.redrawTimer = setTimeout(() => this.changed(), Math.min(...due) - now);
    }
  }

  /** Everything the panel shows, as of `now`. */
  view(now = Date.now()) {
    const requests = [...this.requests.values()].filter(
      ({ finishedAt = now }) => now - finishedAt < WORKING_WINDOW_MS
    );
    const names = [...new Set(requests.map(({ agent }) => agent))].map(agentName);
    const chip = this.chip(now, names);
    const working = chip.tone === "working" && names.length > 1;
    const sentNodes = chip.tone === "sent" ? this.notices.sent?.nodeIds : undefined;
    const { selectionCount: count, selectionIds, fileName } = this.status;
    const selected = count === 0 ? "Nothing selected" : count === 1 ? "1 node" : `${count} nodes`;
    const justSent = sentNodes && sameNodes(sentNodes, selectionIds) ? " · sent just now" : "";
    const lost = !this.live && this.failed;
    return {
      chip,
      chipTitle: working
        ? names.map((name) => name ?? "Unnamed agent").join(", ")
        : this.config.wsUrl,
      live: this.live,
      lost,
      fileName,
      selection: selected + justSent,
      relay: lost ? `${this.address} (no answer)` : this.address,
      sentNodes,
      diagramNodes: chip.tone === "diagram" ? this.notices.diagram?.nodeIds : undefined,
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
      const name = JOB_NAMES.get(tool) ?? tool.charAt(0).toUpperCase() + tool.slice(1);
      const short = name + jobAmount(progress);
      const agent = agentName(running.agent) ?? "";
      const cut = agent.length > JOB_AGENT_MAX ? `${agent.slice(0, JOB_AGENT_MAX - 1)}…` : agent;
      const waiting = jobs.filter(queued).length;
      const parts = [short, cut, waiting > 0 && `+${waiting}`];
      return chip("syncing", parts.filter(Boolean).join(" · "), short);
    }
    const reads = [...this.requests.values()]
      .filter(({ startedAt, finishedAt }) => !finishedAt && now - startedAt >= SYNC_DELAY_MS)
      .flatMap(({ percent }) => percent ?? []);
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
    const { port } = this;
    return port ? chip("live", `Live on port ${port}`, `Live · ${port}`) : chip("live", "Live");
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

  /** Show in canvas zooms to the nodes just sent; Select it also selects the new diagram. */
  showNodes(nodeIds: string[], select: boolean): void {
    this.post({ type: "show-nodes", nodeIds, select });
    if (select) delete this.notices.diagram;
    this.changed();
  }

  /** Go to layer. The main thread checks the id and answers a wrong one with a notification. */
  jumpTo(nodeId: string): void {
    if (nodeId.trim() !== "") this.post({ type: "jump-to-node", nodeId });
  }

  retryNow(): void {
    this.retries = 0;
    this.dial();
  }

  private dial(): void {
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
        // A hung job: no longer shown, but still in the relay's hellos.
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
        const drawn = msg.type === "diagram-drawn";
        const expiresAt = drawn
          ? now + DIAGRAM_WINDOW_MS
          : (request.finishedAt ?? Infinity) + WORKING_WINDOW_MS + SENT_WINDOW_MS;
        this.notices[drawn ? "diagram" : "sent"] = { requestId, nodeIds, expiresAt };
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
    for (const { requestId, type: tool, startedAt, queuePosition, released } of running) {
      if (released) continue;
      // One forgotten when the socket dropped has lost its agent.
      const known = this.jobs.get(requestId);
      const progress = typeof queuePosition === "number" ? { queuePosition } : {};
      const job = known ?? { tool, agent: null, startedAt, progress };
      this.jobs.set(requestId, Object.assign(job, { tracked: true }));
    }
    const file = ({ fileKey, fileName, editorType }: PluginStatus) =>
      JSON.stringify([fileKey, fileName, editorType]);
    const moved = file(this.status) !== file(status);
    this.status = { ...status, runningJobs: running };
    if (this.socket?.readyState === WebSocket.OPEN) {
      // A job can start after the hello, or the frame saying so be lost in a drop: tell the relay.
      const fresh = running.filter(({ requestId, queuePosition }) => {
        const last = this.announced.get(requestId);
        return !this.announced.has(requestId) || (last !== null && last !== queuePosition);
      });
      if (fresh.length > 0) this.sendHello(fresh);
      this.sendNotes();
    }
    if (moved) {
      this.live = this.failed = false;
      this.retries = 0;
      this.connect();
    }
  }

  private finish(requestId: string, now: number): void {
    this.jobs.delete(requestId);
    const request = this.requests.get(requestId);
    if (!request || now - (request.finishedAt ?? now) >= WORKING_WINDOW_MS) return;
    const { sent } = this.notices;
    if (request.finishedAt === undefined && sent && now < sent.expiresAt) {
      sent.expiresAt = now + WORKING_WINDOW_MS + SENT_WINDOW_MS;
    }
    request.finishedAt = now;
    for (const [id, { finishedAt = now }] of this.requests) {
      if (now - finishedAt > DIAGRAM_WINDOW_MS) this.requests.delete(id);
    }
  }

  /**
   * An untracked answer goes back once, on the socket that brought its request: a restarted older
   * leader can reuse the id. A tracked one goes on any open socket, and is kept until it is settled.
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
    if (panelTracked === true || this.asked.delete(panelSeq)) this.send(frame);
  }

  private noteProgress(job: Job | undefined, update: unknown): void {
    if (!job || typeof update !== "object" || update === null) return;
    const entries = Object.entries(update).filter(([, value]) => Number.isFinite(value));
    const numbers: Job["progress"] = Object.fromEntries(entries);
    // One report's counters replace the last one's as a group; a queue update leaves them.
    if (JOB_COUNTERS.some((key) => key in numbers)) {
      for (const key of JOB_COUNTERS) delete job.progress[key];
    }
    Object.assign(job.progress, numbers);
    job.tracked = true;
  }

  private send(frame: string | object): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** The id rides as `jobId`, so an older leader can't take the frame for the job's answer. */
  private sendProgress(jobId: string, progress: unknown): void {
    this.send({ type: "relay-progress", jobId, progress });
  }

  /** Lists jobs the plugin is running, so the relay re-attaches the ones it marked lost. */
  private sendHello(running: RunningJob[]): void {
    for (const job of running) this.announced.set(job.requestId, job.queuePosition);
    this.send({ type: "relay-hello", running });
  }

  /** Says whether the file has notes, when that changed: an older relay logs each such frame. */
  private sendNotes(): void {
    const { hasNotes } = this.status;
    if (typeof hasNotes !== "boolean" || hasNotes === this.notesSent) return;
    this.notesSent = hasNotes;
    this.send({ type: "relay-file-state", hasNotes });
  }

  /**
   * The WebSocket URL: the file's identity, the plugin's version and build. A stored `relay-…` key
   * goes in `relayKey`, for leaders that check for duplicates (0.13.0 on). An older one sees only a
   * steady session key (`unsaved-…`), so two copies of a file never displace each other.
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

  /** Forgets the lost socket's requests. Tracked jobs come back with the plugin's next status. */
  private forgetRequests(): void {
    this.post({ type: "relay-socket-gone" });
    this.requests.clear();
    this.asked.clear();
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
      this.retryTimer = setTimeout(() => this.dial(), delay);
    });
  }

  private onOpen(ws: WebSocket): void {
    this.retries = 0;
    clearTimeout(this.connectTimer);
    const goLive = () => {
      this.live = ws.readyState === WebSocket.OPEN;
      this.changed();
    };
    this.connectTimer = setTimeout(goLive, LIVE_FALLBACK_MS);
    // The hello first, so the relay re-attaches the jobs whose answers follow.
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
        // Another live copy of this file holds our key: a new one comes with the next status.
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
    const panelTracked = Number.isFinite(payload.startBy);
    this.requestSeq++;
    if (!panelTracked) this.asked.add(this.requestSeq);
    // Some are never answered: past a thousand, the oldest is forgotten.
    if (this.asked.size > 1000) this.asked.delete([...this.asked][0]);
    // Any other request starting means the agent has moved on from the diagram.
    if (this.notices.diagram?.requestId !== requestId) delete this.notices.diagram;
    this.post({
      type: "server-request",
      payload: {
        ...payload,
        // An older relay stamps no deadline: an edit's wait counts from here.
        panelReceivedAt: startedAt,
        // The plugin echoes these on the answer. Only a relay that keeps jobs sends `startBy`.
        panelSeq: this.requestSeq,
        panelTracked,
      },
    });
  }
}
