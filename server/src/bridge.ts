import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { BLANK_FILE_KEY, EDITOR_TYPES, isBlankFileKey, withFile } from "./types.js";
import { ActivityLog } from "./activity.js";
import { isReadRequest } from "./reads.js";
import type { CallOrigin } from "./activity.js";
import type {
  BridgeRequest,
  BridgeResponse,
  ConnectedFile,
  EditorType,
  ListedFile,
  MatchedBy,
  SendOptions,
} from "./types.js";

/** How long a request may wait for the plugin before the relay stops waiting. */
export const REQUEST_TIMEOUT_MS = 180_000;

/**
 * The error for a request the relay stopped waiting on. The plugin is not told, so the work may
 * still finish: say so, to keep agents from re-running a script and duplicating its output.
 */
export function timeoutMessage(requestType: string, requestId: string): string {
  const id = requestType === "run_script" ? ` Request id: ${requestId}.` : "";
  return (
    "Request timed out (3 minutes). Figma may still be running it, and its edits may continue " +
    "to appear. Do not re-run the same call blindly: inspect the result first (the ids you " +
    "planned to create, or the page) before retrying." +
    id
  );
}

interface PendingRequest {
  resolve: (resp: BridgeResponse) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  ws: WebSocket;
}

interface ConnectionEntry {
  ws: WebSocket;
  fileKey: string;
  fileName: string;
  editorType?: EditorType;
  pluginVersion?: string;
  build?: string;
  isAlive: boolean;
  /** Per-plugin-run id; tells a reconnect from a second copy of the file. Absent on older plugins. */
  session?: string;
  /** False when the key lasts only this plugin run. Absent on older plugins. */
  durable?: boolean;
  keyReason?: "duplicate" | "readonly";
  /** Dialled with `relayStatus=1`: the plugin understands `relay-status` frames. */
  wantsStatus: boolean;
  connectedAt: number;
  /** The bridge's event number for this connection, ordered with disconnects. */
  connectedSeq: number;
  lastCallAt?: number;
}

const MAX_LABEL_LENGTH = 64;

const LABEL_PATTERN = new RegExp(String.raw`^[\w.:+-]{1,${MAX_LABEL_LENGTH}}$`);

/** A version or build label from the socket URL: untrusted, so anything but a plain token is dropped. */
function cleanLabel(value: string | undefined): string | undefined {
  return value !== undefined && LABEL_PATTERN.test(value) ? value : undefined;
}

/**
 * What to do with a plugin dialling a key. `replace`: a reconnect of the same session, or the old
 * socket is no longer open. `rekey`: a different session holds the key on an open socket, so it
 * is probed before anything changes. The heartbeat's `isAlive` flag is not consulted: it is
 * false between a ping and its pong, and a newcomer arriving then must not evict a live original.
 */
export function connectionDecision(
  existing: { session: string; open: boolean } | undefined,
  session: string
): "accept" | "replace" | "rekey" {
  if (!existing) return "accept";
  if (existing.session === session || !existing.open) return "replace";
  return "rekey";
}

/** How long a possible duplicate's existing socket gets to answer before it counts as dead. */
export const REKEY_PROBE_MS = 2000;

/** Ping a socket: true if it pongs or sends anything in time, false if it closes or stays silent. */
function probeAlive(ws: WebSocket, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (ws.readyState !== WebSocket.OPEN) return resolve(false);
    const finish = (alive: boolean) => {
      clearTimeout(timer);
      ws.off("pong", onAlive);
      ws.off("message", onAlive);
      ws.off("close", onDead);
      resolve(alive);
    };
    const onAlive = () => finish(true);
    const onDead = () => finish(false);
    const timer = setTimeout(onDead, timeoutMs);
    ws.on("pong", onAlive);
    ws.on("message", onAlive);
    ws.on("close", onDead);
    try {
      ws.ping();
    } catch {
      finish(false);
    }
  });
}

/** How many disconnected files the bridge remembers, and for how long. */
export const MAX_DEPARTED = 64;
export const DEPARTED_TTL_MS = 60 * 60 * 1000;

