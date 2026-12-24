import path from "node:path";
import { ImageAddressRefusal } from "./image-fetch.js";
import type { ImageOp } from "./image-runner.js";
import { checkInlineSide, isOverSourceLimit, MAX_SOURCE_PIXELS } from "./image-math.js";
import { readImageSize } from "./image-size.js";
import { nodeFs, readAtMost, type SvgFileHandle, type SvgFs } from "./svg.js";
import { isInsideWorkspace, isSameFile, resolveWorkspacePath } from "./workspace-path.js";

/**
 * Largest source file process_image reads, from any source kind.
 * The helper holds the whole decoded image in memory, so this and the pixel limit bound its work.
 */
export const MAX_IMAGE_INPUT_BYTES = 64 * 1024 * 1024;
export { MAX_SOURCE_PIXELS, MAX_SOURCE_SIDE_PX } from "./image-math.js";
/**
 * Largest result the relay encodes and holds. The pixel limit itself is enforced in image-math.ts
 * (MAX_PIXELS) and image-runner.ts, which refuse an oversized result before encoding.
 */
export const MAX_RESULT_BYTES = 64 * 1024 * 1024;
/** Largest result returned inline as an image block. */
export const MAX_INLINE_RESULT_BYTES = 5 * 1024 * 1024;

export interface ImageSourceInput {
  path?: string;
  url?: string;
  base64?: string;
}

export interface ImageSourceDeps {
  cwd: string;
  fetchImage: (url: string) => Promise<Uint8Array>;
  /** Filesystem calls for `source.path`; tests replace them. Defaults to node:fs/promises. */
  fs?: SvgFs;
}

export interface LoadedImage {
  bytes: Uint8Array;
  width: number;
  height: number;
  format: string;
}

const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
/** Megabytes to one decimal, rounded up, so a size over a cap never reads as the cap itself. */
const mbUp = (bytes: number) => (Math.ceil((bytes * 10) / (1024 * 1024)) / 10).toFixed(1);

/**
 * Loads one image source and checks its header before any work starts.
 * @param src - Exactly one of a workspace path, an http(s) URL or base64 (a data URI is accepted).
 * @param deps - Working directory root and the fetch and read functions.
 * @returns The bytes with the size and format read from the header.
 */
export async function loadImageSource(
  src: ImageSourceInput,
  deps: ImageSourceDeps
): Promise<LoadedImage> {
  const given = [src.path, src.url, src.base64].filter((v) => v !== undefined && v !== "");
  if (given.length !== 1) {
    throw new Error("Pass exactly one of source.path, source.url or source.base64.");
  }

  let bytes: Uint8Array;
  if (src.path !== undefined) {
    bytes = (await readImageFile(src.path, deps.cwd, deps.fs ?? nodeFs)).bytes;
  } else if (src.url !== undefined) {
    if (!/^https?:\/\//i.test(src.url)) {
      throw new Error("source.url must start with http:// or https://. Use source.path for files.");
    }
    try {
      bytes = await deps.fetchImage(src.url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof ImageAddressRefusal) {
        // Never point the agent at fetching a refused address with its own tools.
        throw new Error(`${message}. Use a public image URL (http or https).`);
      }
      throw new Error(
        `${message}. Download it into the working directory and pass source.path instead (up to ${MAX_IMAGE_INPUT_BYTES / (1024 * 1024)} MB).`
      );
    }
  } else {
    const encoded = base64Body(src.base64!);
    tooBigCheck(base64Size(encoded));
    // Decoded from its data alone: whitespace would size the buffer past the cap just checked.
    bytes = Buffer.from(compactBase64(encoded), "base64");
  }
  tooBigCheck(bytes.length);

  const size = readImageSize(bytes);
  if (!size) {
    throw new Error(
      "Could not read this image's size. process_image reads PNG, JPEG, WebP and GIF files; check the file or convert it first."
    );
  }
  checkSourceLimit(size.width, size.height);
  return { bytes, ...size };
}

/**
 * How much of a source `loadImageHeader` reads: enough for the size in a PNG, GIF or WebP header
 * and a JPEG's frame header behind its usual metadata.
 */
