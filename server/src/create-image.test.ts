import { beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolDeps } from "./tools.js";
import { fakeNode, jsonOf, tempDir, textOf, toolsOver, type Sent } from "./testing/harness.js";
import { exifBlock, gif, jpeg, png, webp } from "./testing/images.js";
import type { ConnectedFile } from "./types.js";
import { VERSION } from "./version.js";

const dir = tempDir({ chdir: true });

type Answer = (sent: Sent) => any;
const placed =
  (hash: string, nodeId = "1:2", nodeType = "RECTANGLE"): Answer =>
  () => ({ data: { nodeId, nodeType, nodeName: "n", imageHash: hash } });
const missing: Answer = () => ({ error: "image-missing: gone", code: "image-missing" });
const failed =
  (error: string): Answer =>
  () => ({ error });
/** A relay-made error, tagged the way the bridge and the follower tag theirs. */
const thrown =
  (message: string, tags = {}): Answer =>
  () => {
    throw Object.assign(new Error(message), tags);
  };

const file = (fileKey: string, fileName: string, pluginVersion?: string): ConnectedFile =>
  ({ fileKey, fileName, pluginVersion }) as ConnectedFile;

/** The tools over a fake node that gives the answers in turn, then repeats the last one. */
function setup(...answers: Answer[]) {
  const world = {
    files: [file("relay-a", "Alpha", VERSION)],
    leaderVersion: VERSION as string | undefined,
    ops: [] as any[],
    runnerError: undefined as Error | undefined,
    recorded: [] as any[],
    closed: (_fileKey: string) => {},
  };
  const fake = fakeNode((sent) => {
    if (!answers.length) throw new Error("unexpected call");
    return answers.length > 1 ? answers.shift()!(sent) : answers[0](sent);
  });
  const node = {
    ...fake,
    onFileClosed: (listener: (fileKey: string) => void) => (world.closed = listener),
    startCall: (tool: string) =>
      Object.assign((error?: string, how?: object) => world.recorded.push({ tool, error, how }), {
        jobEnded() {},
      }),
  };
  const imageRunner = {
    async run(_bytes: Uint8Array, op: any) {
      world.ops.push(op);
      if (world.runnerError) throw world.runnerError;
      return { bytes: Buffer.from("shrunk"), width: 4096, height: 2048, format: op.format };
    },
  } as unknown as ToolDeps["imageRunner"];
  const listFiles = async () => ({ files: world.files, serverVersion: world.leaderVersion });
  const tools = toolsOver(node, { listFiles, imageRunner });
  return Object.assign(world, {
    sent: fake.sent,
    create: (args: object = {}) => tools.get("create_image")!.call({ source: "a.png", ...args }),
    script: (args: object) => tools.get("run_script")!.call({ code: "return 1;", ...args }),
    /** What each send carried: the bytes, or a hash. */
    carried: () => fake.sent.map(({ params }) => (params.imageBase64 ? "bytes" : params.imageHash)),
  });
}

beforeEach(() => writeFile(dir.file("a.png"), "pixels"));

describe("one upload per source and file", () => {
  test("a second call places the hash, for a file or a data URI", async () => {
    for (const source of ["a.png", "data:image/png;base64,AAEC"]) {
      const r = setup(placed("h1"));
      expect(jsonOf(await r.create({ source })).reused).toBeUndefined();
      const again = await r.create({ source, targetNodeId: "1:2", replaceFills: true });
      expect(jsonOf(again).reused).toBe(true);
      expect(r.sent[1].params).toEqual({
        ...{ targetNodeId: "1:2", replaceFills: true, imageHash: "h1" },
      });
    }
  });

  test("a hash Figma no longer has: the bytes once, and the new hash from then on", async () => {
    const r = setup(placed("h1"), missing, placed("h2"));
    await r.create();
    expect(jsonOf(await r.create()).reused).toBe(false);
    await r.create();
    expect(r.carried()).toEqual(["bytes", "h1", "bytes", "h2"]);

    const lost = setup(placed("h1"), missing);
    await lost.create();
    expect((await lost.create()).isError).toBe(true);
    expect(lost.carried()).toEqual(["bytes", "h1", "bytes"]);
  });

  test("a hash stays with the exact file that made it, and goes when that file closes", async () => {
    const r = setup(placed("h1"));
    const [alpha, beta] = [file("relay-a", "Alpha", VERSION), file("relay-b", "Beta", VERSION)];
    r.files = [alpha, beta];
    await r.create({ fileKey: "relay-a" });
    // Another file, that file by name, or no key with two open: bytes.
    for (const fileKey of ["relay-b", "alpha", undefined, undefined]) await r.create({ fileKey });
    await r.create({ fileKey: "relay-a" });
    expect(r.carried()).toEqual(["bytes", "bytes", "bytes", "bytes", "bytes", "h1"]);
    r.closed("relay-a");
    await r.create({ fileKey: "relay-a" });
    r.files = [beta];
    await r.create();
    r.files = [file("relay-c", "Gamma", VERSION)];
    await r.create();
    expect(r.carried().slice(6)).toEqual(["bytes", "h1", "bytes"]);
  });

  test("an older or unknown plugin or leader always gets bytes", async () => {
    for (const [plugin, leader] of [
      ["0.14.0", VERSION],
      [undefined, VERSION],
      [VERSION, "0.14.0"],
    ]) {
      const r = setup(placed("h1"));
      r.files = [file("relay-a", "Alpha", plugin)];
      r.leaderVersion = leader;
      await r.create();
      expect(jsonOf(await r.create()).reused).toBeUndefined();
      expect(r.carried()).toEqual(["bytes", "bytes"]);
    }
  });
});

