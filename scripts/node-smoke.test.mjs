import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonRpcProblems, readHeader, splitLines, tinyGif } from "./node-smoke.mjs";

describe("node-smoke helpers", () => {
  test("splitLines drops blank lines and CRs", () => {
    expect(splitLines('{"a":1}\r\n\r\n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("JSON-RPC lines pass", () => {
    const lines = [
      '{"jsonrpc":"2.0","id":1,"result":{}}',
      '{"jsonrpc":"2.0","method":"notifications/message","params":{}}',
    ];
    expect(jsonRpcProblems(lines)).toEqual([]);
  });

  test("a stray log line is named", () => {
    const problems = jsonRpcProblems(['{"jsonrpc":"2.0","id":1,"result":{}}', "LEAK-TO-STDOUT"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not JSON: LEAK-TO-STDOUT");
  });

  test("JSON that is not a JSON-RPC 2.0 message is named", () => {
    expect(jsonRpcProblems(['{"id":1}', "[1]", "null", '"text"'])).toHaveLength(4);
  });

  test("readHeader reads PNG, lossy and lossless WebP, and refuses other bytes", () => {
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(png.buffer).setUint32(16, 640);
    new DataView(png.buffer).setUint32(20, 480);
    expect(readHeader(png)).toEqual({ format: "png", width: 640, height: 480 });

    const webp = (kind, write) => {
      const b = new Uint8Array(40);
      b.set(Buffer.from("RIFF"), 0);
      b.set(Buffer.from("WEBP"), 8);
      b.set(Buffer.from(kind), 12);
      write(new DataView(b.buffer), b);
      return b;
    };
    const lossy = webp("VP8 ", (v) => {
      v.setUint16(26, 600, true);
      v.setUint16(28, 400, true);
    });
    expect(readHeader(lossy)).toEqual({ format: "webp", width: 600, height: 400 });
    const lossless = webp("VP8L", (v) => v.setUint32(21, 599 | (399 << 14), true));
    expect(readHeader(lossless)).toEqual({ format: "webp", width: 600, height: 400 });
    const extended = webp("VP8X", (_v, b) => {
      b.set([0x57, 0x02, 0x00], 24); // 599
      b.set([0x8f, 0x01, 0x00], 27); // 399
    });
    expect(readHeader(extended)).toEqual({ format: "webp", width: 600, height: 400 });

    expect(readHeader(new Uint8Array(40))).toBeUndefined();
  });

  test("tinyGif starts with the GIF89a signature and carries its size", () => {
    const gif = tinyGif(7, 5);
    expect(Buffer.from(gif.subarray(0, 6)).toString()).toBe("GIF89a");
    expect([gif[6], gif[8]]).toEqual([7, 5]);
  });
});

describe("node-smoke against a misbehaving server", () => {
  const script = fileURLToPath(new URL("./node-smoke.mjs", import.meta.url));
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "node-smoke-test-"));
    mkdirSync(join(dir, "dist"));
    // Declares the files below as ES modules on every Node, without relying on syntax detection.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    // A stand-in codec so the script can make its test image without the real server.
    writeFileSync(
      join(dir, "dist", "image-codecs.js"),
      "export async function loadCodecs() {}\nexport async function encodePixels() { return new Uint8Array([1, 2, 3]); }"
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const fakeServer = (body) => {
    writeFileSync(
      join(dir, "dist", "index.js"),
      `import { writeFileSync } from "node:fs";
writeFileSync(process.env.SMOKE_PID_FILE, String(process.pid));
${body}`
    );
  };
  const run = (extraEnv) => {
    const pidFile = join(dir, "pid.txt");
    const started = Date.now();
    const result = spawnSync("node", [script, dir], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, SMOKE_PID_FILE: pidFile, ...extraEnv },
    });
    const work = /in (.+relay-node-smoke-\w+)/.exec(result.stdout)?.[1];
    return { ...result, ms: Date.now() - started, work, pidFile };
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("a server that never answers is stopped by the watchdog, and nothing is left behind", async () => {
    fakeServer("setInterval(() => {}, 1000);");
    const result = run({ NODE_SMOKE_TIMEOUT_MS: "1500" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL watchdog");
    expect(result.stdout).toContain('"initialize" was running');
    expect(result.ms).toBeLessThan(30_000);
    expect(result.work).toBeDefined();
    expect(existsSync(result.work)).toBe(false);
    const pid = Number(readFileSync(result.pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 500));
    expect(alive(pid)).toBe(false);
  }, 90_000);

  test("a server that exits at once fails fast, with the exit named and the folder removed", () => {
    fakeServer("process.exit(3);");
    const result = run({ NODE_SMOKE_TIMEOUT_MS: "120000" });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/exited early|already exited/);
    expect(result.stdout).not.toContain("watchdog");
    expect(result.ms).toBeLessThan(30_000);
    expect(existsSync(result.work)).toBe(false);
  }, 90_000);
});
