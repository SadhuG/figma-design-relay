import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

const previousFigma = globalThis.figma;
const previousHtml = (globalThis as any).__html__;
const messages: any[] = [];
let loaded = false;
const page = {
  id: "2:0",
  type: "PAGE",
  name: "Other page",
  get children() {
    if (!loaded) throw new Error("Cannot access children before loadAsync");
    return [];
  },
  async loadAsync() {
    loaded = true;
  },
};
const commits: string[] = [];
const api: any = {
  editorType: "figma",
  fileKey: "test",
  root: { name: "Test", children: [page] },
  currentPage: { selection: [] },
  on() {},
  off() {},
  showUI() {},
  commitUndo() {
    commits.push("commit");
  },
  ui: {
    postMessage(message: any) {
      messages.push(message);
    },
    resize() {},
    show() {},
  },
  clientStorage: {
    async getAsync() {
      return false;
    },
    async setAsync() {},
  },
  async getNodeByIdAsync(id: string) {
    return nodes.has(id) ? nodes.get(id) : page;
  },
};
/** Per-test node lookups; anything not listed resolves to `page`. */
const nodes = new Map<string, any>();
/** Keys a test added to `api`, removed again after it. */
const restore: string[] = [];
const stub = (key: string, value: unknown) => {
  restore.push(key);
  api[key] = value;
};
afterEach(() => {
  nodes.clear();
  api.editorType = "figma";
  for (const key of restore) delete api[key];
  restore.length = 0;
});
const dispatch = async (type: string, nodeIds?: string[], params?: Record<string, unknown>) => {
  messages.length = 0;
  const requestId = `${type}-${Math.random()}`;
  await api.ui.onmessage({ type: "server-request", payload: { type, requestId, nodeIds, params } });
  // Panel events (selection-sent, read-progress, …) carry the request id too; the response
  // carries the request's own type.
  return messages.find((message) => message.requestId === requestId && message.type === type);
};
beforeAll(async () => {
  globalThis.figma = api;
  (globalThis as any).__html__ = "";
  await import("./code");
});
afterAll(() => {
  globalThis.figma = previousFigma;
  (globalThis as any).__html__ = previousHtml;
});
test("get_node loads a noncurrent page before serializing children", async () => {
  loaded = false;
  messages.length = 0;
  await api.ui.onmessage({
    type: "server-request",
    payload: {
      type: "get_node",
      requestId: "page",
      nodeIds: ["2:0"],
    },
  });
  const response = messages.find((message) => message.requestId === "page");
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({ id: "2:0", children: [] });
});
test("UI mount requests recover file status after a missed startup broadcast", async () => {
  messages.length = 0;
  await api.ui.onmessage({ type: "request-ui-state" });
  expect(messages.find((message) => message.type === "plugin-status")?.payload).toMatchObject({
    fileKey: "test",
    fileName: "Test",
    selectionCount: 0,
  });
});

test("plugin-status lists the running jobs, and the list empties when they finish", async () => {
  messages.length = 0;
  await api.ui.onmessage({ type: "request-ui-state" });
  expect(messages.find((message) => message.type === "plugin-status")?.payload.runningJobs).toEqual(
    []
  );
  messages.length = 0;
  const requestId = "status-job-1";
  const done = api.ui.onmessage({
    type: "server-request",
    payload: { type: "run_script", requestId, params: { code: "return 1;" } },
  });
  // The job is registered before the first await: the panel hears of it at once.
  const during = messages.filter((message) => message.type === "plugin-status").at(-1);
  expect(during?.payload.runningJobs).toEqual([
    { requestId, type: "run_script", startedAt: expect.any(Number), queuePosition: 0 },
  ]);
  await done;
  const after = messages.filter((message) => message.type === "plugin-status").at(-1);
  expect(after?.payload.runningJobs).toEqual([]);
  api.currentPage = { selection: [] };
});

/** A FigJam text sublayer: characters only change once its font is loaded. */
const textSublayer = (characters: string) => {
  const sublayer: any = {
    characters,
    fontName: { family: "Inter", style: "Medium" },
    getRangeAllFontNames: () => [{ family: "Inter", style: "Medium" }],
  };
  return sublayer;
};

test("set_text_content edits a sticky's text sublayer and reports the sticky", async () => {
  api.editorType = "figjam";
  const sticky = { id: "5:1", name: "Note", type: "STICKY", text: textSublayer("old") };
  nodes.set("5:1", sticky);
  const loaded: unknown[] = [];
  stub("loadFontAsync", async (font: unknown) => {
    loaded.push(font);
  });
  const response = await dispatch("set_text_content", ["5:1"], { text: "new" });
  expect(response.error).toBeUndefined();
  expect(sticky.text.characters).toBe("new");
  expect(response.data).toMatchObject({ nodeId: "5:1", nodeName: "Note", characters: "new" });
  expect(loaded).toEqual([{ family: "Inter", style: "Medium" }]);
});

test("FigJam get_styles keeps working categories when one style API is unavailable", async () => {
  api.editorType = "figjam";
  let gridCalled = false;
  stub("getLocalPaintStylesAsync", async () => [{ id: "S:1", name: "Brand", paints: [] }]);
  stub("getLocalTextStylesAsync", async () => {
    throw new Error("not available in FigJam");
  });
  stub("getLocalEffectStylesAsync", async () => []);
  stub("getLocalGridStylesAsync", async () => {
    gridCalled = true;
    throw new Error("not available in FigJam");
  });
  const response = await dispatch("get_styles");
  expect(response.error).toBeUndefined();
  expect(response.data.paints).toEqual([{ id: "S:1", name: "Brand", paints: [] }]);
  expect(response.data.text).toEqual([]);
  expect(response.data.effects).toEqual([]);
  expect(response.data.grids).toEqual([]);
  expect(gridCalled).toBe(false);
  expect(response.data.notes.join(" ")).toMatch(/\btext styles\b/i);
});

test("FigJam get_variable_defs reports unavailable variables with a note", async () => {
  api.editorType = "figjam";
  stub("variables", {
    async getLocalVariableCollectionsAsync() {
      throw new Error("variables are not supported");
    },
  });
  const response = await dispatch("get_variable_defs");
  expect(response.error).toBeUndefined();
  expect(response.data.collections).toEqual([]);
  expect(typeof response.data.note).toBe("string");
});

/** A screen on the loaded current page with one navigating button. */
const prototypeFixture = () => {
  const current: any = { id: "1:0", name: "Page 1", type: "PAGE", flowStartingPoints: [] };
  current.loadAsync = async () => {};
  const screen: any = { id: "1:1", name: "Home", type: "FRAME", parent: current, reactions: [] };
  const button: any = {
    id: "1:2",
    name: "Go",
    type: "FRAME",
    parent: screen,
    reactions: [
      {
        trigger: { type: "ON_CLICK" },
        actions: [{ type: "NODE", destinationId: "1:3", navigation: "NAVIGATE" }],
      },
    ],
  };
  const next: any = { id: "1:3", name: "Next", type: "FRAME", parent: current, reactions: [] };
  screen.children = [button];
  current.children = [screen, next];
  for (const node of [current, screen, button, next]) nodes.set(node.id, node);
  stub("variables", {
    getVariableByIdAsync: async () => null,
    getVariableCollectionByIdAsync: async () => null,
  });
  return { current, screen, button, next };
};

test("get_node with includePrototype adds the awaited serialization plus a scan", async () => {
  const { screen } = prototypeFixture();
  const response = await dispatch("get_node", ["1:1"], { includePrototype: true });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({ id: "1:1", name: "Home" });
  expect(response.data.prototype).toMatchObject({ root: { id: "1:1" }, nodesScanned: 2 });
  expect(response.data.prototype.connections[0]).toMatchObject({ id: "1:2", name: "Go" });
  expect(typeof response.data.then).toBe("undefined");
  expect(screen.id).toBe("1:1");
});

