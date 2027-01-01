import { beforeEach, describe, expect, test } from "bun:test";
import { withHint } from "../../plugin/src/main/error-hints";
import { errorResult, type ToolResult } from "./content.js";
import { scriptPictures, screenshotTargets } from "./script-screenshot.js";
import { callTool, fakeNode, startRelay, textOf, toolsOver, type Sent } from "./testing/harness.js";
import { png, toBase64 } from "./testing/images.js";
import { VERSION } from "./version.js";

const card = { id: "3:4", name: "Card", type: "FRAME" };
const value = { card, id: "5:6", n: 7 };
const ran = (returned?: unknown) => ({ ok: true, value: returned });

describe("which layers a script's screenshot names", () => {
  test.each<[string[], string[]]>([
    [["1:2"], ["1:2"]],
    [["I1:2;3:4"], ["I1:2;3:4"]],
    [["card"], ["3:4"]],
    [["id"], ["5:6"]],
    [
      ["card", "3:4", "id"],
      ["3:4", "5:6"],
    ],
  ])("%p gives %p", (wanted, ids) => {
    expect(screenshotTargets(wanted, ran(value))).toEqual({ ids, notes: [] });
  });

  test("a key that holds no layer gets a note with the keys there are", () => {
    const { ids, notes } = screenshotTargets(["n", "toString", "card"], ran(value));
    expect(ids).toEqual(["3:4"]);
    expect(notes).toEqual([
      'No picture of "n": the script returned no layer under that key. Keys returned: card, id, n.',
      'No picture of "toString": the script returned no layer under that key. Keys returned: card, id, n.',
    ]);
  });

  test("a result without keys says so; an id needs none", () => {
    for (const returned of [undefined, null, "3:4", [card], {}]) {
      const { ids, notes } = screenshotTargets(["card", "1:2"], ran(returned));
      expect(ids).toEqual(["1:2"]);
      expect(notes).toEqual(['No picture of "card": the script returned no object with keys.']);
    }
    const cut = { ok: true, truncated: true, valuePreview: '{"card":' };
    expect(screenshotTargets(["card"], cut).notes[0]).toContain("too long to read its keys");
  });
});

describe("a script's pictures", () => {
  const shown: ToolResult = { content: [{ type: "text", text: "a picture" }] };
  const lost = (reason: string) =>
    `The script ran. Its picture could not be taken: ${reason} Call get_screenshot with fileKey "k" and nodeIds ["1:2"]. Do not run the script again.`;
  const text = async (take: () => Promise<ToolResult>, ms = 1000) =>
    textOf({ content: await scriptPictures(["1:2"], ran(), take, ms, "k") });

  test("follow, or give one line saying why not", async () => {
    expect(await text(async () => shown)).toBe("a picture");
    expect(await text(async () => errorResult("Node not found: 1:2"))).toBe(
      lost("Node not found: 1:2.")
    );
    expect(await text(() => Promise.reject(new Error("Busy.")))).toBe(lost("Busy."));
    const never = () => new Promise<ToolResult>(() => {});
    expect(await text(never, 5)).toBe(lost("it was not ready within this call's time."));
  });
});

const query = { fileKey: "k", fileName: "Brand", session: "s", pluginVersion: VERSION };
const shot = (nodeId: string) => ({
  ...{ nodeId, nodeName: "Card", format: "PNG", scaleUsed: 2 },
  base64: toBase64(png(400, 300)),
});
let script: object;
let picture: ((ids: string[]) => object) | undefined;
/** What the plugin answers a request with. */
const answer = ({ type, nodeIds }: { type: string; nodeIds?: string[] }) =>
  type === "get_screenshot"
    ? (picture?.(nodeIds!) ?? { data: { exports: nodeIds!.map(shot) } })
    : script;
beforeEach(() => {
  script = { data: ran(value) };
  picture = undefined;
});

describe.each(["leader", "follower"])("run_script with screenshot, on a %s", (role) => {
  const over = async (args: object) => {
    const relay = await startRelay();
    try {
      const { received } = await relay.plugin(query, answer);
      const { bridge, follower, port } = relay;
      const leading = {
        sendWithParams: (type: string, ids?: string[], params?: any, key?: string, opts?: any) =>
          bridge.sendWithParams(type, ids, params, key, undefined, undefined, opts),
      };
      const run = toolsOver(role === "follower" ? follower : leading, {}, port).get("run_script")!;
      const plain = await run.call({ code: "1" });
      received.length = 0;
      const calls = [
        await run.call({ code: "1", ...args }),
        await run.call({ code: "1", ...args }),
      ];
      return { plain, calls, received };
    } finally {
      relay.stop();
    }
  };

  test("the result as before, then a line and an image for each layer", async () => {
    const { plain, calls, received } = await over({ screenshot: ["card", "id"] });
    const [{ content, isError }] = calls;
    expect(isError).toBeUndefined();
    expect(content.map(({ type }) => type).join()).toBe("text,text,image,text,image");
    expect(plain.content).toEqual(content.slice(0, 1));
    expect(received[0].params).toEqual({ code: "1" });
    expect(received[1]).toMatchObject({ type: "get_screenshot", nodeIds: ["3:4", "5:6"] });
  });

  test("a repeated requestKey is answered from the first run, with a new picture", async () => {
    const { calls, received } = await over({ requestKey: "once", screenshot: ["card"] });
    expect(received.map(({ type }) => type).join()).toBe(
      "run_script,get_screenshot,get_screenshot"
    );
    for (const { content } of calls) expect(content.at(-1)!.type).toBe("image");
  });
});

