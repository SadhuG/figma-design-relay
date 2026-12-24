import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createVariableCollection,
  createVariables,
  deleteVariables,
  updateVariableCollection,
  updateVariables,
} from "./authoring";

type FakeVariable = {
  id: string;
  name: string;
  resolvedType: string;
  variableCollectionId: string;
  valuesByMode: Record<string, unknown>;
  scopes: string[];
  description: string;
  hiddenFromPublishing: boolean;
  codeSyntax: Record<string, string>;
  setValueForMode(modeId: string, value: unknown): void;
  remove(): void;
};

type FakeCollection = {
  id: string;
  name: string;
  defaultModeId: string;
  hiddenFromPublishing: boolean;
  modes: { modeId: string; name: string; parentModeId?: string }[];
  readonly variableIds: string[];
  renameMode(modeId: string, name: string): void;
  addMode(name: string): string;
  removeMode(modeId: string): void;
  remove(): void;
};

let collections: FakeCollection[];
let variables: FakeVariable[];
let nextId: number;
let modeLimit: number;

const createCollection = (name: string): FakeCollection => {
  const id = `VariableCollectionId:${nextId++}:0`;
  const defaultModeId = `${nextId++}:0`;
  const collection: FakeCollection = {
    id,
    name,
    defaultModeId,
    hiddenFromPublishing: false,
    modes: [{ modeId: defaultModeId, name: "Mode 1" }],
    get variableIds() {
      return variables.filter((v) => v.variableCollectionId === id).map((v) => v.id);
    },
    renameMode(modeId, newName) {
      const mode = this.modes.find((m) => m.modeId === modeId);
      if (mode) mode.name = newName;
    },
    addMode(modeName) {
      if (this.modes.length >= modeLimit) {
        throw new Error(`in addMode: Limited to ${modeLimit} modes only`);
      }
      const modeId = `${nextId++}:1`;
      this.modes.push({ modeId, name: modeName });
      return modeId;
    },
    removeMode(modeId) {
      if (this.modes.length <= 1) throw new Error("in removeMode: cannot remove the last mode");
      this.modes = this.modes.filter((m) => m.modeId !== modeId);
    },
    remove() {
      collections = collections.filter((c) => c !== collection);
      variables = variables.filter((v) => v.variableCollectionId !== id);
    },
  };
  collections.push(collection);
  return collection;
};

const createVariable = (name: string, collection: FakeCollection, resolvedType: string) => {
  const variable: FakeVariable = {
    id: `VariableID:${nextId++}:0`,
    name,
    resolvedType,
    variableCollectionId: collection.id,
    valuesByMode: {},
    scopes: ["ALL_SCOPES"],
    description: "",
    hiddenFromPublishing: false,
    codeSyntax: {},
    setValueForMode(modeId, value) {
      this.valuesByMode[modeId] = value;
    },
    remove() {
      variables = variables.filter((v) => v !== variable);
    },
  };
  variables.push(variable);
  return variable;
};

const installFigma = (editorType = "figma") =>
  Object.assign(globalThis, {
    figma: {
      editorType,
      variables: {
        createVariableCollection: createCollection,
        createVariable,
        createVariableAlias: (variable: FakeVariable) => ({
          type: "VARIABLE_ALIAS",
          id: variable.id,
        }),
        getLocalVariablesAsync: async () => [...variables],
        getLocalVariableCollectionsAsync: async () => [...collections],
        getVariableByIdAsync: async (id: string) => variables.find((v) => v.id === id) ?? null,
        getVariableCollectionByIdAsync: async (id: string) =>
          collections.find((c) => c.id === id) ?? null,
      },
    },
  });

beforeEach(() => {
  collections = [];
  variables = [];
  nextId = 1;
  modeLimit = 4;
  installFigma();
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "figma");
});

/** Makes a variable refuse ALL_SCOPES beside another scope, as Figma does. */
const refuseScopes = (variable: FakeVariable) => {
  let scopes = variable.scopes;
  Object.defineProperty(variable, "scopes", {
    get: () => scopes,
    set: (next: string[]) => {
      if (next.includes("ALL_SCOPES") && next.length > 1) {
        throw new Error("in set_scopes: If ALL_SCOPES is set, other scopes cannot be set");
      }
      scopes = next;
    },
  });
};

