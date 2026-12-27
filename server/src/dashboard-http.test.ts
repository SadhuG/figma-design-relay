import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { SERIALIZER_FILE } from "./dashboard-http.js";
import { CallHistory } from "./history.js";
import { startRelay, tempDir } from "./testing/harness.js";
import { VERSION } from "./version.js";

const dir = tempDir();
const SCRIPT = "globalThis.htmlFigma = { htmlToFigma() {} };\n";
let relay: Awaited<ReturnType<typeof startRelay>>;

beforeAll(async () => {
  await writeFile(dir.file("html-to-figma.js"), SCRIPT);
  await writeFile(dir.file("blocker"), "x");
  relay = await startRelay({
    serializerFile: pathToFileURL(dir.file("html-to-figma.js")),
    // A file where the history's folder should be, so every write fails.
    history: new CallHistory(dir.file("blocker/history.jsonl")),
  });
});
afterAll(() => relay.stop());

interface Reply {
  status?: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}
/** A raw request: fetch will not forge a Host header. `{port}` in a header is the relay's. */
const request = (path: string, headers = {}, { method = "GET", port = relay.port } = {}) =>
  new Promise<Reply>((resolve, reject) => {
    const sent = JSON.parse(
      JSON.stringify({ Host: "127.0.0.1:{port}", ...headers }).replaceAll("{port}", String(port))
    );
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: sent }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject).end();
  });

const STATUS = "/api/status";
const SERIALIZER = "/html-to-figma.js";
const evil = { Origin: "https://evil.example" };
const crossSite = { "Sec-Fetch-Site": "cross-site" };

// [path, headers, status]
test.each<[string, object, number]>([
  [STATUS, {}, 200],
  [STATUS, { Host: "localhost:{port}" }, 200],
  [STATUS, { Origin: "http://127.0.0.1:{port}" }, 200],
  [STATUS, { "Sec-Fetch-Site": "none" }, 200],
  // Another site must not read the status, by name rebinding or by fetch; it may link to the page.
  [STATUS, { Host: "evil.example:{port}" }, 403],
  [STATUS, { Host: "127.0.0.1:1" }, 403],
  [STATUS, evil, 403],
  [STATUS, crossSite, 403],
  ["/", crossSite, 200],
  ["/", { Host: "evil.example:{port}" }, 403],
  // A script tag on another site may load the serializer.
  [SERIALIZER, { ...crossSite, "Sec-Fetch-Dest": "script" }, 200],
  [SERIALIZER, { Host: "evil.example:{port}" }, 403],
  [SERIALIZER, evil, 403],
  // Nothing outside the file table, and a malformed target never stops the leader.
  ["/constructor", {}, 404],
  ["/../package.json", {}, 404],
  ["//", {}, 400],
  ["http://[invalid", {}, 400],
  ["/ping", {}, 200],
])("GET %s %j answers %i", async (path, headers, status) => {
  const reply = await request(path, headers);
  expect(reply.status).toBe(status);
  expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
  if (status === 403 && "Host" in headers) expect(reply.body).toContain(`${relay.url}/`);
});

test("only GET is served", async () => {
  for (const path of ["/", SERIALIZER]) {
    expect((await request(path, {}, { method: "POST" })).status).toBe(404);
  }
});

test("the page loads its script, and can't be framed", async () => {
  const { headers, body } = await request("/");
  expect(headers["content-type"]).toContain("text/html");
  expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(body).toContain('<script type="module" src="/dashboard.js"></script>');
});

test("the status shows the relay, its files' jobs, both history windows and a write error", async () => {
  const before = JSON.parse((await request(STATUS)).body);
  const { port } = relay;
  expect(before).toMatchObject({ version: VERSION, port, pid: process.pid });
  expect(before).toMatchObject({ files: [], followers: [], activity: [] });

  await relay.plugin({ fileKey: "f1" });
  const { jobs } = relay.bridge;
  for (const jobId of ["a", "b"]) {
    const of = { fileKey: "f1", fileName: "F", tool: "run_script" };
    jobs.create({ jobId, ...of, paramsHash: jobId, preview: jobId });
  }
  jobs.fail("b", "lost", "gone");
  await relay.follower.sendWithParams("get_node", ["1:1"], {}, "relay-gone").catch(() => {});
  const { reliability, followers } = JSON.parse((await request(STATUS)).body);
  expect(followers).toHaveLength(1);
  expect(reliability.jobs).toEqual({ running: 1, queued: 0, stalled: 0, lost: 1 });
  for (const window of [reliability.session, reliability.week]) {
    expect(window).toEqual([expect.objectContaining({ tool: "get_node", calls: 1 })]);
  }
  // The only call is minutes old, so the week says where it really starts.
  expect(reliability.weekSince).toBeNumber();
  expect(reliability.historyError).toBeString();
});

describe("the page serializer", () => {
  test("is the file beside the built leader, as uncached JavaScript", async () => {
    expect(SERIALIZER_FILE.href).toBe(new URL("./html-to-figma.js", import.meta.url).href);
    const { headers, body } = await request(SERIALIZER);
    expect(body).toBe(SCRIPT);
    expect(headers).toMatchObject({
      "content-type": "text/javascript; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
  });

  test("a refusal says to load it with a script tag, not fetch", async () => {
    const { body } = await request(SERIALIZER, evil);
    for (const says of ["<script src>", "addScriptTag", relay.url + SERIALIZER]) {
      expect(body).toContain(says);
    }
    expect(body).not.toContain("dashboard");
  });

  test("a missing build answers 404 naming the fix", async () => {
    const bare = await startRelay({ serializerFile: pathToFileURL(dir.file("absent.js")) });
    const { status, body } = await request(SERIALIZER, {}, { port: bare.port });
    bare.stop();
    expect(status).toBe(404);
    expect(body).toContain("Rebuild the server");
    expect(body).toContain("re-download the release");
  });
});
