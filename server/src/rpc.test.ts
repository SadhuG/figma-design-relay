import { afterEach, describe, expect, spyOn, test } from "bun:test";
import http from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { INSTANCE_HEADER, INSTANCE_ID } from "./activity.js";
import { REQUEST_TIMEOUT_MS } from "./bridge.js";
import { Follower } from "./follower.js";
import { timeoutMessage } from "./job-messages.js";
import { WAIT_LIMIT_MS } from "./jobs.js";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { sameFileSender } from "./same-file.js";
import { errorOf, startRelay, textOf, toolsOver, until } from "./testing/harness.js";
import { RUN_SCRIPT_FONTS } from "./types.js";
import type { RPCRequest } from "./types.js";
import { VERSION } from "./version.js";

const closers: (() => unknown)[] = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

/** A relay with one plugin that answers every request `{ data: "ok" }` unless told otherwise. */
async function relayWith(
  query: Record<string, string> = {},
  answer: (request: any) => object | undefined = () => ({ data: "ok" })
) {
  const relay = await startRelay();
  closers.push(relay.stop);
  const plugin = await relay.plugin(
    { fileKey: "k-a", fileName: "A", session: "s1", ...query },
    answer
  );
  return { ...relay, connect: relay.plugin, plugin };
}

/** A stand-in leader: records each request's path and body, and answers with `reply`. */
function fakeLeader(reply: (request: RPCRequest, path: string) => object | undefined) {
  const seen: (RPCRequest & { path: string })[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = (await req.json()) as RPCRequest;
      seen.push({ path, ...body });
      const answer = reply(body, path);
      return answer ? Response.json(answer) : new Response("Not found", { status: 404 });
    },
  });
  closers.push(() => server.stop(true));
  return { port: server.port!, node: new Node(server.port!), seen };
}
/** One from before 0.13: a single route, on which it drops what it can't read. */
const oldLeader = (answer: object = { data: "ran" }) =>
  fakeLeader((_body, path) => (path === "/rpc" ? answer : undefined));

/** Runs with timers of one length held back; `fire` runs those started so far. */
async function withHeldTimer(ms: number, body: (fire: () => void) => Promise<void>) {
  const real = globalThis.setTimeout;
  const held: (() => void)[] = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: any, wait: any) =>
    wait === ms ? (held.push(run), 0) : real(run, wait)) as any);
  try {
    await body(() => held.splice(0).forEach((run) => run()));
  } finally {
    spy.mockRestore();
  }
}

