import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import net from "node:net";
import { WebSocket } from "ws";
import { Bridge, MAX_REKEYED_RUNS, REQUEST_TIMEOUT_MS } from "./bridge.js";
import {
  connectionDecision,
  Connections,
  DEPARTED_TTL_MS,
  matchFile,
  MAX_DEPARTED,
  MAX_FIRST_SEEN,
} from "./connections.js";
import { timeoutMessage } from "./job-messages.js";
import { ABSOLUTE_CEILING_MS, WAIT_LIMIT_MS } from "./jobs.js";
import { Node } from "./node.js";
import { connectPlugin, errorOf, until } from "./testing/harness.js";
import { RUN_1, RUN_2, useRelay } from "./testing/live.js";
import { isWindowKey } from "./types.js";
import { VERSION } from "./version.js";

const relay = useRelay();
const ok = () => ({ data: "ok" });
/** A plugin's query string for a named file. */
const file = (fileKey: string, fileName: string, more = "") =>
  `fileKey=${fileKey}&fileName=${encodeURIComponent(fileName)}&editorType=figma${more}`;

describe("answers", () => {
  test("only the addressed socket's answer of the same type settles a request", async () => {
    const target = await relay.plugin("fileKey=target");
    const other = await relay.plugin("fileKey=other");
    const answer = relay.read("target");
    const id = await target.id("get_node");
    expect(id).toMatch(/-[0-9a-f]{16}$/);
    await other.reply(id, { data: "forged" }, "get_node");
    await target.reply(id, { data: "another leader's" }, "run_script");
    target.send({ requestId: id, type: 7, error: {} });
    await target.reply(id, { data: "right" }, "get_node");
    expect((await answer).data).toBe("right");
  });

  // Routing metadata says how the bridge chose the file: a plugin can't supply it.
  test("a plugin's own routing fields are dropped; its data and error are kept", async () => {
    const forged = { matchedBy: "name", notice: "Note: forged", fileKey: "other" };
    let reply: object = { ...forged, data: "kept" };
    await relay.plugin("fileKey=target", () => reply);
    const answer = await relay.read();
    expect(answer).toMatchObject({ data: "kept", fileKey: "target" });
    expect(answer.matchedBy ?? answer.notice).toBeUndefined();
    reply = { ...forged, error: "Plugin said no" };
    const failed = await relay.read("target");
    expect(failed).toMatchObject({ error: "Plugin said no", matchedBy: "key" });
    expect(failed.notice).toBeUndefined();
  });

  test("a failure names the file and session it reached, also through a follower", async () => {
    const query = "fileKey=target&fileName=T&session=s1";
    const at = { fileKey: "target", fileName: "T", session: "s1" };
    let target = await relay.plugin(query, () => ({ error: "Node not found" }));
    const viaFollower = () =>
      relay.outcome(relay.follower.sendWithParams("get_node", ["1:1"], undefined, "target"));
    expect(await viaFollower()).toMatchObject({ ...at, error: "Node not found" });
    for (const send of [viaFollower, () => relay.read("target")]) {
      target = await relay.plugin(query);
      const failed = send();
      await target.id("get_node");
      await target.close();
      expect(await failed).toMatchObject({ ...at, error: expect.stringContaining("disconnected") });
    }
    expect((await relay.read("missing")).fileKey).toBeUndefined();
  });

  test("a rerouted call's error keeps its code and the relay's own kind", async () => {
    const only = await relay.plugin(file("only", "Solo File"), () => ({
      error: "image-missing: gone",
      code: "image-missing",
    }));
    const failed = await relay.read("Solo File");
    expect(failed).toMatchObject({ code: "image-missing" });
    expect(failed.error).toContain("Solo File");
    await only.close();
    const silent = await relay.plugin(file("only", "Solo File"));
    const cut = relay.read("Solo File");
    await silent.id("get_node");
    await silent.close();
    expect(await cut).toMatchObject({ errorKind: "not-connected" });
  });

  // A current plugin codes its errors. One with no code is older, and lacks only later tools.
  test.each([
    ["check_layout", undefined, "check_layout", true],
    ["check_layout", undefined, "check_layoutX", false],
    ["check_layout", undefined, "some_other_tool", false],
    ["check_layout", "tool-error", "check_layout", false],
    ["run_script", undefined, "run_script", false],
    ["future_tool", "unknown-request-type", "future_tool", true],
  ])(
    "%s refused with code %p and type %s: advice to relaunch %p",
    async (tool, code, type, advised) => {
      const error = `Unknown request type: ${type}`;
      await relay.plugin("fileKey=old", () => ({ error, code }));
      const answer = await relay.call(tool, undefined, "old");
      if (advised)
        expect(answer.error).toContain("Relaunch it in Figma; list_files shows its version");
      else expect(answer.error).toBe(error);
    }
  );
});

