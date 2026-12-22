import { serializePaints } from "../appearance/paints";
import { runBatch } from "../batch";
import { getSceneNodeById } from "../figma/lookup";
import type { OperationInput } from "../registry";
import { newRetrySpend, retryTransient, uploadImage, withSpentRetries } from "../retry";

const decodeBase64ToBytes = (base64: string): Uint8Array => {
  try {
    return figma.base64Decode(base64);
  } catch {
    throw new Error("Invalid base64 image payload");
  }
};

export const setImageFill = async ({ nodeIds, params }: OperationInput<"set_image_fill">) => {
  const toolName = "set_image_fill";
  const scaleMode = params.scaleMode ?? "FILL";
  if (nodeIds.length === 0) {
    throw new Error(`nodeIds is required for ${toolName}`);
  }
  const bytes = decodeBase64ToBytes(params.imageBase64);
  // Figma's upload can hit a connection blip: retried as create_image does.
  const spend = newRetrySpend();
  const { image } = (
    await retryTransient(() => uploadImage((b) => figma.createImage(b), bytes), { spend }).catch(
      (error: unknown) => {
        throw withSpentRetries(error, spend);
      }
    )
  ).value;

  return runBatch(toolName, nodeIds, async (nodeId) => {
    const node = await getSceneNodeById(nodeId);
    if (!("fills" in node)) {
      throw new Error(`Node does not support fills: ${node.id} (${node.type})`);
    }
    const previousFills = serializePaints(node.fills, { includeHidden: true });
    node.fills = [{ type: "IMAGE", imageHash: image.hash, scaleMode }];
    const [applied] = typeof node.fills === "symbol" ? [] : node.fills;
    if (applied?.type !== "IMAGE" || applied.imageHash !== image.hash) {
      throw new Error(`Figma did not confirm the image fill on ${node.id}`);
    }
    return {
      nodeId: node.id,
      nodeName: node.name,
      previousFills,
      imageHash: image.hash,
      scaleMode,
      verified: true,
    };
  });
};
