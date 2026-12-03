import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SerializedNode } from "../codegen/tokens.js";
import {
  answeringCodeConnectKey,
  buildCodeConnectIndex,
  codeConnectFilter,
  localCodeConnectKey,
  mappingsForFile,
  mappingsForTree,
  pickCodeConnectKey,
  pickFigmaFileKey,
  selectMappings,
} from "./index.js";
import { isSessionKey } from "../types.js";

let root: string;

/** Two figma.com-shaped file keys: 22 alphanumeric characters, as Figma issues them. */
const KEY_A = "AbCdEfGhIjKlMnOpQrStUv";
const KEY_Z = "ZedZedZedZedZedZedZedZ";

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "cc-index-"));
  await mkdir(path.join(root, "ui"), { recursive: true });
  await writeFile(
    path.join(root, "ui", "Button.figma.tsx"),
    `figma.connect(Button, "https://figma.com/design/${KEY_A}/DS?node-id=1-2", { props: { label: figma.string("Label") } });`
  );
  await writeFile(
    path.join(root, "ui", "Card.figma.tsx"),
    `figma.connect(Card, "https://figma.com/design/${KEY_Z}/Other?node-id=1-2");\n` +
      `figma.connect(Badge, "https://figma.com/design/${KEY_Z}/Other?node-id=5-6");`
  );
  await writeFile(path.join(root, "ui", "Broken.figma.ts"), "figma.connect(Broken, notAUrl);");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("buildCodeConnectIndex", () => {
  test("collects every mapping it could read", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(index.mappings).toHaveLength(3);
  });

  test("reports the file it could not read", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(index.errors[0]).toContain("Broken.figma.ts");
  });

  test("disambiguates the same node id across files by file key", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(index.lookup("1:2", KEY_A)?.component).toBe("Button");
    expect(index.lookup("1:2", KEY_Z)?.component).toBe("Card");
  });

  test("falls back to a unique node-id match when no file key is given", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(index.lookup("5:6")?.component).toBe("Badge");
    expect(index.lookup("9:9")).toBeUndefined();
  });

  test("never matches another file's mapping when the file key is known", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(index.lookup("5:6", KEY_A)).toBeUndefined();
  });

  test("counts the files it scanned", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(index.filesScanned).toBe(3);
  });
});

describe("mappingsForTree", () => {
  const tree = {
    id: "10:1",
    name: "Screen",
    type: "FRAME",
    children: [
      {
        id: "10:2",
        name: "Primary",
        type: "INSTANCE",
        design: { mainComponent: { id: "1:9", name: "Size=M", setId: "1:2", setName: "Button" } },
      },
      {
        id: "10:3",
        name: "Badge",
        type: "INSTANCE",
        design: { mainComponent: { id: "5:6", name: "Badge" } },
      },
      {
        id: "10:4",
        name: "Other",
        type: "INSTANCE",
        design: { mainComponent: { id: "7:7", name: "Other" } },
      },
    ],
  } as unknown as SerializedNode;

  test("maps an instance through its component set", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(mappingsForTree(tree, index, KEY_A)["10:2"]?.component).toBe("Button");
  });

  test("maps an instance through its main component", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(mappingsForTree(tree, index, KEY_Z)["10:3"]?.component).toBe("Badge");
  });

  test("leaves unmapped instances out", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(Object.keys(mappingsForTree(tree, index, KEY_A))).toEqual(["10:2"]);
  });

  test("maps a component node by its own id", async () => {
    const index = await buildCodeConnectIndex(root);
    const component = { id: "1:2", name: "Button", type: "COMPONENT_SET" } as SerializedNode;
    expect(mappingsForTree(component, index, KEY_A)["1:2"]?.component).toBe("Button");
  });
});

