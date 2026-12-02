import { LayerNode, PlainLayerNode } from "../types";
import { traverseAsync } from "../utils";
import { deadlinePassed, type RetryTally } from "./images";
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
      // Past the import's deadline, every remaining layer is skipped: no upload, no node.
      if (deadlinePassed(tally)) return;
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