const themeWithModes = async () => {
  await createVariableCollection({
    nodeIds: [],
    params: { name: "Theme", modes: ["Light", "Dark"] },
  });
  return collections[0];
};

describe("create_variable_collection", () => {
  test("renames the default mode to the first name and adds the rest", async () => {
    const result = await createVariableCollection({
      nodeIds: [],
      params: { name: "Theme", modes: ["Light", "Dark"] },
    });
    expect(result).toMatchObject({
      name: "Theme",
      modes: [{ name: "Light" }, { name: "Dark" }],
    });
    expect(result.defaultModeId).toBe(result.modes[0].modeId);
  });

  test("removes the collection and explains the plan limit when a mode is refused", async () => {
    modeLimit = 1;
    await expect(
      createVariableCollection({ nodeIds: [], params: { name: "Theme", modes: ["Light", "Dark"] } })
    ).rejects.toThrow(
      'create_variable_collection: Figma refused to add mode "Dark" to "Theme": in addMode: Limited to 1 modes only. The number of modes per collection is limited by the file\'s Figma plan.'
    );
    expect(collections).toEqual([]);
  });

  test("rejects a duplicate collection name", async () => {
    await themeWithModes();
    await expect(
      createVariableCollection({ nodeIds: [], params: { name: "Theme", modes: ["Light"] } })
    ).rejects.toThrow('a collection named "Theme" already exists');
  });

  test("is only available in Figma Design", async () => {
    installFigma("figjam");
    await expect(
      createVariableCollection({ nodeIds: [], params: { name: "Theme", modes: ["Light"] } })
    ).rejects.toThrow("create_variable_collection is only available in Figma Design");
  });
});

