import { expect, test } from "bun:test";
import { mkdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { ImageCache, MAX_ENTRIES_PER_FILE, resolveImageSource } from "./image-cache.js";
import { MAX_IMAGE_BYTES } from "./image-fetch.js";
import { tempDir } from "./testing/harness.js";

const dir = tempDir();
const outside = tempDir();
const keyOf = async (source: string) => (await resolveImageSource(source, dir.path)).key;

test("a path's key changes with the file, and one outside is refused", async () => {
  await writeFile(dir.file("a.png"), "one");
  const key = await keyOf("a.png");
  expect(await keyOf("a.png")).toBe(key);
  expect(await (await resolveImageSource("a.png", dir.path)).load()).toBe(btoa("one"));
  const later = new Date(Date.now() + 60_000);
  await utimes(dir.file("a.png"), later, later);
  expect(await keyOf("a.png")).not.toBe(key);
  await writeFile(outside.file("x.png"), "x");
  await expect(keyOf(outside.file("x.png"))).rejects.toThrow("outside");
  await expect(keyOf(".")).rejects.toThrow("Image source is not a regular file: .");
  await writeFile(dir.file("big.png"), new Uint8Array(MAX_IMAGE_BYTES + 1));
  await expect(keyOf("big.png")).rejects.toThrow(`Image exceeds ${MAX_IMAGE_BYTES} bytes`);
});

// Between the check that made its key and the read, the relay looks the file up in Figma.
test("a folder or file swapped for an outside link before the read is refused", async () => {
  await mkdir(dir.file("pics"));
  await writeFile(dir.file("pics/a.png"), "mine");
  await writeFile(outside.file("a.png"), "private");
  const inFolder = await resolveImageSource("pics/a.png", dir.path);
  expect(await inFolder.load()).toBe(btoa("mine"));
  await rename(dir.file("pics"), dir.file("moved"));
  await symlink(outside.path, dir.file("pics"), "junction");
  await expect(inFolder.load()).rejects.toThrow("outside the MCP server working directory");
  if (process.platform === "win32") return; // A file link needs a privilege there.
  const file = await resolveImageSource("moved/a.png", dir.path);
  await rm(dir.file("moved/a.png"));
  await symlink(outside.file("a.png"), dir.file("moved/a.png"));
  await expect(file.load()).rejects.toThrow("outside the MCP server working directory");
});

test("a data URI is keyed by its bytes, whatever its type", async () => {
  const key = await keyOf("data:image/png;base64,AAEC");
  expect(await keyOf("data:image/jpeg;base64,AAEC")).toBe(key);
  expect(await keyOf("data:image/png;base64,AAED")).not.toBe(key);
});

test("a URL is downloaded only when it is loaded", async () => {
  const fetched: string[] = [];
  const url = "https://x.test/a.png";
  const source = await resolveImageSource(url, dir.path, async (asked) => {
    fetched.push(asked);
    return new Uint8Array([1]);
  });
  expect(fetched).toEqual([]);
  expect(source.key).not.toBe(await keyOf("https://x.test/b.png"));
  expect(await source.load()).toBe("AQ==");
  expect(fetched).toEqual([url]);
});

test("entries are per file, forgotten with it, and the oldest go first", () => {
  const cache = new ImageCache();
  const hash = (file: string, key: string) => cache.entry(file, key)?.hash;
  cache.set("other", "k1", "x");
  for (let i = 0; i < MAX_ENTRIES_PER_FILE; i++) cache.set("f", `k${i}`, `h${i}`);
  cache.set("f", "k0", "again"); // Refreshed, so k1 is now the oldest.
  cache.set("f", "new", "h");
  expect([hash("f", "k0"), hash("f", "k1"), hash("f", "k2")]).toEqual(["again", undefined, "h2"]);
  cache.forgetFile("f");
  expect([hash("f", "k2"), hash("other", "k1")]).toEqual([undefined, "x"]);
});

test("forgetEntry drops only that upload, even when a fresh one has the same hash", () => {
  const cache = new ImageCache();
  cache.set("f", "k", "h");
  const stale = cache.entry("f", "k")!;
  cache.set("f", "k", "h");
  cache.forgetEntry("f", "k", stale.generation);
  const fresh = cache.entry("f", "k")!;
  expect(fresh.hash).toBe("h");
  cache.forgetEntry("f", "k", fresh.generation);
  expect(cache.entry("f", "k")).toBeUndefined();
  cache.forgetEntry("missing", "k", fresh.generation);
});
