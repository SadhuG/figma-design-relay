import { z } from "zod";
import { BLANK_FILE_KEY, publicToolName, RUN_SCRIPT_FONTS } from "./types.js";
import type { ShapeWithTextNode } from "@figma/plugin-typings/plugin-api-standalone.js";

export const MAX_SVG_BYTES = 2 * 1024 * 1024;

/**
 * Figma node IDs:
 *   - top-level node:        "4029:12345"
 *   - child inside INSTANCE: "I12740:17806;12740:17793" (and deeper, semicolon-separated)
 *
 * Both forms are valid for figma.getNodeById and are returned as-is by the plugin
 * from get_selection / get_design_context.
 */

/**
 * Creates a Zod schema that validates a Figma node ID string.
 * @returns A Zod string schema for node IDs.
 */
const createFigmaNodeIdSchema = () =>
  z
    .string()
    .regex(
      /^(\d+:\d+|I\d+:\d+(;\d+:\d+)+)$/,
      "Node ID must use colon format, e.g. '4029:12345', or instance-child format 'I12740:17806;12740:17793'"
    );

/**
 * Creates a Zod schema that validates a screenshot export format.
 * @returns A Zod enum schema for export formats.
 */
const createExportFormatSchema = () => z.enum(["PNG", "SVG", "JPG", "PDF"]);

/**
 * Creates a Zod schema that validates a CSS-style hex color string.
 * @returns A Zod string schema for hex colors.
 */
const createHexColorSchema = () =>
  z
    .string()
    .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Color must be a hex value like '#FFAA00'");
const textAlignHorizontal = z.enum(["LEFT", "CENTER", "RIGHT", "JUSTIFIED"]);
const textAlignVertical = z.enum(["TOP", "CENTER", "BOTTOM"]);
const textAutoResize = z.enum(["NONE", "WIDTH_AND_HEIGHT", "HEIGHT", "TRUNCATE"]);
const shapeType = z.enum(["RECTANGLE", "ELLIPSE", "LINE"]);

type FigJamShapeType = ShapeWithTextNode["shapeType"];

const FIGJAM_SHAPE_TYPES = [
  "SQUARE",
  "ELLIPSE",
  "ROUNDED_RECTANGLE",
  "DIAMOND",
  "TRIANGLE_UP",
  "TRIANGLE_DOWN",
  "PARALLELOGRAM_RIGHT",
  "PARALLELOGRAM_LEFT",
  "ENG_DATABASE",
  "ENG_QUEUE",
  "ENG_FILE",
  "ENG_FOLDER",
  "TRAPEZOID",
  "PREDEFINED_PROCESS",
  "SHIELD",
  "DOCUMENT_SINGLE",
  "DOCUMENT_MULTIPLE",
  "MANUAL_INPUT",
  "HEXAGON",
  "CHEVRON",
  "PENTAGON",
  "OCTAGON",
  "STAR",
  "PLUS",
  "ARROW_LEFT",
  "ARROW_RIGHT",
  "SUMMING_JUNCTION",
  "OR",
  "SPEECH_BUBBLE",
  "INTERNAL_STORAGE",
] as const satisfies readonly FigJamShapeType[];

/* Type gymnastics to ensure all shape types are listed on transpile time */
type UnlistedShapeType = Exclude<FigJamShapeType, (typeof FIGJAM_SHAPE_TYPES)[number]>;
const allShapeTypesListed: [UnlistedShapeType] extends [never] ? true : UnlistedShapeType = true;

const figJamShapeType = z.enum(FIGJAM_SHAPE_TYPES);
const imageScaleMode = z.enum(["FILL", "FIT"]);

// A blank key is refused, never read as omitted: only an omitted key may use implicit routing.
const fileKeyField = z
  .string()
  .refine((key) => key.trim() !== "", { message: BLANK_FILE_KEY })
  .optional()
  .describe(
    "The fileKey of the Figma file to query. Required when multiple files are connected. Use list_files to see connected files."
  );

/** A paged read's cursor (R-VIS-02): opaque to the server, checked by the plugin. */
// Matches the plugin's MAX_CURSOR_CHARS (paged-read.ts): every cursor it hands out fits.
const cursorField = z
  .string()
  .min(1)
  .max(16_384)
  .optional()
  .describe(
    "The cursor from a paged reply, unchanged, to read its next part. Omit to read from the start. A cursor is refused once the document has changed; then read again without it."
  );

const requestKeyField = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "A key you choose for this call. Repeating the same key with the same parameters returns the first call's answer (marked duplicate: true) without running it again, while the relay keeps that job. It forgets a key 30 minutes after the job ended, sooner in a file with over 1,000 finished jobs, and when the relay restarts; the same key then runs the call again, so first make sure the first run has ended, then inspect the file. Keys are per file: pass fileKey with it, so a retry reaches the same file; without fileKey, a key that another file's job holds is refused."
  );

/** Wire-free `fields` filter shared by the JSON read tools; the server applies it after the reply. */
const fieldsListSchema = z
  .array(
    z
      .string()
      .min(1, "Each field name needs at least 1 character. Remove empty names from fields.")
      .max(64, "Each field name can be at most 64 characters. Shorten or remove the long name.")
  )
  .min(1, "fields needs at least one name. Omit fields to get the full reply.")
  .max(30, "fields lists at most 30 names. Keep the ones you need.");

function fieldsField(wrapperHint: string) {
  return fieldsListSchema
    .optional()
    .describe(
      "Optional: keep only these keys (plus children) in the reply, at every depth, to make big reads smaller. Nested values are filtered by the same list, so for fills also list type and color, or each fill comes back empty. " +
        wrapperHint
    );
}

const gradientStop = z.object({
  position: z
    .number()
    .min(0)
    .max(1)
    .describe("Stop position from 0 (start of gradient) to 1 (end)"),
  hex: createHexColorSchema().describe("Stop color as hex"),
  opacity: z.number().min(0).max(1).optional().describe("Optional per-stop alpha (default 1)"),
});

const gradientTransform = z
  .array(z.array(z.number()).length(3))
  .length(2)
  .describe(
    "2x3 affine matrix [[a,b,tx],[c,d,ty]] mapping the unit gradient onto the shape (Figma's gradientTransform). Defaults to identity (horizontal left→right)."
  );

export const setGradientFillInput = z.object({
  nodeId: createFigmaNodeIdSchema().describe("The node ID to update"),
  gradientType: z
    .enum(["LINEAR", "RADIAL", "ANGULAR", "DIAMOND"])
    .optional()
    .describe("Gradient family (default LINEAR)"),
  gradientStops: z
    .array(gradientStop)
    .min(2)
    .describe("Ordered list of gradient color stops (at least 2)"),
  gradientTransform: gradientTransform.optional(),
  opacity: z.number().min(0).max(1).optional().describe("Overall paint opacity (default 1)"),
  target: z
    .enum(["fill", "stroke"])
    .optional()
    .describe("Apply to fills or strokes (default fill)"),
  fileKey: fileKeyField,
});

export const setNodePropertiesShape = z.object({
  nodeId: createFigmaNodeIdSchema()
    .optional()
    .describe("The node ID to update. Required unless nodeIds is given."),
  nodeIds: z
    .array(createFigmaNodeIdSchema())
    .min(1)
    .optional()
    .describe(
      "Batch: apply the same property changes to multiple nodes. Required unless nodeId is given."
    ),
  name: z.string().optional().describe("Optional new node name"),
  x: z.number().optional().describe("Optional x position"),
  y: z.number().optional().describe("Optional y position"),
  width: z.number().positive().optional().describe("Optional width"),
  height: z.number().positive().optional().describe("Optional height"),
  rotation: z.number().optional().describe("Optional rotation in degrees"),
  opacity: z.number().min(0).max(1).optional().describe("Optional opacity from 0 to 1"),
  visible: z.boolean().optional().describe("Optional visibility"),
  cornerRadius: z.number().min(0).optional().describe("Optional corner radius"),
  fileKey: fileKeyField,
});

export const setNodePropertiesInput = setNodePropertiesShape
  .refine(
    (value) => value.nodeId !== undefined || value.nodeIds !== undefined,
    "Either nodeId or nodeIds is required"
  )
  .refine(
    (value) =>
      value.name !== undefined ||
      value.x !== undefined ||
      value.y !== undefined ||
      value.width !== undefined ||
      value.height !== undefined ||
      value.rotation !== undefined ||
      value.opacity !== undefined ||
      value.visible !== undefined ||
      value.cornerRadius !== undefined,
    "At least one property must be provided"
  );

const solidFillTarget = z
  .enum(["fill", "stroke"])
  .optional()
  .describe("Apply to fills or strokes (default fill)");

