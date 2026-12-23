/**
 * The key the relay files this document under. It lasts across restarts by living in the document
 * itself. Figma copies plugin data into a duplicate, so the file's name is stored beside the id: an
 * id found under another name may belong to the original, and is replaced. A file the user renames
 * therefore gets a new key once.
 *
 * The limit no plugin can close: Figma gives public plugins no file id that survives a copy, so a
 * copy renamed to exactly the original's name, opened while the original is closed, takes its key.
 */
export interface FileKey {
  fileKey: string;
  /** False when the key lasts only this plugin run. */
  durable: boolean;
  /** Why the key is session-only: a second window or duplicate, or a file that cannot be written. */
  keyReason?: "duplicate" | "readonly";
}

const randomBase36 = (length: number): string => {
  let out = "";
  while (out.length < length) out += Math.random().toString(36).slice(2);
  return out.slice(0, length);
};

const newRelayId = (): string => `relay-${Date.now().toString(36)}-${randomBase36(8)}`;

/** A string Figma may refuse to give; "" then. */
const read = (get: () => string | undefined): string => {
  try {
    return get() ?? "";
  } catch {
    return "";
  }
};

export class FileIdentity {
  /** One id per plugin run: tells a reconnect from a second copy of the file. */
  readonly session = newRelayId();
  private own?: FileKey;
  private windowKey?: FileKey;

  constructor(private readonly host: Pick<PluginAPI, "fileKey" | "root">) {}

  /** Resolved once, so a read-only file is not retried on every status. */
  current(): FileKey {
    return this.windowKey ?? (this.own ??= this.resolve());
  }

  /** The relay found a live duplicate: take a session key and write nothing. */
  rekey(): FileKey {
    // Built on the document's key, so a second rekey replaces the suffix rather than adding one:
    // the relay recognises the key plus one suffix.
    const { fileKey } = (this.own ??= this.resolve());
    this.windowKey = {
      fileKey: `${fileKey}-w${randomBase36(4)}`,
      durable: false,
      keyReason: "duplicate",
    };
    return this.windowKey;
  }

  /** `figma.fileKey`, then the id stored under this file's name, then a new id written with it. */
  private resolve(): FileKey {
    const { host } = this;
    const figmaKey = read(() => host.fileKey);
    if (figmaKey) return { fileKey: figmaKey, durable: true };
    const name = read(() => host.root.name);
    const stored = read(() => host.root.getPluginData("relayFileId"));
    if (stored && name && read(() => host.root.getPluginData("relayFileName")) === name) {
      return { fileKey: stored, durable: true };
    }
    const fileKey = newRelayId();
    try {
      host.root.setPluginData("relayFileId", fileKey);
      host.root.setPluginData("relayFileName", name);
      return { fileKey, durable: true };
    } catch {
      // A view-only file.
      return { fileKey, durable: false, keyReason: "readonly" };
    }
  }
}