// /rpc runs any tool, run_script included, with no password.
describe("the leader's /rpc", () => {
  test("listens on this machine only, and refuses what a web page could send", async () => {
    const { leader, post, url } = await relayWith();
    expect(leader.address()!.address).toBe("127.0.0.1");
    for (const route of [
      "/rpc",
      "/rpc/v15",
      "/rpc/v15.2",
      "/rpc/v19",
      "/rpc/v20",
      "/rpc/pinned",
      "/rpc/jobs",
    ]) {
      const call = { tool: "list_files" };
      expect((await post(route, call, { Origin: "https://evil.example" })).status).toBe(403);
      expect((await post(route, call, { "Content-Type": "text/plain" })).status).toBe(415);
    }
    expect((await fetch(`${url}/ping`)).headers.get("access-control-allow-origin")).toBeNull();
  });

  test("lists files with their editor, the leader's version and the keys that left", async () => {
    const relay = await relayWith({ session: "", editorType: "figjam" });
    await relay.connect({ fileKey: "k-b", fileName: "B", editorType: "bogus", durable: "0" });
    expect((await relay.post("/rpc", { tool: "list_files" })).body).toEqual({
      data: [
        { fileKey: "k-a", fileName: "A", editorType: "figjam" },
        { fileKey: "k-b", fileName: "B", durable: false },
      ],
      serverVersion: VERSION,
      departedKeys: [],
    });
    const listed = await toolsOver(relay.follower, {}, relay.port).get("list_files")!.call({});
    expect(textOf(listed)).toContain("B (k-b): key lasts only this session");
    // The plugin says later whether the file holds notes.
    for (const hasNotes of [true, false]) {
      relay.plugin.send({ type: "relay-file-state", hasNotes });
      await until(() => relay.bridge.listConnectedFiles()[0].hasNotes === hasNotes);
    }
  });

  test("a body split inside a character arrives whole", async () => {
    const { port, plugin } = await relayWith();
    const text = "漢字のテキスト";
    const params = { text };
    const call = { tool: "set_text_content", nodeIds: ["1:1"], params, fileKey: "k-a" };
    const body = Buffer.from(JSON.stringify(call));
    const cut = body.indexOf(Buffer.from(text)) + 1;
    await new Promise((resolve) => {
      const headers = { "Content-Type": "application/json" };
      const options = { host: "127.0.0.1", port, path: "/rpc", method: "POST", headers };
      const req = http.request(options, (res) => res.resume().on("end", resolve));
      req.flushHeaders();
      req.write(body.subarray(0, cut));
      setTimeout(() => req.end(body.subarray(cut)), 30);
    });
    expect(plugin.received[0].params.text).toBe(text);
  });

  test("every field of an effect reaches the plugin through a follower", async () => {
    const { follower, plugin } = await relayWith({ pluginVersion: VERSION });
    const common = { visible: false, boundVariables: { radius: "VariableID:1:2" } };
    const size = { noiseSize: 2, noiseSizeVector: { x: 2, y: 5 } };
    const at = { x: 0, y: 1 };
    const effects = [
      {
        ...{ type: "DROP_SHADOW", color: "#000000", opacity: 0.4, offset: at, radius: 8 },
        ...{ spread: 1, blendMode: "MULTIPLY", showShadowBehindNode: false, ...common },
      },
      {
        ...{ type: "LAYER_BLUR", blurType: "PROGRESSIVE", startRadius: 0, radius: 9 },
        ...{ startOffset: at, endOffset: at, ...common },
      },
      {
        ...{ type: "NOISE", noiseType: "DUOTONE", color: "#000000", opacity: 1, density: 0.5 },
        ...{ secondaryColor: "#ffffff", secondaryOpacity: 0.5, ...size, ...common },
      },
      { type: "NOISE", noiseType: "MULTITONE", opacity: 0.5, colorOpacity: 1, density: 1, ...size },
      { type: "TEXTURE", ...size, radius: 1, clipToShape: false, ...common },
      {
        ...{ type: "GLASS", radius: 6, depth: 40, refraction: 0.9, dispersion: 0.3 },
        ...{ lightIntensity: 0.8, lightAngle: 45, ...common },
      },
      { type: "SHADER", id: "S:1", properties: { "1:0": { r: 1 } }, ...common },
    ];
    await follower.sendWithParams("set_effects", ["1:1"], { effects }, "k-a");
    expect(plugin.received[0].params).toEqual({ effects });
  });

  test("a tool that runs in the MCP process, or bad params, is refused unsent", async () => {
    const { post, plugin } = await relayWith();
    const local = { tool: "process_image", params: { source: { path: "a.png" } } };
    const refused = await post("/rpc", local);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("runs in the MCP server process");
    const blank = await post("/rpc", { tool: "get_node", nodeIds: ["1:1"], fileKey: " " });
    expect([blank.status, blank.body.error]).toEqual([
      400,
      expect.stringContaining("fileKey is empty"),
    ]);
    expect(plugin.received).toEqual([]);
  });

  test("knows its followers by process, and logs a call under the one that made it", async () => {
    const { leader, url, post, bridge, follower } = await relayWith();
    const as = (instance: string) => ({ [INSTANCE_HEADER]: instance });
    await fetch(`${url}/ping`, { headers: as("4242") });
    await post("/rpc", { tool: "get_node", nodeIds: ["1:1"], fileKey: "relay-gone-1" }, as("4242"));
    await fetch(`${url}/ping`);
    expect(await follower.pingLeader()).toBe(true);
    // Both may be seen in the same millisecond, so in either order.
    const seen = new Map(
      leader
        .getFollowers()
        .active()
        .map((entry) => [entry.instance, entry])
    );
    expect([...seen.keys()].sort()).toEqual(["4242", INSTANCE_ID].sort());
    expect(seen.get("4242")).toMatchObject({ calls: 1 });
    expect(bridge.getActivity().recent()[0]).toMatchObject({
      ...{ tool: "get_node", ok: false, origin: { kind: "follower", instance: "4242" } },
    });
  });
});

