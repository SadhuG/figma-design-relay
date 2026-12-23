/**
 * Font catalogue, `list_fonts`, and the `fonts` preload for `run_script`. Figma's lookups come in
 * as parameters; code.ts holds the one catalogue.
 */
import { NotStartedError } from "./edit-queue";
import type { ScriptResult } from "./script-runner";
import { messageOf } from "./util";

/** Most families `list_fonts` returns in one call. */
export const MAX_FONT_FAMILIES = 500;

/** The fonts Figma can use, listed once and then served from memory until `refresh`. */
export class FontCatalogue {
  private byFamily: Promise<Map<string, string[]>> | null = null;

  constructor(private readonly list: () => Promise<Font[]>) {}

  private load(): Promise<Map<string, string[]>> {
    if (this.byFamily) return this.byFamily;
    const pending = this.list().then((fonts) => {
      const map = new Map<string, string[]>();
      for (const { family, style } of fonts.map((font) => font.fontName)) {
        const styles = map.get(family) ?? [];
        if (!styles.includes(style)) styles.push(style);
        map.set(family, styles);
      }
      return map;
    });
    // A failed listing must not stick: the next query tries again.
    pending.catch(() => {
      if (this.byFamily === pending) this.byFamily = null;
    });
    this.byFamily = pending;
    return pending;
  }

  /** The catalogue's own spelling: a suggestion should not miss "inter" for "Inter". */
  private async find(family: string): Promise<string | undefined> {
    const all = await this.load();
    if (all.has(family)) return family;
    return [...all.keys()].find((name) => name.toLowerCase() === family.toLowerCase());
  }

  async has(font: FontName): Promise<boolean> {
    return (await this.load()).get(font.family)?.includes(font.style) ?? false;
  }

  async styles(family: string): Promise<string[]> {
    const all = await this.load();
    return [...(all.get((await this.find(family)) ?? "") ?? [])];
  }

  /** The catalogue's spelling of a family that is only spelled in another case, else undefined. */
  async spelling(family: string): Promise<string | undefined> {
    const found = await this.find(family);
    return found === family ? undefined : found;
  }

  /** Every family sorted by name; `filter` keeps those containing it, ignoring case. */
  async families(filter = ""): Promise<Array<{ family: string; styles: string[] }>> {
    return [...(await this.load())]
      .filter(([family]) => family.toLowerCase().includes(filter.toLowerCase()))
      .map(([family, styles]) => ({ family, styles: [...styles] }))
      .sort((a, b) => a.family.localeCompare(b.family));
  }

  refresh(): void {
    this.byFamily = null;
  }
}

export const listFonts = async (
  catalogue: FontCatalogue,
  { family, refresh }: { family?: string; refresh?: boolean }
) => {
  if (refresh) catalogue.refresh();
  const all = await catalogue.families(family);
  return {
    families: all.slice(0, MAX_FONT_FAMILIES),
    total: all.length,
    truncated: all.length > MAX_FONT_FAMILIES,
  };
};

interface FontDeps {
  load: (font: FontName) => Promise<void>;
  catalogue: FontCatalogue;
}

/** Loads one font; if it can't, says why and what the family does have. */
const loadOne = async (
  { family, style }: FontName,
  { load, catalogue }: FontDeps
): Promise<string[]> => {
  const font = `${family} / ${style}`;
  const retry = "Next step: retry, or pass fontsOptional: true.";
  try {
    // Loading needs the exact spelling, and Figma's error for the wrong case is misleading.
    const spelling = await catalogue.spelling(family).catch(() => undefined);
    if (spelling) {
      return [
        `${font}: the family is spelled "${spelling}". Pass {"family":"${spelling}","style":"${style}"} in fonts (and use that spelling in the script).`,
      ];
    }
    await load({ family, style });
    return [];
  } catch (error) {
    const failed = `failed to load: ${messageOf(error)}`;
    try {
      const styles = await catalogue.styles(family);
      if (styles.includes(style)) return [`${font} is installed but ${failed}. ${retry}`];
      const has = `${family} has: ${styles.join(", ")}`;
      return [`${font} (${styles.length > 0 ? has : "family not installed"})`];
    } catch (reason) {
      const why = `the font list could not be read (${messageOf(reason)})`;
      return [`${font} ${failed}; ${why}. ${retry}`];
    }
  }
};

/** Loads `fonts`, then runs the script; a missing font stops it before any edit unless optional. */
export const runScriptWithFonts = async (
  code: string,
  fonts: readonly FontName[],
  optional: boolean,
  { run, ...deps }: FontDeps & { run: (code: string) => Promise<ScriptResult> }
): Promise<ScriptResult> => {
  const unique = new Map(fonts.map((font) => [JSON.stringify([font.family, font.style]), font]));
  const failures = (
    await Promise.all([...unique.values()].map((font) => loadOne(font, deps)))
  ).flat();
  if (failures.length === 0) return run(code);
  const list = failures.map((line) => `- ${line}`).join("\n");
  if (!optional) {
    throw new NotStartedError(
      `The script did not run: ${failures.length} font(s) failed to load.\n${list}\nNext step: use one of the listed styles, call list_fonts to see what is installed, or pass fontsOptional: true to run anyway.`
    );
  }
  try {
    return { ...(await run(code)), fontWarnings: failures };
  } catch (error) {
    // A failed script reaches the agent through its error alone, so the warnings go in it.
    (error as Error).message +=
      `\n${failures.length} font(s) did not load before the script ran (fontsOptional):\n${list}`;
    throw error;
  }
};
