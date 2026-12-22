// Pure helpers for jobs-live.mjs: argument parsing, statistics, result formatting, the manual
// checklist and the script sources the suite sends to Figma. Nothing here touches Figma, the
// network or the filesystem, so `bun test` covers it (jobs-live-lib.test.ts).

/** What every run's layers start with. Another run's layers are never this run's to delete. */
export const SUITE_PREFIX = "JOBS-LIVE-";

/** Every layer this run makes is named with this prefix (its own id in it), so cleanup finds it. */
export const PREFIX = `${SUITE_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}-`;

export const USAGE = `usage: bun server/.smoke/jobs-live.mjs --port <p> [options]

  --port <p>        the relay's port (the Dev slot's port; defaults to the harness port)
  --follower        join a leader that is already running (hold-leader.mjs or an MCP client's
                    relay) and refuse to start if nothing holds the port
  --baseline <p>    the stable relay's port, for the quick-call overhead comparison
  --baseline-file <key>  the fileKey on the baseline relay that guard-overhead may write to
  --file <key>      the fileKey to use when several files are connected
  --only <a,b,...>  run only these scenarios
  --slow            also run the slow scenarios (stalled, hung-release, guard-overhead)
  --wait-ms <n>     the relay's wait limit, 10000-170000. Leader mode sets
                    FIGMA_DESIGN_RELAY_WAIT_MS to this (default 20000); a follower cannot change
                    its leader's limit, so pass what that leader uses (default 170000)
  --manual <names>  prompt for the named manual steps (or "all"), then check the outcome
  --list            print the scenario and manual names and exit`;

/**
 * Parses argv (without node and the script). Throws an Error whose message is the problem.
 * @returns the options; `only` and `manual` are arrays of names.
 */
export function parseArgs(argv, defaults = {}) {
  const out = {
    port: defaults.port,
    follower: false,
    baseline: undefined,
    baselineFile: undefined,
    file: undefined,
    only: [],
    slow: false,
    waitMs: undefined,
    manual: [],
    list: false,
    help: false,
  };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const port = (v, flag) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(`${flag} must be a port number, got ${JSON.stringify(v)}`);
    }
    return String(n);
  };
  const names = (v) =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--port":
        out.port = port(value(i, flag), flag);
        i++;
        break;
      case "--baseline":
        out.baseline = port(value(i, flag), flag);
        i++;
        break;
      case "--baseline-file":
        out.baselineFile = value(i, flag);
        i++;
        break;
      case "--file":
        out.file = value(i, flag);
        i++;
        break;
      case "--only":
        out.only = names(value(i, flag));
        i++;
        break;
      case "--manual":
        out.manual = names(value(i, flag));
        i++;
        break;
      case "--wait-ms": {
        const n = Number(value(i, flag));
        if (!Number.isInteger(n) || n < 10_000 || n > 170_000) {
          throw new Error("--wait-ms must be a whole number from 10000 to 170000");
        }
        out.waitMs = n;
        i++;
        break;
      }
      case "--follower":
        out.follower = true;
        break;
      case "--slow":
        out.slow = true;
        break;
      case "--list":
        out.list = true;
        break;
      case "--help":
      case "-h":
        out.help = true;
        break;
      default:
        throw new Error(`unknown argument ${JSON.stringify(flag)}`);
    }
  }
  if (!out.help && !out.list && out.port === undefined) throw new Error("--port is required");
  if (out.baseline !== undefined && out.baseline === out.port) {
    throw new Error("--baseline must be a different port from --port");
  }
  return out;
}

/** Median of a list of numbers (mean of the middle two for an even count). NaN when empty. */
export function median(values) {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The average events per second between the first and last of `times` (ms, any order). */
export function ratePerSecond(times) {
  if (times.length < 2) return 0;
  const span = Math.max(...times) - Math.min(...times);
  return span > 0 ? ((times.length - 1) * 1000) / span : Infinity;
}

/**
 * True when no interval starts before the previous one (by start time) ended: the runs did not
 * interleave. Each interval is { start, end } in the same clock.
 */
export function runsInOrder(intervals) {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) return false;
  }
  return true;
}

/**
 * True when, in `names`, every name with prefix `first` comes before every name with prefix
 * `second` (the layers of one script all precede the other's).
 */
export function namesInOrder(names, first, second) {
  const lastFirst = names.map((n) => n.startsWith(first)).lastIndexOf(true);
  const firstSecond = names.findIndex((n) => n.startsWith(second));
  return lastFirst === -1 || firstSecond === -1 || lastFirst < firstSecond;
}

