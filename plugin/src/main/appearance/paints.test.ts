import { describe, expect, test } from "bun:test";
import {
  buildGradientPaint,
  gradientTransformFromAngle,
  isGradientPaintType,
  solidPaint,
} from "./paints";

test("solidPaint parses hex and defaults opacity to 1", () => {
  expect(solidPaint("#ff0000")).toEqual({ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 1 });
  expect(solidPaint("000", 0.4)).toEqual({
    type: "SOLID",
    color: { r: 0, g: 0, b: 0 },
    opacity: 0.4,
  });
});

describe("buildGradientPaint", () => {
  const stops = [
    { position: 0, hex: "#000000" },
    { position: 1, hex: "#ffffff", opacity: 0.5 },
  ];

  test("defaults to the identity transform, opaque stops and full opacity", () => {
    expect(buildGradientPaint("GRADIENT_LINEAR", stops, undefined, undefined)).toEqual({
      type: "GRADIENT_LINEAR",
      gradientStops: [
        { position: 0, color: { r: 0, g: 0, b: 0, a: 1 } },
        { position: 1, color: { r: 1, g: 1, b: 1, a: 0.5 } },
      ],
      gradientTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      opacity: 1,
    });
  });

  test("keeps a provided transform and opacity", () => {
    const transform: Transform = [
      [0, 1, 0],
      [-1, 0, 1],
    ];
    const paint = buildGradientPaint("GRADIENT_RADIAL", stops, transform, 0.3);
    expect(paint.gradientTransform).toEqual(transform);
    expect(paint.opacity).toBe(0.3);
  });
});

test("isGradientPaintType accepts only Figma's gradient paint types", () => {
  expect(isGradientPaintType("GRADIENT_DIAMOND")).toBe(true);
  expect(isGradientPaintType("GRADIENT_CONIC")).toBe(false);
});

describe("gradientTransformFromAngle", () => {
  const project = (transform: Transform, x: number, y: number) =>
    transform[0][0] * x + transform[0][1] * y + transform[0][2];

  test("90 degrees is Figma's default left-to-right gradient", () => {
    const transform = gradientTransformFromAngle(90);
    expect(transform.flat().map((value) => Number(value.toFixed(6)) + 0)).toEqual([
      1, 0, 0, 0, 1, 0,
    ]);
  });

  test("135 degrees runs from the top-left corner to the bottom-right corner", () => {
    const transform = gradientTransformFromAngle(135);
    expect(project(transform, 0, 0)).toBeCloseTo(0);
    expect(project(transform, 1, 1)).toBeCloseTo(1);
    expect(project(transform, 1, 0)).toBeCloseTo(0.5);
  });

  test("180 degrees runs top to bottom", () => {
    const transform = gradientTransformFromAngle(180);
    expect(project(transform, 0.3, 0)).toBeCloseTo(0);
    expect(project(transform, 0.7, 1)).toBeCloseTo(1);
  });
});
