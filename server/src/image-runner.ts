/**
 * Runs image work in short-lived helper processes, one per step (decode, resize, encode). The
 * WebAssembly codecs keep their peak memory until their process ends, so a fresh helper per step
 * hands it back each time. Cropping, sizing and the size limits happen here, in the relay.
 */
import { fork, type ForkOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  checkInlineSide,
  checkResultSize,
  clampCrop,
  cropPixels,
  GIF_REFUSAL,
  isOverSourceLimit,
  millionPixels,
  sniffFormat,
  targetSize,
  type CropRect,
  type OutFormat,
} from "./image-math.js";
import { readImageSize } from "./image-size.js";
import { readColourChunks, withColourChunks } from "./png-colour.js";
import type { DecodedImage } from "./image-codecs.js";
import type { WorkerRequest } from "./image-worker.js";

export type ImageOp =
  | { kind: "info" }
  | {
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
  | { kind: "tiles"; tiles: CropRect[]; maxBytes?: number };

export const IMAGE_TASK_TIMEOUT_MS = 150_000;

/**
 * How many process_image transforms may hold a place at once: the one running and the ones
 * waiting. Each holds its whole source (up to 64 MB) in the relay while it waits, so a burst past
 * this is refused before its source is loaded.
 */
export const MAX_IMAGE_JOBS = 3;

/** A held place in the runner's line; release it once the call is done, however it ended. */
export interface ImageSlot {
  release(): void;
}

export const imageBusy = (others: number) =>
  `The relay is busy with ${others} other images. Try again in a moment, once they finish.`;

/** The parts of a child process the runner uses; tests pass a fake. */
export interface HelperLike {
  /** The process id; undefined when the process never started. */
  readonly pid?: number;
  send(message: unknown, callback?: (error: Error | null) => void): unknown;
  on(event: "message", listener: (message: any) => void): unknown;
  on(event: "disconnect", listener: () => void): unknown;
  on(event: "exit", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(): unknown;
}

/**
 * The longest a step waits for a finished or killed helper to exit; past it the step fails, and
 * no helper is forked until that process has exited.
 */
export const HELPER_EXIT_GRACE_MS = 5_000;

const HELPER_STOPPED =
  "The image helper stopped while working on this image (it may have run out of memory). Try a smaller size or a crop.";

/**
 * Forks a helper. Its stdout goes to the relay's stderr (fd 2): the relay's own stdout is the MCP
 * channel, and the codecs print to stdout.
 */
export const HELPER_FORK_OPTIONS = {
  serialization: "advanced",
  stdio: ["ignore", 2, "inherit", "ipc"],
  windowsHide: true,
} as const;

export function forkHelper(file: string) {
  // windowsHide reaches spawn at runtime, but this @types/node leaves it off ForkOptions.
  const options: ForkOptions & { windowsHide: boolean } = {
    ...HELPER_FORK_OPTIONS,
    stdio: [...HELPER_FORK_OPTIONS.stdio],
  };
  return fork(file, [], options);
}

function realSpawn(): HelperLike {
  const here = import.meta.url;
  const file = here.endsWith(".ts") ? "./image-worker.ts" : "./image-worker.js";
  return forkHelper(fileURLToPath(new URL(file, here)));
}

export class ImageRunner {
  private readonly spawn: () => HelperLike;
  private readonly timeoutMs: number;
  private tail: Promise<unknown> = Promise.resolve();
  private abortCurrent: ((error: Error) => void) | undefined;
  private readonly maxJobs: number;
  private readonly exitGraceMs: number;
  private held = 0;
  /** Settles when the last forked helper's process has exited. */
  private lastExit: Promise<void> = Promise.resolve();

  constructor(
    opts: {
      spawn?: () => HelperLike;
      timeoutMs?: number;
      maxJobs?: number;
      /** How long a step waits for the previous helper to exit; short only in tests. */
      exitGraceMs?: number;
    } = {}
  ) {
    this.spawn = opts.spawn ?? realSpawn;
    this.timeoutMs = opts.timeoutMs ?? IMAGE_TASK_TIMEOUT_MS;
    this.maxJobs = opts.maxJobs ?? MAX_IMAGE_JOBS;
    this.exitGraceMs = opts.exitGraceMs ?? HELPER_EXIT_GRACE_MS;
  }

  /**
   * Takes one of the limited places for a transform, before its source is loaded; throws a
   * retryable busy error when all are held. Releasing twice frees only one place.
   */
  reserve(): ImageSlot {
    if (this.held >= this.maxJobs) throw new Error(imageBusy(this.held));
    this.held++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.held--;
      },
    };
  }

  /** One call at a time; the time limit counts from now, so a wait in line is part of it. */
  run<T>(bytes: Uint8Array, op: ImageOp): Promise<T> {
    // Reading a header takes no helper, so it never waits behind a running transform.
    if (op.kind === "info") return Promise.resolve().then(() => this.info(bytes) as T);
    const deadline = Date.now() + this.timeoutMs;
    const next = this.tail.then(() => this.execute(bytes, op, deadline));
    this.tail = next.catch(() => undefined);
    return next as Promise<T>;
  }

  /** Stops the helper that is running, if any. Nothing else keeps the process alive. */
  close(): void {
    this.abortCurrent?.(new Error("The image helper was stopped because the relay is closing."));
  }

  private info(bytes: Uint8Array) {
    const size = readImageSize(bytes);
    if (!size) {
      throw new Error(
        "This image format is not supported. process_image reads PNG, JPEG and WebP (and measures GIF). Convert the image first, then try again."
      );
    }
    return size;
  }

  private async execute(bytes: Uint8Array, op: ImageOp, deadline: number): Promise<unknown> {
    if (op.kind === "transform") return this.transform(bytes, op, deadline);
    if (op.kind === "tiles") return this.tiles(bytes, op, deadline);
    return this.info(bytes);
  }

  /**
   * Refusals that need only the file's header, so no helper starts for them. A source over the
   * decode limit is refused here for every caller (process_image, screenshot tiles and shrinks),
   * since decoding it is what costs the memory.
   */
  private refuseEarly(bytes: Uint8Array, op: ImageOp): void {
    if (sniffFormat(bytes) === "gif") throw new Error(GIF_REFUSAL);
    const size = readImageSize(bytes);
    if (size && isOverSourceLimit(size.width, size.height)) {
      throw new Error(
        `This image is ${size.width}×${size.height} px (${millionPixels(size.width * size.height)} million pixels), too large to decode: the relay handles up to 32,767 px on a side and 40 million pixels. Use a smaller scale or a smaller part of it.`
      );
    }
    if (op.kind !== "transform" || !op.inline) return;
    if (!size) return;
    let { width, height } = size;
    if (op.crop) {
      const rect = clampCrop(op.crop, width, height);
      width = rect.width;
      height = rect.height;
    }
    const target = targetSize(width, height, op);
    checkInlineSide(target.width, target.height);
  }

  private async transform(
    bytes: Uint8Array,
    op: Extract<ImageOp, { kind: "transform" }>,
    deadline: number
  ) {
    this.refuseEarly(bytes, op);
    const decoded = await this.step<DecodedImage>({ step: "decode", bytes }, deadline);
    const { width: sourceWidth, height: sourceHeight, hasAlpha } = decoded;
    const format = op.format ?? decoded.format;
    let rgba = decoded.rgba;
    let width = sourceWidth;
    let height = sourceHeight;
    (decoded as { rgba?: Uint8Array }).rgba = undefined;

    if (op.crop) {
      const rect = clampCrop(op.crop, width, height);
      const cut = cropPixels(rgba, width, height, rect);
      rgba = cut.rgba;
      width = cut.width;
      height = cut.height;
    }
    const target = targetSize(width, height, op);
    checkResultSize(target.width, target.height);
    if (target.width !== width || target.height !== height) {
      rgba = await this.step<Uint8Array>(
        {
          step: "resize",
          rgba,
          width,
          height,
          targetWidth: target.width,
          targetHeight: target.height,
          premultiply: hasAlpha,
        },
        deadline
      );
      width = target.width;
      height = target.height;
    }
    const [encoded] = await this.step<Uint8Array[]>(
      { step: "encode", images: [{ rgba, width, height }], format, quality: op.quality },
      deadline
    );
    // Only PNG to PNG keeps the colour profile; the JPEG and WebP encoders write none.
    const out = format === "png" ? withColourChunks(encoded, readColourChunks(bytes)) : encoded;
    return { bytes: out, width, height, format, sourceWidth, sourceHeight };
  }

  private async tiles(
    bytes: Uint8Array,
    op: Extract<ImageOp, { kind: "tiles" }>,
    deadline: number
  ) {
    this.refuseEarly(bytes, op);
    const decoded = await this.step<DecodedImage>({ step: "decode", bytes }, deadline);
    const images = op.tiles.map((tile) => {
      const rect = clampCrop(tile, decoded.width, decoded.height);
      return cropPixels(decoded.rgba, decoded.width, decoded.height, rect);
    });
    (decoded as { rgba?: Uint8Array }).rgba = undefined;

    // Tiles stay PNG so they keep the source's colour profile (a Display P3 export's, say).
    const colour = readColourChunks(bytes);
    const encoded = await this.step<Uint8Array[]>(
      { step: "encode", images, format: "png" },
      deadline
    );
    const tiles = encoded.map((out, i) => ({
      bytes: withColourChunks(out, colour),
      width: images[i].width,
      height: images[i].height,
    }));
    if (op.maxBytes === undefined) return { tiles };

    for (let i = 0; i < tiles.length; i++) {
      if (tiles[i].bytes.length <= op.maxBytes) continue;
      const scale = Math.sqrt(op.maxBytes / tiles[i].bytes.length) * 0.9;
      const { rgba, width, height } = images[i];
      const targetWidth = Math.max(1, Math.round(width * scale));
      const targetHeight = Math.max(1, Math.round(height * scale));
      const small = await this.step<Uint8Array>(
        {
          step: "resize",
          rgba,
          width,
          height,
          targetWidth,
          targetHeight,
          premultiply: decoded.hasAlpha,
        },
        deadline
      );
      const [again] = await this.step<Uint8Array[]>(
        {
          step: "encode",
          images: [{ rgba: small, width: targetWidth, height: targetHeight }],
          format: "png",
        },
        deadline
      );
      tiles[i] = {
        bytes: withColourChunks(again, colour),
        width: targetWidth,
        height: targetHeight,
      };
    }
    return { tiles };
  }

  /**
   * Waits for the last helper's process to exit, within the call's time limit and at most the
   * exit grace (`HELPER_EXIT_GRACE_MS`). Past the grace this call fails rather than fork beside a
   * process that may still live; the barrier stays, so each later call waits for it again.
   */
  private async previousExited(deadline: number, timeoutError: () => Error): Promise<void> {
    const wait = Math.min(deadline - Date.now(), this.exitGraceMs);
    if (wait <= 0) throw timeoutError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((done) => (timer = setTimeout(() => done("late"), wait)));
    const outcome = await Promise.race([this.lastExit.then(() => "exited" as const), late]);
    clearTimeout(timer);
    if (outcome === "exited") return;
    if (deadline - Date.now() <= 0) throw timeoutError();
    // Never fork while the old process may live: this call fails, and the barrier (lastExit)
    // stays until that process really exits, so later calls wait for it too.
    throw new Error(
      `The previous image helper has not exited after ${Math.max(1, Math.round(this.exitGraceMs / 1000))} seconds, so this image was not started: two would hold their memory at once. Try again in a moment; if this keeps happening, restart the relay.`
    );
  }

  /**
   * Forks a fresh helper, sends one message and waits for its answer. It forks only once the
   * previous helper's process has exited: a helper hands its codec memory back only when it ends,
   * so two must never be alive at once.
   */
  private async step<T>(message: WorkerRequest, deadline: number): Promise<T> {
    const timeoutError = () =>
      new Error(
        `Image processing took longer than ${Math.max(1, Math.round(this.timeoutMs / 1000))} seconds and was stopped. Try a smaller size, a crop, or a smaller image.`
      );
    await this.previousExited(deadline, timeoutError);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();

    return new Promise<T>((resolve, reject) => {
      let helper: HelperLike;
      try {
        helper = this.spawn();
      } catch (error) {
        reject(startError(error));
        return;
      }
      let markExited!: () => void;
      this.lastExit = new Promise<void>((done) => (markExited = done));
      helper.on("exit", () => markExited());
      let settled = false;
      const finish = (action: () => void, kill: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.abortCurrent === abort) this.abortCurrent = undefined;
        if (kill) {
          try {
            helper.kill();
          } catch {
            // already gone
          }
        }
        action();
      };
      const abort = (error: Error) => finish(() => reject(error), true);
      const timer = setTimeout(() => abort(timeoutError()), remaining);
      this.abortCurrent = abort;

      helper.on("message", (reply: { result?: T; error?: string }) => {
        if (reply && typeof reply.error === "string") {
          const text = reply.error;
          finish(() => reject(new Error(text)), false);
        } else {
          finish(() => resolve(reply?.result as T), false);
        }
      });
      // An exit can arrive before the last message is read; the closed channel is the end.
      helper.on("disconnect", () => finish(() => reject(new Error(HELPER_STOPPED)), false));
      helper.on("error", (error) => {
        // Only a helper that never started (no pid) is known to have no process: it sends no
        // "exit", so its error ends the wait. A started one is killed below, and the next helper
        // waits for its real exit (within the grace).
        if (helper.pid === undefined) markExited();
        finish(() => reject(startError(error)), true);
      });
      try {
        helper.send(message, (error) => {
          if (error) finish(() => reject(startError(error)), true);
        });
      } catch (error) {
        finish(() => reject(startError(error)), true);
      }
    });
  }
}

function startError(error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(
    `The image helper could not start (${reason}). Restart the relay and try again.`
  );
}

export const imageRunner = new ImageRunner();
