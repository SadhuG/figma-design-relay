import { describe, expect, test } from "bun:test";
import { Bridge, CANCEL_TIMEOUT_MS } from "./bridge.js";
import {
  CANCEL_BUSY_MESSAGE,
  CANCEL_TOO_LATE_NOTE,
  CANCELLED_MESSAGE,
  CANCELLED_OVERLAPPED_MESSAGE,
  CANCELLED_RELEASED_MESSAGE,
  LOCAL_TOOLS,
} from "./job-messages.js";
import {
  ABSOLUTE_CEILING_MS,
  HARD_CEILING_MS,
  RETENTION_MS,
  STALL_MS,
  WAIT_LIMIT_MS,
} from "./jobs.js";
import { CANCELLED_ANSWER, NOT_STARTED_ANSWER, onCancel, RUN_1, useRelay } from "./testing/live.js";
import { RUN_SCRIPT_FONTS } from "./types.js";
import { VERSION } from "./version.js";

const MINUTE = 60_000;
const relay = useRelay();
const CONFIRMS = onCancel("cancelled");
/** A job of a file, on record without a plugin. */
const jobOf = (fileKey: string, jobId: string, more: object = {}) =>
  relay.bridge.jobs.create({
    ...{ jobId, tool: "run_script", fileKey, fileName: "Target", paramsHash: "", preview: "p" },
    ...more,
  });

