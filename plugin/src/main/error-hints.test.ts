import { expect, test } from "bun:test";
import { withHint } from "./error-hints";

test.each([
  ["object is not extensible", ["node.type", "text has no padding"]],
  ["Limited to 3 modes only", ["The file's Figma plan allows 3 modes per collection. Use"]],
  ["Cannot call with documentAccess: dynamic-page. Use figma.getNodeByIdAsync", ["...Async"]],
  ["https://x.test/a.png does not satisfy the allowedDomains", ["create_image"]],
  ["Image is too large", ["4096"]],
  [
    "Unable to establish connection to Figma after 10 seconds. Please check your internet connection.",
    [
      "Figma could not reach its own servers for a moment; the code is not the cause. Ask the user to bring the Figma window to the front, or to minimise and restore it if it already is (Figma slows down when it is hidden), and to check their connection. If this was a script, inspect what it already changed, then run it again.",
    ],
  ],
  [
    'Cannot write to node with unloaded font "Inter Bold"',
    ["Load Inter Bold", "loadFontAsync", "run_script's `fonts`"],
  ],
])("%p gets a next step, once", (message, parts) => {
  const hinted = withHint(message);
  expect(hinted).toStartWith(`${message}\n\nNext step: `);
  for (const part of parts) expect(hinted).toContain(part);
  expect(withHint(hinted)).toBe(hinted);
});

test("an unknown message is unchanged", () => {
  expect(withHint("Something else broke")).toBe("Something else broke");
  const own = "Unable to establish connection to Figma: local fixture missing";
  expect(withHint(own)).toBe(own);
});