describe("newer parameters are checked against the socket that would get them", () => {
  const layers = { type: "FRAME", relayImages: { i0: "AA==" } };
  test.each<[string, object, string]>([
    ["create_image", { targetNodeId: "1:2", imageBase64: "AA==" }, "Nothing was sent"],
    ["create_image", { imageHash: "h1" }, "Nothing was sent"],
    ["run_script", { code: "1", use: ["slug"] }, "Nothing was sent"],
    ["import_html_layers", { layers }, "Nothing was sent"],
    ["get_document", { cursor: "eyJ9" }, "without a cursor"],
    ["get_design_context", { cursor: "eyJ9" }, "without a cursor"],
  ])(
    "%s %j is refused by an older plugin, and by one of unknown version",
    async (tool, params, says) => {
      const old = await relay.plugin("fileKey=old&pluginVersion=0.14.0", ok);
      const refused = await relay.call(tool, params, "old");
      expect(refused).toMatchObject({ errorKind: "validation", thrown: true });
      expect(refused.error).toContain(says);
      expect(refused.error).toContain("0.14.0");
      expect(refused.error).toMatch(/[Rr]elaunch/);
      const unknown = await relay.plugin("fileKey=unknown", ok);
      expect((await relay.call(tool, params, "unknown")).errorKind).toBe("validation");
      expect([...old.received, ...unknown.received]).toEqual([]);
      // The plain call still goes to an older plugin, and the newer one to a current plugin.
      expect((await relay.call(tool, {}, "old")).data).toBe("ok");
      await relay.plugin(`fileKey=new&pluginVersion=${VERSION}`, ok);
      expect((await relay.call(tool, params, "new")).data).toBe("ok");
    }
  );
});

describe("what is recorded", () => {
  const latest = () => relay.bridge.getActivity().recent()[0];
  const shown = (fileKey = "target") =>
    relay.bridge.describeConnections().find((entry) => entry.fileKey === fileKey)!;

  test("each call's tool, file, origin and outcome", async () => {
    expect((await relay.read("missing")).error).toContain("No plugin connected");
    expect(latest()).toMatchObject({ tool: "get_node", fileKey: null, fileName: null, ok: false });
    await relay.plugin("fileKey=target", ({ type }) =>
      type === "get_node" ? ok() : { error: "Node not found" }
    );
    await relay.read("target");
    expect(latest()).toMatchObject({
      tool: "get_node",
      fileKey: "target",
      fileName: "Unknown",
      origin: { kind: "local" },
      ok: true,
    });
    const origin = { kind: "follower", instance: "4242" } as const;
    const shot = ["get_screenshot", ["9:9"], undefined, "target", undefined, origin] as const;
    await relay.bridge.sendWithParams(...(shot as unknown as ["get_screenshot"]));
    expect(latest()).toMatchObject({ origin, ok: false, error: "Node not found" });
  });

  test("when a file connected and was last called, which list_files leaves out", async () => {
    const target = await relay.plugin("fileKey=target");
    const { connectedAt } = shown();
    expect(connectedAt).toBe(Date.now());
    const first = relay.read("target");
    relay.clock.skip(2);
    const second = relay.read("target");
    await target.id("get_node", 1);
    // By receipt: neither answer moves it, nor does another file pushing the entry out.
    expect(shown().lastCallAt).toBe(connectedAt + 2);
    relay.clock.skip(5);
    await target.reply(await target.id("get_node", 1), ok(), "get_node");
    await target.reply(await target.id("get_node", 0), ok(), "get_node");
    await Promise.all([first, second]);
    await relay.plugin("fileKey=other", ok);
    for (let i = 0; i < 201; i++) await relay.read("other");
    expect(
      relay.bridge
        .getActivity()
        .recent()
        .some((entry) => entry.fileKey === "target")
    ).toBe(false);
    expect(shown().lastCallAt).toBe(connectedAt + 2);
    expect(relay.bridge.listConnectedFiles()[0]).toEqual({
      fileKey: "target",
      fileName: "Unknown",
    });
  });

  test("each file's running job, agent, progress and queue length", async () => {
    await relay.plugin("fileKey=target");
    await relay.plugin("fileKey=other");
    expect(shown().jobs).toEqual({ queued: 0 });
    const { jobs } = relay.bridge;
    const add = (jobId: string, progress: object, more: object = {}) => {
      const base = { fileKey: "target", fileName: "Unknown", paramsHash: "h", preview: "p" };
      jobs.create({ ...base, jobId, tool: "run_script", ...more });
      jobs.progress(jobId, progress);
    };
    add("j1", { percent: 45 }, { agent: "claude-code" });
    add("j2", { queuePosition: 1 });
    add("j3", { queuePosition: 2 });
    add("j4", {}, { fileKey: "other", tool: "render_diagram" });
    const running = {
      jobId: "j1",
      tool: "run_script",
      agent: "claude-code",
      progress: { percent: 45 },
    };
    expect(shown().jobs).toEqual({ running, queued: 2 });
    expect(shown("other").jobs).toMatchObject({ running: { jobId: "j4" }, queued: 0 });
  });

  test("a job the plugin's queue released is no longer the running one, but still answers", async () => {
    const { target, id: hung } = await relay.script("fileKey=target");
    void relay.run({ code: "2" });
    const next = await target.id("run_script", 1);
    await target.progress(next, { queuePosition: 1 });
    expect(shown().jobs).toMatchObject({ running: { jobId: hung }, queued: 1 });
    await target.progress(hung, { released: true });
    await target.progress(next, { queuePosition: 0 });
    expect(shown().jobs).toMatchObject({ running: { jobId: next }, queued: 0 });
    // Not progress, and it stays live for its late answer.
    expect(relay.job(hung).state).toBe("running");
    expect(relay.job(hung).lastProgressAt ?? relay.job(hung).progress).toBeUndefined();
    await target.reply(next, ok());
    expect(shown().jobs).toEqual({ queued: 0 });
    await target.reply(hung, ok());
    expect(relay.job(hung).state).toBe("done");
  });
});

