import { describe, expect, test } from "bun:test";
import { WebSocket } from "ws";
import { Bridge, CANCEL_TIMEOUT_MS, LOST_PENDING_RETENTION_MS } from "./bridge.js";
import { RELAUNCHED_REASON } from "./job-messages.js";
import { ABSOLUTE_CEILING_MS, HARD_CEILING_MS, JobStore, RETENTION_MS, STALL_MS } from "./jobs.js";
import { searchAcrossFiles } from "./search/index.js";
import {
  CANCELLED_ANSWER,
  NOT_STARTED_ANSWER,
  onCancel,
  type Plugin,
  RUN_1,
  RUN_2,
  useRelay,
} from "./testing/live.js";

const MINUTE = 60_000;
const relay = useRelay();
const KEYED = { code: "1", requestKey: "k" };
const ENDS_FIRST = /may still be running it: .*relaunching the plugin.*inspect the file/;
const state = (id: string) => relay.job(id).state;
/** The jobs a plugin was asked to stop. */
const asked = (plugin: Plugin) => plugin.of("cancel_job").map(({ params }) => params.jobId);
/** That a text names some steps in this order. */
const inOrder = (text: string, ...steps: string[]) => {
  const at = steps.map((words) => text.indexOf(words));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};
/** As when a socket is closing and its close has not arrived: a new one takes its place. */
const closing = ({ ws }: Plugin) => {
  Object.defineProperty(ws, "readyState", { configurable: true, get: () => WebSocket.CLOSING });
  ws.close = () => {};
};
/** A script lost for more than five minutes: its run may still be asked to stop. */
const expired = async (query = RUN_1, params?: object) => {
  const id = await relay.lost(query, params);
  relay.clock.pass(LOST_PENDING_RETENTION_MS);
  expect(relay.phase(id)).toBe("expired");
  return id;
};

describe("a job whose plugin disconnected", () => {
  test("reads lost, never failed, and its caller is told how to follow it", async () => {
    const { target, id, call } = await relay.script();
    await target.close();
    expect(state(id)).toBe("lost");
    expect(relay.job(id).reason).toContain("Plugin disconnected");
    expect((await call).error).toEndWith(
      `(job ${id}; call get_job: it may still finish if the plugin reconnects)`
    );
  });

  // A read can run before an edit under way ends, and a copy can answer under the same key.
  test("tells a quick edit's caller it may still finish, and a read's nothing more", async () => {
    const target = await relay.plugin(RUN_1);
    const [edit, read] = [relay.call("create_frame", {}, "target"), relay.read("target")];
    await target.settle();
    await target.close();
    for (const words of [
      "may still finish",
      "Before retrying",
      "make sure it has ended",
      "not a copy",
    ])
      expect((await edit).error).toContain(words);
    expect((await read).error).toMatch(/^Plugin disconnected: [^.]*$/);
  });

  test("is taken back by its run's hello, progress or answer, as often as it drops", async () => {
    const id = await relay.lost();
    const second = await relay.plugin(RUN_1);
    await second.progress(id, {});
    await second.hello();
    expect(state(id)).toBe("lost");
    await second.hello({ requestId: id }, "garbage", { type: "run_script" }, { requestId: "x" });
    expect(state(id)).toBe("running");
    expect(relay.job(id).reason ?? relay.job("x")).toBeUndefined();
    await second.close();
    expect(state(id)).toBe("lost");
    // Sent just before the drop, a call can start after the hello that left it out.
    const third = await relay.plugin(RUN_1);
    await third.progress(id, { done: 3 });
    expect(relay.job(id)).toMatchObject({ state: "running", progress: { done: 3 } });
    // Its five-minute window is over with: nothing ends it but its own limits.
    relay.clock.pass(LOST_PENDING_RETENTION_MS);
    expect(relay.phase(id)).toBe("live");
    await third.close();
    const fourth = await relay.plugin(RUN_1);
    await fourth.reply(id, { data: "late" });
    expect(relay.job(id)).toMatchObject({ state: "done", response: { data: "late" } });
    // A kept answer sent again changes nothing, and neither does a hello.
    await fourth.reply(id, { error: "different" });
    await fourth.hello({ requestId: id });
    expect(relay.job(id)).toMatchObject({ state: "done", response: { data: "late" } });
  });

  test.each<[string, (plugin: Plugin, id: string) => Promise<void>]>([
    ["answer", (plugin, id) => plugin.reply(id, { data: "too late" })],
    ["hello", (plugin, id) => plugin.hello({ requestId: id })],
    ["progress", (plugin, id) => plugin.progress(id, { done: 1 })],
  ])(
    "past five minutes no %s takes it back, whether or not the timer ran",
    async (_name, speak) => {
      for (const wait of [relay.clock.pass, relay.clock.skip]) {
        const id = await relay.lost();
        wait(LOST_PENDING_RETENTION_MS + 1000);
        const back = await relay.plugin(RUN_1);
        await speak(back, id);
        expect(state(id)).toBe("lost");
        expect(relay.job(id).response).toBeUndefined();
        await back.close();
      }
    }
  );

  test("a place in line in the hello is its state; a released one no longer runs the queue", async () => {
    const { target, id } = await relay.script();
    await target.progress(id, { queuePosition: 2 });
    await target.close();
    const back = await relay.plugin(RUN_1);
    await back.hello({ requestId: id });
    expect(state(id)).toBe("queued");
    await back.hello({ requestId: id, queuePosition: 1 });
    expect(relay.job(id)).toMatchObject({ state: "queued", progress: { queuePosition: 1 } });
    await back.close();
    const again = await relay.plugin(RUN_1);
    await again.hello({ requestId: id, queuePosition: 0, released: true });
    expect(state(id)).toBe("running");
    expect(relay.job(id).ranFrom).toBeDefined();
    expect(relay.inside.fileJobs("target")).toEqual({ queued: 0 });
  });

  test("a cancel already sent settles it as cancelled, before or after it is taken back", async () => {
    for (const hello of [false, true]) {
      const { target, id } = await relay.script(RUN_1, undefined, onCancel("cancelled"));
      await relay.cancel(id);
      await target.close();
      const back = await relay.plugin(RUN_1);
      if (hello) await back.hello({ requestId: id });
      await back.reply(id, CANCELLED_ANSWER);
      expect(state(id)).toBe("cancelled");
      await back.close();
    }
  });

  test("acknowledges tracked answers, resent ones too, to a panel that asks", async () => {
    const { target, id } = await relay.script(`${RUN_1}&settledAcks=1`);
    await target.reply(id, { data: "ok" });
    await target.reply(id, { data: "ok" });
    void relay.read("target");
    await target.reply(await target.id("get_node"), { data: 1 }, "get_node");
    const ack = { type: "relay-settled", jobId: id };
    expect(target.of("relay-settled")).toEqual([ack, ack]);
    const plain = await relay.script("fileKey=plain");
    await plain.target.reply(plain.id, { data: "ok" });
    expect(plain.target.of("relay-settled")).toEqual([]);
  });

  // The plugin may still answer it, and a keyed retry must find it.
  test("is not dropped by the per-file limit while it can be recovered", () => {
    const bridge = new Bridge(undefined, new JobStore({ perFileLimit: 1, maxRecords: 1 }));
    const { jobs } = bridge;
    const add = (jobId: string) =>
      jobs.create({ jobId, tool: "t", fileKey: "f", fileName: "F", paramsHash: "", preview: "" });
    add("j1");
    jobs.fail("j1", "lost", "Plugin disconnected");
    (bridge as any).calls.set("j1", { id: "j1", phase: "lost" });
    add("j2");
    jobs.settle("j2", { type: "t", requestId: "j2", data: 1 });
    jobs.sweep();
    expect(jobs.get("j1")?.state).toBe("lost");
    (bridge as any).calls.delete("j1");
    jobs.sweep();
    expect(jobs.get("j1")).toBeUndefined();
    expect(jobs.get("j2")?.state).toBe("done");
    bridge.close();
  });
});

