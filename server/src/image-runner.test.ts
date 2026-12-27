import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { decodeImage, encodePixels, loadCodecs } from "./image-codecs.js";
import type { OutFormat, Pixels } from "./image-math.js";
import { ImageRunner, type HelperLike, type TransformedImage } from "./image-runner.js";
import type { WorkerRequest } from "./image-worker.js";
import { readColourChunks } from "./png-colour.js";
import { tempDir } from "./testing/harness.js";
import { gif, iccpChunk, ihdr, png, pngChunk, pngOf } from "./testing/images.js";

type Act = "answer" | "answer-late" | "die" | "hang" | "report" | "error";
interface Scene {
  width?: number;
  height?: number;
  hasAlpha?: boolean;
  format?: OutFormat;
  delayMs?: number;
  /** How long the nth helper takes to exit, once it has answered or been killed. */
  exitMs?: (n: number) => number;
  /** What the nth helper does with its message. */
  act?: (n: number) => Act;
  /** Bytes an encoded image takes: one per pixel by default. */
  size?: (pixels: number) => number;
}

/** Stand-ins for the helper processes, their messages, and when each was started and exited. */
function fakes({ width = 100, height = 100, delayMs = 0, ...scene }: Scene = {}) {
  const messages: any[] = [];
  const timeline: string[] = [];
  const helpers: (EventEmitter & { killed: boolean })[] = [];
  const { hasAlpha = false, format = "png", size = (pixels: number) => pixels } = scene;
  const answer = (message: WorkerRequest) => {
    if (message.step === "decode") {
      return { width, height, format, hasAlpha, rgba: new Uint8Array(width * height * 4) };
    }
    if (message.step === "resize") {
      return new Uint8Array(message.targetWidth * message.targetHeight * 4);
    }
    return message.images.map((image) => new Uint8Array(size(image.width * image.height)));
  };
  const spawn = () => {
    const n = helpers.length;
    timeline.push(`spawn ${n}`);
    const helper = Object.assign(new EventEmitter(), {
      pid: n + 1,
      killed: false,
      send(message: WorkerRequest) {
        messages.push(message);
        const act = scene.act?.(n) ?? "answer";
        setTimeout(() => {
          if (act === "hang" || helper.killed) return;
          if (act === "error") return helper.emit("error", new Error("channel closed"));
          if (act === "report") helper.emit("message", { error: "boom, convert it" });
          if (act === "answer") helper.emit("message", { result: answer(message) });
          end();
          if (act === "answer-late") helper.emit("message", { result: answer(message) });
          helper.emit("disconnect");
        }, delayMs);
      },
      kill() {
        helper.killed = true;
        end();
      },
    });
    const exit = () => {
      timeline.push(`exit ${n}`);
      helper.emit("exit");
    };
    const end = () => {
      const wait = scene.exitMs?.(n);
      if (wait) setTimeout(exit, wait);
      else exit();
    };
    helpers.push(helper);
    return helper as HelperLike;
  };
  return { spawn, messages, helpers, timeline, steps: () => messages.map(({ step }) => step) };
}

const SOURCE = new Uint8Array(8);
const setup = (scene?: Scene, options: ConstructorParameters<typeof ImageRunner>[0] = {}) => {
  const f = fakes(scene);
  const runner = new ImageRunner({ spawn: f.spawn, ...options });
  const transform = (op: object = {}, bytes = SOURCE) =>
    runner.run<TransformedImage>(bytes, { kind: "transform", ...op });
  const cut = (tiles: object[], op: object = {}, bytes = SOURCE) =>
    runner.run<{ tiles: TransformedImage[] }>(bytes, {
      kind: "tiles",
      tiles: tiles as any,
      ...op,
    });
  return { ...f, runner, transform, cut };
};

