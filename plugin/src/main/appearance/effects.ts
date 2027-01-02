import { getSceneNodeById } from "../figma/lookup";
import { serializeEffects } from "../node-fields";
import type { OperationInput } from "../registry";
import { compact, pick, str } from "../util";
import { parseHexColor } from "./colors";

type EffectInput = OperationInput<"set_effects">["params"]["effects"][number];

type Fields = Omit<EffectInput, "type" | "visible" | "boundVariables">;

const rgba = (hex = "#000000", a = 1): RGBA => ({ ...parseHexColor(hex), a });

/** What each kind of effect is in Figma. The schema has checked that what it needs is there. */
const FIGMA_FIELDS: Record<EffectInput["type"], (effect: Fields) => object> = {
  DROP_SHADOW: (effect) => ({
    ...shadowFields(effect),
    ...(effect.showShadowBehindNode !== undefined && {
      showShadowBehindNode: effect.showShadowBehindNode,
    }),
  }),
  INNER_SHADOW: (effect) => shadowFields(effect),
  LAYER_BLUR: (effect) => blurFields(effect),
  BACKGROUND_BLUR: (effect) => blurFields(effect),
  NOISE: (effect) => {
    const { noiseType, noiseSize, density, color, secondaryColor, opacity } = effect;
    const own = { noiseType, noiseSize, density, ...sizePerAxis(effect) };
    if (noiseType === "MULTITONE") {
      return { ...own, opacity, color: rgba(color, effect.colorOpacity) };
    }
    const second = noiseType === "DUOTONE" && {
      secondaryColor: rgba(secondaryColor, effect.secondaryOpacity),
    };
    return { ...own, color: rgba(color, opacity), ...second };
  },
  TEXTURE: (effect) => ({
    ...pick(effect, "noiseSize", "radius", "clipToShape"),
    ...sizePerAxis(effect),
  }),
  GLASS: (effect) =>
    pick(effect, "radius", "depth", "refraction", "dispersion", "lightIntensity", "lightAngle"),
  SHADER: ({ id, properties }) => compact({ id, properties }),
};

const shadowFields = ({ color, opacity, offset, radius, spread, blendMode }: Fields) => ({
  color: rgba(color, opacity),
  offset,
  radius,
  spread: spread ?? 0,
  blendMode: blendMode ?? "NORMAL",
});

const blurFields = (effect: Fields) =>
  effect.blurType === "PROGRESSIVE"
    ? pick(effect, "blurType", "startRadius", "radius", "startOffset", "endOffset")
    : { blurType: "NORMAL", radius: effect.radius };

const sizePerAxis = ({ noiseSizeVector }: Fields) => compact({ noiseSizeVector });

/** An effect as Figma takes it, from the shape `serializeEffects` gives. */
export const buildEffect = ({
  type,
  visible = true,
  boundVariables,
  ...fields
}: EffectInput): Effect => {
  const bound = Object.entries(boundVariables ?? {}).map(([field, id]) => [
    field,
    { type: "VARIABLE_ALIAS", id },
  ]);
  return {
    type,
    visible,
    ...FIGMA_FIELDS[type](fields),
    ...(bound.length > 0 && { boundVariables: Object.fromEntries(bound) }),
  } as Effect;
};

/**
 * Refuses a variable inside an effect that doesn't exist or doesn't fit: Figma takes one without a
 * word and sets what it was bound to to 0. One that is gone from the file may stay where `held` has
 * it: on that field of an effect of that type, once for each time it is there.
 */
export const checkEffectVariables = async (
  effects: readonly EffectInput[],
  held: readonly Effect[] = []
): Promise<void> => {
  const kept = serializeEffects(held).flatMap(({ type, boundVariables = {} }) =>
    Object.entries(boundVariables).map(([field, id]) => `${type} ${field} ${id}`)
  );
  const bound = effects.flatMap(({ type, boundVariables = {} }, i) =>
    Object.entries(boundVariables).map(([field, id]) => ({ type, i, field, id }))
  );
  await Promise.all(
    bound.map(async ({ type, i, field, id }) => {
      const where = `effects.${i}.boundVariables.${field}`;
      const variable = await figma.variables.getVariableByIdAsync(id);
      if (!variable) {
        const at = kept.indexOf(`${type} ${field} ${id}`);
        if (at !== -1) return void kept.splice(at, 1);
        throw new Error(
          `${where}: no variable has the id "${id}". Call get_variable_defs for its id, or leave the binding out to keep the plain value. Nothing was changed.`
        );
      }
      const needs = field === "color" ? "COLOR" : "FLOAT";
      if (variable.resolvedType !== needs) {
        throw new Error(
          `${where} needs a ${needs} variable, and "${variable.name}" is ${variable.resolvedType}. Nothing was changed.`
        );
      }
    })
  );
};

/**
 * The list a layer had, as `set_effects` takes it back. A variable the file can't find is left out,
 * with what it gave kept as a plain value: once replaced, nothing vouches for it any more.
 */
const restorable = (effects: readonly Effect[]) =>
  Promise.all(
    serializeEffects(effects).map(async ({ boundVariables = {}, ...effect }) => {
      const bound = await Promise.all(
        Object.entries<string>(boundVariables).map(async (entry) =>
          (await figma.variables.getVariableByIdAsync(entry[1])) ? [entry] : []
        )
      );
      const found = Object.fromEntries(bound.flat());
      return { ...effect, ...(Object.keys(found).length > 0 && { boundVariables: found }) };
    })
  );

export const setEffects = async ({ nodeIds, params }: OperationInput<"set_effects">) => {
  const nodeId = nodeIds[0];
  if (!nodeId) {
    throw new Error("nodeIds is required for set_effects");
  }

  const node = await getSceneNodeById(nodeId);
  if (!("effects" in node)) {
    throw new Error(`Node does not support effects: ${node.id}`);
  }

  await checkEffectVariables(params.effects, node.effects);
  const built = params.effects.map(buildEffect);
  const previousEffects = await restorable(node.effects);
  // Writing effects unlinks the style.
  const previousStyleId = ("effectStyleId" in node && str(node.effectStyleId)) || undefined;
  node.effects = built;

  return {
    nodeId: node.id,
    nodeName: node.name,
    applied: { count: built.length },
    previousEffects,
    ...(previousStyleId && { previousStyleId }),
  };
};