/** Whether the guarded build is within `limitMs` of the baseline's median. */
export function overheadVerdict(medianMs, baselineMs, limitMs = 10) {
  if (!Number.isFinite(medianMs) || !Number.isFinite(baselineMs)) return { ok: false, delta: NaN };
  const delta = medianMs - baselineMs;
  return { ok: delta <= limitMs, delta };
}

/** One result line: `PASS|FAIL|SKIP <name> <details>`, on a single line, at most 600 chars. */
export function formatLine(status, name, details = "") {
  if (!["PASS", "FAIL", "SKIP"].includes(status)) throw new Error(`bad status ${status}`);
  const flat = String(details).replace(/\s+/g, " ").trim();
  const cut = flat.length > 600 ? `${flat.slice(0, 597)}...` : flat;
  return cut ? `${status} ${name} ${cut}` : `${status} ${name}`;
}

/** The text blocks of an MCP tool result, parsed: { isError, text, json, blocks }. */
export function normalizeResult(result) {
  const blocks = result?.content ?? [];
  const texts = blocks.filter((b) => b.type === "text").map((b) => b.text);
  const text = texts.join("\n");
  let json;
  try {
    json = JSON.parse(texts[0] ?? "");
  } catch {
    json = undefined;
  }
  return {
    isError: result?.isError === true,
    text,
    json,
    images: blocks.filter((b) => b.type === "image").length,
    imageBytes: blocks
      .filter((b) => b.type === "image")
      .map((b) => Math.floor((String(b.data ?? "").length * 3) / 4)),
  };
}

/**
 * A run_script answer, resolved: a `running` or `queued` answer (the wait limit passed, while it
 * ran or while it waited behind another call) is followed through
 * `finalFn(jobId)` (get_job until the job ends) and replaced by the job's own outcome, so
 * `json.value` is there to read. Any other answer is returned as it is.
 */
export async function resolveRunning(res, finalFn) {
  if (!isUnfinished(res)) return res;
  const job = await finalFn(res.json.jobId);
  return {
    ...res,
    isError: job.state !== "done",
    text: job.error ?? "",
    json: job.data,
    changes: job.data?.changes ?? job.changes,
    state: job.state,
    job,
    resolved: true,
  };
}

/** Whether an answer names a job that is still running, or still waiting its turn. */
export function isUnfinished(res) {
  return (
    !res.isError &&
    (res.json?.state === "running" || res.json?.state === "queued") &&
    typeof res.json.jobId === "string"
  );
}

/**
 * Whether a sweep left the file clean: `leftover` is how many JOBS-LIVE layers remain, or -1
 * when the sweep couldn't read the file. Anything but 0 is a failure: scenarios on a dirty or
 * unknown fixture can't be trusted.
 */
export function cleanupVerdict(leftover) {
  if (leftover === 0) return { ok: true };
  if (leftover < 0) {
    return {
      ok: false,
      reason: "the file could not be checked for JOBS-LIVE layers (the cleanup script failed)",
    };
  }
  return { ok: false, reason: `${leftover} JOBS-LIVE layers could not be removed` };
}

/** Whether `state` is one a job never leaves. */
export function isFinished(state) {
  return ["done", "failed", "cancelled", "lost", "expired"].includes(state);
}

/**
 * Watches one file's key across polls: `see(poll)` answers whether that poll is evidence the
 * file dropped (its key missing from a list_files that worked, or its connection time
 * changing). A poll whose list_files failed (`keys` undefined) is unknown: never a drop.
 */
function dropWatcher(key) {
  let since;
  return (poll) => {
    if (!Array.isArray(poll.keys)) return false;
    if (!poll.keys.includes(key)) return true;
    if (poll.connectedAt === undefined) return false;
    const changed = since !== undefined && poll.connectedAt !== since;
    since = poll.connectedAt;
    return changed;
  };
}

/**
 * Did the selected file reconnect under its own key? `polls` are list_files (and status-page)
 * readings, oldest first: `{ keys, connectedAt }`, where `keys` is undefined when list_files
 * failed and `connectedAt` is the selected key's connection time when known. The file must be
 * seen dropping, then listed again. Another file staying connected proves nothing.
 */
