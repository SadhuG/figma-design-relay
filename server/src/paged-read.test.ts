import { beforeEach, expect, test } from "bun:test";
import { WebSocket } from "ws";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { toolInputSchemas, validateRpc } from "./schema.js";
import { composeDesignContext, registerTools } from "./tools.js";
import { pickFields } from "./fields.js";
import { MAX_STITCH_PARTS } from "./paged-stitch.js";
import type { SerializedNode } from "./codegen/tokens.js";

interface Sent {
  type: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  /** The params as the handler passed them, before the hop's validation. */
  given?: Record<string, unknown>;
}
const sent: Sent[] = [];
/** The plugin's answer per request type: data, or a function of the params for a sequence. */
const answers = new Map<string, unknown>();
const handlers = new Map<string, (...args: any[]) => Promise<any>>();

/** Marks a sequenced answer that is a plugin error rather than data. */
const pluginError = (error: string) => ({ __error: error });

/** A node that sends every call through validateRpc, as the follower hop does. */
const node = {
  listConnectedFiles: () => [],
  async sendWithParams(type: string, nodeIds?: string[], params?: Record<string, unknown>) {
    const validation = validateRpc(type, nodeIds, params);
    if (validation.error) return { type, requestId: "r", error: validation.error };
    sent.push({ type, nodeIds, params: validation.params ?? params, given: params });
    const answer = answers.get(type);
    const data = typeof answer === "function" ? answer(params) : answer;
    if (data && typeof data === "object" && "__error" in data) {
      return { type, requestId: "r", error: (data as { __error: string }).__error };
    }
    return { type, requestId: "r", data };
  },
  send(type: string, nodeIds?: string[]) {
    return this.sendWithParams(type, nodeIds, undefined);
  },
};

beforeEach(() => {
  sent.length = 0;
  answers.clear();
  handlers.clear();
  registerTools(
    { tool: (n: string, ...a: any[]) => handlers.set(n, a.at(-1)) } as any,
    node as any,
    0
  );
});

const text = (result: any): string => result.content[0].text;

const card = (id: string, name: string, children?: unknown[]) => ({
  id,
  name,
  type: "FRAME",
  styles: { fills: [] },
  ...(children ? { children } : {}),
});

const part = (cursor?: string) => ({
  paged: true,
  rootId: "0:1",
  nodes: [
    { parentId: null, index: 0, node: { ...card("0:1", "Page root"), children: [] }, split: true },
    { parentId: "0:1", index: 0, node: card("1:1", "First card", [card("2:1", "Inner title")]) },
    { parentId: "0:1", index: 1, node: card("1:2", "Second card") },
  ],
  ...(cursor ? { cursor } : {}),
  note: cursor ? "Part of a read … with this reply's cursor." : "Last part of a paged read.",
});

test("the cursor is on get_document and get_design_context only", () => {
  expect(Object.keys(toolInputSchemas.get_document.shape)).toContain("cursor");
  expect(Object.keys(toolInputSchemas.get_design_context.shape)).toContain("cursor");
  expect(Object.keys(toolInputSchemas.get_metadata.shape)).not.toContain("cursor");
  expect(Object.keys(toolInputSchemas.get_selection.shape)).not.toContain("cursor");
  expect(toolInputSchemas.get_document.safeParse({ cursor: "" }).success).toBe(false);
  expect(toolInputSchemas.get_document.safeParse({ cursor: "x".repeat(5000) }).success).toBe(false);
});

test("get_document sends the cursor, and no params without one", async () => {
  answers.set("get_document", { id: "0:1", name: "Page", type: "PAGE", children: [] });
  await handlers.get("get_document")!({});
  expect(sent[0].given).toBeUndefined();
  await handlers.get("get_document")!({ cursor: "abc=" });
  expect(sent[1].params).toEqual({ cursor: "abc=" });
});

test("a paged get_document passes through whole, and fields with a cursor trims each node", async () => {
  answers.set("get_document", part("next="));
  const plain = await handlers.get("get_document")!({});
  expect(JSON.parse(text(plain))).toEqual(part("next="));

  const trimmed = await handlers.get("get_document")!({ fields: ["name"], cursor: "prev=" });
  const reply = JSON.parse(text(trimmed));
  expect(reply).toMatchObject({ paged: true, rootId: "0:1", cursor: "next=" });
  expect(reply.note).toContain("cursor");
  expect(reply.nodes[0]).toEqual({
    parentId: null,
    index: 0,
    node: { id: "0:1", name: "Page root", children: [] },
    split: true,
  });
  // Each item keeps its id, so the parts still join; deeper nodes follow the filter.
  expect(reply.nodes[1].node).toEqual({
    id: "1:1",
    name: "First card",
    children: [{ name: "Inner title" }],
  });
  expect(trimmed.content).toHaveLength(1);

  const none = await handlers.get("get_document")!({ fields: ["nope"], cursor: "prev=" });
  expect(text({ content: [none.content[1]] })).toMatch(/None of these fields exist here/);
});

