// Live suite for script jobs (release 3): get_job, cancel_job, requestKey, relay.progress,
// relay.cancelled, the editing queue, change records and the queued / lost / stalled states.
//
// Usage (from the repo root, after `cd server && bun run build`):
//   bun server/.smoke/jobs-live.mjs --port <p> [--follower] [--baseline <port>] [--file <key>]
//                                   [--only <name,...>] [--slow] [--wait-ms <n>] [--manual <names>]
//
// Prints one `PASS|FAIL|SKIP <name> <details>` line per scenario, then a numbered MANUAL checklist
// of what a script cannot do (closing the plugin, hand edits, a Dev rebuild, a forced socket drop,
// two windows, version mixes, how the chip looks). Exits 1 on any FAIL.
//
// THE WAIT LIMIT. The relay stops waiting for a script after 170 s and answers `running`. Testing
// that for real costs 170 s per scenario, so in leader mode this suite starts its relay with
// FIGMA_DESIGN_RELAY_WAIT_MS=20000 (the relay accepts 10000-170000) and sizes its "long" scripts
// from it. A follower cannot change its leader's limit: pass `--wait-ms <what the leader uses>`
// (default 170000, which makes the running scenarios slow; see the `follower-170s` manual step).
//
// LEADER OR FOLLOWER. Like call.mjs, this spawns the built server on the port. With nothing on
// the port it becomes the leader and the plugin attaches to it (the suite waits for a file).
// `--follower` expects a leader already running (hold-leader.mjs or an MCP client's relay) and
// refuses to start without one. Two sessions are used for the "two agents" scenarios; the second
// always joins the first as a follower.
//
// CLEANUP. Every layer a scenario makes is named JOBS-LIVE-<run id>-*; each scenario removes them in a
// `finally`, after cancelling any job it left running, and the run sweeps once more at the end.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { connect as netConnect } from "node:net";
import { createInterface } from "node:readline/promises";
import {
  PREFIX,
  USAGE,
  awaitKindScript,
  bareAwaitScript,
  cleanupScript,
  cleanupVerdict,
  dropVerdict,
  framesScript,
  formatLine,
  guardApisScript,
  guardBasicsScript,
  guardedInspectScript,
  realFigmaScript,
  reconnectVerdict,
  heldNamespaceScript,
  hungScript,
  isFinished,
  isUnfinished,
  listNamesScript,
  otherRunsScript,
  manualChecklist,
  ratePerSecond,
  median,
  namesInOrder,
  normalizeResult,
  oneFrameScript,
  overheadScript,
  overheadVerdict,
  parseArgs,
  progressScript,
  redeclareScript,
  resolveRunning,
  runsInOrder,
  selectScenarios,
  silentScript,
  sleepScript,
  syncLoopScript,
  unguardedScript,
} from "./jobs-live-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const serverEntry = resolve(here, "../dist/index.js");
const BUILT_PANEL = resolve(here, "../../plugin/dist/index.html"); // the build writes it first
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class SkipError extends Error {}
const skip = (why) => {
  throw new SkipError(why);
};
const expect = (cond, message) => {
  if (!cond) throw new Error(message);
};

// ---------------------------------------------------------------------------------------------
// Arguments

let opts;
try {
  let defaultPort;
  try {
    defaultPort = (await import("./port.mjs")).PORT;
  } catch {
    defaultPort = undefined;
  }
  opts = parseArgs(process.argv.slice(2), { port: defaultPort });
} catch (error) {
  console.error(`${error.message}\n\n${USAGE}`);
  process.exit(2);
}
if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}

// ---------------------------------------------------------------------------------------------
// Sessions: one MCP client over stdio, the way an agent would hold one.

class Session {
  constructor(label, port, { file, env = {} } = {}) {
    this.label = label;
    this.port = port;
    this.file = file;
    this.env = env;
  }

  async connect() {
    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: { ...process.env, FIGMA_DESIGN_RELAY_PORT: this.port, ...this.env },
      stderr: "pipe",
    });
    this.stderr = "";
    this.client = new Client(
      { name: `jobs-live-${this.label}`, version: "0.0.0" },
      { capabilities: {} }
    );
    await this.client.connect(this.transport);
    this.transport.stderr?.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000);
    });
    return this;
  }

  /** Calls a tool; never throws for a tool error, only for a transport failure or timeout. */
  async call(tool, args = {}, timeout = 200_000) {
    const started = performance.now();
    const raw = await this.client.callTool(
      {
        name: tool,
        arguments: {
          ...args,
          ...(this.file && tool !== "list_files" ? { fileKey: this.file } : {}),
        },
      },
      undefined,
      { timeout }
    );
    return { ...normalizeResult(raw), ms: performance.now() - started };
  }

  async close() {
    await this.client?.close().catch(() => {});
  }
}

const portHeld = (port) =>
  new Promise((done) => {
    const socket = netConnect({ host: "127.0.0.1", port: Number(port) });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });

const filesOf = (json) =>
  Array.isArray(json) ? json : Array.isArray(json?.files) ? json.files : [];

// ---------------------------------------------------------------------------------------------
// The scenario context: sessions, the wait limit, job tracking and cleanup.

class Context {
  constructor(options, waitMs, main) {
    this.opts = options;
    this.W = waitMs;
    this.main = main;
    this.second = undefined;
    this.base = undefined;
    this.tracked = [];
    this.inflight = [];
    this.counter = 0;
  }

  async other() {
    if (!this.second) {
      this.second = await new Session("agent-b", this.opts.port, {
        file: this.opts.file,
      }).connect();
    }
    return this.second;
  }

  async baseline() {
    if (this.opts.baseline === undefined) return undefined;
    if (!this.base)
      this.base = await new Session("baseline", this.opts.baseline, {
        file: this.opts.baselineFile,
      }).connect();
    return this.base;
  }

  tag(name) {
    this.counter += 1;
    return `${name}-${Date.now().toString(36)}${this.counter}`;
  }

  track(session, jobId) {
    if (!this.tracked.some((t) => t.jobId === jobId)) this.tracked.push({ session, jobId });
  }

  untrack(jobId) {
    this.tracked = this.tracked.filter((t) => t.jobId !== jobId);
  }

  /** Starts a run_script and returns the pending call; it is awaited at cleanup if you forget. */
  start(session, code, extra = {}) {
    const promise = session.call("run_script", { code, ...extra }, this.W + 120_000);
    promise.catch(() => {});
    this.inflight.push(promise);
    return promise;
  }

