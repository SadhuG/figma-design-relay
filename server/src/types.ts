/**
 * The only interface the relay binds, as a literal: /rpc runs every tool, run_script included,
 * unauthenticated, and "localhost" can resolve to ::1, where nothing listens.
 */
export const LOOPBACK_HOST = "127.0.0.1";

// The leader's RPC routes. Each newer one is `/rpc` under a path an older leader answers with 404
// before dispatching anything, where its `/rpc` would silently drop what the route is for.
/** Calls whose newer parameters (targetNodeId, use, an image table, a hash) 0.14 would strip. */
export const GUARDED_RPC_PATH = "/rpc/v15";
/** The same for what 0.15.2 added and 0.15.1 strips. */
export const GUARDED_RPC_PATH_0_15_2 = "/rpc/v15.2";
/** The same for what 0.19.0 added and 0.18 strips. */
export const GUARDED_RPC_PATH_0_19 = "/rpc/v19";
/** The same for what 0.20.0 added and 0.19 strips. */
export const GUARDED_RPC_PATH_0_20 = "/rpc/v20";
/** Calls carrying a requestKey, and the job tools: a leader without jobs could run a retry twice. */
export const RPC_JOBS_PATH = "/rpc/jobs";
/** Requests pinned to a plugin session (`exact` plus `session`). */
export const PINNED_RPC_PATH = "/rpc/pinned";

/** The object without its undefined fields, so optional parts can be written inline. */
export const compact = <T extends object>(fields: T): T =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;

/** The text of anything thrown. */
export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export interface BridgeRequest {
  type: string;
  requestId: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  /** The calling MCP client's name, for the plugin panel only. */
  agent?: string;
  /** How long the relay waits for the answer. */
  waitBudgetMs?: number;
  /** When it stops waiting for an untracked call (epoch ms): the plugin won't start it after. */
  deadlineAt?: number;
  /** A tracked job's latest start (epoch ms). */
  startBy?: number;
}

export interface BridgeResponse {
  type: string;
  requestId: string;
  data?: unknown;
  error?: string;
  /**
   * The plugin's word on an error: "unknown-request-type", "tool-error" (0.13.0), "not-started",
   * "cancelled" (0.14.0) or "image-missing" (0.15.0). Absent from older plugins.
   */
  code?: string;
  /** Set when the relay chose a different file than the fileKey named. */
  notice?: string;
  /** A failed or cancelled job's change record, in full; the error names only the first ids. */
  changes?: unknown;
  /** The file that answered, set by the bridge alone: where a tool's follow-ups must go. */
  fileKey?: string;
  fileName?: string;
  /** The plugin run that answered: a copy of the file can take the key, never the session. */
  session?: string;
  matchedBy?: MatchedBy;
}

/** A blank fileKey names no file; read as omitted it would reach the only open one. */
export const BLANK_FILE_KEY =
  "fileKey is empty. To use the only connected file, omit fileKey; otherwise pass a fileKey from list_files.";

export const isBlankFileKey = (fileKey: unknown): boolean =>
  fileKey !== undefined && (typeof fileKey !== "string" || fileKey.trim() === "");

/** The plugin's session key when Figma hides the real one (plugin/src/ui/panel-state.ts). */
export const SESSION_KEY_PATTERN = /^unsaved-[0-9a-z]{8,9}-[0-9a-z]{1,8}$/;

export const isSessionKey = (value: string): boolean => SESSION_KEY_PATTERN.test(value);

/**
 * A second window's key (plugin/src/main/file-identity.ts): a relay id or a Figma key, then `-w`
 * and four characters. An older plugin piled the suffix on repeated re-keys.
 */
export const WINDOW_KEY_PATTERN =
  /^(?:relay-[0-9a-z]+-[0-9a-z]{8}|[A-Za-z0-9]{20,})(?:-w[0-9a-z]{4})+$/;

export const isWindowKey = (key: string): boolean => WINDOW_KEY_PATTERN.test(key);

/** Names one document or window: never forgiven onto another file, never read as a file's name. */
export const isReservedRelayKey = (key: string): boolean => /^relay-/.test(key) || isWindowKey(key);

/** Made by the relay, so it names no figma.com file and is never a Code Connect mapping key. */
export const isRelayMadeKey = (key: string): boolean =>
  isSessionKey(key) || isReservedRelayKey(key);

const MATCHED_BY = ["key", "name", "only-file", "relaunch"] as const;

/**
 * How the bridge found the file for a request's fileKey; absent with no fileKey. After "name",
 * the caller's text must never be used as a Figma file key.
 */
export type MatchedBy = (typeof MATCHED_BY)[number];

/** A `matchedBy` from the wire, or undefined when it is not one the bridge sends. */
export const cleanMatchedBy = (value: unknown): MatchedBy | undefined =>
  MATCHED_BY.find((known) => known === value);

/** The connected file a request reached. */
export interface FileIdentity {
  fileKey: string;
  fileName: string;
  session?: string;
  matchedBy?: MatchedBy;
}

