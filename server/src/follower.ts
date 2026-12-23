import { INSTANCE_HEADER, INSTANCE_ID } from "./activity.js";
import { afterRelayClosed, withDropAdvice } from "./bridge.js";
import { withOlderPluginAdvice } from "./older-plugin.js";
import {
  cleanMatchedBy,
  GUARDED_RPC_PATH,
  GUARDED_RPC_PATH_0_15_2,
  isReservedRelayKey,
  PINNED_RPC_PATH,
  RPC_JOBS_PATH,
  pinMismatch,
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
import { olderLeaderRefusal, requiredFeature } from "./versions.js";

/**
 * How long a follower waits for the leader. It must outlast the longest a leader holds a call:
 * the 170 s wait limit on a tracked tool, or a `get_job` waitMs of up to 60 s.
 */
export const FOLLOWER_RPC_TIMEOUT_MS = 210_000;

/**
 * Params only a leader with jobs understands. An older leader's validation drops them without a
 * word, so a keyed retry through it would run the call again.
 */
const JOB_ONLY_PARAMS = ["requestKey"] as const;

/** What a keyed retry an older leader refused must check first: the next leader won't know it. */
const EARLIER_ATTEMPT =
  "If an earlier attempt may have reached Figma (it timed out, or its answer was lost), the new leader does not know it: make sure that run has ended (closing or relaunching the plugin in its window ends it, and any other job there) and that the file open now is the one it ran in, not a copy of it, then inspect the file before retrying.";

/**
 * The error for a call whose leader gave no answer, or only part of one. fetch's own words ("fetch failed") say
 * nothing of what an edit under way still does, and invite a blind retry.
 */
function noAnswerMessage(requestType: string, err: unknown): string {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  // Node says ECONNREFUSED on the cause; Bun, on the error itself, that or ConnectionRefused.
  if ([cause?.code, code].some((c) => c === "ECONNREFUSED" || c === "ConnectionRefused")) {
    return "The relay leader session is not answering (the AI tool that ran it probably just closed). Nothing was sent to Figma. Another session takes over within seconds: send the call again.";
  }
  const why = err instanceof Error ? err.message : String(err);
  return `The connection to the relay leader session ended before it answered this ${requestType} call (${why}). ${afterRelayClosed(requestType)}`;
}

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
    const rpcReq: RPCRequest = { tool: requestType, jobs: true };
    if (nodeIds && nodeIds.length > 0) rpcReq.nodeIds = nodeIds;
    if (params && Object.keys(params).length > 0) rpcReq.params = params;
    // Sent whenever given, blank included: the leader refuses a blank key rather than read it
    // as omitted.
    if (fileKey !== undefined) rpcReq.fileKey = fileKey;
    if (agent) rpcReq.agent = agent;
    // A reserved key (`relay-…`, `…-w…`) names one document or window. Sent exact, so an older
    // leader that would forgive an unknown key onto the only open file refuses it instead. A
    // current leader knows these keys, and applies its own rules when `exactForKey` says why.
    if (options.exact || options.session !== undefined) {
      // A session pins the call, and a pin holds only on an exact call.
      rpcReq.exact = true;
    } else if (fileKey !== undefined && isReservedRelayKey(fileKey.trim())) {
      rpcReq.exact = true;
      rpcReq.exactForKey = true;
    }
    if (options.session !== undefined) rpcReq.session = options.session;
    if (options.storedOnly) rpcReq.storedOnly = true;
    if (options.historyAs !== undefined) rpcReq.historyAs = options.historyAs;
    if (options.storedJobOf !== undefined) rpcReq.storedJobOf = options.storedJobOf;
    // A request pinned to a session goes only to the route that enforces the pin: an older
    // leader (elected mid-batch) ignores `session` on /rpc and could answer from a copy.
    const pinned = options.session !== undefined;

    // Errors the relay made carry `errorKind` (a plugin's answer never does), so a caller can
    // tell an unknown outcome (timeout, lost connection) from a refusal.
    const tagged = (message: string, errorKind?: string): Error =>
      Object.assign(new Error(message), errorKind ? { errorKind } : {});
    // A call with a newer parameter goes on the 0.15 route: a leader that swapped in older than
    // 0.15 answers 404 there before dispatching, where its `/rpc` would strip the parameter.
    const feature = requiredFeature(requestType, params);
    // A keyed call travels on the jobs route, which a leader without jobs refuses (404) before
    // dispatching: checked by the request itself, so a leader change in between can't slip by.
    // A leader with jobs also enforces a pin there, so a keyed call that is pinned goes there too.
    // So do the job tools: an older leader would pass cancel_job on to a plugin that obeys it.
    const jobOnly = JOB_ONLY_PARAMS.find((name) => params?.[name] !== undefined);
    const jobTool = requestType === "get_job" || requestType === "cancel_job";
    // The 0.15 route comes first: a leader that serves it also has jobs and holds a pin there.
    const route = feature
      ? feature === "sideStrokes" || feature === "screenshotOverwrite"
        ? GUARDED_RPC_PATH_0_15_2
        : GUARDED_RPC_PATH
      : jobOnly || jobTool
        ? RPC_JOBS_PATH
        : pinned
          ? PINNED_RPC_PATH
          : "/rpc";
    const response = await fetch(`${this.leaderUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: INSTANCE_ID },
      body: JSON.stringify(rpcReq),
      signal: AbortSignal.timeout(FOLLOWER_RPC_TIMEOUT_MS),
    }).catch((err: unknown) => {
      const name = (err as { name?: unknown } | null)?.name;
      throw tagged(
        noAnswerMessage(requestType, err),
        name === "TimeoutError" || name === "AbortError" ? "timeout" : "not-connected"
      );
    });
    if (feature && response.status === 404) {
      // Refused before dispatch, so a caller may act on it (create_image sends plain bytes).
      const keyed = jobOnly !== undefined ? ` ${EARLIER_ATTEMPT}` : "";
      throw tagged(`${olderLeaderRefusal(feature)}${keyed}`, "validation");
    }
    if (jobOnly !== undefined && response.status === 404) {
      const restart =
        "Restart the other relay session (or its MCP client) so both run the same relay version";
      // get_job by requestKey is a lookup, not a call that could run twice; never a list either.
      // An older leader has no jobs at all, so get_job is no way round it: only a restart is.
      throw tagged(
        requestType === "get_job"
          ? `The leader relay session is older than this one and can't look up a job by requestKey: it keeps no jobs. Restart the older relay session (or its MCP client) so both run the same relay version, then retry.`
          : requestType === "search_design_system"
            ? `The leader relay session is older than this one and would drop ${jobOnly}. Nothing was sent to Figma. ${restart}, then retry; or send the search without ${jobOnly} (it changes nothing).`
            : `The leader relay session is older than this one and would drop ${jobOnly}, so a retry could run this ${requestType} call twice. This attempt was not sent to Figma. ${restart}. ${EARLIER_ATTEMPT}`,
        "validation"
      );
    }

    if (jobTool && response.status === 404) {
      throw tagged(
        `The leader relay session is older than this one and doesn't know ${requestType}; nothing was sent to Figma. Restart the other session (or this MCP client) so both run the same relay version.`,
        "validation"
      );
    }

    if (pinned && response.status === 404) {
      throw tagged(
        "Not sent: the relay leader is older and cannot hold this request to the plugin session that answered this call's first request, so it could reach a copy of the file. Restart the relay so a current leader takes over, then call the tool again.",
        "validation"
      );
    }

    if (!response.ok) {
      // The leader answers validation failures with a 400 whose body names the
      // offending field — surface it instead of a bare status code (#35).
      const body = (await response.json().catch(() => null)) as RPCResponse | null;
      throw tagged(
        body?.error ?? `Leader returned status ${response.status}`,
        response.status === 400 ? "validation" : undefined
      );
    }

    // The leader answers 200 only once the call is over, so an answer cut off on its way here may
    // be that of an edit already made.
    const rpcResp = (await response.json().catch((err: unknown) => {
      throw tagged(noAnswerMessage(requestType, err), "not-connected");
    })) as RPCResponse;

    // The file that answered, on a result and on a stored error alike.
    const matchedBy = cleanMatchedBy(rpcResp.matchedBy);
    const answeredBy = {
      ...(rpcResp.fileKey ? { fileKey: rpcResp.fileKey } : {}),
      ...(rpcResp.fileName !== undefined ? { fileName: rpcResp.fileName } : {}),
      ...(typeof rpcResp.session === "string" ? { session: rpcResp.session } : {}),
      ...(matchedBy ? { matchedBy } : {}),
    };

    // A storedOnly call is a lookup: "no stored job", a job that failed and a requestKey used
    // for another call are all its answer, so they come back as the bridge gives them locally.
    // Only a lookup that got no answer throws.
    if (options.storedOnly && rpcResp.error) {
      return {
        type: requestType,
        requestId: "",
        error: rpcResp.error,
        ...(typeof rpcResp.code === "string" ? { code: rpcResp.code } : {}),
        ...answeredBy,
      };
    }

    if (rpcResp.error) {
      // An older leader adds no advice (to relaunch, or on what a dropped connection leaves
      // running) and passes no code: the follower adds it here, once, whichever side adds it.
      const code = typeof rpcResp.code === "string" ? rpcResp.code : undefined;
      const error = withDropAdvice(
        withOlderPluginAdvice(rpcResp.error, code, requestType),
        code,
        requestType
      );
      // Names the file the request reached, when the leader said, as the bridge does locally.
      // The plugin's structured code (image-missing) rides along for the caller to act on.
      const failure = Object.assign(tagged(error, rpcResp.errorKind), code ? { code } : {});
      throw withFile(failure, {
        ...rpcResp,
        matchedBy,
      });
    }

    // Whatever the leader is, a pinned answer is used only from exactly that key and session.
    if (pinned) {
      const session = typeof rpcResp.session === "string" ? rpcResp.session : undefined;
      const mismatch = pinMismatch(
        { fileKey: rpcResp.fileKey, session },
        fileKey ?? "",
        options.session!
      );
      if (mismatch) throw new Error(mismatch);
    }

    return {
      type: requestType,
      requestId: "",
      data: rpcResp.data,
      ...(rpcResp.notice ? { notice: rpcResp.notice } : {}),
      ...answeredBy,
    };
  }

  /** Fetch public connected-file identities via RPC, counting this process as a follower caller. */
  async listConnectedFiles(): Promise<ConnectedFile[]> {
    return (await this.listFiles()).files;
  }

  /**
   * Connected files plus the leader's version (absent from a leader that predates it). With
   * `sessions`, each file also carries its plugin session (an internal listing; an older leader
   * leaves them out, and a session that is not a string is dropped).
   */
  async listFiles(options: { sessions?: boolean } = {}): Promise<{
    files: ListedFile[];
    serverVersion?: string;
    /** Keys the leader saw disconnect within the hour (absent from an older leader). */
    departedKeys?: string[];
  }> {
    const request: RPCRequest = {
      tool: "list_files",
      ...(options.sessions ? { sessions: true } : {}),
    };
    const response = await fetch(`${this.leaderUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [INSTANCE_HEADER]: INSTANCE_ID },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(5_000),
    });

    if (!response.ok) {
      throw new Error(`Leader returned status ${response.status}`);
    }

    const rpcResp = (await response.json()) as RPCResponse;
    if (rpcResp.error) {
      throw new Error(rpcResp.error);
    }

    const files = ((rpcResp.data as ListedFile[]) ?? []).map((file) => {
      const { session, ...rest } = file;
      return options.sessions && typeof session === "string" ? { ...rest, session } : rest;
    });
    return {
      files,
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
