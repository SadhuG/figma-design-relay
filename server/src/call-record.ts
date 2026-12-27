import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallFinish, FinishHow } from "./activity.js";
import { classifyError, type ErrorKind } from "./history.js";
import type { Node } from "./node.js";
import { errorText, NO_STORED_JOB_CODE, publicToolName } from "./types.js";

/**
 * One outcome per tool call in the leader's history. The bridge records the calls it sends; this
 * covers the ones that fail before anything is sent, and those whose sends are kept out of the
 * history (create_image's hash try). A follower records nothing: its leader records its sends.
 */

/** Tools the relay answers alone (see `.claude/rules/server.md`). */
export const UNRECORDED_TOOLS: ReadonlySet<string> = new Set([
  "list_files",
  "get_job",
  "process_image",
  "get_code_connect_map",
]);

/** Each file it searches is a job of its own, so each send counts. */
const COUNTED_PER_REQUEST: ReadonlySet<string> = new Set(["search_design_system"]);

interface CallScope {
  tool: string;
  finish?: CallFinish;
  /** Something already accounts for this call. */
  recorded: boolean;
}

const calls = new AsyncLocalStorage<CallScope>();

/** The kind of a failure met before anything was sent: never the plugin's. */
export function localErrorKind(message: string): ErrorKind {
  const kind = classifyError(message);
  return kind === "plugin" ? "validation" : kind;
}

function record(scope: CallScope | undefined, error?: string, how?: FinishHow): void {
  if (!scope || scope.recorded) return;
  scope.recorded = true;
  scope.finish?.(error, how);
}

/** Record the current tool call's outcome now, once, in place of a recorded send. */
export const recordOutcome = (error?: string, how?: FinishHow): void =>
  record(calls.getStore(), error, how);

/** The node as the tools see it: a recorded send accounts for the current call. */
export function trackedNode(node: Node): Node {
  const tracked = Object.create(node) as Node;
  tracked.sendWithParams = async (requestType, nodeIds, params, fileKey, opts) => {
    const send = (options = opts) =>
      node.sendWithParams(requestType, nodeIds, params, fileKey, options);
    const scope = calls.getStore();
    if (!scope || opts?.record === false || requestType === "get_job") return send();
    if (opts?.storedOnly) {
      // With no stored job, the call is still to be accounted for.
      const stored = await send();
      if (stored.code !== NO_STORED_JOB_CODE) scope.recorded = true;
      return stored;
    }
    const first = !scope.recorded;
    scope.recorded = true;
    if (COUNTED_PER_REQUEST.has(scope.tool)) return send();
    // The first send stands for the call, under the tool's own name; later ones are only listed.
    if (!first) return send({ ...opts, historyAs: false });
    return publicToolName(requestType) === scope.tool
      ? send()
      : send({ ...opts, historyAs: scope.tool });
  };
  tracked.send = (requestType, nodeIds, fileKey) =>
    tracked.sendWithParams(requestType, nodeIds, undefined, fileKey);
  return tracked;
}

type ToolResultLike = { isError?: boolean; content?: Array<{ type: string; text?: string }> };

const resultText = (result: ToolResultLike): string =>
  (result.content ?? []).flatMap(({ type, text }) => (type === "text" ? [text] : [])).join("\n");

let warnedMissingHook = false;

/**
 * The SDK checks a call's arguments before any handler runs, so its `validateToolInput` step is
 * wrapped here to record a refusal once too. call-record.test.ts drives a real SDK server, so an
 * update that renames the step fails there. Returns whether the hook is in place.
 */
export function hookSchemaRefusals(server: McpServer, node: Pick<Node, "startCall">): boolean {
  const sdk = server as unknown as {
    validateToolInput?: (tool: unknown, args: unknown, toolName: string) => Promise<unknown>;
  };
  const validate = sdk.validateToolInput;
  if (typeof validate !== "function") {
    // Test fakes are plain objects and stay quiet.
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
      if (!UNRECORDED_TOOLS.has(toolName)) {
        node.startCall?.(toolName)?.(errorText(err), { errorKind: "validation" });
      }
      throw err;
    }
  };
  return true;
}

/** The server as the tools register on it: each handler runs in its own call scope. */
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
      const scope: CallScope = { tool: name, finish: node.startCall?.(name), recorded: false };
      const fail = (text: string) => record(scope, text, { errorKind: localErrorKind(text) });
      try {
        const result = (await calls.run(scope, () => handler(...args))) as ToolResultLike;
        if (result?.isError) fail(resultText(result));
        return result;
      } catch (err) {
        fail(errorText(err));
        throw err;
      }
    };
    return register(name, ...rest.slice(0, -1), run);
  };
  return wrapped;
}