/**
 * Advertised shape. `fillHex`/`fillOpacity` are declared so the MCP SDK keeps
 * them instead of stripping them as unknown keys; `setSolidFillInput`
 * normalises them onto `hex`/`opacity` before the request reaches the plugin.
 */
export const setSolidFillShape = z.object({
  nodeId: createFigmaNodeIdSchema().describe("The node ID to update"),
  hex: createHexColorSchema()
    .optional()
    .describe("Solid color as hex (e.g. '#FFAA00'). Required unless fillHex is given."),
  fillHex: createHexColorSchema()
    .optional()
    .describe("Alias for hex, matching the create_* tools. Supply one of the two."),
  opacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional paint opacity from 0 to 1 (default 1)"),
  fillOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Alias for opacity, matching the create_* tools"),
  target: solidFillTarget,
  fileKey: fileKeyField,
});

/**
 * Normalises the create_* spellings onto the canonical fields. Derived from the
 * advertised shape so the two cannot drift; the canonical name wins when both
 * spellings are supplied.
 */
export const setSolidFillInput = setSolidFillShape.transform(
  ({ fillHex, fillOpacity, ...rest }, ctx) => {
    const hex = rest.hex ?? fillHex;
    if (hex === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hex"],
        message: "hex is required (fillHex is accepted as an alias)",
      });
      return z.NEVER;
    }
    return { ...rest, hex, opacity: rest.opacity ?? fillOpacity };
  }
);

const blendMode = z.enum([
  "PASS_THROUGH",
  "NORMAL",
  "DARKEN",
  "MULTIPLY",
  "LINEAR_BURN",
  "COLOR_BURN",
  "LIGHTEN",
  "SCREEN",
  "LINEAR_DODGE",
  "COLOR_DODGE",
  "OVERLAY",
  "SOFT_LIGHT",
  "HARD_LIGHT",
  "DIFFERENCE",
  "EXCLUSION",
  "HUE",
  "SATURATION",
  "COLOR",
  "LUMINOSITY",
]);

const shadowEffect = z.object({
  type: z.enum(["DROP_SHADOW", "INNER_SHADOW"]),
  color: createHexColorSchema().describe("Shadow color as hex"),
  opacity: z.number().min(0).max(1).optional().describe("Shadow alpha 0..1 (default 1)"),
  offset: z
    .object({
      x: z.number(),
      y: z.number(),
    })
    .describe("Shadow offset in pixels"),
  radius: z.number().min(0).describe("Blur radius (>= 0)"),
  spread: z
    .number()
    .optional()
    .describe(
      "Expand/contract distance (default 0). Only honored on rects/ellipses, or on frames/components/instances with visible fills and clipsContent."
    ),
  blendMode: blendMode.optional().describe("Default NORMAL"),
  visible: z.boolean().optional().describe("Default true"),
});

const blurEffect = z.object({
  type: z.enum(["LAYER_BLUR", "BACKGROUND_BLUR"]),
  radius: z.number().min(0).describe("Blur radius (>= 0)"),
  visible: z.boolean().optional().describe("Default true"),
});

const effectInput = z.object({
  type: z
    .enum(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"])
    .describe("Effect type"),
  color: createHexColorSchema().optional().describe("Required for shadow effects"),
  opacity: z.number().min(0).max(1).optional().describe("Shadow alpha 0..1 (default 1)"),
  offset: z
    .object({
      x: z.number(),
      y: z.number(),
    })
    .optional()
    .describe("Required for shadow effects"),
  radius: z.number().min(0).optional().describe("Required blur radius"),
  spread: z
    .number()
    .optional()
    .describe(
      "Expand/contract distance (default 0). Only honored on rects/ellipses, or on frames/components/instances with visible fills and clipsContent."
    ),
  blendMode: blendMode.optional().describe("Default NORMAL"),
  visible: z.boolean().optional().describe("Default true"),
});

const effectRuntimeSchema = z.discriminatedUnion("type", [shadowEffect, blurEffect]);

export const setSelectionInput = z.object({
  nodeIds: z
    .array(createFigmaNodeIdSchema())
    .describe("Node IDs to select. Pass [] to clear the selection."),
  fileKey: fileKeyField,
});

export const scrollAndZoomIntoViewInput = z.object({
  nodeIds: z.array(createFigmaNodeIdSchema()).min(1).describe("Node IDs to frame in the viewport"),
  fileKey: fileKeyField,
});

export const groupNodesInput = z.object({
  nodeIds: z
    .array(createFigmaNodeIdSchema())
    .min(1)
    .describe("Node IDs to group. Must share a common parent."),
  parentId: createFigmaNodeIdSchema()
    .optional()
    .describe(
      "Optional explicit parent for the new group. Defaults to the shared parent of the input nodes."
    ),
  name: z.string().optional().describe("Optional name for the new group"),
  fileKey: fileKeyField,
});

export const ungroupNodeInput = z.object({
  nodeId: createFigmaNodeIdSchema().describe(
    "Group or frame to ungroup. Children move up to its parent and the wrapper is removed."
  ),
  fileKey: fileKeyField,
});

export const setEffectsShape = z.object({
  nodeId: createFigmaNodeIdSchema().describe("The node ID to update"),
  effects: z
    .array(effectInput)
    .describe(
      "Full replacement list of effects. Pass [] to clear all effects. Each entry is a drop/inner shadow or a layer/background blur."
    ),
  fileKey: fileKeyField,
});

export const setEffectsInput = setEffectsShape.superRefine((value, ctx) => {
  value.effects.forEach((effect, index) => {
    const result = effectRuntimeSchema.safeParse(effect);
    if (result.success) return;

    for (const issue of result.error.issues) {
      ctx.addIssue({
        ...issue,
        path: ["effects", index, ...issue.path],
      });
    }
  });
});

export const setStrokePropertiesInput = z.object({
  nodeId: createFigmaNodeIdSchema().describe("The node ID to update"),
  strokeWeight: z.number().min(0).optional().describe("Stroke thickness in pixels"),
  strokeAlign: z
    .enum(["INSIDE", "OUTSIDE", "CENTER"])
    .optional()
    .describe("How the stroke is positioned relative to the geometry edge"),
  dashPattern: z
    .array(z.number().min(0))
    .optional()
    .describe("Dash pattern as [dash, gap, dash, gap, ...] in pixels. Pass [] for a solid stroke."),
  strokeCap: z
    .enum(["NONE", "ROUND", "SQUARE", "ARROW_LINES", "ARROW_EQUILATERAL"])
    .optional()
    .describe("End-cap style (only meaningful on open paths/lines)"),
  strokeJoin: z.enum(["MITER", "BEVEL", "ROUND"]).optional().describe("Corner join style"),
  fileKey: fileKeyField,
});

export const setAutoLayoutInput = z.object({
  nodeId: createFigmaNodeIdSchema().describe("The node ID to update (must be a frame)"),
  layoutMode: z
    .enum(["NONE", "HORIZONTAL", "VERTICAL"])
    .optional()
    .describe("Auto-layout direction. 'NONE' disables auto-layout."),
  itemSpacing: z
    .number()
    .optional()
    .describe("Gap between children along the primary axis (pixels)"),
  counterAxisSpacing: z
    .number()
    .optional()
    .describe("Gap between wrapped rows/columns (only when layoutWrap=WRAP)"),
  paddingTop: z.number().min(0).optional(),
  paddingRight: z.number().min(0).optional(),
  paddingBottom: z.number().min(0).optional(),
  paddingLeft: z.number().min(0).optional(),
  primaryAxisAlignItems: z
    .enum(["MIN", "MAX", "CENTER", "SPACE_BETWEEN"])
    .optional()
    .describe("Alignment along the primary axis"),
  counterAxisAlignItems: z
    .enum(["MIN", "MAX", "CENTER", "BASELINE"])
    .optional()
    .describe("Alignment along the counter axis"),
  primaryAxisSizingMode: z
    .enum(["FIXED", "AUTO"])
    .optional()
    .describe("AUTO = hug contents along primary axis"),
  counterAxisSizingMode: z
    .enum(["FIXED", "AUTO"])
    .optional()
    .describe("AUTO = hug contents along counter axis"),
  layoutWrap: z
    .enum(["NO_WRAP", "WRAP"])
    .optional()
    .describe("Allow children to wrap onto multiple rows/columns"),
  fileKey: fileKeyField,
});

export const createPageInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional page name (defaults to Figma's 'Page N')"),
  setAsCurrent: z
    .boolean()
    .optional()
    .describe("When true, switch the editor to the new page after creating it (default false)"),
  fileKey: fileKeyField,
});

