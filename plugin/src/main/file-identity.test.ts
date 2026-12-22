import { describe, expect, test } from "bun:test";
import { FILE_ID_KEY, FILE_NAME_KEY, createFileIdentity, resolveFileKey } from "./file-identity";

const deps = (over: Partial<Parameters<typeof resolveFileKey>[0]> = {}) => {
  const writes: string[] = [];
  const names: string[] = [];
  let n = 0;
  return {
    writes,
    names,
    deps: {
      figmaFileKey: () => undefined as string | undefined,
      fileName: () => "Home",
      readStored: () => "",
      readStoredName: () => "",
      writeStored: (id: string, name: string) => {
        writes.push(id);
        names.push(name);
      },
      newId: () => `relay-new${++n}`,
      newSuffix: () => "ab12",
      ...over,
    },
  };
};

describe("resolveFileKey", () => {
  test("uses figma.fileKey when present", () => {
    const d = deps({ figmaFileKey: () => "figkey" });
    expect(resolveFileKey(d.deps)).toEqual({
      fileKey: "figkey",
      durable: true,
      keySource: "figma",
    });
    expect(d.writes).toEqual([]);
  });

  test("reuses a stored id stored beside the same file name", () => {
    const d = deps({ readStored: () => "relay-old", readStoredName: () => "Home" });
    expect(resolveFileKey(d.deps)).toEqual({
      fileKey: "relay-old",
      durable: true,
      keySource: "stored",
    });
    expect(d.writes).toEqual([]);
  });

  test("stores a new id and the file name on first connect", () => {
    const d = deps();
    expect(resolveFileKey(d.deps)).toEqual({
      fileKey: "relay-new1",
      durable: true,
      keySource: "stored",
    });
    expect(d.writes).toEqual(["relay-new1"]);
    expect(d.names).toEqual(["Home"]);
  });

  test("a copy under another name (Figma copied the plugin data) gets a new key", () => {
    const d = deps({
      readStored: () => "relay-old",
      readStoredName: () => "Home",
      fileName: () => "Home (Copy)",
    });
    expect(resolveFileKey(d.deps)).toEqual({
      fileKey: "relay-new1",
      durable: true,
      keySource: "stored",
    });
    expect(d.writes).toEqual(["relay-new1"]);
    expect(d.names).toEqual(["Home (Copy)"]);
  });

  test("an id stored without a name cannot be verified, so a new id is stored with the name", () => {
    const d = deps({ readStored: () => "relay-old", fileName: () => "Home" });
    expect(resolveFileKey(d.deps)).toEqual({
      fileKey: "relay-new1",
      durable: true,
      keySource: "stored",
    });
    expect(d.writes).toEqual(["relay-new1"]);
    expect(d.names).toEqual(["Home"]);
  });

  test("a view-only file with an id but no name gets a session key, never the stored id", () => {
    const d = deps({
      readStored: () => "relay-old",
      writeStored: () => {
        throw new Error("read-only");
      },
    });
    const result = resolveFileKey(d.deps);
    expect(result.fileKey).not.toBe("relay-old");
    expect(result.durable).toBe(false);
    expect(result.keyReason).toBe("readonly");
  });

  test("a view-only copy under another name gets a session key, never the original's", () => {
    const d = deps({
      readStored: () => "relay-old",
      readStoredName: () => "Home",
      fileName: () => "Home (Copy)",
      writeStored: () => {
        throw new Error("read-only");
      },
    });
    const result = resolveFileKey(d.deps);
    expect(result.fileKey).not.toBe("relay-old");
    expect(result.durable).toBe(false);
    expect(result.keyReason).toBe("readonly");
  });

  test("read-only file falls back to a session key", () => {
    const d = deps({
      writeStored: () => {
        throw new Error("read-only");
      },
    });
    const result = resolveFileKey(d.deps);
    expect(result.durable).toBe(false);
    expect(result.keySource).toBe("session");
    expect(result.fileKey).toBe("relay-new1");
  });

  test("a throwing figma.fileKey getter is ignored", () => {
    const d = deps({
      figmaFileKey: () => {
        throw new Error("no private api");
      },
    });
    expect(resolveFileKey(d.deps).keySource).toBe("stored");
  });

  test("the stored key names are stable", () => {
    expect(FILE_ID_KEY).toBe("relayFileId");
    expect(FILE_NAME_KEY).toBe("relayFileName");
  });
});

