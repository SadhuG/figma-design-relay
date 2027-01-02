import { describe, expect, test } from "bun:test";
import {
  describeForCodeConnect,
  serializeAnnotations,
  serializeComponentIdentity,
  serializeEffects,
  serializeExportSettings,
  serializeFigJamNode,
  serializeInstanceIdentity,
  serializeLayoutIntent,
  serializeReactions,
  serializeRenderBounds,
  serializeStyles,
  type Raw,
} from "./node-fields";

const box = { x: 0, y: 0, width: 100, height: 50 };
const shadowed = { x: -4, y: -4, width: 108, height: 58 };
const png = { format: "PNG", suffix: "@2x", constraint: { type: "SCALE", value: 2 } };
const navigate = { type: "NODE", destinationId: "4:5", navigation: "NAVIGATE" };
const note = { label: "Uses the brand token", properties: [{ type: "fills" }] };

const defaults = { layoutGrow: 0, layoutAlign: "INHERIT", itemReverseZIndex: false };
const fixed = { layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" };

// Values at Figma's defaults are left out: nearly every node carries them.
test.each<[string, (node: Raw) => unknown, Raw, unknown]>([
  ["default layout", serializeLayoutIntent, { ...defaults, ...fixed }, undefined],
  [
    "layout intent",
    serializeLayoutIntent,
    {
      ...defaults,
      layoutGrow: 1,
      layoutPositioning: "ABSOLUTE",
      layoutSizingHorizontal: "FILL",
      layoutSizingVertical: "HUG",
      minWidth: 120,
      maxHeight: 400,
    },
    {
      grow: 1,
      positioning: "ABSOLUTE",
      sizingHorizontal: "FILL",
      sizingVertical: "HUG",
      minWidth: 120,
      maxHeight: 400,
    },
  ],
  ["no reactions", serializeReactions, { reactions: [] }, undefined],
  ["no reactions field", serializeReactions, {}, undefined],
  [
    "a navigate reaction",
    serializeReactions,
    { reactions: [{ trigger: { type: "ON_CLICK" }, actions: [navigate] }] },
    [{ trigger: "ON_CLICK", actions: [navigate] }],
  ],
  ["no annotations", serializeAnnotations, { annotations: [] }, undefined],
  [
    "an annotation",
    serializeAnnotations,
    { annotations: [note] },
    [{ ...note, properties: ["fills"] }],
  ],
  ["no exports", serializeExportSettings, { exportSettings: [] }, undefined],
  ["a scaled PNG export", serializeExportSettings, { exportSettings: [png] }, [png]],
  [
    "render bounds equal to the box",
    serializeRenderBounds,
    { absoluteBoundingBox: box, absoluteRenderBounds: { ...box } },
    undefined,
  ],
  [
    "render bounds a shadow widened",
    serializeRenderBounds,
    { absoluteBoundingBox: box, absoluteRenderBounds: shadowed },
    shadowed,
  ],
  ["a design node on a board", serializeFigJamNode, { type: "RECTANGLE" }, undefined],
  [
    "a sticky",
    serializeFigJamNode,
    { type: "STICKY", text: { characters: "Ship it" }, authorVisible: true, authorName: "Sam" },
    { text: "Ship it", authorName: "Sam" },
  ],
  [
    "a connector with a loose end",
    serializeFigJamNode,
    {
      type: "CONNECTOR",
      connectorStart: { position: { x: 10, y: 20 } },
      connectorEnd: { endpointNodeId: "1:2", magnet: "AUTO" },
      connectorLineType: "ELBOWED",
      text: { characters: "then" },
    },
    { text: "then", connector: { from: null, to: "1:2", lineType: "ELBOWED" } },
  ],
  [
    "a shape with text",
    serializeFigJamNode,
    { type: "SHAPE_WITH_TEXT", shapeType: "DIAMOND", text: { characters: "OK?" } },
    { text: "OK?", shapeType: "DIAMOND" },
  ],
  [
    "a code block",
    serializeFigJamNode,
    { type: "CODE_BLOCK", code: "const a = 1;", codeLanguage: "TYPESCRIPT" },
    { text: "const a = 1;", codeLanguage: "TYPESCRIPT" },
  ],
  [
    "a table",
    serializeFigJamNode,
    {
      type: "TABLE",
      numRows: 1,
      numColumns: 2,
      cellAt: (row: number, column: number) => ({ text: { characters: `r${row}c${column}` } }),
    },
    { table: [["r0c0", "r0c1"]] },
  ],
])("serializes %s", (_name, serialize, node, expected) => {
  expect(serialize(node)).toEqual(expected as Raw);
});

const definitions = {
  Size: { type: "VARIANT", defaultValue: "M", variantOptions: ["S", "M", "L"] },
  Label: { type: "TEXT", defaultValue: "Go" },
};
const set = {
  id: "1:1",
  type: "COMPONENT_SET",
  name: "Button",
  key: "setkey",
  description: "Set docs",
  componentPropertyDefinitions: definitions,
};
const variant = { id: "1:2", type: "COMPONENT", name: "Size=M", key: "variantkey", parent: set };
const standalone = {
  id: "2:1",
  type: "COMPONENT",
  name: "Divider",
  key: "dividerkey",
  parent: { id: "0:1", type: "FRAME" },
  componentPropertyDefinitions: {},
};
const frame = { id: "3:1", type: "FRAME" };

test("a component's identity is its key and the definitions of whatever owns them", () => {
  expect([set, variant, standalone, frame].map(serializeComponentIdentity)).toEqual([
    { key: "setkey", description: "Set docs", propertyDefinitions: definitions },
    { key: "variantkey", propertyDefinitions: definitions, propertyOwnerId: "1:1" },
    { key: "dividerkey" },
    undefined,
  ]);
  const values = { Size: "M" };
  const written = { ...variant, description: "Main action", variantProperties: values };
  expect(serializeComponentIdentity(written)).toMatchObject({
    description: "Main action",
    variantProperties: values,
  });
  expect(serializeComponentIdentity({ ...standalone, description: "  " })).toEqual({
    key: "dividerkey",
  });
});

describe("an instance's main component", () => {
  const mainOf = async (main: Raw | null, extra: Raw = {}) =>
    serializeInstanceIdentity({ getMainComponentAsync: async () => main, ...extra });

  // A variant's own name is its property string and its description is usually empty: the set
  // carries both, and setId is what a Code Connect mapping to the set is looked up by.
  test("names the set of a variant and falls back to the set's description", async () => {
    const componentProperties = { Label: { type: "TEXT", value: "Save" } };
    expect(
      await mainOf({ ...variant, description: "", remote: true }, { componentProperties })
    ).toEqual({
      mainComponent: {
        id: "1:2",
        key: "variantkey",
        name: "Size=M",
        setId: "1:1",
        setName: "Button",
        description: "Set docs",
        remote: true,
      },
      componentProperties,
    });
    const own = await mainOf({ ...variant, description: "Medium button" });
    expect(own?.mainComponent.description).toBe("Medium button");
  });

  test("leaves out a blank description and a local component's remote flag", async () => {
    expect(await mainOf({ id: "2:1", name: "Divider", description: "  ", remote: false })).toEqual({
      mainComponent: { id: "2:1", name: "Divider" },
    });
  });

  test("is nothing for a detached instance with no properties", async () => {
    expect(await mainOf(null)).toBeUndefined();
  });
});

describe("describeForCodeConnect", () => {
  test("describes the set, keeping which variant was asked for", () => {
    expect(describeForCodeConnect(variant)).toMatchObject({
      id: "1:1",
      name: "Button",
      key: "setkey",
      description: "Set docs",
      propertyDefinitions: definitions,
      variantAxes: [{ name: "Size", options: ["S", "M", "L"] }],
      selectedVariant: { id: "1:2", name: "Size=M" },
    });
    expect(describeForCodeConnect(set)).not.toHaveProperty("selectedVariant");
    expect(describeForCodeConnect(standalone)).toMatchObject({
      id: "2:1",
      propertyDefinitions: {},
      variantAxes: [],
    });
  });

  test("refuses anything that is not a component, saying what to pass", () => {
    const instance = { id: "5:5", type: "INSTANCE", name: "Button" };
    expect(() => describeForCodeConnect(instance, "1:2")).toThrow(/main component.*1:2/);
    expect(() => describeForCodeConnect(frame)).toThrow(/COMPONENT or COMPONENT_SET/);
  });
});

const glass = {
  type: "GLASS",
  visible: true,
  radius: 6,
  refraction: 0.9,
  depth: 40,
  lightAngle: 45,
  lightIntensity: 0.8,
  dispersion: 0.3,
  boundVariables: {},
};
const { visible: _visible, boundVariables: _bound, ...glassOut } = glass;
const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1:2" };
const black = { r: 0, g: 0, b: 0, a: 0.4 };
const white = { r: 1, g: 1, b: 1, a: 0.5 };
const noise = { type: "NOISE", visible: true, color: black, noiseSize: 2, density: 0.5 };
const shadow = {
  type: "DROP_SHADOW",
  visible: true,
  color: black,
  offset: { x: 0, y: 4 },
  radius: 8,
  spread: 1,
  blendMode: "NORMAL",
};
const shadowOut = {
  type: "DROP_SHADOW",
  offset: { x: 0, y: 4 },
  radius: 8,
  spread: 1,
  blendMode: "NORMAL",
  color: "#000000",
  opacity: 0.4,
};
const texture = { type: "TEXTURE", visible: true, noiseSize: 3, radius: 10, clipToShape: true };
const fade = {
  type: "LAYER_BLUR",
  blurType: "PROGRESSIVE",
  startRadius: 0,
  radius: 20,
  startOffset: { x: 0.5, y: 0 },
  endOffset: { x: 0.5, y: 1 },
};

describe("effects", () => {
  test.each<[string, object, object]>([
    ["glass", glass, glassOut],
    ["a hidden effect", { ...glass, visible: false }, { ...glassOut, visible: false }],
    [
      "a bound blur",
      {
        type: "LAYER_BLUR",
        blurType: "NORMAL",
        visible: true,
        radius: 8,
        boundVariables: { radius: alias },
      },
      { type: "LAYER_BLUR", radius: 8, boundVariables: { radius: "VariableID:1:2" } },
    ],
    ["a progressive blur", { ...fade, visible: true }, fade],
    [
      "one-colour noise",
      { ...noise, noiseType: "MONOTONE", noiseSizeVector: { x: 2, y: 5 } },
      {
        type: "NOISE",
        noiseType: "MONOTONE",
        color: "#000000",
        opacity: 0.4,
        noiseSize: 2,
        noiseSizeVector: { x: 2, y: 5 },
        density: 0.5,
      },
    ],
    [
      "duotone noise",
      { ...noise, noiseType: "DUOTONE", secondaryColor: white },
      {
        type: "NOISE",
        noiseType: "DUOTONE",
        color: "#000000",
        opacity: 0.4,
        secondaryColor: "#ffffff",
        secondaryOpacity: 0.5,
        noiseSize: 2,
        density: 0.5,
      },
    ],
    [
      "multitone noise",
      { ...noise, noiseType: "MULTITONE", opacity: 0.5, noiseSizeVector: { x: 2, y: 2 } },
      {
        type: "NOISE",
        noiseType: "MULTITONE",
        color: "#000000",
        colorOpacity: 0.4,
        opacity: 0.5,
        noiseSize: 2,
        density: 0.5,
      },
    ],
    ["texture", texture, { type: "TEXTURE", noiseSize: 3, radius: 10, clipToShape: true }],
    [
      "a shader",
      {
        type: "SHADER",
        visible: true,
        id: "S:1",
        properties: { "1:0": 0.5 },
        propertyMetadata: { "1:0": { name: "Speed" } },
      },
      { type: "SHADER", id: "S:1", properties: { "1:0": 0.5 } },
    ],
    ["a shadow behind the layer", { ...shadow, showShadowBehindNode: true }, shadowOut],
    [
      "a shadow cut out by the layer",
      { ...shadow, showShadowBehindNode: false },
      { ...shadowOut, showShadowBehindNode: false },
    ],
    [
      "a kind from the future",
      { type: "HOLOGRAM", visible: true },
      { type: "HOLOGRAM", unsupported: true },
    ],
  ])("%s is read", (_name, effect, out) => {
    expect(serializeEffects([effect as Effect])).toEqual([out as Raw]);
  });

  test("a layer with one plain shadow reads as it always did", () => {
    expect(serializeStyles({ effects: [shadow] })).toEqual({ effects: [shadowOut] });
    expect(JSON.stringify(serializeStyles({ effects: [shadow] }).effects[0])).toBe(
      JSON.stringify(shadowOut)
    );
  });
});

describe("fills", () => {
  const pattern = {
    type: "PATTERN",
    visible: true,
    sourceNodeId: "1:9",
    tileType: "RECTANGULAR",
    scalingFactor: 0.5,
    spacing: { x: 0.1, y: 0 },
    horizontalAlignment: "START",
    verticalAlignment: "CENTER",
    opacity: 0.8,
  };
  const { visible: _shown, ...patternOut } = pattern;

  test.each<[string, object, object]>([
    ["a pattern", pattern, patternOut],
    [
      "a bound colour",
      { type: "SOLID", color: white, opacity: 0.2, boundVariables: { color: alias } },
      {
        ...{ type: "SOLID", color: "#ffffff", opacity: 0.2 },
        boundVariables: { color: "VariableID:1:2" },
      },
    ],
    [
      "a video",
      {
        type: "VIDEO",
        visible: true,
        scaleMode: "FILL",
        videoHash: "abc",
        opacity: 1,
      },
      { type: "VIDEO", scaleMode: "FILL", videoHash: "abc", opacity: 1 },
    ],
    [
      "a shader",
      { type: "SHADER", id: "S:1", properties: { a: 1 }, propertyMetadata: {}, opacity: 1 },
      { type: "SHADER", id: "S:1", properties: { a: 1 }, opacity: 1 },
    ],
    ["a kind from the future", { type: "HOLOGRAM" }, { type: "HOLOGRAM", unsupported: true }],
  ])("%s is read, as a fill and as a stroke", (_name, paint, out) => {
    expect(serializeStyles({ fills: [paint], strokes: [paint] })).toEqual({
      fills: [out],
      strokes: [out],
    });
  });

  test("a hidden pattern is left out, as every hidden fill is", () => {
    expect(serializeStyles({ fills: [{ ...pattern, visible: false }] })).toEqual({ fills: [] });
  });
});