describe("pickFigmaFileKey", () => {
  test("prefers the key the caller passed", () => {
    expect(pickFigmaFileKey(KEY_A, [KEY_Z])).toBe(KEY_A);
  });

  test("uses the only connected file's key", () => {
    expect(pickFigmaFileKey(undefined, [KEY_Z])).toBe(KEY_Z);
  });

  test("gives up when several files are connected", () => {
    expect(pickFigmaFileKey(undefined, [KEY_A, KEY_Z])).toBeUndefined();
  });

  // The plugin falls back to a session key when figma.fileKey is not exposed
  // (Figma reserves it for private plugins). It names a connection, not a Figma
  // file, so no mapping URL can ever carry it.
  test("treats a session fallback key as unknown", () => {
    expect(pickFigmaFileKey(undefined, ["unsaved-abc-123"])).toBeUndefined();
    expect(pickFigmaFileKey("unsaved-abc-123", [])).toBeUndefined();
  });

  // The plugin's own document id (`relay-…`) and a second window's suffixed key
  // (`…-w1a2b`) name a relay file, never a figma.com file.
  test("treats a relay key as unknown", () => {
    expect(pickFigmaFileKey("relay-mhx2k3-ab12cd34", [])).toBeUndefined();
    expect(pickFigmaFileKey(undefined, ["relay-mhx2k3-ab12cd34"])).toBeUndefined();
    expect(pickFigmaFileKey("relay-mhx2k3-ab12cd34-w1a2b", [])).toBeUndefined();
    expect(pickFigmaFileKey(undefined, ["relay-mhx2k3-ab12cd34-w1a2b"])).toBeUndefined();
  });

  test("treats a figma key with a second window's suffix as unknown", () => {
    expect(pickFigmaFileKey(`${KEY_A}-w1a2b`, [])).toBeUndefined();
  });
});

describe("selectMappings", () => {
  test("splits node ids into mapped and unmapped", async () => {
    const index = await buildCodeConnectIndex(root);
    const result = selectMappings(index, ["1:2", "9:9"], KEY_A);
    expect(result.mappings.map((m) => m.component)).toEqual(["Button"]);
    expect(result.unmapped).toEqual(["9:9"]);
    expect(result.ambiguous).toBeUndefined();
  });

  // 1:2 is mapped in two Figma files. With no real key it cannot be resolved,
  // but reporting it as unmapped would invite a duplicate component.
  test("reports an id mapped in several files as ambiguous, not unmapped", async () => {
    const index = await buildCodeConnectIndex(root);
    const result = selectMappings(index, ["1:2", "5:6"]);
    expect(result.mappings.map((m) => m.component)).toEqual(["Badge"]);
    expect(result.unmapped).toEqual([]);
    expect(result.ambiguous?.["1:2"]?.map((m) => m.component).sort()).toEqual(["Button", "Card"]);
  });
});

describe("mappingsForFile", () => {
  test("filters to a real file key", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(mappingsForFile(index, KEY_Z).map((m) => m.component)).toEqual(["Card", "Badge"]);
  });

  test("returns every mapping for a session key rather than none", async () => {
    const index = await buildCodeConnectIndex(root);
    expect(mappingsForFile(index, "unsaved-abc-123")).toHaveLength(3);
  });
});