test("get_node includePrototype is refused in FigJam while plain get_node still works", async () => {
  prototypeFixture();
  api.editorType = "figjam";
  const refused = await dispatch("get_node", ["1:1"], { includePrototype: true });
  expect(refused.error).toMatch(/^get_node includePrototype requires design editor \(/);
  expect(refused.error).not.toContain("Dev Mode");
  const plain = await dispatch("get_node", ["1:1"]);
  expect(plain.error).toBeUndefined();
  expect(plain.data).toMatchObject({ id: "1:1" });
});

test("get_prototype_connections scans the given root and reports file details", async () => {
  prototypeFixture();
  const response = await dispatch("get_prototype_connections", ["1:1"], { maxNodes: 1 });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({
    schemaVersion: 1,
    fileName: "Test",
    root: { id: "1:1" },
    nodesScanned: 1,
    truncated: true,
  });
});

test("get_prototype_connections without a root scans the current page", async () => {
  const { current } = prototypeFixture();
  const previous = api.currentPage;
  api.currentPage = current;
  try {
    const response = await dispatch("get_prototype_connections");
    expect(response.error).toBeUndefined();
    expect(response.data.root).toEqual({ id: "1:0", name: "Page 1", type: "PAGE" });
  } finally {
    api.currentPage = previous;
  }
});

test("trace_prototype_flow follows navigation from the given screen", async () => {
  prototypeFixture();
  const response = await dispatch("trace_prototype_flow", ["1:2"], { maxScreens: 5 });
  expect(response.error).toBeUndefined();
  expect(response.data.screens.map((s: any) => s.name)).toEqual(["Home", "Next"]);
});

test("prototype reads say what to do when the node does not exist", async () => {
  prototypeFixture();
  nodes.set("9:9", null);
  const response = await dispatch("trace_prototype_flow", ["9:9"]);
  expect(response.error).toMatch(/9:9 not found/);
});

test("prototype tools are refused in Slides before any lookup", async () => {
  prototypeFixture();
  api.editorType = "slides";
  const response = await dispatch("get_prototype_connections", ["1:1"]);
  expect(response.error).toMatch(/no prototypes/);
});

test("set_auto_layout refuses a section with a reason, leaving it unchanged", async () => {
  const section: any = { id: "3:1", name: "Area", type: "SECTION", layoutMode: undefined };
  nodes.set("3:1", section);
  const response = await dispatch("set_auto_layout", ["3:1"], { layoutMode: "VERTICAL" });
  expect(response.error).toMatch(/section/i);
  expect(section.layoutMode).toBeUndefined();
});

test("create_svg builds editable layers through the helper in a design file", async () => {
  const frame: any = {
    id: "9:1",
    name: "Svg",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    parent: { id: "0:1" },
    children: [{}],
    removed: false,
    remove() {},
    resize(w: number, h: number) {
      frame.width = w;
      frame.height = h;
    },
  };
  stub("createNodeFromSvg", (svg: string) => {
    expect(svg).toBe("<svg/>");
    return frame;
  });
  const response = await dispatch("create_svg", undefined, { svgText: "<svg/>", width: 30 });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({ nodeId: "9:1", nodeType: "FRAME", width: 30, height: 10 });
});

test("create_svg is refused in FigJam before anything is created", async () => {
  api.editorType = "figjam";
  let created = false;
  stub("createNodeFromSvg", () => {
    created = true;
  });
  const response = await dispatch("create_svg", undefined, { svgText: "<svg/>" });
  expect(response.error).toMatch(/^create_svg requires design editor/);
  expect(created).toBe(false);
});

/** A free-positioned node for property and layout batches. */
const box = (id: string, overrides: Record<string, unknown> = {}): any => {
  const node: any = {
    id,
    name: `Box ${id}`,
    type: "RECTANGLE",
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    rotation: 0,
    opacity: 1,
    visible: true,
    cornerRadius: 0,
    resize(width: number, height: number) {
      node.width = width;
      node.height = height;
    },
    ...overrides,
  };
  nodes.set(id, node);
  return node;
};

test("set_node_properties keeps the singleton result for one node", async () => {
  box("4:1");
  const response = await dispatch("set_node_properties", ["4:1"], { visible: false });
  expect(response.error).toBeUndefined();
  expect(response.data).toEqual({
    nodeId: "4:1",
    nodeName: "Box 4:1",
    applied: { visible: false },
  });
});

test("set_node_properties updates every node in a batch", async () => {
  const a = box("4:1");
  const b = box("4:2");
  const response = await dispatch("set_node_properties", ["4:1", "4:2"], { opacity: 0.5 });
  expect(response.error).toBeUndefined();
  expect(response.data.updatedCount).toBe(2);
  expect(response.data.results.map((r: any) => r.nodeId)).toEqual(["4:1", "4:2"]);
  expect([a.opacity, b.opacity]).toEqual([0.5, 0.5]);
});

test("set_node_properties applies a repeated id once, in first-seen order", async () => {
  box("4:1");
  box("4:2");
  const response = await dispatch("set_node_properties", ["4:2", "4:1", "4:2"], { x: 3 });
  expect(response.data.updatedCount).toBe(2);
  expect(response.data.results.map((r: any) => r.nodeId)).toEqual(["4:2", "4:1"]);
});

test("a missing second node leaves the first unchanged", async () => {
  const a = box("4:1");
  nodes.set("4:9", null);
  const response = await dispatch("set_node_properties", ["4:1", "4:9"], { x: 50 });
  expect(response.error).toMatch(/4:9/);
  expect(a.x).toBe(0);
});

test("a read-only cornerRadius on a later node leaves the earlier one unchanged", async () => {
  const a = box("4:1");
  box("4:3", { type: "SHAPE_WITH_TEXT" });
  const response = await dispatch("set_node_properties", ["4:1", "4:3"], { cornerRadius: 6 });
  expect(response.error).toMatch(/cornerRadius/);
  expect(a.cornerRadius).toBe(0);
});

test("layout helpers reach the plugin by request type with transport ids", async () => {
  const parent: any = { id: "6:0", layoutMode: "NONE" };
  const a = box("6:1", { parent, x: 0 });
  const b = box("6:2", { parent, x: 50 });
  const response = await dispatch("place_right_of", ["6:1"], { relativeToId: "6:2", gap: 4 });
  expect(response.error).toBeUndefined();
  expect(response.data).toEqual({ nodeId: "6:1", nodeName: "Box 6:1", x: 64, y: 0 });
  expect([a.x, b.x]).toEqual([64, 50]);
});

test("layout helpers are refused in Dev Mode before any lookup", async () => {
  api.editorType = "dev";
  const a = box("6:1");
  const response = await dispatch("align_to_grid", ["6:1"], { gridSize: 7 });
  expect(response.error).toMatch(/Dev Mode is read-only/);
  expect(a.x).toBe(0);
});

/** A TEXT node whose writes are logged, with two fonts across its characters. */
const textNode = (id: string, log: string[]) => {
  const node: any = {
    id,
    name: `Text ${id}`,
    type: "TEXT",
    _characters: "ab",
    fontName: Symbol("mixed"),
    fontSize: 12,
    getRangeAllFontNames: () => [
      { family: "Inter", style: "Regular" },
      { family: "Inter", style: "Bold" },
    ],
    get characters() {
      return node._characters;
    },
    set characters(value: string) {
      log.push("characters");
      node._characters = value;
    },
  };
  nodes.set(id, node);
  return node;
};

test("set_text_content loads every font in mixed text before writing", async () => {
  const log: string[] = [];
  const node = textNode("7:1", log);
  stub("loadFontAsync", async (font: FontName) => {
    log.push(`load ${font.style}`);
  });
  const response = await dispatch("set_text_content", ["7:1"], { text: "new" });
  expect(response.error).toBeUndefined();
  expect(log).toEqual(["load Regular", "load Bold", "characters"]);
  expect(node.characters).toBe("new");
});

test("a font that fails to load leaves the text unchanged", async () => {
  const log: string[] = [];
  const node = textNode("7:1", log);
  stub("loadFontAsync", async () => {
    throw new Error("font missing");
  });
  const response = await dispatch("set_text_content", ["7:1"], { text: "new" });
  expect(response.error).toMatch(/font missing/);
  expect(node.characters).toBe("ab");
});

test("an unsupported sublayer property fails before any other property changes", async () => {
  api.editorType = "figjam";
  const text: any = {
    characters: "x",
    fontName: { family: "Inter", style: "Medium" },
    fontSize: 12,
    getRangeAllFontNames: () => [{ family: "Inter", style: "Medium" }],
  };
  nodes.set("7:2", { id: "7:2", name: "Note", type: "STICKY", text });
  stub("loadFontAsync", async () => {});
  const response = await dispatch("set_text_properties", ["7:2"], {
    fontSize: 30,
    textAlignHorizontal: "CENTER",
  });
  expect(response.error).toMatch(/textAlignHorizontal/);
  expect(text.fontSize).toBe(12);
});

test("set_text_properties styles a FigJam sticky's text and reports the sticky", async () => {
  api.editorType = "figjam";
  const text: any = {
    characters: "x",
    fontName: { family: "Inter", style: "Medium" },
    fontSize: 12,
    getRangeAllFontNames: () => [{ family: "Inter", style: "Medium" }],
  };
  nodes.set("7:2", { id: "7:2", name: "Note", type: "STICKY", text });
  stub("loadFontAsync", async () => {});
  const response = await dispatch("set_text_properties", ["7:2"], {
    fontSize: 30,
    fillHex: "#ff0000",
  });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({ nodeId: "7:2", nodeName: "Note" });
  expect(text.fontSize).toBe(30);
  expect(text.fills[0].color).toEqual({ r: 1, g: 0, b: 0 });
});

test("Slides text content still edits while text styling stays refused", async () => {
  api.editorType = "slides";
  const node = textNode("7:1", []);
  stub("loadFontAsync", async () => {});
  const edited = await dispatch("set_text_content", ["7:1"], { text: "slide" });
  expect(edited.error).toBeUndefined();
  expect(node.characters).toBe("slide");
  const styled = await dispatch("set_text_properties", ["7:1"], { fontSize: 20 });
  expect(styled.error).toMatch(/Slides/);
});

test("Dev Mode refuses both text writes", async () => {
  api.editorType = "dev";
  textNode("7:1", []);
  for (const type of ["set_text_content", "set_text_properties"]) {
    const response = await dispatch(type, ["7:1"], { text: "x", fontSize: 3 });
    expect(response.error).toMatch(/Dev Mode is read-only/);
  }
});

test("FigJam get_variable_defs keeps serialized values when variables work", async () => {
  api.editorType = "figjam";
  stub("variables", {
    getLocalVariableCollectionsAsync: async () => [
      { id: "C:1", name: "Board", modes: [{ modeId: "m", name: "Default" }], variableIds: ["V:1"] },
    ],
    getVariableByIdAsync: async () => ({
      id: "V:1",
      name: "accent",
      resolvedType: "COLOR",
      valuesByMode: { m: { r: 1, g: 0, b: 0 } },
    }),
  });
  const response = await dispatch("get_variable_defs");
  expect(response.error).toBeUndefined();
  expect(response.data.note).toBeUndefined();
  expect(response.data.collections[0].variables[0].valuesByMode.m).toEqual({
    type: "COLOR",
    r: 1,
    g: 0,
    b: 0,
    a: 1,
  });
});

test("in a design file a failing style or variable API is still an error", async () => {
  stub("getLocalPaintStylesAsync", async () => []);
  stub("getLocalTextStylesAsync", async () => {
    throw new Error("text styles broke");
  });
  stub("getLocalEffectStylesAsync", async () => []);
  stub("getLocalGridStylesAsync", async () => []);
  expect((await dispatch("get_styles")).error).toMatch(/text styles broke/);
  stub("variables", {
    async getLocalVariableCollectionsAsync() {
      throw new Error("variables broke");
    },
  });
  expect((await dispatch("get_variable_defs")).error).toMatch(/variables broke/);
});

/** A FigJam board: a current page, a section on it, and fake creators that log. */
const board = () => {
  api.editorType = "figjam";
  const created: any[] = [];
  const page: any = { id: "8:0", name: "Board", type: "PAGE", children: [] as any[] };
  const container = (node: any) => {
    node.children = [];
    node.appendChild = (child: any) => {
      const from = child.parent;
      from?.children?.splice(from.children.indexOf(child), 1);
      node.children.push(child);
      child.parent = node;
      child.moved?.(from, node);
    };
    return node;
  };
  container(page);
  page.loadAsync = async () => {};
  const section = container({
    id: "8:1",
    name: "Area",
    type: "SECTION",
    x: 100,
    y: 100,
    absoluteTransform: [
      [1, 0, 100],
      [0, 1, 100],
    ],
  });
  page.appendChild(section);
  for (const node of [page, section]) nodes.set(node.id, node);
  const previousPage = api.currentPage;
  api.currentPage = page;
  restoreCurrentPage = () => {
    api.currentPage = previousPage;
  };
  const textSublayer = () => ({
    characters: "",
    fontName: { family: "Inter", style: "Medium" },
    fontSize: 16,
    fills: [] as any[],
  });
  const base = (type: string, extra: Record<string, unknown> = {}) => {
    const node: any = {
      id: `n${created.length + 1}`,
      name: type,
      type,
      x: 0,
      y: 0,
      width: 200,
      height: 200,
      rotation: 0,
      removed: false,
      fills: [],
      strokes: [],
      remove() {
        node.removed = true;
        node.parent?.children?.splice(node.parent.children.indexOf(node), 1);
      },
      resize(w: number, h: number) {
        node.width = w;
        node.height = h;
      },
      ...extra,
    };
    created.push(node);
    page.appendChild(node);
    nodes.set(node.id, node);
    return node;
  };
  const fonts: string[] = [];
  stub("loadFontAsync", async (font: FontName) => {
    if (font.family === "") throw new Error("Cannot load an empty font");
    if (font.family === "Missing") throw new Error("font not found");
    fonts.push(`${font.family} ${font.style}`);
  });
  stub("createSticky", () => base("STICKY", { text: textSublayer(), isWideWidth: false }));
  // FigJam gives a new shape the one last picked in the toolbar, not SQUARE.
  stub("createShapeWithText", () =>
    base("SHAPE_WITH_TEXT", { text: textSublayer(), shapeType: "ELLIPSE" })
  );
  stub("createSection", () => {
    const node = base("SECTION", { sectionContentsHidden: false });
    node.resizeWithoutConstraints = (w: number, h: number) => {
      node.width = w;
      node.height = h;
    };
    return node;
  });
  stub("createConnector", () => {
    // A connector as FigJam makes it: the line type last used, no label font,
    // and two free ends, which Figma reports as positions on the page.
    const unset = () => ({ endpointNodeId: page.id, position: { x: 0, y: 0 } });
    const connector = base("CONNECTOR", {
      connectorLineType: "STRAIGHT",
      text: { characters: "", fontName: { family: "", style: "" } },
      ends: [] as any[],
      state: [unset(), unset()],
      endsSet: false,
      drift: { x: 0, y: 0 },
    });
    const anchored = (end: any) =>
      typeof end.endpointNodeId === "string" && end.endpointNodeId !== page.id;
    // The container an end belongs to: an attached node's parent, the node a
    // positioned end is anchored to, or the page for a bare position.
    const holder = (end: any) => {
      if ("magnet" in end) return nodes.get(end.endpointNodeId).parent;
      return anchored(end) ? nodes.get(end.endpointNodeId) : page;
    };
    const ancestors = (node: any) => {
      const chain: any[] = [];
      for (let current = node; current; current = current.parent) chain.push(current);
      return chain;
    };
    const assign = (index: number) => (end: any) => {
      if (
        "magnet" in end &&
        connector.connectorLineType === "STRAIGHT" &&
        !["CENTER", "NONE"].includes(end.magnet)
      ) {
        throw new Error("Straight connector endpoints may only use the CENTER or NONE magnets.");
      }
      connector.ends.push({ ...end, parentAtAssignment: connector.parent?.id });
      connector.state[index] = end;
      connector.endsSet = true;
      // As seen live: once an end is anchored to a node, Figma moves the
      // connector into the closest container both ends share — and a bare
      // position counts as the page. Two bare positions move nothing.
      if (connector.state.some(anchored)) {
        const [a, b] = connector.state.map((e: any) => ancestors(holder(e)));
        const shared = a.find((node: any) => b.includes(node));
        if (shared !== connector.parent) {
          connector.parent?.children?.splice(connector.parent.children.indexOf(connector), 1);
          shared.children.push(connector);
          connector.parent = shared;
        }
      }
    };
    Object.defineProperty(connector, "connectorStart", { set: assign(0) });
    Object.defineProperty(connector, "connectorEnd", { set: assign(1) });
    // Also seen live: appended after its ends are set, a connector keeps its
    // old geometry shifted by the move, so its free ends are drawn off target.
    const origin = (node: any): [number, number] =>
      node?.absoluteTransform
        ? [node.absoluteTransform[0][2], node.absoluteTransform[1][2]]
        : [0, 0];
    connector.moved = (from: any, to: any) => {
      if (!connector.endsSet) return;
      const [[fx, fy], [tx, ty]] = [origin(from), origin(to)];
      connector.drift = { x: connector.drift.x + tx - fx, y: connector.drift.y + ty - fy };
    };
    // Where each end is drawn now: the node it is attached to, or a canvas point.
    // A position anchored to a node is read in that node's own coordinates.
    connector.drawn = () =>
      connector.state.map((end: any) => {
        if ("magnet" in end) return { node: end.endpointNodeId, magnet: end.magnet };
        if (anchored(end)) {
          const [[a, b, tx], [c, d, ty]] = nodes.get(end.endpointNodeId).absoluteTransform;
          const { x, y } = end.position;
          return { x: a * x + b * y + tx, y: c * x + d * y + ty };
        }
        return { x: end.position.x + connector.drift.x, y: end.position.y + connector.drift.y };
      });
    return connector;
  });
  return { page, section, created, fonts, base, container };
};
let restoreCurrentPage = () => {};
afterEach(() => {
  restoreCurrentPage();
  restoreCurrentPage = () => {};
});

test("create_sticky honours name, parent, wide width and text, positioned in its parent", async () => {
  const { section, fonts } = board();
  const response = await dispatch("create_sticky", undefined, {
    text: "Idea",
    name: "Note",
    parentId: "8:1",
    isWideWidth: true,
    x: 5,
    y: 6,
  });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({
    type: "STICKY",
    nodeName: "Note",
    parentId: "8:1",
    x: 5,
    y: 6,
  });
  const sticky = section.children[0];
  expect([sticky.text.characters, sticky.isWideWidth]).toEqual(["Idea", true]);
  expect(fonts).toEqual(["Inter Medium"]);
});

test("a bad parent creates no sticky, shape, section or connector", async () => {
  const { created } = board();
  nodes.set("9:9", null);
  for (const [type, params] of [
    ["create_sticky", { text: "x", parentId: "9:9" }],
    ["create_shape_with_text", { text: "x", parentId: "9:9" }],
    ["create_section", { parentId: "9:9" }],
    ["create_connector", { startX: 0, startY: 0, endX: 1, endY: 1, parentId: "9:9" }],
  ] as const) {
    const response = await dispatch(type, undefined, params);
    expect(response.error, type).toMatch(/9:9/);
  }
  expect(created).toEqual([]);
});

test("create_shape_with_text keeps the SQUARE default and applies every style", async () => {
  const { fonts } = board();
  const plain = await dispatch("create_shape_with_text", undefined, { text: "DB" });
  expect(plain.error).toBeUndefined();
  expect(plain.data).toMatchObject({ type: "SHAPE_WITH_TEXT", nodeName: "SHAPE_WITH_TEXT" });
  expect(nodes.get(plain.data.nodeId).shapeType).toBe("SQUARE");

  const styled = await dispatch("create_shape_with_text", undefined, {
    text: "Store",
    shapeType: "ENG_DATABASE",
    name: "DB",
    fontFamily: "Inter",
    fontStyle: "Bold",
    fontSize: 20,
    rotation: 45,
    fillHex: "#ff0000",
    strokeHex: "#0000ff",
    strokeWeight: 3,
    textFillHex: "#00ff00",
    width: 120,
    height: 80,
  });
  expect(styled.error).toBeUndefined();
  const shape = nodes.get(styled.data.nodeId);
  expect(shape.shapeType).toBe("ENG_DATABASE");
  expect(shape.text.fontName).toEqual({ family: "Inter", style: "Bold" });
  expect([shape.text.characters, shape.text.fontSize, shape.rotation]).toEqual(["Store", 20, 45]);
  expect(shape.fills[0].color).toEqual({ r: 1, g: 0, b: 0 });
  expect(shape.strokes[0].color).toEqual({ r: 0, g: 0, b: 1 });
  expect(shape.text.fills[0].color).toEqual({ r: 0, g: 1, b: 0 });
  expect([shape.strokeWeight, shape.width, shape.height]).toEqual([3, 120, 80]);
  expect(fonts).toContain("Inter Bold");
});

test("a shape whose font cannot load is removed again", async () => {
  const { created } = board();
  const response = await dispatch("create_shape_with_text", undefined, {
    text: "x",
    fontFamily: "Missing",
    fontStyle: "Regular",
  });
  expect(response.error).toMatch(/font not found/);
  expect(created.map((n) => n.removed)).toEqual([true]);
});

test("create_section takes a parent, a fill and hidden contents", async () => {
  const { section } = board();
  const response = await dispatch("create_section", undefined, {
    name: "Inner",
    parentId: "8:1",
    width: 300,
    height: 200,
    fillHex: "#eeeeee",
    fillOpacity: 0.5,
    sectionContentsHidden: true,
    x: 10,
  });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({ type: "SECTION", parentId: "8:1", width: 300, x: 10 });
  const inner = section.children[0];
  expect(inner.sectionContentsHidden).toBe(true);
  expect(inner.fills[0]).toMatchObject({ opacity: 0.5 });
});

test("a labelled connector attaches despite a straight toolbar and an empty label font", async () => {
  const { base, fonts } = board();
  const a = base("SHAPE_WITH_TEXT");
  const b = base("SHAPE_WITH_TEXT");
  const response = await dispatch("create_connector", undefined, {
    startNodeId: a.id,
    endNodeId: b.id,
    text: "yes",
  });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({
    type: "CONNECTOR",
    startNodeId: a.id,
    endNodeId: b.id,
    parentId: "8:0",
  });
  const connector = nodes.get(response.data.nodeId);
  expect(connector.connectorLineType).toBe("ELBOWED");
  expect(connector.ends.map((e: any) => e.magnet)).toEqual(["AUTO", "AUTO"]);
  expect(connector.text.characters).toBe("yes");
  expect(fonts).toEqual(["Inter Medium"]);
});

test("a self-loop keeps its two distinct sides; chosen anchors override them", async () => {
  const { base } = board();
  const a = base("SHAPE_WITH_TEXT");
  const loop = await dispatch("create_connector", undefined, {
    startNodeId: a.id,
    endNodeId: a.id,
  });
  expect(nodes.get(loop.data.nodeId).ends.map((e: any) => e.magnet)).toEqual(["RIGHT", "TOP"]);
  const b = base("SHAPE_WITH_TEXT");
  const sides = await dispatch("create_connector", undefined, {
    startNodeId: a.id,
    endNodeId: b.id,
    startAnchor: "top",
    endAnchor: "bottom",
  });
  expect(nodes.get(sides.data.nodeId).ends.map((e: any) => e.magnet)).toEqual(["TOP", "BOTTOM"]);
});

test("a free start and a node end stay in the section, the free point where it was asked", async () => {
  const { section, base } = board();
  const target = base("STICKY");
  section.appendChild(target);
  const response = await dispatch("create_connector", undefined, {
    startX: 3,
    startY: 4,
    endNodeId: target.id,
    endAnchor: "left",
    parentId: "8:1",
    strokeHex: "#123456",
    strokeWeight: 4,
    name: "Flow",
  });
  expect(response.error).toBeUndefined();
  expect(response.data).toMatchObject({ parentId: "8:1", endNodeId: target.id, nodeName: "Flow" });
  expect(response.data.startNodeId).toBeUndefined();
  const connector = nodes.get(response.data.nodeId);
  expect(connector.parent).toBe(section);
  // The section sits at (100, 100) on the canvas.
  expect(connector.drawn()).toEqual([
    { x: 103, y: 104 },
    { node: target.id, magnet: "LEFT" },
  ]);
  expect(connector.connectorLineType).toBe("ELBOWED");
  expect(connector.strokeWeight).toBe(4);
  expect(connector.strokes[0].color.r).toBeCloseTo(0x12 / 255);
});

test("free connector ends follow a nested, rotated parent's transform; a page parent keeps them", async () => {
  const { section, page } = board();
  // A frame inside the section, turned 90° and placed at (300, 50) on the canvas.
  const inner: any = {
    id: "8:2",
    name: "Turned",
    type: "FRAME",
    children: [],
    absoluteTransform: [
      [0, -1, 300],
      [1, 0, 50],
    ],
    appendChild(child: any) {
      child.parent?.children?.splice(child.parent.children.indexOf(child), 1);
      inner.children.push(child);
      child.parent = inner;
    },
  };
  section.appendChild(inner);
  nodes.set(inner.id, inner);
  const turned = await dispatch("create_connector", undefined, {
    startX: 10,
    startY: 0,
    endX: 0,
    endY: 20,
    parentId: "8:2",
  });
  expect(turned.error).toBeUndefined();
  expect(nodes.get(turned.data.nodeId).ends.map((e: any) => e.position)).toEqual([
    { x: 300, y: 60 },
    { x: 280, y: 50 },
  ]);

  const onPage = await dispatch("create_connector", undefined, {
    startX: 3,
    startY: 4,
    endX: 5,
    endY: 6,
    parentId: page.id,
  });
  expect(nodes.get(onPage.data.nodeId).ends.map((e: any) => e.position)).toEqual([
    { x: 3, y: 4 },
    { x: 5, y: 6 },
  ]);
});

test("a node end and a free end stay in the section, in either order", async () => {
  const { section, base } = board();
  const source = base("STICKY");
  section.appendChild(source);
  const nodeFirst = await dispatch("create_connector", undefined, {
    startNodeId: source.id,
    startAnchor: "bottom",
    endX: -20,
    endY: 30,
    parentId: "8:1",
  });
  expect(nodeFirst.error).toBeUndefined();
  expect(nodeFirst.data.parentId).toBe("8:1");
  const first = nodes.get(nodeFirst.data.nodeId);
  expect(first.parent).toBe(section);
  expect(first.drawn()).toEqual([
    { node: source.id, magnet: "BOTTOM" },
    { x: 80, y: 130 },
  ]);

  const freeFirst = await dispatch("create_connector", undefined, {
    startX: 50,
    startY: 60,
    endNodeId: source.id,
    parentId: "8:1",
  });
  expect(freeFirst.error).toBeUndefined();
  expect(freeFirst.data.parentId).toBe("8:1");
  const second = nodes.get(freeFirst.data.nodeId);
  expect(second.parent).toBe(section);
  expect(second.drawn()).toEqual([
    { x: 150, y: 160 },
    { node: source.id, magnet: "AUTO" },
  ]);
  // Neither connector was moved after its ends were set.
  expect([first.drift, second.drift]).toEqual([
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ]);
});

test("without a parent, a node end and a free end go on the page with the point as given", async () => {
  const { section, page, base } = board();
  const source = base("STICKY");
  section.appendChild(source);
  const response = await dispatch("create_connector", undefined, {
    startNodeId: source.id,
    endX: 7,
    endY: 8,
  });
  expect(response.error).toBeUndefined();
  expect(response.data.parentId).toBe(page.id);
  expect(nodes.get(response.data.nodeId).drawn()[1]).toEqual({ x: 7, y: 8 });
});

test("a mixed connector in a nested, rotated parent keeps it, and its free end moves with it", async () => {
  const { section, base, container } = board();
  // A frame inside the section, turned 90° and placed at (300, 50) on the canvas.
  const inner = container({
    id: "8:2",
    name: "Turned",
    type: "FRAME",
    absoluteTransform: [
      [0, -1, 300],
      [1, 0, 50],
    ],
  });
  section.appendChild(inner);
  nodes.set(inner.id, inner);
  const sticky = base("STICKY");
  inner.appendChild(sticky);
  const response = await dispatch("create_connector", undefined, {
    startNodeId: sticky.id,
    endX: 10,
    endY: 0,
    parentId: "8:2",
    text: "go",
  });
  expect(response.error).toBeUndefined();
  expect(response.data.parentId).toBe("8:2");
  const connector = nodes.get(response.data.nodeId);
  expect(connector.parent).toBe(inner);
  expect(connector.drawn()).toEqual([
    { node: sticky.id, magnet: "AUTO" },
    { x: 300, y: 60 },
  ]);
  expect(connector.text.characters).toBe("go");
  // Moving the frame moves the free end with it; the attached end stays on the sticky.
  inner.absoluteTransform = [
    [0, -1, 350],
    [1, 0, 70],
  ];
  expect(connector.drawn()).toEqual([
    { node: sticky.id, magnet: "AUTO" },
    { x: 350, y: 80 },
  ]);

  // The outer section as parent, with the node one level deeper, is kept too.
  const outer = await dispatch("create_connector", undefined, {
    startX: 1,
    startY: 2,
    endNodeId: sticky.id,
    endAnchor: "top",
    parentId: "8:1",
  });
  expect(outer.error).toBeUndefined();
  expect(outer.data.parentId).toBe("8:1");
  expect(nodes.get(outer.data.nodeId).drawn()).toEqual([
    { x: 101, y: 102 },
    { node: sticky.id, magnet: "TOP" },
  ]);
});

test("a labelled mixed connector keeps its anchor; a self-loop in a section keeps both sides", async () => {
  const { section, base, fonts } = board();
  const shape = base("SHAPE_WITH_TEXT");
  section.appendChild(shape);
  const labelled = await dispatch("create_connector", undefined, {
    startNodeId: shape.id,
    startAnchor: "top",
    endX: 0,
    endY: -100,
    text: "up",
    parentId: "8:1",
  });
  expect(labelled.error).toBeUndefined();
  const connector = nodes.get(labelled.data.nodeId);
  expect([connector.parent.id, connector.text.characters]).toEqual(["8:1", "up"]);
  expect(connector.drawn()).toEqual([
    { node: shape.id, magnet: "TOP" },
    { x: 100, y: 0 },
  ]);
  expect(fonts).toEqual(["Inter Medium"]);

  const loop = await dispatch("create_connector", undefined, {
    startNodeId: shape.id,
    endNodeId: shape.id,
    parentId: "8:1",
  });
  expect(loop.error).toBeUndefined();
  expect(loop.data.parentId).toBe("8:1");
  expect(nodes.get(loop.data.nodeId).drawn()).toEqual([
    { node: shape.id, magnet: "RIGHT" },
    { node: shape.id, magnet: "TOP" },
  ]);
});

test("a connector Figma keeps out of the requested parent is refused and removed", async () => {
  const { section, page, base, container } = board();
  const inner = container({
    id: "8:2",
    name: "Inner",
    type: "SECTION",
    absoluteTransform: [
      [1, 0, 150],
      [0, 1, 150],
    ],
  });
  section.appendChild(inner);
  nodes.set(inner.id, inner);
  const a = base("STICKY");
  const b = base("STICKY");
  inner.appendChild(a);
  inner.appendChild(b);
  // Two nodes in the inner section: Figma puts their connector in it, not in 8:1.
  const deeper = await dispatch("create_connector", undefined, {
    startNodeId: a.id,
    endNodeId: b.id,
    parentId: "8:1",
  });
  // The nodes are inside 8:1 already, one level down: the advice must fit that.
  expect(deeper.error).toMatch(/in Inner \(8:2\), not in Area \(8:1\)/);
  expect(deeper.error).toMatch(/Pass parentId 8:2, or move the endpoint nodes so 8:1 is/);
  // A node on the page and a free end in the section: Figma puts it on the page.
  const onPage = base("STICKY");
  const outside = await dispatch("create_connector", undefined, {
    startNodeId: onPage.id,
    endX: 5,
    endY: 5,
    parentId: "8:1",
  });
  expect(outside.error).toMatch(/8:0/);
  const connectors = [...nodes.values()].filter((node) => node?.type === "CONNECTOR");
  expect(connectors).toHaveLength(2);
  expect(connectors.map((node) => node.removed)).toEqual([true, true]);
  for (const holder of [page, section, inner]) {
    expect(holder.children.some((node: any) => node.type === "CONNECTOR")).toBe(false);
  }
});

test("a missing or off-page endpoint creates nothing", async () => {
  const { created } = board();
  nodes.set("9:8", null);
  const missing = await dispatch("create_connector", undefined, {
    startNodeId: "9:8",
    endX: 1,
    endY: 1,
  });
  expect(missing.error).toMatch(/9:8/);
  const otherPage: any = { id: "9:0", type: "PAGE" };
  nodes.set("9:7", { id: "9:7", name: "Far", type: "STICKY", parent: otherPage });
  const away = await dispatch("create_connector", undefined, {
    startNodeId: "9:7",
    endX: 1,
    endY: 1,
  });
  expect(away.error).toMatch(/page/);
  expect(created).toEqual([]);
});

test("a connector that fails to attach is removed again", async () => {
  const { base, created } = board();
  const a = base("SHAPE_WITH_TEXT");
  stub("loadFontAsync", async () => {
    throw new Error("label font failed");
  });
  const response = await dispatch("create_connector", undefined, {
    startNodeId: a.id,
    endX: 1,
    endY: 2,
    text: "x",
  });
  expect(response.error).toMatch(/label font failed/);
  expect(created.at(-1).type).toBe("CONNECTOR");
  expect(created.at(-1).removed).toBe(true);
});

test("duplicate_nodes keeps a copy of an off-page node beside its original", async () => {
  const parent: any = { id: "10:1", type: "FRAME", children: [] as any[] };
  parent.insertChild = (index: number, node: any) => {
    node.parent = parent;
    parent.children.splice(index, 0, node);
  };
  const strayPage: any = { id: "10:0", type: "PAGE" };
  const original: any = { id: "10:2", name: "Card", type: "FRAME", parent };
  parent.children.push(original);
  original.clone = () => ({ id: "10:3", name: "Card", type: "FRAME", parent: strayPage });
  nodes.set("10:2", original);
  const response = await dispatch("duplicate_nodes", ["10:2"]);
  expect(response.error).toBeUndefined();
  expect(response.data.duplicates[0]).toMatchObject({ nodeId: "10:3", parentId: "10:1" });
  expect(parent.children.map((c: any) => c.id)).toEqual(["10:2", "10:3"]);
});

/** A frame whose clones Figma parents under the current page, as its docs say. */
const duplicable = (id: string, parent: any, landing: any, made: any[]) => {
  const node: any = { id, name: id, type: "FRAME", parent, x: 30, y: 40, children: [] };
  parent.children.push(node);
  node.clone = () => {
    const copy: any = {
      id: `${id}-copy`,
      name: id,
      type: "FRAME",
      parent: landing,
      x: node.x,
      y: node.y,
      removed: false,
      remove() {
        copy.removed = true;
        copy.parent?.children?.splice(copy.parent.children.indexOf(copy), 1);
      },
    };
    landing.children.push(copy);
    made.push(copy);
    return copy;
  };
  nodes.set(id, node);
  return node;
};
const insertable = (id: string, type = "FRAME", parent: any = null): any => {
  const node: any = { id, name: id, type, parent, children: [] as any[] };
  node.insertChild = (index: number, child: any) => {
    child.parent?.children?.splice(child.parent.children.indexOf(child), 1);
    node.children.splice(index, 0, child);
    child.parent = node;
  };
  return node;
};

test("duplicate_nodes refuses a layer inside an instance, nested or direct, before cloning", async () => {
  const landing = insertable("11:0", "PAGE");
  const instance = insertable("11:1", "INSTANCE", landing);
  instance.insertChild = () => {
    throw new Error("Cannot move node. New parent is an instance or is inside of an instance");
  };
  const inner = insertable("I11:1;2", "FRAME", instance);
  const free = insertable("11:3", "FRAME", landing);
  const made: any[] = [];
  duplicable("11:4", free, landing, made);
  duplicable("I11:1;3", instance, landing, made);
  duplicable("I11:1;4", inner, landing, made);
  for (const ids of [
    ["11:4", "I11:1;3"],
    ["11:4", "I11:1;4"],
  ]) {
    const response = await dispatch("duplicate_nodes", ids);
    expect(response.error).toMatch(/inside the instance 11:1/);
    expect(response.error).toMatch(/Duplicate the instance/);
  }
  expect(made).toEqual([]);
});

test("duplicate_nodes removes every copy it made when a later one cannot be placed", async () => {
  const current = insertable("12:0", "PAGE");
  const stray = insertable("12:9", "PAGE");
  const ok = insertable("12:1", "FRAME", stray);
  const locked = insertable("12:2", "FRAME", stray);
  locked.insertChild = () => {
    throw new Error("insertion refused");
  };
  const made: any[] = [];
  duplicable("12:3", ok, current, made);
  duplicable("12:4", locked, current, made);
  const response = await dispatch("duplicate_nodes", ["12:3", "12:4"]);
  expect(response.error).toMatch(/insertion refused/);
  expect(made.map((copy) => copy.removed)).toEqual([true, true]);
  expect([...ok.children, ...current.children].map((c: any) => c.id)).toEqual(["12:3"]);
});

test("duplicate_nodes checks every node before its first clone", async () => {
  const current = insertable("13:0", "PAGE");
  const made: any[] = [];
  duplicable("13:1", current, current, made);
  nodes.set("13:2", { id: "13:2", name: "Plain", type: "FRAME", parent: current });
  const response = await dispatch("duplicate_nodes", ["13:1", "13:2"]);
  expect(response.error).toMatch(/does not support duplication: 13:2/);
  expect(made).toEqual([]);
});

test("an off-page duplicate lands beside its original at the original's position", async () => {
  const current = insertable("14:0", "PAGE");
  const stray = insertable("14:9", "PAGE");
  const parent = insertable("14:1", "FRAME", stray);
  const made: any[] = [];
  const original = duplicable("14:2", parent, current, made);
  const response = await dispatch("duplicate_nodes", ["14:2"]);
  expect(response.error).toBeUndefined();
  expect(response.data.duplicates).toEqual([
    { sourceNodeId: "14:2", nodeId: "14:2-copy", nodeName: "14:2", parentId: "14:1" },
  ]);
  expect([made[0].x, made[0].y]).toEqual([original.x, original.y]);
  expect(current.children).toEqual([]);
});

// Board 10's "Later" states: the main thread tells the panel what the agent read and drew.
const plainNode = (id: string) => ({
  id,
  name: id,
  type: "RECTANGLE",
  visible: true,
  absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 },
  exportAsync: async () => new Uint8Array([1, 2, 3]),
});
const withSelection = async (selection: any[], run: () => Promise<void>) => {
  const previous = api.currentPage;
  api.currentPage = { id: "0:1", type: "PAGE", name: "Page", selection, children: selection };
  try {
    await run();
  } finally {
    api.currentPage = previous;
  }
};
const panelMessage = (type: string) => messages.find((message) => message.type === type);

