import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  ACTIVITY_LIMIT,
  ActivityLog,
  FollowerRegistry,
  INSTANCE_HEADER,
  readInstance,
} from "./activity.js";
import type { CallOrigin } from "./activity.js";
import { cleanAgentName } from "./agent.js";
import { Bridge, LOCAL_TOOLS, withoutJobTools } from "./bridge.js";
import {
  DASHBOARD_DIR,
  DASHBOARD_FILES,
  DASHBOARD_HEADERS,
  SERIALIZER_FILE,
  SERIALIZER_HEADERS,
  SERIALIZER_PATH,
  STATUS_PATH,
  refuseDashboardRequest,
  serializerRefusal,
} from "./dashboard-http.js";
import type { RelayStatus } from "./dashboard-http.js";
import type { CallHistory } from "./history.js";
import { rpcHistoryAs, rpcToolLabel, validateRpc } from "./schema.js";
import { localErrorKind } from "./call-record.js";
import { executeSaveScreenshots, sameFileSender } from "./tools.js";
import type { ExportFormat } from "./tools.js";
import {
  BLANK_FILE_KEY,
  fileOfError,
  GUARDED_RPC_PATH,
  GUARDED_RPC_PATH_0_15_2,
  isBlankFileKey,
  isReservedRelayKey,
  LOOPBACK_HOST,
  PINNED_RPC_PATH,
  RPC_JOBS_PATH,
} from "./types.js";
import type { RPCRequest, RPCResponse } from "./types.js";
import { VERSION } from "./version.js";

/** How often the leader rechecks its follower count for the plugin panel. */
const FOLLOWER_RECHECK_MS = 5_000;

/** A follower's pinned plugin session: untrusted, so anything but a plain token is dropped. */
function rpcSession(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w.:+-]{1,64}$/.test(value) ? value : undefined;
}

/**
 * Leader owns the WebSocket bridge to Figma and exposes HTTP endpoints for followers.
 * Endpoints:
 *   /ws   — WebSocket upgrade for the Figma plugin
 *   /ping — Health check
 *   /rpc  — JSON RPC for follower tool calls
 *   /rpc/v15 — the same, for calls with parameters older leaders drop (GUARDED_RPC_PATH);
 *     /rpc/v15.2 for the ones 0.15.1 drops too (GUARDED_RPC_PATH_0_15_2)
 *   /rpc/pinned — the same, for a call pinned to a plugin session (exact + session only)
 *   /            — read-only status page (server/dashboard/)
 *   /api/status  — the JSON the page renders
 *   /html-to-figma.js — the browser serializer for import_html_layers (server/html-to-figma/)
 */
export class Leader {
  private bridge: Bridge;
  private server: http.Server | null = null;
  private followers = new FollowerRegistry();
  /** Followers age out without a request, so the plugin panel's count is rechecked on a timer. */
  private followerTimer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private serializerFile: URL;
  private history: CallHistory | null;

  /**
   * `serializerFile` overrides dist/html-to-figma.js, for tests. `history` records every
   * finished call for the dashboard's reliability table; without one (tests), nothing is written.
   */
  constructor(
    private port: number,
    options: { serializerFile?: URL; history?: CallHistory } = {}
  ) {
    this.history = options.history ?? null;
    this.bridge = new Bridge(new ActivityLog(ACTIVITY_LIMIT, Date.now, this.history));
    this.serializerFile = options.serializerFile ?? SERIALIZER_FILE;
  }

  /**
   * The call history, or null when this leader keeps none. The dashboard reads
   * `windows(startedAt)`: this session and the last 7 days.
   */
  getHistory(): CallHistory | null {
    return this.history;
  }

  /** Return the socket bridge used by local tool calls and dashboard activity reads. */
  getBridge(): Bridge {
    return this.bridge;
  }

  /** Return the registry refreshed by identified follower RPC and heartbeat requests. */
  getFollowers(): FollowerRegistry {
    return this.followers;
  }

  /** The bound address, or null before `start()` resolves. */
  address(): AddressInfo | null {
    const address = this.server?.address() ?? null;
    return typeof address === "string" ? null : address;
  }