describe("the calling agent's name", () => {
  test("reaches the plugin from the leader and from a follower, tidied", async () => {
    const target = await relay.plugin("fileKey=target", ok);
    const node = new Node(relay.port);
    node.setAgentName("  claude-code\n");
    await node.sendWithParams("get_selection", undefined, undefined, "target");
    expect(target.received[0].agent).toBe("claude-code");
    expect(relay.bridge.getActivity().recent()[0]).toMatchObject({
      origin: { kind: "follower", instance: String(process.pid) },
      ok: true,
    });
    const leading = new Node(0);
    await leading.becomeLeader();
    try {
      const { leader } = leading as any;
      const own = await connectPlugin(leader.address().port, "fileKey=own", ok);
      leading.setAgentName("codex-mcp-client");
      await leading.sendWithParams("get_selection", undefined, undefined, "own");
      expect(own.received.at(-1).agent).toBe("codex-mcp-client");
      expect(leader.getBridge().getActivity().recent()[0].origin).toEqual({ kind: "local" });
      own.terminate();
    } finally {
      leading.stop();
    }
  });
});

// The panel's "Leader · 2 followers": the count goes only to plugins that ask for it.
test("relay-status goes to an opted-in plugin on connect and on every change", async () => {
  const asked = await relay.plugin("fileKey=a&relayStatus=1");
  const plain = await relay.plugin("fileKey=b");
  await fetch(`http://127.0.0.1:${relay.port}/ping`, { headers: { "x-relay-instance": "4242" } });
  await fetch(`http://127.0.0.1:${relay.port}/ping`);
  relay.bridge.setFollowerCount(1);
  relay.bridge.setFollowerCount(3);
  await Promise.all([asked.settle(), plain.settle()]);
  expect(asked.received).toEqual(
    [0, 1, 3].map((followers) => ({ type: "relay-status", followers }))
  );
  expect(plain.received).toEqual([]);
});