describe("whose job it is", () => {
  // Another file, another run, or an older plugin that sends no session.
  test.each(["fileKey=other&session=s1&durable=1", RUN_2, "fileKey=target&durable=1"])(
    "%s neither takes back nor settles another run's lost job",
    async (query) => {
      const id = await relay.lost();
      const stranger = await relay.plugin(query);
      await stranger.hello({ requestId: id });
      await stranger.progress(id, { done: 1 });
      await stranger.reply(id, { data: "not mine" });
      expect(state(id)).toBe("lost");
      expect(relay.phase(id)).toBe("lost");
      await stranger.close();
      const back = await relay.plugin(RUN_1);
      await back.reply(id, { data: "mine" });
      expect(state(id)).toBe("done");
    }
  );

  // A relaunch and a copy in another window look the same: the job says so at once.
  test("a new run's hello marks the file's lost jobs, and no other file's", async () => {
    const [id, other] = [await relay.lost(), await relay.lost("fileKey=other&session=s1")];
    const next = await relay.plugin(RUN_2);
    await next.hello();
    expect(relay.job(id).reason).toBe(RELAUNCHED_REASON);
    expect(relay.phase(id)).toBe("lost");
    expect(relay.job(other).reason).toContain("Plugin disconnected");
    const { data } = await relay.getJob({}, "target");
    expect(data.jobs).toMatchObject([{ jobId: id, otherRun: true }]);
  });

  test("a run's own reconnect keeps a job still pending on its closing socket", async () => {
    const { target, id, call } = await relay.script();
    closing(target);
    const next = await relay.plugin(RUN_1);
    await next.hello();
    await next.progress(id, { done: 1 });
    // The replaced socket's late frames never take the job back, or its close would lose it.
    await target.hello({ requestId: id });
    await target.progress(id, { done: 2 });
    await target.close();
    expect(relay.phase(id)).toBe("live");
    await next.reply(id, { data: "kept" });
    expect((await call).data).toBe("kept");
  });

  test("the new socket's hello puts such a job in its place in line, its 15 minutes with it", async () => {
    const { target, id } = await relay.script();
    await target.progress(id, { queuePosition: 2 });
    closing(target);
    const next = await relay.plugin(RUN_1);
    relay.clock.pass(20 * MINUTE);
    await next.hello({ requestId: id, queuePosition: 3 });
    expect(relay.job(id)).toMatchObject({ state: "queued", progress: { queuePosition: 3 } });
    await next.hello({ requestId: id, queuePosition: 0 });
    expect(relay.job(id)).toMatchObject({ state: "running", ranFrom: Date.now() });
    expect(relay.job(id).progress?.queuePosition).toBeUndefined();
    relay.clock.pass(HARD_CEILING_MS - 1);
    expect(relay.phase(id)).toBe("live");
    relay.clock.pass(1);
    expect(state(id)).toBe("failed");
  });

  test("a new run that beats the old socket's close can't take the job, nor get its cancel", async () => {
    const { target, id } = await relay.script();
    closing(target);
    const older = await relay.plugin("fileKey=target&durable=1");
    expect(relay.phase(id)).toBe("live");
    await relay.cancel(id, "target");
    await older.settle();
    expect(older.of("cancel_job")).toEqual([]);
    closing(older);
    const next = await relay.plugin(RUN_2);
    expect(relay.job(id)).toMatchObject({ state: "lost", reason: RELAUNCHED_REASON });
    await next.hello({ requestId: id });
    expect(relay.phase(id)).toBe("lost");
  });
});

