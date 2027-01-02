import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { setSystemTime, spyOn } from "bun:test";
import { fakeFrame, fakeLayer } from "./layout/fake-grid";
import { PROGRESS_INTERVAL_MS } from "./read-progress";

/* ---- A fake Figma: `api` is the `figma` global, `nodes` the document's layers by id. ---- */

const previous = { figma: globalThis.figma, html: (globalThis as any).__html__ };
const messages: any[] = [];
const nodes = new Map<string, any>();
let commits = 0;
/** What a test shares with the scripts it runs; emptied after each test. */
const g: any = ((globalThis as any).relayTest = {});

const detach = (node: any) => {
  const siblings = node.parent?.children;
  if (siblings?.includes(node)) siblings.splice(siblings.indexOf(node), 1);
};
/** A fake layer, found by its id. With `children`, it takes more. */
const layer = (id: string, type = "RECTANGLE", extra: Record<string, unknown> = {}): any => {
  const node: any = {
    id,
    name: `Box ${id}`,
    type,
    ...{ x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, cornerRadius: 0 },
    visible: true,
    removed: false,
    fills: [],
    remove() {
      node.removed = true;
      detach(node);
    },
    resize(width: number, height: number) {
      Object.assign(node, { width, height });
    },
    ...extra,
  };
  if (node.children) {
    node.insertChild ??= (index: number, child: any) => {
      const from = child.parent;
      detach(child);
      node.children.splice(index, 0, child);
      child.parent = node;
      child.moved?.(from, node);
    };
    node.appendChild ??= (child: any) => node.insertChild(node.children.length, child);
    for (const child of node.children) child.parent = node;
  }
  nodes.set(id, node);
  return node;
};
/** A page, made the current one. `loadAsync` is the first step of every snapshot of it. */
const usePage = (id = "1:0", extra: Record<string, unknown> = {}) =>
  (api.currentPage = layer(id, "PAGE", {
    children: [],
    selection: [],
    async loadAsync() {},
    on() {},
    off() {},
    ...extra,
  }));

let loaded = false;
const otherPage = {
  id: "2:0",
  type: "PAGE",
  name: "Other page",
  get children() {
    if (!loaded) throw new Error("Cannot access children before loadAsync");
    return [];
  },
  loadAsync: async () => void (loaded = true),
};
const pluginData = new Map<string, string>();
/** Every clientStorage key read or written since the plugin started. */
const storageKeys: string[] = [];
const api: any = {
  editorType: "figma",
  fileKey: "test",
  root: {
    name: "Test",
    children: [otherPage],
    getPluginData: (key: string) => pluginData.get(key) ?? "",
    setPluginData: (key: string, value: string) =>
      value === "" ? pluginData.delete(key) : pluginData.set(key, value),
    getPluginDataKeys: () => [...pluginData.keys()],
  },
  currentPage: { selection: [] },
  on() {},
  off() {},
  showUI() {},
  commitUndo: () => void commits++,
  ui: { postMessage: (message: any) => void messages.push(message), resize() {}, show() {} },
  clientStorage: {
    getAsync: async (key: string) => (storageKeys.push(key), false),
    setAsync: async (key: string) => void storageKeys.push(key),
  },
  getNodeByIdAsync: async (id: string) => (nodes.has(id) ? nodes.get(id) : otherPage),
  loadFontAsync: async () => {},
  base64Encode: (bytes: Uint8Array) => Buffer.from(bytes).toString("base64"),
  base64Decode: (text: string) => new Uint8Array(Buffer.from(text, "base64")),
  mixed: Symbol("mixed"),
};
const fresh = { ...api, root: { ...api.root } };
/** Undoes what the test did to globals: the clock, timers, … */
const cleanups: Array<() => void> = [];

beforeAll(async () => {
  globalThis.figma = api;
  (globalThis as any).__html__ = "";
  await import("./code");
});
afterAll(() => {
  globalThis.figma = previous.figma;
  (globalThis as any).__html__ = previous.html;
});
beforeEach(() => void (messages.length = 0));
afterEach(() => {
  for (const undo of cleanups.splice(0)) undo();
  nodes.clear();
  pluginData.clear();
  for (const key of Object.keys(g)) delete g[key];
  for (const key of Object.keys(api)) if (!(key in fresh)) delete api[key];
  Object.assign(api, fresh, { currentPage: { selection: [] } });
});

/* ---- Talking to the plugin ---- */

const panel = (message: object): Promise<void> => api.ui.onmessage(message);
/** One request, with what a relay adds beside its params (deadlines, the panel's marks, …). */
const send = (type: string, requestId: string, params?: object, extra: object = {}) =>
  panel({ type: "server-request", payload: { type, requestId, params, ...extra } });
const script = (requestId: string, code: string, extra?: object, params: object = {}) =>
  send("run_script", requestId, { code, ...params }, extra);
/** A request's answer; other panel events (queued, progress, …) carry its id too. */
const answer = (id: string) =>
  messages.find((m) => m.requestId === id && ("data" in m || "error" in m));
let count = 0;
const call = async (type: string, params?: object, nodeIds?: string[], extra: object = {}) => {
  const id = `${type}-${count++}`;
  await send(type, id, params, { nodeIds, ...extra });
  return answer(id);
};
/** The data of a request that must succeed, and the error of one that must not. */
const ok = async (...args: Parameters<typeof call>) => {
  const response = await call(...args);
  expect(response.error).toBeUndefined();
  return response.data;
};
const refusal = async (...args: Parameters<typeof call>): Promise<string> => {
  const response = await call(...args);
  expect(response.data).toBeUndefined();
  return response.error;
};
const posted = (type: string) => messages.filter((message) => message.type === type);
const status = () => posted("plugin-status").at(-1)?.payload;
/** Polls on the real clock; for tests that hold a job half-way. */
const realTimeout = globalThis.setTimeout;
const pause = (ms: number) => new Promise<void>((resolve) => realTimeout(resolve, ms));
const until = async (done: () => unknown) => {
  while (!done()) await pause(1);
};
/** A script that waits until the test opens `g[name]`. */
const HOLD = (name: string) => `await new Promise((r) => { relayTest.${name} = r; });`;

/** Date.now moves on by what `advance` adds: a preparation step calls it to take that long. */
const lateClock = () => {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  cleanups.push(() => void (Date.now = realNow));
  return (ms: number) => void (offset += ms);
};
/** Catches the queue's 10 s release timers, for the test to fire. */
const catchReleases = () => {
  const releases: Array<() => void> = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
    ms === 10_000 ? releases.push(run) : realTimeout(run, ms)) as unknown as typeof setTimeout);
  cleanups.push(() => spy.mockRestore());
  return releases;
};
/** The plugin's page-switch listeners, `on` and `off` recorded. */
const catchListeners = () => {
  const listeners = new Set<() => void>();
  api.on = (type: string, run: () => void) => type === "currentpagechange" && listeners.add(run);
  api.off = (_type: string, run: () => void) => listeners.delete(run);
  return listeners;
};

/* ---- The panel ---- */

test("get_node loads a page that is not current before reading its layers", async () => {
  loaded = false;
  expect(await ok("get_node", undefined, ["2:0"])).toMatchObject({ id: "2:0", children: [] });
});

test("the panel can ask for the status, which lists the selection and the running jobs", async () => {
  usePage("0:1", { selection: [layer("23:1")] });
  await panel({ type: "request-ui-state" });
  const file = { fileKey: "test", fileName: "Test", selectionCount: 1, selectionIds: ["23:1"] };
  expect(status()).toMatchObject({ ...file, runningJobs: [] });
  const done = script("status-job", "return 1;");
  // Registered before the first await: the panel hears of it at once.
  expect(status().runningJobs).toEqual([
    {
      requestId: "status-job",
      type: "run_script",
      startedAt: expect.any(Number),
      queuePosition: 0,
    },
  ]);
  await done;
  expect(status().runningJobs).toEqual([]);
});

test("a stable build never reads or stores a theme override", async () => {
  await panel({ type: "set-theme-override", override: "dark" });
  await panel({ type: "set-ui-collapsed", collapsed: false });
  expect(storageKeys.filter((key) => key === "ui-collapsed")).toHaveLength(2);
  expect(storageKeys).not.toContain("theme-override");
});

test("reading the selection tells the panel what was sent; reading given ids does not", async () => {
  const picked = [layer("20:1"), layer("20:2")];
  const exportAsync = async () => new Uint8Array([1, 2, 3]);
  for (const node of [...picked, layer("21:9")]) {
    Object.assign(node, { exportAsync, absoluteBoundingBox: { x: 0, y: 0, width: 9, height: 9 } });
  }
  usePage("0:1", { selection: picked });
  for (const tool of ["get_selection", "get_design_context", "get_screenshot"]) {
    messages.length = 0;
    const response = await call(tool);
    expect(response.error).toBeUndefined();
    const [sent] = posted("selection-sent");
    expect(sent).toMatchObject({ requestId: response.requestId, nodeIds: ["20:1", "20:2"] });
    expect(messages.indexOf(sent)).toBeLessThan(messages.indexOf(response));
  }
  messages.length = 0;
  await ok("get_design_context", undefined, ["21:9"]);
  await ok("get_screenshot", undefined, ["21:9"]);
  api.currentPage.selection = [];
  await call("get_selection");
  expect(posted("selection-sent")).toEqual([]);
});

test("show-nodes zooms to the layers that are left, switches page and selects only if asked", async () => {
  const page = usePage("0:1");
  const [zoomed, notes]: any[][] = [[], []];
  api.viewport = { scrollAndZoomIntoView: (list: any[]) => zoomed.push(list) };
  api.notify = (text: string) => notes.push(text);
  api.setCurrentPageAsync = async (target: any) => void (api.currentPage = target);
  const node = layer("24:1", "FRAME", { parent: page });
  nodes.set("24:2", null);
  const show = (nodeIds: string[], select: boolean) =>
    panel({ type: "show-nodes", nodeIds, select });
  await show(["24:1", "24:2"], false);
  expect([zoomed, page.selection]).toEqual([[[node]], []]);
  await show(["24:1"], true);
  expect(page.selection).toEqual([node]);
  const other = layer("26:0", "PAGE", { selection: [] });
  const far = layer("26:1", "FRAME", { parent: other });
  await show(["26:1"], true);
  expect([api.currentPage, other.selection]).toEqual([other, [far]]);
  await show(["24:2"], false);
  expect(notes).toEqual(["Those layers are gone."]);
});

test("every answer echoes the panel's panelSeq and a true panelTracked, errors included", async () => {
  layer("4:6");
  const marks = { panelSeq: 41, panelTracked: true };
  expect(await call("get_node", {}, ["4:6"], marks)).toMatchObject(marks);
  const refused = await call("no_such_tool", {}, [], { panelSeq: 42, panelTracked: false });
  expect([refused.panelSeq, refused.panelTracked]).toEqual([42, undefined]);
  // The relay tells the dispatcher's own refusal from a tool error by its code, not its words.
  expect(refused).toMatchObject({ code: "unknown-request-type" });
  expect(refused.error).toContain("Unknown request type: no_such_tool");
  for (const words of ["Unknown request type: run_script", "Not run: its deadline passed."]) {
    const thrown = await call("run_script", { code: `throw ${JSON.stringify(words)}` });
    expect(thrown.error).toContain(words);
    expect(thrown.code).toBe("tool-error");
  }
});

/* ---- Editors ---- */

