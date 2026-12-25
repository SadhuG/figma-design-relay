import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { STABLE_PORT } from "./port.js";
import { VERSION } from "./version.js";

/**
 * The relay's call history for the dashboard's reliability table: one JSON line per finished
 * call, in a small local file. Tool names, durations and error kinds only — never params,
 * results or error text. Nothing here is sent anywhere.
 */

export type ErrorKind = "timeout" | "not-connected" | "plugin" | "validation";

export const ERROR_KINDS: readonly ErrorKind[] = [
  "timeout",
  "not-connected",
  "plugin",
  "validation",
];

/** One call as the history file stores it. */
export interface HistoryEntry {
  /** When the call started, epoch ms. */
  at: number;
  tool: string;
  /** How long it took: for a job answered `running`, until the job ended. */
  ms: number;
  /** Set when the call failed. */
  errorKind?: ErrorKind;
  /** A requestKey repeat answered from its first job: nothing was sent to Figma. */
  duplicate?: boolean;
  /** The caller was answered `running` (or `queued`) at the wait limit; the job's end is its own entry. */
  running?: boolean;
  /** The job was cancelled on request: neither a success nor a failure of the tool. */
  cancelled?: boolean;
  /** The job ended lost: its plugin went away and the outcome is unknown. */
  lost?: boolean;
  /** The relay version that recorded it, so a regression after an update can be traced. */
  version?: string;
}

export type HistoryInput = Omit<HistoryEntry, "version">;

/** An entry with its stored line length; `written` once it is in the file. */
interface Item {
  entry: HistoryEntry;
  bytes: number;
  written: boolean;
}

export interface HistoryWindows {
  session: ToolStats[];
  week: ToolStats[];
  /** Set when the oldest call kept is newer than 7 days: the week view really starts here. */
  weekSince?: number;
}

/** A failed trim or read is tried again after this long, not on every call. */
export const RETRY_MS = 60_000;

export interface ToolStats {
  tool: string;
  /** Finished calls: neither duplicates nor `running` answers. */
  calls: number;
  errors: Record<ErrorKind, number>;
  /** Over finished calls, leaving out cancelled ones (a cancel's time says nothing about the tool). */
  medianMs: number;
  slowestMs: number;
  /** requestKey repeats answered from their first job. */
  duplicates: number;
  /** Calls answered `running` or `queued` at the wait limit; each job's end is also a call. */
  answeredRunning: number;
  /** Finished calls whose job was cancelled on request. */
  cancelled: number;
  /** Finished calls whose job ended lost (its plugin went away). */
  lost: number;
}

export const HISTORY_MAX_BYTES = 5_000_000;
export const WEEK_MS = 7 * 24 * 3_600_000;
export const HISTORY_DIR = ".figma-design-relay";

/**
 * The stable relay's history is `~/.figma-design-relay/history.jsonl`; any other port (a dev
 * slot, or an explicit FIGMA_DESIGN_RELAY_PORT) keeps its own file beside it, so two relays
 * never write one file.
 */
export function defaultHistoryPath(port: number, home: string = homedir()): string {
  const name = port === STABLE_PORT ? "history.jsonl" : `history-dev-${port}.jsonl`;
  return join(home, HISTORY_DIR, name);
}

// A plugin refusing a tool its editor can't run names inputs in passing ("requires FigJam").
const EDITOR_REFUSAL = /\bbut the plugin is currently in\b/;
// The bridge's timeout, a cancel the busy plugin didn't confirm in time, and the job ceilings
// (bridge.ts timeoutMessage, CANCEL_BUSY_MESSAGE, ceilingReason, QUEUED_CAP_REASON).
const TIMEOUT =
  /\btimed out\b|\bhas not confirmed the cancel\b|\bhas not finished sending the cancel\b|\bexceeded \d+ minutes\b|\b\d+-minute limit\b|\bWaited in the queue for \d+ minutes\b|\bstopped reporting progress\b/i;
// No socket for the file, or it closed under the call (bridge.ts resolveConnection, matchFile).
const NOT_CONNECTED =
  /\bNo plugin connected\b|\bPlugin not connected\b|\bPlugin disconnected\b|\bPlugin connection error\b|\bThat file is not open in Figma\b|^Bridge closed\b|\bThe plugin restarted\b/i;
