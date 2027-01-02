import { z } from "zod";
import type {
  Action,
  DirectionalTransition,
  Easing,
  Navigation,
  SceneNode,
  ShapeWithTextNode,
  SimpleTransition,
  Trigger,
  VariableBindableNodeField,
  VariableBindableTextField,
  VariableScope,
} from "@figma/plugin-typings/plugin-api-standalone.js";
import { BLANK_FILE_KEY, publicToolName } from "./types.js";

export const MAX_SVG_BYTES = 2 * 1024 * 1024;

// The field helpers are functions, not constants: one instance used twice in a tool would come out
// of tools/list as a `$ref`, which some clients can't follow.

type Words<S extends string> = S extends `${infer A} ${infer B}` ? A | Words<B> : S;

/** An enum from a space-separated list. */
const words = <S extends string>(list: S) =>
  z.enum(list.split(" ") as [Words<S>, ...Array<Words<S>>]);

const text = (about: string) => z.string().optional().describe(about);
const number = (about: string) => z.number().optional().describe(about);
const positive = (about: string) => z.number().positive().optional().describe(about);
const atLeast0 = (about: string) => z.number().min(0).optional().describe(about);
const zeroToOne = (about: string) => z.number().min(0).max(1).optional().describe(about);
const flag = (about: string) => z.boolean().optional().describe(about);
const choice = <S extends string>(list: S, about: string) => words(list).optional().describe(about);
const index = (about: string) => z.number().int().min(0).optional().describe(about);
const count = (max: number, about: string) =>
  z.number().int().min(1).max(max).optional().describe(about);
const record = () => z.record(z.unknown());
/** Reads round to a thousandth, so a smaller track would come back as 0. */
const inTrackRange = (size: number) => size >= 0.001 && size <= 1_000_000;
/** A grid's columns or rows. Figma takes 0 without a word and makes the track another size. */
const tracks = (about: string) =>
  z
    .array(
      z
        .union([z.number(), z.string()])
        .refine(
          (track) =>
            typeof track === "number"
              ? inTrackRange(track)
              : track === "hug" || (/^\d*\.?\d+fr$/.test(track) && inTrackRange(parseFloat(track))),
          {
            message:
              'A track is pixels (80), a flexible share ("1fr") or "hug". Sizes go from 0.001 to 1000000.',
          }
        )
    )
    .min(1)
    .max(100)
    .optional()
    .describe(about);

const color = () =>
  z
    .string()
    .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Color must be a hex value like '#FFAA00'");
const hex = (about: string) => color().optional().describe(about);

/** A node id: "4029:12345", or "I12740:17806;12740:17793" (and deeper) inside an instance. */
export const NODE_ID = /^(\d+:\d+|I\d+:\d+(;\d+:\d+)+)$/;
const id = () =>
  z
    .string()
    .regex(
      NODE_ID,
      "Node ID must use colon format, e.g. '4029:12345', or instance-child format 'I12740:17806;12740:17793'"
    );
const nodeId = (about: string) => id().describe(about);
const optionalId = (about: string) => id().optional().describe(about);
const nodeIds = (about: string, min = 1) => z.array(id()).min(min).describe(about);
const parentId = (what: string, kind = "") =>
  optionalId(`Optional parent node ID ${kind}to append the ${what} into`);
const parentOf = (what: string) => parentId(what, "(a section or frame) ");

const position = (suffix = "") => ({
  x: number(`Optional x position${suffix}`),
  y: number(`Optional y position${suffix}`),
});
const RELATIVE = ", relative to the parent";
const size = () => ({ width: positive("Optional width"), height: positive("Optional height") });
const sizePair = () => ({
  width: positive("Optional width; give height too"),
  height: positive("Optional height; give width too"),
});
const paint = (prefix: string, what: string) => ({
  [`${prefix}Hex`]: hex(`Optional ${what} color as hex`),
  [`${prefix}Opacity`]: zeroToOne(`Optional ${what} opacity from 0 to 1`),
});

const requestKey = () =>
  z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "A key you choose for this call. Repeating the same key with the same parameters returns the first call's answer (marked duplicate: true) without running it again, while the relay keeps that job. It forgets a key 30 minutes after the job ended, sooner in a file with over 1,000 finished jobs, and when the relay restarts; the same key then runs the call again, so first make sure the first run has ended, then inspect the file. Keys are per file: pass fileKey with it, so a retry reaches the same file; without fileKey, a key that another file's job holds is refused."
    );

/** A paged read's cursor, checked by the plugin. Its cap matches the plugin's MAX_CURSOR_CHARS. */
const cursor = (about: string) => z.string().min(1).max(16_384).optional().describe(about);

/** The `fields` filter of the JSON read tools; the server applies it to the reply. */
const fields = (hint: string) =>
  z
    .array(
      z
        .string()
        .min(1, "Each field name needs at least 1 character. Remove empty names from fields.")
        .max(64, "Each field name can be at most 64 characters. Shorten or remove the long name.")
    )
    .min(1, "fields needs at least one name. Omit fields to get the full reply.")
    .max(30, "fields lists at most 30 names. Keep the ones you need.")
    .optional()
    .describe(
      `Optional: keep only these keys (plus children) in the reply, at every depth, to make big reads smaller. Nested values are filtered by the same list, so for fills also list type and color, or each fill comes back empty. ${hint}`
    );

/** A tool's input: its fields, then the fileKey every tool that reaches Figma takes. */
const tool = <S extends z.ZodRawShape>(shape: S) =>
  z.object({
    ...shape,
    // A blank key is refused, never read as omitted, which could reach the only open file.
    fileKey: z
      .string()
      .refine((key) => key.trim() !== "", { message: BLANK_FILE_KEY })
      .optional()
      .describe(
        "The fileKey of the Figma file to query. Required when multiple files are connected. Use list_files to see connected files."
      ),
  });

// Rules over several fields, spread into `.refine(...)`.
type Fields = Record<string, unknown>;
type Rule = [
  check: (value: Fields) => boolean,
  message: string | { message: string; path?: string[] },
];

const ROUTING = ["nodeId", "nodeIds", "fileKey"];
const someProperty = (kind: string): Rule => [
  (value) =>
    Object.entries(value).some(([key, set]) => set !== undefined && !ROUTING.includes(key)),
  `At least one ${kind} must be provided`,
];
/** An opacity needs the colour it belongs to. The FigJam tools' refusals name the field too. */
const colorFor = (prefix: string, path?: "path"): Rule => [
  (value) => value[`${prefix}Opacity`] === undefined || value[`${prefix}Hex`] !== undefined,
  {
    message: `${prefix}Hex is required when ${prefix}Opacity is provided`,
    path: path && [`${prefix}Opacity`],
  },
];
const wholeSize: Rule = [
  (value) => (value.width === undefined) === (value.height === undefined),
  "width and height must be given together",
];

const refuse = (ctx: z.RefinementCtx, message: string, path?: string[]): void =>
  ctx.addIssue({ code: "custom", message, path });

const FIGJAM_SHAPES =
  "SQUARE ELLIPSE ROUNDED_RECTANGLE DIAMOND TRIANGLE_UP TRIANGLE_DOWN PARALLELOGRAM_RIGHT PARALLELOGRAM_LEFT ENG_DATABASE ENG_QUEUE ENG_FILE ENG_FOLDER TRAPEZOID PREDEFINED_PROCESS SHIELD DOCUMENT_SINGLE DOCUMENT_MULTIPLE MANUAL_INPUT HEXAGON CHEVRON PENTAGON OCTAGON STAR PLUS ARROW_LEFT ARROW_RIGHT SUMMING_JUNCTION OR SPEECH_BUBBLE INTERNAL_STORAGE";
/** Fails the type check when Figma's typings and the list above differ. */
type SameWords<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const allShapesListed: SameWords<
  Words<typeof FIGJAM_SHAPES>,
  ShapeWithTextNode["shapeType"]
> = true;
void allShapesListed;

const LAYER_TYPES =
  "BOOLEAN_OPERATION CODE_BLOCK COMPONENT COMPONENT_SET CONNECTOR ELLIPSE EMBED FRAME GROUP HIGHLIGHT INSTANCE INTERACTIVE_SLIDE_ELEMENT LINE LINK_UNFURL MEDIA POLYGON RECTANGLE SECTION SHAPE_WITH_TEXT SLICE SLIDE SLIDE_GRID SLIDE_ROW SLOT STAMP STAR STICKY TABLE TEXT TEXT_PATH TRANSFORM_GROUP VECTOR WASHI_TAPE WIDGET";
const allLayerTypesListed: SameWords<Words<typeof LAYER_TYPES>, SceneNode["type"]> = true;
void allLayerTypesListed;

const EXPORT_FORMATS = "PNG SVG JPG PDF";
const NODE_ID_FORMS =
  "Accepts top-level IDs like '4029:12345' and instance-child IDs like 'I12740:17806;12740:17793'.";
const PER_NODE_KEYS = "so list only the per-node keys you want, such as id, name and type.";

/** `characters` is upstream's and create_text's spelling of a label's `text`; `text` wins. */
const labelFields = () => ({
  text: text("Label text (default empty). `characters` is accepted as an alias."),
  characters: text("Alias for text, matching create_text."),
});
const foldLabel = <T extends { text?: string; characters?: string }>({
  characters,
  ...rest
}: T) => ({
  ...rest,
  text: rest.text ?? characters ?? "",
});

const textStyle = () => ({
  textAlignHorizontal: choice("LEFT CENTER RIGHT JUSTIFIED", "Optional horizontal alignment"),
});
const autoResize = () =>
  choice("NONE WIDTH_AND_HEIGHT HEIGHT TRUNCATE", "Optional text auto-resize mode");

const sidePx = (what: string) =>
  count(
    16384,
    `Upper bound for the ${what} in px (1-16384), not an exact size. The image fits inside every size given and keeps its proportions. Never enlarges. Results are limited to 40 million pixels.`
  );

const connectorEnd = (end: "start" | "end") => ({
  [`${end}NodeId`]: optionalId(`Node the connector ${end}s at. Give this or ${end}X and ${end}Y.`),
  [`${end}X`]: number(`Free ${end} x${RELATIVE}`),
  [`${end}Y`]: number(`Free ${end} y${RELATIVE}`),
  [`${end}Anchor`]: choice(
    "top bottom left right auto",
    `Side of the ${end} node (needs ${end}NodeId)`
  ),
});

const distribute = () =>
  tool({ nodeIds: nodeIds("List of node IDs to distribute (at least 3)", 3) });
const placeRelative = () =>
  tool({
    nodeId: nodeId("Node to move"),
    relativeToId: nodeId("Reference node to place against"),
    gap: atLeast0("Gap between the two nodes' edges (default 0)"),
    align: choice(
      "start center",
      "Alignment of the moved node against the reference edge (default start)"
    ),
  });