describe("how long a request waits", () => {
  test("the timeout message says the work may go on, and what to check first", () => {
    const script = timeoutMessage("run_script", "req-1");
    const edit = timeoutMessage("create_image", "req-1");
    const read = timeoutMessage("get_node", "req-1");
    for (const message of [script, edit, read]) {
      expect(message).toContain("may still be running");
    }
    for (const message of [script, read]) {
      expect(message).toContain("inspect");
      expect(message).toContain("before retrying");
    }
    expect(script).toContain("req-1");
    expect(read).not.toContain("req-1");
    for (const words of ["make sure it has ended", "not a copy", "retry only if it is missing"])
      expect(edit).toContain(words);
    expect(read).not.toContain("make sure it has ended");
  });

  test("an untracked call times out at 180 s, or at its own limit", async () => {
    const target = await relay.plugin("fileKey=target");
    const slow = relay.read("target");
    const id = await target.id("get_node");
    relay.clock.pass(REQUEST_TIMEOUT_MS);
    expect((await slow).error).toBe(timeoutMessage("get_node", id));
    expect(relay.job(id)).toBeUndefined();
    const quick = relay.read("target", { timeoutMs: 10_000 });
    relay.clock.pass(10_000);
    expect((await quick).errorKind).toBe("timeout");
  });

  test("each request carries its wait, and the latest time it is worth starting", async () => {
    const target = await relay.plugin("fileKey=target", ok);
    const now = Date.now();
    await relay.call("create_frame", { name: "a" }, "target");
    await relay.read("target", { timeoutMs: 10_000 });
    await relay.run();
    // An older follower can't come back for the rest: a lowered limit does not shorten its call.
    relay.inside.waitLimitMs = 10_000;
    await relay.run();
    await relay.run(undefined, "target", { noJobTools: true });
    const wire = target.received.map((r) => [r.waitBudgetMs, r.deadlineAt, r.startBy]);
    expect(wire).toEqual([
      [REQUEST_TIMEOUT_MS, now + REQUEST_TIMEOUT_MS, undefined],
      [10_000, now + 10_000, undefined],
      // A tracked job outlives the wait: only its 60-minute cap bounds when it may start.
      [WAIT_LIMIT_MS, undefined, now + ABSOLUTE_CEILING_MS],
      [10_000, undefined, now + ABSOLUTE_CEILING_MS],
      [WAIT_LIMIT_MS, undefined, now + ABSOLUTE_CEILING_MS],
    ]);
  });

  // Its agent has no get_job: every mention of it comes with how to get it.
  test("a follower without job tools gets errors it can act on, never `running`", async () => {
    const target = await relay.plugin("fileKey=target");
    const ask = async (tool: string, more: object = {}) => {
      const seen = target.of(tool).length;
      const body = { tool, params: tool === "run_script" ? { code: "1" } : {}, fileKey: "target" };
      const sent = relay.post("/rpc", { ...body, ...more });
      return { id: await target.id(tool, seen), answer: sent.then((response) => response.body) };
    };
    const slow = await ask("run_script");
    relay.clock.pass(WAIT_LIMIT_MS);
    const { data, error } = await slow.answer;
    expect(data).toBeUndefined();
    for (const words of [slow.id, "older", "Do not re-run"]) expect(error).toContain(words);

    const refusal = "Not run: it waited. Retry once that job finishes (get_job).";
    const refused = async (error: string, more?: object) => {
      const { id, answer } = await ask("create_frame", more);
      await target.reply(id, { error }, "create_frame");
      return (await answer).error;
    };
    expect(await refused(refusal)).toStartWith(refusal);
    expect(await refused(refusal)).toContain("restart this AI tool");
    expect(await refused(refusal, { jobs: true })).toBe(refusal);
    expect(await refused("boom")).toBe("boom");
    const cut = await ask("run_script");
    await target.close();
    const dropped = (await cut.answer).error;
    expect(dropped).toContain("call get_job");
    expect(dropped).toContain("restart this AI tool");
  });
});

describe("matchFile", () => {
  const files = [
    { fileKey: "k1", fileName: "  Brand Kit " },
    { fileKey: "k2", fileName: "Website" },
  ];
  test("the exact key, then one name in any case, then the only file", () => {
    expect(matchFile(files, "k2")).toEqual({ file: files[1], by: "key" });
    const named = matchFile(files, "WEBSITE");
    expect(named).toMatchObject({ file: files[1], by: "name" });
    expect(named.notice).toContain("Website");
    expect(named.notice).toContain("k2");
    expect(matchFile(files, "brand kit")).toMatchObject({ file: files[0], by: "name" });
    expect(matchFile([files[0]], "AbC123xyz").file).toEqual(files[0]);
    expect(matchFile(files, "nope")).toEqual({});
  });

  test("names that tie, or a blank key against an empty name, pick nothing", () => {
    const named = (...names: string[]) =>
      names.map((fileName, i) => ({ fileKey: `${i}`, fileName }));
    expect(matchFile(named("Draft", "draft "), "DRAFT")).toEqual({});
    expect(matchFile(named("", "Other"), " ")).toEqual({});
    // Two that tie are told apart by the name exactly as shown.
    expect(matchFile(named("Draft", "draft"), "draft").file?.fileKey).toBe("1");
  });

  test("the notice quotes the file's name and the caller's words safely", () => {
    const fileName = 'a"b\nc';
    const { notice } = matchFile([{ fileKey: "k", fileName }], 'we"ird');
    expect(notice).toContain(JSON.stringify(fileName));
    expect(notice).toContain('"we\\"ird"');
    expect(notice).not.toContain("\n");
  });
});