describe("a hash placement that fails", () => {
  const second = async (answer: Answer, args = {}) => {
    const r = setup(placed("h1"), answer, placed("h2"));
    await r.create();
    return Object.assign(r, { result: await r.create(args) });
  };

  test("is followed by the bytes only when nothing was edited", async () => {
    for (const answer of [
      missing,
      thrown("gone", { code: "image-missing" }),
      thrown("Required", { errorKind: "validation" }),
    ]) {
      const r = await second(answer);
      expect(jsonOf(r.result).reused).toBe(false);
      expect(r.carried()).toEqual(["bytes", "h1", "bytes"]);
      // The bytes' own send is the one the bridge records.
      expect(r.sent.map(({ options }) => options?.record)).toEqual([undefined, false, undefined]);
      expect(r.recorded).toEqual([]);
    }
  });

  // A routing notice can name a file key "image-missing": only the code counts.
  test("with the plugin's own error is answered as it is, and the hash still holds", async () => {
    const note = 'Parent 9:9 not found\n\nNote: "image-missing" is not a connected fileKey';
    for (const answer of [failed(note), thrown(note)]) {
      const r = await second(answer);
      expect(r.result).toMatchObject({ isError: true, content: [{ text: note }] });
      expect(r.recorded).toEqual([{ tool: "create_image", error: note, how: undefined }]);
      await r.create();
      expect(r.carried()).toEqual(["bytes", "h1", "h1"]);
    }
  });

  test("with no answer from Figma is not resent, and says to check first", async () => {
    for (const errorKind of ["timeout", "not-connected"]) {
      const r = await second(thrown("No answer.", { errorKind }));
      expect(r.result.isError).toBe(true);
      expect(textOf(r.result)).toMatch(/^No answer\.\n\nThe image may or may not have been placed/);
      expect(r.sent).toHaveLength(2);
      expect(r.recorded).toMatchObject([{ error: "No answer.", how: { errorKind } }]);
    }
  });

  test("and one that works, are each one recorded call", async () => {
    const r = await second(placed("h1"));
    expect(r.sent.map(({ options }) => options?.record)).toEqual([undefined, false]);
    expect(r.recorded).toEqual([{ tool: "create_image", error: undefined, how: undefined }]);
  });
});

describe("simultaneous placements of one image", () => {
  /** Figma's side: `known` hashes place; an upload takes a while and makes `hash` known. */
  const figma = (hash: string, known = new Set<string>()): Answer => {
    return async (sent) => {
      const { imageBase64, imageHash } = sent.params;
      await Bun.sleep(imageBase64 ? 20 : 2);
      if (imageBase64) known.add(hash);
      return imageBase64 || known.has(imageHash) ? placed(hash)(sent) : missing(sent);
    };
  };
  const burst = (r: ReturnType<typeof setup>, count: number) =>
    Promise.all(Array.from({ length: count }, () => r.create()));

  test("upload it once; the rest place its hash", async () => {
    const r = setup(figma("h1"));
    const results = await burst(r, 20);
    expect(results.filter((result) => jsonOf(result).reused)).toHaveLength(19);
    expect(r.carried()).toEqual(["bytes", ...new Array(19).fill("h1")]);
  });

  // Figma may give the re-upload the very hash it had lost.
  test.each(["h2", "h1"])("refresh a lost hash with one upload, made %s", async (hash) => {
    const r = setup(placed("h1"), figma(hash));
    await r.create();
    const results = await burst(r, 4);
    expect(results.some(({ isError }) => isError)).toBe(false);
    expect(r.carried().filter((carried) => carried === "bytes")).toHaveLength(2);
  });

  test("wait for one that fails, then one of them uploads", async () => {
    const slowly: Answer = async () => (await Bun.sleep(20), { error: "Parent not found" });
    const r = setup(slowly, figma("h1"));
    const results = await burst(r, 4);
    expect(results.filter(({ isError }) => isError)).toHaveLength(1);
    expect(r.carried()).toEqual(["bytes", "bytes", "h1", "h1"]);
  });
});