  /** The job whose script starts with `// JL:<tag>`, once it shows in get_job's list. */
  async find(session, tag, maxMs = 20_000) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      const res = await session.call("get_job", {});
      const jobs = res.json?.jobs ?? [];
      const hit = jobs.find((j) => j.tool === "run_script" && j.preview?.includes(`JL:${tag}`));
      if (hit) {
        this.track(session, hit.jobId);
        return hit;
      }
      await sleep(250);
    }
    throw new Error(`job ${tag} never appeared in get_job's list`);
  }

  async job(session, jobId, waitMs = 0) {
    const res = await session.call("get_job", { jobId, waitMs }, this.W + 60_000);
    if (res.isError || !res.json) throw new Error(`get_job failed: ${res.text}`);
    return res.json;
  }

  /** Waits (in get_job slices) until the job is finished, or throws after `maxMs`. */
  async final(session, jobId, maxMs = 180_000) {
    const deadline = Date.now() + maxMs;
    const slice = Math.max(0, Math.min(10_000, this.W - 6000));
    for (;;) {
      const job = await this.job(session, jobId, slice);
      if (isFinished(job.state)) return job;
      if (Date.now() > deadline)
        throw new Error(`job ${jobId} still ${job.state} after ${maxMs} ms`);
      if (slice === 0) await sleep(500);
    }
  }

  /** Follows a `running` answer through get_job (shared by every scenario that reads a value). */
  settle(session, res) {
    if (isUnfinished(res)) this.track(session, res.json.jobId);
    return resolveRunning(res, (jobId) => this.final(session, jobId));
  }

  /** run_script to its end: follows a `running` or `queued` answer through get_job. */
  async runWait(session, code, extra = {}) {
    const res = await session.call("run_script", { code, ...extra }, this.W + 120_000);
    const out = await this.settle(session, res);
    return {
      isError: out.isError,
      text: out.text,
      json: out.json,
      changes: out.changes ?? out.json?.changes ?? undefined,
      state: out.state ?? (out.isError ? "failed" : "done"),
      ...(out.job ? { job: out.job } : {}),
    };
  }

  async cancel(session, jobId) {
    const res = await session.call("cancel_job", { jobId });
    if (res.isError) throw new Error(`cancel_job failed: ${res.text}`);
    return res.json;
  }

  /** The names of the suite's layers, in page order. */
  async names(session = this.main) {
    const out = await this.runWait(session, listNamesScript());
    expect(!out.isError, `listing layers failed: ${out.text}`);
    return out.json.value;
  }

  async afterEach() {
    // Stop anything a scenario left running, then wait for its calls to settle.
    for (const { session, jobId } of this.tracked) {
      try {
        const job = await this.job(session, jobId);
        if (!isFinished(job.state)) {
          await this.cancel(session, jobId).catch(() => {});
          await this.final(session, jobId, 30_000).catch(() => {});
        }
      } catch {
        // A job the relay lost track of has nothing left to stop.
      }
    }
    this.tracked = [];
    await Promise.race([Promise.allSettled(this.inflight), sleep(30_000)]);
    this.inflight = [];
  }

  /** Removes the suite's layers; returns how many were left over afterwards (should be 0). */
  async sweep() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.runWait(this.main, cleanupScript());
        const left = await this.names();
        if (left.length === 0) return 0;
      } catch {
        await sleep(2000);
      }
    }
    try {
      return (await this.names()).length;
    } catch {
      return -1;
    }
  }

  /** Removes the suite's layers from one session's file (the baseline's, say). */
  /** Whether the port's file is clean of this suite's layers afterwards. */
  async sweepSession(session) {
    try {
      await this.runWait(session, cleanupScript());
      const left = await this.names(session);
      if (left.length > 0)
        console.log(`# ${left.length} JOBS-LIVE layers remain on port ${session.port}`);
      return left.length === 0;
    } catch (error) {
      console.log(`# sweep of port ${session.port} failed: ${error.message}`);
      return false;
    }
  }

  async closeAll() {
    await this.second?.close();
    await this.base?.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Scenarios. Each returns a short details string, or throws (FAIL) or calls skip(why) (SKIP).

const SCENARIOS = [
  {
    name: "timeout-running",
    async run(c) {
      const tag = c.tag("timeout");
      const res = await c.start(c.main, sleepScript(tag, c.W + 10_000));
      expect(!res.isError, `the call errored instead of answering running: ${res.text}`);
      expect(
        res.json?.state === "running",
        `expected state running, got ${res.text.slice(0, 200)}`
      );
      expect(res.json.jobId, "the running answer has no jobId");
      expect(
        res.ms >= c.W - 2000 && res.ms <= c.W + 8000,
        `answered running after ${Math.round(res.ms)} ms; the wait limit is ${c.W} ms`
      );
      c.track(c.main, res.json.jobId);
      expect(/get_job/.test(res.json.message ?? ""), "the running message does not name get_job");
      const now = await c.job(c.main, res.json.jobId);
      expect(["running", "stalled"].includes(now.state), `get_job read ${now.state} while it ran`);
      const done = await c.final(c.main, res.json.jobId, 90_000);
      expect(done.state === "done", `final state ${done.state}: ${done.error ?? ""}`);
      expect(done.data?.value?.loops > 0, "the finished job carries no script result");
      return `running after ${Math.round(res.ms)} ms, then done with the script's result via get_job`;
    },
  },
  {
    name: "request-key-once",
    async run(c) {
      const key = `jl-key-${Date.now()}`;
      const code = oneFrameScript(c.tag("key"), `${PREFIX}key-once`);
      const a = await c.main.call("run_script", { code, requestKey: key }, c.W + 60_000);
      expect(!a.isError, `first call errored: ${a.text}`);
      const b = await c.main.call("run_script", { code, requestKey: key }, c.W + 60_000);
      expect(
        !b.isError && b.json?.duplicate === true,
        `second call was not marked duplicate: ${b.text.slice(0, 200)}`
      );
      expect(b.json?.value?.id === a.json?.value?.id, "the duplicate carries a different result");
      const other = await c.main.call(
        "run_script",
        { code: `${code}\nreturn 2;`, requestKey: key },
        c.W + 60_000
      );
      expect(
        other.isError && /already used/.test(other.text),
        `a different script on the same key was not refused: ${other.text.slice(0, 160)}`
      );
      const names = (await c.names()).filter((n) => n === `${PREFIX}key-once`);
      expect(names.length === 1, `${names.length} frames exist, expected 1`);
      return "same key twice: one frame, second answer marked duplicate; a different script on the key is refused";
    },
  },
  {
    name: "request-key-second-session",
    async run(c) {
      const other = await c.other();
      const key = `jl-key2-${Date.now()}`;
      const tag = c.tag("key2");
      const code = sleepScript(tag, 8000);
      const first = c.start(c.main, code, { requestKey: key });
      const job = await c.find(c.main, tag);
      const dup = await other.call("run_script", { code, requestKey: key }, c.W + 60_000);
      expect(!dup.isError, `second session errored: ${dup.text}`);
      expect(
        dup.json?.duplicate === true,
        `second session was not told duplicate: ${dup.text.slice(0, 200)}`
      );
      expect(dup.json?.jobId === job.jobId, "the duplicate names a different job");
      expect(["running", "queued"].includes(dup.json?.state), `duplicate state ${dup.json?.state}`);
      await first;
      return `the same key from a second session while job ${job.jobId} ran came back duplicate, state ${dup.json.state}`;
    },
  },
  {
    name: "cancel-awaiting-loop",
    async run(c) {
      const tag = c.tag("cancel");
      const name = `${PREFIX}cancel`;
      const run = c.start(c.main, framesScript(tag, name, 500, 20));
      const job = await c.find(c.main, tag);
      await sleep(2000);
      const t0 = Date.now();
      const answer = await c.cancel(c.main, job.jobId);
      expect(
        ["running", "cancelled"].includes(answer.state),
        `cancel_job answered state ${answer.state}`
      );
      const res = await run;
      expect(
        res.isError && /ancel/i.test(res.text),
        `the script call did not end cancelled: ${res.text.slice(0, 200)}`
      );
      const stoppedAfter = Date.now() - t0;
      const final = await c.final(c.main, job.jobId, 30_000);
      expect(final.state === "cancelled", `final state ${final.state}`);
      const record = final.changes;
      expect(
        record && Array.isArray(record.created),
        "the cancelled job has no change record in get_job"
      );
      const first = (await c.names()).filter((n) => n.startsWith(name)).length;
      await sleep(1500);
      const second = (await c.names()).filter((n) => n.startsWith(name)).length;
      expect(
        first === second,
        `the loop kept creating frames after the cancel (${first} then ${second})`
      );
      expect(first > 0 && first < 500, `${first} frames exist; expected some, fewer than 500`);
      expect(
        record.counts?.created === first,
        `change record says ${record.counts?.created} created, ${first} frames exist`
      );
      expect(
        record.created.length > 0 && record.created.length === record.counts?.created,
        `the cancelled job's record lists ${record.created.length} ids for ${record.counts?.created} created`
      );
      return `cancelled at 2 s: ${first} of 500 frames made, loop ended ${stoppedAfter} ms after cancel_job, record lists ${record.created.length} created ids`;
    },
  },
  {
    name: "cancel-queued-job",
    async run(c) {
      const other = await c.other();
      const tagA = c.tag("cq-a");
      const tagB = c.tag("cq-b");
      c.start(c.main, sleepScript(tagA, 12_000));
      await c.find(c.main, tagA);
      const b = c.start(other, framesScript(tagB, `${PREFIX}cancel-queued`, 3, 0));
      const jobB = await c.find(other, tagB);
      const t0 = Date.now();
      const states = [];
      let queued = false;
      while (Date.now() - t0 < 3000 && !queued) {
        const seen = await c.job(other, jobB.jobId);
        if (states.at(-1)?.[1] !== seen.state) states.push([Date.now() - t0, seen.state]);
        queued = seen.state === "queued";
        if (!queued) await sleep(100);
      }
      expect(
        queued,
        `B never read queued in 3 s; it read ${states.map(([ms, st]) => `${st} at ${ms} ms`).join(", ")}`
      );
      const answer = await c.cancel(other, jobB.jobId);
      expect(
        /Nothing was changed/.test(answer.message),
        `cancel of a queued job answered: ${answer.message}`
      );
      const res = await b;
      expect(res.isError, "the cancelled queued call did not end in an error");
      const final = await c.final(other, jobB.jobId, 20_000);
      expect(final.state === "cancelled", `queued job ended ${final.state}`);
      const made = (await c.names(other)).filter((n) => n.startsWith(`${PREFIX}cancel-queued`));
      expect(made.length === 0, `the cancelled queued script made ${made.length} frames`);
      return "a queued job cancelled before it started: removed from the queue, nothing changed";
    },
  },
  {
    name: "queue-two-scripts",
    async run(c) {
      const other = await c.other();
      const tagA = c.tag("qa");
      const tagB = c.tag("qb");
      const a = c.start(c.main, framesScript(tagA, `${PREFIX}queue-A`, 20, 100));
      await c.find(c.main, tagA);
      await sleep(300);
      const b = c.start(other, framesScript(tagB, `${PREFIX}queue-B`, 10, 100));
      const jobB = await c.find(other, tagB);
      let queued;
      for (let i = 0; i < 20 && !queued; i++) {
        const j = await c.job(other, jobB.jobId);
        if (j.state === "queued") queued = j;
        else await sleep(150);
      }
      expect(queued, "B never read queued while A ran");
      const position = queued.progress?.queuePosition;
      expect(typeof position === "number", `B's queue position is ${JSON.stringify(position)}`);
      expect(
        /position/.test(queued.message ?? ""),
        "get_job's queued message does not give the position"
      );
      const [ra, rb] = await Promise.all([
        a.then((r) => c.settle(c.main, r)),
        b.then((r) => c.settle(other, r)),
      ]);
      expect(
        !ra.isError && !rb.isError,
        `a script failed: ${ra.text.slice(0, 120)} ${rb.text.slice(0, 120)}`
      );
      const A = ra.json.value;
      const B = rb.json.value;
      expect(
        runsInOrder([
          { start: A.startedAt, end: A.endedAt },
          { start: B.startedAt, end: B.endedAt },
        ]),
        `interleaved: A ${A.startedAt}-${A.endedAt}, B ${B.startedAt}-${B.endedAt}`
      );
      expect(B.startedAt >= A.endedAt, "B started before A ended");
      const names = await c.names();
      expect(
        namesInOrder(names, `${PREFIX}queue-A`, `${PREFIX}queue-B`),
        "the layers of A and B are interleaved"
      );
      return `B read queued at position ${position}, started ${B.startedAt - A.endedAt} ms after A ended; layers not interleaved`;
    },
  },
  {
    name: "queued-create-frame-refused",
    slow: true,
    async run(c) {
      // An untracked call's budget is the server's 180 s request timeout, not the wait limit.
      const other = await c.other();
      const tag = c.tag("qcf");
      c.start(c.main, sleepScript(tag, 200_000));
      const job = await c.find(c.main, tag);
      const res = await other.call(
        "create_frame",
        { name: `${PREFIX}queued-frame`, width: 10, height: 10 },
        230_000
      );
      expect(res.isError, `create_frame did not refuse: ${res.text.slice(0, 200)}`);
      expect(
        /Not run/.test(res.text) && /Nothing was changed/.test(res.text),
        `unexpected refusal text: ${res.text.slice(0, 240)}`
      );
      expect(
        res.ms >= 160_000 && res.ms <= 180_000,
        `refused after ${Math.round(res.ms)} ms, expected 160000-180000`
      );
      expect(res.text.includes(job.jobId), "the refusal does not name the job it waited behind");
      // The blocker reads `stalled` after 120 s, which is expected. Cancel it, and give it up to
      // 60 s: if the cancel is not received it ends on its own at 200 s.
      await c.cancel(c.main, job.jobId).catch(() => {});
      await c.final(c.main, job.jobId, 60_000);
      const early = (await c.names()).filter((n) => n === `${PREFIX}queued-frame`);
      await sleep(3000);
      const late = (await c.names()).filter((n) => n === `${PREFIX}queued-frame`);
      expect(
        early.length === 0 && late.length === 0,
        `the refused create_frame ran later (${early.length}, then ${late.length})`
      );
      return `create_frame refused after ${Math.round(res.ms / 1000)} s with "Not run", and never ran afterwards`;
    },
  },
  {
    name: "progress-rate",
    async run(c) {
      const tag = c.tag("prog");
      const run = c.start(c.main, progressScript(tag, 6000, 20));
      const job = await c.find(c.main, tag);
      const arrivals = new Set();
      let seen = 0;
      let lastNote;
      const until = Date.now() + 8000;
      while (Date.now() < until) {
        const j = await c.job(c.main, job.jobId);
        if (j.lastProgressAt) arrivals.add(j.lastProgressAt);
        if (j.progress?.done !== undefined) {
          seen++;
          lastNote = j.progress.note;
        }
        if (isFinished(j.state)) break;
        await sleep(60);
      }
      await run;
      expect(seen > 0, "get_job never showed progress while the script ran");
      expect(arrivals.size >= 2, `only ${arrivals.size} distinct progress arrivals seen`);
      // The plugin's own unit tests hold each gap to 200 ms. These are arrival times, so only
      // their average means anything: one slow delivery can bunch two together.
      const rate = ratePerSecond([...arrivals]);
      expect(rate <= 5.5, `${rate.toFixed(1)} progress updates a second reached the relay`);
      return `${arrivals.size} arrivals seen at the relay while the script ran, ${rate.toFixed(1)} a second on average; last note "${lastNote}"`;
    },
  },
  {
    name: "change-record",
    async run(c) {
      const victim = await c.runWait(
        c.main,
        oneFrameScript(c.tag("victim"), `${PREFIX}chg-victim`)
      );
      expect(!victim.isError, `setup failed: ${victim.text}`);
      const x = victim.json.value.id;
      const code = `${"// JL:" + c.tag("chg") + "\n"}const a = figma.createFrame(); a.name = ${JSON.stringify(`${PREFIX}chg-new`)};
const b = figma.createFrame(); b.name = ${JSON.stringify(`${PREFIX}chg-new`)};
const x = await figma.getNodeByIdAsync(${JSON.stringify(x)}); x.remove();
return { created: [a.id, b.id] };`;
      const res = await c.runWait(c.main, code);
      expect(!res.isError, `script failed: ${res.text}`);
      const rec = res.changes;
      expect(rec, "the success answer has no changes record");
      for (const id of res.json.value.created)
        expect(rec.created.includes(id), `created id ${id} missing from the record`);
      expect(rec.removed.includes(x), `removed id ${x} missing from the record`);
      expect(
        rec.counts.created === 2 && rec.counts.removed === 1,
        `counts ${JSON.stringify(rec.counts)}`
      );
      expect(
        rec.counts.changed === null,
        "changed should be null: Figma does not report property edits"
      );
      const failing = await c.runWait(
        c.main,
        `const f = figma.createFrame(); f.name = ${JSON.stringify(`${PREFIX}chg-fail`)}; throw new Error("boom " + f.id);`
      );
      expect(
        failing.isError && /Changes:/.test(failing.text),
        `a failing script's error has no Changes line: ${failing.text.slice(0, 200)}`
      );
      return `created ${rec.counts.created}, removed ${rec.counts.removed}, changed null; a failure's error carries a Changes line`;
    },
  },
  {
    name: "unguarded-const-figma",
    async run(c) {
      const tag = c.tag("unguarded");
      const run = c.start(c.main, unguardedScript(tag, 9000));
      const job = await c.find(c.main, tag);
      await sleep(1500);
      const answer = await c.cancel(c.main, job.jobId);
      expect(
        /own figma|can't be cancelled|cannot/i.test(answer.message),
        `cancel_job answered: ${answer.message}`
      );
      expect(answer.state === "running", `state after the refused cancel is ${answer.state}`);
      const res = await c.settle(c.main, await run);
      expect(!res.isError, `script failed: ${res.text}`);
      const note = res.json?.note ?? "";
      expect(/declares its own figma/.test(note), `result note is ${JSON.stringify(note)}`);
      const report = res.json.value.report;
      const line = Object.entries(report)
        .map(([k, v]) =>
          v.present
            ? `${k}:${v.proto}/${v.ownKeys}k/${v.functions}f/${v.accessors}a`
            : `${k}:absent`
        )
        .join(" ");
      return `ran to the end with the note; cancel answered "cannot-stop"; unguarded view ${line}`;
    },
  },
  {
    name: "guard-namespaces",
    async run(c) {
      const res = await c.runWait(c.main, guardedInspectScript());
      expect(!res.isError, `script failed: ${res.text}`);
      const report = res.json.value.report;
      const errors = Object.entries(report).filter(([, v]) => v.error);
      expect(errors.length === 0, `inspecting a namespace threw: ${JSON.stringify(errors)}`);
      const line = Object.entries(report)
        .map(([k, v]) => (v.present ? `${k}:${v.proto}/${v.ownKeys}k` : `${k}:absent`))
        .join(" ");
      return `guarded view (${res.json.value.editorType}): ${line}`;
    },
  },
  {
    name: "guard-basics",
    async run(c) {
      const res = await c.runWait(c.main, guardBasicsScript());
      expect(!res.isError, `script failed: ${res.text}`);
      const v = res.json.value;
      const real = await c.runWait(c.main, realFigmaScript(c.tag("real")));
      expect(!real.isError, `the unguarded run failed: ${real.text}`);
      const r = real.json.value;
      expect(
        v.keyCount === r.keyCount,
        `Object.keys(figma): guarded ${v.keyCount}, real ${r.keyCount}`
      );
      const missing = r.ownNames.filter((n) => !v.ownNames.includes(n));
      const extra = v.ownNames.filter((n) => !r.ownNames.includes(n));
      expect(
        missing.length === 0 && extra.length === 0,
        `own property names differ: missing from the guarded figma [${missing.slice(0, 10)}], extra [${extra.slice(0, 10)}]`
      );
      expect(
        v.mixedType === "symbol" && v.mixedSame,
        `figma.mixed is ${v.mixedType}, identical: ${v.mixedSame}`
      );
      expect(v.centerIsPlain, "viewport.center is not a plain {x, y}");
      expect(
        Math.abs(v.center.x - v.centerAfter.x) < 1 && Math.abs(v.center.y - v.centerAfter.y) < 1,
        `viewport.center changed on write-back: ${JSON.stringify(v.center)} -> ${JSON.stringify(v.centerAfter)}`
      );
      expect(v.boundsKeys.join(",") === "height,width,x,y", `viewport.bounds keys ${v.boundsKeys}`);
      return `guarded and real figma agree: ${v.keyCount} enumerable keys, ${r.ownNames.length} own names; mixed is one symbol, viewport.center round-trips, bounds is a plain rect`;
    },
  },
  {
    name: "guard-held-namespace",
    async run(c) {
      const tag = c.tag("held");
      const run = c.start(c.main, heldNamespaceScript(tag, 15_000));
      const job = await c.find(c.main, tag);
      await sleep(1500);
      await c.cancel(c.main, job.jobId);
      const res = await c.settle(c.main, await run);
      expect(!res.isError, `script failed: ${res.text}`);
      const v = res.json.value;
      expect(v.cancelledSeen === true, "relay.cancelled() never read true");
      expect(
        v.varsThrew === true && /ancel/i.test(v.varsMessage ?? ""),
        `a held figma.variables did not throw after the cancel: ${JSON.stringify(v)}`
      );
      expect(
        v.vpThrew === true,
        `a held figma.viewport read did not throw after the cancel: ${JSON.stringify(v)}`
      );
      return `after a cancel, held figma.variables threw "${v.varsMessage}" and a held figma.viewport read threw`;
    },
  },
  {
    name: "guard-apis",
    async run(c) {
      const res = await c.runWait(c.main, guardApisScript());
      expect(!res.isError, `script failed: ${res.text}`);
      const v = res.json.value;
      const failed = Object.entries(v).filter(([k, s]) => k !== "editor" && s.ok === false);
      expect(
        failed.length === 0,
        `failed through the guard in ${v.editor}: ${failed.map(([k, s]) => `${k}: ${s.error}`).join("; ")}`
      );
      const onOff = v["on/off removes"]?.value;
      expect(
        onOff?.removed === true,
        `figma.off with the same handler did not remove it: ${JSON.stringify(onOff)}`
      );
      return `${v.editor}: ${Object.keys(v).length - 1} Figma APIs ran through the guard, and figma.off removed its handler`;
    },
  },
  {
    name: "redeclarations",
    async run(c) {
      const out = [];
      for (const form of ["const-relay", "function-relay", "const-figma"]) {
        const res = await c.runWait(c.main, redeclareScript(form));
        expect(!res.isError, `${form}: script failed: ${res.text}`);
        if (form === "const-figma") {
          expect(
            /own figma/.test(res.json?.note ?? ""),
            `${form}: no unguarded note (${JSON.stringify(res.json)})`
          );
        } else {
          expect(!res.json?.note, `${form}: unexpected note ${res.json?.note}`);
        }
        out.push(form);
      }
      return `${out.join(", ")} all ran; only const figma carried the unguarded note`;
    },
  },
  {
    name: "await-kinds",
    async run(c) {
      // Each step is `await <pause>; figma.currentPage.name;`. Only set-timeout-20 is asserted;
      // the other kinds are measurements (live: set-timeout-0 starves the sandbox).
      const out = [];
      let pauseOk = false;
      for (const kind of ["promise-resolve", "get-node", "set-timeout-0", "set-timeout-20"]) {
        const tag = c.tag(`aw-${kind}`);
        const run = c.start(c.main, awaitKindScript(tag, kind, 8000), {
          requestKey: `jl-${tag}`,
        });
        const job = await c.find(c.main, tag);
        await sleep(2000);
        const t0 = Date.now();
        const answer = await c.cancel(c.main, job.jobId).catch((e) => ({ message: e.message }));
        const res = await run;
        const latency = Date.now() - t0;
        const stopped = res.isError && /ancel/i.test(res.text);
        const final = await c.final(c.main, job.jobId, 40_000).catch(() => undefined);
        const iterations = final?.data?.value?.iterations ?? final?.progress?.done;
        if (kind === "set-timeout-20") {
          pauseOk = stopped && latency <= 3000;
        }
        out.push(
          `${kind}: ${stopped ? `cancel landed ${latency} ms after cancel_job` : `cancel did not land (${latency} ms; cancel_job said "${String(answer.message).slice(0, 60)}")`}, ${iterations === undefined ? "iterations unknown" : `${iterations} iterations${final?.data?.value ? "" : " (last reported)"}`}`
        );
      }
      expect(pauseOk, `set-timeout-20 was not cancelled within 3 s: ${out.join("; ")}`);
      return `${out.join("; ")} (tab active; repeat with the tab in the background)`;
    },
  },
  {
    name: "cancel-needs-a-pause",
    async run(c) {
      const tagA = c.tag("np-a");
      const withPause = c.start(c.main, awaitKindScript(tagA, "set-timeout-20", 20_000));
      const jobA = await c.find(c.main, tagA);
      await sleep(1500);
      const t0 = Date.now();
      await c.cancel(c.main, jobA.jobId);
      const resA = await withPause;
      const latency = Date.now() - t0;
      expect(
        resA.isError && /ancel/i.test(resA.text) && latency <= 3000,
        `the loop with a 20 ms pause was not cancelled within 3 s (${latency} ms): ${resA.text.slice(0, 120)}`
      );

      const tagB = c.tag("np-b");
      const bare = c.start(c.main, bareAwaitScript(tagB, 6000));
      const jobB = await c.find(c.main, tagB);
      await sleep(1500);
      const answer = await c.cancel(c.main, jobB.jobId);
      const resB = await bare;
      const finalB = await c.final(c.main, jobB.jobId, 30_000);
      expect(
        /busy|not running|nothing to cancel|already|queued/i.test(answer.message),
        `cancel_job on the bare-await loop answered: ${answer.message}`
      );
      expect(
        finalB.state !== "cancelled" && !resB.isError,
        `the bare-await loop was cancelled (state ${finalB.state}); it should run to its end`
      );
      return `a 20 ms pause was cancelled in ${latency} ms; a loop that only awaits getNodeByIdAsync was not (cancel_job: "${String(answer.message).slice(0, 80)}", final ${finalB.state})`;
    },
  },
  {
    name: "cancel-sync-loop",
    async run(c) {
      const tag = c.tag("sync");
      const run = c.start(c.main, syncLoopScript(tag, 4000, true));
      const job = await c.find(c.main, tag);
      let progressBeforeEnd = false;
      await sleep(800);
      const mid = await c.job(c.main, job.jobId);
      progressBeforeEnd = mid.progress?.done !== undefined;
      const answer = await c.cancel(c.main, job.jobId);
      const res = await run;
      const final = await c.final(c.main, job.jobId, 30_000);
      expect(["done", "cancelled"].includes(final.state), `final state ${final.state}`);
      return `cancel answered "${String(answer.message).slice(0, 90)}"; final ${final.state}${final.note ? ` (${final.note})` : ""}; script ${res.isError ? "errored" : "ran to the end"}; progress before the end: ${progressBeforeEnd}`;
    },
  },
  {
    name: "cancel-then-rerun",
    async run(c) {
      const tagA = c.tag("rr-a");
      const tagD = c.tag("rr-d");
      const a = c.start(c.main, framesScript(tagA, `${PREFIX}rerun-A`, 500, 20));
      const job = await c.find(c.main, tagA);
      await sleep(1500);
      await c.cancel(c.main, job.jobId);
      const d = c.start(c.main, framesScript(tagD, `${PREFIX}rerun-D`, 5, 0));
      const [ra, rd] = await Promise.all([a, d]);
      expect(ra.isError && /ancel/i.test(ra.text), "the first script did not end cancelled");
      expect(!rd.isError, `the re-run failed: ${rd.text.slice(0, 200)}`);
      const names = await c.names();
      expect(
        namesInOrder(names, `${PREFIX}rerun-A`, `${PREFIX}rerun-D`),
        "the cancelled script's layers and the re-run's interleave"
      );
      expect(
        names.filter((n) => n.startsWith(`${PREFIX}rerun-D`)).length === 5,
        "the re-run did not make all 5 frames"
      );
      return "re-run sent at once after the cancel started only after the cancelled script stopped; layers not interleaved";
    },
  },
  {
    name: "screenshot-1440x9000",
    async run(c) {
      const made = await c.runWait(
        c.main,
        `const f = figma.createFrame(); f.name = ${JSON.stringify(`${PREFIX}shot`)}; f.resize(1440, 9000);
f.fills = [{ type: "SOLID", color: { r: 0.9, g: 0.9, b: 1 } }]; return { id: f.id };`
      );
      expect(!made.isError, `setup failed: ${made.text}`);
      const shot = await c.main.call(
        "get_screenshot",
        { nodeIds: [made.json.value.id], scale: 1 },
        c.W + 60_000
      );
      expect(!shot.isError, `get_screenshot failed: ${shot.text.slice(0, 200)}`);
      expect(shot.images === 5, `expected 5 inline tiles, got ${shot.images} image blocks`);
      expect(
        /tile 1 of 5/.test(shot.text),
        `no "tile 1 of 5" label in: ${shot.text.slice(0, 200)}`
      );
      return `1440x9000 frame came back as 5 labelled tiles (${shot.imageBytes.join(", ")} bytes) in ${Math.round(shot.ms)} ms`;
    },
  },
  {
    name: "quick-call-overhead",
    async run(c) {
      if (c.opts.baseline === undefined) skip("no --baseline port given");
      const base = await c.baseline();
      const measure = async (session) => {
        const files = filesOf((await session.call("list_files")).json);
        expect(files.length > 0, `no file connected on port ${session.port}`);
        const wanted = session === c.main ? c.opts.file : c.opts.baselineFile;
        const fileKey = wanted ?? files[0].fileKey;
        const times = [];
        for (let i = 0; i < 55; i++) {
          const res = await session.call("get_selection", { fileKey });
          expect(
            !res.isError,
            `get_selection failed on ${session.port}: ${res.text.slice(0, 120)}`
          );
          if (i >= 5) times.push(res.ms);
        }
        return median(times);
      };
      const mine = await measure(c.main);
      const theirs = await measure(base);
      const verdict = overheadVerdict(mine, theirs, 10);
      expect(
        verdict.ok,
        `median ${mine.toFixed(1)} ms vs baseline ${theirs.toFixed(1)} ms: ${verdict.delta.toFixed(1)} ms slower (limit 10)`
      );
      return `median of 50 get_selection calls: ${mine.toFixed(1)} ms vs baseline ${theirs.toFixed(1)} ms (${verdict.delta >= 0 ? "+" : ""}${verdict.delta.toFixed(1)} ms)`;
    },
  },
  {
    name: "stalled",
    slow: true,
    async run(c) {
      const tag = c.tag("stall");
      c.start(c.main, silentScript(tag, 150_000));
      const job = await c.find(c.main, tag);
      const started = Date.now();
      let state = "running";
      while (Date.now() - started < 140_000 && state !== "stalled") {
        await sleep(5000);
        state = (await c.job(c.main, job.jobId)).state;
      }
      expect(
        state === "stalled",
        `still ${state} after ${Math.round((Date.now() - started) / 1000)} s of silence`
      );
      const view = await c.job(c.main, job.jobId);
      expect(
        /not a failure/.test(view.message ?? ""),
        "the stalled message does not say it is not a failure"
      );
      return `read stalled after ${Math.round((Date.now() - started) / 1000)} s of silence, with the not-a-failure message`;
    },
  },
  {
    name: "hung-release",
    slow: true,
    async run(c) {
      const other = await c.other();
      const tag = c.tag("hung");
      c.start(c.main, hungScript(tag));
      const job = await c.find(c.main, tag);
      await sleep(1000);
      const next = c.start(other, oneFrameScript(c.tag("after-hung"), `${PREFIX}after-hung`));
      await sleep(500);
      const t0 = Date.now();
      let res;
      try {
        await c.cancel(c.main, job.jobId).catch(() => {});
        // With a short wait limit it may answer `queued` first.
        res = await c.settle(other, await next);
      } finally {
        // The hung script never ends: waiting for it at cleanup would only cost 30 s.
        c.untrack(job.jobId);
      }
      const waited = Date.now() - t0;
      expect(!res.isError, `the next script failed: ${res.text.slice(0, 200)}`);
      expect(
        waited >= 7000 && waited <= 16_000,
        `the queue released after ${waited} ms, expected about 10 s`
      );
      // The hung script may still write beside the next one: its record must say so.
      const { changes } = res.json;
      expect(
        changes?.unreliable === true && changes.note?.includes(job.jobId),
        `the next job's changes don't name the released job: ${JSON.stringify(changes)}`
      );
      expect(changes.counts?.created === 1, "the next job's record lost its created layer");
      return `a cancelled script that never calls figma released the queue after ${waited} ms (expected about 10 s); the next job's changes are marked unreliable and name it (relaunch the plugin to clear that)`;
    },
  },
  {
    name: "guard-overhead",
    slow: true,
    async run(c) {
      if (c.opts.baseline === undefined) skip("no --baseline port given");
      if (c.opts.baselineFile === undefined) {
        skip("needs --baseline-file <key>: it creates 10,000 layers in that file");
      }
      const base = await c.baseline();
      const files = filesOf((await base.call("list_files")).json);
      const target = files.find((f) => f.fileKey === c.opts.baselineFile);
      expect(target, `baseline file ${c.opts.baselineFile} is not connected on port ${base.port}`);
      console.log(
        `# guard-overhead writes to baseline file "${target.fileName}" (${target.fileKey})`
      );
      const runs = async (session) => {
        const create = [];
        const mixed = [];
        for (let i = 0; i < 5; i++) {
          const res = await c.runWait(session, overheadScript(10_000, 100_000));
          expect(
            !res.isError,
            `overhead script failed on ${session.port}: ${res.text.slice(0, 160)}`
          );
          create.push(res.json.value.createMs);
          mixed.push(res.json.value.mixedMs);
        }
        return { create: median(create), mixed: median(mixed) };
      };
      let swept = false;
      let details;
      try {
        const mine = await runs(c.main);
        const theirs = await runs(base);
        const slower = (a, b) => a > b * 1.25 && a - b > 100;
        expect(
          !slower(mine.create, theirs.create) && !slower(mine.mixed, theirs.mixed),
          `guarded ${JSON.stringify(mine)} vs stable ${JSON.stringify(theirs)}`
        );
        details = `median of 5 (baseline file "${target.fileName}"): createFrame x10000 ${mine.create} ms vs ${theirs.create} ms; figma.mixed x100000 ${mine.mixed} ms vs ${theirs.mixed} ms`;
      } finally {
        swept = await c.sweepSession(base);
      }
      expect(swept, `the baseline file "${target.fileName}" still holds this run's layers`);
      return details;
    },
  },
];

// ---------------------------------------------------------------------------------------------
// Manual-assist scenarios: `--manual <name>` prompts a person, then checks the outcome by tools.

const ask = async (text) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await rl.question(`\n>>> ${text}\n    Press Enter when done. `);
  } finally {
    rl.close();
  }
};

