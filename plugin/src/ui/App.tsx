import React, { useEffect, useRef, useState } from "react";
import {
  AppIcon as AppMark,
  ChevronIcon,
  DartsIcon,
  MoonIcon,
  MovedIcon,
  OutlineStackIcon,
  PixelCursorIcon,
  SelectionOutIcon,
  ShapeRelayIcon,
  SunIcon,
} from "./icons";
import {
  ActivityLog,
  AnswerRouter,
  panelTag,
  CONNECT_TIMEOUT_MS,
  isRelayLive,
  LIVE_FALLBACK_MS,
  NoticeBoard,
  JobProgressLog,
  ReadProgressLog,
  agentDisplayName,
  agentTooltip,
  chipState,
  buildLabel,
  relayAddress,
  relayHelloFrame,
  relayFileStateFrame,
  fileStateChanged,
  relayProgressFrame,
  AnnouncedJobs,
  stampPanelReceipt,
  UndeliveredResponses,
  type RunningJob,
  relaySocketUrl,
  relayPort,
  relayRowText,
  retryDelayMs,
  sameNodes,
  selectionRowText,
  workingLabel,
  type ChipTone,
} from "./panel-state";
import { nextOverride, resolveTheme, type Theme, themeRowText, watchFigmaTheme } from "./theme";
import { parseThemeOverride, type ThemeOverride } from "../theme-override";

type RequestType =
  | "get_document"
  | "get_selection"
  | "get_node"
  | "get_layout_tree"
  | "get_styles"
  | "get_metadata"
  | "get_design_context"
  | "get_variable_defs"
  | "get_screenshot"
  | "set_node_visibility"
  | "set_text_content"
  | "set_text_properties"
  | "set_node_properties"
  | "set_solid_fill"
  | "set_gradient_fill"
  | "set_effects"
  | "set_stroke_properties"
  | "set_auto_layout"
  | "create_frame"
  | "create_text"
  | "create_shape"
  | "create_image"
  | "duplicate_nodes"
  | "reparent_nodes"
  | "group_nodes"
  | "ungroup_node"
  | "set_selection"
  | "scroll_and_zoom_into_view"
  | "delete_nodes";

type ServerRequest = {
  type: RequestType;
  requestId: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  /** The calling MCP client's name, when the relay knows it. Display-only. */
  agent?: string;
  /** Set by a relay with jobs on a tracked request: its answer may be kept and replayed. */
  startBy?: number;
};

type PluginResponse = {
  type: RequestType;
  requestId: string;
  data?: unknown;
  error?: string;
};

type PluginStatus = {
  fileName: string;
  fileKey: string;
  /** One id per plugin run; sent so the relay can tell a reconnect from a second copy. */
  session?: string;
  /** False when the key lasts only this plugin run. */
  durable?: boolean;
  /** Why a non-durable key lasts only this session. */
  keyReason?: "duplicate" | "readonly";
  /** Whether the file holds file_notes entries; sent to the relay for list_files. Absent on older builds. */
  hasNotes?: boolean;
  /** Tells the relay which editor this file is open in, so list_files can say. */
  editorType?: string;
  selectionCount: number;
  /** The selection's node ids, to tell whether it is still what an agent just read. */
  selectionIds?: string[];
  /** The tracked jobs this plugin is running now, listed in the hello after a reconnect. */
  runningJobs?: RunningJob[];
};

/** The relay found another live copy of this file under our key and closed this socket. */
type RelayRekey = { type: "relay-rekey" };

/** The relay has settled a tracked job from its answer; sent to panels that dial `settledAcks=1`. */
type RelaySettled = { type: "relay-settled"; jobId?: unknown };

/** The leader's follower count, pushed to plugins that dial with `relayStatus=1`. */
type RelayStatus = { type: "relay-status"; followers: number };

// `||` (not `??`) so an empty build-time value falls back to the default.
// A custom endpoint must also be listed in manifest.json's
// networkAccess.allowedDomains or Figma will block the connection.
const WS_BASE_URL = import.meta.env.VITE_FIGMA_DESIGN_RELAY_WS || "ws://localhost:1994/ws";

