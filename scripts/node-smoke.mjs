// Runs the built relay under plain Node, the way users run it, and calls process_image through the
// real MCP tool handler over stdio. The Bun tests cannot see Node-only bugs (a bug once made every
// resize fail under Node while all Bun tests passed), so this is the check that proves the shipped
// server works.
//
//   node scripts/node-smoke.mjs [server-folder]
//
// The folder must hold a built dist/ and installed node_modules. It defaults to server/. Only
// `node:` imports, no fixed port, no network: the server listens on a free loopback port and the
// image sources are local files and inline data.
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CALL_TIMEOUT_MS = 90_000;
/** The whole run, from start to finish. NODE_SMOKE_TIMEOUT_MS overrides it (the tests do). */
const DEFAULT_OVERALL_TIMEOUT_MS = 300_000;
/** How long a stopped server gets to exit before SIGKILL. */
const KILL_GRACE_MS = 5000;
/** Folder removal that retries, since a just-killed server may hold its folder for a moment. */
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Splits the server's stdout text into non-empty lines.
 * @param {string} text - Everything the server wrote to stdout.
 * @returns {string[]} The lines.
 */
export function splitLines(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() !== "");
}

/**
 * Names every stdout line that is not a JSON-RPC 2.0 message. The MCP channel is stdout, so any
 * other text (a stray console.log from a codec, say) corrupts it.
 * @param {string[]} lines - Non-empty stdout lines.
 * @returns {string[]} One problem per bad line; empty when the channel is clean.
 */
export function jsonRpcProblems(lines) {
  const problems = [];
  for (const line of lines) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      problems.push(`not JSON: ${line.slice(0, 120)}`);
      continue;
    }
    if (message === null || typeof message !== "object" || message.jsonrpc !== "2.0") {
      problems.push(`not JSON-RPC 2.0: ${line.slice(0, 120)}`);
    }
  }
  return problems;
}

/**
 * Reads a PNG, JPEG, WebP or GIF header from its first bytes.
 * @param {Uint8Array} bytes - Image file bytes.
 * @returns {{format: string, width: number, height: number} | undefined} The header facts.
 */
export function readHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 24 && ascii(1, 4) === "PNG") {
    return { format: "png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    const kind = ascii(12, 16);
    if (kind === "VP8X") {
      const at = (i) => bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16);
      return { format: "webp", width: at(24) + 1, height: at(27) + 1 };
    }
    if (kind === "VP8 ") {
      return {
        format: "webp",
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    if (kind === "VP8L") {
      const bits = view.getUint32(21, true);
      return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return undefined;
}

/** A GIF89a header: enough for the relay to recognise a GIF and read its size. */
export function tinyGif(width, height) {
  return Uint8Array.from([
    ...Buffer.from("GIF89a"),
    width & 255,
    width >> 8,
    height & 255,
    height >> 8,
    0,
    0,
    0,
  ]);
}

/** Finds a free loopback port by binding port 0 and releasing it. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** The MCP client side of one stdio server process. */
class McpClient {
  constructor(child) {
    this.child = child;
    this.stdout = "";
    this.stderr = "";
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.exitedPromise = new Promise((resolve) => child.once("exit", resolve));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.stdout += chunk;
      this.buffer += chunk;
      let newline;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) this.onLine(line);
      }
    });
    child.stderr.on("data", (chunk) => (this.stderr += chunk));
    child.on("exit", (code, signal) => {
      this.exited = true;
      this.failAll(
        new Error(
          `the server exited early (code ${code}, signal ${signal}). stderr: ${this.stderr.slice(-800)}`
        )
      );
    });
    // A spawn failure or a closed pipe (EPIPE) must not crash the script: that would skip the
    // cleanup that removes the temp folder.
    child.on("error", (error) => {
      this.broken = new Error(`the server process failed: ${error.message}`);
      this.failAll(this.broken);
    });
    child.stdin.on("error", (error) => {
      this.broken = new Error(`could not write to the server: ${error.message}`);
      this.failAll(this.broken);
    });
  }

  /** Rejects every call that is still waiting. */
  failAll(error) {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  /** The error to fail a new call with when the server is already gone, or undefined. */
  deadReason() {
    if (this.broken) return this.broken;
    if (this.exited) {
      return new Error(`the server has already exited. stderr: ${this.stderr.slice(-800)}`);
    }
    return undefined;
  }

  write(message) {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.broken = new Error(`could not write to the server: ${error.message}`);
      throw this.broken;
    }
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // reported by the stdout check at the end
    }
    const waiter = message && this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(new Error(`JSON-RPC error: ${JSON.stringify(message.error)}`));
    else waiter.resolve(message.result);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const dead = this.deadReason();
      if (dead) {
        reject(dead);
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `${method} timed out after ${CALL_TIMEOUT_MS / 1000}s. stderr: ${this.stderr.slice(-800)}`
          )
        );
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.get(id)?.reject(error);
        this.pending.delete(id);
      }
    });
  }

  notify(method, params) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** Stops the server: a plain kill, then SIGKILL if it has not exited 5 s later. */
  async stop() {
    if (this.exited) return;
    const exited = new Promise((resolve) => this.child.once("exit", resolve));
    const within = (ms) => Promise.race([exited.then(() => true), sleep(ms).then(() => false)]);
    this.child.kill();
    if (await within(KILL_GRACE_MS)) return;
    this.child.kill("SIGKILL");
    await within(2000);
  }

  callTool(name, args) {
    return this.request("tools/call", { name, arguments: args });
  }
}