/** targetNodeId fills an existing layer, so everything that places or styles a new one is refused. */
const checkImageTarget = (value: Fields, ctx: z.RefinementCtx): void => {
  if (value.targetNodeId === undefined) {
    if (value.replaceFills !== undefined) refuse(ctx, "replaceFills needs targetNodeId");
    return;
  }
  const placing = ["parentId", "x", "y", "width", "height", "name", "cornerRadius"];
  const clashes = placing.filter((key) => value[key] !== undefined).join(", ");
  if (clashes) {
    refuse(
      ctx,
      `targetNodeId fills an existing node, so it can't be combined with ${clashes}. Remove ${clashes}, or leave out targetNodeId to create a new rectangle.`
    );
  }
};

const createImage = tool({
  source: z
    .string()
    .min(1)
    .describe(
      "Image source. Accepts a local file path (absolute or relative to the MCP server cwd), an http/https URL, or a data URI. The same file, URL or data is uploaded to Figma once per file per relay session; repeats reuse the upload."
    ),
  name: text("Optional image node name"),
  parentId: parentId("image"),
  ...position(),
  ...size(),
  cornerRadius: atLeast0("Optional corner radius"),
  scaleMode: choice("FILL FIT", "How the image should fit its bounds: FILL (default) or FIT"),
  targetNodeId: optionalId(
    "Fill this existing node with the image instead of creating a rectangle. The paint is appended to the node's fills. Cannot be combined with parentId, x, y, width, height, name or cornerRadius. Returns the node's id, type and name plus imageHash."
  ),
  replaceFills: flag(
    "With targetNodeId: replace all of the node's fills with the image instead of appending. Required when the node has mixed fills (for example text with several colors)."
  ),
  downscale: flag(
    "Default true: an image over 4096 px on its long side is shrunk to 4096 px before upload, and the result reports originalSize and finalSize. Pass false to refuse such an image instead. Images over 40 million pixels and GIFs over 4096 px are always refused."
  ),
});

const createSvg = tool({
  source: z
    .string()
    .min(1)
    .describe(
      "SVG source: raw <svg> markup, or a .svg file path relative to the MCP server working directory (it must stay inside it). URLs and data URIs are not fetched. At most 2097152 UTF-8 bytes."
    ),
  name: text("Optional SVG node name"),
  parentId: parentId("editable SVG"),
  ...position(),
  ...size(),
});

const importHtmlLayers = tool({
  source: z
    .string()
    .min(1)
    .describe(
      "Path to a JSON file containing an html-figma htmlToFigma() layer tree, relative to the MCP server cwd (absolute paths must stay inside it)."
    ),
  name: text("Optional name for the wrapper frame (default: 'imported layers')"),
  parentId: optionalId(
    "Optional parent node ID (frame/section) to append the wrapper frame into. x/y become relative to that parent."
  ),
  ...position(" of the wrapper frame"),
  requestKey: requestKey(),
});

// --- Design system tools ---

/** An enum of values Figma knows: a word its typings lack fails the type check. */
const wordsOf =
  <Known extends string>() =>
  <S extends string>(list: [Words<S>] extends [Known] ? S : never) =>
    words(list as S);

const filled = () => z.string().min(1);
const label = () => z.string().trim().min(1);

/** The layers of a batch tool, by nodeId, nodeIds or both. */
const targets = (
  single = "Single node. Provide nodeId, nodeIds or both.",
  batch = "Batch: apply the same change to every node; failures are reported per node."
) => ({ nodeId: optionalId(single), nodeIds: nodeIds(batch).optional() });
const hasTarget: Rule = [
  (value) => value.nodeId !== undefined || value.nodeIds !== undefined,
  "Either nodeId or nodeIds is required",
];
/** At least one of these fields, space-separated. */
const anyOf = (keys: string, message: string): Rule => [
  (value) => keys.split(" ").some((key) => value[key] !== undefined),
  message,
];

/** Figma's constraint values (in its UI, Left/Top is MIN and Left & Right is STRETCH). */
const CONSTRAINTS = "MIN MAX CENTER STRETCH SCALE";
/** The plugin's caps for one call. */
export const MAX_VARIABLE_BATCH = 200;
const MAX_VARIANT_COMBINATIONS = 100;

const variableRef = () =>
  filled().describe(
    "Local variable id (VariableID:…) or exact name such as 'color/accent/primary'. A name used in several collections must be passed as an id."
  );
const collectionRef = () =>
  filled().describe(
    "Variable collection id (VariableCollectionId:…) or exact name such as 'Theme'."
  );
const styleRef = () =>
  filled().describe(
    "Local style id as returned by get_styles, or the style's exact name. Local ids end with a comma; the comma may be omitted."
  );
const componentId = () =>
  nodeId(
    "COMPONENT or COMPONENT_SET node id. Component properties live on the set, not on its variants."
  );
const propertyRef = () =>
  filled().describe("Property display name ('Label') or full key ('Label#12:3')");
const confirmDeletion = () => z.boolean().describe("Must be true to confirm the deletion");

const propertyValue = () => z.union([z.string(), z.boolean()]);
const propertyValues = () =>
  z
    .record(z.string(), propertyValue())
    .describe(
      "Property display name or key to value: string for TEXT and VARIANT, boolean for BOOLEAN, component id for INSTANCE_SWAP"
    );

const variableValue = () =>
  z
    .union([
      z.string(),
      z.number(),
      z.boolean(),
      z.object({ hex: color(), opacity: z.number().min(0).max(1).optional() }),
      z.object({ alias: variableRef() }),
    ])
    .describe(
      "COLOR: '#RRGGBB' or { hex, opacity }. FLOAT: number. STRING: string. BOOLEAN: boolean. Any type: { alias: 'other/variable' } to reference another variable of the same type."
    );
const variableValues = () => ({
  valuesByMode: z
    .record(z.string(), variableValue())
    .optional()
    .describe("Values keyed by mode name or mode id, e.g. { Light: '#FFFFFF', Dark: '#0E1116' }"),
  value: variableValue()
    .optional()
    .describe(
      "Value for every mode not listed in valuesByMode (handy for single-mode collections)"
    ),
  scopes: z
    .array(
      wordsOf<VariableScope>()(
        "ALL_SCOPES TEXT_CONTENT CORNER_RADIUS WIDTH_HEIGHT GAP ALL_FILLS FRAME_FILL SHAPE_FILL TEXT_FILL STROKE_COLOR STROKE_FLOAT EFFECT_FLOAT EFFECT_COLOR OPACITY COLOR_OPACITY FONT_FAMILY FONT_STYLE FONT_WEIGHT FONT_SIZE LINE_HEIGHT LETTER_SPACING PARAGRAPH_SPACING PARAGRAPH_INDENT"
      )
    )
    .optional()
    .describe(
      "Where Figma's pickers offer the variable, e.g. ['CORNER_RADIUS'] or ['GAP']. GAP covers both auto-layout gap and padding; Figma has no separate padding scope. Default ALL_SCOPES."
    ),
  description: text("Variable description"),
  hiddenFromPublishing: flag("Hide the variable from library publishing"),
});

const TEXT_BINDINGS = wordsOf<VariableBindableTextField>()(
  "fontFamily fontStyle fontWeight fontSize lineHeight letterSpacing paragraphSpacing paragraphIndent"
).options;
const BINDABLE_FIELDS = [
  ...wordsOf<VariableBindableNodeField | "padding" | "paddingX" | "paddingY">()(
    "width height minWidth maxWidth minHeight maxHeight itemSpacing counterAxisSpacing gridRowGap gridColumnGap paddingTop paddingRight paddingBottom paddingLeft padding paddingX paddingY cornerRadius topLeftRadius topRightRadius bottomLeftRadius bottomRightRadius strokeWeight strokeTopWeight strokeRightWeight strokeBottomWeight strokeLeftWeight opacity visible characters"
  ).options,
  ...TEXT_BINDINGS,
  ...["fills", "strokes"],
];
/** `{ field: variable | null }`, limited to `fields`; null removes the binding. */
const bindings = (fields: readonly string[]) =>
  z
    .record(z.string(), variableRef().nullable())
    .refine((value) => Object.keys(value).length > 0, "bindings needs at least one field")
    .refine(
      (value) => Object.keys(value).every((field) => fields.includes(field)),
      `Supported binding fields: ${fields.join(", ")}`
    );

const styleName = () => label().describe("Style name; slashes create groups, e.g. 'Heading/H1'");
const newStyle = () => ({ name: styleName(), description: z.string().optional() });
const hexOrVariable = (message: string): Rule => [
  (value) => value.hex !== undefined || value.variable !== undefined,
  message,
];
const stylePaints = () => ({
  solid: z
    .object({
      hex: hex("Solid color"),
      opacity: zeroToOne("Paint opacity (default 1)"),
      variable: variableRef().optional().describe("COLOR variable to bind instead of a fixed hex"),
    })
    .refine(...hexOrVariable("Pass hex or variable"))
    .optional()
    .describe("A solid paint, fixed or bound to a COLOR variable"),
  gradient: z
    .object({
      type: choice(
        "GRADIENT_LINEAR GRADIENT_RADIAL GRADIENT_ANGULAR GRADIENT_DIAMOND",
        "Gradient type (default GRADIENT_LINEAR)"
      ),
      stops: z
        .array(
          z
            .object({
              position: z.number().min(0).max(1).describe("Stop position from 0 to 1"),
              hex: hex("Stop color"),
              opacity: zeroToOne("Stop alpha"),
              variable: variableRef().optional().describe("COLOR variable bound to this stop"),
            })
            .refine(...hexOrVariable("Each stop needs hex or variable"))
        )
        .min(2)
        .describe("Ordered color stops"),
      angle: number(
        "CSS-style angle in degrees: 0 points up, 90 runs left to right, 135 runs top-left to bottom-right"
      ),
      gradientTransform: gradientTransform().optional(),
      opacity: zeroToOne("Paint opacity (default 1)"),
    })
    .refine(
      (value) => value.angle === undefined || value.gradientTransform === undefined,
      "Pass angle or gradientTransform, not both"
    )
    .optional()
    .describe("A gradient paint"),
});
const styleFont = () => ({
  fontFamily: filled().describe("Font family, e.g. 'Inter'"),
  fontStyle: filled().describe(
    "Font style, e.g. 'Semi Bold'. Spacing and case are matched leniently, and any substitute is reported as fontFallback."
  ),
  fontSize: z.number().positive().describe("Font size in pixels"),
});
const styleTypography = () => ({
  lineHeightPx: positive("Line height in pixels"),
  lineHeightPercent: positive("Line height in percent"),
  letterSpacingPx: number("Letter spacing in pixels"),
  letterSpacingPercent: number("Letter spacing in percent"),
  textCase: words("ORIGINAL UPPER LOWER TITLE SMALL_CAPS SMALL_CAPS_FORCED").optional(),
  textDecoration: words("NONE UNDERLINE STRIKETHROUGH").optional(),
  paragraphSpacing: atLeast0("Space after paragraphs in pixels"),
  bindings: bindings(TEXT_BINDINGS)
    .optional()
    .describe("Typography field to variable (id or name), or null to unbind"),
});
/** Pixels or percent for a measure, not both. */
const oneUnitEach = (value: Fields, ctx: z.RefinementCtx): void => {
  for (const measure of ["lineHeight", "letterSpacing"]) {
    if (value[`${measure}Px`] !== undefined && value[`${measure}Percent`] !== undefined) {
      refuse(ctx, `Pass ${measure}Px or ${measure}Percent, not both`);
    }
  }
};

