import { describe, expect, test } from "bun:test";
import {
  getRgb,
  parseFontWeight,
  pseudoContentText,
  px,
  radius,
  replaceSvgFill,
  shadowsOf,
  svgColours,
} from "./css";
import { countSkipped, countTextSkipped, pseudoSkipped, type Style } from "./skipped";

test("getRgb reads rgb() and rgba(), and nothing transparent", () => {
  expect(getRgb("rgb(255, 0, 51)")).toEqual({ r: 1, g: 0, b: 0.2, a: 1 });
  expect(getRgb("2px solid rgba(0, 255, 0, 0.5)")).toEqual({ r: 0, g: 1, b: 0, a: 0.5 });
  expect([getRgb("rgba(1, 2, 3, 0)"), getRgb("red"), getRgb("")]).toEqual([null, null, null]);
});

test("lengths, radii and weights", () => {
  expect([px("12.5px"), px("-1px"), px("50%"), px("auto")]).toEqual([12.5, -1, 0, 0]);
  expect([radius("8px 4px", 40), radius("50%", 40), radius("0px", 40)]).toEqual([8, 20, 0]);
  expect(["600", "450", "bold", "normal"].map(parseFontWeight)).toEqual([600, 450, 700, 400]);
  expect(["", "heavy", "0", "1200", undefined].filter(parseFontWeight)).toEqual([]);
});

test("shadowsOf reads each shadow, its colour first or last", () => {
  const shadow = { type: "DROP_SHADOW", blendMode: "NORMAL", visible: true };
  const black = { r: 0, g: 0, b: 0, a: 0.5 };
  const [first, second] = shadowsOf(
    "rgba(0, 0, 0, 0.5) 1px 2px 3px 4px inset, 0px 5px 6px rgb(255, 0, 0)"
  );
  expect(first).toEqual({ ...shadow, color: black, radius: 3, spread: 4, offset: { x: 1, y: 2 } });
  expect(second).toMatchObject({ color: { r: 1 }, radius: 6, offset: { x: 0, y: 5 } });
  expect(shadowsOf("0px 1px 2px 0px")[0]).toMatchObject({ color: { r: 0, a: 1 }, radius: 2 });
});

test.each([
  ['"NEW"', "NEW"],
  ["'NEW'", "NEW"],
  ['"a" "b"', "ab"],
  ['counter(item) ". "', ". "],
  ['counters(a, ".") "!"', "!"],
  ['url("icon.png") "x" / "alt text"', "x"],
  [String.raw`"say \"hi\""`, 'say "hi"'],
  [String.raw`"back\\slash"`, String.raw`back\slash`],
  [String.raw`"\2014 dash\201C"`, "—dash“"],
  [String.raw`"line\A next"`, "line\nnext"],
  [String.raw`"\0 \d800 "`, "\ufffd\ufffd"],
  ["none", ""],
  ['""', ""],
  [undefined, ""],
  ['"open', "open"],
])("pseudoContentText of %p", (content, text) => {
  expect(pseudoContentText(content)).toBe(text);
});