test("get_selection tells the panel which nodes it sent, before the response", async () => {
  await withSelection([plainNode("20:1"), plainNode("20:2")], async () => {
    const response = await dispatch("get_selection");
    expect(response.error).toBeUndefined();
    const sent = panelMessage("selection-sent");
    expect(sent).toMatchObject({ requestId: response.requestId, nodeIds: ["20:1", "20:2"] });
    expect(messages.indexOf(sent)).toBeLessThan(messages.indexOf(response));
  });
});

test("an empty selection sends nothing to the panel", async () => {
  await withSelection([], async () => {
    await dispatch("get_selection");
    expect(panelMessage("selection-sent")).toBeUndefined();
  });
});

test("get_design_context on the selection counts as sent; on a node id it doesn't", async () => {
  await withSelection([plainNode("21:1")], async () => {
    await dispatch("get_design_context");
    expect(panelMessage("selection-sent")?.nodeIds).toEqual(["21:1"]);
    nodes.set("21:9", plainNode("21:9"));
    await dispatch("get_design_context", ["21:9"]);
    expect(panelMessage("selection-sent")).toBeUndefined();
  });
});

test("get_screenshot of the selection counts as sent; with node ids it doesn't", async () => {
  await withSelection([plainNode("22:1")], async () => {
    stub("base64Encode", () => "AQID");
    const response = await dispatch("get_screenshot");
    expect(response.error).toBeUndefined();
    expect(panelMessage("selection-sent")?.nodeIds).toEqual(["22:1"]);
    nodes.set("22:9", plainNode("22:9"));
    await dispatch("get_screenshot", ["22:9"]);
    expect(panelMessage("selection-sent")).toBeUndefined();
  });
});