export const IMAGE_HEADER_BYTES = 256 * 1024;

/**
 * The size and format of a path or base64 source, read from its first `IMAGE_HEADER_BYTES`
 * only, with the whole source's byte count: measuring never holds a large file in memory. Null
 * for a URL (it is downloaded whole) or when the size is not within that window; the caller then
 * reads the source whole.
 */
export async function loadImageHeader(
  src: ImageSourceInput,
  deps: ImageSourceDeps
): Promise<{ width: number; height: number; format: string; bytes: number } | null> {
  const given = [src.path, src.url, src.base64].filter((v) => v !== undefined && v !== "");
  if (given.length !== 1) {
    throw new Error("Pass exactly one of source.path, source.url or source.base64.");
  }
  let head: Uint8Array;
  let total: number;
  if (src.path !== undefined) {
    const read = await readImageFile(src.path, deps.cwd, deps.fs ?? nodeFs, IMAGE_HEADER_BYTES);
    head = read.bytes;
    total = read.size;
  } else if (src.base64 !== undefined) {
    const encoded = base64Body(src.base64);
    total = base64Size(encoded);
    tooBigCheck(total);
    head = Buffer.from(compactBase64(encoded, IMAGE_HEADER_BYTES), "base64");
  } else {
    return null;
  }
  const size = readImageSize(head);
  if (!size) return null;
  checkSourceLimit(size.width, size.height);
  return { ...size, bytes: total };
}

/**
 * A base64 source without its data URI prefix. Base64 is ASCII; a character beyond it is
 * refused, since Node's decoder reads only its low 8 bits (decoding it as some letter) while the
 * size count would skip it, letting a source past the 64 MB check unmeasured.
 */
function base64Body(source: string): string {
  const body = source.replace(/^data:[^,]*;base64,/i, "");
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) > 127) {
      throw new Error(
        `source.base64 has a character that is not base64 (at position ${i}). Pass plain base64 or base64url text: letters, digits, + / or - _, with optional = padding and line breaks.`
      );
    }
  }
  return body;
}

/**
 * The bytes a base64 string decodes to, by the decoder's own rules, without decoding it: only
 * alphabet characters (base64 and base64url) carry data, up to the first "=" padding; line
 * breaks, spaces and anything else are skipped.
 */
function base64Size(encoded: string): number {
  let data = 0;
  for (let i = 0; i < encoded.length; i++) {
    const c = encoded.charCodeAt(i);
    if (c === 61) break; // "="
    if (isBase64Data(c)) data++;
  }
  return Math.floor((data * 3) / 4);
}

/**
 * Only the data characters of a base64 string, up to the first "=" and, when `bytes` is given,
 * to the whole 4-character groups that decode to at most `bytes` bytes. Node sizes a decode's buffer from the string it is given, whitespace
 * included, so the decoder must only ever see this: a small image behind megabytes of spaces
 * would otherwise allocate megabytes. Returns the string itself when it is already compact;
 * otherwise one pass counts the data and a second copies it into one buffer of exactly that
 * size, so whitespace between every character costs nothing per character.
 */
export function compactBase64(encoded: string, bytes = Number.POSITIVE_INFINITY): string {
  // Whole base64 groups inside the window: a group of 4 characters decodes to 3 bytes, so a
  // rounded-up group would decode past `bytes`.
  const wanted = Number.isFinite(bytes) ? Math.floor(bytes / 3) * 4 : Number.POSITIVE_INFINITY;
  if (wanted <= 0) return "";
  // Pass 1: where the data ends, how much there is, and whether anything is skipped.
  let data = 0;
  let end = encoded.length;
  let skips = false;
  for (let i = 0; i < encoded.length; i++) {
    const c = encoded.charCodeAt(i);
    if (c === 61) {
      end = i; // "=": the data has ended
      break;
    }
    if (!isBase64Data(c)) {
      skips = true;
      continue;
    }
    if (++data === wanted) {
      end = i + 1;
      break;
    }
  }
  if (!skips && end === encoded.length) return encoded;
  if (!skips) return encoded.slice(0, end);
  // Pass 2: copy exactly the data characters (all ASCII) into one buffer of their size.
  const out = Buffer.allocUnsafe(data);
  let at = 0;
  for (let i = 0; i < end; i++) {
    const c = encoded.charCodeAt(i);
    if (isBase64Data(c)) out[at++] = c;
  }
  return out.toString("latin1");
}