const point = (about: string) =>
  z.object({ x: z.number(), y: z.number() }).optional().describe(about);
/** 0 to 100, where Figma silently cuts what is over. */
const upTo100 = (about: string) =>
  z.number().min(0).max(100, "Figma cuts this to 100").optional().describe(about);

/** What each effect needs besides its type. */
const EFFECT_NEEDS = {
  DROP_SHADOW: ["color", "offset", "radius"],
  INNER_SHADOW: ["color", "offset", "radius"],
  LAYER_BLUR: ["radius"],
  BACKGROUND_BLUR: ["radius"],
  NOISE: ["noiseType", "noiseSize", "density"],
  TEXTURE: ["noiseSize", "radius", "clipToShape"],
  GLASS: ["radius", "depth", "refraction", "dispersion", "lightIntensity", "lightAngle"],
  SHADER: ["id"],
};
type EffectType = keyof typeof EFFECT_NEEDS;
const effectType = () =>
  z
    .enum(Object.keys(EFFECT_NEEDS) as [EffectType, ...EffectType[]], {
      errorMap: (issue, ctx) =>
        issue.code === "invalid_enum_value"
          ? {
              message: `The relay can't write ${String(issue.received)} effects. Change this layer's effects with run_script, which can keep it, or leave it out to remove it. Known types: ${issue.options.join(", ")}`,
            }
          : { message: ctx.defaultError },
    })
    .describe("Effect type");

const effects = () =>
  z.array(
    z.object({
      type: effectType(),
      color: hex("Shadows and noise: required (MULTITONE noise defaults to black)"),
      opacity: zeroToOne(
        "Alpha of color (default 1). For MULTITONE noise, the effect's own opacity, required"
      ),
      offset: point("Shadows: required"),
      radius: atLeast0(
        "Shadows, blurs, TEXTURE, GLASS (its frost): required. In a progressive blur, the end radius"
      ),
      spread: number(
        "Expand/contract distance (default 0). Only honored on rects/ellipses, or on frames/components/instances with visible fills and clipsContent."
      ),
      blendMode: choice(
        "PASS_THROUGH NORMAL DARKEN MULTIPLY LINEAR_BURN COLOR_BURN LIGHTEN SCREEN LINEAR_DODGE COLOR_DODGE OVERLAY SOFT_LIGHT HARD_LIGHT DIFFERENCE EXCLUSION HUE SATURATION COLOR LUMINOSITY",
        "Shadows only (default NORMAL)"
      ),
      showShadowBehindNode: flag(
        "DROP_SHADOW: show the shadow through a see-through layer (default true)"
      ),
      blurType: choice(
        "NORMAL PROGRESSIVE",
        "Blurs: PROGRESSIVE fades across the layer and needs startRadius, startOffset and endOffset (default NORMAL)"
      ),
      startRadius: atLeast0("Progressive blur: radius where it starts"),
      startOffset: point("Progressive blur: where it starts, 0..1 across the layer"),
      endOffset: point("Progressive blur: where it ends, 0..1 across the layer"),
      noiseType: choice("MONOTONE DUOTONE MULTITONE", "NOISE: required"),
      noiseSize: upTo100("NOISE and TEXTURE: required"),
      noiseSizeVector: point("NOISE and TEXTURE: uneven size; its x must equal noiseSize"),
      density: zeroToOne("NOISE: required"),
      secondaryColor: hex("DUOTONE noise: required"),
      secondaryOpacity: zeroToOne("Alpha of secondaryColor (default 1)"),
      colorOpacity: zeroToOne("MULTITONE noise: alpha of color (default 1)"),
      clipToShape: flag("TEXTURE: required"),
      depth: upTo100("GLASS: required"),
      refraction: zeroToOne("GLASS: required"),
      dispersion: zeroToOne("GLASS: required"),
      lightIntensity: zeroToOne("GLASS: required"),
      lightAngle: number("GLASS: required, in degrees"),
      id: text("SHADER: required, the id of a shader already used in the file"),
      properties: record().optional().describe("SHADER: its settings, as get_node gives them"),
      visible: flag("Default true"),
      boundVariables: z
        .record(filled())
        .optional()
        .describe('Variable ids by field, e.g. { "radius": "VariableID:1:2" }'),
    })
  );
/** What an effect's type requires, named by its path, and the kinds a layer takes one of. */
const checkEffects = (value: { effects?: Fields[] }, ctx: z.RefinementCtx): void =>
  value.effects?.forEach((effect, index, all) => {
    const { type, noiseType } = effect;
    const needed = [...EFFECT_NEEDS[type as EffectType]];
    if (type === "NOISE") needed.push(noiseType === "MULTITONE" ? "opacity" : "color");
    if (noiseType === "DUOTONE") needed.push("secondaryColor");
    if (effect.blurType === "PROGRESSIVE") needed.push("startRadius", "startOffset", "endOffset");
    for (const field of needed.filter((key) => effect[key] === undefined)) {
      ctx.addIssue({ code: "custom", message: "Required", path: ["effects", index, field] });
    }
    const first = all.findIndex((other) => other.type === type);
    if ((type === "GLASS" || type === "TEXTURE") && first !== index) {
      const message = `A layer takes one ${type} effect; effects.${first} is one already`;
      ctx.addIssue({ code: "custom", message, path: ["effects", index, "type"] });
    }
  });

const patternGap = () =>
  z.number().min(-0.5, "Figma raises this to -0.5").max(20, "Figma cuts this to 20");

const gradientTransform = () =>
  z
    .array(z.array(z.number()).length(3))
    .length(2)
    .describe(
      "2x3 affine matrix [[a,b,tx],[c,d,ty]] mapping the unit gradient onto the shape (Figma's gradientTransform). Defaults to identity (horizontal left→right)."
    );

/** Easings a bare name describes in full. */
const PRESET_EASINGS =
  "EASE_IN EASE_OUT EASE_IN_AND_OUT LINEAR EASE_IN_BACK EASE_OUT_BACK EASE_IN_AND_OUT_BACK GENTLE QUICK BOUNCY SLOW";
const timing = () => ({
  easing: z
    .union([
      words(PRESET_EASINGS).transform((type) => ({ type })),
      z
        .object({
          type: wordsOf<Easing["type"]>()(
            `${PRESET_EASINGS} CUSTOM_CUBIC_BEZIER CUSTOM_SPRING` as const
          ),
          easingFunctionCubicBezier: z
            .object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() })
            .optional(),
          easingFunctionSpring: z
            .object({
              mass: z.number(),
              stiffness: z.number(),
              damping: z.number(),
              initialVelocity: z.number(),
            })
            .optional(),
        })
        .refine(
          (easing) =>
            easing.type !== "CUSTOM_CUBIC_BEZIER" || easing.easingFunctionCubicBezier !== undefined,
          "CUSTOM_CUBIC_BEZIER needs easingFunctionCubicBezier { x1, y1, x2, y2 }"
        )
        .refine(
          (easing) => easing.type !== "CUSTOM_SPRING" || easing.easingFunctionSpring !== undefined,
          "CUSTOM_SPRING needs easingFunctionSpring { mass, stiffness, damping, initialVelocity }"
        ),
    ])
    .default("EASE_OUT")
    .describe(
      "Preset easing name such as 'EASE_OUT', or { type, ... } for custom curves: CUSTOM_CUBIC_BEZIER and CUSTOM_SPRING need the object form with their settings (default EASE_OUT)"
    ),
  duration: z
    .number()
    .positive()
    .default(0.3)
    .describe("Duration in SECONDS, e.g. 0.15 for 150ms (default 0.3)"),
});

/**
 * NODE actions are checked in full and filled with the defaults Figma requires: setReactionsAsync
 * rejects an incomplete one with a generic "failed validation". Figma validates the others.
 */
const reaction = () =>
  z.object({
    trigger: z
      .object({
        type: wordsOf<Trigger["type"]>()(
          "ON_CLICK ON_HOVER ON_PRESS ON_DRAG AFTER_TIMEOUT MOUSE_UP MOUSE_DOWN MOUSE_ENTER MOUSE_LEAVE ON_KEY_DOWN ON_MEDIA_HIT ON_MEDIA_END"
        ),
      })
      .passthrough()
      .nullable()
      .describe(
        "What starts the interaction, e.g. { type: 'ON_CLICK' }, { type: 'ON_HOVER' } or { type: 'AFTER_TIMEOUT', timeout: 0.8 } (seconds)."
      ),
    actions: z
      .array(
        z.discriminatedUnion("type", [
          z
            .object({
              type: z.literal("NODE"),
              destinationId: id()
                .nullable()
                .describe("Frame to open, or for CHANGE_TO the variant to change to"),
              navigation: wordsOf<Navigation>()("NAVIGATE CHANGE_TO OVERLAY SWAP SCROLL_TO")
                .default("NAVIGATE")
                .describe(
                  "NAVIGATE (default) opens another top-level frame. CHANGE_TO swaps a variant (or a layer inside one) to another variant of the same component set, e.g. ON_HOVER Default -> Hover. OVERLAY, SWAP and SCROLL_TO as in Figma."
                ),
              transition: z
                .discriminatedUnion("type", [
                  z.object({
                    type: wordsOf<SimpleTransition["type"]>()(
                      "DISSOLVE SMART_ANIMATE SCROLL_ANIMATE"
                    ),
                    ...timing(),
                  }),
                  z.object({
                    type: wordsOf<DirectionalTransition["type"]>()(
                      "MOVE_IN MOVE_OUT PUSH SLIDE_IN SLIDE_OUT"
                    ),
                    direction: words("LEFT RIGHT TOP BOTTOM"),
                    matchLayers: z
                      .boolean()
                      .default(false)
                      .describe("Smart-animate layers with matching names (default false)"),
                    ...timing(),
                  }),
                ])
                .nullable()
                .default(null)
                .describe(
                  "null for instant (default), or e.g. { type: 'SMART_ANIMATE', easing: 'EASE_OUT', duration: 0.3 } or { type: 'SLIDE_IN', direction: 'LEFT' }"
                ),
            })
            .passthrough(),
          z
            .object({
              type: wordsOf<Action["type"]>()(
                "BACK CLOSE URL UPDATE_MEDIA_RUNTIME SET_VARIABLE SET_VARIABLE_MODE CONDITIONAL"
              ),
            })
            .passthrough(),
        ])
      )
      .min(1)
      .describe(
        "Actions to run, e.g. [{ type: 'NODE', destinationId: '12:34', navigation: 'NAVIGATE', transition: { type: 'SMART_ANIMATE', easing: 'EASE_OUT', duration: 0.3 } }] or [{ type: 'BACK' }]."
      ),
  });

