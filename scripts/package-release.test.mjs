import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { noticeBanner } from "./notice-banner.mjs";
import { checkStaged, stageRelease } from "./package-release.mjs";

const FAKE_NOTICE =
  "# Vendored\n\nCopyright (c) Sergei Savelev\n\nMIT License\n\nPermission is hereby granted.\n";

let root;
let outDir;

const write = (path, text = "") => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const manifest = (id = "figma-design-relay") =>
  JSON.stringify({ id, networkAccess: { allowedDomains: ["ws://localhost:1994"] } });

// Writes the runtime dependencies the way `bun install --production` would.
const installRuntime = (serverDir, extra = []) => {
  for (const name of ["@modelcontextprotocol/sdk", "ws", "zod", ...extra]) {
    const dir = join(serverDir, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
  }
};

const stage = (install = installRuntime) =>
  stageRelease({ root, outDir, version: "0.11.1", install });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "relay-pkg-"));
  outDir = join(root, ".release-test");
  write("plugin/manifest.json", manifest());
  write("plugin/dist/code.js", "figma.showUI(__html__);");
  write("plugin/dist/index.html", '<script>new WebSocket("ws://localhost:1994/ws")</script>');
  write("server/dist/index.js", "#!/usr/bin/env node\nimport './leader.js';\n");
  write("server/html-to-figma/NOTICE.md", FAKE_NOTICE);
  write("server/dist/html-to-figma.js", `${noticeBanner(FAKE_NOTICE)}globalThis.htmlFigma = {};`);
  write(
    "server/package.json",
    JSON.stringify({
      name: "figma-design-relay-server",
      dependencies: { "@modelcontextprotocol/sdk": "^1.26.0", ws: "^8.18.0", zod: "^3.24.0" },
      devDependencies: { typescript: "^5.7.0" },
    })
  );
  write("server/bun.lock", "{}");
  write("server/dashboard/index.html", "<!doctype html>");
  write("server/dashboard/render.js", "export {};");
  write("server/dashboard/dashboard.css", "body{}");
  write("server/dashboard/dashboard.js", 'import "./render.js";');
  write("server/dashboard/render.test.ts", "// not shipped");
  write("README.md", "# Figma Design Relay");
  write("CHANGELOG.md", "# Changelog");
  write("LICENSE.md", "MIT");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("stageRelease", () => {
  test("stages the documented layout", () => {
    const staged = stage();
    expect(basename(staged)).toBe("figma-design-relay");
    expect(checkStaged(staged)).toEqual([]);
    expect(readFileSync(join(staged, "VERSION"), "utf8")).toBe("0.11.1\n");
    for (const path of [
      "plugin/manifest.json",
      "plugin/dist/code.js",
      "server/dist/index.js",
      "server/dist/html-to-figma.js",
      "server/html-to-figma-NOTICE.md",
      "server/dashboard/index.html",
      "server/node_modules/ws/package.json",
      "README.md",
      "CHANGELOG.md",
      "LICENSE.md",
    ]) {
      expect(existsSync(join(staged, path))).toBe(true);
    }
    expect(existsSync(join(staged, "server/dashboard/render.test.ts"))).toBe(false);
  });

  test("empties an earlier staging", () => {
    writeFileSync(join(stage(), "plugin", "old.txt"), "stale");
    const staged = stage();
    expect(existsSync(join(staged, "plugin", "old.txt"))).toBe(false);
  });
});