describe("pickCodeConnectKey", () => {
  const files = [{ fileKey: "AbCdEfGhIjKlMnOpQrStUv", fileName: "Website" }];
  const unsaved = [{ fileKey: "unsaved-1-2", fileName: "Draft" }];

  test("a file name is never taken as a Figma key; the connected file's key is", () => {
    expect(pickCodeConnectKey("Website", files)).toBe("AbCdEfGhIjKlMnOpQrStUv");
  });

  test("a stale key with one file open resolves to that file's key", () => {
    expect(pickCodeConnectKey("stale", files)).toBe("AbCdEfGhIjKlMnOpQrStUv");
  });

  test("a rerouted call to an unsaved file has no key", () => {
    expect(pickCodeConnectKey("Draft", unsaved)).toBeUndefined();
    expect(pickCodeConnectKey("stale", unsaved)).toBeUndefined();
  });

  test("a key-shaped file name that matched a relay-keyed file is never taken as the key", () => {
    const named = [{ fileKey: "relay-mhx2k3-ab12cd34", fileName: "MobileDesignSystemV2" }];
    expect(pickCodeConnectKey("MobileDesignSystemV2", named)).toBeUndefined();
    expect(pickCodeConnectKey("mobiledesignsystemv2", named)).toBeUndefined();
  });

  test("a name with no match is not a key", () => {
    expect(pickCodeConnectKey("Website", [])).toBeUndefined();
  });

  test("a real-looking key that is not connected is trusted", () => {
    expect(pickCodeConnectKey("ZyXwVuTsRqPoNmLkJiHgFe", [])).toBe("ZyXwVuTsRqPoNmLkJiHgFe");
  });

  test("a file filed under a relay key has no Figma key", () => {
    const relay = [{ fileKey: "relay-mhx2k3-ab12cd34", fileName: "Draft" }];
    const second = [{ fileKey: "relay-mhx2k3-ab12cd34-w1a2b", fileName: "Draft" }];
    expect(pickCodeConnectKey(undefined, relay)).toBeUndefined();
    expect(pickCodeConnectKey("relay-mhx2k3-ab12cd34", relay)).toBeUndefined();
    expect(pickCodeConnectKey("Draft", relay)).toBeUndefined();
    expect(pickCodeConnectKey(undefined, second)).toBeUndefined();
    expect(pickCodeConnectKey("relay-mhx2k3-ab12cd34-w1a2b", second)).toBeUndefined();
  });

  test("no explicit key uses the only connected file", () => {
    expect(pickCodeConnectKey(undefined, files)).toBe("AbCdEfGhIjKlMnOpQrStUv");
  });

  // The plugin reports a session key, so the caller's key from the file URL is the only real
  // one: routing goes to the unsaved file, but mapping lookups must use the caller's key.
  test("a real key the caller passed is used when the connected file is unsaved", () => {
    expect(pickCodeConnectKey("ZyXwVuTsRqPoNmLkJiHgFe", unsaved)).toBe("ZyXwVuTsRqPoNmLkJiHgFe");
  });

  test("a real key the caller passed is used when the connected file has a relay key", () => {
    const relay = [{ fileKey: "relay-mhx2k3-ab12cd34", fileName: "Draft" }];
    const second = [{ fileKey: "relay-mhx2k3-ab12cd34-w1a2b", fileName: "Draft" }];
    expect(pickCodeConnectKey("ZyXwVuTsRqPoNmLkJiHgFe", relay)).toBe("ZyXwVuTsRqPoNmLkJiHgFe");
    expect(pickCodeConnectKey("ZyXwVuTsRqPoNmLkJiHgFe", second)).toBe("ZyXwVuTsRqPoNmLkJiHgFe");
  });
});

describe("a node mapped in two files, with the plugin on an unsaved key", () => {
  const key = (name: string) => name.padEnd(22, "x");
  let twoFiles: string;

  beforeAll(async () => {
    twoFiles = await mkdtemp(path.join(tmpdir(), "cc-two-files-"));
    await writeFile(
      path.join(twoFiles, "Button.figma.tsx"),
      `figma.connect(Button, "https://figma.com/design/${key("Web")}/DS?node-id=1-2");\n` +
        `figma.connect(NativeButton, "https://figma.com/design/${key("App")}/DS?node-id=1-2");`
    );
  });

  afterAll(async () => {
    await rm(twoFiles, { recursive: true, force: true });
  });

  test("the caller's real key picks that file's mapping, not an ambiguous pair", async () => {
    const index = await buildCodeConnectIndex(twoFiles);
    const connected = [{ fileKey: "unsaved-9-9", fileName: "App" }];
    const fileKey = pickCodeConnectKey(key("App"), connected);
    expect(selectMappings(index, ["1:2"], fileKey)).toEqual({
      mappings: [expect.objectContaining({ component: "NativeButton" })],
      unmapped: [],
    });
  });

  // get_code_connect_map reads only the local index: no file answered, so nothing may replace
  // the real key the caller supplied, even when another real file is the only one open.
  test("a local lookup honours the caller's real key over the only connected file's", async () => {
    const index = await buildCodeConnectIndex(twoFiles);
    const connected = [{ fileKey: key("Web"), fileName: "Web" }];
    const fileKey = localCodeConnectKey(key("App"), connected);
    expect(fileKey).toBe(key("App"));
    expect(selectMappings(index, ["1:2"], fileKey).mappings).toEqual([
      expect.objectContaining({ component: "NativeButton" }),
    ]);
  });

  test("a local lookup still resolves a name or stale key through the connected files", () => {
    const connected = [{ fileKey: key("Web"), fileName: "Web" }];
    expect(localCodeConnectKey("Web", connected)).toBe(key("Web"));
    expect(localCodeConnectKey("stale", connected)).toBe(key("Web"));
  });
});