export const createFrameInput = z.object({
  name: z.string().optional().describe("Optional frame name"),
  parentId: createFigmaNodeIdSchema()
    .optional()
    .describe("Optional parent node ID to append the frame into"),
  x: z.number().optional().describe("Optional x position"),
  y: z.number().optional().describe("Optional y position"),
  width: z.number().positive().optional().describe("Frame width"),
  height: z.number().positive().optional().describe("Frame height"),
  fillHex: createHexColorSchema().optional().describe("Optional solid fill color as hex"),
  fillOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional solid fill opacity from 0 to 1"),
  fileKey: fileKeyField,
});

/**
 * Advertised shape. `characters` is declared so the MCP SDK keeps it instead of
 * stripping it as an unknown key; `setTextContentInput` normalises it onto
 * `text` before the request reaches the plugin.
 */
export const setTextContentShape = z.object({
  nodeId: createFigmaNodeIdSchema().describe("The text node ID to update"),
  text: z
    .string()
    .optional()
    .describe("The new text content. Required unless characters is given."),
  characters: z
    .string()
    .optional()
    .describe("Alias for text, matching create_text. Supply one of the two."),
  fileKey: fileKeyField,
});

/**
 * Normalises `characters` onto `text`. Derived from the advertised shape so the
 * two cannot drift; `text` wins when both spellings are supplied.
 */
export const setTextContentInput = setTextContentShape.transform(({ characters, ...rest }, ctx) => {
  const text = rest.text ?? characters;
  if (text === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["text"],
      message: "text is required (characters is accepted as an alias)",
    });
    return z.NEVER;
  }
  return { ...rest, text };
});

export const setTextPropertiesShape = z.object({
  nodeId: createFigmaNodeIdSchema().describe("The text node ID to update"),
  fontFamily: z.string().optional().describe("Optional font family"),
  fontStyle: z.string().optional().describe("Optional font style"),
  fontSize: z.number().positive().optional().describe("Optional font size"),
  textAlignHorizontal: textAlignHorizontal.optional().describe("Optional horizontal alignment"),
  textAlignVertical: textAlignVertical.optional().describe("Optional vertical alignment"),
  textAutoResize: textAutoResize.optional().describe("Optional text auto-resize mode"),
  lineHeightPx: z.number().positive().optional().describe("Optional line height in pixels"),
  letterSpacingPx: z.number().optional().describe("Optional letter spacing in pixels"),
  fillHex: createHexColorSchema().optional().describe("Optional text fill color as hex"),
  fillOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional text fill opacity from 0 to 1"),
  x: z.number().optional().describe("Optional x position"),
  y: z.number().optional().describe("Optional y position"),
  width: z.number().positive().optional().describe("Optional width"),
  height: z.number().positive().optional().describe("Optional height"),
  fileKey: fileKeyField,
});

export const setTextPropertiesInput = setTextPropertiesShape
  .refine(
    (value) =>
      value.fontFamily !== undefined ||
      value.fontStyle !== undefined ||
      value.fontSize !== undefined ||
      value.textAlignHorizontal !== undefined ||
      value.textAlignVertical !== undefined ||
      value.textAutoResize !== undefined ||
      value.lineHeightPx !== undefined ||
      value.letterSpacingPx !== undefined ||
      value.fillHex !== undefined ||
      value.fillOpacity !== undefined ||
      value.x !== undefined ||
      value.y !== undefined ||
      value.width !== undefined ||
      value.height !== undefined,
    "At least one text property must be provided"
  )
  .refine(
    (value) => value.fillOpacity === undefined || value.fillHex !== undefined,
    "fillHex is required when fillOpacity is provided"
  );

export const createTextShape = z.object({
  name: z.string().optional().describe("Optional text node name"),
  parentId: createFigmaNodeIdSchema()
    .optional()
    .describe("Optional parent node ID to append the text into"),
  characters: z.string().optional().describe("Initial text content"),
  fontFamily: z.string().optional().describe("Font family, defaults to Inter"),
  fontStyle: z.string().optional().describe("Font style, defaults to Regular"),
  fontSize: z.number().positive().optional().describe("Optional font size"),
  textAlignHorizontal: textAlignHorizontal.optional().describe("Optional horizontal alignment"),
  textAutoResize: textAutoResize.optional().describe("Optional text auto-resize mode"),
  fillHex: createHexColorSchema().optional().describe("Optional text fill color as hex"),
  fillOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional text fill opacity from 0 to 1"),
  x: z.number().optional().describe("Optional x position"),
  y: z.number().optional().describe("Optional y position"),
  width: z.number().positive().optional().describe("Optional width"),
  height: z.number().positive().optional().describe("Optional height"),
  fileKey: fileKeyField,
});

export const createTextInput = createTextShape.refine(
  (value) => value.fillOpacity === undefined || value.fillHex !== undefined,
  "fillHex is required when fillOpacity is provided"
);

/** A size is applied with one resize call, so it needs both halves or neither. */
const bothOrNeitherSize = (value: { width?: number; height?: number }) =>
  (value.width === undefined) === (value.height === undefined);
const SIZE_PAIR_MESSAGE = "width and height must be given together";

/** Adds an issue when an opacity arrives without the colour it belongs to. */
const requireColorFor = (
  value: Record<string, unknown>,
  ctx: z.RefinementCtx,
  pairs: ReadonlyArray<readonly [opacity: string, color: string]>
) => {
  for (const [opacity, color] of pairs) {
    if (value[opacity] !== undefined && value[color] === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [opacity],
        message: `${color} is required when ${opacity} is provided`,
      });
    }
  }
};

/** `text` is canonical; `characters` (upstream's and create_text's spelling) is an alias. */
const labelFields = {
  text: z
    .string()
    .optional()
    .describe("Label text (default empty). `characters` is accepted as an alias."),
  characters: z.string().optional().describe("Alias for text, matching create_text."),
};

/** Folds `characters` into `text`; `text` wins, and no label at all means an empty one. */
const normaliseLabel = <T extends { text?: string; characters?: string }>({
  characters,
  ...rest
}: T): Omit<T, "characters"> & { text: string } => ({
  ...rest,
  text: rest.text ?? characters ?? "",
});

const optionalParentId = (what: string) =>
  createFigmaNodeIdSchema()
    .optional()
    .describe(`Optional parent node ID (a section or frame) to append the ${what} into`);

/**
 * Advertised shape. `characters` is declared so the MCP SDK keeps it;
 * `createStickyInput` normalises it onto `text` before the request is sent.
 */
export const createStickyShape = z.object({
  ...labelFields,
  name: z.string().optional().describe("Optional sticky name"),
  parentId: optionalParentId("sticky"),
  isWideWidth: z.boolean().optional().describe("true for the wide sticky shape (default false)"),
  x: z.number().optional().describe("Optional x position, relative to the parent"),
  y: z.number().optional().describe("Optional y position, relative to the parent"),
  fileKey: fileKeyField,
});

export const createStickyInput = createStickyShape.transform(normaliseLabel);

export const createShapeWithTextShape = z.object({
  ...labelFields,
  shapeType: figJamShapeType
    .optional()
    .describe(
      "FigJam shape (default SQUARE). Includes flowchart shapes such as DIAMOND, ENG_DATABASE and PREDEFINED_PROCESS."
    ),
  name: z.string().optional().describe("Optional shape name"),
  parentId: optionalParentId("shape"),
  x: z.number().optional().describe("Optional x position, relative to the parent"),
  y: z.number().optional().describe("Optional y position, relative to the parent"),
  width: z.number().positive().optional().describe("Optional width; give height too"),
  height: z.number().positive().optional().describe("Optional height; give width too"),
  rotation: z.number().optional().describe("Optional rotation in degrees"),
  fontFamily: z
    .string()
    .optional()
    .describe("Label font family (default: the shape's own, Inter Medium)"),
  fontStyle: z.string().optional().describe("Label font style, used with fontFamily"),
  fontSize: z.number().positive().optional().describe("Optional label font size"),
  fillHex: createHexColorSchema().optional().describe("Optional fill color as hex"),
  fillOpacity: z.number().min(0).max(1).optional().describe("Optional fill opacity from 0 to 1"),
  strokeHex: createHexColorSchema().optional().describe("Optional stroke color as hex"),
  strokeOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional stroke opacity from 0 to 1"),
  strokeWeight: z.number().positive().optional().describe("Optional stroke weight"),
  textFillHex: createHexColorSchema().optional().describe("Optional label text color as hex"),
  textFillOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional label text opacity from 0 to 1"),
  fileKey: fileKeyField,
});