describe("limits across a drop", () => {
  test("a silent job still ends at 15 minutes, and a late first report can't revive it", async () => {
    for (const speak of ["hello", "progress"] as const) {
      const { target, id } = await relay.script();
      relay.clock.pass(HARD_CEILING_MS - 1000);
      await target.close();
      const back = await relay.plugin(RUN_1);
      if (speak === "hello") await back.hello({ requestId: id });
      relay.clock.skip(1000);
      if (speak === "progress") await back.progress(id, { done: 1 });
      relay.clock.pass(0);
      expect(state(id)).toBe("failed");
      expect(relay.job(id).reason).toContain("exceeded 15 minutes");
      await back.close();
    }
  });

  test("one that was reporting gets two more minutes from its return, once", async () => {
    const { target, id } = await relay.script();
    relay.clock.pass(HARD_CEILING_MS - 30_000);
    await target.progress(id, { done: 1 });
    relay.clock.pass(29_000);
    await target.close();
    const back = await relay.plugin(RUN_1);
    relay.clock.skip(2000);
    await back.hello({ requestId: id });
    relay.clock.pass(STALL_MS - 2000);
    expect(relay.phase(id)).toBe("live");
    relay.clock.pass(STALL_MS);
    expect(state(id)).toBe("failed");
    expect(relay.job(id).reason).toMatch(/15-minute limit|stopped reporting progress/);
  });

  // Lost just now, and sent an hour ago: its cap passed meanwhile.
  test.each<[string, (plugin: Plugin, id: string) => Promise<void>, RegExp]>([
    [
      "answer",
      (plugin, id) => plugin.reply(id, { data: 1 }),
      /answer arrived after the 60-minute limit/,
    ],
    ["hello", (plugin, id) => plugin.hello({ requestId: id }), /60-minute limit/],
    [
      "place in line",
      (plugin, id) => plugin.hello({ requestId: id, queuePosition: 2 }),
      /^Waited in the queue.*may still be running it/,
    ],
  ])("past the 60-minute cap an %s ends the job failed", async (word, speak, reason) => {
    const id = await relay.lost();
    const back = await relay.plugin(RUN_1);
    relay.age(id);
    await speak(back, id);
    await back.settle();
    expect(relay.job(id)).toMatchObject({ state: "failed", reason: expect.stringMatching(reason) });
    if (word === "answer") {
      // When it started is not known, so no running time is made up.
      expect(relay.job(id).reason).not.toContain("ran for");
      return expect(relay.phase(id)).toBeUndefined();
    }
    expect(asked(back)).toEqual([id]);
    // That cancel may be lost with its socket: the run is asked again on the next one.
    await back.close();
    const again = await relay.plugin(RUN_1);
    await again.hello({ requestId: id });
    await again.progress(id, { done: 2 });
    expect(asked(again)).toEqual([id]);
  });

  test("after an answer past the cap, the lost script is over and its key is free again", async () => {
    const id = await relay.lost(RUN_1, KEYED);
    const back = await relay.plugin(RUN_1);
    relay.age(id);
    await back.reply(id, { data: 1 });
    const repeat = await relay.run(KEYED);
    expect(repeat.error).toContain("60-minute limit");
    expect(repeat.error).not.toContain("may still be running");
    relay.clock.skip(RETENTION_MS + 1);
    relay.bridge.heartbeat();
    void relay.run(KEYED);
    expect(await back.id()).not.toBe(id);
  });

  test("an answer past the cap ends a live job too, and says the script ended", async () => {
    const { target, id, call } = await relay.script(RUN_1, KEYED);
    relay.clock.skip(ABSOLUTE_CEILING_MS);
    await target.reply(id, { data: { ok: true } });
    expect(state(id)).toBe("failed");
    for (const error of [(await call).error, (await relay.run(KEYED)).error]) {
      expect(error).toContain("60-minute limit");
      expect(error).not.toContain("relaunch");
    }
  });

  test("work reported after the cap by a job last seen queued is not called queueing", async () => {
    for (const lost of [true, false]) {
      const { target, id } = await relay.script();
      await target.progress(id, { queuePosition: 1 });
      if (lost) await target.close();
      else closing(target);
      const back = await relay.plugin(RUN_1);
      relay.age(id);
      await back.progress(id, { done: 5 });
      await back.settle();
      expect(state(id)).toBe("failed");
      expect(relay.job(id).reason).toContain("60-minute limit");
      expect(relay.job(id).reason).not.toMatch(/Waited in the queue|ran for 0 minutes/);
      expect(asked(back)).toEqual([id]);
      await back.close();
    }
  });
});