// A key the workspace's own mappings use is a real file key, however short: it wins before a
// name or stale-key match could swap in a connected file's key.
describe("a key the local mappings use", () => {
  let shortRoot: string;

  beforeAll(async () => {
    shortRoot = await mkdtemp(path.join(tmpdir(), "cc-short-"));
    await writeFile(
      path.join(shortRoot, "Short.figma.tsx"),
      'figma.connect(Button, "https://figma.com/design/AbC/DS?node-id=1-2");\n' +
        'figma.connect(Card, "https://figma.com/design/Zed/Other?node-id=1-2");'
    );
  });

  afterAll(async () => {
    await rm(shortRoot, { recursive: true, force: true });
  });

  test("is used as-is, not matched to the only connected file", async () => {
    const index = await buildCodeConnectIndex(shortRoot);
    const connected = [{ fileKey: "Zed", fileName: "Other" }];
    expect(localCodeConnectKey("AbC", connected, index)).toBe("AbC");
    expect(selectMappings(index, ["1:2"], localCodeConnectKey("AbC", connected, index))).toEqual({
      mappings: [expect.objectContaining({ component: "Button" })],
      unmapped: [],
    });
  });

  test("is the caller's key when the answering file is unsaved or relay-keyed", async () => {
    const index = await buildCodeConnectIndex(shortRoot);
    expect(answeringCodeConnectKey("unsaved-1-1", "AbC", index)).toBe("AbC");
    expect(answeringCodeConnectKey("relay-mhx2k3-ab12cd34", "AbC", index)).toBe("AbC");
    expect(answeringCodeConnectKey("relay-mhx2k3-ab12cd34-w1a2b", "AbC", index)).toBe("AbC");
  });

  test("a relay-made key is never real, even if a mapping used it", () => {
    const index = { mappings: [{ fileKey: "relay-mhx2k3-ab12cd34" }] } as never;
    expect(localCodeConnectKey("relay-mhx2k3-ab12cd34", [], index)).toBeUndefined();
    expect(answeringCodeConnectKey("relay-mhx2k3-ab12cd34", undefined, index)).toBeUndefined();
  });
});