describe("SVG colours", () => {
  test.each([
    ['fill="rgb(255, 0, 0)" stroke="rgb(0,128,255)"', 'fill="#ff0000" stroke="#0080ff"'],
    [
      `fill="rgba(0, 0, 255, 0.5)" stroke='rgba(255, 255, 255, 0)'`,
      `fill="#0000ff" fill-opacity="0.5" stroke='#ffffff' stroke-opacity="0"`,
    ],
    // An existing opacity is multiplied, not duplicated.
    ['fill-opacity="0.5" fill="rgba(0, 0, 0, 0.5)"', 'fill-opacity="0.25" fill="#000000"'],
    ['stop-color="rgb(100% 50% 0% / 25%)"', 'stop-color="#ff7f00" stop-opacity="0.25"'],
    ['flood-color="RGBA(1,2,3,.5)"', 'flood-color="#010203" flood-opacity="0.5"'],
    ['fill="currentColor"', 'fill="#224466" fill-opacity="0.6"'],
    ['fill="#fff" fill-rule="evenodd" data-c="rgb(1, 2, 3)"', null],
  ])("rewrites %s", (attributes, expected) => {
    const markup = (each: string) => `<path ${each} d="M0 0"/><text>rgb(1, 2, 3)</text>`;
    expect(svgColours(markup(attributes), "rgba(34, 68, 102, 0.6)")).toBe(
      markup(expected ?? attributes)
    );
  });

  test("currentColor stays when no computed colour is known", () => {
    expect(svgColours('<circle fill="currentColor"/>')).toBe('<circle fill="currentColor"/>');
  });

  test.each([
    [
      '<svg width="10"><path fill="red"/></svg>',
      '<svg width="10" fill="blue"><path fill="red"/></svg>',
    ],
    ['<svg fill="none" width="10"></svg>', '<svg fill="blue" width="10"></svg>'],
    ["<svg width='1' fill='none'></svg>", `<svg width='1' fill="blue"></svg>`],
    [
      '<svg fill-rule="evenodd" data-fill="x"/>',
      '<svg fill-rule="evenodd" data-fill="x" fill="blue"/>',
    ],
  ])("replaceSvgFill sets the root's fill of %s", (svg, expected) => {
    expect(replaceSvgFill(svg, "blue")).toBe(expected);
    expect(replaceSvgFill(svg, "")).toBe(svg);
  });
});

test.each<[Style, string[]]>([
  [{ backgroundImage: "url(a.png), repeating-linear-gradient(red, blue)" }, ["gradient"]],
  [{ backgroundImage: "url(a.png)" }, []],
  [{ transform: "matrix(1, 0, 0, 1, 10, 0)" }, ["transform"]],
  [{ transform: "matrix(1, 0, 0, 1, 0, 0)" }, []],
  [{ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 5, 1)" }, ["transform"]],
  [{ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" }, []],
  [{ clipPath: "circle(50%)", filter: "blur(2px)" }, ["clip-path", "filter"]],
  [
    { backdropFilter: "blur(4px)", mixBlendMode: "multiply" },
    ["backdrop-filter", "mix-blend-mode"],
  ],
  [{ maskImage: "url(icon.svg)" }, ["mask"]],
  [{ webkitMaskImage: "url(icon.svg)" }, ["mask"]],
  [{ maskImage: "none", webkitMaskImage: "none", mixBlendMode: "normal", clipPath: "none" }, []],
  // Inherited, so it is counted on text layers instead.
  [{ textShadow: "red 1px 1px" }, []],
])("countSkipped of %p", (style, features) => {
  const counts = { filter: 1 };
  countSkipped(style, counts);
  const expected: Record<string, number> = { filter: 1 };
  for (const feature of features) expected[feature] = (expected[feature] ?? 0) + 1;
  expect(counts).toEqual(expected as any);
});

test("text-shadow is counted for a text layer", () => {
  const counts = {};
  countTextSkipped({ textShadow: "none" }, counts);
  countTextSkipped({ textShadow: "red 1px 1px", filter: "blur(1px)" }, counts);
  expect(counts).toEqual({ "text-shadow": 1 });
});

test.each<[Style, boolean, boolean]>([
  [{ content: "none" }, false, false],
  [{ content: "normal" }, false, false],
  [{}, false, false],
  // Text is skipped even when its box was imported.
  [{ content: '"New"' }, true, true],
  [{ content: "counter(item)" }, true, true],
  [{ content: "url(icon.png)" }, false, true],
  [{ content: '""' }, true, false],
  [{ content: "''", width: "12px", height: "12px" }, false, true],
  // The clearfix pattern draws nothing.
  [{ content: '""', width: "300px", height: "0px" }, false, false],
  [{ content: '"x"', display: "none" }, false, false],
  [{ content: '"x"', visibility: "hidden" }, false, false],
  [{ content: '"x"', opacity: "0" }, false, false],
])("pseudoSkipped of %p, box imported: %p", (style, producedBox, skipped) => {
  expect(pseudoSkipped(style, producedBox)).toBe(skipped);
});
