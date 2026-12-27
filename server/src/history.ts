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
import { errorText } from "./types.js";
import { VERSION } from "./version.js";

/**
 * The call history for the dashboard's reliability table: one JSON line per finished call in a
 * small local file. Tool names, durations and error kinds only, never params, results or error
 * text. Nothing here is sent anywhere.
 */

export const ERROR_KINDS = ["timeout", "not-connected", "plugin", "validation"] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

/** One call as the history file stores it. */
export interface HistoryEntry {
  /** When the call started, epoch ms. */
  at: number;
  tool: string;
  /** For a job answered `running`, until the job ended. */
  ms: number;
  errorKind?: ErrorKind;
  /** A requestKey repeat: nothing was sent to Figma. */
  duplicate?: boolean;
  /** Answered at the wait limit; the job's end is its own entry. */
  running?: boolean;
  /** Neither a success nor a failure of the tool. */
  cancelled?: boolean;
  lost?: boolean;
  /** The relay version that recorded it. */
  version?: string;
}

export type HistoryInput = Omit<HistoryEntry, "version">;

export interface ToolStats {
  tool: string;
  /** Finished calls: neither duplicates nor `running` answers. */
  calls: number;
  errors: Record<ErrorKind, number>;
  /** Both leave out cancelled calls. */
  medianMs: number;
  slowestMs: number;
  duplicates: number;
  answeredRunning: number;
  cancelled: number;
  lost: number;
}

export interface HistoryWindows {
  session: ToolStats[];
  week: ToolStats[];
  /** Set when the oldest call kept is newer than 7 days: the week really starts here. */
  weekSince?: number;
}

/** A failed trim or read is tried again after this long, not on every call. */
export const RETRY_MS = 60_000;
export const HISTORY_MAX_BYTES = 5_000_000;
export const WEEK_MS = 7 * 24 * 3_600_000;
export const HISTORY_DIR = ".figma-design-relay";
export const TOOL_NAME_LIMIT = 64;

/** Every port but the stable one keeps its own file, so two relays never write one. */
export const defaultHistoryPath = (port: number, home: string = homedir()): string =>
  join(home, HISTORY_DIR, port === STABLE_PORT ? "history.jsonl" : `history-dev-${port}.jsonl`);

/**
 * The relay's own error wording by kind, first match first; anything unrecognised is the
 * plugin's. Never run it over a plugin's answer, which can carry a script's free text.
 */
const KIND_PATTERNS: Array<[ErrorKind, RegExp]> = [
  // An editor refusal names inputs in passing ("requires FigJam").
  ["plugin", /\bbut the plugin is currently in\b/],
  [
    "timeout",
    /\btimed out\b|\bhas not confirmed the cancel\b|\bhas not finished sending the cancel\b|\bexceeded \d+ minutes\b|\b\d+-minute limit\b|\bWaited in the queue for \d+ minutes\b|\bstopped reporting progress\b/i,
  ],
  [
    "not-connected",
    /\bNo plugin connected\b|\bPlugin not connected\b|\bPlugin disconnected\b|\bPlugin connection error\b|\bThat file is not open in Figma\b|^Bridge closed\b|\bThe plugin restarted\b/i,
  ],
  [
    "validation",
    /\b(?:is|are) required\b|^Required$|\brequires\b|\bmust (?:be|not|have|contain)\b|\bInvalid\b|(?:^|: )Expected .+, received\b|\bUnrecognized key|\bwas already used for job\b|\bSpecify a fileKey\b|\btakes at most\b/i,
  ],
];

export const classifyError = (message: string): ErrorKind =>
  KIND_PATTERNS.find(([, pattern]) => pattern.test(message))?.[0] ?? "plugin";

const FLAGS = ["duplicate", "running", "cancelled", "lost"] as const;

/** An entry with only what the file stores, or null for a torn or foreign line. */
function cleanEntry(raw: Partial<Record<keyof HistoryEntry, unknown>> | null): HistoryEntry | null {
  const { at, tool, ms, version } = raw ?? {};
  if (!Number.isFinite(at) || !Number.isFinite(ms) || typeof tool !== "string" || !tool) {
    return null;
  }
  const entry = { at, tool: tool.slice(0, TOOL_NAME_LIMIT), ms } as HistoryEntry;
  const errorKind = ERROR_KINDS.find((kind) => kind === raw!.errorKind);
  if (errorKind) entry.errorKind = errorKind;
  for (const flag of FLAGS) if (raw![flag] === true) entry[flag] = true;
  if (typeof version === "string") entry.version = version;
  return entry;
}