test("plugin status carries the selection's ids", async () => {
  await withSelection([plainNode("23:1")], async () => {
    messages.length = 0;
    await api.ui.onmessage({ type: "request-ui-state" });
    expect(panelMessage("plugin-status")?.payload.selectionIds).toEqual(["23:1"]);
  });
});

test("show-nodes zooms to the nodes that still exist, without selecting", async () => {
  await withSelection([], async () => {
    const zoomed: any[] = [];
    stub("viewport", { scrollAndZoomIntoView: (list: any[]) => zoomed.push(list) });
    const node = { ...plainNode("24:1"), parent: api.currentPage };
    nodes.set("24:1", node);
    nodes.set("24:2", null);
    await api.ui.onmessage({ type: "show-nodes", nodeIds: ["24:1", "24:2"], select: false });
    expect(zoomed).toEqual([[node]]);
    expect(api.currentPage.selection).toEqual([]);
  });
});

test("show-nodes with select selects them too", async () => {
  await withSelection([], async () => {
    stub("viewport", { scrollAndZoomIntoView: () => {} });
    const node = { ...plainNode("25:1"), parent: api.currentPage };
    nodes.set("25:1", node);
    await api.ui.onmessage({ type: "show-nodes", nodeIds: ["25:1"], select: true });
    expect(api.currentPage.selection).toEqual([node]);
  });
});