describe("forgiving file lookup", () => {
  test("a read is answered by key, by name or by the only open file, and says which", async () => {
    await relay.plugin(file("only", "Solo File"), ok);
    expect((await relay.read("only")).notice).toBeUndefined();
    for (const [asked, matchedBy] of [
      ["only", "key"],
      ["solo file", "name"],
      ["stale", "only-file"],
    ]) {
      const from = { fileKey: "only", fileName: "Solo File", matchedBy };
      expect(await relay.read(asked)).toMatchObject({ ...from, data: "ok" });
    }
    expect(await relay.read()).toMatchObject({ data: "ok", fileKey: "only" });
  });

  test("a rerouted call's error carries the notice, also through a follower", async () => {
    await relay.plugin(file("only", "Solo File"), () => ({ error: "Node 1:2 not found" }));
    const viaFollower = await relay.outcome(relay.follower.send("get_node", ["1:2"], "stale-key"));
    for (const { error } of [await relay.read("stale-key"), viaFollower])
      for (const words of ["Node 1:2 not found", "Solo File", "stale-key"])
        expect(error).toContain(words);
  });

  test("with no match, the error lists the files and a next step", async () => {
    expect((await relay.read("k-any")).error).toContain(
      "Open the relay plugin in the target file and retry"
    );
    await relay.plugin(file("k1", "Brand Kit"));
    await relay.plugin(file("k2", "Website"));
    const { error } = await relay.read("nope");
    for (const words of ['fileKey "nope"', '"Brand Kit" (fileKey: k1)', "list_files"])
      expect(error).toContain(words);
    expect((await relay.read()).error).toContain("Multiple files connected");
    expect((await relay.read(" ")).errorKind).toBe("validation");
  });

  // Anything that changes the file or the editor needs a key connected right now: a guess
  // would edit the wrong file.
  test.each(["unsaved-mhx2k3-ab12cd34", "relay-m1abcd-12345678", "Solo File", "stale", "", "  "])(
    "an edit with key %j never reaches the only open file",
    async (key) => {
      const only = await relay.plugin(file("only", "Solo File"));
      const refusals = [
        await relay.outcome(
          relay.follower.sendWithParams("run_script", undefined, { code: "1" }, key)
        ),
      ];
      for (const tool of [
        "create_frame",
        "run_script",
        "set_selection",
        "scroll_and_zoom_into_view",
      ])
        refusals.push(await relay.call(tool, {}, key));
      const words =
        key.trim() === ""
          ? ["fileKey"]
          : ["forgiven for reads only", '"Solo File" (fileKey: only)', "pass the exact fileKey"];
      for (const { error, thrown } of refusals) {
        expect(thrown).toBe(true);
        for (const part of words) expect(error).toContain(part);
      }
      expect(only.received).toEqual([]);
    }
  );

  test("a key that names one document is never answered by another; a forgotten one is, for a read", async () => {
    await relay.plugin(file("only", "Solo File"), ok);
    expect((await relay.read("relay-never-seen")).error).toContain(
      "That file is not open in Figma"
    );
    const read = await relay.read("unsaved-mhx2k3-ab12cd34");
    expect(read.data).toBe("ok");
    expect(read.notice).toContain("only connected file");
  });
});

// An older plugin re-keyed twice piled its suffixes: still a window key.
test("only the generator's exact -w form is a window key", () => {
  const base = "AbCdEfGhIjKlMnOpQrStUv";
  const relayKey = "relay-mhx2k3-ab12cd34";
  for (const key of [`${base}-wq7z0`, `${base}-wab12-wcd34`, `${relayKey}-w1a2b`])
    expect(isWindowKey(key)).toBe(true);
  for (const key of [`${base}-wq7z01`, `${base}-wQ7Z0`, "stale-wq7z0", "-wq7z0", relayKey])
    expect(isWindowKey(key)).toBe(false);
});

describe("exact routing", () => {
  test("only the file under that key, in that run, is asked; also through a follower", async () => {
    const only = await relay.plugin(file("only", "Solo File", "&session=s1"), ok);
    const ways = [
      (key?: string, session?: string) => relay.read(key, { exact: true, session }),
      (key?: string, session?: string) =>
        relay.outcome(
          relay.follower.sendWithParams("get_node", ["1:1"], undefined, key, undefined, {
            exact: true,
            session,
          })
        ),
    ];
    for (const ask of ways) {
      const gone = (await ask("gone")).error;
      expect(gone).toContain('fileKey "gone" is no longer connected');
      expect(gone).toContain('"Solo File" (fileKey: only)');
      expect((await ask(undefined)).error).toContain("Exact routing needs a fileKey");
      expect((await ask("relay-never-seen")).error).toContain("no longer connected");
      expect((await ask("only", "s2")).error).toContain("another plugin session");
    }
    expect(only.received).toEqual([]);
    for (const ask of ways)
      expect(await ask("only", "s1")).toMatchObject({ data: "ok", session: "s1" });
    expect(JSON.stringify(only.received)).not.toContain("exact");
    const node = new Node(relay.port);
    const search = ["search_design_system", undefined, { query: "b" }, "gone"] as const;
    expect((await relay.outcome(node.sendWithParams(...search, { exact: true }))).error).toContain(
      "no longer connected"
    );
  });

  test("a copy that took the key never answers the first run's follow-up", async () => {
    const original = await relay.plugin("fileKey=relay-k&session=s1&durable=1", ok);
    const { session } = await relay.read("relay-k");
    await original.close();
    const copy = await relay.plugin("fileKey=relay-k&session=s2&durable=1", ok);
    const refused = await relay.read("relay-k", { exact: true, session });
    expect(refused.error).toContain("another plugin session");
    expect(copy.received).toEqual([]);
  });

  test("a disconnected key is refused even when the same file relaunched", async () => {
    await (await relay.plugin(file("k-brand", "Brand Kit"))).close();
    await relay.plugin(file("k-brand-2", "Brand Kit"), ok);
    const { error } = await relay.read("k-brand", { exact: true });
    expect(error).toContain('"Brand Kit" (fileKey: k-brand)');
    expect(error).toContain("was not sent to another file");
  });
});