describe("createFileIdentity", () => {
  test("keeps the same key between reads and does not retry a failed write", () => {
    let attempts = 0;
    const d = deps({
      writeStored: () => {
        attempts++;
        throw new Error("read-only");
      },
    });
    const identity = createFileIdentity(d.deps);
    const first = identity.current();
    expect(identity.current()).toEqual(first);
    expect(attempts).toBe(1);
  });

  test("session is one non-empty id per run", () => {
    const identity = createFileIdentity(deps().deps);
    expect(identity.session).toBe(identity.session);
    expect(identity.session.length).toBeGreaterThan(0);
  });

  test("a copy alone on a restarted relay keeps its own new key across reconnects and relaunches", () => {
    // The copy's document starts with the original's plugin data, as Figma duplicates it.
    const store = { id: "relay-old", name: "Home" };
    let n = 0;
    const copyDeps = {
      figmaFileKey: () => undefined,
      fileName: () => "Home (Copy)",
      readStored: () => store.id,
      readStoredName: () => store.name,
      writeStored: (id: string, name: string) => {
        store.id = id;
        store.name = name;
      },
      newId: () => `relay-copy${++n}`,
    };
    const run = createFileIdentity(copyDeps);
    const key = run.current().fileKey;
    expect(key).not.toBe("relay-old");
    // The relay restarted and nothing else is connected: the reconnect dials the same new key.
    expect(run.current().fileKey).toBe(key);
    // A later launch of the copy reads its own id back.
    expect(createFileIdentity(copyDeps).current().fileKey).toBe(key);
    expect(store).toEqual({ id: key, name: "Home (Copy)" });
  });

  test("rekey of a stored key never writes the document", () => {
    const d = deps({ readStored: () => "relay-old", readStoredName: () => "Home" });
    const identity = createFileIdentity(d.deps);
    expect(identity.current().keySource).toBe("stored");
    const writesBefore = d.writes.length;
    const next = identity.rekey();
    expect(next).toEqual({
      fileKey: "relay-old-wab12",
      durable: false,
      keySource: "session",
      keyReason: "duplicate",
    });
    expect(d.writes.length).toBe(writesBefore);
    expect(d.writes).toEqual([]);
    expect(identity.current()).toEqual(next);
  });

  test("rekey of a figma key switches to a non-durable window key", () => {
    const d = deps({ figmaFileKey: () => "figkey" });
    const identity = createFileIdentity(d.deps);
    expect(identity.current().keySource).toBe("figma");
    expect(identity.rekey()).toEqual({
      fileKey: "figkey-wab12",
      durable: false,
      keySource: "session",
      keyReason: "duplicate",
    });
    expect(d.writes).toEqual([]);
  });

  test("a read-only file's first key is session-only with the readonly reason", () => {
    const d = deps({
      writeStored: () => {
        throw new Error("read-only");
      },
    });
    expect(createFileIdentity(d.deps).current().keyReason).toBe("readonly");
  });

  // A window told to re-key twice (another window took its -w key too) must not pile suffixes:
  // the relay recognises a window key by the generator's form, the document key plus one -w.
  test("rekey twice keeps one window suffix on the document's key", () => {
    const suffixes = ["ab12", "cd34"];
    const d = deps({
      readStored: () => "relay-old",
      readStoredName: () => "Home",
      newSuffix: () => suffixes.shift()!,
    });
    const identity = createFileIdentity(d.deps);
    expect(identity.rekey().fileKey).toBe("relay-old-wab12");
    expect(identity.rekey().fileKey).toBe("relay-old-wcd34");
    expect(d.writes).toEqual([]);
  });

  test("rekey of a session key gives a fresh session key", () => {
    const d = deps({
      writeStored: () => {
        throw new Error("read-only");
      },
    });
    const identity = createFileIdentity(d.deps);
    const first = identity.current();
    const next = identity.rekey();
    expect(next.keySource).toBe("session");
    expect(next.durable).toBe(false);
    expect(next.fileKey).not.toBe(first.fileKey);
  });
});
