import { compact, fail, isRecord, reasonOf } from "./util";

/** Plugin-data key on `figma.root` holding the notes, as a JSON array. */
const NOTES_KEY = "relayNotes";
/** Most characters the stored JSON may hold. Mirrored in the tool description. */
const MAX_NOTES_CHARS = 20_000;
/** Longest text of one entry. Mirrored by the server's Zod schema. */
const MAX_NOTE_TEXT = 4_000;

export type NotesRoot = Pick<PluginDataMixin, "getPluginData" | "setPluginData">;

interface NoteEntry {
  at: string;
  agent: string;
  text: string;
}

const isEntry = (value: unknown): value is NoteEntry =>
  isRecord(value) && [value.at, value.agent, value.text].every((v) => typeof v === "string");

/** The stored notes, or undefined when the text is not a list of them. */
const parse = (raw: string): NoteEntry[] | undefined => {
  try {
    const entries: unknown = JSON.parse(raw || "[]");
    return Array.isArray(entries) && entries.every(isEntry) ? entries : undefined;
  } catch {
    return undefined;
  }
};

/** The notes, oldest first, with their stored size. Never writes. */
export const readNotes = (root: NotesRoot) => {
  const raw = root.getPluginData(NOTES_KEY);
  const entries = parse(raw);
  return compact({
    entries: entries ?? [],
    totalChars: entries ? raw.length : 0,
    limit: MAX_NOTES_CHARS,
    note: entries
      ? undefined
      : "The stored notes were unreadable and read as empty. The next append or replace overwrites them.",
  });
};

let lastChecked: { raw: string; has: boolean } | undefined;

/**
 * What `list_files` reports as `hasNotes`. The status asks on every selection change, so the
 * stored text is parsed only when it differs from the last one checked.
 */
export const hasNotes = (root: NotesRoot): boolean => {
  const raw = root.getPluginData(NOTES_KEY);
  if (lastChecked?.raw !== raw) lastChecked = { raw, has: (parse(raw) ?? []).length > 0 };
  return lastChecked.has;
};

/**
 * Adds an entry with this text, stamped with the time and the agent's label. `replace` leaves
 * exactly that entry; there an empty text clears every note.
 */
export const writeNote = (
  root: NotesRoot,
  action: "append" | "replace",
  text: unknown,
  agent?: string
) => {
  if (action === "append" && (typeof text !== "string" || text.trim() === "")) {
    fail("file_notes append requires a non-empty `text`.");
  }
  if (typeof text !== "string") {
    return fail("file_notes replace requires `text` (an empty string clears the notes).");
  }
  if (text.length > MAX_NOTE_TEXT) {
    fail(`A note is at most ${MAX_NOTE_TEXT} characters; this one is ${text.length}. Shorten it.`);
  }
  const before = readNotes(root);
  const at = new Date().toISOString();
  const entry = { at, agent: agent?.trim() ? agent : "unknown agent", text };
  const kept = action === "append" ? before.entries : [];
  const json = text === "" ? "" : JSON.stringify([...kept, entry]);
  if (json.length > MAX_NOTES_CHARS) {
    fail(
      `Notes are ${before.totalChars} characters; this entry would make ${json.length}, over the ${MAX_NOTES_CHARS} limit. Call file_notes with action replace to rewrite them shorter.`
    );
  }
  try {
    root.setPluginData(NOTES_KEY, json);
  } catch (error) {
    fail(`${reasonOf(error, "Saving the notes failed")}. Shorten the notes.`);
  }
  return readNotes(root);
};
