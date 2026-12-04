import { checkDeadline, raceDeadline, type RetryTally } from "./images";

let fontCache: { [key: string]: FontName | undefined } = {};

const normalizeName = (str: string) => str.toLowerCase().replace(/[^a-z]/gi, "");

export const defaultFont = { family: "Roboto", style: "Regular" };

let cachedAvailableFonts: Font[] | null = null;

/** Forgets the cached font list and matches; for tests, which swap the `figma` global. */
export const clearFontCaches = (): void => {
  fontCache = {};
  cachedAvailableFonts = null;
};

// Both Figma font calls are raced against an HTML import's deadline (`tally`): a list or a load
// that answers late is dropped, never cached or used. Local edit to vendored code.
const getAvailableFonts = async (tally?: RetryTally) => {
  if (!cachedAvailableFonts) {
    cachedAvailableFonts = await raceDeadline(figma.listAvailableFontsAsync(), tally);
  }
  return cachedAvailableFonts;
};

const loadFont = async (font: FontName, tally?: RetryTally): Promise<void> => {
  checkDeadline(tally);
  await raceDeadline(figma.loadFontAsync(font), tally);
};

/**
 * Figma addresses weights by style name, and which names a family ships varies,
 * so each CSS numeric weight maps to an ordered list of candidates ending at
 * Regular. Without a weight the result is Regular, matching a serialization
 * that carries no `fontWeight`.
 */
const styleCandidates = (fontWeight?: number): string[] => {
  if (typeof fontWeight !== "number" || fontWeight < 500) return ["Regular"];
  if (fontWeight >= 900) return ["Black", "ExtraBold", "Bold", "Regular"];
  if (fontWeight >= 800) return ["ExtraBold", "Bold", "Regular"];
  if (fontWeight >= 700) return ["Bold", "SemiBold", "Regular"];
  if (fontWeight >= 600) return ["SemiBold", "Bold", "Medium", "Regular"];
  return ["Medium", "SemiBold", "Regular"];
};

// TODO: keep list of fonts not found
export async function getMatchingFont(
  fontStr: string,
  fontWeight?: number,
  tally?: RetryTally
): Promise<FontName> {
  const cacheKey = `${fontStr}|${fontWeight ?? ""}`;
  const cached = fontCache[cacheKey];
  if (cached) {
    return cached;
  }

  checkDeadline(tally);
  const availableFonts = await getAvailableFonts(tally);
  const candidates = styleCandidates(fontWeight);

  for (const family of fontStr.split(/\s*,\s*/)) {
    const normalized = normalizeName(family);
    const familyFonts = availableFonts.filter(
      (font: Font) => normalizeName(font.fontName.family) === normalized
    );
    if (!familyFonts.length) {
      continue;
    }

    for (const style of candidates) {
      const match = familyFonts.find((font: Font) => font.fontName.style === style);
      if (!match) {
        continue;
      }
      await loadFont(match.fontName, tally);
      fontCache[cacheKey] = match.fontName;
      return match.fontName;
    }
  }

  await loadFont(defaultFont, tally);
  fontCache[cacheKey] = defaultFont;
  return defaultFont;
}