describe("through a follower", () => {
  test("notices, plugin codes and refusals are the leader's own", async () => {
    const { follower, post } = await relayWith({}, ({ type }) =>
      type === "get_node" ? { data: "ok" } : { error: "boom", code: "tool-error" }
    );
    const forgiven = await follower.sendWithParams("get_node", ["1:1"], undefined, "stale");
    expect(forgiven).toMatchObject({ data: "ok", fileKey: "k-a", session: "s1" });
    expect(forgiven.notice).toContain('used "A"');
    const failed = await post("/rpc", { tool: "whoami", fileKey: "k-a" });
    expect(failed.body).toMatchObject({ error: "boom", code: "tool-error", fileKey: "k-a" });
    const unknown = errorOf(follower.send("get_node", ["1:1"], "relay-zzz-1"));
    expect(await unknown).toMatch(/That file is not open in Figma[^]*A \(k-a\)/);
  });

  test("an error carries a kind only when the relay made it", async () => {
    const { follower, plugin } = await relayWith({}, ({ params }) => {
      if (params.name === "refuse") return { error: "Parent 9:9 not found" };
      void plugin.close();
    });
    for (const [params, kind] of [
      [{ name: "refuse" }, undefined],
      [{ width: "wide" }, "validation"],
      [{ name: "vanish" }, "not-connected"],
    ] as const) {
      const call = follower.sendWithParams("create_frame", undefined, params, "k-a");
      expect(await call.catch((err) => err.errorKind)).toBe(kind);
    }
  });

  test("a call Figma never answers times out with the leader's message", async () => {
    const { follower, plugin } = await relayWith({}, () => undefined);
    await withHeldTimer(REQUEST_TIMEOUT_MS, async (fire) => {
      const failed = errorOf(follower.send("get_node", ["1:1"], "k-a"));
      await until(() => plugin.received.length);
      fire();
      expect(await failed).toBe(timeoutMessage("get_node", plugin.received[0].requestId));
    });
  });

  test("a long script answers running; get_job and cancel_job then reach its job", async () => {
    const { follower, plugin, bridge } = await relayWith({}, ({ type, params }) =>
      type === "cancel_job"
        ? { data: { ...params, outcome: "cancelled", message: "ok" } }
        : undefined
    );
    await withHeldTimer(WAIT_LIMIT_MS, async (fire) => {
      const answer = follower.sendWithParams("run_script", undefined, { code: "1" }, "k-a");
      await until(() => plugin.received.length);
      fire();
      const jobId = plugin.received[0].requestId;
      expect((await answer).data).toMatchObject({ state: "running", jobId });
      const cancel = await follower.sendWithParams("cancel_job", undefined, { jobId });
      expect(cancel.data).toMatchObject({ state: "running", cancelRequested: true });
      expect(plugin.received[1]).toMatchObject({ type: "cancel_job", params: { jobId } });

      bridge.jobs.settle(jobId, { type: "run_script", requestId: jobId, data: "drawn" });
      const job = (params?: object, key?: string) =>
        follower.sendWithParams("get_job", undefined, params as any, key).then(({ data }) => data);
      expect(await job({ jobId })).toMatchObject({ state: "done", data: "drawn" });
      expect(await job({ jobId: "nope" })).toMatchObject({ state: "lost" });
      expect(await job(undefined, "k-a")).toMatchObject({ jobs: [{ jobId }] });
      expect(await errorOf(job({ waitMs: 60_001 }))).not.toBe("");
      expect(await errorOf(follower.sendWithParams("cancel_job", undefined, {}))).not.toBe("");
    });
  });

  test("a repeated requestKey is answered from the first run", async () => {
    const { follower, plugin } = await relayWith();
    const diagram = { nodes: [], edges: [] };
    for (const [type, params] of [
      ["run_script", { code: "1" }],
      ["render_diagram", { diagram }],
    ] as const) {
      const keyed = { ...params, requestKey: type };
      const send = () => follower.sendWithParams(type, undefined, keyed, "k-a");
      expect((await send()).data).toBe("ok");
      expect((await send()).data).toMatchObject({ duplicate: true });
      // The key is the relay's own business.
      expect(plugin.received.splice(0).map((request) => request.params)).toEqual([params]);
    }
  });
});