  /** Bind the loopback HTTP/WebSocket listener; resolve when listening or reject on startup failure. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        if (req.url === "/ping" && req.method === "GET") {
          this.followers.touch(readInstance(req.headers[INSTANCE_HEADER]), false);
          this.publishFollowerCount();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", version: VERSION }));
          return;
        }

        // `/rpc/v15` is `/rpc` under a path 0.15 added: a follower sends calls with newer
        // parameters there, so a leader older than 0.15 answers 404 before dispatching anything
        // instead of stripping those parameters and running the call without them. `/rpc/v15.2` is
        // the same for the parameters 0.15.2 added.
        // `/rpc/jobs` is `/rpc` for calls carrying a requestKey. A leader from before jobs has no
        // such route and answers 404 before dispatching anything, where its `/rpc` would strip
        // the key and run a retry twice. A pin on it is held by the bridge (exact + session).
        const rpcRoute =
          req.url === "/rpc" ||
          req.url === GUARDED_RPC_PATH ||
          req.url === GUARDED_RPC_PATH_0_15_2 ||
          req.url === PINNED_RPC_PATH ||
          req.url === RPC_JOBS_PATH;
        if (rpcRoute && req.method === "POST") {
          // Only another relay process on this machine may call /rpc. A browser
          // cannot forge either of these: it always attaches Origin to a
          // cross-site POST, and a request that sets application/well-known
          // types other than the CORS-safelisted three is preflighted, which we
          // fail by answering no CORS headers at all.
          if (req.headers.origin !== undefined) {
            this.sendJSON(res, 403, {
              error:
                "/rpc does not accept browser requests. Tool calls must come from a relay process on this machine.",
            });
            return;
          }
          const contentType = req.headers["content-type"] ?? "";
          if (!contentType.split(";")[0].trim().toLowerCase().startsWith("application/json")) {
            this.sendJSON(res, 415, {
              error: "/rpc requires Content-Type: application/json.",
            });
            return;
          }
          this.handleRPC(req, res, req.url === PINNED_RPC_PATH);
          return;
        }

        if (req.method === "GET") {
          let pathname: string;
          try {
            pathname = new URL(req.url ?? "/", "http://localhost").pathname;
          } catch {
            res.writeHead(400);
            res.end("Invalid request target");
            return;
          }
          if (pathname === STATUS_PATH || Object.hasOwn(DASHBOARD_FILES, pathname)) {
            void this.serveDashboard(pathname, req, res);
            return;
          }
          if (pathname === SERIALIZER_PATH) {
            void this.serveSerializer(req, res);
            return;
          }
        }

        res.writeHead(404);
        res.end("Not found");
      });

      server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        let pathname: string;
        try {
          pathname = new URL(req.url ?? "", "http://localhost").pathname;
        } catch {
          socket.destroy();
          return;
        }
        if (pathname === "/ws") {
          this.bridge.handleUpgrade(req, socket, head);
        } else {
          socket.destroy();
        }
      });

      // Fail fast if port is already in use
      server.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          reject(new Error(`Port ${this.port} already in use`));
        } else {
          console.error("Leader HTTP server error:", err);
          if (!this.server) reject(err); // reject if during startup
        }
      });

      server.listen(this.port, LOOPBACK_HOST, () => {
        this.server = server;
        this.followerTimer = setInterval(() => this.publishFollowerCount(), FOLLOWER_RECHECK_MS);
        this.startedAt = Date.now();
        console.error(`Leader listening on ${LOOPBACK_HOST}:${this.port}`);
        console.error(`Dashboard: http://${LOOPBACK_HOST}:${this.address()?.port ?? this.port}/`);
        resolve();
      });
    });
  }

  /** Tells the plugin panels how many followers were heard from in the last minute. */
  private publishFollowerCount(): void {
    this.bridge.setFollowerCount(this.followers.active().length);
  }

