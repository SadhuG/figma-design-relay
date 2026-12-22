import { afterEach, expect, test } from "bun:test";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { Follower } from "./follower.js";
import type { RPCRequest } from "./types.js";

/** A stand-in leader: records each /rpc body and answers with `reply`. */
function fakeLeader(reply: (request: RPCRequest) => Record<string, unknown>) {
  const seen: RPCRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as RPCRequest;
      seen.push(body);
      return Response.json(reply(body));
    },
  });
  servers.push(server);
  return { follower: new Follower(`http://127.0.0.1:${server.port}`), seen };
}
const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
  servers.splice(0).forEach((server) => server.stop(true));
});

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "",
    (e: Error) => e.message
  );
const ADVICE = "Relaunch it in Figma";

// An older leader forgives an unknown key onto the only open file unless the request is exact;
// a relay-made reserved key names one document or window, so it always goes exact.
test("a reserved relay- or window key is sent exact, other keys as given", async () => {
  const { follower, seen } = fakeLeader(() => ({ data: "ok" }));
  await follower.sendWithParams("get_node", ["1:1"], undefined, "relay-abc-123");
  await follower.sendWithParams("get_node", ["1:1"], undefined, " AbCdEfGhIjKlMnOpQrStUv-wq7z0 ");
  await follower.sendWithParams("get_node", ["1:1"], undefined, "AbC123xyz");
  await follower.sendWithParams("get_node", ["1:1"], undefined, "unsaved-k1");
  expect(seen.map((r) => r.exact === true)).toEqual([true, true, false, false]);
  // Marked as exact for an older leader's sake only, so a current one applies its own rules.
  expect(seen.map((r) => r.exactForKey === true)).toEqual([true, true, false, false]);
  await follower.sendWithParams("get_node", ["1:1"], undefined, "relay-abc-123", undefined, {
    exact: true,
  });
  expect(seen.at(-1)).toMatchObject({ exact: true });
  expect(seen.at(-1)!.exactForKey).toBeUndefined();
});

// The leader answers `running` only to a caller that can follow a job.
test("every call says this relay knows jobs, beside the params", async () => {
  const { follower, seen } = fakeLeader(() => ({ data: "ok" }));
  await follower.sendWithParams("run_script", undefined, { code: "1" }, "k");
  expect(seen[0]!.jobs).toBe(true);
  expect(seen[0]!.params).toEqual({ code: "1" });
});

// A stored-answer-only call says so beside its params, so the leader never sends it on.
test("storedOnly travels beside the params", async () => {
  const { follower, seen } = fakeLeader(() => ({ data: "ok" }));
  await follower.sendWithParams(
    "search_design_system",
    undefined,
    { query: "b", requestKey: "k" },
    "k-sys",
    undefined,
    { exact: true, storedOnly: true }
  );
  expect(seen.at(-1)).toMatchObject({ exact: true, storedOnly: true });
  expect(seen.at(-1)!.params).toEqual({ query: "b", requestKey: "k" });
});

// "No stored job" is an answer, not a failure: the caller then runs the call live.
test("a storedOnly miss comes back as an answer with its code, not a thrown error", async () => {
  const { follower } = fakeLeader(() => ({
    error: "No stored job; nothing was sent.",
    code: "no-stored-job",
  }));
  const answer = await follower.sendWithParams(
    "search_design_system",
    undefined,
    { query: "b", requestKey: "k" },
    "k-sys",
    undefined,
    { exact: true, storedOnly: true }
  );
  expect(answer.code).toBe("no-stored-job");
  expect(answer.error).toContain("No stored job");
});

// The plugin's code rides on the leader's reply, so the follower can tell a dispatcher refusal
// from a tool error; an older leader sends none, and only a type an older plugin lacks counts.
test("a coded dispatcher refusal through the leader gets the relaunch advice", async () => {
  const { follower } = fakeLeader(() => ({
    error: "Unknown request type: future_tool",
    code: "unknown-request-type",
  }));
  expect(await errorOf(follower.send("future_tool", [], "k"))).toContain(ADVICE);
});

test("a coded tool error that reads like a refusal gets no advice", async () => {
  const { follower } = fakeLeader(() => ({
    error: "Unknown request type: check_layout",
    code: "tool-error",
  }));
  expect(await errorOf(follower.send("check_layout", [], "k"))).not.toContain(ADVICE);
});

