/**
 * Component and instance identity. `componentPropertyDefinitions` is readable only from the node
 * that owns the definitions: reading it from a variant (a COMPONENT in a COMPONENT_SET) throws, so
 * narrow the owner first, always.
 */
import { fail, orNothing } from "./util";

export interface NodeLike {
  id: string;
  type: string;
  name?: string;
  key?: string;
  description?: string;
  parent?: NodeLike | null;
  componentPropertyDefinitions?: Record<string, unknown>;
}

export interface MainComponentLike {
  id: string;
  key?: string;
  name?: string;
  description?: string;
  parent?: { id?: string; type: string; name?: string; description?: string } | null;
  remote?: boolean;
}

export interface InstanceLike {
  getMainComponentAsync: () => Promise<MainComponentLike | null>;
  componentProperties?: Record<string, { type: string; value: unknown }>;
}

/** The node that owns `componentPropertyDefinitions`, or null when the node is no component. */
export const componentPropertyOwner = (node: NodeLike): NodeLike | null => {
  if (node.type === "COMPONENT_SET") return node;
  if (node.type !== "COMPONENT") return null;
  return node.parent?.type === "COMPONENT_SET" ? node.parent : node;
};

/** A component's key and property definitions, or undefined when it has neither. */
export const serializeComponentIdentity = (node: NodeLike) => {
  const owner = componentPropertyOwner(node);
  if (!owner) return undefined;
  const definitions = orNothing(owner.componentPropertyDefinitions ?? {});
  return orNothing({
    ...(node.key ? { key: node.key } : {}),
    ...(definitions ? { propertyDefinitions: definitions } : {}),
    // Only when the definitions came from a parent set rather than the node.
    ...(definitions && owner.id !== node.id ? { propertyOwnerId: owner.id } : {}),
  });
};

/**
 * An instance's main component and set properties, or undefined when it has neither. A variant's
 * own name is its property string ("Size=M"), so its set's name and id come along, and its set's
 * description when it has none.
 */
export const serializeInstanceIdentity = async (instance: InstanceLike) => {
  const main = await instance.getMainComponentAsync();
  const componentProperties = orNothing(instance.componentProperties ?? {});
  if (!main) return componentProperties && { componentProperties };
  const { id, key, name, parent } = main;
  const set = parent?.type === "COMPONENT_SET" && typeof parent.name === "string" ? parent : null;
  const description = [main.description, parent?.description].find((text) => text?.trim());
  return {
    mainComponent: {
      id,
      key,
      name,
      ...(main.remote ? { remote: true } : {}),
      ...(set?.id ? { setId: set.id } : {}),
      ...(set ? { setName: set.name } : {}),
      ...(description ? { description } : {}),
    },
    ...(componentProperties ? { componentProperties } : {}),
  };
};

/**
 * Describes a component for authoring a Code Connect mapping. A variant's mapping targets its set.
 * @param mainComponentId - For an instance, the component the refusal says to pass instead.
 */
export const describeForCodeConnect = (node: NodeLike, mainComponentId?: string) => {
  const owner = componentPropertyOwner(node);
  if (!owner) {
    return fail(
      node.type === "INSTANCE"
        ? `Node ${node.id} is an INSTANCE. Code Connect maps components — pass its main component${mainComponentId ? ` (${mainComponentId})` : ""} instead.`
        : `Node ${node.id} is a ${node.type}, not a COMPONENT or COMPONENT_SET. Code Connect maps components; pass the main component.`
    );
  }
  const { id, name, type, key, description } = owner;
  const propertyDefinitions = owner.componentPropertyDefinitions ?? {};
  const variantAxes = Object.entries(
    propertyDefinitions as Record<string, { type?: string; variantOptions?: string[] }>
  )
    .filter(([, definition]) => definition.type === "VARIANT")
    .map(([axis, definition]) => ({ name: axis, options: definition.variantOptions ?? [] }));
  return {
    id,
    name,
    type,
    key,
    propertyDefinitions,
    variantAxes,
    ...(description ? { description } : {}),
    ...(id !== node.id ? { selectedVariant: { id: node.id, name: node.name } } : {}),
  };
};
