import { LOCAL_TOOLS } from "./bridge.js";
import { INSTANCE_HEADER, INSTANCE_ID } from "./activity.js";
import { RPC_JOBS_PATH } from "./types.js";
import type { BridgeResponse, ConnectedFile, RPCRequest, RPCResponse } from "./types.js";

/**
 * How long a follower waits for the leader. It must outlast the longest a leader holds a call:
 * the 170 s wait limit on a tracked tool, or a `get_job` waitMs of up to 60 s.
 */
export const FOLLOWER_RPC_TIMEOUT_MS = 210_000;

/**
 * Params only a leader with jobs understands. An older leader's validation drops them without a
 * word, so a keyed retry through it would run the call again.
 */
const JOB_ONLY_PARAMS = ["requestKey"] as const;

/**
 * Follower proxies MCP tool calls to the leader via HTTP /rpc.
 */
export class Follower {
  constructor(private leaderUrl: string) {}

  /** Proxy a request without params or an agent label through the leader's RPC endpoint. */
  send(requestType: string, nodeIds?: string[], fileKey?: string): Promise<BridgeResponse> {
    return this.sendWithParams(requestType, nodeIds, undefined, fileKey);
  }

  /**
   * Forward tool inputs and an optional agent label with this process's activity identifier.
   * Return the plugin data, or throw the leader's validation/operation error or a transport failure.
   */
  async sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    agent?: string
  ): Promise<BridgeResponse> {
    const rpcReq: RPCRequest = { tool: requestType };
    if (nodeIds && nodeIds.length > 0) rpcReq.nodeIds = nodeIds;
    if (params && Object.keys(params).length > 0) rpcReq.params = params;
    if (fileKey) rpcReq.fileKey = fileKey;
    if (agent) rpcReq.agent = agent;

    // A keyed call travels on the jobs route, which a leader without jobs refuses (404) before
    // dispatching: checked by the request itself, so a leader change in between can't slip by.
    const jobOnly = JOB_ONLY_PARAMS.find((name) => params?.[name] !== undefined);
    const response = await fetch(`${this.leaderUrl}${jobOnly ? RPC_JOBS_PATH : "/rpc"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: INSTANCE_ID },
      body: JSON.stringify(rpcReq),
      signal: AbortSignal.timeout(FOLLOWER_RPC_TIMEOUT_MS),
    });
    if (jobOnly !== undefined && response.status === 404) {
      const restart =
        "Restart the other relay session (or its MCP client) so both run the same relay version";
      // get_job by requestKey is a lookup, not a call that could run twice; never a list either.
      // An older leader has no jobs at all, so get_job is no way round it: only a restart is.
      throw new Error(
        requestType === "get_job"
          ? `The leader relay session is older than this one and can't look up a job by requestKey: it keeps no jobs. Restart the older relay session (or its MCP client) so both run the same relay version, then retry.`
          : `The leader relay session is older than this one and would drop ${jobOnly}, so a retry could run this ${requestType} call twice. Nothing was sent to Figma. ${restart}, then retry; or send the call without ${jobOnly}.`
      );
    }

    // A leader from before the job tools forwards them to the plugin, which does not know them.
    const olderLeader = (message: string): string =>
      LOCAL_TOOLS.has(requestType) && message.includes("Unknown request type")
        ? `The leader relay session is older than this one and doesn't know ${requestType}. Restart the other session (or this MCP client) so both run the same relay version.`
        : message;

    if (!response.ok) {
      // The leader answers validation failures with a 400 whose body names the
      // offending field — surface it instead of a bare status code (#35).
      const body = (await response.json().catch(() => null)) as RPCResponse | null;
      throw new Error(olderLeader(body?.error ?? `Leader returned status ${response.status}`));
    }

    const rpcResp = (await response.json()) as RPCResponse;

    if (rpcResp.error) {
      throw new Error(olderLeader(rpcResp.error));
    }

    return {
      type: requestType,
      requestId: "",
      data: rpcResp.data,
      ...(rpcResp.notice ? { notice: rpcResp.notice } : {}),
    };
  }

  /** Fetch public connected-file identities via RPC, counting this process as a follower caller. */
  async listConnectedFiles(): Promise<ConnectedFile[]> {
    return (await this.listFiles()).files;
  }

  /** Connected files plus the leader's version (absent from a leader that predates it). */
  async listFiles(): Promise<{ files: ConnectedFile[]; serverVersion?: string }> {
    const response = await fetch(`${this.leaderUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: INSTANCE_ID },
      body: JSON.stringify({ tool: "list_files" } as RPCRequest),
      signal: AbortSignal.timeout(5_000),
    });

    if (!response.ok) {
      throw new Error(`Leader returned status ${response.status}`);
    }

    const rpcResp = (await response.json()) as RPCResponse;
    if (rpcResp.error) {
      throw new Error(rpcResp.error);
    }

    return {
      files: (rpcResp.data as ConnectedFile[]) ?? [],
      ...(rpcResp.serverVersion ? { serverVersion: rpcResp.serverVersion } : {}),
    };
  }

  /** Send an identified heartbeat; report false on timeout, transport failure or non-OK response. */
  async ping(): Promise<boolean> {
    try {
      const response = await fetch(`${this.leaderUrl}/ping`, {
        headers: { [INSTANCE_HEADER]: INSTANCE_ID },
        signal: AbortSignal.timeout(2_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