describe("answeringCodeConnectKey", () => {
  const real = "AbCdEfGhIjKlMnOpQrStUv";
  const caller = "ZyXwVuTsRqPoNmLkJiHgFe";

  test("the file that answered wins when it reports a real key", () => {
    expect(answeringCodeConnectKey(real, caller)).toBe(real);
    expect(answeringCodeConnectKey(real, "Website")).toBe(real);
  });

  test("an unsaved answer falls back to the caller's real key", () => {
    expect(answeringCodeConnectKey("unsaved-1-2", caller)).toBe(caller);
  });

  test("an unsaved answer and no real key from the caller is unknown", () => {
    expect(answeringCodeConnectKey("unsaved-1-2", "Website")).toBeUndefined();
    expect(answeringCodeConnectKey("unsaved-1-2", undefined)).toBeUndefined();
  });

  test("pickCodeConnectKey trims a padded caller key too", () => {
    const relay = [{ fileKey: "relay-mhx2k3-ab12cd34", fileName: "Draft" }];
    expect(pickCodeConnectKey(`  ${caller} `, relay)).toBe(caller);
  });

  test("a padded caller key is trimmed after the name check", () => {
    expect(answeringCodeConnectKey("relay-mhx2k3-ab12cd34", `  ${caller} `)).toBe(caller);
    const index = { mappings: [{ fileKey: "AbC" }] } as never;
    expect(answeringCodeConnectKey("relay-mhx2k3-ab12cd34", " AbC ", index, "Draft")).toBe("AbC");
  });

  test("a relay- or second-window answer is treated like an unsaved one", () => {
    for (const answered of ["relay-mhx2k3-ab12cd34", "relay-mhx2k3-ab12cd34-w1a2b"]) {
      expect(answeringCodeConnectKey(answered, caller)).toBe(caller);
      expect(answeringCodeConnectKey(answered, answered)).toBeUndefined();
      expect(answeringCodeConnectKey(answered, undefined)).toBeUndefined();
    }
  });

  // A long single-word name looks like a key; the answering file's own name says it is not.
  test("the answering file's name is never taken for a key, however key-shaped", () => {
    expect(
      answeringCodeConnectKey(
        "unsaved-1-2",
        "MarketingDesignSystem",
        undefined,
        "MarketingDesignSystem"
      )
    ).toBeUndefined();
  });

  // The workspace may map a file whose key happens to equal an open file's name. When the
  // bridge found the file by that name, the text was a name, so the mapping is not this file's.
  // This file's shared fixture uses full-length keys, so the short "AbC" gets its own index.
  const shortIndex = { mappings: [{ fileKey: "AbC" }] } as never;

  test("an index key equal to the answering file's name is not taken when matched by name", () => {
    const index = shortIndex;
    // "AbC" is a key the index uses; here it is also the open file's name.
    expect(answeringCodeConnectKey("unsaved-1-2", "AbC", index, "AbC", "name")).toBeUndefined();
    expect(answeringCodeConnectKey("unsaved-1-2", "abc", index, "AbC")).toBeUndefined();
  });

  test("an index key is still the caller's key when the bridge forgave a stale key", () => {
    const index = shortIndex;
    expect(answeringCodeConnectKey("unsaved-1-2", "AbC", index, "Draft", "only-file")).toBe("AbC");
    expect(
      answeringCodeConnectKey("relay-mhx2k3-ab12cd34", "AbC", index, "Draft", "only-file")
    ).toBe("AbC");
  });

  test("text the bridge matched as a name is never a key, whatever its shape", () => {
    expect(
      answeringCodeConnectKey("unsaved-1-2", "ZyXwVuTsRqPoNmLkJiHgFe", undefined, "Other", "name")
    ).toBeUndefined();
  });
});