/**
 * Files that disconnected recently, by key, with their names. A tool that makes several
 * requests (a tree, then its assets, then a screenshot) must not have its later requests
 * answered by another file after the first one closes; this is how the bridge tells such a
 * key from one it has never seen.
 */
export interface DepartedFile {
  fileName: string;
  /** When its connection was opened. */
  connectedAt: number;
  /** When it disconnected. */
  at: number;
  /** The bridge's event number for the disconnect; breaks a tie with a connection's `at`. */
  seq?: number;
  /** As the plugin reported it; absent on older plugins. */
  durable?: boolean;
  keyReason?: ConnectedFile["keyReason"];
  /** Its editor, when the plugin said; a relaunch must be in the same one. */
  editorType?: EditorType;
}

/** How the file connected, as the plugin reported it: its key's make and its editor. */
export interface KeyIdentity {
  durable?: boolean;
  keyReason?: ConnectedFile["keyReason"];
  editorType?: EditorType;
}

export class DepartedFiles {
  private files = new Map<string, DepartedFile>();

  constructor(private now: () => number = Date.now) {}

  remember(
    fileKey: string,
    fileName: string,
    connectedAt = 0,
    identity: KeyIdentity = {},
    seq?: number
  ): void {
    this.files.delete(fileKey);
    this.files.set(fileKey, {
      fileName,
      connectedAt,
      at: this.now(),
      ...(seq === undefined ? {} : { seq }),
      ...(identity.durable === undefined ? {} : { durable: identity.durable }),
      ...(identity.keyReason ? { keyReason: identity.keyReason } : {}),
      ...(identity.editorType ? { editorType: identity.editorType } : {}),
    });
    // A Map iterates in insertion order, so the first key is the oldest.
    while (this.files.size > MAX_DEPARTED) {
      this.files.delete(this.files.keys().next().value!);
    }
  }

  forget(fileKey: string): void {
    this.files.delete(fileKey);
  }

  get(fileKey: string): DepartedFile | undefined {
    const file = this.files.get(fileKey);
    if (file && this.now() - file.at > DEPARTED_TTL_MS) {
      this.files.delete(fileKey);
      return undefined;
    }
    return file;
  }

  get size(): number {
    return this.files.size;
  }
}

/**
 * The connected files that may answer for a disconnected file's key: the same document, back
 * under another key.
 * - A durable key, or a `<key>-w…` session key, is answered only by that exact key reconnecting
 *   (an exact match, so it never reaches here): nothing else qualifies. The `-w` suffix is given
 *   to any second plugin session holding the same stored id, which may be a second window of the
 *   document or a copy of it, so `<key>` and `<key>-w…` never stand in for each other.
 * - Any other key (an `unsaved-…` key, a view-only file's session key, or an older plugin that
 *   reports neither) may be answered by a same-named file in the same editor that connected
 *   after it disconnected. A same-named file that was already open before then (two "Untitled"
 *   files), or one in another editor, is a different file. The bridge's event numbers order a
 *   connection and the disconnect when their timestamps tie. The bridge sends such a candidate
 *   reads only.
 */
export function relaunchCandidates<
  T extends {
    fileKey: string;
    fileName: string;
    connectedAt: number;
    editorType?: EditorType;
    connectedSeq?: number;
  },
>(_departedKey: string, departed: DepartedFile, connected: T[]): T[] {
  const keyed = departed.durable === true || departed.keyReason === "duplicate";
  if (keyed) return [];
  const connectedSince = (file: T): boolean =>
    file.connectedSeq !== undefined && departed.seq !== undefined
      ? file.connectedSeq > departed.seq
      : file.connectedAt > departed.at;
  return connected.filter(
    (file) =>
      file.fileName === departed.fileName &&
      file.editorType === departed.editorType &&
      connectedSince(file)
  );
}

export class Bridge {
  private wss: WebSocketServer;
  private connections = new Map<string, ConnectionEntry>();
  private pending = new Map<string, PendingRequest>();
  private counter = 0;
  /** Counts connections and disconnects, so their order is known when timestamps tie. */
  private events = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private followerCount = 0;
  private departed = new DepartedFiles();

  constructor(private activity: ActivityLog = new ActivityLog()) {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("error", (err) => {
      console.error("WebSocketServer error:", err);
    });

    this.pingTimer = setInterval(() => this.heartbeat(), 30_000);
  }

