/** What one node says about itself, read without waiting; undefined when it has nothing to say. */
import { cellOf, gridOf } from "./grid-fields";
import { compact, fail, num, orNothing, pick, str, toHex } from "./util";

/** A Figma node, read for properties only some types have. */
export type Raw = Record<string, any>;

/** `figma.mixed` is a symbol. */
const unmix = (value: unknown): unknown => (typeof value === "symbol" ? "mixed" : value);

/** A kind Figma added after this was written: named, so that it is not taken for missing. */
const unknownKind = (type: string): Raw => ({ type, unsupported: true });

/** What each kind of paint says of itself, beyond the solid ones and gradients. */
const PAINT_FIELDS: Record<string, string[]> = {
  IMAGE: ["scaleMode", "imageHash", "imageTransform"],
  VIDEO: ["scaleMode", "videoHash", "videoTransform"],
  PATTERN: [
    "sourceNodeId",
    "tileType",
    "scalingFactor",
    "spacing",
    "horizontalAlignment",
    "verticalAlignment",
  ],
  SHADER: ["id", "properties"],
};

/** What is bound inside a paint or effect: each field's variable id. */
const boundIn = ({ boundVariables }: Raw): Raw => {
  const ids = Object.entries((boundVariables ?? {}) as Raw).flatMap(([field, alias]) =>
    alias?.id ? [[field, alias.id]] : []
  );
  return ids.length > 0 ? { boundVariables: Object.fromEntries(ids) } : {};
};

const serializePaint = (paint: Paint): Raw => {
  if (paint.type === "SOLID") {
    return {
      type: "SOLID",
      color: toHex(paint.color),
      opacity: paint.opacity,
      // The node's own list of bound fills doesn't say which fill each belongs to.
      ...boundIn(paint),
    };
  }
  if ("gradientStops" in paint) {
    const gradientStops = paint.gradientStops.map(({ color, position }) => ({
      color: toHex(color),
      opacity: color.a,
      position,
    }));
    return { ...pick(paint, "type", "gradientTransform", "opacity"), gradientStops };
  }
  const fields = PAINT_FIELDS[paint.type];
  return fields ? pick(paint, "type", ...fields, "opacity") : unknownKind(paint.type);
};

/** Noise and texture sizes per axis, said only when the two differ. */
const unevenSize = ({ noiseSizeVector: size }: Raw): Raw =>
  size && size.x !== size.y ? { noiseSizeVector: pick(size, "x", "y") } : {};

const describeNoise = (effect: Raw): Raw => {
  const { noiseType, color, secondaryColor } = effect;
  // A multitone's own opacity takes the name, so its colour's goes by another.
  const opacity =
    noiseType === "MULTITONE"
      ? { colorOpacity: color.a, opacity: effect.opacity }
      : { opacity: color.a };
  return {
    type: "NOISE",
    noiseType,
    color: toHex(color),
    ...opacity,
    ...(secondaryColor && {
      secondaryColor: toHex(secondaryColor),
      secondaryOpacity: secondaryColor.a,
    }),
    ...pick(effect, "noiseSize", "density"),
    ...unevenSize(effect),
  };
};

const describeEffect = (effect: Raw): Raw => {
  switch (effect.type) {
    case "DROP_SHADOW":
    case "INNER_SHADOW":
      return {
        ...pick(effect, "type", "offset", "radius", "spread", "blendMode"),
        color: toHex(effect.color),
        opacity: effect.color.a,
        ...(effect.showShadowBehindNode === false && { showShadowBehindNode: false }),
      };
    case "LAYER_BLUR":
    case "BACKGROUND_BLUR":
      return effect.blurType === "PROGRESSIVE"
        ? pick(effect, "type", "blurType", "startRadius", "radius", "startOffset", "endOffset")
        : pick(effect, "type", "radius");
    case "NOISE":
      return describeNoise(effect);
    case "TEXTURE":
      return {
        ...pick(effect, "type", "noiseSize", "radius", "clipToShape"),
        ...unevenSize(effect),
      };
    case "GLASS":
      return pick(
        effect,
        "type",
        "radius",
        "depth",
        "refraction",
        "dispersion",
        "lightIntensity",
        "lightAngle"
      );
    case "SHADER":
      return compact(pick(effect, "type", "id", "properties"));
    default:
      return unknownKind(effect.type);
  }
};

