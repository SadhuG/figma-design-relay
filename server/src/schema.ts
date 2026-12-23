import { z } from "zod";
import type { ShapeWithTextNode } from "@figma/plugin-typings/plugin-api-standalone.js";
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
const count = (max: number, about: string) =>
  z.number().int().min(1).max(max).optional().describe(about);
const record = () => z.record(z.unknown());

const color = () =>
  z
    .string()
    .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Color must be a hex value like '#FFAA00'");
const hex = (about: string) => color().optional().describe(about);

/** A node id: "4029:12345", or "I12740:17806;12740:17793" (and deeper) inside an instance. */
const id = () =>
  z
    .string()
    .regex(
      /^(\d+:\d+|I\d+:\d+(;\d+:\d+)+)$/,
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
type Rule = [check: (value: Fields) => boolean, message: string];

const ROUTING = ["nodeId", "nodeIds", "fileKey"];
const someProperty = (kind: string): Rule => [
  (value) =>
    Object.entries(value).some(([key, set]) => set !== undefined && !ROUTING.includes(key)),
  `At least one ${kind} must be provided`,
];
/** An opacity needs the colour it belongs to. */
const colorFor = (prefix: string): Rule => [
  (value) => value[`${prefix}Opacity`] === undefined || value[`${prefix}Hex`] !== undefined,
  `${prefix}Hex is required when ${prefix}Opacity is provided`,
];
const wholeSize: Rule = [
  (value) => (value.width === undefined) === (value.height === undefined),
  "width and height must be given together",
];

const refuse = (ctx: z.RefinementCtx, message: string): void =>
  ctx.addIssue({ code: "custom", message });

const FIGJAM_SHAPES =
  "SQUARE ELLIPSE ROUNDED_RECTANGLE DIAMOND TRIANGLE_UP TRIANGLE_DOWN PARALLELOGRAM_RIGHT PARALLELOGRAM_LEFT ENG_DATABASE ENG_QUEUE ENG_FILE ENG_FOLDER TRAPEZOID PREDEFINED_PROCESS SHIELD DOCUMENT_SINGLE DOCUMENT_MULTIPLE MANUAL_INPUT HEXAGON CHEVRON PENTAGON OCTAGON STAR PLUS ARROW_LEFT ARROW_RIGHT SUMMING_JUNCTION OR SPEECH_BUBBLE INTERNAL_STORAGE";
/** Fails the type check when Figma's typings and the list above differ. */
type SameWords<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const allShapesListed: SameWords<
  Words<typeof FIGJAM_SHAPES>,
  ShapeWithTextNode["shapeType"]
> = true;
void allShapesListed;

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
    .refine(
      (value) => value.nodeId !== undefined || value.nodeIds !== undefined,
      "Either nodeId or nodeIds is required"
    )
    .refine(...someProperty("property")),
  set_solid_fill: tool({
    nodeId: nodeId("The node ID to update"),
    hex: hex("Solid color as hex (e.g. '#FFAA00'). Required unless fillHex is given."),
    fillHex: hex("Alias for hex, matching the create_* tools. Supply one of the two."),
    opacity: zeroToOne("Optional paint opacity from 0 to 1 (default 1)"),
    fillOpacity: zeroToOne("Alias for opacity, matching the create_* tools"),
    target: choice("fill stroke", "Apply to fills or strokes (default fill)"),
  }).transform(({ fillHex, fillOpacity, ...rest }, ctx) => {
    const solid = rest.hex ?? fillHex;
    if (solid === undefined) refuse(ctx, "hex is required (fillHex is accepted as an alias)");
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
    gradientTransform: z
      .array(z.array(z.number()).length(3))
      .length(2)
      .optional()
      .describe(
        "2x3 affine matrix [[a,b,tx],[c,d,ty]] mapping the unit gradient onto the shape (Figma's gradientTransform). Defaults to identity (horizontal left→right)."
      ),
    opacity: zeroToOne("Overall paint opacity (default 1)"),
    target: choice("fill stroke", "Apply to fills or strokes (default fill)"),
  }),
  set_effects: tool({
    nodeId: nodeId("The node ID to update"),
    effects: z
      .array(
        z.object({
          type: words("DROP_SHADOW INNER_SHADOW LAYER_BLUR BACKGROUND_BLUR").describe(
            "Effect type"
          ),
          color: hex("Required for shadow effects"),
          opacity: zeroToOne("Shadow alpha 0..1 (default 1)"),
          offset: z
            .object({ x: z.number(), y: z.number() })
            .optional()
            .describe("Required for shadow effects"),
          radius: atLeast0("Required blur radius"),
          spread: number(
            "Expand/contract distance (default 0). Only honored on rects/ellipses, or on frames/components/instances with visible fills and clipsContent."
          ),
          blendMode: choice(
            "PASS_THROUGH NORMAL DARKEN MULTIPLY LINEAR_BURN COLOR_BURN LIGHTEN SCREEN LINEAR_DODGE COLOR_DODGE OVERLAY SOFT_LIGHT HARD_LIGHT DIFFERENCE EXCLUSION HUE SATURATION COLOR LUMINOSITY",
            "Default NORMAL"
          ),
          visible: flag("Default true"),
        })
      )
      .describe(
        "Full replacement list of effects. Pass [] to clear all effects. Each entry is a drop/inner shadow or a layer/background blur."
      ),
  }).refine(
    ({ effects }) =>
      effects.every(({ type, color, offset, radius }) => {
        const shadow = type.endsWith("SHADOW");
        return radius !== undefined && (!shadow || (color !== undefined && offset !== undefined));
      }),
    "Required"
  ),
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
  }).refine(...someProperty("stroke property")),
  set_auto_layout: tool({
    nodeId: nodeId("The node ID to update (must be a frame)"),
    layoutMode: choice(
      "NONE HORIZONTAL VERTICAL",
      "Auto-layout direction. 'NONE' disables auto-layout."
    ),
    itemSpacing: number("Gap between children along the primary axis (pixels)"),
    counterAxisSpacing: number("Gap between wrapped rows/columns (only when layoutWrap=WRAP)"),
    paddingTop: z.number().min(0).optional(),
    paddingRight: z.number().min(0).optional(),
    paddingBottom: z.number().min(0).optional(),
    paddingLeft: z.number().min(0).optional(),
    primaryAxisAlignItems: choice(
      "MIN MAX CENTER SPACE_BETWEEN",
      "Alignment along the primary axis"
    ),
    counterAxisAlignItems: choice("MIN MAX CENTER BASELINE", "Alignment along the counter axis"),
    primaryAxisSizingMode: choice("FIXED AUTO", "AUTO = hug contents along primary axis"),
    counterAxisSizingMode: choice("FIXED AUTO", "AUTO = hug contents along counter axis"),
    layoutWrap: choice("NO_WRAP WRAP", "Allow children to wrap onto multiple rows/columns"),
  }).refine(...someProperty("auto-layout property")),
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
    styleId: z.string().describe("The ID of the animation style to apply"),
    animationStyleData: record()
      .optional()
      .describe(
        "Optional values used to configure the applied animation style (e.g. duration, timelineOffset, axis, direction)"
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
    .refine(...colorFor("fill"))
    .refine(...colorFor("stroke"))
    .refine(...colorFor("textFill"))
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
      if (node && (x || y)) {
        refuse(ctx, `Give the ${end} as ${end}NodeId or as ${end}X and ${end}Y, not both`);
      } else if (!node && !(x && y)) {
        refuse(ctx, `The ${end} needs ${end}NodeId, or both ${end}X and ${end}Y`);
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
    .refine(...colorFor("fill")),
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
const wireSchemas: Partial<Record<ToolName, z.ZodTypeAny>> = {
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
      (value) => Buffer.byteLength(value, "utf8") <= MAX_SVG_BYTES,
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
};

const isToolName = (name: unknown): name is ToolName =>
  typeof name === "string" && Object.hasOwn(toolInputSchemas, name);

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

/** Validate a follower's call. A type no tool has is passed through. */
export function validateRpc(
  tool: string,
  ids?: string[],
  params?: Record<string, unknown>
): RpcValidation {
  if (Object.hasOwn(SERVER_ONLY_RPC_REFUSALS, tool)) {
    return { error: SERVER_ONLY_RPC_REFUSALS[tool] };
  }
  const name = publicToolName(tool);
  if (!isToolName(name)) return { error: null };
  // Node ids travel beside the params; the schema sees them under the tool's own field.
  const schema = wireSchemas[name] ?? toolInputSchemas[name];
  const shape = shapeOf(schema);
  const args: Record<string, unknown> = { nodeIds: ids, ...params };
  if (!("nodeIds" in shape)) args["rootId" in shape ? "rootId" : "nodeId"] = ids?.[0];
  const result = schema.safeParse(args);
  if (!result.success) return { error: result.error.issues[0].message };
  const { nodeId: _id, nodeIds: _ids, fileKey: _key, ...rest } = result.data;
  return { error: null, params: rest };
}
