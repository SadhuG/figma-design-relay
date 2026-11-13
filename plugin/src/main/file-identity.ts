/**
 * The key the relay files this document under. It lasts across plugin and Figma restarts by
 * living in the document itself. A second window or duplicate open at once gets a session key
 * (`<key>-w<suffix>`); only the first window ever writes the document.
 */

/** Plugin-data name the document's own id is stored under. */
export const FILE_ID_KEY = "relayFileId";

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
  readStored: () => string;
  writeStored: (id: string) => void;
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

const readStoredId = (deps: FileIdentityDeps): string => {
  try {
    return deps.readStored() || "";
  } catch {
    return "";
  }
};

/** Writes a fresh id into the document; a view-only file gives a session key instead. */
const storeNewId = (deps: FileIdentityDeps): FileKey => {
  const id = deps.newId();
  try {
    deps.writeStored(id);
    return { fileKey: id, durable: true, keySource: "stored" };
  } catch {
    return { fileKey: id, durable: false, keySource: "session", keyReason: "readonly" };
  }
};

/** Order: `figma.fileKey`, then the stored id, then a new id that is written. */
export function resolveFileKey(deps: FileIdentityDeps): FileKey {
  const figmaKey = readFigmaKey(deps);
  if (figmaKey) return { fileKey: figmaKey, durable: true, keySource: "figma" };
  const stored = readStoredId(deps);
  if (stored) return { fileKey: stored, durable: true, keySource: "stored" };
  return storeNewId(deps);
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
  const identity: FileIdentity = {
    session,
    current() {
      cached ??= resolveFileKey(deps);
      return cached;
    },
    rekey() {
      // Never writes the document: two windows can share it, and the first keeps the stored id.
      const now = identity.current();
      const suffix = (deps.newSuffix ?? (() => randomBase36(4)))();
      cached = {
        fileKey: `${now.fileKey}-w${suffix}`,
        durable: false,
        keySource: "session",
        keyReason: "duplicate",
      };
      return cached;
    },
  };
  return identity;
}
