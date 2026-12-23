import { recordOutcome } from "./call-record.js";
import type { ErrorKind } from "./history.js";
import { ImageCache, type ImageResize, type ResolvedImageSource } from "./image-cache.js";
import { oversizeRefusal, prepareImage } from "./image-prepare.js";
import type { ImageRunner } from "./image-runner.js";
import type { Node } from "./node.js";
import { errorText } from "./types.js";
import type { BridgeResponse } from "./types.js";

/** The plugin's code for a hash Figma no longer knows: nothing was edited. */
const IMAGE_MISSING = "image-missing";

/** Waits for another call's upload and hash placements, together, before sending the bytes. */
const MAX_HASH_PASSES = 6;

const UNKNOWN_OUTCOME =
  "The image may or may not have been placed: the call reached the relay, but no answer came back from Figma, so the bytes were not sent again. Before retrying, check the target (get_node on targetNodeId, or get_screenshot of the parent or page) so a retry doesn't add a second image.";

export interface ImageCall {
  image: ResolvedImageSource;
  /** The connected file, when its plugin and leader take hashes: else every call sends bytes. */
  scope: string | undefined;
  fileKey: string | undefined;
  params: Record<string, unknown>;
  downscale: boolean;
}

/**
 * Sends create_image, uploading each source once per file. This process remembers its own hashes;
 * one that went stale is answered `image-missing`, and the bytes follow.
 */
export class ImageSender {
  readonly cache = new ImageCache();
  /** Uploads in flight: a call for the same image and file waits for the first one's hash. */
  private readonly uploads = new Map<string, Promise<unknown>>();

  constructor(
    private readonly node: Node,
    private readonly runner: Pick<ImageRunner, "run">
  ) {}

  async send(call: ImageCall): Promise<BridgeResponse> {
    return refuseStrayRectangle(call.params.targetNodeId, await this.place(call));
  }

  private async place(call: ImageCall): Promise<BridgeResponse> {
    const { cache, uploads } = this;
    const { image, scope, downscale } = call;
    let prepared: ReturnType<typeof prepareImage> | undefined;
    const upload = async (reused?: boolean): Promise<BridgeResponse> => {
      prepared ??= prepareImage(image, { downscale, runner: this.runner });
      const { base64, resize } = await prepared;
      const params = { ...call.params, imageBase64: base64 };
      const resp = await this.node.sendWithParams("create_image", undefined, params, call.fileKey);
      return this.remember(call, resp, resize, reused);
    };
    if (scope === undefined) return upload();

    const inFlight = `${scope}\n${image.key}`;
    let missing = false;
    for (let pass = 0; pass < MAX_HASH_PASSES; pass++) {
      const pending = uploads.get(inFlight);
      if (pending) {
        await pending;
        continue;
      }
      const entry = cache.entry(scope, image.key);
      // Checked and claimed with no await between, so one waiting call uploads for the rest.
      if (!entry) {
        const lead = upload(missing ? false : undefined).finally(() => uploads.delete(inFlight));
        uploads.set(
          inFlight,
          lead.catch(() => undefined)
        );
        return lead;
      }
      if (entry.resize && !downscale) throw oversizeRefusal(entry.resize.originalSize, false);
      const placed = await this.placeHash(call, entry.hash);
      if (placed === "refused") return upload(false);
      if (placed !== IMAGE_MISSING) {
        return placed.error ? placed : this.remember(call, placed, entry.resize, true);
      }
      // By generation: another call may have stored a fresh upload, even under the same hash.
      cache.forgetEntry(scope, image.key, entry.generation);
      missing = true;
    }
    return upload(false);
  }

  /** Keep the answer's hash, and add what the relay did when it reused or shrank the image. */
  private remember(
    { scope, image }: ImageCall,
    resp: BridgeResponse,
    resize?: ImageResize,
    reused?: boolean
  ): BridgeResponse {
    if (!resp.data || typeof resp.data !== "object") return resp;
    const { imageHash } = resp.data as { imageHash?: unknown };
    if (typeof imageHash === "string" && imageHash && scope !== undefined) {
      this.cache.set(scope, image.key, imageHash, resize);
    }
    if (reused === undefined && !resize) return resp;
    const how = reused === undefined ? {} : { reused };
    return { ...resp, data: { ...resp.data, ...how, ...resize } };
  }

  /**
   * One hash placement, sent unrecorded so the call counts once: its outcome is recorded here, or
   * by the bytes that follow a refusal made before any edit.
   */
  private async placeHash(
    { params, fileKey }: ImageCall,
    imageHash: string
  ): Promise<BridgeResponse | typeof IMAGE_MISSING | "refused"> {
    // A leader returns the plugin's error and throws its own, tagged with a kind; a follower
    // throws both.
    try {
      const resp = await this.node.sendWithParams(
        "create_image",
        undefined,
        { ...params, imageHash },
        fileKey,
        { record: false }
      );
      if (resp.error !== undefined && resp.code === IMAGE_MISSING) return IMAGE_MISSING;
      recordOutcome(resp.error);
      return resp;
    } catch (err) {
      const { errorKind, code } = (err ?? {}) as { errorKind?: ErrorKind; code?: unknown };
      if (code === IMAGE_MISSING) return IMAGE_MISSING;
      if (errorKind === "validation") return "refused";
      recordOutcome(errorText(err), errorKind && { errorKind });
      if (errorKind === "timeout" || errorKind === "not-connected") {
        throw new Error(`${errorText(err)}\n\n${UNKNOWN_OUTCOME}`);
      }
      throw err;
    }
  }
}

/**
 * The last guard for a plugin that misreported its version: one from before `targetNodeId`
 * ignores it and makes a new rectangle, so the answer must describe the node that was asked for.
 */
function refuseStrayRectangle(target: unknown, resp: BridgeResponse): BridgeResponse {
  if (typeof target !== "string" || resp.error) return resp;
  const { nodeId, nodeType } = (resp.data ?? {}) as { nodeId?: unknown; nodeType?: unknown };
  if (typeof nodeType === "string" && nodeId === target) return resp;
  const stray = typeof nodeId === "string" ? nodeId : "unknown";
  return {
    ...resp,
    error: `This file's relay plugin is too old to fill an existing layer, so it created a new rectangle (${stray}) instead of filling ${target}. Delete that rectangle, then relaunch or update the relay plugin in Figma and try again.`,
  };
}