describe("requests held to a plugin session", () => {
  const ROUTES = ["/rpc", "/rpc/jobs", "/rpc/pinned"];
  const get = { tool: "get_node", nodeIds: ["1:1"], fileKey: "k-a", exact: true };

  test("reach that session, or nobody, whatever the tool or route", async () => {
    const { follower, post, plugin, bridge } = await relayWith();
    const pinned = (session: string) =>
      follower.sendWithParams("get_node", ["1:1"], undefined, "k-a", { exact: true, session });
    expect((await pinned("s1")).data).toBe("ok");
    expect(await errorOf(pinned("s0"))).toContain("another plugin session");
    const params = { items: [{ nodeId: "1:1", outputPath: "never.png" }] };
    const shots = { ...get, tool: "save_screenshots", params, session: "s0" };
    for (const route of ROUTES) {
      const { body } = await post(route, shots);
      expect(JSON.stringify(body)).toContain("another plugin session");
    }
    // A session with no file never means the only open one.
    const bare = bridge.sendWithParams(
      "get_node",
      ["1:1"],
      undefined,
      undefined,
      undefined,
      undefined,
      {
        session: "s1",
      }
    );
    expect(await errorOf(bare)).toContain("fileKey");
    expect(plugin.received).toHaveLength(1);
  });

  test("a batch answers for the trimmed key and session it was held to", async () => {
    const { follower } = await relayWith({}, () => ({ data: { exports: [] } }));
    const params = { items: [{ nodeId: "1:1", outputPath: "never.png" }] };
    const options = { exact: true, session: "s1" };
    const batch = follower.sendWithParams("save_screenshots", undefined, params, " k-a ", options);
    expect(await batch).toMatchObject({ fileKey: "k-a", session: "s1", data: { failed: 1 } });
  });

  test("are refused when they can't be held to one", async () => {
    const { post, plugin, bridge } = await relayWith();
    const job = { tool: "run_script", fileKey: "k-a", fileName: "A", paramsHash: "h", preview: "" };
    bridge.jobs.create({ jobId: "j1", ...job });
    const refused = async (route: string, call: object, message: string) => {
      const { status, body } = await post(route, call);
      expect([status, body.data]).toEqual([400, undefined]);
      expect(body.error).toContain(message);
    };
    await refused("/rpc/pinned", { ...get, exact: undefined }, "needs exact: true and a session");
    await refused("/rpc/pinned", { tool: "list_files", exact: true, session: "s1" }, "list_files");
    await refused("/rpc", { tool: "list_files", session: "s1" }, "without session");
    for (const route of ROUTES) {
      await refused(route, { ...get, exact: undefined, session: "s1" }, "exact: true");
      for (const session of ["", " ", "x".repeat(65), 7]) {
        await refused(route, { ...get, session }, "not a usable plugin session token");
      }
      for (const tool of ["get_job", "cancel_job"]) {
        const params = { jobId: "j1" };
        await refused(route, { ...get, tool, params, session: "s1" }, `${tool} answers from`);
      }
    }
    expect(bridge.jobs.get("j1")!.cancelRequested).toBeFalsy();
    expect(plugin.received).toEqual([]);
  });

  test("an answer from another key or session is never returned", async () => {
    for (const answer of [{ session: "s0" }, { fileKey: "k-b" }, { session: undefined }]) {
      const { node } = fakeLeader(() => ({ data: "x", fileKey: "k-a", session: "s1", ...answer }));
      const options = { exact: true, session: "s1" };
      const call = node.sendWithParams("get_node", ["1:1"], undefined, "k-a", options);
      expect(await errorOf(call)).toContain("not the plugin session");
    }
  });

  // A 0.12 plugin sends no session, so the leader makes one up for each connection.
  test("work with a 0.12 plugin, until another socket takes its key", async () => {
    const relay = await startRelay();
    closers.push(relay.stop);
    const exported = { data: { exports: [] } };
    const old = await relay.plugin({ fileKey: "k-old", fileName: "Old" }, () => exported);
    const [{ session }] = relay.bridge.listConnectedFiles(true);
    const batch = sameFileSender(relay.follower.sendWithParams.bind(relay.follower), "k-old");
    await batch.sendWithParams("get_screenshot", ["1:1"]);
    await batch.sendWithParams("get_screenshot", ["1:2"]);
    expect(old.received).toHaveLength(2);
    const next = await relay.plugin({ fileKey: "k-old", fileName: "Old" }, () => exported);
    await until(() => relay.bridge.listConnectedFiles(true)[0]?.session !== session);
    expect(await errorOf(batch.sendWithParams("get_screenshot", ["1:3"]))).toContain(
      "another plugin session"
    );
    expect(next.received).toEqual([]);
  });
});

