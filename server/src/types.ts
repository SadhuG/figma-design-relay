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

/** The same for parameters added in 0.15.1 (stroke weights per side), which 0.15.0 strips. */
export const GUARDED_RPC_PATH_0_15_1 = "/rpc/v15.1";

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
  /**
   * On an error from a plugin from 0.13.0 on: `"unknown-request-type"` when its dispatcher
   * refused the request type, `"tool-error"` otherwise. From 0.14.0, `"not-started"` when the
   * plugin refused to start the call (its work never began), and `"cancelled"` when its script
   * guard stopped a cancelled script. Absent from older plugins. Release
   * 0.15.0 adds `"image-missing"`: Figma has no image with the hash sent; nothing was edited.
   */
  code?: string;
  /** Set when the relay chose a different file than the fileKey named. */
  notice?: string;
  /**
   * A failed or cancelled tracked job's change record, from the plugin (each id list capped at
   * 2,000). The error text names only the first 20 ids; get_job shows this in full.
   */
  changes?: unknown;
  /**
   * The connected file that answered, set by the bridge: what a caller labels the result with,
   * and the key to pin its later requests to. Absent on a response that never reached a file.
   */
  fileKey?: string;
  fileName?: string;
  /**
   * The plugin session (one per plugin run) of the connection that answered; absent on older
   * plugins. A key can pass to another session (a copy holding the same stored id), so a
   * follow-up pins this too.
   */
  session?: string;
  /**
   * How the bridge found that file for the request's fileKey; absent with no fileKey. With
   * `"name"`, the text given was the file's name and must never be used as a Figma file key.
   */
  matchedBy?: MatchedBy;
}

/**
 * The refusal for a `fileKey` that is present but blank. It names no file, so it must not be
 * read as omitted, which would send the call to whichever file is the only one open.
 */
export const BLANK_FILE_KEY =
  "fileKey is empty. To use the only connected file, omit fileKey; otherwise pass a fileKey from list_files.";

/**
 * The session keys the plugin generates when Figma hides the real file key
 * (`generateFallbackFileKey` in `plugin/src/main/code.ts`): `unsaved-`, the time in base 36
 * (8 characters today, 9 from about 2059), `-`, and up to 8 random base-36 characters. Only
 * this shape is a session key; a file merely named "unsaved-draft" is a name.
 */
export const SESSION_KEY_PATTERN = /^unsaved-[0-9a-z]{8,9}-[0-9a-z]{1,8}$/;

/** Whether a string is one of the plugin's generated session keys. */
export const isSessionKey = (value: string): boolean => SESSION_KEY_PATTERN.test(value);

/**
 * A second window's session key as the plugin generates it (`createFileIdentity().rekey` in
 * plugin/src/main/file-identity.ts): the document's key, then `-w` and four base36 characters.
 * The document's key is a stored relay id (`relay-<base36 time>-<8 base36>`, as `newRelayId`
 * makes it) or a Figma file key (20+ letters and digits). An older plugin re-keyed twice piled
 * the suffix (`…-wab12-wcd34`), so one or more suffixes match. A durable `relay-…` key alone is
 * NOT a window key, and neither is a session key (`SESSION_KEY_PATTERN`).
 */
export const WINDOW_KEY_PATTERN =
  /^(?:relay-[0-9a-z]+-[0-9a-z]{8}|[A-Za-z0-9]{20,})(?:-w[0-9a-z]{4})+$/;

/** Whether a key is a second window's generated session key: exact-only, never rerouted. */
export const isWindowKey = (key: string): boolean => WINDOW_KEY_PATTERN.test(key);

/**
 * Whether a key is reserved to name one relay document or window: a `relay-…` key or a second
 * window's `…-w…` key. Never forgiven onto another file and never read as a file's name, even
 * when an open file is displayed under exactly that text (the bridge's `matchFile` and Code
 * Connect's filter both check this before any name match). An `unsaved-` session key is not
 * reserved this way: an open file may be named like one.
 */
export const isReservedRelayKey = (key: string): boolean => /^relay-/.test(key) || isWindowKey(key);

/**
 * Whether a key is one the relay made rather than a Figma file key: an `unsaved-` session key,
 * a stored `relay-…` id (durable or view-only), or a second window's `…-w…` key. None names a
 * figma.com file, so none is ever a Code Connect mapping key or forgiven onto another file.
 */
export const isRelayMadeKey = (key: string): boolean =>
  isSessionKey(key) || /^relay-/.test(key) || isWindowKey(key);

