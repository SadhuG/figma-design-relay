import { previousPaintFields, snapshotPaints } from "../appearance/fills";
import { runBatch } from "../batch";
import { getSceneNodeById } from "../figma/lookup";
import type { OperationInput } from "../registry";
import { newRetrySpend, retryTransient, withSpentRetries } from "../retry";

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
  const upload = async () => {
    const image = figma.createImage(bytes);
    // Figma reports a failed upload here, not from createImage.
    await image.getSizeAsync();
    return image;
  };
  const image = await retryTransient(upload, spend).catch((error: unknown) => {
    throw withSpentRetries(error, spend);
  });

  return runBatch(toolName, nodeIds, async (nodeId) => {
    const node = await getSceneNodeById(nodeId);
    if (!("fills" in node)) {
      throw new Error(`Node does not support fills: ${node.id} (${node.type})`);
    }
    const previous = snapshotPaints(node, "fill");
    node.fills = [{ type: "IMAGE", imageHash: image.hash, scaleMode }];
    const [applied] = typeof node.fills === "symbol" ? [] : node.fills;
    if (applied?.type !== "IMAGE" || applied.imageHash !== image.hash) {
      throw new Error(`Figma did not confirm the image fill on ${node.id}`);
    }
    return {
      nodeId: node.id,
      nodeName: node.name,
      ...previousPaintFields(previous, "previousFills"),
      imageHash: image.hash,
      scaleMode,
      verified: true,
    };
  });
};
