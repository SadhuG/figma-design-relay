import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { composeDesignContext, registerTools } from "./tools.js";
import type { SerializedNode } from "./codegen/tokens.js";
import type { BridgeResponse, SendOptions } from "./types.js";

type Send = (
  type: string,
  nodeIds?: string[],
  params?: Record<string, unknown>,
  fileKey?: string,
  options?: SendOptions
) => Promise<BridgeResponse>;

/** A registered tool handler, over a fake node that answers with `send`. */
function toolOver(name: string, send: Send) {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  registerTools(
    { tool: (tool: string, ...args: any[]) => handlers.set(tool, args.at(-1)) } as any,
    { sendWithParams: send, listConnectedFiles: () => [] } as any,
    0
  );
  return handlers.get(name)!;
}

const designContextTool = (send: Send) => toolOver("get_design_context", send);

describe("get_code_connect_suggestions' file lookup", () => {
  test("each node after the first goes exactly to the file that answered the first", async () => {
    const routed: Array<[string | undefined, boolean]> = [];
    const tool = toolOver("get_code_connect_suggestions", async (type, ids, _params, key, opts) => {
      routed.push([key, opts?.exact === true]);
      return {
        type,
        requestId: "r",
        data: { id: ids![0], name: "Button" },
        fileKey: "k-brand",
        fileName: "Brand Kit",
        session: "s1",
      };
    });
    await tool({ nodeIds: ["1:1", "1:2", "1:3"], fileKey: "stale" });
    expect(routed).toEqual([
      ["stale", false],
      ["k-brand", true],
      ["k-brand", true],
    ]);
  });
});