export function reconnectVerdict(key, polls) {
  const dropped = dropWatcher(key);
  const drop = polls.findIndex((poll) => dropped(poll));
  if (drop < 0) {
    const failed = polls.filter((poll) => !Array.isArray(poll.keys)).length;
    return {
      ok: false,
      reason: `never saw ${key} disconnect: it stayed connected the whole time${failed ? ` (${failed} poll failed and counts as unknown)` : ""} (drop it, or pick the file with --file)`,
    };
  }
  if (!polls.slice(drop).some(({ keys }) => Array.isArray(keys) && keys.includes(key))) {
    const now = polls.findLast((poll) => Array.isArray(poll.keys))?.keys ?? [];
    return {
      ok: false,
      reason: `${key} disconnected but never came back under the same key; connected now: ${now.join(",") || "none"}`,
    };
  }
  return { ok: true };
}

/**
 * The socket-drop probe's verdict from its time-ordered `events`, each stamped `at` (when the
 * harness got it): `{ kind: "state", state }` from get_job, and `{ kind: "poll", keys,
 * connectedAt }` for the job's file `key`. Evidence of a drop must come before the job
 * finished, at `finishedAt` by the relay's own clock: a `lost` reading, a new connection the
 * relay timed before the finish (however late the poll showing it came), or the file missing
 * from a poll answered before it. Without `finishedAt` only `lost` counts.
 * `lost` is recoverable (the job re-attaches), so the job must end `done`; one still running or
 * `lost` when the log stops timed out. A state event carries `progressAt`, when the relay last
 * heard the script report: one after the file was seen back proves the re-attached job is heard
 * (the last report before the drop can first show up after it, so its time decides). A poll
 * that shows the new connection gives the relay's own time for it, earlier than the poll's. A
 * `lost` event carries `lostAt`, the relay's time of the loss: connections before it don't count.
 */
export function dropVerdict(key, events, finishedAt) {
  const dropped = dropWatcher(key);
  const states = [];
  let sawDrop = false;
  let backAt;
  let connectedAt;
  let reconnectedAt;
  let lostAt = -Infinity;
  let awayAt = -Infinity;
  let lastProgressAt = -Infinity;
  let ended = false;
  for (const event of events) {
    if (event.kind === "poll") {
      // Always fed through, so a connection time is compared with the one before it.
      const isDrop = dropped(event);
      const listed = Array.isArray(event.keys) && event.keys.includes(key);
      // Listed, it is a drop by its new connection time: the relay's word on when it was back.
      const provenAt = listed ? event.connectedAt : event.at;
      if (isDrop && finishedAt !== undefined && provenAt < finishedAt) {
        sawDrop = true;
        // Away again: any reconnect seen before is over, and progress must follow the next one.
        if (!listed) {
          backAt = undefined;
          reconnectedAt = undefined;
        }
      }
      if (listed) {
        if (sawDrop && event.connectedAt === undefined) backAt ??= event.at;
        else if (sawDrop && event.connectedAt >= lostAt) {
          // The last connection the relay made before the finish is the one progress must
          // follow, also when a `lost` read during the outage arrived after it was seen.
          const inTime = finishedAt === undefined || event.connectedAt < finishedAt;
          if (event.connectedAt !== connectedAt && inTime) reconnectedAt = event.connectedAt;
          backAt = reconnectedAt ?? backAt ?? event.at;
        }
        connectedAt = event.connectedAt ?? connectedAt;
      } else if (Array.isArray(event.keys)) awayAt = event.at;
      continue;
    }
    // A poll can land after the end and still time a reconnect before it; a state can't.
    if (ended) continue;
    if (states.at(-1) !== event.state) states.push(event.state);
    if (event.state === "lost") {
      sawDrop = true;
      backAt = undefined;
      // A connection made before this loss is the one that dropped, however late a poll shows it;
      // one made after it is the reconnect, however late this reading came.
      if (event.lostAt !== undefined) {
        lostAt = event.lostAt;
        if (reconnectedAt < lostAt) reconnectedAt = undefined;
        // The first poll to succeed can already show the reconnect, unproven until this loss time.
        const inTime = finishedAt === undefined || connectedAt < finishedAt;
        if (connectedAt >= lostAt && connectedAt > awayAt && inTime) reconnectedAt ??= connectedAt;
        backAt = reconnectedAt;
      }
    } else if (states.at(-2) === "lost") backAt ??= event.at;
    if (event.progressAt > lastProgressAt) lastProgressAt = event.progressAt;
    ended = isFinished(event.state) && event.state !== "lost";
  }
  const seen = `states seen: ${states.join(" → ")}`;
  const last = states.at(-1);
  if (last !== undefined && (!isFinished(last) || last === "lost")) {
    return { ok: false, reason: `timed out with the job still ${last} (${seen})` };
  }
  if (last !== "done") {
    return { ok: false, reason: `the job ended ${last ?? "unknown"} (${seen})` };
  }
  if (!sawDrop) {
    return {
      ok: false,
      reason: `no drop was observed before the job finished: the file stayed connected and the job never read lost (${seen})`,
    };
  }
  if (backAt === undefined || lastProgressAt <= backAt) {
    return { ok: false, reason: `no progress was heard after the reconnect (${seen})` };
  }
  return { ok: true, states };
}