// Shown in the panel so a running plugin says which relay it dials. The port is
// baked in at build time, and a build for another port looks identical otherwise.
const RELAY_ADDRESS = relayAddress(WS_BASE_URL);
const RELAY_PORT = relayPort(WS_BASE_URL);

const VERSION = import.meta.env.VITE_FIGMA_DESIGN_RELAY_VERSION ?? "";
/** Set only in a dev slot's build; it switches on the Dev app icon and the Dev pill. */
const DEV_SLOT = import.meta.env.VITE_FIGMA_DESIGN_RELAY_SLOT;
/** Sent to the relay so list_files can say which build this panel is. */
const BUILD = buildLabel(DEV_SLOT, RELAY_PORT);

/** The sun is up only while the relay answers; connecting and lost both show it set. */
function AppIcon({ size, live }: { size: number; live: boolean }) {
  return (
    <span className="app-icon">
      <AppMark
        channel={DEV_SLOT ? "dev" : "stable"}
        state={live ? "live" : "offline"}
        size={size}
      />
    </span>
  );
}

/** Live and Connecting are text alone; every other state has a mark of its own. */
const CHIP_ICONS: Partial<Record<ChipTone, (props: { size: number }) => React.JSX.Element>> = {
  working: PixelCursorIcon,
  lost: MovedIcon,
  sent: SelectionOutIcon,
  syncing: OutlineStackIcon,
  diagram: ShapeRelayIcon,
  leader: DartsIcon,
};

function Chip({
  tone,
  text,
  title,
  iconSize,
}: {
  tone: ChipTone;
  text: string;
  title: string;
  iconSize: number;
}) {
  const Icon = CHIP_ICONS[tone];
  return (
    <span className={`chip ${tone}${Icon ? " has-icon" : ""}`} title={title}>
      {Icon ? <Icon size={iconSize} /> : null}
      <span className="chip-text">{text}</span>
    </span>
  );
}

function DevPill() {
  return DEV_SLOT ? <span className="dev-pill">Dev: {DEV_SLOT}</span> : null;
}

/** The dev Theme row's switch: on is dark. */
function ThemeSwitch({ theme, onFlip }: { theme: Theme; onFlip: () => void }) {
  const dark = theme === "dark";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      aria-label="Dark theme"
      className="theme-switch"
      onClick={onFlip}
    >
      <span className="theme-switch-knob">
        {dark ? <MoonIcon size={10} /> : <SunIcon size={10} />}
      </span>
    </button>
  );
}

/** Goes to a layer by its id: selects it and zooms to it. A wrong id is a Figma notification. */
function JumpRow() {
  const [nodeId, setNodeId] = useState("");
  return (
    <form
      className="row jump"
      onSubmit={(event) => {
        event.preventDefault();
        if (nodeId.trim() === "") return;
        parent.postMessage({ pluginMessage: { type: "jump-to-node", nodeId } }, "*");
      }}
    >
      <label className="row-label" htmlFor="jump-node-id">
        Go to layer
      </label>
      <input
        id="jump-node-id"
        className="jump-input"
        placeholder="Node ID, like 12:345"
        spellCheck={false}
        autoComplete="off"
        value={nodeId}
        onChange={(event) => setNodeId(event.target.value)}
      />
      <button type="submit" className="button">
        Go
      </button>
    </form>
  );
}

