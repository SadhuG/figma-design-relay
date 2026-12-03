import { afterEach, expect, test } from "bun:test";
import { WebSocket } from "ws";
import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { validateRpc } from "./schema.js";
import { RUN_SCRIPT_FONTS, registerTools } from "./tools.js";

// A script that names fonts to preload must never run on a plugin (or reach it through a
// leader) that would ignore them: an older plugin runs `run_script` without reading `fonts`,
// and an older leader's validation strips them. So a font-bearing script travels as its own
// request type, which an older plugin refuses ("Unknown request type") before running anything.

const font = { family: "Inter", style: "Bold" };
const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
});

/** The run_script handler over a fake node that records each request type it is sent. */
function runScriptOver() {
  const sent: Array<{ type: string; params?: Record<string, unknown> }> = [];
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  registerTools(
    { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
    {
      listConnectedFiles: () => [],
      sendWithParams: async (type: string, _ids?: string[], params?: Record<string, unknown>) => {
        sent.push({ type, params });
        return { type, requestId: "r", data: { ok: true } };
      },
    } as any,
    0
  );
  return { handler: handlers.get("run_script")!, sent };
}

test("a script with fonts is sent as its own request type; without fonts as run_script", async () => {
  const { handler, sent } = runScriptOver();
  await handler({ code: "return 1", fonts: [font] });
  await handler({ code: "return 1", fonts: [font], fontsOptional: true });
  await handler({ code: "return 1" });
  await handler({ code: "return 1", fonts: [] });
  expect(sent.map((s) => s.type)).toEqual([
    RUN_SCRIPT_FONTS,
    RUN_SCRIPT_FONTS,
    "run_script",
    "run_script",
  ]);
  expect(sent[0].params).toMatchObject({ code: "return 1", fonts: [font] });
});

test("the font-bearing request is validated like run_script and keeps its fonts", () => {
  const ok = validateRpc(RUN_SCRIPT_FONTS, undefined, { code: "return 1", fonts: [font] });
  expect(ok.error).toBeNull();
  expect(ok.params).toEqual({ code: "return 1", fonts: [font] });
  expect(validateRpc(RUN_SCRIPT_FONTS, undefined, { fonts: [font] }).error).not.toBeNull();
});

/** A plugin that predates the font request type: it answers as an older dispatcher does. */
async function oldPluginLeader() {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=old&fileName=Old&session=s1`);
  closers.push(() => plugin.terminate());
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const ran: string[] = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    if (request.type === "run_script") {
      ran.push(request.params.code);
      plugin.send(JSON.stringify({ ...request, data: { ok: true, value: "ran" } }));
      return;
    }
    plugin.send(JSON.stringify({ ...request, error: `Unknown request type: ${request.type}` }));
  });
  return { leader, port, ran };
}

test("an older plugin refuses a font-bearing script before running it, locally and through a follower", async () => {
  const { leader, port, ran } = await oldPluginLeader();
  const bridge = leader.getBridge();
  // On the leader, straight to its bridge; on a follower, over /rpc.
  const local = {
    listConnectedFiles: () => bridge.listConnectedFiles(),
    sendWithParams: (type: string, ids?: string[], params?: any, key?: string, options?: any) =>
      bridge.sendWithParams(type, ids, params, key, undefined, undefined, options),
  };
  for (const node of [local, new Node(port)]) {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
      node as any,
      port
    );
    const result = await handlers.get("run_script")!({
      code: "figma.currentPage.name = 'x'",
      fonts: [font],
      fileKey: "old",
    });
    expect(result.isError).toBe(true);
    const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
    expect(text).toContain("older than the relay server");
  }
  expect(ran).toEqual([]);
});

// The dashboard lists tools by their public names: run_script_fonts is how run_script travels,
// not a tool of its own. Successes and routing failures are both logged as run_script.
test("the activity log records a font-bearing script as run_script", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real&session=s1`);
  closers.push(() => plugin.terminate());
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const types: string[] = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    types.push(request.type);
    plugin.send(JSON.stringify({ ...request, data: { ok: true } }));
  });
  const bridge = leader.getBridge();
  await bridge.sendWithParams(RUN_SCRIPT_FONTS, undefined, { code: "1", fonts: [font] }, "real");
  await bridge
    .sendWithParams(RUN_SCRIPT_FONTS, undefined, { code: "1", fonts: [font] }, "not-open")
    .catch(() => undefined);
  // Dispatch keeps the wire name; the log shows the tool.
  expect(types).toEqual([RUN_SCRIPT_FONTS]);
  const [failed, passed] = bridge.getActivity().recent();
  expect(passed).toMatchObject({ tool: "run_script", ok: true });
  expect(failed).toMatchObject({ tool: "run_script", ok: false });
});

test("a font-bearing script keeps its fonts through the follower hop", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=real&fileName=Real&session=s1`);
  closers.push(() => plugin.terminate());
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", resolve);
    plugin.once("error", reject);
  });
  const seen: Array<{ type: string; params: Record<string, unknown> }> = [];
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    seen.push(request);
    plugin.send(JSON.stringify({ ...request, data: { ok: true } }));
  });
  const node = new Node(port); // never became leader, so it proxies over /rpc
  await node.sendWithParams(
    RUN_SCRIPT_FONTS,
    undefined,
    { code: "1", fonts: [font], fontsOptional: true },
    "real"
  );
  expect(seen[0]).toMatchObject({
    type: RUN_SCRIPT_FONTS,
    params: { code: "1", fonts: [font], fontsOptional: true },
  });
});
