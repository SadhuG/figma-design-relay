// The dashboard's rendering: a /api/status snapshot in, HTML strings out. File names, tool names
// and error text are user-controlled: everything from Figma or a plugin goes through escapeHtml.

const EDITORS = { figma: "Design", figjam: "FigJam", slides: "Slides", dev: "Dev Mode" };
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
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
const ERROR_KINDS = {
  timeout: "timeout",
  "not-connected": "not connected",
  plugin: "plugin",
  validation: "validation",
};

export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);

/** Look a name up in a table without picking up Object.prototype. */
const named = (table, key, other = key) => (Object.hasOwn(table, key) ? table[key] : other);

export const editorLabel = (editorType) => named(EDITORS, String(editorType), "Unknown editor");

export function formatDuration(ms) {
  const whole = Math.round(ms);
  return whole < 1000 ? `${whole} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** Local wall-clock time, HH:MM:SS. */
export function formatClock(epochMs) {
  const d = new Date(epochMs);
  const parts = [d.getHours(), d.getMinutes(), d.getSeconds()];
  return parts.map((n) => String(n).padStart(2, "0")).join(":");
}

/** Elapsed time against the leader's clock; a future time reads "just now". */
export function relativeTime(thenMs, nowMs) {
  const seconds = Math.round((nowMs - thenMs) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

const empty = (html) => `<p class="empty">${html}</p>`;

/** A table from ready-made header cells and rows. */
const table = (head, rows, attributes = "") =>
  `<table${attributes}><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table>`;

const headers = (...names) => names.map((name) => `<th>${name}</th>`).join("");

export const renderHeader = (status) => `<h1>Figma Design Relay</h1>
<p class="meta">v${escapeHtml(status.version)} · port ${escapeHtml(status.port)} · leader process ${escapeHtml(status.pid)}, running since ${formatClock(status.startedAt)}</p>`;

/** How far a job is, from whichever of its counters it reports. */
function amount({ percent, done, total } = {}) {
  if (typeof percent === "number") return ` ${Math.round(percent)}%`;
  if (typeof done !== "number") return "";
  if (typeof total !== "number" || total <= 0) return ` ${done} done`;
  return ` ${Math.min(100, Math.floor((done / total) * 100))}%`;
}

/** The running job with its progress and agent, then the queue length; a dash when idle. */
export function renderJobs({ running, queued } = {}) {
  const parts = [];
  if (running) parts.push(named(JOB_NAMES, running.tool) + amount(running.progress));
  if (running?.agent) parts.push(named(AGENT_NAMES, running.agent));
  if (queued > 0) parts.push(`${queued} waiting`);
  const line = parts.map(escapeHtml).join(" · ");
  return `<p class="jobs ${line ? "running" : "idle"}" title="Jobs">${line || "—"}</p>`;
}

/** A card per connected file, or how to connect one. */
export function renderFiles({ files, port, now }) {
  if (files.length === 0) {
    return empty(
      `No Figma files connected. In Figma, open a file and run <strong>Plugins → Development → Figma Design Relay</strong>. The plugin must dial port ${escapeHtml(port)}.`
    );
  }
  const cards = files.map(
    ({ editorType, fileName, fileKey, connectedAt, lastCallAt, jobs }) => `<li class="card">
<span class="badge badge-${escapeHtml(editorType ?? "unknown")}">${escapeHtml(editorLabel(editorType))}</span>
<h3>${escapeHtml(fileName)}</h3>
<p>Connected ${relativeTime(connectedAt, now)} · ${lastCallAt === undefined ? "no calls yet" : `last call ${relativeTime(lastCallAt, now)}`}</p>
${renderJobs(jobs)}
<code title="The key the relay addresses this file by">${escapeHtml(fileKey)}</code>
</li>`
  );
  return `<ul class="cards">${cards.join("")}</ul>`;
}

export function renderFollowers({ followers, now }) {
  if (followers.length === 0) {
    return empty(
      "No other relay processes. Each AI tool session starts one; the extras join this one as followers and send their calls through it."
    );
  }
  const rows = followers.map(
    ({ instance, lastSeen, calls }) =>
      `<tr><td>${escapeHtml(instance)}</td><td>${relativeTime(lastSeen, now)}</td><td>${escapeHtml(calls)}</td></tr>`
  );
  return table(headers("Process", "Last seen", "Tool calls"), rows);
}

/** The settled calls, newest first; a call answered before its work ended is neither OK nor failed. */
export function renderActivity({ activity }, { errorsOnly = false } = {}) {
  const calls = activity.filter((call) => !errorsOnly || !call.ok);
  if (calls.length === 0) {
    return empty(
      errorsOnly
        ? "No failed calls among the last 200."
        : "No tool calls yet. Ask your AI tool to read something from Figma and it appears here."
    );
  }
  const rows = calls.map(({ running, ok, error, origin, ...call }) => {
    const [kind, result] = running
      ? ["running", "Answered running"]
      : ok
        ? ["ok", "OK"]
        : ["failed", error ?? "Failed"];
    const via =
      origin.kind === "follower" ? `Follower ${origin.instance ?? "unknown"}` : "This relay";
    return `<tr class="${kind}"><td>${formatClock(call.startedAt)}</td><td><code>${escapeHtml(call.tool)}</code></td><td>${escapeHtml(call.fileName ?? "—")}</td><td>${escapeHtml(via)}</td><td>${formatDuration(call.durationMs)}</td><td>${escapeHtml(result)}</td></tr>`;
  });
  return table(headers("Time", "Tool", "File", "Via", "Took", "Result"), rows);
}

/** `n word` with an s on the word unless n is 1. */
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const total = (numbers) => numbers.reduce((sum, n) => sum + n, 0);

/** The total, then each non-zero kind beside it. */
function errorsCell(errors) {
  const kinds = Object.entries(ERROR_KINDS).filter(([kind]) => errors?.[kind] > 0);
  if (kinds.length === 0) return `<td class="num dim">0</td>`;
  const each = kinds.map(([kind, label]) => `${escapeHtml(errors[kind])} ${label}`).join(" · ");
  const all = total(kinds.map(([kind]) => errors[kind]));
  return `<td class="num fail">${escapeHtml(all)} <span class="kinds">(${each})</span></td>`;
}

/** A count, dimmed when zero. */
const countCell = (n = 0) => `<td class="num${n > 0 ? "" : " dim"}">${escapeHtml(n)}</td>`;

const RELIABILITY_HEAD = `<th>Tool</th><th class="num">Calls</th><th class="num">Errors</th><th class="num">Median</th><th class="num">Slowest</th><th class="num" title="Calls answered &quot;running&quot; at the wait limit">Answered running</th><th class="num" title="Repeats answered from the first job">Duplicates prevented</th><th class="num">Cancelled</th><th class="num" title="Jobs whose plugin went away with the outcome unknown">Lost</th>`;

/** The reliability section's changing part: its heading and window switch are in index.html. */
export function renderReliability({ reliability = {} }, windowId = "session") {
  const week = windowId === "week";
  const { jobs = {}, weekSince, historyError } = reliability;
  const tools = [...(reliability[week ? "week" : "session"] ?? [])].sort(
    (a, b) => b.calls - a.calls || String(a.tool).localeCompare(String(b.tool))
  );
  const states = ["running", "queued", "stalled"].map((state) => `${jobs[state] ?? 0} ${state}`);
  const jobsNow = escapeHtml(
    `Jobs now: ${states.join(" · ")} · ${jobs.lost ?? 0} lost (last 30 min)`
  );
  const warning = historyError
    ? `<p class="history-warning">Calls aren't being saved, so the 7-day view will stay short. ${escapeHtml(historyError)}</p>`
    : "";
  if (tools.length === 0) {
    const none = week ? "No calls in the last 7 days." : "No calls yet.";
    return `${warning}<p class="summary">${jobsNow}</p>
${empty(`${none} Ask your AI tool to read something from Figma and its timings appear here.`)}`;
  }
  const calls = total(tools.map((tool) => tool.calls));
  const errors = total(tools.flatMap((tool) => Object.values(tool.errors ?? {})));
  const percent = calls === 0 ? 0 : (errors / calls) * 100;
  const rate = percent > 0 && percent < 1 ? "<1" : Math.round(percent);
  const duplicates = count(total(tools.map((tool) => tool.duplicates)), "duplicate");
  const day = new Date(weekSince).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  // A history younger than a week says where it starts, instead of implying seven days.
  const since =
    week && typeof weekSince === "number" ? `Since ${day} (history is shorter than 7 days) · ` : "";
  const rows = tools.map(
    (t) =>
      `<tr><td><code>${escapeHtml(t.tool)}</code></td><td class="num">${escapeHtml(t.calls)}</td>${errorsCell(t.errors)}<td class="num">${formatDuration(t.medianMs)}</td><td class="num">${formatDuration(t.slowestMs)}</td>${countCell(t.answeredRunning)}${countCell(t.duplicates)}${countCell(t.cancelled)}${countCell(t.lost)}</tr>`
  );
  return `${warning}<p class="summary">${since}${count(calls, "call")} · ${rate}% errors · ${duplicates} prevented · ${jobsNow}</p>
<div class="table-scroll">${table(RELIABILITY_HEAD, rows, ' class="reliability"')}</div>`;
}