/** Every effect, hidden ones included, in the shape `set_effects` takes back. */
export const serializeEffects = (effects: readonly Effect[]): Raw[] =>
  effects.map((effect: Raw) => ({
    ...describeEffect(effect),
    ...(effect.visible === false && { visible: false }),
    ...boundIn(effect),
  }));

/** The visible paints of a list. */
const shownPaints = (list: unknown): Raw[] | "mixed" => {
  if (typeof list === "symbol") return "mixed";
  return (Array.isArray(list) ? (list as Paint[]) : [])
    .filter((paint) => paint.visible !== false)
    .map(serializePaint);
};

/** Text styles that go out as they are, or as "mixed". */
const TEXT_STYLES =
  "fontSize fontWeight textDecoration textAlignHorizontal textAlignVertical textAutoResize";

export const textStyles = (node: Raw): Raw => {
  const measure = (value: Raw | symbol) =>
    typeof value === "symbol" ? "mixed" : compact({ value: value.value, unit: value.unit });
  const { family, style } =
    typeof node.fontName === "symbol" ? { family: "mixed", style: "mixed" } : (node.fontName ?? {});
  return {
    ...Object.fromEntries(TEXT_STYLES.split(" ").map((key) => [key, unmix(node[key])])),
    fontFamily: family,
    fontStyle: style,
    lineHeight: measure(node.lineHeight),
    letterSpacing: measure(node.letterSpacing),
  };
};

/** The same for any node, when it has them. */
const PLAIN_STYLES =
  "opacity blendMode visible strokeWeight strokeAlign cornerRadius clipsContent".split(" ");

export const serializeStyles = (node: Raw): Raw => {
  const styles: Raw = {};
  for (const key of PLAIN_STYLES) if (key in node) styles[key] = unmix(node[key]);
  for (const key of ["fills", "strokes"]) {
    if (key in node) styles[key] = shownPaints(node[key]);
  }
  if (node.dashPattern?.length > 0) styles.dashPattern = [...node.dashPattern];
  if (node.effects?.length > 0) styles.effects = serializeEffects(node.effects);
  if ("topLeftRadius" in node) {
    const radii = {
      topLeft: node.topLeftRadius,
      topRight: node.topRightRadius,
      bottomRight: node.bottomRightRadius,
      bottomLeft: node.bottomLeftRadius,
    };
    if (new Set(Object.values(radii)).size > 1) styles.cornerRadii = radii;
  }
  if (node.cornerSmoothing > 0) styles.cornerSmoothing = node.cornerSmoothing;
  if (node.layoutMode === "GRID") {
    // Its itemSpacing, wrap and axis alignments do nothing.
    styles.autoLayout = {
      direction: "GRID",
      primaryAxisSizing: node.primaryAxisSizingMode,
      counterAxisSizing: node.counterAxisSizingMode,
      grid: gridOf(node),
    };
  } else if ("layoutMode" in node && node.layoutMode !== "NONE") {
    styles.autoLayout = {
      direction: node.layoutMode,
      gap: node.itemSpacing,
      primaryAxisAlign: node.primaryAxisAlignItems,
      counterAxisAlign: node.counterAxisAlignItems,
      primaryAxisSizing: node.primaryAxisSizingMode,
      counterAxisSizing: node.counterAxisSizingMode,
      wrap: node.layoutWrap,
      counterAxisSpacing: node.counterAxisSpacing,
    };
  }
  const { paddingTop: top, paddingRight: right, paddingBottom: bottom, paddingLeft: left } = node;
  if ([top, right, bottom, left].some((side) => side > 0)) {
    styles.padding = { top, right, bottom, left };
  }
  if ("rotation" in node && node.rotation !== 0) styles.rotation = node.rotation;
  if ("constraints" in node) styles.constraints = pick(node.constraints, "horizontal", "vertical");
  return styles;
};

