/** The plugins connected to this leader, and which of them a call's fileKey means. */
import { WebSocket } from "ws";
import { classifyError } from "./history.js";
import type { ErrorKind } from "./history.js";
import { isReadRequest } from "./reads.js";
import {
  BLANK_FILE_KEY,
  compact,
  EDITOR_TYPES,
  isBlankFileKey,
  isReservedRelayKey,
  isWindowKey,
} from "./types.js";
import type { ConnectedFile, ListedFile, MatchedBy, SendOptions } from "./types.js";

/**
 * An error the relay made itself, tagged with its kind for the call history. A plugin's answer
 * is never tagged: it counts as the plugin's, whatever its text says.
 */
export const relayError = (message: string, errorKind: ErrorKind): Error =>
  Object.assign(new Error(message), { errorKind });

export const relayKind = (err: Error & { errorKind?: ErrorKind }): ErrorKind =>
  err.errorKind ?? classifyError(err.message);

/** What a plugin dials with, cleaned: the socket URL is untrusted. */
export interface Dialled extends ConnectedFile {
  /** One id per plugin run. A plugin before 0.13.0 sends none. */
  session?: string;
  /** The panel's number for this attempt; it only goes up within a session. */
  attempt?: number;
  /** It understands `relay-status` frames. */
  wantsStatus?: boolean;
  /** It understands `relay-settled`. */
  settledAcks?: boolean;
}

export interface Connection extends Dialled {
  ws: WebSocket;
  session: string;
  /** The session is the relay's own token: the plugin sent none. */
  legacySession?: boolean;
  isAlive: boolean;
  connectedAt: number;
  /** Its key's first connection's place in the order of connects and departures. */
  connectSeq: number;
  lastCallAt?: number;
}

const KEY_REASONS = ["duplicate", "readonly"] as const;

/** What a plugin's socket URL says of it; undefined without a usable key. */
export function readDialled(url: string): Dialled | undefined {
  const query = Object.fromEntries(new URL(url, "http://localhost").searchParams);
  const label = (value?: string) => (/^[\w.:+-]{1,64}$/.test(value ?? "") ? value : undefined);
  // From 0.13.0 on a plugin's relay- key comes as relayKey; its fileKey is a session key, for a
  // 0.12 leader, which can't keep two copies with one stored key apart.
  const relayKey = query.relayKey?.trim();
  const fileKey = relayKey?.startsWith("relay-") ? relayKey : query.fileKey?.trim();
  if (!fileKey) return undefined;
  const { keyReason, durable, attempt } = query;
  return compact({
    fileKey,
    fileName: query.fileName ?? "Unknown",
    editorType: EDITOR_TYPES.find((known) => known === query.editorType),
    pluginVersion: label(query.pluginVersion),
    build: label(query.build),
    session: label(query.session),
    attempt: /^[0-9]{1,15}$/.test(attempt ?? "") ? Number(attempt) : undefined,
    durable: durable === "1" ? true : durable === "0" ? false : undefined,
    keyReason: durable === "0" ? KEY_REASONS.find((known) => known === keyReason) : undefined,
    wantsStatus: query.relayStatus === "1",
    settledAcks: query.settledAcks === "1",
  });
}

/**
 * What to do with a plugin dialling a key, decided once, on arrival. `rekey`: another run holds
 * it on an open socket, so the newcomer is a second copy or window and takes a key of its own.
 * Never make it wait for the holder to go: a copy opened beside it must not inherit its key, and
 * Figma closes a file's old run before starting the new one, so a relaunch finds the key free.
 * `obsolete`: an older attempt of the same run, arriving after the one that replaced it.
 */
export function connectionDecision(
  existing: { session: string; open: boolean; attempt?: number } | undefined,
  session: string,
  attempt?: number
): "accept" | "replace" | "rekey" | "obsolete" {
  if (!existing) return "accept";
  if (existing.session !== session) return existing.open ? "rekey" : "replace";
  return (attempt ?? Infinity) < (existing.attempt ?? -Infinity) ? "obsolete" : "replace";
}

/** How many disconnected files are remembered, and for how long. */
export const MAX_DEPARTED = 64;
export const DEPARTED_TTL_MS = 60 * 60 * 1000;
/** How many file keys' first-connection places are kept. */
export const MAX_FIRST_SEEN = 1024;

const NONE_CONNECTED = "No files are currently connected.";

/** Forget the oldest entries of a Map or Set (it iterates in insertion order) past `max`. */
export function trimOldest(kept: Map<string, unknown> | Set<string>, max: number): void {
  for (const key of kept.keys()) {
    if (kept.size <= max) return;
    kept.delete(key);
  }
}