describe("run_script with screenshot", () => {
  const at = { fileKey: "k", session: "s" };
  const run = async (args: object, reply: (sent: Sent) => object = (sent) => answer(sent)) => {
    const node = fakeNode((sent) => ({ ...at, ...reply(sent) }));
    const result = await callTool(node, "run_script", { code: "1", ...args });
    return { result, text: textOf(result), sent: node.sent };
  };

  test("asks the file and plugin session that ran the script", async () => {
    const { sent } = await run({ screenshot: ["1:2"] });
    expect(sent[1]).toMatchObject({
      ...{ type: "get_screenshot", nodeIds: ["1:2"], params: { fit: "tiles" }, fileKey: "k" },
      options: { exact: true, session: "s" },
    });
  });

  test("a relay that can't say which session answered gets no picture request", async () => {
    const { result, text, sent } = await run({ screenshot: ["1:2"] }, (sent) => ({
      ...answer(sent),
      session: undefined,
    }));
    expect(sent).toHaveLength(1);
    expect(result.isError).toBeUndefined();
    expect(text).toContain("The script ran. Its picture could not be taken: the relay did not say");
    // The relay's own advice is to call the tool again, which would run the edit twice.
    expect(text).not.toContain("call the tool again");
    expect(text).toContain(
      'relaunch the plugin, then call get_screenshot with fileKey "k" and nodeIds ["1:2"].'
    );
    expect(text).toEndWith("Do not run the script again.");
  });

  test("a refused picture leaves the edit a success", async () => {
    picture = () => ({ error: "Node not found: 3:4" });
    const { result, text } = await run({ screenshot: ["card"] });
    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      'The script ran. Its picture could not be taken: Node not found: 3:4. Call get_screenshot with fileKey "k" and nodeIds ["3:4"]. Do not run the script again.'
    );
  });

  test("a lost connection's advice is kept, but not its advice to run a script again", async () => {
    const hint = withHint(
      "Unable to establish connection to Figma after 10 seconds. Please check your internet connection."
    );
    expect(hint).toContain("If this was a script,");
    picture = () => ({ error: hint });
    const { text } = await run({ screenshot: ["card"] });
    expect(text).toContain("and to check their connection. Call get_screenshot with fileKey");
    expect(text).not.toContain("run it again");
  });

  test("a layer the plugin left out, such as a deleted one, gets a line of its own", async () => {
    picture = () => ({ data: { exports: [shot("3:4")] } });
    const { result, text } = await run({ screenshot: ["1:2", "card"] });
    expect(result.isError).toBeUndefined();
    expect(result.content.map(({ type }) => type).join()).toBe("text,text,image,text");
    expect(text).toContain(
      'The script ran. No picture of 1:2: Figma found no such layer to export; it may have been deleted. Check it with get_node and fileKey "k".'
    );
  });

  test("a name that gives no layer says how to see the edit without repeating it", async () => {
    const cut = { ok: true, truncated: true, valuePreview: '{"card":' };
    for (const data of [ran(), ran(value), cut]) {
      script = { data };
      const { result, text, sent } = await run({ screenshot: ["nope", "none"] });
      expect([sent.length, result.isError]).toEqual([1, undefined]);
      expect(result.content).toHaveLength(2);
      expect(text).toContain('No picture of "nope": ');
      expect(text).toContain('No picture of "none": ');
      expect(text).toEndWith(
        '\nThe script ran. To see a layer, call get_screenshot with fileKey "k" and its id; changes lists the layers it created. Do not run the script again.'
      );
    }
  });

  test("with every layer gone, each gets that line, not advice for get_screenshot", async () => {
    picture = () => ({ error: "No nodes to export. Select nodes or provide nodeIds." });
    const { result, text } = await run({ screenshot: ["1:2"] });
    expect(result.isError).toBeUndefined();
    expect(text).toContain("No picture of 1:2: Figma found no such layer");
    expect(text).not.toContain("Select nodes");
  });

  test("a script that failed, or still runs, sends no picture request", async () => {
    script = { error: "Error: no" };
    const failed = await run({ screenshot: ["1:2"] });
    expect([failed.sent.length, failed.text, failed.result.isError]).toEqual([
      1,
      "Error: no",
      true,
    ]);
    for (const state of ["running", "queued"]) {
      script = { data: { state, jobId: "j" } };
      const { sent, text } = await run({ screenshot: ["1:2"] });
      expect(sent).toHaveLength(1);
      expect(text).toContain(
        'No picture yet: the script is still running. When get_job shows it done, call get_screenshot with fileKey "k".'
      );
    }
  });

  test("with fonts and with helpers too", async () => {
    const files = [{ ...query, editorType: "figma" }] as any;
    const node = fakeNode((sent) => ({ ...at, ...answer(sent) }), files);
    const args = { code: "1", use: ["slug"], fonts: [{ family: "Inter", style: "Bold" }] };
    const deps = { listFiles: async () => ({ files, serverVersion: VERSION }) };
    const result = await callTool(node, "run_script", { ...args, screenshot: ["card"] }, deps);
    expect(node.sent.map(({ type }) => type)).toEqual(["run_script_fonts", "get_screenshot"]);
    expect(node.sent[0].params).toEqual({ use: args.use, code: "1", fonts: args.fonts });
    expect(result.content.at(-1)!.type).toBe("image");
  });

  test("takes one to three entries", async () => {
    for (const screenshot of [[], [""], ["1:1", "1:2", "1:3", "1:4"]]) {
      const { result, sent } = await run({ screenshot });
      expect([result.isError, sent.length]).toEqual([true, 0]);
    }
  });
});
