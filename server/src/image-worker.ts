/**
 * The image helper's entry. `image-runner.ts` forks one of these per step: it handles exactly one
 * message, answers `{ result }` or `{ error }`, and exits once the answer is flushed, so the
 * codecs' peak memory goes back to the system.
 */
import { decodeImage, encodePixels, loadCodecs, reasonText, resizePixels } from "./image-codecs.js";
import type { OutFormat, Pixels } from "./image-math.js";

export type WorkerRequest =
  | { step: "decode"; bytes: Uint8Array }
  | ({
      step: "resize";
      targetWidth: number;
      targetHeight: number;
      premultiply: boolean;
    } & Pixels)
  | { step: "encode"; images: Pixels[]; format: OutFormat; quality?: number };

async function handle(message: WorkerRequest): Promise<unknown> {
  const codecs = await loadCodecs(message.step);
  switch (message.step) {
    case "decode":
      return decodeImage(codecs, message.bytes);
    case "resize": {
      const { targetWidth: width, targetHeight: height, premultiply } = message;
      return resizePixels(codecs, message, { width, height }, premultiply);
    }
    case "encode": {
      const out: Uint8Array[] = [];
      for (const image of message.images) {
        out.push(await encodePixels(codecs, image, message.format, message.quality));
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
  const reply = await handle(message).then(
    (result) => ({ result }),
    (error) => ({ error: reasonText(error) || "The image helper failed." })
  );
  if (!process.send) process.exit(0);
  process.send(reply, () => process.exit(0));
});
