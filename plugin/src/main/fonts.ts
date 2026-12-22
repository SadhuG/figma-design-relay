/**
 * Font catalogue, `list_fonts`, and the `fonts` preload for `run_script`. Takes Figma's lookups as
 * parameters so Bun can test it; code.ts holds the one module-level catalogue.
 */

import type { ScriptOutcome } from "./script-runner";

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
    if (!this.byFamily) {
      const pending = this.list().then((fonts) => {
        const map = new Map<string, string[]>();
        for (const { fontName } of fonts) {
          const styles = map.get(fontName.family) ?? [];
          if (!styles.includes(fontName.style)) styles.push(fontName.style);
          map.set(fontName.family, styles);
        }
        return map;
      });
      // A failed listing must not stick: the next query tries again.
      pending.catch(() => {
        if (this.byFamily === pending) this.byFamily = null;
      });
      this.byFamily = pending;
    }
    return this.byFamily;
  }

  async has(font: FontName): Promise<boolean> {
    return (await this.load()).get(font.family)?.includes(font.style) ?? false;
  }

  async styles(family: string): Promise<string[]> {
    const all = await this.load();
    const exact = all.get(family);
    if (exact) return [...exact];
    // A suggestion should not miss "inter" for "Inter".
    const wanted = family.toLowerCase();
    for (const [name, styles] of all) if (name.toLowerCase() === wanted) return [...styles];
    return [];
  }

  /** The catalogue's spelling of a family that is only spelled in another case, else undefined. */
  async spelling(family: string): Promise<string | undefined> {
    const all = await this.load();
    if (all.has(family)) return undefined;
    const wanted = family.toLowerCase();
    for (const name of all.keys()) if (name.toLowerCase() === wanted) return name;
    return undefined;
  }

  /** Every family sorted by name; `filter` keeps those containing it, ignoring case. */
  async families(filter?: string): Promise<FamilyStyles[]> {
    const needle = filter?.toLowerCase();
    return [...(await this.load())]
      .filter(([family]) => !needle || family.toLowerCase().includes(needle))
      .map(([family, styles]) => ({ family, styles: [...styles] }))
      .sort((a, b) => a.family.localeCompare(b.family));
  }

  refresh(): void {
    this.byFamily = null;
  }
}

export interface ListFontsResult {
  families: FamilyStyles[];
  total: number;
  truncated: boolean;
}

export const listFonts = async (
  catalogue: FontCatalogue,
  opts: { family?: string; refresh?: boolean }
): Promise<ListFontsResult> => {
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

/** Loads every font in parallel and returns the ones that failed, with their family's styles. */
export const preloadFonts = async (
  fonts: FontName[],
  deps: { load: (f: FontName) => Promise<void>; catalogue: FontCatalogue }
): Promise<FontFailure[]> => {
  const results = await Promise.all(
    fonts
      .filter(
        (font, index) =>
          fonts.findIndex((other) => other.family === font.family && other.style === font.style) ===
          index
      )
      .map(async (font): Promise<FontFailure | null> => {
        try {
          // Loading needs the exact spelling, and Figma's error for the wrong case is misleading.
          const spelledAs = await deps.catalogue.spelling(font.family).catch(() => undefined);
          if (spelledAs) return { font, error: "", available: [], spelledAs };
          await deps.load(font);
          return null;
        } catch (err) {
          let available: string[];
          try {
            available = await deps.catalogue.styles(font.family);
          } catch (catalogueError) {
            return {
              font,
              error: err instanceof Error ? err.message : String(err),
              available: [],
              catalogueError:
                catalogueError instanceof Error ? catalogueError.message : String(catalogueError),
            };
          }
          return { font, error: err instanceof Error ? err.message : String(err), available };
        }
      })
  );
  return results.filter((r): r is FontFailure => r !== null);
};

const describeFailure = (f: FontFailure): string =>
  f.spelledAs !== undefined
    ? `${f.font.family} / ${f.font.style}: the family is spelled "${f.spelledAs}". Pass {"family":"${f.spelledAs}","style":"${f.font.style}"} in fonts (and use that spelling in the script).`
    : f.catalogueError !== undefined
      ? `${f.font.family} / ${f.font.style} failed to load: ${f.error}; the font list could not be read (${f.catalogueError}). Next step: retry, or pass fontsOptional: true.`
      : f.available.includes(f.font.style)
        ? `${f.font.family} / ${f.font.style} is installed but failed to load: ${f.error}. Next step: retry, or pass fontsOptional: true.`
        : f.available.length > 0
          ? `${f.font.family} / ${f.font.style} (${f.font.family} has: ${f.available.join(", ")})`
          : `${f.font.family} / ${f.font.style} (family not installed)`;

export type FontScriptOutcome = ScriptOutcome & { fontWarnings?: string[] };

/** Loads `fonts`, then runs the script; a missing font stops it before any edit unless optional. */
export const runScriptWithFonts = async (
  code: string,
  fonts: FontName[] | undefined,
  optional: boolean,
  deps: {
    load: (f: FontName) => Promise<void>;
    catalogue: FontCatalogue;
    run: (code: string) => Promise<ScriptOutcome>;
  }
): Promise<FontScriptOutcome> => {
  if (!fonts || fonts.length === 0) return deps.run(code);
  const failures = await preloadFonts(fonts, deps);
  if (failures.length === 0) return deps.run(code);
  const lines = failures.map(describeFailure);
  if (!optional) {
    return {
      ok: false,
      // Refused before the body ran: nothing was changed.
      notStarted: true,
      error:
        `The script did not run: ${failures.length} font(s) failed to load.\n` +
        lines.map((l) => `- ${l}`).join("\n") +
        `\nNext step: use one of the listed styles, call list_fonts to see what is installed, or pass fontsOptional: true to run anyway.`,
    };
  }
  const outcome = await deps.run(code);
  if (!outcome.ok) {
    // A failed script reaches the agent through its error alone, so the warnings go in it.
    return {
      // Its notStarted or cancelled mark stays: the relay reads the outcome by it.
      ...outcome,
      error:
        `${outcome.error}\n${failures.length} font(s) did not load before the script ran (fontsOptional):\n` +
        lines.map((l) => `- ${l}`).join("\n"),
    };
  }
  return { ...outcome, fontWarnings: lines };
};