/**
 * The file the probes watch: --file, else the only connected file. Several files without
 * --file is refused, so another file staying connected can never pass for this one.
 */
async function selectedKey(c) {
  const keys = filesOf((await c.main.call("list_files")).json).map((f) => f.fileKey);
  if (c.opts.file) {
    expect(
      keys.includes(c.opts.file),
      `--file ${c.opts.file} is not connected (${keys.join(",")})`
    );
    return c.opts.file;
  }
  expect(keys.length === 1, `${keys.length} files connected: pass --file to pick one`);
  return keys[0];
}

/**
 * Polls list_files (and the status page's connection time for `key`) every 250 ms until
 * `stop()` is called, and once more after that: a reconnect just before the end shows only then.
 * Resolves with the readings, oldest first.
 */
function watchFile(c, key, events) {
  const polls = [];
  let stopped = false;
  const done = (async () => {
    for (let last = false; !last;) {
      last = stopped;
      // A list_files that failed says nothing about the file: `keys` stays undefined (unknown),
      // never an empty list that would read as the file gone.
      const listed = await c.main.call("list_files").catch(() => undefined);
      const json = listed && !listed.isError ? listed.json : undefined;
      const keys =
        Array.isArray(json) || Array.isArray(json?.files)
          ? filesOf(json).map((f) => f.fileKey)
          : undefined;
      // When the file list came: a poll without the file dates the drop by it. With the file, the
      // connection time dates it.
      const at = Date.now();
      let connectedAt;
      try {
        const res = await fetch(`http://127.0.0.1:${c.opts.port}/api/status`, {
          signal: AbortSignal.timeout(2000),
        });
        connectedAt = (await res.json()).files?.find((f) => f.fileKey === key)?.connectedAt;
      } catch {
        connectedAt = undefined;
      }
      polls.push({ keys, connectedAt });
      events?.push({ kind: "poll", at, keys, connectedAt });
      if (!last) await sleep(250);
    }
    return polls;
  })();
  return {
    polls,
    stop: () => {
      stopped = true;
      return done;
    },
  };
}