/** Figma's AnimationStyleConfiguration: a FIGMA preset or a CUSTOM style. */
const animationStyleData = () => {
  const seconds = (about: string) => z.number().finite().min(0).optional().describe(about);
  return z
    .object({
      type: z
        .enum(["FIGMA", "CUSTOM"], {
          errorMap: () => ({
            message:
              'animationStyleData.type is "FIGMA" (default, for presets) or "CUSTOM"; choose the preset itself with styleId',
          }),
        })
        .optional()
        .describe(
          'Omit (or "FIGMA") for a Figma preset; "CUSTOM" for a custom animation style. The preset is chosen by styleId, not here.'
        ),
      duration: seconds("Duration in seconds (Figma presets only)"),
      timelineOffset: seconds(
        "Start delay in seconds; give each node a larger offset to stagger them"
      ),
      props: z
        .record(z.union([z.string(), z.number(), z.boolean(), record()]))
        .optional()
        .describe(
          "Preset options keyed by the names get_motion_styles lists in the style's props, e.g. { direction: 'up', distance: 24 } (Figma presets only)"
        ),
    })
    .strict(
      "animationStyleData accepts only type, duration, timelineOffset and props; put preset options such as direction or distance under props"
    )
    .refine(
      (data) => data.type !== "CUSTOM" || (data.duration === undefined && data.props === undefined),
      'animationStyleData with type "CUSTOM" accepts only timelineOffset'
    );
};

const setImageFill = tool({
  ...targets(),
  source: filled().describe(
    "Image source: a local file path inside the MCP server working directory, an http/https URL, or a data URI."
  ),
  scaleMode: choice("FILL FIT CROP TILE", "How the image fits the node (default FILL)"),
});