/** The ids of scenarios to run, given the registry names and the flags; unknown names throw. */
export function selectScenarios(all, { only, slow }) {
  const known = new Set(all.map((s) => s.name));
  for (const name of only) {
    if (!known.has(name)) throw new Error(`unknown scenario ${JSON.stringify(name)}`);
  }
  if (only.length > 0) return all.filter((s) => only.includes(s.name));
  return all.filter((s) => slow || !s.slow);
}

// ---------------------------------------------------------------------------------------------
// Script sources. Each starts with a `// JL:<tag>` line: run_script's job preview is the first 120
// characters of the code, so the suite can tell its jobs apart in get_job's list.

const tagLine = (tag) => `// JL:${tag}\n`;
const SLEEP = "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n";

/** Awaits a Figma call every 100 ms for `ms`; cancellable. Returns { loops }. */
export function sleepScript(tag, ms) {
  return (
    tagLine(tag) +
    SLEEP +
    `const end = Date.now() + ${ms};
let loops = 0;
while (Date.now() < end) {
  await figma.getNodeByIdAsync("0:0");
  await sleep(100);
  figma.currentPage.name;
  loops++;
}
return { loops, startedAt: end - ${ms}, endedAt: Date.now() };`
  );
}

/**
 * Creates `count` frames named `<name>-<i>`, awaiting a Figma call and `delayMs` per frame, and
 * returns their ids with the start and end times. `report`: it reports each frame as progress.
 */
export function framesScript(tag, name, count, delayMs, { report = false } = {}) {
  return (
    tagLine(tag) +
    SLEEP +
    `const startedAt = Date.now();
const ids = [];
for (let i = 0; i < ${count}; i++) {
  await figma.getNodeByIdAsync("0:0");
  const f = figma.createFrame();
  f.name = ${JSON.stringify(name)} + "-" + i;
  f.resize(20, 20);
  ids.push(f.id);
  ${report ? `relay.progress(i + 1, ${count});` : ""}
  ${delayMs > 0 ? `await sleep(${delayMs});` : ""}
}
return { ids, startedAt, endedAt: Date.now() };`
  );
}

/** Creates one frame and returns its id. */
export function oneFrameScript(tag, name) {
  return (
    tagLine(tag) +
    `const f = figma.createFrame();
f.name = ${JSON.stringify(name)};
return { id: f.id, name: f.name };`
  );
}

/**
 * Where a script's new layers are: the page's own children, and in Slides also each slide's
 * (Figma moves a new frame from the page into a slide once the script yields).
 */
const TOP_LAYERS = `const tops = [...figma.currentPage.children];
if (figma.editorType === "slides") {
  for (const slide of figma.currentPage.findAll((n) => n.type === "SLIDE")) tops.push(...slide.children);
}
`;

/** Lists, in order, the names of the top layers (see TOP_LAYERS) that start with `prefix`. */
export function listNamesScript(prefix = PREFIX) {
  return `${TOP_LAYERS}return tops
  .filter((n) => n.name.startsWith(${JSON.stringify(prefix)}))
  .map((n) => n.name);`;
}

/** Lists the names of the top layers another run made: reported, never removed. */
export function otherRunsScript() {
  return `${TOP_LAYERS}return tops
  .filter((n) => n.name.startsWith(${JSON.stringify(SUITE_PREFIX)}) && !n.name.startsWith(${JSON.stringify(PREFIX)}))
  .map((n) => n.name);`;
}

/** Removes every top layer (see TOP_LAYERS) of the current page that this run made. */
export function cleanupScript() {
  return `${TOP_LAYERS}let removed = 0;
for (const n of tops) {
  if (n.name.startsWith(${JSON.stringify(PREFIX)})) { n.remove(); removed++; }
}
return { removed };`;
}