test("Dev Mode refuses edits before any lookup; its reads take no undo step", async () => {
  usePage();
  api.editorType = "dev";
  const node = layer("6:1");
  const edits: Array<[string, object]> = [
    ["align_to_grid", { gridSize: 7 }],
    ["set_text_content", { text: "x" }],
    ["set_text_properties", { fontSize: 3 }],
    ["script_helpers", { action: "save", name: "x", code: "return {};" }],
    ["script_helpers", { action: "delete", name: "x" }],
    ["file_notes", { action: "append", text: "x" }],
    ["file_notes", { action: "replace", text: "x" }],
  ];
  const before = commits;
  for (const [type, params] of edits) {
    expect(await refusal(type, params, ["6:1"]), type).toMatch(/Dev Mode is read-only/);
  }
  expect(node.x).toBe(0);
  expect((await ok("script_helpers", { action: "list" })).helpers).toEqual([]);
  expect((await ok("file_notes", { action: "read" })).entries).toEqual([]);
  expect(await ok("find_free_space", { width: 10, height: 10 })).toMatchObject({ pageId: "1:0" });
  expect(commits).toBe(before);
});

test("an editing request is bracketed by undo commits and a read is not", async () => {
  api.createFrame = () => layer("5:1", "FRAME");
  const before = commits;
  await call("create_frame", {});
  expect(commits).toBe(before + 2);
  await call("get_node", {}, ["2:0"]);
  expect(commits).toBe(before + 2);
});

test("get_styles and get_variable_defs: FigJam notes what it lacks, a design file fails", async () => {
  const broken = async () => Promise.reject(new Error("styles broke"));
  const grids = { called: false };
  api.getLocalPaintStylesAsync = async () => [{ id: "S:1", name: "Brand", paints: [] }];
  api.getLocalTextStylesAsync = broken;
  api.getLocalEffectStylesAsync = async () => [];
  api.getLocalGridStylesAsync = async () => ((grids.called = true), []);
  api.variables = { getLocalVariableCollectionsAsync: broken };
  expect(await refusal("get_styles")).toMatch(/styles broke/);
  expect(await refusal("get_variable_defs")).toMatch(/styles broke/);

  api.editorType = "figjam";
  grids.called = false;
  const styles = await ok("get_styles");
  const paints = [{ id: "S:1", name: "Brand", paints: [] }];
  expect(styles).toMatchObject({ paints, text: [], effects: [], grids: [] });
  expect(grids.called).toBe(false);
  expect(styles.notes.join(" ")).toMatch(/\btext styles\b/i);
  expect(await ok("get_variable_defs")).toEqual({ collections: [], note: expect.any(String) });

  const modes = [{ modeId: "m", name: "Default" }];
  const red = { r: 1, g: 0, b: 0 };
  api.variables = {
    getLocalVariableCollectionsAsync: async () => [
      { id: "C:1", name: "Board", modes, variableIds: ["V:1"] },
    ],
    getVariableByIdAsync: async () => ({
      ...{ id: "V:1", name: "accent", resolvedType: "COLOR", valuesByMode: { m: red } },
      ...{ scopes: ["ALL_SCOPES"], description: "", hiddenFromPublishing: false, codeSyntax: {} },
    }),
  };
  const defs = await ok("get_variable_defs");
  expect(defs.note).toBeUndefined();
  const value = { type: "COLOR", ...red, a: 1 };
  expect(defs.collections[0].variables[0].valuesByMode.m).toEqual(value);
});

/* ---- Prototypes ---- */