describe("update_variable_collection", () => {
  test("renames, adds and removes modes by name and reports the previous state", async () => {
    await themeWithModes();
    const result = await updateVariableCollection({
      nodeIds: [],
      params: {
        collection: "Theme",
        name: "Color",
        renameModes: [{ from: "Dark", to: "Night" }],
        addModes: ["Dim"],
        removeModes: ["Light"],
        confirm: true,
      },
    });
    expect(result).toMatchObject({
      previous: { name: "Theme", modes: [{ name: "Light" }, { name: "Dark" }] },
      name: "Color",
      modes: [{ name: "Night" }, { name: "Dim" }],
      removedModes: [{ name: "Light" }],
    });
  });

  test("requires confirm: true to remove modes, but not to rename or add them", async () => {
    const theme = await themeWithModes();
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: { collection: "Theme", removeModes: ["Dark"] },
      })
    ).rejects.toThrow("update_variable_collection requires confirm: true");
    expect(theme.modes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
    const result = await updateVariableCollection({
      nodeIds: [],
      params: {
        collection: "Theme",
        renameModes: [{ from: "Dark", to: "Night" }],
        addModes: ["Dim"],
      },
    });
    expect(result.modes.map((mode) => mode.name)).toEqual(["Light", "Night", "Dim"]);
  });

  test("refuses to remove the last mode", async () => {
    await themeWithModes();
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: { collection: "Theme", removeModes: ["Light", "Dark"], confirm: true },
      })
    ).rejects.toThrow("a collection must keep at least one mode");
  });

  test("removes a mode passed by both name and id once", async () => {
    const theme = await themeWithModes();
    const dark = theme.modes[1];
    const result = await updateVariableCollection({
      nodeIds: [],
      params: { collection: "Theme", removeModes: ["Dark", dark.modeId], confirm: true },
    });
    expect(result.removedModes).toEqual([dark]);
    expect(result.modes.map((mode) => mode.name)).toEqual(["Light"]);
  });

  test("rejects renaming a mode that is also removed", async () => {
    await themeWithModes();
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: {
          collection: "Theme",
          renameModes: [{ from: "Dark", to: "Night" }],
          removeModes: ["Dark"],
          confirm: true,
        },
      })
    ).rejects.toThrow('mode "Dark" is in both renameModes and removeModes');
  });

  test("replaces a mode at the plan's mode limit", async () => {
    await themeWithModes();
    modeLimit = 2;
    const result = await updateVariableCollection({
      nodeIds: [],
      params: { collection: "Theme", addModes: ["Dim"], removeModes: ["Dark"], confirm: true },
    });
    expect(result.modes.map((mode) => mode.name)).toEqual(["Light", "Dim"]);
  });

  test("replaces every mode at the limit without dropping to zero modes", async () => {
    await themeWithModes();
    modeLimit = 2;
    const result = await updateVariableCollection({
      nodeIds: [],
      params: {
        collection: "Theme",
        addModes: ["Day", "Night"],
        removeModes: ["Light", "Dark"],
        confirm: true,
      },
    });
    expect(result.modes.map((mode) => mode.name)).toEqual(["Day", "Night"]);
    expect(result.removedModes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
  });

  test("checks the plan's mode limit before removing a mode and its values", async () => {
    const theme = await themeWithModes();
    createVariable("bg", theme, "FLOAT").setValueForMode(theme.modes[1].modeId, 7);
    modeLimit = 2;
    const before = structuredClone(theme.modes);
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: {
          collection: "Theme",
          name: "Renamed",
          addModes: ["Dim", "Sepia"],
          removeModes: ["Dark"],
          confirm: true,
        },
      })
    ).rejects.toThrow(/refused to add "Dim", "Sepia" to "Theme".*Nothing was changed\./);
    expect(theme.modes).toEqual(before);
    expect(theme.name).toBe("Theme");
  });

  test("keeps the only mode when a one-mode plan can't replace it", async () => {
    const theme = createCollection("Solo");
    modeLimit = 1;
    const before = structuredClone(theme.modes);
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: { collection: "Solo", addModes: ["Day"], removeModes: ["Mode 1"], confirm: true },
      })
    ).rejects.toThrow("Nothing was changed.");
    expect(theme.modes).toEqual(before);
  });

  test("leaves no trace of the check when there is room", async () => {
    const theme = await themeWithModes();
    await updateVariableCollection({
      nodeIds: [],
      params: { collection: "Theme", addModes: ["Dim", "Sepia"] },
    });
    expect(theme.modes.map((mode) => mode.name)).toEqual(["Light", "Dark", "Dim", "Sepia"]);
  });

  test("refuses a mode name over Figma's 40 characters before removing anything", async () => {
    const theme = await themeWithModes();
    const long = "x".repeat(41);
    const edits = [{ addModes: [long] }, { renameModes: [{ from: "Light", to: long }] }];
    for (const edit of edits) {
      await expect(
        updateVariableCollection({
          nodeIds: [],
          params: {
            collection: "Theme",
            name: "Renamed",
            removeModes: ["Dark"],
            confirm: true,
            ...edit,
          },
        })
      ).rejects.toThrow("Figma allows 40. Nothing was changed.");
      expect(theme.name).toBe("Theme");
      expect(theme.modes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
    }
  });

  test("puts the names back when Figma refuses a mode rename", async () => {
    const theme = await themeWithModes();
    const rename = theme.renameMode;
    theme.renameMode = function (modeId, name) {
      if (name === "Bad") throw new Error("in renameMode: refused");
      rename.call(this, modeId, name);
    };
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: {
          collection: "Theme",
          name: "Renamed",
          renameModes: [
            { from: "Light", to: "Day" },
            { from: "Dark", to: "Bad" },
          ],
        },
      })
    ).rejects.toThrow("in renameMode: refused. Nothing was changed.");
    expect(theme.name).toBe("Theme");
    expect(theme.modes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
  });

  describe("on an extended collection", () => {
    /** "Brand" extends "Theme": Light and Dark are inherited, Old's parent mode is gone. */
    const brand = async () => {
      const theme = await themeWithModes();
      const child = createCollection("Brand");
      child.modes = [
        ...theme.modes.map((mode) => ({
          modeId: `${child.id}/${mode.modeId}`,
          name: mode.name,
          parentModeId: mode.modeId,
        })),
        { modeId: `${child.id}/old`, name: "Old", parentModeId: "9:9" },
      ];
      return Object.assign(child, {
        isExtension: true,
        parentVariableCollectionId: theme.id,
        addMode: undefined,
      });
    };
    const update = (params: object) =>
      updateVariableCollection({ nodeIds: [], params: { collection: "Brand", ...params } });

    test("refuses to remove an inherited mode before renaming anything", async () => {
      const child = await brand();
      await expect(
        update({ name: "Renamed", removeModes: ["Old", "Dark"], confirm: true })
      ).rejects.toThrow(
        'update_variable_collection: "Brand" extends "Theme", so mode "Dark" can only be removed there. Nothing was changed.'
      );
      expect(child.name).toBe("Brand");
      expect(child.modes.map((mode) => mode.name)).toEqual(["Light", "Dark", "Old"]);
    });

    test("refuses to add a mode, naming the parent", async () => {
      const child = await brand();
      await expect(update({ name: "Renamed", addModes: ["Dim"] })).rejects.toThrow(
        'update_variable_collection: "Brand" extends "Theme", so modes can only be added there. Nothing was changed.'
      );
      expect(child.name).toBe("Brand");
    });

    test("still removes a mode the parent no longer has", async () => {
      const child = await brand();
      await update({ name: "Renamed", removeModes: ["Old"], confirm: true });
      expect(child.name).toBe("Renamed");
      expect(child.modes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
    });
  });

  test("puts the names back when Figma refuses the first mode change", async () => {
    const theme = await themeWithModes();
    theme.removeMode = () => {
      throw new Error("in removeMode: refused");
    };
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: {
          collection: "Theme",
          name: "Renamed",
          renameModes: [{ from: "Light", to: "Day" }],
          removeModes: ["Dark"],
          confirm: true,
        },
      })
    ).rejects.toThrow("in removeMode: refused. Nothing was changed.");
    expect(theme.name).toBe("Theme");
    expect(theme.modes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
  });

  test("takes back added modes when a later one is refused", async () => {
    const theme = await themeWithModes();
    const add = theme.addMode;
    theme.addMode = function (name) {
      if (name === "Bad") throw new Error("in addMode: refused");
      return add.call(this, name);
    };
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: { collection: "Theme", name: "Renamed", addModes: ["Dim", "Bad"] },
      })
    ).rejects.toThrow("Nothing was changed.");
    expect(theme.name).toBe("Theme");
    expect(theme.modes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
  });

  test("keeps a mode a file over its plan's limit could not replace", async () => {
    const theme = await themeWithModes();
    modeLimit = 1;
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: { collection: "Theme", addModes: ["Dim"], removeModes: ["Dark"], confirm: true },
      })
    ).rejects.toThrow(/refused to add "Dim".*Nothing was changed\./);
    expect(theme.modes.map((mode) => mode.name)).toEqual(["Light", "Dark"]);
  });

  test("says what was lost when Figma refuses a mode after a removal", async () => {
    const theme = await themeWithModes();
    const add = theme.addMode;
    theme.addMode = function (name) {
      if (name === "Bad") throw new Error("in addMode: refused");
      return add.call(this, name);
    };
    await expect(
      updateVariableCollection({
        nodeIds: [],
        params: { collection: "Theme", addModes: ["Bad"], removeModes: ["Dark"], confirm: true },
      })
    ).rejects.toThrow('The collection was partly updated; removed modes and their values: "Dark".');
  });
});