function parseLine(line: string): HistoryEntry | null {
  try {
    return cleanEntry(JSON.parse(line));
  } catch {
    return null;
  }
}

const toLine = (entry: HistoryEntry): string => `${JSON.stringify(entry)}\n`;

/** An entry with its stored line length; `written` once it is in the file. */
interface Item {
  entry: HistoryEntry;
  bytes: number;
  written: boolean;
}

const sizeOf = (items: Item[]): number => items.reduce((sum, item) => sum + item.bytes, 0);

/**
 * The history file and an in-memory copy of it, read once on first use. Past `maxBytes` the
 * newest half is kept. Writes are best-effort: a failure never reaches the tool call, and stays
 * in `lastError` until a write succeeds. A failed read is a warning of its own: it stays until a
 * read succeeds, and no rewrite happens meanwhile (it would replace history never read).
 */
export class CallHistory {
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly version: string;
  private readonly readFile: (path: string) => string;
  /** A test's stand-in file is not on disk, so only the real one is checked for deletion. */
  private readonly watchesFile: boolean;
  /** Oldest first; null until loaded. */
  private entries: Item[] | null = null;
  private readError: string | undefined;
  private writeError: string | undefined;
  private nextLoadAt = 0;
  private nextTrimAt = 0;
  private windowCache: { key: string; value: HistoryWindows } | null = null;
  /** Bytes really in the file, and those the in-memory entries take. */
  private fileSize = 0;
  private memBytes = 0;
  /** The file ends mid-line (a torn write). */
  private needsNewline = false;

  constructor(
    readonly path: string,
    opts: {
      maxBytes?: number;
      now?: () => number;
      version?: string;
      readFile?: (path: string) => string;
    } = {}
  ) {
    this.readFile = opts.readFile ?? ((p) => readFileSync(p, "utf8"));
    this.watchesFile = opts.readFile === undefined;
    this.maxBytes = opts.maxBytes ?? HISTORY_MAX_BYTES;
    this.now = opts.now ?? Date.now;
    this.version = opts.version ?? VERSION;
  }

  /** What to tell the dashboard, undefined while all is well. */
  get lastError(): string | undefined {
    return this.readError ?? this.writeError;
  }

  /** Record one call. Never throws. */
  append(input: HistoryInput): void {
    const entries = this.load();
    const entry = cleanEntry({
      ...input,
      tool: typeof input.tool === "string" && input.tool ? input.tool : "unknown",
      ms: Math.max(0, input.ms),
      version: this.version,
    })!;
    const bytes = Buffer.byteLength(toLine(entry));
    let ok = true;
    if (Math.max(this.fileSize, this.memBytes) + bytes > this.maxBytes) {
      // Between retries of a failed trim, only the in-memory copy is held down.
      const rewrite = this.readError === undefined && this.now() >= this.nextTrimAt;
      ok = this.trim(entries, this.maxBytes / 2 - bytes, rewrite);
      if (rewrite && !ok) this.nextTrimAt = this.now() + RETRY_MS;
    }
    const text = `${this.needsNewline ? "\n" : ""}${toLine(entry)}`;
    const written = this.write(() => appendFileSync(this.path, text));
    entries.push({ entry, bytes, written });
    this.memBytes += bytes;
    this.windowCache = null;
    if (!written) return;
    this.fileSize += Buffer.byteLength(text);
    this.needsNewline = false;
    // Every write this call needed landed: a failure reported earlier is over.
    if (ok) this.writeError = undefined;
  }

  /** Per-tool figures for calls that started at or after `sinceMs`, busiest tool first. */
  summary(sinceMs: number): ToolStats[] {
    const byTool = new Map<string, { stats: ToolStats; durations: number[] }>();
    for (const { entry } of this.load()) {
      if (entry.at < sinceMs) continue;
      const slot = byTool.get(entry.tool) ?? { stats: noCalls(entry.tool), durations: [] };
      byTool.set(entry.tool, slot);
      const { stats, durations } = slot;
      if (entry.duplicate) stats.duplicates += 1;
      else if (entry.running) stats.answeredRunning += 1;
      else {
        stats.calls += 1;
        if (entry.cancelled) stats.cancelled += 1;
        else durations.push(entry.ms);
        if (entry.errorKind) stats.errors[entry.errorKind] += 1;
        if (entry.lost) stats.lost += 1;
      }
    }
    return [...byTool.values()]
      .map(({ stats, durations }) => {
        const sorted = durations.sort((a, b) => a - b);
        const [low, high] = [(sorted.length - 1) >> 1, sorted.length >> 1];
        const medianMs = sorted.length ? (sorted[low] + sorted[high]) / 2 : 0;
        return { ...stats, medianMs, slowestMs: sorted.at(-1) ?? 0 };
      })
      .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  }