/** Every tool's input but list_files' (it takes none), in the order tools/list shows them. */
export const toolInputSchemas = {
  get_job: tool({
    jobId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Mode 1: the jobId a `running` answer gave; returns that job. Not with requestKey. Omit both jobId and requestKey to list recent jobs (mode 3): one file's with fileKey, else every file's."
      ),
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(60_000)
      .default(0)
      .describe(
        "With jobId or requestKey: wait up to this many milliseconds (at most 60000) for the job to finish. Default 0 answers at once. Ignored when listing."
      ),
    requestKey: requestKey().describe(
      "Mode 2: find the job that file's call with this requestKey started, also while the file is disconnected; state `none` means no such job is on record. Needs fileKey (keys are per file). Not with jobId."
    ),
  }),
  cancel_job: tool({
    jobId: z.string().min(1).describe("The jobId a `running` answer gave, or get_job lists."),
  }),
  get_document: tool({
    fields: fields(
      `Children are always kept, ${PER_NODE_KEYS} On a paged reply it trims each part's nodes and keeps their ids.`
    ),
    cursor: cursor(
      "The cursor from a paged reply, unchanged, to read its next part. Omit to read from the start. A cursor is refused once the document has changed; then read again without it."
    ),
  }),
  get_selection: tool({
    fields: fields(`The reply is a list of nodes; children are always kept, ${PER_NODE_KEYS}`),
  }),
  get_layout_tree: tool({
    rootId: id(),
    maxNodes: z.number().int().min(1).max(10000).optional(),
    fields: fields(
      "Include nodes (the flat list of layers), and truncated if you want to know whether the list was cut, plus the per-node keys you want."
    ),
  }),
  get_node: tool({
    nodeId: nodeId(`The node ID to fetch. ${NODE_ID_FORMS}`),
    includePrototype: flag(
      "When true, adds a `prototype` field with the reactions on this node and its descendants (the scan get_prototype_connections returns). Design files and Dev Mode only."
    ),
    fields: fields(`Children are always kept, ${PER_NODE_KEYS}`),
  }),
  get_prototype_connections: tool({
    nodeId: optionalId(
      "Root to scan (a page, screen, button, or instance). The node and all descendants, including instance sublayers, are inspected. Omit to scan the current page."
    ),
    maxNodes: count(
      50000,
      "Stop after inspecting this many nodes (default 5000); `truncated` reports it."
    ),
    includeEmpty: flag("Also list nodes that support reactions but have none (default false)."),
  }),
  trace_prototype_flow: tool({
    nodeId: nodeId(
      "Screen (or any node inside one) to start from. Screen-to-screen navigation is followed breadth-first."
    ),
    maxScreens: count(
      500,
      "Maximum screens to expand (default 25); the rest are listed in `pending`."
    ),
    maxNodesPerScreen: count(50000, "Maximum nodes to inspect on each screen (default 5000)."),
  }),
  get_styles: tool({
    fields: fields(
      "Include the categories you want (paints, text, effects, grids), plus the keys you want from each."
    ),
  }),
  get_metadata: tool({}),
  get_design_context: tool({
    nodeId: optionalId(
      "Node to describe. When omitted, uses the current selection, falling back to the current page."
    ),
    // A decimal was accepted before 0.15.0, so it is rounded down rather than refused. A paged
    // read's cursor carries at most the largest safe whole number.
    depth: z
      .number()
      .min(0)
      .transform((value) => Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER))
      .optional()
      .describe(
        "How many levels deep to traverse the node tree, a whole number (default 2; a decimal is rounded down)"
      ),
    format: choice("react html css json", "Reference code format (default react)"),
    assetDir: text(
      "Directory, relative to the MCP server working directory, to export icons and images into. Omit to skip asset export."
    ),
    cursor: cursor(
      "The cursor named on the last line of a paged reply (More: … with cursor <c>), to read its next part. The cursor sets the node and depth, so nodeId and depth are not read. Omit to read from the start."
    ),
  }),
  get_variable_defs: tool({
    fields: fields(
      "Include collections and variables, plus the keys you want from each. Variable values are keyed by mode id and cannot survive a filter; read without fields to get them."
    ),
  }),
  get_screenshot: tool({
    nodeId: optionalId(
      "Single node ID to export. Provide nodeId or nodeIds. If both are omitted, exports the current selection."
    ),
    nodeIds: z
      .array(id())
      .optional()
      .describe(
        `Optional list of node IDs to export. ${NODE_ID_FORMS} Never use hyphens. If empty, exports the current selection.`
      ),
    format: choice(EXPORT_FORMATS, "Export format: PNG (default) or SVG or JPG or PDF"),
    scale: number("Export scale for raster formats (default 2)"),
    clip: flag(
      "When true, export using Figma's absolute node bounds (REST use_absolute_bounds / plugin useAbsoluteBounds) so PNGs are clipped to the node's logical bounds"
    ),
    raw: flag(
      "When true, skip fitting: the plugin's exports come back as base64 JSON text, uncut and unresized (large exports can overflow an agent's limits)."
    ),
  }),
  set_node_visibility: tool({
    items: z
      .array(
        z.object({
          nodeId: nodeId("The node ID to modify"),
          visible: z.boolean().describe("true to show, false to hide"),
        })
      )
      .min(1)
      .describe("List of nodes with their target visibility"),
  }),
  // The create_* spellings are declared as aliases, so the MCP SDK keeps them; the canonical name
  // wins when both are given, and is the only one the plugin knows.
  set_text_content: tool({
    nodeId: nodeId("The text node ID to update"),
    text: text("The new text content. Required unless characters is given."),
    characters: text("Alias for text, matching create_text. Supply one of the two."),
  }).transform(({ characters, ...rest }, ctx) => {
    const content = rest.text ?? characters;
    if (content === undefined) refuse(ctx, "text is required (characters is accepted as an alias)");
    return { ...rest, text: content };
  }),
  set_text_properties: tool({
    nodeId: nodeId("The text node ID to update"),
    fontFamily: text("Optional font family"),
    fontStyle: text("Optional font style"),
    fontSize: positive("Optional font size"),
    ...textStyle(),
    textAlignVertical: choice("TOP CENTER BOTTOM", "Optional vertical alignment"),
    textAutoResize: autoResize(),
    lineHeightPx: positive("Optional line height in pixels"),
    letterSpacingPx: number("Optional letter spacing in pixels"),
    ...paint("fill", "text fill"),
    ...position(),
    ...size(),
  })
    .refine(...someProperty("text property"))
    .refine(...colorFor("fill")),
  set_node_properties: tool({
    nodeId: optionalId("The node ID to update. Required unless nodeIds is given."),
    nodeIds: nodeIds(
      "Batch: apply the same property changes to multiple nodes. Required unless nodeId is given."
    ).optional(),
    name: text("Optional new node name"),
    ...position(),
    ...size(),
    rotation: number("Optional rotation in degrees"),
    opacity: zeroToOne("Optional opacity from 0 to 1"),
    visible: flag("Optional visibility"),
    cornerRadius: atLeast0("Optional corner radius"),
  })
    .refine(...hasTarget)
    .refine(...someProperty("property")),
  set_node_constraints: tool({
    ...targets(
      "Single node to update. Required unless nodeIds is provided.",
      "Optional batch of nodes to apply the same constraints."
    ),
    horizontal: choice(
      CONSTRAINTS,
      "Horizontal: MIN (Left), MAX (Right), CENTER, STRETCH (Left & Right), SCALE."
    ),
    vertical: choice(
      CONSTRAINTS,
      "Vertical: MIN (Top), MAX (Bottom), CENTER, STRETCH (Top & Bottom), SCALE."
    ),
  })
    .refine(...hasTarget)
    .refine(
      ...anyOf("horizontal vertical", "At least one of horizontal or vertical must be provided")
    ),
  apply_paint_style: tool({
    ...targets(
      "Single node ID. Provide nodeId or nodeIds.",
      "Batch of nodes to link to the same local Paint Style."
    ),
    styleId: filled().describe(
      "Local Paint Style ID returned by get_styles, or the style's exact name."
    ),
    target: choice("fill stroke", "Apply style to fill or stroke (default fill)."),
  }).refine(...hasTarget),
  create_component_from_node: tool({
    nodeId: nodeId(
      "Frame (or other eligible node) to convert into a Component in place. It must not already be a component or component set, nor sit inside a component, component set, or instance."
    ),
    name: filled()
      .optional()
      .describe(
        "Optional new name for the component. Use 'Property=Value' (e.g. 'State=Hover') to prepare it for combine_as_variants."
      ),
  }),
  combine_as_variants: tool({
    nodeIds: nodeIds(
      "Component node IDs to combine into one Component Set. Each must be a COMPONENT that is not already in a set (convert frames with create_component_from_node first). Names such as 'State=Default' / 'State=Hover' become the variant properties.",
      2
    ),
    parentId: optionalId(
      "Optional parent for the new Component Set. Defaults to the parent of the first component."
    ),
    name: filled().optional().describe("Optional name for the Component Set, e.g. 'Button'."),
    layout: choice("ROW COLUMN GRID", "How to lay out the variants inside the set (default ROW)."),
    columns: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "GRID only: variants per row. Defaults to the number of values of the first variant property."
      ),
    gap: atLeast0("Gap in pixels between variants (default 100)."),
  }),
  create_variant_matrix: tool({
    componentId: nodeId(
      "Standalone COMPONENT to use as the first variant; the other combinations start as copies of it"
    ),
    axes: z
      .record(filled(), z.array(filled()).min(1))
      .refine((axes) => Object.keys(axes).length > 0, "axes needs at least one property")
      .refine(
        // Stops multiplying past the cap, so huge axes never reach Infinity.
        (axes) => {
          let combinations = 1;
          return !Object.values(axes).some(
            ({ length }) => (combinations *= length) > MAX_VARIANT_COMBINATIONS
          );
        },
        `axes make more than ${MAX_VARIANT_COMBINATIONS} combinations; split them across several sets`
      )
      .describe(
        "Variant properties and their values, e.g. { Type: ['Primary', 'Secondary'], State: ['Default', 'Hover'] }. The first property becomes the grid's columns."
      ),
    name: filled().optional().describe("Component set name (default: the component's name)"),
    gap: atLeast0("Gap in pixels between variants (default 100)"),
  }),
  add_component_property: tool({
    componentId: componentId(),
    name: label().describe("Property name shown in Figma, e.g. 'Label'"),
    type: words("TEXT BOOLEAN INSTANCE_SWAP VARIANT").describe("VARIANT needs a component set"),
    defaultValue: propertyValue().describe(
      "TEXT/VARIANT: string. BOOLEAN: boolean. INSTANCE_SWAP: the id of the COMPONENT shown by default."
    ),
    preferredValues: z
      .array(id())
      .optional()
      .describe("INSTANCE_SWAP only: component or component set ids offered in the swap menu"),
    bindTo: nodeIds(
      "Layers inside the component (or any variant of the set) the property drives: TEXT sets a text layer's characters, BOOLEAN its visibility, INSTANCE_SWAP which component an INSTANCE shows."
    ).optional(),
  }),
  edit_component_property: tool({
    componentId: componentId(),
    property: propertyRef(),
    name: label().optional().describe("New display name (changes the key)"),
    defaultValue: propertyValue()
      .optional()
      .describe("New default; TEXT, BOOLEAN and INSTANCE_SWAP only"),
    preferredValues: z
      .array(id())
      .optional()
      .describe("INSTANCE_SWAP only: component or component set ids"),
  }).refine(
    ...anyOf("name defaultValue preferredValues", "Pass name, defaultValue or preferredValues")
  ),
  delete_component_property: tool({
    componentId: componentId(),
    property: propertyRef(),
    confirm: confirmDeletion(),
  }),
  create_instance: tool({
    componentId: nodeId(
      "COMPONENT to instantiate, or a COMPONENT_SET (its default variant, or the one matching variant)"
    ),
    variant: z
      .record(z.string(), z.string())
      .optional()
      .describe("Component sets only: variant to place, e.g. { Type: 'Primary', State: 'Hover' }"),
    properties: propertyValues().optional(),
    parentId: optionalId("Optional parent to append into"),
    ...position(),
    name: text("Optional instance name"),
  }),
  set_instance_properties: tool({
    ...targets(),
    properties: propertyValues().refine(
      (value) => Object.keys(value).length > 0,
      "properties needs at least one entry"
    ),
  }).refine(...hasTarget),
  create_variable_collection: tool({
    name: label().describe("Collection name, e.g. 'Theme'"),
    modes: z
      .array(label())
      .min(1)
      .describe("Mode names, e.g. ['Light', 'Dark']. The first becomes the default mode."),
  }),
  update_variable_collection: tool({
    collection: collectionRef(),
    name: label().optional().describe("New collection name"),
    renameModes: z
      .array(
        z.object({
          from: filled().describe("Current mode name or id"),
          to: label().describe("New mode name"),
        })
      )
      .optional()
      .describe("Modes to rename"),
    addModes: z.array(label()).optional().describe("Mode names to add"),
    removeModes: z
      .array(filled())
      .optional()
      .describe(
        "Mode names or ids to remove, with their values. At least one mode must remain. Requires confirm: true."
      ),
    confirm: confirmDeletion()
      .optional()
      .describe("Must be true when removeModes is set, to confirm deleting those modes' values"),
  }).refine(
    ...anyOf(
      "name renameModes addModes removeModes",
      "Pass name, renameModes, addModes or removeModes"
    )
  ),
  create_variables: tool({
    collection: collectionRef(),
    items: z
      .array(
        z.object({
          name: label().describe("Variable name; slashes create groups, e.g. 'color/bg/canvas'"),
          type: words("COLOR FLOAT STRING BOOLEAN").describe("Variable type"),
          ...variableValues(),
        })
      )
      .min(1)
      .max(MAX_VARIABLE_BATCH)
      .describe(
        `Variables to create (up to ${MAX_VARIABLE_BATCH}). Aliases may point at variables created earlier in the same list.`
      ),
  }),
  update_variables: tool({
    items: z
      .array(
        z.object({
          variable: variableRef(),
          name: label().optional().describe("New variable name"),
          ...variableValues(),
        })
      )
      .min(1)
      .max(MAX_VARIABLE_BATCH)
      .describe(`Variables to update (up to ${MAX_VARIABLE_BATCH})`),
  }),
  delete_variables: tool({
    variables: z.array(variableRef()).min(1).optional().describe("Variables to delete"),
    collection: collectionRef()
      .optional()
      .describe("Delete this whole collection and every variable in it instead"),
    confirm: confirmDeletion(),
  }).refine(
    (value) => (value.variables === undefined) !== (value.collection === undefined),
    "Pass either variables or collection, not both"
  ),
  bind_variables: tool({
    ...targets(),
    bindings: bindings(BINDABLE_FIELDS).describe(
      "Field to variable (id or name), or null to unbind. padding / paddingX / paddingY bind several sides at once. fills / strokes bind the color of a solid paint."
    ),
    paintIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Which paint in fills/strokes to bind (default 0). An empty slot gets a new solid paint."
      ),
  }).refine(...hasTarget),
  set_variable_mode: tool({
    ...targets(),
    collection: collectionRef(),
    mode: filled()
      .nullable()
      .describe("Mode name or id to pin on the nodes, or null to inherit from the parent again"),
  }).refine(...hasTarget),
  create_paint_style: tool({ ...newStyle(), ...stylePaints() }).refine(
    (value) => (value.solid === undefined) !== (value.gradient === undefined),
    "Pass exactly one of solid or gradient"
  ),
  create_text_style: tool({
    ...newStyle(),
    ...styleFont(),
    ...styleTypography(),
  }).superRefine(oneUnitEach),
  create_effect_style: tool({
    ...newStyle(),
    effects: effects().min(1).describe("The effects, as accepted by set_effects"),
  }).superRefine(checkEffects),
  update_style: tool({
    style: styleRef(),
    name: styleName().optional(),
    description: z.string().optional(),
    ...stylePaints(),
    fontFamily: styleFont().fontFamily.optional(),
    fontStyle: styleFont().fontStyle.optional(),
    fontSize: styleFont().fontSize.optional(),
    ...styleTypography(),
    effects: effects().optional().describe("Effect styles only: the new effects list"),
  }).superRefine((value, ctx) => {
    const { style: _style, fileKey: _fileKey, ...changes } = value;
    if (Object.values(changes).every((change) => change === undefined)) {
      refuse(ctx, "Pass at least one field to change");
    }
    if (value.solid !== undefined && value.gradient !== undefined) {
      refuse(ctx, "Pass solid or gradient, not both");
    }
    oneUnitEach(value, ctx);
    checkEffects(value, ctx);
  }),
  delete_styles: tool({
    styles: z.array(styleRef()).min(1).describe("Styles to delete"),
    confirm: confirmDeletion(),
  }),
  apply_text_style: tool({ ...targets(), styleId: styleRef() }).refine(...hasTarget),
  apply_effect_style: tool({ ...targets(), styleId: styleRef() }).refine(...hasTarget),
  set_flow_starting_points: tool({
    pageId: optionalId("Page to update (default: current page)"),
    flows: z
      .array(
        z.object({
          nodeId: nodeId(
            "Frame where the flow starts; top level on the page, or inside sections only"
          ),
          name: label().describe("Flow name shown in presentation mode"),
        })
      )
      .describe("Complete list of flows for the page; pass [] to remove them all"),
  }),
  set_solid_fill: tool({
    nodeId: nodeId("The node ID to update"),
    hex: hex("Solid color as hex (e.g. '#FFAA00'). Required unless fillHex is given."),
    fillHex: hex("Alias for hex, matching the create_* tools. Supply one of the two."),
    opacity: zeroToOne("Optional paint opacity from 0 to 1 (default 1)"),
    fillOpacity: zeroToOne("Alias for opacity, matching the create_* tools"),
    target: choice("fill stroke", "Apply to fills or strokes (default fill)"),
  }).transform(({ fillHex, fillOpacity, ...rest }, ctx) => {
    const solid = rest.hex ?? fillHex;
    if (solid === undefined) {
      refuse(ctx, "hex is required (fillHex is accepted as an alias)");
      return z.NEVER;
    }
    return { ...rest, hex: solid, opacity: rest.opacity ?? fillOpacity };
  }),
  set_gradient_fill: tool({
    nodeId: nodeId("The node ID to update"),
    gradientType: choice("LINEAR RADIAL ANGULAR DIAMOND", "Gradient family (default LINEAR)"),
    gradientStops: z
      .array(
        z.object({
          position: z
            .number()
            .min(0)
            .max(1)
            .describe("Stop position from 0 (start of gradient) to 1 (end)"),
          hex: color().describe("Stop color as hex"),
          opacity: zeroToOne("Optional per-stop alpha (default 1)"),
        })
      )
      .min(2)
      .describe("Ordered list of gradient color stops (at least 2)"),
    gradientTransform: gradientTransform().optional(),
    opacity: zeroToOne("Overall paint opacity (default 1)"),
    target: choice("fill stroke", "Apply to fills or strokes (default fill)"),
  }),
  set_pattern_fill: tool({
    ...targets(),
    sourceNodeId: nodeId("The layer to repeat, in this file"),
    tileType: choice(
      "RECTANGULAR HORIZONTAL_HEXAGONAL VERTICAL_HEXAGONAL",
      "How the copies are laid out (default RECTANGULAR)"
    ),
    scale: z
      .number()
      .min(0.01, "Figma raises this to 0.01")
      .max(20, "Figma cuts this to 20")
      .optional()
      .describe("Size of each copy: 0.5 is half the source's (default 1)"),
    spacing: z
      .object({ x: patternGap(), y: patternGap() })
      .optional()
      .describe("Gap between copies, as a fraction of one: 0.1 is 10% (default 0, 0)"),
    horizontalAlign: choice("START CENTER END", "Where the copies start from (default START)"),
    verticalAlign: choice("START CENTER END", "The same, top to bottom (default START)"),
    opacity: zeroToOne("Pattern opacity (default 1)"),
    target: choice("fill stroke", "Apply to fills or strokes (default fill)"),
  }).refine(...hasTarget),
  set_effects: tool({
    nodeId: nodeId("The node ID to update"),
    effects: effects().describe(
      "The whole new list, each entry as get_node's styles.effects gives it. An effect left out is removed; [] removes them all."
    ),
  }).superRefine(checkEffects),
  set_stroke_properties: tool({
    nodeId: nodeId("The node ID to update"),
    strokeWeight: atLeast0("Stroke thickness in pixels"),
    strokeAlign: choice(
      "INSIDE OUTSIDE CENTER",
      "How the stroke is positioned relative to the geometry edge"
    ),
    dashPattern: z
      .array(z.number().min(0))
      .optional()
      .describe(
        "Dash pattern as [dash, gap, dash, gap, ...] in pixels. Pass [] for a solid stroke."
      ),
    strokeCap: choice(
      "NONE ROUND SQUARE ARROW_LINES ARROW_EQUILATERAL",
      "End-cap style (only meaningful on open paths/lines)"
    ),
    strokeJoin: choice("MITER BEVEL ROUND", "Corner join style"),
    strokeTopWeight: atLeast0(
      "Top stroke weight only (frames, components, instances and rectangles)"
    ),
    strokeRightWeight: atLeast0("Right stroke weight only"),
    strokeBottomWeight: atLeast0("Bottom stroke weight only"),
    strokeLeftWeight: atLeast0("Left stroke weight only"),
  }).refine(...someProperty("stroke property")),
  set_auto_layout: tool({
    nodeId: nodeId("The node ID to update (must be a frame)"),
    layoutMode: choice(
      "NONE HORIZONTAL VERTICAL GRID",
      "Auto-layout direction. 'GRID' needs gridColumns on a frame that isn't a grid yet. 'NONE' disables auto-layout."
    ),
    gridColumns: tracks(
      'A grid\'s columns, left to right, one entry each: 80 is pixels, "1fr" a flexible share, "hug" fits the content. Example: ["1fr", "1fr", "1fr"].'
    ),
    gridRows: tracks(
      "A grid's rows, top to bottom, in the same form, and no others are added. A new grid without them adds rows as needed; a grid you change keeps what it does."
    ),
    gridColumnGap: atLeast0("Gap between a grid's columns (pixels)"),
    gridRowGap: atLeast0("Gap between a grid's rows (pixels)"),
    itemSpacing: number(
      "Gap between children along the primary axis (pixels). Not in a grid: use gridColumnGap and gridRowGap."
    ),
    counterAxisSpacing: number("Gap between wrapped rows/columns (only when layoutWrap=WRAP)"),
    paddingTop: z.number().min(0).optional(),
    paddingRight: z.number().min(0).optional(),
    paddingBottom: z.number().min(0).optional(),
    paddingLeft: z.number().min(0).optional(),
    primaryAxisAlignItems: choice(
      "MIN MAX CENTER SPACE_BETWEEN SPACE_EVENLY SPACE_AROUND",
      "Alignment along the primary axis. Not in a grid: align a layer in its cell with place_in_grid."
    ),
    counterAxisAlignItems: choice("MIN MAX CENTER BASELINE", "Alignment along the counter axis"),
    primaryAxisSizingMode: choice(
      "FIXED AUTO",
      "AUTO = hug contents along primary axis (a grid's width)"
    ),
    counterAxisSizingMode: choice(
      "FIXED AUTO",
      "AUTO = hug contents along counter axis (a grid's height)"
    ),
    layoutWrap: choice("NO_WRAP WRAP", "Allow children to wrap onto multiple rows/columns"),
  }).refine(...someProperty("auto-layout property")),
  place_in_grid: tool({
    nodeId: nodeId("The layer to place. Its parent must be a grid."),
    row: index("Row of its first cell, counted from 0. Pass column too."),
    column: index("Column of its first cell, counted from 0. Pass row too."),
    rowSpan: count(100, "How many rows it covers, downwards"),
    columnSpan: count(100, "How many columns it covers, to the right"),
    horizontalAlign: choice(
      "AUTO MIN CENTER MAX",
      "Where it sits across its cell: MIN is left, MAX right, AUTO Figma's default"
    ),
    verticalAlign: choice("AUTO MIN CENTER MAX", "The same down its cell: MIN is top, MAX bottom"),
  })
    .refine(...someProperty("cell, span or alignment"))
    .refine(
      ({ row, column }) => (row === undefined) === (column === undefined),
      "Pass row and column together"
    ),
  set_layout_sizing: tool({
    ...targets(),
    horizontal: choice(
      "FIXED HUG FILL",
      "FIXED, HUG (auto-layout frames and text) or FILL (children of auto-layout frames)"
    ),
    vertical: choice("FIXED HUG FILL", "FIXED, HUG or FILL, with the same rules"),
  })
    .refine(...hasTarget)
    .refine(...anyOf("horizontal vertical", "Pass horizontal, vertical or both")),
  clear_paints: tool({
    ...targets(),
    target: choice("fill stroke", "Clear fills or strokes (default fill)"),
  }).refine(...hasTarget),
  create_page: tool({
    name: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Optional page name (defaults to Figma's 'Page N')"),
    setAsCurrent: flag(
      "When true, switch the editor to the new page after creating it (default false)"
    ),
  }),
  create_frame: tool({
    name: text("Optional frame name"),
    parentId: parentId("frame"),
    ...position(),
    width: positive("Frame width"),
    height: positive("Frame height"),
    ...paint("fill", "solid fill"),
  }).refine(...colorFor("fill")),
  create_text: tool({
    name: text("Optional text node name"),
    parentId: parentId("text"),
    characters: text("Initial text content"),
    fontFamily: text("Font family, defaults to Inter"),
    fontStyle: text("Font style, defaults to Regular"),
    fontSize: positive("Optional font size"),
    ...textStyle(),
    textAutoResize: autoResize(),
    ...paint("fill", "text fill"),
    ...position(),
    ...size(),
  }).refine(...colorFor("fill")),
  create_shape: tool({
    shapeType: words("RECTANGLE ELLIPSE LINE").describe("Shape type to create"),
    name: text("Optional shape name"),
    parentId: parentId("shape"),
    ...position(),
    ...size(),
    rotation: number("Optional rotation in degrees"),
    cornerRadius: atLeast0("Optional corner radius for supported shapes"),
    ...paint("fill", "fill"),
    ...paint("stroke", "stroke"),
    strokeWeight: positive("Optional stroke weight"),
  })
    .refine(...colorFor("fill"))
    .refine(...colorFor("stroke"))
    .refine(
      (value: Fields) => value.shapeType !== "LINE" || value.fillHex === undefined,
      "LINE shapes do not support fillHex — use strokeHex instead"
    )
    .refine(
      (value: Fields) => value.shapeType !== "LINE" || value.strokeHex !== undefined,
      "LINE shapes require strokeHex (lines have no fill and would be invisible otherwise)"
    ),
  create_image: createImage.superRefine(checkImageTarget),
  set_image_fill: setImageFill.refine(...hasTarget),
  create_svg: createSvg,
  process_image: z.object({
    source: z
      .object({
        path: z
          .string()
          .min(1)
          .optional()
          .describe("Local file path, absolute or relative to the MCP server cwd, inside it."),
        url: z.string().min(1).optional().describe("http or https URL, up to 32 MB."),
        base64: z
          .string()
          .min(1)
          .optional()
          .describe("Base64 image bytes, or a data:...;base64, URI."),
      })
      .refine(
        (source) => Object.values(source).filter((value) => value !== undefined).length === 1,
        "Pass exactly one of source.path, source.url or source.base64."
      ),
    maxSidePx: sidePx("longer side"),
    width: sidePx("width"),
    height: sidePx("height"),
    crop: z
      .object({
        x: z.number().min(0),
        y: z.number().min(0),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .optional()
      .describe(
        "Crop rectangle in source pixels, applied before any resize. Trimmed to the image; refused when nothing is left."
      ),
    format: choice(
      "png jpeg webp",
      "Output format (png, jpeg or webp). Defaults to output.path's extension, else the source's format. GIFs can only be measured, not converted."
    ),
    quality: z
      .number()
      .min(0.1)
      .max(1)
      .optional()
      .describe("JPEG or WebP quality, 0.1-1. Ignored for PNG."),
    info: flag(
      "Report the image's size and format only; nothing is written. Also the result when nothing else is asked. The only option for a GIF."
    ),
    output: z
      .object({
        path: z
          .string()
          .min(1)
          .describe(
            "File to write, inside the MCP server cwd, ending in .png, .jpg, .jpeg or .webp (or pass format). An existing file is not overwritten."
          ),
      })
      .optional()
      .describe("Save the result as a file instead of returning the image."),
  }),
  import_html_layers: importHtmlLayers,
  duplicate_nodes: tool({ nodeIds: nodeIds("List of node IDs to duplicate") }),
  duplicate_with_offset: tool({
    nodeIds: nodeIds("List of node IDs to duplicate"),
    offsetX: z.number().describe("Horizontal offset applied to each duplicate"),
    offsetY: z.number().describe("Vertical offset applied to each duplicate"),
  }),
  fit_to_content: tool({
    nodeId: nodeId("Section node ID to resize around its children (SECTION nodes only)"),
    padding: atLeast0("Whitespace to leave around the content bounding box (default 0)"),
  }),
  distribute_horizontally: distribute(),
  distribute_vertically: distribute(),
  align_to_grid: tool({
    nodeIds: nodeIds("List of node IDs to align"),
    gridSize: z.number().positive().describe("Grid spacing to snap positions to"),
  }),
  place_below: placeRelative(),
  place_right_of: placeRelative(),
  reparent_nodes: tool({
    nodeIds: nodeIds("List of node IDs to move"),
    parentId: nodeId("Destination parent node ID"),
  }),
  group_nodes: tool({
    nodeIds: nodeIds("Node IDs to group. Must share a common parent."),
    parentId: optionalId(
      "Optional explicit parent for the new group. Defaults to the shared parent of the input nodes."
    ),
    name: text("Optional name for the new group"),
  }),
  ungroup_node: tool({
    nodeId: nodeId(
      "Group or frame to ungroup. Children move up to its parent and the wrapper is removed."
    ),
  }),
  set_reactions: tool({
    nodeId: nodeId("Node to attach the prototype reactions to (e.g. a button, link, or card)."),
    reactions: z
      .array(reaction())
      .describe(
        "Complete list of reactions for the node. Replaces every existing reaction (pass [] to clear them); the response includes previousReactions so they can be restored."
      ),
  }),
  set_selection: tool({
    nodeIds: z.array(id()).describe("Node IDs to select. Pass [] to clear the selection."),
  }),
  scroll_and_zoom_into_view: tool({ nodeIds: nodeIds("Node IDs to frame in the viewport") }),
  delete_nodes: tool({
    nodeIds: nodeIds("List of node IDs to delete"),
    confirm: z.boolean().describe("Must be true to confirm deletion"),
  }),
  get_motion_styles: tool({}),
  get_node_motion: tool({ nodeId: nodeId("The node ID to fetch motion properties for") }),
  apply_animation_style: tool({
    nodeId: nodeId("The node ID to apply the style to"),
    styleId: z
      .string()
      .describe(
        "The animation style to apply: a Figma preset's styleId from get_motion_styles, or a custom animation style's id"
      ),
    animationStyleData: animationStyleData()
      .optional()
      .describe(
        "Optional configuration, shaped like Figma's AnimationStyleConfiguration: { type?, duration?, timelineOffset?, props? }. Preset options such as direction or distance go under props, not at the top level."
      ),
  }),
  remove_animation_style: tool({
    nodeId: nodeId("The node ID to remove the style from"),
    animationStyleId: text(
      "The ID of the animation style to remove. If omitted, all animation styles are removed."
    ),
  }),
  apply_manual_keyframe_track: tool({
    nodeId: nodeId("The node ID to apply the track to"),
    field: record().describe(
      "The property, paint, or effect field to animate. Example: { type: 'PROPERTY', name: 'TRANSLATION_X' }"
    ),
    track: record().describe(
      "The manual keyframe track to write. Contains keyframes, baseValue, etc."
    ),
  }),
  remove_manual_keyframe_track: tool({
    nodeId: nodeId("The node ID to remove the track from"),
    field: record().describe(
      "The property, paint, or effect field to remove. Example: { type: 'PROPERTY', name: 'TRANSLATION_X' }"
    ),
  }),
  set_timeline_duration: tool({
    nodeId: nodeId("The node ID whose timeline duration will be changed"),
    timelineId: z.string().describe("A timeline id read from the node's timelines array"),
    duration: z
      .number()
      .positive()
      .describe("The new timeline duration in seconds (must be greater than zero)"),
  }),
  save_screenshots: tool({
    items: z
      .array(
        z.object({
          nodeId: nodeId(`The node ID to export. ${NODE_ID_FORMS}`),
          outputPath: z
            .string()
            .min(1)
            .describe(
              "Output file path (relative paths resolve from the MCP server current working directory)"
            ),
          overwrite: flag(
            "Replace the file if outputPath already exists (default false: fail instead)"
          ),
          format: choice(EXPORT_FORMATS, "Per-item export format override: PNG, SVG, JPG, or PDF"),
          scale: number("Per-item export scale override for raster formats"),
          clip: flag(
            "Per-item clipping override. When true, PNGs are clipped to the node's logical bounds using Figma's absolute node bounds."
          ),
        })
      )
      .min(1)
      .describe("List of screenshot save operations to execute in batch"),
    format: choice(EXPORT_FORMATS, "Default export format: PNG (default) or SVG or JPG or PDF"),
    scale: number("Default export scale for raster formats (default 2)"),
    clip: flag(
      "Default clipping behavior for saved screenshots. When true, PNGs are clipped to the node's logical bounds using Figma's absolute node bounds."
    ),
  }),
  run_script: tool({
    code: z
      .string()
      .min(1, "code must not be empty")
      .max(
        100_000,
        "code must be at most 100000 characters — split it into smaller run_script calls"
      )
      .describe(
        "JavaScript executed inside the Figma plugin sandbox with the full Plugin API in scope as `figma`. Top-level `await` and top-level `return` are supported. A `relay` object offers relay.progress(done, total?, note?) and relay.cancelled()."
      ),
    fonts: z
      .array(z.object({ family: z.string().min(1), style: z.string().min(1) }))
      .max(50)
      .optional()
      .describe(
        "Fonts to load, in parallel, before the script runs. If one is missing the script does not run and the error lists that family's available styles."
      ),
    fontsOptional: flag(
      "With fonts: run the script even if some fail to load; the result then carries fontWarnings."
    ),
    use: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "a helper name"))
      .max(5)
      .optional()
      .describe(
        "Names of saved helpers (script_helpers) to run first. Each helper's returned object keys become extra variables in the script. At most 5; they cannot export the same name, and the script can't declare its own `figma`."
      ),
    screenshot: z
      .array(z.string().min(1, "screenshot entries must not be empty").max(200))
      .min(1, "screenshot must name at least one layer")
      .max(3, "screenshot can name at most 3 layers")
      .optional()
      .describe(
        'Layers to show after the script: up to 3 node ids, or keys of the object the script returns that hold a node or its id (return { card }, screenshot: ["card"]). Their images follow the result, so no get_screenshot call is needed.'
      ),
    requestKey: requestKey(),
  }),
  script_helpers: tool({
    action: words("save list delete").describe(
      "save stores a helper in this file under `name`; list shows the saved helpers; delete removes one."
    ),
    name: z
      .string()
      .regex(
        /^[a-z][a-z0-9-]{0,39}$/,
        "name must be lower-case letters, digits and hyphens, starting with a letter, 40 characters at most"
      )
      .optional()
      .describe("The helper's name (save and delete)."),
    code: z
      .string()
      .max(50_000, "code must be at most 50000 characters")
      .optional()
      .describe(
        "save only: the helper's JavaScript, run as an async function body with `figma` and `relay` in scope. It must return an object; the keys are the variables a run_script that lists the helper in `use` receives."
      ),
  }),
  file_notes: tool({
    action: words("read append replace").describe(
      "read returns the notes; append adds one entry; replace rewrites all notes as one entry (empty text clears them)."
    ),
    text: z
      .string()
      .max(4000, "text must be at most 4000 characters")
      .optional()
      .describe(
        "append: the note, 1 to 4000 characters. replace: the new notes as one entry; an empty string clears them. Ignored by read."
      ),
  }),
  list_fonts: tool({
    family: text("Keep only families whose name contains this text (case-insensitive)."),
    refresh: flag(
      "Read Figma's font list again instead of the copy kept since the plugin started."
    ),
  }),
  check_layout: tool({
    nodeId: optionalId(
      "The frame, section or page to check. Omit it to check the selection, or the current page when nothing is selected."
    ),
    deep: flag(
      "Also flag fills that are hard-coded colours where a local colour variable or paint style has the same value."
    ),
    maxFindings: count(
      200,
      "Most findings to return (default 200); `total` still counts all of them."
    ),
  }),
  find_layers: tool({
    nodeId: optionalId(
      "The layer or page to look inside; the layer itself is not listed. Omit it for the current page."
    ),
    allPages: flag(
      "Look in every page of the file; needs name, text or types. When there are several, each match names its page."
    ),
    name: z
      .string()
      .min(1)
      .optional()
      .describe("Keep layers whose name contains this, ignoring case."),
    text: z
      .string()
      .min(1)
      .optional()
      .describe("Keep layers whose own text contains this, ignoring case and line breaks."),
    types: z
      .array(words(LAYER_TYPES))
      .min(1)
      .optional()
      .describe("Keep layers of these types. Every filter given must match."),
    maxDepth: count(
      1000,
      "How many levels down to go (1 is the direct children). Default: 3 for an outline, every level with a filter."
    ),
    limit: count(1000, "Most layers to list (default 200); `total` counts every match."),
    details: flag("Add each layer's font, fill, auto layout and main component, in short words."),
  })
    .refine((value) => !(value.nodeId && value.allPages), "Pass nodeId or allPages, not both")
    .refine(
      (value) => !value.allPages || value.name || value.text || value.types,
      "allPages needs a filter: pass name, text or types. To outline one page, pass its id as nodeId"
    ),
  find_free_space: tool({
    pageId: optionalId("The page to search. Omit it to search the current page."),
    sectionId: optionalId(
      "Search inside this section: its direct children are what the new box must clear, and the spot stays inside the section when it fits."
    ),
    width: z.number().positive().max(100_000).describe("Width of the box to place."),
    height: z.number().positive().max(100_000).describe("Height of the box to place."),
    nearNodeId: optionalId(
      "Place as close to this node as possible. It must be on the page searched."
    ),
    prefer: choice(
      "right below",
      "Which side wins when two spots are equally close (default right)."
    ),
    gap: z
      .number()
      .min(0)
      .max(2000)
      .optional()
      .describe("Clear space to keep around the new box, in pixels (default 200)."),
  }),
  get_context_for_code_connect: tool({
    nodeId: nodeId(
      "The COMPONENT or COMPONENT_SET to describe. Pass the main component, not an instance; a variant is described through its set."
    ),
  }),
  whoami: tool({}),
  get_libraries: tool({
    collectionKey: z
      .string()
      .min(1, "collectionKey must not be empty")
      .optional()
      .describe(
        "A collection key from a previous get_libraries call. When given, lists that collection's variables with the keys import_library_asset takes."
      ),
  }),
  import_library_asset: tool({
    kind: words("component componentSet style variable").describe(
      "What to import. Use the kind that matches the key you have."
    ),
    key: z
      .string()
      .min(1, "key must not be empty")
      .describe(
        "The published key, not a node id. Component and component set keys: `key` on a serialized COMPONENT/COMPONENT_SET, `mainComponent.key` on an instance, or `key` on a search_design_system hit with remote: true (a local component's key imports only if it has been published). Variable keys: get_libraries with a collectionKey. Style keys: read `style.key` in the library file with run_script."
      ),
  }),
  search_design_system: tool({
    query: z
      .string()
      .trim()
      .min(1, "query must not be empty")
      .describe("Name or partial name to search for, e.g. `button` or `button/primary`."),
    limit: z
      .number()
      .int("limit must be a whole number")
      .min(1, "limit must be at least 1")
      .max(200, "limit must be at most 200")
      .optional()
      .describe(
        "Most hits to return, strongest first (default 50, max 200). The result's total says how many matched when some were cut."
      ),
    allPages: z
      .boolean({ invalid_type_error: "allPages must be true or false" })
      .optional()
      .describe(
        "Search components and instances on every page instead of only the current one (default false). Loads every page first, which is slow on a large file; use it when a current-page search came back empty or incomplete."
      ),
    files: z
      .array(z.string().trim().min(1, "files entries must not be empty"), {
        invalid_type_error: "files must be a list of file names or fileKeys",
      })
      .min(1, "files must name at least one file")
      .max(20, "files can name at most 20 files")
      .optional()
      .describe(
        "Only search these open files, by name (as list_files shows it, ignoring case) or fileKey. Omit to search every open design file. When many files are open, check their names with list_files and pass only the relevant ones. Cannot be combined with fileKey."
      ),
    requestKey: requestKey(),
  }),
  create_sticky: tool({
    ...labelFields(),
    name: text("Optional sticky name"),
    parentId: parentOf("sticky"),
    isWideWidth: flag("true for the wide sticky shape (default false)"),
    ...position(RELATIVE),
  }).transform(foldLabel),
  create_shape_with_text: tool({
    ...labelFields(),
    shapeType: choice(
      FIGJAM_SHAPES,
      "FigJam shape (default SQUARE). Includes flowchart shapes such as DIAMOND, ENG_DATABASE and PREDEFINED_PROCESS."
    ),
    name: text("Optional shape name"),
    parentId: parentOf("shape"),
    ...position(RELATIVE),
    ...sizePair(),
    rotation: number("Optional rotation in degrees"),
    fontFamily: text("Label font family (default: the shape's own, Inter Medium)"),
    fontStyle: text("Label font style, used with fontFamily"),
    fontSize: positive("Optional label font size"),
    ...paint("fill", "fill"),
    ...paint("stroke", "stroke"),
    strokeWeight: positive("Optional stroke weight"),
    ...paint("textFill", "label text"),
  })
    .refine(...wholeSize)
    .refine(...colorFor("fill", "path"))
    .refine(...colorFor("stroke", "path"))
    .refine(...colorFor("textFill", "path"))
    .transform(foldLabel),
  create_connector: tool({
    ...connectorEnd("start"),
    ...connectorEnd("end"),
    text: text("Optional label on the connector."),
    name: text("Optional connector name"),
    parentId: parentOf("connector"),
    strokeWeight: positive("Optional stroke weight"),
    strokeHex: hex("Optional stroke color as hex"),
  }).superRefine((value: Fields, ctx) => {
    for (const end of ["start", "end"]) {
      const [node, x, y, anchor] = ["NodeId", "X", "Y", "Anchor"].map(
        (part) => value[`${end}${part}`] !== undefined
      );
      const field = [`${end}NodeId`];
      if (node && (x || y)) {
        refuse(ctx, `Give the ${end} as ${end}NodeId or as ${end}X and ${end}Y, not both`, field);
      } else if (!node && !(x && y)) {
        refuse(ctx, `The ${end} needs ${end}NodeId, or both ${end}X and ${end}Y`, field);
      }
      if (anchor && !node) {
        refuse(ctx, `${end}Anchor requires ${end}NodeId: a free end has no side to attach to`);
      }
    }
  }),
  create_section: tool({
    name: text("Optional section name"),
    parentId: parentOf("section"),
    ...position(RELATIVE),
    ...sizePair(),
    ...paint("fill", "background"),
    sectionContentsHidden: flag(
      "true to hide the section's contents in the canvas (default false)"
    ),
  })
    .refine(...wholeSize)
    .refine(...colorFor("fill", "path")),
  generate_diagram: tool({
    mermaid: z
      .string()
      .min(1, "mermaid must not be empty")
      .max(100_000)
      .describe(
        "Mermaid source. Supported: flowchart (or graph), sequenceDiagram, erDiagram, stateDiagram-v2 — see the tool description for the exact subset."
      ),
    requestKey: requestKey(),
  }),
  get_code_connect_map: tool({
    nodeIds: z
      .array(id())
      .optional()
      .describe(
        "Figma nodes to look up. Omit to return every mapping, narrowed to fileKey when given."
      ),
  }),
  get_code_connect_suggestions: tool({
    nodeIds: nodeIds("COMPONENT or COMPONENT_SET nodes to propose mappings for."),
  }),
  add_code_connect_map: tool({
    nodeId: nodeId("The Figma COMPONENT or COMPONENT_SET to map. A variant maps through its set."),
    component: z
      .string()
      .regex(
        /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/,
        "component must be an identifier as written in code, e.g. `Button` or `Icons.Search`"
      )
      .describe("The code component as referenced in code, e.g. `Button` or `Icons.Search`."),
    importPath: z
      .string()
      .min(1)
      .describe("Import specifier for the component, relative to the mapping file."),
    file: z
      .string()
      .min(1)
      .describe(
        "Mapping file path relative to the MCP server working directory, ending in .figma.tsx or .figma.jsx, e.g. `src/ui/Button.figma.tsx`. An existing file is extended."
      ),
    props: z.array(z.string()).optional().describe("Prop names to stub in the mapping."),
    figmaFileKey: z
      .string()
      .regex(/^[A-Za-z0-9]+$/, "figmaFileKey is the part after /design/ in the file's URL")
      .optional()
      .describe(
        "The Figma file key for the mapping URL — the part after /design/ in the file's URL. Needed when list_files shows a `relay-…` key: Figma only exposes the real key to private plugins."
      ),
  }),
} as const;