describe("what a follower asks of the leader", () => {
  const ask = async (type: string, params?: object, key?: string, options?: object) => {
    const { node, seen } = fakeLeader(() => ({ data: "ok", fileKey: key, session: "s1" }));
    await node.sendWithParams(type, [], params as any, key, options);
    return seen[0];
  };

  // Each newer need has a route of its own, which an older leader answers with 404.
  test("the route it needs, that it knows jobs, and only what was given", async () => {
    expect(await ask("get_node", {}, "k")).toEqual({
      ...{ path: "/rpc", tool: "get_node", jobs: true, fileKey: "k" },
    });
    const kept = { nodeId: "1:1", outputPath: "a.png" };
    const pinned = { exact: true, session: "s1" };
    for (const [path, type, params, options] of [
      ["/rpc", "run_script", { code: "1", use: [] }],
      ["/rpc/v15", "run_script", { code: "1", use: ["slug"], requestKey: "k" }],
      ["/rpc/v15", "get_document", { cursor: "c" }],
      ["/rpc", "set_stroke_properties", { strokeWeight: 2 }],
      ["/rpc/v15.2", "set_stroke_properties", { strokeRightWeight: 6 }],
      ["/rpc", "save_screenshots", { items: [kept] }],
      ["/rpc/v15.2", "save_screenshots", { items: [kept, { ...kept, overwrite: true }] }],
      ["/rpc/v15.2", "save_screenshots", { items: [{ ...kept, overwrite: true }] }, pinned],
      ["/rpc", "create_effect_style", { effects: [{ type: "LAYER_BLUR", radius: 4 }] }],
      ["/rpc/v19", "create_effect_style", { effects: [{ type: "GLASS", radius: 4 }] }],
      ["/rpc/v19", "set_effects", { effects: [{ type: "LAYER_BLUR", radius: 4 }] }],
      ["/rpc/jobs", "run_script", { code: "1", requestKey: "k" }],
      ["/rpc/jobs", "get_job", { jobId: "j" }],
      ["/rpc/pinned", "get_node", undefined, { session: "s1" }],
    ] as Array<[string, string, object?, object?]>) {
      expect(await ask(type, params, "k", options)).toMatchObject({ path, tool: type });
    }
    const params = { query: "b", requestKey: "k" };
    const options = { exact: true, storedOnly: true };
    expect(await ask("search_design_system", params, "k", options)).toEqual({
      ...{ path: "/rpc/jobs", tool: "search_design_system", jobs: true, fileKey: "k" },
      ...{ params, exact: true, storedOnly: true },
    });
  });

  // An older leader forgives an unknown key onto the only open file unless the call is exact.
  test("a relay- or window key goes exact, marked as a precaution", async () => {
    const exactness = async (key: string, options?: object) => {
      const { exact, exactForKey } = await ask("get_node", undefined, key, options);
      return [exact, exactForKey];
    };
    expect(await exactness("relay-abc-123")).toEqual([true, true]);
    expect(await exactness(" AbCdEfGhIjKlMnOpQrStUv-wq7z0 ")).toEqual([true, true]);
    expect(await exactness("AbC123xyz")).toEqual([undefined, undefined]);
    expect(await exactness("unsaved-k1")).toEqual([undefined, undefined]);
    expect(await exactness("relay-abc-123", { exact: true })).toEqual([true, undefined]);
  });

  test("that mark never loosens a held request, or a key that isn't reserved", async () => {
    const { post, plugin } = await relayWith({ fileKey: "relay-a-1", session: "s2" });
    const call = { tool: "get_node", nodeIds: ["1:1"], exact: true, exactForKey: true };
    const held = { ...call, fileKey: "relay-a-1", session: "s1" };
    for (const [route, body, message] of [
      ["/rpc/pinned", held, "another plugin session"],
      ["/rpc", held, "another plugin session"],
      ["/rpc", { ...call, fileKey: "stale" }, "was not sent to another file"],
    ] as const) {
      expect((await post(route, body)).body.error).toContain(message);
    }
    expect(plugin.received).toEqual([]);
  });
});