export const createShapeWithTextInput = createShapeWithTextShape
  .superRefine((value, ctx) => {
    if (!bothOrNeitherSize(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: SIZE_PAIR_MESSAGE });
    }
    requireColorFor(value, ctx, [
      ["fillOpacity", "fillHex"],
      ["strokeOpacity", "strokeHex"],
      ["textFillOpacity", "textFillHex"],
    ]);
  })
  .transform(normaliseLabel);

const connectorAnchor = z
  .enum(["top", "bottom", "left", "right", "auto"])
  .describe("Which side of the node the end attaches to (default auto)");

export const createConnectorShape = z.object({
  startNodeId: createFigmaNodeIdSchema()
    .optional()
    .describe("Node the connector starts at. Give this or startX and startY."),
  startX: z.number().optional().describe("Free start x, relative to the parent"),
  startY: z.number().optional().describe("Free start y, relative to the parent"),
  startAnchor: connectorAnchor.optional().describe("Side of the start node (needs startNodeId)"),
  endNodeId: createFigmaNodeIdSchema()
    .optional()
    .describe("Node the connector ends at. Give this or endX and endY."),
  endX: z.number().optional().describe("Free end x, relative to the parent"),
  endY: z.number().optional().describe("Free end y, relative to the parent"),
  endAnchor: connectorAnchor.optional().describe("Side of the end node (needs endNodeId)"),
  text: z.string().optional().describe("Optional label on the connector."),
  name: z.string().optional().describe("Optional connector name"),
  parentId: optionalParentId("connector"),
  strokeWeight: z.number().positive().optional().describe("Optional stroke weight"),
  strokeHex: createHexColorSchema().optional().describe("Optional stroke color as hex"),
  fileKey: fileKeyField,
});

export const createConnectorInput = createConnectorShape.superRefine((value, ctx) => {
  for (const end of ["start", "end"] as const) {
    const id = value[`${end}NodeId`];
    const x = value[`${end}X`];
    const y = value[`${end}Y`];
    const coordinates = x !== undefined || y !== undefined;
    if (id !== undefined && coordinates) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [`${end}NodeId`],
        message: `Give the ${end} as ${end}NodeId or as ${end}X and ${end}Y, not both`,
      });
    } else if (id === undefined && (x === undefined || y === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [`${end}NodeId`],
        message: `The ${end} needs ${end}NodeId, or both ${end}X and ${end}Y`,
      });
    }
    if (value[`${end}Anchor`] !== undefined && id === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [`${end}Anchor`],
        message: `${end}Anchor requires ${end}NodeId: a free end has no side to attach to`,
      });
    }
  }
});

export const createSectionShape = z.object({
  name: z.string().optional().describe("Optional section name"),
  parentId: optionalParentId("section"),
  x: z.number().optional().describe("Optional x position, relative to the parent"),
  y: z.number().optional().describe("Optional y position, relative to the parent"),
  width: z.number().positive().optional().describe("Optional width; give height too"),
  height: z.number().positive().optional().describe("Optional height; give width too"),
  fillHex: createHexColorSchema().optional().describe("Optional background color as hex"),
  fillOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional background opacity from 0 to 1"),
  sectionContentsHidden: z
    .boolean()
    .optional()
    .describe("true to hide the section's contents in the canvas (default false)"),
  fileKey: fileKeyField,
});

export const createSectionInput = createSectionShape.superRefine((value, ctx) => {
  if (!bothOrNeitherSize(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: SIZE_PAIR_MESSAGE });
  }
  requireColorFor(value, ctx, [["fillOpacity", "fillHex"]]);
});

export const createShapeShape = z.object({
  shapeType: shapeType.describe("Shape type to create"),
  name: z.string().optional().describe("Optional shape name"),
  parentId: createFigmaNodeIdSchema()
    .optional()
    .describe("Optional parent node ID to append the shape into"),
  x: z.number().optional().describe("Optional x position"),
  y: z.number().optional().describe("Optional y position"),
  width: z.number().positive().optional().describe("Optional width"),
  height: z.number().positive().optional().describe("Optional height"),
  rotation: z.number().optional().describe("Optional rotation in degrees"),
  cornerRadius: z
    .number()
    .min(0)
    .optional()
    .describe("Optional corner radius for supported shapes"),
  fillHex: createHexColorSchema().optional().describe("Optional fill color as hex"),
  fillOpacity: z.number().min(0).max(1).optional().describe("Optional fill opacity from 0 to 1"),
  strokeHex: createHexColorSchema().optional().describe("Optional stroke color as hex"),
  strokeOpacity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional stroke opacity from 0 to 1"),
  strokeWeight: z.number().positive().optional().describe("Optional stroke weight"),
  fileKey: fileKeyField,
});

export const createShapeInput = createShapeShape
  .refine(
    (value) => value.fillOpacity === undefined || value.fillHex !== undefined,
    "fillHex is required when fillOpacity is provided"
  )
  .refine(
    (value) => value.strokeOpacity === undefined || value.strokeHex !== undefined,
    "strokeHex is required when strokeOpacity is provided"
  )
  .refine(
    (value) => value.shapeType !== "LINE" || value.fillHex === undefined,
    "LINE shapes do not support fillHex — use strokeHex instead"
  )
  .refine(
    (value) => value.shapeType !== "LINE" || value.strokeHex !== undefined,
    "LINE shapes require strokeHex (lines have no fill and would be invisible otherwise)"
  );

export const createImageShape = z.object({
  source: z
    .string()
    .min(1)
    .describe(
      "Image source. Accepts a local file path (absolute or relative to the MCP server cwd), an http/https URL, or a data URI. The same file, URL or data is uploaded to Figma once per file per relay session; repeats reuse the upload."
    ),
  name: z.string().optional().describe("Optional image node name"),
  parentId: createFigmaNodeIdSchema()
    .optional()
    .describe("Optional parent node ID to append the image into"),
  x: z.number().optional().describe("Optional x position"),
  y: z.number().optional().describe("Optional y position"),
  width: z.number().positive().optional().describe("Optional width"),
  height: z.number().positive().optional().describe("Optional height"),
  cornerRadius: z.number().min(0).optional().describe("Optional corner radius"),
  scaleMode: imageScaleMode
    .optional()
    .describe("How the image should fit its bounds: FILL (default) or FIT"),
  targetNodeId: createFigmaNodeIdSchema()
    .optional()
    .describe(
      "Fill this existing node with the image instead of creating a rectangle. The paint is appended to the node's fills. Cannot be combined with parentId, x, y, width, height, name or cornerRadius. Returns the node's id, type and name plus imageHash."
    ),
  replaceFills: z
    .boolean()
    .optional()
    .describe(
      "With targetNodeId: replace all of the node's fills with the image instead of appending. Required when the node has mixed fills (for example text with several colors)."
    ),
  downscale: z
    .boolean()
    .optional()
    .describe(
      "Default true: an image over 4096 px on its long side is shrunk to 4096 px before upload, and the result reports originalSize and finalSize. Pass false to refuse such an image instead. Images over 40 million pixels and GIFs over 4096 px are always refused."
    ),
  fileKey: fileKeyField,
});

const TARGET_CONFLICTS = ["parentId", "x", "y", "width", "height", "name", "cornerRadius"] as const;

/** `targetNodeId` fills an existing node, so every field that places or styles a new one is refused. */
function refineImageTarget(
  value: Partial<
    Record<(typeof TARGET_CONFLICTS)[number] | "targetNodeId" | "replaceFills", unknown>
  >,
  ctx: z.RefinementCtx
): void {
  if (value.targetNodeId === undefined) {
    if (value.replaceFills !== undefined) {
      ctx.addIssue({ code: "custom", message: "replaceFills needs targetNodeId" });
    }
    return;
  }
  const clashes = TARGET_CONFLICTS.filter((key) => value[key] !== undefined);
  if (clashes.length > 0) {
    ctx.addIssue({
      code: "custom",
      message: `targetNodeId fills an existing node, so it can't be combined with ${clashes.join(", ")}. Remove ${clashes.join(", ")}, or leave out targetNodeId to create a new rectangle.`,
    });
  }
}

export const createImageInput = createImageShape.superRefine(refineImageTarget);

export const createSvgInput = z.object({
  source: z
    .string()
    .min(1)
    .describe(
      "SVG source: raw <svg> markup, or a .svg file path relative to the MCP server working directory (it must stay inside it). URLs and data URIs are not fetched. At most 2097152 UTF-8 bytes."
    ),
  name: z.string().optional().describe("Optional SVG node name"),
  parentId: createFigmaNodeIdSchema()
    .optional()
    .describe("Optional parent node ID to append the editable SVG into"),
  x: z.number().optional().describe("Optional x position"),
  y: z.number().optional().describe("Optional y position"),
  width: z.number().positive().optional().describe("Optional width"),
  height: z.number().positive().optional().describe("Optional height"),
  fileKey: fileKeyField,
});