/** A character that carries data in base64 or base64url. */
const isBase64Data = (c: number): boolean =>
  (c >= 65 && c <= 90) || // A-Z
  (c >= 97 && c <= 122) || // a-z
  (c >= 48 && c <= 57) || // 0-9
  c === 43 || // +
  c === 47 || // /
  c === 45 || // -
  c === 95; // _

function checkSourceLimit(width: number, height: number): void {
  if (isOverSourceLimit(width, height)) {
    throw new Error(
      `This image is ${width}×${height} px (${millions(width * height)} million pixels). process_image handles up to 32,767 px on a side and 40 million pixels. Shrink it in an image editor first, or pass a smaller source.`
    );
  }
}

/**
 * Reads a workspace image through one descriptor, as create_svg's loader does: links are resolved
 * and checked before the open, the opened file's identity is checked against the path after it,
 * and the read is bounded by the size the descriptor reported (itself under the 64 MiB cap), so
 * a file swapped or grown in between is refused rather than read. With `headerBytes`, only that
 * many bytes from the start are read. `label` names the parameter in errors.
 */
export async function readImageFile(
  input: string,
  cwd: string,
  fs: SvgFs,
  headerBytes?: number,
  label = "source.path"
): Promise<{ bytes: Uint8Array; size: number }> {
  const notFound = () =>
    new Error(`Image file not found: ${input}. Check the path, relative to ${cwd}.`);
  const notFile = () =>
    new Error(`${label} is not a regular file: ${input}. Pass an image file, not a folder.`);
  const changed = (when: "opened" | "read") =>
    new Error(
      `The image file changed while it was being ${when}: ${input}. Wait until nothing is writing it, then retry.`
    );

  const lexical = await resolveWorkspacePath(cwd, input, label);
  const root = await fs.realpath(path.resolve(cwd));
  const outside = () =>
    new Error(
      `${label} resolves outside the MCP server working directory (${root}). Choose a path inside the workspace.`
    );
  let real: string;
  try {
    real = await fs.realpath(lexical);
  } catch {
    throw notFound();
  }
  if (!isInsideWorkspace(root, real)) throw outside();
  const info = await fs.stat(real).catch(() => {
    throw notFound();
  });
  if (!info.isFile()) throw notFile();
  tooBigCheck(info.size);

  let file: SvgFileHandle;
  try {
    file = await fs.open(real);
  } catch {
    throw notFile();
  }
  try {
    const opened = await file.stat();
    if (!opened.isFile()) throw notFile();
    tooBigCheck(opened.size);
    let current: string;
    try {
      current = await fs.realpath(lexical);
    } catch {
      throw changed("opened");
    }
    if (!isInsideWorkspace(root, current)) throw outside();
    if (!isSameFile(opened, await fs.stat(current))) throw changed("opened");
    // One byte past the reported size tells a file that grew during the read; a header read
    // stops at its window, and the checks after it still catch a change.
    const bytes = await readAtMost(
      file,
      headerBytes === undefined ? opened.size + 1 : Math.min(opened.size, headerBytes)
    );
    if (bytes.length > opened.size) throw changed("read");
    // Residual limit: Node has no openat/O_BENEATH (none at all on Windows), so a directory
    // renamed inside the workspace between these checks cannot be fully ruled out. Re-checking
    // the path after the read narrows that to a swap and swap-back around the read itself.
    let after: string;
    try {
      after = await fs.realpath(lexical);
    } catch {
      throw changed("read");
    }
    if (!isInsideWorkspace(root, after)) throw changed("read");
    const now = await fs.stat(after).catch(() => {
      throw changed("read");
    });
    if (!isSameFile(opened, now) || now.size !== opened.size || now.mtimeMs !== opened.mtimeMs) {
      throw changed("read");
    }
    return { bytes, size: opened.size };
  } finally {
    await file.close();
  }
}

