import { describe, expect, test } from "bun:test";
import {
  COLOUR_ATTRIBUTE,
  RGB_FUNCTION,
  parseRgb,
  replaceSvgFill,
  svgColours,
} from "./svg-colours";

describe("svgColours rewrites rgb() fill and stroke attributes to hex", () => {
  test("rgb() fill and stroke become hex", () => {
    expect(
      svgColours(`<polygon fill="rgb(255, 0, 0)" stroke="rgb(0,128,255)" points="0,0 1,1"/>`)
    ).toBe(`<polygon fill="#ff0000" stroke="#0080ff" points="0,0 1,1"/>`);
  });

  test("rgba() alpha becomes fill-opacity / stroke-opacity", () => {
    expect(
      svgColours(`<path fill="rgba(0, 0, 255, 0.5)" stroke='rgba(255, 255, 255, 0)' d="M0 0"/>`)
    ).toBe(
      `<path fill="#0000ff" fill-opacity="0.5" stroke='#ffffff' stroke-opacity="0" d="M0 0"/>`
    );
  });

  test("an existing opacity attribute is multiplied, not duplicated", () => {
    expect(svgColours(`<rect fill-opacity="0.5" fill="rgba(0, 0, 0, 0.5)"/>`)).toBe(
      `<rect fill-opacity="0.25" fill="#000000"/>`
    );
  });

  test("modern space syntax, percentages and stop-color", () => {
    expect(svgColours(`<stop offset="0" stop-color="rgb(100% 0% 0% / 25%)"/>`)).toBe(
      `<stop offset="0" stop-color="#ff0000" stop-opacity="0.25"/>`
    );
  });

  test("currentColor becomes the element's computed colour", () => {
    expect(
      svgColours(`<svg fill="currentColor"><path stroke="currentcolor"/></svg>`, "rgb(34, 68, 102)")
    ).toBe(`<svg fill="#224466"><path stroke="#224466"/></svg>`);
    expect(svgColours(`<circle fill="currentColor"/>`, "rgba(0, 0, 0, 0.6)")).toBe(
      `<circle fill="#000000" fill-opacity="0.6"/>`
    );
  });

  test("currentColor stays when no computed colour is known", () => {
    const markup = `<circle fill="currentColor"/>`;
    expect(svgColours(markup)).toBe(markup);
    expect(svgColours(markup, "")).toBe(markup);
  });

  test("markup without rgb() or currentColor is unchanged", () => {
    const markup = `<svg viewBox="0 0 10 10" fill="none"><path fill="#fff" fill-rule="evenodd" d="M0 0h10"/><text>rgb(1, 2, 3)</text></svg>`;
    expect(svgColours(markup, "rgb(1, 2, 3)")).toBe(markup);
  });

  test("the regex templates compile to the intended patterns", () => {
    expect(RGB_FUNCTION.source).toBe(
      "^rgba?\\(\\s*(\\d*\\.?\\d+)(%?)(?:\\s*,\\s*|\\s+)(\\d*\\.?\\d+)(%?)(?:\\s*,\\s*|\\s+)(\\d*\\.?\\d+)(%?)\\s*(?:[,/]\\s*(\\d*\\.?\\d+)(%?)\\s*)?\\)$"
    );
    expect(COLOUR_ATTRIBUTE.source).toBe(
      "(\\s)(fill|stroke|stop-color|flood-color)(\\s*=\\s*)(?:\"([^\"]*)\"|'([^']*)')"
    );
    expect(parseRgb("rgb(1, 2, 3)")).toEqual({ hex: "#010203", alpha: 1 });
    expect(parseRgb("rgba(255,255,255,.5)")).toEqual({ hex: "#ffffff", alpha: 0.5 });
    expect(parseRgb("#fff")).toBeNull();
  });
});

describe("replaceSvgFill", () => {
  test("adds a fill to a root without one", () => {
    expect(replaceSvgFill(`<svg width="10"><path/></svg>`, "rgb(0, 0, 0)")).toBe(
      `<svg width="10" fill="rgb(0, 0, 0)"><path/></svg>`
    );
  });

  test("replaces a fill in the middle of the root tag", () => {
    expect(replaceSvgFill(`<svg fill="none" width="10"><path fill="red"/></svg>`, "blue")).toBe(
      `<svg fill="blue" width="10"><path fill="red"/></svg>`
    );
  });

  test("replaces a fill that is the root tag's last attribute", () => {
    expect(replaceSvgFill(`<svg width="10" fill="none"><path/></svg>`, "blue")).toBe(
      `<svg width="10" fill="blue"><path/></svg>`
    );
  });

  test("leaves fill-rule and data-fill alone, and handles a self-closing root", () => {
    expect(replaceSvgFill(`<svg fill-rule="evenodd" data-fill="x"/>`, "blue")).toBe(
      `<svg fill-rule="evenodd" data-fill="x" fill="blue"/>`
    );
  });
});
