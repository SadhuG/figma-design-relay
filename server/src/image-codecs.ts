/**
 * The per-step image functions a helper process runs: decode, resize and encode with jSquash
 * (Squoosh's codecs as WebAssembly). Each codec keeps its peak memory until its process ends,
 * so `image-runner.ts` runs every step in its own short-lived helper.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { GIF_REFUSAL, orientPixels, sniffFormat, type OutFormat } from "./image-math.js";
import { readJpegOrientation } from "./image-orientation.js";

export interface DecodedImage {
  width: number;
  height: number;
  format: OutFormat;
  rgba: Uint8Array;
  hasAlpha: boolean;
}

// Node has no ImageData global; jSquash builds `new ImageData(...)`. These are loosely typed on
// purpose: the packages' own types name the DOM class, which this server does not compile against.
type Pixels = { data: Uint8ClampedArray; width: number; height: number };
type PixelsCtor = new (data: Uint8ClampedArray, width: number, height: number) => Pixels;

interface Codecs {
  pngDecode: (data: ArrayBuffer) => Promise<Pixels>;
  pngEncode: (data: Pixels) => Promise<ArrayBuffer>;
  jpegDecode: (data: ArrayBuffer) => Promise<Pixels>;
  jpegEncode: (data: Pixels, opts?: { quality?: number }) => Promise<ArrayBuffer>;
  webpDecode: (data: ArrayBuffer) => Promise<Pixels>;
  webpEncode: (data: Pixels, opts?: { quality?: number }) => Promise<ArrayBuffer>;
  resize: (data: Pixels, opts: Record<string, unknown>) => Promise<Pixels>;
}

// A one-function WebAssembly module that only validates when the runtime has SIMD.
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15,
  253, 98, 11,
]);

let codecs: Promise<Codecs> | undefined;

/** Initialises the four packages from their own `.wasm` files. Safe to call more than once. */
export function loadCodecs(): Promise<void> {
  codecs ??= initCodecs().catch((error) => {
    codecs = undefined;
    throw error;
  });
  return codecs.then(() => undefined);
}

async function initCodecs(): Promise<Codecs> {
  if (typeof (globalThis as { ImageData?: unknown }).ImageData === "undefined") {
    (globalThis as { ImageData?: unknown }).ImageData = class ImageData {
      colorSpace = "srgb";
      constructor(
        public data: Uint8ClampedArray,
        public width: number,
        public height: number
      ) {}
    };
  }

  const require = createRequire(import.meta.url);
  const folder = (name: string) => dirname(require.resolve(`@jsquash/${name}/package.json`));
  const png = folder("png");
  const jpeg = folder("jpeg");
  const webp = folder("webp");
  const resize = folder("resize");
  const compile = async (path: string) => WebAssembly.compile(await readFile(path));
  const hasSimd = WebAssembly.validate(SIMD_PROBE);

  const [pngDec, pngEnc, jpegDec, jpegEnc, webpDec, webpEnc, resizeMod] = await Promise.all([
    import("@jsquash/png/decode.js"),
    import("@jsquash/png/encode.js"),
    import("@jsquash/jpeg/decode.js"),
    import("@jsquash/jpeg/encode.js"),
    import("@jsquash/webp/decode.js"),
    import("@jsquash/webp/encode.js"),
    import("@jsquash/resize/index.js"),
  ]);

  // The PNG decoder and encoder share one module; initialising either initialises both.
  await pngDec.init(await readFile(join(png, "codec/pkg/squoosh_png_bg.wasm")));
  await Promise.all([
    jpegDec.init(await compile(join(jpeg, "codec/dec/mozjpeg_dec.wasm"))),
    jpegEnc.init(await compile(join(jpeg, "codec/enc/mozjpeg_enc.wasm"))),
    webpDec.init(await compile(join(webp, "codec/dec/webp_dec.wasm"))),
    webpEnc.init(
      await compile(join(webp, `codec/enc/${hasSimd ? "webp_enc_simd" : "webp_enc"}.wasm`))
    ),
    resizeMod.initResize(await readFile(join(resize, "lib/resize/pkg/squoosh_resize_bg.wasm"))),
  ]);

  return {
    pngDecode: pngDec.default as never,
    pngEncode: pngEnc.default as never,
    jpegDecode: jpegDec.default as never,
    jpegEncode: jpegEnc.default as never,
    webpDecode: webpDec.default as never,
    webpEncode: webpEnc.default as never,
    resize: resizeMod.default as never,
  };
}

async function ready(): Promise<Codecs> {
  await loadCodecs();
  return codecs as Promise<Codecs>;
}

const pixelsClass = () => (globalThis as unknown as { ImageData: PixelsCtor }).ImageData;

/** A view over exactly these bytes: jSquash reads a typed array's whole `.buffer`. */
function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  // `Buffer.prototype.slice` is a view, so copy through the underlying ArrayBuffer.
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function toPixels(rgba: Uint8Array, width: number, height: number): Pixels {
  const owned = new Uint8Array(exactBuffer(rgba));
  return new (pixelsClass())(new Uint8ClampedArray(owned.buffer), width, height);
}

