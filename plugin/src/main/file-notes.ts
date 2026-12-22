import { fail, isRecord, reasonOf } from "./util";

/** Plugin-data key on `figma.root` holding the notes, as a JSON array. */
export const NOTES_KEY = "relayNotes";

/** Most characters the stored JSON may hold. Mirrored in the tool description. */
export const MAX_NOTES_CHARS = 20_000;

/** Longest text of one entry. Mirrored by the server's Zod schema. */
export const MAX_NOTE_TEXT = 4_000;

/** Used when the request carries no agent label. */
export const UNKNOWN_AGENT = "unknown agent";

/** The slice of `figma.root` the store needs. */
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

const isEntry = (value: unknown): value is NoteEntry =>
  isRecord(value) && [value.at, value.agent, value.text].every((v) => typeof v === "string");

const parse = (raw: string): NotesRead => {
  const empty = { entries: [], totalChars: 0, limit: MAX_NOTES_CHARS };
  if (raw === "") return empty;
  try {
    const entries: unknown = JSON.parse(raw);
    if (Array.isArray(entries) && entries.every(isEntry)) {
      return { entries, totalChars: raw.length, limit: MAX_NOTES_CHARS };
    }
  } catch {
    // Unreadable, as below.
  }
  const note =
    "The stored notes were unreadable and read as empty. The next append or replace overwrites them.";
  return { ...empty, note };
};

/** The notes, oldest first, with their stored size. Never writes. */
export const readNotes = (root: NotesRoot): NotesRead => parse(root.getPluginData(NOTES_KEY));

let lastChecked: { raw: string; has: boolean } | undefined;

/**
 * What `list_files` reports as `hasNotes`. The status asks on every selection change, so the
 * stored text is parsed only when it differs from the last one checked.
 */
export const hasNotes = (root: NotesRoot): boolean => {
  const raw = root.getPluginData(NOTES_KEY);
  if (lastChecked?.raw !== raw) lastChecked = { raw, has: parse(raw).entries.length > 0 };
  return lastChecked.has;
};

/** Stores the kept entries plus one with this text, stamped with the time and the agent's label. */
const store = (
  root: NotesRoot,
  kept: NoteEntry[],
  text: string,
  agent: string | undefined,
  now: Date
): NotesRead => {
  if (text.length > MAX_NOTE_TEXT) {
    fail(`A note is at most ${MAX_NOTE_TEXT} characters; this one is ${text.length}. Shorten it.`);
  }
  const entry = { at: now.toISOString(), agent: agent?.trim() ? agent : UNKNOWN_AGENT, text };
  const entries = text === "" ? [] : [...kept, entry];
  const json = entries.length > 0 ? JSON.stringify(entries) : "";
  if (json.length > MAX_NOTES_CHARS) {
    fail(
      `Notes are ${readNotes(root).totalChars} characters; this entry would make ${json.length}, over the ${MAX_NOTES_CHARS} limit. Call file_notes with action replace to rewrite them shorter.`
    );
  }
  try {
    root.setPluginData(NOTES_KEY, json);
  } catch (error) {
    fail(`${reasonOf(error, "Saving the notes failed")}. Shorten the notes.`);
  }
  return { entries, totalChars: json.length, limit: MAX_NOTES_CHARS };
};

export const appendNote = (
  root: NotesRoot,
  text: unknown,
  agent: string | undefined,
  now: Date = new Date()
): NotesRead =>
  typeof text === "string" && text.trim() !== ""
    ? store(root, readNotes(root).entries, text, agent, now)
    : fail("file_notes append requires a non-empty `text`.");

/** Leaves exactly one entry with this text; an empty text clears every note. */
export const replaceNotes = (
  root: NotesRoot,
  text: unknown,
  agent: string | undefined,
  now: Date = new Date()
): NotesRead =>
  typeof text === "string"
    ? store(root, [], text, agent, now)
    : fail("file_notes replace requires `text` (an empty string clears the notes).");
