import { afterEach, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { Follower } from "./follower.js";
import { Leader } from "./leader.js";
import { PINNED_RPC_PATH, RPC_JOBS_PATH } from "./types.js";

// A follow-up pinned to a plugin session must reach a leader that enforces the pin. A leader
// elected mid-batch may be older (0.12): it serves /rpc but ignores `session`, so it could
// answer from a copy that took the key. Pinned requests therefore go to their own route, which
// an older leader does not have, and the follower checks the answer's key and session too.

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
});

/**
 * Waits until `done()` holds, polling every 5 ms, and rejects after `ms` (well inside Bun's 5 s
 * test timeout) naming `what`. Every test here starts its own leader, so even a wait left over
 * from a test that has ended reads only that test's own, stopped leader.
 */
async function until(done: () => boolean, what: string, ms = 2000): Promise<void> {
  const giveUp = Date.now() + ms;
  while (!done()) {
    if (Date.now() > giveUp) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A stand-in for a 0.12 leader: /rpc answers from whatever session holds the key now. */
async function oldLeader(
  answer: Record<string, unknown>
): Promise<{ url: string; paths: string[] }> {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url ?? "");
    req.resume();
    req.on("end", () => {
      if (req.url === "/rpc" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(answer));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, paths };
}

test("a pinned request to a 0.12 leader is not sent through its unpinned /rpc", async () => {
  const leader = await oldLeader({ data: "from the copy", fileKey: "k-a", session: "s-copy" });
  const err = await new Follower(leader.url)
    .sendWithParams("get_screenshot", ["1:1"], undefined, "k-a", undefined, {
      exact: true,
      session: "s1",
    })
    .catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain("older");
  expect(leader.paths).toEqual([PINNED_RPC_PATH]);
});

test("an unpinned request still uses /rpc", async () => {
  const leader = await oldLeader({ data: 1, fileKey: "k-a" });
  const resp = await new Follower(leader.url).sendWithParams("get_node", ["1:1"], undefined, "k-a");
  expect(resp.data).toBe(1);
  expect(leader.paths).toEqual(["/rpc"]);
});

/** A leader that serves the pinned route but answers from another session: never consumed. */
test("a pinned answer from another key or session is refused, not returned", async () => {
  for (const answer of [
    { data: "x", fileKey: "k-a", session: "s-copy" },
    { data: "x", fileKey: "k-b", session: "s1" },
    { data: "x", fileKey: "k-a" },
  ]) {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const err = await new Follower(url)
      .sendWithParams("get_screenshot", ["1:1"], undefined, "k-a", undefined, {
        exact: true,
        session: "s1",
      })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("not the plugin session");
  }
});

test("a current leader serves the pinned route and enforces the session", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=k-a&fileName=A&session=s1`);
  closers.push(() => socket.terminate());
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.on("error", reject);
  });
  socket.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    socket.send(JSON.stringify({ ...request, data: "pinned" }));
  });
  const follower = new Follower(`http://127.0.0.1:${port}`);
  const ok = await follower.sendWithParams("get_node", ["1:1"], undefined, "k-a", undefined, {
    exact: true,
    session: "s1",
  });
  expect(ok.data).toBe("pinned");
  const refused = await follower
    .sendWithParams("get_node", ["1:1"], undefined, "k-a", undefined, {
      exact: true,
      session: "s-other",
    })
    .catch((e: Error) => e);
  expect((refused as Error).message).toContain("another plugin session");
});

test("the pinned route refuses a request without exact and a session", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const response = await fetch(`http://127.0.0.1:${leader.address()!.port}${PINNED_RPC_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: "get_node", fileKey: "k-a" }),
  });
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: string }).error).toContain("session");
});

// A session pins a call on every route: a keyed call on the jobs route is held to it too.
test("a request carrying a session without exact is refused on every route", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  for (const path of ["/rpc", RPC_JOBS_PATH]) {
    const response = await fetch(`http://127.0.0.1:${leader.address()!.port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "run_script",
        fileKey: "k-a",
        session: "s1",
        params: { code: "1", requestKey: "k" },
      }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain("exact");
  }
});

// A listing names no file and no session, so nothing on the pinned route could hold it to one.
test("the pinned route refuses list_files, even with exact and a session", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  for (const body of [
    { tool: "list_files" },
    { tool: "list_files", exact: true, session: "s1", sessions: true },
  ]) {
    const response = await fetch(`http://127.0.0.1:${leader.address()!.port}${PINNED_RPC_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    const json = (await response.json()) as { error?: string; data?: unknown };
    expect(json.data).toBeUndefined();
    expect(json.error).toContain("list_files");
  }
});

// The plugin's error code rides on the /rpc reply, so a follower can tell a dispatcher refusal
// from a tool error.
test("a /rpc error reply carries the plugin's error code", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=k-a&fileName=A&session=s1`);
  closers.push(() => socket.terminate());
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.on("error", reject);
  });
  socket.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    socket.send(JSON.stringify({ ...request, error: "boom", code: "tool-error" }));
  });
  const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: "get_node", nodeIds: ["1:1"], fileKey: "k-a" }),
  });
  expect(await response.json()).toMatchObject({ error: "boom", code: "tool-error" });
});