export default function App() {
  const [connected, setConnected] = useState(false);
  /** An attempt has failed or a connection dropped; until then the panel is just connecting. */
  const [hasFailed, setHasFailed] = useState(false);
  const lost = !connected && hasFailed;
  const [collapsed, setCollapsed] = useState(false);
  const [status, setStatus] = useState<PluginStatus>({
    fileName: "Unknown file",
    fileKey: "",
    selectionCount: 0,
  });
  const socketRef = useRef<WebSocket | null>(null);
  /** The jobs running in the plugin, as of its last status. */
  const runningJobs = useRef<RunningJob[]>([]);
  /** The latest hasNotes the plugin reported, so a fresh socket can announce it. */
  const hasNotesRef = useRef<boolean | undefined>(undefined);
  /** The hasNotes last sent on the current socket; reset when a socket opens. */
  const hasNotesSent = useRef<boolean | undefined>(undefined);
  const announced = useRef(new AnnouncedJobs<WebSocket>());
  /** Answers that finished while the socket was down; sent after the next hello. */
  const undelivered = useRef(new UndeliveredResponses());
  /** Ties each request to the socket that brought it, so its answer goes back only there. */
  const answers = useRef(new AnswerRouter<WebSocket>());
  const reconnectTimer = useRef<number | null>(null);
  /** Gives up on a handshake that neither opens nor fails within CONNECT_TIMEOUT_MS. */
  const connectTimer = useRef<number | null>(null);
  const clearConnectTimer = () => {
    if (connectTimer.current !== null) {
      window.clearTimeout(connectTimer.current);
      connectTimer.current = null;
    }
  };
  /** Connection attempts this plugin run has made; each carries its number to the relay. */
  const dialCount = useRef(0);
  /** Retries since the last successful connect; picks the next delay. */
  const retryAttempt = useRef(0);
  /** When the pending retry fires, or null while an attempt is under way. */
  const retryDeadline = useRef<number | null>(null);
  /** Set by the socket effect; Retry now calls it. */
  const connectNow = useRef<(() => void) | null>(null);
  const activity = useRef(new ActivityLog());
  /** What an agent just read (04) or drew (06). */
  const notices = useRef(new NoticeBoard());
  /** Long layer-tree reads and how far they have got (05). */
  const progress = useRef(new ReadProgressLog());
  /** Tracked jobs (script, import, diagram, search) and their progress. */
  const jobs = useRef(new JobProgressLog());
  const [followers, setFollowers] = useState(0);
  const [retryInSeconds, setRetryInSeconds] = useState<number | null>(null);
  // Bumped whenever the activity log changes or an entry leaves its window.
  const [activityVersion, setActivityVersion] = useState(0);
  const bumpActivity = () => setActivityVersion((version) => version + 1);
  /** Figma's theme. CSS follows it on its own; the dev Theme row reads it. */
  const [figmaUiTheme, setFigmaUiTheme] = useState<Theme>("light");

  useEffect(() => watchFigmaTheme(document.documentElement, setFigmaUiTheme), []);
  /** A dev build's override, from the main thread's storage; always null in a stable build. */
  const [themeOverride, setThemeOverride] = useState<ThemeOverride>(null);

  // data-theme wins over Figma's class in index.css. Only a dev build ever sets it.
  useEffect(() => {
    if (!DEV_SLOT) return;
    const root = document.documentElement;
    if (themeOverride) root.dataset.theme = themeOverride;
    else delete root.dataset.theme;
  }, [themeOverride]);

  const flipTheme = () => {
    const next = nextOverride(figmaUiTheme, themeOverride);
    setThemeOverride(next);
    parent.postMessage({ pluginMessage: { type: "set-theme-override", override: next } }, "*");
  };

  const now = Date.now();
  const agents = activity.current.activeAgents(now);
  const notice = notices.current.current(now);
  const chip = chipState({
    connected,
    connecting: !hasFailed,
    port: RELAY_PORT,
    workingLabel: workingLabel(agents.map(agentDisplayName)),
    retryInSeconds,
    job: jobs.current.line(now),
    syncingPercent: progress.current.percent(now),
    notice: notice.diagram ? "diagram" : notice.sent ? "sent" : null,
    followers,
  });
  const sentNodes = chip.tone === "sent" ? notice.sent?.nodeIds : undefined;
  const diagramNodes = chip.tone === "diagram" ? notice.diagram?.nodeIds : undefined;
  const selectionText = selectionRowText(
    status.selectionCount,
    sentNodes !== undefined && sameNodes(sentNodes, status.selectionIds ?? [])
  );
  const chipTitle = (chip.tone === "working" && agentTooltip(agents)) || WS_BASE_URL;

  // Re-render once when the next timed change is due: a finished request leaving the working
  // window, a notice expiring, or a long read reaching the point where it shows its progress.
  useEffect(() => {
    const at = Date.now();
    const waits = [
      activity.current.nextExpiry(at),
      notices.current.nextExpiry(at),
      progress.current.nextReveal(at),
      jobs.current.nextReveal(at),
    ].filter((left): left is number => left !== null);
    if (waits.length === 0) return;
    const wait = Math.min(...waits);
    const timer = window.setTimeout(bumpActivity, wait);
    return () => window.clearTimeout(timer);
  }, [activityVersion]);

  // While disconnected, count down to the next attempt once a second.
  useEffect(() => {
    if (connected) return;
    const tick = () => {
      const deadline = retryDeadline.current;
      setRetryInSeconds(
        deadline === null ? 0 : Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
      );
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [connected]);

  const retryNow = () => {
    if (reconnectTimer.current !== null) {
      window.clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    retryAttempt.current = 0;
    retryDeadline.current = null;
    setRetryInSeconds(0);
    connectNow.current?.();
  };

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const msg = event.data?.pluginMessage;
      if (!msg) return;

      if (msg.type === "plugin-status") {
        runningJobs.current = Array.isArray(msg.payload?.runningJobs)
          ? msg.payload.runningJobs
          : [];
        // A released job stays in the hello (for the relay), never in the chip.
        jobs.current.noteRunning(runningJobs.current.filter((job) => !job.released));
        // A job restored within the first moments shows a little later: that needs its own render.
        bumpActivity();
        const notes = typeof msg.payload?.hasNotes === "boolean" ? msg.payload.hasNotes : undefined;
        hasNotesRef.current = notes;
        const ws = socketRef.current;
        if (ws?.readyState === WebSocket.OPEN) {
          // A job forwarded just before a reconnect can start after its hello: tell the relay now.
          const missing = announced.current.missing(ws, runningJobs.current);
          if (missing.length > 0) ws.send(relayHelloFrame(missing));
          // A change after the socket opened reaches the relay without a reconnect.
          if (fileStateChanged(hasNotesSent.current, notes)) {
            ws.send(relayFileStateFrame(notes as boolean));
            hasNotesSent.current = notes;
          }
        }
        setStatus(msg.payload);
        return;
      }

      if (msg.type === "ui-collapse-state") {
        setCollapsed(msg.payload?.collapsed === true);
        return;
      }

      if (msg.type === "ui-theme-override") {
        if (DEV_SLOT) setThemeOverride(parseThemeOverride(msg.payload?.override));
        return;
      }

      // The plugin moved on from a job that still runs (a cancelled script that hung): the panel
      // stops showing it. The relay still hears of it in hellos (the plugin keeps it listed), so
      // its announcement stays; its answer, if it ever comes, still goes through.
      if (msg.type === "job-released") {
        if (typeof msg.requestId === "string") {
          const at = Date.now();
          activity.current.finish(msg.requestId, at);
          notices.current.requestFinished(msg.requestId, at);
          progress.current.finish(msg.requestId);
          jobs.current.finish(msg.requestId);
          bumpActivity();
          // The status page stops showing it too. A relay too old to know the field ignores it.
          if (socketRef.current?.readyState === WebSocket.OPEN) {
            socketRef.current.send(relayProgressFrame(msg.requestId, { released: true }));
          }
        }
        return;
      }

      if (msg.type === "read-progress") {
        progress.current.progress(msg.requestId, msg.percent);
        bumpActivity();
        return;
      }

      // Progress from a running job goes to the relay as its own frame, never as a response:
      // it carries jobId and no requestId.
      if (msg.type === "job-progress") {
        if (typeof msg.jobId === "string") {
          jobs.current.progress(msg.jobId, msg.progress);
          bumpActivity();
        }
        if (socketRef.current?.readyState === WebSocket.OPEN && typeof msg.jobId === "string") {
          socketRef.current.send(relayProgressFrame(msg.jobId, msg.progress));
        }
        return;
      }

      if (msg.type === "selection-sent" || msg.type === "diagram-drawn") {
        const kind = msg.type === "selection-sent" ? "sent" : "diagram";
        notices.current.record(kind, msg.requestId, msg.nodeIds ?? [], Date.now());
        bumpActivity();
        return;
      }

      if (!("requestId" in msg)) {
        return;
      }

      // A response on its way back: the request it answers is no longer running.
      const finishedAt = Date.now();
      activity.current.finish(msg.requestId, finishedAt);
      notices.current.requestFinished(msg.requestId, finishedAt);
      progress.current.finish(msg.requestId);
      jobs.current.finish(msg.requestId);
      announced.current.answered(msg.requestId);
      bumpActivity();

      // The panel's own tag is not the relay's business: it only picks the socket.
      const {
        panelSeq: _panelSeq,
        panelTracked,
        ...answer
      } = msg as typeof msg & { panelSeq?: unknown; panelTracked?: unknown };
      const frame = JSON.stringify(answer);
      // A tracked job's answer is kept before it is sent, until the relay says it settled the
      // job: a socket that died but still reads open swallows it, and the next one resends it.
      undelivered.current.keep(msg.requestId, frame, Date.now(), panelTracked === true);
      // An untracked answer goes only on the socket that brought its request, else it is dropped,
      // since a restarted older leader can reuse its request id for a new call. A tracked one
      // goes on the socket open now (the relay may have re-attached its job there), and also
      // waits in `undelivered` until the relay says it settled it.
      const route = answers.current.route(msg, socketRef.current ?? undefined);
      if (route.to === "socket" && route.socket.readyState === WebSocket.OPEN) {
        route.socket.send(frame);
      }
    };

    window.addEventListener("message", handleMessage);
    // The main thread reads the persisted state asynchronously, so ask for it
    // on mount rather than relying on a broadcast we may have missed.
    parent.postMessage({ pluginMessage: { type: "request-ui-state" } }, "*");
    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, []);

  /** Show in canvas zooms to the nodes; Select it selects them too. */
  const showNodes = (nodeIds: string[], select: boolean) =>
    parent.postMessage({ pluginMessage: { type: "show-nodes", nodeIds, select } }, "*");

  const toggleCollapsed = () => {
    setCollapsed((previous) => {
      const next = !previous;
      parent.postMessage({ pluginMessage: { type: "set-ui-collapsed", collapsed: next } }, "*");
      return next;
    });
  };

  /**
   * Forgets every request of the socket that is going away: a plain call's response will never
   * reach the agent, so neither its working state nor a late Sent, Diagram or progress event may
   * show. Tracked jobs are forgotten here too, but they outlive the socket: the plugin's next
   * status lists the ones still running and `JobProgressLog.noteRunning` puts them back on the
   * chip, while their answers wait in `undelivered` for the relay to re-attach them. Runs
   * whenever a socket closes or is replaced, including the deliberate replacements below, which
   * detach the old socket's onclose first.
   */
  const forgetRequests = () => {
    // Its quick edits still in the plugin's queue must never run: their callers were told the
    // plugin disconnected, and may have sent them again.
    parent.postMessage({ pluginMessage: { type: "relay-socket-gone" } }, "*");
    activity.current.clear();
    notices.current.clear();
    progress.current.clear();
    jobs.current.clear();
    setFollowers(0);
    bumpActivity();
  };

  // Connect/reconnect WebSocket when fileKey changes
  useEffect(() => {
    if (!status.fileKey) return;

    let disposed = false;

    const connect = () => {
      if (disposed) return;

      if (socketRef.current) {
        const previousSocket = socketRef.current;
        previousSocket.onopen = null;
        previousSocket.onclose = null;
        previousSocket.onerror = null;
        previousSocket.onmessage = null;
        previousSocket.close();
      }
      forgetRequests();

      const wsUrl = relaySocketUrl(WS_BASE_URL, {
        fileKey: status.fileKey,
        fileName: status.fileName,
        editorType: status.editorType,
        session: status.session,
        attempt: ++dialCount.current,
        durable: status.durable,
        keyReason: status.keyReason,
        pluginVersion: VERSION,
        build: BUILD,
      });
      const ws = new WebSocket(wsUrl);
      socketRef.current = ws;

      // Something on the port that accepts TCP but never answers would otherwise leave the panel
      // "Connecting…" until the browser gives up. Closing a socket mid-handshake fires onclose,
      // which schedules the next attempt like any other failure.
      clearConnectTimer();
      connectTimer.current = window.setTimeout(() => {
        connectTimer.current = null;
        if (socketRef.current === ws && ws.readyState === WebSocket.CONNECTING) ws.close();
      }, CONNECT_TIMEOUT_MS);

      // Open is not Live: the leader may accept this socket only to re-key it (a second copy of an
      // open file). Its first relay-status says it filed it; a leader too old to send one counts
      // as Live after LIVE_FALLBACK_MS.
      let openedAt = 0;
      let statusSeen = false;
      const showLive = () =>
        setConnected(
          isRelayLive({
            open: ws.readyState === WebSocket.OPEN,
            statusSeen,
            openForMs: Date.now() - openedAt,
          })
        );

      ws.onopen = () => {
        clearConnectTimer();
        retryAttempt.current = 0;
        retryDeadline.current = null;
        setRetryInSeconds(null);
        openedAt = Date.now();
        connectTimer.current = window.setTimeout(() => {
          connectTimer.current = null;
          if (socketRef.current === ws) showLive();
        }, LIVE_FALLBACK_MS);
        // First the hello, so the relay re-attaches jobs it marked lost; then the answers that
        // finished meanwhile, again on every reconnect until they expire, since this socket may
        // drop before carrying them. A socket the relay re-keys is closed before it is filed, so
        // these frames are dropped there and sent again on the next connection; the bridge
        // ignores an answer for a job it already settled.
        ws.send(relayHelloFrame(announced.current.hello(ws, runningJobs.current)));
        hasNotesSent.current = undefined;
        if (hasNotesRef.current !== undefined) {
          ws.send(relayFileStateFrame(hasNotesRef.current));
          hasNotesSent.current = hasNotesRef.current;
        }
        for (const frame of undelivered.current.take(Date.now())) ws.send(frame);
        parent.postMessage({ pluginMessage: { type: "ui-ready" } }, "*");
      };

      ws.onclose = () => {
        if (disposed || socketRef.current !== ws) return;
        clearConnectTimer();
        forgetRequests();
        setConnected(false);
        setHasFailed(true);
        if (reconnectTimer.current === null) {
          const delay = retryDelayMs(retryAttempt.current++);
          retryDeadline.current = Date.now() + delay;
          setRetryInSeconds(Math.ceil(delay / 1000));
          reconnectTimer.current = window.setTimeout(() => {
            reconnectTimer.current = null;
            retryDeadline.current = null;
            setRetryInSeconds(0);
            connect();
          }, delay);
        }
      };

      ws.onerror = () => {
        if (disposed || socketRef.current !== ws) return;
        setConnected(false);
      };

      ws.onmessage = (event) => {
        if (disposed || socketRef.current !== ws) return;
        const payload = JSON.parse(event.data) as
          ServerRequest | RelayStatus | RelayRekey | RelaySettled;
        if (payload.type === "relay-rekey") {
          // Another live copy of this file holds our key: the plugin takes a session key and
          // re-sends its status, which reconnects this panel.
          parent.postMessage({ pluginMessage: { type: "relay-rekey" } }, "*");
          return;
        }
        if (payload.type === "relay-status") {
          setFollowers(typeof payload.followers === "number" ? payload.followers : 0);
          if (!statusSeen) {
            statusSeen = true;
            clearConnectTimer();
            showLive();
          }
          return;
        }
        if (payload.type === "relay-settled") {
          // The relay has this job's answer: the kept copy can go.
          if (typeof payload.jobId === "string") undelivered.current.settled(payload.jobId);
          return;
        }
        const agent = typeof payload.agent === "string" && payload.agent ? payload.agent : null;
        const startedAt = Date.now();
        activity.current.start(payload.requestId, agent, startedAt);
        notices.current.requestStarted(payload.requestId, startedAt);
        progress.current.start(payload.requestId, startedAt);
        jobs.current.start(payload.requestId, payload.type, agent, startedAt);
        if (typeof payload.requestId === "string") {
          announced.current.arrived(ws, payload.requestId);
        }
        const panelSeq = answers.current.noteRequest(payload, ws);
        bumpActivity();
        parent.postMessage(
          {
            pluginMessage: {
              type: "server-request",
              payload: { ...stampPanelReceipt(payload, startedAt), ...panelTag(payload, panelSeq) },
            },
          },
          "*"
        );
      };
    };

    connectNow.current = connect;
    connect();

    return () => {
      disposed = true;
      connectNow.current = null;
      forgetRequests();
      if (reconnectTimer.current !== null) {
        window.clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      clearConnectTimer();
      // The next run dials at once, so drop the old countdown and schedule with the timer. Its
      // socket is new, so the panel reads "Connecting…", not the old socket's Live or Lost.
      retryAttempt.current = 0;
      retryDeadline.current = null;
      setRetryInSeconds(0);
      setConnected(false);
      setHasFailed(false);
      if (socketRef.current) {
        const ws = socketRef.current;
        ws.onopen = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        ws.close();
        socketRef.current = null;
      }
    };
  }, [status.fileKey, status.fileName, status.editorType]);

  return (
    <div className={`container${collapsed ? " collapsed" : ""}`}>
      <button
        type="button"
        className="toggle"
        onClick={toggleCollapsed}
        title={collapsed ? "Expand" : "Collapse"}
        aria-label={collapsed ? "Expand" : "Collapse"}
        aria-expanded={!collapsed}
      >
        <ChevronIcon size={14} direction={collapsed ? "down" : "up"} />
      </button>

      {collapsed ? (
        <div className="bar">
          <AppIcon size={20} live={connected} />
          <span className="grow" />
          <DevPill />
          <Chip tone={chip.tone} text={chip.short} title={chipTitle} iconSize={12} />
        </div>
      ) : (
        <div className="panel">
          <div className="rows">
            <div className="row">
              <span className="row-label">File</span>
              <span className="row-value" title={status.fileName}>
                {status.fileName}
              </span>
            </div>
            <div className="row">
              <span className="row-label">Selection</span>
              <span className="row-value">{selectionText}</span>
            </div>
            <div className="row">
              <span className="row-label">Relay</span>
              <span className="row-value mono">{relayRowText(RELAY_ADDRESS, !lost)}</span>
            </div>
            <JumpRow />
            {DEV_SLOT ? (
              <div className="row theme">
                <span className="row-label">Theme</span>
                <ThemeSwitch theme={resolveTheme(figmaUiTheme, themeOverride)} onFlip={flipTheme} />
                <span className="row-value theme-value">
                  {themeRowText(figmaUiTheme, themeOverride)}
                </span>
              </div>
            ) : null}
          </div>

          <div className="footer">
            <AppIcon size={16} live={connected} />
            <Chip tone={chip.tone} text={chip.text} title={chipTitle} iconSize={14} />
            <span className="grow" />
            {lost ? (
              <button type="button" className="button" onClick={retryNow}>
                Retry now
              </button>
            ) : diagramNodes ? (
              <button
                type="button"
                className="button diagram"
                onClick={() => {
                  showNodes(diagramNodes, true);
                  notices.current.dismiss("diagram");
                  bumpActivity();
                }}
              >
                Select it
              </button>
            ) : sentNodes ? (
              <button type="button" className="button" onClick={() => showNodes(sentNodes, false)}>
                Show in canvas
              </button>
            ) : DEV_SLOT ? (
              <DevPill />
            ) : (
              <span className="version">v{VERSION}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