// /rpc schema refusals (Zod) and refusals that name a missing or invalid input.
const VALIDATION =
  /\b(?:is|are) required\b|^Required$|\brequires\b|\bmust (?:be|not|have|contain)\b|\bInvalid\b|(?:^|: )Expected .+, received\b|\bUnrecognized key|\bwas already used for job\b|\bSpecify a fileKey\b|\btakes at most\b/i;

/**
 * Sort relay-made error text into one of four kinds; anything unrecognised is the plugin's.
 * Only for the relay's own words that weren't tagged where they were made: never run it over a
 * plugin's answer, which can carry a user script's free text ("Invalid fill", "timed out").
 */
export function classifyError(message: string): ErrorKind {
  if (EDITOR_REFUSAL.test(message)) return "plugin";
  if (TIMEOUT.test(message)) return "timeout";
  if (NOT_CONNECTED.test(message)) return "not-connected";
  if (VALIDATION.test(message)) return "validation";
  return "plugin";
}

function isErrorKind(value: unknown): value is ErrorKind {
  return typeof value === "string" && (ERROR_KINDS as readonly string[]).includes(value);
}

export const TOOL_NAME_LIMIT = 64;

/** A tool name as stored: at most 64 characters, `unknown` for anything but a non-empty string. */
function toolLabel(tool: unknown): string {
  return typeof tool === "string" && tool !== "" ? tool.slice(0, TOOL_NAME_LIMIT) : "unknown";
}