// Past recovery the answer is no longer wanted, but the script may run on: it is asked to stop
// at its cap.
describe("a job past its recovery window", () => {
  test("that reports in is asked to stop at its cap, once per socket", async () => {
    const id = await expired();
    const stranger = await relay.plugin("fileKey=target&durable=1");
    await stranger.progress(id, { done: 1 });
    expect(relay.inside.calls.get(id).timer).toBeUndefined();
    await stranger.close();
    const back = await relay.plugin(RUN_1);
    await back.hello({ requestId: id });
    expect(asked(back)).toEqual([]);
    relay.clock.pass(ABSOLUTE_CEILING_MS - LOST_PENDING_RETENTION_MS);
    await back.settle();
    expect(asked(back)).toEqual([id]);
    expect(state(id)).toBe("failed");
    await back.progress(id, { done: 2 });
    expect(asked(back)).toEqual([id]);
  });

  test("and whose cap passed while it was away is asked when it returns, for an hour", async () => {
    const id = await expired();
    const back = await relay.plugin(RUN_1);
    await back.hello({ requestId: id });
    await back.close();
    relay.clock.pass(ABSOLUTE_CEILING_MS - LOST_PENDING_RETENTION_MS);
    expect(state(id)).toBe("failed");
    // A copy's hello leaves the old run's jobs to that run.
    const copy = await relay.plugin(RUN_2);
    await copy.hello();
    await copy.close();
    const again = await relay.plugin(RUN_1);
    await again.hello({ requestId: id });
    expect(asked(again)).toEqual([id]);
    relay.clock.pass(60 * MINUTE);
    expect(relay.phase(id)).toBeUndefined();
  });

  test("is left alone once it has answered", async () => {
    const id = await expired();
    const back = await relay.plugin(RUN_1);
    await back.hello({ requestId: id });
    await back.reply(id, { data: "finished" });
    expect(relay.phase(id)).toBeUndefined();
    relay.clock.pass(ABSOLUTE_CEILING_MS);
    await back.settle();
    expect(asked(back)).toEqual([]);
  });

  test("that worked and left again: its cap's reason claims neither a queue nor a cancel", async () => {
    const { target, id } = await relay.script();
    await target.progress(id, { queuePosition: 1 });
    await target.close();
    relay.clock.pass(LOST_PENDING_RETENTION_MS);
    const back = await relay.plugin(RUN_1);
    await back.progress(id, { done: 1 });
    await back.close();
    relay.clock.pass(ABSOLUTE_CEILING_MS);
    const { reason } = relay.job(id);
    expect(state(id)).toBe("failed");
    expect(reason).toContain("had started");
    expect(reason).not.toMatch(/asked to stop|Waited in the queue/);
    expect(reason).toMatch(ENDS_FIRST);
  });
});

describe("the plugin's word on a job its ceiling ended", () => {
  const capped = async () => {
    const { target, id } = await relay.script();
    await target.progress(id, { queuePosition: 1 });
    await target.progress(id, { queuePosition: 0 });
    relay.clock.skip(ABSOLUTE_CEILING_MS);
    relay.clock.pass(0);
    expect(relay.job(id).reason).toContain("ran for");
    return { target, id };
  };

  test("that it never started corrects the reason", async () => {
    const { target, id } = await capped();
    await target.reply(id, NOT_STARTED_ANSWER);
    const { error } = NOT_STARTED_ANSWER;
    expect(relay.job(id)).toMatchObject({ state: "failed", response: { error } });
    expect(relay.job(id).reason).toStartWith("Not run");
    expect(relay.phase(id)).toBeUndefined();
    // Also when it is the first word, on a job still queued.
    const queued = await relay.script("fileKey=queued");
    await queued.target.progress(queued.id, { queuePosition: 1 });
    relay.clock.skip(ABSOLUTE_CEILING_MS);
    await queued.target.reply(queued.id, NOT_STARTED_ANSWER);
    expect(state(queued.id)).toBe("failed");
    expect(JSON.stringify(relay.job(queued.id))).toContain("Not run");
    expect(JSON.stringify(relay.job(queued.id))).not.toContain("ran for");
  });

  // A script can throw the same words, and other replies name some other call.
  test.each<[string, object, string | undefined]>([
    ["a script's own words", { error: "Not run: x" }, undefined],
    ["a tool error's words", { error: "Not run: x", code: "tool-error" }, undefined],
    ["a reply of another type", { error: "Not run: x", code: "not-started" }, "get_node"],
  ])("%s do not", async (_name, reply, type) => {
    const { target, id } = await capped();
    await target.reply(id, reply, type);
    const { reason, endedAt } = relay.job(id);
    expect(reason).toContain("ran for");
    expect([relay.phase(id), endedAt]).toEqual(
      type ? ["capped", undefined] : [undefined, Date.now()]
    );
  });

  test("another run's word does not count either", async () => {
    const { target, id } = await capped();
    await target.close();
    const other = await relay.plugin("fileKey=target&durable=1");
    await other.reply(id, NOT_STARTED_ANSWER);
    expect(relay.phase(id)).toBe("capped");
    expect(relay.job(id).reason).toContain("ran for");
  });
});