describe("a leader older than the call", () => {
  test("is never sent what it would drop, and the error says what to do", async () => {
    const { node, seen } = oldLeader();
    const refused = (type: string, params?: object, options?: object) =>
      errorOf(node.sendWithParams(type, undefined, params as any, "k", options));
    const script = await refused("run_script", { code: "1", requestKey: "k" });
    expect(script).toContain(
      "would drop requestKey, so a retry could run this run_script call twice"
    );
    expect(script).toContain("This attempt was not sent to Figma. Restart the other relay session");
    // An earlier attempt may still be editing.
    expect(script).toMatch(/make sure that run has ended .* inspect the file before retrying/);
    expect(await refused("search_design_system", { query: "x", requestKey: "k" })).toContain(
      "or send the search without requestKey"
    );
    expect(await refused("get_job", { requestKey: "k" })).toContain(
      "can't look up a job by requestKey"
    );
    expect(await refused("cancel_job", { jobId: "j" })).toContain("doesn't know cancel_job");
    for (const params of [{ code: "1", use: ["slug"] }, { cursor: "c" }]) {
      const type = "code" in params ? "run_script" : "get_document";
      const message = await refused(type, params);
      expect(message).toMatch(/older than 0\.15\.0.*Nothing was sent.*Restart the other relay/);
    }
    expect(await refused("set_stroke_properties", { strokeRightWeight: 6 })).toContain(
      "older than 0.15.2"
    );
    expect(await refused("set_effects", { effects: [{ type: "DROP_SHADOW" }] })).toContain(
      "older than 0.19.0"
    );
    expect(await refused("set_auto_layout", { gridColumns: ["1fr"] })).toContain(
      "older than 0.20.0"
    );
    expect(await refused("get_node", undefined, { exact: true, session: "s1" })).toContain(
      "cannot hold this request to the plugin session"
    );
    expect(seen.map(({ path }) => path)).not.toContain("/rpc");
    expect((await node.sendWithParams("run_script", undefined, { code: "1" }, "k")).data).toBe(
      "ran"
    );
  });

  // The listing came from a current leader; an old one took the port before the call.
  test("can take over between a tool's version check and its call", async () => {
    const file = { fileKey: "relay-a", fileName: "A", pluginVersion: VERSION };
    const { node, port, seen } = oldLeader({ data: [file], serverVersion: VERSION });
    const tools = toolsOver(node, {}, port);
    for (const [name, args] of [
      ["run_script", { code: "1", use: ["slug"] }],
      ["create_image", { source: "data:image/png;base64,AAEC", targetNodeId: "1:9" }],
    ] as const) {
      expect(textOf(await tools.get(name)!.call(args))).toContain("Nothing was sent");
    }
    expect(seen.map(({ path, tool }) => `${path} ${tool}`)).toEqual([
      ...["/rpc list_files", "/rpc/v15 run_script", "/rpc list_files", "/rpc/v15 create_image"],
    ]);
  });

  // Before 0.14 it said only that the connection dropped.
  test("gets its bare disconnect errors completed; a tool's own words are left alone", async () => {
    for (const error of [
      "Plugin disconnected: Designs that may still finish (k)",
      "Plugin connection error (DS): reset",
      "Bridge closed",
      'Plugin disconnected: DS (k)\nNote: file "DS"',
    ]) {
      const { node } = oldLeader({ error });
      const edit = await errorOf(node.send("create_frame", [], "k"));
      expect(edit).toStartWith(`${error}. `);
      expect(edit).toContain("may still finish");
      expect(await errorOf(node.send("run_script", [], "k"))).toContain("may still be running it");
      expect(await errorOf(node.send("get_node", [], "k"))).toBe(error);
    }
    for (const reply of [
      {
        error:
          "Plugin disconnected: DS (k). The edit may already be under way in Figma and may still finish.",
      },
      { error: "Plugin disconnected: my script threw this", code: "tool-error" },
    ]) {
      expect(await errorOf(oldLeader(reply).node.send("run_script", [], "k"))).toBe(reply.error);
    }
  });
});

