import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { encodePixels } from "./image-codecs.js";
import { ImageRunner } from "./image-runner.js";
import { validateRpc } from "./schema.js";
import { registerTools } from "./tools.js";

/**
 * Captures every registered handler and runs each send through `validateRpc`,
 * so a handler test also proves its payload survives the follower → leader hop:
 * what the plugin would receive is the validated params plus the transport ids.
 */
interface SentRequest {
  type: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  fileKey?: string;
}

const handlers = new Map<string, (...args: any[]) => Promise<any>>();
const registrations: string[] = [];
const descriptions = new Map<string, string>();
const sent: SentRequest[] = [];
let nextData: unknown;
let nextNotice: string | undefined;
let nextThrow: Error | undefined;
/** The options of the last call. */
let nextOptions: Record<string, unknown> | undefined;

const node = {
  listConnectedFiles: () => [],
  async send(type: string, nodeIds?: string[], fileKey?: string) {
    return node.sendWithParams(type, nodeIds, undefined, fileKey);
  },
  async sendWithParams(
    type: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    options?: Record<string, unknown>
  ) {
    nextOptions = options;
    const validation = validateRpc(type, nodeIds, params);
    if (validation.error) return { type, requestId: "r", error: validation.error };
    sent.push({ type, nodeIds, params: validation.params ?? params, fileKey });
    if (nextThrow) throw nextThrow;
    return {
      type,
      requestId: "r",
      data: nextData ?? { ok: true },
      ...(nextNotice ? { notice: nextNotice } : {}),
    };
  },
};

/** Stands in for the image helper: records each call and answers with a fixed 20×10 image. */
const runnerCalls: { bytes: Uint8Array; op: any }[] = [];
let runnerResult: Record<string, unknown> = {};
let runnerError: Error | undefined;
const fakeRunner = {
  reserve: () => ({ release() {} }),
  async run(bytes: Uint8Array, op: any) {
    runnerCalls.push({ bytes, op });
    if (runnerError) throw runnerError;
    if (op.kind === "info") return { width: 20, height: 10, format: "png" };
    return {
      bytes: Uint8Array.from([65, 66, 67]),
      width: 20,
      height: 10,
      format: op.format ?? "png",
      sourceWidth: 20,
      sourceHeight: 10,
      ...runnerResult,
    };
  },
};

beforeEach(() => {
  handlers.clear();
  registrations.length = 0;
  sent.length = 0;
  runnerCalls.length = 0;
  runnerResult = {};
  runnerError = undefined;
  nextData = undefined;
  nextNotice = undefined;
  nextThrow = undefined;
  registerTools(
    {
      tool(name: string, ...args: any[]) {
        registrations.push(name);
        if (typeof args[0] === "string") descriptions.set(name, args[0]);
        handlers.set(name, args.at(-1));
      },
    } as any,
    node as any,
    0,
    { imageRunner: fakeRunner }
  );
});

const call = async (name: string, args: Record<string, unknown>) => {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`${name} is not registered`);
  return handler(args);
};

const NEW_TOOLS = [
  "get_prototype_connections",
  "trace_prototype_flow",
  "create_svg",
  "process_image",
  "fit_to_content",
  "distribute_horizontally",
  "distribute_vertically",
  "align_to_grid",
  "place_below",
  "place_right_of",
  "duplicate_with_offset",
];

describe("upstream tool registrations", () => {
  test("each of the ten new tools is registered exactly once", () => {
    for (const name of NEW_TOOLS) {
      expect(registrations.filter((n) => n === name).length, name).toBe(1);
    }
  });

  test("no tool is registered twice", () => {
    expect(new Set(registrations).size).toBe(registrations.length);
  });
});

describe("node-addressed requests survive the follower hop", () => {
  test("get_node forwards includePrototype with its id and fileKey", async () => {
    const result = await call("get_node", { nodeId: "1:2", includePrototype: true, fileKey: "k" });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([
      { type: "get_node", nodeIds: ["1:2"], params: { includePrototype: true }, fileKey: "k" },
    ]);
  });

  test("a two-node property batch reaches both nodes with only the patch", async () => {
    const result = await call("set_node_properties", {
      nodeIds: ["1:2", "I1:3;4:5"],
      visible: false,
      fileKey: "k",
    });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([
      {
        type: "set_node_properties",
        nodeIds: ["1:2", "I1:3;4:5"],
        params: { visible: false },
        fileKey: "k",
      },
    ]);
  });
});

