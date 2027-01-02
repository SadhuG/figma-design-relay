import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { toolInputSchemas } from "../../../../server/src/schema";
import { serializeEffects } from "../node-fields";
import { buildEffect, setEffects } from "./effects";

type EffectInput = Parameters<typeof buildEffect>[0];

const black = { r: 0, g: 0, b: 0, a: 0.4 };
const white = { r: 1, g: 1, b: 1, a: 0.5 };
const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1:2" };
const noise = { type: "NOISE", visible: true, color: black, noiseSize: 2, density: 0.5 };
const glass = {
  type: "GLASS",
  visible: true,
  radius: 6,
  depth: 40,
  refraction: 0.9,
  dispersion: 0.3,
  lightIntensity: 0.8,
  lightAngle: 45,
};
const shadow = {
  type: "DROP_SHADOW",
  visible: true,
  color: black,
  offset: { x: 0, y: 4 },
  radius: 8,
  spread: 1,
  blendMode: "MULTIPLY",
};

// As Figma holds them, without the fields a read leaves unsaid.
const IN_FIGMA: [string, object][] = [
  ["a drop shadow", shadow],
  ["a shadow cut out by its layer", { ...shadow, showShadowBehindNode: false }],
  ["an inner shadow", { ...shadow, type: "INNER_SHADOW" }],
  ["a blur", { type: "LAYER_BLUR", blurType: "NORMAL", visible: true, radius: 8 }],
  [
    "a bound blur",
    {
      type: "BACKGROUND_BLUR",
      blurType: "NORMAL",
      visible: true,
      radius: 8,
      boundVariables: { radius: alias },
    },
  ],
  [
    "a progressive blur",
    {
      type: "LAYER_BLUR",
      blurType: "PROGRESSIVE",
      visible: true,
      startRadius: 0,
      radius: 20,
      startOffset: { x: 0.5, y: 0 },
      endOffset: { x: 0.5, y: 1 },
    },
  ],
  ["one-colour noise", { ...noise, noiseType: "MONOTONE", noiseSizeVector: { x: 2, y: 5 } }],
  ["duotone noise", { ...noise, noiseType: "DUOTONE", secondaryColor: white }],
  ["multitone noise", { ...noise, noiseType: "MULTITONE", opacity: 0.5 }],
  ["texture", { type: "TEXTURE", visible: true, noiseSize: 3, radius: 10, clipToShape: true }],
  ["glass", glass],
  ["hidden glass", { ...glass, visible: false }],
  ["a shader", { type: "SHADER", visible: true, id: "S:1", properties: { "1:0": 0.5 } }],
];

test.each(IN_FIGMA)("%s is written back as it was read", (_name, effect) => {
  const read = serializeEffects([effect as Effect]);
  const sent = toolInputSchemas.set_effects.parse({ nodeId: "1:1", effects: read });
  expect(buildEffect(sent.effects[0]) as object).toEqual(effect);
});

test("multitone noise needs no colour", () => {
  const { color: _color, ...rest } = noise;
  const effect = { ...rest, noiseType: "MULTITONE", opacity: 0.5 } as EffectInput;
  expect(buildEffect(effect)).toMatchObject({ color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 0.5 });
});

let node: Record<string, unknown>;

beforeEach(() => {
  node = { id: "1:1", type: "FRAME", name: "Card", effects: [glass, shadow], effectStyleId: "" };
  const types: Record<string, string> = { "VariableID:1:2": "FLOAT", "VariableID:1:3": "COLOR" };
  const getVariableByIdAsync = async (id: string) =>
    types[id] ? { id, name: id, resolvedType: types[id] } : null;
  Object.assign(globalThis, {
    figma: { getNodeByIdAsync: async () => node, variables: { getVariableByIdAsync } },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "figma");
});

test("set_effects returns what it replaced, ready to send back", async () => {
  node.effectStyleId = "S:1,";
  // Figma unlinks the style as it takes the effects.
  let held = node.effects;
  Object.defineProperty(node, "effects", {
    get: () => held,
    set: (value) => {
      held = value;
      node.effectStyleId = "";
    },
  });
  const [read, kept] = serializeEffects([glass, shadow] as Effect[]);
  const reply = await setEffects({
    nodeIds: ["1:1"],
    params: { effects: [{ ...kept, radius: 20 } as EffectInput] },
  });
  expect(reply).toEqual({
    nodeId: "1:1",
    nodeName: "Card",
    applied: { count: 1 },
    previousEffects: [read, kept],
    previousStyleId: "S:1,",
  });
  expect(held).toEqual([{ ...shadow, radius: 20 }]);

  const undo = toolInputSchemas.set_effects.parse({
    nodeId: "1:1",
    effects: reply.previousEffects,
  });
  const again = await setEffects({ nodeIds: ["1:1"], params: undo });
  expect(held).toEqual([glass, shadow]);
  expect(again).not.toHaveProperty("previousStyleId");
});

// Once the list is replaced, the layer no longer holds the binding that let it be written.
test("previousEffects is taken back when a variable in it can't be found", async () => {
  const gone = { type: "VARIABLE_ALIAS", id: "VariableID:9:9" };
  const boundVariables = { radius: gone, spread: alias };
  node.effects = [{ ...shadow, boundVariables }];
  const { previousEffects } = await setEffects({ nodeIds: ["1:1"], params: { effects: [] } });
  await setEffects({ nodeIds: ["1:1"], params: { effects: previousEffects as EffectInput[] } });
  expect(node.effects).toEqual([{ ...shadow, boundVariables: { spread: alias } }]);
});

describe("a variable inside an effect", () => {
  const blur = (radius: string) =>
    setEffects({
      nodeIds: ["1:1"],
      params: { effects: [{ type: "LAYER_BLUR", radius: 4, boundVariables: { radius } }] },
    });

  // Figma takes an unknown id and quietly sets the blur to 0.
  test.each([
    ["blur/md", 'effects.0.boundVariables.radius: no variable has the id "blur/md"'],
    ["VariableID:9:9", 'effects.0.boundVariables.radius: no variable has the id "VariableID:9:9"'],
    ["VariableID:1:3", "effects.0.boundVariables.radius needs a FLOAT variable"],
  ])("%s is refused before anything changes", async (id, says) => {
    await expect(blur(id)).rejects.toThrow(says);
    expect(node.effects).toEqual([glass, shadow]);
  });

  test("is bound when it fits", async () => {
    await blur("VariableID:1:2");
    expect(node.effects).toMatchObject([{ boundVariables: { radius: alias } }]);
  });

  test("that is gone stays where the layer has it, and goes nowhere else", async () => {
    const boundVariables = { radius: { type: "VARIABLE_ALIAS", id: "VariableID:9:9" } };
    const held = [{ ...shadow, boundVariables }, glass];
    node.effects = held;
    const read = serializeEffects(held as unknown as Effect[]) as never[];
    await setEffects({ nodeIds: ["1:1"], params: { effects: read.toReversed() } });
    expect(node.effects).toMatchObject(held.toReversed());
    const was = node.effects;
    const says =
      /no variable has the id "VariableID:9:9".*or leave the binding out to keep the plain value/;
    await expect(blur("VariableID:9:9")).rejects.toThrow(says); // onto another kind of effect
    const twice = [...read, read[0]];
    await expect(setEffects({ nodeIds: ["1:1"], params: { effects: twice } })).rejects.toThrow(
      says
    );
    expect(node.effects).toBe(was);
  });
});
