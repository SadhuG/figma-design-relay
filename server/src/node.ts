import type { CallFinish } from "./activity.js";
import { cleanAgentName } from "./agent.js";
import type { Bridge } from "./bridge.js";
import { Follower } from "./follower.js";
import type { CallHistory } from "./history.js";
import { LOCAL_TOOLS } from "./job-messages.js";
import { Leader } from "./leader.js";
import { LOOPBACK_HOST, Role } from "./types.js";
import type { BridgeResponse, ListedFile, SendOptions } from "./types.js";

/** Routes each tool call to this process's own bridge when it leads, else to the leader. */
export class Node {
  private _role: Role = Role.Unknown;
  private leader: Leader | null = null;
  private readonly follower: Follower;
  private agentName: string | undefined;
  private fileClosedListeners: Array<(fileKey: string) => void> = [];

  /** `history` goes to each leader this node becomes; a follower never writes it. */
  constructor(
    private port: number,
    private options: { history?: CallHistory } = {}
  ) {
    this.follower = new Follower(`http://${LOOPBACK_HOST}:${port}`);
  }

  get role(): Role {
    return this._role;
  }

  get roleName(): string {
    return Role[this._role].toUpperCase();
  }

  /** The bridge while this process leads. */
  private get bridge(): Bridge | undefined {
    return this.leader?.getBridge();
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
    const { bridge, agentName, follower } = this;
    if (!bridge) {
      return follower.sendWithParams(requestType, nodeIds, params, fileKey, agentName, options);
    }
    if (LOCAL_TOOLS.has(requestType)) {
      return bridge.handleLocal(requestType, params, fileKey, options);
    }
    return bridge.sendWithParams(
      requestType,
      nodeIds,
      params,
      fileKey,
      agentName,
      undefined,
      options
    );
  }

  /** Records a tool call answered without a recorded send. Only a leader keeps the history. */
  startCall(tool: string): CallFinish | undefined {
    return this.bridge?.getActivity().start(tool, { kind: "local" }, null);
  }

  /** Called when a file's plugin socket closes; never on a follower, which holds none. */
  onFileClosed(listener: (fileKey: string) => void): void {
    this.fileClosedListeners.push(listener);
  }

  /** The MCP client's name from `initialize`; every later request carries it to the plugin. */
  setAgentName(raw: unknown): void {
    this.agentName = cleanAgentName(raw);
  }

  /** The keys the bridge saw disconnect; undefined on a follower (ask over RPC). */
  departedKeys(): string[] | undefined {
    return this.bridge?.departedKeys();
  }

  /** The bridge's listing; undefined on a follower (ask over RPC). */
  listConnectedFiles(withSessions = false): ListedFile[] | undefined {
    return this.bridge?.listConnectedFiles(withSessions);
  }

  pingLeader(): Promise<boolean> {
    return this.follower.ping();
  }

  async becomeLeader(): Promise<void> {
    if (this._role === Role.Leader) return;
    const leader = new Leader(this.port, { history: this.options.history });
    try {
      await leader.start();
    } catch (err) {
      leader.stop();
      throw err;
    }
    leader.getBridge().onFileClosed = (fileKey) => {
      for (const listener of this.fileClosedListeners) listener(fileKey);
    };
    this.leader = leader;
    this._role = Role.Leader;
    console.error("Became LEADER");
  }

  becomeFollower(): void {
    if (this._role === Role.Follower) return;
    this.stop();
    this._role = Role.Follower;
    console.error("Became FOLLOWER");
  }

  stop(): void {
    this.leader?.stop();
    this.leader = null;
    this._role = Role.Unknown;
  }
}