/** Reports progress `perSecond` times a second for `ms`, awaiting a Figma call each time. */
export function progressScript(tag, ms, perSecond) {
  return (
    tagLine(tag) +
    SLEEP +
    `const end = Date.now() + ${ms};
let i = 0;
while (Date.now() < end) {
  await figma.getNodeByIdAsync("0:0");
  relay.progress(i++, 1000, "step " + i);
  await sleep(${Math.max(1, Math.floor(1000 / perSecond))});
}
return { reports: i };`
  );
}

/** Reports once, then stays silent (but cancellable) for `ms`. */
export function silentScript(tag, ms) {
  return (
    tagLine(tag) +
    SLEEP +
    `relay.progress(1, 2, "one report, then silence");
const end = Date.now() + ${ms};
while (Date.now() < end) {
  await figma.getNodeByIdAsync("0:0");
  await sleep(500);
}
return { silentFor: ${ms} };`
  );
}

/** Declares its own `figma`, so it runs unguarded; awaits for `ms` and inspects the namespaces. */
export function unguardedScript(tag, ms) {
  return (
    tagLine(tag) +
    SLEEP +
    `const figma = globalThis.figma;
const names = ["viewport", "variables", "ui", "clientStorage", "util", "constants", "teamLibrary"];
const inspect = (ns) => {
  if (ns === undefined || ns === null) return { present: false };
  const proto = Object.getPrototypeOf(ns);
  const own = Object.getOwnPropertyNames(ns);
  let functions = 0, accessors = 0;
  for (const k of own) {
    const d = Object.getOwnPropertyDescriptor(ns, k);
    if (!d) continue;
    if (d.get || d.set) accessors++;
    else if (typeof d.value === "function") functions++;
  }
  return {
    present: true,
    proto: proto === null ? "null" : proto === Object.prototype ? "Object.prototype" : "other",
    ownKeys: own.length, functions, accessors,
  };
};
const report = {};
for (const n of names) { try { report[n] = inspect(figma[n]); } catch (e) { report[n] = { error: String(e.message || e) }; } }
const end = Date.now() + ${ms};
while (Date.now() < end) { await figma.getNodeByIdAsync("0:0"); await sleep(100); }
return { report, editorType: figma.editorType };`
  );
}

/** The same inspection, in a guarded script (no own `figma`). */
export function guardedInspectScript() {
  return `const names = ["viewport", "variables", "ui", "clientStorage", "util", "constants", "teamLibrary"];
const report = {};
for (const n of names) {
  try {
    const ns = figma[n];
    if (ns === undefined || ns === null) { report[n] = { present: false }; continue; }
    const proto = Object.getPrototypeOf(ns);
    report[n] = {
      present: true,
      proto: proto === null ? "null" : proto === Object.prototype ? "Object.prototype" : "other",
      ownKeys: Object.getOwnPropertyNames(ns).length,
    };
  } catch (e) { report[n] = { error: String(e.message || e) }; }
}
return { report, editorType: figma.editorType };`;
}

/** Guard checks that need no cancel: key listing, mixed identity, viewport round trip. */
export function guardBasicsScript() {
  return `const keys = Object.keys(figma);
const ownNames = Object.getOwnPropertyNames(figma).sort();
const mixedSame = figma.mixed === figma.mixed;
const c = figma.viewport.center;
figma.viewport.center = { x: c.x, y: c.y };
const c2 = figma.viewport.center;
const plain = Object.getPrototypeOf(c) === Object.prototype;
return {
  keyCount: keys.length,
  ownNames,
  hasViewport: keys.includes("viewport"),
  hasCurrentPage: keys.includes("currentPage"),
  mixedType: typeof figma.mixed,
  mixedSame,
  center: c, centerAfter: c2, centerIsPlain: plain,
  boundsKeys: Object.keys(figma.viewport.bounds).sort(),
};`;
}

/** The real figma object's keys and own property names, from an unguarded script. */
export function realFigmaScript(tag) {
  return (
    tagLine(tag) +
    `const figma = globalThis.figma;
return { keyCount: Object.keys(figma).length, ownNames: Object.getOwnPropertyNames(figma).sort() };`
  );
}

