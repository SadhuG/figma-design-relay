import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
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
  /\btimed out\b|\bthe cancel couldn't be confirmed\b|\bexceeded \d+ minutes\b|\b\d+-minute limit\b|\bWaited in the queue for \d+ minutes\b|\bstopped reporting progress\b/i;
// No socket for the file, or it closed under the call (bridge.ts resolveConnection, matchFile).
const NOT_CONNECTED =
  /\bNo plugin connected\b|\bPlugin not connected\b|\bPlugin disconnected\b|\bPlugin connection error\b|\bThat file is not open in Figma\b|^Bridge closed$|\bThe plugin restarted\b/i;
// /rpc schema refusals (Zod) and refusals that name a missing or invalid input.
const VALIDATION =
  /\b(?:is|are) required\b|^Required$|\brequires\b|\bmust (?:be|not|have|contain)\b|\bInvalid\b|^Expected .+, received\b|\bUnrecognized key|\bwas already used for job\b|\bSpecify a fileKey\b|\btakes at most\b/i;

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
 * calls stay counted in memory, which is held to `maxBytes` on its own.
 */
export class CallHistory {
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly version: string;
  /** Each entry with its stored line length, oldest first; null until loaded. */
  private entries: Array<{ entry: HistoryEntry; bytes: number }> | null = null;
  /** Bytes really in the file: a failed write or trim leaves it alone, so the next one retries. */
  private fileSize = 0;
  /** Bytes the in-memory entries take as lines. */
  private memBytes = 0;
  /** The file ends mid-line (a torn write): the next append starts a new line first. */
  private needsNewline = false;
  private dirReady = false;
  private firstError: string | undefined;

  constructor(
    readonly path: string,
    opts: { maxBytes?: number; now?: () => number; version?: string } = {}
  ) {
    this.maxBytes = opts.maxBytes ?? HISTORY_MAX_BYTES;
    this.now = opts.now ?? Date.now;
    this.version = opts.version ?? VERSION;
  }

  /**
   * The first failure since the last successful write, worded for the dashboard; undefined
   * while all is well.
   */
  get lastError(): string | undefined {
    return this.firstError;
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

    // A trim that failed before is retried here, for as long as the file stays over the cap.
    let ok = true;
    if (this.fileSize + bytes > this.maxBytes || this.memBytes + bytes > this.maxBytes) {
      ok = this.trim(entries, this.maxBytes / 2 - bytes);
    }
    entries.push({ entry, bytes });
    this.memBytes += bytes;
    const text = this.needsNewline ? `\n${line}` : line;
    if (this.write(() => appendFileSync(this.path, text))) {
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

  /** The dashboard's two windows: since `sessionStart`, and the last 7 days. */
  windows(sessionStart: number): { session: ToolStats[]; week: ToolStats[] } {
    return { session: this.summary(sessionStart), week: this.summary(this.now() - WEEK_MS) };
  }

  /** Read the file once; a missing file is an empty history, and unreadable lines are skipped. */
  private load(): Array<{ entry: HistoryEntry; bytes: number }> {
    if (this.entries) return this.entries;
    const entries: Array<{ entry: HistoryEntry; bytes: number }> = [];
    this.entries = entries;
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.remember("read", err);
      return entries;
    }
    this.fileSize = Buffer.byteLength(text);
    this.needsNewline = text.length > 0 && !text.endsWith("\n");
    for (const line of text.split("\n")) {
      const entry = parseLine(line);
      if (!entry) continue;
      const bytes = Buffer.byteLength(line) + 1;
      entries.push({ entry, bytes });
      this.memBytes += bytes;
    }
    return entries;
  }

  /**
   * Keep the newest entries that fit in `budget` bytes, and rewrite the file with just those.
   * If the rewrite fails, the file and its size are as they were, so the next append retries.
   */
  private trim(entries: Array<{ entry: HistoryEntry; bytes: number }>, budget: number): boolean {
    let kept = 0;
    let start = entries.length;
    while (start > 0 && kept + entries[start - 1].bytes <= budget) {
      start -= 1;
      kept += entries[start].bytes;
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
      this.remember("write", err);
      return false;
    }
  }

  private remember(what: "read" | "write", err: unknown): void {
    if (this.firstError !== undefined) return;
    const reason = err instanceof Error ? err.message : String(err);
    this.firstError = `Could not ${what} the call history at ${this.path}: ${reason}`;
  }
}