describe("a plugin older than the relay", () => {
  const ADVICE = "Relaunch it in Figma";
  test("is told apart from a tool that failed with the same words", async () => {
    const said = (type: string, code?: string, more = "") => {
      const { node } = fakeLeader(() => ({ error: `Unknown request type: ${type}${more}`, code }));
      return errorOf(node.send(type, [], "k"));
    };
    expect(await said("future_tool", "unknown-request-type")).toContain(ADVICE);
    expect(await said("check_layout", "tool-error")).not.toContain(ADVICE);
    // With no code, only a type that older plugins lack counts.
    expect(await said("list_fonts")).toContain(ADVICE);
    expect(await said("run_script")).not.toContain(ADVICE);
    const advised =
      ". This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version.";
    expect((await said("list_fonts", "unknown-request-type", advised)).split(ADVICE)).toHaveLength(
      2
    );
  });

  // It would run the script without loading its fonts, so that travels as a type of its own.
  test("never runs a script that names fonts", async () => {
    const { follower, port, bridge, plugin } = await relayWith({}, ({ type }) =>
      type === "run_script" ? { data: "ran" } : { error: `Unknown request type: ${type}` }
    );
    const local = {
      listConnectedFiles: () => bridge.listConnectedFiles(),
      sendWithParams: (type: string, ids: any, params: any, key: any) =>
        bridge.sendWithParams(type, ids, params, key),
    };
    const fonts = [{ family: "Inter", style: "Bold" }];
    for (const node of [local, follower]) {
      const run = toolsOver(node, {}, port).get("run_script")!;
      const result = await run.call({ code: "1", fonts, fontsOptional: true, fileKey: "k-a" });
      expect(textOf(result)).toContain("older than the relay server");
    }
    expect(plugin.received).toMatchObject(
      new Array(2).fill({
        type: RUN_SCRIPT_FONTS,
        params: { code: "1", fonts, fontsOptional: true },
      })
    );
    // The activity list shows the tool, not how it travels, whether or not it was sent.
    await errorOf(bridge.sendWithParams(RUN_SCRIPT_FONTS, undefined, { code: "1", fonts }, "gone"));
    expect(
      new Set(
        bridge
          .getActivity()
          .recent()
          .map(({ tool }) => tool)
      )
    ).toEqual(new Set(["run_script"]));
  });
});

