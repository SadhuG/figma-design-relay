import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { MAX_SVG_BYTES, validateRpc } from "./schema.js";
import { loadSvgSource } from "./svg.js";
import { tempDir } from "./testing/harness.js";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect/></svg>';
const dir = tempDir();
const load = (source: string) => loadSvgSource(source, dir.path);

/** An SVG of exactly `bytes` UTF-8 bytes, mostly two-byte characters. */
function svgOfBytes(bytes: number): string {
  const room = bytes - "<svg><!----></svg>".length;
  const text = `<svg><!--${"é".repeat(room >> 1)}${"a".repeat(room % 2)}--></svg>`;
  expect(Buffer.byteLength(text)).toBe(bytes);
  return text;
}

beforeAll(async () => {
  await mkdir(dir.file("icons"));
  await writeFile(dir.file("icons/a.svg"), SVG);
  await writeFile(dir.file("big.svg"), svgOfBytes(MAX_SVG_BYTES + 1));
});

describe("loadSvgSource", () => {
  const PROLOGS = [
    "",
    '\uFEFF<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n',
    '<!DOCTYPE svg [ <!ENTITY label "export"> ]>',
    '<!DOCTYPE svg PUBLIC "id[>" "uri>" [ <!ENTITY label "quoted ] > ["> ]>',
    '<!DOCTYPE svg [ <!-- misleading ] > [ --> <!ENTITY label "ok"> ]>',
  ];
  test.each(PROLOGS)("markup passes through unchanged after %p", async (prolog) => {
    expect(await load(prolog + SVG)).toBe(prolog + SVG);
  });

  test.each([
    "<html><svg/></html>",
    "<?xml version='1.0' <svg/>",
    '<!DOCTYPE svg [ <!ENTITY label "export"> <svg/>',
    "<!DOCTYPE svg [ <!-- unfinished ]> <svg/>",
    '<!DOCTYPE svg PUBLIC "unfinished > <svg/>',
  ])("anything else is refused: %p", async (source) => {
    await expect(load(source)).rejects.toThrow(/must begin with an <svg>/);
  });

  test("a workspace file is read, and other sources are refused", async () => {
    expect(await load("icons/a.svg")).toBe(SVG);
    await expect(load("nope.svg")).rejects.toThrow(/not found/);
    await expect(load("icons")).rejects.toThrow(/regular file/);
    await expect(load("../a.svg")).rejects.toThrow(/must be inside/);
    await expect(load("https://example.com/a.svg")).rejects.toThrow(/not fetched/);
    await expect(load("data:image/svg+xml,<svg/>")).rejects.toThrow(/not fetched/);
  });

  test("the limit counts UTF-8 bytes, in a file, inline and on the follower hop", async () => {
    const [fits, over] = [svgOfBytes(MAX_SVG_BYTES), svgOfBytes(MAX_SVG_BYTES + 1)];
    expect(await load(fits)).toBe(fits);
    for (const source of [over, "big.svg"]) {
      await expect(load(source)).rejects.toThrow(String(MAX_SVG_BYTES));
    }
    const wire = (svgText: string) => validateRpc("create_svg", undefined, { svgText }).error;
    expect(wire(fits)).toBeNull();
    expect(wire(over)).toContain(String(MAX_SVG_BYTES));
    expect(wire("")).not.toBeNull();
  });
});

test("create_svg's source never crosses the wire, and its placement does", () => {
  const placed = { svgText: SVG, parentId: "I1:2;3:4", width: 20 };
  const { error, params } = validateRpc("create_svg", undefined, { ...placed, source: "a.svg" });
  expect(error).toBeNull();
  expect(params).toEqual(placed);
});