/** Polls get_job until `lost` (or any finished state) and returns { state, seconds }. */
async function waitLost(c, jobId, fromMs, maxMs) {
  while (Date.now() - fromMs < maxMs) {
    const j = await c.job(c.main, jobId);
    if (isFinished(j.state)) return { job: j, seconds: (Date.now() - fromMs) / 1000 };
    await sleep(250);
  }
  return { job: await c.job(c.main, jobId), seconds: (Date.now() - fromMs) / 1000 };
}

const DRIVEN = [
  {
    name: "plugin-close-lost",
    async run(c) {
      const tag = c.tag("close");
      c.start(c.main, sleepScript(tag, 60_000));
      const job = await c.find(c.main, tag);
      await ask(
        "Close the plugin panel in the Figma file now (the script has 60 s to run). Press Enter right after closing it."
      );
      const { job: end, seconds } = await waitLost(c, job.jobId, Date.now(), 15_000);
      await ask("Run the plugin again from the Development menu, so the suite can clean up.");
      expect(end.state === "lost", `the job read ${end.state} after ${seconds.toFixed(1)} s`);
      expect(seconds <= 5, `the job took ${seconds.toFixed(1)} s to read lost (limit 5)`);
      return `lost ${seconds.toFixed(1)} s after Enter; reason: ${String(end.reason ?? "").slice(0, 120)}`;
    },
  },
  {
    name: "reconnect-keeps-file-key",
    async run(c) {
      const key = await selectedKey(c);
      // Watched from before the prompt, so a drop and return while the person reads it count.
      const watch = watchFile(c, key);
      await ask(
        `Close the plugin in the file with key ${key} and run it again from the Development menu (or force a socket drop), then wait for it to reconnect.`
      );
      // Up to 60 s more for the file to come back.
      for (let i = 0; i < 240 && !reconnectVerdict(key, watch.polls).ok; i++) await sleep(250);
      const verdict = reconnectVerdict(key, await watch.stop());
      expect(verdict.ok, verdict.reason);
      return `${key} disconnected and came back under the same key`;
    },
  },
  {
    name: "dev-rebuild-lost",
    async run(c) {
      const tag = c.tag("rebuild");
      c.start(c.main, sleepScript(tag, 60_000));
      const job = await c.find(c.main, tag);
      const shownAt = Date.now();
      await ask("In plugin/, run `bun run build` (the Dev plugin rebuilds and Figma reloads it).");
      // Timed from the build's first new file, so neither the build nor the person's Enter counts.
      const builtAt = statSync(BUILT_PANEL).mtimeMs;
      const { job: end } = await waitLost(c, job.jobId, Date.now(), 15_000);
      await ask("If the plugin did not come back, run it again from the Development menu.");
      expect(
        builtAt > shownAt,
        "the build wrote no new plugin/dist/index.html, so it proves nothing"
      );
      expect(end.state === "lost", `the job read ${end.state} 15 s after the build`);
      expect(end.finishedAt > shownAt, "the job was lost before the rebuild was asked for");
      const seconds = (end.finishedAt - builtAt) / 1000;
      // The build clears the old files just before it writes: a second early is still the rebuild.
      expect(
        seconds >= -1,
        `the job was lost ${(-seconds).toFixed(1)} s before the new build, so the rebuild didn't cause it: run this check again`
      );
      expect(
        seconds <= 5,
        `the job was lost ${seconds.toFixed(1)} s after the new build (limit 5)`
      );
      return `lost ${Math.abs(seconds).toFixed(1)} s ${seconds < 0 ? "before" : "after"} the new build was written; reason: ${String(end.reason ?? "").slice(0, 100)}`;
    },
  },
  {
    name: "socket-drop-reattach",
    async run(c) {
      const tag = c.tag("drop");
      const run = c.start(c.main, framesScript(tag, `${PREFIX}drop`, 60, 500, { report: true }));
      const job = await c.find(c.main, tag);
      const key = (await c.job(c.main, job.jobId)).fileKey;
      // One time-ordered log of file polls and job states: the drop must show before the end.
      const events = [];
      // The relay's own finish time: a poll answered after it can't prove a drop during the job.
      let doneAt;
      const watch = watchFile(c, key, events);
      const followed = (async () => {
        const deadline = Date.now() + 180_000;
        let lostSince;
        while (Date.now() < deadline) {
          const { state, finishedAt, lastProgressAt } = await c.job(c.main, job.jobId);
          events.push({
            kind: "state",
            at: Date.now(),
            state,
            progressAt: lastProgressAt,
            ...(state === "lost" ? { lostAt: finishedAt } : {}),
          });
          if (state === "done") doneAt = finishedAt;
          if (state === "lost") lostSince ??= Date.now();
          else lostSince = undefined;
          // Finished for good; a lost job gets 90 s to re-attach before it counts as an end.
          if (isFinished(state) && state !== "lost") break;
          if (lostSince !== undefined && Date.now() - lostSince > 90_000) break;
          await sleep(250);
        }
        // Watching stops at the job's end: a drop after it proves nothing.
        await watch.stop();
      })();
      await ask(
        "Force a panel-only socket drop now (the script runs about 30 s), then wait for the chip to return."
      );
      await followed;
      const verdict = dropVerdict(key, events, doneAt);
      await run;
      expect(verdict.ok, verdict.reason);
      return `the file dropped while the job ran, and the job went ${verdict.states.join(" → ")}, with progress heard after the reconnect`;
    },
  },
  {
    name: "hand-edits-during-script",
    async run(c) {
      const tag = c.tag("hand");
      const run = c.start(c.main, framesScript(tag, `${PREFIX}hand`, 80, 500));
      await c.find(c.main, tag);
      await ask(
        "Draw one rectangle by hand in Figma now (the script runs about 40 s), then press Enter. Delete that rectangle afterwards: the suite only removes JOBS-LIVE layers."
      );
      const res = await c.settle(c.main, await run);
      expect(!res.isError, `script failed: ${res.text.slice(0, 160)}`);
      const rec = res.json.changes;
      expect(rec, "no change record");
      const own = res.json.value.ids.length;
      expect(
        rec.counts.created > own,
        `record lists ${rec.counts.created} created, the script made ${own}`
      );
      expect(
        /other people/i.test(rec.note ?? ""),
        "the note does not say edits by others may be included"
      );
      return `the record lists ${rec.counts.created} created layers for ${own} made by the script, and says others' edits may be included`;
    },
  },
];

