/**
 * Resolves the variables and named styles a node points at. Lookups are async under
 * `documentAccess: "dynamic-page"` and come in as parameters.
 */
import { isRecord } from "./util";

export interface VariableRef {
  property: string;
  variableId: string;
  variableName?: string;
  collectionName?: string;
}

export interface StyleRef {
  id: string;
  name?: string;
}

type Lookup<T> = (id: string) => Promise<T | null>;

/** `{ fills: [alias], cornerRadius: alias }` as one list, array entries named by position. */
const flattenAliases = (bound: Record<string, unknown>) =>
  Object.entries(bound)
    .flatMap(([field, value]) =>
      Array.isArray(value)
        ? value.map((entry, i) => ({ property: `${field}[${i}]`, alias: entry }))
        : [{ property: field, alias: value }]
    )
    .flatMap(({ property, alias }) =>
      isRecord(alias) && alias.type === "VARIABLE_ALIAS" && typeof alias.id === "string"
        ? [{ property, id: alias.id }]
        : []
    );

/** One entry per variable binding, or undefined when nothing is bound. */
export const resolveBoundVariables = async (
  boundVariables: Record<string, unknown> | undefined,
  lookupVariable: Lookup<{ name: string; variableCollectionId: string }>,
  lookupCollection: Lookup<{ name: string }>
): Promise<VariableRef[] | undefined> => {
  const aliases = flattenAliases(boundVariables ?? {});
  if (aliases.length === 0) return undefined;
  return Promise.all(
    aliases.map(async ({ property, id }): Promise<VariableRef> => {
      const variable = await lookupVariable(id);
      if (!variable) return { property, variableId: id };
      const collection = await lookupCollection(variable.variableCollectionId);
      const ref = { property, variableId: id, variableName: variable.name };
      return collection ? { ...ref, collectionName: collection.name } : ref;
    })
  );
};

/** A `*StyleId` as a named reference; "mixed" for figma.mixed, undefined when unset. */
export const resolveStyleRef = async (
  styleId: unknown,
  lookupStyle: Lookup<{ name: string }>
): Promise<StyleRef | "mixed" | undefined> => {
  if (typeof styleId === "symbol") return "mixed";
  if (typeof styleId !== "string" || styleId === "") return undefined;
  const style = await lookupStyle(styleId);
  return style ? { id: styleId, name: style.name } : { id: styleId };
};