describe("codeConnectFilter", () => {
  const marketing = { fileKey: "MktKeyMktKeyMktKeyMkt1", fileName: "MarketingDesignSystem" };
  const web = { fileKey: "WebKeyWebKeyWebKeyWeb1", fileName: "Web" };

  // The same precedence as the bridge's matchFile: the name exactly as displayed first, then
  // trimmed and case-insensitive; a tie matches nothing.
  test("a name follows the bridge's precedence: the exact displayed name wins a tie", () => {
    const exact = { fileKey: "ExactKeyExactKeyExact1", fileName: "Components" };
    const spaced = { fileKey: "SpaceKeySpaceKeySpace1", fileName: " components " };
    expect(codeConnectFilter("Components", [exact, spaced])).toEqual({ key: exact.fileKey });
    expect(codeConnectFilter(" components ", [exact, spaced])).toEqual({ key: spaced.fileKey });
    expect(codeConnectFilter("COMPONENTS", [exact, spaced])).toEqual({ unmatched: true });
  });

  test("a unique connected name resolves before the key-shape guess", () => {
    expect(codeConnectFilter("MarketingDesignSystem", [marketing, web])).toEqual({
      key: marketing.fileKey,
    });
    expect(codeConnectFilter("marketingdesignsystem", [marketing, web])).toEqual({
      key: marketing.fileKey,
    });
  });

  test("a key the local mappings use wins first, then an exact connected key", async () => {
    // This file's shared fixture uses full-length keys, so the short one gets its own index.
    const index = { mappings: [{ fileKey: "AbC" }, { fileKey: web.fileKey }] } as never;
    expect(codeConnectFilter("AbC", [web], index)).toEqual({ key: "AbC" });
    expect(codeConnectFilter(web.fileKey, [marketing, web], index)).toEqual({ key: web.fileKey });
  });

  test("a key-shaped string that names no connected file is taken as a key", () => {
    expect(codeConnectFilter("ZyXwVuTsRqPoNmLkJiHgFe", [marketing, web])).toEqual({
      key: "ZyXwVuTsRqPoNmLkJiHgFe",
    });
  });

  test("a filter that resolves to nothing says so, unlike an omitted one", () => {
    expect(codeConnectFilter("nope", [marketing, web])).toEqual({ unmatched: true });
    expect(codeConnectFilter(undefined, [marketing, web])).toEqual({});
  });

  // A file known only by its session key cannot scope a lookup; it must not read as "no filter".
  test("a filter that reaches a file with only a session key says so", () => {
    const draft = { fileKey: "unsaved-1-1", fileName: "Draft" };
    expect(codeConnectFilter("unsaved-1-1", [draft])).toEqual({ session: draft });
    expect(codeConnectFilter("Draft", [draft, { fileKey: "K", fileName: "Other" }])).toEqual({
      session: draft,
    });
    expect(codeConnectFilter("nope", [draft])).toEqual({ session: draft });
  });

  test("an omitted filter with one unsaved file open is no filter", () => {
    expect(codeConnectFilter(undefined, [{ fileKey: "unsaved-1-1", fileName: "D" }])).toEqual({});
  });

  // Round 4: a filter that reached a file known only by its relay key once listed every
  // mapping. It now asks for the URL key (`session`), as for an unsaved- key.
  test("a relay-made key is never the filter's key: an explicit filter asks for the URL key", () => {
    const relay = { fileKey: "relay-mhx2k3-ab12cd34", fileName: "Draft" };
    const second = { fileKey: "relay-mhx2k3-ab12cd34-w1a2b", fileName: "Draft" };
    expect(codeConnectFilter(relay.fileKey, [relay])).toEqual({ session: relay });
    expect(codeConnectFilter(second.fileKey, [second])).toEqual({ session: second });
    expect(codeConnectFilter("Draft", [relay, web])).toEqual({ session: relay });
    expect(codeConnectFilter("stale", [second])).toEqual({ session: second });
    // Omitted, with only a relay-keyed file open, is no filter at all.
    expect(codeConnectFilter(undefined, [relay])).toEqual({});
    // Even a mapping written with a relay key never makes it a mapping key: unopened, it is an
    // unknown relay-made key, which scopes nothing.
    const index = { mappings: [{ fileKey: relay.fileKey }] } as never;
    expect(codeConnectFilter(relay.fileKey, [], index)).toEqual({
      unknownSession: relay.fileKey,
    });
  });

  // A durable relay- key, or a -w key, the relay saw disconnect is not a session key by shape,
  // but it is still no Figma key: like a departed session key, it asks for the URL key.
  test("a recorded departed relay- or -w key asks for the URL key, never scopes by itself", () => {
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    for (const gone of ["relay-mhx2k3-ab12cd34", "relay-mhx2k3-ab12cd34-w1a2b"]) {
      expect(isSessionKey(gone)).toBe(false);
      expect(codeConnectFilter(gone, [b], undefined, new Set([gone]))).toEqual({
        goneSession: gone,
      });
    }
  });

  // Round 5: a relay-made key that is neither open nor a recorded departure (a relay restart
  // forgot it) fell back to the only open file and scoped by that file's key. Like an unknown
  // session key, it is a closed window or a file that is not open: say so, guess nothing.
  // Round 6: a padded key missed the departure record and the relay-key check, then reached the
  // only-file fallback. The bridge trims before classifying, so the filter does too.
  test("a key padded with spaces is classified and looked up trimmed", () => {
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    for (const key of ["relay-mhx2k3-ab12cd34", "AbCdEfGhIjKlMnOpQrStUv-wab12-wcd34"]) {
      const padded = `  ${key}\t`;
      expect(codeConnectFilter(padded, [b], undefined, new Set([key]))).toEqual({
        goneSession: key,
      });
      expect(codeConnectFilter(padded, [b], undefined, new Set())).toEqual({
        unknownSession: key,
      });
    }
  });

  // Round 7: every key lookup uses the trimmed key, not only departures and shapes.
  test("a padded active relay- key finds its connected file", () => {
    const relay = { fileKey: "relay-mhx2k3-ab12cd34", fileName: "Draft" };
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    expect(codeConnectFilter(`  ${relay.fileKey} `, [relay, b])).toEqual({ session: relay });
  });

  test("a padded key the local mappings use scopes to itself, not the only other file", () => {
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    const index = { mappings: [{ fileKey: "AbC" }, { fileKey: b.fileKey }] } as never;
    expect(codeConnectFilter(" AbC ", [b], index)).toEqual({ key: "AbC" });
    // And a padded Figma URL key with no record anywhere is still used as that key.
    expect(codeConnectFilter(" ZyXwVuTsRqPoNmLkJiHgFe ", [b], index)).toEqual({
      key: "ZyXwVuTsRqPoNmLkJiHgFe",
    });
  });

  // Round 9: a relay key whose departure record expired was read as another open file's
  // display name, and scoped to that file's mappings, while the bridge refuses it. Like the
  // bridge, a reserved relay key (`relay-…`, `…-w…`) is never taken as a name, padded or not.
  test("an expired relay- or -w key is never read as another file's display name", () => {
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    for (const key of ["relay-mhx2k3-ab12cd34", "AbCdEfGhIjKlMnOpQrStUv-wq7z0"]) {
      for (const text of [key, ` ${key} `]) {
        const impostor = { fileKey: "OooooooooooooooooooooO", fileName: text };
        expect(codeConnectFilter(text, [impostor, b], undefined, new Set())).toEqual({
          unknownSession: key,
        });
      }
    }
  });

  test("an exact displayed name that is not a reserved key still wins by name", () => {
    const padded = " Brand Kit ";
    const odd = { fileKey: "OooooooooooooooooooooO", fileName: padded };
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "Brand Kit" };
    expect(codeConnectFilter(padded, [odd, b], undefined, new Set())).toEqual({
      key: odd.fileKey,
    });
  });

  test("an unknown relay- or -w key is never forgiven onto the only open file", () => {
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    for (const unknown of [
      "relay-mhx2k3-ab12cd34",
      "relay-mhx2k3-ab12cd34-w1a2b",
      "AbCdEfGhIjKlMnOpQrStUv-wq7z0",
      "AbCdEfGhIjKlMnOpQrStUv-wab12-wcd34",
    ]) {
      expect(codeConnectFilter(unknown, [b], undefined, new Set())).toEqual({
        unknownSession: unknown,
      });
    }
  });

  // A session key that is not connected names a file that has gone. It is not a stale key to
  // forgive: the only open file is someone else's, with its own mappings.
  // Only a key the relay KNOWS departed (the bridge's own record) is a departed session.
  test("a known departed session key asks for the URL key, never the only open file", () => {
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    const gone = "unsaved-mfx2k8q1-a1b2c3d4";
    const departed = new Set([gone]);
    expect(codeConnectFilter(gone, [b], undefined, departed)).toEqual({ goneSession: gone });
    expect(codeConnectFilter(gone, [], undefined, departed)).toEqual({ goneSession: gone });
  });

  // Session-shaped but neither open nor a known departure: a closed session, or a file not open.
  // The relay cannot tell, so it says so, and never falls back to an unrelated open file.
  test("an unknown session-shaped key is ambiguous, not the only open file", () => {
    const b = { fileKey: "BbbbbbbbbbbbbbbbbbbbbB", fileName: "B" };
    const unknown = "unsaved-mfx2k8q1-a1b2c3d4";
    expect(codeConnectFilter(unknown, [b], undefined, new Set())).toEqual({
      unknownSession: unknown,
    });
    expect(codeConnectFilter(unknown, [b])).toEqual({ unknownSession: unknown });
  });

  // A recorded departure is the relay's own fact about that key; a different open file that
  // happens to be displayed under exactly that string must not take its place.
  test("a recorded departed session key wins over an open file displayed under that name", () => {
    const gone = "unsaved-mfx2k8q1-a1b2c3d4";
    const impostor = { fileKey: "IiiiiiiiiiiiiiiiiiiiiI", fileName: gone };
    expect(codeConnectFilter(gone, [impostor], undefined, new Set([gone]))).toEqual({
      goneSession: gone,
    });
  });

  // The same for a REAL key: file A closed, and B, still open, is displayed under A's key. A's
  // key scopes the lookup to A's own mappings, never B's.
  test("a recorded departed real key is scoped to itself, not a same-named open file", () => {
    const aKey = "AaaaClosedAaaaClosedA1";
    const b = { fileKey: "BbbbOpenBbbbOpenBbbb1", fileName: aKey };
    expect(codeConnectFilter(aKey, [b], undefined, new Set([aKey]))).toEqual({ key: aKey });
  });

  // A real open file whose NAME happens to look like a session key resolves by name, as the
  // bridge resolves it.
  test("an open file named like a session key resolves by name", () => {
    const template = { fileKey: "TtttttttttttttttttttttT", fileName: "unsaved-template-v2" };
    const other = { fileKey: "OooooooooooooooooooooO", fileName: "Other" };
    expect(isSessionKey("unsaved-template-v2")).toBe(true);
    expect(codeConnectFilter("unsaved-template-v2", [template, other])).toEqual({
      key: template.fileKey,
    });
  });

  // Only the relay's own generated format is a session key. A file someone named
  // "unsaved-draft" is a name, and matches as the bridge matches it.
  test("a file displayed as 'unsaved-draft' is a name, not a departed session", () => {
    const draft = { fileKey: "DdddddddddddddddddddddD", fileName: "unsaved-draft" };
    const other = { fileKey: "OooooooooooooooooooooO", fileName: "Other" };
    expect(codeConnectFilter("unsaved-draft", [draft, other])).toEqual({ key: draft.fileKey });
  });
});

describe("localCodeConnectKey with relay keys", () => {
  const relay = [{ fileKey: "relay-mhx2k3-ab12cd34", fileName: "Draft" }];

  test("never returns a relay-made key, and keeps the caller's real one", () => {
    expect(localCodeConnectKey(undefined, relay)).toBeUndefined();
    expect(localCodeConnectKey("relay-mhx2k3-ab12cd34", relay)).toBeUndefined();
    expect(localCodeConnectKey("ZyXwVuTsRqPoNmLkJiHgFe", relay)).toBe("ZyXwVuTsRqPoNmLkJiHgFe");
  });
});

describe("isSessionKey", () => {
  test("matches the plugin's generated session keys", () => {
    expect(isSessionKey("unsaved-mfx2k8q1-a1b2c3d4")).toBe(true);
    expect(isSessionKey("unsaved-mfx2k8q1-a1b")).toBe(true);
  });

  test("does not match names that merely start with unsaved-", () => {
    expect(isSessionKey("unsaved-draft")).toBe(false);
    expect(isSessionKey("unsaved-my-draft")).toBe(false);
    expect(isSessionKey("Unsaved-MFX2K8Q1-A1B2C3D4")).toBe(false);
  });
});