// The AI tool that runs the leader can close at any moment; "fetch failed" alone invites a
// retry that draws everything twice.
describe("a leader that goes away", () => {
  const HEAD = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n";
  test.each([
    ["before answering", (socket: Socket) => socket.destroy()],
    ["after the headers", (socket: Socket) => socket.write(HEAD, () => socket.destroy())],
    ["partway through the answer", (socket: Socket) => socket.end(`${HEAD}{"data":{"ok":tr`)],
  ])("%s: the error says what may still be running", async (_when, close) => {
    const dropping = createServer((socket) => socket.once("data", () => close(socket)));
    await new Promise<void>((resolve) => dropping.listen(0, "127.0.0.1", resolve));
    const node = new Node((dropping.address() as AddressInfo).port);
    const said = (type: string, params?: any) =>
      errorOf(node.sendWithParams(type, undefined, params, "k"));
    expect(await said("run_script", { code: "1" })).toMatch(
      /ended before it answered this run_script call.*Figma may still be running it/
    );
    expect(await said("create_frame")).toContain("may still finish");
    expect(await said("get_node")).toContain("send it again");
    expect(await said("cancel_job", { jobId: "j" })).toContain(
      "Whether the cancel arrived is not known"
    );
    await new Promise((resolve) => dropping.close(resolve));
    expect(await said("run_script", { code: "1" })).toContain("Nothing was sent to Figma");
    expect(await node.pingLeader()).toBe(false);
  });

  // Each runtime words a refused connection its own way.
  test("a refused connection says nothing was sent, as Node or Bun reports it", async () => {
    const refused = (code: string) => Object.assign(new Error("Unable to connect"), { code });
    for (const error of [
      Object.assign(new TypeError("fetch failed"), { cause: refused("ECONNREFUSED") }),
      refused("ConnectionRefused"),
      refused("ECONNREFUSED"),
    ]) {
      const spy = spyOn(globalThis, "fetch").mockImplementation((() =>
        Promise.reject(error)) as any);
      const message = await errorOf(new Follower("http://127.0.0.1:9").send("run_script"));
      spy.mockRestore();
      expect(message).toContain("Nothing was sent to Figma");
    }
  });
});

test("failed attempts to lead leave no timer running", async () => {
  const { port } = await relayWith();
  const active = new Set<unknown>();
  const { setInterval: start, clearInterval: stop } = globalThis;
  const set = spyOn(globalThis, "setInterval").mockImplementation(((...args: [any, any]) => {
    const timer = start(...args);
    active.add(timer);
    return timer;
  }) as any);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation((timer: any) => {
    active.delete(timer);
    stop(timer);
  });
  const node = new Node(port);
  for (let i = 0; i < 3; i++)
    expect(await errorOf(node.becomeLeader())).toContain("already in use");
  node.stop();
  expect(active.size).toBe(0);
  set.mockRestore();
  clear.mockRestore();
});

test("a leader's status without a history: empty windows, zero counts", () => {
  expect(new Leader(0).status().reliability).toEqual({
    ...{ session: [], week: [], jobs: { running: 0, queued: 0, stalled: 0, lost: 0 } },
  });
});
