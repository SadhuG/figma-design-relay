import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallFinish, FinishHow } from "./activity.js";
import { classifyError, type ErrorKind } from "./history.js";
import type { Node } from "./node.js";
import { NO_STORED_JOB_CODE, publicToolName } from "./types.js";
import type { SendOptions } from "./types.js";

/**
 * One outcome per user call in the leader's call history. The bridge records every call it
 * sends; this covers the rest: a tool call that fails before anything is sent (bad arguments, a
 * missing source file, a version refusal), and a call whose sends are kept out of the history
 * (create_image's hash try), which records its own final outcome. A follower records nothing
 * here: its sends are recorded by the leader, and its local failures stay uncounted.
 */

/** Tools the relay answers alone, never recorded (see `.claude/rules/server.md`). */
export const UNRECORDED_TOOLS: ReadonlySet<string> = new Set([
  "list_files",
  "get_job",
  "process_image",
  "get_code_connect_map",
]);

/** Each file it searches is a job of its own (listed, repeated and lost by itself), so each counts. */
const COUNTED_PER_REQUEST: ReadonlySet<string> = new Set(["search_design_system"]);

interface CallScope {
  /** The tool called. */
  tool: string;
  /** Records this call's outcome; absent on a follower. */
  finish?: CallFinish;
  /** A send the bridge records, or `recordOutcome`, already accounts for this call. */
  recorded: boolean;
}

const calls = new AsyncLocalStorage<CallScope>();

/** The kind of a failure met before anything was sent: never the plugin's. */
export function localErrorKind(message: string): ErrorKind {
  const kind = classifyError(message);
  return kind === "plugin" ? "validation" : kind;
}

/** Record the current tool call's outcome now, once, in place of a recorded send. */
export function recordOutcome(error?: string, how?: FinishHow): void {
  const scope = calls.getStore();
  if (!scope || scope.recorded) return;
  scope.recorded = true;
  scope.finish?.(error, how);
}

/**
 * How a send of the current call goes into the history. The first recorded one stands for the
 * call, under the tool's own name; later ones (a design context's screenshot, a batch's next
 * item) are only listed as requests.
 */
function claim(scope: CallScope, requestType: string): Pick<SendOptions, "historyAs"> {
  if (COUNTED_PER_REQUEST.has(scope.tool)) {
    scope.recorded = true;
    return {};
  }
  if (scope.recorded) return { historyAs: false };
  scope.recorded = true;
  return publicToolName(requestType) === scope.tool ? {} : { historyAs: scope.tool };
}

/** The node as the tools see it: a recorded send marks the current call as accounted for. */
export function trackedNode(node: Node): Node {
  const tracked = Object.create(node) as Node;
  tracked.sendWithParams = async (requestType, nodeIds, params, fileKey, opts) => {
    const scope = calls.getStore();
    // get_job answers from the relay's own list and is never recorded.
    if (!scope || opts?.record === false || requestType === "get_job") {
      return node.sendWithParams(requestType, nodeIds, params, fileKey, opts);
    }
    if (opts?.storedOnly) {
      // Recorded only when a stored job answers; with none, the call is still to be accounted for.
      const stored = await node.sendWithParams(requestType, nodeIds, params, fileKey, opts);
      if (stored.code !== NO_STORED_JOB_CODE) scope.recorded = true;
      return stored;
    }
    const how = claim(scope, requestType);
    const options = "historyAs" in how ? { ...opts, ...how } : opts;
    return node.sendWithParams(requestType, nodeIds, params, fileKey, options);
  };
  tracked.send = (requestType, nodeIds, fileKey) =>
    tracked.sendWithParams(requestType, nodeIds, undefined, fileKey);
  return tracked;
}

type ToolResultLike = { isError?: boolean; content?: Array<{ type: string; text?: string }> };

const resultText = (result: ToolResultLike): string =>
  (result.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");

/**
 * The SDK checks a call's arguments against the tool's schema before any handler runs, so a
 * refusal there (create_image {}) never reaches the wrapped handler. Its `validateToolInput`
 * step is wrapped on this server instance so that refusal is recorded once too. It is the SDK's
 * own method: call-record.test.ts checks it exists and drives a real SDK server, so an SDK
 * update that renames it fails there, and a real server without it logs once. Returns whether
 * the hook is in place.
 */
export function hookSchemaRefusals(server: McpServer, node: Pick<Node, "startCall">): boolean {
  const sdk = server as unknown as {
    validateToolInput?: (tool: unknown, args: unknown, toolName: string) => Promise<unknown>;
  };
  const validate = sdk.validateToolInput;
  if (typeof validate !== "function") {
    // A real SDK server without the step: say so once, at startup, rather than quietly
    // recording nothing. (Test fakes are plain objects and stay quiet.)
    if (server instanceof McpServer && !warnedMissingHook) {
      warnedMissingHook = true;
      console.error(
        "Call history: the MCP SDK has no validateToolInput step, so tool calls its schema refuses are not recorded. Check call-record.ts against the installed SDK."
      );
    }
    return false;
  }
  sdk.validateToolInput = async (tool, args, toolName) => {
    try {
      return await validate.call(server, tool, args, toolName);
    } catch (err) {
      if (!UNRECORDED_TOOLS.has(toolName) && typeof node.startCall === "function") {
        const finish = node.startCall(toolName);
        finish?.(err instanceof Error ? err.message : String(err), { errorKind: "validation" });
      }
      throw err;
    }
  };
  return true;
}

/** Set once the missing-hook warning has been printed, so a process says it only once. */
let warnedMissingHook = false;

/**
 * The server as the tools register on it: each handler runs in its own call scope, and a call
 * that ends in an error without any recorded send is recorded once, with a local error kind.
 */
export function recordingServer(server: McpServer, node: Pick<Node, "startCall">): McpServer {
  hookSchemaRefusals(server, node);
  const wrapped = Object.create(server) as McpServer;
  const register = server.tool.bind(server) as (...args: unknown[]) => unknown;
  (wrapped as { tool: unknown }).tool = (name: string, ...rest: unknown[]) => {
    const handler = rest.at(-1);
    if (typeof handler !== "function" || UNRECORDED_TOOLS.has(name)) {
      return register(name, ...rest);
    }
    const run = async (...args: unknown[]) => {
      const scope: CallScope = {
        tool: name,
        finish: typeof node.startCall === "function" ? node.startCall(name) : undefined,
        recorded: false,
      };
      const fail = (text: string) => {
        if (scope.recorded) return;
        scope.recorded = true;
        scope.finish?.(text, { errorKind: localErrorKind(text) });
      };
      try {
        const result = (await calls.run(scope, () => handler(...args))) as ToolResultLike;
        if (result?.isError) fail(resultText(result));
        return result;
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        throw err;
      }
    };
    return register(name, ...rest.slice(0, -1), run);
  };
  return wrapped;
}
