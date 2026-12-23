import { stat } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import { errorResult, textBlock, textResult, type ToolResult } from "./content.js";
import { fetchImageBytes, ImageAddressRefusal } from "./image-fetch.js";
import { checkInlineSide, isOverSourceLimit, millionPixels, type OutFormat } from "./image-math.js";
import type { ImageRunner, TransformedImage } from "./image-runner.js";
import { readImageSize } from "./image-size.js";
import { writeNewFile } from "./save-files.js";
import type { toolInputSchemas } from "./schema.js";
import { errorText } from "./types.js";
import { readWorkspaceFile, resolveWorkspacePath, type WorkspaceFs } from "./workspace-path.js";

type ProcessImageInput = z.output<typeof toolInputSchemas.process_image>;

const MB = 1024 * 1024;
/** The most bytes read as a source or made as a result; the relay holds both whole. */
export const MAX_IMAGE_INPUT_BYTES = 64 * MB;
/** The most base64 text returned inline. */
const MAX_INLINE_CHARS = 5 * MB;
/** What measuring reads of a source: enough for a JPEG's size behind its usual metadata. */
export const IMAGE_HEADER_BYTES = 256 * 1024;

const tooBig = (size: number): string =>
  `This image file is ${(size / MB).toFixed(1)} MB, over the 64 MB limit process_image reads. Use a smaller or more compressed file.`;

/**
 * Up to `max` of a base64 source's data characters, and how many bytes the whole decodes to.
 * Node sizes its decode buffer from the text it is given, line breaks and spaces included, and
 * reads a non-ASCII character as some other letter, so it must only ever see these.
 */
export function base64Data(source: string, max: number): { data: string; size: number } {
  const body = source.replace(/^data:[^,]*;base64,/i, "");
  const kept = Buffer.allocUnsafe(Math.min(body.length, max));
  let count = 0;
  let ended = false;
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    if (code > 127) {
      throw new Error(
        `source.base64 has a character that is not base64 (at position ${i}). Pass plain base64 or base64url text: letters, digits, + / or - _, with optional = padding and line breaks.`
      );
    }
    ended ||= code === 61; // "="
    const letter = code | 32;
    const isData =
      (letter >= 97 && letter <= 122 && code >= 65) || // a-z, A-Z
      (code >= 47 && code <= 57) || // "/", 0-9
      code === 43 || // "+"
      code === 45 || // "-"
      code === 95; // "_"
    if (isData && !ended) kept[count++] = code;
  }
  const size = Math.floor((count * 3) / 4);
  return { data: kept.toString("latin1", 0, Math.min(count, kept.length)), size };
}

export interface ImageDeps {
  cwd: string;
  fetchImage: (url: string) => Promise<Uint8Array>;
  fs?: WorkspaceFs;
}

async function readSource(
  { path: file, url, base64 = "" }: ProcessImageInput["source"],
  { cwd, fetchImage, fs }: ImageDeps,
  headBytes?: number
): Promise<{ bytes: Uint8Array; size: number } | null> {
  if (file !== undefined) {
    return readWorkspaceFile(cwd, file, {
      maxBytes: MAX_IMAGE_INPUT_BYTES,
      headBytes,
      fs,
      refusals: {
        outside: (root) =>
          `source.path resolves outside the MCP server working directory (${root}). Choose a path inside the workspace.`,
        notFound: `Image file not found: ${file}. Check the path, relative to ${cwd}.`,
        notFile: `source.path is not a regular file: ${file}. Pass an image file, not a folder.`,
        tooBig,
        changed: (when) =>
          `The image file changed while it was being ${when}: ${file}. Wait until nothing is writing it, then retry.`,
      },
    });
  }
  if (url === undefined) {
    const groups = Math.floor((headBytes ?? MAX_IMAGE_INPUT_BYTES) / 3) + (headBytes ? 0 : 1);
    const { data, size } = base64Data(base64, groups * 4);
    if (size > MAX_IMAGE_INPUT_BYTES) throw new Error(tooBig(size));
    return { bytes: Buffer.from(data, "base64"), size };
  }
  if (headBytes) return null;
  if (!/^https?:\/\//i.test(url)) {
    throw new Error("source.url must start with http:// or https://. Use source.path for files.");
  }
  try {
    const bytes = await fetchImage(url);
    if (bytes.length <= MAX_IMAGE_INPUT_BYTES) return { bytes, size: bytes.length };
    throw new Error(tooBig(bytes.length));
  } catch (err) {
    // Never point the agent at fetching a refused address with its own tools.
    throw new Error(
      err instanceof ImageAddressRefusal
        ? `${err.message}. Use a public image URL (http or https).`
        : `${errorText(err)}. Download it into the working directory and pass source.path instead (up to 64 MB).`
    );
  }
}

/**
 * A source with the size and format its header gives. With `headBytes` only its start is read:
 * null when that isn't enough, or for a URL, which is downloaded whole.
 */
