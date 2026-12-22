/**
 * Font catalogue, `list_fonts`, and the `fonts` preload for `run_script`. Figma's lookups come in
 * as parameters; code.ts holds the one catalogue.
 */
import type { ScriptOutcome } from "./script-runner";
import { messageOf } from "./util";

/** Most families `list_fonts` returns in one call. */
export const MAX_FONT_FAMILIES = 500;

export interface FamilyStyles {
  family: string;
  styles: string[];
}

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
  async families(filter = ""): Promise<FamilyStyles[]> {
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
  opts: { family?: string; refresh?: boolean }
): Promise<{ families: FamilyStyles[]; total: number; truncated: boolean }> => {
  if (opts.refresh) catalogue.refresh();
  const all = await catalogue.families(opts.family);
  return {
    families: all.slice(0, MAX_FONT_FAMILIES),
    total: all.length,
    truncated: all.length > MAX_FONT_FAMILIES,
  };
};

export interface FontFailure {
  font: FontName;
  error: string;
  available: string[];
  catalogueError?: string;
  /** Set when the family exists but is spelled in another case; the font was not loaded. */
  spelledAs?: string;
}

interface FontDeps {
  load: (font: FontName) => Promise<void>;
  catalogue: FontCatalogue;
}

const loadOne = async (font: FontName, { load, catalogue }: FontDeps): Promise<FontFailure[]> => {
  try {
    // Loading needs the exact spelling, and Figma's error for the wrong case is misleading.
    const spelledAs = await catalogue.spelling(font.family).catch(() => undefined);
    if (spelledAs) return [{ font, error: "", available: [], spelledAs }];
    await load(font);
    return [];
  } catch (error) {
    const failure = { font, error: messageOf(error) };
    return catalogue.styles(font.family).then(
      (available) => [{ ...failure, available }],
      (reason) => [{ ...failure, available: [], catalogueError: messageOf(reason) }]
    );
  }
};

/** Loads every font in parallel and returns the ones that failed, with their family's styles. */
export const preloadFonts = async (fonts: FontName[], deps: FontDeps): Promise<FontFailure[]> => {
  const unique = new Map(fonts.map((font) => [JSON.stringify([font.family, font.style]), font]));
  return (await Promise.all([...unique.values()].map((font) => loadOne(font, deps)))).flat();
};

const describeFailure = (failure: FontFailure): string => {
  const { spelledAs, error, available, catalogueError } = failure;
  const { family, style } = failure.font;
  const font = `${family} / ${style}`;
  const retry = "Next step: retry, or pass fontsOptional: true.";
  if (spelledAs !== undefined) {
    return `${font}: the family is spelled "${spelledAs}". Pass {"family":"${spelledAs}","style":"${style}"} in fonts (and use that spelling in the script).`;
  }
  if (catalogueError !== undefined) {
    return `${font} failed to load: ${error}; the font list could not be read (${catalogueError}). ${retry}`;
  }
  if (available.includes(style)) {
    return `${font} is installed but failed to load: ${error}. ${retry}`;
  }
  return available.length > 0
    ? `${font} (${family} has: ${available.join(", ")})`
    : `${font} (family not installed)`;
};

export type FontScriptOutcome = ScriptOutcome & { fontWarnings?: string[] };

/** Loads `fonts`, then runs the script; a missing font stops it before any edit unless optional. */
export const runScriptWithFonts = async (
  code: string,
  fonts: FontName[] | undefined,
  optional: boolean,
  deps: FontDeps & { run: (code: string) => Promise<ScriptOutcome> }
): Promise<FontScriptOutcome> => {
  const failures = (await preloadFonts(fonts ?? [], deps)).map(describeFailure);
  if (failures.length === 0) return deps.run(code);
  const list = failures.map((line) => `- ${line}`).join("\n");
  if (!optional) {
    return {
      ok: false,
      notStarted: true,
      error: `The script did not run: ${failures.length} font(s) failed to load.\n${list}\nNext step: use one of the listed styles, call list_fonts to see what is installed, or pass fontsOptional: true to run anyway.`,
    };
  }
  const outcome = await deps.run(code);
  if (outcome.ok) return { ...outcome, fontWarnings: failures };
  // A failed script reaches the agent through its error alone, so the warnings go in it.
  const error = `${outcome.error}\n${failures.length} font(s) did not load before the script ran (fontsOptional):\n${list}`;
  return { ...outcome, error };
};