// Run 1 lost its job, a copy of the file took the key, and run 1 came back under one of its own.
describe("a run that was given a new key", () => {
  const rekeyed = async (params?: object, answer?: object) => {
    const { target, id, call } = await relay.script(`${RUN_1}&settledAcks=1`, params);
    if (answer) await target.reply(id, answer);
    await target.close();
    await call;
    const copy = await relay.plugin(RUN_2);
    await copy.hello();
    const refused = await relay.plugin(RUN_1);
    await refused.closed;
    expect(refused.of("relay-rekey")).toHaveLength(1);
    const own = "fileKey=target-w1&session=s1&durable=0&keyReason=duplicate&settledAcks=1";
    return { id, copy, moved: await relay.plugin(own) };
  };

  test("settles its job from there; the refused socket and the copy could not", async () => {
    const { id, copy, moved } = await rekeyed();
    await copy.hello({ requestId: id });
    expect(relay.job(id)).toMatchObject({ state: "lost", reason: RELAUNCHED_REASON });
    await moved.reply(id, { data: "recovered" });
    expect(state(id)).toBe("done");
    expect(moved.of("relay-settled")).toHaveLength(1);
  });

  test("is shown, cancelled and capped there; a cancel naming the copy is not sent", async () => {
    const { id, copy, moved } = await rekeyed();
    await moved.hello({ requestId: id });
    expect(relay.inside.fileJobs("target-w1").running?.jobId).toBe(id);
    expect(relay.inside.fileJobs("target").running).toBeUndefined();
    for (const wrong of ["target", relay.job(id).fileName]) {
      const { error } = await relay.cancel(id, wrong);
      expect(error).toContain("no cancel was sent");
      expect(error).toContain('pass fileKey "target-w1", or none');
    }
    await moved.settle();
    expect([...asked(moved), ...asked(copy)]).toEqual([]);
    const right = relay.cancel(id, "target-w1");
    const cancel = await moved.id("cancel_job");
    await moved.reply(cancel, { data: { jobId: id, outcome: "cancelled" } }, "cancel_job");
    expect((await right).data).toMatchObject({ jobId: id, cancelRequested: true });
    relay.clock.pass(HARD_CEILING_MS);
    await Promise.all([moved.settle(), copy.settle()]);
    expect(asked(moved)).toEqual([id, id]);
    expect(asked(copy)).toEqual([]);
  });

  test("gets its cancel there when its first word comes after the cap", async () => {
    const { id, copy, moved } = await rekeyed();
    relay.age(id);
    await moved.hello({ requestId: id });
    await copy.settle();
    expect(state(id)).toBe("failed");
    expect(asked(moved)).toEqual([id]);
    expect(asked(copy)).toEqual([]);
  });

  test("has its jobs listed there, and each row says whose it is", async () => {
    const { id, copy } = await rekeyed();
    void relay.run({ code: "2" });
    const second = await copy.id();
    const rows = async (key?: string) =>
      (await relay.getJob({}, key)).data.jobs.map((row: any) => [
        row.jobId,
        row.fileKey,
        row.otherRun,
      ]);
    expect(await rows("target")).toEqual([[second, "target", undefined]]);
    expect(await rows("target-w1")).toEqual([[id, "target-w1", undefined]]);
    expect(await rows()).toEqual([...(await rows("target")), ...(await rows("target-w1"))]);
  });

  // Usable the moment it connects: a keyed retry there must never run the edit again.
  test.each([false, true])(
    "has its jobs found under the new key before it says anything (finished: %p)",
    async (finished) => {
      const answer = finished ? { data: { ok: true } } : undefined;
      const { id, moved } = await rekeyed(KEYED, answer);
      expect((await relay.getJob({ requestKey: "k" }, "target-w1")).data.jobId).toBe(id);
      expect((await relay.getJob({ jobId: id })).data.fileKey).toBe("target-w1");
      const retry = await relay.run(KEYED, "target-w1");
      expect(retry.requestId).toBe(id);
      if (finished) expect(retry.data).toEqual({ ok: true, duplicate: true });
      else expect(retry.error).toContain("duplicate");
      await moved.settle();
      expect(moved.of("run_script")).toEqual([]);
    }
  );

  // One request answered only from the record, for a tool that must not start work.
  test("answers a storedOnly call from the record, labelled with its new key", async () => {
    const stored = { exact: true, storedOnly: true };
    await relay.plugin(RUN_1).then((plugin) => plugin.close());
    const miss = await relay.run({ code: "1", requestKey: "nope" }, "target", stored);
    expect(miss.code).toBe("no-stored-job");
    const { moved, copy } = await rekeyed(KEYED, { data: { ok: true } });
    const hit = await relay.run(KEYED, "target", stored);
    expect(hit).toMatchObject({ fileKey: "target-w1", data: { ok: true, duplicate: true } });
    expect(hit.notice).toContain('"target-w1"');
    expect((await relay.getJob({ requestKey: "k" }, "target")).notice).toContain('"target-w1"');
    expect((await relay.getJob({ requestKey: "k" }, "target-w1")).notice).toBeUndefined();
    expect([...moved.of("run_script"), ...copy.of("run_script")]).toEqual([]);
  });
});

