import { INSTANCE_HEADER, INSTANCE_ID } from "./activity.js";
import { afterRelayClosed, withDropAdvice } from "./job-messages.js";
import { withOlderPluginAdvice } from "./older-plugin.js";
import {
  cleanMatchedBy,
  compact,
  errorText,
  GUARDED_RPC_PATH,
  GUARDED_RPC_PATH_0_15_2,
  GUARDED_RPC_PATH_0_19,
  GUARDED_RPC_PATH_0_20,
  isReservedRelayKey,
  PINNED_RPC_PATH,
  pinMismatch,
  RPC_JOBS_PATH,
  withFile,
} from "./types.js";
import type {
  BridgeResponse,
  ConnectedFile,
  ListedFile,
  RPCRequest,
  RPCResponse,
  SendOptions,
} from "./types.js";
import { olderLeaderRefusal, RELAY_FEATURES, requiredFeature } from "./versions.js";

/** Longer than a leader holds any call: 170 s for a tracked tool, 60 s for a get_job wait. */
export const FOLLOWER_RPC_TIMEOUT_MS = 210_000;

/** What a keyed retry an older leader refused must check first: the next leader won't know it. */
const EARLIER_ATTEMPT =
  "If an earlier attempt may have reached Figma (it timed out, or its answer was lost), the new leader does not know it: make sure that run has ended (closing or relaunching the plugin in its window ends it, and any other job there) and that the file open now is the one it ran in, not a copy of it, then inspect the file before retrying.";

/** An error the relay made carries a kind (a plugin's answer never does). */
const tagged = (message: string, errorKind?: string): Error =>
  Object.assign(new Error(message), errorKind ? { errorKind } : {});

/** For a leader that gave no whole answer: fetch's own words would invite a blind retry. */
function noAnswerMessage(requestType: string, err: unknown): string {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  // Node says ECONNREFUSED on the cause; Bun, on the error itself, that or ConnectionRefused.
  if ([cause?.code, code].some((c) => c === "ECONNREFUSED" || c === "ConnectionRefused")) {
    return "The relay leader session is not answering (the AI tool that ran it probably just closed). Nothing was sent to Figma. Another session takes over within seconds: send the call again.";
  }
  return `The connection to the relay leader session ended before it answered this ${requestType} call (${errorText(err)}). ${afterRelayClosed(requestType)}`;
}

/** What an older leader, which lacks a keyed call's route, would have done with it. */
function noJobsRefusal(requestType: string): string {
  const restart =
    "Restart the other relay session (or its MCP client) so both run the same relay version";
  switch (requestType) {
    case "get_job":
      return "The leader relay session is older than this one and can't look up a job by requestKey: it keeps no jobs. Restart the older relay session (or its MCP client) so both run the same relay version, then retry.";
    case "search_design_system":
      return `The leader relay session is older than this one and would drop requestKey. Nothing was sent to Figma. ${restart}, then retry; or send the search without requestKey (it changes nothing).`;
    default:
      return `The leader relay session is older than this one and would drop requestKey, so a retry could run this ${requestType} call twice. This attempt was not sent to Figma. ${restart}. ${EARLIER_ATTEMPT}`;
  }
}

/** The route an older leader lacks, by the release that added what the call needs. */
const GUARDED_PATHS = {
  "0.15.0": GUARDED_RPC_PATH,
  "0.15.2": GUARDED_RPC_PATH_0_15_2,
  "0.19.0": GUARDED_RPC_PATH_0_19,
  "0.20.0": GUARDED_RPC_PATH_0_20,
};

/**
 * The route for a call, and why it is refused if the leader is too old to have that route: such
 * a leader answers 404 before dispatching anything, where its /rpc would drop what it can't read.
 * A newer route also holds what the ones after it are for, so the newest one needed wins.
 */