test("prototype reads scan a root or the page, follow a flow, and are refused where there is none", async () => {
  const actions = [{ type: "NODE", destinationId: "1:3", navigation: "NAVIGATE" }];
  const reactions = [{ trigger: { type: "ON_CLICK" }, actions }];
  const button = layer("1:2", "FRAME", { name: "Go", reactions });
  const screen = layer("1:1", "FRAME", { name: "Home", reactions: [], children: [button] });
  const next = layer("1:3", "FRAME", { name: "Next", reactions: [] });
  usePage("1:0", { name: "Page 1", flowStartingPoints: [], children: [screen, next] });
  nodes.set("9:9", null);

  const node = await ok("get_node", { includePrototype: true }, ["1:1"]);
  expect(node).toMatchObject({ id: "1:1", name: "Home" });
  expect(node.prototype).toMatchObject({
    ...{ root: { id: "1:1" }, nodesScanned: 2, connections: [{ id: "1:2", name: "Go" }] },
  });
  expect(await ok("get_prototype_connections", { maxNodes: 1 }, ["1:1"])).toMatchObject({
    ...{ schemaVersion: 1, fileName: "Test", root: { id: "1:1" }, nodesScanned: 1 },
    truncated: true,
  });
  const whole = await ok("get_prototype_connections");
  expect(whole.root).toEqual({ id: "1:0", name: "Page 1", type: "PAGE" });
  const flow = await ok("trace_prototype_flow", { maxScreens: 5 }, ["1:2"]);
  expect(flow.screens.map((s: any) => s.name)).toEqual(["Home", "Next"]);
  expect(await refusal("trace_prototype_flow", {}, ["9:9"])).toMatch(/9:9 not found/);

  api.editorType = "slides";
  expect(await refusal("get_prototype_connections", {}, ["1:1"])).toMatch(/no prototypes/);
  api.editorType = "figjam";
  const refused = await refusal("get_node", { includePrototype: true }, ["1:1"]);
  expect(refused).toMatch(/^get_node includePrototype requires design editor \(/);
  expect(refused).not.toContain("Dev Mode");
  expect(await ok("get_node", {}, ["1:1"])).toMatchObject({ id: "1:1" });
});

/* ---- Properties, layout and text ---- */

test("set_node_properties: one node answers alone, a batch once per node, in order", async () => {
  const [a, b] = [layer("4:1"), layer("4:2")];
  const applied = { visible: false };
  expect(await ok("set_node_properties", applied, ["4:1"])).toEqual({
    ...{ nodeId: "4:1", nodeName: "Box 4:1", applied },
  });
  const batch = await ok("set_node_properties", { opacity: 0.5 }, ["4:2", "4:1", "4:2"]);
  expect(batch.updatedCount).toBe(2);
  expect(batch.results.map((r: any) => r.nodeId)).toEqual(["4:2", "4:1"]);
  expect([a.opacity, b.opacity]).toEqual([0.5, 0.5]);
});

test("a batch with a missing node, or one that lacks the property, changes nothing", async () => {
  const a = layer("4:1");
  layer("4:3", "SHAPE_WITH_TEXT");
  nodes.set("4:9", null);
  expect(await refusal("set_node_properties", { x: 50 }, ["4:1", "4:9"])).toMatch(/4:9/);
  const radius = await refusal("set_node_properties", { cornerRadius: 6 }, ["4:1", "4:3"]);
  expect(radius).toMatch(/cornerRadius/);
  expect([a.x, a.cornerRadius]).toEqual([0, 0]);
});

test("layout helpers reach the plugin by request type; a section takes no auto layout", async () => {
  const parent = { id: "6:0", layoutMode: "NONE" };
  const [a, b] = [layer("6:1", "FRAME", { parent }), layer("6:2", "FRAME", { parent, x: 50 })];
  const placed = await ok("place_right_of", { relativeToId: "6:2", gap: 4 }, ["6:1"]);
  expect(placed).toEqual({ nodeId: "6:1", nodeName: "Box 6:1", x: 64, y: 0 });
  expect([a.x, b.x]).toEqual([64, 50]);
  const section = layer("3:1", "SECTION");
  const refused = await refusal("set_auto_layout", { layoutMode: "VERTICAL" }, ["3:1"]);
  expect(refused).toMatch(/section/i);
  expect(section.layoutMode).toBeUndefined();
});

test("set_auto_layout makes a grid, and spaces a row evenly", async () => {
  const frame = fakeFrame([fakeLayer("a"), fakeLayer("b")]);
  nodes.set("1:1", frame);
  const gridColumns = ["1fr", 80];
  const { applied } = await ok("set_auto_layout", { layoutMode: "GRID", gridColumns }, ["1:1"]);
  expect(applied).toMatchObject({ layoutMode: "GRID", grid: { columns: gridColumns } });
  // Whatever the call says, a grid is changed by the grid's rules.
  expect(await refusal("set_auto_layout", { itemSpacing: 4 }, ["1:1"])).toContain("gridColumnGap");
  const row = layer("3:1", "FRAME", { layoutMode: "HORIZONTAL", primaryAxisAlignItems: "MIN" });
  for (const primaryAxisAlignItems of ["SPACE_EVENLY", "SPACE_AROUND"]) {
    await ok("set_auto_layout", { primaryAxisAlignItems }, ["3:1"]);
    expect(row.primaryAxisAlignItems).toBe(primaryAxisAlignItems);
  }
  expect(await refusal("set_auto_layout", { gridRowGap: 4 }, ["3:1"])).toContain("gridRowGap");
});

/** Text whose writes are logged after the fonts loaded for them. */
const text = (log: string[], styles = ["Medium"], extra: object = {}): any => {
  let characters = "ab";
  api.loadFontAsync = async (font: FontName) => void log.push(`load ${font.style}`);
  const fonts = styles.map((style) => ({ family: "Inter", style }));
  return Object.defineProperty(
    { fontName: fonts[0], fontSize: 12, getRangeAllFontNames: () => fonts, ...extra } as any,
    "characters",
    { get: () => characters, set: (value) => (log.push("write"), (characters = value)) }
  );
};

test("set_text_content loads every font in the text first; a failing one changes nothing", async () => {
  const log: string[] = [];
  const type = { id: "7:1", name: "Title", type: "TEXT" };
  const node = text(log, ["Regular", "Bold"], { ...type, fontName: api.mixed });
  nodes.set("7:1", node);
  await ok("set_text_content", { text: "new" }, ["7:1"]);
  expect(log).toEqual(["load Regular", "load Bold", "write"]);
  expect(node.characters).toBe("new");
  api.loadFontAsync = async () => Promise.reject(new Error("font missing"));
  expect(await refusal("set_text_content", { text: "x" }, ["7:1"])).toMatch(/font missing/);
  expect(node.characters).toBe("new");
  // Slides edits text but refuses to style it.
  api.loadFontAsync = async () => {};
  api.editorType = "slides";
  await ok("set_text_content", { text: "slide" }, ["7:1"]);
  expect(node.characters).toBe("slide");
  expect(await refusal("set_text_properties", { fontSize: 20 }, ["7:1"])).toMatch(/Slides/);
});

test("the text tools edit a sticky's own text, all of a call or none of it", async () => {
  api.editorType = "figjam";
  const log: string[] = [];
  const note = text(log);
  layer("5:1", "STICKY", { name: "Note", text: note });
  const about = { nodeId: "5:1", nodeName: "Note" };
  const written = await ok("set_text_content", { text: "new" }, ["5:1"]);
  expect(written).toMatchObject({ ...about, characters: "new" });
  expect(log).toEqual(["load Medium", "write"]);
  const unsupported = { fontSize: 30, textAlignHorizontal: "CENTER" };
  const refused = await refusal("set_text_properties", unsupported, ["5:1"]);
  expect(refused).toMatch(/textAlignHorizontal/);
  expect(note.fontSize).toBe(12);
  const styled = await ok("set_text_properties", { fontSize: 30, fillHex: "#ff0000" }, ["5:1"]);
  expect(styled).toMatchObject(about);
  expect([note.fontSize, note.fills[0].color]).toEqual([30, { r: 1, g: 0, b: 0 }]);
});

/* ---- Creating ---- */

test("create_svg makes editable layers in a design file and nothing in FigJam", async () => {
  const made: string[] = [];
  api.createNodeFromSvg = (svg: string) => {
    made.push(svg);
    return layer("9:1", "FRAME", { parent: { id: "0:1" }, children: [{}] });
  };
  const data = await ok("create_svg", { svgText: "<svg/>", width: 30 });
  expect(data).toMatchObject({ nodeId: "9:1", nodeType: "FRAME", width: 30, height: 10 });
  api.editorType = "figjam";
  const refused = await refusal("create_svg", { svgText: "<svg/>" });
  expect(refused).toMatch(/^create_svg requires design editor/);
  expect(made).toEqual(["<svg/>"]);
});

test("create_image fills a target by hash, asks for unknown bytes, checks the parent first", async () => {
  const solid = { type: "SOLID" };
  const target = layer("7:1", "RECTANGLE", { name: "Hero", fills: [solid] });
  nodes.set("9:9", null);
  let rectangles = 0;
  const getSizeAsync = async () => ({ width: 10, height: 10 });
  api.getImageByHash = (hash: string) => (hash === "abc" ? { hash, getSizeAsync } : null);
  api.createRectangle = () => layer(`5:${++rectangles}`);
  const fill = { imageHash: "abc", targetNodeId: "7:1" };
  expect(await ok("create_image", { ...fill, scaleMode: "FIT" })).toEqual({
    ...{ nodeId: "7:1", nodeType: "RECTANGLE", nodeName: "Hero", imageHash: "abc" },
  });
  const image = (scaleMode: string) => ({ type: "IMAGE", imageHash: "abc", scaleMode });
  expect(target.fills).toEqual([solid, image("FIT")]);
  await ok("create_image", { ...fill, replaceFills: true });
  expect(target.fills).toEqual([image("FILL")]);
  const unknown = await refusal("create_image", { ...fill, imageHash: "gone" });
  expect(unknown).toContain("image-missing");
  expect(await refusal("create_image", { imageHash: "abc", parentId: "9:9" })).toMatch(/9:9/);
  expect(rectangles).toBe(0);
});

test("create_image keeps the pattern under it, which Figma's fills setter refuses", async () => {
  const pattern = { type: "PATTERN", sourceNodeId: "2:1" };
  let fills: any[] = [pattern];
  const setFillsAsync = async (paints: any[]) => void (fills = paints);
  const target = layer("7:1", "RECTANGLE", { setFillsAsync });
  Object.defineProperty(target, "fills", {
    get: () => fills,
    set: (paints: any[]) => {
      if (paints.some(({ type }) => type === "PATTERN")) throw new Error("in set_fills: refused");
      fills = paints;
    },
  });
  const getSizeAsync = async () => ({ width: 10, height: 10 });
  api.getImageByHash = (hash: string) => ({ hash, getSizeAsync });
  await ok("create_image", { imageHash: "abc", targetNodeId: "7:1" });
  expect(fills).toEqual([pattern, { type: "IMAGE", imageHash: "abc", scaleMode: "FILL" }]);
});

const translate = (x: number, y: number) => [
  [1, 0, x],
  [0, 1, y],
];
/** Turned 90° and placed at (x, y). */
const turned = (x: number, y: number) => [
  [0, -1, x],
  [1, 0, y],
];
/** A FigJam board: a current page, a section at (100, 100) on it, and creators that log. */
const board = () => {
  api.editorType = "figjam";
  const page = usePage("8:0", { name: "Board" });
  const inside = (parent: any, id: string, type: string, extra: object) => {
    const node = layer(id, type, { children: [], ...extra });
    parent.appendChild(node);
    return node;
  };
  const absoluteTransform = translate(100, 100);
  const section = inside(page, "8:1", "SECTION", { name: "Area", absoluteTransform });
  const created: any[] = [];
  const fonts: string[] = [];
  const base = (type: string, extra: object = {}, parent = page) => {
    const node = layer(`n${created.length + 1}`, type, { name: type, strokes: [], ...extra });
    created.push(node);
    parent.appendChild(node);
    return node;
  };
  const font = { family: "Inter", style: "Medium" };
  const label = () => ({ characters: "", fontName: font, fontSize: 16, fills: [] });
  api.loadFontAsync = async ({ family, style }: FontName) => {
    if (family === "") throw new Error("Cannot load an empty font");
    if (family === "Missing") throw new Error("font not found");
    fonts.push(`${family} ${style}`);
  };
  api.createSticky = () => base("STICKY", { text: label(), isWideWidth: false });
  // FigJam gives a new shape the one last picked in the toolbar, not SQUARE.
  api.createShapeWithText = () => base("SHAPE_WITH_TEXT", { text: label(), shapeType: "ELLIPSE" });
  api.createSection = () => {
    const node = base("SECTION", { sectionContentsHidden: false, children: [] });
    return Object.assign(node, { resizeWithoutConstraints: node.resize });
  };
  // As FigJam makes it: the line type last used, no label font, and two free ends, which Figma
  // reports as positions on the page.
  api.createConnector = () => {
    const unset = () => ({ endpointNodeId: page.id, position: { x: 0, y: 0 } });
    const emptyLabel = { characters: "", fontName: { family: "", style: "" } };
    const line = base("CONNECTOR", { connectorLineType: "STRAIGHT", text: emptyLabel });
    const ends: any[] = [unset(), unset()];
    const drift = { x: 0, y: 0 };
    let endsSet = false;
    const anchored = (end: any) => end.endpointNodeId && end.endpointNodeId !== page.id;
    /** What an end belongs to: an attached node's parent, a position's node, or the page. */
    const holders = (end: any) => {
      const node = nodes.get(end.endpointNodeId);
      const chain: any[] = [];
      let current = "magnet" in end ? node.parent : anchored(end) ? node : page;
      for (; current; current = current.parent) chain.push(current);
      return chain;
    };
    const set = (index: number) => (end: any) => {
      const straight = line.connectorLineType === "STRAIGHT" && "magnet" in end;
      if (straight && !["CENTER", "NONE"].includes(end.magnet)) {
        throw new Error("Straight connector endpoints may only use the CENTER or NONE magnets.");
      }
      ends[index] = end;
      endsSet = true;
      // As seen live: once an end is anchored to a node, Figma moves the connector into the
      // closest container both ends share, and a bare position counts as the page.
      if (!ends.some(anchored)) return;
      const [a, b] = ends.map(holders);
      const shared = a.find((node: any) => b.includes(node));
      if (shared === line.parent) return;
      detach(line);
      shared.children.push(line);
      line.parent = shared;
    };
    Object.defineProperty(line, "connectorStart", { set: set(0) });
    Object.defineProperty(line, "connectorEnd", { set: set(1) });
    // Also seen live: appended after its ends are set, a connector keeps its old geometry
    // shifted by the move, so its free ends are drawn off target.
    line.moved = (from: any, to: any) => {
      if (!endsSet) return;
      const [f, t] = [from, to].map((node) => node?.absoluteTransform ?? translate(0, 0));
      drift.x += t[0][2] - f[0][2];
      drift.y += t[1][2] - f[1][2];
    };
    line.magnets = () => ends.map((end) => end.magnet);
    /** Where each end is drawn now: the node it is attached to, or a point on the canvas. */
    line.drawn = () =>
      ends.map((end) => {
        if ("magnet" in end) return [end.endpointNodeId, end.magnet];
        const { x, y } = end.position;
        if (!anchored(end)) return [x + drift.x, y + drift.y];
        const [[a, b, tx], [c, d, ty]] = nodes.get(end.endpointNodeId).absoluteTransform;
        return [a * x + b * y + tx, c * x + d * y + ty];
      });
    return line;
  };
  /** Makes a connector; answers its data and the line itself. */
  const connect = async (params: object) => {
    const data = await ok("create_connector", params);
    return { data, line: nodes.get(data.nodeId) };
  };
  return { page, section, created, fonts, base, inside, connect };
};

test("create_sticky and create_section take a parent, a position and their own options", async () => {
  const { section, fonts } = board();
  const at = { parentId: "8:1", x: 5, y: 6 };
  const note = await ok("create_sticky", { text: "Idea", name: "Note", isWideWidth: true, ...at });
  expect(note).toMatchObject({ type: "STICKY", nodeName: "Note", ...at });
  const look = { fillHex: "#eeeeee", fillOpacity: 0.5, sectionContentsHidden: true };
  const area = await ok("create_section", { name: "In", width: 300, height: 200, ...at, ...look });
  expect(area).toMatchObject({ type: "SECTION", width: 300, ...at });
  const [sticky, inner] = section.children;
  expect([sticky.text.characters, sticky.isWideWidth]).toEqual(["Idea", true]);
  expect(fonts).toEqual(["Inter Medium"]);
  expect([inner.sectionContentsHidden, inner.fills[0].opacity]).toEqual([true, 0.5]);
});

test("create_shape_with_text defaults to SQUARE and applies every style; a bad font leaves none", async () => {
  const { created, fonts } = board();
  const plain = await ok("create_shape_with_text", { text: "DB" });
  expect(plain).toMatchObject({ type: "SHAPE_WITH_TEXT", nodeName: "SHAPE_WITH_TEXT" });
  expect(created[0].shapeType).toBe("SQUARE");
  await ok("create_shape_with_text", {
    ...{ text: "Store", shapeType: "ENG_DATABASE", name: "DB", rotation: 45 },
    ...{ fontFamily: "Inter", fontStyle: "Bold", fontSize: 20, textFillHex: "#00ff00" },
    ...{ fillHex: "#ff0000", strokeHex: "#0000ff", strokeWeight: 3, width: 120, height: 80 },
  });
  const shape = created[1];
  const size = { width: 120, height: 80, rotation: 45, strokeWeight: 3 };
  expect(shape).toMatchObject({ name: "DB", shapeType: "ENG_DATABASE", ...size });
  const fontName = { family: "Inter", style: "Bold" };
  expect(shape.text).toMatchObject({ characters: "Store", fontSize: 20, fontName });
  const colours = [shape.fills, shape.strokes, shape.text.fills].map(([paint]) => paint.color);
  expect(colours.map(({ r, g, b }) => [r, g, b])).toEqual([
    [1, 0, 0],
    [0, 0, 1],
    [0, 1, 0],
  ]);
  expect(fonts).toContain("Inter Bold");
  const missing = { text: "x", fontFamily: "Missing", fontStyle: "Regular" };
  expect(await refusal("create_shape_with_text", missing)).toMatch(/font not found/);
  expect(created[2].removed).toBe(true);
});

test("a bad parent, or a missing or off-page end, creates nothing", async () => {
  const { created } = board();
  nodes.set("9:9", null);
  layer("9:7", "STICKY", { parent: layer("9:0", "PAGE") });
  const free = { startX: 0, startY: 0, endX: 1, endY: 1 };
  const calls: Array<[string, object, RegExp]> = [
    ["create_sticky", { text: "x", parentId: "9:9" }, /9:9/],
    ["create_shape_with_text", { text: "x", parentId: "9:9" }, /9:9/],
    ["create_section", { parentId: "9:9" }, /9:9/],
    ["create_connector", { ...free, parentId: "9:9" }, /9:9/],
    ["create_connector", { startNodeId: "9:9", endX: 1, endY: 1 }, /9:9/],
    ["create_connector", { startNodeId: "9:7", endX: 1, endY: 1 }, /page/],
  ];
  for (const [type, params, error] of calls) expect(await refusal(type, params)).toMatch(error);
  expect(created).toEqual([]);
});

test("a connector between nodes: a label despite no font, chosen sides, a self-loop's two", async () => {
  const { base, section, fonts, connect } = board();
  const [a, b] = [base("SHAPE_WITH_TEXT"), base("SHAPE_WITH_TEXT")];
  const between = { startNodeId: a.id, endNodeId: b.id };
  const { data, line } = await connect({ ...between, text: "yes" });
  expect(data).toMatchObject({ type: "CONNECTOR", ...between, parentId: "8:0" });
  expect([line.connectorLineType, line.text.characters]).toEqual(["ELBOWED", "yes"]);
  expect(line.magnets()).toEqual(["AUTO", "AUTO"]);
  expect(fonts).toEqual(["Inter Medium"]);
  const sides = await connect({ ...between, startAnchor: "top", endAnchor: "bottom" });
  expect(sides.line.magnets()).toEqual(["TOP", "BOTTOM"]);
  section.appendChild(a);
  const loop = await connect({ startNodeId: a.id, endNodeId: a.id, parentId: "8:1" });
  expect(loop.data.parentId).toBe("8:1");
  expect(loop.line.magnets()).toEqual(["RIGHT", "TOP"]);
  // One that fails to attach is removed again.
  api.loadFontAsync = async () => Promise.reject(new Error("label font failed"));
  const failing = { startNodeId: a.id, endX: 1, endY: 2, text: "x" };
  expect(await refusal("create_connector", failing)).toMatch(/label font failed/);
  expect([...nodes.values()].at(-1)).toMatchObject({ type: "CONNECTOR", removed: true });
});

// A free end is given in its parent's coordinates; the section sits at (100, 100).
test("a connector with a free end stays in the parent asked for, its point where it was asked", async () => {
  const { page, section, base, inside, connect } = board();
  const node = base("STICKY", {}, section).id;
  const inSection = { parentId: "8:1" };
  const [left, top] = [{ endAnchor: "left" }, { startAnchor: "top", text: "up" }];
  const look = { strokeHex: "#123456", strokeWeight: 4, name: "Flow" };
  const cases: Array<[object, string, unknown[]]> = [
    [
      { startX: 3, startY: 4, endNodeId: node, ...left, ...look, ...inSection },
      "8:1",
      [103, 104, node, "LEFT"],
    ],
    [
      { startNodeId: node, ...top, endX: -20, endY: 30, ...inSection },
      "8:1",
      [node, "TOP", 80, 130],
    ],
    [{ startX: 50, startY: 60, endNodeId: node, ...inSection }, "8:1", [150, 160, node, "AUTO"]],
    [{ startNodeId: node, endX: 7, endY: 8 }, page.id, [node, "AUTO", 7, 8]],
    [{ startX: 3, startY: 4, endX: 5, endY: 6, parentId: page.id }, page.id, [3, 4, 5, 6]],
  ];
  const lines: any[] = [];
  for (const [params, parentId, drawn] of cases) {
    const { data, line } = await connect(params);
    expect([data.parentId, line.parent.id, line.drawn().flat()]).toEqual([
      parentId,
      parentId,
      drawn,
    ]);
    lines.push(line);
  }
  expect(lines[0]).toMatchObject({ name: "Flow", connectorLineType: "ELBOWED", strokeWeight: 4 });
  expect(lines[0].strokes[0].color.r).toBeCloseTo(0x12 / 255);
  expect(lines[1].text.characters).toBe("up");

  // In a frame turned 90° at (300, 50), nested in the section.
  const inner = inside(section, "8:2", "FRAME", { absoluteTransform: turned(300, 50) });
  const nested = { parentId: "8:2" };
  const both = await connect({ startX: 10, startY: 0, endX: 0, endY: 20, ...nested });
  expect(both.line.drawn()).toEqual([
    [300, 60],
    [280, 50],
  ]);
  const deep = base("STICKY", {}, inner).id;
  const mixed = await connect({ startNodeId: deep, endX: 10, endY: 0, ...nested });
  expect([mixed.line.parent, mixed.line.drawn()[1]]).toEqual([inner, [300, 60]]);
  // The outer section as parent, with the node one level deeper, is kept too.
  const outer = await connect({ startX: 1, startY: 2, endNodeId: deep, ...inSection });
  expect([outer.data.parentId, outer.line.drawn()[0]]).toEqual(["8:1", [101, 102]]);
  // Moving the frame moves its free end with it.
  inner.absoluteTransform = turned(350, 70);
  expect(mixed.line.drawn()[1]).toEqual([350, 80]);
});

test("a connector Figma keeps out of the requested parent is refused and removed", async () => {
  const { section, base, inside } = board();
  const absoluteTransform = translate(150, 150);
  const inner = inside(section, "8:2", "SECTION", { name: "Inner", absoluteTransform });
  const [a, b] = [base("STICKY", {}, inner), base("STICKY", {}, inner)];
  // Two nodes in the inner section: Figma puts their connector in it, not in 8:1.
  const between = { startNodeId: a.id, endNodeId: b.id, parentId: "8:1" };
  const deeper = await refusal("create_connector", between);
  // The nodes are inside 8:1 already, one level down: the advice must fit that.
  expect(deeper).toMatch(/in Inner \(8:2\), not in Area \(8:1\)/);
  expect(deeper).toMatch(/Pass parentId 8:2, or move the endpoint nodes so 8:1 is/);
  // A node on the page and a free end in the section: Figma puts it on the page.
  const outside = { startNodeId: base("STICKY").id, endX: 5, endY: 5, parentId: "8:1" };
  expect(await refusal("create_connector", outside)).toMatch(/8:0/);
  const lines = [...nodes.values()].filter((node) => node.type === "CONNECTOR");
  expect(lines.map((line) => line.removed)).toEqual([true, true]);
});

/** A frame whose clones Figma parents under the current page, as its docs say. */
const cloneable = (id: string, parent: any, made: any[]) => {
  const node = layer(id, "FRAME", { x: 30, y: 40 });
  parent.children.push(node);
  node.parent = parent;
  node.clone = () => {
    const copy = layer(`${id}-copy`, "FRAME", { name: node.name, x: 30, y: 40 });
    api.currentPage.appendChild(copy);
    made.push(copy);
    return copy;
  };
  return node;
};

test("duplicate_nodes puts an off-page copy beside its original, at its position", async () => {
  const current = usePage("14:0");
  const frame = layer("14:1", "FRAME", { children: [], parent: layer("14:9", "PAGE") });
  const made: any[] = [];
  cloneable("14:2", frame, made);
  const { duplicates } = await ok("duplicate_nodes", {}, ["14:2"]);
  const copy = { sourceNodeId: "14:2", nodeId: "14:2-copy", nodeName: "Box 14:2" };
  expect(duplicates).toEqual([{ ...copy, parentId: "14:1" }]);
  expect(frame.children.map((c: any) => c.id)).toEqual(["14:2", "14:2-copy"]);
  expect([made[0].x, made[0].y, current.children]).toEqual([30, 40, []]);
});

test("duplicate_nodes checks every node before its first copy, and leaves none when one fails", async () => {
  const page = usePage("11:0");
  const instance = layer("11:1", "INSTANCE", { children: [], parent: page });
  const inner = layer("I11:1;2", "FRAME", { children: [], parent: instance });
  const free = layer("11:3", "FRAME", { children: [], parent: page });
  const insertChild = () => {
    throw new Error("insertion refused");
  };
  const locked = layer("11:5", "FRAME", { children: [], parent: page, insertChild });
  layer("11:6", "FRAME", { parent: page });
  const made: any[] = [];
  cloneable("11:4", free, made);
  cloneable("I11:1;3", instance, made);
  cloneable("I11:1;4", inner, made);
  cloneable("11:7", locked, made);
  for (const id of ["I11:1;3", "I11:1;4"]) {
    const refused = await refusal("duplicate_nodes", {}, ["11:4", id]);
    expect(refused).toMatch(/inside the instance 11:1/);
    expect(refused).toMatch(/Duplicate the instance/);
  }
  const plain = await refusal("duplicate_nodes", {}, ["11:4", "11:6"]);
  expect(plain).toMatch(/11:6 .*does not support duplication/);
  expect(made).toEqual([]);
  const failed = await refusal("duplicate_nodes", {}, ["11:4", "11:7"]);
  expect(failed).toMatch(/insertion refused/);
  expect(made.map((copy) => copy.removed)).toEqual([true, true]);
  expect(free.children.map((c: any) => c.id)).toEqual(["11:4"]);
});

/* ---- Screenshots. Fitting is opt-in, so every other caller keeps a plain export. ---- */

const pngBytes = (width: number, height: number, size = 33) => {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};
/** A frame that logs its export settings; `megabytes` fixes the size of what it exports. */
const shot = (
  id: string,
  [width, height]: number[] = [1440, 9000],
  { megabytes, ...extra }: { megabytes?: number; [key: string]: unknown } = {}
) => {
  const box = { x: 0, y: 0, width, height };
  const seen: any[] = [];
  const exportAsync = async (settings: any) => {
    seen.push(settings);
    const scale = settings.constraint?.value ?? 1;
    const size = megabytes ? megabytes * 1_000_000 : 33;
    return pngBytes(Math.round(width * scale), Math.round(height * scale), size);
  };
  const boxes = { ...box, absoluteBoundingBox: box, absoluteRenderBounds: box };
  layer(id, "FRAME", { name: id, ...boxes, exportAsync, ...extra });
  return seen;
};

test("get_screenshot: a plain export, one lowered to fit, and one with a tile plan", async () => {
  const base64 = expect.stringMatching(/^iVBORw0KGgo/);
  const plain = { nodeName: "30:1", format: "PNG", base64, width: 1440, height: 900 };
  let seen = shot("30:1", [1440, 900]);
  const scaleOf = () => seen.map(({ constraint }) => constraint.value);
  const first = await ok("get_screenshot", { scale: 2 }, ["30:1"]);
  expect(first.exports).toEqual([{ nodeId: "30:1", ...plain }]);
  expect(scaleOf()).toEqual([2]);

  seen = shot("30:2", [1440, 900]);
  const [fitted] = (await ok("get_screenshot", { scale: 2, fit: "single" }, ["30:2"])).exports;
  expect(scaleOf()).toEqual([fitted.scaleUsed]);
  expect(fitted.scaleUsed).toBeCloseTo(2000 / 1440, 10);
  expect([fitted.width, fitted.height, fitted.tiles]).toEqual([2000, 1250, undefined]);

  seen = shot("30:3");
  const [tiled] = (await ok("get_screenshot", { scale: 2, fit: "tiles" }, ["30:3"])).exports;
  expect(scaleOf()).toEqual([1]);
  expect(tiled).toMatchObject({ base64, scaleUsed: 1, width: 1440, height: 9000 });
  expect(tiled.tiles).toHaveLength(5);
  expect(tiled.tiles[0]).toEqual({ x: 0, y: 0, width: 1440, height: 2000 });
  expect(tiled.tiles[4]).toEqual({ x: 0, y: 8000, width: 1440, height: 1000 });

  // A vector format is never fitted.
  seen = shot("30:4");
  const svg = await ok("get_screenshot", { format: "SVG", fit: "tiles" }, ["30:4"]);
  expect(seen).toEqual([{ format: "SVG" }]);
  expect(Object.keys(svg.exports[0]).sort()).toEqual(["nodeId", ...Object.keys(plain)].sort());
});

// An over-limit message would drop the socket and every request on it, so exports are counted
// before they are encoded. The advice names the layer, and a child layer only where there is one.
test("exports too large for one message are refused, with advice that fits the layer", async () => {
  let encoded = 0;
  api.base64Encode = () => (encoded++, "AQID");
  const children = [{ id: "c", name: "c", type: "RECTANGLE", visible: true }];
  shot("leaf61", undefined, { megabytes: 61 });
  shot("frame61", undefined, { megabytes: 61, children });
  shot("huge", [14000, 14000]);
  shot("leaf76", undefined, { megabytes: 76 });
  shot("frame76", undefined, { megabytes: 76, children });
  shot("frame70", undefined, { megabytes: 70, children });
  shot("frame10", undefined, { megabytes: 10 });
  shot("frame40", undefined, { megabytes: 40 });
  // 74 MB of bytes is under the cap, but 98.7 MB of base64 and 6 MB of names is not.
  shot("long", undefined, { megabytes: 37, name: "é".repeat(1_500_000) });
  const tiles = { scale: 2, fit: "tiles" };
  const [png, pdf, svg] = ["PNG", "PDF", "SVG"].map((format) => ({ format }));
  const together = (size: string) =>
    `These 2 layers ${size} together, too large to send at once. Screenshot them in separate calls.`;
  const alone = (id: string, own = "") => `Layer ${id} is 76 MB${own}, too large to send. `;
  const cases: Array<[string[], object, string, number]> = [
    [["frame40", "frame40"], tiles, together("export to 80 MB"), 1],
    [
      ["leaf61"],
      tiles,
      '"leaf61" (leaf61) exports to 61 MB, too large to send. Pass a smaller scale.',
      0,
    ],
    [
      ["frame61"],
      tiles,
      '"frame61" (frame61) exports to 61 MB, too large to send. Screenshot a child layer, or pass a smaller scale.',
      0,
    ],
    [
      ["huge"],
      tiles,
      '"huge" (huge) is 14000×14000. Even at half size it is over 40 million pixels, too large to cut into tiles. Pass a scale under 0.5 instead.',
      0,
    ],
    [["frame76"], png, `${alone("frame76")}Export a child layer, or pass a smaller scale.`, 0],
    [["frame76"], svg, `${alone("frame76")}Export a child layer.`, 0],
    [["frame70", "frame10"], pdf, together("export to 80 MB"), 1],
    // Missing ids are dropped first, so the one too large is named, not numbered.
    [
      ["99:99", "frame10", "frame76"],
      pdf,
      `${alone("frame76", " on its own")}Export a child layer.`,
      1,
    ],
    [["99:98", "99:99", "frame76"], pdf, `${alone("frame76")}Export a child layer.`, 0],
    [
      ["leaf76"],
      pdf,
      `${alone("leaf76")}It has no child layers to export instead: export it as PNG or JPG at a smaller scale.`,
      0,
    ],
    [["leaf76"], png, `${alone("leaf76")}Pass a smaller scale.`, 0],
    [["long", "long"], pdf, together("come to 105 MB to send"), 1],
  ];
  api.getNodeByIdAsync = async (id: string) => nodes.get(id) ?? null;
  for (const [ids, params, error, before] of cases) {
    encoded = 0;
    expect([await refusal("get_screenshot", params, ids), encoded]).toEqual([error, before]);
  }
  for (const id of ["frame70", "long"]) await ok("get_screenshot", pdf, [id]);
});

/* ---- When a call may no longer start ---- */

const LATE = "Not run: it reached Figma after the relay had stopped waiting";

test("a call that arrives past its deadline never runs; one in time does", async () => {
  usePage();
  // Older relays send no deadline: theirs counts from when the panel got the call.
  const late = [
    { deadlineAt: Date.now() - 1_000, waitBudgetMs: 180_000 },
    { panelReceivedAt: Date.now() - 175_000 },
  ];
  for (const extra of late) {
    const node = layer("4:9");
    const response = await call("set_node_properties", { visible: false }, ["4:9"], extra);
    expect(response.error).toContain(LATE);
    expect([response.code, node.visible]).toEqual(["not-started", true]);
  }
  // A job's own limit, 5 s away, is inside the 10 s margin.
  for (const extra of [{ startBy: Date.now() + 5_000 }, late[1]]) {
    const response = await call("run_script", { code: "relayTest.ran = true;" }, [], extra);
    expect(response.error).toContain("Nothing was changed");
    expect([response.code, g.ran]).toEqual(["not-started", undefined]);
  }
  const node = layer("4:8");
  const inTime = { deadlineAt: Date.now() + 180_000 };
  await ok("set_node_properties", { visible: false }, ["4:8"], inTime);
  expect(node.visible).toBe(false);
  // An import must be over by the time an older relay stops waiting.
  const layers = { type: "FRAME", width: 10, height: 10 };
  const waited = { panelReceivedAt: Date.now() - 155_000 };
  const imported = await refusal("import_html_layers", { layers }, [], waited);
  expect(imported).toContain("import_html_layers never started: its 150 s deadline passed");
});

test("a lookup being retried when its script ends never resumes the script", async () => {
  const advance = lateClock();
  const waits: Array<() => void> = [];
  globalThis.setTimeout = ((run: () => void, ms?: number) =>
    ms === 2000 ? waits.push(run) : realTimeout(run, ms)) as typeof setTimeout;
  cleanups.push(() => void (globalThis.setTimeout = realTimeout));
  usePage();
  const answers: Array<(node: unknown) => void> = [];
  let calls = 0;
  api.getNodeByIdAsync = () => {
    if (++calls % 2 === 0) return new Promise((resolve) => answers.push(resolve));
    return Promise.reject(new Error("Unable to establish connection to Figma after 10 seconds"));
  };
  const look = `figma.getNodeByIdAsync("1:2").finally(() => { relayTest.after = true; })`;
  const code = `const gaveUp = new Promise((r) => { relayTest.giveUp = () => r("gave up"); });
    return Promise.race([${look}, gaveUp]);`;
  /** Runs the script to its retry's wait, then ends it before or after the wait does. */
  const raced = async (whileRunning: () => void, afterEnd: () => void) => {
    calls = 0;
    const running = ok("run_script", { code });
    await until(() => waits.length > 0);
    whileRunning();
    await pause(5);
    g.giveUp();
    expect((await running).value).toBe("gave up");
    afterEnd();
    await pause(5);
    waits.length = 0;
    expect(g.after).toBeUndefined();
    return calls;
  };
  const wake = () => waits[0]();
  expect(await raced(() => {}, wake)).toBe(1);
  // The timer wakes past the deadline.
  const late = () => {
    advance(120_000);
    wake();
  };
  expect(await raced(() => {}, late)).toBe(1);
  // The second try was under way when the script ended.
  expect(await raced(wake, () => answers[0]({ id: "1:2" }))).toBe(2);
});

test("a retried lookup answered after a cancelled script lost the queue hands it no layer", async () => {
  const releases: Array<() => void> = [];
  globalThis.setTimeout = ((run: () => void, ms?: number) =>
    ms === 10_000
      ? releases.push(run)
      : realTimeout(run, ms === 2000 ? 0 : ms)) as typeof setTimeout;
  cleanups.push(() => void (globalThis.setTimeout = realTimeout));
  usePage();
  const node = { name: "before" };
  let found: ((node: unknown) => void) | undefined;
  let calls = 0;
  api.getNodeByIdAsync = () =>
    ++calls === 1
      ? Promise.reject(new Error("Unable to establish connection to Figma after 10 seconds"))
      : new Promise((resolve) => (found = resolve));
  const code = `const node = await figma.getNodeByIdAsync("1:2"); node.name = "after";`;
  const cancelled = script("retry-cancelled", code);
  await until(() => found);
  await send("cancel_job", "retry-cancel", { jobId: "retry-cancelled" });
  const next = script("retry-next", HOLD("letNext"));
  releases[0]();
  await until(() => g.letNext);
  found!(node);
  await cancelled;
  expect(node.name).toBe("before");
  expect(answer("retry-cancelled").error).toContain("Cancelled by request");
  g.letNext();
  await next;
});

test("a script whose snapshot or fonts outlast the deadline never runs its body", async () => {
  const advance = lateClock();
  const bold = { family: "Inter", style: "Bold" };
  api.listAvailableFontsAsync = async () => [{ fontName: bold }];
  api.loadFontAsync = async () => advance(12_000);
  const code = "relayTest.ran = true; return 1;";
  // An older relay's call, which may start for 5 s more.
  const due = () => ({ panelReceivedAt: Date.now() - 165_000 });
  usePage();
  const slowFont = await call("run_script", { code, fonts: [bold] }, [], due());
  usePage("1:0", { loadAsync: async () => advance(12_000) });
  const slowSnapshot = await call("run_script", { code }, [], due());
  for (const response of [slowFont, slowSnapshot]) {
    expect(response.error).toContain("Nothing was changed");
    expect(response).toMatchObject({ code: "not-started" });
    expect(response.changes).toBeUndefined();
  }
  expect(g.ran).toBeUndefined();
});

test("an older call ending under a reused id leaves the newer call's equal deadline in place", async () => {
  const advance = lateClock();
  const extra = { panelReceivedAt: Date.now() - 165_000 };
  api.getNodeByIdAsync = () => new Promise((resolve) => (g.release = () => resolve(otherPage)));
  const older = send("get_node", "twin", {}, { nodeIds: ["2:0"], ...extra });
  // The older call ends while the newer one prepares, which then outlasts its deadline.
  usePage("1:0", {
    async loadAsync() {
      g.release();
      await older;
      advance(12_000);
    },
  });
  await script("twin", "relayTest.ran = true;", extra);
  const response = posted("run_script").find((m) => m.requestId === "twin");
  expect([response.code, g.ran]).toEqual(["not-started", undefined]);
});

// A 0.13 relay keeps no jobs, so an edit stuck behind its script must not be sent to get_job.
test("an edit that gave up behind a script names the job, or for an older relay the call", async () => {
  usePage();
  cleanups.push(() => setSystemTime());
  const refusalBehind = async (id: string, extra: object) => {
    const running = script(id, HOLD("open"), extra);
    await until(() => g.open);
    // Held until the queue's own timer fires, so a slow machine can't make the edit late.
    setSystemTime(new Date());
    // Gives up 10 s before its deadline: 20 ms from now.
    const deadline = { deadlineAt: Date.now() + 10_020 };
    const error = await refusal("set_node_visibility", { visible: false }, ["4:7"], deadline);
    setSystemTime();
    g.open();
    delete g.open;
    await running;
    return error;
  };
  const older = await refusalBehind("older", {});
  expect(older).toContain("behind another editing call (run_script)");
  expect(older).not.toContain("get_job");
  const current = await refusalBehind("current", { startBy: Date.now() + 3_600_000 });
  expect(current).toContain("behind job current (run_script)");
  expect(current).toContain("get_job");
});

// Its caller has a "Plugin disconnected" error already: run later, it would double a retry.
test("when the relay socket goes, a waiting quick edit is dropped; a job and a started edit stay", async () => {
  const [gone, kept, started] = [layer("4:20"), layer("4:21"), layer("4:30")];
  const edit = (id: string, nodeId: string) =>
    send("set_node_properties", id, { visible: false }, { nodeIds: [nodeId] });
  const running = script("q-script", HOLD("open"));
  await until(() => g.open);
  const waiting = edit("q-edit", "4:20");
  const job = script("q-job", "return 2;", { startBy: Date.now() + 3_600_000 });
  await panel({ type: "relay-socket-gone" });
  const next = edit("q-next", "4:21");
  g.open();
  await Promise.all([running, waiting, job, next]);
  expect(answer("q-edit")).toMatchObject({ code: "not-started" });
  expect(answer("q-edit").error).toContain("Nothing was changed");
  expect(answer("q-job").data.value).toBe(2);
  expect([gone.visible, kept.visible]).toEqual([true, false]);

  // An edit that left the queue before the socket went finishes, and a later script sees it.
  const blocker = script("s-block", HOLD("block"));
  await until(() => g.block);
  const quick = edit("s-edit", "4:30");
  g.block();
  await blocker;
  await panel({ type: "relay-socket-gone" });
  const code = 'return (await figma.getNodeByIdAsync("4:30")).visible;';
  await Promise.all([quick, script("s-check", code)]);
  expect([answer("s-edit").error, started.visible]).toEqual([undefined, false]);
  expect(answer("s-check").data.value).toBe(false);
});

/* ---- What a job changed ---- */

test("only a tracked job that may run walks the page for a change record", async () => {
  const walks = { loads: 0, reads: 0 };
  layer("4:1");
  api.currentPage = {
    id: "9:0",
    selection: [],
    loadAsync: async () => void walks.loads++,
    get children() {
      walks.reads++;
      return [];
    },
  };
  const quick = await ok("set_node_properties", { visible: false }, ["4:1"]);
  expect(quick.changes).toBeUndefined();
  api.editorType = "dev";
  expect(await refusal("run_script", { code: "1" })).toContain("Dev Mode is read-only");
  expect(walks).toEqual({ loads: 0, reads: 0 });
  api.editorType = "figma";
  const { changes } = await ok("run_script", { code: "return 1;" });
  expect(changes.counts).toEqual({ created: 0, changed: null, removed: 0 });
  expect(walks.reads).toBe(2);
});

test("a job runs without page following when Figma refuses the listener, and says so", async () => {
  usePage();
  api.on = () => {
    throw new Error("not supported");
  };
  const words = "Page switches made outside the script";
  const refused = await ok("run_script", { code: "return 3;" });
  expect(refused.value).toBe(3);
  expect(refused.changes.note).toContain(words);
  api.on = fresh.on;
  const next = await ok("run_script", { code: "return 4;" });
  expect(next.changes.note ?? "").not.toContain(words);
});

const UNRELIABLE = {
  unreliable: true,
  note: "This job was released from the queue while still running; its changes can't be told apart from the next job's.",
};

test("a job released while it runs: no undo step, no page following, no ids of its own", async () => {
  usePage();
  const releases = catchReleases();
  const listeners = catchListeners();
  const a = script("rel-a", `${HOLD("open")} return figma.currentPage.id;`);
  await until(() => g.open);
  expect(listeners.size).toBe(1);
  await send("cancel_job", "rel-cancel", { jobId: "rel-a" });
  const b = script("rel-b", "return 2;");
  releases[0]();
  // Its page listener is gone before the next job starts, and the panel hears of the release.
  expect(listeners.size).toBe(0);
  expect(posted("job-released").map((m) => m.requestId)).toEqual(["rel-a"]);
  // It stays listed, marked: a reconnect must keep its recovery.
  const listed = status().runningJobs.find((job: any) => job.requestId === "rel-a");
  expect(listed).toMatchObject({ released: true });
  await b;
  await script("rel-fail", "throw new Error('boom');");
  expect(answer("rel-fail").error).toMatch(/boom[^]*Unreliable: an earlier job/);
  const before = commits;
  g.open();
  await a;
  expect([commits, listeners.size]).toEqual([before, 0]);
  expect(answer("rel-a")).toMatchObject({ code: "cancelled", changes: UNRELIABLE });
  expect(answer("rel-a").error).toContain("Cancelled by request");
  expect(answer("rel-a").error).not.toContain("Changes:");
  // The next one ran beside it, so its layers may be the released job's.
  const { value, changes } = answer("rel-b").data;
  expect(value).toBe(2);
  expect(changes).toMatchObject({ unreliable: true, overlapped: true, created: [] });
  expect(changes.note).toContain("rel-a");
  await script("rel-c", "return 3;");
  expect(answer("rel-c").data.changes.unreliable).toBeUndefined();
});

/** A page whose snapshots park on the listed loads (1-based) until the test opens them. */
const heldPage = (id: string, held: number[]) => {
  const opens = new Map<number, () => void>();
  let loads = 0;
  const loadAsync = () => {
    const n = ++loads;
    return held.includes(n) ? new Promise<void>((r) => opens.set(n, r)) : Promise.resolve();
  };
  const page = usePage(id, { loadAsync });
  cleanups.push(() => opens.forEach((open) => open()));
  return { page, loads: () => loads, open: (n: number) => opens.get(n)!() };
};

test("a job released during its first snapshot never takes over the next job's tracking", async () => {
  const releases = catchReleases();
  g.other = usePage("2:5");
  const held = heldPage("1:0", [1]);
  api.setCurrentPageAsync = async (page: unknown) => void (api.currentPage = page);
  const a = script("own-a", "return 'a';");
  await until(() => held.loads() === 1);
  await send("cancel_job", "own-cancel", { jobId: "own-a" });
  const b = script(
    "own-b",
    `${HOLD("open")} await figma.setCurrentPageAsync(relayTest.other);
     relayTest.other.children.push({ id: "77:1" }); return "b";`
  );
  releases[0]();
  await until(() => g.open);
  // A's snapshot completes while B runs: A must not take B's place as the active tracker.
  held.open(1);
  await a;
  g.open();
  await b;
  expect(answer("own-b").data).toMatchObject({ value: "b", changes: { created: ["77:1"] } });
  // Its cancel came before it started: nothing ran, so it lists no changes at all.
  expect(answer("own-a").code).toBe("not-started");
  expect(answer("own-a").changes).toBeUndefined();
});

test("a job released during its last snapshot reports unreliable changes", async () => {
  const releases = catchReleases();
  const held = heldPage("1:0", [2]);
  g.page = held.page;
  const a = script("last-a", `${HOLD("open")} return "a";`);
  await until(() => g.open);
  await send("cancel_job", "last-cancel", { jobId: "last-a" });
  // The script ends without another figma call, so the cancel never stops it.
  g.open();
  await until(() => held.loads() === 2);
  releases[0]();
  await script("last-b", "relayTest.page.children.push({ id: '88:1' });");
  held.open(2);
  await a;
  expect(answer("last-a").data).toEqual({ value: "a", ok: true, changes: UNRELIABLE });
});

test("a page made current during the opening snapshot is tracked, with its baseline first", async () => {
  const listeners = catchListeners();
  // Its baseline takes a moment too: the script must not start before it is taken.
  g.b = usePage("B:0", { loadAsync: () => pause(30) });
  const held = heldPage("A:0", [1]);
  const job = script("switch-a", "relayTest.b.children.push({ id: 'B:1' });");
  await until(() => held.loads() === 1);
  api.currentPage = g.b;
  for (const run of [...listeners]) run();
  held.open(1);
  await job;
  expect(answer("switch-a").data.changes.created).toEqual(["B:1"]);
});

test.each(["opening page", "switched-to page"])(
  "a job released while its %s's snapshot hangs stops following pages, and the next one runs",
  async (which) => {
    const releases = catchReleases();
    const listeners = catchListeners();
    const x = heldPage("X:0", [1]);
    const a = heldPage("A:0", [1]);
    void script("hang", "return 1;");
    await until(() => a.loads() === 1);
    if (which === "switched-to page") {
      api.currentPage = x.page;
      for (const run of [...listeners]) run();
      await until(() => x.loads() === 1);
      a.open(1);
      await pause(5);
    }
    const own = [...listeners];
    expect(own).toHaveLength(1);
    await send("cancel_job", "hang-cancel", { jobId: "hang" });
    releases[0]();
    expect(listeners.has(own[0])).toBe(false);
    api.currentPage = a.page;
    expect((await ok("run_script", { code: "return 2;" })).value).toBe(2);
    expect(listeners.has(own[0])).toBe(false);
  }
);

/* ---- Helpers, notes, cancelling, limits ---- */

test("script_helpers saves, lists and deletes; run_script's use sees the exports", async () => {
  const code = "return { triple: (n) => n * 3 };";
  await ok("script_helpers", { action: "save", name: "math", code });
  const { helpers } = await ok("script_helpers", { action: "list" });
  expect(helpers.map((h: any) => h.name)).toEqual(["math"]);
  const ran = await ok("run_script", { code: "return triple(4);", use: ["math"] });
  expect(ran.value).toBe(12);
  const missing = await refusal("run_script", { code: "return 1;", use: ["nope"] });
  expect(missing).toContain('No helper named "nope"');
  const deleted = await ok("script_helpers", { action: "delete", name: "math" });
  expect(deleted).toEqual({ deleted: true });
});

test("file_notes appends with the agent's name, reads and replaces; the status follows", async () => {
  const add = (text: string, extra?: object) =>
    ok("file_notes", { action: "append", text }, undefined, extra);
  const first = await add("Built header", { agent: "claude-code" });
  expect(first.entries[0]).toMatchObject({ agent: "claude-code", text: "Built header" });
  expect(Date.parse(first.entries[0].at)).toBeGreaterThan(0);
  expect(status().hasNotes).toBe(true);
  expect((await add("Footer left")).entries[1].agent).toBe("unknown agent");
  const read = await ok("file_notes", { action: "read" });
  expect([read.entries.length, read.limit]).toEqual([2, 20000]);
  await ok("file_notes", { action: "replace", text: "" });
  expect(status().hasNotes).toBe(false);
  const bad = await refusal("file_notes", { action: "nope" });
  expect(bad).toContain("read, append or replace");
});

test("the reading actions answer while a script holds the queue, without an undo step", async () => {
  const running = script("hold", `${HOLD("open")} return 1;`);
  await until(() => g.open);
  const before = commits;
  await ok("script_helpers", { action: "list" });
  await ok("file_notes", { action: "read" });
  expect(commits).toBe(before);
  g.open();
  await running;
  expect(answer("hold").data.value).toBe(1);
});

test("a cancel while a helper or a font loads ends the run, and the script never starts", async () => {
  usePage();
  const body = "relayTest.ran = true;";
  const slow = `${HOLD("open")} await figma.getNodeByIdAsync('1:1'); return {};`;
  await ok("script_helpers", { action: "save", name: "slow", code: slow });
  const helped = script("in-helper", body, {}, { use: ["slow"] });
  await until(() => g.open);
  await send("cancel_job", "cancel-1", { jobId: "in-helper" });
  g.open();
  await helped;
  expect(answer("in-helper").error).toContain("Cancelled by request");

  const bold = { family: "Inter", style: "Bold" };
  api.listAvailableFontsAsync = async () => [{ fontName: bold }];
  api.loadFontAsync = () => new Promise<void>((resolve) => (g.loaded = resolve));
  const preloading = script("in-fonts", body, {}, { fonts: [bold] });
  await until(() => g.loaded);
  await send("cancel_job", "cancel-2", { jobId: "in-fonts" });
  expect(answer("cancel-2").data.outcome).toBe("cancelled");
  g.loaded();
  await preloading;
  // Nothing ran: no change record, so no one else's edits are listed as its changes.
  const response = answer("in-fonts");
  expect(response.error).toBe("Cancelled before it started. Nothing was changed.");
  expect([response.code, response.changes, g.ran]).toEqual(["not-started", undefined, undefined]);
});

test("whoami names a limit only once Figma refused something over it", async () => {
  const user = { id: "u1", name: "Ada", photoUrl: null };
  api.currentUser = user;
  expect(await ok("whoami")).toEqual({ user });
  const code = 'throw new Error("Limited to 1 modes only");';
  const failed = await refusal("run_script", { code });
  expect(failed).toContain("Limited to 1 modes only");
  expect(failed).toContain("remembered; whoami reports it");
  const { limits } = await ok("whoami");
  const learned = { learnedFrom: "a Figma refusal", learnedAt: expect.any(String) };
  expect(limits).toEqual({ variableModesPerCollection: 1, ...learned });
  expect(Date.parse(limits.learnedAt)).toBeGreaterThan(0);
});

/* ---- Paged reads: a relay that takes parts says `pageable`. ---- */

const rect = (id: string) => ({ id, name: `Rectangle ${id}`, type: "RECTANGLE", visible: true });
/** A page too large for one answer. `id` must be new per test: the plugin keeps watching it. */
const bigPage = (id: string) => {
  const handlers = new Set<() => void>();
  const children = Array.from({ length: 400 }, (_, f) => ({
    ...rect(`1:${f}`),
    type: "FRAME",
    children: Array.from({ length: 20 }, (_, r) => rect(`2:${f}:${r}`)),
  }));
  const on = (_type: string, run: () => void) => handlers.add(run);
  const off = (_type: string, run: () => void) => handlers.delete(run);
  usePage(id, { name: "Big", parent: null, children, on, off });
  const read = (params: object = {}) => call("get_document", { pageable: true, ...params });
  return { handlers, read };
};
const CHANGED =
  "Cursor refused: the document changed since this cursor; read again from the start.";

test("without pageable a big read comes back whole, though a cursor is still honoured", async () => {
  const { handlers, read } = bigPage("0:3");
  const whole = await ok("get_document");
  expect(whole).toMatchObject({ id: "0:3", type: "PAGE" });
  expect([whole.children.length, whole.children[399].children.length]).toEqual([400, 20]);
  expect([whole.paged, whole.cursor, handlers.size]).toEqual([undefined, undefined, 0]);
  const context = await ok("get_design_context", { depth: 3 }, ["0:3"]);
  expect([context.paged, context.context.length]).toEqual([undefined, 1]);
  expect(context.context[0].children).toHaveLength(400);
  const { cursor } = (await read()).data;
  const second = await ok("get_document", { cursor });
  expect([second.paged, second.nodes[0].parentId]).toEqual([true, "0:3"]);
  expect(second.nodes[0].index).toBeGreaterThan(0);
});

test("a small page answers as itself, pageable or not", async () => {
  usePage("0:8", { children: [layer("1:1")] });
  const small = await ok("get_document", { pageable: true });
  expect(small).toMatchObject({ id: "0:8", type: "PAGE", children: [{ id: "1:1" }] });
  expect(small.paged).toBeUndefined();
});

test("a cursor continues until an edit, by a request or by hand; notes and helpers are none", async () => {
  const { handlers, read } = bigPage("0:12");
  let { data: part } = await read();
  expect(part).toMatchObject({ paged: true, rootId: "0:12" });
  expect(handlers.size).toBe(1);
  // These write only the file's own plugin data.
  const writes: Array<[string, object]> = [
    ["file_notes", { action: "append", text: "Built the header" }],
    ["file_notes", { action: "replace", text: "Header done" }],
    ["script_helpers", { action: "save", name: "math", code: "return { one: () => 1 };" }],
    ["script_helpers", { action: "delete", name: "math" }],
  ];
  for (const [type, params] of writes) {
    await ok(type, params);
    const next = await read({ cursor: part.cursor });
    expect([next.error, typeof next.data.cursor]).toEqual([undefined, "string"]);
    part = next.data;
  }
  // An editing request finishes (here it fails).
  await call("set_node_visibility", { nodeId: "9:99", visible: false });
  expect((await read({ cursor: part.cursor })).error).toBe(CHANGED);
  part = (await read()).data;
  for (const nodeChanged of handlers) nodeChanged();
  expect((await read({ cursor: part.cursor })).error).toBe(CHANGED);
  const malformed = (await read({ cursor: "nope" })).error;
  expect(malformed).toMatch(/^Cursor refused: .*omit it to read from the start/);
});

test("while an edit runs, a read hands out no cursor and says why", async () => {
  const { read } = bigPage("0:2");
  const { cursor } = (await read()).data;
  const running = script("hold-read", HOLD("open"));
  await until(() => g.open);
  expect((await read({ cursor })).error).toContain("the document changed since this cursor");
  const { data: during } = await read();
  expect(during).toMatchObject({ paged: true, editRunning: true });
  expect(during.cursor).toBeUndefined();
  expect(during.note).toMatch(/edit was running/);
  g.open();
  await running;
  const { data: after } = await read();
  expect([typeof after.cursor, after.editRunning]).toEqual(["string", undefined]);
});

test("get_design_context pages the described root; its cursor is its own; depth is floored", async () => {
  const { read } = bigPage("0:13");
  const context = (params: object, ids?: string[]) =>
    ok("get_design_context", { pageable: true, ...params }, ids);
  for (const depth of [3, 2.5]) {
    const first = await context({ depth }, ["0:13"]);
    expect(first).toMatchObject({ paged: true, rootId: "0:13", rootCount: 1 });
    expect(first.context).toBeUndefined();
    expect((await context({ cursor: first.cursor })).nodes.length).toBeGreaterThan(0);
    const wrongTool = (await read({ cursor: first.cursor })).error;
    expect(wrongTool).toContain("get_design_context");
  }
  // A negative depth reads as 0: the root alone, which fits.
  const shallow = await context({ depth: -3 }, ["0:13"]);
  expect(shallow.context[0]).toMatchObject({ id: "0:13" });
  expect(shallow.context[0].children ?? []).toHaveLength(0);
});

test("a selection over the shared budget sends its first root whole when that one fits", async () => {
  const frames = ["1:1", "1:2"].map((id) => {
    const children = Array.from({ length: 1000 }, (_, i) => rect(`${id}:${i}`));
    return { ...rect(id), type: "FRAME", children };
  });
  usePage("0:7", { selection: frames, children: frames });
  const data = await ok("get_design_context", { pageable: true, depth: 3 });
  expect(data).toMatchObject({ paged: true, rootId: "1:1", rootCount: 2 });
  expect([data.cursor, data.nodes.length]).toEqual([undefined, 1]);
  expect(data.nodes[0]).toMatchObject({ parentId: null, index: 0 });
  expect([data.nodes[0].split, data.nodes[0].node.children.length]).toEqual([undefined, 1000]);
});

/* ---- Searches over the page ---- */

test("find_free_space sees top-level boxes only, and refuses a layer on another page", async () => {
  const boxed = (id: string, x: number, width: number, extra?: object) =>
    layer(id, "FRAME", {
      ...{ absoluteBoundingBox: { x, y: x, width, height: width }, absoluteRenderBounds: null },
      ...extra,
    });
  layer("8:0", "PAGE", { children: [boxed("8:1", 0, 100)] });
  usePage("7:0", { children: [boxed("7:1", 0, 100, { children: [boxed("7:2", 9000, 5)] })] });
  const found = await ok("find_free_space", { width: 100, height: 100, gap: 50 });
  expect(found).toMatchObject({ pageId: "7:0", occupiedCount: 1, x: 150, y: 0 });
  const near = { width: 10, height: 10, nearNodeId: "8:1" };
  expect(await refusal("find_free_space", near)).toMatch(/another page/);
});

test("find_layers looks in the current page, one layer or every page", async () => {
  const title = (id: string) => layer(id, "TEXT", { characters: "Get started" });
  const home = usePage("7:0", {
    name: "Home",
    children: [layer("7:1", "FRAME", { children: [title("7:2")] }), title("7:3")],
  });
  let ready = false;
  const second = layer("8:0", "PAGE", { name: "Second", children: [title("8:1")] });
  const { children } = second;
  Object.defineProperty(second, "children", {
    get: () => (ready ? children : expect.unreachable()),
  });
  second.loadAsync = async () => void (ready = true);
  api.root = { ...api.root, children: [home, second] };
  const found = async (params: object, nodeIds?: string[]) => {
    const { layers, total, ...rest } = await ok("find_layers", params, nodeIds);
    expect(total).toBe(layers.length);
    return [layers.map(({ id }: any) => id), rest];
  };
  const whole = { truncated: false };
  const query = { text: "get started" };
  const root = (id: string, name: string, type = "PAGE") => ({ root: { id, name, type } });
  expect(await found(query)).toEqual([["7:2", "7:3"], { ...root("7:0", "Home"), ...whole }]);
  expect(await found({}, ["7:1"])).toEqual([
    ["7:2"],
    { ...root("7:1", "Box 7:1", "FRAME"), ...whole },
  ]);
  // A page that isn't loaded is loaded first.
  expect(await found({}, ["8:0"])).toEqual([["8:1"], { ...root("8:0", "Second"), ...whole }]);
  ready = false;
  expect(await found({ ...query, allPages: true })).toEqual([
    ["7:2", "7:3", "8:1"],
    { pageCount: 2, ...whole },
  ]);
});

test("find_layers says how to find a real id, and refuses the whole document as a root", async () => {
  api.getNodeByIdAsync = async () => null;
  expect(await refusal("find_layers", {}, ["9:9"])).toMatch(/9:9 not found.*find_layers/);
  api.getNodeByIdAsync = async () => ({ id: "0:0", type: "DOCUMENT" });
  expect(await refusal("find_layers", {}, ["0:0"])).toContain("allPages");
});

test("find_layers sees hidden layers inside instances, which Dev Mode skips", async () => {
  api.skipInvisibleInstanceChildren = true;
  const hiddenText = layer("I7:2;7:3", "TEXT", { visible: false, characters: "Get started" });
  // As in Figma, reading anything on a skipped layer throws. (`then` is the await's own check.)
  const inner = new Proxy(hiddenText, {
    get: (node, key) =>
      api.skipInvisibleInstanceChildren && key !== "then"
        ? expect.unreachable("skipped layer")
        : node[key],
  });
  const instance = layer("7:2", "INSTANCE");
  Object.defineProperty(instance, "children", {
    get: () => (api.skipInvisibleInstanceChildren ? [] : [inner]),
  });
  usePage("7:0", { children: [instance] });
  instance.findOne = (wanted: (node: any) => boolean) => instance.children.find(wanted) ?? null;
  // Figma's own lookup reads the setting after the call has returned, so it never finds the layer.
  api.getNodeByIdAsync = async (id: string) => (id === "7:2" ? instance : null);
  // A script running beside it keeps its own setting whenever the search waits for Figma.
  const seen: boolean[] = [];
  const note = async () => void seen.push(await Promise.resolve(api.skipInvisibleInstanceChildren));
  api.currentPage.loadAsync = async () => {
    await null;
    await note();
  };
  instance.getMainComponentAsync = async () => {
    await null;
    await note();
    return null;
  };
  expect((await ok("find_layers", { text: "get" })).total).toBe(1);
  await ok("find_layers", { types: ["INSTANCE"], details: true });
  expect(seen).toEqual([true, true, true]);
  const { root } = await ok("find_layers", {}, ["I7:2;7:3"]);
  expect(root).toMatchObject({ id: "I7:2;7:3", type: "TEXT" });
  expect(await refusal("find_layers", {}, ["I7:2;9:9"])).toContain("I7:2;9:9 not found");
  // A script can turn the setting on while Figma is looking the layer up.
  api.skipInvisibleInstanceChildren = false;
  const lookUp = api.getNodeByIdAsync;
  api.getNodeByIdAsync = async (id: string) => {
    api.skipInvisibleInstanceChildren = true;
    return lookUp(id);
  };
  expect((await ok("find_layers", {}, ["I7:2;7:3"])).root.id).toBe("I7:2;7:3");
  // An id from another file can start with the id of a layer that is no instance here.
  api.getNodeByIdAsync = async (id: string) => (id === "7:9" ? layer("7:9") : null);
  expect(await refusal("find_layers", {}, ["I7:9;7:3"])).toContain("I7:9;7:3 not found");
  expect(api.skipInvisibleInstanceChildren).toBe(true);
});

test("find_layers answers while a script still runs", async () => {
  usePage("7:0", { children: [layer("7:1")] });
  const running = script("busy", HOLD("release"));
  await until(() => g.release);
  expect((await ok("find_layers", {})).total).toBe(1);
  g.release();
  await running;
});

test("check_layout never pauses for progress, so a throttled tab cannot slow it", async () => {
  const children = Array.from({ length: 300 }, (_, i) => layer(`1:${i + 2}`));
  layer("1:1", "FRAME", { layoutMode: "NONE", width: 100, height: 100, children });
  api.listAvailableFontsAsync = async () => [];
  // A clock that jumps 300 ms per read makes a progress reporter want a pause at every node.
  const advance = lateClock();
  const now = Date.now;
  Date.now = () => (advance(300), now());
  let timers = 0;
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
    timers++;
    return realTimeout(run, ms);
  }) as unknown as typeof setTimeout);
  cleanups.push(() => spy.mockRestore());
  expect(await ok("check_layout", {}, ["1:1"])).toBeDefined();
  expect([timers, posted("read-progress")]).toEqual([0, []]);
});

