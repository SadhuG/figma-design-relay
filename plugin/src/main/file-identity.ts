/**
 * The key the relay files this document under. It lasts across plugin and Figma restarts by
 * living in the document itself, and two copies open at once are told apart by re-keying.
 */

/** Plugin-data name the document's own id is stored under. */
export const FILE_ID_KEY = "relayFileId";

export type KeySource = "figma" | "stored" | "session";

export interface FileKey {
  fileKey: string;
  /** False when the key lasts only this plugin run. */
  durable: boolean;
  keySource: KeySource;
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
    return { fileKey: id, durable: false, keySource: "session" };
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
  /** The relay found a live duplicate: take a different key. */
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
      const now = identity.current();
      if (now.keySource === "stored") {
        cached = storeNewId(deps);
      } else if (now.keySource === "figma") {
        const suffix = (deps.newSuffix ?? (() => randomBase36(4)))();
        cached = { fileKey: `${now.fileKey}-w${suffix}`, durable: false, keySource: "session" };
      } else {
        cached = { fileKey: deps.newId(), durable: false, keySource: "session" };
      }
      return cached;
    },
  };
  return identity;
}
