import { expect, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppIcon, Chevron, CHIP_GLYPHS, Glyph, ThemeMark } from "./icons";

const paints = (element: ReactElement) => {
  const markup = renderToStaticMarkup(element);
  const values = [...markup.matchAll(/(?:fill|stroke)="([^"]*)"/g)].map(([, value]) => value);
  return [...new Set(values)].filter((value) => value !== "none").sort();
};

// Colours come from the theme, never from the markup, so both themes draw the icons right.
test("every glyph paints only with the text colour", () => {
  const glyphs = [
    ...Object.values(CHIP_GLYPHS).flatMap((art) =>
      ([12, 14] as const).map((size) => createElement(Glyph, { art, size }))
    ),
    createElement(Chevron, { down: true }),
    createElement(Chevron, { down: false }),
    createElement(ThemeMark, { dark: true }),
    createElement(ThemeMark, { dark: false }),
  ];
  expect(glyphs).toHaveLength(16);
  for (const glyph of glyphs) expect(paints(glyph)).toEqual(["currentColor"]);
});

test("the sun is up while the relay answers, on an ink tile in a dev build", () => {
  const icon = (dev: boolean, live: boolean) =>
    paints(createElement(AppIcon, { dev, live, size: 20 }));
  expect(icon(false, true)).toEqual(["var(--line-horizon)", "var(--sun-rising)"]);
  expect(icon(false, false)).toEqual(["var(--line-horizon)", "var(--sun-set)"]);
  expect(icon(true, true)).toEqual(["var(--sun-on-ink)", "var(--surface-ink)"]);
  expect(icon(true, false)).toEqual(["var(--sun-on-ink)", "var(--sun-set)", "var(--surface-ink)"]);
});
