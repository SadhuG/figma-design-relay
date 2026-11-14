import { beforeEach, expect, test } from "bun:test";
import { WebSocket } from "ws";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { toolInputSchemas, validateRpc } from "./schema.js";
import { registerTools } from "./tools.js";

interface Sent {
  type: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  /** The params as the handler passed them, before the hop's validation. */
  given?: Record<string, unknown>;
}
const sent: Sent[] = [];
/** The plugin's answer per request type. */
const answers = new Map<string, unknown>();
const handlers = new Map<string, (...args: any[]) => Promise<any>>();

/** A node that sends every call through validateRpc, as the follower hop does. */
const node = {
  listConnectedFiles: () => [],
  async sendWithParams(type: string, nodeIds?: string[], params?: Record<string, unknown>) {
    const validation = validateRpc(type, nodeIds, params);
    if (validation.error) return { type, requestId: "r", error: validation.error };
    sent.push({ type, nodeIds, params: validation.params ?? params, given: params });
    return { type, requestId: "r", data: answers.get(type) };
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

test("a paged get_document passes through whole, and fields trims each node", async () => {
  answers.set("get_document", part("next="));
  const plain = await handlers.get("get_document")!({});
  expect(JSON.parse(text(plain))).toEqual(part("next="));

  const trimmed = await handlers.get("get_document")!({ fields: ["name"] });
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

  const none = await handlers.get("get_document")!({ fields: ["nope"] });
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
