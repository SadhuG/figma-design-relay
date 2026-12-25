// Live suite for the tools ported from upstream v0.0.31. Every call goes through a follower; each
// result is read back from Figma with a separate run_script. Works on a page of its own, in a file
// you name, and removes the page, variables and styles it made.
//
// Usage: node .smoke/upstream-live.mjs <design fileKey> [figjam fileKey] [slides fileKey]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { PORT } from "./port.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [design, figjam, slides] = process.argv.slice(2);
if (!design) {
  console.error(
    "usage: node .smoke/upstream-live.mjs <design fileKey> [figjam fileKey] [slides fileKey]"
  );
  process.exit(2);
}
const work = mkdtempSync(join(here, "tmp-upstream-"));
const client = new Client({ name: "upstream-live", version: "0.0.0" }, { capabilities: {} });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(here, "../dist/index.js")],
    env: { ...process.env, FIGMA_DESIGN_RELAY_PORT: PORT },
    cwd: work,
    stderr: "pipe",
  })
);

let fileKey = design;
const raw = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: { fileKey, ...args } }, undefined, {
    timeout: 180_000,
  });
  const text = result.content?.find((block) => block.type === "text")?.text ?? "";
  return { error: result.isError === true, text, content: result.content };
};
const call = async (name, args) => {
  const reply = await raw(name, args);
  if (reply.error) throw new Error(`${name}: ${reply.text}`);
  return JSON.parse(reply.text);
};
/** Runs a script in the file and returns its value: the independent read-back. */
const read = async (code) => {
  const reply = await call("run_script", { code });
  return reply.value;
};
const refused = async (name, args, pattern) => {
  const reply = await raw(name, args);
  if (!reply.error || !pattern.test(reply.text)) {
    throw new Error(`${name} should be refused with ${pattern}, got: ${reply.text.slice(0, 300)}`);
  }
  return reply.text.slice(0, 160);
};
const eq = (actual, expected, what) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

const results = [];
const test = async (name, body) => {
  const start = Date.now();
  try {
    const note = await body();
    results.push(true);
    console.log(`PASS ${name} (${Date.now() - start} ms)${note ? ` · ${note}` : ""}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL ${name} · ${error.message}`);
  }
};
const node = (id) => `const n = await figma.getNodeByIdAsync(${JSON.stringify(id)});`;

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const ids = {};
let startPage;
/** Whether this plan let the suite add a second mode. */
let secondMode = false;