describe("a tracked call", () => {
  test("still running at the wait limit answers so, as a job get_job can finish", async () => {
    const target = await relay.plugin("fileKey=target");
    const sent = ["run_script", undefined, { code: "1" }, "target", "claude-code"] as const;
    const call = relay.bridge.sendWithParams(...sent);
    const id = await target.id();
    relay.clock.pass(WAIT_LIMIT_MS);
    const { data, error } = await call;
    expect(error).toBeUndefined();
    expect(data).toEqual({
      state: "running",
      jobId: id,
      elapsedMs: WAIT_LIMIT_MS,
      message: `Still running in Figma as job ${id}. Call get_job with this jobId before changing these layers or re-running.`,
    });
    const known = { agent: "claude-code", fileKey: "target", tool: "run_script" };
    expect(relay.job(id)).toMatchObject(known);
    await target.reply(id, { data: "late" });
    expect((await relay.getJob({ jobId: id })).data).toMatchObject({ state: "done", data: "late" });
  });

  test("that is quick returns the plugin's answer, and the file it came from", async () => {
    const { target, id, call } = await relay.script("fileKey=target");
    await target.reply(id, { data: "quick" });
    const from = { fileKey: "target", fileName: "Unknown", matchedBy: "key" };
    const session = expect.any(String);
    expect(await call).toEqual({
      type: "run_script",
      requestId: id,
      data: "quick",
      ...from,
      session,
    });
  });

  test("with fonts is a run_script job under its own wire type", async () => {
    const target = await relay.plugin("fileKey=target");
    const fonts = [{ family: "Inter", style: "Bold" }];
    const call = relay.call(RUN_SCRIPT_FONTS, { code: "1", fonts, requestKey: "f1" }, "target");
    const id = await target.id(RUN_SCRIPT_FONTS);
    expect(target.received[0].params).toEqual({ code: "1", fonts });
    await target.reply(id, { data: "ran" }, RUN_SCRIPT_FONTS);
    expect((await call).data).toBe("ran");
    expect(relay.job(id)).toMatchObject({ tool: "run_script", state: "done" });
  });

  test("ends at 15 minutes: the plugin is asked to stop, and its late result is not taken", async () => {
    const { target, id } = await relay.running();
    relay.clock.pass(HARD_CEILING_MS - WAIT_LIMIT_MS);
    expect(relay.job(id)).toMatchObject({ state: "failed" });
    expect(relay.job(id).reason).toContain("exceeded 15 minutes");
    expect(relay.job(id).reason).toContain("Figma may still be running it");
    await target.settle();
    expect(target.of("cancel_job").map(({ params }) => params)).toEqual([{ jobId: id }]);
    await target.reply(id, { data: "too late" });
    expect(relay.job(id)).toMatchObject({ state: "failed" });
    expect(relay.job(id).response).toBeUndefined();
  });

  test.each([
    ["script", "failed"],
    ["running", "lost"],
  ] as const)("(a %s) reads %s when the relay closes, with no timer left", async (stage, state) => {
    const { id } = await relay[stage]();
    relay.bridge.close();
    expect(relay.job(id)).toMatchObject({ state });
    expect(relay.job(id).reason).toContain("Bridge closed");
    expect(relay.phase(id)).toBeUndefined();
    expect(relay.clock.waits().filter((ms) => ms > MINUTE)).toEqual([]);
  });

  test("has an id no other relay's call has", () => {
    const ids = [new Bridge() as any, new Bridge() as any].map((bridge) => {
      const id = bridge.nextId();
      bridge.close();
      return id;
    });
    for (const id of ids) expect(id).toMatch(/^req-\d{6}-1-[0-9a-f]{16}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe("progress", () => {
  /** A script whose caller was told `running`; the clock reads the wait limit. */
  const started = async () => {
    const { target, id } = await relay.running();
    return { target, id, state: () => relay.job(id).state };
  };

  test("updates the job without answering its call; what isn't usable changes nothing", async () => {
    const { target, id, call } = await relay.script();
    await target.progress(id, {});
    await target.progress(id, { done: "3", total: Infinity, note: 4 });
    const other = await relay.plugin("fileKey=other");
    await other.progress(id, { done: 4, total: 10 });
    expect(relay.job(id).lastProgressAt ?? relay.job(id).progress).toBeUndefined();
    const report = { done: 3, total: 10, percent: 30, note: "x" };
    await target.progress(id, report);
    expect(relay.job(id)).toMatchObject({ state: "running", progress: report });
    relay.clock.pass(WAIT_LIMIT_MS);
    expect((await call).data).toMatchObject({ state: "running", jobId: id });
  });

  test("a place in the queue reads queued, never stalled; position 0 starts it", async () => {
    const { target, id, call } = await relay.script();
    await target.progress(id, { queuePosition: 2 });
    relay.clock.pass(WAIT_LIMIT_MS);
    expect((await call).data).toMatchObject({ state: "queued", jobId: id, queuePosition: 2 });
    relay.clock.pass(STALL_MS + 1000);
    const { data } = await relay.getJob({ jobId: id });
    expect(data).toMatchObject({ state: "queued", progress: { queuePosition: 2 } });
    await target.progress(id, { queuePosition: 0 });
    expect(relay.job(id).state).toBe("running");
  });

  test("a queued job names the job it waits behind, when this relay knows it", async () => {
    const { target, id, call } = await relay.script();
    jobOf("target", "req-ahead");
    const behind = (jobId: string) =>
      target.progress(id, { queuePosition: 1, waitingBehind: { jobId, tool: "run_script" } });
    // One the plugin still runs from before a relay restart.
    await behind("req-old-leader");
    const unnamed = (await relay.getJob({ jobId: id })).data.message;
    expect(unnamed).toContain("behind other editing calls, position 1");
    expect(unnamed).not.toContain("req-old-leader");
    await behind("req-ahead");
    relay.clock.pass(WAIT_LIMIT_MS);
    const place = "behind job req-ahead (run_script), position 1";
    expect((await call).data).toMatchObject({ message: expect.stringContaining(place) });
    const { data } = await relay.getJob({ jobId: id });
    expect(data.message).toContain(`Waiting in Figma ${place}`);
    expect(data.progress.note).toBe("Waiting behind job req-ahead (run_script).");
    await target.progress(id, { queuePosition: 0 });
    const { note, waitingBehind } = relay.job(id).progress ?? {};
    expect(note ?? waitingBehind).toBeUndefined();
  });

  test("the 15 minutes count from the start, not from the queue", async () => {
    const { target, id, state } = await started();
    await target.progress(id, { queuePosition: 1 });
    relay.clock.pass(20 * MINUTE);
    expect(state()).toBe("queued");
    await target.progress(id, { queuePosition: 0 });
    relay.clock.pass(HARD_CEILING_MS - 1);
    expect(relay.phase(id)).toBe("live");
    relay.clock.pass(1);
    expect(state()).toBe("failed");
  });

  test("early progress, then silence: the job ends at 15 minutes", async () => {
    const { target, id } = await started();
    relay.clock.pass(5 * MINUTE - WAIT_LIMIT_MS);
    await target.progress(id, { done: 1 });
    relay.clock.pass(10 * MINUTE);
    const { state, reason } = relay.job(id);
    expect(state).toBe("failed");
    expect(reason).toContain("hit the 15-minute limit; no progress for 10 minutes");
    expect(reason).not.toContain("stopped reporting progress");
    expect(reason).toContain("inspect the file before re-running");
  });

  test("progress near 15 minutes buys two more; silence then ends it, with a cancel", async () => {
    const { target, id, state } = await started();
    relay.clock.pass(HARD_CEILING_MS - WAIT_LIMIT_MS - 1000);
    await target.progress(id, { done: 5 });
    relay.clock.pass(STALL_MS - 1);
    expect(state()).toBe("running");
    expect(relay.phase(id)).toBe("live");
    relay.clock.pass(1);
    expect(state()).toBe("failed");
    for (const words of ["ran for 17 minutes", "stopped reporting progress", "inspect the file"])
      expect(relay.job(id).reason).toContain(words);
    await target.settle();
    expect(target.of("cancel_job")).toHaveLength(1);
  });

  test("a first report past 15 minutes comes too late, even before the check has run", async () => {
    const { target, id, state } = await started();
    relay.clock.skip(HARD_CEILING_MS);
    await target.progress(id, { done: 1 });
    expect(state()).toBe("failed");
    expect(relay.phase(id)).toBe("capped");
  });

  test("nothing runs past 60 minutes from its sending, whatever the progress", async () => {
    const { target, id } = await started();
    for (let done = 0; done < 34; done++) {
      relay.clock.pass(100_000);
      await target.progress(id, { done });
      expect(relay.phase(id)).toBe("live");
    }
    relay.clock.pass(ABSOLUTE_CEILING_MS - WAIT_LIMIT_MS - 34 * 100_000);
    const { state, reason } = relay.job(id);
    expect(state).toBe("failed");
    expect(reason).toContain("ran for 60 minutes");
    expect(reason).toContain("60-minute limit");
    expect(reason).not.toContain("15 minutes");
    expect(reason).toContain("inspect the file before re-running");
  });

  test("a job that started at minute 55 ends at the cap; one never started says so", async () => {
    const late = await started();
    await late.target.progress(late.id, { queuePosition: 1 });
    relay.clock.pass(55 * MINUTE - WAIT_LIMIT_MS);
    await late.target.progress(late.id, { queuePosition: 0 });
    relay.clock.pass(5 * MINUTE);
    const { reason } = relay.job(late.id);
    expect(reason).toContain("ran for 5 minutes after waiting 55 in the queue");
    expect(reason).toContain("60-minute limit, counted from when the call was sent");
    // Only the hour its cancel is kept for retries is left.
    expect(relay.phase(late.id)).toBe("capped");
    expect(relay.clock.waits().filter((ms) => ms > MINUTE)).toEqual([60 * MINUTE]);

    const queued = await relay.running("fileKey=queued");
    await queued.target.progress(queued.id, { queuePosition: 1 });
    relay.clock.pass(ABSOLUTE_CEILING_MS);
    const never = relay.job(queued.id);
    expect(never.state).toBe("failed");
    // The plugin never confirmed that: the outcome is unknown.
    for (const words of ["60 minutes", "not confirmed", "inspect the file before re-running"])
      expect(never.reason).toContain(words);
    expect(never.reason).not.toContain("Nothing was changed");
  });
});

describe("get_job", () => {
  test("shows a running job, waits for its end, and carries a failure as data", async () => {
    jobOf("target", "a");
    const { data } = await relay.getJob({ jobId: "a" });
    expect(data).toMatchObject({ state: "running", elapsedMs: 0 });
    expect(data.message).toContain("Do not re-run");
    expect(data).not.toHaveProperty("paramsHash");
    const waiting = relay.getJob({ jobId: "a", waitMs: 5000 });
    relay.bridge.jobs.settle("a", { type: "run_script", requestId: "a", error: "boom" });
    const failed = await waiting;
    expect(failed.error).toBeUndefined();
    expect(failed.data).toMatchObject({ state: "failed", error: "boom" });
  });

  test("a quiet job reads stalled, which is not a failure; a finished one expires", async () => {
    jobOf("target", "a");
    relay.clock.skip(STALL_MS + 1000);
    const { data } = await relay.getJob({ jobId: "a" });
    expect(data.state).toBe("stalled");
    expect(data.message).toContain("not a failure");
    relay.bridge.jobs.settle("a", { type: "run_script", requestId: "a", data: 1 });
    relay.clock.skip(RETENTION_MS + 1);
    relay.bridge.heartbeat();
    expect(relay.job("a").state).toBe("expired");
  });

  test("lists a file's jobs, departed or found by name, and says which file it used", async () => {
    await relay.plugin("fileKey=only");
    jobOf("only", "here");
    jobOf("gone", "there");
    const listed = async (fileKey: string) => {
      const { data, notice } = await relay.getJob({}, fileKey);
      return { ids: data.jobs.map((job: { jobId: string }) => job.jobId), notice };
    };
    expect(await listed("gone")).toMatchObject({ ids: ["there"] });
    const { ids, notice } = await listed("Not A Key");
    expect(ids).toEqual(["here"]);
    expect(notice).toContain("only");
  });

  test("waits at most five seconds less than the relay's own limit", async () => {
    relay.inside.waitLimitMs = 20_000;
    jobOf("target", "a");
    const waiting = relay.getJob({ jobId: "a", waitMs: 60_000 });
    expect(relay.clock.waits()).toContain(15_000);
    relay.clock.pass(15_000);
    expect((await waiting).data.state).toBe("running");
    expect((await relay.getJob({ jobId: "unknown", waitMs: 5000 })).data.state).toBe("lost");
  });

  test("refuses what it can't read", async () => {
    expect((await relay.getJob({ jobId: "j", requestKey: "k" })).error).toContain(
      "jobId or requestKey, not both"
    );
    expect((await relay.getJob({ requestKey: "k" })).error).toContain("fileKey");
    expect((await relay.bridge.handleLocal("cancel_job", {})).error).toContain("jobId");
    expect([...LOCAL_TOOLS].sort()).toEqual(["cancel_job", "get_job", "list_files"]);
  });
});

describe("cancel_job", () => {
  const CHANGES = {
    created: ["9:1", "9:2"],
    changed: [],
    removed: ["3:3"],
    counts: { created: 2, changed: null, removed: 1 },
    truncated: false,
  };
  const LINE = "\nChanges: created 2, removed 1 (ids: 9:1, 9:2, 3:3) (full list: get_job)";

  test("a confirmed cancel shows at once; the job ends when the script stops", async () => {
    const { target, id } = await relay.running(RUN_1, { code: "1", requestKey: "k" }, CONFIRMS);
    const asked = await relay.cancel(id);
    expect(asked.data).toMatchObject({ state: "running", cancelRequested: true });
    const { data } = await relay.getJob({ jobId: id });
    expect(data).toMatchObject({ state: "stalled", cancelRequested: true });
    expect(data.message).toContain("takes effect at the script's next call into figma.");
    const again = await relay.run({ code: "1", requestKey: "k" });
    expect(again.data).toMatchObject({ jobId: id, duplicate: true, cancelRequested: true });
    await target.reply(id, { ...CANCELLED_ANSWER, error: "Error: Cancelled by request" });
    expect(relay.job(id)).toMatchObject({ state: "cancelled", reason: CANCELLED_MESSAGE });
    const ended = (await relay.getJob({ jobId: id })).data;
    expect(ended).toMatchObject({ state: "cancelled", cancelRequested: true });
  });

  test("a waiting caller hears `running` with the cancel, or the cancelled answer", async () => {
    const slow = await relay.script(RUN_1, undefined, CONFIRMS);
    await relay.cancel(slow.id);
    relay.clock.pass(WAIT_LIMIT_MS);
    expect((await slow.call).data).toMatchObject({ state: "running", cancelRequested: true });
    const quick = await relay.script("fileKey=quick", undefined, CONFIRMS);
    await relay.cancel(quick.id);
    const error = CANCELLED_ANSWER.error + LINE;
    await quick.target.reply(quick.id, { ...CANCELLED_ANSWER, error, changes: CHANGES });
    expect((await quick.call).error).toBe(CANCELLED_MESSAGE + LINE);
    expect((await relay.getJob({ jobId: quick.id })).data).toMatchObject({
      state: "cancelled",
      error: CANCELLED_MESSAGE + LINE,
      changes: CHANGES,
    });
  });

  test("a failed job keeps its change record too", async () => {
    const { target, id, call } = await relay.script();
    await target.reply(id, { error: `boom${LINE}`, changes: CHANGES });
    expect(await call).toMatchObject({ error: `boom${LINE}`, changes: CHANGES });
    const { data } = await relay.getJob({ jobId: id });
    expect(data).toMatchObject({ state: "failed", changes: CHANGES });
  });

  // Edits mixed with another job's: no single undo is known to remove them.
  test.each<[string, object, string]>([
    [
      "released from the queue",
      { unreliable: true, note: "The plugin's note." },
      `${CANCELLED_RELEASED_MESSAGE}\nThe plugin's note.`,
    ],
    [
      "that ran beside a released one",
      { ...CHANGES, unreliable: true, overlapped: true, note: "n" },
      CANCELLED_OVERLAPPED_MESSAGE,
    ],
  ])("a cancelled job %s is not promised a single undo", async (_name, changes, message) => {
    const { target, id, call } = await relay.script(RUN_1, undefined, CONFIRMS);
    await relay.cancel(id);
    await target.reply(id, { ...CANCELLED_ANSWER, changes });
    const { error } = await call;
    expect(error).toStartWith(message);
    expect(error + relay.job(id).reason!).not.toContain("One undo removes");
    expect(relay.job(id).state).toBe("cancelled");
  });

  // The script may have stopped early on relay.cancelled(): a retry must not read as complete.
  test("a script that ends on its own after a cancel says to check its work, on retries too", async () => {
    const params = { code: "1", requestKey: "k" };
    const { target, id, call } = await relay.script(RUN_1, params, CONFIRMS);
    await relay.cancel(id);
    await target.reply(id, { data: { ok: true } });
    expect(await call).toMatchObject({ data: { ok: true }, notice: CANCEL_TOO_LATE_NOTE });
    expect((await relay.cancel(id)).data.message).toContain("there is nothing to cancel");
    const retry = await relay.run(params);
    expect(retry).toMatchObject({
      data: { ok: true, duplicate: true },
      notice: CANCEL_TOO_LATE_NOTE,
    });
    // Beside where the answer came from, when that is not the open file's own run.
    relay.inside.connections.get("target").session = "another-run";
    const { notice } = await relay.run(params);
    expect(notice).toContain(CANCEL_TOO_LATE_NOTE);
    expect(notice).toContain("now held by another run of the plugin");
    const failing = await relay.running("fileKey=other", undefined, CONFIRMS);
    await relay.cancel(failing.id);
    await failing.target.reply(failing.id, { error: "TypeError: x" });
    expect(relay.job(failing.id)).toMatchObject({ state: "failed", note: CANCEL_TOO_LATE_NOTE });
    expect(relay.job(failing.id).response?.error).toBe("TypeError: x");
  });

  // Words prove nothing: a script can throw them after changing the file. Only the code counts.
  test.each(["Cancelled before it started. Nothing was changed.", "Error: Cancelled by request"])(
    "a script's own %j fails the job",
    async (error) => {
      const { target, id } = await relay.running(RUN_1, undefined, CONFIRMS);
      await relay.cancel(id);
      await target.reply(id, { error, code: "tool-error" });
      expect(relay.job(id).state).toBe("failed");
      expect(relay.job(id).reason ?? "").not.toContain("Nothing was changed");
    }
  );

  test("a queued job is removed unstarted", async () => {
    const { target, id } = await relay.running(RUN_1, undefined, CONFIRMS);
    await target.progress(id, { queuePosition: 1 });
    const { data } = await relay.cancel(id);
    expect(data.state).toBe("queued");
    expect(data.message).toContain("Nothing was changed");
    expect(data.message).not.toContain("remain");
    const error = "Cancelled before it started. Nothing was changed.";
    await target.reply(id, { error, code: "not-started" });
    expect(relay.job(id)).toMatchObject({ state: "cancelled", reason: error });
  });

  test("a fileKey that names another file stops the cancel; the job's own does not", async () => {
    const { target, id } = await relay.running(RUN_1, undefined, CONFIRMS);
    const { error } = await relay.cancel(id, "design-b");
    expect(error).toContain('fileKey "target"');
    expect(error).toContain("no cancel was sent");
    expect(target.of("cancel_job")).toEqual([]);
    expect(relay.job(id).cancelRequested).toBeUndefined();
    expect((await relay.cancel(id, " target ")).data.cancelRequested).toBe(true);
  });

  test("one not confirmed in 10 seconds claims nothing until it is", async () => {
    const { target, id } = await relay.running();
    const asked = relay.cancel(id);
    const cancel = await target.id("cancel_job");
    relay.clock.pass(CANCEL_TIMEOUT_MS);
    expect((await asked).data).toEqual({
      jobId: id,
      state: "running",
      message: CANCEL_BUSY_MESSAGE,
    });
    expect((await relay.getJob({ jobId: id })).data).not.toHaveProperty("cancelRequested");
    await target.reply(cancel, { data: { jobId: id, outcome: "cancelled" } }, "cancel_job");
    expect(relay.job(id).cancelRequested).toBe(true);
    await target.reply(id, CANCELLED_ANSWER);
    expect(relay.job(id).state).toBe("cancelled");
  });

  test("a tool that can't stop says so, at once or late, and no cancel is on record", async () => {
    const message = "This tool can't stop mid-way; it will finish.";
    const { target, id } = await relay.running(
      RUN_1,
      undefined,
      onCancel("cannot-stop", { message })
    );
    expect((await relay.cancel(id)).data).toMatchObject({ state: "running", message });
    expect(relay.job(id).cancelRequested).toBeUndefined();
    await target.close();
    const late = await relay.running("fileKey=late");
    const asked = relay.cancel(late.id);
    const cancel = await late.target.id("cancel_job");
    relay.clock.pass(CANCEL_TIMEOUT_MS);
    await asked;
    await late.target.reply(cancel, { data: { outcome: "cannot-stop", message } }, "cancel_job");
    await late.target.reply(late.id, { data: 1 });
    const { state, cancelRequested, note } = relay.job(late.id);
    expect([state, cancelRequested, note]).toEqual(["done", undefined, undefined]);
  });

  test("a plugin that no longer has the job, or is too old to cancel, leaves it running", async () => {
    const { id } = await relay.running(RUN_1, undefined, onCancel("not-running"));
    expect((await relay.cancel(id)).data.state).toBe("running");
    const old = await relay.running("fileKey=old", undefined, ({ type }) =>
      type === "cancel_job" ? { error: "Unknown request type: cancel_job" } : undefined
    );
    expect((await relay.cancel(old.id)).error).toContain("Relaunch it in Figma");
  });

  // Still being written at the timeout: neither sent nor "could not be sent".
  test("one whose write is late may still go out, and then still counts; a failed write can't", async () => {
    const { target, id } = await relay.running(RUN_1, undefined, CONFIRMS);
    const { ws } = target;
    const { send } = ws;
    ws.send = (_frame: string, done: (error?: Error) => void) => done(new Error("write failed"));
    expect((await relay.cancel(id)).error).toContain("could not be sent");
    let writeNow = () => {};
    ws.send = (...args: unknown[]) => (writeNow = () => send.apply(ws, args));
    const asked = relay.cancel(id);
    await target.settle();
    relay.clock.pass(CANCEL_TIMEOUT_MS);
    const { data } = await asked;
    ws.send = send;
    expect(data).toMatchObject({ jobId: id, state: "running" });
    expect(data.message).toContain("may still go out");
    expect(relay.job(id).cancelRequested).toBeUndefined();
    writeNow();
    await target.id("cancel_job");
    await target.settle();
    expect(relay.job(id).cancelRequested).toBe(true);
  });

  test("one cut off by a disconnect is reported as unknown, and still ends the job if it arrived", async () => {
    const { target, id } = await relay.running();
    const asked = relay.cancel(id);
    await target.id("cancel_job");
    await target.close();
    const { data } = await asked;
    expect(data).toMatchObject({ jobId: id, state: "lost" });
    expect(data.message).toContain("not known");
    expect(data).not.toHaveProperty("cancelRequested");
    expect((await relay.cancel(id)).data.state).toBe("lost");
    const back = await relay.plugin(RUN_1);
    await back.hello({ requestId: id });
    expect(relay.phase(id)).toBe("live");
    expect(relay.job(id).cancelRequested).toBeUndefined();
    await back.reply(id, CANCELLED_ANSWER);
    expect(relay.job(id).state).toBe("cancelled");
  });
});

describe("requestKey", () => {
  const KEYED = { code: "1", requestKey: "k" };

  test("the same call again is answered from its job, and sends nothing", async () => {
    const { target, id, call } = await relay.script(RUN_1, KEYED);
    expect(target.received[0].params).toEqual({ code: "1" });
    relay.clock.pass(WAIT_LIMIT_MS);
    await call;
    relay.clock.skip(250);
    const running = await relay.run({ requestKey: "k", code: "1" });
    const elapsedMs = WAIT_LIMIT_MS + 250;
    expect(running.data).toMatchObject({ state: "running", jobId: id, duplicate: true, elapsedMs });
    await target.reply(id, { data: { ok: true } });
    expect((await relay.run(KEYED)).data).toEqual({ ok: true, duplicate: true });
    await target.settle();
    expect(target.of("run_script")).toHaveLength(1);
    // Without a key no call matches another.
    void relay.run();
    void relay.run();
    await target.id("run_script", 2);
  });

  test("a failed job's duplicate still reads as an error, with the plugin's code", async () => {
    const { target, id, call } = await relay.script(RUN_1, KEYED);
    await target.reply(id, NOT_STARTED_ANSWER);
    await call;
    const { error, code } = await relay.run(KEYED);
    expect(code).toBe("not-started");
    for (const words of ["Not run", "duplicate", id]) expect(error).toContain(words);
  });

  test("a key used for another call or by another tool is refused, unsent", async () => {
    const { target, id } = await relay.script(RUN_1, KEYED);
    expect((await relay.run({ code: "2", requestKey: "k" })).error).toBe(
      `requestKey "k" was already used for job ${id} with different parameters. That job is still running: wait for it with get_job, then inspect the file. Use a new requestKey for a different call, or call get_job with jobId ${id}.`
    );
    const search = { query: "1", requestKey: "k" };
    const { error } = await relay.call("search_design_system", search, "target");
    expect(error).toContain(`requestKey "k" was already used for job ${id}`);
    expect(error).toContain("run_script");
    await target.settle();
    expect(target.received).toHaveLength(1);
    // Keys are per file.
    await relay.script("fileKey=other", KEYED);
  });

  test("a disconnected file's jobs are still found by key, trimmed", async () => {
    await relay.plugin("fileKey=other");
    const { target, id, call } = await relay.script("fileKey=FigmaA", KEYED);
    await target.reply(id, { data: "ok" });
    await call;
    await target.close();
    for (const key of ["FigmaA", " FigmaA "]) {
      expect((await relay.run(KEYED, key)).data).toEqual({ duplicate: true, data: "ok" });
      const { data } = await relay.getJob({ requestKey: "k" }, key);
      expect(data).toMatchObject({ jobId: id, state: "done", data: "ok" });
      expect((await relay.getJob(undefined, key)).data.total).toBe(1);
    }
    expect((await relay.run({ code: "2", requestKey: "k" }, "FigmaA")).error).toContain(
      "different parameters"
    );
    expect((await relay.run({ code: "1" }, "FigmaA")).error).toContain("disconnected");
    const none = await relay.getJob({ requestKey: "nope" }, "FigmaA");
    expect(none.data).toMatchObject({ state: "none", requestKey: "nope" });
  });

  test("a lost job's retry says to check get_job and the file before a new key", async () => {
    const id = await relay.lost(RUN_1, KEYED);
    for (const connect of [false, true]) {
      if (connect) await relay.plugin(RUN_1);
      const error = (await relay.run(KEYED)).error!;
      const steps = ["duplicate", `get_job with jobId ${id}`, "inspect the file", "new requestKey"];
      const at = steps.map((words) => error.indexOf(words));
      expect(at).not.toContain(-1);
      expect(at.slice(1)).toEqual(at.slice(1).sort((a, b) => a - b));
      expect(error).toContain("Figma may still be running it");
    }
  });

  test("get_job by key follows a read's rules, and says which file it used", async () => {
    const { target, id, call } = await relay.script("fileKey=target&session=s&durable=1", KEYED);
    await target.reply(id, { data: "ok" });
    await call;
    const stale = await relay.getJob({ requestKey: "k" }, "stale");
    expect(stale.data).toMatchObject({ jobId: id, fileKey: "target" });
    expect(stale.notice).toContain('"stale" is not a connected fileKey');
    // It names one document, so no other file is tried.
    const exact = await relay.getJob({ requestKey: "k" }, "relay-abc123");
    expect(exact.error).toBeUndefined();
    expect(exact.data).toMatchObject({ state: "none", requestKey: "k" });
    // Nor for a departed durable key.
    await (await relay.plugin("fileKey=k-a&session=sa&durable=1")).close();
    const departed = await relay.getJob({ requestKey: "k" }, "k-a");
    expect(departed.error).toContain("disconnected");
  });

  // The only open file may not be the one the first call edited.
  test("a keyed edit with no fileKey is refused while another file's job holds the key", async () => {
    const first = await relay.script("fileKey=first", KEYED);
    await first.target.close();
    const second = await relay.plugin("fileKey=second", () => ({ data: "ok" }));
    expect((await relay.call("run_script", { code: "1", requestKey: "free" })).data).toBe("ok");
    const unnamed = () => relay.call("run_script", KEYED);
    const lost = (await unnamed()).error;
    expect(lost).toContain(`job ${first.id}`);
    expect(lost).toContain("may still");
    const back = await relay.plugin("fileKey=first");
    const other = { query: "x", requestKey: "s" };
    void relay.call("search_design_system", other, "first");
    await back.reply(await back.id("search_design_system"), { data: [] }, "search_design_system");
    await back.close();
    const { error } = await unnamed();
    for (const words of ['(fileKey "first")', "nothing was sent", 'fileKey "first"'])
      expect(error).toContain(words);
    expect(second.received).toHaveLength(1);
    // With the file named it runs there, and a search edits nothing, so it always may.
    expect((await relay.run(KEYED, "second")).data).toBe("ok");
    expect((await relay.call("search_design_system", other)).data).toBe("ok");
  });

  test("an expired key runs again, and the new job owns it", async () => {
    let answer = "one";
    const target = await relay.plugin(RUN_1, () => ({ data: answer }));
    const first = await relay.run(KEYED);
    relay.clock.skip(RETENTION_MS + 1);
    relay.bridge.heartbeat();
    expect(relay.job(first.requestId).state).toBe("expired");
    answer = "two";
    const second = await relay.run(KEYED);
    expect(second.data).toBe("two");
    expect(second.requestId).not.toBe(first.requestId);
    expect((await relay.run(KEYED)).data).toEqual({ duplicate: true, data: "two" });
    expect(target.received).toHaveLength(2);
  });

  // import_html_layers' tree differs when an image fails to load: its handler hashes the
  // agent's own parameters instead.
  test("a hash the handler supplies decides duplicates, and never reaches the plugin", async () => {
    const target = await relay.plugin(`${RUN_1}&pluginVersion=${VERSION}`, () => ({
      data: { n: 1 },
    }));
    const send = (layers: object, hash: string, requestKey?: string) =>
      relay.call("import_html_layers", { layers, relayParamsHash: hash, requestKey }, "target");
    const [a, b] = ["a".repeat(64), "b".repeat(64)];
    const layers = { type: "FRAME", relayImages: { i0: "AA==" } };
    await send(layers, a, "k");
    expect((await send({ type: "FRAME" }, a, "k")).data).toEqual({ n: 1, duplicate: true });
    expect((await send({ type: "FRAME" }, b, "k")).error).toContain("with different parameters");
    await send({ type: "FRAME" }, a);
    expect(target.received.map(({ params }) => params)).toEqual([
      { layers },
      { layers: { type: "FRAME" } },
    ]);
  });
});