describe("one step per helper", () => {
  test("a transform decodes, crops and resizes in source pixels, and encodes", async () => {
    const r = setup({ width: 1000, height: 800 });
    const out = await r.transform({
      crop: { x: 100, y: 100, width: 400, height: 200 },
      width: 200,
    });
    expect(r.steps()).toEqual(["decode", "resize", "encode"]);
    expect(r.helpers).toHaveLength(3);
    expect(r.messages[1]).toMatchObject({
      ...{ width: 400, height: 200, targetWidth: 200, targetHeight: 100 },
    });
    expect(r.messages[1].rgba).toHaveLength(400 * 200 * 4);
    expect(out).toMatchObject({ width: 200, height: 100, format: "png" });
    expect(out.bytes).toHaveLength(200 * 100);
  });

  test("an unchanged size skips the resize; format and quality are passed on", async () => {
    const r = setup();
    const out = await r.transform({ maxSidePx: 500, format: "webp", quality: 0.7 });
    expect(r.steps()).toEqual(["decode", "encode"]);
    expect(r.messages[1]).toMatchObject({ format: "webp", quality: 0.7 });
    expect(out.format).toBe("webp");
  });

  test("the source's own format is the default, and only alpha is premultiplied", async () => {
    for (const hasAlpha of [true, false]) {
      const r = setup({ format: "jpeg", hasAlpha });
      await r.transform({ width: 50 });
      expect(r.messages[2].format).toBe("jpeg");
      expect(r.messages[1].premultiply).toBe(hasAlpha);
    }
  });

  test("tiles are cut and encoded together; one over the limit is shrunk once, and kept", async () => {
    // A file never gets under its fixed 50,000 bytes, so the shrunk tile is still over.
    const size = (pixels: number) => pixels * 4 + 50_000;
    const r = setup({ height: 700, hasAlpha: true, size });
    const { tiles } = await r.cut(
      [
        { x: 0, y: 0, width: 100, height: 10 },
        { x: 0, y: 10, width: 100, height: 200 },
      ],
      { maxBytes: 60_000 }
    );
    expect(r.steps()).toEqual(["decode", "encode", "resize", "encode"]);
    expect(r.messages[1]).toMatchObject({
      format: "png",
      images: [{ height: 10 }, { height: 200 }],
    });
    expect(r.messages[2].premultiply).toBe(true);
    const scale = Math.sqrt(60_000 / 130_000) * 0.9;
    const [width, height] = [Math.round(100 * scale), Math.round(200 * scale)];
    expect(tiles).toMatchObject([
      { width: 100, height: 10 },
      { width, height },
    ]);
    expect(tiles[1].bytes).toHaveLength(size(width * height));
  });
});

describe("refusals before any helper starts", () => {
  const tile = [{ x: 0, y: 0, width: 1, height: 1 }];
  test.each([
    ["over 40 million pixels", png(8000, 6000), {}, /8000×6000.*40 million/],
    [
      "a GIF",
      gif(7, 5),
      {},
      "process_image can only measure GIFs. Convert it to PNG first, then resize or crop.",
    ],
  ])("%s, transformed or cut", async (_name, bytes, op, message) => {
    const r = setup();
    await expect(r.transform(op, bytes)).rejects.toThrow(message);
    await expect(r.cut(tile, {}, bytes)).rejects.toThrow(message);
    expect(r.helpers).toEqual([]);
  });

  test("an inline result over 8,000 px; not one resized under it, cropped, or saved", async () => {
    const r = setup();
    const wide = png(12_000, 100);
    await expect(r.transform({ inline: true }, wide)).rejects.toThrow(
      /inline images are limited to 8,000 px/
    );
    expect(r.helpers).toEqual([]);
    await r.transform({ inline: true, maxSidePx: 4000 }, wide);
    await r.transform({ inline: true, crop: { x: 0, y: 0, width: 50, height: 50 } }, wide);
    await r.transform({ maxSidePx: 9000 }, wide);
  });

  test("a result over the pixel limit is refused after decoding, before any resize", async () => {
    const r = setup({ width: 7000, height: 7000 });
    await expect(r.transform()).rejects.toThrow(/40 million pixels; ask for a smaller size/);
    expect(r.steps()).toEqual(["decode"]);
  });
});

