import { expect, test } from "bun:test";
import { figmaTheme, nextOverride, parseThemeOverride, themeRowText } from "./theme";

test("reads Figma's theme from a whole class name, light when there is none", () => {
  const classes = ["figma-dark", "foo figma-dark bar", "figma-light", "figma-darker", ""];
  expect(classes.map(figmaTheme)).toEqual(["dark", "dark", "light", "light", "light"]);
});

test("the switch flips the theme shown, following Figma again when that lands on its own", () => {
  expect([nextOverride("light", null), nextOverride("light", "dark")]).toEqual(["dark", null]);
  expect(nextOverride("dark", "dark")).toBe("light");
  const parsed = ["dark", "light", "blue", false].map(parseThemeOverride);
  expect(parsed).toEqual(["dark", "light", null, null]);
  expect(themeRowText("dark", null)).toBe("Dark · Figma");
  expect(themeRowText("dark", "light")).toBe("Light · override");
});