/** One stored line back to an entry, or null for a torn or foreign line. */
function parseLine(line: string): HistoryEntry | null {
  if (line.trim() === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
  if (typeof r.tool !== "string" || r.tool === "") return null;
  if (typeof r.ms !== "number" || !Number.isFinite(r.ms)) return null;
  const entry: HistoryEntry = { at: r.at, tool: toolLabel(r.tool), ms: r.ms };
  if (isErrorKind(r.errorKind)) entry.errorKind = r.errorKind;
  if (r.duplicate === true) entry.duplicate = true;
  if (r.running === true) entry.running = true;
  if (r.cancelled === true) entry.cancelled = true;
  if (r.lost === true) entry.lost = true;
  if (typeof r.version === "string") entry.version = r.version;
  return entry;
}

function median(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The history file and an in-memory copy of it. The file is read once, on first use; after
 * that, appends write one line and update the copy, and `summary` reads only the copy. Past
 * `maxBytes` the newest half is kept, rewritten through a temp file and a rename.
 *
 * Writes are best-effort: a failure (read-only home, full disk) never reaches the tool call.
 * It is kept in `lastError` for the dashboard until a write succeeds again; the session's
 * calls stay counted in memory, which is held to `maxBytes` on its own. A failed read is a
 * separate warning: it stays until a read succeeds, retried at most once a minute, and no
 * rewrite happens meanwhile (it would replace history that was never read).
 */
export class CallHistory {
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly version: string;
  private readonly readFile: (path: string) => string;
  /** Each entry with its stored line length, oldest first; null until loaded. */
  private entries: Item[] | null = null;
  /** Why the file couldn't be read; cleared by a read that works, never by a write. */
  private readError: string | undefined;
  private nextLoadAt = 0;
  /** A failed trim is not retried before this. */
  private nextTrimAt = 0;
  /** Bumped on every change to the entries, for the windows cache. */
  private revision = 0;
  private windowCache: { key: string; value: HistoryWindows } | null = null;
  /** Bytes really in the file: a failed write or trim leaves it alone, so the next one retries. */
  private fileSize = 0;
  /** Bytes the in-memory entries take as lines. */
  private memBytes = 0;
  /** The file ends mid-line (a torn write): the next append starts a new line first. */
  private needsNewline = false;
  private dirReady = false;
  private firstError: string | undefined;
  private readonly watchesFile: boolean;

  constructor(
    readonly path: string,
    opts: {
      maxBytes?: number;
      now?: () => number;
      version?: string;
      /** For tests: replaces reading the file. */
      readFile?: (path: string) => string;
    } = {}
  ) {
    this.readFile = opts.readFile ?? ((p) => readFileSync(p, "utf8"));
    // A test's stand-in file is not on disk, so only the real file is checked for deletion.
    this.watchesFile = opts.readFile === undefined;
    this.maxBytes = opts.maxBytes ?? HISTORY_MAX_BYTES;
    this.now = opts.now ?? Date.now;
    this.version = opts.version ?? VERSION;
  }

  /**
   * What to tell the dashboard, undefined while all is well: a failed read (until a read
   * works), else the first write failure since the last successful write.
   */
  get lastError(): string | undefined {
    return this.readError ?? this.firstError;
  }

  /** Record one call. Never throws. */
  append(input: HistoryInput): void {
    const entries = this.load();
    const entry: HistoryEntry = {
      at: input.at,
      tool: toolLabel(input.tool),
      ms: Math.max(0, input.ms),
    };
    if (input.errorKind) entry.errorKind = input.errorKind;
    if (input.duplicate) entry.duplicate = true;
    if (input.running) entry.running = true;
    if (input.cancelled) entry.cancelled = true;
    if (input.lost) entry.lost = true;
    entry.version = this.version;
    const line = `${JSON.stringify(entry)}\n`;
    const bytes = Buffer.byteLength(line);

    // A trim that failed is retried once a minute, for as long as the file stays over the cap;
    // in between (and while the file was never read) only the in-memory copy is held down.
    let ok = true;
    if (this.fileSize + bytes > this.maxBytes || this.memBytes + bytes > this.maxBytes) {
      const rewrite = this.readError === undefined && this.now() >= this.nextTrimAt;
      ok = this.trim(entries, this.maxBytes / 2 - bytes, rewrite);
      if (rewrite && !ok) this.nextTrimAt = this.now() + RETRY_MS;
    }
    const item: Item = { entry, bytes, written: false };
    entries.push(item);
    this.memBytes += bytes;
    this.revision += 1;
    const text = this.needsNewline ? `\n${line}` : line;
    if (this.write(() => appendFileSync(this.path, text))) {
      item.written = true;
      this.fileSize += Buffer.byteLength(text);
      this.needsNewline = false;
    } else {
      ok = false;
    }
    // Every write this call needed landed: a failure reported earlier is over.
    if (ok) this.firstError = undefined;
  }

  /** Per-tool figures for calls that started at or after `sinceMs`, busiest tool first. */
  summary(sinceMs: number): ToolStats[] {
    const byTool = new Map<string, { stats: ToolStats; durations: number[] }>();
    for (const { entry } of this.load()) {
      if (entry.at < sinceMs) continue;
      let slot = byTool.get(entry.tool);
      if (!slot) {
        slot = {
          stats: {
            tool: entry.tool,
            calls: 0,
            errors: { timeout: 0, "not-connected": 0, plugin: 0, validation: 0 },
            medianMs: 0,
            slowestMs: 0,
            duplicates: 0,
            answeredRunning: 0,
            cancelled: 0,
            lost: 0,
          },
          durations: [],
        };
        byTool.set(entry.tool, slot);
      }
      const { stats, durations } = slot;
      if (entry.duplicate) {
        stats.duplicates += 1;
        continue;
      }
      if (entry.running) {
        stats.answeredRunning += 1;
        continue;
      }
      stats.calls += 1;
      if (entry.cancelled) stats.cancelled += 1;
      else durations.push(entry.ms);
      if (entry.errorKind) stats.errors[entry.errorKind] += 1;
      if (entry.lost) stats.lost += 1;
    }
    const out: ToolStats[] = [];
    for (const { stats, durations } of byTool.values()) {
      durations.sort((a, b) => a - b);
      stats.medianMs = median(durations);
      stats.slowestMs = durations.at(-1) ?? 0;
      out.push(stats);
    }
    return out.sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  }

  /**
   * The dashboard's two windows: since `sessionStart`, and the last 7 days. The answer is kept
   * until a call is recorded, the minute turns or `sessionStart` changes, so the page's
   * polling doesn't rescan the history every two seconds.
   */
  windows(sessionStart: number): HistoryWindows {
    const entries = this.load();
    const now = this.now();
    const key = `${this.revision}|${Math.floor(now / 60_000)}|${sessionStart}`;
    if (this.windowCache?.key === key) return this.windowCache.value;
    const weekStart = now - WEEK_MS;
    let oldest = Infinity;
    for (const { entry } of entries) if (entry.at < oldest) oldest = entry.at;
    const value: HistoryWindows = {
      session: this.summary(sessionStart),
      week: this.summary(weekStart),
      ...(entries.length > 0 && oldest > weekStart ? { weekSince: oldest } : {}),
    };
    this.windowCache = { key, value };
    return value;
  }

  /**
   * Read the file on first use; a missing file is an empty history, and unreadable lines are
   * skipped. After a failed read, try again at most once a minute.
   */
  private load(): Item[] {
    this.noticeDeletion();
    if (!this.entries) {
      this.entries = [];
      this.readInto(this.entries);
    } else if (this.readError !== undefined && this.now() >= this.nextLoadAt) {
      this.readInto(this.entries);
    }
    return this.entries;
  }

  /**
   * A history file someone deleted (README: "Delete it any time to start the table over") is
   * noticed on the next call or dashboard poll, one stat each: the in-memory history starts
   * over too, instead of showing the old calls and writing them back on the next trim.
   */
  private noticeDeletion(): void {
    if (!this.watchesFile || !this.entries || this.fileSize === 0) return;
    if (existsSync(this.path)) return;
    this.entries = [];
    this.memBytes = 0;
    this.fileSize = 0;
    this.needsNewline = false;
    this.readError = undefined;
    this.windowCache = null;
    this.revision += 1;
  }

  private readInto(entries: Item[]): void {
    let text: string;
    try {
      text = this.readFile(this.path);
    } catch (err) {
      // No file yet. ENOTDIR (Linux and macOS): a file stands where its folder would be, which
      // the next write reports in its own words; Windows says ENOENT for both.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        this.readError = `Could not read the call history at ${this.path}: ${
          err instanceof Error ? err.message : String(err)
        }`;
        this.nextLoadAt = this.now() + RETRY_MS;
        // The file is there but unreadable: its real size still decides when it needs a trim.
        try {
          this.fileSize = statSync(this.path).size;
        } catch {
          // No size to go on: appends still work.
        }
        return;
      }
      text = "";
    }
    this.readError = undefined;
    this.fileSize = Buffer.byteLength(text);
    this.needsNewline = text.length > 0 && !text.endsWith("\n");
    const loaded: Item[] = [];
    for (const line of text.split("\n")) {
      const entry = parseLine(line);
      if (!entry) continue;
      loaded.push({ entry, bytes: Buffer.byteLength(line) + 1, written: true });
    }
    // Calls written while the file couldn't be read are in it now; ones that failed to write
    // are still only here.
    const unwritten = entries.filter((item) => !item.written);
    entries.splice(0, entries.length, ...loaded, ...unwritten);
    this.memBytes = entries.reduce((sum, item) => sum + item.bytes, 0);
    this.revision += 1;
  }

  /**
   * Keep the newest entries that fit in `budget` bytes; with `rewrite`, also replace the file
   * with just those. If the rewrite fails, the file and its size are as they were.
   */
  private trim(entries: Item[], budget: number, rewrite: boolean): boolean {
    let kept = 0;
    let start = entries.length;
    while (start > 0 && kept + entries[start - 1].bytes <= budget) {
      start -= 1;
      kept += entries[start].bytes;
    }
    this.revision += 1;
    if (!rewrite) {
      const dropped = entries.splice(0, start);
      this.memBytes -= dropped.reduce((sum, item) => sum + item.bytes, 0);
      return false;
    }
    entries.splice(0, start);
    // Lines read from disk are rewritten as this relay writes them: recount their bytes.
    const lines = entries.map((item) => {
      const line = `${JSON.stringify(item.entry)}\n`;
      item.bytes = Buffer.byteLength(line);
      return line;
    });
    this.memBytes = entries.reduce((sum, item) => sum + item.bytes, 0);
    const rewritten = this.write(() => {
      const temp = `${this.path}.${process.pid}.tmp`;
      try {
        writeFileSync(temp, lines.join(""));
        renameSync(temp, this.path);
      } catch (err) {
        try {
          rmSync(temp, { force: true });
        } catch {
          // Whatever blocks the temp file is reported through the original error.
        }
        throw err;
      }
    });
    if (rewritten) {
      this.fileSize = this.memBytes;
      this.needsNewline = false;
      for (const item of entries) item.written = true;
    }
    return rewritten;
  }

  /** Run one write; true when it landed. A failure is remembered, never thrown. */
  private write(action: () => void): boolean {
    try {
      if (!this.dirReady) {
        mkdirSync(dirname(this.path), { recursive: true });
        this.dirReady = true;
      }
      action();
      return true;
    } catch (err) {
      if (this.firstError === undefined) {
        const reason = err instanceof Error ? err.message : String(err);
        this.firstError = `Could not write the call history at ${this.path}: ${reason}`;
      }
      return false;
    }
  }
}
