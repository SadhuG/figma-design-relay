import http from "node:http";
import type { AddressInfo } from "node:net";
import type { z } from "zod";
import {
  ACTIVITY_LIMIT,
  ActivityLog,
  FollowerRegistry,
  INSTANCE_HEADER,
  readInstance,
} from "./activity.js";
import type { CallOrigin } from "./activity.js";
import { cleanAgentName } from "./agent.js";
import { Bridge } from "./bridge.js";
import { localErrorKind } from "./call-record.js";
import { SERIALIZER_FILE, serveDashboard } from "./dashboard-http.js";
import type { RelayStatus } from "./dashboard-http.js";
import type { CallHistory } from "./history.js";
import { LOCAL_TOOLS, withoutJobTools } from "./job-messages.js";
import { rpcHistoryAs, rpcToolLabel, validateRpc, type toolInputSchemas } from "./schema.js";
import { sameFileSender } from "./same-file.js";
import { executeSaveScreenshots } from "./save-files.js";
import {
  BLANK_FILE_KEY,
  errorText,
  fileOfError,
  GUARDED_RPC_PATH,
  GUARDED_RPC_PATH_0_15_2,
  GUARDED_RPC_PATH_0_19,
  GUARDED_RPC_PATH_0_20,
  isBlankFileKey,
  isReservedRelayKey,
  LOOPBACK_HOST,
  PINNED_RPC_PATH,
  RPC_JOBS_PATH,
} from "./types.js";
import type { RPCRequest, RPCResponse } from "./types.js";
import { VERSION } from "./version.js";

/** Followers age out without a request, so the plugin panel's count is rechecked this often. */
const FOLLOWER_RECHECK_MS = 5_000;

const RPC_PATHS = [
  "/rpc",
  GUARDED_RPC_PATH,
  GUARDED_RPC_PATH_0_15_2,
  GUARDED_RPC_PATH_0_19,
  GUARDED_RPC_PATH_0_20,
  PINNED_RPC_PATH,
  RPC_JOBS_PATH,
];

/** A pinned plugin session is untrusted: only a plain token is one. */
const isSession = (value: unknown): value is string =>
  typeof value === "string" && /^[\w.:+-]{1,64}$/.test(value);

