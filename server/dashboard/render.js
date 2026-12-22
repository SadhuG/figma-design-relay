// Pure rendering for the relay dashboard: a /api/status snapshot in, HTML
// strings out. Every value that came from Figma or a plugin goes through
// escapeHtml — file names and error text are user-controlled.

const EDITOR_LABELS = { figma: "Design", figjam: "FigJam", slides: "Slides", dev: "Dev Mode" };
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Convert a value to text and escape the five HTML metacharacters. @param {unknown} value */
export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);
}

/** Name a known editor, falling back to "Unknown editor". @param {string | undefined} editorType */
export function editorLabel(editorType) {
  return Object.hasOwn(EDITOR_LABELS, String(editorType))
    ? EDITOR_LABELS[editorType]
    : "Unknown editor";
}

/** Format elapsed milliseconds as milliseconds or one-decimal seconds. @param {number} ms */
export function formatDuration(ms) {
  const whole = Math.round(ms);
  return whole < 1000 ? `${whole} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** Pad a clock component to at least two digits. @param {number} n */
const pad = (n) => String(n).padStart(2, "0");

/** Local wall-clock time, HH:MM:SS. @param {number} epochMs */
export function formatClock(epochMs) {
  const d = new Date(epochMs);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Describe elapsed time against the leader's clock, clamping future timestamps to "just now".
 * @param {number} thenMs
 * @param {number} nowMs
 */
export function relativeTime(thenMs, nowMs) {
  const seconds = Math.max(0, Math.round((nowMs - thenMs) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

/** Render version, port, leader process and local start time from a status snapshot. */
export function renderHeader(status) {
  return `<h1>Figma Design Relay</h1>
<p class="meta">v${escapeHtml(status.version)} · port ${escapeHtml(status.port)} · leader process ${escapeHtml(status.pid)}, running since ${formatClock(status.startedAt)}</p>`;
}

// Same names as JOB_NAMES in plugin/src/ui/panel-state.ts: change both together.
const JOB_NAMES = {
  run_script: "script",
  import_html_layers: "HTML import",
  render_diagram: "diagram",
  search_design_system: "search",
};
// Same names as AGENT_DISPLAY_NAMES in plugin/src/ui/panel-state.ts: change both together.
const AGENT_NAMES = {
  "claude-code": "Claude Code",
  "cursor-vscode": "Cursor",
  "Visual Studio Code": "VS Code",
  "codex-mcp-client": "Codex",
};

/** A call answered before its work ended: neither OK nor failed (same words as the table below). */
const RUNNING_ANSWER = "Answered running";

/** Look a name up in a table without picking up Object.prototype. */
const named = (table, key) => (Object.hasOwn(table, key) ? table[key] : key);

/**
 * The jobs cell: the running job with its progress and agent, then the queue length, or an
 * empty dash when idle. Every part is escaped; agent and tool names come from the plugin.
 * @param {{ running?: { tool: string, agent?: string, progress?: { percent?: number, done?: number, total?: number } }, queued?: number } | undefined} jobs
 */
export function renderJobs(jobs) {
  const parts = [];
  const running = jobs?.running;
  if (running) {
    const p = running.progress ?? {};
    let amount = null;
    if (typeof p.percent === "number") amount = `${Math.round(p.percent)}%`;
    else if (typeof p.done === "number" && typeof p.total === "number" && p.total > 0)
      amount = `${Math.min(100, Math.floor((p.done / p.total) * 100))}%`;
    else if (typeof p.done === "number") amount = `${p.done} done`;
    parts.push(`${named(JOB_NAMES, running.tool)}${amount ? ` ${amount}` : ""}`);
    if (running.agent) parts.push(named(AGENT_NAMES, running.agent));
  }
  if (jobs && jobs.queued > 0) parts.push(`${jobs.queued} waiting`);
  if (parts.length === 0) return `<p class="jobs idle" title="Jobs">—</p>`;
  return `<p class="jobs running" title="Jobs">${parts.map(escapeHtml).join(" · ")}</p>`;
}

/** Render connected-file cards with dispatch timestamps, or instructions for connecting a file. */
export function renderFiles(status) {
  if (status.files.length === 0) {
    return `<p class="empty">No Figma files connected. In Figma, open a file and run <strong>Plugins → Development → Figma Design Relay</strong>. The plugin must dial port ${escapeHtml(status.port)}.</p>`;
  }
  const cards = status.files.map((file) => {
    const last = file.lastCallAt;
    const lastText =
      last === undefined ? "no calls yet" : `last call ${relativeTime(last, status.now)}`;
    return `<li class="card">
<span class="badge badge-${escapeHtml(file.editorType ?? "unknown")}">${escapeHtml(editorLabel(file.editorType))}</span>
<h3>${escapeHtml(file.fileName)}</h3>
<p>Connected ${relativeTime(file.connectedAt, status.now)} · ${lastText}</p>
${renderJobs(file.jobs)}
<code title="The key the relay addresses this file by">${escapeHtml(file.fileKey)}</code>
</li>`;
  });
  return `<ul class="cards">${cards.join("")}</ul>`;
}

/** Render active follower labels, last-seen ages and RPC counts, or the no-followers explanation. */
export function renderFollowers(status) {
  if (status.followers.length === 0) {
    return `<p class="empty">No other relay processes. Each AI tool session starts one; the extras join this one as followers and send their calls through it.</p>`;
  }
  const rows = status.followers.map(
    (f) =>
      `<tr><td>${escapeHtml(f.instance)}</td><td>${relativeTime(f.lastSeen, status.now)}</td><td>${escapeHtml(f.calls)}</td></tr>`
  );
  return `<table><thead><tr><th>Process</th><th>Last seen</th><th>Tool calls</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

/** Render a call's local/follower attribution, escaping the untrusted process label. */
function originLabel(origin) {
  return origin.kind === "follower"
    ? `Follower ${escapeHtml(origin.instance ?? "unknown")}`
    : "This relay";
}

/** Render settled calls in snapshot order, optionally retaining failures only, with an empty state. */
export function renderActivity(status, { errorsOnly = false } = {}) {
  const entries = errorsOnly ? status.activity.filter((e) => !e.ok) : status.activity;
  if (entries.length === 0) {
    return errorsOnly
      ? `<p class="empty">No failed calls among the last 200.</p>`
      : `<p class="empty">No tool calls yet. Ask your AI tool to read something from Figma and it appears here.</p>`;
  }
  const rows = entries.map(
    (e) =>
      `<tr class="${e.running ? "running" : e.ok ? "ok" : "failed"}"><td>${formatClock(e.startedAt)}</td><td><code>${escapeHtml(e.tool)}</code></td><td>${e.fileName === null ? "—" : escapeHtml(e.fileName)}</td><td>${originLabel(e.origin)}</td><td>${formatDuration(e.durationMs)}</td><td>${e.running ? RUNNING_ANSWER : e.ok ? "OK" : escapeHtml(e.error ?? "Failed")}</td></tr>`
  );
  return `<table><thead><tr><th>Time</th><th>Tool</th><th>File</th><th>Via</th><th>Took</th><th>Result</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

const ERROR_KIND_LABELS = {
  timeout: "timeout",
  "not-connected": "not connected",
  plugin: "plugin",
  validation: "validation",
};

/** Short local date, "Oct 12". @param {number} epochMs */
const formatDay = (epochMs) =>
  new Date(epochMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** `n word` with an s on the word unless n is 1. */
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The errors cell: the total, then each non-zero kind beside it. @param {Record<string, number>} errors */
function errorsCell(errors) {
  const kinds = Object.entries(ERROR_KIND_LABELS)
    .filter(([kind]) => (errors?.[kind] ?? 0) > 0)
    .map(([kind, label]) => `${escapeHtml(errors[kind])} ${label}`);
  if (kinds.length === 0) return `<td class="num dim">0</td>`;
  const total = Object.keys(ERROR_KIND_LABELS).reduce((sum, kind) => sum + (errors[kind] ?? 0), 0);
  return `<td class="num fail">${escapeHtml(total)} <span class="kinds">(${kinds.join(" · ")})</span></td>`;
}

/** A count cell, dimmed when zero. */
const countCell = (n) => `<td class="num${n > 0 ? "" : " dim"}">${escapeHtml(n)}</td>`;

/**
 * The reliability section's changing part: a summary line and one row per tool from the relay's
 * call history. The heading and the Session / Last 7 days switch are static in index.html, so a
 * poll never rebuilds them. `windowId` is the window shown; the page keeps it.
 * @param {{ reliability?: { session: any[], week: any[], weekSince?: number, jobs?: Record<string, number>, historyError?: string } }} status
 * @param {"session" | "week"} windowId
 */
export function renderReliability(status, windowId = "session") {
  const shown = windowId === "week" ? "week" : "session";
  const r = status.reliability ?? { session: [], week: [] };
  const tools = [...(r[shown] ?? [])].sort(
    (a, b) => b.calls - a.calls || String(a.tool).localeCompare(String(b.tool))
  );
  const warning = r.historyError
    ? `<p class="history-warning">Calls aren't being saved, so the 7-day view will stay short. ${escapeHtml(r.historyError)}</p>`
    : "";
  const jobs = r.jobs ?? {};
  const jobText = [
    ...["running", "queued", "stalled"].map((state) => `${jobs[state] ?? 0} ${state}`),
    `${jobs.lost ?? 0} lost (last 30 min)`,
  ].join(" · ");
  // A history younger than a week says where it starts, instead of implying seven days.
  const since =
    shown === "week" && typeof r.weekSince === "number"
      ? `Since ${formatDay(r.weekSince)} (history is shorter than 7 days) · `
      : "";
  let body;
  if (tools.length === 0) {
    body = `<p class="summary">Jobs now: ${escapeHtml(jobText)}</p>
<p class="empty">${shown === "week" ? "No calls in the last 7 days." : "No calls yet."} Ask your AI tool to read something from Figma and its timings appear here.</p>`;
  } else {
    const calls = tools.reduce((sum, t) => sum + t.calls, 0);
    const errors = tools.reduce(
      (sum, t) => sum + Object.values(t.errors ?? {}).reduce((a, b) => a + b, 0),
      0
    );
    const duplicates = tools.reduce((sum, t) => sum + t.duplicates, 0);
    const rate =
      errors === 0 || calls === 0
        ? "0"
        : errors / calls < 0.01
          ? "<1"
          : String(Math.round((errors / calls) * 100));
    const rows = tools.map(
      (t) =>
        `<tr><td><code>${escapeHtml(t.tool)}</code></td><td class="num">${escapeHtml(t.calls)}</td>${errorsCell(t.errors)}<td class="num">${formatDuration(t.medianMs)}</td><td class="num">${formatDuration(t.slowestMs)}</td>${countCell(t.answeredRunning)}${countCell(t.duplicates)}${countCell(t.cancelled)}${countCell(t.lost ?? 0)}</tr>`
    );
    body = `<p class="summary">${since}${count(calls, "call")} · ${rate}% errors · ${count(duplicates, "duplicate")} prevented · Jobs now: ${escapeHtml(jobText)}</p>
<div class="table-scroll"><table class="reliability"><thead><tr><th>Tool</th><th class="num">Calls</th><th class="num">Errors</th><th class="num">Median</th><th class="num">Slowest</th><th class="num" title="Calls answered &quot;running&quot; at the wait limit">Answered running</th><th class="num" title="Repeats answered from the first job">Duplicates prevented</th><th class="num">Cancelled</th><th class="num" title="Jobs whose plugin went away with the outcome unknown">Lost</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
  }
  return `${warning}${body}`;
}