const imageSidePx = z.number().int().min(1).max(16384);

/** The resize, crop and convert settings; the tool's input shape; the relay turns them into the image runner's op. */
const processImageOpFields = {
  maxSidePx: imageSidePx
    .optional()
    .describe(
      "Upper bound for the longer side in px (1-16384), not an exact size. The image fits inside every size given and keeps its proportions. Never enlarges. Results are limited to 40 million pixels."
    ),
  width: imageSidePx
    .optional()
    .describe(
      "Upper bound for the width in px (1-16384), not an exact size. The image fits inside every size given and keeps its proportions. Never enlarges. Results are limited to 40 million pixels."
    ),
  height: imageSidePx
    .optional()
    .describe(
      "Upper bound for the height in px (1-16384), not an exact size. The image fits inside every size given and keeps its proportions. Never enlarges. Results are limited to 40 million pixels."
    ),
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
  format: z
    .enum(["png", "jpeg", "webp"])
    .optional()
    .describe(
      "Output format (png, jpeg or webp). Defaults to output.path's extension, else the source's format. GIFs can only be measured, not converted."
    ),
  quality: z
    .number()
    .min(0.1)
    .max(1)
    .optional()
    .describe("JPEG or WebP quality, 0.1-1. Ignored for PNG."),
  info: z
    .boolean()
    .optional()
    .describe(
      "Report the image's size and format only; nothing is written. Also the result when nothing else is asked. The only option for a GIF."
    ),
};

export const processImageInput = z.object({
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
      (s) => [s.path, s.url, s.base64].filter((v) => v !== undefined).length === 1,
      "Pass exactly one of source.path, source.url or source.base64."
    ),
  ...processImageOpFields,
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
});

/**
 * A serialized layer tree produced by html-figma's browser `htmlToFigma()`.
 * The tree is validated loosely here (root must at least carry a node type);
 * the plugin-side renderer is the authority on the full shape.
 */
const htmlLayerTree = z
  .object({ type: z.string().min(1) })
  .passthrough()
  .describe("Root LayerNode of an html-figma serialization");

export const importHtmlLayersInput = z.object({
  source: z
    .string()
    .min(1)
    .describe(
      "Path to a JSON file containing an html-figma htmlToFigma() layer tree, relative to the MCP server cwd (absolute paths must stay inside it)."
    ),
  name: z
    .string()
    .optional()
    .describe("Optional name for the wrapper frame (default: 'imported layers')"),
  parentId: createFigmaNodeIdSchema()
    .optional()
    .describe(
      "Optional parent node ID (frame/section) to append the wrapper frame into. x/y become relative to that parent."
    ),
  x: z.number().optional().describe("Optional x position of the wrapper frame"),
  y: z.number().optional().describe("Optional y position of the wrapper frame"),
  requestKey: requestKeyField,
  fileKey: fileKeyField,
});

export const fitToContentInput = z.object({
  nodeId: createFigmaNodeIdSchema().describe(
    "Section node ID to resize around its children (SECTION nodes only)"
  ),
  padding: z
    .number()
    .min(0)
    .optional()
    .describe("Whitespace to leave around the content bounding box (default 0)"),
  fileKey: fileKeyField,
});

export const distributeInput = z.object({
  nodeIds: z
    .array(createFigmaNodeIdSchema())
    .min(3)
    .describe("List of node IDs to distribute (at least 3)"),
  fileKey: fileKeyField,
});

export const alignToGridInput = z.object({
  nodeIds: z.array(createFigmaNodeIdSchema()).min(1).describe("List of node IDs to align"),
  gridSize: z.number().positive().describe("Grid spacing to snap positions to"),
  fileKey: fileKeyField,
});

const placeRelativeInput = z.object({
  nodeId: createFigmaNodeIdSchema().describe("Node to move"),
  relativeToId: createFigmaNodeIdSchema().describe("Reference node to place against"),
  gap: z.number().min(0).optional().describe("Gap between the two nodes' edges (default 0)"),
  align: z
    .enum(["start", "center"])
    .optional()
    .describe("Alignment of the moved node against the reference edge (default start)"),
  fileKey: fileKeyField,
});

export const placeBelowInput = placeRelativeInput;

export const placeRightOfInput = placeRelativeInput;

export const duplicateWithOffsetInput = z.object({
  nodeIds: z.array(createFigmaNodeIdSchema()).min(1).describe("List of node IDs to duplicate"),
  offsetX: z.number().describe("Horizontal offset applied to each duplicate"),
  offsetY: z.number().describe("Vertical offset applied to each duplicate"),
  fileKey: fileKeyField,
});

