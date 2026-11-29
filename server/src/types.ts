/**
 * The interface the HTTP server binds. Loopback only, and deliberately the
 * literal address rather than the name "localhost": /rpc drives every tool,
 * run_script included, with no authentication, so reaching it must require
 * already being on this machine. Followers and the election dial 127.0.0.1 to
 * match — resolving "localhost" can yield ::1 first, which nothing listens on.
 */
export const LOOPBACK_HOST = "127.0.0.1";

export interface BridgeRequest {
  type: string;
  requestId: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  /** The calling MCP client's name, for the plugin panel only (see agent.ts). */
  agent?: string;
}

export interface BridgeResponse {
  type: string;
  requestId: string;
  data?: unknown;
  error?: string;
  /** Set when the relay chose a different file than the fileKey named. */
  notice?: string;
  /**
   * The connected file that answered, set by the bridge: what a caller labels the result with,
   * and the key to pin its later requests to. Absent on a response that never reached a file.
   */
  fileKey?: string;
  fileName?: string;
}

/**
 * The refusal for a `fileKey` that is present but blank. It names no file, so it must not be
 * read as omitted, which would send the call to whichever file is the only one open.
 */
export const BLANK_FILE_KEY =
  "fileKey is empty. To use the only connected file, omit fileKey; otherwise pass a fileKey from list_files.";

/** Whether a fileKey was passed but names nothing: an empty or whitespace-only string. */
export const isBlankFileKey = (fileKey: unknown): boolean =>
  fileKey !== undefined && (typeof fileKey !== "string" || fileKey.trim() === "");

/** The connected file a request reached. */
export interface FileIdentity {
  fileKey: string;
  fileName: string;
}

/**
 * Marks an error with the file its request reached, as the bridge does for a plugin error, a
 * disconnect or a timeout, so a tool can keep its next requests on that file.
 */
export function withFile<E extends Error>(error: E, file?: Partial<FileIdentity>): E {
  if (file?.fileKey) {
    Object.assign(error, { fileKey: file.fileKey, fileName: file.fileName ?? "" });
  }
  return error;
}

/** The file an error's request reached, when the bridge said; undefined when none was reached. */
export function fileOfError(error: unknown): FileIdentity | undefined {
  const file = error as Partial<FileIdentity> | null;
  return typeof file === "object" && file !== null && typeof file.fileKey === "string"
    ? { fileKey: file.fileKey, fileName: typeof file.fileName === "string" ? file.fileName : "" }
    : undefined;
}

/** How the relay picks the file for one request. */
export interface SendOptions {
  /**
   * Send only to the connected file with exactly this `fileKey`, else refuse: no forgiving
   * lookup. For a tool's requests after its first answer, which name the file that gave it.
   */
  exact?: boolean;
}

export interface RPCRequest {
  tool: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  fileKey?: string;
  /** `SendOptions.exact`, beside the params so it never reaches the plugin. */
  exact?: boolean;
  /** The follower's MCP client name. Untrusted: the leader cleans it with cleanAgentName. */
  agent?: unknown;
}

export interface RPCResponse {
  data?: unknown;
  error?: string;
  notice?: string;
  /** The file that answered (see `BridgeResponse.fileKey`). */
  fileKey?: string;
  fileName?: string;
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
}

export enum Role {
  Unknown = 0,
  Leader = 1,
  Follower = 2,
}