describe("get_design_context's file lookup", () => {
  const notice = 'Note: "stale" is not a connected fileKey, so this call used "Brand Kit".';

  test("later requests carry the plugin session that gave the tree", async () => {
    const sessions: Array<[string, string | undefined]> = [];
    const tool = designContextTool(async (type, _ids, _params, _key, options) => {
      sessions.push([type, options?.session]);
      return {
        type,
        requestId: "r",
        data:
          type === "get_design_context"
            ? { context: [{ id: "1:1", name: "Card", type: "FRAME" }] }
            : { exports: [] },
        fileKey: "k-brand",
        fileName: "Brand Kit",
        session: "s1",
      };
    });
    await tool({ nodeId: "1:1" });
    expect(sessions[0]).toEqual(["get_design_context", undefined]);
    expect(sessions.length).toBeGreaterThan(1);
    for (const [, session] of sessions.slice(1)) expect(session).toBe("s1");
  });

  test("'Nothing to describe' still says which file the relay used", async () => {
    const tool = designContextTool(async (type) => ({
      type,
      requestId: "r",
      data: { context: [] },
      fileKey: "k-brand",
      fileName: "Brand Kit",
      notice,
    }));
    const result = await tool({ fileKey: "stale" });
    expect(result.isError).toBe(true);
    const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
    expect(text).toContain("Nothing to describe");
    expect(text).toContain(notice);
  });

  // The tree, assets and screenshot must come from one file: once the first request has
  // resolved the key, the later ones name that file, so the bridge refuses them if it closes.
  test("later requests go to the file that answered the first", async () => {
    const keys: Array<[string, string | undefined, boolean]> = [];
    const tool = designContextTool(async (type, _ids, _params, fileKey, options) => {
      keys.push([type, fileKey, options?.exact === true]);
      return {
        type,
        requestId: "r",
        data: type === "get_design_context" ? { context: [{ ...tree }] } : { exports: [] },
        fileKey: "k-brand",
        fileName: "Brand Kit",
        session: "s1",
      };
    });
    await tool({ fileKey: "stale" });
    // Exact: refused if that file disconnects, never forgiven onto another file.
    expect(keys).toEqual([
      ["get_design_context", "stale", false],
      ["get_screenshot", "k-brand", true],
    ]);
  });

  // The exact screenshot request can fail after the tree arrived: the file closed, or (through
  // a follower) its plugin error arrives as a thrown error. The tree must still come back.
  // The SVG asset export is a second request too. Its failure costs the assets, not the tree,
  // and is reported apart from the screenshot.
  test("an asset export that fails after the tree arrived keeps the tree and the notice", async () => {
    const previous = process.cwd();
    const workspace = await mkdtemp(path.join(tmpdir(), "dc-assets-"));
    process.chdir(workspace);
    try {
      const withIcon = { ...tree, children: [{ id: "1:2", name: "icon/search", type: "VECTOR" }] };
      const tool = designContextTool(async (type, _ids, params) => {
        if (type === "get_screenshot" && params?.format === "SVG") {
          throw new Error("Plugin disconnected: Brand Kit (k-brand)");
        }
        return {
          type,
          requestId: "r",
          data: type === "get_design_context" ? { context: [withIcon] } : { exports: [] },
          fileKey: "k-brand",
          fileName: "Brand Kit",
          session: "s1",
          notice,
        };
      });
      const result = await tool({ fileKey: "stale", assetDir: "assets" });
      expect(result.isError).toBeUndefined();
      const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
      expect(text).toContain("## Reference code");
      expect(text).toContain("Assets unavailable: Plugin disconnected");
      expect(text).toContain(notice);
    } finally {
      process.chdir(previous);
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("a screenshot that fails after the tree arrived keeps the tree and the notice", async () => {
    const tool = designContextTool(async (type) => {
      if (type === "get_screenshot") {
        throw new Error('"Brand Kit" (fileKey: k-brand) is no longer connected');
      }
      return {
        type,
        requestId: "r",
        data: { context: [{ ...tree }] },
        fileKey: "k-brand",
        fileName: "Brand Kit",
        session: "s1",
        notice,
      };
    });
    const result = await tool({ fileKey: "stale" });
    expect(result.isError).toBeUndefined();
    const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
    expect(text).toContain("## Reference code");
    expect(text).toContain("Screenshot unavailable: ");
    expect(text).toContain("is no longer connected");
    expect(text).toContain(notice);
  });

  // An older leader (before 0.12.0) answers without naming the file. Nothing then proves a
  // screenshot would come from the file that gave the tree, so none is asked for.
  test("behind an older relay, the tree comes back and the screenshot is skipped", async () => {
    const sent: string[] = [];
    const tool = designContextTool(async (type) => {
      sent.push(type);
      return { type, requestId: "r", data: { context: [{ ...tree }] } };
    });
    const result = await tool({ fileKey: "k-brand", assetDir: "assets" });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual(["get_design_context"]);
    const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
    expect(text).toContain("## Reference code");
    expect(text).toContain("Screenshot and assets skipped");
    expect(text).toContain("restart the older relay");
  });

  // A 0.12 leader names the file but not its plugin session: a follow-up could reach a copy
  // that took the key since, so none is sent.
  test("behind a 0.12 relay (a key, no session), the tree comes back and nothing more is sent", async () => {
    const sent: string[] = [];
    const tool = designContextTool(async (type) => {
      sent.push(type);
      return {
        type,
        requestId: "r",
        data: { context: [{ ...tree }] },
        fileKey: "k-brand",
        fileName: "Brand Kit",
      };
    });
    const result = await tool({ fileKey: "k-brand", assetDir: "assets" });
    expect(result.isError).toBeUndefined();
    expect(sent).toEqual(["get_design_context"]);
    const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
    expect(text).toContain("## Reference code");
    expect(text).toContain("Screenshot and assets skipped");
    expect(text).toContain("plugin session");
  });
});

describe("get_design_context's screenshot budget", () => {
  /** A PNG that is only a header, enough for the size check. */
  const pngHeader = (width: number, height: number, padding = 0): Uint8Array => {
    const bytes = new Uint8Array(33 + padding);
    bytes.set([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    ]);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return bytes;
  };
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

  function toolWith(
    shot: Uint8Array,
    run: (bytes: Uint8Array, op: any) => Promise<unknown>,
    reserve: () => { release(): void } = () => ({ release() {} }),
    asked: string[] = []
  ) {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    const send: Send = async (type) => {
      asked.push(type);
      return reply(type);
    };
    const reply = (type: string) => ({
      type,
      requestId: "r",
      data:
        type === "get_design_context"
          ? { context: [{ ...tree }] }
          : { exports: [{ nodeId: "1:1", nodeName: "Card", format: "PNG", base64: b64(shot) }] },
      fileKey: "k-brand",
      fileName: "Brand Kit",
      session: "s1",
    });
    registerTools(
      { tool: (name: string, ...args: any[]) => handlers.set(name, args.at(-1)) } as any,
      { sendWithParams: send, listConnectedFiles: () => [] } as any,
      0,
      { imageRunner: { run: run as any, reserve } }
    );
    return handlers.get("get_design_context")!;
  }

  // The screenshot would sit in relay memory while it waits for the image helper, so it takes a
  // place first; with none free it is left out, and the tree still comes back.
  test("with every image place taken, the screenshot is left out and never asked for", async () => {
    const asked: string[] = [];
    let runs = 0;
    const tool = toolWith(
      pngHeader(3000, 1500),
      async () => {
        runs += 1;
        return {};
      },
      () => {
        throw new Error("The relay is busy with 3 other images. Try again in a moment.");
      },
      asked
    );
    const result = await tool({ nodeId: "1:1" });
    expect(result.isError).toBeUndefined();
    expect(asked).toEqual(["get_design_context"]);
    expect(runs).toBe(0);
    expect(text(result)).toContain("## Reference code");
    expect(text(result)).toContain("Screenshot left out: the relay is busy");
  });

  test("the screenshot's place is released once it is fitted", async () => {
    let held = 0;
    let taken = 0;
    const tool = toolWith(
      pngHeader(3000, 1500),
      async () => ({ bytes: pngHeader(2000, 1000), width: 2000, height: 1000 }),
      () => {
        held++;
        taken++;
        return { release: () => held-- };
      }
    );
    await tool({ nodeId: "1:1" });
    expect(taken).toBe(1);
    expect(held).toBe(0);
  });
  const images = (result: { content: Array<{ type: string; data?: string }> }) =>
    result.content.filter((block) => block.type === "image");
  const text = (result: { content: Array<{ text?: string }> }) =>
    result.content.map((block) => block.text ?? "").join("\n");

  test("a 3,000 px screenshot from an older plugin is shrunk to fit before it goes inline", async () => {
    const small = pngHeader(2000, 1000);
    const asked: number[] = [];
    const tool = toolWith(pngHeader(3000, 1500), async (_bytes, op) => {
      asked.push(op.maxSidePx);
      return { bytes: small, width: 2000, height: 1000 };
    });
    const result = await tool({ nodeId: "1:1" });
    expect(result.isError).toBeUndefined();
    expect(asked[0]).toBeLessThanOrEqual(2000);
    const shown = images(result);
    expect(shown).toHaveLength(1);
    expect(shown[0].data).toBe(b64(small));
  });

  test("a screenshot that cannot be brought under the limit is left out, with a note", async () => {
    const tool = toolWith(pngHeader(3000, 1500), async () => {
      throw new Error("helper stopped");
    });
    const result = await tool({ nodeId: "1:1" });
    expect(result.isError).toBeUndefined();
    expect(images(result)).toHaveLength(0);
    expect(text(result)).toContain("## Reference code");
    expect(text(result)).toContain("Screenshot left out");
    expect(text(result)).toContain("get_screenshot");
  });

  // Decoding 48 million pixels to shrink them would take the relay's memory and minutes; the
  // header says the size, so nothing is decoded and the tree still comes back.
  test("an 8,000×6,000 screenshot is left out as too large to shrink, with nothing decoded", async () => {
    let runs = 0;
    const tool = toolWith(pngHeader(8000, 6000), async () => {
      runs += 1;
      throw new Error("should not decode");
    });
    const result = await tool({ nodeId: "1:1" });
    expect(result.isError).toBeUndefined();
    expect(runs).toBe(0);
    expect(images(result)).toHaveLength(0);
    expect(text(result)).toContain("## Reference code");
    expect(text(result)).toContain("Screenshot left out: too large to shrink");
    expect(text(result)).toContain("8000×6000");
  });

  test("a screenshot over 1.5 MB is checked by its bytes too", async () => {
    const tool = toolWith(pngHeader(800, 600, 1_500_000), async () => {
      throw new Error("helper stopped");
    });
    const result = await tool({ nodeId: "1:1" });
    expect(images(result)).toHaveLength(0);
    expect(text(result)).toContain("Screenshot left out");
  });
});

const tree = {
  id: "1:1",
  name: "Card",
  type: "FRAME",
  styles: { fills: [{ type: "SOLID", color: "#101820" }] },
  design: {
    boundVariables: [{ property: "fills[0]", variableId: "V:1", variableName: "color/surface" }],
  },
} as unknown as SerializedNode;

describe("composeDesignContext", () => {
  test("puts the code and the tokens in a text block", () => {
    const [first] = composeDesignContext({ tree, format: "react", assets: [] });
    expect(first.type).toBe("text");
    expect((first as { text: string }).text).toContain("var(--color-surface)");
    expect((first as { text: string }).text).toContain("color/surface");
  });

  test("adds an image block when a screenshot is supplied", () => {
    const blocks = composeDesignContext({
      tree,
      format: "react",
      assets: [],
      screenshot: { base64: "AAAA", format: "PNG" },
    });
    expect(blocks.some((block) => block.type === "image")).toBe(true);
  });

  test("tells the agent to use exported files rather than draw icons", () => {
    const [first] = composeDesignContext({
      tree,
      format: "react",
      assets: [
        {
          nodeId: "1:2",
          nodeName: "icon/search",
          file: "assets/icon-search.svg",
          format: "SVG",
          bytes: 120,
        },
      ],
    });
    const text = (first as { text: string }).text;
    expect(text).toContain("assets/icon-search.svg");
    expect(text).toMatch(/do not hand-write/i);
  });

  test("flags truncation instead of returning an oversized block", () => {
    const wide = {
      ...tree,
      children: Array.from({ length: 5000 }, (_, i) => ({ ...tree, id: `9:${i}` })),
    };
    const [first] = composeDesignContext({
      tree: wide as SerializedNode,
      format: "react",
      assets: [],
    });
    expect((first as { text: string }).text).toContain("[truncated");
  });
});

describe("composeDesignContext notes", () => {
  // Silence here is a defect: an agent that asked for "the selection" and got
  // one of three nodes with no mention would build a third of the design.
  test("says when only the first of several selected nodes is described", () => {
    const [first] = composeDesignContext({
      tree,
      format: "react",
      assets: [],
      notes: ["3 nodes are selected; only Card (1:1) is described. Pass nodeId for the others."],
    });
    expect((first as { text: string }).text).toMatch(/^3 nodes are selected/);
  });

  test("says when the screenshot could not be taken", () => {
    const blocks = composeDesignContext({
      tree,
      format: "react",
      assets: [],
      notes: ["Screenshot unavailable: export failed."],
    });
    expect(blocks.some((block) => block.type === "image")).toBe(false);
    expect((blocks[0] as { text: string }).text).toContain("Screenshot unavailable");
  });
});

describe("composeDesignContext honesty", () => {
  // A reference whose name never resolved is not a token the agent can map;
  // listing it beside real tokens makes "a raw value means nothing was bound"
  // false, because the code did fall back to the raw value for it.
  test("lists unresolved references apart from tokens", () => {
    const [first] = composeDesignContext({
      tree: {
        ...tree,
        design: {
          boundVariables: [
            { property: "fills[0]", variableId: "VariableID:abc/1:2" },
            { property: "strokes[0]", variableId: "V:2", variableName: "color/border" },
          ],
        },
      } as unknown as SerializedNode,
      format: "react",
      assets: [],
    });
    const text = (first as { text: string }).text;
    expect(text).toContain("## Unresolved references");
    expect(text.indexOf("VariableID:abc/1:2")).toBeGreaterThan(text.indexOf("## Unresolved"));
    const tokenSection = text.slice(
      text.indexOf("## Design tokens"),
      text.indexOf("## Unresolved")
    );
    expect(tokenSection).toContain("color/border");
    expect(tokenSection).not.toContain("VariableID:abc/1:2");
  });

  // Containers cut off at `depth` cannot be classified as icons. When assets
  // were asked for, silence would read as "there were no icons".
  test("says when collapsed containers may hide assets", () => {
    const [first] = composeDesignContext({
      tree: {
        ...tree,
        children: [{ id: "1:9", name: "Button", type: "INSTANCE", childCount: 2 }],
      } as unknown as SerializedNode,
      format: "react",
      assets: [],
      assetDir: "assets",
    });
    expect((first as { text: string }).text).toMatch(/1 container.*collapsed at depth/);
  });
});

describe("composeDesignContext assets in code", () => {
  test("references an exported node by file in the reference code", () => {
    const [first] = composeDesignContext({
      tree: {
        ...tree,
        children: [
          {
            id: "1:2",
            name: "icon/search",
            type: "VECTOR",
            styles: { fills: [{ type: "SOLID", color: "#123456" }] },
          },
        ],
      } as unknown as SerializedNode,
      format: "react",
      assets: [
        {
          nodeId: "1:2",
          nodeName: "icon/search",
          file: "assets/icon-search-1-2.svg",
          format: "SVG",
          bytes: 1,
        },
      ],
    });
    const text = (first as { text: string }).text;
    expect(text).toContain('<img src="assets/icon-search-1-2.svg"');
    expect(text).not.toContain("#123456");
  });

  test("puts Code Connect mappings ahead of the reference code", () => {
    const [first] = composeDesignContext({
      tree,
      format: "react",
      assets: [],
      mappings: {
        "1:1": {
          component: "Card",
          fileKey: "AbC",
          nodeId: "7:7",
          source: "src/ui/Card.figma.tsx",
          importPath: "src/ui/Card",
          props: [],
        },
      },
    });
    const text = (first as { text: string }).text;
    expect(text).toContain("## Code Connect mappings");
    expect(text).toContain("`1:1` Card → `Card` from `src/ui/Card`");
    expect(text.indexOf("Code Connect mappings")).toBeLessThan(text.indexOf("Reference code"));
  });

  test("omits the Code Connect section when nothing is mapped", () => {
    const [first] = composeDesignContext({ tree, format: "react", assets: [], mappings: {} });
    expect((first as { text: string }).text).not.toContain("Code Connect");
  });
});

describe("composeDesignContext library instances", () => {
  const screen = {
    id: "2:1",
    name: "Screen",
    type: "FRAME",
    children: [
      {
        id: "2:2",
        name: "Save",
        type: "INSTANCE",
        design: { mainComponent: { id: "9:1", name: "Button", remote: true } },
      },
    ],
  } as unknown as SerializedNode;

  // A mapping to a library component cannot be matched from a consuming file,
  // and silence would read as "no component exists — generate one".
  test("warns that library instances cannot be matched to mappings", () => {
    const [first] = composeDesignContext({ tree: screen, format: "react", assets: [] });
    expect((first as { text: string }).text).toMatch(/1 instance comes from a library/);
  });

  test("does not warn about a library instance that is mapped", () => {
    const [first] = composeDesignContext({
      tree: screen,
      format: "react",
      assets: [],
      mappings: {
        "2:2": {
          component: "Button",
          fileKey: "L",
          nodeId: "1:1",
          source: "b.figma.tsx",
          props: [],
        },
      },
    });
    expect((first as { text: string }).text).not.toMatch(/from a library/);
  });
});