describe("stored answers and copies of a file", () => {
  /** A finished search by run 1 of a file named Acme, whose key run 2 then took. */
  const params = { query: "button", requestKey: "k" };
  const hits = { results: [], searched: ["current page"] };
  const named = (query: string) => `${query}&fileName=Acme`;

  test("stored hits are said to be another run's once it holds their key", async () => {
    const search = (fileKey: string) =>
      searchAcrossFiles(
        {
          listFiles: async () => relay.bridge.listConnectedFiles(true),
          send: (sent, key, how) => relay.call("search_design_system", sent, key, how),
        },
        { ...params, fileKey }
      );
    const target = await relay.plugin(named(RUN_1), () => ({ data: hits }));
    for (let i = 0; i < 2; i++) expect((await search("target")).notice).toBeUndefined();
    const id = target.of("search_design_system")[0].requestId;
    await target.close();
    expect((await search("target")).notice).toBeUndefined();
    const copy = await relay.plugin(named(RUN_2));
    for (const key of ["target", "Acme"]) {
      const { duplicate, notice } = await search(key);
      expect(duplicate).toBe(true);
      expect(notice).toContain(`job ${id}`);
      expect(notice).toContain("another run of the plugin");
      expect(notice).not.toContain("next time");
    }
    expect((await relay.call("search_design_system", params, "Acme")).session).toBe("s1");
    // Held to the run that has the key now, it is refused rather than answered by run 1.
    const pinned = await relay.call("search_design_system", params, "target", {
      exact: true,
      session: "s2",
    });
    expect(pinned.error).toContain("another plugin session");
    expect(copy.received).toEqual([]);
  });

  test("a retry by name is labelled with the file whose run answered, not the copy", async () => {
    const target = await relay.plugin(named(RUN_1), () => ({ data: hits }));
    const { requestId } = await relay.call("search_design_system", params, "target");
    await target.close();
    const copy = await relay.plugin(named(RUN_2));
    await (
      await relay.plugin(named(RUN_1))
    ).closed;
    const own = "fileKey=target-w1&session=s1&durable=0&keyReason=duplicate";
    await (await relay.plugin(named(own))).close();
    const retry = await relay.call("search_design_system", params, "Acme");
    expect(retry.data).toEqual({ ...hits, duplicate: true });
    expect(retry).toMatchObject({ fileKey: "target-w1", session: "s1" });
    expect(retry.notice).toContain(`job ${requestId}`);
    expect(retry.notice).toContain('"target-w1"');
    expect(retry.notice).not.toContain('Pass fileKey "target" next time');
    expect(relay.bridge.getActivity().recent()[0].fileKey).toBe("target-w1");
    expect(copy.received).toEqual([]);
  });

  // The import tool's own lookup: this key and this tool, or nothing.
  test("get_job for one tool's stored job is exact, and marks nothing else read", async () => {
    const target = await relay.plugin(named(RUN_1), () => ({ data: { ok: 1 } }));
    const layers = { layers: { type: "FRAME" }, requestKey: "k" };
    const { requestId: id } = await relay.call("import_html_layers", layers, "target");
    const record = relay.record(id);
    record.delivered = undefined;
    const key = { requestKey: "k" };
    const lookup = async (file: string, storedJobOf: string) => {
      const how = [undefined, { storedJobOf }] as const;
      const { data } = await relay.follower.sendWithParams("get_job", undefined, key, file, ...how);
      return (data as { state: string }).state;
    };
    expect(await lookup("typo", "import_html_layers")).toBe("none");
    expect(await lookup("Acme", "import_html_layers")).toBe("none");
    expect(await lookup("target", "render_diagram")).toBe("none");
    expect(record.delivered).toBeFalsy();
    expect(await lookup("target", "import_html_layers")).toBe("done");
    expect(record.delivered).toBe(true);
    const notices = async () => [
      (await relay.getJob(key, "target")).notice,
      (await relay.getJob({ jobId: id })).notice,
    ];
    expect(await notices()).toEqual([undefined, undefined]);
    await target.close();
    await relay.plugin(named(RUN_2));
    for (const notice of await notices()) expect(notice).toContain("another run of the plugin");
  });

  // A copy lacks the job's edits: finding them missing there must not lead to a retry.
  test("every word on a job of unknown outcome has the open file checked for a copy", async () => {
    const id = await relay.lost(RUN_1, KEYED);
    await (await relay.plugin(RUN_2)).hello();
    const { reason, message } = (await relay.getJob({ jobId: id })).data;
    const unknown = (await relay.getJob({ jobId: "gone" })).data.reason;
    for (const text of [reason, message, unknown, (await relay.run(KEYED)).error])
      expect(text).toContain("not a copy of it");
  });
});