/* ---- import_html_layers ---- */

/* ---- The plain editing tools: what they write, and what they refuse ---- */

const RED = { r: 1, g: 0, b: 0 };
const designFile = () => {
  const page = usePage();
  const made: any[] = [];
  const maker = (type: string, extra?: () => object) => () => {
    made.push(layer(`9:${made.length}`, type, extra?.()));
    page.appendChild(made.at(-1));
    return made.at(-1);
  };
  Object.assign(api, {
    listAvailableFontsAsync: async () => [{ fontName: { family: "Inter", style: "Regular" } }],
    createFrame: maker("FRAME", () => ({ children: [], layoutMode: "NONE" })),
    createRectangle: maker("RECTANGLE"),
    createLine: maker("LINE", () => ({ strokes: [] })),
    createText: maker("TEXT", () => ({ characters: "", fontSize: 12 })),
  });
  return { page, made };
};

test("create_frame, create_text and create_shape write what they were given", async () => {
  const { made } = designFile();
  await ok("create_frame", {});
  await ok("create_frame", { width: 30, height: 40, fillHex: "#ff0000" });
  const words = { characters: "Hi", fontSize: 20, fillHex: "#ff0000" };
  expect(await ok("create_text", words)).toMatchObject({ characters: "Hi" });
  await ok("create_shape", { shapeType: "RECTANGLE", width: 7, height: 8, cornerRadius: 3 });
  expect(made.map((node) => [node.type, node.width, node.height])).toEqual([
    ["FRAME", 100, 100],
    ["FRAME", 30, 40],
    ["TEXT", 10, 10],
    ["RECTANGLE", 7, 8],
  ]);
  expect(made[1].fills).toMatchObject([{ type: "SOLID", color: RED }]);
  expect(made[2]).toMatchObject({ characters: "Hi", fontSize: 20, fills: [{ color: RED }] });
  expect(made[2].fontName).toEqual({ family: "Inter", style: "Regular" });
  expect(made[3].cornerRadius).toBe(3);
  const line = { shapeType: "LINE", strokeHex: "#ff0000" };
  expect(await refusal("create_shape", { ...line, fillHex: "#ff0000" })).toContain("fillHex");
  expect(await refusal("create_shape", { shapeType: "LINE" })).toContain("require strokeHex");
  expect(made).toHaveLength(4);
});

