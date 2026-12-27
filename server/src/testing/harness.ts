import { afterAll, beforeAll } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import type { z } from "zod";
import type { ToolResult } from "../content.js";
import { Leader } from "../leader.js";
import { Node } from "../node.js";
import { registerTools, type ToolDeps } from "../tools.js";
import type { BridgeResponse, ConnectedFile, SendOptions } from "../types.js";

/** A temporary folder for the file's or describe's tests, optionally their working directory. */
export function tempDir({ chdir = false } = {}): {
  readonly path: string;
  file(name: string): string;
} {
  const cwd = process.cwd();
  let dir = "";
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "relay-test-")));
    if (chdir) process.chdir(dir);
  });
  afterAll(async () => {
    if (chdir) process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  });
  return {
    get path() {
      return dir;
    },
    file: (name) => path.join(dir, name),
  };
}

export interface Sent {
  type: string;
  nodeIds?: string[];
  params?: any;
  fileKey?: string;
  options?: SendOptions;
}

type Answer = (sent: Sent) => Partial<BridgeResponse> | Promise<Partial<BridgeResponse>>;

/** A stand-in for the relay's Node: every request is recorded, then answered. */
export function fakeNode(
  answer: Answer = () => ({ data: {} }),
  files: ConnectedFile[] = [],
  departed: string[] = []
) {
  const sent: Sent[] = [];
  return {
    sent,
    listConnectedFiles: () => files,
    departedKeys: () => departed,
    async sendWithParams(
      type: string,
      nodeIds?: string[],
      params?: unknown,
      fileKey?: string,
      options?: SendOptions
    ): Promise<BridgeResponse> {
      const request = { type, nodeIds, params, fileKey, options };
      sent.push(request);
      return { type, requestId: "r", ...(await answer(request)) };
    },
  };
}

interface RegisteredTool {
  description: string;
  shape: z.ZodRawShape;
  call: (args: object) => Promise<ToolResult>;
}

/** Every tool, registered over a node. */
export function toolsOver(node: object, deps?: ToolDeps, port = 0): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool(name: string, description: string, ...rest: any[]) {
      if (tools.has(name)) throw new Error(`${name} is registered twice`);
      tools.set(name, { description, shape: rest[0], call: rest.at(-1) });
    },
  };
  registerTools(server as any, node as any, port, deps);
  return tools;
}

/** One call of a tool over a node. */
export const callTool = (
  node: object,
  name: string,
  args: object = {},
  deps?: ToolDeps
): Promise<ToolResult> => toolsOver(node, deps).get(name)!.call(args);

/** A result's text blocks, joined. */
export const textOf = ({ content }: ToolResult): string =>
  content.map((block) => ("text" in block ? block.text : "")).join("\n");

export const jsonOf = (result: ToolResult): any =>
  JSON.parse((result.content[0] as { text: string }).text);

type ConnectArgs = Parameters<typeof connectPlugin> extends [number, ...infer Rest] ? Rest : never;
export type FakePlugin = Awaited<ReturnType<typeof connectPlugin>>;

/**
 * The message a promise rejects with; empty when it doesn't. Use it, not `expect().rejects`, for
 * anything that waits on a socket: Bun 1.4 crashes when `rejects` waits for live connections.
 */
export const errorOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "",
    (error: Error) => error.message
  );

/** Poll until something is true; fails after two seconds. */
export async function until(condition: () => unknown): Promise<void> {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 400) throw new Error("Timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Connect a plugin that answers each request with what `answer` returns, when it does. */
export async function connectPlugin(
  port: number,
  query: string | Record<string, string>,
  answer?: (request: any) => object | undefined
) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${new URLSearchParams(query)}`);
  const received: any[] = [];
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const send = (message: object) => socket.send(JSON.stringify(message));
  const of = (type: string) => received.filter((frame) => frame.type === type);
  /** One round trip: each side has read every frame the other sent before it. */
  const settle = () => {
    const pong = new Promise<void>((resolve) => socket.once("pong", () => resolve()));
    if (socket.readyState === WebSocket.OPEN) socket.ping();
    return Promise.race([closed, pong]);
  };
  const tell = (message: object) => (send(message), settle());
  socket.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    received.push(request);
    const reply = answer?.(request);
    if (reply) send({ type: request.type, requestId: request.requestId, ...reply });
  });
  await new Promise((resolve, reject) => socket.once("open", resolve).on("error", reject));
  return {
    socket,
    received,
    closed,
    send,
    settle,
    /** The frames of one type received so far. */
    of,
    /** The id of the nth request for a tool, once it has arrived. */
    async id(tool = "run_script", nth = 0): Promise<string> {
      await until(() => of(tool).length > nth);
      return of(tool)[nth].requestId;
    },
    reply: (requestId: string, body: object, type = "run_script") =>
      tell({ type, requestId, ...body }),
    progress: (jobId: string, progress: object) =>
      tell({ type: "relay-progress", jobId, progress }),
    /** What the panel says on connecting: the jobs its run still has. */
    hello: (...running: unknown[]) => tell({ type: "relay-hello", running }),
    terminate: () => socket.terminate(),
  };
}

/** A real leader on a free port, and plugins to connect to it. Stop it when done. */
export async function startRelay(options?: ConstructorParameters<typeof Leader>[1]) {
  const leader = new Leader(0, options);
  await leader.start();
  const { port } = leader.address()!;
  const bridge = leader.getBridge();
  const plugins: FakePlugin[] = [];
  const connections = (bridge as any).connections as Map<string, { ws: WebSocket }>;
  const served = () => [...connections.values()].map(({ ws }) => ws);
  return {
    leader,
    bridge,
    port,
    url: `http://127.0.0.1:${port}`,
    /** Another process's node: it never led, so it sends every call to the leader. */
    follower: new Node(port),
    /** A raw call to one of the leader's routes. */
    async post(route: string, body: object, headers = {}): Promise<{ status: number; body: any }> {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    async plugin(...args: ConnectArgs) {
      const before = served();
      const plugin = await connectPlugin(port, ...args);
      plugins.push(plugin);
      await plugin.settle();
      /** The relay's end of the socket; none when it was turned away. */
      const ws = served().find((socket) => !before.includes(socket));
      return {
        ...plugin,
        ws: ws as any,
        /** Disconnect, and wait until the relay has seen it. */
        async close() {
          const seen = new Promise<unknown>((resolve) =>
            ws ? ws.once("close", resolve) : resolve(0)
          );
          plugin.terminate();
          await seen;
        },
      };
    },
    stop() {
      for (const plugin of plugins) plugin.terminate();
      leader.stop();
    },
  };
}
