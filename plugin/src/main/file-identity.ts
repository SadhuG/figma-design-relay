/**
 * The key the relay files this document under. It lasts across restarts by living in the document
 * itself. Figma copies plugin data into a duplicate, so the file's name is stored beside the id: an
 * id found under another name may belong to the original, and is replaced. A file the user renames
 * therefore gets a new key once.
 *
 * The limit no plugin can close: Figma gives public plugins no file id that survives a copy, so a
 * copy renamed to exactly the original's name, opened while the original is closed, takes its key.
 */

/** Plugin-data names of the document's own id, and of the file name it was stored under. */
export const FILE_ID_KEY = "relayFileId";
export const FILE_NAME_KEY = "relayFileName";

export type KeyReason = "duplicate" | "readonly";

export interface FileKey {
  fileKey: string;
  /** False when the key lasts only this plugin run. */
  durable: boolean;
  keySource: "figma" | "stored" | "session";
  /** Why the key is session-only: a second window or duplicate, or a file that cannot be written. */
  keyReason?: KeyReason;
}

export interface FileIdentityDeps {
  figmaFileKey: () => string | undefined;
  /** The document's current name (`figma.root.name`). */
  fileName: () => string;
  readStored: () => string;
  readStoredName: () => string;
  /** Writes the id and the name together. */
  writeStored: (id: string, name: string) => void;
  newId: () => string;
  /** Four random base36 characters, for a second window's key. */
  newSuffix?: () => string;
}

const randomBase36 = (length: number): string => {
  let out = "";
  while (out.length < length) out += Math.random().toString(36).slice(2);
  return out.slice(0, length);
};

export const newRelayId = (): string => `relay-${Date.now().toString(36)}-${randomBase36(8)}`;

/** A string Figma may refuse to give; "" then. */
const read = (get: () => string | undefined): string => {
  try {
    const value = get();
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
};

/** `figma.fileKey`, then the id stored under this file's name, then a new id written with it. */
export function resolveFileKey(deps: FileIdentityDeps): FileKey {
  const figmaKey = read(deps.figmaFileKey);
  if (figmaKey) return { fileKey: figmaKey, durable: true, keySource: "figma" };
  const name = read(deps.fileName);
  const stored = read(deps.readStored);
  if (stored && name && read(deps.readStoredName) === name) {
    return { fileKey: stored, durable: true, keySource: "stored" };
  }
  const fileKey = deps.newId();
  try {
    deps.writeStored(fileKey, name);
    return { fileKey, durable: true, keySource: "stored" };
  } catch {
    // A view-only file.
    return { fileKey, durable: false, keySource: "session", keyReason: "readonly" };
  }
}

export interface FileIdentity {
  /** One id per plugin run: tells a reconnect from a second copy of the file. */
  readonly session: string;
  /** Resolved once, then cached, so a read-only file is not retried on every status. */
  current(): FileKey;
  /** The relay found a live duplicate: take a session key and write nothing. */
  rekey(): FileKey;
}

export function createFileIdentity(deps: FileIdentityDeps): FileIdentity {
  const { newSuffix = () => randomBase36(4) } = deps;
  let own: FileKey | undefined;
  let windowKey: FileKey | undefined;
  const document = () => (own ??= resolveFileKey(deps));
  return {
    session: deps.newId(),
    current: () => windowKey ?? document(),
    // Built on the document's key, so a second rekey replaces the suffix rather than adding one:
    // the relay recognises the key plus one suffix.
    rekey: () =>
      (windowKey = {
        fileKey: `${document().fileKey}-w${newSuffix()}`,
        durable: false,
        keySource: "session",
        keyReason: "duplicate",
      }),
  };
}