export class Connections extends Map<string, Connection> {
  /** Counts connects and departures: clock times can tie or step backwards. */
  private events = 0;
  /**
   * Each key's first connection, kept across its reconnects: only a key first seen after a file
   * left can be that file relaunched.
   */
  private firstSeen = new Map<string, number>();
  /** When a first connection was first forgotten: a key first seen since may be an old one. */
  private forgotAt = Infinity;
  private departed = new Map<string, { file: Connection; at: number; seq: number }>();

  constructor(private maxFirstSeen = MAX_FIRST_SEEN) {
    super();
  }

  /** File a socket under its key. A plugin with no session gets a token for this connection. */
  open(ws: WebSocket, dialled: Dialled, token: string): Connection {
    const { fileKey } = dialled;
    this.departed.delete(fileKey);
    if (!this.firstSeen.has(fileKey)) this.firstSeen.set(fileKey, ++this.events);
    const entry: Connection = {
      ...dialled,
      ws,
      session: dialled.session ?? token,
      legacySession: dialled.session === undefined,
      isAlive: true,
      connectedAt: Date.now(),
      connectSeq: this.firstSeen.get(fileKey)!,
    };
    this.set(fileKey, entry);
    this.pruneFirstSeen();
    return entry;
  }

  /** Remove a file's connection, if this one still serves it, and remember it as disconnected. */
  drop(entry: Connection): boolean {
    if (this.get(entry.fileKey) !== entry) return false;
    this.delete(entry.fileKey);
    this.departed.delete(entry.fileKey);
    this.departed.set(entry.fileKey, { file: entry, at: Date.now(), seq: ++this.events });
    trimOldest(this.departed, MAX_DEPARTED);
    this.pruneFirstSeen();
    return true;
  }

  private pruneFirstSeen(): void {
    for (const key of this.firstSeen.keys()) {
      if (this.firstSeen.size <= this.maxFirstSeen) return;
      if (this.has(key)) continue;
      this.firstSeen.delete(key);
      this.forgotAt = Math.min(this.forgotAt, ++this.events);
    }
  }

  /** The keys of files that disconnected within the hour, oldest first. */
  departedKeys(): string[] {
    const oldest = Date.now() - DEPARTED_TTL_MS;
    for (const [key, { at }] of this.departed) if (at < oldest) this.departed.delete(key);
    return [...this.departed.keys()];
  }

  /** The connected files; with `withSessions`, the internal listing search dispatches against. */
  files(withSessions = false): ListedFile[] {
    return [...this.values()].map((entry) => {
      const { fileKey, fileName, editorType, pluginVersion, build, durable, keyReason } = entry;
      return compact({
        fileKey,
        fileName,
        editorType,
        pluginVersion,
        build,
        durable,
        keyReason,
        hasNotes: entry.hasNotes,
        session: withSessions ? entry.session : undefined,
      });
    });
  }