// ---------------------------------------------------------------------------------------------
// Main

async function main() {
  if (opts.list) {
    console.log("scenarios:", SCENARIOS.map((s) => s.name + (s.slow ? " (slow)" : "")).join(", "));
    console.log("manual-assist:", DRIVEN.map((s) => s.name).join(", "));
    console.log(manualChecklist().join("\n"));
    return 0;
  }

  try {
    selectScenarios(SCENARIOS, opts);
  } catch (error) {
    console.error(`${error.message}. Known: ${SCENARIOS.map((s) => s.name).join(", ")}`);
    return 2;
  }

  const held = await portHeld(opts.port);
  if (opts.follower && !held) {
    console.error(
      `--follower needs a leader on port ${opts.port}, and nothing is listening. Start hold-leader.mjs or open your MCP client's relay, with the plugin attached.`
    );
    return 2;
  }
  const leaderMode = !held;
  const waitMs = opts.waitMs ?? (leaderMode ? 20_000 : 170_000);
  const env = leaderMode ? { FIGMA_DESIGN_RELAY_WAIT_MS: String(waitMs) } : {};
  console.log(
    `# jobs-live on port ${opts.port}: ${leaderMode ? "this run is the leader" : "joining a running leader as a follower"}; wait limit ${waitMs} ms${leaderMode || opts.waitMs ? "" : " (assumed; pass --wait-ms if the leader uses another)"}${opts.baseline ? `; baseline ${opts.baseline}` : "; no baseline"}`
  );
  if (held && !opts.follower)
    console.log(
      "# note: the port was already held, so this run is a follower even without --follower"
    );

  const mainSession = await new Session("agent-a", opts.port, { file: opts.file, env }).connect();
  const c = new Context(opts, waitMs, mainSession);
  let failures = 0;
  try {
    // Wait for the plugin: in leader mode it has to dial in to this process.
    let files = [];
    for (let i = 0; i < 90; i++) {
      files = filesOf((await mainSession.call("list_files")).json);
      if (opts.file ? files.some((f) => f.fileKey === opts.file) : files.length > 0) break;
      if (i === 0) console.log("# waiting for a Figma file to connect (open the plugin)...");
      await sleep(1000);
    }
    if (files.length === 0) {
      console.error("No Figma file connected after 90 s.");
      return 2;
    }
    console.log(`# file: ${files.map((f) => `${f.fileName} (${f.fileKey})`).join(", ")}`);
    if (files.length > 1 && !opts.file) {
      console.error("Several files are connected; pass --file <fileKey>.");
      return 2;
    }
    if (opts.file && !files.some((f) => f.fileKey === opts.file)) {
      console.error(`File ${opts.file} is not connected.`);
      return 2;
    }
    // Every later call names this file: if it drops during a reconnect scenario, another file
    // that happens to be open must never be written to in its place.
    opts.file ??= files[0].fileKey;
    mainSession.file = opts.file;

    // Another run's layers (a second client's, or one that died) are not this run's to delete,
    // and no scenario counts them: say they are there.
    const others = await c.runWait(c.main, otherRunsScript());
    if (!others.isError && others.json?.value?.length > 0) {
      console.log(
        `# ${others.json.value.length} layers from another run are in this file and were left alone; delete them by hand if no other run is going: ${others.json.value.slice(0, 10).join(", ")}`
      );
    }

    // A dirty (or unreadable) fixture would taint every scenario: fail the run and stop here.
    const initial = cleanupVerdict(await c.sweep());
    if (!initial.ok) {
      console.log(
        formatLine("FAIL", "initial-cleanup", `${initial.reason} before the run; no scenario ran`)
      );
      return 1;
    }

    if (opts.manual.length > 0) {
      const chosen = opts.manual.includes("all")
        ? DRIVEN
        : DRIVEN.filter((d) => opts.manual.includes(d.name));
      const unknown = opts.manual.filter((n) => n !== "all" && !DRIVEN.some((d) => d.name === n));
      if (unknown.length > 0) {
        console.error(
          `unknown manual step(s) ${unknown.join(", ")}; driven ones: ${DRIVEN.map((d) => d.name).join(", ")}. The rest are checklist-only (--list).`
        );
        return 2;
      }
      for (const scenario of chosen) failures += await runOne(c, scenario);
    } else {
      for (const scenario of selectScenarios(SCENARIOS, opts))
        failures += await runOne(c, scenario);
    }

    const final = cleanupVerdict(await c.sweep());
    if (!final.ok) {
      failures += 1;
      console.log(formatLine("FAIL", "final-cleanup", `${final.reason}; delete them by hand`));
    }
  } finally {
    await c.closeAll();
    await mainSession.close();
  }

  if (opts.manual.length === 0) {
    console.log(
      "\n# Manual steps this script cannot do alone (record each in live-check.md; `--manual <name>` drives the first five):"
    );
    for (const line of manualChecklist()) console.log(line);
  }
  return failures > 0 ? 1 : 0;
}

/** Runs one scenario, prints its line, cleans up after it; returns 1 for a failure. */
async function runOne(c, scenario) {
  let failed = 0;
  try {
    const details = await scenario.run(c);
    console.log(formatLine("PASS", scenario.name, details));
  } catch (error) {
    if (error instanceof SkipError) {
      console.log(formatLine("SKIP", scenario.name, error.message));
    } else {
      failed = 1;
      console.log(formatLine("FAIL", scenario.name, error?.message ?? String(error)));
    }
  } finally {
    try {
      await c.afterEach();
      const left = await c.sweep();
      if (left !== 0) {
        failed = 1;
        console.log(
          formatLine("FAIL", `${scenario.name}/cleanup`, `${left} JOBS-LIVE layers remain`)
        );
      }
    } catch (error) {
      failed = 1;
      console.log(formatLine("FAIL", `${scenario.name}/cleanup`, error?.message ?? String(error)));
    }
  }
  return failed;
}

let code = 3;
try {
  code = await main();
} catch (error) {
  console.error("HARNESS ERROR:", error?.message ?? error);
}
process.exit(code);
