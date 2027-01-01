import { beforeEach, describe, expect, test } from "bun:test";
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
  const lost =
    'The script ran. Its picture could not be taken in this call. For the picture alone, call get_screenshot with fileKey "k" and nodeIds ["1:2"]. First check that the same file is open: a copy of it can take its key. Do not run the script again.';
  const text = async (take: () => Promise<ToolResult>, ms = 1000) =>
    textOf({ content: await scriptPictures(["1:2"], ran(), take, ms, "k") });

  // A reason is left out: the relay's are written for a call that did nothing, and say to send it
  // again. get_screenshot gives its own.
  test("follow, or give one line without the relay's words", async () => {
    expect(await text(async () => shown)).toBe("a picture");
    expect(await text(async () => errorResult("Call the tool again."))).toBe(lost);
    expect(await text(() => Promise.reject(new Error("Send the call again.")))).toBe(lost);
    expect(await text(() => new Promise<ToolResult>(() => {}), 5)).toBe(lost);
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

  test("a relay that can't say which file or session answered gets no picture request", async () => {
    for (const [unknown, file] of [
      [{ session: undefined }, 'fileKey "k"'],
      [{ fileKey: undefined }, "the fileKey of the file it ran in (check it with list_files)"],
    ] as const) {
      const reply = (sent: Sent) => ({ ...answer(sent), ...unknown });
      const { result, text, sent } = await run({ screenshot: ["1:2"] }, reply);
      expect([sent.length, result.isError]).toEqual([1, undefined]);
      expect(text).toEndWith(
        `\nThe script ran. Its picture could not be taken in this call. For the picture alone, call get_screenshot with ${file} and nodeIds ["1:2"]. First check that the same file is open: a copy of it can take its key. Do not run the script again.`
      );
    }
  });

  test("a refused picture leaves the edit a success", async () => {
    picture = () => ({ error: "Node not found: 3:4" });
    const { result, text } = await run({ screenshot: ["card"] });
    expect(result.isError).toBeUndefined();
    expect(text).toEndWith(
      '\nThe script ran. Its picture could not be taken in this call. For the picture alone, call get_screenshot with fileKey "k" and nodeIds ["3:4"]. First check that the same file is open: a copy of it can take its key. Do not run the script again.'
    );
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
      const { sent, text } = await run({ screenshot: ["1:2", "card"] });
      expect(sent).toHaveLength(1);
      expect(text).toEndWith(
        'No picture yet: the script is still running. When get_job shows it done, call get_screenshot with fileKey "k" and as nodeIds "1:2" and the id its result has under "card".'
      );
    }
  });

  test("a finished run whose result is no longer kept still gives pictures by id", async () => {
    script = { data: { state: "done", jobId: "j", resultDropped: true, duplicate: true } };
    const byId = await run({ screenshot: ["1:2"] });
    expect(byId.result.content.map(({ type }) => type).join()).toBe("text,text,image");
    const byKey = await run({ screenshot: ["card"] });
    expect(byKey.sent).toHaveLength(1);
    expect(byKey.text).toContain('No picture of "card": the relay no longer keeps the result.');
    expect(byKey.text).toEndWith(
      'call get_screenshot with fileKey "k" and its id; inspect the file to find it. Do not run the script again.'
    );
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
