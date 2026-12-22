import { describe, expect, mock, test } from "bun:test";
import { FontCatalogue, listFonts, preloadFonts, runScriptWithFonts } from "./fonts";

const fontList = (): Font[] =>
  [
    ["Inter", "Regular"],
    ["Inter", "Bold"],
    ["Inter", "Bold"],
    ["Roboto", "Regular"],
    ["Abel", "Regular"],
  ].map(([family, style]) => ({ fontName: { family, style } }) as Font);

const catalogue = () => new FontCatalogue(async () => fontList());

test("an installed style that fails to load reports the load error", async () => {
  const result = await runScriptWithFonts("x", [{ family: "Inter", style: "Bold" }], false, {
    load: async () => {
      throw new Error("permission denied");
    },
    catalogue: catalogue(),
    run: async () => ({ ok: true, value: 1 }),
  });
  expect(result).toMatchObject({ ok: false });
  expect((result as { error: string }).error).toContain(
    "Inter / Bold is installed but failed to load: permission denied"
  );
  expect((result as { error: string }).error).toContain("retry");
});

test("a catalogue failure is not reported as a missing family", async () => {
  const result = await runScriptWithFonts("x", [{ family: "Inter", style: "Bold" }], true, {
    load: async () => {
      throw new Error("load failed");
    },
    catalogue: new FontCatalogue(async () => {
      throw new Error("offline");
    }),
    run: async () => ({ ok: true, value: 1 }),
  });
  expect(result.fontWarnings?.[0]).toContain("the font list could not be read (offline)");
  expect(result.fontWarnings?.[0]).not.toContain("not installed");
});

// A failed script is reported through its error alone, so the font warnings must be in it.
test("with fontsOptional, a script that throws keeps the font warnings in its error", async () => {
  const result = await runScriptWithFonts("x", [{ family: "Inter", style: "Black" }], true, {
    load: async () => {
      throw new Error("not available");
    },
    catalogue: catalogue(),
    run: async () => ({ ok: false, error: "TypeError: x is not a function" }),
  });
  expect(result.ok).toBe(false);
  const error = (result as { error: string }).error;
  expect(error.startsWith("TypeError: x is not a function")).toBe(true);
  expect(error).toContain("1 font(s) did not load before the script ran (fontsOptional):");
  expect(error).toContain("- Inter / Black");
});

// The runner's own word that the body never ran (or that a cancel stopped it) survives the
// font warnings added to its error.
test("with fontsOptional, a run that never started keeps its notStarted mark", async () => {
  for (const mark of [{ notStarted: true as const }, { cancelled: true as const }]) {
    const result = await runScriptWithFonts("x", [{ family: "Inter", style: "Black" }], true, {
      load: async () => {
        throw new Error("not available");
      },
      catalogue: catalogue(),
      run: async () => ({ ok: false, error: "Not run: late.", ...mark }),
    });
    expect(result).toMatchObject({ ok: false, ...mark });
    expect((result as { error: string }).error).toContain("fontsOptional");
  }
});

test("duplicate fonts load once", async () => {
  const load = mock(async () => {
    throw new Error("failed");
  });
  const font = { family: "Inter", style: "Bold" };
  const result = await runScriptWithFonts("x", [font, { ...font }], true, {
    load,
    catalogue: catalogue(),
    run: async () => ({ ok: true, value: 1 }),
  });
  expect(load).toHaveBeenCalledTimes(1);
  expect(result.fontWarnings).toHaveLength(1);
});

test("concurrent first catalogue calls share one listing", async () => {
  let resolve!: (fonts: Font[]) => void;
  const list = mock(
    () =>
      new Promise<Font[]>((done) => {
        resolve = done;
      })
  );
  const c = new FontCatalogue(list);
  const queries = [c.families(), c.styles("Inter"), c.has({ family: "Inter", style: "Bold" })];
  expect(list).toHaveBeenCalledTimes(1);
  resolve(fontList());
  const results = await Promise.all(queries);
  expect(results[1]).toEqual(["Regular", "Bold"]);
  expect(results[2]).toBe(true);
});

test("a rejected listing is retried on the next call", async () => {
  const list = mock(async () => {
    if (list.mock.calls.length === 1) throw new Error("offline");
    return fontList();
  });
  const c = new FontCatalogue(list);
  await expect(c.families()).rejects.toThrow("offline");
  expect(await c.styles("Inter")).toEqual(["Regular", "Bold"]);
  expect(list).toHaveBeenCalledTimes(2);
});