  /** One heartbeat tick: drop sockets that missed the last ping, then ping the rest. */
  heartbeat(): void {
    for (const [fileKey, entry] of this.connections) {
      if (!entry.isAlive) {
        entry.ws.terminate();
        this.dropConnection(fileKey, entry.ws);
        console.error(`Plugin dead (no pong): ${entry.fileName} (${fileKey})`);
        continue;
      }
      entry.isAlive = false;
      entry.ws.ping();
    }
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (request.url == undefined) {
      console.error("Plugin connected without url, rejecting");
      socket.destroy();
      return;
    }

    const url = new URL(request.url, "http://localhost");
    const {
      fileKey,
      fileName = "Unknown",
      editorType,
      relayStatus,
      session,
      durable,
      keyReason,
      pluginVersion,
      build,
    } = Object.fromEntries(url.searchParams);
    const editor = EDITOR_TYPES.find((known) => known === editorType);

    if (!fileKey) {
      console.error("Plugin connected without fileKey, rejecting");
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.handleConnection(ws, fileKey, fileName, editor, relayStatus === "1", {
        pluginVersion: cleanLabel(pluginVersion),
        build: cleanLabel(build),
        session: cleanLabel(session),
        durable: durable === "1" ? true : durable === "0" ? false : undefined,
        keyReason: keyReason === "duplicate" || keyReason === "readonly" ? keyReason : undefined,
      });
    });
  }

  private handleConnection(
    ws: WebSocket,
    fileKey: string,
    fileName: string,
    editorType: EditorType | undefined,
    wantsStatus: boolean,
    versions: {
      pluginVersion?: string;
      build?: string;
      session?: string;
      durable?: boolean;
      keyReason?: "duplicate" | "readonly";
    } = {}
  ): void {
    const { session, durable, keyReason, ...labels } = versions;
    const existing = this.connections.get(fileKey);
    // An older plugin sends no session: keep replacing, as before.
    const decision =
      existing && session !== undefined && existing.session !== undefined
        ? connectionDecision(
            { session: existing.session, open: existing.ws.readyState === WebSocket.OPEN },
            session
          )
        : existing
          ? "replace"
          : "accept";
    if (decision === "rekey") {
      // A relaunch can reach us before the old socket's close does, so probe first. The newcomer
      // is held, unlisted, while the old socket answers or times out.
      const old = existing!;
      ws.on("error", () => {});
      void probeAlive(old.ws, REKEY_PROBE_MS).then((alive) => {
        if (!alive) {
          // The old socket is dead, whether or not the newcomer is still here to take its key.
          this.dropConnection(fileKey, old.ws);
          old.ws.terminate();
        }
        if (ws.readyState !== WebSocket.OPEN) return; // The newcomer gave up meanwhile.
        if (alive) {
          // A second copy of the file is open right now. Tell it to take another key; the copy
          // already connected keeps its socket.
          console.error(
            `Duplicate file key, asking the newcomer to re-key: ${fileName} (${fileKey})`
          );
          ws.send(JSON.stringify({ type: "relay-rekey" }), () => ws.close());
          return;
        }
        // The newcomer is a relaunch and keeps the key.
        this.handleConnection(ws, fileKey, fileName, editorType, wantsStatus, versions);
      });
      return;
    }
    // Replace existing connection for the same file
    if (existing) {
      existing.ws.close();
    }
    this.departed.forget(fileKey);
    this.connections.set(fileKey, {
      ws,
      fileKey,
      fileName,
      editorType,
      ...labels,
      ...(session === undefined ? {} : { session }),
      ...(durable === undefined ? {} : { durable }),
      ...(durable === false && keyReason ? { keyReason } : {}),
      isAlive: true,
      wantsStatus,
      connectedAt: Date.now(),
      connectedSeq: ++this.events,
    });
    console.error(`Plugin connected: ${fileName} (${fileKey})`);
    if (wantsStatus) this.sendStatus(ws);

    ws.on("pong", () => {
      const entry = this.connections.get(fileKey);
      if (entry && entry.ws === ws) entry.isAlive = true;
    });

    ws.on("message", (data) => {
      try {
        const resp: BridgeResponse = JSON.parse(data.toString());
        if (
          !resp ||
          typeof resp !== "object" ||
          typeof resp.requestId !== "string" ||
          typeof resp.type !== "string" ||
          (resp.error !== undefined && typeof resp.error !== "string")
        ) {
          throw new Error("Malformed plugin response");
        }
        const pending = this.pending.get(resp.requestId);
        if (pending && pending.ws === ws) {
          clearTimeout(pending.timeout);
          this.pending.delete(resp.requestId);
          if (resp.error?.includes(UNKNOWN_REQUEST) && !resp.error.includes(OLD_PLUGIN_ADVICE)) {
            // "Unknown request type: list_fonts" has no full stop of its own.
            const sentence = /[.!?]$/.test(resp.error.trimEnd()) ? "" : ".";
            resp.error = `${resp.error.trimEnd()}${sentence} ${OLD_PLUGIN_ADVICE}`;
          }
          pending.resolve(resp);
        }
      } catch {
        console.error("Invalid response from plugin");
      }
    });

    ws.on("close", () => {
      if (this.dropConnection(fileKey, ws)) {
        console.error(`Plugin disconnected: ${fileName} (${fileKey})`);
      }
      this.rejectPendingForSocket(ws, `Plugin disconnected: ${fileName} (${fileKey})`);
    });

    ws.on("error", (err) => {
      console.error("WebSocket error:", err.message);
      this.dropConnection(fileKey, ws);
      this.rejectPendingForSocket(ws, `Plugin connection error (${fileName}): ${err.message}`);
    });
  }

  /**
   * Removes a file's connection when `ws` is still the one serving it, and remembers the file
   * as disconnected. A socket that a newer connection already replaced changes nothing.
   * @returns Whether the connection was removed.
   */
  private dropConnection(fileKey: string, ws: WebSocket): boolean {
    const current = this.connections.get(fileKey);
    if (current?.ws !== ws) return false;
    this.connections.delete(fileKey);
    this.departed.remember(
      fileKey,
      current.fileName,
      current.connectedAt,
      {
        durable: current.durable,
        keyReason: current.keyReason,
        editorType: current.editorType,
      },
      ++this.events
    );
    return true;
  }

  private rejectPendingForSocket(ws: WebSocket, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.ws === ws) {
        clearTimeout(p.timeout);
        this.pending.delete(id);
        p.reject(new Error(reason));
      }
    }
  }

  /**
   * Resolve which connection to use.
   * - A known fileKey selects that connection.
   * - With `exact`, any other key is refused, relaunchCandidates included, and a connected key
   *   now held by another plugin session than `options.session` is refused too: a tool's
   *   follow-up requests name the file that answered its first one, and must never reach a
   *   different file.
   * - Any other key is forgiven only for a read (`isReadRequest`): a request that changes the
   *   file or the editor is refused, listing the connected files.
   * - For a read, the key of a file that disconnected: a durable or `-w` key is answered only by
   *   itself reconnecting (relaunchCandidates is empty for it), so it is refused. Any other key
   *   selects the one file with its name and editor that connected since (assumed to be it,
   *   relaunched); no single such file refuses.
   * - For a read, any other unknown fileKey: a `relay-` key is refused; any other falls back to
   *   the only connected file, or to the one file whose name matches (see matchFile), with a
   *   notice.
   * - With no fileKey, one connected file is used; several throw with a helpful message.
   */
  private resolveConnection(
    requestType: string,
    fileKey?: string,
    options: SendOptions = {}
  ): { entry: ConnectionEntry; notice?: string; matchedBy?: MatchedBy } {
    // Present but blank names no file; read as omitted it would reach the only open file.
    if (isBlankFileKey(fileKey)) throw new Error(BLANK_FILE_KEY);
    if (fileKey) {
      const exact = this.connections.get(fileKey);
      if (exact && options.exact && options.session !== undefined) {
        // The key may have passed to another plugin session since the first answer: the
        // original closed and a copy holding the same stored id connected under it.
        if (exact.session !== options.session) {
          throw new Error(
            `${JSON.stringify(exact.fileName)} (fileKey: ${fileKey}) is now another plugin session than the one that answered this call's first request (the file was closed and reopened, or a copy took its key), so this request was not sent. Check the file with list_files, then call the tool again.`
          );
        }
      }
      if (exact) return { entry: exact, matchedBy: "key" };
      const available = this.listConnectedFiles();
      const listing = available.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ");
      const departed = this.departed.get(fileKey);
      if (options.exact) {
        const file = departed
          ? `${JSON.stringify(departed.fileName)} (fileKey: ${fileKey})`
          : `The file with fileKey "${fileKey}"`;
        throw new Error(
          `${file} is no longer connected, so this request was not sent to another file. Relaunch the relay plugin in that file, then call the tool again. ${
            available.length > 0
              ? `Connected files: ${listing}.`
              : "No files are currently connected."
          }`
        );
      }
      // Forgiveness is for reads alone. A request that changes the file or the editor (an edit,
      // the selection, the viewport) is never sent to a file the relay only guessed.
      if (!isReadRequest(requestType)) {
        const gone = departed
          ? `${JSON.stringify(departed.fileName)} (fileKey: ${fileKey}) disconnected. `
          : "";
        throw new Error(
          `${gone}No file is connected with fileKey "${fileKey}" right now, and ${requestType} changes the file or the editor, so the relay will not guess which file you meant (a stale key, a file's name or the only open file are forgiven for reads only). ${
            available.length > 0
              ? `Call list_files and pass the exact fileKey of the file to change. Connected files: ${listing}.`
              : "No files are currently connected. Open the relay plugin in the target file, then pass the exact fileKey from list_files."
          }`
        );
      }
      if (departed) {
        // Even a candidate is only assumed to be the same file, which is why only reads come
        // this far.
        const relaunched = relaunchCandidates(fileKey, departed, [...this.connections.values()]);
        const name = JSON.stringify(departed.fileName);
        if (relaunched.length === 1) {
          const [entry] = relaunched;
          return {
            entry,
            matchedBy: "relaunch",
            notice: `Note: ${name} (fileKey: ${fileKey}) disconnected. ${name} (fileKey: ${entry.fileKey}) connected since, in the same editor, and is assumed to be the same file relaunched, so this read used it. Pass fileKey "${entry.fileKey}" next time if it is.`,
          };
        }
        const which =
          relaunched.length > 1
            ? ` Several connected files are named ${name}, so the relay cannot tell which one it is; call list_files and pass the right fileKey.`
            : "";
        throw new Error(
          `${JSON.stringify(departed.fileName)} (fileKey: ${fileKey}) disconnected, so this call was not sent to another file. Relaunch the relay plugin in ${JSON.stringify(departed.fileName)}, then retry.${which} ${
            available.length > 0
              ? `Connected files: ${listing}.`
              : "No files are currently connected."
          }`
        );
      }
      // Never seen (or forgotten): an unknown relay- key is refused, others may fall back.
      const { file, notice, error, by } = matchFile(available, fileKey);
      if (error) throw new Error(error);
      const matched = file && this.connections.get(file.fileKey);
      if (matched) return { entry: matched, notice, ...(by ? { matchedBy: by } : {}) };
      const hint =
        available.length > 0
          ? ` Connected files: ${listing}. Call list_files and pass one of these fileKeys.`
          : " No files are currently connected. Open the relay plugin in the target file and retry.";
      throw new Error(`No plugin connected for fileKey "${fileKey}".${hint}`);
    }

    if (this.connections.size === 0) {
      throw new Error("No plugin connected. Open a Figma file and run the relay plugin.");
    }

    if (this.connections.size === 1) {
      return { entry: this.connections.values().next().value! };
    }

    const files = this.listConnectedFiles();
    throw new Error(
      `Multiple files connected. Specify a fileKey to choose which file to query. Connected files: ${files.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ")}. Use the list_files tool to see all connected files.`
    );
  }

  /** The leader's follower count changed: tell every plugin that asked. */
  setFollowerCount(count: number): void {
    if (count === this.followerCount) return;
    this.followerCount = count;
    for (const entry of this.connections.values()) {
      if (entry.wantsStatus) this.sendStatus(entry.ws);
    }
  }

  private sendStatus(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "relay-status", followers: this.followerCount }));
  }

  /** Expose this bridge's bounded completed-call history to the leader's status snapshot. */
  getActivity(): ActivityLog {
    return this.activity;
  }

  /** Return connection and latest-dispatch times for dashboard cards, without changing list_files. */
  describeConnections(): Array<ConnectedFile & { connectedAt: number; lastCallAt?: number }> {
    return [...this.connections.values()].map((entry) => ({
      fileKey: entry.fileKey,
      fileName: entry.fileName,
      ...(entry.editorType ? { editorType: entry.editorType } : {}),
      connectedAt: entry.connectedAt,
      ...(entry.lastCallAt === undefined ? {} : { lastCallAt: entry.lastCallAt }),
    }));
  }

  /**
   * Return public file identities and editor types, omitting dashboard timing fields. With
   * `withSessions`, each file also carries its plugin `session`: an internal listing for a tool
   * that dispatches against it (search's fan-out), never shown by list_files.
   */
  listConnectedFiles(withSessions = false): ListedFile[] {
    return [...this.connections.values()].map((entry) => ({
      fileKey: entry.fileKey,
      fileName: entry.fileName,
      ...(entry.editorType ? { editorType: entry.editorType } : {}),
      ...(entry.pluginVersion ? { pluginVersion: entry.pluginVersion } : {}),
      ...(entry.build ? { build: entry.build } : {}),
      ...(entry.durable === undefined ? {} : { durable: entry.durable }),
      ...(entry.keyReason ? { keyReason: entry.keyReason } : {}),
      ...(withSessions && entry.session !== undefined ? { session: entry.session } : {}),
    }));
  }

  /** Send a local request without params or an agent label, using the normal activity tracking. */
  send(requestType: string, nodeIds?: string[], fileKey?: string): Promise<BridgeResponse> {
    return this.sendWithParams(requestType, nodeIds, undefined, fileKey);
  }

  /**
   * Dispatch to the selected file and record one outcome, including timeout or disconnect errors.
   * Agent labels travel to the plugin; origin metadata stays in the leader's activity history.
   */
  sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>,
    fileKey?: string,
    agent?: string,
    origin: CallOrigin = { kind: "local" },
    options: SendOptions = {}
  ): Promise<BridgeResponse> {
    return new Promise((resolveCall, rejectCall) => {
      let entry: ConnectionEntry;
      let notice: string | undefined;
      let matchedBy: MatchedBy | undefined;
      try {
        ({ entry, notice, matchedBy } = this.resolveConnection(requestType, fileKey, options));
      } catch (err) {
        this.activity.start(requestType, origin, null)((err as Error).message);
        rejectCall(err);
        return;
      }

      // Every way this promise settles goes through these two, so each call is
      // logged exactly once, timeouts and disconnects included.
      const finish = this.activity.start(requestType, origin, {
        fileKey: entry.fileKey,
        fileName: entry.fileName,
      });
      const resolve = (plugin: BridgeResponse): void => {
        finish(plugin.error);
        // Named by the bridge, not the plugin: the file this request was actually sent to, its
        // plugin session, and how the request's fileKey found it.
        const resp: BridgeResponse = {
          ...plugin,
          fileKey: entry.fileKey,
          fileName: entry.fileName,
          ...(entry.session === undefined ? {} : { session: entry.session }),
          ...(matchedBy ? { matchedBy } : {}),
        };
        if (!notice) return resolveCall(resp);
        // The error text survives the follower hop, so the notice rides in it too.
        resolveCall({
          ...resp,
          notice,
          ...(resp.error
            ? {
                error: `${resp.error}

${notice}`,
              }
            : {}),
        });
      };
      // A failure after the file was chosen still names it, so a tool can stay on that file.
      const reject = (err: Error): void => {
        finish(err.message);
        const file = { fileKey: entry.fileKey, fileName: entry.fileName, matchedBy };
        if (!notice) return rejectCall(withFile(err, file));
        const withNotice = new Error(`${err.message}

${notice}`);
        withNotice.cause = err;
        rejectCall(withFile(withNotice, file));
      };
      const conn = entry.ws;

      if (conn.readyState !== WebSocket.OPEN) {
        reject(new Error("Plugin not connected"));
        return;
      }

      // Connection state outlives the bounded completed-call log, and updates
      // when a request leaves rather than when concurrent calls finish.
      entry.lastCallAt = Date.now();

      const requestId = this.nextId();
      const request: BridgeRequest = {
        type: requestType,
        requestId,
      };
      if (nodeIds && nodeIds.length > 0) {
        request.nodeIds = nodeIds;
      }
      if (agent) {
        request.agent = agent;
      }
      if (params && Object.keys(params).length > 0) {
        request.params = params;
      }

      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(timeoutMessage(requestType, requestId)));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(requestId, { resolve, reject, timeout, ws: conn });

      conn.send(JSON.stringify(request), (err) => {
        if (err) {
          clearTimeout(timeout);
          this.pending.delete(requestId);
          reject(err);
        }
      });
    });
  }

  private nextId(): string {
    this.counter++;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    return `req-${hh}${mm}${ss}-${this.counter}`;
  }

  close(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    // Reject all pending requests
    for (const [id, { reject, timeout }] of this.pending) {
      clearTimeout(timeout);
      reject(new Error("Bridge closed"));
    }
    this.pending.clear();

    for (const [, entry] of this.connections) {
      entry.ws.close();
    }
    this.connections.clear();
    this.wss.close();
  }
}

