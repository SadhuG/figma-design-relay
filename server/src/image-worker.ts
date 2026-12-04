/**
 * The image helper's entry. `image-runner.ts` forks one of these per step: it handles exactly one
 * message, answers `{ result }` or `{ error }`, and exits once the answer is flushed, so the
 * codecs' peak memory goes back to the system.
 */
import {
  decodeImage,
  encodeFailure,
  encodePixels,
  prepareCodecs,
  reasonText,
  resizeFailure,
  resizePixels,
} from "./image-codecs.js";
import type { OutFormat } from "./image-math.js";

export type WorkerRequest =
  | { step: "decode"; bytes: Uint8Array }
  | {
      step: "resize";
      rgba: Uint8Array;
      width: number;
      height: number;
      targetWidth: number;
      targetHeight: number;
      premultiply: boolean;
    }
  | {
      step: "encode";
      images: Array<{ rgba: Uint8Array; width: number; height: number }>;
      format: OutFormat;
      quality?: number;
    };

async function handle(message: WorkerRequest): Promise<unknown> {
  await prepareCodecs(message.step);
  switch (message.step) {
    case "decode":
      return decodeImage(message.bytes);
    case "resize":
      return resizePixels(
        message.rgba,
        message.width,
        message.height,
        message.targetWidth,
        message.targetHeight,
        message.premultiply
      ).catch((error) => {
        throw resizeFailure(error);
      });
    case "encode": {
      const out: Uint8Array[] = [];
      for (const image of message.images) {
        try {
          out.push(
            await encodePixels(
              image.rgba,
              image.width,
              image.height,
              message.format,
              message.quality
            )
          );
        } catch (error) {
          throw encodeFailure(message.format, error);
        }
      }
      return out;
    }
    default:
      throw new Error("The image helper got a step it does not know.");
  }
}

// If the relay goes away, so does the helper.
process.on("disconnect", () => process.exit(0));

process.once("message", async (message: WorkerRequest) => {
  let reply: { result: unknown } | { error: string };
  try {
    reply = { result: await handle(message) };
  } catch (error) {
    reply = { error: reasonText(error) || "The image helper failed." };
  }
  if (!process.send) process.exit(0);
  process.send(reply, () => process.exit(0));
});
