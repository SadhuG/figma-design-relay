import { LOCAL_TOOLS } from "./bridge.js";
import { INSTANCE_HEADER, INSTANCE_ID } from "./activity.js";
import { GUARDED_RPC_PATH } from "./types.js";
import type { BridgeResponse, ConnectedFile, RPCRequest, RPCResponse } from "./types.js";
import { olderLeaderRefusal, requiredFeature } from "./versions.js";

/**
 * How long a follower waits for the leader. It must outlast the longest a leader holds a call:
 * the 170 s wait limit on a tracked tool, or a `get_job` waitMs of up to 60 s.
 */
export const FOLLOWER_RPC_TIMEOUT_MS = 210_000;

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

    // Errors the relay made carry `errorKind` (a plugin's answer never does), so a caller can
    // tell an unknown outcome (timeout, lost connection) from a refusal.
    const tagged = (message: string, errorKind?: string): Error =>
      Object.assign(new Error(message), errorKind ? { errorKind } : {});
    // A call with a newer parameter goes on the 0.15 route: a leader that swapped in older than
    // 0.15 answers 404 there before dispatching, where its `/rpc` would strip the parameter.
    const feature = requiredFeature(requestType, params);
    let response: Response;
    try {
      response = await fetch(`${this.leaderUrl}${feature ? GUARDED_RPC_PATH : "/rpc"}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: INSTANCE_ID },
        body: JSON.stringify(rpcReq),
        signal: AbortSignal.timeout(FOLLOWER_RPC_TIMEOUT_MS),
      });
    } catch (err) {
      const name = (err as { name?: unknown } | null)?.name;
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
        errorKind: name === "TimeoutError" || name === "AbortError" ? "timeout" : "not-connected",
      });
    }

    // A leader from before the job tools forwards them to the plugin, which does not know them.
    const olderLeader = (message: string): string =>
      LOCAL_TOOLS.has(requestType) && message.includes("Unknown request type")
        ? `The leader relay session is older than this one and doesn't know ${requestType}. Restart the other session (or this MCP client) so both run the same relay version.`
        : message;

    if (feature && response.status === 404) {
      // Refused before dispatch, so a caller may act on it (create_image sends plain bytes).
      throw tagged(olderLeaderRefusal(feature), "validation");
    }

    if (!response.ok) {
      // The leader answers validation failures with a 400 whose body names the
      // offending field — surface it instead of a bare status code (#35).
      const body = (await response.json().catch(() => null)) as RPCResponse | null;
      throw tagged(
        olderLeader(body?.error ?? `Leader returned status ${response.status}`),
        response.status === 400 ? "validation" : undefined
      );
    }

    const rpcResp = (await response.json()) as RPCResponse;

    if (rpcResp.error) {
      const error = tagged(olderLeader(rpcResp.error), rpcResp.errorKind);
      // The plugin's structured code (image-missing) rides along for the caller to act on.
      if (typeof rpcResp.code === "string") Object.assign(error, { code: rpcResp.code });
      throw error;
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