/** What an older plugin answers for a tool it does not know. */
const UNKNOWN_REQUEST = "Unknown request type";
const OLD_PLUGIN_ADVICE =
  "This file's relay plugin is older than the relay server. Relaunch it in Figma; list_files shows its version.";

/**
 * A second window's session key exactly as the plugin generates it (`createFileIdentity().rekey`
 * in plugin/src/main/file-identity.ts): the document's key, then `-w` and four base36
 * characters. The document's key is a stored relay id (`relay-<base36 time>-<8 base36>`, as
 * `newRelayId` makes it) or a Figma file key (20+ letters and digits).
 */
const WINDOW_KEY = /^(?:relay-[0-9a-z]+-[0-9a-z]{8}|[A-Za-z0-9]{20,})-w[0-9a-z]{4}$/;

/** Whether a key is a second window's generated session key: exact-only, never rerouted. */
export const isWindowKey = (key: string): boolean => WINDOW_KEY.test(key);

/**
 * Pick the connected file a call meant when its fileKey is not connected.
 * An exact key wins silently. Otherwise the only connected file, or the one file whose name
 * matches (any case), is used with a notice. Two or more candidates pick nothing.
 * An unknown `relay-` key, or a second window's generated key (`isWindowKey`, on a Figma key
 * too), is refused with `error`: it names a document or window that is not open.
 */
