/** Plugin-data key on `figma.root` holding the notes, as a JSON array. Notes belong to this plugin. */
export const NOTES_KEY = "relayNotes";

/** Most characters the stored JSON may hold. Mirrored in the tool description. */
export const MAX_NOTES_CHARS = 20_000;

/** Longest text of one entry. Mirrored by the server's Zod schema. */
export const MAX_NOTE_TEXT = 4_000;

/** Used when the request carries no agent label. */
export const UNKNOWN_AGENT = "unknown agent";

/** The slice of `figma.root` the store needs, so Bun can test it. */
export interface NotesRoot {
  getPluginData(key: string): string;
  setPluginData(key: string, value: string): void;
}

export interface NoteEntry {
  at: string;
  agent: string;
  text: string;
}

export interface NotesRead {
  entries: NoteEntry[];
  totalChars: number;
  limit: number;
  /** Present when the stored value could not be read and reads as empty. */
  note?: string;
}

const UNREADABLE_NOTE =
  "The stored notes were unreadable and read as empty. The next append or replace overwrites them.";

const isEntry = (value: unknown): value is NoteEntry => {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.at === "string" &&
    typeof entry.agent === "string" &&
    typeof entry.text === "string"
  );
};

/** The stored entries and their stored size; an unreadable value is `entries: []` with `corrupt`. */
const load = (
  root: NotesRoot,
  raw: string = root.getPluginData(NOTES_KEY)
): { entries: NoteEntry[]; totalChars: number; corrupt: boolean } => {
  if (raw === "") return { entries: [], totalChars: 0, corrupt: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every(isEntry)) {
      return { entries: parsed, totalChars: raw.length, corrupt: false };
    }
  } catch {
    // Falls through to the unreadable case.
  }
  return { entries: [], totalChars: 0, corrupt: true };
};

/** The last stored text `hasNotes` parsed, and its answer. The answer depends on the text alone. */
let lastChecked: { raw: string; has: boolean } | undefined;

/**
 * Whether the file holds at least one note: what `list_files` reports as `hasNotes`. The status
 * asks on every selection change, so the stored text is parsed only when it differs from the last
 * text checked; an undo that reverts an append changes the text, and the answer follows it.
 */
export const hasNotes = (root: NotesRoot): boolean => {
  const raw = root.getPluginData(NOTES_KEY);
  if (raw === "") return false;
  if (lastChecked?.raw !== raw) lastChecked = { raw, has: load(root, raw).entries.length > 0 };
  return lastChecked.has;
};

/** The notes, oldest first, with their stored size. Never writes. */
export const readNotes = (root: NotesRoot): NotesRead => {
  const { entries, totalChars, corrupt } = load(root);
  return {
    entries,
    totalChars,
    limit: MAX_NOTES_CHARS,
    ...(corrupt ? { note: UNREADABLE_NOTE } : {}),
  };
};

const checkText = (text: unknown, allowEmpty: boolean): string => {
  if (typeof text !== "string" || (!allowEmpty && text.trim() === "")) {
    throw new Error(
      allowEmpty
        ? "file_notes replace requires `text` (an empty string clears the notes)."
        : "file_notes append requires a non-empty `text`."
    );
  }
  if (text.length > MAX_NOTE_TEXT) {
    throw new Error(
      `A note is at most ${MAX_NOTE_TEXT} characters; this one is ${text.length}. Shorten it.`
    );
  }
  return text;
};

const store = (root: NotesRoot, entries: NoteEntry[]): void => {
  const json = entries.length === 0 ? "" : JSON.stringify(entries);
  try {
    root.setPluginData(NOTES_KEY, json);
  } catch (error) {
    // Figma's own message says why; the 100 kB entry limit is far above our cap.
    const reason = error instanceof Error ? error.message.trim().replace(/[.\s]+$/, "") : "";
    throw new Error(`${reason === "" ? "Saving the notes failed" : reason}. Shorten the notes.`);
  }
};

const tooBig = (current: number, next: number): Error =>
  new Error(
    `Notes are ${current} characters; this entry would make ${next}, over the ${MAX_NOTES_CHARS} limit. Call file_notes with action replace to rewrite them shorter.`
  );

/** Adds one entry stamped with the time and the agent's label. */
export const appendNote = (
  root: NotesRoot,
  text: unknown,
  agent: string | undefined,
  now: Date = new Date()
): NotesRead => {
  const checked = checkText(text, false);
  const { entries, totalChars } = load(root);
  const next = [
    ...entries,
    { at: now.toISOString(), agent: agent?.trim() ? agent : UNKNOWN_AGENT, text: checked },
  ];
  const size = JSON.stringify(next).length;
  if (size > MAX_NOTES_CHARS) throw tooBig(totalChars, size);
  store(root, next);
  return { entries: next, totalChars: size, limit: MAX_NOTES_CHARS };
};

/** Stores exactly one entry with this text; an empty text clears every note. */
export const replaceNotes = (
  root: NotesRoot,
  text: unknown,
  agent: string | undefined,
  now: Date = new Date()
): NotesRead => {
  const checked = checkText(text, true);
  if (checked === "") {
    store(root, []);
    return { entries: [], totalChars: 0, limit: MAX_NOTES_CHARS };
  }
  const { totalChars } = load(root);
  const next = [
    { at: now.toISOString(), agent: agent?.trim() ? agent : UNKNOWN_AGENT, text: checked },
  ];
  const size = JSON.stringify(next).length;
  if (size > MAX_NOTES_CHARS) throw tooBig(totalChars, size);
  store(root, next);
  return { entries: next, totalChars: size, limit: MAX_NOTES_CHARS };
};
