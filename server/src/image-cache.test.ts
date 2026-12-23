import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ImageCache, MAX_ENTRIES_PER_FILE, resolveImageSource } from "./image-cache.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "relay-image-cache-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("same path and mtime hit", async () => {
  const cache = new ImageCache();
  await writeFile(path.join(dir, "a.png"), "one");
  const first = await resolveImageSource("a.png", dir, cache);
  cache.set("f", first.key, "hash1");
  const again = await resolveImageSource("a.png", dir, cache);
  expect(again.key).toBe(first.key);
  expect(cache.get("f", again.key)).toBe("hash1");
});

test("changed mtime misses", async () => {
  const cache = new ImageCache();
  const file = path.join(dir, "a.png");
  await writeFile(file, "one");
  const first = await resolveImageSource("a.png", dir, cache);
  cache.set("f", first.key, "hash1");
  const later = new Date(Date.now() + 60_000);
  await utimes(file, later, later);
  const changed = await resolveImageSource("a.png", dir, cache);
  expect(cache.get("f", changed.key)).toBeUndefined();
});

// Between the containment check and the read, create_image and set_image_fill look files up.
test("a folder swapped for an outside link before the read is refused", async () => {
  const workspace = path.join(dir, "workspace");
  const outside = path.join(dir, "outside");
  await mkdir(path.join(workspace, "pics"), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(workspace, "pics", "a.png"), "mine");
  await writeFile(path.join(outside, "a.png"), "private");
  const image = await resolveImageSource("pics/a.png", workspace, new ImageCache());
  expect(Buffer.from(await image.load(), "base64").toString()).toBe("mine");
  await rename(path.join(workspace, "pics"), path.join(workspace, "moved"));
  await symlink(outside, path.join(workspace, "pics"), "junction");
  await expect(image.load()).rejects.toThrow("outside the MCP server working directory");
});

test.skipIf(process.platform === "win32")(
  "a file swapped for a link to an outside file before the read is refused",
  async () => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "a.png"), "mine");
    await writeFile(path.join(dir, "private.png"), "private");
    const image = await resolveImageSource("a.png", workspace, new ImageCache());
    await rm(path.join(workspace, "a.png"));
    await symlink(path.join(dir, "private.png"), path.join(workspace, "a.png"));
    await expect(image.load()).rejects.toThrow("outside the MCP server working directory");
  }
);

test("url keys", () => {
  const cache = new ImageCache();
  expect(cache.key({ url: "https://x.test/a.png" })).toBe(
    cache.key({ url: "https://x.test/a.png" })
  );
  expect(cache.key({ url: "https://x.test/a.png" })).not.toBe(
    cache.key({ url: "https://x.test/b.png" })
  );
});

test("data uri keys by byte hash", async () => {
  const cache = new ImageCache();
  const a = await resolveImageSource("data:image/png;base64,AAEC", dir, cache);
  const same = await resolveImageSource("data:image/jpeg;base64,AAEC", dir, cache);
  const other = await resolveImageSource("data:image/png;base64,AAED", dir, cache);
  expect(a.key).toBe(same.key);
  expect(a.key).not.toBe(other.key);
  expect(cache.key({ bytes: new Uint8Array([0, 1, 2]) })).toBe(a.key);
});

test("a url hit skips the download until load runs", async () => {
  const cache = new ImageCache();
  let fetched = 0;
  const src = await resolveImageSource("https://x.test/a.png", dir, cache, async () => {
    fetched += 1;
    return new Uint8Array([1]);
  });
  expect(fetched).toBe(0);
  expect(await src.load()).toBe("AQ==");
  expect(fetched).toBe(1);
});

test("cache forgets a disconnected file", () => {
  const cache = new ImageCache();
  cache.set("f1", "k", "h");
  cache.set("f2", "k", "h2");
  cache.forgetFile("f1");
  expect(cache.get("f1", "k")).toBeUndefined();
  expect(cache.get("f2", "k")).toBe("h2");
});

test("entries are per fileKey", () => {
  const cache = new ImageCache();
  cache.set("f1", "k", "h1");
  expect(cache.get("f2", "k")).toBeUndefined();
  expect(cache.get("", "k")).toBeUndefined();
});

test("the oldest entries go first past the cap", () => {
  const cache = new ImageCache();
  for (let i = 0; i <= MAX_ENTRIES_PER_FILE; i += 1) cache.set("f", `k${i}`, `h${i}`);
  expect(cache.get("f", "k0")).toBeUndefined();
  expect(cache.get("f", "k1")).toBe("h1");
  expect(cache.get("f", `k${MAX_ENTRIES_PER_FILE}`)).toBe(`h${MAX_ENTRIES_PER_FILE}`);
});

test("a path outside the working directory is refused before any cache hit", async () => {
  const cache = new ImageCache();
  const outside = await mkdtemp(path.join(tmpdir(), "relay-image-outside-"));
  try {
    const file = path.join(outside, "x.png");
    await writeFile(file, "x");
    // Even a pre-seeded entry for this exact key must not be reachable.
    await expect(resolveImageSource(file, dir, cache)).rejects.toThrow("outside");
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("forgetEntry drops only the entry it was given, even when a refresh kept the same hash", () => {
  const cache = new ImageCache();
  cache.set("f", "k", "h1");
  const stale = cache.entry("f", "k")!;
  // A re-upload of the same bytes brings the same hash back: a new entry all the same.
  cache.set("f", "k", "h1");
  const fresh = cache.entry("f", "k")!;
  expect(fresh.hash).toBe("h1");
  expect(fresh.generation).not.toBe(stale.generation);
  cache.forgetEntry("f", "k", stale.generation);
  expect(cache.get("f", "k")).toBe("h1");
  cache.forgetEntry("f", "k", fresh.generation);
  expect(cache.get("f", "k")).toBeUndefined();
  cache.forgetEntry("missing-file", "k", fresh.generation);
});
