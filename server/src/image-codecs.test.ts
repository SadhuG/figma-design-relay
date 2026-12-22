import { beforeAll, describe, expect, test } from "bun:test";
import {
  decodeImage,
  encodeFailure,
  encodePixels,
  loadCodecs,
  prepareCodecs,
  reasonText,
  resizeFailure,
  resizePixels,
} from "./image-codecs.js";
import { jpegWithOrientation } from "./image-orientation-fixture.test.js";

/** A colour gradient, opaque unless `alpha` says otherwise. */
function gradient(width: number, height: number, alpha = 255): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      rgba[i] = (x * 255) / width;
      rgba[i + 1] = (y * 255) / height;
      rgba[i + 2] = 128;
      rgba[i + 3] = alpha;
    }
  }
  return rgba;
}

beforeAll(async () => {
  await loadCodecs();
});

describe("image codecs", () => {
  test("loadCodecs can be called twice", async () => {
    await loadCodecs();
    await loadCodecs();
  });

  test("PNG round trip keeps its size", async () => {
    const png = await encodePixels(gradient(40, 30), 40, 30, "png");
    const back = await decodeImage(png);
    expect(back.format).toBe("png");
    expect(back.width).toBe(40);
    expect(back.height).toBe(30);
    expect(back.rgba.length).toBe(40 * 30 * 4);
  });

  test("resizePixels turns 600×400 into 200×133", async () => {
    const out = await resizePixels(gradient(600, 400), 600, 400, 200, 133, false);
    expect(out.length).toBe(200 * 133 * 4);
  });

  test("a JPEG with EXIF orientation 6 decodes upright", async () => {
    // Left half red, right half blue, 16x8.
    const rgba = new Uint8Array(16 * 8 * 4);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4;
        rgba[i] = x < 8 ? 255 : 0;
        rgba[i + 2] = x < 8 ? 0 : 255;
        rgba[i + 3] = 255;
      }
    }
    const plain = await encodePixels(rgba, 16, 8, "jpeg", 0.95);
    const exif = jpegWithOrientation(6, { width: 16, height: 8 }).subarray(0, 38);
    const tagged = new Uint8Array([
      ...plain.subarray(0, 2),
      ...exif.subarray(2),
      ...plain.subarray(2),
    ]);
    const back = await decodeImage(tagged);
    expect([back.width, back.height]).toEqual([8, 16]);
    // A quarter turn clockwise puts the left (red) half on top.
    expect(back.rgba[0]).toBeGreaterThan(200);
    expect(back.rgba[15 * 8 * 4 + 2]).toBeGreaterThan(200);
    // Without the tag the same pixels stay 16x8.
    expect((await decodeImage(plain)).width).toBe(16);
  });

  test("transparent pixels turn white in JPEG", async () => {
    const jpeg = await encodePixels(new Uint8Array(16 * 16 * 4), 16, 16, "jpeg", 0.9);
    const back = await decodeImage(jpeg);
    expect(back.format).toBe("jpeg");
    expect([...back.rgba.slice(0, 4)].map((v) => v > 250)).toEqual([true, true, true, true]);
  });

  test("encoding JPEG leaves the caller's pixels unchanged", async () => {
    const input = gradient(16, 16, 100);
    const before = input.slice();
    await encodePixels(input, 16, 16, "jpeg", 0.9);
    expect(input).toEqual(before);
    // A view into a larger buffer is left alone too.
    const backing = new Uint8Array(16 * 16 * 4 + 8).fill(50);
    backing.set(gradient(16, 16, 100), 4);
    const view = backing.subarray(4, 4 + 16 * 16 * 4);
    const viewBefore = backing.slice();
    await encodePixels(view, 16, 16, "jpeg", 0.9);
    expect(backing).toEqual(viewBefore);
  });

  test("WebP encodes and decodes", async () => {
    const webp = await encodePixels(gradient(32, 32), 32, 32, "webp", 0.8);
    const back = await decodeImage(webp);
    expect(back.format).toBe("webp");
    expect([back.width, back.height]).toEqual([32, 32]);
  });

  test("hasAlpha is false for an opaque image and true when one pixel is see-through", async () => {
    const opaque = gradient(8, 8);
    expect((await decodeImage(await encodePixels(opaque, 8, 8, "png"))).hasAlpha).toBe(false);
    const holey = gradient(8, 8);
    holey[3 + 4 * 10] = 100;
    expect((await decodeImage(await encodePixels(holey, 8, 8, "png"))).hasAlpha).toBe(true);
  });

  test("decodes PNG, JPEG and WebP held in a Buffer view at an offset", async () => {
    for (const format of ["png", "jpeg", "webp"] as const) {
      const encoded = await encodePixels(gradient(24, 16), 24, 16, format, 0.9);
      // Like a Buffer that arrived inside a larger IPC message.
      const backing = Buffer.alloc(encoded.length + 64, 7);
      Buffer.from(encoded).copy(backing, 16);
      const view = backing.subarray(16, 16 + encoded.length);
      const back = await decodeImage(view);
      expect([back.format, back.width, back.height]).toEqual([format, 24, 16]);
    }
  });

  test("resize and encode accept views at an offset", async () => {
    const rgba = gradient(20, 20);
    const backing = new Uint8Array(rgba.length + 32);
    backing.set(rgba, 8);
    const view = backing.subarray(8, 8 + rgba.length);
    const out = await resizePixels(view, 20, 20, 10, 10, false);
    expect(out.length).toBe(10 * 10 * 4);
    const png = await encodePixels(view, 20, 20, "png");
    expect((await decodeImage(png)).width).toBe(20);
  });

  test("reasonText never prints [object Object]", () => {
    expect(reasonText(new Error("bad"))).toBe("bad");
    expect(reasonText("plain")).toBe("plain");
    expect(reasonText({})).toBe("");
    expect(reasonText(undefined)).toBe("undefined");
  });

  test("resize and encode failures say what to do next", () => {
    expect(resizeFailure(new Error("oom")).message).toBe(
      "The image could not be resized (oom). Try a smaller size or a crop."
    );
    expect(resizeFailure({}).message).toBe(
      "The image could not be resized. Try a smaller size or a crop."
    );
    expect(encodeFailure("webp", new Error("bad")).message).toBe(
      "The image could not be encoded as webp (bad). Try a smaller size or another format."
    );
    expect(encodeFailure("png", {}).message).toBe(
      "The image could not be encoded as png. Try a smaller size or another format."
    );
  });

  // The worker loads the codecs before every step; a failed load must still say what to do.
  test("a codec load failure names the step and what to do next", async () => {
    const failing = () => Promise.reject(new Error("ENOENT: squoosh_png_bg.wasm"));
    await expect(prepareCodecs("decode", failing)).rejects.toThrow(
      "The image helper could not load its codecs for the decode step (ENOENT: squoosh_png_bg.wasm). The relay's install may be incomplete: reinstall or update it, then try again."
    );
    await expect(prepareCodecs("encode", () => Promise.reject({}))).rejects.toThrow(
      "The image helper could not load its codecs for the encode step. The relay's install may be incomplete: reinstall or update it, then try again."
    );
    await expect(prepareCodecs("resize")).resolves.toBeUndefined();
  });

  test("a GIF decode is refused with the convert step", async () => {
    const gif = Uint8Array.from([...new TextEncoder().encode("GIF89a"), 1, 0, 1, 0, 0, 0, 0]);
    await expect(decodeImage(gif)).rejects.toThrow(
      "process_image can only measure GIFs. Convert it to PNG first, then resize or crop."
    );
  });

  test("an unknown format names the formats it reads", async () => {
    await expect(decodeImage(new TextEncoder().encode("not an image at all"))).rejects.toThrow(
      /PNG, JPEG and WebP.*Convert/
    );
  });
});