describe("fields on JSON reads", () => {
  const tree = {
    id: "1:2",
    name: "A",
    fills: [1],
    children: [{ id: "1:3", name: "B", fills: [2] }],
  };

  test("tools without fields return exactly today's text", async () => {
    nextData = tree;
    const result = await call("get_node", { nodeId: "1:2" });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(tree) }]);
  });

  test("fields filters the reply and is not forwarded", async () => {
    nextData = tree;
    const result = await call("get_node", {
      nodeId: "1:2",
      fields: ["id", "name"],
      includePrototype: true,
      fileKey: "k",
    });
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({ id: "1:2", name: "A", children: [{ id: "1:3", name: "B" }] }),
      },
    ]);
    expect(sent).toEqual([
      { type: "get_node", nodeIds: ["1:2"], params: { includePrototype: true }, fileKey: "k" },
    ]);
  });

  // Each tool filters its reply with fields and never forwards fields to the plugin.
  const FIELD_TOOLS: Array<{ tool: string; args: Record<string, unknown>; nodeIds?: string[] }> = [
    { tool: "get_document", args: {} },
    { tool: "get_node", args: { nodeId: "1:2" }, nodeIds: ["1:2"] },
    { tool: "get_selection", args: {} },
    { tool: "get_layout_tree", args: { rootId: "1:2" }, nodeIds: ["1:2"] },
    { tool: "get_variable_defs", args: {} },
    { tool: "get_styles", args: {} },
  ];

  for (const { tool, args, nodeIds } of FIELD_TOOLS) {
    test(`${tool} filters with fields and does not forward them`, async () => {
      nextData = tree;
      const result = await call(tool, { ...args, fields: ["id"] });
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([
        { type: "text", text: JSON.stringify({ id: "1:2", children: [{ id: "1:3" }] }) },
      ]);
      expect(sent).toHaveLength(1);
      expect(sent[0].type).toBe(tool);
      expect(sent[0].nodeIds).toEqual(nodeIds);
      expect(sent[0].params).not.toHaveProperty("fields");
    });
  }

  test("no match adds a second block naming the top-level keys", async () => {
    nextData = tree;
    const result = await call("get_node", { nodeId: "1:2", fields: ["bogus"] });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify({ children: [{}] }) },
      {
        type: "text",
        text: "None of these fields exist here. Keys at the top level: id, name, fills, children.",
      },
    ]);
  });
});

describe("prototype tools", () => {
  test("get_prototype_connections sends an instance-child root on nodeIds", async () => {
    const result = await call("get_prototype_connections", {
      nodeId: "I1:2;3:4",
      maxNodes: 10,
      includeEmpty: true,
      fileKey: "k",
    });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([
      {
        type: "get_prototype_connections",
        nodeIds: ["I1:2;3:4"],
        params: { maxNodes: 10, includeEmpty: true },
        fileKey: "k",
      },
    ]);
  });

  test("get_prototype_connections without a root sends no ids", async () => {
    await call("get_prototype_connections", { fileKey: "k" });
    expect(sent).toEqual([
      { type: "get_prototype_connections", nodeIds: undefined, params: {}, fileKey: "k" },
    ]);
  });

  test("trace_prototype_flow sends its start and limits", async () => {
    await call("trace_prototype_flow", { nodeId: "1:2", maxScreens: 4, fileKey: "k" });
    expect(sent).toEqual([
      { type: "trace_prototype_flow", nodeIds: ["1:2"], params: { maxScreens: 4 }, fileKey: "k" },
    ]);
  });
});