/** Each layout property: its name in the reply, and the default that goes unsaid. */
const LAYOUT: ReadonlyArray<[from: string, to: string, unsaid: string | number]> = [
  ["layoutSizingHorizontal", "sizingHorizontal", "FIXED"],
  ["layoutSizingVertical", "sizingVertical", "FIXED"],
  ["layoutGrow", "grow", 0],
  ["layoutAlign", "align", "INHERIT"],
  ["layoutPositioning", "positioning", "AUTO"],
];

/** Hug, fill and grow intent, the min-max constraints, and the layer's cell in a grid. */
export const serializeLayoutIntent = (node: Raw): Raw | undefined => {
  const intent: Raw = {};
  for (const [from, to, unsaid] of LAYOUT) {
    if (typeof node[from] === typeof unsaid && node[from] !== unsaid) intent[to] = node[from];
  }
  if (node.itemReverseZIndex === true) intent.reverseZIndex = true;
  for (const key of ["minWidth", "maxWidth", "minHeight", "maxHeight"]) {
    if (typeof node[key] === "number") intent[key] = node[key];
  }
  const grid = cellOf(node);
  if (grid) intent.grid = grid;
  return orNothing(intent);
};

const listOf = (value: unknown): any[] => (Array.isArray(value) ? value : []);

/** One summary per entry, without its empty fields; undefined for no entries. */
const summarise = (value: unknown, describe: (entry: Raw) => Raw): Raw[] | undefined =>
  orNothing(listOf(value).map((entry) => compact(describe(entry))));

/** Prototyping reactions, down to trigger and destination. */
export const serializeReactions = (node: Raw): Raw[] | undefined =>
  summarise(node.reactions, ({ trigger, actions }) => ({
    trigger: trigger?.type || undefined,
    actions: listOf(actions).map(({ type, destinationId, navigation }) =>
      compact({
        type: type ?? "UNKNOWN",
        destinationId: destinationId || undefined,
        navigation: navigation || undefined,
      })
    ),
  }));

/** A designer's Dev Mode notes and the property types they pinned. */
export const serializeAnnotations = (node: Raw): Raw[] | undefined =>
  summarise(node.annotations, ({ label, properties }) => {
    const types = listOf(properties).flatMap(({ type }) => str(type) ?? []);
    return { label: label || undefined, properties: orNothing(types) };
  });

/** How the designer intends this node to be exported. */
export const serializeExportSettings = (node: Raw): Raw[] | undefined =>
  summarise(node.exportSettings, ({ format, suffix, constraint }) => ({
    format: format || undefined,
    suffix: suffix || undefined,
    constraint: constraint?.type ? { type: constraint.type, value: constraint.value } : undefined,
  }));

/** The render bounds, only when effects or overflow push them past the bounding box. */
export const serializeRenderBounds = (node: Raw): Raw | undefined => {
  const { absoluteRenderBounds: render, absoluteBoundingBox: box } = node;
  const keys = ["x", "y", "width", "height"];
  const wider = render && keys.some((key) => render[key] !== box?.[key]);
  return wider ? pick(render, ...keys) : undefined;
};

/**
 * The node that owns `componentPropertyDefinitions`, or null when the node is no component:
 * reading them from a variant (a COMPONENT in a COMPONENT_SET) throws.
 */
const componentPropertyOwner = (node: Raw): Raw | null => {
  if (node.type === "COMPONENT_SET") return node;
  if (node.type !== "COMPONENT") return null;
  return node.parent?.type === "COMPONENT_SET" ? node.parent : node;
};