export type ToolName = keyof typeof toolInputSchemas;

/** A tool's schema without its cross-field rules: what tools/list advertises. */
export function shapeOf(schema: z.ZodTypeAny): z.ZodRawShape {
  if (schema instanceof z.ZodEffects) return shapeOf(schema.innerType());
  return (schema as z.ZodObject<z.ZodRawShape>).shape;
}

// Set by a tool's handler, never by the agent, so the advertised schema lacks them: without this
// one the plugin answers with one whole read, as it does through an older leader that drops it.
const pageable = z.literal(true).optional();
const mostText = z.string().min(1);

/** What a follower sends for the tools whose handlers rewrite the agent's input first. */
const wireSchemas = {
  get_document: toolInputSchemas.get_document.extend({ pageable }),
  get_design_context: toolInputSchemas.get_design_context.extend({ pageable }),
  get_screenshot: toolInputSchemas.get_screenshot.extend({
    fit: words("tiles single").optional(),
  }),
  create_image: createImage
    .omit({ source: true, fileKey: true, downscale: true })
    .extend({ imageBase64: mostText.optional(), imageHash: mostText.optional() })
    .refine(
      (value) => (value.imageBase64 === undefined) !== (value.imageHash === undefined),
      "create_image needs exactly one of imageBase64 and imageHash"
    )
    .superRefine(checkImageTarget),
  create_svg: createSvg.omit({ source: true, fileKey: true }).extend({
    svgText: mostText.refine(
      (value) => new TextEncoder().encode(value).byteLength <= MAX_SVG_BYTES,
      `SVG source exceeds the ${MAX_SVG_BYTES} byte bridge limit`
    ),
  }),
  import_html_layers: importHtmlLayers.omit({ source: true, fileKey: true }).extend({
    // The plugin's renderer is the authority on the layer tree's full shape.
    layers: z.object({ type: mostText }).passthrough(),
    /** The relay's half of the import's report. */
    relayReport: z
      .object({
        skipped: z.record(z.string(), z.number()).optional(),
        notes: z.array(z.string()).optional(),
        note: z.string().optional(),
      })
      .optional(),
    /** The agent's params and source file: the bridge dedupes a requestKey on it, not the tree. */
    relayParamsHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "relayParamsHash must be a SHA-256 hex digest")
      .optional(),
  }),
  set_image_fill: setImageFill
    .omit({ source: true, fileKey: true })
    .extend({ imageBase64: mostText })
    .refine(...hasTarget),
} satisfies Partial<Record<ToolName, z.ZodTypeAny>>;

