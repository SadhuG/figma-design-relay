import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { decodeImage, encodePixels } from "./image-codecs.js";
import { HELPER_FORK_OPTIONS, ImageRunner, type HelperLike } from "./image-runner.js";
import { crc32, readColourChunks } from "./png-colour.js";

type Msg = {
  step: "decode" | "resize" | "encode";
  rgba?: Uint8Array;
  width?: number;
  height?: number;
  targetWidth?: number;
  targetHeight?: number;
  premultiply?: boolean;
  images?: Array<{ rgba: Uint8Array; width: number; height: number }>;
  format?: string;
};

interface Fake extends HelperLike {
  killed: boolean;
}

interface FakeOptions {
  width?: number;
  height?: number;
  hasAlpha?: boolean;
  format?: string;
  delayMs?: number;
  /** The order a finished helper's events arrive in. */
  order?: "message-exit-disconnect" | "exit-message-disconnect";
  /** Bytes an encode step returns for an image; default one byte per pixel. */
  encodedSize?: (width: number, height: number) => number;
  /** Decides what the nth helper (0-based) does with its message. */
  behave?: (n: number, msg: Msg) => "answer" | "die" | "hang";
  /** How long a helper takes to exit after it answers or is killed. */
  exitDelayMs?: number;
}

function fakes(options: FakeOptions = {}) {
  const messages: Msg[] = [];
  const helpers: Fake[] = [];
  /** Spawns and exits in the order they happened, as "spawn 0", "exit 0", ... */
  const timeline: string[] = [];
  let live = 0;
  let maxLive = 0;
  const spawn = (): HelperLike => {
    const n = helpers.length;
    timeline.push(`spawn ${n}`);
    const emitter = new EventEmitter();
    const emit = emitter.emit.bind(emitter);
    let exited = false;
    // An exit is recorded once, and arrives after `exitDelayMs` when that is set.
    emitter.emit = ((event: string, ...args: unknown[]) => {
      if (event !== "exit") return emit(event, ...args);
      if (exited) return false;
      exited = true;
      const go = () => {
        timeline.push(`exit ${n}`);
        emit("exit", ...args);
      };
      if (options.exitDelayMs) setTimeout(go, options.exitDelayMs);
      else go();
      return true;
    }) as typeof emitter.emit;
    const helper = Object.assign(emitter, {
      killed: false,
      send(msg: unknown) {
        const m = msg as Msg;
        messages.push(m);
        live++;
        maxLive = Math.max(maxLive, live);
        setTimeout(() => {
          const mode = options.behave?.(n, m) ?? "answer";
          if (helper.killed || mode === "hang") return;
          live--;
          if (mode === "die") {
            emitter.emit("exit", 1);
            emitter.emit("disconnect");
            return;
          }
          const order = options.order ?? "message-exit-disconnect";
          const events: Record<string, () => void> = {
            message: () => emitter.emit("message", { result: answer(m) }),
            exit: () => emitter.emit("exit", 0),
            disconnect: () => emitter.emit("disconnect"),
          };
          for (const name of order.split("-")) events[name]();
        }, options.delayMs ?? 0);
        return true;
      },
      kill() {
        helper.killed = true;
        setTimeout(() => {
          emitter.emit("exit", null);
          emitter.emit("disconnect");
        }, 0);
        return true;
      },
    }) as unknown as Fake;
    helpers.push(helper);
    return helper;
  };
  const answer = (m: Msg) => {
    if (m.step === "decode") {
      const width = options.width ?? 100;
      const height = options.height ?? 100;
      return {
        width,
        height,
        format: options.format ?? "png",
        rgba: new Uint8Array(width * height * 4),
        hasAlpha: options.hasAlpha ?? false,
      };
    }
    if (m.step === "resize") return new Uint8Array(m.targetWidth! * m.targetHeight! * 4);
    // One byte per pixel, so a tile's size follows its area.
    const size = options.encodedSize ?? ((w: number, h: number) => w * h);
    return m.images!.map((image) => new Uint8Array(size(image.width, image.height)));
  };
  return { spawn, messages, helpers, timeline, maxLive: () => maxLive };
}

function pngHeader(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}

const steps = (messages: Msg[]) => messages.map((m) => m.step);

/** One PNG chunk: length, type, data, CRC over type and data. */
function pngChunk(type: string, data: Uint8Array | number[]): Uint8Array {
  const body = Uint8Array.from([...new TextEncoder().encode(type), ...data]);
  const out = new Uint8Array(body.length + 8);
  new DataView(out.buffer).setUint32(0, body.length - 4);
  out.set(body, 4);
  new DataView(out.buffer).setUint32(out.length - 4, crc32(body));
  return out;
}

