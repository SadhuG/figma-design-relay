// The panel's theme rules, shared by both threads and free of their globals. Figma puts
// `figma-light` or `figma-dark` on the panel's <html> (`themeColors: true` in code.ts) and
// index.css picks the colours from it; a dev build's Theme row can override it.

export type Theme = "light" | "dark";

/** `null` follows Figma's theme. */
export type ThemeOverride = Theme | null;

/** Anything but light or dark means follow Figma. */
export const parseThemeOverride = (value: unknown): ThemeOverride =>
  value === "light" || value === "dark" ? value : null;

/** Figma's theme from the <html> class list; light when Figma set none. */
export const figmaTheme = (className: string): Theme =>
  className.split(/\s+/).includes("figma-dark") ? "dark" : "light";

/** The override after a click on the switch; landing on Figma's own theme follows Figma again. */
export function nextOverride(figma: Theme, override: ThemeOverride): ThemeOverride {
  const next = (override ?? figma) === "dark" ? "light" : "dark";
  return next === figma ? null : next;
}

/** "Dark · Figma" while following, "Dark · override" while overriding. */
export const themeRowText = (figma: Theme, override: ThemeOverride): string =>
  `${(override ?? figma) === "dark" ? "Dark" : "Light"} · ${override ? "override" : "Figma"}`;
