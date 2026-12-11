import { describe, expect, test } from "bun:test";
import { ERROR_HINTS, withHint } from "./error-hints";

const HINT_MARK = "\n\nNext step: ";

function hinted(message: string): string {
  const out = withHint(message);
  expect(out.startsWith(message + HINT_MARK)).toBe(true);
  return out.slice(message.length + HINT_MARK.length);
}

describe("withHint", () => {
  test("not extensible: points at node.type and says text has no padding", () => {
    const hint = hinted("object is not extensible");
    expect(hint).toContain("node.type");
    expect(hint).toContain("text has no padding");
  });

  test("modes limit: echoes the number of modes", () => {
    const hint = hinted("Limited to 3 modes only");
    expect(hint).toContain("3 modes per collection");
  });

  test("dynamic-page: names the Async version", () => {
    const hint = hinted(
      "Cannot call with documentAccess: dynamic-page. Use figma.getNodeByIdAsync instead."
    );
    expect(hint).toContain("Async");
  });

  test("allowedDomains: points at create_image", () => {
    const hint = hinted("Fetch failed: https://x.test/a.png does not satisfy the allowedDomains");
    expect(hint).toContain("create_image");
  });

  test("Image is too large: mentions 4096", () => {
    const hint = hinted("Image is too large");
    expect(hint).toContain("4096");
    expect(hint).not.toContain("downscale");
  });

  test("unloaded font: names the font and how to load it", () => {
    const hint = hinted('Cannot write to node with unloaded font "Inter Bold"');
    expect(hint).toContain("Inter Bold");
    expect(hint).toContain("loadFontAsync");
    expect(hint).toContain("`fonts`");
    expect(hint).toContain("run_script");
  });

  test("an unknown message is unchanged", () => {
    expect(withHint("Something else broke")).toBe("Something else broke");
  });

  test("withHint is idempotent", () => {
    const once = withHint("object is not extensible");
    expect(withHint(once)).toBe(once);
  });

  test("the table has one row per spec message", () => {
    expect(ERROR_HINTS.length).toBe(6);
  });
});