describe("which file answers for a disconnected key", () => {
  const RELAY = "relay-m1abcd-12345678";
  type Dial = Partial<Parameters<Connections["open"]>[1]>;
  const listing = (max?: number) => {
    const connections = new Connections(max);
    const open = (fileKey: string, dialled: Dial = {}) =>
      connections.open(
        {} as WebSocket,
        { fileKey, fileName: "Untitled", ...dialled },
        `run-${fileKey}`
      );
    const ask = (key: string) => {
      try {
        return connections.resolve("get_node", key).entry.fileKey;
      } catch (error) {
        return (error as Error).message;
      }
    };
    return { connections, open, ask };
  };
  const REFUSED = "disconnected, so this call was not sent";

  test.each<[string, string, Dial, string, Dial, boolean]>([
    ["a key of unknown make: the same name, opened since", "k-1", {}, "k-2", {}, true],
    ["another name", "k-1", {}, "k-2", { fileName: "Other" }, false],
    ["another editor", "k-1", { editorType: "figma" }, "k-2", { editorType: "figjam" }, false],
    ["a view-only file's key", RELAY, { durable: false, keyReason: "readonly" }, "k-2", {}, true],
    ["a durable key", RELAY, { durable: true }, "k-2", {}, false],
    ["a durable key and its own -w key", RELAY, { durable: true }, `${RELAY}-wab12`, {}, false],
    ["a -w key and its base key", `${RELAY}-wab12`, { keyReason: "duplicate" }, RELAY, {}, false],
    ["a -w key of no recorded make", `${RELAY}-wab12`, {}, "k-2", {}, false],
  ])("%s", (_case, goneKey, gone, newKey, opened, answers) => {
    const { connections, open, ask } = listing();
    connections.drop(open(goneKey, gone));
    open(newKey, opened);
    if (answers) expect(ask(goneKey)).toBe(newKey);
    else expect(ask(goneKey)).toContain(REFUSED);
    // A padded key finds the same record.
    expect(ask(` ${goneKey} `)).toBe(ask(goneKey));
  });

  // A relaunch opens after the file it replaces closed: one open beside it is a second file,
  // also once it reconnects under its own key.
  test("a file that was open beside the departed one is never its relaunch", () => {
    const { connections, open, ask } = listing();
    const a = open("k-a");
    const b = open("k-b");
    connections.drop(a);
    expect(ask("k-a")).toContain(REFUSED);
    connections.drop(b);
    open("k-b");
    expect(ask("k-a")).toContain(REFUSED);
    // Two candidates are a guess too, and the file itself coming back ends the matter.
    open("k-c");
    expect(ask("k-a")).toBe("k-c");
    open("k-d");
    expect(ask("k-a")).toContain("Several connected files are named");
    open("k-a");
    expect(ask("k-a")).toBe("k-a");
    expect(connections.departedKeys()).toEqual([]);
  });

  test.each([2, 1024])("a first connection forgotten past %p keys ends the guessing", (max) => {
    const { connections, open, ask } = listing(max);
    const [a, c] = [open("k-a"), open("k-c")];
    connections.drop(a);
    connections.drop(c);
    for (let i = 0; i < max; i++) open(`k-fill-${i}`, { fileName: `Fill ${i}` });
    open("k-c");
    expect(ask("k-a")).toContain("cannot tell whether");
    for (let i = 0; i < max * 3 + 4; i++)
      connections.drop(open(`k-churn-${i % 3}`, { fileName: `Churn ${i % 3}` }));
    expect(ask("k-a")).toContain(REFUSED);
  });

  test("what is remembered is bounded in number and in time", () => {
    const { connections, open } = listing();
    const opened = Array.from({ length: MAX_FIRST_SEEN + 2 }, (_, i) => open(`k-${i}`));
    const { firstSeen } = connections as unknown as { firstSeen: Map<string, number> };
    expect(firstSeen.size).toBe(MAX_FIRST_SEEN + 2);
    for (const entry of opened) connections.drop(entry);
    expect(firstSeen.size).toBe(MAX_FIRST_SEEN);
    expect(connections.departedKeys()).toHaveLength(MAX_DEPARTED);
    relay.clock.skip(DEPARTED_TTL_MS + 1);
    expect(connections.departedKeys()).toEqual([]);
  });

  test("a view-only key's relaunch gets its reads, never an edit; also through a follower", async () => {
    const view = (key: string) => file(key, "Kit", "&durable=0&keyReason=readonly");
    await (await relay.plugin(view("relay-v-1"))).close();
    const later = await relay.plugin(view("relay-v-2"), ok);
    const viaFollower = relay.outcome(relay.follower.send("get_node", ["1:1"], "relay-v-1"));
    for (const read of [await relay.read("relay-v-1"), await viaFollower]) {
      expect(read).toMatchObject({ data: "ok", fileKey: "relay-v-2", matchedBy: "relaunch" });
      expect(read.notice).toContain("assumed to be the same file relaunched");
    }
    const { error } = await relay.call("set_text_content", { text: "x" }, "relay-v-1");
    expect(error).toContain('"Kit" (fileKey: relay-v-1) disconnected');
    expect(error).toContain('"Kit" (fileKey: relay-v-2)');
    expect(error).toContain("forgiven for reads only");
    expect(later.of("set_text_content")).toEqual([]);
  });

  test("a durable key's refusal suggests no relaunch, and departures reach a follower", async () => {
    await (await relay.plugin(file("relay-a-1", "Kit", "&durable=1"))).close();
    await relay.plugin(file("relay-c-3", "Kit", "&durable=1"), ok);
    const { error } = await relay.read("relay-a-1");
    expect(error).toContain('"Kit" (fileKey: relay-a-1) disconnected');
    expect(error).not.toContain("may be the same file relaunched");
    const listed = await relay.follower.listFiles();
    expect(listed.departedKeys).toEqual(["relay-a-1"]);
    expect(listed.files.map(({ fileKey }) => fileKey)).toEqual(["relay-c-3"]);
  });
});