type WireInput<T extends ToolName> = z.output<
  T extends keyof typeof wireSchemas ? (typeof wireSchemas)[T] : (typeof toolInputSchemas)[T]
>;
/** The params each tool's request reaches the plugin with; the plugin's code imports the type. */
export type PluginParamsMap = {
  [T in ToolName]: Omit<WireInput<T>, "nodeId" | "nodeIds" | "componentId" | "fileKey">;
};

// Not `in`, which knows "toString"; Object.hasOwn is newer than the plugin's type check.
const has = (table: object, key: string): boolean => Object.keys(table).includes(key);
const isToolName = (name: unknown): name is ToolName =>
  typeof name === "string" && has(toolInputSchemas, name);

/** A follower's `tool` as it may be logged: the field is untrusted, so only a known name is. */
export function rpcToolLabel(tool: unknown): string {
  const name = typeof tool === "string" ? publicToolName(tool) : undefined;
  return isToolName(name) ? name : "unknown";
}

/** A follower's `historyAs` when it can be used. */
export const rpcHistoryAs = (value: unknown): string | false | undefined =>
  value === false || isToolName(value) ? value : undefined;

/** Tools that run in the MCP server process and never reach Figma: a follower runs them itself. */
export const SERVER_ONLY_RPC_REFUSALS: Readonly<Record<string, string>> = {
  process_image:
    "process_image runs in the MCP server process, not in Figma, so the relay's /rpc does not forward it to the plugin. Call process_image over MCP stdio, through the figma-design-relay server your client started.",
};

