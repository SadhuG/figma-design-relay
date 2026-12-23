import { expect, test } from "bun:test";
import {
  THEME_OVERRIDE_KEY,
  createThemeOverrideSaver,
  figmaTheme,
  loadThemeOverride,
  nextOverride,
  themeRowText,
} from "./theme";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("reads Figma's theme from a whole class name, light when there is none", () => {
  const classes = ["figma-dark", "foo figma-dark bar", "figma-light", "figma-darker", ""];
  expect(classes.map(figmaTheme)).toEqual(["dark", "dark", "light", "light", "light"]);
});

test("the switch flips the theme shown, following Figma again when that lands on its own", () => {
  expect(nextOverride("light", null)).toBe("dark");
  expect(nextOverride("light", "dark")).toBeNull();
  expect(nextOverride("dark", "dark")).toBe("light");
});

test("the Theme row names the theme and where it comes from", () => {
  expect(themeRowText("dark", null)).toBe("Dark · Figma");
  expect(themeRowText("dark", "light")).toBe("Light · override");
});

test("only a dev build reads the stored override, and anything odd follows Figma", async () => {
  const read = (value: unknown) => async (key: string) => (key === THEME_OVERRIDE_KEY ? value : 0);
  expect(await loadThemeOverride(true, read("dark"))).toBe("dark");
  expect(await loadThemeOverride(true, read("blue"))).toBeNull();
  expect(await loadThemeOverride(true, () => Promise.reject(new Error("no storage")))).toBeNull();
  expect(await loadThemeOverride(false, read("dark"))).toBeNull();
});

test("clicks are stored one at a time in order, past a failed write", async () => {
  const writes: Array<{ value: unknown; settle: (error?: Error) => void }> = [];
  const save = createThemeOverrideSaver(
    true,
    (_key, value) =>
      new Promise((resolve, reject) =>
        writes.push({ value, settle: (error) => (error ? reject(error) : resolve()) })
      )
  );
  expect([save("dark"), save("light"), save("odd")]).toEqual(["dark", "light", null]);
  for (const [count, value] of [
    [1, "dark"],
    [2, "light"],
    [3, null],
  ] as const) {
    await tick();
    expect(writes).toHaveLength(count);
    expect(writes[count - 1].value).toBe(value);
    writes[count - 1].settle(count === 1 ? new Error("no storage") : undefined);
  }
});

test("a stable build stores nothing", async () => {
  const save = createThemeOverrideSaver(false, () => {
    throw new Error("written");
  });
  expect(save("dark")).toBeNull();
});
