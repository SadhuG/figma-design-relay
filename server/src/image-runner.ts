/**
 * Runs image work in short-lived helper processes, one per step (decode, resize, encode). The
 * WebAssembly codecs keep their peak memory until their process ends, so a fresh helper per step
 * hands it back each time. Cropping, sizing and the size limits happen here, in the relay.
 */
import { fork, type ForkOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { DecodedImage } from "./image-codecs.js";
import {
  checkInlineSide,
  checkResultSize,
  clampCrop,
  cropPixels,
  GIF_REFUSAL,
  isOverSourceLimit,
  millionPixels,
  targetSize,
  type CropRect,
  type OutFormat,
  type Pixels,
} from "./image-math.js";
import { headerFormat, readImageSize } from "./image-size.js";
import type { WorkerRequest } from "./image-worker.js";
import { readColourChunks, withColourChunks } from "./png-colour.js";
import { errorText } from "./types.js";

interface TransformOp {
  kind: "transform";
  crop?: CropRect;
  maxSidePx?: number;
  width?: number;
  height?: number;
  format?: OutFormat;
  quality?: number;
  /** True when the result is returned inline, so its longer side must fit 8,000 px. */
  inline?: boolean;
}

interface TilesOp {
  kind: "tiles";
  tiles: CropRect[];
  maxBytes?: number;
}

export type ImageOp = TransformOp | TilesOp;

export interface TransformedImage {
  bytes: Uint8Array;
  width: number;
  height: number;
  format: OutFormat;
}

/** How long one call may take, its wait in line included. */
const TASK_TIMEOUT_MS = 150_000;
/** The transforms that may hold a place at once: each keeps its whole source in memory. */
const MAX_IMAGE_JOBS = 3;
/** The longest a step waits for the previous helper to exit. */
const HELPER_EXIT_GRACE_MS = 5_000;

const HELPER_STOPPED =
  "The image helper stopped while working on this image (it may have run out of memory). Try a smaller size or a crop.";

const startError = (error: unknown): Error =>
  new Error(
    `The image helper could not start (${errorText(error)}). Restart the relay and try again.`
  );

const seconds = (ms: number): number => Math.max(1, Math.round(ms / 1000));

/** The parts of a child process the runner uses; tests pass a fake. */
export interface HelperLike {
  /** Undefined when the process never started. */
  readonly pid?: number;
  send(message: unknown, callback?: (error: Error | null) => void): unknown;
  on(event: "message", listener: (message: any) => void): unknown;
  on(event: "disconnect" | "exit", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(): unknown;
}

/**
 * Forks a helper with its stdout on the relay's stderr (fd 2): the relay's own stdout is the MCP
 * channel, and the codecs print to stdout.
 */
export function forkHelper(file: string) {
  // windowsHide reaches spawn at runtime, but this @types/node leaves it off ForkOptions.
  const options: ForkOptions & { windowsHide: boolean } = {
    serialization: "advanced",
    stdio: ["ignore", 2, "inherit", "ipc"],
    windowsHide: true,
  };
  return fork(file, [], options);
}

function spawnWorker(): HelperLike {
  const here = import.meta.url;
  const file = here.endsWith(".ts") ? "./image-worker.ts" : "./image-worker.js";
  return forkHelper(fileURLToPath(new URL(file, here)));
}

export class ImageRunner {
  private readonly spawn: () => HelperLike;
  private readonly timeoutMs: number;
  private readonly maxJobs: number;
  private readonly exitGraceMs: number;
  private held = 0;
  private tail: Promise<unknown> = Promise.resolve();
  /** Settles when the last forked helper's process has exited. */
  private lastExit: Promise<void> = Promise.resolve();
  private abortCurrent?: (error: Error) => void;

  constructor(
    opts: {
      spawn?: () => HelperLike;
      timeoutMs?: number;
      maxJobs?: number;
      exitGraceMs?: number;
    } = {}
  ) {
    this.spawn = opts.spawn ?? spawnWorker;
    this.timeoutMs = opts.timeoutMs ?? TASK_TIMEOUT_MS;
    this.maxJobs = opts.maxJobs ?? MAX_IMAGE_JOBS;
    this.exitGraceMs = opts.exitGraceMs ?? HELPER_EXIT_GRACE_MS;
  }

  /** Takes a place before a source is loaded, so a burst is refused rather than held. */
  reserve(): { release(): void } {
    if (this.held >= this.maxJobs) {
      throw new Error(
        `The relay is busy with ${this.held} other images. Try again in a moment, once they finish.`
      );
    }
    this.held++;
    let released = false;
    return {
      release: () => {
        if (!released) this.held--;
        released = true;
      },
    };
  }

  /** One call at a time; the time limit counts from now, so a wait in line is part of it. */
  run<T>(bytes: Uint8Array, op: ImageOp): Promise<T> {
    const deadline = Date.now() + this.timeoutMs;
    const next = this.tail.then((): Promise<unknown> => {
      refuseEarly(bytes, op);
      return op.kind === "tiles"
        ? this.tiles(bytes, op, deadline)
        : this.transform(bytes, op, deadline);
    });
    this.tail = next.catch(() => undefined);
    return next as Promise<T>;
  }

  /** Stops the helper that is running, if any. */
  close(): void {
    this.abortCurrent?.(new Error("The image helper was stopped because the relay is closing."));
  }

  private async transform(
    bytes: Uint8Array,
    op: TransformOp,
    deadline: number
  ): Promise<TransformedImage> {
    // `image` is replaced at each step, so only one step's pixels are held at a time.
    let image = await this.step<DecodedImage | Pixels>({ step: "decode", bytes }, deadline);
    const { hasAlpha, format: decodedFormat } = image as DecodedImage;
    const format = op.format ?? decodedFormat;
    if (op.crop) image = cropPixels(image, op.crop);
    const target = targetSize(image.width, image.height, op);
    checkResultSize(target.width, target.height);
    if (target.width !== image.width || target.height !== image.height) {
      image = await this.resize(image, target, hasAlpha, deadline);
    }
    const { rgba, width, height } = image;
    const [encoded] = await this.step<Uint8Array[]>(
      { step: "encode", images: [{ rgba, width, height }], format, quality: op.quality },
      deadline
    );
    // Only PNG to PNG keeps the colour profile; the JPEG and WebP encoders write none.
    const out = format === "png" ? withColourChunks(encoded, readColourChunks(bytes)) : encoded;
    return { bytes: out, width, height, format };
  }

  private async tiles(bytes: Uint8Array, op: TilesOp, deadline: number) {
    const cut = async () => {
      const decoded = await this.step<DecodedImage>({ step: "decode", bytes }, deadline);
      const images = op.tiles.map((tile) => cropPixels(decoded, tile));
      return { images, hasAlpha: decoded.hasAlpha };
    };
    const { images, hasAlpha } = await cut();
    // Tiles stay PNG so they keep the source's colour profile (a Display P3 export's, say).
    const colour = readColourChunks(bytes);
    const encode = async (from: Pixels[]) => {
      const encoded = await this.step<Uint8Array[]>(
        { step: "encode", images: from, format: "png" },
        deadline
      );
      return encoded.map((out, i) => {
        const { width, height } = from[i];
        return { bytes: withColourChunks(out, colour), width, height };
      });
    };
    const tiles = await encode(images);
    const { maxBytes = Infinity } = op;
    for (const [i, { bytes: tile }] of tiles.entries()) {
      if (tile.length <= maxBytes) continue;
      const scale = Math.sqrt(maxBytes / tile.length) * 0.9;
      const scaled = (side: number) => Math.max(1, Math.round(side * scale));
      const target = { width: scaled(images[i].width), height: scaled(images[i].height) };
      [tiles[i]] = await encode([await this.resize(images[i], target, hasAlpha, deadline)]);
    }
    return { tiles };
  }

  private async resize(
    { rgba, width, height }: Pixels,
    target: { width: number; height: number },
    premultiply: boolean,
    deadline: number
  ): Promise<Pixels> {
    const { width: targetWidth, height: targetHeight } = target;
    const message = { rgba, width, height, targetWidth, targetHeight, premultiply };
    return {
      rgba: await this.step<Uint8Array>({ step: "resize", ...message }, deadline),
      ...target,
    };
  }

  private timeLeft(deadline: number): number {
    const left = deadline - Date.now();
    if (left > 0) return left;
    throw this.timeoutError();
  }

  private timeoutError(): Error {
    return new Error(
      `Image processing took longer than ${seconds(this.timeoutMs)} seconds and was stopped. Try a smaller size, a crop, or a smaller image.`
    );
  }

  /**
   * Waits for the last helper's process to exit: two alive at once would hold their memory
   * together. Past the grace this call fails, and later ones wait for that process again.
   */
  private async previousExited(deadline: number): Promise<void> {
    const wait = Math.min(this.timeLeft(deadline), this.exitGraceMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>((done) => (timer = setTimeout(() => done(true), wait)));
    const isLate = await Promise.race([this.lastExit, late]);
    clearTimeout(timer);
    this.timeLeft(deadline);
    if (isLate) {
      throw new Error(
        `The previous image helper has not exited after ${seconds(this.exitGraceMs)} seconds, so this image was not started: two would hold their memory at once. Try again in a moment; if this keeps happening, restart the relay.`
      );
    }
  }

  /** Forks a fresh helper, sends it one message and waits for its answer. */
  private async step<T>(message: WorkerRequest, deadline: number): Promise<T> {
    await this.previousExited(deadline);
    const left = this.timeLeft(deadline);
    let helper: HelperLike;
    try {
      helper = this.spawn();
    } catch (error) {
      throw startError(error);
    }
    let markExited!: () => void;
    this.lastExit = new Promise<void>((done) => (markExited = done));
    helper.on("exit", markExited);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        let settled = false;
        const abort = (error: Error) => {
          if (settled) return;
          settled = true;
          try {
            helper.kill();
          } catch {
            // Already gone.
          }
          reject(error);
        };
        timer = setTimeout(() => abort(this.timeoutError()), left);
        this.abortCurrent = abort;
        helper.on("message", (reply?: { result?: T; error?: string }) => {
          settled = true;
          if (typeof reply?.error === "string") reject(new Error(reply.error));
          else resolve(reply?.result as T);
        });
        // An exit can arrive before the last message is read; the closed channel is the end.
        helper.on("disconnect", () => {
          settled = true;
          reject(new Error(HELPER_STOPPED));
        });
        helper.on("error", (error) => {
          // One that never started has no process, and sends no "exit".
          if (helper.pid === undefined) markExited();
          abort(startError(error));
        });
        try {
          helper.send(message, (error) => error && abort(startError(error)));
        } catch (error) {
          abort(startError(error));
        }
      });
    } finally {
      clearTimeout(timer);
      this.abortCurrent = undefined;
    }
  }
}

/** Refusals that need only the file's header, so no helper starts for them. */
function refuseEarly(bytes: Uint8Array, op: ImageOp): void {
  if (headerFormat(bytes) === "gif") throw new Error(GIF_REFUSAL);
  const size = readImageSize(bytes);
  if (!size) return;
  const { width, height } = size;
  if (isOverSourceLimit(width, height)) {
    throw new Error(
      `This image is ${width}×${height} px (${millionPixels(width * height)} million pixels), too large to decode: the relay handles up to 32,767 px on a side and 40 million pixels. Use a smaller scale or a smaller part of it.`
    );
  }
  if (op.kind !== "transform" || !op.inline) return;
  const from = op.crop ? clampCrop(op.crop, width, height) : size;
  const target = targetSize(from.width, from.height, op);
  checkInlineSide(target.width, target.height);
}

export const imageRunner = new ImageRunner();