describe("FontCatalogue", () => {
  test("catalogue lists once until refresh", async () => {
    const list = mock(async () => fontList());
    const c = new FontCatalogue(list);
    await c.families();
    await c.has({ family: "Inter", style: "Bold" });
    expect(list).toHaveBeenCalledTimes(1);
    c.refresh();
    await c.families();
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("styles of a family", async () => {
    const c = catalogue();
    expect(await c.styles("Inter")).toEqual(["Regular", "Bold"]);
    expect(await c.styles("Nope")).toEqual([]);
    expect(await c.styles("inter")).toEqual(["Regular", "Bold"]);
    expect(await c.has({ family: "Inter", style: "Bold" })).toBe(true);
    expect(await c.has({ family: "Inter", style: "Black" })).toBe(false);
  });

  test("families are sorted and filtered by case-insensitive substring", async () => {
    const c = catalogue();
    expect((await c.families()).map((f) => f.family)).toEqual(["Abel", "Inter", "Roboto"]);
    expect((await c.families("ROB")).map((f) => f.family)).toEqual(["Roboto"]);
  });
});

describe("listFonts", () => {
  test("returns families, total and truncated, capped at 500", async () => {
    const many = Array.from(
      { length: 600 },
      (_, i) =>
        ({ fontName: { family: `F${String(i).padStart(3, "0")}`, style: "Regular" } }) as Font
    );
    const c = new FontCatalogue(async () => many);
    const result = await listFonts(c, {});
    expect(result.families).toHaveLength(500);
    expect(result.total).toBe(600);
    expect(result.truncated).toBe(true);
    const small = await listFonts(catalogue(), { family: "inter" });
    expect(small).toEqual({
      families: [{ family: "Inter", styles: ["Regular", "Bold"] }],
      total: 1,
      truncated: false,
    });
  });

  test("refresh: true rebuilds the catalogue", async () => {
    const list = mock(async () => fontList());
    const c = new FontCatalogue(list);
    await listFonts(c, {});
    await listFonts(c, { refresh: true });
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe("preloadFonts", () => {
  test("preload loads in parallel and reports a missing style with the family's available styles", async () => {
    let inFlight = 0;
    let peak = 0;
    const load = async (f: FontName) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight--;
      if (f.style === "Black") throw new Error("font not found");
    };
    const failures = await preloadFonts(
      [
        { family: "Inter", style: "Regular" },
        { family: "Inter", style: "Black" },
      ],
      { load, catalogue: catalogue() }
    );
    expect(peak).toBe(2);
    expect(failures).toEqual([
      {
        font: { family: "Inter", style: "Black" },
        error: "font not found",
        available: ["Regular", "Bold"],
      },
    ]);
  });
});

describe("runScriptWithFonts", () => {
  const failingLoad = async (f: FontName) => {
    if (f.style === "Black" || f.family === "Ghost") throw new Error("nope");
  };

  test("failed font stops the script unless fontsOptional", async () => {
    const run = mock(async () => ({ ok: true as const, value: 1 }));
    const deps = { load: failingLoad, catalogue: catalogue(), run };
    const outcome = await runScriptWithFonts(
      "return 1",
      [
        { family: "Inter", style: "Black" },
        { family: "Ghost", style: "Regular" },
      ],
      false,
      deps
    );
    expect(run).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
    const error = (outcome as { error: string }).error;
    expect(error).toContain("Inter / Black");
    expect(error).toContain("Regular, Bold");
    expect(error).toContain("Ghost / Regular");
    expect(error).toContain("not installed");
    expect(error).toContain("list_fonts");
    expect(error).toContain("fontsOptional");
  });

  test("fontsOptional runs the script and adds fontWarnings", async () => {
    const run = mock(async () => ({ ok: true as const, value: 1 }));
    const outcome = await runScriptWithFonts(
      "return 1",
      [{ family: "Inter", style: "Black" }],
      true,
      { load: failingLoad, catalogue: catalogue(), run }
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ ok: true, value: 1 });
    const warnings = (outcome as { fontWarnings: string[] }).fontWarnings;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Inter / Black");
    expect(warnings[0]).toContain("Regular, Bold");
  });

  test("without fonts the outcome is exactly the script's", async () => {
    const run = mock(async () => ({ ok: true as const, value: 7 }));
    const load = mock(async () => {});
    const outcome = await runScriptWithFonts("return 7", undefined, false, {
      load,
      catalogue: catalogue(),
      run,
    });
    expect(outcome).toEqual({ ok: true, value: 7 });
    expect(load).not.toHaveBeenCalled();
  });

  test("all fonts load: no fontWarnings key", async () => {
    const run = mock(async () => ({ ok: true as const, value: 1 }));
    const outcome = await runScriptWithFonts("x", [{ family: "Inter", style: "Bold" }], true, {
      load: async () => {},
      catalogue: catalogue(),
      run,
    });
    expect(outcome).toEqual({ ok: true, value: 1 });
  });
});

describe("a family in the wrong case", () => {
  const deps = (load = mock(async () => {})) => ({
    load,
    catalogue: catalogue(),
    run: mock(async () => ({ ok: true, value: 1 }) as const),
  });
  const message =
    'inter / Regular: the family is spelled "Inter". Pass {"family":"Inter","style":"Regular"} in fonts (and use that spelling in the script).';

  test("stops the script and names the right spelling without loading", async () => {
    const d = deps();
    const result = await runScriptWithFonts("x", [{ family: "inter", style: "Regular" }], false, d);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain(message);
    expect(d.load).not.toHaveBeenCalled();
    expect(d.run).not.toHaveBeenCalled();
  });

  test("with fontsOptional it becomes a font warning and the script runs", async () => {
    const d = deps();
    const result = await runScriptWithFonts("x", [{ family: "inter", style: "Regular" }], true, d);
    expect(result.ok).toBe(true);
    expect(result.fontWarnings).toEqual([message]);
    expect(d.load).not.toHaveBeenCalled();
    expect(d.run).toHaveBeenCalledTimes(1);
  });
});
