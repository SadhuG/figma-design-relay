import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as page from "./render.js";

const NOW = new Date(2026, 9, 14, 9, 5, 3).getTime();
const HOSTILE = `<img src=x onerror="alert(1)">`;
const ESCAPED = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;";

const status = (more = {}): any => ({
  ...{ version: "0.8.0", port: 1994, pid: 4100, startedAt: NOW - 60_000, now: NOW },
  ...{ files: [], followers: [], activity: [], ...more },
});

test("values are written for people, and never as HTML", () => {
  expect(page.escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
    "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;"
  );
  const editors = ["figma", "figjam", "slides", "dev", undefined, "constructor"];
  expect(editors.map(page.editorLabel)).toEqual([
    ...["Design", "FigJam", "Slides", "Dev Mode", "Unknown editor", "Unknown editor"],
  ]);
  // A median of an even count can land on a half millisecond.
  const durations = [42, 761.5, 999.6, 1_260].map(page.formatDuration);
  expect(durations).toEqual(["42 ms", "762 ms", "1.0 s", "1.3 s"]);
  expect(page.formatClock(NOW)).toBe("09:05:03");
  const ago = [-5, 2, 30, 5 * 60, 3 * 3600].map((s) => page.relativeTime(NOW - s * 1000, NOW));
  expect(ago).toEqual(["just now", "just now", "30s ago", "5m ago", "3h ago"]);
});

test("the header shows the version, port, leader process and start time", () => {
  const html = page.renderHeader(status());
  for (const part of ["v0.8.0", "port 1994", "4100", "09:04:03"]) expect(html).toContain(part);
});

describe("the files", () => {
  const card = (file: object) =>
    page.renderFiles(
      status({
        files: [{ fileKey: "k1", fileName: "Screen", connectedAt: NOW - 120_000, ...file }],
      })
    );

  test("with none open, how to connect one, naming the port", () => {
    expect(page.renderFiles(status())).toMatch(/No Figma files connected.*1994/s);
  });

  test("each with its editor, connection and newest call", () => {
    const html = card({ editorType: "figjam", lastCallAt: NOW - 30_000 });
    for (const part of ["FigJam", "Connected 2m ago", "last call 30s ago"]) {
      expect(html).toContain(part);
    }
    expect(card({})).toContain("no calls yet");
  });

  // [the file's jobs, what the jobs line says]
  const running = (tool: string, progress?: object, agent?: string) => ({ tool, progress, agent });
  test.each<[any, string]>([
    [undefined, "—"],
    [{ queued: 0 }, "—"],
    [{ queued: 2 }, "2 waiting"],
    [
      { running: running("run_script", { percent: 45 }, "claude-code"), queued: 1 },
      "script 45% · Claude Code · 1 waiting",
    ],
    [{ running: running("run_script", { done: 12 }), queued: 0 }, "script 12 done"],
    [{ running: running("run_script", { done: 1, total: 3 }), queued: 0 }, "script 33%"],
    [{ running: running("render_diagram"), queued: 0 }, "diagram"],
    [{ running: running(HOSTILE, {}, HOSTILE), queued: 0 }, `${ESCAPED} · ${ESCAPED}`],
  ])("jobs %j", (jobs, line) => {
    const kind = line === "—" ? "idle" : "running";
    expect(card({ jobs })).toContain(`<p class="jobs ${kind}" title="Jobs">${line}</p>`);
  });

  test("a hostile file name or key stays text", () => {
    const html = card({ fileKey: HOSTILE, fileName: HOSTILE });
    expect(html).not.toContain("<img");
    expect(html.split(ESCAPED)).toHaveLength(3);
  });
});

describe("the recent calls", () => {
  const list = (calls: object[], options?: object) =>
    page.renderActivity(
      status({
        activity: calls.map((more) => ({
          ...{ id: 1, tool: "get_node", fileKey: "k1", fileName: "Screen", ok: true },
          ...{ origin: { kind: "local" }, startedAt: NOW - 10_000, durationMs: 42, ...more },
        })),
      }),
      options
    );

  test("name their file, origin, duration and result", () => {
    const origin = { kind: "follower", instance: "5151" };
    const failed = list([{ ok: false, error: "Node not found", origin }]);
    for (const part of ['class="failed"', "Follower 5151", "42 ms", "Node not found", "Screen"]) {
      expect(failed).toContain(part);
    }
    expect(list([{ fileName: null }])).toMatch(/<td>—<\/td><td>This relay<\/td>.*<td>OK<\/td>/);
    const html = list([{ fileName: HOSTILE, ok: false, error: HOSTILE }]);
    expect(html).not.toContain("<img");
    expect(html.split(ESCAPED)).toHaveLength(3);
  });

  test("a call answered running is neither OK nor failed", () => {
    const html = list([{ running: true }]);
    expect(html).toContain('<tr class="running">');
    expect(html).toContain("<td>Answered running</td>");
    expect(html).not.toContain("<td>OK</td>");
  });

  test("can show failed calls only; each empty list has its own words", () => {
    expect(list([{ running: true }, {}], { errorsOnly: true })).toContain("No failed calls");
    expect(list([{}, { ok: false, error: "x" }], { errorsOnly: true }).split("<tr")).toHaveLength(
      3
    );
    expect(list([])).toContain("No tool calls yet");
  });
});

