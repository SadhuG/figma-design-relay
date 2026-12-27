import { beforeAll, describe, expect, test } from "bun:test";
import {
  decodeImage,
  encodePixels,
  loadCodecs,
  reasonText,
  resizePixels,
  type Codecs,
} from "./image-codecs.js";
import type { Pixels } from "./image-math.js";
import { ascii, exifBlock, gif } from "./testing/images.js";

let codecs: Codecs;
beforeAll(async () => {
  codecs = await loadCodecs("decode");
});

/** The left half red and the right half blue. */
function image(width: number, height: number, alpha = 255): Pixels {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba.set(i % width < width / 2 ? [255, 0, 0, alpha] : [0, 0, 255, alpha], i * 4);
  }
  return { rgba, width, height };
}

/** The same bytes in the middle of a bigger buffer, as an IPC message holds them. */
function inside(bytes: Uint8Array): Uint8Array {
  const backing = Buffer.alloc(bytes.length + 64, 7);
  backing.set(bytes, 16);
  return backing.subarray(16, 16 + bytes.length);
}

test("every format encodes and decodes, from views at an offset too", async () => {
  for (const format of ["png", "jpeg", "webp"] as const) {
    const { rgba, ...size } = image(24, 16);
    const encoded = await encodePixels(codecs, { ...size, rgba: inside(rgba) }, format, 0.9);
    const back = await decodeImage(codecs, inside(encoded));
    expect(back).toMatchObject({ format, ...size, hasAlpha: false });
    expect(back.rgba.length).toBe(24 * 16 * 4);
    expect(back.rgba[0]).toBeGreaterThan(200);
  }
});

test("quality becomes jSquash's 10 to 100, and PNG takes none", async () => {
  const given: unknown[] = [];
  const encode = async (_data: unknown, opts?: object) => {
    given.push(opts);
    return new ArrayBuffer(1);
  };
  const fake: Codecs = { ...codecs, encode: { png: encode, jpeg: encode, webp: encode } };
  for (const quality of [0.01, 0.7, 2, undefined]) {
    await encodePixels(fake, image(2, 2), "webp", quality);
  }
  await encodePixels(fake, image(2, 2), "png", 0.5);
  expect(given).toEqual([{ quality: 10 }, { quality: 70 }, { quality: 100 }, undefined, undefined]);
});

test("resizePixels makes the size asked for", async () => {
  const { rgba, ...size } = image(60, 40);
  const from = { ...size, rgba: inside(rgba) };
  const out = await resizePixels(codecs, from, { width: 20, height: 13 }, false);
  expect(out.length).toBe(20 * 13 * 4);
});

test("a JPEG with EXIF orientation 6 decodes upright", async () => {
  const plain = await encodePixels(codecs, image(16, 8), "jpeg", 0.95);
  const tagged = new Uint8Array([0xff, 0xd8, ...exifBlock(6), ...plain.subarray(2)]);
  const { rgba, width, height } = await decodeImage(codecs, tagged);
  expect([width, height]).toEqual([8, 16]);
  // A quarter turn clockwise puts the left (red) half on top.
  expect(rgba[0]).toBeGreaterThan(200);
  expect(rgba[15 * 8 * 4 + 2]).toBeGreaterThan(200);
});

test("one see-through pixel means alpha", async () => {
  const holey = image(8, 8);
  holey.rgba[63 * 4 + 3] = 100;
  const back = await decodeImage(codecs, await encodePixels(codecs, holey, "png"));
  expect(back.hasAlpha).toBe(true);
});

test("JPEG blends over white, leaving the caller's pixels alone", async () => {
  const clear = image(16, 16, 0);
  const before = clear.rgba.slice();
  const back = await decodeImage(codecs, await encodePixels(codecs, clear, "jpeg", 0.9));
  expect(back.rgba.slice(0, 4).every((value) => value > 250)).toBe(true);
  expect(clear.rgba).toEqual(before);
});

describe("failures say what to do next", () => {
  const failing = (reason: unknown) => () => Promise.reject(reason);
  const broken = (reason: unknown): Codecs => {
    const all = { png: failing(reason), jpeg: failing(reason), webp: failing(reason) };
    return { decode: all, encode: all, resize: failing(reason) };
  };

  test("for each step, with the reason when it can be read", async () => {
    const one = { width: 1, height: 1 };
    const bad = broken(new Error("oom"));
    const png = await encodePixels(codecs, image(2, 2), "png");
    const cases: Array<[Promise<unknown>, string]> = [
      [
        loadCodecs("encode", failing(new Error("ENOENT: x.wasm"))),
        "The image helper could not load its codecs for the encode step (ENOENT: x.wasm). The relay's install may be incomplete: reinstall or update it, then try again.",
      ],
      [
        decodeImage(bad, png),
        "The PNG image could not be decoded (oom). It may be damaged or cut short; re-export it and try again.",
      ],
      [
        resizePixels(bad, image(2, 2), one, false),
        "The image could not be resized (oom). Try a smaller size or a crop.",
      ],
      [
        resizePixels(broken({}), image(2, 2), one, false),
        "The image could not be resized. Try a smaller size or a crop.",
      ],
      [
        encodePixels(bad, image(2, 2), "webp"),
        "The image could not be encoded as webp (oom). Try a smaller size or another format.",
      ],
      [
        decodeImage(codecs, gif(1, 1)),
        "process_image can only measure GIFs. Convert it to PNG first, then resize or crop.",
      ],
      [
        decodeImage(codecs, Uint8Array.from(ascii("not an image"))),
        "This image format is not supported. process_image reads PNG, JPEG and WebP (and measures GIF). Convert the image to PNG, JPEG or WebP first, then try again.",
      ],
    ];
    for (const [work, message] of cases) {
      expect(await work.catch((error: Error) => error.message)).toBe(message);
    }
  });

  test("reasonText never prints [object Object]", () => {
    expect([new Error("bad"), "plain", {}, undefined].map(reasonText)).toEqual([
      "bad",
      "plain",
      "",
      "undefined",
    ]);
  });
});