/** An iCCP chunk holding a minimal ICC profile (header only, no tags) of the given space. */
function iccpChunk(name: string, space: "RGB " | "GRAY"): Uint8Array {
  const icc = new Uint8Array(132);
  new DataView(icc.buffer).setUint32(0, icc.length);
  new DataView(icc.buffer).setUint32(8, 0x04300000);
  icc.set(new TextEncoder().encode("mntr"), 12);
  icc.set(new TextEncoder().encode(space), 16);
  icc.set(new TextEncoder().encode("XYZ "), 20);
  icc.set(new TextEncoder().encode("acsp"), 36);
  // Name, separator, compression method 0, then the deflated profile (the decoder inflates it).
  return pngChunk("iCCP", [...new TextEncoder().encode(name), 0, 0, ...deflateSync(icc)]);
}

describe("ImageRunner with fake helpers", () => {
  test("info reads the header and starts no helper", async () => {
    const f = fakes();
    const runner = new ImageRunner({ spawn: f.spawn });
    expect(await runner.run(pngHeader(640, 480), { kind: "info" })).toEqual({
      width: 640,
      height: 480,
      format: "png",
    });
    const gif = Uint8Array.from([...new TextEncoder().encode("GIF89a"), 7, 0, 5, 0, 0, 0]);
    expect(await runner.run(gif, { kind: "info" })).toEqual({
      width: 7,
      height: 5,
      format: "gif",
    });
    expect(f.helpers.length).toBe(0);
  });

  // The runner is every caller's way to decode, so it checks the header first itself.
  test("a source over 40 million pixels is refused from its header, with no helper started", async () => {
    const f = fakes();
    const runner = new ImageRunner({ spawn: f.spawn });
    const big = pngHeader(8000, 6000);
    await expect(
      runner.run(big, { kind: "transform", maxSidePx: 2000, format: "png" })
    ).rejects.toThrow(/8000×6000.*40 million/);
    await expect(
      runner.run(big, { kind: "tiles", tiles: [{ x: 0, y: 0, width: 8000, height: 3000 }] })
    ).rejects.toThrow(/40 million/);
    expect(f.helpers.length).toBe(0);
  });

  test("info on bytes that are not an image says what to do", async () => {
    const runner = new ImageRunner({ spawn: fakes().spawn });
    await expect(runner.run(new Uint8Array(4), { kind: "info" })).rejects.toThrow(/PNG, JPEG/);
  });

  test("transform runs decode, resize and encode in three fresh helpers", async () => {
    const f = fakes({ width: 1000, height: 500 });
    const runner = new ImageRunner({ spawn: f.spawn });
    const out = await runner.run<{
      bytes: Uint8Array;
      width: number;
      height: number;
      format: string;
      sourceWidth: number;
      sourceHeight: number;
    }>(new Uint8Array(8), { kind: "transform", width: 400 });
    expect(steps(f.messages)).toEqual(["decode", "resize", "encode"]);
    expect(new Set(f.helpers).size).toBe(3);
    expect(out).toMatchObject({
      width: 400,
      height: 200,
      format: "png",
      sourceWidth: 1000,
      sourceHeight: 500,
    });
    expect(out.bytes.length).toBe(400 * 200);
  });

  test("crop then resize works in source pixels", async () => {
    const f = fakes({ width: 1000, height: 800 });
    const runner = new ImageRunner({ spawn: f.spawn });
    await runner.run(new Uint8Array(8), {
      kind: "transform",
      crop: { x: 100, y: 100, width: 400, height: 200 },
      width: 200,
    });
    const resize = f.messages.find((m) => m.step === "resize")!;
    expect([resize.width, resize.height, resize.targetWidth, resize.targetHeight]).toEqual([
      400, 200, 200, 100,
    ]);
    expect(resize.rgba!.length).toBe(400 * 200 * 4);
  });

  test("resize is skipped when the size is unchanged", async () => {
    const f = fakes({ width: 100, height: 100 });
    const runner = new ImageRunner({ spawn: f.spawn });
    const out = await runner.run<{ format: string }>(new Uint8Array(8), {
      kind: "transform",
      maxSidePx: 500,
      format: "webp",
      quality: 0.7,
    });
    expect(steps(f.messages)).toEqual(["decode", "encode"]);
    expect(f.messages[1]).toMatchObject({ format: "webp", quality: 0.7 });
    expect(out.format).toBe("webp");
  });

  test("the output format defaults to the source's", async () => {
    const f = fakes({ format: "jpeg" });
    const runner = new ImageRunner({ spawn: f.spawn });
    await runner.run(new Uint8Array(8), { kind: "transform", width: 50 });
    expect(f.messages[2].format).toBe("jpeg");
  });

  test("premultiply follows hasAlpha", async () => {
    for (const hasAlpha of [true, false]) {
      const f = fakes({ hasAlpha });
      const runner = new ImageRunner({ spawn: f.spawn });
      await runner.run(new Uint8Array(8), { kind: "transform", width: 50 });
      expect(f.messages.find((m) => m.step === "resize")!.premultiply).toBe(hasAlpha);
    }
  });

  test("a result over the pixel limit is refused before any resize", async () => {
    const f = fakes({ width: 7000, height: 7000 });
    const runner = new ImageRunner({ spawn: f.spawn });
    await expect(runner.run(new Uint8Array(8), { kind: "transform" })).rejects.toThrow(
      /40 million pixels; ask for a smaller size/
    );
    expect(steps(f.messages)).toEqual(["decode"]);
  });

  test("one call at a time", async () => {
    const f = fakes({ delayMs: 5 });
    const runner = new ImageRunner({ spawn: f.spawn });
    await Promise.all([
      runner.run(new Uint8Array(8), { kind: "transform", width: 50 }),
      runner.run(new Uint8Array(8), { kind: "transform", width: 60 }),
      runner.run(new Uint8Array(8), { kind: "transform", width: 70 }),
    ]);
    expect(f.maxLive()).toBe(1);
    expect(f.helpers.length).toBe(9);
  });

  test("a helper exit rejects with the memory hint, and the next call still works", async () => {
    const f = fakes({ behave: (n) => (n === 0 ? "die" : "answer") });
    const runner = new ImageRunner({ spawn: f.spawn });
    await expect(runner.run(new Uint8Array(8), { kind: "transform", width: 50 })).rejects.toThrow(
      "The image helper stopped while working on this image (it may have run out of memory). Try a smaller size or a crop."
    );
    const out = await runner.run<{ width: number }>(new Uint8Array(8), {
      kind: "transform",
      width: 50,
    });
    expect(out.width).toBe(50);
  });

  test("a message, then exit, then disconnect settles successfully", async () => {
    const f = fakes({ order: "message-exit-disconnect" });
    const runner = new ImageRunner({ spawn: f.spawn });
    const out = await runner.run<{ width: number }>(new Uint8Array(8), {
      kind: "transform",
      width: 50,
    });
    expect(out.width).toBe(50);
  });

  test("exit, then a message, then disconnect also settles successfully", async () => {
    const f = fakes({ order: "exit-message-disconnect" });
    const runner = new ImageRunner({ spawn: f.spawn });
    const out = await runner.run<{ width: number }>(new Uint8Array(8), {
      kind: "transform",
      width: 50,
    });
    expect(out.width).toBe(50);
  });

  test("a stray exit event before the answer does not reject the step", async () => {
    const f = fakes({ delayMs: 20 });
    let first = true;
    const runner = new ImageRunner({
      spawn: () => {
        const helper = f.spawn() as unknown as EventEmitter;
        if (first) {
          first = false;
          // The exit fires at once; only the message (20 ms later) and the channel closing end it.
          setTimeout(() => helper.emit("exit", 0), 0);
        }
        return helper as unknown as HelperLike;
      },
    });
    const out = await runner.run<{ width: number }>(new Uint8Array(8), {
      kind: "transform",
      width: 50,
    });
    expect(out.width).toBe(50);
  });

  test("an error the helper reports passes through", async () => {
    const f = fakes();
    const runner = new ImageRunner({
      spawn: () => {
        const h = f.spawn();
        const send = h.send.bind(h);
        h.send = (msg) => {
          setTimeout(
            () => (h as unknown as EventEmitter).emit("message", { error: "boom, convert it" }),
            0
          );
          return send(msg) && true;
        };
        return h;
      },
    });
    await expect(runner.run(new Uint8Array(8), { kind: "transform" })).rejects.toThrow(
      "boom, convert it"
    );
  });

  test("a timeout kills the running helper", async () => {
    const f = fakes({ behave: () => "hang" });
    const runner = new ImageRunner({ spawn: f.spawn, timeoutMs: 40 });
    await expect(runner.run(new Uint8Array(8), { kind: "transform", width: 50 })).rejects.toThrow(
      /took longer than/
    );
    expect(f.helpers[0].killed).toBe(true);
  });

  test("a call after a timeout works, with a fresh helper", async () => {
    const f = fakes({ behave: (n) => (n === 0 ? "hang" : "answer") });
    const runner = new ImageRunner({ spawn: f.spawn, timeoutMs: 40 });
    await expect(runner.run(new Uint8Array(8), { kind: "transform", width: 50 })).rejects.toThrow(
      /took longer than/
    );
    expect(f.helpers[0].killed).toBe(true);
    const out = await runner.run<{ width: number }>(new Uint8Array(8), {
      kind: "transform",
      width: 50,
    });
    expect(out.width).toBe(50);
    expect(f.helpers.length).toBe(4); // one hung decode, then decode, resize, encode
    expect(f.helpers[1]).not.toBe(f.helpers[0]);
    expect(f.helpers[1].killed).toBe(false);
  });

  test("a late message after a timeout is ignored and does not throw", async () => {
    const f = fakes({ behave: (n) => (n === 0 ? "hang" : "answer") });
    const runner = new ImageRunner({ spawn: f.spawn, timeoutMs: 200 });
    const error = await runner
      .run(new Uint8Array(8), { kind: "transform", width: 50 })
      .catch((e: Error) => e);
    expect((error as Error).message).toMatch(/took longer than/);
    const stale = f.helpers[0] as unknown as EventEmitter;
    expect(() => {
      stale.emit("message", { result: { width: 1 } });
      stale.emit("message", { error: "too late" });
      stale.emit("disconnect");
    }).not.toThrow();
    // The stale events must not leak into the next call, which gets its own helpers.
    const out = await runner.run<{ width: number }>(new Uint8Array(8), {
      kind: "transform",
      width: 50,
    });
    expect(out.width).toBe(50);
    expect(f.helpers.slice(1).every((h) => h !== f.helpers[0])).toBe(true);
  });

  // A job here is two 40 ms steps (decode, encode): 80 ms fits a fresh 120 ms limit, but not the
  // 40 ms left after waiting 80 ms behind the first.
  test("a call waiting in line counts its wait against its own time limit", async () => {
    const f = fakes({ delayMs: 40 });
    const runner = new ImageRunner({ spawn: f.spawn, timeoutMs: 120 });
    const alone = await runner.run<{ width: number }>(new Uint8Array(8), { kind: "transform" });
    expect(alone.width).toBe(100);
    expect(steps(f.messages)).toEqual(["decode", "encode"]);

    const first = runner.run(new Uint8Array(8), { kind: "transform" });
    const second = runner.run(new Uint8Array(8), { kind: "transform" });
    await expect(first).resolves.toMatchObject({ width: 100 });
    await expect(second).rejects.toThrow(/took longer than/);
  });

  // A helper frees its codec memory only when its process ends, so two must never overlap.
  test("the next helper starts only after the previous one has exited", async () => {
    const f = fakes({ exitDelayMs: 30 });
    const runner = new ImageRunner({ spawn: f.spawn });
    await runner.run(new Uint8Array(8), { kind: "transform", width: 50 });
    await runner.run(new Uint8Array(8), { kind: "transform", width: 50 });
    expect(f.timeline.slice(0, 6)).toEqual([
      "spawn 0",
      "exit 0",
      "spawn 1",
      "exit 1",
      "spawn 2",
      "exit 2",
    ]);
    expect(f.timeline).toContain("spawn 5");
    for (let n = 1; n <= 5; n++) {
      expect(f.timeline.indexOf(`spawn ${n}`)).toBeGreaterThan(f.timeline.indexOf(`exit ${n - 1}`));
    }
  });

  test("after a timeout, the next helper waits for the killed one to exit", async () => {
    const f = fakes({ exitDelayMs: 15, behave: (n) => (n === 0 ? "hang" : "answer") });
    const runner = new ImageRunner({ spawn: f.spawn, timeoutMs: 80 });
    await expect(runner.run(new Uint8Array(8), { kind: "transform" })).rejects.toThrow(
      /took longer than/
    );
    await runner.run(new Uint8Array(8), { kind: "transform" });
    expect(f.timeline).toContain("exit 0");
    expect(f.timeline.indexOf("spawn 1")).toBeGreaterThan(f.timeline.indexOf("exit 0"));
  });

  test("reserve hands out a limited number of places, then refuses with a busy error", () => {
    const runner = new ImageRunner({ spawn: fakes().spawn, maxJobs: 2 });
    const a = runner.reserve();
    runner.reserve();
    expect(() => runner.reserve()).toThrow(/busy with 2 other images.*try again/i);
    a.release();
    a.release(); // a second release frees nothing more
    const c = runner.reserve();
    expect(() => runner.reserve()).toThrow(/busy/);
    c.release();
  });

  test("close kills the running helper", async () => {
    const f = fakes({ behave: () => "hang" });
    const runner = new ImageRunner({ spawn: f.spawn });
    const call = runner.run(new Uint8Array(8), { kind: "transform", width: 50 });
    call.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    runner.close();
    expect(f.helpers[0].killed).toBe(true);
    await expect(call).rejects.toThrow(/relay is closing/);
  });

  test("a 100×700 PNG cut into three bands gives three tiles of the right heights", async () => {
    const f = fakes({ width: 100, height: 700 });
    const runner = new ImageRunner({ spawn: f.spawn });
    const out = await runner.run<{
      tiles: Array<{ bytes: Uint8Array; width: number; height: number }>;
    }>(new Uint8Array(8), {
      kind: "tiles",
      tiles: [
        { x: 0, y: 0, width: 100, height: 250 },
        { x: 0, y: 250, width: 100, height: 250 },
        { x: 0, y: 500, width: 100, height: 200 },
      ],
    });
    expect(steps(f.messages)).toEqual(["decode", "encode"]);
    expect(f.messages[1].format).toBe("png");
    expect(out.tiles.map((t) => [t.width, t.height])).toEqual([
      [100, 250],
      [100, 250],
      [100, 200],
    ]);
  });

  test("an oversized tile is shrunk once, and kept even when it is still over the limit", async () => {
    // A fixed 50,000-byte overhead per file, like real PNG headers and tables: a smaller image
    // then cannot shrink below it, so the shrunk tile is still over maxBytes.
    const f = fakes({ width: 100, height: 700, encodedSize: (w, h) => w * h * 4 + 50_000 });
    const runner = new ImageRunner({ spawn: f.spawn });
    const out = await runner.run<{
      tiles: Array<{ bytes: Uint8Array; width: number; height: number }>;
    }>(new Uint8Array(8), {
      kind: "tiles",
      maxBytes: 60_000,
      tiles: [
        { x: 0, y: 0, width: 100, height: 10 },
        { x: 0, y: 10, width: 100, height: 200 },
      ],
    });
    // Tile 0 is 54,000 bytes and fits. Tile 1 is 130,000 and is shrunk once to 79,768, still over.
    expect(steps(f.messages)).toEqual(["decode", "encode", "resize", "encode"]);
    const scale = Math.sqrt(60_000 / 130_000) * 0.9;
    const width = Math.round(100 * scale);
    const height = Math.round(200 * scale);
    expect(out.tiles[0]).toMatchObject({ width: 100, height: 10 });
    expect(out.tiles[1]).toMatchObject({ width, height });
    expect(out.tiles[1].bytes.length).toBe(width * height * 4 + 50_000);
    expect(out.tiles[1].bytes.length).toBeGreaterThan(60_000);
  });

  test("a shrunk tile's resize premultiplies only when the image has alpha", async () => {
    for (const hasAlpha of [true, false]) {
      const f = fakes({ width: 100, height: 100, hasAlpha });
      const runner = new ImageRunner({ spawn: f.spawn });
      await runner.run(new Uint8Array(8), {
        kind: "tiles",
        maxBytes: 100,
        tiles: [{ x: 0, y: 0, width: 100, height: 100 }],
      });
      expect(f.messages.find((m) => m.step === "resize")!.premultiply).toBe(hasAlpha);
    }
  });
});