export const toolInputSchemas = {
  get_document: z.object({
    fields: fieldsField(
      "Children are always kept, so list only the per-node keys you want, such as id, name and type. On a paged reply it trims each part's nodes and keeps their ids."
    ),
    cursor: cursorField,
    fileKey: fileKeyField,
  }),

  get_selection: z.object({
    fields: fieldsField(
      "The reply is a list of nodes; children are always kept, so list only the per-node keys you want, such as id, name and type."
    ),
    fileKey: fileKeyField,
  }),

  get_layout_tree: z.object({
    rootId: createFigmaNodeIdSchema(),
    maxNodes: z.number().int().min(1).max(10000).optional(),
    fields: fieldsField(
      "Include nodes (the flat list of layers), and truncated if you want to know whether the list was cut, plus the per-node keys you want."
    ),
    fileKey: fileKeyField,
  }),

  get_node: z.object({
    nodeId: createFigmaNodeIdSchema().describe(
      "The node ID to fetch. Accepts top-level IDs like '4029:12345' and instance-child IDs like 'I12740:17806;12740:17793'."
    ),
    includePrototype: z
      .boolean()
      .optional()
      .describe(
        "When true, adds a `prototype` field with the reactions on this node and its descendants (the scan get_prototype_connections returns). Design files and Dev Mode only."
      ),
    fields: fieldsField(
      "Children are always kept, so list only the per-node keys you want, such as id, name and type."
    ),
    fileKey: fileKeyField,
  }),

  get_prototype_connections: z.object({
    nodeId: createFigmaNodeIdSchema()
      .optional()
      .describe(
        "Root to scan (a page, screen, button, or instance). The node and all descendants, including instance sublayers, are inspected. Omit to scan the current page."
      ),
    maxNodes: z
      .number()
      .int()
      .min(1)
      .max(50000)
      .optional()
      .describe("Stop after inspecting this many nodes (default 5000); `truncated` reports it."),
    includeEmpty: z
      .boolean()
      .optional()
      .describe("Also list nodes that support reactions but have none (default false)."),
    fileKey: fileKeyField,
  }),

  trace_prototype_flow: z.object({
    nodeId: createFigmaNodeIdSchema().describe(
      "Screen (or any node inside one) to start from. Screen-to-screen navigation is followed breadth-first."
    ),
    maxScreens: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("Maximum screens to expand (default 25); the rest are listed in `pending`."),
    maxNodesPerScreen: z
      .number()
      .int()
      .min(1)
      .max(50000)
      .optional()
      .describe("Maximum nodes to inspect on each screen (default 5000)."),
    fileKey: fileKeyField,
  }),

  get_styles: z.object({
    fields: fieldsField(
      "Include the categories you want (paints, text, effects, grids), plus the keys you want from each."
    ),
    fileKey: fileKeyField,
  }),

  get_metadata: z.object({
    fileKey: fileKeyField,
  }),

  get_design_context: z.object({
    nodeId: createFigmaNodeIdSchema()
      .optional()
      .describe(
        "Node to describe. When omitted, uses the current selection, falling back to the current page."
      ),
    // A decimal was accepted before 0.15.0, so it is rounded down rather than refused.
    depth: z
      .number()
      .min(0)
      // Held to the largest safe whole number, the most a paged read's cursor carries.
      .transform((value) => Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER))
      .optional()
      .describe(
        "How many levels deep to traverse the node tree, a whole number (default 2; a decimal is rounded down)"
      ),
    format: z
      .enum(["react", "html", "css", "json"])
      .optional()
      .describe("Reference code format (default react)"),
    assetDir: z
      .string()
      .optional()
      .describe(
        "Directory, relative to the MCP server working directory, to export icons and images into. Omit to skip asset export."
      ),
    cursor: cursorField.describe(
      "The cursor named on the last line of a paged reply (More: … with cursor <c>), to read its next part. The cursor sets the node and depth, so nodeId and depth are not read. Omit to read from the start."
    ),
    fileKey: fileKeyField,
  }),

  get_variable_defs: z.object({
    fields: fieldsField(
      "Include collections and variables, plus the keys you want from each. Variable values are keyed by mode id and cannot survive a filter; read without fields to get them."
    ),
    fileKey: fileKeyField,
  }),

  get_screenshot: z.object({
    nodeIds: z
      .array(createFigmaNodeIdSchema())
      .optional()
      .describe(
        "Optional list of node IDs to export. Accepts top-level IDs like '4029:12345' and instance-child IDs like 'I12740:17806;12740:17793'. Never use hyphens. If empty, exports the current selection."
      ),
    format: createExportFormatSchema()
      .optional()
      .describe("Export format: PNG (default) or SVG or JPG or PDF"),
    scale: z.number().optional().describe("Export scale for raster formats (default 2)"),
    clip: z
      .boolean()
      .optional()
      .describe(
        "When true, export using Figma's absolute node bounds (REST use_absolute_bounds / plugin useAbsoluteBounds) so PNGs are clipped to the node's logical bounds"
      ),
    raw: z
      .boolean()
      .optional()
      .describe(
        "When true, skip fitting: the plugin's exports come back as base64 JSON text, uncut and unresized (large exports can overflow an agent's limits)."
      ),
    fileKey: fileKeyField,
  }),

  set_node_visibility: z.object({
    items: z
      .array(
        z.object({
          nodeId: createFigmaNodeIdSchema().describe("The node ID to modify"),
          visible: z.boolean().describe("true to show, false to hide"),
        })
      )
      .min(1)
      .describe("List of nodes with their target visibility"),
    fileKey: fileKeyField,
  }),

  set_text_content: setTextContentInput,

  set_text_properties: setTextPropertiesInput,

  set_gradient_fill: setGradientFillInput,

  set_solid_fill: setSolidFillInput,

  set_effects: setEffectsInput,

  set_stroke_properties: setStrokePropertiesInput.refine(
    (value) =>
      value.strokeWeight !== undefined ||
      value.strokeAlign !== undefined ||
      value.dashPattern !== undefined ||
      value.strokeCap !== undefined ||
      value.strokeJoin !== undefined,
    "At least one stroke property must be provided"
  ),

  set_auto_layout: setAutoLayoutInput.refine(
    (value) =>
      value.layoutMode !== undefined ||
      value.itemSpacing !== undefined ||
      value.counterAxisSpacing !== undefined ||
      value.paddingTop !== undefined ||
      value.paddingRight !== undefined ||
      value.paddingBottom !== undefined ||
      value.paddingLeft !== undefined ||
      value.primaryAxisAlignItems !== undefined ||
      value.counterAxisAlignItems !== undefined ||
      value.primaryAxisSizingMode !== undefined ||
      value.counterAxisSizingMode !== undefined ||
      value.layoutWrap !== undefined,
    "At least one auto-layout property must be provided"
  ),

  set_node_properties: setNodePropertiesInput,

  create_page: createPageInput,

  create_frame: createFrameInput.refine(
    (value) => value.fillOpacity === undefined || value.fillHex !== undefined,
    "fillHex is required when fillOpacity is provided"
  ),

  create_text: createTextInput,

  create_shape: createShapeInput,

  create_image: createImageInput,

  create_svg: createSvgInput,

  process_image: processImageInput,

  import_html_layers: importHtmlLayersInput,

  duplicate_nodes: z.object({
    nodeIds: z.array(createFigmaNodeIdSchema()).min(1).describe("List of node IDs to duplicate"),
    fileKey: fileKeyField,
  }),

  fit_to_content: fitToContentInput,

  distribute_horizontally: distributeInput,

  distribute_vertically: distributeInput,

  align_to_grid: alignToGridInput,

  place_below: placeBelowInput,

  place_right_of: placeRightOfInput,

  duplicate_with_offset: duplicateWithOffsetInput,

  reparent_nodes: z.object({
    nodeIds: z.array(createFigmaNodeIdSchema()).min(1).describe("List of node IDs to move"),
    parentId: createFigmaNodeIdSchema().describe("Destination parent node ID"),
    fileKey: fileKeyField,
  }),

  group_nodes: groupNodesInput,

  ungroup_node: ungroupNodeInput,

  set_selection: setSelectionInput,

  scroll_and_zoom_into_view: scrollAndZoomIntoViewInput,

  delete_nodes: z.object({
    nodeIds: z.array(createFigmaNodeIdSchema()).min(1).describe("List of node IDs to delete"),
    confirm: z.boolean().describe("Must be true to confirm deletion"),
    fileKey: fileKeyField,
  }),

  save_screenshots: z.object({
    items: z
      .array(
        z.object({
          nodeId: createFigmaNodeIdSchema().describe(
            "The node ID to export. Accepts top-level IDs like '4029:12345' and instance-child IDs like 'I12740:17806;12740:17793'."
          ),
          outputPath: z
            .string()
            .min(1)
            .describe(
              "Output file path (relative paths resolve from the MCP server current working directory)"
            ),
          format: createExportFormatSchema()
            .optional()
            .describe("Per-item export format override: PNG, SVG, JPG, or PDF"),
          scale: z
            .number()
            .optional()
            .describe("Per-item export scale override for raster formats"),
          clip: z
            .boolean()
            .optional()
            .describe(
              "Per-item clipping override. When true, PNGs are clipped to the node's logical bounds using Figma's absolute node bounds."
            ),
        })
      )
      .min(1)
      .describe("List of screenshot save operations to execute in batch"),
    format: createExportFormatSchema()
      .optional()
      .describe("Default export format: PNG (default) or SVG or JPG or PDF"),
    scale: z.number().optional().describe("Default export scale for raster formats (default 2)"),
    clip: z
      .boolean()
      .optional()
      .describe(
        "Default clipping behavior for saved screenshots. When true, PNGs are clipped to the node's logical bounds using Figma's absolute node bounds."
      ),
    fileKey: fileKeyField,
  }),

  get_motion_styles: z.object({
    fileKey: fileKeyField,
  }),

  get_node_motion: z.object({
    nodeId: createFigmaNodeIdSchema().describe("The node ID to fetch motion properties for"),
    fileKey: fileKeyField,
  }),

  apply_animation_style: z.object({
    nodeId: createFigmaNodeIdSchema().describe("The node ID to apply the style to"),
    styleId: z.string().describe("The ID of the animation style to apply"),
    animationStyleData: z
      .record(z.unknown())
      .optional()
      .describe(
        "Optional values used to configure the applied animation style (e.g. duration, timelineOffset, axis, direction)"
      ),
    fileKey: fileKeyField,
  }),

  remove_animation_style: z.object({
    nodeId: createFigmaNodeIdSchema().describe("The node ID to remove the style from"),
    animationStyleId: z
      .string()
      .optional()
      .describe(
        "The ID of the animation style to remove. If omitted, all animation styles are removed."
      ),
    fileKey: fileKeyField,
  }),

  apply_manual_keyframe_track: z.object({
    nodeId: createFigmaNodeIdSchema().describe("The node ID to apply the track to"),
    field: z
      .record(z.unknown())
      .describe(
        "The property, paint, or effect field to animate. Example: { type: 'PROPERTY', name: 'TRANSLATION_X' }"
      ),
    track: z
      .record(z.unknown())
      .describe("The manual keyframe track to write. Contains keyframes, baseValue, etc."),
    fileKey: fileKeyField,
  }),

  remove_manual_keyframe_track: z.object({
    nodeId: createFigmaNodeIdSchema().describe("The node ID to remove the track from"),
    field: z
      .record(z.unknown())
      .describe(
        "The property, paint, or effect field to remove. Example: { type: 'PROPERTY', name: 'TRANSLATION_X' }"
      ),
    fileKey: fileKeyField,
  }),

  set_timeline_duration: z.object({
    nodeId: createFigmaNodeIdSchema().describe(
      "The node ID whose timeline duration will be changed"
    ),
    timelineId: z.string().describe("A timeline id read from the node's timelines array"),
    duration: z
      .number()
      .positive()
      .describe("The new timeline duration in seconds (must be greater than zero)"),
    fileKey: fileKeyField,
  }),

  run_script: z.object({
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
    fontsOptional: z
      .boolean()
      .optional()
      .describe(
        "With fonts: run the script even if some fail to load; the result then carries fontWarnings."
      ),
    use: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "a helper name"))
      .max(5)
      .optional()
      .describe(
        "Names of saved helpers (script_helpers) to run first. Each helper's returned object keys become extra variables in the script. At most 5; they cannot export the same name, and the script can't declare its own `figma`."
      ),
    requestKey: requestKeyField,
    fileKey: fileKeyField,
  }),

  script_helpers: z.object({
    action: z
      .enum(["save", "list", "delete"])
      .describe(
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
    fileKey: fileKeyField,
  }),

  file_notes: z.object({
    action: z
      .enum(["read", "append", "replace"])
      .describe(
        "read returns the notes; append adds one entry; replace rewrites all notes as one entry (empty text clears them)."
      ),
    text: z
      .string()
      .max(4000, "text must be at most 4000 characters")
      .optional()
      .describe(
        "append: the note, 1 to 4000 characters. replace: the new notes as one entry; an empty string clears them. Ignored by read."
      ),
    fileKey: fileKeyField,
  }),

  list_fonts: z.object({
    family: z
      .string()
      .optional()
      .describe("Keep only families whose name contains this text (case-insensitive)."),
    refresh: z
      .boolean()
      .optional()
      .describe("Read Figma's font list again instead of the copy kept since the plugin started."),
    fileKey: fileKeyField,
  }),

  check_layout: z.object({
    nodeId: createFigmaNodeIdSchema()
      .optional()
      .describe(
        "The frame, section or page to check. Omit it to check the selection, or the current page when nothing is selected."
      ),
    deep: z
      .boolean()
      .optional()
      .describe(
        "Also flag fills that are hard-coded colours where a local colour variable or paint style has the same value."
      ),
    maxFindings: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe("Most findings to return (default 200); `total` still counts all of them."),
    fileKey: fileKeyField,
  }),

  find_free_space: z.object({
    pageId: createFigmaNodeIdSchema()
      .optional()
      .describe("The page to search. Omit it to search the current page."),
    sectionId: createFigmaNodeIdSchema()
      .optional()
      .describe(
        "Search inside this section: its direct children are what the new box must clear, and the spot stays inside the section when it fits."
      ),
    width: z.number().positive().max(100_000).describe("Width of the box to place."),
    height: z.number().positive().max(100_000).describe("Height of the box to place."),
    nearNodeId: createFigmaNodeIdSchema()
      .optional()
      .describe("Place as close to this node as possible. It must be on the page searched."),
    prefer: z
      .enum(["right", "below"])
      .optional()
      .describe("Which side wins when two spots are equally close (default right)."),
    gap: z
      .number()
      .min(0)
      .max(2000)
      .optional()
      .describe("Clear space to keep around the new box, in pixels (default 200)."),
    fileKey: fileKeyField,
  }),

  get_code_connect_map: z.object({
    nodeIds: z
      .array(createFigmaNodeIdSchema())
      .optional()
      .describe(
        "Figma nodes to look up. Omit to return every mapping, narrowed to fileKey when given."
      ),
    fileKey: fileKeyField,
  }),

  get_context_for_code_connect: z.object({
    nodeId: createFigmaNodeIdSchema().describe(
      "The COMPONENT or COMPONENT_SET to describe. Pass the main component, not an instance; a variant is described through its set."
    ),
    fileKey: fileKeyField,
  }),

  get_code_connect_suggestions: z.object({
    nodeIds: z
      .array(createFigmaNodeIdSchema())
      .min(1)
      .describe("COMPONENT or COMPONENT_SET nodes to propose mappings for."),
    fileKey: fileKeyField,
  }),

  add_code_connect_map: z.object({
    nodeId: createFigmaNodeIdSchema().describe(
      "The Figma COMPONENT or COMPONENT_SET to map. A variant maps through its set."
    ),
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
    fileKey: fileKeyField,
  }),

  whoami: z.object({
    fileKey: fileKeyField,
  }),

  get_libraries: z.object({
    collectionKey: z
      .string()
      .min(1, "collectionKey must not be empty")
      .optional()
      .describe(
        "A collection key from a previous get_libraries call. When given, lists that collection's variables with the keys import_library_asset takes."
      ),
    fileKey: fileKeyField,
  }),

  import_library_asset: z.object({
    kind: z
      .enum(["component", "componentSet", "style", "variable"])
      .describe("What to import. Use the kind that matches the key you have."),
    key: z
      .string()
      .min(1, "key must not be empty")
      .describe(
        "The published key, not a node id. Component and component set keys: `key` on a serialized COMPONENT/COMPONENT_SET, `mainComponent.key` on an instance, or `key` on a search_design_system hit with remote: true (a local component's key imports only if it has been published). Variable keys: get_libraries with a collectionKey. Style keys: read `style.key` in the library file with run_script."
      ),
    fileKey: fileKeyField,
  }),

  search_design_system: z.object({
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
    requestKey: requestKeyField,
    fileKey: fileKeyField,
  }),

  create_sticky: createStickyInput,
  create_shape_with_text: createShapeWithTextInput,
  create_connector: createConnectorInput,
  create_section: createSectionInput,

  generate_diagram: z.object({
    mermaid: z
      .string()
      .min(1, "mermaid must not be empty")
      .max(100_000)
      .describe(
        "Mermaid source. Supported: flowchart (or graph), sequenceDiagram, erDiagram, stateDiagram-v2 — see the tool description for the exact subset."
      ),
    requestKey: requestKeyField,
    fileKey: fileKeyField,
  }),

  cancel_job: z.object({
    jobId: z.string().min(1).describe("The jobId a `running` answer gave, or get_job lists."),
    fileKey: fileKeyField,
  }),

  get_job: z.object({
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
    requestKey: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        "Mode 2: find the job that file's call with this requestKey started, also while the file is disconnected; state `none` means no such job is on record. Needs fileKey (keys are per file). Not with jobId."
      ),
    fileKey: fileKeyField,
  }),
} as const;