  /** Since `sessionStart`, and the last 7 days; cached until a call is recorded or a minute turns. */
  windows(sessionStart: number): HistoryWindows {
    const entries = this.load();
    const now = this.now();
    const key = `${Math.floor(now / 60_000)}|${sessionStart}`;
    if (this.windowCache?.key === key) return this.windowCache.value;
    const weekStart = now - WEEK_MS;
    const oldest = entries.reduce((least, { entry }) => Math.min(least, entry.at), Infinity);
    const value: HistoryWindows = {
      session: this.summary(sessionStart),
      week: this.summary(weekStart),
      ...(entries.length > 0 && oldest > weekStart ? { weekSince: oldest } : {}),
    };
    this.windowCache = { key, value };
    return value;
  }

  private load(): Item[] {
    // Someone deleted the file to start the table over: the in-memory copy starts over too.
    const deleted = this.watchesFile && this.fileSize > 0 && !existsSync(this.path);
    if (!this.entries || deleted) {
      this.entries = [];
      this.readInto(this.entries);
    } else if (this.readError !== undefined && this.now() >= this.nextLoadAt) {
      this.readInto(this.entries);
    }
    return this.entries;
  }

  private readInto(entries: Item[]): void {
    let text = "";
    try {
      text = this.readFile(this.path);
    } catch (err) {
      // ENOTDIR: a file stands where its folder would be, which the next write reports.
      if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) {
        this.readError = `Could not read the call history at ${this.path}: ${errorText(err)}`;
        this.nextLoadAt = this.now() + RETRY_MS;
        // Its real size still decides when it needs a trim.
        try {
          this.fileSize = statSync(this.path).size;
        } catch {
          // No size to go on: appends still work.
        }
        return;
      }
    }
    this.readError = undefined;
    this.fileSize = Buffer.byteLength(text);
    this.needsNewline = text.length > 0 && !text.endsWith("\n");
    const loaded = text.split("\n").flatMap((line): Item[] => {
      const entry = parseLine(line);
      return entry ? [{ entry, bytes: Buffer.byteLength(line) + 1, written: true }] : [];
    });
    // Calls that failed to write while the file couldn't be read are still only here.
    const unwritten = entries.filter((item) => !item.written);
    entries.splice(0, entries.length, ...loaded, ...unwritten);
    this.memBytes = sizeOf(entries);
    this.windowCache = null;
  }

  /** Keep the newest entries that fit in `budget`; with `rewrite`, replace the file with them. */
  private trim(entries: Item[], budget: number, rewrite: boolean): boolean {
    let kept = 0;
    let start = entries.length;
    while (start > 0 && kept + entries[start - 1].bytes <= budget) kept += entries[--start].bytes;
    entries.splice(0, start);
    if (rewrite) for (const item of entries) item.bytes = Buffer.byteLength(toLine(item.entry));
    this.memBytes = sizeOf(entries);
    if (!rewrite) return false;
    const rewritten = this.write(() => {
      const temp = `${this.path}.${process.pid}.tmp`;
      try {
        writeFileSync(temp, entries.map(({ entry }) => toLine(entry)).join(""));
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

  /** Run one write; true when it landed. */
  private write(action: () => void): boolean {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      action();
      return true;
    } catch (err) {
      this.writeError ??= `Could not write the call history at ${this.path}: ${errorText(err)}`;
      return false;
    }
  }
}

const noCalls = (tool: string): ToolStats => ({
  tool,
  calls: 0,
  errors: { timeout: 0, "not-connected": 0, plugin: 0, validation: 0 },
  medianMs: 0,
  slowestMs: 0,
  duplicates: 0,
  answeredRunning: 0,
  cancelled: 0,
  lost: 0,
});
