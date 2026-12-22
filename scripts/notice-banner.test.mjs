import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addNoticeBanner, hasNoticeBanner, noticeBanner } from "./notice-banner.mjs";

const NOTICE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../server/html-to-figma/NOTICE.md"),
  "utf8"
);

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-notice-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("noticeBanner", () => {
  test("carries the upstream copyright and the whole MIT permission notice in one comment", () => {
    const banner = noticeBanner(NOTICE);
    expect(banner.startsWith("/*!\n")).toBe(true);
    expect(banner.endsWith(" */\n")).toBe(true);
    expect(banner).toContain("Copyright (c) Sergei Savelev");
    expect(banner).toContain("Permission is hereby granted, free of charge");
    expect(banner).toContain("The above copyright notice and this permission notice shall be");
    expect(banner).toContain("SOFTWARE.");
    expect(banner).toContain("https://github.com/sergcen/html-to-figma");
    // One comment: nothing in the text closes it early.
    expect(banner.indexOf("*/")).toBe(banner.length - 3);
  });

  test("refuses a notice without the copyright line or the license", () => {
    expect(() => noticeBanner("# nothing here")).toThrow(/Copyright/);
    expect(() => noticeBanner("Copyright (c) Someone\n")).toThrow(/MIT License/);
  });
});

describe("addNoticeBanner", () => {
  test("prepends the banner once, however often it runs", () => {
    const bundle = join(dir, "html-to-figma.js");
    const notice = join(dir, "NOTICE.md");
    writeFileSync(bundle, "(() => {})();\n");
    writeFileSync(notice, NOTICE);
    addNoticeBanner(bundle, notice);
    addNoticeBanner(bundle, notice);
    const text = readFileSync(bundle, "utf8");
    expect(text).toBe(`${noticeBanner(NOTICE)}(() => {})();\n`);
    expect(hasNoticeBanner(text, NOTICE)).toBe(true);
    expect(hasNoticeBanner("(() => {})();\n", NOTICE)).toBe(false);
  });
});
