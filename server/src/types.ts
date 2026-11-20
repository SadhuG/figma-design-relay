/**
 * The interface the HTTP server binds. Loopback only, and deliberately the
 * literal address rather than the name "localhost": /rpc drives every tool,
 * run_script included, with no authentication, so reaching it must require
 * already being on this machine. Followers and the election dial 127.0.0.1 to
 * match — resolving "localhost" can yield ::1 first, which nothing listens on.
 */
export const LOOPBACK_HOST = "127.0.0.1";

/**
 * The leader's RPC route for calls carrying a requestKey: `/rpc` under another name. A leader
 * from before jobs answers it 404 before dispatching anything, where its `/rpc` would strip the
 * key and let a retry run twice.
 */
export const RPC_JOBS_PATH = "/rpc/jobs";

export interface BridgeRequest {
  type: string;
  requestId: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  /** The calling MCP client's name, for the plugin panel only (see agent.ts). */
  agent?: string;
  /**
   * How long the relay waits for the answer. An untracked editing call still queued in the
   * plugin 10 s before it runs out is refused there, so it never runs after the relay gave up.
   */
  waitBudgetMs?: number;
  /**
   * When the relay stops waiting for an untracked call, in epoch ms, stamped as it is sent. The
   * plugin refuses to start an editing call 10 s before then, whether it waited in its queue or
   * reached Figma late because Figma was busy; a budget counted from arrival can't see that.
   */
  deadlineAt?: number;
  /**
   * A tracked job's latest start, in epoch ms: the 60-minute cap from when it was sent. The
   * plugin refuses to start it from 10 s before, answering "Not run ... Nothing was changed".
   */
  startBy?: number;
}

export interface BridgeResponse {
  type: string;
  requestId: string;
  data?: unknown;
  error?: string;
  /** Set when the relay chose a different file than the fileKey named. */
  notice?: string;
  /**
   * A failed or cancelled tracked job's change record, from the plugin (each id list capped at
   * 2,000). The error text names only the first 20 ids; get_job shows this in full.
   */
  changes?: unknown;
}

export interface RPCRequest {
  tool: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  fileKey?: string;
  /** The follower's MCP client name. Untrusted: the leader cleans it with cleanAgentName. */
  agent?: unknown;
}

export interface RPCResponse {
  data?: unknown;
  error?: string;
  notice?: string;
  /** `list_files` only: the leader's version, since plugins are connected to the leader. */
  serverVersion?: string;
}

/** The Figma editor a plugin instance runs in, as `figma.editorType` reports it. */
export type EditorType = "figma" | "figjam" | "slides" | "dev";

export const EDITOR_TYPES: readonly EditorType[] = ["figma", "figjam", "slides", "dev"];

export interface ConnectedFile {
  fileKey: string;
  fileName: string;
  /** Absent when the plugin predates phase 6 or sent a value this server does not know. */
  editorType?: EditorType;
  /** Absent when the plugin predates 0.12.0. */
  pluginVersion?: string;
  /** `stable`, or `dev:<slot>:<port>` for a Dev slot build. Absent on older plugins. */
  build?: string;
  /** False when the key lasts only this plugin run (view-only file, or a second window). */
  durable?: boolean;
  /** With `durable: false`: a second window or duplicate, or a file that cannot be written. */
  keyReason?: "duplicate" | "readonly";
}

export enum Role {
  Unknown = 0,
  Leader = 1,
  Follower = 2,
}