describe("helpers never overlap", () => {
  // A helper frees its codec memory only when its process ends.
  test("simultaneous calls run in turn, each helper after the last one's exit", async () => {
    const r = setup({ exitMs: () => 5 });
    await Promise.all([50, 60, 70].map((width) => r.transform({ width })));
    expect(r.timeline.slice(0, 17)).toEqual(
      Array.from({ length: 9 }, (_, n) => [`spawn ${n}`, `exit ${n}`])
        .flat()
        .slice(0, 17)
    );
  });

  test.each(["hang", "error"] as const)(
    "after a helper's %s, its exit is waited for",
    async (act) => {
      const r = setup(
        { exitMs: () => 20, act: (n) => (n ? "answer" : act) },
        { timeoutMs: act === "hang" ? 100 : 5_000 }
      );
      await expect(r.transform()).rejects.toThrow(
        act === "hang" ? /took longer than/ : /could not start \(channel closed\)/
      );
      expect(r.helpers[0].killed).toBe(true);
      await r.transform();
      expect(r.timeline.slice(0, 3)).toEqual(["spawn 0", "exit 0", "spawn 1"]);
    }
  );

  test("one that outlives the grace refuses the next call, and is still waited for", async () => {
    const r = setup(
      { exitMs: (n) => (n ? 0 : 150), act: (n) => (n ? "answer" : "error") },
      { exitGraceMs: 30 }
    );
    await expect(r.transform()).rejects.toThrow(/channel closed/);
    await expect(r.transform()).rejects.toThrow(/previous image helper has not exited/);
    expect(r.timeline).toEqual(["spawn 0"]);
    await Bun.sleep(200);
    await r.transform();
    expect(r.timeline.slice(0, 3)).toEqual(["spawn 0", "exit 0", "spawn 1"]);
  });
});