  /**
   * The connection a request goes to. Exactly its fileKey, or with none the only file open. Any
   * other key is forgiven for a read alone, with a notice, and never a departed durable or `-w`
   * key, nor an unknown `relay-` one.
   */
  resolve(
    requestType: string,
    requested?: string,
    options: SendOptions = {}
  ): { entry: Connection; notice?: string; matchedBy?: MatchedBy } {
    if (isBlankFileKey(requested)) throw relayError(BLANK_FILE_KEY, "validation");
    const exact = options.exact || options.session !== undefined;
    if (exact && !requested) {
      throw relayError(
        "Exact routing needs a fileKey, and none was given, so this request was not sent to a guessed file. Call the tool again; pass a fileKey from list_files if several files are open.",
        "validation"
      );
    }
    const files = this.files();
    const listing = files.map((f) => `"${f.fileName}" (fileKey: ${f.fileKey})`).join(", ");
    if (requested === undefined) {
      const [only] = this.values();
      if (this.size === 1) return { entry: only };
      if (this.size > 1) {
        throw relayError(
          `Multiple files connected. Specify a fileKey to choose which file to query. Connected files: ${listing}. Use the list_files tool to see all connected files.`,
          "validation"
        );
      }
      throw relayError(
        "No plugin connected. Open a Figma file and run the relay plugin.",
        "not-connected"
      );
    }
    const refuse = (message: string): Error => relayError(message, "not-connected");
    // Every lookup uses the trimmed key; only the name match keeps the caller's own text.
    const fileKey = requested.trim();
    const entry = this.get(fileKey);
    if (entry && options.session !== undefined && entry.session !== options.session) {
      throw refuse(
        `${JSON.stringify(entry.fileName)} (fileKey: ${fileKey}) is now another plugin session than the one that answered this call's first request (the file was closed and reopened, or a copy took its key), so this request was not sent. Check the file with list_files, then call the tool again.`
      );
    }
    if (entry) return { entry, matchedBy: "key" };
    const connected = listing ? `Connected files: ${listing}.` : NONE_CONNECTED;
    const departed = this.departedKeys().includes(fileKey) && this.departed.get(fileKey);
    const name = departed ? JSON.stringify(departed.file.fileName) : "";
    const gone = departed ? `${name} (fileKey: ${fileKey})` : "";
    if (exact) {
      throw refuse(
        `${gone || `The file with fileKey "${fileKey}"`} is no longer connected, so this request was not sent to another file. Relaunch the relay plugin in that file, then call the tool again. ${connected}`
      );
    }
    if (!isReadRequest(requestType)) {
      throw refuse(
        `${gone && `${gone} disconnected. `}No file is connected with fileKey "${fileKey}" right now, and ${requestType} changes the file or the editor, so the relay will not guess which file you meant (a stale key, a file's name or the only open file are forgiven for reads only). ${
          listing
            ? `Call list_files and pass the exact fileKey of the file to change. ${connected}`
            : `${NONE_CONNECTED} Open the relay plugin in the target file, then pass the exact fileKey from list_files.`
        }`
      );
    }
    if (departed) {
      const found = this.relaunched(fileKey, departed);
      // A key first seen after others were forgotten may be an old file reconnecting.
      const uncertain = found.some((file) => file.connectSeq > this.forgotAt);
      if (found.length === 1 && !uncertain) {
        const [file] = found;
        return {
          entry: file,
          matchedBy: "relaunch",
          notice: `Note: ${gone} disconnected. ${name} (fileKey: ${file.fileKey}) connected since, in the same editor, and is assumed to be the same file relaunched, so this read used it. Pass fileKey "${file.fileKey}" next time if it is.`,
        };
      }
      const which =
        found.length > 1
          ? ` Several connected files are named ${name}, so the relay cannot tell which one it is; call list_files and pass the right fileKey.`
          : uncertain
            ? ` The relay cannot tell whether the connected file named ${name} opened after it left; call list_files and pass the right fileKey.`
            : "";
      throw refuse(
        `${gone} disconnected, so this call was not sent to another file. Relaunch the relay plugin in ${name}, then retry.${which} ${connected}`
      );
    }
    const { file, notice, error, by } = matchFile(files, requested);
    if (file) return { entry: this.get(file.fileKey)!, notice, matchedBy: by };
    throw refuse(
      error ??
        `No plugin connected for fileKey "${fileKey}". ${
          listing
            ? `${connected} Call list_files and pass one of these fileKeys.`
            : `${NONE_CONNECTED} Open the relay plugin in the target file and retry.`
        }`
    );
  }

  /**
   * The files that may be a departed one back under another key. A durable key and a `-w…` key
   * (a second window, or a copy) answer only for themselves. Any other may be answered by a file
   * of the same name and editor first seen after it left.
   */
  private relaunched(key: string, { file: was, seq }: { file: Connection; seq: number }) {
    if (was.durable || was.keyReason === "duplicate" || isWindowKey(key)) return [];
    return [...this.values()].filter(
      (file) =>
        file.fileName === was.fileName &&
        file.editorType === was.editorType &&
        file.connectSeq > seq
    );
  }
}

/**
 * The one connected file a name means: as displayed first, then trimmed and in any case. Two
 * that still tie are `"ambiguous"`. Shared with Code Connect's filter.
 */
export function matchFileName(
  files: readonly ConnectedFile[],
  requested: string
): ConnectedFile | "ambiguous" | undefined {
  const wanted = requested.trim().toLowerCase();
  if (!wanted) return undefined;
  const displayed = files.filter((f) => f.fileName === requested);
  if (displayed.length === 1) return displayed[0];
  const named = files.filter((f) => f.fileName.trim().toLowerCase() === wanted);
  return named.length > 1 ? "ambiguous" : named[0];
}

/** The connected file a read meant when its fileKey is not connected: by name, else the only one. */
export function matchFile(
  files: ConnectedFile[],
  requested: string
): { file?: ConnectedFile; notice?: string; error?: string; by?: MatchedBy } {
  const exact = files.find((f) => f.fileKey === requested);
  if (exact) return { file: exact, by: "key" };
  if (isReservedRelayKey(requested.trim())) {
    const list = files.map((f) => `${f.fileName} (${f.fileKey})`).join(", ") || "none";
    return {
      error: `That file is not open in Figma. Connected files: ${list}. Open the file and launch the relay plugin, or pass one of these fileKeys.`,
    };
  }
  const named = matchFileName(files, requested);
  const file = named ?? (files.length === 1 ? files[0] : undefined);
  if (!file || file === "ambiguous") return {};
  const why = named ? "because its name matches" : "because it is the only connected file";
  return {
    file,
    by: named ? "name" : "only-file",
    notice: `Note: ${JSON.stringify(requested)} is not a connected fileKey, so this call used ${JSON.stringify(file.fileName)} (fileKey: ${file.fileKey}) ${why}. Pass fileKey "${file.fileKey}" next time.`,
  };
}