describe("what a plugin says of itself on connecting", () => {
  test("its version, build and why its key is not durable; odd values are dropped", async () => {
    const build = encodeURIComponent("dev:quick-wins:1996");
    await relay.plugin(`fileKey=a&pluginVersion=0.12.0&build=${build}`);
    await relay.plugin(
      `fileKey=b&pluginVersion=${"9".repeat(500)}&build=${encodeURIComponent("a\nb")}`
    );
    await relay.plugin("fileKey=c&session=s1&durable=0&keyReason=duplicate");
    await relay.plugin("fileKey=d&session=s2&durable=1&keyReason=duplicate");
    await relay.plugin("fileKey=e&session=s3&durable=0&keyReason=bogus");
    const fileName = "Unknown";
    expect(relay.bridge.listConnectedFiles()).toEqual([
      { fileKey: "a", fileName, pluginVersion: "0.12.0", build: "dev:quick-wins:1996" },
      { fileKey: "b", fileName },
      { fileKey: "c", fileName, durable: false, keyReason: "duplicate" },
      { fileKey: "d", fileName, durable: true },
      { fileKey: "e", fileName, durable: false },
    ]);
  });

  test("a padded key is filed trimmed, the relay's own key wins, and a blank one is refused", async () => {
    await relay.plugin("fileKey=%20k1%20&session=s1&durable=1", ok);
    await relay.plugin("fileKey=x&relayKey=%20relay-abc-12345678%20&session=s2");
    expect(relay.files()).toEqual(["k1", "relay-abc-12345678"]);
    expect((await relay.read("k1")).data).toBe("ok");
    expect(await errorOf(relay.plugin("fileKey=%20%20&session=s3"))).not.toBe("");
  });

  // Only the search's fan-out needs sessions, to pin each file to the run it was listed under.
  test("its session shows only in the internal listing, locally and through a follower", async () => {
    await relay.plugin("fileKey=k-s&session=s1&durable=1");
    const listings = async (sessions: boolean) => [
      relay.bridge.listConnectedFiles(sessions)[0],
      (await relay.follower.listFiles({ sessions })).files[0],
    ];
    for (const entry of await listings(false)) expect(entry).not.toHaveProperty("session");
    for (const entry of await listings(true)) expect(entry).toMatchObject({ session: "s1" });
  });
});

