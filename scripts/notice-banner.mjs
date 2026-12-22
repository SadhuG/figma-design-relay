// The vendored html-figma serializer is MIT-licensed: the bundle the relay serves at
// /html-to-figma.js, and the release archive, must carry its copyright and permission notice.
// The server build runs this after `bun build` to prepend that notice as a banner comment:
//
//   bun ../scripts/notice-banner.mjs <bundle> <NOTICE.md>
//
// package-release.mjs checks the staged bundle with `hasNoticeBanner`.
import { readFileSync, writeFileSync } from "node:fs";

const UPSTREAM = "html-figma (https://github.com/sergcen/html-to-figma)";

/** The banner comment for a bundle built from the vendored files, from their NOTICE.md text. */
export function noticeBanner(notice) {
  const copyright = /^Copyright \(c\) .+$/m.exec(notice)?.[0];
  if (!copyright) throw new Error("NOTICE.md has no `Copyright (c) …` line");
  const at = notice.search(/^MIT License$/m);
  if (at < 0) throw new Error("NOTICE.md has no `MIT License` section");
  const license = notice.slice(at).trim().replaceAll("*/", "* /");
  const lines = [
    `Includes ${UPSTREAM}, vendored and patched by Figma Design Relay.`,
    copyright,
    "",
    ...license.split(/\r?\n/),
  ];
  const body = lines.map((line) => (line === "" ? " *" : ` * ${line}`)).join("\n");
  return `/*!\n${body}\n */\n`;
}

/** Whether a built bundle starts with the banner this notice gives. */
export function hasNoticeBanner(bundle, notice) {
  return bundle.startsWith(noticeBanner(notice));
}

/** Prepend the banner to the bundle, unless it is already there. */
export function addNoticeBanner(bundlePath, noticePath) {
  const notice = readFileSync(noticePath, "utf8");
  const bundle = readFileSync(bundlePath, "utf8");
  if (hasNoticeBanner(bundle, notice)) return;
  writeFileSync(bundlePath, noticeBanner(notice) + bundle);
}

if (import.meta.main) {
  const [bundlePath, noticePath] = process.argv.slice(2);
  if (!bundlePath || !noticePath) {
    console.error("ERROR: usage: bun scripts/notice-banner.mjs <bundle> <NOTICE.md>");
    process.exit(1);
  }
  addNoticeBanner(bundlePath, noticePath);
}