type ToolName = keyof typeof toolInputSchemas;

/**
 * Wire-format schema for create_image on the follower→leader RPC path.
 *
 * The create_image tool handler resolves `source` (file path / URL / data URI)
 * into `imageBase64` before forwarding, so the payload on the wire carries
 * `imageBase64` and never `source`. `fileKey` is omitted too — it travels
 * beside the params as a separate `sendWithParams` argument. Validating this
 * path against the advertised `createImageInput` (which requires `source`)
 * rejected every follower create_image call with a 400 (#35).
 */
const createImageRpcInput = createImageShape
  .omit({ source: true, fileKey: true, downscale: true })
  .extend({
    imageBase64: z
      .string()
      .min(1)
      .optional()
      .describe("Base64-encoded image bytes, resolved from `source` by the tool handler"),
    imageHash: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Hash of an image the plugin already uploaded for this file, sent instead of bytes"
      ),
  })
  .superRefine((value, ctx) => {
    if ((value.imageBase64 === undefined) === (value.imageHash === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "create_image needs exactly one of imageBase64 and imageHash",
      });
    }
    refineImageTarget(value, ctx);
  });

const createSvgRpcInput = createSvgInput.omit({ source: true, fileKey: true }).extend({
  svgText: z
    .string()
    .min(1)
    .refine(
      (value) => Buffer.byteLength(value, "utf8") <= MAX_SVG_BYTES,
      `SVG source exceeds the ${MAX_SVG_BYTES} byte bridge limit`
    )
    .describe("SVG markup resolved from source by the tool handler"),
});

/**
 * Schemas the RPC path validates against. Tools whose handlers rewrite the
 * payload before forwarding validate their wire shape here; every other tool
 * validates against its advertised MCP input schema.
 */
/**
 * Wire-format schema for import_html_layers on the follower→leader RPC path.
 * Mirrors createImageRpcInput: the tool handler resolves `source` (JSON file
 * path) into the parsed `layers` tree before forwarding.
 */
const importHtmlLayersRpcInput = importHtmlLayersInput
  .omit({ source: true, fileKey: true })
  .extend({
    layers: htmlLayerTree,
    // Set by the import_html_layers handler, never by the agent: the relay's half of the report.
    relayReport: z
      .object({
        skipped: z.record(z.string(), z.number()).optional(),
        notes: z.array(z.string()).optional(),
        note: z.string().optional(),
      })
      .optional(),
    // Set by the handler with a requestKey: the agent's params plus the source file's SHA-256.
    // The bridge dedupes on it instead of the loaded tree, and takes it off before the plugin.
    relayParamsHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "relayParamsHash must be a SHA-256 hex digest")
      .optional(),
  });

/**
 * `fit` is set by the get_screenshot and get_design_context handlers, never by the agent, so it
 * is not on the advertised schema. The follower hop must still carry it to the plugin.
 */
const getScreenshotRpcInput = toolInputSchemas.get_screenshot.extend({
  fit: z.enum(["tiles", "single"]).optional(),
});

/**
 * `pageable` is set by the get_document and get_design_context handlers, never by the agent
 * (R11): the plugin answers in parts only when it is there. An older leader drops it, and the
 * plugin then answers with one whole read, as before paged reads. The follower hop carries it.
 */
const pageableField = z.literal(true).optional();

