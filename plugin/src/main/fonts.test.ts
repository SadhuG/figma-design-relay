import { describe, expect, mock, test } from "bun:test";
import { NotStartedError } from "./edit-queue";
import { FontCatalogue, listFonts, runScriptWithFonts } from "./fonts";
import { CancelledError } from "./script-guard";

const INTER_BOLD = { family: "Inter", style: "Bold" };
const INTER_BLACK = { family: "Inter", style: "Black" };

const fontList = (families = "Inter/Regular Inter/Bold Inter/Bold Roboto/Regular Abel/Regular") =>
  families.split(" ").map((name) => {
    const [family, style] = name.split("/");
    return { fontName: { family, style } } as Font;
  });

const catalogue = () => new FontCatalogue(async () => fontList());

describe("FontCatalogue", () => {
  test("lists once until refresh, sharing one listing between concurrent calls", async () => {
    const list = mock(async () => fontList());
    const fonts = new FontCatalogue(list);
    const queries = [fonts.families(), fonts.styles("Inter"), fonts.has(INTER_BOLD)] as const;
    expect((await queries[0]).map((f) => f.family)).toEqual(["Abel", "Inter", "Roboto"]);
    expect(await queries[1]).toEqual(["Regular", "Bold"]);
    expect(await queries[2]).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
    await listFonts(fonts, { refresh: true });
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("retries a failed listing on the next call", async () => {
    const list = mock(async () => {
      if (list.mock.calls.length === 1) throw new Error("offline");
      return fontList();
    });
    const fonts = new FontCatalogue(list);
    await expect(fonts.families()).rejects.toThrow("offline");
    expect(await fonts.styles("Inter")).toEqual(["Regular", "Bold"]);
  });

  test("finds a family in any case, but has a font only as spelled", async () => {
    expect(await catalogue().styles("inter")).toEqual(["Regular", "Bold"]);
    expect(await catalogue().styles("Nope")).toEqual([]);
    expect(await catalogue().has(INTER_BLACK)).toBe(false);
    expect(await catalogue().has({ family: "inter", style: "Bold" })).toBe(false);
  });
});

test("listFonts filters by part of the name, and caps the reply at 500 families", async () => {
  expect(await listFonts(catalogue(), { family: "INT" })).toEqual({
    families: [{ family: "Inter", styles: ["Regular", "Bold"] }],
    total: 1,
    truncated: false,
  });
  const names = Array.from({ length: 600 }, (_, i) => `F${i}/Regular`).join(" ");
  const many = await listFonts(new FontCatalogue(async () => fontList(names)), {});
  expect([many.families.length, many.total, many.truncated]).toEqual([500, 600, true]);
});

describe("runScriptWithFonts", () => {
  /** Runs with these fonts; `load` fails for each unless told otherwise. */
  const run = async (
    fonts: FontName[],
    {
      optional = false,
      load = async () => fail("nope"),
      list = async () => fontList(),
      script = async () => ({ ok: true as const, value: 1 }),
    }: {
      optional?: boolean;
      load?: (font: FontName) => Promise<void>;
      list?: () => Promise<Font[]>;
      script?: () => Promise<{ ok: true; value: number }>;
    } = {}
  ) => {
    const deps = { load: mock(load), catalogue: new FontCatalogue(list), run: mock(script) };
    const result = await runScriptWithFonts("x", fonts, optional, deps).catch((e: Error) => e);
    return { result, error: result instanceof Error ? result.message : "", ...deps };
  };
  const fail = (message: string): never => {
    throw new Error(message);
  };

  test("loads each font once, in parallel, and then just runs the script", async () => {
    let [inFlight, peak] = [0, 0];
    const load = async () => {
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      inFlight--;
    };
    const fonts = [INTER_BOLD, { ...INTER_BOLD }, { family: "Inter", style: "Regular" }];
    const ran = await run(fonts, { load });
    expect(ran.result).toEqual({ ok: true, value: 1 });
    expect(ran.load).toHaveBeenCalledTimes(2);
    expect(peak).toBe(2);
    expect((await run([])).result).toEqual({ ok: true, value: 1 });
  });

  test("a font that fails stops the script and says what to use instead", async () => {
    const {
      result,
      error,
      run: script,
    } = await run([
      INTER_BLACK,
      INTER_BOLD,
      { family: "Ghost", style: "Regular" },
      { family: "inter", style: "Bold" },
    ]);
    expect(script).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(NotStartedError);
    expect(error.split("\n")).toEqual([
      "The script did not run: 4 font(s) failed to load.",
      "- Inter / Black (Inter has: Regular, Bold)",
      "- Inter / Bold is installed but failed to load: nope. Next step: retry, or pass fontsOptional: true.",
      "- Ghost / Regular (family not installed)",
      '- inter / Bold: the family is spelled "Inter". Pass {"family":"Inter","style":"Bold"} in fonts (and use that spelling in the script).',
      "Next step: use one of the listed styles, call list_fonts to see what is installed, or pass fontsOptional: true to run anyway.",
    ]);
    const offline = await run([INTER_BOLD], { list: async () => fail("offline") });
    expect(offline.error).toContain(
      "Inter / Bold failed to load: nope; the font list could not be read (offline). Next step: retry"
    );
    // Figma's own error for the wrong case is misleading, so it is never asked.
    expect((await run([{ family: "inter", style: "Bold" }])).load).not.toHaveBeenCalled();
  });

  test("with fontsOptional the script runs, and its result or error lists the fonts", async () => {
    const { result } = await run([INTER_BLACK], { optional: true });
    const warning = "Inter / Black (Inter has: Regular, Bold)";
    expect(result).toEqual({ ok: true, value: 1, fontWarnings: [warning] });
    // A failed script is reported through its error alone, of the kind it threw.
    for (const Kind of [Error, NotStartedError, CancelledError]) {
      const script = async () => {
        throw new Kind("TypeError: x is not a function");
      };
      const failed = await run([INTER_BLACK], { optional: true, script });
      expect(failed.result).toBeInstanceOf(Kind);
      expect(failed.error).toBe(
        `TypeError: x is not a function\n1 font(s) did not load before the script ran (fontsOptional):\n- ${warning}`
      );
    }
  });
});