/** Whether a fileKey was passed but names nothing: an empty or whitespace-only string. */
export const isBlankFileKey = (fileKey: unknown): boolean =>
  fileKey !== undefined && (typeof fileKey !== "string" || fileKey.trim() === "");

/**
 * How the bridge found the file for a request's fileKey: `key` exactly, a file's `name`, the
 * `only-file` open for a key it did not know, or the likely `relaunch` of a departed file.
 * A caller needs it to tell whether its text was a key or a name.
 */
export type MatchedBy = "key" | "name" | "only-file" | "relaunch";

/** The connected file a request reached. */
export interface FileIdentity {
  fileKey: string;
  fileName: string;
  /** The answering connection's plugin session, when the plugin sent one. */
  session?: string;
  matchedBy?: MatchedBy;
}

/**
 * Marks an error with the file its request reached, as the bridge does for a plugin error, a
 * disconnect or a timeout, so a tool can keep its next requests on that file.
 */
export function withFile<E extends Error>(error: E, file?: Partial<FileIdentity>): E {
  if (file?.fileKey) {
    Object.assign(error, {
      fileKey: file.fileKey,
      fileName: file.fileName ?? "",
      ...(typeof file.session === "string" ? { session: file.session } : {}),
      ...(file.matchedBy ? { matchedBy: file.matchedBy } : {}),
    });
  }
  return error;
}

const MATCHED_BY: readonly MatchedBy[] = ["key", "name", "only-file", "relaunch"];

/** A `matchedBy` value from the wire, or undefined when it is not one the bridge sends. */
export const cleanMatchedBy = (value: unknown): MatchedBy | undefined =>
  MATCHED_BY.find((known) => known === value);

/** The file an error's request reached, when the bridge said; undefined when none was reached. */
export function fileOfError(error: unknown): FileIdentity | undefined {
  const file = error as Partial<FileIdentity> | null;
  if (typeof file !== "object" || file === null || typeof file.fileKey !== "string") {
    return undefined;
  }
  const matchedBy = cleanMatchedBy(file.matchedBy);
  return {
    fileKey: file.fileKey,
    fileName: typeof file.fileName === "string" ? file.fileName : "",
    ...(typeof file.session === "string" ? { session: file.session } : {}),
    ...(matchedBy ? { matchedBy } : {}),
  };
}

/**
 * The wire request type for a `run_script` call that names fonts to preload. A plugin before
 * 0.13.0 runs `run_script` without reading `fonts`, and a 0.12 leader's validation strips them,
 * so a script that needs its fonts could edit with them missing. Under this type an older plugin
 * refuses before running anything ("Unknown request type"), and an older leader forwards it
 * untouched. A current leader validates it with `run_script`'s schema.
 */
export const RUN_SCRIPT_FONTS = "run_script_fonts";

/** The MCP tool a wire request type belongs to, as the dashboard should name it. */
export const publicToolName = (requestType: string): string =>
  requestType === RUN_SCRIPT_FONTS ? "run_script" : requestType;

/** How the relay picks the file for one request. */
export interface SendOptions {
  /**
   * Send only to the connected file with exactly this `fileKey`, else refuse: no forgiving
   * lookup. For a tool's requests after its first answer, which name the file that gave it.
   */
  exact?: boolean;
  /**
   * With `exact`: the plugin session that gave the first answer. A connection for the key under
   * another session (the original closed and a copy took its key) is refused.
   */
  session?: string;
  /** Replaces the default 3-minute wait of an untracked call (a job tool waits its own limit). */
  timeoutMs?: number;
  /**
   * A keyed retry to exactly this key: answered only from the stored job (a duplicate or a
   * refusal, labelled with the key its run is on now), never sent to Figma. With no such job
   * the answer is an error with code NO_STORED_JOB_CODE. An older leader ignores it and sends.
   */
  storedOnly?: boolean;
  /**
   * `get_job` by requestKey only: a tool asking for the job its own call started. Only a job of
   * this tool under exactly this fileKey is answered (else `none`), so no other job is shown or
   * marked read. A leader that predates it has no jobs, and refuses the lookup.
   */
  storedJobOf?: string;
  /**
   * Set by the leader for a follower from before jobs: it can't follow a `running` answer, so it
   * waits the full limit and then gets an error that says how to go on.
   */
  noJobTools?: boolean;
  /**
   * `false` keeps a leader's own send out of the activity log and call history: the caller
   * records the call's outcome itself, or it is the relay's housekeeping. A follower's calls are
   * recorded by the leader whatever it says.
   */
  record?: boolean;
  /** The name recorded in place of the tool's: a follower's unvalidated name is bounded first. */
  label?: string;
  /**
   * The tool call this request is part of, for the call history (one outcome per call): the
   * tool's name on the request that stands for the call, `false` on the ones after it
   * (get_design_context's screenshot, save_screenshots' later items). The activity list still
   * shows every request under its own name.
   */
  historyAs?: string | false;
}

