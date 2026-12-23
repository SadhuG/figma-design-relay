// The panel's theme rules, shared by both threads and free of their globals. Figma puts
// `figma-light` or `figma-dark` on the panel's <html> (`themeColors: true` in code.ts) and
// index.css picks the colours from it; a dev build's Theme row can override it.

export type Theme = "light" | "dark";

/** `null` follows Figma's theme. */
export type ThemeOverride = Theme | null;

export const THEME_OVERRIDE_KEY = "theme-override";

/** Anything but light or dark means follow Figma. */
export const parseThemeOverride = (value: unknown): ThemeOverride =>
  value === "light" || value === "dark" ? value : null;

/** The override the main thread starts with; a stable build never reads the key. */
export async function loadThemeOverride(
  devBuild: boolean,
  read: (key: string) => Promise<unknown>
): Promise<ThemeOverride> {
  if (!devBuild) return null;
  try {
    return parseThemeOverride(await read(THEME_OVERRIDE_KEY));
  } catch {
    return null;
  }
}

/**
 * The main thread's saver for the panel's clicks: returns the new override at once and stores the
 * clicks one at a time, since overlapping clientStorage writes may finish in any order.
 */
export function createThemeOverrideSaver(
  devBuild: boolean,
  write: (key: string, value: unknown) => Promise<void>
): (value: unknown) => ThemeOverride {
  let queue: Promise<unknown> = Promise.resolve();
  return (value) => {
    if (!devBuild) return null;
    const override = parseThemeOverride(value);
    queue = queue.then(() => write(THEME_OVERRIDE_KEY, override)).catch(() => {});
    return override;
  };
}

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