describe("create_svg", () => {
  test("inline markup reaches the plugin as svgText with its placement and fileKey", async () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const result = await call("create_svg", {
      source: svg,
      name: "Logo",
      parentId: "1:2",
      x: 4,
      width: 10,
      fileKey: "k",
    });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([
      {
        type: "create_svg",
        nodeIds: undefined,
        params: { svgText: svg, name: "Logo", parentId: "1:2", x: 4, width: 10 },
        fileKey: "k",
      },
    ]);
  });

  test("markup without an svg root never reaches the plugin", async () => {
    const result = await call("create_svg", { source: "<html/>", fileKey: "k" });
    expect(result.isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("process_image", () => {
  const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const pngHeader = (width: number, height: number) =>
    Buffer.from([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...be32(13),
      0x49,
      0x48,
      0x44,
      0x52,
      ...be32(width),
      ...be32(height),
      8,
      6,
      0,
      0,
      0,
    ]).toString("base64");
  const pngBase64 = pngHeader(20, 10);

  test("process_image never sends a plugin request", async () => {
    const result = await call("process_image", {
      source: { base64: pngBase64 },
      maxSidePx: 8,
      format: "webp",
    });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([]);
    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0].op).toEqual({
      kind: "transform",
      maxSidePx: 8,
      format: "webp",
      inline: true,
    });
    const info = await call("process_image", { source: { base64: pngBase64 }, info: true });
    expect(info.isError).toBeUndefined();
    expect(sent).toEqual([]);
  });

  test("process_image works with no file connected", async () => {
    expect(node.listConnectedFiles()).toEqual([]);
    const result = await call("process_image", { source: { base64: pngBase64 }, info: true });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      width: 20,
      height: 10,
      format: "png",
      bytes: Buffer.from(pngBase64, "base64").length,
      original: {
        width: 20,
        height: 10,
        format: "png",
        bytes: Buffer.from(pngBase64, "base64").length,
      },
    });
    expect(result.content).toHaveLength(1);
    // Measuring reads the header in the relay; no image helper is involved.
    expect(runnerCalls).toEqual([]);
  });

  test("asking for nothing measures the image", async () => {
    const result = await call("process_image", { source: { base64: pngBase64 } });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ width: 20, height: 10 });
    expect(runnerCalls).toEqual([]);
  });

  test("a transform result reports both sizes and carries the image block", async () => {
    const result = await call("process_image", {
      source: { base64: pngBase64 },
      width: 10,
      crop: { x: 0, y: 0, width: 5, height: 5 },
      quality: 0.5,
    });
    expect(runnerCalls[0].op).toEqual({
      kind: "transform",
      width: 10,
      crop: { x: 0, y: 0, width: 5, height: 5 },
      quality: 0.5,
      inline: true,
    });
    const summary = JSON.parse(result.content[0].text);
    expect(summary).toMatchObject({ width: 20, height: 10, format: "png", bytes: 3 });
    expect(summary.original).toMatchObject({ width: 20, height: 10, format: "png" });
    expect(result.content[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" });
  });

  describe("output.path and inline results", () => {
    const originalCwd = process.cwd();
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), "proc-img-"));
      process.chdir(dir);
    });
    afterEach(async () => {
      process.chdir(originalCwd);
      await rm(dir, { recursive: true, force: true });
    });

    test("output.path writes the file, reports savedTo and returns no image block", async () => {
      const result = await call("process_image", {
        source: { base64: pngBase64 },
        output: { path: "out/a.webp" },
      });
      expect(result.isError).toBeUndefined();
      expect(runnerCalls[0].op).toMatchObject({
        kind: "transform",
        format: "webp",
        inline: false,
      });
      const summary = JSON.parse(result.content[0].text);
      expect(summary.savedTo).toEndWith(path.join("out", "a.webp"));
      expect((await readFile(path.join(dir, "out", "a.webp"))).toString()).toBe("ABC");
      expect(result.content.some((b: any) => b.type === "image")).toBe(false);
    });

    test("a second write to the same path is refused with a next step", async () => {
      const args = { source: { base64: pngBase64 }, output: { path: "a.png" } };
      expect((await call("process_image", args)).isError).toBeUndefined();
      const again = await call("process_image", args);
      expect(again.isError).toBe(true);
      expect(again.content[0].text).toContain("output.path");
      expect(again.content[0].text).toMatch(/new file name|delete/);
    });

    test("an existing output file is refused before the source is loaded", async () => {
      await writeFile(path.join(dir, "taken.png"), "old");
      const result = await call("process_image", {
        source: { base64: pngBase64 },
        output: { path: "taken.png" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("already exists");
      expect(result.content[0].text).toMatch(/new file name|delete/);
      expect(runnerCalls).toEqual([]);
      expect((await readFile(path.join(dir, "taken.png"))).toString()).toBe("old");
    });

    test("an output path that is a folder is refused with an example file name", async () => {
      await mkdir(path.join(dir, "out.png"));
      const result = await call("process_image", {
        source: { base64: pngBase64 },
        output: { path: "out.png" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("must name a file");
      expect(result.content[0].text).toContain("out/result.webp");
      expect(runnerCalls).toEqual([]);
    });

    test("an extension that names no format is refused before loading, unless format is given", async () => {
      const refused = await call("process_image", {
        source: { base64: pngBase64 },
        output: { path: "a.bin" },
      });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toMatch(/\.png, \.jpg, \.jpeg or \.webp.*format/);
      expect(runnerCalls).toEqual([]);
      const ok = await call("process_image", {
        source: { base64: pngBase64 },
        format: "png",
        output: { path: "a.bin" },
      });
      expect(ok.isError).toBeUndefined();
    });

    test("info with output is refused before loading", async () => {
      const result = await call("process_image", {
        source: { base64: pngBase64 },
        info: true,
        output: { path: "a.png" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("info only reports the size");
      expect(runnerCalls).toEqual([]);
    });

    test("an inline result carries an image block with the format's mime type", async () => {
      const result = await call("process_image", {
        source: { base64: pngBase64 },
        format: "webp",
      });
      expect(result.content[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/webp" });
    });

    test("an inline result over 8,000 px on a side is refused, a saved one is not", async () => {
      runnerResult = { width: 8001, height: 100 };
      const inline = await call("process_image", { source: { base64: pngBase64 }, format: "png" });
      expect(inline.isError).toBe(true);
      expect(inline.content[0].text).toContain("8,000 px");
      const saved = await call("process_image", {
        source: { base64: pngBase64 },
        output: { path: "big.png" },
      });
      expect(saved.isError).toBeUndefined();
    });

    test("an inline result over 5 MB of base64 is refused with a next step", async () => {
      runnerResult = { bytes: new Uint8Array(4_000_000) };
      const inline = await call("process_image", { source: { base64: pngBase64 }, format: "png" });
      expect(inline.isError).toBe(true);
      expect(inline.content[0].text).toContain("Pass output.path");
    });

    test("an output path outside the working directory is named output.path", async () => {
      const result = await call("process_image", {
        source: { base64: pngBase64 },
        output: { path: path.join(os.tmpdir(), "elsewhere.png") },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("output.path");
      expect(runnerCalls).toEqual([]);
    });
  });

  test("a source over the pixel limit never reaches the runner", async () => {
    const result = await call("process_image", { source: { base64: pngHeader(40000, 10) } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("40000×10 px");
    expect(runnerCalls).toEqual([]);
  });

  test("a 41 million pixel source is refused and says 40 million", async () => {
    const result = await call("process_image", { source: { base64: pngHeader(6400, 6400) } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("40 million pixels");
    expect(runnerCalls).toEqual([]);
  });

  test("a format that contradicts the output extension is refused before loading", async () => {
    const result = await call("process_image", {
      source: { base64: pngBase64 },
      format: "png",
      output: { path: "out.jpg" },
    });
    expect(result.isError).toBe(true);
    expect(runnerCalls).toEqual([]);
  });

  test("a runner failure comes back as an error result", async () => {
    runnerError = new Error("The image helper stopped. Try a smaller size.");
    const result = await call("process_image", { source: { base64: pngBase64 }, width: 5 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Try a smaller size");
  });

  // Every queued transform holds its whole source in the relay, so a burst past the runner's
  // places is refused before anything is loaded; a header-only info call takes no place.
  test("a burst past the image places is refused as busy before its source is loaded", async () => {
    const hanging = () =>
      Object.assign(new EventEmitter(), {
        send: () => true,
        kill() {
          const self = this as unknown as EventEmitter;
          setTimeout(() => {
            self.emit("exit", null);
            self.emit("disconnect");
          }, 0);
          return true;
        },
      });
    const runner = new ImageRunner({ spawn: hanging as any, timeoutMs: 150, maxJobs: 2 });
    const burst = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...a: any[]) => burst.set(name, a.at(-1)) } as any,
      node as any,
      0,
      { imageRunner: runner }
    );
    const run = burst.get("process_image")!;
    const busy = [
      run({ source: { base64: pngBase64 }, width: 5 }),
      run({ source: { base64: pngBase64 }, width: 5 }),
    ];
    // This path does not exist: reading it would fail with "not found", not "busy".
    const third = await run({ source: { path: "no-such-image.png" }, width: 5 });
    expect(third.isError).toBe(true);
    expect(third.content[0].text).toMatch(/busy with 2 other images.*try again/i);
    const info = await run({ source: { base64: pngBase64 }, info: true });
    expect(info.isError).toBeUndefined();

    // Both places come back when their calls fail (here, on the time limit).
    for (const result of await Promise.all(busy)) expect(result.isError).toBe(true);
    const after = await run({ source: { path: "no-such-image.png" }, width: 5 });
    expect(after.content[0].text).not.toMatch(/busy/);
  });

  // Screenshots take a place too, before the plugin is asked: a mixed burst never holds more
  // images in the relay than there are places.
  test("a mixed burst of screenshots and transforms never holds more than the places", async () => {
    const hanging = () =>
      Object.assign(new EventEmitter(), {
        pid: 1,
        send: () => true,
        kill() {
          const self = this as unknown as EventEmitter;
          setTimeout(() => {
            self.emit("exit", null);
            self.emit("disconnect");
          }, 0);
          return true;
        },
      });
    const runner = new ImageRunner({ spawn: hanging as any, timeoutMs: 150, maxJobs: 2 });
    let held = 0;
    let most = 0;
    const counted = {
      run: runner.run.bind(runner),
      reserve: () => {
        const slot = runner.reserve();
        most = Math.max(most, ++held);
        return {
          release: () => {
            held--;
            slot.release();
          },
        };
      },
    };
    const tools = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...a: any[]) => tools.set(name, a.at(-1)) } as any,
      node as any,
      0,
      { imageRunner: counted as any }
    );
    // A tall export the relay must cut into tiles, so the screenshot waits on the helper.
    nextData = {
      exports: [
        {
          nodeId: "1:1",
          nodeName: "Tall",
          format: "PNG",
          base64: Buffer.from(pngHeader(400, 1600), "base64").toString("base64"),
          width: 400,
          height: 1600,
          tiles: [0, 1, 2, 3].map((i) => ({ x: 0, y: i * 400, width: 400, height: 400 })),
        },
      ],
    };
    const shot = tools.get("get_screenshot")!({ nodeIds: ["1:1"] });
    const transform = tools.get("process_image")!({ source: { base64: pngBase64 }, width: 5 });
    sent.length = 0;
    const refused = await tools.get("get_screenshot")!({ nodeIds: ["1:2"] });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/busy with 2 other images/);
    // The refused screenshot was never asked of the plugin.
    expect(sent).toEqual([]);
    const refusedTransform = await tools.get("process_image")!({
      source: { path: "no-such-image.png" },
      width: 5,
    });
    expect(refusedTransform.content[0].text).toMatch(/busy/);
    await Promise.all([shot, transform]);
    expect(most).toBe(2);
    expect(held).toBe(0);
  });

  // Measuring reads only the header, so it takes no place and works while every place is held.
  test("info on a path or base64 source works while every place is held", async () => {
    const runner = {
      run: fakeRunner.run,
      reserve: () => {
        throw new Error("The relay is busy with 3 other images. Try again in a moment.");
      },
    };
    const tools = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...a: any[]) => tools.set(name, a.at(-1)) } as any,
      node as any,
      0,
      { imageRunner: runner as any }
    );
    const info = await tools.get("process_image")!({ source: { base64: pngBase64 }, info: true });
    expect(info.isError).toBeUndefined();
    expect(JSON.parse(info.content[0].text)).toMatchObject({ width: 20, height: 10 });
    // A URL is downloaded whole, so it needs a place.
    const url = await tools.get("process_image")!({
      source: { url: "https://example.com/a.png" },
      info: true,
    });
    expect(url.content[0].text).toMatch(/busy/);
  });

  // SVG and PDF exports are passed on as JSON and never reach the helper.
  test("an SVG or PDF screenshot works while every place is held; a PNG is refused", async () => {
    const runner = {
      run: fakeRunner.run,
      reserve: () => {
        throw new Error("The relay is busy with 3 other images. Try again in a moment.");
      },
    };
    const tools = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...a: any[]) => tools.set(name, a.at(-1)) } as any,
      node as any,
      0,
      { imageRunner: runner as any }
    );
    for (const format of ["SVG", "PDF"]) {
      nextData = { exports: [{ nodeId: "1:1", nodeName: "Icon", format, base64: "AQID" }] };
      const shot = await tools.get("get_screenshot")!({ nodeIds: ["1:1"], format });
      expect(shot.isError).toBeUndefined();
      expect(shot.content[0].text).toContain("AQID");
    }
    const png = await tools.get("get_screenshot")!({ nodeIds: ["1:1"], format: "PNG" });
    expect(png.content[0].text).toMatch(/busy/);
  });

  test("process_image shrinks a real PNG end to end", async () => {
    const rgba = new Uint8Array(60 * 40 * 4).fill(200);
    const png = await encodePixels(rgba, 60, 40, "png");
    // The shared registration above injects a fake runner; this one registers the tools a second
    // time with no runner, so process_image runs through the real helpers.
    const handlers2 = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...a: any[]) => handlers2.set(name, a.at(-1)) } as any,
      node as any,
      0
    );
    const result = await handlers2.get("process_image")!({
      source: { base64: Buffer.from(png).toString("base64") },
      maxSidePx: 30,
      format: "webp",
    });
    expect(result.isError).toBeUndefined();
    const summary = JSON.parse(result.content[0].text);
    expect(summary).toMatchObject({ width: 30, height: 20, format: "webp" });
    expect(summary.original).toMatchObject({ width: 60, height: 40, format: "png" });
    expect(result.content[1].mimeType).toBe("image/webp");
    const out = Buffer.from(result.content[1].data, "base64");
    expect(out.subarray(0, 4).toString()).toBe("RIFF");
    expect(out.length).toBe(summary.bytes);
    expect(sent).toEqual([]);
  }, 60_000);
});