function fromPixels(image: Pixels): Uint8Array {
  const { data } = image;
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** An error's reason for a message: its text, or "" when there is nothing readable to say. */
export function reasonText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  const text = String(reason);
  return text === "[object Object]" ? "" : text;
}

/** " (reason)" for a message, or nothing when the reason is empty. */
export function reasonParen(reason: unknown): string {
  const text = reasonText(reason);
  return text ? ` (${text})` : "";
}

/**
 * Loads the codecs for one worker step. A failed load (a missing or broken .wasm file) gets a
 * message that says what to do, like every other step failure.
 */
export async function prepareCodecs(
  step: string,
  load: () => Promise<unknown> = loadCodecs
): Promise<void> {
  try {
    await load();
  } catch (error) {
    throw new Error(
      `The image helper could not load its codecs for the ${step} step${reasonParen(error)}. The relay's install may be incomplete: reinstall or update it, then try again.`
    );
  }
}

/** The message for a failed resize step. */
export function resizeFailure(reason: unknown): Error {
  return new Error(
    `The image could not be resized${reasonParen(reason)}. Try a smaller size or a crop.`
  );
}

/** The message for a failed encode step. */
export function encodeFailure(format: string, reason: unknown): Error {
  return new Error(
    `The image could not be encoded as ${format}${reasonParen(reason)}. Try a smaller size or another format.`
  );
}

const FORMATS_READ =
  "process_image reads PNG, JPEG and WebP (and measures GIF). Convert the image to PNG, JPEG or WebP first, then try again.";

/**
 * Decodes PNG, JPEG or WebP into RGBA. The format comes from the first bytes. A JPEG comes back
 * upright (its EXIF orientation applied); colour profiles are dropped.
 */
export async function decodeImage(bytes: Uint8Array): Promise<DecodedImage> {
  const format = sniffFormat(bytes);
  if (format === "gif") {
    throw new Error(GIF_REFUSAL);
  }
  if (format === "unknown") throw new Error(`This image format is not supported. ${FORMATS_READ}`);
  const c = await ready();
  const buffer = exactBuffer(bytes);
  let image: Pixels;
  try {
    image =
      format === "png"
        ? await c.pngDecode(buffer)
        : format === "jpeg"
          ? await c.jpegDecode(buffer)
          : await c.webpDecode(buffer);
  } catch (error) {
    throw new Error(
      `The ${format.toUpperCase()} image could not be decoded${reasonParen(error)}. It may be damaged or cut short; re-export it and try again.`
    );
  }
  const rgba = fromPixels(image);
  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 255) {
      hasAlpha = true;
      break;
    }
  }
  // A photo stored sideways carries an EXIF turn; apply it so every later step sees it upright.
  const turn = format === "jpeg" ? readJpegOrientation(bytes) : 1;
  if (turn > 1) {
    const upright = orientPixels(rgba, image.width, image.height, turn);
    return { ...upright, format, hasAlpha };
  }
  return { width: image.width, height: image.height, format, rgba, hasAlpha };
}

/** Lanczos3 resize of RGBA pixels. */
export async function resizePixels(
  rgba: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
  premultiply: boolean
): Promise<Uint8Array> {
  const c = await ready();
  const out = await c.resize(toPixels(rgba, width, height), {
    width: targetWidth,
    height: targetHeight,
    method: "lanczos3",
    fitMethod: "stretch",
    premultiply,
    linearRGB: false,
  });
  return fromPixels(out);
}

/** JPEG has no alpha: blend each pixel over white and make it opaque. Changes `rgba` in place, so pass a copy. */
function compositeOverWhite(rgba: Uint8Array): void {
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 255) continue;
    for (let k = 0; k < 3; k++) rgba[i + k] = Math.round((rgba[i + k] * a + 255 * (255 - a)) / 255);
    rgba[i + 3] = 255;
  }
}

/** Encodes RGBA pixels. `quality` 0.1 to 1 becomes jSquash's 10 to 100 for JPEG and WebP. */
export async function encodePixels(
  rgba: Uint8Array,
  width: number,
  height: number,
  format: OutFormat,
  quality?: number
): Promise<Uint8Array> {
  const c = await ready();
  const q =
    quality === undefined ? undefined : Math.min(100, Math.max(10, Math.round(quality * 100)));
  const opts = q === undefined ? undefined : { quality: q };
  // JPEG is composited in place, so work on a copy: `toPixels` can share the caller's buffer.
  const image = toPixels(format === "jpeg" ? new Uint8Array(rgba) : rgba, width, height);
  if (format === "jpeg") compositeOverWhite(fromPixels(image));
  const out =
    format === "png"
      ? await c.pngEncode(image)
      : format === "jpeg"
        ? await c.jpegEncode(image, opts)
        : await c.webpEncode(image, opts);
  return new Uint8Array(out);
}
