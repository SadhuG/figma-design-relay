import { describe, expect, test } from "bun:test";
import { FILE_ID_KEY, createFileIdentity, resolveFileKey } from "./file-identity";

const deps = (over: Partial<Parameters<typeof resolveFileKey>[0]> = {}) => {
  const writes: string[] = [];
  let n = 0;
  return {
    writes,
    deps: {
      figmaFileKey: () => undefined as string | undefined,
      readStored: () => "",
      writeStored: (id: string) => {
        writes.push(id);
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

  test("reuses a stored id", () => {
    const d = deps({ readStored: () => "relay-old" });
    expect(resolveFileKey(d.deps)).toEqual({
      fileKey: "relay-old",
      durable: true,
      keySource: "stored",
    });
    expect(d.writes).toEqual([]);
  });

  test("stores a new id on first connect", () => {
    const d = deps();
    expect(resolveFileKey(d.deps)).toEqual({
      fileKey: "relay-new1",
      durable: true,
      keySource: "stored",
    });
    expect(d.writes).toEqual(["relay-new1"]);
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

  test("the stored key name is stable", () => {
    expect(FILE_ID_KEY).toBe("relayFileId");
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

  test("rekey replaces a stored id with a fresh one written to the document", () => {
    const d = deps({ readStored: () => "relay-old" });
    const identity = createFileIdentity(d.deps);
    expect(identity.current().keySource).toBe("stored");
    const next = identity.rekey();
    expect(next.keySource).toBe("stored");
    expect(next.durable).toBe(true);
    expect(next.fileKey).not.toBe("relay-old");
    expect(d.writes).toEqual([next.fileKey]);
    expect(identity.current()).toEqual(next);
  });

  test("rekey of a stored id on a read-only file drops to a session key", () => {
    let fail = false;
    const d = deps({
      readStored: () => "relay-old",
      writeStored: () => {
        if (fail) throw new Error("read-only");
      },
    });
    const identity = createFileIdentity(d.deps);
    identity.current();
    fail = true;
    const next = identity.rekey();
    expect(next.keySource).toBe("session");
    expect(next.durable).toBe(false);
  });

  test("rekey of a figma key switches to a non-durable window key", () => {
    const d = deps({ figmaFileKey: () => "figkey" });
    const identity = createFileIdentity(d.deps);
    expect(identity.current().keySource).toBe("figma");
    expect(identity.rekey()).toEqual({
      fileKey: "figkey-wab12",
      durable: false,
      keySource: "session",
    });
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
