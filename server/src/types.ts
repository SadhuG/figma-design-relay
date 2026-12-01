/**
 * The interface the HTTP server binds. Loopback only, and deliberately the
 * literal address rather than the name "localhost": /rpc drives every tool,
 * run_script included, with no authentication, so reaching it must require
 * already being on this machine. Followers and the election dial 127.0.0.1 to
 * match — resolving "localhost" can yield ::1 first, which nothing listens on.
 */
export const LOOPBACK_HOST = "127.0.0.1";

/**
 * The follower route for calls whose newer parameters (targetNodeId, use, an image table, a
 * hash) an older leader would strip: added in 0.15, so a 0.14 or older leader answers 404 before
 * dispatching anything. A current leader serves it exactly like `/rpc`.
 */
export const GUARDED_RPC_PATH = "/rpc/v15";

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
}

export interface BridgeResponse {
  type: string;
  requestId: string;
  data?: unknown;
  error?: string;
  /**
   * With `error`, from the plugin: a structured code callers act on instead of the text
   * (`image-missing`: the hash is unknown to Figma, nothing was edited).
   */
  code?: string;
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
  /**
   * With `error`: set when the relay made the error itself (a timeout, a disconnect), so a
   * follower can tell it from a plugin's answer. Absent from leaders older than 0.15.0.
   */
  errorKind?: "timeout" | "not-connected" | "plugin" | "validation";
  /** With `error`: the plugin's structured code (BridgeResponse.code). */
  code?: string;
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
  /** Whether the file holds file_notes entries, as its plugin last said. Absent on older plugins. */
  hasNotes?: boolean;
}

export enum Role {
  Unknown = 0,
  Leader = 1,
  Follower = 2,
}
