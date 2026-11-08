import { LayerNode, PlainLayerNode } from "../types";
import { traverseAsync } from "../utils";
import type { RetryTally } from "./images";
import { processLayer } from "./processLayer";

interface LayerCbArgs {
  node: SceneNode;
  layer: LayerNode;
  parent: LayerNode | null;
}

export async function addLayersToFrame(
  layers: PlainLayerNode[],
  baseFrame: PageNode | FrameNode,
  onLayerProcess?: (args: LayerCbArgs) => void,
  tally?: RetryTally
) {
  for (const rootLayer of layers) {
    await traverseAsync(rootLayer, async (layer, parent) => {
      try {
        const node = await processLayer(layer, parent, baseFrame, tally);

        onLayerProcess?.({ node, layer, parent });
      } catch (err) {
        console.warn("Error on layer:", layer, err);
      }
    });
  }
}

export * from "./getFont";
export * from "./dropOffset";