const rpcInputSchemas = {
  ...toolInputSchemas,
  get_document: toolInputSchemas.get_document.extend({ pageable: pageableField }),
  get_design_context: toolInputSchemas.get_design_context.extend({ pageable: pageableField }),
  get_screenshot: getScreenshotRpcInput,
  create_image: createImageRpcInput,
  create_svg: createSvgRpcInput,
  import_html_layers: importHtmlLayersRpcInput,
} as const;

/**
 * Maps the RPC wire format { tool, nodeIds?, params? } to each tool's
 * expected input shape. Typed as Record<ToolName, ...> so adding a schema
 * without a mapper is a compile error.
 */
const rpcToArgs: Record<
  ToolName,
  (nodeIds?: string[], params?: Record<string, unknown>) => unknown
> = {
  get_document: (_nodeIds, params) => ({ ...params }),
  get_selection: (_nodeIds, params) => ({ ...params }),
  get_layout_tree: (nodeIds, params) => ({ ...params, rootId: nodeIds?.[0] }),
  get_node: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  get_prototype_connections: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  trace_prototype_flow: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  get_styles: (_nodeIds, params) => ({ ...params }),
  get_metadata: (_nodeIds, params) => ({ ...params }),
  get_design_context: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  get_variable_defs: (_nodeIds, params) => ({ ...params }),
  get_screenshot: (nodeIds, params) => ({ nodeIds, ...params }),
  set_node_visibility: (_nodeIds, params) => ({ ...params }),
  set_text_content: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  set_text_properties: (nodeIds, params) => ({
    ...params,
    nodeId: nodeIds?.[0],
  }),
  set_node_properties: (nodeIds, params) => ({ nodeIds, ...params }),
  set_gradient_fill: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  set_solid_fill: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  set_effects: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  set_stroke_properties: (nodeIds, params) => ({
    ...params,
    nodeId: nodeIds?.[0],
  }),
  set_auto_layout: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  create_page: (_nodeIds, params) => ({ ...params }),
  create_frame: (_nodeIds, params) => ({ ...params }),
  create_text: (_nodeIds, params) => ({ ...params }),
  create_shape: (_nodeIds, params) => ({ ...params }),
  create_image: (_nodeIds, params) => ({ ...params }),
  create_svg: (_nodeIds, params) => ({ ...params }),
  process_image: (_nodeIds, params) => ({ ...params }),
  import_html_layers: (_nodeIds, params) => ({ ...params }),
  duplicate_nodes: (nodeIds, params) => ({ nodeIds, ...params }),
  fit_to_content: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  distribute_horizontally: (nodeIds, params) => ({ nodeIds, ...params }),
  distribute_vertically: (nodeIds, params) => ({ nodeIds, ...params }),
  align_to_grid: (nodeIds, params) => ({ nodeIds, ...params }),
  place_below: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  place_right_of: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  duplicate_with_offset: (nodeIds, params) => ({ nodeIds, ...params }),
  reparent_nodes: (nodeIds, params) => ({ nodeIds, ...params }),
  group_nodes: (nodeIds, params) => ({ nodeIds, ...params }),
  ungroup_node: (nodeIds, params) => ({ nodeId: nodeIds?.[0], ...params }),
  set_selection: (nodeIds, params) => ({ nodeIds, ...params }),
  scroll_and_zoom_into_view: (nodeIds, params) => ({ nodeIds, ...params }),
  delete_nodes: (nodeIds, params) => ({ nodeIds, ...params }),
  save_screenshots: (_nodeIds, params) => ({ ...params }),
  get_motion_styles: (_nodeIds, params) => ({ ...params }),
  get_node_motion: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  apply_animation_style: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  remove_animation_style: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  apply_manual_keyframe_track: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  remove_manual_keyframe_track: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  set_timeline_duration: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  run_script: (_nodeIds, params) => ({ ...params }),
  script_helpers: (_nodeIds, params) => ({ ...params }),
  file_notes: (_nodeIds, params) => ({ ...params }),
  get_code_connect_map: (nodeIds, params) => ({ nodeIds, ...params }),
  get_context_for_code_connect: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  get_code_connect_suggestions: (nodeIds, params) => ({ nodeIds, ...params }),
  add_code_connect_map: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  list_fonts: (_nodeIds, params) => ({ ...params }),
  check_layout: (nodeIds, params) => ({ ...params, nodeId: nodeIds?.[0] }),
  find_free_space: (_nodeIds, params) => ({ ...params }),
  whoami: (_nodeIds, params) => ({ ...params }),
  get_libraries: (_nodeIds, params) => ({ ...params }),
  import_library_asset: (_nodeIds, params) => ({ ...params }),
  search_design_system: (_nodeIds, params) => ({ ...params }),
  create_sticky: (_nodeIds, params) => ({ ...params }),
  create_shape_with_text: (_nodeIds, params) => ({ ...params }),
  create_connector: (_nodeIds, params) => ({ ...params }),
  create_section: (_nodeIds, params) => ({ ...params }),
  generate_diagram: (_nodeIds, params) => ({ ...params }),
  get_job: (_nodeIds, params) => ({ ...params }),
  cancel_job: (_nodeIds, params) => ({ ...params }),
};

/**
 * Result of validating an RPC request.
 *
 * `params` carries the schema's output so callers forward normalised values
 * rather than the caller's raw object. Without it a schema that rewrites input
 * — such as the create_* field aliases on `set_solid_fill` / `set_text_content`
 * — would pass validation here and then be rejected by the plugin, which only
 * understands the canonical spelling.
 */
export interface RpcValidation {
  /** Human-readable message when validation failed, null when it passed. */
  error: string | null;
  /**
   * Normalised params to forward to the plugin. Undefined when validation
   * failed, or when the tool has no schema and nothing was normalised — in that
   * case forward the caller's original params.
   */
  params?: Record<string, unknown>;
}

/**
 * A follower's `tool` as it may be logged: the name itself when it is one of the RPC
 * schemas' own keys (a wire-only type goes by its tool's name), else `unknown`. The field is
 * untrusted, so it can be any JSON value of any length, or an inherited name such as `toString`.
 */
export function rpcToolLabel(tool: unknown): string {
  if (typeof tool !== "string") return "unknown";
  const name = publicToolName(tool);
  return Object.prototype.hasOwnProperty.call(rpcInputSchemas, name) ? name : "unknown";
}

/** A follower's `historyAs` when it can be used: `false`, or the name of one of the relay's tools. */
export function rpcHistoryAs(value: unknown): string | false | undefined {
  if (value === false) return false;
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(toolInputSchemas, value)
    ? value
    : undefined;
}

/** Wire request types that are not tools, by the tool whose schema validates them. */
const RPC_SCHEMA_ALIASES: Readonly<Record<string, ToolName>> = {
  [RUN_SCRIPT_FONTS]: "run_script",
};

/**
 * Tools that run in the MCP server process and never reach Figma, so the leader's `/rpc` must
 * not forward them to a plugin. A follower runs them itself; `/rpc` answers with what to do.
 */
export const SERVER_ONLY_RPC_REFUSALS: Readonly<Record<string, string>> = {
  process_image:
    "process_image runs in the MCP server process, not in Figma, so the relay's /rpc does not forward it to the plugin. Call process_image over MCP stdio, through the figma-design-relay server your client started.",
};

/**
 * Validate an RPC request against the corresponding tool's input schema.
 *
 * Tools without a schema are passed through unvalidated, matching the previous
 * behaviour.
 */
export function validateRpc(
  tool: string,
  nodeIds?: string[],
  params?: Record<string, unknown>
): RpcValidation {
  const serverOnly = SERVER_ONLY_RPC_REFUSALS[tool];
  if (serverOnly) return { error: serverOnly };
  // A wire-only request type is validated with the tool schema it stands for.
  const schemaTool = RPC_SCHEMA_ALIASES[tool] ?? tool;
  if (!(schemaTool in rpcInputSchemas)) return { error: null };

  const name = schemaTool as ToolName;
  const result = rpcInputSchemas[name].safeParse(rpcToArgs[name](nodeIds, params));
  if (!result.success) {
    return { error: result.error.issues[0].message };
  }

  // `rpcToArgs` folds the transport-level `nodeIds` into the tool schema's own
  // id fields so validation can see them. The plugin reads node ids off
  // `request.nodeIds` instead — which the leader re-attaches from the wire — so
  // drop them again, along with `fileKey`, which travels beside the params
  // rather than inside them. Leaving `nodeIds` in the params would leak into
  // per-tool param handling (e.g. set_node_properties' "has updates" check).
  const {
    nodeId: _nodeId,
    nodeIds: _nodeIds,
    fileKey: _fileKey,
    ...rest
  } = result.data as Record<string, unknown>;
  return { error: null, params: rest };
}