/** Holds a namespace across a cancel, then reports what the held objects do. */
export function heldNamespaceScript(tag, ms) {
  return (
    tagLine(tag) +
    SLEEP +
    `const vars = figma.variables;
const vp = figma.viewport;
const end = Date.now() + ${ms};
while (!relay.cancelled() && Date.now() < end) await sleep(50);
const out = { cancelledSeen: relay.cancelled() };
try { await vars.getLocalVariableCollectionsAsync(); out.varsThrew = false; }
catch (e) { out.varsThrew = true; out.varsMessage = String(e.message || e); }
try { void vp.zoom; out.vpThrew = false; }
catch (e) { out.vpThrew = true; out.vpMessage = String(e.message || e); }
return out;`
  );
}

/**
 * A loop whose step is `await <pause>; figma.currentPage.name;`, so the guard has a figma access
 * to throw from. Stops itself at the hard limit. Reports its count through relay.progress.
 */
export function awaitKindScript(tag, kind, hardMs) {
  const pause = {
    "promise-resolve": "await Promise.resolve();",
    "get-node": 'await figma.getNodeByIdAsync("0:0");',
    "set-timeout-0": "await new Promise((r) => setTimeout(r, 0));",
    "set-timeout-20": "await new Promise((r) => setTimeout(r, 20));",
  }[kind];
  if (!pause) throw new Error(`unknown await kind ${kind}`);
  return (
    tagLine(tag) +
    `const startedAt = Date.now();
let iterations = 0;
while (Date.now() - startedAt < ${hardMs}) { ${pause} figma.currentPage.name; iterations++; if (iterations % 50 === 0) relay.progress(iterations); }
return { iterations, ranToLimit: true };`
  );
}

/** A loop that only awaits a Figma call: no pause and no property read. */
export function bareAwaitScript(tag, hardMs) {
  return (
    tagLine(tag) +
    `const startedAt = Date.now();
let iterations = 0;
while (Date.now() - startedAt < ${hardMs}) { await figma.getNodeByIdAsync("0:0"); iterations++; }
return { iterations, ranToLimit: true };`
  );
}

/** A loop with no await. `report` also calls relay.progress each 100 ms. */
export function syncLoopScript(tag, ms, report) {
  return (
    tagLine(tag) +
    `const end = Date.now() + ${ms};
let next = 0, reports = 0;
while (Date.now() < end) {
  ${report ? "if (Date.now() >= next) { relay.progress(reports++, 100, 'sync'); next = Date.now() + 100; }" : ""}
}
return { reports, endedAt: Date.now() };`
  );
}

/** A promise that never settles and never calls figma: the guard cannot stop it. */
export function hungScript(tag) {
  return tagLine(tag) + "await new Promise(() => {});\nreturn 1;";
}

/** Redeclares `name` ("relay" or "figma") in each declared form and reports the result. */
export function redeclareScript(form) {
  const source = {
    "const-relay": "const relay = 42;\nreturn { relay };",
    "function-relay": "function relay() { return 7; }\nreturn { relay: relay() };",
    "const-figma": "const figma = globalThis.figma;\nreturn { editor: figma.editorType };",
  }[form];
  if (!source) throw new Error(`unknown redeclaration ${form}`);
  return source;
}

/**
 * Times `n` createFrame calls and `m` figma.mixed reads inside one script. The frames live in one
 * parent named with this run's prefix and `overhead`, which is removed at the end (and by cleanup if the script dies).
 */
export function overheadScript(frames, reads) {
  return `const parent = figma.createFrame();
parent.name = ${JSON.stringify(PREFIX + "overhead")};
const t0 = Date.now();
for (let i = 0; i < ${frames}; i++) parent.appendChild(figma.createFrame());
const t1 = Date.now();
let x;
for (let i = 0; i < ${reads}; i++) x = figma.mixed;
const t2 = Date.now();
parent.remove();
return { createMs: t1 - t0, mixedMs: t2 - t1 };`;
}