const textOf = (result) =>
  (result.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");

/**
 * Runs the smoke checks against one server folder.
 * @param {string} serverDir - Folder with a built dist/ and installed node_modules.
 * @returns {Promise<boolean>} True when every check passed.
 */
export async function runSmoke(serverDir) {
  const entry = path.join(serverDir, "dist", "index.js");
  if (!existsSync(entry)) {
    console.error(
      `FAIL setup: ${entry} not found. Build the server first (bun run build in server/).`
    );
    return false;
  }
  const work = await mkdtemp(path.join(os.tmpdir(), "relay-node-smoke-"));
  let client;
  let failures = 0;
  let running = "setup";
  // Last resort against a hang: say what was running, kill the server, remove the temp folder
  // and exit. unref() so a finished run never waits on it.
  const overallMs = Number(process.env.NODE_SMOKE_TIMEOUT_MS) || DEFAULT_OVERALL_TIMEOUT_MS;
  const watchdog = setTimeout(async () => {
    console.log(
      `FAIL watchdog: the smoke test ran past ${Math.round(overallMs / 1000)}s while "${running}" was running.`
    );
    try {
      // Wait for the exit first: on Windows a running server holds its working folder open.
      client?.child.kill("SIGKILL");
      await Promise.race([client?.exitedPromise, sleep(3000)]);
    } catch {
      // already gone
    }
    try {
      await rm(work, REMOVE);
    } catch {
      // best effort
    }
    process.exit(1);
  }, overallMs);
  watchdog.unref();
  const check = async (name, fn) => {
    running = name;
    try {
      const detail = await fn();
      console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`);
    } catch (error) {
      failures++;
      console.log(`FAIL ${name}: ${error instanceof Error ? error.message : error}`);
    }
  };
  const expect = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  try {
    // The test image is made with the server's own codecs, so no fixture file is needed.
    const { encodePixels, loadCodecs } = await import(
      pathToFileURL(path.join(serverDir, "dist", "image-codecs.js")).href
    );
    const width = 1200;
    const height = 800;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = (x * 255) / width;
        rgba[i + 1] = (y * 255) / height;
        rgba[i + 2] = 128;
        rgba[i + 3] = x < 100 ? 80 : 255; // a see-through strip down the left edge
      }
    }
    const png = await encodePixels(await loadCodecs("smoke"), { rgba, width, height }, "png");
    await writeFile(path.join(work, "source.png"), png);
    console.log(`made ${width}x${height} source.png (${png.length} bytes) in ${work}`);

    const port = await freePort();
    const child = spawn(process.execPath, [entry], {
      cwd: work,
      env: { ...process.env, FIGMA_DESIGN_RELAY_PORT: String(port) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    client = new McpClient(child);
    console.log(`started ${entry} under node ${process.version} on port ${port}`);

    await check("initialize", async () => {
      const result = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "node-smoke", version: "1.0.0" },
      });
      expect(
        result?.serverInfo?.name === "figma-design-relay",
        `unexpected server info ${JSON.stringify(result?.serverInfo)}`
      );
      client.notify("notifications/initialized");
      return `${result.serverInfo.name} ${result.serverInfo.version}`;
    });

    await check("process_image: PNG to WebP, maxSidePx 600, inline", async () => {
      const result = await client.callTool("process_image", {
        source: { path: "source.png" },
        maxSidePx: 600,
        format: "webp",
      });
      expect(!result.isError, `tool error: ${textOf(result)}`);
      const image = result.content.find((b) => b.type === "image");
      expect(image, `no image block in ${JSON.stringify(result.content.map((b) => b.type))}`);
      expect(image.mimeType === "image/webp", `mime type was ${image.mimeType}`);
      const header = readHeader(Buffer.from(image.data, "base64"));
      expect(header?.format === "webp", "the returned bytes are not a WebP file");
      expect(
        header.width === 600 && header.height === 400,
        `image is ${header.width}x${header.height}, not 600x400`
      );
      const summary = JSON.parse(textOf(result));
      expect(
        summary.width === 600 && summary.height === 400,
        `summary says ${summary.width}x${summary.height}`
      );
      return `${header.width}x${header.height} image/webp`;
    });

    await check("process_image: PNG to WebP with output.path", async () => {
      const result = await client.callTool("process_image", {
        source: { path: "source.png" },
        maxSidePx: 600,
        output: { path: "out/small.webp" },
      });
      expect(!result.isError, `tool error: ${textOf(result)}`);
      expect(
        !result.content.some((b) => b.type === "image"),
        "an image block came back with output.path"
      );
      const saved = path.join(work, "out", "small.webp");
      const info = await stat(saved);
      expect(info.size > 0, "the saved file is empty");
      const header = readHeader(new Uint8Array(await readFile(saved)));
      expect(
        header?.format === "webp" && header.width === 600 && header.height === 400,
        `saved file header is ${JSON.stringify(header)}`
      );
      return `${info.size} bytes`;
    });

    await check("process_image: info on the PNG", async () => {
      const result = await client.callTool("process_image", {
        source: { path: "source.png" },
        info: true,
      });
      expect(!result.isError, `tool error: ${textOf(result)}`);
      const summary = JSON.parse(textOf(result));
      expect(
        summary.width === width && summary.height === height && summary.format === "png",
        `info was ${JSON.stringify(summary)}`
      );
      return `${summary.width}x${summary.height} ${summary.format}`;
    });

    await check("process_image: a GIF transform is refused with the convert step", async () => {
      const result = await client.callTool("process_image", {
        source: { base64: Buffer.from(tinyGif(7, 5)).toString("base64") },
        width: 3,
      });
      expect(result.isError === true, "the transform was not refused");
      expect(/Convert it to PNG first/.test(textOf(result)), `refusal was: ${textOf(result)}`);
      return "refused";
    });

    await check("stdout is only JSON-RPC", async () => {
      const lines = splitLines(client.stdout);
      expect(lines.length > 0, "the server wrote nothing to stdout");
      const problems = jsonRpcProblems(lines);
      expect(problems.length === 0, problems.join("; "));
      return `${lines.length} lines`;
    });
  } catch (error) {
    failures++;
    console.log(`FAIL setup: ${error instanceof Error ? error.message : error}`);
  } finally {
    clearTimeout(watchdog);
    try {
      await client?.stop();
    } finally {
      await rm(work, REMOVE);
    }
  }
  console.log(
    failures === 0 ? "node smoke: all checks passed" : `node smoke: ${failures} check(s) failed`
  );
  return failures === 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const given = process.argv[2];
  const here = path.dirname(fileURLToPath(import.meta.url));
  const serverDir = path.resolve(given ?? path.join(here, "..", "server"));
  runSmoke(serverDir).then((ok) => process.exit(ok ? 0 : 1));
}