describe("images over 4096 px", () => {
  const create = async (bytes: Uint8Array, args = {}, r = setup(placed("h1"))) => {
    await writeFile(dir.file("a.png"), bytes);
    return Object.assign(r, { result: await r.create(args) });
  };
  const sizes = {
    originalSize: { width: 6000, height: 3000 },
    finalSize: { width: 4096, height: 2048 },
  };

  test("are shrunk: PNG and JPEG in their own format, WebP to PNG", async () => {
    for (const [bytes, format] of [
      [png(6000, 3000), "png"],
      [jpeg(6000, 3000), "jpeg"],
      [webp.extended(6000, 3000), "png"],
      // On its side: measured upright.
      [jpeg(3000, 6000, exifBlock(6)), "jpeg"],
    ] as const) {
      const r = await create(bytes);
      expect(r.ops).toEqual([{ kind: "transform", maxSidePx: 4096, format }]);
      const { imageBase64, downscale } = r.sent[0].params;
      expect(Buffer.from(imageBase64, "base64").toString()).toBe("shrunk");
      expect(downscale).toBeUndefined();
      expect(jsonOf(r.result)).toMatchObject(sizes);
    }
    const fits = await create(png(4096, 100));
    expect(fits.ops).toEqual([]);
    expect(jsonOf(fits.result)).not.toHaveProperty("originalSize");
  });

  test("keep their sizes with the hash, and are shrunk again only for new bytes", async () => {
    const r = await create(png(6000, 3000), {}, setup(placed("h1"), placed("h1"), missing));
    expect(jsonOf(await r.create())).toMatchObject({ reused: true, ...sizes });
    expect(r.ops).toHaveLength(1);
    // The size rule still holds for one that is already uploaded.
    expect(textOf(await r.create({ downscale: false }))).toContain("6000×3000");
    expect(r.sent).toHaveLength(2);

    const lost = await create(png(6000, 3000), {}, setup(placed("h1"), missing, placed("h2")));
    expect(jsonOf(await lost.create())).toMatchObject({ reused: false, ...sizes });
    expect(lost.ops).toHaveLength(2);
  });

  test("are refused when they can't be, before anything is sent", async () => {
    const limit = "Figma accepts images up to 4096 px on a side.";
    for (const [bytes, args, message] of [
      [
        png(6000, 3000),
        { downscale: false },
        `This image is 6000×3000 px; ${limit} Leave out downscale: false so the relay shrinks it to 4096 px, or shrink it in another app first.`,
      ],
      [
        gif(6000, 3000),
        {},
        `This GIF is 6000×3000 px; ${limit} The relay can't shrink GIFs: convert it to PNG or JPEG at 4096 px or smaller in another app, then call create_image again.`,
      ],
      [
        jpeg(8064, 6048),
        {},
        "This image is 8064×6048 (48.8 million pixels). The relay can shrink images up to 40 million pixels; shrink it in another app first.",
      ],
    ] as const) {
      const r = await create(bytes, args);
      expect(r.result).toMatchObject({ isError: true, content: [{ text: message }] });
      expect([...r.ops, ...r.sent]).toEqual([]);
    }
  });

  test("a helper out of room points to process_image; a damaged file keeps its message", async () => {
    const damaged = "The PNG image could not be decoded. It may be damaged.";
    for (const [message, shown] of [
      [
        "The image helper stopped while working on this image (it may have run out of memory). Try a smaller size or a crop.",
        "The image helper stopped while working on this image (it may have run out of memory). Shrink it with process_image or another app first.",
      ],
      [
        "Image processing took longer than 150 seconds and was stopped. Try a smaller size, a crop, or a smaller image.",
        "Image processing took longer than 150 seconds and was stopped. Shrink it with process_image or another app first.",
      ],
      [
        "The image could not be resized (oom). Try a smaller size or a crop.",
        "The image could not be resized (oom). Shrink it with process_image or another app first.",
      ],
      [damaged, damaged],
    ]) {
      const r = setup();
      r.runnerError = new Error(message);
      expect(textOf((await create(png(6000, 3000), {}, r)).result)).toBe(shown);
    }
  });
});