describe("checkStaged", () => {
  test("refuses a dev-slot build", () => {
    write("plugin/dist/manifest.json", manifest("figma-design-relay-dev-x"));
    expect(checkStaged(stage()).join("\n")).toMatch(/dev manifest/);
  });

  test("refuses a plugin that dials another port", () => {
    write("plugin/dist/index.html", '<script>new WebSocket("ws://localhost:1996/ws")</script>');
    expect(checkStaged(stage()).join("\n")).toMatch(/1994/);
  });

  test("refuses a manifest with the wrong id", () => {
    write("plugin/manifest.json", manifest("figma-design-relay-dev-x"));
    expect(checkStaged(stage()).join("\n")).toMatch(/id/);
  });

  test("refuses a server without the node shebang", () => {
    write("server/dist/index.js", "import './leader.js';\n");
    expect(checkStaged(stage()).join("\n")).toMatch(/shebang/);
  });

  test("refuses dev dependencies", () => {
    const problems = checkStaged(stage((dir) => installRuntime(dir, ["typescript"])));
    expect(problems.join("\n")).toMatch(/typescript/);
  });

  test("refuses missing runtime dependencies", () => {
    expect(checkStaged(stage(() => {})).join("\n")).toMatch(/\bws\b/);
  });

  describe("jSquash codecs", () => {
    const withJsquash = () => {
      const path = join(root, "server/package.json");
      const pkg = JSON.parse(readFileSync(path, "utf8"));
      pkg.dependencies["@jsquash/png"] = "3.1.1";
      writeFileSync(path, JSON.stringify(pkg));
    };

    test("staging refuses a jSquash package without its .wasm file", () => {
      withJsquash();
      const problems = checkStaged(stage((dir) => installRuntime(dir, ["@jsquash/png"])));
      expect(problems.join("\n")).toMatch(/@jsquash\/png.*\.wasm/);
      expect(problems.join("\n")).toMatch(/bun install --production/);
    });

    test("accepts a jSquash package with a .wasm file below its folder", () => {
      withJsquash();
      const problems = checkStaged(
        stage((dir) => {
          installRuntime(dir, ["@jsquash/png"]);
          const wasm = join(dir, "node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm");
          mkdirSync(dirname(wasm), { recursive: true });
          writeFileSync(wasm, "\0asm");
        })
      );
      expect(problems).toEqual([]);
    });
  });

  test("refuses missing dashboard files", () => {
    rmSync(join(root, "server/dashboard/index.html"));
    expect(checkStaged(stage()).join("\n")).toMatch(/dashboard/);
  });

  test("refuses a dashboard without its entry script", () => {
    rmSync(join(root, "server/dashboard/dashboard.js"));
    expect(checkStaged(stage()).join("\n")).toMatch(/dashboard\.js/);
  });

  test("refuses a server build without the html-to-figma serializer", () => {
    rmSync(join(root, "server/dist/html-to-figma.js"));
    expect(checkStaged(stage()).join("\n")).toMatch(/html-to-figma\.js/);
  });

  test("refuses a serializer without the vendored MIT notice banner", () => {
    write("server/dist/html-to-figma.js", "globalThis.htmlFigma = {};");
    expect(checkStaged(stage()).join("\n")).toMatch(/html-to-figma\.js.*notice/i);
  });

  test("refuses an archive without the vendored notice file", () => {
    rmSync(join(root, "server/html-to-figma/NOTICE.md"));
    expect(checkStaged(stage()).join("\n")).toMatch(/html-to-figma-NOTICE\.md/);
  });

  test("refuses a relay URL with another authority", () => {
    write(
      "plugin/dist/index.html",
      '<script>new WebSocket("ws://localhost:1994@127.0.0.1:1996/ws")</script>'
    );
    expect(checkStaged(stage()).join("\n")).toMatch(/1994/);
  });
});

describe("stageRelease's out directory", () => {
  test("leaves everything but the staged folder alone", () => {
    write(".release-test/keep.txt", "mine");
    stage();
    expect(readFileSync(join(outDir, "keep.txt"), "utf8")).toBe("mine");
  });

  test("refuses an out directory whose staged folder would be the repository", () => {
    // The main checkout's own folder is named figma-design-relay.
    const repo = join(root, "figma-design-relay");
    mkdirSync(repo);
    writeFileSync(join(repo, "keep.txt"), "mine");
    expect(() =>
      stageRelease({ root: repo, outDir: root, version: "0.11.1", install: installRuntime })
    ).toThrow(/repository/);
    expect(existsSync(join(repo, "keep.txt"))).toBe(true);
  });

  test("refuses a sibling checkout named like the staged folder", () => {
    // `package-release.mjs ..` from a worktree: ../figma-design-relay is the main checkout.
    const sibling = join(outDir, "figma-design-relay");
    for (const path of [".git/HEAD", "package.json", "VERSION", "README.md"]) {
      mkdirSync(dirname(join(sibling, path)), { recursive: true });
      writeFileSync(join(sibling, path), "mine");
    }
    expect(() => stage()).toThrow(/not an earlier staging/);
    expect(readFileSync(join(sibling, ".git/HEAD"), "utf8")).toBe("mine");
  });

  test("refuses a folder with no VERSION", () => {
    write(".release-test/figma-design-relay/README.md", "mine");
    expect(() => stage()).toThrow(/not an earlier staging/);
    expect(existsSync(join(outDir, "figma-design-relay/README.md"))).toBe(true);
  });

  test("refuses a staged-looking folder that holds the repository", () => {
    const outer = mkdtempSync(join(tmpdir(), "relay-pkg-outer-"));
    try {
      const staged = join(outer, "figma-design-relay");
      const repo = join(staged, "server", "checkout");
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(staged, "VERSION"), "0.11.0\n");
      writeFileSync(join(repo, "README.md"), "mine");
      expect(() =>
        stageRelease({ root: repo, outDir: outer, version: "0.11.1", install: installRuntime })
      ).toThrow(/repository/);
      expect(existsSync(join(repo, "README.md"))).toBe(true);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("refuses the repository reached through a link", () => {
    // The fixture's top level is all staged names, so with a VERSION it passes the shape check.
    write("VERSION", "0.11.0\n");
    const outer = mkdtempSync(join(tmpdir(), "relay-pkg-link-"));
    try {
      symlinkSync(root, join(outer, "figma-design-relay"), "junction");
      expect(() =>
        stageRelease({ root, outDir: outer, version: "0.11.1", install: installRuntime })
      ).toThrow(/repository/);
      expect(existsSync(join(root, "server/dist/index.js"))).toBe(true);
    } finally {
      rmSync(join(outer, "figma-design-relay"), { force: true });
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("stages into an existing empty folder", () => {
    mkdirSync(join(outDir, "figma-design-relay"), { recursive: true });
    expect(checkStaged(stage())).toEqual([]);
  });

  test("never deletes the repository when given its root", () => {
    stageRelease({ root, outDir: root, version: "0.11.1", install: installRuntime });
    expect(existsSync(join(root, "server/dist/index.js"))).toBe(true);
    expect(existsSync(join(root, "README.md"))).toBe(true);
  });
});
