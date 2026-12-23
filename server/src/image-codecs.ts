/**
 * What a helper process runs: decode, resize and encode with jSquash (Squoosh's codecs as
 * WebAssembly). `image-runner.ts` runs every step in its own short-lived helper.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { GIF_REFUSAL, orientPixels, type OutFormat, type Pixels } from "./image-math.js";
import { headerFormat, readJpegOrientation } from "./image-size.js";

export interface DecodedImage extends Pixels {
  format: OutFormat;
  hasAlpha: boolean;
}

// Node has no ImageData global, and jSquash builds `new ImageData(...)`. Its own types name the
// DOM class, which this server does not compile against.
type Raster = { data: Uint8ClampedArray; width: number; height: number };

class NodeImageData implements Raster {
  colorSpace = "srgb";
  constructor(
    public data: Uint8ClampedArray,
    public width: number,
    public height: number
  ) {}
}

type Encode = (data: Raster, opts?: { quality: number }) => Promise<ArrayBuffer>;

export interface Codecs {
  decode: Record<OutFormat, (data: ArrayBuffer) => Promise<Raster>>;
  encode: Record<OutFormat, Encode>;
  resize: (data: Raster, opts: object) => Promise<Raster>;
}

// A one-function WebAssembly module that only validates when the runtime has SIMD.
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15,
  253, 98, 11,
]);

/** An error's reason for a message: its text, or "" when there is nothing readable to say. */
export function reasonText(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : String(reason);
  return text === "[object Object]" ? "" : text;
}

/** Runs a step; a failure says what failed, the reason when there is one, and what to do. */
async function attempt<T>(work: () => Promise<T>, failed: string, advice: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const reason = reasonText(error);
    throw new Error(`${failed}${reason && ` (${reason})`}. ${advice}`);
  }
}

/** Initialises the packages from their own `.wasm` files. */
export const loadCodecs = (step: string, init = initCodecs): Promise<Codecs> =>
  attempt(
    init,
    `The image helper could not load its codecs for the ${step} step`,
    "The relay's install may be incomplete: reinstall or update it, then try again."
  );

async function initCodecs(): Promise<Codecs> {
  (globalThis as { ImageData?: unknown }).ImageData ??= NodeImageData;
  const require = createRequire(import.meta.url);
  const read = (name: string, file: string) =>
    readFile(path.join(path.dirname(require.resolve(`@jsquash/${name}/package.json`)), file));
  const compile = async (name: string, file: string) =>
    WebAssembly.compile(await read(name, `codec/${file}.wasm`));
  const webpEncoder = WebAssembly.validate(SIMD_PROBE) ? "webp_enc_simd" : "webp_enc";

  const [pngDec, pngEnc, jpegDec, jpegEnc, webpDec, webpEnc, resize] = await Promise.all([
    import("@jsquash/png/decode.js"),
    import("@jsquash/png/encode.js"),
    import("@jsquash/jpeg/decode.js"),
    import("@jsquash/jpeg/encode.js"),
    import("@jsquash/webp/decode.js"),
    import("@jsquash/webp/encode.js"),
    import("@jsquash/resize/index.js"),
  ]);
  await Promise.all([
    // The PNG decoder and encoder share one module; initialising either initialises both.
    pngDec.init(await read("png", "codec/pkg/squoosh_png_bg.wasm")),
    jpegDec.init(await compile("jpeg", "dec/mozjpeg_dec")),
    jpegEnc.init(await compile("jpeg", "enc/mozjpeg_enc")),
    webpDec.init(await compile("webp", "dec/webp_dec")),
    webpEnc.init(await compile("webp", `enc/${webpEncoder}`)),
    resize.initResize(await read("resize", "lib/resize/pkg/squoosh_resize_bg.wasm")),
  ]);
  return {
    decode: { png: pngDec.default, jpeg: jpegDec.default, webp: webpDec.default },
    encode: { png: pngEnc.default, jpeg: jpegEnc.default, webp: webpEnc.default },
    resize: resize.default,
  } as unknown as Codecs;
}

/** jSquash reads a typed array's whole `.buffer`, so a view into a bigger one is copied. */
const exactBuffer = (bytes: Uint8Array): ArrayBuffer =>
  (bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) as ArrayBuffer;

const toRaster = ({ rgba, width, height }: Pixels): Raster => {
  const { ImageData } = globalThis as unknown as { ImageData: typeof NodeImageData };
  return new ImageData(new Uint8ClampedArray(exactBuffer(rgba)), width, height);
};

const fromRaster = ({ data }: Raster): Uint8Array =>
  new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

/**
 * Decodes PNG, JPEG or WebP into RGBA. The format comes from the first bytes. A JPEG comes back
 * upright (its EXIF orientation applied); colour profiles are dropped.
 */
export async function decodeImage(codecs: Codecs, bytes: Uint8Array): Promise<DecodedImage> {
  const format = headerFormat(bytes);
  if (format === "gif") throw new Error(GIF_REFUSAL);
  if (!format) {
    throw new Error(
      "This image format is not supported. process_image reads PNG, JPEG and WebP (and measures GIF). Convert the image to PNG, JPEG or WebP first, then try again."
    );
  }
  const raster = await attempt(
    () => codecs.decode[format](exactBuffer(bytes)),
    `The ${format.toUpperCase()} image could not be decoded`,
    "It may be damaged or cut short; re-export it and try again."
  );
  const { width, height } = raster;
  const rgba = fromRaster(raster);
  let alpha = 3;
  while (rgba[alpha] === 255) alpha += 4;
  const turn = format === "jpeg" ? readJpegOrientation(bytes) : 1;
  return {
    ...orientPixels({ rgba, width, height }, turn),
    format,
    hasAlpha: alpha < rgba.length,
  };
}

/** Lanczos3 resize of RGBA pixels. */
export const resizePixels = (
  codecs: Codecs,
  image: Pixels,
  target: { width: number; height: number },
  premultiply: boolean
): Promise<Uint8Array> =>
  attempt(
    async () => {
      const how = { method: "lanczos3", fitMethod: "stretch", premultiply, linearRGB: false };
      return fromRaster(await codecs.resize(toRaster(image), { ...target, ...how }));
    },
    "The image could not be resized",
    "Try a smaller size or a crop."
  );

/** JPEG has no alpha: a copy with each pixel blended over white. */
function overWhite(image: Pixels): Pixels {
  const rgba = new Uint8Array(image.rgba);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 255) continue;
    for (let k = i; k < i + 3; k++) rgba[k] = Math.round((rgba[k] * a + 255 * (255 - a)) / 255);
    rgba[i + 3] = 255;
  }
  return { ...image, rgba };
}

/** Encodes RGBA pixels. `quality` 0.1 to 1 becomes jSquash's 10 to 100 for JPEG and WebP. */
export const encodePixels = (
  codecs: Codecs,
  image: Pixels,
  format: OutFormat,
  quality?: number
): Promise<Uint8Array> =>
  attempt(
    async () => {
      const percent = Math.min(100, Math.max(10, Math.round((quality ?? 0) * 100)));
      const opts = quality === undefined || format === "png" ? undefined : { quality: percent };
      const raster = toRaster(format === "jpeg" ? overWhite(image) : image);
      return new Uint8Array(await codecs.encode[format](raster, opts));
    },
    `The image could not be encoded as ${format}`,
    "Try a smaller size or another format."
  );