/** Figma APIs through the guard, each in its own try so one failure does not hide the rest. */
export function guardApisScript() {
  return `const out = {};
const editor = figma.editorType;
out.editor = editor;
const step = async (name, fn) => {
  try { out[name] = { ok: true, value: await fn() }; }
  catch (e) { out[name] = { ok: false, error: String(e.message || e) }; }
};
await step("ui.postMessage", () => { figma.ui.postMessage({ jobsLive: true }); return "sent"; });
await step("on/off removes", async () => {
  let calls = 0;
  const h = () => { calls++; };
  const holder = figma.createFrame();
  holder.name = ${JSON.stringify(PREFIX)} + "guard-apis-holder";
  figma.on("selectionchange", h);
  figma.currentPage.selection = [holder];
  await new Promise((r) => setTimeout(r, 400));
  const before = calls;
  figma.off("selectionchange", h);
  figma.currentPage.selection = [];
  await new Promise((r) => setTimeout(r, 400));
  return { before, after: calls, removed: before >= 1 && calls === before };
});
await step("viewport round trip", () => {
  const c = figma.viewport.center;
  figma.viewport.center = { x: c.x, y: c.y };
  return Object.keys(figma.viewport.center).sort().join(",");
});
await step("viewport.bounds", () => figma.viewport.bounds);
await step("scrollAndZoomIntoView", () => { figma.viewport.scrollAndZoomIntoView(figma.currentPage.children.slice(0, 1)); return "ok"; });
await step("Object.keys(figma)", () => Object.keys(figma).length);
if (editor === "figma" || editor === "dev") {
  await step("loadFontAsync(node.fontName)", async () => {
    await figma.loadFontAsync({ family: "Inter", style: "Regular" });
    const t = figma.createText();
    t.name = ${JSON.stringify(PREFIX)} + "guard-apis-text";
    t.characters = "x";
    await figma.loadFontAsync(t.fontName);
    return "ok";
  });
  await step("setCurrentPageAsync", async () => {
    const page = figma.currentPage;
    await figma.setCurrentPageAsync(page);
    return page.name;
  });
}
if (editor === "figjam") {
  await step("figma.constants colour on a sticky", () => {
    const s = figma.createSticky();
    s.name = ${JSON.stringify(PREFIX)} + "guard-apis-sticky";
    // Palettes by name (figJamBase, figJamBaseLight), each a map of hex strings.
    const palettes = figma.constants && figma.constants.colors;
    const palette = palettes && (palettes.figJamBaseLight || palettes.figJamBase);
    const hex = palette && Object.values(palette)[0];
    if (typeof hex !== "string") throw new Error("figma.constants.colors has no FigJam palette");
    s.fills = [figma.util.solidPaint(hex)];
    return hex;
  });
}
return out;`;
}

// ---------------------------------------------------------------------------------------------
// Manual checklist. Each entry: name, steps (what to do and what to record), and, for the ones
// `--manual <name>` can drive, a `prompt` (the step the person does at the Enter prompt).