test("fills, effects, strokes and text spacing are written as Figma takes them", async () => {
  const box = layer("3:1", "RECTANGLE", { effects: [], strokes: [], dashPattern: [] });
  const blur = { type: "LAYER_BLUR", radius: 4 };
  const shadow = { type: "DROP_SHADOW", radius: 2, color: "#ff0000", offset: { x: 1, y: 2 } };
  const set = await ok("set_effects", { effects: [blur, shadow] }, ["3:1"]);
  expect(set.applied).toEqual({ count: 2 });
  expect(box.effects).toEqual([
    { ...blur, blurType: "NORMAL", visible: true },
    { ...shadow, color: { ...RED, a: 1 }, spread: 0, visible: true, blendMode: "NORMAL" },
  ]);
  const gradientStops = [0, 1].map((position) => ({ position, hex: "#ff0000" }));
  await ok("set_gradient_fill", { gradientStops, gradientType: "RADIAL" }, ["3:1"]);
  const [paint] = box.fills;
  expect(paint).toMatchObject({ type: "GRADIENT_RADIAL", opacity: 1 });
  expect(paint.gradientTransform).toEqual([
    [1, 0, 0],
    [0, 1, 0],
  ]);
  await ok("set_stroke_properties", { dashPattern: [4, 0] }, ["3:1"]);
  expect(box.dashPattern).toEqual([4, 0]);
  const text = { characters: "Hi", fontName: { family: "Inter", style: "Regular" }, fontSize: 12 };
  const label = layer("3:2", "TEXT", { ...text, getRangeAllFontNames: () => [text.fontName] });
  Object.assign(label, { lineHeight: null, letterSpacing: null });
  const change = { lineHeightPx: 18, letterSpacingPx: 1, x: 5, width: 60 };
  const { applied } = await ok("set_text_properties", change, ["3:2"]);
  const spacing = {
    lineHeight: { unit: "PIXELS", value: 18 },
    letterSpacing: { unit: "PIXELS", value: 1 },
  };
  expect(applied).toMatchObject({ ...spacing, x: 5, width: 60 });
  expect(label).toMatchObject({ ...spacing, x: 5, width: 60 });
});