test("get_design_context over the budget builds code for the part's roots and ends with More", async () => {
  answers.set("get_design_context", {
    fileName: "F",
    currentPage: { id: "0:1", name: "Page" },
    selectionCount: 0,
    rootCount: 1,
    ...part("next-cursor="),
  });
  answers.set("get_screenshot", { exports: [] });
  const result = await handlers.get("get_design_context")!({ nodeId: "0:1", format: "react" });
  const body = text(result);
  expect(
    body.trimEnd().endsWith("More: call get_design_context again with cursor next-cursor=")
  ).toBe(true);
  // One heading and one code block per item, and nothing from outside the part.
  expect(body.match(/^### /gm)).toHaveLength(3);
  expect(body.match(/^```$/gm)).toHaveLength(6);
  expect(body).toContain("Second card");
  expect(body).not.toContain("Third card");
  expect(body).toMatch(/### Page root \(0:1\)/);
  expect(body).toMatch(/### First card \(1:1\) — child 0 of 0:1/);
  expect(body).toMatch(/split/);
  expect(body).not.toContain("[truncated");
});

test("a later part sends the cursor, takes no screenshot and ends without More on the last part", async () => {
  answers.set("get_design_context", {
    fileName: "F",
    currentPage: { id: "0:1", name: "Page" },
    selectionCount: 0,
    rootCount: 1,
    paged: true,
    rootId: "0:1",
    nodes: [{ parentId: "0:1", index: 2, node: card("1:3", "Third card") }],
    note: "Last part of a paged read.",
  });
  const result = await handlers.get("get_design_context")!({ cursor: "c1=" });
  expect(sent[0]).toMatchObject({ type: "get_design_context", params: { cursor: "c1=" } });
  expect(sent.some((s) => s.type === "get_screenshot")).toBe(false);
  const body = text(result);
  expect(body).toContain("Third card");
  expect(body).not.toContain("First card");
  expect(body).not.toContain("More: call get_design_context");
  expect(result.content).toHaveLength(1);
});

test("a single whole root in the paged shape reads exactly like today's reply", async () => {
  const tree = card("1:1", "Card", [card("2:1", "Title")]);
  answers.set("get_screenshot", { exports: [] });
  answers.set("get_design_context", {
    fileName: "F",
    currentPage: { id: "0:1", name: "Page" },
    selectionCount: 2,
    context: [tree, card("1:9", "Other")],
  });
  const today = text(await handlers.get("get_design_context")!({}));
  answers.set("get_design_context", {
    fileName: "F",
    currentPage: { id: "0:1", name: "Page" },
    selectionCount: 2,
    rootCount: 2,
    paged: true,
    rootId: "1:1",
    nodes: [{ parentId: null, index: 0, node: tree }],
    note: "Last part of a paged read.",
  });
  expect(text(await handlers.get("get_design_context")!({}))).toBe(today);
  expect(today).toMatch(/^2 nodes are selected/);
});

test("a cursor survives the follower hop for both paged tools", async () => {
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real%20File`);
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const seen: any[] = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    seen.push(request);
    plugin.send(JSON.stringify({ ...request, data: { ok: true } }));
  });
  try {
    const follower = new Node(port); // never became leader, so it proxies over /rpc
    await follower.sendWithParams("get_document", undefined, { cursor: "doc=" }, "real");
    await follower.sendWithParams(
      "get_design_context",
      ["1:2"],
      { cursor: "ctx=", depth: 2 },
      "real"
    );
    expect(seen.find((r) => r.type === "get_document").params).toEqual({ cursor: "doc=" });
    const context = seen.find((r) => r.type === "get_design_context");
    expect(context.params).toMatchObject({ cursor: "ctx=", depth: 2 });
    expect(context.nodeIds).toEqual(["1:2"]);
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

// --- R7: fields on a big get_document joins the parts, then filters ---

const fullPage = () => ({
  id: "0:1",
  name: "Page",
  type: "PAGE",
  styles: {},
  children: [
    card("1:1", "First card", [card("2:1", "Inner title")]),
    card("1:2", "Second card"),
    card("1:3", "Third card"),
  ],
});

/** The plugin's three parts of fullPage(), each a fresh copy. */
const threeParts = (params?: Record<string, unknown>) => {
  const page = fullPage();
  const shell = { ...page, children: [] };
  const [a, b, c] = page.children;
  const envelope = { paged: true, rootId: "0:1", note: "…" };
  switch (params?.cursor) {
    case undefined:
      return {
        ...envelope,
        nodes: [
          { parentId: null, index: 0, node: shell, split: true },
          { parentId: "0:1", index: 0, node: a },
        ],
        cursor: "c1",
      };
    case "c1":
      return { ...envelope, nodes: [{ parentId: "0:1", index: 1, node: b }], cursor: "c2" };
    case "c2":
      return { ...envelope, nodes: [{ parentId: "0:1", index: 2, node: c }] };
  }
  throw new Error(`unexpected cursor ${String(params?.cursor)}`);
};

const STALE = "Cursor refused: the document changed since this cursor; read again from the start.";

test("with fields, a multi-part page equals today's filtered whole read", async () => {
  const fields = ["id", "name"];
  answers.set("get_document", fullPage());
  const today = await handlers.get("get_document")!({ fields });
  answers.set("get_document", threeParts);
  sent.length = 0;
  const joined = await handlers.get("get_document")!({ fields });
  expect(joined.content).toEqual(today.content);
  expect(JSON.parse(text(joined))).toEqual(pickFields(fullPage(), fields).value);
  expect(sent.map((s) => s.given?.cursor)).toEqual([undefined, "c1", "c2"]);
});

test("an edit mid-stitch restarts the join once, then succeeds", async () => {
  let staleOnce = true;
  answers.set("get_document", (params?: Record<string, unknown>) => {
    if (params?.cursor === "c2" && staleOnce) {
      staleOnce = false;
      return pluginError(STALE);
    }
    return threeParts(params);
  });
  const result = await handlers.get("get_document")!({ fields: ["id"] });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(text(result))).toEqual(pickFields(fullPage(), ["id"]).value);
  // c1, stale c2, then the restart from the start: c1, c2.
  expect(sent.map((s) => s.given?.cursor)).toEqual([undefined, "c1", "c2", undefined, "c1", "c2"]);
});

test("a second stale cursor mid-stitch fails with the stale message", async () => {
  answers.set("get_document", (params?: Record<string, unknown>) =>
    params?.cursor === "c1" ? pluginError(STALE) : threeParts(params)
  );
  const result = await handlers.get("get_document")!({ fields: ["id"] });
  expect(result).toEqual({ content: [{ type: "text", text: STALE }], isError: true });
  expect(sent.filter((s) => s.given?.cursor === undefined)).toHaveLength(2);
});

test("past 50 parts, the joined parts come back paged, filtered per item, with a note", async () => {
  // A page whose every part holds one node and names the next: it never ends.
  answers.set("get_document", (params?: Record<string, unknown>) => {
    const n = params?.cursor === undefined ? 0 : Number(params.cursor);
    return {
      paged: true,
      rootId: "0:1",
      nodes:
        n === 0
          ? [{ parentId: null, index: 0, node: { ...fullPage(), children: [] }, split: true }]
          : [{ parentId: "0:1", index: n - 1, node: card(`1:${n}`, `Card ${n}`) }],
      cursor: String(n + 1),
      note: "…",
    };
  });
  const result = await handlers.get("get_document")!({ fields: ["name"] });
  expect(sent).toHaveLength(MAX_STITCH_PARTS);
  const reply = JSON.parse(text(result));
  expect(reply).toMatchObject({ paged: true, rootId: "0:1", cursor: String(MAX_STITCH_PARTS) });
  expect(reply.nodes).toHaveLength(MAX_STITCH_PARTS);
  expect(reply.nodes[1]).toEqual({
    parentId: "0:1",
    index: 0,
    node: { id: "1:1", name: "Card 1" },
  });
  expect(reply.note).toContain(`${MAX_STITCH_PARTS} parts`);
  expect(reply.note).toContain("cursor");
});

test("without fields a paged get_document is passed through, part by part", async () => {
  answers.set("get_document", threeParts);
  const result = await handlers.get("get_document")!({});
  expect(JSON.parse(text(result))).toEqual(threeParts());
  expect(sent).toHaveLength(1);
});

// --- R8: a part over 200,000 characters drops whole trailing blocks ---

test("a part whose code passes 200,000 characters drops whole trailing blocks and names them", () => {
  const long = (i: number) => ({
    id: `1:${i}`,
    name: `Paragraph ${i}`,
    type: "TEXT",
    characters: "word ".repeat(2000),
  });
  const nodes = Array.from({ length: 30 }, (_, i) => ({
    parentId: "0:1",
    index: i,
    node: long(i),
  }));
  const tree = { id: "", name: "", type: "PAGED_PART", children: nodes.map((n) => n.node) };
  const [first] = composeDesignContext({
    tree: tree as unknown as SerializedNode,
    format: "react",
    assets: [],
    part: { nodes: nodes as any, cursor: "next=" },
  });
  const body = (first as { text: string }).text;
  expect(body.length).toBeLessThanOrEqual(200_000 + 2_000);
  expect(body).not.toContain("[truncated");
  // Every block that is there is whole: fences come in pairs, one heading per pair.
  const fences = body.match(/^```$/gm) ?? [];
  const headings = body.match(/^### /gm) ?? [];
  expect(fences.length).toBe(headings.length * 2);
  expect(headings.length).toBeGreaterThan(0);
  expect(headings.length).toBeLessThan(30);
  const cut = body.match(/^Cut from this part: (.*)$/m);
  expect(cut).not.toBeNull();
  expect(cut![1]).toContain("Paragraph 29 (1:29)");
  expect(cut![1]).toContain("read them with get_design_context nodeId <id>");
  expect(cut![1]).not.toContain(`Paragraph 0 (1:0)`);
  expect(body.trimEnd().endsWith("More: call get_design_context again with cursor next=")).toBe(
    true
  );
});