describe("refused before anything is sent, and recorded once", () => {
  test("a target with its own place or name, a missing file, one outside the folder", async () => {
    for (const [args, message] of [
      [{ targetNodeId: "1:2", x: 4, name: "n" }, "Remove x, name, or leave out targetNodeId"],
      [{ source: "gone.png" }, "gone.png"],
      [{ source: path.join(tmpdir(), "x.png") }, "inside"],
    ] as const) {
      const r = setup();
      const text = textOf(await r.create(args));
      expect(text).toContain(message);
      expect(r.recorded).toEqual([
        { tool: "create_image", error: text, how: { errorKind: "validation" } },
      ]);
    }
  });

  // An older plugin or leader drops these fields, and the call would do something else.
  const calls = {
    targetNodeId: {
      feature: "fill an existing layer",
      send: (r: ReturnType<typeof setup>, fileKey?: string) =>
        r.create({ targetNodeId: "1:9", fileKey }),
    },
    use: {
      feature: "load script helpers",
      send: (r: ReturnType<typeof setup>, fileKey?: string) => r.script({ use: ["slug"], fileKey }),
    },
  };
  describe.each(Object.entries(calls))("%s", (_name, { feature, send }) => {
    test("a plugin or leader too old for it", async () => {
      const oldPlugin = setup();
      oldPlugin.files = [file("relay-a", "Alpha", "0.14.0")];
      const text = textOf(await send(oldPlugin));
      for (const part of ["0.14.0", feature, "Nothing was sent"]) expect(text).toContain(part);
      expect(text).toMatch(/[Rr]elaunch/);
      expect(oldPlugin.recorded).toHaveLength(1);
      for (const version of ["0.14.0", undefined]) {
        const r = setup();
        r.leaderVersion = version;
        expect(textOf(await send(r))).toMatch(/leader relay session[^]*Restart|Restart[^]*leader/);
      }
    });

    test("a file that isn't certain: a name, a typo, none, or one of two", async () => {
      const two = [file("relay-a", "Alpha", VERSION), file("relay-b", "Beta", VERSION)];
      for (const [files, fileKey, message] of [
        [two, "alpha", "Beta (relay-b)"],
        [two.slice(0, 1), "Alhpa", '"Alhpa"'],
        [two, undefined, "fileKey"],
        [[], undefined, "list_files"],
      ] as const) {
        const r = setup();
        r.files = [...files];
        const text = textOf(await send(r, fileKey));
        expect(text).toContain(message);
        expect(text).toContain("Nothing was sent");
        expect(r.sent).toEqual([]);
      }
    });

    test("is sent to the exact key given, or to the one open file", async () => {
      for (const fileKey of ["relay-a", undefined]) {
        const r = setup(placed("h1", "1:9"));
        expect((await send(r, fileKey)).isError).toBeUndefined();
        expect(r.sent[0].fileKey).toBe("relay-a");
      }
    });
  });

  test("without them, the bridge routes a name or an unknown file, and any version", async () => {
    const r = setup(placed("h1"));
    await r.create({ fileKey: "Alpha" });
    r.files = [];
    await r.create();
    r.files = [file("relay-a", "Alpha", "0.14.0")];
    r.leaderVersion = "0.14.0";
    await r.script({});
    expect(r.sent.map(({ type, fileKey }) => [type, fileKey])).toEqual([
      ["create_image", "Alpha"],
      ["create_image", undefined],
      ["run_script", undefined],
    ]);
  });
});

// A plugin that misreported its version ignores targetNodeId and makes a new rectangle.
test("an answer about some other layer than the target is an error naming the stray one", async () => {
  for (const answer of [placed("h1", "7:7"), () => ({ data: { nodeId: "7:7" } })]) {
    const result = await setup(answer).create({ targetNodeId: "1:9" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "This file's relay plugin is too old to fill an existing layer, so it created a new rectangle (7:7) instead of filling 1:9. Delete that rectangle, then relaunch or update the relay plugin in Figma and try again."
    );
  }
});
