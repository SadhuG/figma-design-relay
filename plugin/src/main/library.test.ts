import { describe, expect, test } from "bun:test";
import {
  classifyApiError,
  describeApiError,
  getLibraries,
  importLibraryAsset,
  rankResults,
  searchDesignSystem,
  whoami,
} from "./library";

const refuse = (message: string) => () => {
  throw new Error(message);
};
const MISSING = 'in get_teamLibrary: "teamlibrary" permission not specified in manifest.json.';

test.each([
  ["Missing permission: teamlibrary", "permission", /"teamlibrary".*manifest\.json/],
  [MISSING, "permission", /add it to the "permissions" array/i],
  ["Only available in Organization and Enterprise plans", "plan", /teamLibrary.*plan.*teamlibrary/],
  ["This API is only available on paid plans", "plan", /account's plan/],
  // Neither a word containing "plan" nor a sharing problem is a refusal the manifest or plan fixes.
  ["No explanation available", null, /^No explanation available$/],
  ["You do not have permission to access this library", null, /^You do not have permission to/],
])("reads Figma's %p", (message, kind, described) => {
  expect(classifyApiError(new Error(message))).toBe(kind as never);
  expect(describeApiError(new Error(message), "teamLibrary")).toMatch(described);
});

test("an unrelated error keeps its own words", () => {
  expect(describeApiError(new TypeError("nope"), "currentUser")).toBe("TypeError: nope");
  expect(describeApiError("boom", "currentUser")).toBe("boom");
});

test("whoami returns id, name and photo, says when there is no user, and maps a refusal", async () => {
  const user = { id: "123", name: "Ada", photoUrl: "https://example.com/ada.png" };
  expect(await whoami(() => ({ ...user, color: "#f00", sessionId: 7 }))).toEqual({ user });
  const nobody = await whoami(() => null);
  expect(nobody).toMatchObject({ user: null, note: expect.stringContaining("currentuser") });
  const refused = refuse('"currentuser" permission is required to access figma.currentUser');
  await expect(whoami(refused)).rejects.toThrow(/manifest\.json/);
});

const teamLibrary = {
  getAvailableLibraryVariableCollectionsAsync: async () => [
    { key: "c1", name: "Colors", libraryName: "Core" },
    { key: "c2", name: "Spacing", libraryName: "Core" },
    { key: "c3", name: "Brand", libraryName: "Marketing" },
  ],
  getVariablesInLibraryCollectionAsync: async (key: string) => {
    if (key !== "c1") throw new Error("Collection not found");
    return [{ key: "v1", name: "color/bg", resolvedType: "COLOR", scopes: [] }];
  },
} as unknown as TeamLibraryAPI;

describe("getLibraries", () => {
  test("groups published collections by library, keeping each key", async () => {
    expect(await getLibraries(() => teamLibrary)).toEqual({
      libraries: [
        {
          name: "Core",
          collections: [
            { key: "c1", name: "Colors" },
            { key: "c2", name: "Spacing" },
          ],
        },
        { name: "Marketing", collections: [{ key: "c3", name: "Brand" }] },
      ],
      note: expect.stringContaining("not a full component catalogue"),
    });
  });

  test("lists one collection's variables, and says where a key comes from", async () => {
    expect(await getLibraries(() => teamLibrary, "c1")).toMatchObject({
      collectionKey: "c1",
      variables: [{ key: "v1", name: "color/bg", resolvedType: "COLOR" }],
    });
    await expect(getLibraries(() => teamLibrary, "nope")).rejects.toThrow(
      /^Collection not found\. Pass a collection key returned by get_libraries/
    );
  });

  // Without the manifest permission Figma throws on the property read, before any method call.
  test("maps a refused read of figma.teamLibrary itself", async () => {
    await expect(getLibraries(refuse(MISSING))).rejects.toThrow(/"permissions" array/);
  });
});

describe("importLibraryAsset", () => {
  const asset = (id: string, type?: string) => async (key: string) => ({ id, name: key, type });
  const host = (overrides: object = {}) =>
    ({
      importComponentByKeyAsync: asset("1:1", "COMPONENT"),
      importComponentSetByKeyAsync: asset("1:2", "COMPONENT_SET"),
      importStyleByKeyAsync: asset("S:abc,", "PAINT"),
      variables: { importVariableByKeyAsync: asset("VariableID:1:3") },
      ...overrides,
    }) as unknown as PluginAPI;

  test("imports each kind through its own importer; a variable has no type", async () => {
    const kinds = ["component", "componentSet", "style", "variable"];
    const imported = await Promise.all(kinds.map((k) => importLibraryAsset(host(), k, "k1")));
    expect(imported).toEqual([
      { kind: "component", id: "1:1", name: "k1", type: "COMPONENT" },
      { kind: "componentSet", id: "1:2", name: "k1", type: "COMPONENT_SET" },
      { kind: "style", id: "S:abc,", name: "k1", type: "PAINT" },
      { kind: "variable", id: "VariableID:1:3", name: "k1" },
    ]);
  });

  test("refuses an unknown kind and a missing key", async () => {
    await expect(importLibraryAsset(host(), "page", "k1")).rejects.toThrow(
      /component, componentSet, style, variable/
    );
    await expect(importLibraryAsset(host(), "component", "")).rejects.toThrow(/key/);
  });

  test("tells a missing manifest permission from a key Figma cannot import", async () => {
    const failing = (message: string) =>
      importLibraryAsset(host({ importStyleByKeyAsync: refuse(message) }), "style", "k1");
    await expect(failing("Missing permission: teamlibrary")).rejects.toThrow(/manifest\.json/);
    await expect(failing("You do not have permission to access this style.")).rejects.toThrow(
      /^You do not have permission to access this style\. The key must belong to a style published.*enabled/
    );
  });
});

test.each([
  // An exact segment or path, a whole word, a prefix, a word's prefix, then the rest.
  ["button", ["Iconbuttonish:0.5", "Icon Button:0.9", "Button/Primary:1", "Card"]],
  ["button/primary", ["Button/Primary:1", "Button/Secondary"]],
  ["button primary", ["Button/Primary:1"]],
  ["butt", ["Rebutton:0.5", "Icon Button:0.7", "Buttons:0.8"]],
  ["ボタン", ["大きいボタン:0.5", "ボタン:1", "Card"]],
  ["botón", ["Botón:1", "Boton"]],
  ["botn", ["Botón"]],
  ["zzz", ["Card"]],
])("ranks the names matching %p", (query, names) => {
  const candidates = names.map((name) => ({ name: name.split(":")[0] }));
  const expected = names.filter((name) => name.includes(":")).reverse();
  expect(rankResults(query, candidates).map((hit) => `${hit.name}:${hit.score}`)).toEqual(expected);
});

describe("searchDesignSystem", () => {
  const set = { id: "10:1", name: "Button", type: "COMPONENT_SET", key: "set-key" };
  const variant = { id: "10:2", name: "Size=Large", type: "COMPONENT", key: "v", parent: set };
  const card = { id: "11:1", name: "Card", type: "COMPONENT", key: "card-key" };
  const ghosts = {
    id: "20:1",
    name: "Button/Ghost",
    type: "COMPONENT_SET",
    key: "g",
    remote: true,
  };
  const ghost = {
    id: "20:2",
    name: "State=Hover",
    type: "COMPONENT",
    remote: true,
    parent: ghosts,
  };
  const instances = (count: number, main: () => Promise<object>) =>
    Array.from({ length: count }, (_, i) => ({
      id: `30:${i}`,
      name: "Copy",
      type: "INSTANCE",
      getMainComponentAsync: main,
    }));
  const nodes = [set, variant, card, ...instances(130, async () => ghost)];

  const search = (query: string, found: object[] = nodes, extra: Record<string, unknown> = {}) => {
    const { onProgress, library = teamLibrary, limit, allPages = false } = extra;
    const calls: string[] = [];
    const finder = (where: string) => ({
      findAllWithCriteria: ({ types }: { types: string[] }) => {
        calls.push(`${where}:${types}`);
        return found;
      },
    });
    const host = {
      currentPage: finder("page"),
      root: finder("root"),
      loadAllPagesAsync: async () => void calls.push("load"),
      get teamLibrary() {
        return typeof library === "function" ? library() : library;
      },
    };
    return searchDesignSystem(
      { query, limit, allPages: allPages as boolean },
      host as never,
      onProgress as never
    ).then((result) => ({ ...result, calls }));
  };

  test("finds local sets, and library ones once through their instances", async () => {
    const reports: number[][] = [];
    const onProgress = (...report: number[]) => reports.push(report);
    const { results, total, note } = await search("button", nodes, { onProgress });
    expect(results).toEqual([
      { id: "10:1", name: "Button", kind: "componentSet", key: "set-key", score: 1 },
      { id: "20:1", name: "Button/Ghost", kind: "componentSet", key: "g", remote: true, score: 1 },
    ]);
    expect(total).toBeUndefined();
    expect(note).toContain("does not mean");
    expect(reports).toEqual([
      [64, 130],
      [128, 130],
      [130, 130],
    ]);
  });

  test("includes published variable collections with their library", async () => {
    expect((await search("colors")).results).toEqual([
      {
        id: "c1",
        key: "c1",
        name: "Colors",
        kind: "variableCollection",
        libraryName: "Core",
        score: 1,
      },
    ]);
  });

  test("keeps local results when team library reach is refused, and says so", async () => {
    const result = await search("card", nodes, { library: refuse(MISSING) });
    expect(result.results.map((hit) => hit.id)).toEqual(["11:1"]);
    expect(result.libraryError).toContain("manifest.json");
    expect(result.searched).not.toContain("published variable collections");
  });

  // Loading every page is slow on a large file, so it happens only when asked for.
  test("stays on the current page unless allPages is set", async () => {
    const types = "COMPONENT,COMPONENT_SET,INSTANCE";
    const page = await search("zzz");
    expect(page.calls).toEqual([`page:${types}`]);
    expect(page.searched[0]).toEndWith("on the current page");
    expect(page.note).toContain("allPages: true");
    const every = await search("zzz", nodes, { allPages: true });
    expect(every.calls).toEqual(["load", `root:${types}`]);
    expect(every.searched[0]).toEndWith("on every page");
    expect(every.note).not.toContain("allPages: true");
  });

  test("rejects an empty query", async () => {
    await expect(search("  ")).rejects.toThrow(/query/);
  });

  test("returns 50 hits or the caller's limit, and says how many matched", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...card, id: `4:${i}`, name: `B${i}` }));
    const result = await search("b", many);
    expect([result.results.length, result.total]).toEqual([50, 61]);
    expect(result.note).toContain("limit");
    expect((await search("b", many, { limit: 3 })).results).toHaveLength(3);
  });

  test("resolves at most 64 instances at once and stops when a whole batch fails", async () => {
    let calls = 0;
    const failing = instances(200, async () => {
      calls++;
      throw new Error("Failed to load");
    });
    const result = await search("card", [card, ...failing]);
    expect(calls).toBe(64);
    expect(result.results.map((hit) => hit.id)).toEqual(["11:1"]);
    expect(result.instanceError).toContain("Development menu");
    // One unreadable instance is skipped quietly.
    expect(await search("card", [card, failing[0]])).not.toHaveProperty("instanceError");
  });
});