describe("ImageRunner guards and failures", () => {
  test("helpers are forked without a console window on Windows", () => {
    expect(HELPER_FORK_OPTIONS.windowsHide).toBe(true);
    expect(HELPER_FORK_OPTIONS.serialization).toBe("advanced");
  });

  test("info answers at once while a transform is still running", async () => {
    const f = fakes({ behave: () => "hang" });
    const runner = new ImageRunner({ spawn: f.spawn, timeoutMs: 5_000 });
    const busy = runner.run(new Uint8Array(8), { kind: "transform", width: 50 });
    busy.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    const started = Date.now();
    expect(await runner.run(pngHeader(64, 32), { kind: "info" })).toEqual({
      width: 64,
      height: 32,
      format: "png",
    });
    // Not behind the 5 s transform; the bound allows for a loaded machine.
    expect(Date.now() - started).toBeLessThan(2000);
    runner.close();
  });

  test("a GIF with any transform is refused before a helper starts", async () => {
    const f = fakes();
    const runner = new ImageRunner({ spawn: f.spawn });
    const gif = Uint8Array.from([...new TextEncoder().encode("GIF89a"), 7, 0, 5, 0, 0, 0]);
    await expect(runner.run(gif, { kind: "transform", width: 3 })).rejects.toThrow(
      "process_image can only measure GIFs. Convert it to PNG first, then resize or crop."
    );
    await expect(
      runner.run(gif, { kind: "tiles", tiles: [{ x: 0, y: 0, width: 1, height: 1 }] })
    ).rejects.toThrow(/only measure GIFs/);
    expect(f.helpers.length).toBe(0);
  });

  test("an inline result over 8,000 px is refused before a helper starts", async () => {
    const f = fakes();
    const runner = new ImageRunner({ spawn: f.spawn });
    await expect(
      runner.run(pngHeader(12_000, 100), { kind: "transform", inline: true })
    ).rejects.toThrow(/inline images are limited to 8,000 px/);
    // Resizing under the cap, or saving to a file, is not refused.
    await runner.run(pngHeader(12_000, 100), { kind: "transform", inline: true, maxSidePx: 4000 });
    await runner.run(pngHeader(12_000, 100), { kind: "transform", maxSidePx: 9000 });
    expect(f.helpers.length).toBeGreaterThan(0);
    const refusedOnly = fakes();
    const second = new ImageRunner({ spawn: refusedOnly.spawn });
    await second
      .run(pngHeader(12_000, 100), { kind: "transform", inline: true })
      .catch(() => undefined);
    expect(refusedOnly.helpers.length).toBe(0);
  });

  test("a send that throws rejects at once and leaves no timer", async () => {
    const emitter = new EventEmitter();
    let killed = false;
    const helper = Object.assign(emitter, {
      send() {
        throw new Error("channel closed");
      },
      kill() {
        killed = true;
      },
    }) as unknown as HelperLike;
    const runner = new ImageRunner({ spawn: () => helper, timeoutMs: 60_000 });
    const started = Date.now();
    await expect(runner.run(new Uint8Array(8), { kind: "transform", width: 50 })).rejects.toThrow(
      /could not start \(channel closed\)/
    );
    // Not after the 60 s time limit; the bound allows for a loaded machine.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(killed).toBe(true);
  });

  test("a spawn that throws rejects with the start error", async () => {
    const runner = new ImageRunner({
      spawn: () => {
        throw new Error("no such file");
      },
    });
    await expect(runner.run(new Uint8Array(8), { kind: "transform", width: 50 })).rejects.toThrow(
      /could not start \(no such file\).*Restart the relay/
    );
  });

  // An error from a helper that did start (an IPC error) is not its exit: the next helper must
  // wait for the real one, or two would hold their memory at once.
  test("after a started helper's error, the next helper waits for its exit", async () => {
    const timeline: string[] = [];
    let n = 0;
    const spawn = (): HelperLike => {
      const id = n++;
      timeline.push(`spawn ${id}`);
      const emitter = new EventEmitter();
      let exited = false;
      const exit = () => {
        if (exited) return;
        exited = true;
        timeline.push(`exit ${id}`);
        emitter.emit("exit", 0);
        emitter.emit("disconnect");
      };
      return Object.assign(emitter, {
        pid: 1000 + id,
        send(msg: { step: string }) {
          setTimeout(() => {
            if (id === 0) {
              emitter.emit("error", new Error("channel closed"));
              return;
            }
            const result =
              msg.step === "decode"
                ? { width: 4, height: 4, format: "png", rgba: new Uint8Array(64), hasAlpha: false }
                : [new Uint8Array(4)];
            emitter.emit("message", { result });
            exit();
          }, 0);
          return true;
        },
        // Termination is asynchronous: the process ends 30 ms after it is killed.
        kill() {
          setTimeout(exit, 30);
          return true;
        },
      }) as unknown as HelperLike;
    };
    const runner = new ImageRunner({ spawn });
    await expect(runner.run(new Uint8Array(8), { kind: "transform" })).rejects.toThrow(
      /channel closed/
    );
    await runner.run(new Uint8Array(8), { kind: "transform" });
    expect(timeline.slice(0, 3)).toEqual(["spawn 0", "exit 0", "spawn 1"]);
  });

  // A helper that outlives the grace must still never overlap the next one: the waiting call is
  // refused, and the barrier stays until the old process really exits.
  test("a helper that exits after the grace refuses the waiting call and is still waited for", async () => {
    const timeline: string[] = [];
    let n = 0;
    const spawn = (): HelperLike => {
      const id = n++;
      timeline.push(`spawn ${id}`);
      const emitter = new EventEmitter();
      let exited = false;
      const exit = () => {
        if (exited) return;
        exited = true;
        timeline.push(`exit ${id}`);
        emitter.emit("exit", 0);
        emitter.emit("disconnect");
      };
      return Object.assign(emitter, {
        pid: 2000 + id,
        send(msg: { step: string }) {
          setTimeout(() => {
            if (id === 0) {
              emitter.emit("error", new Error("channel closed"));
              return;
            }
            const result =
              msg.step === "decode"
                ? { width: 4, height: 4, format: "png", rgba: new Uint8Array(64), hasAlpha: false }
                : [new Uint8Array(4)];
            emitter.emit("message", { result });
            exit();
          }, 0);
          return true;
        },
        // The first helper takes 200 ms to end once killed, past the 50 ms grace.
        kill() {
          setTimeout(exit, id === 0 ? 200 : 0);
          return true;
        },
      }) as unknown as HelperLike;
    };
    const runner = new ImageRunner({ spawn, exitGraceMs: 50, timeoutMs: 5_000 });
    await expect(runner.run(new Uint8Array(8), { kind: "transform" })).rejects.toThrow(
      /channel closed/
    );
    await expect(runner.run(new Uint8Array(8), { kind: "transform" })).rejects.toThrow(
      /previous image helper has not exited/
    );
    expect(timeline).toEqual(["spawn 0"]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await runner.run(new Uint8Array(8), { kind: "transform" });
    expect(timeline.slice(0, 3)).toEqual(["spawn 0", "exit 0", "spawn 1"]);
  });

  test("an error event rejects with the start error", async () => {
    const emitter = new EventEmitter();
    const helper = Object.assign(emitter, {
      send() {
        setTimeout(() => emitter.emit("error", new Error("spawn EACCES")), 0);
        return true;
      },
      kill() {},
    }) as unknown as HelperLike;
    const runner = new ImageRunner({ spawn: () => helper });
    await expect(runner.run(new Uint8Array(8), { kind: "transform", width: 50 })).rejects.toThrow(
      /could not start \(spawn EACCES\)/
    );
  });
});

describe("ImageRunner with real helpers", () => {
  test("the real helpers resize a PNG", async () => {
    const rgba = new Uint8Array(60 * 40 * 4).fill(200);
    const png = await encodePixels(rgba, 60, 40, "png");
    const runner = new ImageRunner();
    try {
      const out = await runner.run<{ bytes: Uint8Array; width: number; height: number }>(png, {
        kind: "transform",
        maxSidePx: 30,
        format: "webp",
      });
      expect([out.width, out.height]).toEqual([30, 20]);
      const back = await decodeImage(out.bytes);
      expect([back.format, back.width, back.height]).toEqual(["webp", 30, 20]);
    } finally {
      runner.close();
    }
  }, 30_000);

  // Figma exports a Display P3 file's screenshot with its profile; re-encoding must not drop it.
  test("an ICC profile survives screenshot tiles and process_image crop and resize", async () => {
    const plain = await encodePixels(new Uint8Array(60 * 40 * 4).fill(200), 60, 40, "png");
    const iccp = iccpChunk("Display P3", "RGB ");
    const ihdrEnd = 8 + 25;
    const tagged = Uint8Array.from([
      ...plain.subarray(0, ihdrEnd),
      ...iccp,
      ...plain.subarray(ihdrEnd),
    ]);
    const has = (bytes: Uint8Array) => readColourChunks(bytes).map((c) => [...c]);

    const runner = new ImageRunner();
    try {
      const { tiles } = await runner.run<{ tiles: Array<{ bytes: Uint8Array }> }>(tagged, {
        kind: "tiles",
        tiles: [
          { x: 0, y: 0, width: 30, height: 40 },
          { x: 30, y: 0, width: 30, height: 40 },
        ],
      });
      for (const tile of tiles) expect(has(tile.bytes)).toEqual([[...iccp]]);

      const cut = await runner.run<{ bytes: Uint8Array; width: number }>(tagged, {
        kind: "transform",
        crop: { x: 10, y: 10, width: 40, height: 20 },
        width: 20,
      });
      expect(cut.width).toBe(20);
      expect(has(cut.bytes)).toEqual([[...iccp]]);
      expect((await decodeImage(cut.bytes)).width).toBe(20);
    } finally {
      runner.close();
    }
  }, 60_000);

  test("a tile shrunk to fit the byte limit keeps the profile too", async () => {
    const noisy = new Uint8Array(80 * 80 * 4).map((_, i) => (i * 2654435761) >>> 24);
    const plain = await encodePixels(noisy, 80, 80, "png");
    const srgb = Uint8Array.from([0, 0, 0, 1, ...new TextEncoder().encode("sRGB"), 0, 0, 0, 0, 0]);
    new DataView(srgb.buffer).setUint32(srgb.length - 4, crc32(srgb.subarray(4, 9)));
    const tagged = Uint8Array.from([...plain.subarray(0, 33), ...srgb, ...plain.subarray(33)]);
    const runner = new ImageRunner();
    try {
      const { tiles } = await runner.run<{ tiles: Array<{ bytes: Uint8Array; width: number }> }>(
        tagged,
        { kind: "tiles", tiles: [{ x: 0, y: 0, width: 80, height: 80 }], maxBytes: 4000 }
      );
      expect(tiles[0].width).toBeLessThan(80);
      expect(readColourChunks(tiles[0].bytes).map((c) => [...c])).toEqual([[...srgb]]);
    } finally {
      runner.close();
    }
  }, 60_000);

  // A grey PNG with a GRAY profile (Windows' ewgray22.icm, say): the encoder writes RGBA, where
  // the PNG spec forbids a GRAY profile, so the output carries none.
  test("a greyscale source's GRAY profile is dropped from the RGBA output", async () => {
    const width = 20;
    const height = 10;
    const rows: number[] = [];
    for (let y = 0; y < height; y++) rows.push(0, ...new Array(width).fill(y * 20));
    const ihdr = new Uint8Array(13);
    new DataView(ihdr.buffer).setUint32(0, width);
    new DataView(ihdr.buffer).setUint32(4, height);
    ihdr.set([8, 0, 0, 0, 0], 8); // 8-bit greyscale
    const gama = pngChunk("gAMA", [0, 0, 0xb1, 0x8f]);
    const grey = Uint8Array.from([
      ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      ...pngChunk("IHDR", ihdr),
      ...iccpChunk("Gray Gamma 2.2", "GRAY"),
      ...gama,
      ...pngChunk("IDAT", deflateSync(Uint8Array.from(rows))),
      ...pngChunk("IEND", []),
    ]);
    const kept = (bytes: Uint8Array) =>
      readColourChunks(bytes).map((c) => String.fromCharCode(...c.subarray(4, 8)));
    expect(kept(grey)).toEqual(["iCCP", "gAMA"]);

    const runner = new ImageRunner();
    try {
      const out = await runner.run<{ bytes: Uint8Array; width: number }>(grey, {
        kind: "transform",
        width: 10,
      });
      expect(out.bytes[25]).toBe(6); // the encoder's output is RGBA
      expect(kept(out.bytes)).toEqual(["gAMA"]);
      expect((await decodeImage(out.bytes)).width).toBe(10);

      const { tiles } = await runner.run<{ tiles: Array<{ bytes: Uint8Array }> }>(grey, {
        kind: "tiles",
        tiles: [{ x: 0, y: 0, width: 10, height: 10 }],
      });
      expect(kept(tiles[0].bytes)).toEqual(["gAMA"]);
    } finally {
      runner.close();
    }
  }, 60_000);

  test("a JPEG output carries no PNG colour chunk", async () => {
    const plain = await encodePixels(new Uint8Array(20 * 20 * 4).fill(90), 20, 20, "png");
    const runner = new ImageRunner();
    try {
      const out = await runner.run<{ bytes: Uint8Array }>(plain, {
        kind: "transform",
        format: "jpeg",
      });
      expect(readColourChunks(out.bytes)).toEqual([]);
    } finally {
      runner.close();
    }
  }, 30_000);
});

describe("helper stdout", () => {
  test("a helper's console.log never reaches the parent's stdout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-stdout-"));
    try {
      const helper = join(dir, "helper.mjs");
      const parent = join(dir, "parent.mjs");
      const runnerUrl = new URL("./image-runner.ts", import.meta.url).href;
      await writeFile(
        helper,
        [
          'console.log("LEAK-TO-STDOUT");',
          "process.send({ result: 1 }, () => process.exit(0));",
        ].join(String.fromCharCode(10))
      );
      await writeFile(
        parent,
        [
          `import { forkHelper } from ${JSON.stringify(runnerUrl)};`,
          `const h = forkHelper(${JSON.stringify(helper)});`,
          'h.on("message", () => {});',
          'h.on("exit", () => process.exit(0));',
        ].join(String.fromCharCode(10))
      );
      const child = Bun.spawn([process.execPath, parent], { stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      await child.exited;
      expect(out).not.toContain("LEAK-TO-STDOUT");
      expect(err).toContain("LEAK-TO-STDOUT");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