/** Millions of pixels to one decimal; rounded up when over the limit so it never reads as 40.0. */
function millions(pixels: number): number {
  return pixels > MAX_SOURCE_PIXELS
    ? Math.ceil(pixels / 100_000) / 10
    : Number((pixels / 1_000_000).toFixed(1));
}

function tooBigCheck(size: number): void {
  if (size > MAX_IMAGE_INPUT_BYTES) {
    throw new Error(
      `This image file is ${mb(size)} MB, over the ${MAX_IMAGE_INPUT_BYTES / (1024 * 1024)} MB limit process_image reads. Use a smaller or more compressed file.`
    );
  }
}

export type OutImageFormat = "png" | "jpeg" | "webp";

const EXTENSION_FORMATS: Record<string, OutImageFormat> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".webp": "webp",
};

/** The output format a file name asks for, or undefined when its extension says nothing. */
export function formatFromPath(file: string): OutImageFormat | undefined {
  return EXTENSION_FORMATS[path.extname(file).toLowerCase()];
}

export interface ProcessImageArgs {
  maxSidePx?: number;
  width?: number;
  height?: number;
  crop?: { x: number; y: number; width: number; height: number };
  format?: OutImageFormat;
  quality?: number;
  info?: boolean;
  output?: { path: string };
}

/**
 * Builds the wire `op`: the tool's settings, with the format taken from the output file's
 * extension when none was given. A format that contradicts the extension is refused.
 */
export function buildProcessOp(args: ProcessImageArgs): Record<string, unknown> {
  if (args.output && args.info) {
    throw new Error(
      "info only reports the size and writes no file, so it cannot be combined with output.path. Drop info to save the image, or drop output.path to measure it."
    );
  }
  const fromPath = args.output ? formatFromPath(args.output.path) : undefined;
  if (args.output && !args.format && !fromPath) {
    throw new Error(
      `output.path "${args.output.path}" does not end in .png, .jpg, .jpeg or .webp. Rename it with one of those extensions, or pass format (png, jpeg or webp).`
    );
  }
  if (args.format && fromPath && args.format !== fromPath) {
    throw new Error(
      `format ${args.format} conflicts with the output.path extension (${fromPath}). Change one of them.`
    );
  }
  const op: Record<string, unknown> = {
    maxSidePx: args.maxSidePx,
    width: args.width,
    height: args.height,
    crop: args.crop,
    format: args.format ?? fromPath,
    quality: args.quality,
    info: args.info,
  };
  for (const key of Object.keys(op)) if (op[key] === undefined) delete op[key];
  return op;
}

export interface ImageFacts {
  width: number;
  height: number;
  format: string;
  bytes: number;
}

const MIME: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** True when the settings ask for no change, so the call only measures the image. */
export function isInfoOnly(op: Record<string, unknown>): boolean {
  const { info, ...rest } = op;
  return info === true || Object.keys(rest).length === 0;
}

/**
 * The runner's transform for the tool's settings (everything but `info`).
 * @param inline - True when the image is returned inline rather than saved to a file.
 */
export function toTransformOp(op: Record<string, unknown>, inline = false): ImageOp {
  const { info: _info, ...rest } = op;
  return { kind: "transform", ...rest, inline } as ImageOp;
}

/**
 * Checks a finished result against the size caps and names its mime type.
 * @param summary - Size, format and encoded byte length of the result.
 * @param inline - True when the image would be returned as an image block.
 */
export function checkProcessResult(summary: ImageFacts, inline: boolean): { mimeType: string } {
  if (summary.bytes > MAX_RESULT_BYTES) {
    throw new Error(
      `Result is ${mb(summary.bytes)} MB, over the 64 MB limit. Use format jpeg or webp, or a smaller size.`
    );
  }
  if (inline) checkInlineSide(summary.width, summary.height);
  // The 5 MB cap counts the base64 text, which is what the agent actually receives.
  const base64Length = Math.ceil(summary.bytes / 3) * 4;
  if (inline && base64Length > MAX_INLINE_RESULT_BYTES) {
    throw new Error(
      `Result is ${mbUp(base64Length)} MB once encoded for the reply. Pass output.path to save it as a file instead.`
    );
  }
  return { mimeType: MIME[summary.format] ?? "image/png" };
}