test("with no code (an older leader), only a type older plugins lack gets the advice", async () => {
  const { follower } = fakeLeader((request) => ({
    error: `Unknown request type: ${request.tool}`,
  }));
  expect(await errorOf(follower.send("list_fonts", [], "k"))).toContain(ADVICE);
  expect(await errorOf(follower.send("run_script", [], "k"))).not.toContain(ADVICE);
});

// A leader before 0.14 says only that the connection dropped, not that the edit may still land.
test.each([
  "Plugin disconnected: DS (k)",
  "Plugin disconnected: Designs that may still finish (k)",
  "Plugin connection error (DS): reset",
  "Bridge closed",
  'Plugin disconnected: DS (k)\nNote: file "DS"',
])("an older leader's bare %p says what may still be running", async (error) => {
  const { follower } = fakeLeader(() => ({ error }));
  const edit = await errorOf(follower.send("create_frame", [], "k"));
  expect(edit).toStartWith(`${error}. `);
  expect(edit).toContain("may still finish");
  const script = await errorOf(follower.sendWithParams("run_script", [], { code: "1" }, "k"));
  expect(script).toContain("Figma may still be running it");
  // A read changes nothing, so its error stands as it is.
  expect(await errorOf(follower.send("get_node", ["1:1"], "k"))).toBe(error);
});

test("a current leader's disconnect error, and a tool's own, are passed on as they are", async () => {
  for (const reply of [
    {
      error:
        "Plugin disconnected: DS (k). The edit may already be under way in Figma and may still finish.",
    },
    {
      error:
        "Plugin disconnected: DS (k) (job req-1; call get_job: it may still finish if the plugin reconnects)",
    },
    { error: "Plugin disconnected: my script threw this", code: "tool-error" },
  ]) {
    const { follower } = fakeLeader(() => reply);
    expect(await errorOf(follower.send("run_script", [], "k"))).toBe(reply.error);
  }
});

test("advice the leader already added is not repeated", async () => {
  const { follower } = fakeLeader(() => ({
    error:
      "Unknown request type: list_fonts. This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version.",
    code: "unknown-request-type",
  }));
  const message = await errorOf(follower.send("list_fonts", [], "k"));
  expect(message.split(ADVICE)).toHaveLength(2);
});

// The AI tool that runs the leader can close at any moment; "fetch failed" alone invites a retry
// that draws everything twice.
const HEAD = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n";
test.each([
  ["before answering", (socket: Socket) => socket.destroy()],
  ["after the headers", (socket: Socket) => socket.write(HEAD, () => socket.destroy())],
  ["partway through the answer", (socket: Socket) => socket.end(`${HEAD}{"data":{"ok":tr`)],
])("a call whose leader closes %s says what may still be running", async (_when, close) => {
  const dropping = createServer((socket) => socket.once("data", () => close(socket)));
  await new Promise<void>((resolve) => dropping.listen(0, "127.0.0.1", resolve));
  const { port } = dropping.address() as AddressInfo;
  const follower = new Follower(`http://127.0.0.1:${port}`);
  try {
    const script = await errorOf(follower.sendWithParams("run_script", [], { code: "1" }, "k"));
    expect(script).toContain("ended before it answered this run_script call");
    expect(script).toContain("Figma may still be running it");
    expect(await errorOf(follower.send("create_frame", [], "k"))).toContain("may still finish");
    expect(await errorOf(follower.send("get_node", ["1:1"], "k"))).toContain("send it again");
    expect(await errorOf(follower.sendWithParams("cancel_job", [], { jobId: "j" }))).toContain(
      "Whether the cancel arrived is not known"
    );
  } finally {
    await new Promise((resolve) => dropping.close(resolve));
  }
  const refused = await errorOf(follower.sendWithParams("run_script", [], { code: "1" }, "k"));
  expect(refused).toContain("Nothing was sent to Figma");
  expect(refused).not.toContain("may still be running");
});

// Each runtime words a refused connection its own way; CI's Bun and Windows' Bun differ.
const refusedBy = (code: string, message = "Unable to connect") =>
  Object.assign(new Error(message), { code });
test.each([
  ["Node", Object.assign(new TypeError("fetch failed"), { cause: refusedBy("ECONNREFUSED") })],
  ["Bun on Windows", refusedBy("ConnectionRefused")],
  ["Bun on Linux", refusedBy("ECONNREFUSED")],
])("a refused connection as %s reports it says nothing was sent", async (_runtime, error) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(error)) as unknown as typeof fetch;
  try {
    const message = await errorOf(new Follower("http://127.0.0.1:9").send("run_script", [], "k"));
    expect(message).toContain("Nothing was sent to Figma");
  } finally {
    globalThis.fetch = realFetch;
  }
});