test("show-nodes switches to the nodes' page first", async () => {
  await withSelection([], async () => {
    stub("viewport", { scrollAndZoomIntoView: () => {} });
    const other: any = { id: "26:0", type: "PAGE", name: "Other", selection: [] };
    const node = { ...plainNode("26:1"), parent: other };
    nodes.set("26:1", node);
    stub("setCurrentPageAsync", async (target: any) => {
      api.currentPage = target;
    });
    await api.ui.onmessage({ type: "show-nodes", nodeIds: ["26:1"], select: true });
    expect(api.currentPage).toBe(other);
    expect(other.selection).toEqual([node]);
  });
});

test("show-nodes says so when every node is gone", async () => {
  const notes: string[] = [];
  stub("notify", (text: string) => notes.push(text));
  nodes.set("27:1", null);
  await api.ui.onmessage({ type: "show-nodes", nodeIds: ["27:1"], select: false });
  expect(notes).toEqual(["Those layers are gone."]);
});

test("an editing request is bracketed by undo commits and a read is not", async () => {
  commits.length = 0;
  await dispatch("create_frame", undefined, {});
  expect(commits).toEqual(["commit", "commit"]);
  commits.length = 0;
  await dispatch("get_node", ["2:0"]);
  expect(commits).toEqual([]);
});

// Fitted screenshots: opt-in through `fit`, so every other caller keeps today's exports.
const pngBytes = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};
const exportingFrame = (id: string, width: number, height: number, scales: number[]) => ({
  ...plainNode(id),
  type: "FRAME",
  width,
  height,
  absoluteBoundingBox: { x: 0, y: 0, width, height },
  absoluteRenderBounds: { x: 0, y: 0, width, height },
  exportAsync: async (settings: any) => {
    const scale = settings.constraint.value;
    scales.push(scale);
    return pngBytes(Math.round(width * scale), Math.round(height * scale));
  },
});

test("get_screenshot without fit exports at the requested scale and adds no fields", async () => {
  const scales: number[] = [];
  nodes.set("30:1", exportingFrame("30:1", 1440, 900, scales));
  stub("base64Encode", () => "AQID");
  const response = await dispatch("get_screenshot", ["30:1"], { scale: 2 });
  expect(response.error).toBeUndefined();
  expect(scales).toEqual([2]);
  expect(response.data.exports[0]).toEqual({
    nodeId: "30:1",
    nodeName: "30:1",
    format: "PNG",
    base64: "AQID",
    width: 1440,
    height: 900,
  });
});

test("fit single on a large frame lowers the scale", async () => {
  const scales: number[] = [];
  nodes.set("30:2", exportingFrame("30:2", 1440, 900, scales));
  stub("base64Encode", () => "AQID");
  const response = await dispatch("get_screenshot", ["30:2"], { scale: 2, fit: "single" });
  expect(response.error).toBeUndefined();
  expect(scales).toHaveLength(1);
  expect(scales[0]).toBeCloseTo(2000 / 1440, 10);
  const [shot] = response.data.exports;
  expect(shot.scaleUsed).toBeCloseTo(2000 / 1440, 10);
  expect(shot.width).toBe(2000);
  expect(shot.height).toBe(1250);
  expect(shot.tiles).toBeUndefined();
});

test("fit tiles on a 1440x9000 frame returns one export with a tile plan", async () => {
  const scales: number[] = [];
  nodes.set("30:3", exportingFrame("30:3", 1440, 9000, scales));
  stub("base64Encode", () => "AQID");
  const response = await dispatch("get_screenshot", ["30:3"], { scale: 2, fit: "tiles" });
  expect(response.error).toBeUndefined();
  expect(scales).toHaveLength(1);
  const [shot] = response.data.exports;
  expect(shot.base64).toBe("AQID");
  expect(scales).toEqual([1]);
  expect(shot.scaleUsed).toBe(1);
  expect(shot.width).toBe(1440);
  expect(shot.height).toBe(9000);
  expect(shot.tiles).toHaveLength(5);
  expect(shot.tiles[0]).toEqual({ x: 0, y: 0, width: 1440, height: 2000 });
  expect(shot.tiles[4]).toEqual({ x: 0, y: 8000, width: 1440, height: 1000 });
});

test("fit tiles refuses when the exports of several nodes together are too large", async () => {
  const big = (id: string) => ({
    ...exportingFrame(id, 1440, 9000, []),
    exportAsync: async () => {
      const bytes = new Uint8Array(40_000_000);
      bytes.set(pngBytes(1440, 9000).subarray(0, 33));
      return bytes;
    },
  });
  nodes.set("30:5", big("30:5"));
  nodes.set("30:6", big("30:6"));
  stub("base64Encode", () => "AQID");
  const response = await dispatch("get_screenshot", ["30:5", "30:6"], { scale: 2, fit: "tiles" });
  expect(response.error).toBe(
    "These 2 frames export to 80 MB together, too large to send at once. Screenshot them in separate calls."
  );
});

test("fit is ignored for SVG", async () => {
  const settingsSeen: any[] = [];
  nodes.set("30:4", {
    ...exportingFrame("30:4", 1440, 9000, []),
    exportAsync: async (settings: any) => {
      settingsSeen.push(settings);
      return new Uint8Array([1, 2, 3]);
    },
  });
  stub("base64Encode", () => "AQID");
  const response = await dispatch("get_screenshot", ["30:4"], { format: "SVG", fit: "tiles" });
  expect(settingsSeen).toEqual([{ format: "SVG" }]);
  expect(Object.keys(response.data.exports[0]).sort()).toEqual(
    ["base64", "format", "height", "nodeId", "nodeName", "width"].sort()
  );
});

test("check_layout never pauses for progress, so a throttled tab cannot slow it", async () => {
  const kids = Array.from({ length: 300 }, (_, i) => ({
    id: `1:${i + 2}`,
    name: `n${i}`,
    type: "RECTANGLE",
    visible: true,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
  }));
  nodes.set("1:1", {
    id: "1:1",
    name: "root",
    type: "FRAME",
    visible: true,
    layoutMode: "NONE",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    children: kids,
    loadAsync: async () => {},
  });
  stub("listAvailableFontsAsync", async () => []);
  // A clock that jumps 300 ms per read makes a progress reporter want a pause at every node.
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  let timers = 0;
  let clock = 0;
  Date.now = () => (clock += 300);
  (globalThis as any).setTimeout = (...args: any[]) => {
    timers++;
    return (realSetTimeout as any)(...args);
  };
  try {
    const response = await dispatch("check_layout", ["1:1"]);
    expect(response.error).toBeUndefined();
    expect(response.data).toBeDefined();
    expect(timers).toBe(0);
    expect(messages.some((message) => message.type === "read-progress")).toBe(false);
  } finally {
    Date.now = realNow;
    globalThis.setTimeout = realSetTimeout;
  }
});

