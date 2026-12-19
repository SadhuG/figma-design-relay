import { cleanAgentName } from "./agent.js";
import { LOCAL_TOOLS } from "./bridge.js";
import { Leader } from "./leader.js";
import { Follower } from "./follower.js";
import { LOOPBACK_HOST, Role } from "./types.js";
import type { BridgeResponse, ListedFile, SendOptions } from "./types.js";

/**
 * Node is the dynamic handler that switches between leader and follower roles.
 * It routes MCP tool calls to the appropriate backend based on its current role.
 */
export class Node {
  private _role: Role = Role.Unknown;
  private leader: Leader | null = null;
  private follower: Follower;
  private agentName: string | undefined;

  constructor(private port: number) {
    this.follower = new Follower(`http://${LOOPBACK_HOST}:${port}`);
  }

  get role(): Role {
    return this._role;
  }

  get roleName(): string {
    switch (this._role) {
      case Role.Leader:
        return "LEADER";
      case Role.Follower:
        return "FOLLOWER";
      default:
        return "UNKNOWN";
    }
  }

  send(requestType: string, nodeIds?: string[], fileKey?: string): Promise<BridgeResponse> {
    return this.sendWithParams(requestType, nodeIds, undefined, fileKey);
  }

  sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    options: SendOptions = {}
  ): Promise<BridgeResponse> {
    if (this._role === Role.Leader && this.leader) {
      if (LOCAL_TOOLS.has(requestType)) {
        return this.leader.getBridge().handleLocal(requestType, params, fileKey, options);
      }
      return this.leader
        .getBridge()
        .sendWithParams(requestType, nodeIds, params, fileKey, this.agentName, undefined, options);
    }
    return this.follower.sendWithParams(
      requestType,
      nodeIds,
      params,
      fileKey,
      this.agentName,
      options
    );
  }

  /** The MCP client's name from `initialize`; every later request carries it to the plugin. */
  setAgentName(raw: unknown): void {
    this.agentName = cleanAgentName(raw);
  }

  /** The keys the leader's bridge saw disconnect; undefined on a follower (ask over RPC). */
  departedKeys(): string[] | undefined {
    if (this._role === Role.Leader && this.leader) {
      return this.leader.getBridge().departedKeys();
    }
    return undefined;
  }

  /** With `withSessions`, the internal listing that carries each file's plugin session. */
  listConnectedFiles(withSessions = false): ListedFile[] | undefined {
    if (this._role === Role.Leader && this.leader) {
      return this.leader.getBridge().listConnectedFiles(withSessions);
    }
    // Followers return undefined — the tool handler falls back to RPC
    return undefined;
  }

  async becomeLeader(): Promise<void> {
    if (this._role === Role.Leader) return;

    const leader = new Leader(this.port);
    try {
      await leader.start();
    } catch (err) {
      leader.stop();
      throw err;
    }

    this.leader = leader;
    this._role = Role.Leader;
    console.error("Became LEADER");
  }

  becomeFollower(): void {
    if (this._role === Role.Follower) return;

    if (this.leader) {
      this.leader.stop();
      this.leader = null;
    }

    this._role = Role.Follower;
    console.error("Became FOLLOWER");
  }

  stop(): void {
    if (this.leader) {
      this.leader.stop();
      this.leader = null;
    }
    this._role = Role.Unknown;
  }
}