test("hide, group and delete layers; create_page says whether it is the current one", async () => {
  const { page } = designFile();
  const [a, b] = [layer("3:1"), layer("3:2")];
  for (const node of [a, b]) page.appendChild(node);
  const items = [{ nodeId: "3:1", visible: false }];
  const hidden = await ok("set_node_visibility", { items });
  expect([hidden.results[0].previousVisible, a.visible]).toEqual([true, false]);
  api.group = (children: any[], parent: any) => {
    const group = layer("3:3", "GROUP", { children: [] });
    parent.appendChild(group);
    for (const child of children) group.appendChild(child);
    return group;
  };
  const group = await ok("group_nodes", { name: "Pair" }, ["3:1", "3:2"]);
  expect(group).toMatchObject({ nodeName: "Pair", childIds: ["3:1", "3:2"] });
  api.createPage = () => layer("5:0", "PAGE");
  expect(await ok("create_page", { name: "New" })).toMatchObject({ isCurrentPage: false });
  expect(await refusal("delete_nodes", {}, ["3:1"])).toContain("confirm: true");
  expect(a.removed).toBe(false);
  expect(await ok("delete_nodes", { confirm: true }, ["3:1"])).toMatchObject({ deletedCount: 1 });
  expect(a.removed).toBe(true);
});