test("the followers are listed, or explained when there are none", () => {
  expect(page.renderFollowers(status())).toContain("No other relay processes");
  const followers = [{ instance: "5151", lastSeen: NOW - 3_000, calls: 7 }];
  const html = page.renderFollowers(status({ followers }));
  expect(html).toContain("<td>5151</td><td>just now</td><td>7</td>");
});

describe("the reliability table", () => {
  const none = { timeout: 0, "not-connected": 0, plugin: 0, validation: 0 };
  const stats = (tool: string, calls: number, more = {}) => ({
    ...{ tool, calls, errors: none, medianMs: 42, slowestMs: 1_260 },
    ...{ duplicates: 0, answeredRunning: 0, cancelled: 0, lost: 0, ...more },
  });
  const render = (reliability: object | undefined, window?: "session" | "week") =>
    page.renderReliability(
      status({ reliability: reliability && { session: [], week: [], ...reliability } }),
      window
    );

  test("one row per tool, busiest first, with its errors by kind", () => {
    const errors = { ...none, timeout: 2, "not-connected": 1 };
    const more = { errors, medianMs: 900, slowestMs: 12_000, answeredRunning: 3 };
    const script = stats("run_script", 20, { ...more, duplicates: 4, cancelled: 1, lost: 6 });
    // An older server's stats have no lost count.
    const html = render({ session: [stats("get_node", 5, { lost: undefined }), script] });
    const cells = [...html.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) =>
      cell.replace(/<[^>]+>/g, "")
    );
    expect(cells).toEqual([
      ...["run_script", "20", "3 (2 timeout · 1 not connected)", "900 ms", "12.0 s"],
      ...["3", "4", "1", "6"],
      ...["get_node", "5", "0", "42 ms", "1.3 s", "0", "0", "0", "0"],
    ]);
    const headers = [...html.matchAll(/<th(?: [^>]*)?>(.*?)<\/th>/g)].map(([, header]) => header);
    expect(headers).toEqual([
      ...["Tool", "Calls", "Errors", "Median", "Slowest"],
      ...["Answered running", "Duplicates prevented", "Cancelled", "Lost"],
    ]);
    expect(html).toContain("25 calls · 12% errors · 4 duplicates prevented");
    // It scrolls in its own wrapper, and the heading and switch are not in what polling replaces.
    expect(html).toContain('<div class="table-scroll"><table class="reliability">');
    expect(html).not.toMatch(/<h2|<button|role="group"/);
  });

  test("a rare error is under 1%, not none", () => {
    const rare = stats("get_node", 1_000, { errors: { ...none, plugin: 1 } });
    expect(render({ session: [rare] })).toContain("<1% errors");
    expect(render({ session: [stats("get_node", 1, { duplicates: 1 })] })).toContain(
      "1 call · 0% errors · 1 duplicate prevented"
    );
  });

  test("the jobs now, whether or not there were calls", () => {
    const jobs = { running: 1, queued: 2, stalled: 3, lost: 4 };
    for (const session of [[], [stats("get_node", 1)]]) {
      expect(render({ session, jobs })).toContain(
        "Jobs now: 1 running · 2 queued · 3 stalled · 4 lost (last 30 min)"
      );
    }
  });

  test("the week says where a short history starts; the session doesn't", () => {
    const both = { session: [stats("get_node", 1)], week: [stats("get_node", 1)] };
    const short = { ...both, weekSince: new Date(2026, 9, 12, 8).getTime() };
    expect(render(short, "week")).toMatch(/Since .*12.*history is shorter than 7 days/);
    expect(render(short, "session")).not.toContain("Since ");
    expect(render(both, "week")).not.toContain("Since ");
  });

  test("each empty window has its own words, an older server's too", () => {
    for (const reliability of [undefined, {}]) {
      expect(render(reliability, "session")).toContain("No calls yet");
      expect(render(reliability, "week")).toContain("No calls in the last 7 days");
    }
  });

  test("a history that can't be saved is said once; hostile text stays text", () => {
    const html = render({ session: [stats(HOSTILE, 1)], historyError: HOSTILE }, "week");
    expect(html.split("aren't being saved")).toHaveLength(2);
    expect(html + render({ session: [stats(HOSTILE, 1)] })).not.toContain("<img");
  });
});

test("the page's static HTML holds the reliability heading and its switch", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  for (const part of [
    '<h2 id="reliability-title">Reliability</h2>',
    '<section aria-labelledby="reliability-title">',
    ...["<fieldset", 'value="session" checked', '<div id="reliability"></div>'],
  ]) {
    expect(html).toContain(part);
  }
  expect(html.match(/<input type="radio" name="reliability-window"/g)).toHaveLength(2);
  expect(html).not.toMatch(/\sstyle=/);
});