// The follower sets exactForKey only for a reserved key with no routing of its own asked for. A
// client that adds it elsewhere must not lose the exact routing or the pin it also asked for.
test("exactForKey never loosens a pinned request or a key that is not reserved", async () => {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=relay-a-1&fileName=A&session=s2`);
  closers.push(() => plugin.terminate());
  let asked = 0;
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    if (!request.requestId) return;
    asked++;
    plugin.send(JSON.stringify({ ...request, data: "from the replacement" }));
  });
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", () => resolve());
    plugin.on("error", reject);
  });
  await until(() => leader.getBridge().listConnectedFiles().length > 0, "the plugin to be listed");
  const call = async (route: string, body: Record<string, unknown>) =>
    (await (
      await fetch(`http://127.0.0.1:${port}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "get_node", nodeIds: ["1:1"], exact: true, ...body }),
      })
    ).json()) as { error?: string; data?: unknown };
  const marked = { exactForKey: true };
  const pinned = { ...marked, fileKey: "relay-a-1", session: "s1" };
  expect((await call(PINNED_RPC_PATH, pinned)).error).toContain("another plugin session");
  expect((await call("/rpc", pinned)).error).toContain("another plugin session");
  expect((await call("/rpc", { ...marked, fileKey: "stale" })).error).toContain(
    "was not sent to another file"
  );
  expect(asked).toBe(0);
});

/** A leader with one plugin (key relay-a-1, session s2) that answers every request; counts them. */
async function leaderWithReplacement(): Promise<{
  port: number;
  asked: () => number;
  leader: Leader;
}> {
  const leader = new Leader(0);
  await leader.start();
  closers.push(() => leader.stop());
  const port = leader.address()!.port;
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/ws?fileKey=relay-a-1&fileName=A&session=s2`);
  closers.push(() => plugin.terminate());
  let asked = 0;
  plugin.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    if (!request.requestId) return;
    asked++;
    plugin.send(JSON.stringify({ ...request, data: "from the replacement" }));
  });
  await new Promise<void>((resolve, reject) => {
    plugin.once("open", () => resolve());
    plugin.on("error", reject);
  });
  await until(() => leader.getBridge().listConnectedFiles().length > 0, "the plugin to be listed");
  return { port, asked: () => asked, leader };
}

const post = async (port: number, route: string, body: Record<string, unknown>) => {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, any> };
};

// An exact save_screenshots carrying a stale session must never export from the session that
// took the key since, on any route.
test("save_screenshots holds a supplied session on every route", async () => {
  const { port, asked } = await leaderWithReplacement();
  for (const route of ["/rpc", RPC_JOBS_PATH, PINNED_RPC_PATH]) {
    const { json } = await post(port, route, {
      tool: "save_screenshots",
      fileKey: "relay-a-1",
      exact: true,
      session: "s1",
      params: { items: [{ nodeId: "1:1", outputPath: "pinned-test.png" }] },
    });
    expect(JSON.stringify(json)).toContain("another plugin session");
  }
  expect(asked()).toBe(0);
});

// get_job and cancel_job answer from the relay's own records, which no pin can hold: a pin on
// them is refused rather than ignored.
test("a session pin on get_job or cancel_job is refused on every route", async () => {
  const { port, leader } = await leaderWithReplacement();
  leader.getBridge().jobs.create({
    jobId: "j1",
    tool: "run_script",
    fileKey: "relay-a-1",
    fileName: "A",
    paramsHash: "h",
    preview: "",
  });
  for (const route of ["/rpc", RPC_JOBS_PATH, PINNED_RPC_PATH]) {
    for (const tool of ["get_job", "cancel_job"]) {
      const { status, json } = await post(port, route, {
        tool,
        fileKey: "relay-a-1",
        exact: true,
        session: "s1",
        params: { jobId: "j1" },
      });
      expect(status).toBe(400);
      expect(json.error).toContain(tool);
    }
  }
  expect(leader.getBridge().jobs.get("j1")!.cancelRequested).toBeFalsy();
});

// A session that is not a usable token (empty, too long, odd characters) pins nothing, so the
// call is refused rather than sent unpinned.
test("an unusable session token is refused on every route", async () => {
  const { port, asked } = await leaderWithReplacement();
  for (const route of ["/rpc", RPC_JOBS_PATH, PINNED_RPC_PATH]) {
    for (const session of ["", " ", "x".repeat(65), 7]) {
      const { status, json } = await post(port, route, {
        tool: "run_script",
        fileKey: "relay-a-1",
        exact: true,
        session,
        params: { code: "1", requestKey: "k" },
      });
      expect(status).toBe(400);
      expect(json.error).toContain("session");
    }
  }
  expect(asked()).toBe(0);
});

// A direct bridge call that supplies a session is exact: with no fileKey it never falls back
// to the only open file.
test("a bridge call with a session and no fileKey is not sent to the only file", async () => {
  const { leader, asked } = await leaderWithReplacement();
  const err = await leader
    .getBridge()
    .sendWithParams("get_node", ["1:1"], undefined, undefined, undefined, undefined, {
      session: "s2",
    })
    .catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain("fileKey");
  expect(asked()).toBe(0);
});

// list_files names no plugin session either: a session on it is checked, and refused, like any.
test("list_files with a session is refused on every route", async () => {
  const { port } = await leaderWithReplacement();
  for (const route of ["/rpc", RPC_JOBS_PATH]) {
    for (const session of ["s2", " "]) {
      const { status, json } = await post(port, route, { tool: "list_files", session });
      expect(status).toBe(400);
      expect(json.data).toBeUndefined();
      expect(json.error).toContain("session");
    }
  }
});
