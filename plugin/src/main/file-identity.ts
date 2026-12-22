/**
 * The key the relay files this document under. It lasts across plugin and Figma restarts by
 * living in the document itself. A second window or duplicate open at once gets a session key
 * (`<key>-w<suffix>`); only the first window ever writes the document.
 *
 * Figma copies plugin data into a duplicate, so the id alone cannot tell a copy from the
 * original. The file's name is stored beside it: a launch that finds a stored id under another
 * name treats the file as a possible copy and mints a new id. A file the user renames therefore
 * gets a new key once.
 */

/** Plugin-data name the document's own id is stored under. */
export const FILE_ID_KEY = "relayFileId";

/** Plugin-data name of the file name the id was stored under, written with the id. */
export const FILE_NAME_KEY = "relayFileName";

export type KeyReason = "duplicate" | "readonly";

export type KeySource = "figma" | "stored" | "session";

export interface FileKey {
  fileKey: string;
  /** False when the key lasts only this plugin run. */
  durable: boolean;
  keySource: KeySource;
  /** Why the key is session-only: a second window or duplicate, or a file that cannot be written. */
  keyReason?: KeyReason;
}

export interface FileIdentityDeps {
  figmaFileKey: () => string | undefined;
  /** The document's current name (`figma.root.name`). */
  fileName: () => string;
  readStored: () => string;
  /** The name stored beside the id; empty for a store written before names were kept. */
  readStoredName: () => string;
  /** Writes the id and the name together. */
  writeStored: (id: string, name: string) => void;
  /** `relay-<base36 time>-<8 random>`. */
  newId: () => string;
  /** Four random base36 characters, for a second window's key. Defaults to a random draw. */
  newSuffix?: () => string;
}

const randomBase36 = (length: number): string => {
  let out = "";
  while (out.length < length) out += Math.random().toString(36).slice(2);
  return out.slice(0, length);
};

export const newRelayId = (): string => `relay-${Date.now().toString(36)}-${randomBase36(8)}`;

const readFigmaKey = (deps: FileIdentityDeps): string | undefined => {
  try {
    const key = deps.figmaFileKey();
    return typeof key === "string" && key ? key : undefined;
  } catch {
    return undefined;
  }
};

const readString = (read: () => string): string => {
  try {
    const value = read();
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
};

/** Writes a fresh id into the document; a view-only file gives a session key instead. */
const storeNewId = (deps: FileIdentityDeps, name: string): FileKey => {
  const id = deps.newId();
  try {
    deps.writeStored(id, name);
    return { fileKey: id, durable: true, keySource: "stored" };
  } catch {
    return { fileKey: id, durable: false, keySource: "session", keyReason: "readonly" };
  }
};

/**
 * Order: `figma.fileKey`, then the stored id when it was stored under this file's name, then a
 * new id that is written with the name. A stored id under another name may be a duplicate's
 * copied plugin data, so it is never reused. An id stored without a name (only dev builds
 * before 0.13.0 wrote one) cannot be checked either, so it is replaced the same way.
 *
 * The limit no plugin can close: Figma gives public plugins no file id that survives a copy
 * (`figma.fileKey` is for private plugins only), so a copy renamed to exactly the original's
 * name, opened while the original is closed, takes the original's key.
 */
export function resolveFileKey(deps: FileIdentityDeps): FileKey {
  const figmaKey = readFigmaKey(deps);
  if (figmaKey) return { fileKey: figmaKey, durable: true, keySource: "figma" };
  const name = readString(deps.fileName);
  const stored = readString(deps.readStored);
  const storedName = stored ? readString(deps.readStoredName) : "";
  if (stored && storedName && storedName === name) {
    return { fileKey: stored, durable: true, keySource: "stored" };
  }
  return storeNewId(deps, name);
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
  const session = deps.newId();
  let cached: FileKey | null = null;
  /** The document's own key, as first resolved: every window key is built on it. */
  let documentKey: string | null = null;
  const identity: FileIdentity = {
    session,
    current() {
      if (!cached) {
        cached = resolveFileKey(deps);
        documentKey = cached.fileKey;
      }
      return cached;
    },
    rekey() {
      // Never writes the document: two windows can share it, and the first keeps the stored id.
      // Built on the document's key, not the current one, so a second rekey replaces the window
      // suffix rather than adding another (`<key>-w<a>-w<b>`): a window key stays the document's
      // key plus one suffix, the form the relay recognises.
      identity.current();
      const suffix = (deps.newSuffix ?? (() => randomBase36(4)))();
      cached = {
        fileKey: `${documentKey}-w${suffix}`,
        durable: false,
        keySource: "session",
        keyReason: "duplicate",
      };
      return cached;
    },
  };
  return identity;
}
