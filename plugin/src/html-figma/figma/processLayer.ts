import { checkDeadline, processImages, type RetryTally } from "./images";
import { getMatchingFont } from "./getFont";
import { assign } from "./helpers";
import { LayerNode, PlainLayerNode, WithRef } from "../types";

/**
 * The nodes `createNodeFromLayer` produces all support `resize`; `SceneNode` as
 * a whole does not (a StickyNode has no `resize`), so narrow to what callers
 * actually pass.
 */
type CreatedLayerNode = NonNullable<ReturnType<typeof createNodeFromLayer>>;

const processDefaultElement = (layer: LayerNode, node: CreatedLayerNode): CreatedLayerNode => {
  node.x = layer.x as number;
  node.y = layer.y as number;
  // FigJam's StickyNode is a SceneNode with no `resize`, so having a node is not
  // enough to size it. Local edit to vendored code -- reapply when re-vendoring.
  if ("resize" in node) {
    node.resize(layer.width || 1, layer.height || 1);
  }
  assign(node, layer);
  // rects.push(frame);
  return node;
};

const createNodeFromLayer = (layer: LayerNode) => {
  if (layer.type === "FRAME" || layer.type === "GROUP") {
    return figma.createFrame();
  }

  if (layer.type === "SVG" && layer.svg) {
    return figma.createNodeFromSvg(layer.svg);
  }

  if (layer.type === "RECTANGLE") {
    return figma.createRectangle();
  }

  if (layer.type === "TEXT") {
    return figma.createText();
  }

  if (layer.type === "COMPONENT") {
    return figma.createComponent();
  }
};

const SIMPLE_TYPES = ["FRAME", "GROUP", "SVG", "RECTANGLE", "COMPONENT"];

export const processLayer = async (
  layer: PlainLayerNode,
  parent: WithRef<LayerNode> | null,
  baseFrame: PageNode | FrameNode,
  tally?: RetryTally
) => {
  const parentFrame = (parent?.ref as FrameNode) || baseFrame;

  if (typeof layer.x !== "number" || typeof layer.y !== "number") {
    throw Error("Layer coords not defined");
  }

  // Upload the layer's image fills before creating it: a new node sits on the current page until
  // it is appended into the wrapper, so one made before the deadline passed mid-upload would be
  // left behind outside the import. Any layer's fills can hold images (an <img> becomes a FRAME).
  await processImages(layer, tally);

  // A text layer's font is found and loaded (raced against the deadline) before its node
  // exists, so a late font leaves no text node behind. Local edit to vendored code.
  const font =
    layer.type === "TEXT" && layer.fontFamily
      ? await getMatchingFont(layer.fontFamily, layer.fontWeight, tally)
      : undefined;

  // Every await is behind us: one deadline check, then this layer's canvas changes, with no
  // await in between. The check stops a layer from STARTING after the deadline; one that has
  // started finishes as a whole, so nothing is left half-made.
  checkDeadline(tally);
  const node = createNodeFromLayer(layer);

  if (!node) {
    throw Error(`${layer.type} not implemented`);
  }

  if (SIMPLE_TYPES.includes(layer.type as string)) {
    parentFrame.appendChild(processDefaultElement(layer, node));
  }
  // @ts-expect-error
  layer.ref = node;

  if (layer.type === "TEXT") {
    const text = node as TextNode;

    if (font) {
      text.fontName = font;

      delete layer.fontFamily;
    }
    // Consumed above. TextNode.fontWeight is derived from fontName and
    // read-only, so leaving it here would only make assign() warn.
    delete layer.fontWeight;

    assign(text, layer);
    text.resize(layer.width || 1, layer.height || 1);

    text.textAutoResize = "HEIGHT";

    let adjustments = 0;
    if (layer.lineHeight) {
      text.lineHeight = layer.lineHeight;
    }
    // Adjust text width
    while (typeof layer.height === "number" && text.height > layer.height) {
      if (adjustments++ > 5) {
        console.warn("Too many font adjustments", text, layer);

        break;
      }

      try {
        text.resize(text.width + 1, text.height);
      } catch (err) {
        console.warn("Error on resize text:", layer, text, err);
      }
    }

    parentFrame.appendChild(text);
  }

  return node;
};