describe("a key already in use", () => {
  const COPY = { type: "relay-rekey" };
  const attempt = (session: string, more = "") =>
    `fileKey=target&fileName=A&session=${session}&durable=1&relayStatus=1${more}`;
  const sessions = () => relay.bridge.listConnectedFiles(true).map(({ session }) => session);

  test("a second copy is re-keyed at once, and stays so after the original closes", async () => {
    const first = await relay.plugin(RUN_1, () => ({ data: "from the original" }));
    const copy = await relay.plugin(RUN_2);
    await copy.closed;
    expect(copy.received).toEqual([COPY]);
    expect((await relay.read("target")).data).toBe("from the original");
    await first.close();
    // Its panel can miss the re-key and dial the old key again.
    const again = await relay.plugin(RUN_2);
    await again.closed;
    expect(again.received).toEqual([COPY]);
    expect((await relay.read("target")).error).toContain("No files are currently connected");
    // Only that run, and only that key.
    await relay.plugin("fileKey=target&relayKey=relay-abc-12345678-wq7r2&session=s2");
    await relay.plugin("fileKey=target&session=s3&durable=1");
    expect(sessions().sort()).toEqual(["s2", "s3"]);
  });

  test("an original closing just after its copy connected never hands the copy its key", async () => {
    const first = await relay.plugin(RUN_1);
    const [copy] = await Promise.all([relay.plugin(RUN_2), first.close()]);
    await copy.settle();
    if (copy.received.length) expect(copy.received).toEqual([COPY]);
    else expect(sessions()).toEqual(["s2"]);
  });

  test("the memory of re-keyed runs is bounded, forgetting the oldest first", () => {
    const { inside } = relay;
    for (let i = 0; i <= MAX_REKEYED_RUNS; i++) inside.rememberRekeyed("k", `s${i}`);
    expect(inside.rekeyedRuns.size).toBe(MAX_REKEYED_RUNS);
    const known = [
      ["k", "s0"],
      ["k", "s1"],
      ["k", `s${MAX_REKEYED_RUNS}`],
      ["other", "s1"],
    ];
    expect(known.map((run) => inside.wasRekeyed(...run))).toEqual([false, true, true, false]);
  });

  test("a relaunch, after the old run has closed, keeps the key", async () => {
    await (await relay.plugin(attempt("s1"))).close();
    const fresh = await relay.plugin(attempt("s2"));
    expect(fresh.received).toEqual([{ type: "relay-status", followers: 0 }]);
    expect(sessions()).toEqual(["s2"]);
  });

  // The panel numbers its attempts: one it gave up on can arrive after its replacement.
  test.each([
    ["an older attempt", "&attempt=1", false],
    ["a newer attempt", "&attempt=3", true],
    ["an attempt with no number", "", true],
    ["an attempt whose number cannot be read", "&attempt=-1e9", true],
  ])("%s of the same run replaces the open one: %p%p", async (_name, number, replaces) => {
    const open = await relay.plugin(attempt("s1", "&attempt=2"));
    const next = await relay.plugin(attempt("s1", number));
    await (replaces ? open : next).closed;
    expect(sessions()).toEqual(["s1"]);
    expect((replaces ? next : open).socket.readyState).toBe(WebSocket.OPEN);
    expect(next.of("relay-rekey")).toEqual([]);
  });

  // A closing socket can stay CLOSING until its peer answers: the run has left all the same.
  test("an old socket still closing does not hold the key, and its close drops nothing", async () => {
    const { ws } = await relay.plugin(RUN_1);
    Object.defineProperty(ws, "readyState", { configurable: true, get: () => WebSocket.CLOSING });
    const fresh = await relay.plugin(RUN_2);
    expect(fresh.of("relay-rekey")).toEqual([]);
    ws.emit("close", 1000, Buffer.alloc(0));
    expect(sessions()).toEqual(["s2"]);
  });

  test.each<[string, ...Parameters<typeof connectionDecision>]>([
    ["accept", undefined, "s1"],
    ["replace", { session: "s1", open: true }, "s1", 1],
    ["replace", { session: "s1", open: true, attempt: 2 }, "s1", 2],
    ["obsolete", { session: "s1", open: true, attempt: 2 }, "s1", 1],
    ["obsolete", { session: "s1", open: false, attempt: 2 }, "s1", 1],
    ["replace", { session: "s1", open: false }, "s2"],
    ["rekey", { session: "s1", open: true, attempt: 2 }, "s2", 1],
  ])("connectionDecision: %s", (decision, ...args) => {
    expect(connectionDecision(...args)).toBe(decision as "accept");
  });

  describe("a socket that never answers a ping", () => {
    const silent: net.Socket[] = [];
    afterEach(() => silent.splice(0).forEach((socket) => socket.destroy()));

    // Until then a newcomer takes a key of its own, which is safe.
    test("keeps the key until the heartbeat drops it", async () => {
      const socket = net.connect(relay.port, "127.0.0.1").on("error", () => {});
      silent.push(socket);
      const headers = [
        `GET /ws?${RUN_1} HTTP/1.1`,
        "Host: 127.0.0.1",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
      ];
      socket
        .on("connect", () => socket.write(headers.join("\r\n") + "\r\n\r\n"))
        .on("data", () => {});
      await until(() => sessions().length > 0);
      const early = await relay.plugin(RUN_2);
      await early.closed;
      expect(early.received).toEqual([COPY]);
      relay.bridge.heartbeat();
      relay.bridge.heartbeat();
      await relay.plugin("fileKey=target&session=s3&durable=1");
      expect(sessions()).toEqual(["s3"]);
    });
  });
});