describe("which results are kept", () => {
  const unread = (count: number) => {
    const { jobs } = relay.bridge;
    const add = (jobId: string) =>
      jobs.create({
        ...{ jobId, tool: "run_script", fileKey: "target", fileName: "T" },
        ...{ paramsHash: "h", preview: "p" },
      });
    const settle = (requestId: string) => jobs.settle(requestId, { type: "t", requestId, data: 1 });
    for (let i = 0; i < count; i++) {
      add(`unread-${i}`);
      settle(`unread-${i}`);
    }
    return { add, settle };
  };

  test("a result handed over, directly or to a waiting get_job, drops no unread one", async () => {
    const { add, settle } = unread(120);
    const { target, id, call } = await relay.script();
    await target.reply(id, { data: { ok: true } });
    expect((await call).data).toEqual({ ok: true });
    add("waited");
    const got = relay.getJob({ jobId: "waited", waitMs: 5000 });
    settle("waited");
    expect((await got).data).toMatchObject({ state: "done", data: 1 });
    expect(relay.job("unread-0").response).toBeDefined();
  });

  test("only an answer that shows the stored outcome marks it read", async () => {
    let answer: object = { data: 1 };
    await relay.plugin(RUN_1, () => answer);
    const finish = async (requestKey: string, body: object) => {
      answer = body;
      const { requestId } = await relay.run({ code: "1", requestKey });
      const record = relay.record(requestId);
      record.delivered = undefined;
      return record;
    };
    const [good, bad] = [await finish("good", { data: 1 }), await finish("bad", { error: "boom" })];
    const retry = (requestKey: string, code = "1", how?: object) =>
      relay.run({ code, requestKey }, "target", how);
    expect((await retry("good", "2")).error).toContain("different parameters");
    good.session = "earlier";
    const pin = { exact: true, session: "s1" };
    expect((await retry("good", "1", pin)).error).toContain("another plugin session");
    expect(good.delivered).toBeFalsy();
    good.session = "s1";
    expect((await retry("good", "1", pin)).data).toMatchObject({ duplicate: true });
    expect((await retry("bad")).error).toContain("boom");
    expect([good.delivered, bad.delivered]).toEqual([true, true]);
  });

  test("a job whose result was dropped still answers its retry, and nothing is sent", async () => {
    const { target, id, call } = await relay.script(RUN_1, KEYED);
    await target.reply(id, { data: { ok: true } });
    await call;
    relay.inside.jobs.dropResult(relay.record(id));
    const dropped = { state: "done", jobId: id, resultDropped: true, duplicate: true };
    expect((await relay.run(KEYED)).data).toMatchObject(dropped);
    expect((await relay.getJob({ jobId: id })).data.message).toContain("no longer kept");
    await target.settle();
    expect(target.of("run_script")).toHaveLength(1);
  });
});

describe("what comes before a re-run", () => {
  test("after a failure: inspect the file, also once the result is dropped", async () => {
    await relay.plugin(RUN_1, () => ({ error: "boom" }));
    const { requestId } = await relay.run(KEYED);
    const kept = (await relay.run(KEYED)).error!;
    expect(kept).toContain("edits it made before it ended remain");
    relay.inside.jobs.dropResult(relay.record(requestId));
    const dropped = (await relay.run(KEYED)).error!;
    expect(dropped).toContain("no longer kept");
    for (const error of [kept, dropped])
      inOrder(error, "boom", "inspect the file", "new requestKey");
  });

  test("a call that never started: only a new key, also once its result is dropped", async () => {
    await relay.plugin(RUN_1, () => NOT_STARTED_ANSWER);
    const { requestId } = await relay.run(KEYED);
    for (let i = 0; i < 2; i++) {
      const { error } = await relay.run(KEYED);
      expect(error).toContain("Nothing was changed.");
      expect(error).toContain("Use a new requestKey to run it again.");
      expect(error).not.toContain("inspect the file");
      relay.inside.jobs.dropResult(relay.record(requestId));
    }
  });

  // A ceiling only means the relay stopped waiting. Once the script has ended, relaunching
  // could cut off the next one.
  test("after a ceiling: end the old run first, until it is heard to have ended", async () => {
    const { target, id } = await relay.script(RUN_1, KEYED);
    relay.clock.pass(HARD_CEILING_MS);
    const open = (await relay.run(KEYED)).error!;
    inOrder(
      open,
      "may still be running",
      "relaunching the plugin",
      "inspect the file",
      "new requestKey"
    );
    const cancel = (await relay.cancel(id)).data;
    expect(cancel.state).toBe("failed");
    expect(cancel.message).toContain("A cancel has been sent");
    expect(cancel.message).toMatch(ENDS_FIRST);
    await target.reply(id, { data: { ok: true } });
    const ended = (await relay.run(KEYED)).error!;
    inOrder(ended, "has since ended", "inspect the file", "new requestKey");
    const { data } = await relay.getJob({ jobId: id });
    expect(data).not.toHaveProperty("endedAt");
    for (const text of [ended, data.reason]) expect(text).not.toContain("relaunch");
    expect((await relay.cancel(id)).data.message).toContain("there is nothing to cancel");
  });

  test("after a loss, or for a job this relay never knew: end the old run first", async () => {
    const id = await relay.lost(RUN_1, KEYED);
    for (const text of [
      (await relay.run(KEYED)).error,
      (await relay.getJob({ jobId: id })).data.message,
      (await relay.getJob({ jobId: "req-x" })).data.reason,
      (await relay.getJob({ requestKey: "other" }, "target")).data.message,
    ])
      expect(text).toMatch(ENDS_FIRST);
  });

  test("a lost job's late answer ends that advice, also from the run's new key", async () => {
    const id = await relay.lost(RUN_1, KEYED);
    const copy = await relay.plugin(RUN_2);
    await copy.hello();
    await (
      await relay.plugin(RUN_1)
    ).closed;
    relay.clock.pass(LOST_PENDING_RETENTION_MS);
    const moved = await relay.plugin("fileKey=target-2&session=s1&durable=1");
    await moved.reply(id, { data: "late" });
    const { state: ended, reason, message } = (await relay.getJob({ jobId: id })).data;
    const { error } = await relay.run(KEYED, "target-2");
    expect(ended).toBe("lost");
    for (const text of [reason, message, error])
      expect(text).not.toMatch(/relaunch|close the other window|reconnects within/);
    for (const text of [message, error]) expect(text).toContain("has since ended");
  });

  // The record's 30 minutes say nothing about the script.
  test("an expired key whose run never reported its end is refused; a search's runs again", async () => {
    const id = await expired(RUN_1, KEYED);
    relay.clock.pass(RETENTION_MS + 1);
    relay.bridge.heartbeat();
    expect(state(id)).toBe("expired");
    const next = await relay.plugin(RUN_1);
    const { error } = await relay.run(KEYED);
    expect(error).toMatch(ENDS_FIRST);
    inOrder(error!, "Nothing was sent to Figma", "inspect the file", "new requestKey");
    const byKey = (await relay.getJob({ requestKey: "k" }, "target")).data;
    expect(byKey).toMatchObject({ state: "none", message: expect.stringMatching(ENDS_FIRST) });
    expect((await relay.getJob({ jobId: id })).data.message).toMatch(ENDS_FIRST);
    // Once it answers, the key is kept for 30 minutes from then.
    await next.reply(id, { data: "late" });
    const after = (await relay.run(KEYED)).error;
    expect(after).toContain("Nothing was sent to Figma");
    expect(after).toContain("It had ended");
    expect(next.of("run_script")).toEqual([]);
    relay.clock.pass(RETENTION_MS);
    void relay.run(KEYED);
    await next.id();

    const search = { query: "x", requestKey: "s" };
    void relay.call("search_design_system", search, "target");
    await next.id("search_design_system");
    relay.clock.pass(HARD_CEILING_MS + RETENTION_MS + 1);
    relay.bridge.heartbeat();
    void relay.call("search_design_system", search, "target");
    await next.id("search_design_system", 1);
  });

  // A revised script under the old key: a new key alone would start it beside the first.
  test("a key used with other parameters, or by another tool, warns while its job may run", async () => {
    const id = await relay.lost(RUN_1, KEYED);
    const revised = async () => (await relay.run({ code: "2", requestKey: "k" })).error!;
    const diagram = { diagram: {}, requestKey: "k" };
    for (const error of [
      await revised(),
      (await relay.call("render_diagram", diagram, "target")).error!,
    ]) {
      expect(error).toMatch(ENDS_FIRST);
      inOrder(error, "inspect the file", "new requestKey");
    }
    const next = await relay.plugin(RUN_1);
    await next.hello({ requestId: id });
    expect(await revised()).toContain("still running");
    await next.reply(id, { data: "ok" });
    expect(await revised()).not.toMatch(/still running|relaunching/);
  });
});