test.each([
  ["set_auto_layout", { layoutMode: "HORIZONTAL" }, "does not support auto-layout"],
  ["set_node_visibility", { items: [] }, "items is required"],
  ["apply_animation_style", {}, "styleId is required"],
])("%s refuses %j", async (type, params, message) => {
  layer("3:1", "RECTANGLE", { effects: [], dashPattern: [], applyAnimationStyle() {} });
  expect(await refusal(type, params, ["3:1"])).toContain(message);
});

test("Go to layer selects a layer, and a wrong id is a notification", async () => {
  const [zoomed, notes]: any[][] = [[], []];
  api.viewport = { scrollAndZoomIntoView: (list: any[]) => zoomed.push(list) };
  api.notify = (text: string) => notes.push(text);
  const page = usePage("0:1");
  const card = layer("7:7", "FRAME", { parent: page });
  await panel({ type: "jump-to-node", nodeId: " 7-7 " });
  expect([page.selection, zoomed, notes]).toEqual([[card], [[card]], []]);
  await panel({ type: "jump-to-node", nodeId: "nope" });
  expect(notes).toEqual([expect.stringMatching(/^Enter a node ID like/)]);
});

test("an upstream tool runs as one undo step, and a design-only one is refused in FigJam", async () => {
  layer("7:8", "FRAME", { strokes: [] });
  const before = commits;
  const cleared = await ok("clear_paints", {}, ["7:8"]);
  expect(cleared).toMatchObject({ nodeId: "7:8", target: "fill", verified: true });
  expect(commits - before).toBe(2);
  api.editorType = "figjam";
  expect(await refusal("create_variable_collection", { name: "T" })).toMatch(
    /requires design editor.*FigJam/
  );
});

