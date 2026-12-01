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
import { Bridge, LOCAL_TOOLS } from "./bridge.js";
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
import { rpcToolLabel, validateRpc } from "./schema.js";
import { executeSaveScreenshots } from "./tools.js";
import type { ExportFormat } from "./tools.js";
import { GUARDED_RPC_PATH, LOOPBACK_HOST } from "./types.js";
import type { RPCRequest, RPCResponse } from "./types.js";
import { VERSION } from "./version.js";

/** How often the leader rechecks its follower count for the plugin panel. */
const FOLLOWER_RECHECK_MS = 5_000;

/**
 * Leader owns the WebSocket bridge to Figma and exposes HTTP endpoints for followers.
 * Endpoints:
 *   /ws   — WebSocket upgrade for the Figma plugin
 *   /ping — Health check
 *   /rpc  — JSON RPC for follower tool calls
 *   /rpc/v15 — the same, for calls with parameters older leaders drop (GUARDED_RPC_PATH)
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
        // instead of stripping those parameters and running the call without them.
        if ((req.url === "/rpc" || req.url === GUARDED_RPC_PATH) && req.method === "POST") {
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
          this.handleRPC(req, res);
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

  /** Validate a follower RPC, attribute its origin and forward its call or return a protocol error. */
  private handleRPC(req: http.IncomingMessage, res: http.ServerResponse): void {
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
      try {
        const rpcReq: RPCRequest = JSON.parse(Buffer.concat(chunks).toString("utf8"));

        // list_files answers before validation so every reply carries `serverVersion`, which a
        // follower reads to spot an older leader. The other LOCAL_TOOLS (get_job, cancel_job)
        // are validated first and answered below.
        if (rpcReq.tool === "list_files") {
          this.sendJSON(res, 200, {
            data: this.bridge.listConnectedFiles(),
            serverVersion: VERSION,
          });
          return;
        }

        const validation = validateRpc(rpcReq.tool, rpcReq.nodeIds, rpcReq.params);
        if (validation.error) {
          // Never reaches the bridge, so it is logged here: an agent's input mistake.
          this.bridge.getActivity().start(rpcToolLabel(rpcReq.tool), origin, null)(
            validation.error,
            {
              errorKind: "validation",
            }
          );
          this.sendJSON(res, 400, { error: validation.error });
          return;
        }

        if (LOCAL_TOOLS.has(rpcReq.tool)) {
          const local = await this.bridge.handleLocal(
            rpcReq.tool,
            validation.params ?? rpcReq.params,
            rpcReq.fileKey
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

        // Currently the only tool that is not forwarded to the plugin is save_screenshots
        // If more are added we need to refactor to a better abstraction.
        if (rpcReq.tool === "save_screenshots") {
          const params = validatedParams ?? {};
          // Create a sender bound to the specific fileKey
          let notice: string | undefined;
          const sender = {
            sendWithParams: async (
              requestType: string,
              nodeIds?: string[],
              sendParams?: Record<string, unknown>
            ) => {
              const resp = await this.bridge.sendWithParams(
                requestType,
                nodeIds,
                sendParams,
                fileKey,
                agent,
                origin
              );
              notice ??= resp.notice;
              return resp;
            },
          };
          const result = await executeSaveScreenshots(
            sender,
            params.items as Parameters<typeof executeSaveScreenshots>[1],
            params.format as ExportFormat | undefined,
            params.scale as number | undefined,
            params.clip as boolean | undefined
          );
          this.sendJSON(res, 200, { data: result, ...(notice ? { notice } : {}) });
          return;
        }

        const resp = await this.bridge.sendWithParams(
          rpcReq.tool,
          rpcReq.nodeIds,
          validatedParams,
          fileKey,
          agent,
          origin,
          undefined,
          // A tool name nobody validated is stored as `unknown`, never as free text.
          { label: rpcToolLabel(rpcReq.tool) }
        );

        this.sendJSON(
          res,
          200,
          resp.error
            ? { error: resp.error, ...(typeof resp.code === "string" ? { code: resp.code } : {}) }
            : { data: resp.data, ...(resp.notice ? { notice: resp.notice } : {}) }
        );
      } catch (err) {
        // A rejection is the relay's own error (a plugin's answer resolves): its tag goes along,
        // so a follower can tell a timeout or disconnect from a plugin's refusal.
        const kind = (err as { errorKind?: unknown } | null)?.errorKind;
        this.sendJSON(res, 200, {
          error: err instanceof Error ? err.message : String(err),
          ...(typeof kind === "string" ? { errorKind: kind as RPCResponse["errorKind"] } : {}),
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