export function matchFile(
  files: ConnectedFile[],
  requested: string
): { file?: ConnectedFile; notice?: string; error?: string; by?: MatchedBy } {
  const exact = files.find((f) => f.fileKey === requested);
  if (exact) return { file: exact, by: "key" };
  // A durable relay key names one document, and a second window's key one window of it: never
  // route either to some other open file, not even for a read.
  if (/^relay-/.test(requested.trim()) || isWindowKey(requested.trim())) {
    const list = files.length
      ? files.map((f) => `${f.fileName} (${f.fileKey})`).join(", ")
      : "none";
    return {
      error: `That file is not open in Figma. Connected files: ${list}. Open the file and launch the relay plugin, or pass one of these fileKeys.`,
    };
  }
  const used = (
    f: ConnectedFile,
    why: string,
    by: MatchedBy
  ): { file: ConnectedFile; notice: string; by: MatchedBy } => ({
    file: f,
    by,
    notice: `Note: ${JSON.stringify(requested)} is not a connected fileKey, so this call used ${JSON.stringify(f.fileName)} (fileKey: ${f.fileKey}) ${why}. Pass fileKey "${f.fileKey}" next time.`,
  });
  // A name match is said as one even with a single file open: the caller's text was a name,
  // and must never be used as a key.
  const wanted = requested.trim().toLowerCase();
  const named = wanted ? files.filter((f) => f.fileName.toLowerCase() === wanted) : [];
  if (named.length === 1) return used(named[0], "because its name matches", "name");
  if (files.length === 1) {
    return used(files[0], "because it is the only connected file", "only-file");
  }
  return {};
}