function routeFor(
  requestType: string,
  params: Record<string, unknown> | undefined,
  pinned: boolean
): { path: string; refusal?: string } {
  const keyed = params?.requestKey !== undefined;
  const feature = requiredFeature(requestType, params);
  if (feature) {
    const refusal = `${olderLeaderRefusal(feature)}${keyed ? ` ${EARLIER_ATTEMPT}` : ""}`;
    return { path: GUARDED_PATHS[RELAY_FEATURES[feature].since], refusal };
  }
  if (keyed) return { path: RPC_JOBS_PATH, refusal: noJobsRefusal(requestType) };
  if (requestType === "get_job" || requestType === "cancel_job") {
    const refusal = `The leader relay session is older than this one and doesn't know ${requestType}; nothing was sent to Figma. Restart the other session (or this MCP client) so both run the same relay version.`;
    return { path: RPC_JOBS_PATH, refusal };
  }
  if (pinned) {
    const refusal =
      "Not sent: the relay leader is older and cannot hold this request to the plugin session that answered this call's first request, so it could reach a copy of the file. Restart the relay so a current leader takes over, then call the tool again.";
    return { path: PINNED_RPC_PATH, refusal };
  }
  return { path: "/rpc" };
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Forwards this process's tool calls to the leader over HTTP. */
export class Follower {
  constructor(private leaderUrl: string) {}

  private post(path: string, request: RPCRequest, timeoutMs: number): Promise<Response> {
    return fetch(`${this.leaderUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: INSTANCE_ID },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  send(requestType: string, nodeIds?: string[], fileKey?: string): Promise<BridgeResponse> {
    return this.sendWithParams(requestType, nodeIds, undefined, fileKey);
  }

  /** Resolves with the plugin's data; rejects with the leader's error or a transport failure. */
  async sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    agent?: string,
    options: SendOptions = {}
  ): Promise<BridgeResponse> {
    const { session, storedOnly, historyAs, storedJobOf } = options;
    const pinned = session !== undefined;
    // A reserved key is sent exact, so an older leader refuses it rather than forgive it onto the
    // only open file; `exactForKey` tells a current leader, which knows these keys, why.
    const reserved = fileKey !== undefined && isReservedRelayKey(fileKey.trim());
    const exact = options.exact || pinned;
    const request: RPCRequest = compact({
      tool: requestType,
      jobs: true,
      nodeIds: nodeIds?.length ? nodeIds : undefined,
      params: params && Object.keys(params).length > 0 ? params : undefined,
      // Blank included: the leader refuses a blank key rather than read it as omitted.
      fileKey,
      agent: agent || undefined,
      exact: exact || reserved || undefined,
      exactForKey: (!exact && reserved) || undefined,
      session,
      storedOnly: storedOnly || undefined,
      historyAs,
      storedJobOf,
    });
    const route = routeFor(requestType, params, pinned);
    const response = await this.post(route.path, request, FOLLOWER_RPC_TIMEOUT_MS).catch((err) => {
      const timedOut = ["TimeoutError", "AbortError"].includes(err?.name);
      throw tagged(noAnswerMessage(requestType, err), timedOut ? "timeout" : "not-connected");
    });
    if (route.refusal && response.status === 404) throw tagged(route.refusal, "validation");
    if (!response.ok) {
      // A 400's body names the offending field (#35).
      const body = (await response.json().catch(() => null)) as RPCResponse | null;
      const kind = response.status === 400 ? "validation" : undefined;
      throw tagged(body?.error ?? `Leader returned status ${response.status}`, kind);
    }
    // A 200 means the call is over, so an answer cut off on its way may be of an edit made.
    const answer = (await response.json().catch((err: unknown) => {
      throw tagged(noAnswerMessage(requestType, err), "not-connected");
    })) as RPCResponse;

    const answeredBy = compact({
      fileKey: answer.fileKey || undefined,
      fileName: answer.fileName,
      session: text(answer.session),
      matchedBy: cleanMatchedBy(answer.matchedBy),
    });
    const reply = { type: requestType, requestId: "" };
    const code = text(answer.code);
    if (answer.error) {
      // A lookup's refusal is its answer, as the bridge gives it locally.
      if (storedOnly) return { ...reply, error: answer.error, ...compact({ code }), ...answeredBy };
      // An older leader adds no advice and passes no code; each side adds the advice once.
      const advised = withOlderPluginAdvice(answer.error, code, requestType);
      const failure = tagged(withDropAdvice(advised, code, requestType), answer.errorKind);
      throw withFile(Object.assign(failure, code ? { code } : {}), {
        ...answer,
        matchedBy: answeredBy.matchedBy,
      });
    }
    // Whatever the leader is, a pinned answer counts only from exactly that key and session.
    const mismatch = pinned ? pinMismatch(answeredBy, fileKey ?? "", session) : undefined;
    if (mismatch) throw new Error(mismatch);
    const notice = answer.notice || undefined;
    return { ...reply, data: answer.data, ...compact({ notice }), ...answeredBy };
  }

  async listConnectedFiles(): Promise<ConnectedFile[]> {
    return (await this.listFiles()).files;
  }

  /**
   * Connected files, the leader's version and the keys it saw disconnect within the hour (both
   * absent from a leader too old to send them). `sessions` adds each file's plugin session.
   */
  async listFiles({ sessions = false }: { sessions?: boolean } = {}): Promise<{
    files: ListedFile[];
    serverVersion?: string;
    departedKeys?: string[];
  }> {
    const request = { tool: "list_files", ...(sessions ? { sessions } : {}) };
    const response = await this.post("/rpc", request, 5_000);
    if (!response.ok) throw new Error(`Leader returned status ${response.status}`);
    const answer = (await response.json()) as RPCResponse;
    if (answer.error) throw new Error(answer.error);
    const { serverVersion, departedKeys } = answer;
    const files = ((answer.data as ListedFile[]) ?? []).map(({ session, ...file }) =>
      compact({ ...file, session: sessions ? text(session) : undefined })
    );
    return compact({
      files,
      serverVersion: serverVersion || undefined,
      departedKeys: Array.isArray(departedKeys)
        ? departedKeys.filter((key) => typeof key === "string")
        : undefined,
    });
  }

  /** An identified heartbeat: whether a healthy leader answers. */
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