describe("import_html_layers", () => {
  /** The frames made, the wrapper first, and the names of the properties written to them. */
  const importing = () => {
    const [frames, written]: [any[], string[]] = [[], []];
    const uploads: number[][] = [];
    usePage();
    api.createFrame = () => {
      const plugin = { getSharedPluginData: () => "", setSharedPluginData() {} };
      const frame = layer(`30:${frames.length + 1}`, "FRAME", { children: [], ...plugin });
      frame.parent = { id: "0:1" };
      frames.push(frame);
      return new Proxy(frame, {
        set: (target, key, value) => (written.push(String(key)), (target[key] = value), true),
      });
    };
    api.createImage = (bytes: Uint8Array) => {
      uploads.push([...bytes]);
      const getSizeAsync = async () => ({ width: 1, height: 1 });
      return { hash: `hash-${bytes[0]}`, getSizeAsync };
    };
    return { frames, written, uploads };
  };
  const frame = (extra: object = {}) => ({
    ...{ type: "FRAME", x: 0, y: 0, width: 20, height: 20 },
    ...extra,
  });
  const image = { type: "IMAGE", scaleMode: "FILL" };
  const fills = (relayImageRef: string) => [{ ...image, imageHash: null, relayImageRef }];

  test("draws the tree, keeps the relay's keys off its layers and merges the reports", async () => {
    const { frames, written, uploads } = importing();
    const layers = frame({
      ...{ width: 200, height: 120, relaySerializer: 1, relaySkipped: { gradient: 2 } },
      relayImages: { i0: Buffer.from([7, 8]).toString("base64") },
      fills: fills("i0"),
      // A ref missing from the table: the fill is dropped and counted.
      children: [frame({ fills: fills("i9") })],
    });
    const notes = ["Image not loaded (https://a.example/x.png): offline"];
    const relayReport = { skipped: { "image-not-loaded": 1 }, notes };
    const at = { x: 40, y: 50 };
    const data = await ok("import_html_layers", { layers, name: "Page", ...at, relayReport });
    const [wrapper, root, child] = frames;
    expect(data).toEqual({
      changes: expect.objectContaining({ created: expect.any(Array) }),
      ...{ nodeId: wrapper.id, nodeName: "Page", parentId: "0:1", ...at, width: 200, height: 120 },
      ...{ layerCount: 2, expectedLayerCount: 2, notes },
      skipped: [
        { feature: "gradient", count: 2 },
        { feature: "image-not-loaded", count: 2 },
      ],
    });
    expect(written.filter((key) => key.startsWith("relay"))).toEqual([]);
    expect(uploads).toEqual([[7, 8]]);
    expect(root.fills).toEqual([{ ...image, imageHash: "hash-7" }]);
    expect(child.fills).toEqual([]);
    expect(wrapper.children).toEqual([expect.objectContaining({ id: root.id })]);
  });

  test("a tree nested too deeply is refused before the wrapper is made", async () => {
    const { frames } = importing();
    let layers = frame();
    for (let i = 0; i < 501; i++) layers = frame({ children: [layers] });
    expect(await refusal("import_html_layers", { layers })).toContain("nested 501 levels deep");
    expect(frames).toEqual([]);
  });

  test("reports the layers made so far", async () => {
    importing();
    const id = "import-progress";
    await send("import_html_layers", id, { layers: frame({ children: [frame(), frame()] }) });
    expect(answer(id).data.layerCount).toBe(3);
    expect(posted("job-progress")[0]).toMatchObject({ jobId: id, progress: { done: 1, total: 3 } });
    await pause(PROGRESS_INTERVAL_MS + 50);
  });
});

/* ---- Progress of the other tracked tools ---- */

describe("tracked built-in tools report job progress", () => {
  // The reporter posts its latest value when its interval ends: wait that out, so no timer
  // outlives the test and fires into a later one.
  afterEach(() => pause(PROGRESS_INTERVAL_MS + 50));

  test("a search reports its batches and yields to Figma before it answers", async () => {
    // Figma delivers messages only when the main thread yields; each main-component lookup is a
    // round trip to its host, modelled here as a macrotask.
    const log: string[] = [];
    const main = { id: "20:1", name: "Ghost Button", type: "COMPONENT", key: "k", remote: true };
    const getMainComponentAsync = () =>
      new Promise((resolve) => realTimeout(() => (log.push("yield"), resolve(main)), 0));
    const instances = Array.from({ length: 130 }, (_, i) => ({
      ...{ id: `31:${i}`, name: "Ghost Button", type: "INSTANCE", getMainComponentAsync },
    }));
    usePage("1:0", { findAllWithCriteria: () => instances });
    const { postMessage } = api.ui;
    api.ui.postMessage = (message: any) => (log.push(message.type), postMessage(message));
    cleanups.push(() => void (api.ui.postMessage = postMessage));
    await ok("search_design_system", { query: "ghost" });
    expect(posted("job-progress")[0].progress).toMatchObject({ total: 130 });
    const from = log.indexOf("job-progress");
    expect(log.slice(from, log.indexOf("search_design_system"))).toContain("yield");
  });

  test("render_diagram reports shapes and connectors drawn", async () => {
    board().section.absoluteBoundingBox = null;
    api.viewport = { scrollAndZoomIntoView() {} };
    const node = { id: "A", label: "Start", shape: "rect", x: 0, y: 0, width: 160, height: 80 };
    const parts = { nodes: [node, { ...node, id: "B", y: 180 }], segments: [] };
    const edges = [{ from: "A", to: "B", style: "solid" }];
    const diagram = { kind: "flowchart", ...parts, edges, width: 160, height: 260 };
    await ok("render_diagram", { diagram });
    expect(posted("job-progress")[0].progress).toMatchObject({ done: 1, total: 3 });
  });
});