// Styles and variables belong to the whole file, and some calls name them. The suite changes and
// deletes its own by id, and a file that already has one of its names is left alone.
const quit = async (message) => {
  console.error(message);
  await client.close().catch(() => {});
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(2);
};
const taken = await read(
  `const s = [...await figma.getLocalPaintStylesAsync(), ...await figma.getLocalTextStylesAsync(), ...await figma.getLocalEffectStylesAsync()]; const c = await figma.variables.getLocalVariableCollectionsAsync(); const v = await figma.variables.getLocalVariablesAsync(); return [...s.filter(s => s.name.startsWith("Live/")), ...c.filter(c => /^Live (Theme|Tokens|Flags)$/.test(c.name)), ...v.filter(v => v.name.startsWith("live/") || v.name === "live-flag")].map(x => x.name)`
).catch((error) => quit(error.message));
if (taken.length > 0) {
  await quit(`This file already has ${taken.join(", ")}. Remove them or name another file.`);
}
try {
  await test("setup: a page with layers to work on", async () => {
    const made = await read(`
      await figma.loadFontAsync({ family: "Inter", style: "Regular" });
      const start = figma.currentPage.id;
      const page = figma.createPage(); page.name = "Upstream 0.0.31 live check";
      await figma.setCurrentPageAsync(page);
      const rect = figma.createRectangle(); rect.resize(100, 60); rect.name = "Box";
      const button = figma.createFrame(); button.name = "Button"; button.x = 200;
      button.layoutMode = "HORIZONTAL"; button.resize(120, 40);
      const label = figma.createText(); label.characters = "Go"; label.name = "Label"; button.appendChild(label);
      const other = button.clone(); other.name = "State=Hover"; other.x = 400;
      const a = figma.createFrame(); a.name = "Screen A"; a.y = 300; a.resize(200, 300);
      const b = figma.createFrame(); b.name = "Screen B"; b.x = 300; b.y = 300; b.resize(200, 300);
      const inside = figma.createRectangle(); inside.name = "Inside"; a.appendChild(inside); inside.resize(50, 50);
      const seed = figma.createFrame(); seed.name = "Seed"; seed.x = 1000; seed.resize(80, 40);
      const text = figma.createText(); text.characters = "Styled"; text.y = 120;
      return { start, page: page.id, rect: rect.id, button: button.id, label: label.id, other: other.id, a: a.id, b: b.id, inside: inside.id, seed: seed.id, text: text.id };`);
    ({ start: startPage } = made);
    Object.assign(ids, made);
  });

  // Variables
  await test("create_variable_collection", async () => {
    const made = await call("create_variable_collection", { name: "Live Theme", modes: ["Light"] });
    ids.collection = made.collectionId;
    eq(
      await read(
        `return (await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(ids.collection)})).modes.map(m => m.name)`
      ),
      ["Light"],
      "modes"
    );
  });
  await test("create_variables, with an alias in the same list", async () => {
    const made = await call("create_variables", {
      collection: ids.collection,
      items: [
        { name: "live/bg", type: "COLOR", value: "#3366FF" },
        { name: "live/accent", type: "COLOR", valuesByMode: { Light: { alias: "live/bg" } } },
        { name: "live/gap", type: "FLOAT", value: 12, scopes: ["GAP"] },
        { name: "live/label", type: "STRING", value: "Hello" },
      ],
    });
    eq(made.createdCount, 4, "createdCount");
    ids.bg = made.variables.find((v) => v.name === "live/bg").id;
    ids.gap = made.variables.find((v) => v.name === "live/gap").id;
    ids.accent = made.variables.find((v) => v.name === "live/accent").id;
    ids.labelVariable = made.variables.find((v) => v.name === "live/label").id;
    eq(
      await read(
        `const all = await figma.variables.getLocalVariablesAsync(); const v = all.find(v => v.name === "live/accent"); return Object.values(v.valuesByMode)[0].id`
      ),
      ids.bg,
      "alias"
    );
  });
  await test("create_variables writes nothing when one item is bad", async () => {
    const said = await refused(
      "create_variables",
      {
        collection: ids.collection,
        items: [
          { name: "live/ok", type: "FLOAT", value: 1 },
          { name: "live/bad", type: "FLOAT", value: "x" },
        ],
      },
      /live\/bad|items/
    );
    eq(
      await read(
        `return (await figma.variables.getLocalVariablesAsync()).filter(v => /live\\/(ok|bad)/.test(v.name)).length`
      ),
      0,
      "leftovers"
    );
    return said;
  });
  await test("update_variables", async () => {
    await call("update_variables", {
      items: [{ variable: ids.gap, value: 16, name: "live/space" }],
    });
    eq(
      await read(
        `const v = (await figma.variables.getLocalVariablesAsync()).find(v => v.name === "live/space"); return Object.values(v.valuesByMode)`
      ),
      [16],
      "value"
    );
  });
  await test("update_variables puts everything back when Figma refuses a later item", async () => {
    const watched = JSON.stringify([ids.bg, ids.gap, ids.accent]);
    const state = `return Promise.all(${watched}.map(async (id) => { const v = await figma.variables.getVariableByIdAsync(id); return [v.name, v.scopes, v.description, v.hiddenFromPublishing, v.valuesByMode]; }))`;
    const before = await read(state);
    const edits = [
      { variable: ids.accent, value: "#FF0000", name: "live/moved", scopes: ["STROKE_COLOR"] },
      { variable: ids.bg, value: "#00FF00", description: "changed", hiddenFromPublishing: true },
    ];
    for (const [last, pattern] of [
      [{ scopes: ["ALL_SCOPES", "GAP"] }, /ALL_SCOPES is set.*Nothing was changed/],
      [{ value: 99, scopes: ["TEXT_FILL"] }, /Invalid scope.*Nothing was changed/],
      [{ name: "live/label" }, /duplicate variable name.*Nothing was changed/],
      [{ name: "live.gap" }, /invalid variable name.*Nothing was changed/],
    ]) {
      const items = [...edits, { variable: ids.gap, ...last }];
      await refused("update_variables", { items }, pattern);
      eq(await read(state), before, `variables after ${JSON.stringify(last)}`);
    }
  });
  await test("update_variable_collection refuses a long mode name before renaming", async () => {
    await refused(
      "update_variable_collection",
      {
        collection: ids.collection,
        name: "Live Renamed",
        renameModes: [{ from: "Light", to: "x".repeat(41) }],
      },
      /41 characters long; Figma allows 40\. Nothing was changed/
    );
    eq(
      await read(
        `const c = await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(ids.collection)}); return [c.name, c.modes.map((m) => m.name)]`
      ),
      ["Live Theme", ["Light"]],
      "collection"
    );
  });
  await test("bind_variables, bind and unbind", async () => {
    await call("bind_variables", { nodeId: ids.rect, bindings: { fills: "live/bg" } });
    await call("bind_variables", {
      nodeId: ids.button,
      bindings: { padding: "live/space", itemSpacing: "live/space" },
    });
    eq(
      await read(`${node(ids.rect)} return n.fills[0].boundVariables.color.id`),
      ids.bg,
      "fill variable"
    );
    eq(
      await read(`${node(ids.button)} return [n.paddingLeft, n.paddingTop, n.itemSpacing]`),
      [16, 16, 16],
      "padding"
    );
    await call("bind_variables", { nodeId: ids.button, bindings: { itemSpacing: null } });
    eq(
      await read(`${node(ids.button)} return n.boundVariables.itemSpacing ?? null`),
      null,
      "unbound"
    );
  });
  await test("bind and unbind a whole corner radius and stroke weight", async () => {
    for (const [make, corners, sides] of [
      ["createFrame", 4, 4],
      ["createRectangle", 4, 4],
      ["createSection", 4, 1],
      ["createEllipse", 1, 1],
      ["createStar", 1, 1],
    ]) {
      const id = await read(`return figma.${make}().id`);
      const keys = `${node(id)} return Object.keys(n.boundVariables ?? {}).length`;
      try {
        for (const [field, count] of [
          ["cornerRadius", corners],
          ["strokeWeight", sides],
        ]) {
          await call("bind_variables", { nodeId: id, bindings: { [field]: "live/space" } });
          eq(await read(keys), count, `${make} ${field} bound`);
          await call("bind_variables", { nodeId: id, bindings: { [field]: null } });
          eq(await read(keys), 0, `${make} ${field} unbound`);
        }
      } finally {
        await read(`${node(id)} n.remove(); return 1`);
      }
    }
  });
  await test("a corner named by itself wins over the whole radius", async () => {
    const id = await read(`return figma.createFrame().id`);
    try {
      await call("bind_variables", { nodeId: id, bindings: { topLeftRadius: "live/space" } });
      const { bindings } = await call("bind_variables", {
        nodeId: id,
        bindings: { topLeftRadius: null, cornerRadius: "live/space" },
      });
      eq(
        bindings.map((b) => [b.field, b.previous?.name ?? null]).sort(),
        [
          ["bottomLeftRadius", null],
          ["bottomRightRadius", null],
          ["topLeftRadius", "live/space"],
          ["topRightRadius", null],
        ],
        "earlier bindings"
      );
      eq(
        await read(`${node(id)} return Object.keys(n.boundVariables).sort()`),
        ["bottomLeftRadius", "bottomRightRadius", "topRightRadius"],
        "corners bound"
      );
    } finally {
      await read(`${node(id)} n.remove(); return 1`);
    }
  });
  await test("set_variable_mode, and the reads show it", async () => {
    await call("set_variable_mode", { nodeId: ids.a, collection: "Live Theme", mode: "Light" });
    const doc = await raw("get_node", { nodeId: ids.a });
    if (!/variableModes/.test(doc.text)) throw new Error("get_node shows no variableModes");
    await call("set_variable_mode", { nodeId: ids.a, collection: "Live Theme", mode: null });
    eq(
      await read(`${node(ids.a)} return Object.keys(n.explicitVariableModes).length`),
      0,
      "cleared"
    );
  });
  await test("update_variable_collection: rename, and the plan's mode limit", async () => {
    await call("update_variable_collection", {
      collection: ids.collection,
      name: "Live Tokens",
      renameModes: [{ from: "Light", to: "Day" }],
    });
    const reply = await raw("update_variable_collection", {
      collection: ids.collection,
      addModes: ["Night"],
    });
    eq(
      await read(
        `const c = await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(ids.collection)}); return [c.name, c.modes[0].name]`
      ),
      ["Live Tokens", "Day"],
      "renamed"
    );
    secondMode = !reply.error;
    return reply.error ? `mode refused: ${reply.text.slice(0, 140)}` : "a second mode was added";
  });

  // Styles
  await test("create_paint_style, solid with a variable and gradient", async () => {
    const solid = await call("create_paint_style", {
      name: "Live/Brand",
      solid: { variable: "live/bg" },
    });
    ids.paint = solid.styleId;
    const fade = await call("create_paint_style", {
      name: "Live/Fade",
      gradient: {
        angle: 90,
        stops: [
          { position: 0, hex: "#ff0000" },
          { position: 1, hex: "#0000ff" },
        ],
      },
    });
    ids.fade = fade.styleId;
    eq(
      await read(
        `const s = await figma.getLocalPaintStylesAsync(); return s.filter(s => s.name.startsWith("Live/")).map(s => [s.name, s.paints[0].type]).sort()`
      ),
      [
        ["Live/Brand", "SOLID"],
        ["Live/Fade", "GRADIENT_LINEAR"],
      ],
      "styles"
    );
  });
  await test("create_text_style and create_effect_style", async () => {
    ids.textStyle = (
      await call("create_text_style", {
        name: "Live/H1",
        fontFamily: "Inter",
        fontStyle: "Bold",
        fontSize: 28,
        lineHeightPx: 36,
      })
    ).styleId;
    ids.effect = (
      await call("create_effect_style", {
        name: "Live/Card",
        effects: [
          {
            type: "DROP_SHADOW",
            color: "#000000",
            opacity: 0.2,
            offset: { x: 0, y: 4 },
            radius: 12,
          },
        ],
      })
    ).styleId;
    await refused(
      "create_text_style",
      { name: "Live/H1", fontFamily: "Inter", fontStyle: "Bold", fontSize: 28 },
      /already|exists/i
    );
  });
  await test("apply_paint_style, apply_text_style, apply_effect_style", async () => {
    await call("apply_paint_style", { nodeId: ids.rect, styleId: "Live/Brand" });
    await call("apply_text_style", { nodeId: ids.text, styleId: "Live/H1" });
    await call("apply_effect_style", { nodeId: ids.rect, styleId: ids.effect });
    eq(
      await read(`${node(ids.rect)} return [n.fillStyleId, n.effectStyleId]`),
      [ids.paint, ids.effect],
      "rect styles"
    );
    eq(
      await read(`${node(ids.text)} return [n.textStyleId, n.fontSize]`),
      [ids.textStyle, 28],
      "text style"
    );
  });
  await test("update_style changes what uses it", async () => {
    await call("update_style", {
      style: ids.textStyle,
      fontSize: 30,
      bindings: { fontSize: null },
    });
    eq(await read(`${node(ids.text)} return n.fontSize`), 30, "font size");
  });
  await test("get_styles and get_variable_defs list them", async () => {
    const styles = (await raw("get_styles")).text;
    const defs = (await raw("get_variable_defs")).text;
    if (!styles.includes("Live/Brand") || !defs.includes("live/space"))
      throw new Error("missing entries");
  });

  // Components
  await test("create_component_from_node keeps the layers", async () => {
    const made = await call("create_component_from_node", {
      nodeId: ids.button,
      name: "State=Default",
    });
    ids.def = made.nodeId;
    ids.hover = (await call("create_component_from_node", { nodeId: ids.other })).nodeId;
    eq(
      await read(`${node(ids.def)} return [n.type, n.name, n.children.length, n.layoutMode]`),
      ["COMPONENT", "State=Default", 1, "HORIZONTAL"],
      "component"
    );
    ids.label = await read(`${node(ids.def)} return n.children[0].id`);
  });
  await test("combine_as_variants", async () => {
    const set = await call("combine_as_variants", {
      nodeIds: [ids.def, ids.hover],
      name: "Live Button",
      layout: "ROW",
    });
    ids.set = await read(`${node(ids.def)} return n.parent.id`);
    eq(
      await read(`${node(ids.set)} return [n.type, n.name, n.children.length]`),
      ["COMPONENT_SET", "Live Button", 2],
      "set"
    );
    return Object.keys(set).slice(0, 4).join(", ");
  });
  await test("add, edit and delete a component property", async () => {
    const added = await call("add_component_property", {
      componentId: ids.set,
      name: "Label",
      type: "TEXT",
      defaultValue: "Go",
      bindTo: [ids.label],
    });
    ids.prop = added.propertyKey;
    eq(
      await read(`${node(ids.label)} return n.componentPropertyReferences.characters`),
      ids.prop,
      "bound layer"
    );
    await call("edit_component_property", {
      componentId: ids.set,
      property: "Label",
      name: "Caption",
      defaultValue: "Save",
    });
    await call("add_component_property", {
      componentId: ids.set,
      name: "Extra",
      type: "BOOLEAN",
      defaultValue: true,
    });
    await refused(
      "delete_component_property",
      { componentId: ids.set, property: "Extra", confirm: false },
      /confirm/
    );
    await call("delete_component_property", {
      componentId: ids.set,
      property: "Extra",
      confirm: true,
    });
    eq(
      await read(
        `${node(ids.set)} return Object.keys(n.componentPropertyDefinitions).map(k => k.split("#")[0]).sort()`
      ),
      ["Caption", "State"],
      "properties"
    );
  });
  await test("a refused binding puts the earlier ones back", async () => {
    const made = await read(`await figma.loadFontAsync({ family: "Inter", style: "Regular" });
      const inner = figma.createComponent(); inner.name = "Live inner"; const t = figma.createText(); t.characters = "In"; inner.appendChild(t);
      const outer = figma.createComponent(); outer.name = "Live outer"; const first = figma.createText(); first.characters = "Out"; outer.appendChild(first);
      const nested = inner.createInstance(); outer.appendChild(nested);
      const old = outer.addComponentProperty("Old", "TEXT", "Out"); first.componentPropertyReferences = { characters: old };
      return { outer: outer.id, first: first.id, nested: nested.children[0].id, old }`);
    const said = await refused(
      "add_component_property",
      {
        componentId: made.outer,
        name: "New",
        type: "TEXT",
        defaultValue: "x",
        bindTo: [made.first, made.nested],
      },
      /removed again/
    );
    eq(
      await read(
        `const f = await figma.getNodeByIdAsync("${made.first}"); const o = await figma.getNodeByIdAsync("${made.outer}"); return [f.componentPropertyReferences.characters, Object.keys(o.componentPropertyDefinitions)]`
      ),
      [made.old, [made.old]],
      "earlier binding"
    );
    return said;
  });
  await test("create_instance and set_instance_properties", async () => {
    const made = await call("create_instance", {
      componentId: ids.set,
      variant: { State: "Default" },
      properties: { Caption: "Hi" },
      parentId: ids.b,
      x: 10,
      y: 20,
    });
    ids.instance = made.nodeId;
    eq(
      await read(
        `${node(ids.instance)} return [n.type, n.parent.id, n.x, n.y, n.children[0].characters]`
      ),
      ["INSTANCE", ids.b, 10, 20, "Hi"],
      "instance"
    );
    await call("set_instance_properties", { nodeId: ids.instance, properties: { Caption: "Bye" } });
    eq(await read(`${node(ids.instance)} return n.children[0].characters`), "Bye", "caption");
    await call("set_instance_properties", { nodeId: ids.instance, properties: { State: "Hover" } });
    eq(
      await read(`${node(ids.instance)} return (await n.getMainComponentAsync()).id`),
      ids.hover,
      "variant"
    );
  });
  await test("create_variant_matrix, 2 × 3", async () => {
    ids.seed = (await call("create_component_from_node", { nodeId: ids.seed })).nodeId;
    await call("create_variant_matrix", {
      componentId: ids.seed,
      axes: { Type: ["A", "B"], Size: ["S", "M", "L"] },
      name: "Live Matrix",
      gap: 24,
    });
    eq(
      await read(
        `const s = figma.currentPage.findOne(n => n.type === "COMPONENT_SET" && n.name === "Live Matrix"); return [s.children.length, new Set(s.children.map(c => c.x + ":" + c.y)).size, s.children[0].name]`
      ),
      [6, 6, "Type=A, Size=S"],
      "matrix"
    );
  });

  // Prototypes
  await test("set_reactions, read back and fed in again", async () => {
    await call("set_reactions", {
      nodeId: ids.inside,
      reactions: [
        {
          trigger: { type: "ON_CLICK" },
          actions: [
            {
              type: "NODE",
              destinationId: ids.b,
              transition: { type: "SMART_ANIMATE", easing: { type: "EASE_IN" }, duration: 0.2 },
            },
          ],
        },
      ],
    });
    const [reaction] = await read(`${node(ids.inside)} return n.reactions`);
    eq([reaction.trigger.type, reaction.actions[0].destinationId], ["ON_CLICK", ids.b], "reaction");
    await call("set_reactions", { nodeId: ids.inside, reactions: [reaction] });
    await call("set_reactions", {
      nodeId: ids.def,
      reactions: [
        {
          trigger: { type: "ON_HOVER" },
          actions: [{ type: "NODE", destinationId: ids.hover, navigation: "CHANGE_TO" }],
        },
      ],
    });
    await refused(
      "set_reactions",
      {
        nodeId: ids.inside,
        reactions: [
          {
            trigger: { type: "ON_CLICK" },
            actions: [{ type: "NODE", destinationId: "9999:9999" }],
          },
        ],
      },
      /9999|not found/i
    );
    eq(await read(`${node(ids.inside)} return n.reactions.length`), 1, "kept after a refusal");
  });
  await test("an else branch read back can be written again", async () => {
    const flag = await read(
      `const c = figma.variables.createVariableCollection("Live Flags"); const v = figma.variables.createVariable("live-flag", c, "BOOLEAN"); return { c: c.id, v: v.id }`
    );
    try {
      const alias = { type: "VARIABLE_ALIAS", id: flag.v };
      await read(`${node(ids.inside)} await n.setReactionsAsync([{ trigger: { type: "ON_CLICK" }, actions: [{ type: "CONDITIONAL", conditionalBlocks: [
        { condition: { type: "VARIABLE_ALIAS", resolvedType: "BOOLEAN", value: ${JSON.stringify(alias)} }, actions: [{ type: "BACK" }] }, { actions: [{ type: "CLOSE" }] }] }] }]); return 1`);
      const found = await call("get_prototype_connections", { nodeId: ids.inside });
      const reactions =
        JSON.stringify(found).match(/"condition":null/) && found.connections?.[0]?.reactions;
      if (!reactions)
        throw new Error(`no else branch read: ${JSON.stringify(found).slice(0, 400)}`);
      await call("set_reactions", { nodeId: ids.inside, reactions });
      eq(
        await read(`${node(ids.inside)} return n.reactions[0].actions[0].conditionalBlocks.length`),
        2,
        "branches"
      );
      await call("set_reactions", {
        nodeId: ids.inside,
        reactions: [
          { trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: ids.b }] },
        ],
      });
    } finally {
      await read(
        `(await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(flag.c)})).remove(); return 1`
      );
    }
  });
  await test("refusals change nothing: strokes, bindings, the only mode", async () => {
    const line = await read(
      `const l = figma.createEllipse(); l.strokes = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }]; l.strokeWeight = 1; l.fills = [{ type: "GRADIENT_LINEAR", gradientTransform: [[1,0,0],[0,1,0]], gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 1 } }] }]; return l.id`
    );
    await refused(
      "set_stroke_properties",
      { nodeId: line, strokeWeight: 4, strokeRightWeight: 2 },
      /per-side/
    );
    eq(await read(`${node(line)} return n.strokeWeight`), 1, "weight");
    await refused(
      "bind_variables",
      { nodeId: line, bindings: { width: "live/space", fills: "live/bg" } },
      /solid paints/
    );
    eq(await read(`${node(line)} return Object.keys(n.boundVariables)`), [], "bindings");
    if (secondMode) {
      await call("update_variable_collection", {
        collection: ids.collection,
        addModes: ["New"],
        removeModes: ["Day"],
        confirm: true,
      });
      eq(
        await read(
          `return (await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(ids.collection)})).modes.map(m => m.name).sort()`
        ),
        ["New", "Night"],
        "replaced mode"
      );
      return "the plan allows more modes: one was replaced instead";
    }
    return refused(
      "update_variable_collection",
      {
        collection: ids.collection,
        name: "Nope",
        addModes: ["New"],
        removeModes: ["Day"],
        confirm: true,
      },
      /Nothing was changed/
    );
  });
  await test("set_flow_starting_points", async () => {
    await call("set_flow_starting_points", { flows: [{ nodeId: ids.a, name: "Main" }] });
    eq(
      await read(`return figma.currentPage.flowStartingPoints.map(f => [f.nodeId, f.name])`),
      [[ids.a, "Main"]],
      "flows"
    );
    const trace = (await raw("trace_prototype_flow", { nodeId: ids.a })).text;
    if (!trace.includes("Screen B")) throw new Error("the trace does not reach Screen B");
  });

  // Layout and fills
  await test("set_node_constraints", async () => {
    await call("set_node_constraints", {
      nodeIds: [ids.inside],
      horizontal: "STRETCH",
      vertical: "MAX",
    });
    eq(
      await read(`${node(ids.inside)} return n.constraints`),
      { horizontal: "STRETCH", vertical: "MAX" },
      "constraints"
    );
  });
  await test("set_layout_sizing", async () => {
    await call("set_layout_sizing", { nodeId: ids.def, horizontal: "HUG", vertical: "HUG" });
    eq(
      await read(`${node(ids.def)} return [n.layoutSizingHorizontal, n.layoutSizingVertical]`),
      ["HUG", "HUG"],
      "sizing"
    );
    return refused("set_layout_sizing", { nodeId: ids.a, horizontal: "HUG" }, /auto-layout|HUG/i);
  });
  await test("set_image_fill on two layers, then clear_paints", async () => {
    await call("set_image_fill", { nodeIds: [ids.rect, ids.a], source: PNG, scaleMode: "FIT" });
    eq(
      await read(`${node(ids.a)} return [n.fills[0].type, n.fills[0].scaleMode]`),
      ["IMAGE", "FIT"],
      "image fill"
    );
    writeFileSync(join(work, "local.png"), Buffer.from(PNG.split(",")[1], "base64"));
    await call("set_image_fill", { nodeId: ids.rect, source: "local.png" });
    await refused(
      "set_image_fill",
      { nodeId: ids.rect, source: "../../package.json" },
      /outside|inside|working directory/i
    );
    // Both ways of naming layers in one call: each named layer is cleared.
    await call("clear_paints", { nodeId: ids.rect, nodeIds: [ids.a] });
    for (const id of [ids.rect, ids.a])
      eq(await read(`${node(id)} return n.fills.length`), 0, "cleared");
  });
  await test("clear_paints returns paints a script can restore", async () => {
    const rect = await read(`const r = figma.createRectangle(); r.name = "Live paints";
      const s = figma.createPaintStyle(); s.name = "Live/Restore"; s.paints = [
        { type: "SOLID", color: { r: 1, g: 0, b: 0 }, blendMode: "MULTIPLY", opacity: 0.4 },
        { type: "SOLID", color: { r: 0, g: 0, b: 1 }, visible: false }];
      await r.setFillStyleIdAsync(s.id);
      return { id: r.id, style: s.id, fills: r.fills }`);
    try {
      const cleared = await call("clear_paints", { nodeId: rect.id });
      eq(cleared.previousStyleId, rect.style, "style id");
      eq(
        await read(
          `${node(rect.id)} n.fills = ${JSON.stringify(cleared.previousPaints)}; return n.fills`
        ),
        rect.fills,
        "restored paints"
      );
      const text = await read(`await figma.loadFontAsync({ family: "Inter", style: "Regular" });
        const t = figma.createText(); t.name = "Live mixed"; t.characters = "Hi you";
        t.setRangeFills(0, 3, [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }]);
        await t.setRangeFillStyleIdAsync(3, 6, "${rect.style}");
        return { id: t.id, segments: t.getStyledTextSegments(["fills", "fillStyleId"]) }`);
      const { previousRanges } = await call("clear_paints", { nodeId: text.id });
      eq(await read(`${node(text.id)} return n.fills`), [], "text cleared");
      eq(
        await read(`${node(text.id)} await figma.loadFontAsync(n.fontName);
          for (const r of ${JSON.stringify(previousRanges)}) {
            if (r.styleId) await n.setRangeFillStyleIdAsync(r.start, r.end, r.styleId);
            else n.setRangeFills(r.start, r.end, r.paints);
          }
          return n.getStyledTextSegments(["fills", "fillStyleId"])`),
        text.segments,
        "restored text ranges"
      );
    } finally {
      await read(`(await figma.getStyleByIdAsync("${rect.style}"))?.remove(); return 1`);
    }
  });
  await test("set_stroke_properties, one side", async () => {
    await call("set_stroke_properties", { nodeId: ids.a, strokeWeight: 1, strokeBottomWeight: 4 });
    eq(
      await read(`${node(ids.a)} return [n.strokeTopWeight, n.strokeBottomWeight]`),
      [1, 4],
      "weights"
    );
  });
  await test("get_screenshot nodeId, save_screenshots overwrite", async () => {
    const shot = await raw("get_screenshot", { nodeId: ids.set });
    if (!shot.content.some((block) => block.type === "image")) throw new Error("no image");
    const item = { nodeId: ids.set, outputPath: "set.png" };
    await call("save_screenshots", { items: [item] });
    const first = readFileSync(join(work, "set.png")).length;
    const again = (await raw("save_screenshots", { items: [item] })).text;
    if (!/overwrite: true/.test(again))
      throw new Error(`no overwrite advice: ${again.slice(0, 200)}`);
    const replaced = (await raw("save_screenshots", { items: [{ ...item, overwrite: true }] }))
      .text;
    if (/"success": ?false/.test(replaced) || !existsSync(join(work, "set.png")))
      throw new Error(replaced);
    return `${first} bytes`;
  });
  await test("one call is one undo step", async () => {
    await call("set_node_constraints", { nodeIds: [ids.inside, ids.instance], horizontal: "MIN" });
    await read(`figma.triggerUndo(); await new Promise(r => setTimeout(r, 300)); return 1`);
    eq(await read(`${node(ids.inside)} return n.constraints.horizontal`), "STRETCH", "undone");
  });

  // Deleting
  await test("delete_styles and delete_variables need confirm, then remove", async () => {
    await refused("delete_styles", { styles: [ids.paint], confirm: false }, /confirm/);
    await call("delete_styles", {
      // By id, so only this run's styles; an id missing after a failed creation is refused.
      styles: [ids.paint, ids.fade, ids.textStyle, ids.effect],
      confirm: true,
    });
    await call("delete_variables", { variables: [ids.labelVariable], confirm: true });
    await call("delete_variables", { collection: ids.collection, confirm: true });
    eq(
      await read(
        `const v = await figma.variables.getLocalVariablesAsync(); const s = [...await figma.getLocalPaintStylesAsync(), ...await figma.getLocalTextStylesAsync(), ...await figma.getLocalEffectStylesAsync()]; return [v.filter(v => v.name.startsWith("live/")).length, s.filter(s => s.name.startsWith("Live/")).length]`
      ),
      [0, 0],
      "left over"
    );
  });

  for (const [editor, key] of [
    ["design", design],
    ["FigJam", figjam],
    ["Slides", slides],
  ]) {
    if (!key) continue;
    fileKey = key;
    await test(`${editor}: the older fill, effect and stroke tools on upstream's code`, async () => {
      const make = editor === "FigJam" ? "createShapeWithText" : "createRectangle";
      const id = await read(`const s = figma.${make}(); s.name = "Upstream live"; return s.id`);
      try {
        await call("set_solid_fill", { nodeId: id, hex: "#FF0000", opacity: 0.5 });
        eq(
          await read(`${node(id)} return [n.fills[0].color.r, n.fills[0].opacity]`),
          [1, 0.5],
          "solid"
        );
        await call("set_solid_fill", { nodeId: id, target: "stroke", hex: "#00FF00" });
        const stops = [
          { position: 0, hex: "#ff0000" },
          { position: 1, hex: "#0000ff" },
        ];
        // The other three are design-only, as they were before the sync.
        if (editor === "design") {
          await call("set_gradient_fill", { nodeId: id, gradientStops: stops });
          eq(await read(`${node(id)} return n.fills[0].type`), "GRADIENT_LINEAR", "gradient");
          await call("set_stroke_properties", { nodeId: id, strokeWeight: 3, dashPattern: [4, 2] });
          eq(
            await read(`${node(id)} return [n.strokeWeight, n.dashPattern]`),
            [3, [4, 2]],
            "stroke"
          );
          await call("set_effects", { nodeId: id, effects: [{ type: "LAYER_BLUR", radius: 4 }] });
          eq(
            await read(`${node(id)} return n.effects.map(e => e.type)`),
            ["LAYER_BLUR"],
            "effects"
          );
        } else {
          await refused("set_gradient_fill", { nodeId: id, gradientStops: stops }, /design/i);
        }
        await call("clear_paints", { nodeId: id, target: "stroke" });
        eq(await read(`${node(id)} return n.strokes.length`), 0, "strokes cleared");
        await call("get_styles");
        await call("get_variable_defs");
        if (editor === "Slides")
          return await refused("set_image_fill", { nodeId: id, source: PNG }, /Slides/);
      } finally {
        await read(`${node(id)} n.remove(); return 1`);
      }
    });
  }
  fileKey = design;

  if (figjam) {
    fileKey = figjam;
    await test("FigJam: set_image_fill and clear_paints work, the rest is refused", async () => {
      const id = await read(
        `const s = figma.createShapeWithText(); s.name = "Upstream live"; return s.id`
      );
      try {
        await call("set_image_fill", { nodeId: id, source: PNG });
        eq(await read(`${node(id)} return n.fills[0].type`), "IMAGE", "fill");
        await call("clear_paints", { nodeId: id });
        eq(await read(`${node(id)} return n.fills.length`), 0, "cleared");
        return await refused("create_variable_collection", { name: "No", modes: ["A"] }, /design/i);
      } finally {
        await read(`${node(id)} n.remove(); return 1`);
      }
    });
    fileKey = design;
  }
} finally {
  // Only what this run created: its own page (by id) and anything still carrying its names.
  if (ids.page) {
    await test("cleanup", async () => {
      await read(`
        await figma.setCurrentPageAsync(await figma.getNodeByIdAsync(${JSON.stringify(startPage)}));
        (await figma.getNodeByIdAsync(${JSON.stringify(ids.page)}))?.remove();
        const c = ${JSON.stringify(ids.collection ?? "")} && await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(ids.collection ?? "x")}).catch(() => null);
        if (c) c.remove();
        for (const id of ${JSON.stringify([ids.paint, ids.fade, ids.textStyle, ids.effect].filter(Boolean))}) (await figma.getStyleByIdAsync(id).catch(() => null))?.remove();
        return 1;`);
    });
  }
  await client.close().catch(() => {});
  // Windows keeps the server's working folder locked for a moment after it exits.
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
