import { expect, test } from "bun:test";
import { FileIdentity } from "./file-identity";

/** A document with stored plugin data; a view-only one refuses writes, and counts the tries. */
const file = (name: string, stored: Record<string, string> = {}, viewOnly = false) => {
  const host = {
    fileKey: undefined as string | undefined,
    writes: 0,
    root: {
      name,
      getPluginData: (key: string) => stored[key] ?? "",
      setPluginData: (key: string, value: string) => {
        host.writes++;
        if (viewOnly) throw new Error("read-only");
        stored[key] = value;
      },
    },
  };
  return host;
};
const identity = (host: object) => new FileIdentity(host as never);
const NEW_KEY = /^relay-[0-9a-z]+-[0-9a-z]{8}$/;
const HOME = { relayFileId: "relay-old", relayFileName: "Home" };

test("figma.fileKey wins; one Figma refuses to read is ignored", () => {
  const host = Object.assign(file("Home"), { fileKey: "figkey" });
  expect(identity(host).current()).toEqual({ fileKey: "figkey", durable: true });
  expect(host.writes).toBe(0);
  const refusing = Object.defineProperty(file("Home", { ...HOME }), "fileKey", {
    get: () => {
      throw new Error("no private api");
    },
  });
  expect(identity(refusing).current().fileKey).toBe("relay-old");
});

test("the stored id is reused only under the name it was stored with", () => {
  const same = file("Home", { ...HOME });
  expect(identity(same).current()).toEqual({ fileKey: "relay-old", durable: true });
  expect(same.writes).toBe(0);

  // Figma copies plugin data into a duplicate: its own new key then lasts across launches. An id
  // stored without a name cannot be verified, so it is replaced too.
  for (const stored of [{ ...HOME }, { relayFileId: "relay-old" }, {}] as Record<
    string,
    string
  >[]) {
    const copy = file("Home (Copy)", stored);
    const { fileKey, durable } = identity(copy).current();
    expect([fileKey, durable]).toEqual([expect.stringMatching(NEW_KEY), true]);
    expect(stored).toEqual({ relayFileId: fileKey, relayFileName: "Home (Copy)" });
    expect(identity(copy).current().fileKey).toBe(fileKey);
  }
});

test("a view-only copy gets one session key, never the original's, and tries to store it once", () => {
  const host = file("Home (Copy)", { ...HOME }, true);
  const own = identity(host);
  const key = own.current();
  expect(key).toEqual({
    fileKey: expect.stringMatching(NEW_KEY),
    durable: false,
    keyReason: "readonly",
  });
  expect(own.current()).toEqual(key);
  expect(host.writes).toBe(1);
  expect(own.session).toMatch(NEW_KEY);
});

// The relay recognises a window key as the document's key plus one -w suffix, so suffixes
// must not pile up.
test("a second window takes the document's key plus one suffix, and writes nothing", () => {
  const host = file("Home", { ...HOME });
  const own = identity(host);
  const [first, second] = [own.rekey(), own.rekey()];
  for (const key of [first, second]) {
    expect(key).toEqual({
      fileKey: expect.stringMatching(/^relay-old-w[0-9a-z]{4}$/),
      durable: false,
      keyReason: "duplicate",
    });
  }
  expect(second.fileKey).not.toBe(first.fileKey);
  expect(own.current()).toEqual(second);
  expect(host.writes).toBe(0);
});