  /**
   * Validate a follower RPC, attribute its origin and forward its call or return a protocol error.
   * @param pinned - Came on `PINNED_RPC_PATH`: it must be exact and carry a session, which the
   * bridge then enforces. (A leader without that route answers 404, so the follower never falls
   * back to `/rpc`, where an older leader would ignore the session.)
   */
  private handleRPC(req: http.IncomingMessage, res: http.ServerResponse, pinned = false): void {
    const instance = readInstance(req.headers[INSTANCE_HEADER]);
    this.followers.touch(instance, true);
    this.publishFollowerCount();
    const origin: CallOrigin = { kind: "follower", instance };
    // Decode once at the end: a chunk can end inside a multi-byte character.
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", async () => {
      // A follower from before jobs is told what an error's mention of get_job means for it.
      let forCaller = (error: string): string => error;
      try {
        const rpcReq: RPCRequest = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (rpcReq.jobs !== true && !LOCAL_TOOLS.has(rpcReq.tool)) forCaller = withoutJobTools;

        // A listing targets no plugin session, so the pinned route has nothing to hold it to.
        if (pinned && rpcReq.tool === "list_files") {
          this.sendJSON(res, 400, {
            error: `list_files names no plugin session, so it is not sent on ${PINNED_RPC_PATH}. Ask for it on /rpc.`,
          });
          return;
        }

        // A supplied session is checked once, here, for every route: a value that is not a
        // usable token pins nothing, so the call is refused rather than sent unpinned.
        if (rpcReq.session !== undefined && rpcSession(rpcReq.session) === undefined) {
          this.sendJSON(res, 400, {
            error:
              "session is not a usable plugin session token (1 to 64 letters, digits or . : + - _), so this pinned request was not sent. Pass the session the relay returned, or none.",
          });
          return;
        }

        // list_files, get_job and cancel_job answer from the relay's own state (its file list and
        // job records), which no session can hold: a pin on them would be ignored, so it is refused.
        if (rpcReq.session !== undefined && LOCAL_TOOLS.has(rpcReq.tool)) {
          this.sendJSON(res, 400, {
            error: `${rpcReq.tool} answers from the relay's own state (its file list and job records) and is not held to a plugin session, so it is not sent with one. Call it without session.`,
          });
          return;
        }

        // list_files answers before validation so every reply carries `serverVersion`, which a
        // follower reads to spot an older leader. Only the session checks above come
        // first; the other LOCAL_TOOLS (get_job, cancel_job) are validated and answered below.
        if (rpcReq.tool === "list_files") {
          this.sendJSON(res, 200, {
            data: this.bridge.listConnectedFiles(rpcReq.sessions === true),
            serverVersion: VERSION,
            // Beside `data`, so the file list keeps its shape: what a follower's Code Connect
            // filter needs to tell a closed session from an unknown key.
            departedKeys: this.bridge.departedKeys(),
          });
          return;
        }

        if (pinned && (rpcReq.exact !== true || rpcSession(rpcReq.session) === undefined)) {
          this.sendJSON(res, 400, {
            error: `${PINNED_RPC_PATH} is for a request pinned to a plugin session: it needs exact: true and a session.`,
          });
          return;
        }

        // A session pins a call on any route, the jobs route included: the bridge holds a pin
        // only on an exact call, so one without exact is refused rather than sent unpinned.
        if (!pinned && rpcReq.session !== undefined && rpcReq.exact !== true) {
          this.sendJSON(res, 400, {
            error:
              "A request pinned to a plugin session (session) needs exact: true, on every route, so a session that took the key since never receives it.",
          });
          return;
        }

        // A blank fileKey names no file; read as omitted it would reach the only open file.
        if (isBlankFileKey(rpcReq.fileKey)) {
          this.sendJSON(res, 400, { error: BLANK_FILE_KEY });
          return;
        }

        const validation = validateRpc(rpcReq.tool, rpcReq.nodeIds, rpcReq.params);
        if (validation.error) {
          // Never reaches the bridge, so it is logged here: an agent's input mistake.
          this.bridge.getActivity().start(rpcToolLabel(rpcReq.tool), origin, null, {
            historyAs: rpcHistoryAs(rpcReq.historyAs),
          })(validation.error, { errorKind: "validation" });
          this.sendJSON(res, 400, { error: validation.error });
          return;
        }

        if (LOCAL_TOOLS.has(rpcReq.tool)) {
          const local = await this.bridge.handleLocal(
            rpcReq.tool,
            validation.params ?? rpcReq.params,
            rpcReq.fileKey,
            typeof rpcReq.storedJobOf === "string" ? { storedJobOf: rpcReq.storedJobOf } : {}
          );
          this.sendJSON(
            res,
            200,
            local.error
              ? { error: local.error }
              : { data: local.data, ...(local.notice ? { notice: local.notice } : {}) }
          );
          return;
        }

        // Forward the schema's output, not the caller's raw object: schemas may
        // normalise input (e.g. the create_* field aliases), and the plugin only
        // understands the canonical spelling.
        const validatedParams = validation.params ?? rpcReq.params;
        const fileKey = rpcReq.fileKey;
        // Display-only and untrusted: a bad value is dropped, never a reason to refuse the call.
        const agent = cleanAgentName(rpcReq.agent);

        // save_screenshots is the only tool the leader runs itself instead of forwarding it.
        // Server-only tools such as process_image were refused by validateRpc above.
        if (rpcReq.tool === "save_screenshots") {
          const params = validatedParams ?? {};
          const session = rpcSession(rpcReq.session);
          // A pin needs the key it holds: with none, the only open file would be a guess.
          if (session !== undefined && fileKey === undefined) {
            this.sendJSON(res, 200, {
              error:
                "Exact routing needs a fileKey, and none was given, so this request was not sent to a guessed file. Pass the fileKey with the session.",
            });
            return;
          }
          // One batch is one call in the history: its first export stands for it.
          let exportsSent = 0;
          // Every export after the first goes to the file that answered it (sameFileSender).
          const sender = sameFileSender(
            (requestType, nodeIds, sendParams, key, options) =>
              this.bridge.sendWithParams(requestType, nodeIds, sendParams, key, agent, origin, {
                ...options,
                historyAs: exportsSent++ === 0 ? "save_screenshots" : false,
              }),
            fileKey,
            // The exports are written to disk, so a supplied key is exact from the first export
            // (as in the MCP tool), and so is an exact RPC; with neither, the only file is used.
            rpcReq.exact === true || fileKey !== undefined,
            // A supplied session (on any route) holds from the first export, never a
            // replacement session that took the key since.
            session
          );
          const result = await executeSaveScreenshots(
            sender,
            params.items as Parameters<typeof executeSaveScreenshots>[1],
            params.format as ExportFormat | undefined,
            params.scale as number | undefined,
            params.clip as boolean | undefined
          );
          const refused = exportsSent === 0 ? result.results[0]?.error : undefined;
          if (refused) {
            // No export stands for the batch, so it is recorded here.
            this.bridge.getActivity().start("save_screenshots", origin, null)(refused, {
              errorKind: localErrorKind(refused),
            });
          }
          const notice = sender.notice;
          this.sendJSON(res, 200, {
            data: result,
            ...(notice ? { notice } : {}),
            // A pinned batch answers for the key and session it was held to, which the follower
            // checks; every export was sent and checked against them.
            ...(session !== undefined && fileKey !== undefined
              ? // The canonical key, as the bridge routed every export: trimmed.
                { fileKey: fileKey.trim(), session }
              : {}),
          });
          return;
        }

        const resp = await this.bridge.sendWithParams(
          rpcReq.tool,
          rpcReq.nodeIds,
          validatedParams,
          fileKey,
          agent,
          origin,
          // Read beside the params, never inside them, so the plugin never sees it.
          {
            // `exactForKey` lifts only the follower's own precaution: an unpinned request for a
            // reserved key. Anywhere else the caller asked for exact routing, and keeps it.
            exact:
              rpcReq.exact === true &&
              !(
                rpcReq.exactForKey === true &&
                !pinned &&
                rpcReq.session === undefined &&
                fileKey !== undefined &&
                isReservedRelayKey(fileKey.trim())
              ),
            ...(rpcSession(rpcReq.session) === undefined
              ? {}
              : { session: rpcSession(rpcReq.session) }),
            ...(rpcReq.storedOnly === true ? { storedOnly: true } : {}),
            // A tool name nobody validated is stored as `unknown`, never as free text.
            label: rpcToolLabel(rpcReq.tool),
            historyAs: rpcHistoryAs(rpcReq.historyAs),
            ...(rpcReq.jobs === true ? {} : { noJobTools: true }),
          }
        );

        // The answering file rides on errors too, so a follower's tool can stay on that file.
        const file = {
          ...(resp.fileKey ? { fileKey: resp.fileKey } : {}),
          ...(resp.fileName !== undefined ? { fileName: resp.fileName } : {}),
          ...(resp.session !== undefined ? { session: resp.session } : {}),
          ...(resp.matchedBy ? { matchedBy: resp.matchedBy } : {}),
        };
        this.sendJSON(
          res,
          200,
          resp.error
            ? // The plugin's code tells a follower a dispatcher refusal from a tool error.
              { error: forCaller(resp.error), ...(resp.code ? { code: resp.code } : {}), ...file }
            : {
                data: resp.data,
                ...(resp.notice ? { notice: resp.notice } : {}),
                ...file,
              }
        );
      } catch (err) {
        // A rejection is the relay's own error (a plugin's answer resolves): its tag goes along,
        // so a follower can tell a timeout or disconnect from a plugin's refusal.
        const kind = (err as { errorKind?: unknown } | null)?.errorKind;
        this.sendJSON(res, 200, {
          error: forCaller(err instanceof Error ? err.message : String(err)),
          ...(typeof kind === "string" ? { errorKind: kind as RPCResponse["errorKind"] } : {}),
          ...fileOfError(err),
        });
      }
    });
  }

  /** Snapshot connection, call and active-follower state without dispatching any plugin request. */
  status(): RelayStatus {
    const windows = this.history?.windows(this.startedAt) ?? { session: [], week: [] };
    const historyError = this.history?.lastError;
    return {
      version: VERSION,
      port: this.address()?.port ?? this.port,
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

  /** Serve an allowlisted page asset or status JSON after Host, Origin and API fetch-site checks. */
  private async serveDashboard(
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const port = this.address()?.port ?? this.port;
    const isApi = pathname === STATUS_PATH;
    const refusal = refuseDashboardRequest(req.headers, port, isApi);
    if (refusal !== null) {
      res.writeHead(403, { ...DASHBOARD_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end(refusal);
      return;
    }
    if (isApi) {
      res.writeHead(200, { ...DASHBOARD_HEADERS, "Content-Type": "application/json" });
      res.end(JSON.stringify(this.status()));
      return;
    }
    const { file, type } = DASHBOARD_FILES[pathname];
    try {
      const body = await readFile(new URL(file, DASHBOARD_DIR));
      res.writeHead(200, { ...DASHBOARD_HEADERS, "Content-Type": type });
      res.end(body);
    } catch {
      res.writeHead(500, { ...DASHBOARD_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end(
        `The dashboard's files are missing from ${fileURLToPath(DASHBOARD_DIR)}. Rebuild the server, or re-download the release.`
      );
    }
  }

  /**
   * Serve the built html-to-figma serializer. A page loads it with a script tag, which sends
   * no Origin, so the dashboard's Host/Origin guard still applies; the file is static code
   * and reads nothing from the relay.
   */
  private async serveSerializer(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const port = this.address()?.port ?? this.port;
    // The same Host and Origin guard as the dashboard, in the serializer's own words.
    const refusal = refuseDashboardRequest(req.headers, port, false);
    if (refusal !== null) {
      res.writeHead(403, { ...SERIALIZER_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end(serializerRefusal(port));
      return;
    }
    let body: Buffer;
    try {
      body = await readFile(this.serializerFile);
    } catch {
      res.writeHead(404, { ...SERIALIZER_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end(
        `The html-to-figma serializer is missing from ${fileURLToPath(this.serializerFile)}. Rebuild the server (cd server && bun run build), or re-download the release.`
      );
      return;
    }
    res.writeHead(200, SERIALIZER_HEADERS);
    res.end(body);
  }

  private sendJSON(res: http.ServerResponse, status: number, body: RPCResponse): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  stop(): void {
    if (this.followerTimer) {
      clearInterval(this.followerTimer);
      this.followerTimer = null;
    }
    this.bridge.close();
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}