describe("create_variables", () => {
  test("creates typed variables with per-mode values, scopes and aliases in one batch", async () => {
    const theme = await themeWithModes();
    const [light, dark] = theme.modes;
    const result = await createVariables({
      nodeIds: [],
      params: {
        collection: "Theme",
        items: [
          {
            name: "color/focus-ring",
            type: "COLOR",
            value: { alias: "color/accent/primary" },
          },
          {
            name: "color/accent/primary",
            type: "COLOR",
            valuesByMode: { Light: "#4F46E5", [dark.modeId]: { hex: "#818CF8", opacity: 0.5 } },
            scopes: ["ALL_FILLS"],
          },
        ],
      },
    });
    const accent = variables.find((v) => v.name === "color/accent/primary");
    expect(result.createdCount).toBe(2);
    expect(accent?.valuesByMode[light.modeId]).toEqual({
      r: 0x4f / 255,
      g: 0x46 / 255,
      b: 0xe5 / 255,
      a: 1,
    });
    expect(accent?.valuesByMode[dark.modeId]).toMatchObject({ a: 0.5 });
    expect(result.variables[0]).toMatchObject({
      name: "color/focus-ring",
      valuesByMode: {
        [light.modeId]: {
          type: "VARIABLE_ALIAS",
          id: accent?.id,
          aliasName: "color/accent/primary",
        },
        [dark.modeId]: { type: "VARIABLE_ALIAS", id: accent?.id },
      },
    });
    expect(result.variables[1]).toMatchObject({ scopes: ["ALL_FILLS"] });
  });

  test("validates every item before writing anything", async () => {
    await themeWithModes();
    await expect(
      createVariables({
        nodeIds: [],
        params: {
          collection: "Theme",
          items: [
            { name: "space/md", type: "FLOAT", value: 16 },
            { name: "radius/md", type: "FLOAT", value: "8" },
          ],
        },
      })
    ).rejects.toThrow(
      'create_variables: items[1].value must be a number or { alias } for a FLOAT variable, got "8"'
    );
    expect(variables).toEqual([]);
  });

  test("rejects aliases to a variable of another type", async () => {
    await themeWithModes();
    await expect(
      createVariables({
        nodeIds: [],
        params: {
          collection: "Theme",
          items: [
            { name: "radius/md", type: "FLOAT", value: 8 },
            { name: "color/bad", type: "COLOR", value: { alias: "radius/md" } },
          ],
        },
      })
    ).rejects.toThrow('items[1] cannot alias FLOAT variable "radius/md" from a COLOR variable');
  });

  test("reports unknown modes and duplicate names", async () => {
    await themeWithModes();
    await expect(
      createVariables({
        nodeIds: [],
        params: {
          collection: "Theme",
          items: [{ name: "a", type: "FLOAT", valuesByMode: { Sepia: 1 } }],
        },
      })
    ).rejects.toThrow('collection "Theme" has no mode "Sepia"');
    await expect(
      createVariables({
        nodeIds: [],
        params: {
          collection: "Theme",
          items: [
            { name: "a", type: "FLOAT", value: 1 },
            { name: "a", type: "FLOAT", value: 2 },
          ],
        },
      })
    ).rejects.toThrow('variable "a" already exists in "Theme"');
  });
});