/** @type {{name: string, steps: string, driven?: boolean}[]} */
export const MANUAL = [
  {
    name: "plugin-close-lost",
    driven: true,
    steps:
      "Start a 60 s run_script (the suite does), close the plugin panel in Figma when asked, and press Enter. The suite polls get_job and expects `lost` within 5 s. Record the seconds, and whether a close frame or the heartbeat ended it.",
  },
  {
    name: "reconnect-keeps-file-key",
    driven: true,
    steps:
      "Note list_files, close the plugin and run it again from the Development menu (or drop the socket). The suite then lists files and expects the same fileKey.",
  },
  {
    name: "dev-rebuild-lost",
    driven: true,
    steps:
      "Start a 60 s script, run `bun run build` in plugin/ (hot reload) and press Enter. Expect `lost` within 5 s; record whether the close frame or the heartbeat caused it, when the next hello finalises the job, and what Figma's undo does with the partial edits.",
  },
  {
    name: "socket-drop-reattach",
    driven: true,
    steps:
      "Start a 60 s script, force a panel-only socket drop (kill the relay connection, not the plugin) and press Enter. Expect the job to re-attach and finish `done`; record whether buffered answers flushed, whether a job started during the drop read `running`, and that the chip line returned.",
  },
  {
    name: "hand-edits-during-script",
    driven: true,
    steps:
      "While a 40 s script runs, draw a rectangle by hand and press Enter. The suite expects the change record to list more created ids than the script's own and to say edits by others may be included. Record the undo boundaries.",
  },
  {
    name: "hand-page-switch",
    steps:
      "While a script runs, switch page by hand, and use the panel's `show nodes`. Record what the change record compares (the start page and pages the script made current) and the note text.",
  },
  {
    name: "two-undos",
    steps:
      "Send two run_script calls that each create a few frames, from two agents at once, and let both finish. Press undo twice in Figma: the first removes B's work, the second A's, with no split undo. (The suite cleans up its own layers, so do this by hand.)",
  },
  {
    name: "one-undo-per-script",
    steps:
      "Run a script that creates 5 frames in a loop with awaits, then press Cmd/Ctrl+Z once. All five go. Repeat for a cancelled script (one undo removes what it made).",
  },
  {
    name: "cancel-after-relaunch",
    steps:
      "Cancel in the states the suite cannot reach: a job lost after a plugin relaunch, and a job that re-attached after a socket drop. Record each final state, and that a cancelled job's record still lists its changes in the answer and in get_job.",
  },
  {
    name: "cancel-font-preload",
    steps:
      "run_script with `fonts` listing a font that loads slowly (an uncached one) and cancel at once. The body never runs; record the final state.",
  },
  {
    name: "await-kinds-background",
    steps:
      "Repeat `await-kinds` with the Figma tab in the background, then active again (`--only await-kinds`). Record the cost (iterations, cancel latency) of each await kind in both.",
  },
  {
    name: "background-progress",
    steps:
      "Run `--only progress-rate` with Figma in a background tab. Progress must still arrive, at most 5 a second.",
  },
  {
    name: "guard-apis-editors",
    steps:
      "Run `--only guard-apis,guard-basics,guard-namespaces` once per editor: a design file, FigJam, Slides, and Dev Mode (a paid seat; if unavailable, say so), each with `--file <key>`. Record every `ok: false`.",
  },
  {
    name: "guard-overhead",
    steps:
      "Run `--slow --only guard-overhead --baseline 1994` five times. Record the median of each, and the ratio against the stable build (10,000 createFrame and 100,000 figma.mixed reads).",
  },
  {
    name: "change-record-cost",
    steps:
      "Run a trivial create-one-frame script on a 20k-node page and on a page over 50k nodes (expect the page to be skipped, with a note), on `dynamic-page` with a guarded page switch, with a page deleted mid-job, and in FigJam and Slides. Record the time the note reports for the snapshots.",
  },
  {
    name: "chip-and-dashboard",
    steps:
      "At a 200 px panel width: a long agent name, `+10`, `1234 done`, the collapsed bar, and the dark theme. Then the dashboard's jobs line. This is the user's design check: screenshots into live-check.md.",
  },
  {
    name: "version-mixes",
    steps:
      "A new Dev plugin against the stable 1994 leader: a big get_document, and a script calling relay.progress; neither answer may be broken. The Dev leader sending cancel_job to an older plugin. A 0.13 leader with the new plugin (stderr noise, queue refusals), and a 0.13 plugin with the new leader. A new follower with a 0.13 leader, using get_job and requestKey.",
  },
  {
    name: "codex-timeout",
    steps:
      "In Codex at its default MCP tool timeout, run a 90 s script. Record what the agent sees; then get_job without a jobId finds it, and get_job with the largest waitMs survives the client.",
  },
  {
    name: "claude-code-esc",
    steps:
      "In Claude Code, record the effective MCP_TOOL_TIMEOUT. Press Esc mid-script, then re-send with the same requestKey: the answer is a duplicate.",
  },
  {
    name: "follower-170s",
    steps:
      "With --follower and no --wait-ms, run `--only timeout-running` for a real 170 s wait through a follower, then get_job with waitMs through the follower.",
  },
  {
    name: "blocking-no-awaits",
    steps:
      "A script with no awaits that blocks for over 60 s: does the 30 s heartbeat drop the socket and mark the job `lost` while Figma still finishes? Record it.",
  },
  {
    name: "leader-handover",
    steps:
      "Kill the leader mid-job so another process takes over: get_job reads `lost` with the inspect-first text.",
  },
  {
    name: "search-over-limit",
    steps:
      "search_design_system with allPages over 170 s gives a `still running as job` entry, then a get_job result.",
  },
  {
    name: "request-key-other-tools",
    steps:
      "generate_diagram and import_html_layers sent twice with one requestKey produce one result (these tools name layers themselves, so the suite cannot clean them up: delete them by hand).",
  },
  {
    name: "hashing-cost",
    steps:
      "canonicalParamsHash on a multi-megabyte import_html_layers with a requestKey. Record the leader's time.",
  },
  {
    name: "cancel-through-follower",
    steps:
      "Run the whole suite with --follower: its cancel scenarios then exercise cancel_job through a follower on really running scripts.",
  },
];

/** The numbered checklist printed at the end of a run. */
export function manualChecklist(list = MANUAL) {
  return list.map((m, i) => `${i + 1}. MANUAL ${m.name}: ${m.steps}`);
}