/** A current page whose snapshot reads are counted: a snapshot loads it and reads `children`. */
const countPageWalks = () => {
  const walks = { loads: 0, reads: 0 };
  api.currentPage = {
    id: "9:0",
    selection: [],
    async loadAsync() {
      walks.loads += 1;
    },
    get children() {
      walks.reads += 1;
      return [];
    },
  };
  return walks;
};

test("a quick editing call takes no snapshot and gets no change record", async () => {
  const walks = countPageWalks();
  box("4:1");
  const response = await dispatch("set_node_properties", ["4:1"], { visible: false });
  expect(response.error).toBeUndefined();
  expect(response.data.changes).toBeUndefined();
  expect(walks).toEqual({ loads: 0, reads: 0 });
  api.currentPage = { selection: [] };
});

test("a tracked job gets a change record from two snapshots", async () => {
  const walks = countPageWalks();
  const response = await dispatch("run_script", undefined, { code: "return 1;" });
  expect(response.error).toBeUndefined();
  expect(response.data.changes.counts).toEqual({ created: 0, changed: null, removed: 0 });
  expect(walks.reads).toBe(2);
  api.currentPage = { selection: [] };
});

test("in Dev Mode a refused script never walks the page for its change record", async () => {
  let walks = 0;
  const previous = api.currentPage;
  api.currentPage = {
    id: "1:0",
    selection: [],
    async loadAsync() {
      walks += 1;
    },
    get children() {
      walks += 1;
      return [];
    },
  };
  api.editorType = "dev";
  try {
    const response = await dispatch("run_script", undefined, { code: "return 1;" });
    expect(response.error).toContain("Dev Mode is read-only");
    expect(walks).toBe(0);
  } finally {
    api.currentPage = previous;
  }
});

test("a released job's late end skips its undo commit, stops following pages at release, and reports unreliable changes", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const releases: Array<() => void> = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === 10_000) {
      releases.push(handler);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return (realSetTimeout as any)(handler, ms, ...rest);
  }) as typeof setTimeout);
  const listeners = new Set<unknown>();
  const { on, off, currentPage } = api;
  api.on = (type: string, cb: unknown) => {
    if (type === "currentpagechange") listeners.add(cb);
  };
  api.off = (_type: string, cb: unknown) => listeners.delete(cb);
  api.currentPage = { id: "1:0", selection: [], async loadAsync() {}, children: [] };
  const g = globalThis as { __relA?: () => void };
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise((r) => realSetTimeout(r, 1));
  };
  const send = (type: string, requestId: string, params: Record<string, unknown>) =>
    api.ui.onmessage({ type: "server-request", payload: { type, requestId, params } });
  try {
    messages.length = 0;
    const a = send("run_script", "rel-a", {
      code: "await new Promise((r) => { globalThis.__relA = r; }); return figma.currentPage.id;",
    });
    await until(() => typeof g.__relA === "function");
    expect(listeners.size).toBe(1);
    await send("cancel_job", "rel-cancel", { jobId: "rel-a" });
    expect(releases).toHaveLength(1);
    const b = send("run_script", "rel-b", { code: "return 2;" });
    releases[0]();
    // Released: its page listener is gone before the next job starts.
    expect(listeners.size).toBe(0);
    await b;
    const commitsBefore = commits.length;
    g.__relA!();
    await a;
    expect(commits.length).toBe(commitsBefore);
    const answer = messages.find((m) => m.requestId === "rel-a" && m.type === "run_script");
    expect(answer.error).toContain("Cancelled by request");
    expect(answer.error).not.toContain("Changes:");
    expect(answer.changes).toEqual({
      unreliable: true,
      note: "This job was released from the queue while still running; its changes can't be told apart from the next job's.",
    });
    const second = messages.find((m) => m.requestId === "rel-b" && m.type === "run_script");
    expect(second.data.value).toBe(2);
    expect(second.data.changes.unreliable).toBeUndefined();
    expect(listeners.size).toBe(0);
  } finally {
    spy.mockRestore();
    delete g.__relA;
    Object.assign(api, { on, off, currentPage });
  }
});

test("a job runs without page following when Figma refuses the listener, and says so", async () => {
  const { on, currentPage } = api;
  api.on = (type: string) => {
    if (type === "currentpagechange") throw new Error("not supported");
  };
  api.currentPage = { id: "1:0", selection: [], async loadAsync() {}, children: [] };
  try {
    const response = await dispatch("run_script", undefined, { code: "return 3;" });
    expect(response.error).toBeUndefined();
    expect(response.data.value).toBe(3);
    expect(response.data.changes.note).toContain("Page switches made outside the script");
    // The tracker is let go: a later job tracks normally.
    api.on = on;
    const next = await dispatch("run_script", undefined, { code: "return 4;" });
    expect(next.data.changes.note).toBeUndefined();
  } finally {
    Object.assign(api, { on, currentPage });
  }
});

const helperData = (): { restore: () => void } => {
  const data = new Map<string, string>();
  const previous = api.root;
  api.root = {
    ...previous,
    getPluginData: (key: string) => data.get(key) ?? "",
    setPluginData: (key: string, value: string) => {
      if (value === "") data.delete(key);
      else data.set(key, value);
    },
    getPluginDataKeys: () => [...data.keys()],
  };
  return {
    restore: () => {
      api.root = previous;
    },
  };
};

test("script_helpers saves, lists and deletes; run_script use sees the exports", async () => {
  const store = helperData();
  try {
    const saved = await dispatch("script_helpers", undefined, {
      action: "save",
      name: "math",
      code: "return { triple: (n) => n * 3 };",
    });
    expect(saved.error).toBeUndefined();
    const listed = await dispatch("script_helpers", undefined, { action: "list" });
    expect(listed.data.helpers.map((h: { name: string }) => h.name)).toEqual(["math"]);
    const ran = await dispatch("run_script", undefined, {
      code: "return triple(4);",
      use: ["math"],
    });
    expect(ran.error).toBeUndefined();
    expect(ran.data.value).toBe(12);
    const missing = await dispatch("run_script", undefined, { code: "return 1;", use: ["nope"] });
    expect(missing.error).toContain('No helper named "nope"');
    const deleted = await dispatch("script_helpers", undefined, { action: "delete", name: "math" });
    expect(deleted.data).toEqual({ deleted: true });
  } finally {
    store.restore();
  }
});

test("in Dev Mode script_helpers may list but not save or delete", async () => {
  const store = helperData();
  api.editorType = "dev";
  try {
    const listed = await dispatch("script_helpers", undefined, { action: "list" });
    expect(listed.error).toBeUndefined();
    expect(listed.data.helpers).toEqual([]);
    const saved = await dispatch("script_helpers", undefined, {
      action: "save",
      name: "x",
      code: "return {};",
    });
    expect(saved.error).toContain("Dev Mode is read-only");
    const deleted = await dispatch("script_helpers", undefined, { action: "delete", name: "x" });
    expect(deleted.error).toContain("Dev Mode is read-only");
  } finally {
    store.restore();
  }
});