describe("set_node_properties", () => {
  test("the old single nodeId form still works", async () => {
    const result = await call("set_node_properties", { nodeId: "1:2", visible: false });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([
      {
        type: "set_node_properties",
        nodeIds: ["1:2"],
        params: { visible: false },
        fileKey: undefined,
      },
    ]);
  });

  test("nodeIds wins when both forms are given", async () => {
    await call("set_node_properties", { nodeId: "1:2", nodeIds: ["3:4"], x: 1 });
    expect(sent[0].nodeIds).toEqual(["3:4"]);
  });

  test("missing ids, an empty id list and an empty patch are refused before sending", async () => {
    for (const args of [{ visible: true }, { nodeIds: [], visible: true }, { nodeId: "1:2" }]) {
      const result = await call("set_node_properties", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(sent).toEqual([]);
  });
});

describe("node-list tools keep their transport ids", () => {
  test("duplicate, reparent, group and delete still reach the plugin with ids", async () => {
    await call("duplicate_nodes", { nodeIds: ["1:2"], fileKey: "k" });
    await call("reparent_nodes", { nodeIds: ["1:2"], parentId: "3:4", fileKey: "k" });
    await call("group_nodes", { nodeIds: ["1:2", "1:3"], fileKey: "k" });
    await call("delete_nodes", { nodeIds: ["1:2"], confirm: true, fileKey: "k" });
    expect(sent.map((r) => [r.type, r.nodeIds, r.params])).toEqual([
      ["duplicate_nodes", ["1:2"], {}],
      ["reparent_nodes", ["1:2"], { parentId: "3:4" }],
      ["group_nodes", ["1:2", "1:3"], {}],
      ["delete_nodes", ["1:2"], { confirm: true }],
    ]);
  });
});

describe("layout helpers survive the follower hop", () => {
  test("each helper sends its ids on nodeIds and its options as params", async () => {
    await call("fit_to_content", { nodeId: "1:1", padding: 4, fileKey: "k" });
    await call("distribute_horizontally", { nodeIds: ["1:1", "1:2", "I1:3;4:5"], fileKey: "k" });
    await call("distribute_vertically", { nodeIds: ["1:1", "1:2", "1:3"], fileKey: "k" });
    await call("align_to_grid", { nodeIds: ["1:1"], gridSize: 8, fileKey: "k" });
    await call("place_below", {
      nodeId: "1:1",
      relativeToId: "1:2",
      gap: 3,
      align: "center",
      fileKey: "k",
    });
    await call("place_right_of", { nodeId: "I1:3;4:5", relativeToId: "1:2", fileKey: "k" });
    await call("duplicate_with_offset", {
      nodeIds: ["1:1"],
      offsetX: 5,
      offsetY: -3,
      fileKey: "k",
    });
    expect(
      sent.map((r) => [r.type, r.nodeIds, JSON.parse(JSON.stringify(r.params ?? {})), r.fileKey])
    ).toEqual([
      ["fit_to_content", ["1:1"], { padding: 4 }, "k"],
      ["distribute_horizontally", ["1:1", "1:2", "I1:3;4:5"], {}, "k"],
      ["distribute_vertically", ["1:1", "1:2", "1:3"], {}, "k"],
      ["align_to_grid", ["1:1"], { gridSize: 8 }, "k"],
      ["place_below", ["1:1"], { relativeToId: "1:2", gap: 3, align: "center" }, "k"],
      ["place_right_of", ["I1:3;4:5"], { relativeToId: "1:2" }, "k"],
      ["duplicate_with_offset", ["1:1"], { offsetX: 5, offsetY: -3 }, "k"],
    ]);
  });
});

describe("FigJam creators", () => {
  test("create_sticky normalises characters onto text before sending", async () => {
    await call("create_sticky", { characters: "Idea", isWideWidth: true, fileKey: "k" });
    expect(sent).toEqual([
      {
        type: "create_sticky",
        nodeIds: undefined,
        params: { text: "Idea", isWideWidth: true },
        fileKey: "k",
      },
    ]);
  });

  test("create_connector with a floating start reaches the plugin", async () => {
    const result = await call("create_connector", {
      startX: 0,
      startY: 0,
      endNodeId: "1:2",
      text: "go",
      fileKey: "k",
    });
    expect(result.isError).toBeUndefined();
    expect(sent[0].params).toEqual({ startX: 0, startY: 0, endNodeId: "1:2", text: "go" });
  });

  test("a half coordinate is refused before sending", async () => {
    const result = await call("create_connector", { startX: 0, endNodeId: "1:2" });
    expect(result.isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("find_free_space", () => {
  test("sends its options as params, with no node ids, and keeps the fileKey", async () => {
    nextData = { x: 0, y: 0, width: 10, height: 10, pageId: "0:1", occupiedCount: 0 };
    const result = await call("find_free_space", {
      pageId: "0:1",
      sectionId: "1:2",
      width: 10,
      height: 10,
      nearNodeId: "1:3",
      prefer: "below",
      gap: 50,
      fileKey: "k",
    });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([
      {
        type: "find_free_space",
        nodeIds: undefined,
        params: {
          pageId: "0:1",
          sectionId: "1:2",
          width: 10,
          height: 10,
          nearNodeId: "1:3",
          prefer: "below",
          gap: 50,
        },
        fileKey: "k",
      },
    ]);
  });
});

describe("file_notes", () => {
  test("sends action and text as params and keeps the fileKey", async () => {
    nextData = { entries: [], totalChars: 0, limit: 20000 };
    const result = await call("file_notes", {
      action: "append",
      text: "left: footer",
      fileKey: "k",
    });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual([
      {
        type: "file_notes",
        nodeIds: undefined,
        params: { action: "append", text: "left: footer" },
        fileKey: "k",
      },
    ]);
  });

  test("the description opens with what the notes are and says they are not comments", async () => {
    const description = descriptions.get("file_notes") ?? "";
    expect(description.split(". ")[0]).toContain("20000");
    expect(description.split(". ")[0]).toContain("per plugin");
    expect(description.split(". ")[0]).toContain("not Figma comments");
  });

  test("the first sentence says append and replace are refused in Dev Mode", () => {
    const first = (descriptions.get("file_notes") ?? "").split(". ")[0];
    expect(first).toContain("Dev Mode");
    expect(first).toMatch(/append and replace/);
  });
});

// A keyed retry of an import whose source file is gone (often a temporary file) is answered from
// the stored job with that requestKey; the source is read only for an import that will run.
describe("import_html_layers keyed retry without its source file", () => {
  test("is answered from the stored job, and nothing is imported", async () => {
    nextData = { state: "done", tool: "import_html_layers", jobId: "j1", data: { ok: true } };
    const result = await call("import_html_layers", {
      source: "gone-layers.json",
      fileKey: "f",
      requestKey: "k",
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).toContain("stored record of job j1");
    expect(sent.map((s) => s.type)).toEqual(["get_job"]);
    // Held to this file and this tool by the relay, so no other job is marked read.
    expect(nextOptions).toEqual({ storedJobOf: "import_html_layers" });
  });

  test("without a stored import job, the missing source is the error", async () => {
    nextData = { state: "none", requestKey: "k" };
    const keyed = await call("import_html_layers", {
      source: "gone-layers.json",
      fileKey: "f",
      requestKey: "k",
    });
    expect(keyed.isError).toBe(true);
    nextData = { state: "done", tool: "run_script", jobId: "j9" };
    const other = await call("import_html_layers", {
      source: "gone-layers.json",
      fileKey: "f",
      requestKey: "k",
    });
    expect(other.isError).toBe(true);
    expect(sent.some((s) => s.type === "import_html_layers")).toBe(false);
  });

  // The relay's own word on the job (another run holds the file's key now) is kept beside it.
  test("the relay's notice on the stored job is shown too", async () => {
    nextData = { state: "done", tool: "import_html_layers", jobId: "j1", data: { ok: true } };
    nextNotice = "Note: that key is now held by another run of the plugin.";
    const result = await call("import_html_layers", {
      source: "gone-layers.json",
      fileKey: "f",
      requestKey: "k",
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).toContain("stored record of job j1");
    expect(JSON.stringify(result)).toContain("another run of the plugin");
  });

  test("a lookup that fails leaves the missing source as the error", async () => {
    nextThrow = new Error("Leader returned status 500");
    const result = await call("import_html_layers", {
      source: "gone-layers.json",
      fileKey: "f",
      requestKey: "k",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("gone-layers.json");
    expect(JSON.stringify(result)).not.toContain("status 500");
  });
});

/** Each tool from upstream v0.0.31, its arguments, and what reaches the plugin after the hop. */
const DESIGN_SYSTEM_CALLS: Array<
  [tool: string, args: Record<string, unknown>, nodeIds: string[] | undefined, params: object]
> = [
  [
    "set_node_constraints",
    { nodeIds: ["1:2", "1:3"], horizontal: "STRETCH" },
    ["1:2", "1:3"],
    { horizontal: "STRETCH" },
  ],
  ["apply_paint_style", { nodeId: "1:2", styleId: "S:1," }, ["1:2"], { styleId: "S:1," }],
  ["apply_text_style", { nodeId: "1:2", styleId: "Body" }, ["1:2"], { styleId: "Body" }],
  ["apply_effect_style", { nodeId: "1:2", styleId: "Card" }, ["1:2"], { styleId: "Card" }],
  ["create_component_from_node", { nodeId: "1:2", name: "Button" }, ["1:2"], { name: "Button" }],
  [
    "combine_as_variants",
    { nodeIds: ["1:2", "1:3"], layout: "GRID", columns: 2 },
    ["1:2", "1:3"],
    { layout: "GRID", columns: 2 },
  ],
  [
    "create_variant_matrix",
    { componentId: "1:2", axes: { Type: ["A", "B"] }, gap: 24 },
    ["1:2"],
    { axes: { Type: ["A", "B"] }, gap: 24 },
  ],
  [
    "add_component_property",
    { componentId: "1:2", name: "Label", type: "TEXT", defaultValue: "Go", bindTo: ["1:3"] },
    ["1:2"],
    { name: "Label", type: "TEXT", defaultValue: "Go", bindTo: ["1:3"] },
  ],
  [
    "edit_component_property",
    { componentId: "1:2", property: "Label", defaultValue: "Save" },
    ["1:2"],
    { property: "Label", defaultValue: "Save" },
  ],
  [
    "delete_component_property",
    { componentId: "1:2", property: "Label", confirm: true },
    ["1:2"],
    { property: "Label", confirm: true },
  ],
  [
    "create_instance",
    { componentId: "1:2", variant: { State: "Hover" }, parentId: "1:9" },
    ["1:2"],
    { variant: { State: "Hover" }, parentId: "1:9" },
  ],
  [
    "set_instance_properties",
    { nodeId: "1:2", properties: { Label: "Save" } },
    ["1:2"],
    { properties: { Label: "Save" } },
  ],
  [
    "create_variable_collection",
    { name: "Theme", modes: ["Light", "Dark"] },
    undefined,
    { name: "Theme", modes: ["Light", "Dark"] },
  ],
  [
    "update_variable_collection",
    { collection: "Theme", addModes: ["Dim"] },
    undefined,
    { collection: "Theme", addModes: ["Dim"] },
  ],
  [
    "create_variables",
    {
      collection: "Theme",
      items: [{ name: "bg", type: "COLOR", valuesByMode: { Light: "#fff" } }],
    },
    undefined,
    {
      collection: "Theme",
      items: [{ name: "bg", type: "COLOR", valuesByMode: { Light: "#fff" } }],
    },
  ],
  [
    "update_variables",
    { items: [{ variable: "bg", value: { alias: "surface" } }] },
    undefined,
    { items: [{ variable: "bg", value: { alias: "surface" } }] },
  ],
  [
    "delete_variables",
    { variables: ["bg"], confirm: true },
    undefined,
    { variables: ["bg"], confirm: true },
  ],
  [
    "bind_variables",
    { nodeIds: ["1:2"], bindings: { fills: "bg", padding: null } },
    ["1:2"],
    { bindings: { fills: "bg", padding: null } },
  ],
  [
    "set_variable_mode",
    { nodeId: "1:2", collection: "Theme", mode: null },
    ["1:2"],
    { collection: "Theme", mode: null },
  ],
  [
    "create_paint_style",
    { name: "Brand", solid: { hex: "#ff0000" } },
    undefined,
    { name: "Brand", solid: { hex: "#ff0000" } },
  ],
  [
    "create_text_style",
    { name: "H1", fontFamily: "Inter", fontStyle: "Bold", fontSize: 28, lineHeightPx: 36 },
    undefined,
    { name: "H1", fontFamily: "Inter", fontStyle: "Bold", fontSize: 28, lineHeightPx: 36 },
  ],
  [
    "create_effect_style",
    { name: "Blur", effects: [{ type: "LAYER_BLUR", radius: 4 }] },
    undefined,
    { name: "Blur", effects: [{ type: "LAYER_BLUR", radius: 4 }] },
  ],
  ["update_style", { style: "H1", fontSize: 30 }, undefined, { style: "H1", fontSize: 30 }],
  [
    "delete_styles",
    { styles: ["H1"], confirm: true },
    undefined,
    { styles: ["H1"], confirm: true },
  ],
  [
    "set_flow_starting_points",
    { flows: [{ nodeId: "1:2", name: "Main" }] },
    undefined,
    { flows: [{ nodeId: "1:2", name: "Main" }] },
  ],
  ["set_layout_sizing", { nodeId: "1:2", horizontal: "FILL" }, ["1:2"], { horizontal: "FILL" }],
  ["clear_paints", { nodeIds: ["1:2"], target: "stroke" }, ["1:2"], { target: "stroke" }],
];

describe("the design system tools from upstream v0.0.31", () => {
  test.each(DESIGN_SYSTEM_CALLS)(
    "%s survives the follower hop",
    async (tool, args, ids, params) => {
      const result = await call(tool, { ...args, fileKey: "k" });
      expect(result.isError, result.content[0].text).toBeUndefined();
      expect(sent).toEqual([{ type: tool, nodeIds: ids, params, fileKey: "k" }] as SentRequest[]);
    }
  );

  test("set_reactions fills in what Figma requires of a navigation", async () => {
    await call("set_reactions", {
      nodeId: "1:2",
      reactions: [
        {
          trigger: { type: "ON_CLICK" },
          actions: [
            { type: "NODE", destinationId: "1:3", transition: { type: "PUSH", direction: "LEFT" } },
          ],
        },
      ],
    });
    expect(sent[0].nodeIds).toEqual(["1:2"]);
    expect((sent[0].params as any).reactions[0].actions[0]).toEqual({
      type: "NODE",
      destinationId: "1:3",
      navigation: "NAVIGATE",
      transition: {
        type: "PUSH",
        direction: "LEFT",
        matchLayers: false,
        easing: { type: "EASE_OUT" },
        duration: 0.3,
      },
    });
  });

  test("a batch tool without a node is refused before anything is sent", async () => {
    for (const [tool, args] of [
      ["set_layout_sizing", { horizontal: "FILL" }],
      ["clear_paints", {}],
      ["set_node_constraints", { horizontal: "MIN" }],
    ] as const) {
      const result = await call(tool, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("nodeId or nodeIds is required");
    }
    expect(sent).toEqual([]);
  });

  test("a batch tool given both nodeId and nodeIds changes every node, once each", async () => {
    for (const [tool, args] of [
      ["set_layout_sizing", { horizontal: "FILL" }],
      ["clear_paints", {}],
      ["set_node_constraints", { horizontal: "MIN" }],
      ["bind_variables", { bindings: { width: "size" } }],
      ["get_screenshot", {}],
    ] as const) {
      sent.length = 0;
      await call(tool, { ...args, nodeId: "1:1", nodeIds: ["1:2", "1:1"] });
      expect([tool, sent[0]?.nodeIds]).toEqual([tool, ["1:1", "1:2"]]);
    }
  });

  test("set_image_fill loads the image once and sends its bytes to every node", async () => {
    const png = Buffer.from(await encodePixels(new Uint8Array(16).fill(255), 2, 2, "png")).toString(
      "base64"
    );
    const result = await call("set_image_fill", {
      nodeIds: ["1:2", "1:3"],
      source: `data:image/png;base64,${png}`,
      scaleMode: "TILE",
    });
    expect(result.isError, result.content[0].text).toBeUndefined();
    expect(sent).toEqual([
      {
        type: "set_image_fill",
        nodeIds: ["1:2", "1:3"],
        params: { scaleMode: "TILE", imageBase64: png },
        fileKey: undefined,
      },
    ]);
    expect(runnerCalls).toEqual([]);
  });

  test("set_stroke_properties takes a weight for one side", async () => {
    await call("set_stroke_properties", { nodeId: "1:2", strokeRightWeight: 1 });
    expect(sent[0].params).toEqual({ strokeRightWeight: 1 });
  });

  test("get_screenshot takes one nodeId", async () => {
    await call("get_screenshot", { nodeId: "1:2", raw: true });
    await call("get_screenshot", { nodeId: "1:2", nodeIds: [], raw: true });
    await call("get_screenshot", { nodeId: "1:2", nodeIds: ["1:3", "1:2"], raw: true });
    expect(sent.map((request) => request.nodeIds)).toEqual([["1:2"], ["1:2"], ["1:2", "1:3"]]);
  });

  test("apply_animation_style names where a preset's option belongs", async () => {
    const result = await call("apply_animation_style", {
      nodeId: "1:2",
      styleId: "fade",
      animationStyleData: { direction: "up" },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("under props");
  });

  test("a refused argument is named, not just called required", async () => {
    const result = await call("create_effect_style", {
      name: "Card",
      effects: [{ type: "DROP_SHADOW", radius: 4 }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("effects.0.color is required");
  });

  test("a refusal over the follower hop names the tool and the field", () => {
    expect(validateRpc("create_variable_collection", undefined, {}).error).toBe(
      "create_variable_collection: name is required"
    );
  });
});