describe("a helper that fails", () => {
  test("one that dies gives the memory hint, and the next call still works", async () => {
    const r = setup({ act: (n) => (n ? "answer" : "die") });
    await expect(r.transform()).rejects.toThrow(
      "The image helper stopped while working on this image (it may have run out of memory). Try a smaller size or a crop."
    );
    expect(await r.transform({ width: 50 })).toMatchObject({ width: 50 });
  });

  test("an exit seen before the answer is no failure", async () => {
    const r = setup({ act: () => "answer-late" });
    expect(await r.transform({ width: 50 })).toMatchObject({ width: 50 });
  });

  test("its own error is passed on", async () => {
    await expect(setup({ act: () => "report" }).transform()).rejects.toThrow("boom, convert it");
  });

  test("what a stopped helper says later reaches nobody", async () => {
    const r = setup({ act: (n) => (n ? "answer" : "hang") }, { timeoutMs: 100 });
    await expect(r.transform()).rejects.toThrow(/took longer than/);
    for (const reply of [{ result: { width: 1 } }, { error: "too late" }]) {
      r.helpers[0].emit("message", reply);
    }
    r.helpers[0].emit("disconnect");
    expect(await r.transform({ width: 50 })).toMatchObject({ width: 50 });
  });

  // Two 60 ms steps fit a fresh limit, but not what is left after waiting behind another call.
  test("the wait in line counts against a call's time limit", async () => {
    const r = setup({ delayMs: 60 }, { timeoutMs: 200 });
    const calls = await Promise.allSettled([r.transform(), r.transform()]);
    expect(calls.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  });

  test("a helper that can't be started, or sent to, fails at once", async () => {
    const spawns = {
      "no such file": () => {
        throw new Error("no such file");
      },
      "send failed": () =>
        Object.assign(new EventEmitter(), {
          send() {
            throw new Error("send failed");
          },
          kill() {},
        }) as HelperLike,
    };
    for (const [reason, spawn] of Object.entries(spawns)) {
      await expect(setup({}, { spawn }).transform()).rejects.toThrow(
        `The image helper could not start (${reason}). Restart the relay and try again.`
      );
    }
  });

  test("one that never started sends no exit, and isn't waited for", async () => {
    let first = true;
    const f = fakes();
    const spawn = () => {
      if (!first) return f.spawn();
      first = false;
      const helper = Object.assign(new EventEmitter(), {
        send: () => setTimeout(() => helper.emit("error", new Error("spawn EACCES"))),
        kill() {},
      });
      return helper as HelperLike;
    };
    const r = setup({}, { spawn, exitGraceMs: 1_000 });
    await expect(r.transform()).rejects.toThrow(/could not start \(spawn EACCES\)/);
    const started = Date.now();
    await r.transform();
    expect(Date.now() - started).toBeLessThan(900);
  });

  test("closing the relay stops it", async () => {
    const r = setup({ act: () => "hang" });
    const call = r.transform();
    await Bun.sleep(5);
    r.runner.close();
    await expect(call).rejects.toThrow(/relay is closing/);
    expect(r.helpers[0].killed).toBe(true);
  });
});

test("places are limited, and a place is given back once", () => {
  const { runner } = setup({}, { maxJobs: 2 });
  const place = runner.reserve();
  runner.reserve();
  expect(() => runner.reserve()).toThrow(/busy with 2 other images.*try again/i);
  place.release();
  place.release();
  runner.reserve();
  expect(() => runner.reserve()).toThrow(/busy/);
});

describe("real helpers", () => {
  const runner = new ImageRunner();
  const colour = (bytes: Uint8Array) => readColourChunks(bytes).map(({ type }) => type);
  const encoded = async ({ rgba, width, height }: Pixels) =>
    encodePixels(await loadCodecs("encode"), { rgba, width, height }, "png");
  /** A real PNG with one more chunk after its IHDR. */
  const tagged = async (image: Pixels, chunk: Uint8Array) => {
    const plain = await encoded(image);
    return Uint8Array.from([...plain.subarray(0, 33), ...chunk, ...plain.subarray(33)]);
  };
  const flat = { rgba: new Uint8Array(60 * 40 * 4).fill(200), width: 60, height: 40 };

  // Figma exports a Display P3 file's screenshot with its profile.
  test("a profile survives a crop, a resize, tiles and a shrunk tile, but not a JPEG", async () => {
    const source = await tagged(flat, iccpChunk("RGB"));
    const crop = { x: 10, y: 10, width: 40, height: 20 };
    const cut = await runner.run<TransformedImage>(source, { kind: "transform", crop, width: 20 });
    const decoded = await decodeImage(await loadCodecs("decode"), cut.bytes);
    expect(decoded).toMatchObject({ format: "png", width: 20, height: 10 });
    expect(colour(cut.bytes)).toEqual(["iCCP"]);

    const { tiles } = await runner.run<{ tiles: TransformedImage[] }>(source, {
      ...{ kind: "tiles", tiles: [crop], maxBytes: 100 },
    });
    expect(tiles[0].width).toBeLessThan(40);
    expect(colour(tiles[0].bytes)).toEqual(["iCCP"]);

    const op = { kind: "transform", format: "jpeg" } as const;
    expect(colour((await runner.run<TransformedImage>(source, op)).bytes)).toEqual([]);
  }, 60_000);

  // The encoder writes RGBA, where the PNG spec forbids a GRAY profile.
  test("a grey source's profile is dropped, its gamma kept", async () => {
    const rows = Array.from({ length: 10 }, (_, y) => [0, ...new Array(20).fill(y * 20)]).flat();
    const grey = pngOf(
      ihdr(20, 10, 0),
      iccpChunk("GRAY"),
      pngChunk("gAMA", [0, 0, 0xb1, 0x8f]),
      pngChunk("IDAT", deflateSync(Uint8Array.from(rows))),
      pngChunk("IEND")
    );
    expect(colour(grey)).toEqual(["iCCP", "gAMA"]);
    const out = await runner.run<TransformedImage>(grey, { kind: "transform", width: 10 });
    expect(out.bytes[25]).toBe(6);
    expect(colour(out.bytes)).toEqual(["gAMA"]);
  }, 60_000);
});

describe("a helper's console.log", () => {
  const dir = tempDir();
  // The relay's own stdout is the MCP channel.
  test("goes to stderr, never to the relay's stdout", async () => {
    await writeFile(
      dir.file("helper.mjs"),
      `console.log("LEAK"); process.send({ result: 1 }, () => process.exit(0));`
    );
    await writeFile(
      dir.file("parent.mjs"),
      `import { forkHelper } from ${JSON.stringify(new URL("./image-runner.ts", import.meta.url).href)};
       const helper = forkHelper(${JSON.stringify(dir.file("helper.mjs"))});
       helper.on("message", () => {});
       helper.on("exit", () => process.exit(0));`
    );
    const child = Bun.spawn([process.execPath, dir.file("parent.mjs")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all(
      [child.stdout, child.stderr].map((stream) => new Response(stream).text())
    );
    expect(out).not.toContain("LEAK");
    expect(err).toContain("LEAK");
  }, 30_000);
});
