// The relay's own module (not upstream): CSS font-weight → the number the Figma half matches.

const KEYWORDS: Record<string, number> = { normal: 400, bold: 700 };

/** CSS Fonts 4's relative-weight table. */
function bolder(inherited: number): number {
  if (inherited < 350) return 400;
  if (inherited < 550) return 700;
  return 900;
}

function lighter(inherited: number): number {
  if (inherited < 100) return inherited;
  if (inherited < 550) return 100;
  if (inherited < 750) return 400;
  return 700;
}

/**
 * Parses a computed `font-weight`. Browsers already resolve it to a number ("600"); keywords are
 * handled for completeness, `bolder`/`lighter` relative to `inherited`. Returns undefined for
 * anything that isn't a weight from 1 to 1000.
 */
export function parseFontWeight(
  value: string | null | undefined,
  inherited = 400
): number | undefined {
  const text = (value ?? "").trim().toLowerCase();
  if (!text) return undefined;
  if (text in KEYWORDS) return KEYWORDS[text];
  if (text === "bolder") return bolder(inherited);
  if (text === "lighter") return lighter(inherited);
  const weight = Number(text);
  return Number.isFinite(weight) && weight >= 1 && weight <= 1000 ? weight : undefined;
}
