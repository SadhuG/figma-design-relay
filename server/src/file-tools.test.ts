import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { executeSaveScreenshots, registerTools, sameFileSender } from "./tools.js";
import { exportAssets } from "./assets.js";
import { replaceWorkspaceFile } from "./workspace-path.js";
import type { BridgeResponse } from "./types.js";

/**
 * Waits for a plugin socket to open. If it never does, stops the socket and the leader before
 * rethrowing, so a failed handshake leaves no leader holding a port.
 */
async function openOrStop<
  S extends { once(event: string, listener: (...args: any[]) => void): unknown; terminate(): void },
>(socket: S, leader: { stop(): unknown }): Promise<S> {
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return socket;
  } catch (error) {
    socket.terminate();
    leader.stop();
    throw error;
  }
}

let root: string;
let workspace: string;
let outside: string;
let previousCwd: string;
const handlers = new Map<string, (...args: any[]) => Promise<any>>();
/** Request types that reached the sender, i.e. would have gone to the plugin. */
const sentTypes: string[] = [];
const sender = {
  async sendWithParams(type: string, ids?: string[]) {
    sentTypes.push(type);
    return {
      type: "get_screenshot",
      requestId: "r",
      data: {
        exports: [
          {
            nodeId: ids?.[0] ?? "1:1",
            nodeName: "Icon",
            format: "PNG",
            base64: "bmV3",
            width: 10,
            height: 10,
          },
        ],
      },
    };
  },
};
beforeEach(async () => {
  previousCwd = process.cwd();
  root = await mkdtemp(path.join(tmpdir(), "relay-files-"));
  workspace = path.join(root, "workspace");
  outside = path.join(root, "outside");
  await mkdir(workspace);
  await mkdir(outside);
  process.chdir(workspace);
  registerTools(
    {
      tool(name: string, ...args: any[]) {
        handlers.set(name, args.at(-1));
      },
    } as any,
    sender as any,
    0
  );
});
afterEach(async () => {
  process.chdir(previousCwd);
  await rm(root, { recursive: true, force: true });
  handlers.clear();
  sentTypes.length = 0;
});

test("screenshots refuse an external directory link before creating subdirectories", async () => {
  await symlink(outside, path.join(workspace, "linked"), "junction");
  const result = await executeSaveScreenshots(sender, [
    { nodeId: "1:1", outputPath: "linked/new/icon.png" },
  ]);
  expect(result.results[0].success).toBe(false);
  expect(result.results[0].error).toContain("inside");
  expect(await stat(path.join(outside, "new")).catch(() => null)).toBeNull();
});

test("screenshots replace an existing file only with overwrite: true", async () => {
  const file = path.join(workspace, "icon.png");
  await writeFile(file, "old");
  const item = { nodeId: "1:1", outputPath: "icon.png" };
  const refused = await executeSaveScreenshots(sender, [item]);
  expect(refused.results[0].error).toContain("Pass overwrite: true");
  expect(await readFile(file, "utf8")).toBe("old");
  const replaced = await executeSaveScreenshots(sender, [{ ...item, overwrite: true }]);
  expect(replaced.results[0].success).toBe(true);
  expect(await readFile(file, "utf8")).toBe("new");
  // No temporary file is left beside it.
  expect(await readdir(workspace)).toEqual(["icon.png"]);
});

// The state a folder swap leaves behind when it lands after the caller's last path check.
test("overwrite refuses a folder swapped for an outside link, keeping the file there", async () => {
  await writeFile(path.join(outside, "icon.png"), "private");
  await symlink(outside, path.join(workspace, "out"), "junction");
  await expect(
    replaceWorkspaceFile(workspace, path.join(workspace, "out", "icon.png"), Buffer.from("new"))
  ).rejects.toThrow("outside");
  expect(await readFile(path.join(outside, "icon.png"), "utf8")).toBe("private");
  // The temporary file is cleaned up too.
  expect(await readdir(outside)).toEqual(["icon.png"]);
});

test("overwrite works for a file name near the length limit", async () => {
  const file = path.join(workspace, `${"a".repeat(220)}.png`);
  await writeFile(file, "old");
  await replaceWorkspaceFile(workspace, file, Buffer.from("new"));
  expect(await readFile(file, "utf8")).toBe("new");
});