export async function loadImage(
  source: ProcessImageInput["source"],
  deps: ImageDeps,
  headBytes?: number
) {
  const read = await readSource(source, deps, headBytes);
  const header = read && readImageSize(read.bytes);
  if (!read || !header) {
    if (headBytes) return null;
    throw new Error(
      "Could not read this image's size. process_image reads PNG, JPEG, WebP and GIF files; check the file or convert it first."
    );
  }
  const { width, height, format } = header;
  if (isOverSourceLimit(width, height)) {
    throw new Error(
      `This image is ${width}×${height} px (${millionPixels(width * height).replace(/\.0$/, "")} million pixels). process_image handles up to 32,767 px on a side and 40 million pixels. Shrink it in an image editor first, or pass a smaller source.`
    );
  }
  return { bytes: read.bytes, facts: { width, height, format, bytes: read.size } };
}

const EXTENSIONS: Partial<Record<string, OutFormat>> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".webp": "webp",
};

/** The format asked for: `format`, else the output file's extension. */
export function outputFormat({ output, info, format }: Partial<ProcessImageInput>) {
  if (!output) return format;
  if (info) {
    throw new Error(
      "info only reports the size and writes no file, so it cannot be combined with output.path. Drop info to save the image, or drop output.path to measure it."
    );
  }
  const named = EXTENSIONS[path.extname(output.path).toLowerCase()];
  if (!format && !named) {
    throw new Error(
      `output.path "${output.path}" does not end in .png, .jpg, .jpeg or .webp. Rename it with one of those extensions, or pass format (png, jpeg or webp).`
    );
  }
  if (format && named && format !== named) {
    throw new Error(
      `format ${format} conflicts with the output.path extension (${named}). Change one of them.`
    );
  }
  return format ?? named;
}

/** Refuse a result too big to hold or, inline, to send: the 5 MB counts the base64 text. */
export function checkResult({ bytes, width, height }: TransformedImage, inline: boolean): void {
  if (bytes.length > MAX_IMAGE_INPUT_BYTES) {
    throw new Error(
      `Result is ${(bytes.length / MB).toFixed(1)} MB, over the 64 MB limit. Use format jpeg or webp, or a smaller size.`
    );
  }
  if (!inline) return;
  checkInlineSide(width, height);
  const chars = Math.ceil(bytes.length / 3) * 4;
  if (chars > MAX_INLINE_CHARS) {
    // Rounded up, so a size over the cap never reads as the cap itself.
    const size = (Math.ceil((chars * 10) / MB) / 10).toFixed(1);
    throw new Error(
      `Result is ${size} MB once encoded for the reply. Pass output.path to save it as a file instead.`
    );
  }
}

const taken = (file: string) =>
  `File already exists at output.path: ${file}. Choose a new file name or delete the old file first.`;

/** The process_image tool. */
export async function processImage(
  { source, output, info, ...settings }: ProcessImageInput,
  runner: Pick<ImageRunner, "run" | "reserve">
): Promise<ToolResult> {
  const cwd = process.cwd();
  const deps = { cwd, fetchImage: fetchImageBytes };
  const format = outputFormat({ output, info, format: settings.format });
  const op = { ...settings, format };
  const measured = (facts: object) =>
    textResult(JSON.stringify({ ...facts, original: { ...facts } }));
  const infoOnly = info || Object.values(op).every((value) => value === undefined);
  const head = infoOnly ? await loadImage(source, deps, IMAGE_HEADER_BYTES) : null;
  if (head) return measured(head.facts);

  // Whatever is read whole takes a place first, so a burst can't hold every source at once.
  const slot = runner.reserve();
  try {
    let file: string | undefined;
    if (output) {
      file = await resolveWorkspacePath(cwd, output.path, "output.path");
      const existing = await stat(file).catch(() => undefined);
      if (existing?.isDirectory()) {
        return errorResult(
          `output.path must name a file, such as out/result.webp; ${file} is a folder.`
        );
      }
      if (existing) return errorResult(taken(file));
    }
    const image = (await loadImage(source, deps))!;
    if (infoOnly) return measured(image.facts);

    // A plain Uint8Array: a Buffer would cross to the helper as a view at an offset.
    const out = await runner.run<TransformedImage>(new Uint8Array(image.bytes), {
      kind: "transform",
      ...op,
      inline: !file,
    });
    checkResult(out, !file);
    const { bytes, width, height } = out;
    const summary = {
      width,
      height,
      format: out.format,
      bytes: bytes.length,
      original: image.facts,
    };
    if (file) {
      // The helper can take a while: check the path again before writing.
      await resolveWorkspacePath(cwd, file, "output.path");
      if (!(await writeNewFile(file, bytes))) return errorResult(taken(file));
      return textResult(JSON.stringify({ ...summary, savedTo: file }));
    }
    const data = Buffer.from(bytes).toString("base64");
    const block = { type: "image" as const, data, mimeType: `image/${out.format}` };
    return { content: [textBlock(JSON.stringify(summary)), block] };
  } finally {
    slot.release();
  }
}