/** The error code of a `storedOnly` call whose key has no stored job: nothing was sent. */
export const NO_STORED_JOB_CODE = "no-stored-job";

/**
 * The leader route for a request pinned to a plugin session (`exact` plus `session`). An older
 * leader serves only `/rpc` and ignores `session` there, so a pinned request never goes to
 * `/rpc`: on a leader without this route it fails (404) instead of reaching a copy of the file.
 */
export const PINNED_RPC_PATH = "/rpc/pinned";

/**
 * Why an answer to a request pinned to `fileKey` and `session` cannot be used; undefined when
 * it came from exactly that key and session. Checked before anything is taken from the answer,
 * whatever routed it: a leader that ignored the pin may have answered from a copy.
 */
export const pinMismatch = (
  answer: { fileKey?: string; session?: string },
  fileKey: string,
  session: string
): string | undefined =>
  answer.fileKey === fileKey.trim() && answer.session === session
    ? undefined
    : `The answer came from ${answer.fileKey === undefined ? "an unnamed file" : `fileKey ${JSON.stringify(answer.fileKey)}`}${answer.session === undefined ? " without a plugin session" : ` (plugin session ${JSON.stringify(answer.session)})`}, not the plugin session of ${JSON.stringify(fileKey)} that answered this call's first request, so it was not used. The file may have been closed and a copy taken its key, or an older relay ignored the pin: check list_files, then call the tool again.`;

export interface RPCRequest {
  tool: string;
  nodeIds?: string[];
  params?: Record<string, unknown>;
  fileKey?: string;
  /** `SendOptions.exact`, beside the params so it never reaches the plugin. */
  exact?: boolean;
  /**
   * `exact` was set only because the key is a reserved one (`isReservedRelayKey`), for a leader
   * before 0.13.0. A current leader routes the request as if it were its own, so a follower's
   * call and the leader's get the same answer.
   */
  exactForKey?: boolean;
  /** `SendOptions.session`, beside the params like `exact`. Untrusted: a plain token or dropped. */
  session?: unknown;
  /** `SendOptions.storedOnly`, beside the params like `exact`. */
  storedOnly?: boolean;
  /** `SendOptions.historyAs`, beside the params like `exact`. Untrusted: a tool's name or `false`. */
  historyAs?: unknown;
  /** `SendOptions.storedJobOf`, beside the params like `exact`. */
  storedJobOf?: unknown;
  /** The follower has the job tools (0.14.0 on), so a long call may answer it `running`. */
  jobs?: boolean;
  /** The follower's MCP client name. Untrusted: the leader cleans it with cleanAgentName. */
  agent?: unknown;
  /** `list_files` only: true asks for each file's plugin session (an internal listing). */
  sessions?: boolean;
}

export interface RPCResponse {
  data?: unknown;
  error?: string;
  /** The plugin's error code (see `BridgeResponse.code`); absent from an older leader. */
  code?: string;
  notice?: string;
  /**
   * With `error`: set when the relay made the error itself (a timeout, a disconnect), so a
   * follower can tell it from a plugin's answer. Absent from leaders older than 0.15.0.
   */
  errorKind?: "timeout" | "not-connected" | "plugin" | "validation";
  /** The file that answered (see `BridgeResponse.fileKey`). */
  fileKey?: string;
  fileName?: string;
  /** The plugin session that answered (see `BridgeResponse.session`). */
  session?: string;
  /** See `BridgeResponse.matchedBy`. */
  matchedBy?: MatchedBy;
  /** `list_files` only: keys of files the bridge saw disconnect within the hour. */
  departedKeys?: string[];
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

/**
 * A connected file in an internal listing, with its plugin session when the plugin sent one: a
 * tool that dispatches against the listing pins each request to it. list_files never shows it.
 */
export interface ListedFile extends ConnectedFile {
  session?: string;
}

export enum Role {
  Unknown = 0,
  Leader = 1,
  Follower = 2,
}