test.skipIf(process.platform === "win32")("overwrite keeps the file's permissions", async () => {
  const file = path.join(workspace, "icon.png");
  await writeFile(file, "old", { mode: 0o600 });
  await replaceWorkspaceFile(workspace, file, Buffer.from("new"));
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

test("overwrite never replaces a folder", async () => {
  await mkdir(path.join(workspace, "icon.png"));
  const result = await executeSaveScreenshots(sender, [
    { nodeId: "1:1", outputPath: "icon.png", overwrite: true },
  ]);
  expect(result.results[0].error).toContain("is a folder");
});

test("local image reads refuse an external directory link", async () => {
  await writeFile(path.join(outside, "image.png"), "private");
  await symlink(outside, path.join(workspace, "linked"), "junction");
  const result = await handlers.get("create_image")!({ source: "linked/image.png" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("inside");
});

test("screenshots refuse a dangling external directory link", async () => {
  await symlink(path.join(outside, "missing"), path.join(workspace, "linked"), "junction");
  const result = await executeSaveScreenshots(sender, [
    { nodeId: "1:1", outputPath: "linked/new/icon.png" },
  ]);
  expect(result.results[0].success).toBe(false);
  expect(await stat(path.join(outside, "missing")).catch(() => null)).toBeNull();
});

test("workspace paths beginning with two dots remain valid", async () => {
  const result = await executeSaveScreenshots(sender, [
    { nodeId: "1:1", outputPath: "..icons/icon.png" },
  ]);
  expect(result.results[0].success).toBe(true);
  expect(await readFile(path.join(workspace, "..icons/icon.png"), "utf8")).toBe("new");
});

test("asset exports validate the final path as well as its directory", async () => {
  await mkdir(path.join(workspace, "assets"));
  await writeFile(path.join(outside, "icon.svg"), "original");
  // A junction checks the same final-path boundary without Windows symlink privileges.
  await symlink(outside, path.join(workspace, "assets", "icon-1-1.svg"), "junction");
  await expect(exportAssets(sender, ["1:1"], "assets")).rejects.toThrow("outside");
  expect(await readFile(path.join(outside, "icon.svg"), "utf8")).toBe("original");
});

test.skipIf(process.platform === "win32")(
  "asset exports cannot overwrite an external file through a leaf symlink",
  async () => {
    await mkdir(path.join(workspace, "assets"));
    await writeFile(path.join(outside, "icon.svg"), "original");
    await symlink(path.join(outside, "icon.svg"), path.join(workspace, "assets", "icon-1-1.svg"));
    await expect(exportAssets(sender, ["1:1"], "assets")).rejects.toThrow("outside");
    expect(await readFile(path.join(outside, "icon.svg"), "utf8")).toBe("original");
  }
);

test.skipIf(process.platform === "win32")(
  "asset exports cannot create an external file through a dangling leaf symlink",
  async () => {
    await mkdir(path.join(workspace, "assets"));
    const destination = path.join(outside, "new.svg");
    await symlink(destination, path.join(workspace, "assets", "icon-1-1.svg"));
    await expect(exportAssets(sender, ["1:1"], "assets")).rejects.toThrow(
      "unresolved symbolic link"
    );
    expect(await stat(destination).catch(() => null)).toBeNull();
  }
);

test.each(["[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[::ffff:192.168.1.1]", "[fe80::1]"])(
  "image URLs refuse mapped internal IPv4 %s",
  async (host) => {
    const result = await handlers.get("create_image")!({ source: `http://${host}/image.png` });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("blocked internal");
  }
);

// Transport behaviour (pinning, redirects, deadlines, size limits) is covered in image-fetch.test.ts.

test("create_svg refuses an external directory link without contacting the plugin", async () => {
  await writeFile(path.join(outside, "a.svg"), "<svg/>");
  await symlink(outside, path.join(workspace, "linked"), "junction");
  const result = await handlers.get("create_svg")!({ source: "linked/a.svg" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("inside");
  expect(sentTypes).toEqual([]);
});

test("create_svg reads a workspace file and sends only its markup", async () => {
  await writeFile(path.join(workspace, "a.svg"), "<svg/>");
  const result = await handlers.get("create_svg")!({ source: "a.svg", name: "Icon" });
  expect(result.isError).toBeUndefined();
  expect(sentTypes).toEqual(["create_svg"]);
});

test("get_design_context and save_screenshots carry the file-lookup notice", async () => {
  const notice =
    'Note: "stale" is not a connected fileKey, so this call used "Solo" (fileKey: solo).';
  const noticing = {
    async sendWithParams(type: string, ids?: string[]) {
      if (type === "get_design_context") {
        return {
          type,
          requestId: "r",
          notice,
          data: { context: [{ id: "1:1", name: "Card", type: "FRAME", width: 10, height: 10 }] },
        };
      }
      const resp = await sender.sendWithParams(type, ids);
      return { ...resp, notice };
    },
    async listConnectedFiles() {
      return [{ fileKey: "solo", fileName: "Solo" }];
    },
  };
  const local = new Map<string, (...args: any[]) => Promise<any>>();
  registerTools(
    {
      tool(name: string, ...args: any[]) {
        local.set(name, args.at(-1));
      },
    } as any,
    noticing as any,
    0
  );

  const context = await local.get("get_design_context")!({ fileKey: "stale" });
  expect(context.isError).toBeUndefined();
  expect(context.content.at(-1)).toEqual({ type: "text", text: notice });

  // save_screenshots never forgives a supplied key, so its notice comes from an omitted one.
  const shots = await local.get("save_screenshots")!({
    items: [{ nodeId: "1:1", outputPath: "a.png" }],
  });
  expect(shots.content.at(-1)).toEqual({ type: "text", text: notice });
  expect(shots.content.filter((block: any) => block.text === notice)).toHaveLength(1);
});

// save_screenshots writes files from the plugin's answer, so a supplied key is never forgiven:
// its first export is exact. With no key it still uses the only connected file.
test("save_screenshots sends its first export exact when a fileKey is given", async () => {
  const sent: Array<[string | undefined, boolean]> = [];
  const recording = {
    async sendWithParams(
      type: string,
      _ids?: string[],
      _params?: Record<string, unknown>,
      fileKey?: string,
      options?: { exact?: boolean }
    ) {
      sent.push([fileKey, options?.exact === true]);
      return { type, requestId: "r", fileKey: "solo", fileName: "Solo", data: { exports: [] } };
    },
    async listConnectedFiles() {
      return [{ fileKey: "solo", fileName: "Solo" }];
    },
  };
  const local = new Map<string, (...args: any[]) => Promise<any>>();
  registerTools(
    {
      tool(name: string, ...args: any[]) {
        local.set(name, args.at(-1));
      },
    } as any,
    recording as any,
    0
  );
  const items = [{ nodeId: "1:1", outputPath: "a.png" }];
  await local.get("save_screenshots")!({ items, fileKey: "stale" });
  await local.get("save_screenshots")!({ items });
  expect(sent).toEqual([
    ["stale", true],
    [undefined, false],
  ]);
});

// A batch must not mix files: once the first export has resolved the key, every later one
// names that file, so the bridge refuses them if it disconnects instead of asking another.
test("save_screenshots sends every export after the first to the file that answered it", async () => {
  const notice = 'Note: "stale" is not a connected fileKey, so this call used "Brand Kit".';
  const keys: Array<[string | undefined, boolean]> = [];
  const pinned = sameFileSender(async (type, _ids, _params, fileKey, options) => {
    keys.push([fileKey, options?.exact === true]);
    return {
      type,
      requestId: "r",
      data: {},
      fileKey: "k-brand",
      fileName: "Brand Kit",
      session: "s1",
      notice,
    };
  }, "stale");
  await pinned.sendWithParams("get_screenshot", ["1:1"]);
  await pinned.sendWithParams("get_screenshot", ["1:2"]);
  // Only the first request may be forgiven; the rest are exact, so they are refused rather
  // than sent to another file if this one disconnects.
  expect(keys).toEqual([
    ["stale", false],
    ["k-brand", true],
  ]);
  expect(pinned.notice).toBe(notice);
});

// The pin is checked on the answer too: an older leader that ignores it may answer from a copy.
test("sameFileSender refuses a follow-up answered by another session or key", async () => {
  for (const later of [
    { fileKey: "k-brand", session: "s-copy" },
    { fileKey: "k-other", session: "s1" },
  ]) {
    let calls = 0;
    const pinned = sameFileSender(async (type) => {
      calls += 1;
      return calls === 1
        ? {
            type,
            requestId: "r",
            data: "first",
            fileKey: "k-brand",
            fileName: "Kit",
            session: "s1",
          }
        : { type, requestId: "r", data: "copy", fileName: "Kit", ...later };
    }, "k-brand");
    await pinned.sendWithParams("get_screenshot", ["1:1"]);
    const err = await pinned.sendWithParams("get_screenshot", ["1:2"]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("not the plugin session");
  }
});

test("sameFileSender pins the answering plugin session, from an answer or an error", async () => {
  for (const fails of [false, true]) {
    const sessions: Array<string | undefined> = [];
    let calls = 0;
    const pinned = sameFileSender(async (type, _ids, _params, _key, options) => {
      sessions.push(options?.session);
      calls += 1;
      if (fails && calls === 1) {
        throw Object.assign(new Error("Export refused"), {
          fileKey: "k-brand",
          fileName: "Brand Kit",
          session: "s1",
        });
      }
      return { type, requestId: "r", data: {}, fileKey: "k-brand", fileName: "Kit", session: "s1" };
    }, "k-brand");
    await pinned.sendWithParams("get_screenshot", ["1:1"]).catch(() => undefined);
    await pinned.sendWithParams("get_screenshot", ["1:2"]);
    expect(sessions).toEqual([undefined, "s1"]);
  }
});

// An exact save_screenshots RPC names its file by key from the first export on: a missing
// key A must never export from the only open file B.
// Round 6: on /rpc/pinned the leader ran save_screenshots exact by key only, so its first
// export could reach a replacement session and pin the rest to it. The pinned session now
// holds from the first export.
// Round 10: the batch reply echoed the padded request key, so the follower's check refused a
// batch whose files were already written. The reply names the canonical, trimmed key.
test("a pinned save_screenshots with a padded key is acknowledged through a follower", async () => {
  const { Leader } = await import("./leader.js");
  const { WebSocket } = await import("ws");
  const { Follower } = await import("./follower.js");
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = await openOrStop(
    new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=k-a&fileName=A&session=s1`),
    leader
  );
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    plugin.send(JSON.stringify({ ...request, data: { exports: [] } }));
  });
  try {
    const resp = await new Follower(`http://127.0.0.1:${port}`).sendWithParams(
      "save_screenshots",
      undefined,
      { items: [{ nodeId: "1:1", outputPath: "one.png" }] },
      " k-a ",
      undefined,
      { exact: true, session: "s1" }
    );
    expect(resp.fileKey).toBe("k-a");
    expect(resp.session).toBe("s1");
  } finally {
    plugin.terminate();
    leader.stop();
  }
});

test("a pinned save_screenshots never exports from a replacement session", async () => {
  const { Leader } = await import("./leader.js");
  const { WebSocket } = await import("ws");
  const { Follower } = await import("./follower.js");
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  // The key's original session closed; a replacement holds it now.
  const replacement = await openOrStop(
    new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=k-a&fileName=A&session=replacement`),
    leader
  );
  let received = 0;
  replacement.on("message", (raw) => {
    received += 1;
    const request = JSON.parse(raw.toString());
    replacement.send(JSON.stringify({ ...request, data: { exports: [] } }));
  });
  try {
    const resp = await new Follower(`http://127.0.0.1:${port}`).sendWithParams(
      "save_screenshots",
      undefined,
      {
        items: [
          { nodeId: "1:1", outputPath: "one.png" },
          { nodeId: "1:2", outputPath: "two.png" },
        ],
      },
      "k-a",
      undefined,
      { exact: true, session: "original" }
    );
    expect(received).toBe(0);
    expect(resp.data).toMatchObject({ failed: 2 });
    expect(JSON.stringify(resp.data)).toContain("another plugin session");

    // Pinned to the session that holds the key, every export reaches it.
    await new Follower(`http://127.0.0.1:${port}`).sendWithParams(
      "save_screenshots",
      undefined,
      { items: [{ nodeId: "1:1", outputPath: "one.png" }] },
      "k-a",
      undefined,
      { exact: true, session: "replacement" }
    );
    expect(received).toBe(1);
  } finally {
    replacement.terminate();
    leader.stop();
  }
});

test("an exact save_screenshots over /rpc never exports from another file", async () => {
  const { Leader } = await import("./leader.js");
  const { WebSocket } = await import("ws");
  const { Follower } = await import("./follower.js");
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const b = await openOrStop(
    new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=k-b&fileName=B`),
    leader
  );
  let received = 0;
  b.on("message", (raw) => {
    received += 1;
    const request = JSON.parse(raw.toString());
    b.send(JSON.stringify({ ...request, error: "wrong file" }));
  });
  try {
    const resp = await new Follower(`http://127.0.0.1:${port}`).sendWithParams(
      "save_screenshots",
      undefined,
      {
        items: [
          { nodeId: "1:1", outputPath: "one.png" },
          { nodeId: "1:2", outputPath: "two.png" },
        ],
      },
      "k-a",
      undefined,
      { exact: true }
    );
    expect(received).toBe(0);
    expect(resp.data).toMatchObject({ failed: 2 });
    expect(JSON.stringify(resp.data)).toContain("no longer connected");
  } finally {
    b.terminate();
    leader.stop();
  }
});

test("sameFileSender can require the first request to be exact too", async () => {
  const routed: Array<[string | undefined, boolean]> = [];
  const pinned = sameFileSender(
    async (type, _ids, _params, fileKey, options) => {
      routed.push([fileKey, options?.exact === true]);
      return { type, requestId: "r", data: {}, fileKey: "k-a", fileName: "A", session: "s1" };
    },
    "k-a",
    true
  );
  await pinned.sendWithParams("get_screenshot", ["1:1"]);
  await pinned.sendWithParams("get_screenshot", ["1:2"]);
  expect(routed).toEqual([
    ["k-a", true],
    ["k-a", true],
  ]);
});

test("save_screenshots over /rpc: a supplied key is exact; an omitted one uses the only file", async () => {
  const { Leader } = await import("./leader.js");
  const { WebSocket } = await import("ws");
  const { Follower } = await import("./follower.js");
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const open = (fileKey: string, fileName: string) =>
    openOrStop(
      new WebSocket(
        `ws://127.0.0.1:${port}/ws?fileKey=${fileKey}&fileName=${encodeURIComponent(fileName)}&session=s1`
      ),
      leader
    );
  const only = await open("k-b", "Brand Kit");
  only.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    only.send(JSON.stringify({ ...request, error: "Export refused" }));
  });
  const bridge = leader.getBridge();
  const routed: Array<[string | undefined, boolean]> = [];
  const send = bridge.sendWithParams.bind(bridge);
  bridge.sendWithParams = (type, ids, params, fileKey, agent, origin, options) => {
    routed.push([fileKey, options?.exact === true]);
    return send(type, ids, params, fileKey, agent, origin, options);
  };
  try {
    const follower = new Follower(`http://127.0.0.1:${port}`);
    const items = [
      { nodeId: "1:1", outputPath: "first.png" },
      { nodeId: "1:2", outputPath: "second.png" },
    ];
    // A supplied key is never forgiven, even on an RPC that does not ask for exact routing:
    // the exports are written to disk. Nothing reaches the only open file.
    await follower.sendWithParams("save_screenshots", undefined, { items }, "stale");
    expect(routed).toEqual([["stale", true]]);

    // With no key the only connected file is used, and the second export names it exactly.
    routed.length = 0;
    await follower.sendWithParams("save_screenshots", undefined, { items });
    expect(routed).toEqual([
      [undefined, false],
      ["k-b", true],
    ]);
  } finally {
    only.terminate();
    leader.stop();
  }
});

describe("sameFileSender when the first answer does not name its file", () => {
  const reply = (fileKey?: string): BridgeResponse => ({
    type: "get_screenshot",
    requestId: "r",
    data: {},
    ...(fileKey ? { fileKey, fileName: "Brand Kit" } : {}),
  });

  test("a first request that failed in a known file pins that file", async () => {
    const routed: Array<[string | undefined, boolean]> = [];
    let calls = 0;
    const pinned = sameFileSender(async (_type, _ids, _params, fileKey, options) => {
      routed.push([fileKey, options?.exact === true]);
      if (++calls === 1) {
        throw Object.assign(new Error("Plugin disconnected"), {
          fileKey: "k-brand",
          fileName: "Brand Kit",
          session: "s1",
        });
      }
      return { ...reply("k-brand"), session: "s1" };
    }, "stale");
    await pinned.sendWithParams("get_screenshot", ["1:1"]).catch(() => {});
    await pinned.sendWithParams("get_screenshot", ["1:2"]);
    expect(routed).toEqual([
      ["stale", false],
      ["k-brand", true],
    ]);
  });

  test("a first request that failed before reaching a file stops the rest", async () => {
    let calls = 0;
    const pinned = sameFileSender(async () => {
      calls += 1;
      throw new Error('No plugin connected for fileKey "stale".');
    }, "stale");
    await pinned.sendWithParams("get_screenshot", ["1:1"]).catch(() => {});
    const err = await pinned.sendWithParams("get_screenshot", ["1:2"]).catch((e: Error) => e);
    expect(calls).toBe(1);
    expect((err as Error).message).toMatch(/^Not sent: /);
    expect((err as Error).message).toContain('No plugin connected for fileKey "stale".');
  });

  // An older leader answers without naming the file, so nothing proves where a second request
  // would land; the rest are not sent.
  test("an answer from an older relay, without a file key, stops the rest", async () => {
    let calls = 0;
    const pinned = sameFileSender(async () => {
      calls += 1;
      return reply();
    }, "stale");
    await pinned.sendWithParams("get_screenshot", ["1:1"]);
    const err = await pinned.sendWithParams("get_screenshot", ["1:2"]).catch((e: Error) => e);
    expect(calls).toBe(1);
    expect((err as Error).message).toMatch(/^Not sent: /);
    expect((err as Error).message).toContain("older relay");
  });

  // A 0.12 leader names the file but not its plugin session, so a follow-up could reach a
  // replacement session (a copy that took the key). Without the session, nothing more is sent.
  test("an answer with a file key but no session (a 0.12 relay) stops the rest", async () => {
    let calls = 0;
    const pinned = sameFileSender(async () => {
      calls += 1;
      return reply("k-brand");
    }, "stale");
    await pinned.sendWithParams("get_screenshot", ["1:1"]);
    const err = await pinned.sendWithParams("get_screenshot", ["1:2"]).catch((e: Error) => e);
    expect(calls).toBe(1);
    expect((err as Error).message).toMatch(/^Not sent: /);
    expect((err as Error).message).toContain("plugin session");
  });

  test("an error naming the file but no session stops the rest too", async () => {
    let calls = 0;
    const pinned = sameFileSender(async () => {
      calls += 1;
      throw Object.assign(new Error("Plugin disconnected"), {
        fileKey: "k-brand",
        fileName: "Brand Kit",
      });
    }, "stale");
    await pinned.sendWithParams("get_screenshot", ["1:1"]).catch(() => {});
    const err = await pinned.sendWithParams("get_screenshot", ["1:2"]).catch((e: Error) => e);
    expect(calls).toBe(1);
    expect((err as Error).message).toMatch(/^Not sent: /);
  });

  test("save_screenshots reports each item after such a first answer as not sent", async () => {
    const pinned = sameFileSender(async () => reply(), undefined);
    const result = await executeSaveScreenshots(pinned, [
      { nodeId: "1:1", outputPath: "one.png" },
      { nodeId: "1:2", outputPath: "two.png" },
    ]);
    expect(result.results[1]).toMatchObject({ success: false });
    expect(JSON.stringify(result.results[1])).toContain("Not sent");
  });
});

test("Code Connect suggestions over /rpc stay on the file whose plugin reported an error", async () => {
  const { Leader } = await import("./leader.js");
  const { Node } = await import("./node.js");
  const { WebSocket } = await import("ws");
  const leader = new Leader(0);
  await leader.start();
  const port = leader.address()!.port;
  const plugin = await openOrStop(
    new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=k-a&fileName=App&session=s1`),
    leader
  );
  let calls = 0;
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    plugin.send(
      JSON.stringify(
        ++calls === 1
          ? { ...request, error: "Component not found" }
          : { ...request, data: { id: "1:2", name: "Button" } }
      )
    );
  });
  const bridge = leader.getBridge();
  const routed: Array<[string | undefined, boolean]> = [];
  const send = bridge.sendWithParams.bind(bridge);
  bridge.sendWithParams = (type, ids, params, fileKey, agent, origin, options) => {
    routed.push([fileKey, options?.exact === true]);
    return send(type, ids, params, fileKey, agent, origin, options);
  };
  try {
    const follower = new Node(port); // never became leader, so it proxies over /rpc
    const tools = new Map<string, (...args: any[]) => Promise<any>>();
    registerTools(
      { tool: (name: string, ...args: any[]) => tools.set(name, args.at(-1)) } as any,
      follower,
      port
    );
    await tools.get("get_code_connect_suggestions")!({ nodeIds: ["1:1", "1:2"], fileKey: "stale" });
    // The plugin error kept its file across the hop, so the second node is pinned to it.
    expect(routed).toEqual([
      ["stale", false],
      ["k-a", true],
    ]);
  } finally {
    plugin.terminate();
    leader.stop();
  }
});
