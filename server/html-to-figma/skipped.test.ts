import { describe, expect, test } from "bun:test";
import { countSkipped, markRelayRoot, pseudoSkipped } from "./skipped";

describe("countSkipped", () => {
  test("counts each feature the importer cannot draw", () => {
    expect(
      countSkipped({
        backgroundImage: "url(a.png), linear-gradient(red, blue)",
        transform: "matrix(0.7, 0.7, -0.7, 0.7, 0, 0)",
        clipPath: "circle(50%)",
        filter: "blur(2px)",
        backdropFilter: "blur(4px)",
        mixBlendMode: "multiply",
        textShadow: "rgb(0, 0, 0) 1px 1px 2px",
      })
    ).toEqual({
      gradient: 1,
      transform: 1,
      "clip-path": 1,
      filter: 1,
      "backdrop-filter": 1,
      "mix-blend-mode": 1,
      "text-shadow": 1,
    });
  });

  test("a mask counts under either name, and none does not", () => {
    expect(countSkipped({ maskImage: "url(icon.svg)" })).toEqual({ mask: 1 });
    expect(countSkipped({ webkitMaskImage: "url(icon.svg)" })).toEqual({ mask: 1 });
    expect(countSkipped({ maskImage: "none", webkitMaskImage: "none" })).toEqual({});
  });

  test("radial, conic and repeating gradients count as gradients", () => {
    for (const backgroundImage of [
      "radial-gradient(circle, red, blue)",
      "conic-gradient(red, blue)",
      "repeating-linear-gradient(red 0px, blue 10px)",
    ]) {
      expect(countSkipped({ backgroundImage })).toEqual({ gradient: 1 });
    }
  });

  test("none, normal, a plain image and missing values count nothing", () => {
    expect(
      countSkipped({
        backgroundImage: "url(a.png)",
        transform: "none",
        clipPath: "none",
        filter: "none",
        backdropFilter: "none",
        mixBlendMode: "normal",
        textShadow: "none",
      })
    ).toEqual({});
    expect(countSkipped({ backgroundImage: "none" })).toEqual({});
    expect(countSkipped({})).toEqual({});
  });

  test("identity transforms draw nothing different, so they are not skipped", () => {
    expect(countSkipped({ transform: "matrix(1, 0, 0, 1, 0, 0)" })).toEqual({});
    expect(
      countSkipped({ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" })
    ).toEqual({});
    expect(countSkipped({ transform: "matrix(1, 0, 0, 1, 10, 0)" })).toEqual({ transform: 1 });
    expect(
      countSkipped({ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 5, 1)" })
    ).toEqual({ transform: 1 });
  });

  test("accumulates per feature across calls", () => {
    const counts = {};
    countSkipped({ transform: "rotate(45deg)" }, counts);
    countSkipped({ transform: "scale(2)", filter: "blur(1px)" }, counts);
    countSkipped({ transform: "none" }, counts);
    expect(counts).toEqual({ transform: 2, filter: 1 });
  });
});

describe("pseudoSkipped", () => {
  test("no pseudo-element (content none or normal) is never skipped", () => {
    expect(pseudoSkipped({ content: "none" }, false)).toBe(false);
    expect(pseudoSkipped({ content: "normal" }, false)).toBe(false);
    expect(pseudoSkipped({}, false)).toBe(false);
  });

  test("text content is skipped even when its box was imported", () => {
    expect(pseudoSkipped({ content: '"New"' }, true)).toBe(true);
    expect(pseudoSkipped({ content: "counter(item)" }, true)).toBe(true);
    expect(pseudoSkipped({ content: "attr(data-label)" }, false)).toBe(true);
  });

  test("an empty-content box that was imported is not skipped", () => {
    expect(pseudoSkipped({ content: '""' }, true)).toBe(false);
    expect(pseudoSkipped({ content: "''" }, true)).toBe(false);
  });

  test("a visible pseudo-element that produced no box is skipped", () => {
    expect(pseudoSkipped({ content: '""', width: "12px", height: "12px" }, false)).toBe(true);
    expect(pseudoSkipped({ content: "url(icon.png)" }, false)).toBe(true);
  });

  test("hidden or zero-size empty pseudo-elements draw nothing, so nothing is skipped", () => {
    expect(pseudoSkipped({ content: '"x"', display: "none" }, false)).toBe(false);
    expect(pseudoSkipped({ content: '"x"', visibility: "hidden" }, false)).toBe(false);
    expect(pseudoSkipped({ content: '"x"', opacity: "0" }, false)).toBe(false);
    // the clearfix pattern: content "" with a zero-height box
    expect(pseudoSkipped({ content: '""', width: "300px", height: "0px" }, false)).toBe(false);
  });
});

describe("markRelayRoot", () => {
  test("adds relaySerializer and only the non-zero skipped counts", () => {
    const root: Record<string, unknown> = { type: "FRAME" };
    markRelayRoot(root, { gradient: 2, transform: 0 });
    expect(root).toEqual({ type: "FRAME", relaySerializer: 1, relaySkipped: { gradient: 2 } });
  });

  test("an empty object when nothing was skipped", () => {
    const root: Record<string, unknown> = { type: "FRAME" };
    markRelayRoot(root, {});
    expect(root.relaySkipped).toEqual({});
    expect(root.relaySerializer).toBe(1);
  });
});
