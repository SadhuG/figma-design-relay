import { afterEach, beforeEach, expect, setSystemTime } from "bun:test";
import { Follower } from "../follower.js";
import { ABSOLUTE_CEILING_MS, WAIT_LIMIT_MS } from "../jobs.js";
import type { BridgeResponse, SendOptions } from "../types.js";
import { startRelay } from "./harness.js";

type Relay = Awaited<ReturnType<typeof startRelay>>;
export type Plugin = Awaited<ReturnType<Relay["plugin"]>>;
/** An answer, or the error the call rejected with. */
export type Outcome = BridgeResponse & { thrown?: boolean; errorKind?: string };

/** The file "target", open in one plugin run and then in another. */
export const RUN_1 = "fileKey=target&session=s1&durable=1";
export const RUN_2 = "fileKey=target&session=s2&durable=1";
const LONG_MS = 1000;

/** The date, and every timer of a second or more, moved by hand. Shorter timers run as usual. */
function handClock() {
  const { setTimeout, clearTimeout } = globalThis;
  const timers = new Map<unknown, { at: number; run: () => void }>();
  let now = 0;
  const moveTo = (time: number) => setSystemTime((now = time));
  moveTo(Date.now());
  globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms < LONG_MS) return setTimeout(run, ms, ...args);
    const handle = { unref: () => handle, ref: () => handle, refresh: () => handle };
    // Bun's WebSocket passes itself to its timers this way.
    timers.set(handle, { at: now + ms, run: () => run(...args) });
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: any) => {
    if (!timers.delete(handle)) clearTimeout(handle);
  }) as typeof clearTimeout;
  return {
    /** Let time pass: each timer runs when it falls due. */
    pass(ms: number) {
      const end = now + ms;
      for (;;) {
        const [next] = [...timers].sort(([, a], [, b]) => a.at - b.at);
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        moveTo(Math.max(now, next[1].at));
        next[1].run();
      }
      moveTo(end);
    },
    /** Move the date alone, as on a machine that slept: what fell due has not run yet. */
    skip: (ms: number) => void moveTo(now + ms),
    /** How long each timer still has to go. */
    waits: () => [...timers.values()].map(({ at }) => at - now),
    stop() {
      Object.assign(globalThis, { setTimeout, clearTimeout });
      setSystemTime();
    },
  };
}

const outcome = (call: Promise<BridgeResponse>): Promise<Outcome> =>
  call.catch((error) => ({ ...error, error: error.message, thrown: true }));

/** A relay and a hand-moved clock for each test, and the steps the bridge's tests share. */
export function useRelay(options?: () => Parameters<typeof startRelay>[0]) {
  let relay: Relay;
  let clock: ReturnType<typeof handClock>;
  beforeEach(async () => {
    clock = handClock();
    relay = await startRelay(options?.());
  });
  afterEach(() => {
    relay.stop();
    clock.stop();
  });

  const inside = () => relay.bridge as any;
  const plugin = (...args: Parameters<Relay["plugin"]>) => relay.plugin(...args);
  const call = (tool: string, params?: object, fileKey?: string, how?: SendOptions) =>
    outcome(
      relay.bridge.sendWithParams(tool, undefined, params, fileKey, undefined, undefined, how)
    );
  const run = (params: object = { code: "1" }, fileKey = "target", how?: SendOptions) =>
    call("run_script", params, fileKey, how);

  /** A plugin with one script under way, and the answer its caller is waiting for. */
  async function script(
    query = RUN_1,
    params?: object,
    answer?: (request: any) => object | undefined
  ) {
    const target = await plugin(query, answer);
    const key = new URLSearchParams(query).get("fileKey")!;
    const waiting = run(params, key);
    return { target, call: waiting, id: await target.id() };
  }

  return {
    get leader() {
      return relay.leader;
    },
    get bridge() {
      return relay.bridge;
    },
    /** The bridge past TypeScript, for its internals. */
    get inside() {
      return inside();
    },
    get clock() {
      return clock;
    },
    get port() {
      return relay.port;
    },
    /** What another relay process sends its calls with. */
    get follower() {
      return new Follower(relay.url);
    },
    post: (...args: Parameters<Relay["post"]>) => relay.post(...args),
    outcome,
    plugin,
    call,
    run,
    /** A node read, the call the lookup rules forgive. */
    read: (fileKey?: string, how?: SendOptions) => call("get_node", undefined, fileKey, how),
    script,
    /** A script whose caller was told it is still running. */
    async running(...args: Parameters<typeof script>) {
      const started = await script(...args);
      clock.pass(WAIT_LIMIT_MS);
      return { ...started, answer: await started.call };
    },
    /** A script lost with its socket. */
    async lost(...args: Parameters<typeof script>) {
      const { target, id } = await script(...args);
      await target.close();
      expect(relay.bridge.jobs.get(id)!.state).toBe("lost");
      return id;
    },
    job: (id: string) => relay.bridge.jobs.get(id)!,
    record: (id: string) => inside().jobs.jobs.get(id).job,
    phase: (id: string): string | undefined => inside().calls.get(id)?.phase,
    /** Put a job's start `ms` further back, its 60-minute cap with it. */
    age(id: string, ms = ABSOLUTE_CEILING_MS) {
      inside().jobs.jobs.get(id).job.createdAt -= ms;
      inside().calls.get(id).capAt -= ms;
    },
    getJob: async (params?: object, fileKey?: string): Promise<any> =>
      relay.bridge.handleLocal("get_job", params, fileKey),
    cancel: async (jobId: string, fileKey?: string): Promise<any> =>
      relay.bridge.handleLocal("cancel_job", { jobId }, fileKey),
    files: () => relay.bridge.listConnectedFiles().map(({ fileKey }) => fileKey),
  };
}

/** A plugin's answer to a cancel; it leaves every other request waiting. */
export const onCancel =
  (result: string, more: object = {}) =>
  (request: any) =>
    request.type === "cancel_job"
      ? { data: { jobId: request.params.jobId, outcome: result, ...more } }
      : undefined;

/** The plugin's own word that a script stopped at a cancel. */
export const CANCELLED_ANSWER = { error: "Cancelled by request", code: "cancelled" };
export const NOT_STARTED_ANSWER = {
  error: "Not run: its deadline passed before it started. Nothing was changed.",
  code: "not-started",
};