describe("cancel_job on a job whose run is away", () => {
  test("says no cancel was sent, and sends one once the run is back", async () => {
    const id = await relay.lost();
    const away = (await relay.cancel(id)).data;
    expect(away.state).toBe("lost");
    expect(away.message).toContain("No cancel could be sent");
    expect(away.message).toContain("running again within 5 minutes");
    expect(away.message).toMatch(ENDS_FIRST);
    relay.clock.pass(LOST_PENDING_RETENTION_MS);
    const back = await relay.plugin(RUN_1);
    const { ws } = back;
    const { send } = ws;
    const refusal = async () => {
      const { message } = (await relay.cancel(id)).data;
      expect(message).toContain("No cancel could be sent");
      expect(message).not.toContain("within 5 minutes");
      expect(relay.inside.calls.get(id).cancel).toBeUndefined();
    };
    closing(back);
    await refusal();
    delete ws.readyState;
    ws.send = (_frame: string, done: (error?: Error) => void) => done(new Error("write failed"));
    await refusal();
    ws.send = send;
    expect((await relay.cancel(id)).data.message).toContain("A cancel has been sent");
    await back.settle();
    expect(asked(back)).toEqual([id]);
  });

  test("needs none for a search, which changes nothing and may simply run again", async () => {
    const target = await relay.plugin(RUN_1);
    const params = { query: "x", requestKey: "k" };
    const search = (file: string) => relay.call("search_design_system", params, file);
    void search("target");
    const id = await target.id("search_design_system");
    relay.clock.pass(HARD_CEILING_MS);
    expect((await relay.cancel(id)).data.message).toContain("A search cannot be stopped");
    // Found by the file's name: a stored error carries that notice too.
    const { error } = await search("Unknown");
    expect(error).toContain("Use a new requestKey to run it again.");
    expect(error).toContain('Pass fileKey "target" next time');
  });

  test("claims nothing of one still being written when the socket went", async () => {
    const id = await expired();
    const back = await relay.plugin(RUN_1);
    back.ws.send = () => {};
    const answer = relay.cancel(id);
    await back.settle();
    await back.close();
    relay.clock.pass(CANCEL_TIMEOUT_MS);
    const { message } = (await answer).data;
    expect(message).toContain("may have reached it");
    expect(message).not.toMatch(/No cancel could be sent|has been sent/);
  });
});
