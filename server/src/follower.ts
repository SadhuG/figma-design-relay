import { INSTANCE_HEADER, INSTANCE_ID } from "./activity.js";
import { cleanMatchedBy, withFile } from "./types.js";
import type {
  BridgeResponse,
  ConnectedFile,
  RPCRequest,
  RPCResponse,
  SendOptions,
} from "./types.js";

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
    agent?: string,
    options: SendOptions = {}
  ): Promise<BridgeResponse> {
    const rpcReq: RPCRequest = { tool: requestType };
    if (nodeIds && nodeIds.length > 0) rpcReq.nodeIds = nodeIds;
    if (params && Object.keys(params).length > 0) rpcReq.params = params;
    // Sent whenever given, blank included: the leader refuses a blank key rather than read it
    // as omitted.
    if (fileKey !== undefined) rpcReq.fileKey = fileKey;
    if (agent) rpcReq.agent = agent;
    if (options.exact) rpcReq.exact = true;

    const response = await fetch(`${this.leaderUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: INSTANCE_ID },
      body: JSON.stringify(rpcReq),
      signal: AbortSignal.timeout(210_000),
    });

    if (!response.ok) {
      // The leader answers validation failures with a 400 whose body names the
      // offending field — surface it instead of a bare status code (#35).
      const body = (await response.json().catch(() => null)) as RPCResponse | null;
      throw new Error(body?.error ?? `Leader returned status ${response.status}`);
    }

    const rpcResp = (await response.json()) as RPCResponse;

    if (rpcResp.error) {
      // Names the file the request reached, when the leader said, as the bridge does locally.
      throw withFile(new Error(rpcResp.error), {
        ...rpcResp,
        matchedBy: cleanMatchedBy(rpcResp.matchedBy),
      });
    }

    return {
      type: requestType,
      requestId: "",
      data: rpcResp.data,
      ...(rpcResp.notice ? { notice: rpcResp.notice } : {}),
      ...(rpcResp.fileKey ? { fileKey: rpcResp.fileKey } : {}),
      ...(rpcResp.fileName !== undefined ? { fileName: rpcResp.fileName } : {}),
      ...(cleanMatchedBy(rpcResp.matchedBy)
        ? { matchedBy: cleanMatchedBy(rpcResp.matchedBy) }
        : {}),
    };
  }

  /** Fetch public connected-file identities via RPC, counting this process as a follower caller. */
  async listConnectedFiles(): Promise<ConnectedFile[]> {
    return (await this.listFiles()).files;
  }

  /** Connected files plus the leader's version (absent from a leader that predates it). */
  async listFiles(): Promise<{
    files: ConnectedFile[];
    serverVersion?: string;
    /** Keys the leader saw disconnect within the hour (absent from an older leader). */
    departedKeys?: string[];
  }> {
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
      ...(Array.isArray(rpcResp.departedKeys)
        ? {
            departedKeys: rpcResp.departedKeys.filter(
              (key): key is string => typeof key === "string"
            ),
          }
        : {}),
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