export interface RpcValidation {
  error: string | null;
  /** The schema's output, to forward in place of the caller's: the plugin knows only that. */
  params?: Record<string, unknown>;
}

/** An issue with its field named, which zod's own messages ("Required") don't do. */
export function describeIssue({ path, message }: z.ZodIssue): string {
  const field = path.join(".");
  if (field && message === "Required") return `${field} is required`;
  return field && !message.startsWith(field) ? `${field}: ${message}` : message;
}

/** Validate a follower's call. A type no tool has is passed through. */
export function validateRpc(
  tool: string,
  ids?: string[],
  params?: Record<string, unknown>
): RpcValidation {
  if (has(SERVER_ONLY_RPC_REFUSALS, tool)) {
    return { error: SERVER_ONLY_RPC_REFUSALS[tool] };
  }
  const name = publicToolName(tool);
  if (!isToolName(name)) return { error: null };
  // Node ids travel beside the params; the schema sees them under the tool's own field.
  const wire: Partial<Record<ToolName, z.ZodTypeAny>> = wireSchemas;
  const schema = wire[name] ?? toolInputSchemas[name];
  const shape = shapeOf(schema);
  const args: Record<string, unknown> = { nodeIds: ids, ...params };
  const single = ["rootId", "componentId"].find((field) => field in shape) ?? "nodeId";
  if (!("nodeIds" in shape)) args[single] = ids?.[0];
  const result = schema.safeParse(args);
  if (!result.success) return { error: `${name}: ${describeIssue(result.error.issues[0])}` };
  const {
    nodeId: _id,
    nodeIds: _ids,
    componentId: _component,
    fileKey: _key,
    ...rest
  } = result.data;
  return { error: null, params: rest };
}