function pathOf(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "/", "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

function sendJSON(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** A request refused before anything is sent to Figma: a 400. */
class Refusal extends Error {}

/**
 * Why a follower's use of a session or the pinned route is refused, if it is. Ignoring a pin
 * could let a copy of the file answer, so a request that can't be held to one is never sent.
 */
function pinRefusal(rpc: RPCRequest, pinned: boolean): string | undefined {
  const { tool, session } = rpc;
  if (pinned && tool === "list_files") {
    return `list_files names no plugin session, so it is not sent on ${PINNED_RPC_PATH}. Ask for it on /rpc.`;
  }
  if (session !== undefined && !isSession(session)) {
    return "session is not a usable plugin session token (1 to 64 letters, digits or . : + - _), so this pinned request was not sent. Pass the session the relay returned, or none.";
  }
  if (session !== undefined && LOCAL_TOOLS.has(tool)) {
    return `${tool} answers from the relay's own state (its file list and job records) and is not held to a plugin session, so it is not sent with one. Call it without session.`;
  }
  if (tool === "list_files") return undefined;
  if (pinned && (rpc.exact !== true || session === undefined)) {
    return `${PINNED_RPC_PATH} is for a request pinned to a plugin session: it needs exact: true and a session.`;
  }
  if (session !== undefined && rpc.exact !== true) {
    return "A request pinned to a plugin session (session) needs exact: true, on every route, so a session that took the key since never receives it.";
  }
  return undefined;
}

/**
 * Owns the WebSocket bridge to Figma (/ws) and the HTTP endpoints beside it: /ping, the
 * followers' /rpc routes (RPC_PATHS), the read-only status page and the HTML serializer.
 */
export class Leader {
  private readonly bridge: Bridge;
  private readonly history: CallHistory | null;
  private readonly followers = new FollowerRegistry();
  private server: http.Server | null = null;
  private followerTimer: ReturnType<typeof setInterval> | undefined;
  private startedAt = 0;

  /** Without a `history` (tests) nothing is written. `serializerFile` is for tests. */
  constructor(
    private port: number,
    private options: { serializerFile?: URL; history?: CallHistory } = {}
  ) {
    this.history = options.history ?? null;
    this.bridge = new Bridge(new ActivityLog(ACTIVITY_LIMIT, Date.now, this.history));
  }

  getHistory(): CallHistory | null {
    return this.history;
  }

  getBridge(): Bridge {
    return this.bridge;
  }

  getFollowers(): FollowerRegistry {
    return this.followers;
  }

  /** The bound address, or null before `start()` resolves. */
  address(): AddressInfo | null {
    const address = this.server?.address() ?? null;
    return typeof address === "string" ? null : address;
  }

  private get boundPort(): number {
    return this.address()?.port ?? this.port;
  }

  /** Resolves when listening; rejects when the port is taken or startup fails. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res));
      server.on("upgrade", (req, socket, head) => {
        if (pathOf(req.url) === "/ws") this.bridge.handleUpgrade(req, socket, head);
        else socket.destroy();
      });
      server.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          reject(new Error(`Port ${this.port} already in use`));
          return;
        }
        console.error("Leader HTTP server error:", err);
        if (!this.server) reject(err);
      });
      server.listen(this.port, LOOPBACK_HOST, () => {
        this.server = server;
        this.followerTimer = setInterval(() => this.publishFollowerCount(), FOLLOWER_RECHECK_MS);
        this.startedAt = Date.now();
        console.error(`Leader listening on ${LOOPBACK_HOST}:${this.port}`);
        console.error(`Dashboard: http://${LOOPBACK_HOST}:${this.boundPort}/`);
        resolve();
      });
    });
  }

  private publishFollowerCount(): void {
    this.bridge.setFollowerCount(this.followers.active().length);
  }

  private touchFollower(req: http.IncomingMessage, isCall: boolean): string | null {
    const instance = readInstance(req.headers[INSTANCE_HEADER]);
    this.followers.touch(instance, isCall);
    this.publishFollowerCount();
    return instance;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === "POST" && RPC_PATHS.includes(req.url ?? "")) {
      this.handleRPC(req, res);
      return;
    }
    if (req.method === "GET") {
      if (req.url === "/ping") {
        this.touchFollower(req, false);
        sendJSON(res, 200, { status: "ok", version: VERSION });
        return;
      }
      const pathname = pathOf(req.url);
      if (pathname === undefined) {
        res.writeHead(400);
        res.end("Invalid request target");
        return;
      }
      const serializer = this.options.serializerFile ?? SERIALIZER_FILE;
      const status = () => this.status();
      if (await serveDashboard(pathname, req, res, this.boundPort, status, serializer)) return;
    }
    res.writeHead(404);
    res.end("Not found");
  }

  private handleRPC(req: http.IncomingMessage, res: http.ServerResponse): void {
    // Only another relay process here may call /rpc. A browser can forge neither: it attaches
    // Origin to a cross-site POST, and a JSON one is preflighted, which gets no CORS headers.
    if (req.headers.origin !== undefined) {
      const error =
        "/rpc does not accept browser requests. Tool calls must come from a relay process on this machine.";
      return sendJSON(res, 403, { error });
    }
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (!type.startsWith("application/json")) {
      return sendJSON(res, 415, { error: "/rpc requires Content-Type: application/json." });
    }
    const origin: CallOrigin = { kind: "follower", instance: this.touchFollower(req, true) };
    // Decoded once at the end: a chunk can end inside a multi-byte character.
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      // A follower from before jobs is told what an error's mention of get_job means for it.
      let forCaller = (error: string): string => error;
      try {
        const rpc: RPCRequest = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (rpc.jobs !== true && !LOCAL_TOOLS.has(rpc.tool)) forCaller = withoutJobTools;
        const body = await this.answer(rpc, req.url === PINNED_RPC_PATH, origin);
        sendJSON(res, 200, { ...body, error: body.error && forCaller(body.error) });
      } catch (err) {
        if (err instanceof Refusal) return sendJSON(res, 400, { error: err.message });
        // A rejection is the relay's own error (a plugin's answer resolves): with its kind, a
        // follower can tell a timeout or disconnect from a plugin's refusal.
        const kind = (err as { errorKind?: unknown } | null)?.errorKind;
        sendJSON(res, 200, {
          error: forCaller(errorText(err)),
          errorKind: typeof kind === "string" ? kind : undefined,
          ...fileOfError(err),
        });
      }
    });
  }

  /** Run a follower's call. */
  private async answer(rpc: RPCRequest, pinned: boolean, origin: CallOrigin): Promise<RPCResponse> {
    const { tool, fileKey } = rpc;
    const badPin = pinRefusal(rpc, pinned);
    if (badPin) throw new Refusal(badPin);
    // Before validation, so every reply carries the version a follower spots an older leader by.
    if (tool === "list_files") {
      return {
        data: this.bridge.listConnectedFiles(rpc.sessions === true),
        serverVersion: VERSION,
        departedKeys: this.bridge.departedKeys(),
      };
    }
    if (isBlankFileKey(fileKey)) throw new Refusal(BLANK_FILE_KEY);
    const label = rpcToolLabel(tool);
    const historyAs = rpcHistoryAs(rpc.historyAs);
    const validation = validateRpc(tool, rpc.nodeIds, rpc.params);
    if (validation.error) {
      // Never reaches the bridge, so it is logged here.
      const finish = this.bridge.getActivity().start(label, origin, null, { historyAs });
      finish(validation.error, { errorKind: "validation" });
      throw new Refusal(validation.error);
    }
    // The schema's output, not the caller's object: the plugin knows only canonical spellings.
    const params = validation.params ?? rpc.params;
    if (LOCAL_TOOLS.has(tool)) {
      const storedJobOf = typeof rpc.storedJobOf === "string" ? rpc.storedJobOf : undefined;
      const local = await this.bridge.handleLocal(tool, params, fileKey, { storedJobOf });
      return local.error ? { error: local.error } : { data: local.data, notice: local.notice };
    }
    const session = isSession(rpc.session) ? rpc.session : undefined;
    const agent = cleanAgentName(rpc.agent);
    if (tool === "save_screenshots") {
      return this.saveScreenshots(params ?? {}, rpc, session, agent, origin);
    }
    // `exactForKey` lifts only the follower's own precaution, an unpinned request for a reserved
    // key: anywhere else the caller asked for exact routing, and keeps it.
    const precaution =
      rpc.exactForKey === true &&
      !pinned &&
      session === undefined &&
      fileKey !== undefined &&
      isReservedRelayKey(fileKey.trim());
    const resp = await this.bridge.sendWithParams(
      tool,
      rpc.nodeIds,
      params,
      fileKey,
      agent,
      origin,
      {
        exact: rpc.exact === true && !precaution,
        session,
        storedOnly: rpc.storedOnly === true,
        label,
        historyAs,
        noJobTools: rpc.jobs !== true,
      }
    );
    // The answering file rides on errors too, so a follower's tool can stay on that file.
    const file = {
      fileKey: resp.fileKey,
      fileName: resp.fileName,
      session: resp.session,
      matchedBy: resp.matchedBy,
    };
    return resp.error
      ? { error: resp.error, code: resp.code, ...file }
      : { data: resp.data, notice: resp.notice, ...file };
  }

  /** The one forwarded tool the leader runs itself. One batch is one call in the history. */
  private async saveScreenshots(
    params: Record<string, unknown>,
    { fileKey, exact }: RPCRequest,
    session: string | undefined,
    agent: string | undefined,
    origin: CallOrigin
  ): Promise<RPCResponse> {
    if (session !== undefined && fileKey === undefined) {
      const error =
        "Exact routing needs a fileKey, and none was given, so this request was not sent to a guessed file. Pass the fileKey with the session.";
      return { error };
    }
    let exportsSent = 0;
    // The exports are written to disk, so a supplied key is exact from the first one, and every
    // later export goes to the file (and session) that answered it.
    const sender = sameFileSender(
      (requestType, nodeIds, sendParams, key, options) =>
        this.bridge.sendWithParams(requestType, nodeIds, sendParams, key, agent, origin, {
          ...options,
          historyAs: exportsSent++ === 0 ? "save_screenshots" : false,
        }),
      fileKey,
      exact === true || fileKey !== undefined,
      session
    );
    const { items, ...defaults } = params as z.output<typeof toolInputSchemas.save_screenshots>;
    const data = await executeSaveScreenshots(sender, items, defaults);
    const refused = exportsSent === 0 ? data.results[0]?.error : undefined;
    if (refused) {
      const finish = this.bridge.getActivity().start("save_screenshots", origin, null);
      finish(refused, { errorKind: localErrorKind(refused) });
    }
    // A pinned batch answers for the key and session it was held to, which the follower checks.
    const held = session === undefined ? {} : { fileKey: fileKey?.trim(), session };
    return { data, notice: sender.notice, ...held };
  }

  /** What the dashboard shows; no plugin request is sent for it. */
  status(): RelayStatus {
    const windows = this.history?.windows(this.startedAt) ?? { session: [], week: [] };
    const historyError = this.history?.lastError;
    return {
      version: VERSION,
      port: this.boundPort,
      pid: process.pid,
      startedAt: this.startedAt,
      now: Date.now(),
      files: this.bridge.describeConnections(),
      followers: this.followers.active(),
      activity: this.bridge.getActivity().recent(),
      reliability: {
        ...windows,
        jobs: this.bridge.jobCounts(),
        ...(historyError ? { historyError } : {}),
      },
    };
  }

  stop(): void {
    clearInterval(this.followerTimer);
    this.bridge.close();
    this.server?.close();
    this.server = null;
  }
}