describe("update_variables", () => {
  test("edits values, names and scopes and returns the previous definition", async () => {
    const theme = await themeWithModes();
    const radius = createVariable("radius/md", theme, "FLOAT");
    radius.setValueForMode(theme.modes[0].modeId, 8);
    const result = await updateVariables({
      nodeIds: [],
      params: {
        items: [
          {
            variable: "radius/md",
            valuesByMode: { Light: 12 },
            name: "radius/medium",
            scopes: ["CORNER_RADIUS"],
          },
        ],
      },
    });
    expect(result.results[0]).toMatchObject({
      previous: { name: "radius/md", valuesByMode: { [theme.modes[0].modeId]: 8 } },
      name: "radius/medium",
      valuesByMode: { [theme.modes[0].modeId]: 12 },
      scopes: ["CORNER_RADIUS"],
    });
  });

  test("reports alias names as they are after renames in the same call", async () => {
    const theme = await themeWithModes();
    const [light] = theme.modes;
    const base = createVariable("color/base", theme, "COLOR");
    const link = createVariable("color/link", theme, "COLOR");
    link.setValueForMode(light.modeId, { type: "VARIABLE_ALIAS", id: base.id });
    const result = await updateVariables({
      nodeIds: [],
      params: {
        items: [
          { variable: "color/link", valuesByMode: { Light: { alias: "color/base" } } },
          { variable: "color/base", name: "color/primary" },
        ],
      },
    });
    expect(result.results[0]).toMatchObject({
      previous: { valuesByMode: { [light.modeId]: { aliasName: "color/base" } } },
      valuesByMode: { [light.modeId]: { id: base.id, aliasName: "color/primary" } },
    });
    expect(result.results[1]).toMatchObject({
      previous: { name: "color/base" },
      name: "color/primary",
    });
  });

  test("refuses a library variable before editing the local ones beside it", async () => {
    const theme = await themeWithModes();
    const local = createVariable("local", theme, "FLOAT");
    const library = Object.assign(createVariable("shared", theme, "FLOAT"), { remote: true });
    await expect(
      updateVariables({
        nodeIds: [],
        params: {
          items: [
            { variable: local.id, value: 9 },
            { variable: library.id, hiddenFromPublishing: true },
          ],
        },
      })
    ).rejects.toThrow('items[1] "shared" comes from a library');
    expect(local.valuesByMode).toEqual({});
  });

  test("puts earlier edits back when Figma refuses a later one", async () => {
    const theme = await themeWithModes();
    const [light, dark] = theme.modes;
    const base = createVariable("base", theme, "FLOAT");
    const first = createVariable("space/a", theme, "FLOAT");
    const second = createVariable("space/b", theme, "FLOAT");
    first.setValueForMode(light.modeId, 8);
    first.setValueForMode(dark.modeId, { type: "VARIABLE_ALIAS", id: base.id });
    first.scopes = ["GAP"];
    first.description = "before";
    const snapshot = structuredClone({ ...first, setValueForMode: null, remove: null });
    refuseScopes(second);
    await expect(
      updateVariables({
        nodeIds: [],
        params: {
          items: [
            {
              variable: first.id,
              name: "space/c",
              value: 99,
              scopes: ["CORNER_RADIUS"],
              description: "after",
              hiddenFromPublishing: true,
            },
            { variable: second.id, name: "space/a", scopes: ["ALL_SCOPES", "GAP"] },
          ],
        },
      })
    ).rejects.toThrow(
      'update_variables: items[1] "space/b": in set_scopes: If ALL_SCOPES is set, other scopes cannot be set. Nothing was changed.'
    );
    expect({ ...first, setValueForMode: null, remove: null }).toEqual(snapshot);
    expect(second.name).toBe("space/b");
  });

  test("says so when an earlier edit cannot be put back", async () => {
    const theme = await themeWithModes();
    const first = createVariable("space/a", theme, "FLOAT");
    const second = createVariable("space/b", theme, "FLOAT");
    let name = first.name;
    Object.defineProperty(first, "name", {
      get: () => name,
      set: (next: string) => {
        if (next === "space/a") throw new Error("in set_name: duplicate variable name");
        name = next;
      },
    });
    refuseScopes(second);
    await expect(
      updateVariables({
        nodeIds: [],
        params: {
          items: [
            { variable: first.id, name: "space/c" },
            { variable: second.id, scopes: ["ALL_SCOPES", "GAP"] },
          ],
        },
      })
    ).rejects.toThrow("Some earlier changes could not be put back");
  });

  test("names the candidates when a variable name is ambiguous", async () => {
    const theme = await themeWithModes();
    const other = createCollection("Other");
    const first = createVariable("radius/md", theme, "FLOAT");
    const second = createVariable("radius/md", other, "FLOAT");
    await expect(
      updateVariables({ nodeIds: [], params: { items: [{ variable: "radius/md", value: 1 }] } })
    ).rejects.toThrow(
      `update_variables: variable name "radius/md" is ambiguous; pass one of these ids instead: ${first.id}, ${second.id}`
    );
  });
});

describe("delete_variables", () => {
  test("requires confirm: true", async () => {
    await expect(
      deleteVariables({ nodeIds: [], params: { variables: ["radius/md"], confirm: false } })
    ).rejects.toThrow("delete_variables requires confirm: true");
  });

  test("deletes named variables or a whole collection", async () => {
    const theme = await themeWithModes();
    createVariable("a", theme, "FLOAT");
    createVariable("b", theme, "FLOAT");
    expect(
      await deleteVariables({ nodeIds: [], params: { variables: ["a"], confirm: true } })
    ).toMatchObject({ deletedCount: 1, deleted: [{ name: "a" }] });
    expect(
      await deleteVariables({ nodeIds: [], params: { collection: "Theme", confirm: true } })
    ).toMatchObject({ deletedCollection: { name: "Theme" }, deletedVariableCount: 1 });
    expect(collections).toEqual([]);
    expect(variables).toEqual([]);
  });
});