/** A component's key, description, own variant values and property definitions, those it has. */
export const serializeComponentIdentity = (node: Raw): Raw | undefined => {
  const owner = componentPropertyOwner(node);
  if (!owner) return undefined;
  const propertyDefinitions = orNothing(owner.componentPropertyDefinitions ?? {});
  // Named only when the definitions came from a parent set rather than the node.
  const propertyOwnerId = propertyDefinitions && owner.id !== node.id ? owner.id : undefined;
  return orNothing(
    compact({
      key: node.key || undefined,
      description: node.description?.trim() ? node.description : undefined,
      variantProperties: owner.id !== node.id ? (node.variantProperties ?? undefined) : undefined,
      propertyDefinitions,
      propertyOwnerId,
    })
  );
};

/**
 * An instance's main component and set properties, or undefined when it has neither. A variant's
 * own name is its property string ("Size=M"), so its set's name, id and description help out.
 */
export const serializeInstanceIdentity = async (instance: Raw): Promise<Raw | undefined> => {
  const main: Raw | null = await instance.getMainComponentAsync();
  const componentProperties = orNothing(instance.componentProperties ?? {});
  if (!main) return componentProperties && { componentProperties };
  const { id, key, name, parent } = main;
  const set = parent?.type === "COMPONENT_SET" && typeof parent.name === "string" ? parent : null;
  const mainComponent = compact({
    id,
    key,
    name,
    remote: main.remote || undefined,
    setId: set?.id || undefined,
    setName: set?.name,
    description: [main.description, parent?.description].find((text) => text?.trim()),
  });
  return compact({ mainComponent, componentProperties });
};

/**
 * Describes a component for authoring a Code Connect mapping. A variant's mapping targets its set.
 * @param mainComponentId - For an instance, the component the refusal says to pass instead.
 */
export const describeForCodeConnect = (node: Raw, mainComponentId?: string): Raw => {
  const owner = componentPropertyOwner(node);
  if (!owner) {
    return fail(
      node.type === "INSTANCE"
        ? `Node ${node.id} is an INSTANCE. Code Connect maps components — pass its main component${mainComponentId ? ` (${mainComponentId})` : ""} instead.`
        : `Node ${node.id} is a ${node.type}, not a COMPONENT or COMPONENT_SET. Code Connect maps components; pass the main component.`
    );
  }
  const propertyDefinitions: Raw = owner.componentPropertyDefinitions ?? {};
  return {
    ...pick(owner, "id", "name", "type", "key"),
    propertyDefinitions,
    variantAxes: Object.entries(propertyDefinitions)
      .filter(([, { type }]) => type === "VARIANT")
      .map(([name, { variantOptions = [] }]) => ({ name, options: variantOptions })),
    ...compact({
      description: owner.description || undefined,
      selectedVariant: owner.id !== node.id ? pick(node, "id", "name") : undefined,
    }),
  };
};

const textOf = (node: Raw): string | undefined => str(node.text?.characters);

/** The attached node's id, or null when the endpoint floats free. */
const endpointId = (end?: Raw): string | null => str(end?.endpointNodeId) ?? null;

/** A FigJam node's own fields, or undefined when it is no FigJam type. */
export const serializeFigJamNode = (node: Raw): Raw | undefined => {
  switch (node.type) {
    case "STICKY":
      return compact({
        text: textOf(node),
        authorName: node.authorVisible === true ? str(node.authorName) : undefined,
      });
    case "CONNECTOR":
      return compact({
        connector: {
          from: endpointId(node.connectorStart),
          to: endpointId(node.connectorEnd),
          lineType: str(node.connectorLineType),
        },
        text: textOf(node),
      });
    case "SHAPE_WITH_TEXT":
      return compact({ text: textOf(node), shapeType: str(node.shapeType) });
    case "CODE_BLOCK":
      return compact({ text: str(node.code), codeLanguage: str(node.codeLanguage) });
    case "TABLE": {
      const { numRows, numColumns } = node;
      if (!node.cellAt || !num(numRows) || !num(numColumns)) return {};
      const range = (length: number) => Array.from({ length }, (_, i) => i);
      const cell = (row: number, column: number) => textOf(node.cellAt(row, column)) ?? "";
      return { table: range(numRows).map((row) => range(numColumns).map((col) => cell(row, col))) };
    }
    default:
      return undefined;
  }
};