test("script_helpers list answers while a script holds the queue and takes no undo step", async () => {
  const store = helperData();
  let release!: () => void;
  const g = globalThis as { __holdHelpers?: Promise<void> };
  g.__holdHelpers = new Promise<void>((r) => (release = r));
  try {
    const long = api.ui.onmessage({
      type: "server-request",
      payload: {
        type: "run_script",
        requestId: "hold-1",
        params: { code: "await globalThis.__holdHelpers; return 1;" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const before = commits.length;
    const listed = await dispatch("script_helpers", undefined, { action: "list" });
    expect(listed.error).toBeUndefined();
    expect(commits.length).toBe(before);
    release();
    await long;
    expect(messages.find((m) => m.requestId === "hold-1")?.data?.value).toBe(1);
  } finally {
    release();
    delete g.__holdHelpers;
    store.restore();
  }
});

const dispatchAs = async (
  type: string,
  params: Record<string, unknown>,
  agent?: string
): Promise<any> => {
  messages.length = 0;
  const requestId = `${type}-${Math.random()}`;
  await api.ui.onmessage({
    type: "server-request",
    payload: { type, requestId, params, ...(agent ? { agent } : {}) },
  });
  return messages.find((message) => message.requestId === requestId && message.type === type);
};

test("file_notes appends with the agent label, reads, replaces and updates the status", async () => {
  const store = helperData();
  try {
    const first = await dispatchAs(
      "file_notes",
      { action: "append", text: "Built header" },
      "claude-code"
    );
    expect(first.error).toBeUndefined();
    expect(first.data.entries[0]).toMatchObject({ agent: "claude-code", text: "Built header" });
    expect(Number.isNaN(Date.parse(first.data.entries[0].at))).toBe(false);
    // The status the panel forwards to the relay now says the file has notes.
    expect(messages.filter((m) => m.type === "plugin-status").at(-1).payload.hasNotes).toBe(true);
    const second = await dispatchAs("file_notes", { action: "append", text: "Footer left" });
    expect(second.data.entries[1].agent).toBe("unknown agent");
    const read = await dispatchAs("file_notes", { action: "read" });
    expect(read.data.entries).toHaveLength(2);
    expect(read.data.limit).toBe(20000);
    await dispatchAs("file_notes", { action: "replace", text: "" });
    expect(messages.filter((m) => m.type === "plugin-status").at(-1).payload.hasNotes).toBe(false);
    const bad = await dispatchAs("file_notes", { action: "nope" });
    expect(bad.error).toContain("read, append or replace");
  } finally {
    store.restore();
  }
});

test("in Dev Mode file_notes may read but not append or replace", async () => {
  const store = helperData();
  api.editorType = "dev";
  try {
    const read = await dispatchAs("file_notes", { action: "read" });
    expect(read.error).toBeUndefined();
    expect(read.data.entries).toEqual([]);
    const appended = await dispatchAs("file_notes", { action: "append", text: "x" });
    expect(appended.error).toContain("Dev Mode is read-only");
    const replaced = await dispatchAs("file_notes", { action: "replace", text: "x" });
    expect(replaced.error).toContain("Dev Mode is read-only");
  } finally {
    store.restore();
  }
});

test("file_notes read answers while a script holds the queue and takes no undo step", async () => {
  const store = helperData();
  let release!: () => void;
  const g = globalThis as { __holdNotes?: Promise<void> };
  g.__holdNotes = new Promise<void>((r) => (release = r));
  try {
    const long = api.ui.onmessage({
      type: "server-request",
      payload: {
        type: "run_script",
        requestId: "hold-notes",
        params: { code: "await globalThis.__holdNotes; return 1;" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const before = commits.length;
    const read = await dispatchAs("file_notes", { action: "read" });
    expect(read.error).toBeUndefined();
    expect(commits.length).toBe(before);
    release();
    await long;
  } finally {
    release();
    delete g.__holdNotes;
    store.restore();
  }
});

test("create_image with imageHash and targetNodeId fills the target and answers about it", async () => {
  const target: any = { id: "7:1", type: "RECTANGLE", name: "Hero", fills: [{ type: "SOLID" }] };
  nodes.set("7:1", target);
  stub("getImageByHash", (hash: string) => (hash === "abc" ? { hash } : null));
  stub("mixed", Symbol("mixed"));
  const response = await dispatch("create_image", undefined, {
    imageHash: "abc",
    targetNodeId: "7:1",
    scaleMode: "FIT",
  });
  expect(response.error).toBeUndefined();
  expect(response.data).toEqual({
    nodeId: "7:1",
    nodeType: "RECTANGLE",
    nodeName: "Hero",
    imageHash: "abc",
  });
  expect(target.fills).toEqual([
    { type: "SOLID" },
    { type: "IMAGE", imageHash: "abc", scaleMode: "FIT" },
  ]);
  // replaceFills: true swaps them out.
  const replaced = await dispatch("create_image", undefined, {
    imageHash: "abc",
    targetNodeId: "7:1",
    replaceFills: true,
  });
  expect(replaced.error).toBeUndefined();
  expect(target.fills).toEqual([{ type: "IMAGE", imageHash: "abc", scaleMode: "FILL" }]);
});

test("create_image with a bad parent creates no rectangle", async () => {
  nodes.set("9:9", null);
  let rectangles = 0;
  stub("getImageByHash", (hash: string) => ({
    hash,
    getSizeAsync: async () => ({ width: 10, height: 10 }),
  }));
  stub("createRectangle", () => {
    rectangles += 1;
    return { id: "5:1", type: "RECTANGLE", resize() {}, fills: [] };
  });
  const response = await dispatch("create_image", undefined, { imageHash: "abc", parentId: "9:9" });
  expect(response.error).toMatch(/9:9/);
  expect(rectangles).toBe(0);
});

test("create_image with an unknown hash asks for the bytes", async () => {
  nodes.set("7:1", { id: "7:1", type: "RECTANGLE", name: "Hero", fills: [] });
  stub("getImageByHash", () => null);
  stub("mixed", Symbol("mixed"));
  const response = await dispatch("create_image", undefined, {
    imageHash: "gone",
    targetNodeId: "7:1",
  });
  expect(response.error).toContain("image-missing");
});

test("cancel_job while a helper is running ends the run cancelled, and the script never starts", async () => {
  const store = helperData();
  const g = globalThis as { __helperGate?: () => void; __scriptStarted?: boolean };
  g.__scriptStarted = false;
  try {
    await dispatch("script_helpers", undefined, {
      action: "save",
      name: "slow",
      code: "await new Promise((r) => { globalThis.__helperGate = r; }); await figma.getNodeByIdAsync('1:1'); return {};",
    });
    messages.length = 0;
    const run = api.ui.onmessage({
      type: "server-request",
      payload: {
        type: "run_script",
        requestId: "helper-cancel",
        params: { code: "globalThis.__scriptStarted = true; return 1;", use: ["slow"] },
      },
    });
    while (typeof g.__helperGate !== "function") await new Promise((r) => setTimeout(r, 1));
    const cancel = api.ui.onmessage({
      type: "server-request",
      payload: { type: "cancel_job", requestId: "cancel-1", params: { jobId: "helper-cancel" } },
    });
    g.__helperGate();
    await run;
    await cancel;
    const answer = messages.find((m) => m.requestId === "helper-cancel" && m.type === "run_script");
    expect(answer.error).toContain("Cancelled by request");
    expect(g.__scriptStarted).toBe(false);
  } finally {
    delete g.__helperGate;
    delete g.__scriptStarted;
    store.restore();
  }
});

/** A current page too large for one reply: 400 frames of 20 rectangles. */
/** `id` must be new per test: the plugin keeps watching a page id once it handed out a cursor. */
const bigCurrentPage = (id = "0:9") => {
  const handlers = new Set<() => void>();
  const rect = (id: string) => ({ id, name: `Rectangle ${id}`, type: "RECTANGLE", visible: true });
  const page: any = {
    id,
    name: "Big",
    type: "PAGE",
    selection: [],
    parent: null,
    on: (_type: string, handler: () => void) => handlers.add(handler),
    off: (_type: string, handler: () => void) => handlers.delete(handler),
    async loadAsync() {},
  };
  page.children = Array.from({ length: 400 }, (_, f) => ({
    ...rect(`1:${f}`),
    type: "FRAME",
    parent: page,
    children: Array.from({ length: 20 }, (_, r) => rect(`2:${f}:${r}`)),
  }));
  return { page, handlers };
};

/** What a relay that pages sets on get_document and get_design_context (R11). */
const PAGEABLE = { pageable: true };

test("an older leader drops pageable and cursor: a big get_document comes back whole, no cursor", async () => {
  const previous = api.currentPage;
  const { page, handlers } = bigCurrentPage("0:5");
  api.currentPage = page;
  nodes.set("0:5", page);
  try {
    // An older leader's schema has neither key, so the plugin gets no params at all.
    const response = await dispatch("get_document");
    expect(response.error).toBeUndefined();
    expect(response.data.paged).toBeUndefined();
    expect(response.data.cursor).toBeUndefined();
    expect(response.data).toMatchObject({ id: "0:5", type: "PAGE" });
    expect(response.data.children).toHaveLength(400);
    expect(response.data.children[399].children).toHaveLength(20);
    // No cursor was handed out, so the page is not watched.
    expect(handlers.size).toBe(0);
  } finally {
    api.currentPage = previous;
  }
});

test("without pageable a big get_design_context comes back whole, as before paged reads", async () => {
  const previous = api.currentPage;
  const { page } = bigCurrentPage("0:4");
  api.currentPage = page;
  nodes.set("0:4", page);
  try {
    const response = await dispatch("get_design_context", ["0:4"], { depth: 3 });
    expect(response.error).toBeUndefined();
    expect(response.data.paged).toBeUndefined();
    expect(response.data.context).toHaveLength(1);
    expect(response.data.context[0]).toMatchObject({ id: "0:4", type: "PAGE" });
    expect(response.data.context[0].children).toHaveLength(400);
  } finally {
    api.currentPage = previous;
  }
});

test("a cursor without pageable is still honoured, never read again from the start", async () => {
  const previous = api.currentPage;
  const { page } = bigCurrentPage("0:3");
  api.currentPage = page;
  nodes.set("0:3", page);
  try {
    const first = await dispatch("get_document", undefined, PAGEABLE);
    expect(typeof first.data.cursor).toBe("string");
    const second = await dispatch("get_document", undefined, { cursor: first.data.cursor });
    expect(second.error).toBeUndefined();
    expect(second.data.paged).toBe(true);
    // The next part, not the first again.
    expect(second.data.nodes[0].parentId).toBe("0:3");
    expect(second.data.nodes[0].index).toBeGreaterThan(0);
  } finally {
    api.currentPage = previous;
  }
});

test("notes and helpers write only root plugin data, so a paged read's cursor survives them", async () => {
  const previous = api.currentPage;
  const { page } = bigCurrentPage("0:12");
  api.currentPage = page;
  nodes.set("0:12", page);
  const store = helperData();
  try {
    let part = await dispatch("get_document", undefined, PAGEABLE);
    const edits: Array<[string, Record<string, unknown>]> = [
      ["file_notes", { action: "append", text: "Built the header" }],
      ["file_notes", { action: "replace", text: "Header done" }],
      ["script_helpers", { action: "save", name: "math", code: "return { one: () => 1 };" }],
      ["script_helpers", { action: "delete", name: "math" }],
    ];
    for (const [type, params] of edits) {
      const done = await dispatch(type, undefined, params);
      expect(done.error).toBeUndefined();
      const next = await dispatch("get_document", undefined, {
        ...PAGEABLE,
        cursor: part.data.cursor,
      });
      expect(next.error).toBeUndefined();
      expect(typeof next.data.cursor).toBe("string");
      part = next;
    }
  } finally {
    store.restore();
    api.currentPage = previous;
  }
});

test("a cursor requested while an editing request is pending: none is handed out until it ends", async () => {
  const previous = api.currentPage;
  const { page } = bigCurrentPage("0:2");
  api.currentPage = page;
  nodes.set("0:2", page);
  let release!: () => void;
  const g = globalThis as { __holdRead?: Promise<void> };
  g.__holdRead = new Promise<void>((r) => (release = r));
  try {
    const before = await dispatch("get_document", undefined, PAGEABLE);
    expect(typeof before.data.cursor).toBe("string");
    // A script starts editing and is still running while the agent reads.
    const long = api.ui.onmessage({
      type: "server-request",
      payload: {
        type: "run_script",
        requestId: "hold-read",
        params: { code: "await globalThis.__holdRead; return 1;" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    // A cursor handed out before the edit started no longer continues.
    const old = await dispatch("get_document", undefined, {
      ...PAGEABLE,
      cursor: before.data.cursor,
    });
    expect(old.error).toContain("the document changed since this cursor");
    // A fresh read while it runs answers with what it read, no cursor, and says why.
    const during = await dispatch("get_document", undefined, PAGEABLE);
    expect(during.error).toBeUndefined();
    expect(during.data.paged).toBe(true);
    expect(during.data.cursor).toBeUndefined();
    expect(during.data.editRunning).toBe(true);
    expect(during.data.note).toMatch(/edit was running/);
    release();
    await long;
    const after = await dispatch("get_document", undefined, PAGEABLE);
    expect(typeof after.data.cursor).toBe("string");
    expect(after.data.editRunning).toBeUndefined();
  } finally {
    release();
    delete g.__holdRead;
    api.currentPage = previous;
  }
});

test("get_document over the budget answers in parts, and an editing request makes the cursor stale", async () => {
  const previous = api.currentPage;
  const { page, handlers } = bigCurrentPage();
  api.currentPage = page;
  nodes.set("0:9", page);
  try {
    const first = await dispatch("get_document", undefined, PAGEABLE);
    expect(first.error).toBeUndefined();
    expect(first.data).toMatchObject({ paged: true, rootId: "0:9" });
    expect(typeof first.data.cursor).toBe("string");
    expect(handlers.size).toBe(1);
    // Nothing changed: the cursor continues.
    const second = await dispatch("get_document", undefined, {
      ...PAGEABLE,
      cursor: first.data.cursor,
    });
    expect(second.error).toBeUndefined();
    expect(second.data.nodes[0].parentId).toBe("0:9");
    // An editing request finishes (here it fails): every cursor handed out before it is stale.
    const edit = await dispatch("set_node_visibility", undefined, {
      nodeId: "9:99",
      visible: false,
    });
    expect(edit).toBeDefined();
    const stale = await dispatch("get_document", undefined, {
      ...PAGEABLE,
      cursor: second.data.cursor,
    });
    expect(stale.error).toBe(
      "Cursor refused: the document changed since this cursor; read again from the start."
    );
    // A malformed cursor says what to do.
    const bad = await dispatch("get_document", undefined, { ...PAGEABLE, cursor: "nope" });
    expect(bad.error).toMatch(/^Cursor refused: .*omit it to read from the start/);
  } finally {
    api.currentPage = previous;
  }
});

test("get_document under the budget is unchanged: the page itself, no cursor", async () => {
  const previous = api.currentPage;
  const page: any = {
    id: "0:8",
    name: "Small",
    type: "PAGE",
    selection: [],
    parent: null,
    on() {},
    off() {},
    children: [{ id: "1:1", name: "Box", type: "RECTANGLE", visible: true }],
  };
  api.currentPage = page;
  try {
    const response = await dispatch("get_document", undefined, PAGEABLE);
    expect(response.data).toMatchObject({ id: "0:8", type: "PAGE", children: [{ id: "1:1" }] });
    expect(response.data.paged).toBeUndefined();
  } finally {
    api.currentPage = previous;
  }
});

test("a decimal or negative depth is floored, so its cursor still continues", async () => {
  const previous = api.currentPage;
  const { page } = bigCurrentPage("0:13");
  api.currentPage = page;
  nodes.set("0:13", page);
  try {
    const first = await dispatch("get_design_context", ["0:13"], { ...PAGEABLE, depth: 2.5 });
    expect(first.error).toBeUndefined();
    expect(typeof first.data.cursor).toBe("string");
    const second = await dispatch("get_design_context", undefined, {
      ...PAGEABLE,
      cursor: first.data.cursor,
    });
    expect(second.error).toBeUndefined();
    expect(second.data.nodes.length).toBeGreaterThan(0);
    // A negative depth reads as 0: the root alone, which fits.
    const shallow = await dispatch("get_design_context", ["0:13"], { ...PAGEABLE, depth: -3 });
    expect(shallow.error).toBeUndefined();
    expect(shallow.data.context[0]).toMatchObject({ id: "0:13" });
    expect(shallow.data.context[0].children ?? []).toHaveLength(0);
  } finally {
    api.currentPage = previous;
  }
});

test("get_design_context over the budget pages the described root with its depth", async () => {
  const previous = api.currentPage;
  const { page } = bigCurrentPage();
  api.currentPage = page;
  nodes.set("0:9", page);
  try {
    const first = await dispatch("get_design_context", ["0:9"], { ...PAGEABLE, depth: 3 });
    expect(first.error).toBeUndefined();
    expect(first.data).toMatchObject({ paged: true, rootId: "0:9", rootCount: 1 });
    expect(first.data.context).toBeUndefined();
    const second = await dispatch("get_design_context", undefined, {
      ...PAGEABLE,
      cursor: first.data.cursor,
    });
    expect(second.error).toBeUndefined();
    expect(second.data.nodes.length).toBeGreaterThan(0);
    const wrongTool = await dispatch("get_document", undefined, {
      ...PAGEABLE,
      cursor: first.data.cursor,
    });
    expect(wrongTool.error).toContain("get_design_context");
  } finally {
    api.currentPage = previous;
  }
});

test("a nodechange on the cursor's page refuses the cursor", async () => {
  const previous = api.currentPage;
  const { page, handlers } = bigCurrentPage("0:6");
  api.currentPage = page;
  nodes.set("0:6", page);
  try {
    const first = await dispatch("get_document", undefined, PAGEABLE);
    expect(handlers.size).toBe(1);
    // Someone edits a layer on that page in Figma.
    for (const handler of handlers) handler();
    const stale = await dispatch("get_document", undefined, {
      ...PAGEABLE,
      cursor: first.data.cursor,
    });
    expect(stale.error).toBe(
      "Cursor refused: the document changed since this cursor; read again from the start."
    );
  } finally {
    api.currentPage = previous;
  }
});

test("a multi-selection over the shared budget, whose first root fits, sends that root whole", async () => {
  const previous = api.currentPage;
  const rect = (id: string) => ({ id, name: `Rectangle ${id}`, type: "RECTANGLE", visible: true });
  const frameOf = (id: string) => ({
    id,
    name: `Frame ${id}`,
    type: "FRAME",
    visible: true,
    children: Array.from({ length: 1000 }, (_, i) => rect(`${id}:${i}`)),
  });
  const selection = [frameOf("1:1"), frameOf("1:2")];
  const page: any = {
    id: "0:7",
    name: "Two frames",
    type: "PAGE",
    selection,
    children: selection,
    on() {},
    off() {},
  };
  for (const frame of selection) (frame as any).parent = page;
  api.currentPage = page;
  try {
    const response = await dispatch("get_design_context", undefined, { ...PAGEABLE, depth: 3 });
    expect(response.error).toBeUndefined();
    expect(response.data).toMatchObject({ paged: true, rootId: "1:1", rootCount: 2 });
    expect(response.data.cursor).toBeUndefined();
    expect(response.data.nodes).toHaveLength(1);
    expect(response.data.nodes[0]).toMatchObject({ parentId: null, index: 0 });
    expect(response.data.nodes[0].split).toBeUndefined();
    expect(response.data.nodes[0].node.children).toHaveLength(1000);
  } finally {
    api.currentPage = previous;
  }
});

/** A page of top-level boxes for find_free_space, with a parent link on every child. */
const freeSpacePage = (id: string, boxes: Array<[string, number, number, number, number]>) => {
  const pageNode: any = { id, type: "PAGE", selection: [], async loadAsync() {} };
  pageNode.children = boxes.map(([childId, x, y, width, height]) => ({
    id: childId,
    type: "FRAME",
    parent: pageNode,
    absoluteBoundingBox: { x, y, width, height },
    absoluteRenderBounds: null,
    children: [
      {
        id: `${childId}:in`,
        type: "TEXT",
        absoluteBoundingBox: { x: 9000, y: 9000, width: 5, height: 5 },
      },
    ],
  }));
  nodes.set(id, pageNode);
  for (const child of pageNode.children) nodes.set(child.id, child);
  return pageNode;
};

test("find_free_space collects top-level boxes and answers in a design file", async () => {
  const previous = api.currentPage;
  api.currentPage = freeSpacePage("7:0", [["7:1", 0, 0, 100, 100]]);
  try {
    const response = await dispatch("find_free_space", undefined, {
      width: 100,
      height: 100,
      gap: 50,
    });
    expect(response.error).toBeUndefined();
    expect(response.data).toMatchObject({ pageId: "7:0", occupiedCount: 1, x: 150, y: 0 });
  } finally {
    api.currentPage = previous;
  }
});

test("find_free_space refuses a nearNodeId on another page", async () => {
  const previous = api.currentPage;
  api.currentPage = freeSpacePage("7:0", [["7:1", 0, 0, 100, 100]]);
  freeSpacePage("8:0", [["8:1", 0, 0, 100, 100]]);
  try {
    const response = await dispatch("find_free_space", undefined, {
      width: 10,
      height: 10,
      nearNodeId: "8:1",
    });
    expect(response.error).toMatch(/another page/);
  } finally {
    api.currentPage = previous;
  }
});

test("find_free_space runs in Dev Mode, which only reads", async () => {
  const commitsBefore = commits.length;
  const previous = api.currentPage;
  api.currentPage = freeSpacePage("7:0", [["7:1", 0, 0, 100, 100]]);
  api.editorType = "dev";
  try {
    const response = await dispatch("find_free_space", undefined, { width: 10, height: 10 });
    expect(response.error).toBeUndefined();
    expect(response.data).toMatchObject({ pageId: "7:0" });
    expect(commits.length).toBe(commitsBefore);
  } finally {
    api.currentPage = previous;
  }
});

test("whoami without limits is unchanged: no limits field", async () => {
  api.currentUser = { id: "u1", name: "Ada", photoUrl: null };
  restore.push("currentUser");
  const answer = await dispatch("whoami");
  expect(answer.error).toBeUndefined();
  expect(answer.data).toEqual({ user: { id: "u1", name: "Ada", photoUrl: null } });
  expect("limits" in answer.data).toBe(false);
});

test("a run_script refused with 'Limited to 1 modes only' teaches whoami the limit", async () => {
  api.currentUser = { id: "u1", name: "Ada", photoUrl: null };
  restore.push("currentUser");
  const failed = await dispatch("run_script", undefined, {
    code: 'throw new Error("Limited to 1 modes only");',
  });
  expect(failed.error).toContain("Limited to 1 modes only");
  expect(failed.error).toContain("remembered; whoami reports it");
  const answer = await dispatch("whoami");
  expect(answer.data.limits).toEqual({
    variableModesPerCollection: 1,
    learnedFrom: "a Figma refusal",
    learnedAt: expect.any(String),
  });
  expect(Number.isNaN(Date.parse(answer.data.limits.learnedAt))).toBe(false);
});

describe("import_html_layers", () => {
  /** Every frame the import created, the wrapper first; each logs the keys assigned to it. */
  let frames: any[];
  const makeFrame = () => {
    const frame: any = {
      id: `30:${frames.length + 1}`,
      name: "",
      type: "FRAME",
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      fills: [],
      children: [] as any[],
      parent: { id: "0:1" },
      assigned: [] as string[],
      resize(w: number, h: number) {
        frame.width = w;
        frame.height = h;
      },
      appendChild(child: any) {
        frame.children.push(child);
        child.parent = frame;
      },
      getSharedPluginData: () => "",
      setSharedPluginData() {},
    };
    frames.push(frame);
    return new Proxy(frame, {
      set(target, key, value) {
        if (typeof key === "string") target.assigned.push(key);
        target[key] = value;
        return true;
      },
    });
  };
  const uploads: number[][] = [];
  beforeEach(() => {
    frames = [];
    uploads.length = 0;
    stub("createFrame", makeFrame);
    stub("base64Decode", (base64: string) => new Uint8Array(Buffer.from(base64, "base64")));
    stub("createImage", (bytes: Uint8Array) => {
      uploads.push([...bytes]);
      return { hash: `hash-${bytes[0]}` };
    });
  });

  const layers = () => ({
    type: "FRAME",
    x: 0,
    y: 0,
    width: 200,
    height: 120,
    relaySerializer: 1,
    relaySkipped: { gradient: 2 },
    relayImages: { i0: Buffer.from([7, 8]).toString("base64") },
    fills: [{ type: "IMAGE", scaleMode: "FILL", imageHash: null, relayImageRef: "i0" }],
    children: [
      {
        type: "FRAME",
        x: 10,
        y: 10,
        width: 20,
        height: 20,
        // A ref missing from the table: Figma's half drops the fill and counts it.
        fills: [{ type: "IMAGE", scaleMode: "FILL", imageHash: null, relayImageRef: "i9" }],
      },
    ],
  });

  test("renders the tree, keeps relay keys off nodes and merges the report", async () => {
    const response = await dispatch("import_html_layers", undefined, {
      layers: layers(),
      name: "Page",
      x: 40,
      y: 50,
      relayReport: {
        skipped: { "image-not-loaded": 1 },
        notes: ["Image not loaded (https://a.example/x.png): offline"],
      },
    });
    expect(response.error).toBeUndefined();
    const [wrapper, root, child] = frames;
    // The result's shape: today's fields (with the job's `changes`) plus skipped and notes.
    expect(response.data).toEqual({
      changes: expect.objectContaining({ created: expect.any(Array) }),
      nodeId: wrapper.id,
      nodeName: "Page",
      parentId: "0:1",
      x: 40,
      y: 50,
      width: 200,
      height: 120,
      layerCount: 2,
      expectedLayerCount: 2,
      skipped: [
        { feature: "gradient", count: 2 },
        { feature: "image-not-loaded", count: 2 },
      ],
      notes: ["Image not loaded (https://a.example/x.png): offline"],
    });
    // The relay's keys never reach a node, and its image went up once, as bytes.
    for (const frame of frames) {
      expect(frame.assigned.filter((key: string) => key.startsWith("relay"))).toEqual([]);
    }
    expect(uploads).toEqual([[7, 8]]);
    expect(root.fills).toEqual([{ type: "IMAGE", scaleMode: "FILL", imageHash: "hash-7" }]);
    expect(child.fills).toEqual([]);
    expect(wrapper.children).toEqual([expect.objectContaining({ id: root.id })]);
  });

  test("a tree nested too deeply is refused before the wrapper is created", async () => {
    let deep: Record<string, unknown> = { type: "FRAME", x: 0, y: 0, width: 1, height: 1 };
    for (let i = 0; i < 501; i++) {
      deep = { type: "FRAME", x: 0, y: 0, width: 1, height: 1, children: [deep] };
    }
    const response = await dispatch("import_html_layers", undefined, { layers: deep });
    expect(response.error).toContain("nested 501 levels deep");
    expect(frames).toEqual([]);
  });
});