/** Marks an error with the file its request reached, so a tool can stay on that file. */
export function withFile<E extends Error>(error: E, file?: Partial<FileIdentity>): E {
  const { fileKey, fileName = "", session, matchedBy } = file ?? {};
  if (!fileKey) return error;
  return Object.assign(error, compact({ fileKey, fileName, session, matchedBy }));
}

/** The file an error's request reached, when the bridge said. */
export function fileOfError(error: unknown): FileIdentity | undefined {
  const file = error as Partial<FileIdentity> | null;
  if (typeof file !== "object" || typeof file?.fileKey !== "string") return undefined;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return compact({
    fileKey: file.fileKey,
    fileName: text(file.fileName) ?? "",
    session: text(file.session),
    matchedBy: cleanMatchedBy(file.matchedBy),
  });
}

/**
 * The wire type of a `run_script` that names fonts: an older plugin refuses it before running
 * anything, where it would run `run_script` with the fonts missing.
 */
export const RUN_SCRIPT_FONTS = "run_script_fonts";

/** The MCP tool a wire request type belongs to. */
export const publicToolName = (requestType: string): string =>
  requestType === RUN_SCRIPT_FONTS ? "run_script" : requestType;

/** How the relay picks the file for one request, and records it. */
export interface SendOptions {
  /** Only the file connected under exactly this fileKey, else refuse. */
  exact?: boolean;
  /** Only this plugin run too: a key can pass to a copy of the file. */
  session?: string;
  /** Replaces the default 3-minute wait of an untracked call. */
  timeoutMs?: number;
  /** Answer from the job this requestKey started, or NO_STORED_JOB_CODE; never send. */
  storedOnly?: boolean;
  /** `get_job` by requestKey: only a job of this tool, under exactly this fileKey. */
  storedJobOf?: string;
  /** For a follower from before jobs: it can't follow a `running` answer. */
  noJobTools?: boolean;
  /** `false`: the caller records the outcome itself, or it is the relay's own housekeeping. */
  record?: boolean;
  /** The name recorded in place of the tool's. */
  label?: string;
  /** The tool call this request stands for in the history; `false` on the ones after the first. */
  historyAs?: string | false;
}

/** The error code of a `storedOnly` call whose key has no stored job. */
export const NO_STORED_JOB_CODE = "no-stored-job";

/** Why an answer to a pinned request cannot be used: it came from another key or session. */
export const pinMismatch = (
  answer: { fileKey?: string; session?: string },
  fileKey: string,
  session: string
): string | undefined =>
  answer.fileKey === fileKey.trim() && answer.session === session
    ? undefined
    : `The answer came from ${answer.fileKey === undefined ? "an unnamed file" : `fileKey ${JSON.stringify(answer.fileKey)}`}${answer.session === undefined ? " without a plugin session" : ` (plugin session ${JSON.stringify(answer.session)})`}, not the plugin session of ${JSON.stringify(fileKey)} that answered this call's first request, so it was not used. The file may have been closed and a copy taken its key, or an older relay ignored the pin: check list_files, then call the tool again.`;

/** A follower's call. The options ride beside the params, so they never reach the plugin. */
export interface RPCRequest extends Pick<SendOptions, "exact" | "storedOnly"> {
  tool: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  fileKey?: string;
  /** `exact` was set only because the key is reserved, for a leader before 0.13.0. */
  exactForKey?: boolean;
  // Untrusted: checked by the leader.
  session?: unknown;
  historyAs?: unknown;
  storedJobOf?: unknown;
  agent?: unknown;
  /** The follower has the job tools, so a long call may answer it `running`. */
  jobs?: boolean;
  /** `list_files` only: include each file's plugin session. */
  sessions?: boolean;
}

export interface RPCResponse extends Partial<FileIdentity> {
  data?: unknown;
  error?: string;
  code?: string;
  notice?: string;
  /** Set when the relay made the error itself (0.15.0). */
  errorKind?: "timeout" | "not-connected" | "plugin" | "validation";
  /** `list_files` only: keys of files that disconnected within the hour. */
  departedKeys?: string[];
  /** `list_files` only. */
  serverVersion?: string;
}

export const EDITOR_TYPES = ["figma", "figjam", "slides", "dev"] as const;

/** The Figma editor a plugin runs in, as `figma.editorType` reports it. */
export type EditorType = (typeof EDITOR_TYPES)[number];

/** Every optional field is absent when the plugin predates it. */
export interface ConnectedFile {
  fileKey: string;
  fileName: string;
  editorType?: EditorType;
  pluginVersion?: string;
  /** `stable`, or `dev:<slot>:<port>`. */
  build?: string;
  /** False when the key lasts only this plugin run. */
  durable?: boolean;
  /** With `durable: false`: a second window or copy, or a file that cannot be written. */
  keyReason?: "duplicate" | "readonly";
  hasNotes?: boolean;
}

/** A connected file in an internal listing: list_files never shows the session. */
export interface ListedFile extends ConnectedFile {
  session?: string;
}

export enum Role {
  Unknown = 0,
  Leader = 1,
  Follower = 2,
}
