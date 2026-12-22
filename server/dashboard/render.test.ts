import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  editorLabel,
  escapeHtml,
  formatClock,
  formatDuration,
  relativeTime,
  renderActivity,
  renderFiles,
  renderFollowers,
  renderHeader,
  renderReliability,
} from "./render.js";

const NOW = new Date(2026, 9, 14, 9, 5, 3).getTime();
const HOSTILE = `<img src=x onerror="alert(1)">`;

function status(overrides: Record<string, unknown> = {}) {
  return {
    version: "0.8.0",
    port: 1994,
    pid: 4100,
    startedAt: NOW - 60_000,
    now: NOW,
    files: [],
    followers: [],
    activity: [],
    ...overrides,
  };
}

function call(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    tool: "get_node",
    fileKey: "k1",
    fileName: "Screen",
    origin: { kind: "local" },
    startedAt: NOW - 10_000,
    durationMs: 42,
    ok: true,
    ...overrides,
  };
}

describe("formatting", () => {
  test("escapeHtml escapes the five HTML metacharacters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;"
    );
  });

  test("editorLabel names each editor and falls back safely", () => {
    expect(editorLabel("figma")).toBe("Design");
    expect(editorLabel("figjam")).toBe("FigJam");
    expect(editorLabel("slides")).toBe("Slides");
    expect(editorLabel("dev")).toBe("Dev Mode");
    expect(editorLabel(undefined)).toBe("Unknown editor");
    expect(editorLabel("constructor")).toBe("Unknown editor");
  });

  test("durations, clock times and relative times", () => {
    expect(formatDuration(42)).toBe("42 ms");
    // A median of an even count can land on a half millisecond.
    expect(formatDuration(761.5)).toBe("762 ms");
    expect(formatDuration(999.6)).toBe("1.0 s");
    expect(formatDuration(1_260)).toBe("1.3 s");
    expect(formatClock(NOW)).toBe("09:05:03");
    expect(relativeTime(NOW - 2_000, NOW)).toBe("just now");
    expect(relativeTime(NOW - 30_000, NOW)).toBe("30s ago");
    expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe("5m ago");
    expect(relativeTime(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
    expect(relativeTime(NOW + 5_000, NOW)).toBe("just now");
  });
});

describe("renderHeader", () => {
  test("shows version, port, leader process and start time", () => {
    const html = renderHeader(status());
    expect(html).toContain("v0.8.0");
    expect(html).toContain("port 1994");
    expect(html).toContain("4100");
    expect(html).toContain("09:04:03");
  });
});

describe("renderFiles", () => {
  test("explains how to connect when no file is open, naming the port", () => {
    const html = renderFiles(status());
    expect(html).toContain("No Figma files connected");
    expect(html).toContain("1994");
  });

  test("shows each file's editor, connection time and newest call", () => {
    const html = renderFiles(
      status({
        files: [
          {
            fileKey: "k1",
            fileName: "Screen",
            editorType: "figjam",
            connectedAt: NOW - 120_000,
            lastCallAt: NOW - 30_000,
          },
        ],
        activity: [call({ startedAt: NOW - 90_000 })],
      })
    );
    expect(html).toContain("FigJam");
    expect(html).toContain("Connected 2m ago");
    expect(html).toContain("last call 30s ago");
  });

  test("file row shows the running job, its agent and the queue length", () => {
    const file = (jobs: unknown) =>
      renderFiles(
        status({ files: [{ fileKey: "k1", fileName: "Screen", connectedAt: NOW, jobs }] })
      );
    const html = file({
      running: { jobId: "j1", tool: "run_script", agent: "claude-code", progress: { percent: 45 } },
      queued: 1,
    });
    expect(html).toContain("script 45% · Claude Code · 1 waiting");
    expect(file({ queued: 0 })).toContain('class="jobs idle" title="Jobs">—');
    expect(file(undefined)).toContain('class="jobs idle" title="Jobs">—');
    expect(
      file({ running: { jobId: "j", tool: "run_script", progress: { done: 12 } }, queued: 0 })
    ).toContain("script 12 done<");
    expect(file({ running: { jobId: "j", tool: "render_diagram" }, queued: 0 })).toContain(
      ">diagram<"
    );
    expect(file({ queued: 2 })).toContain("2 waiting");
  });

  test("escapes a hostile agent and tool name in the jobs cell", () => {
    const html = renderFiles(
      status({
        files: [
          {
            fileKey: "k1",
            fileName: "Screen",
            connectedAt: NOW,
            jobs: { running: { jobId: "j", tool: HOSTILE, agent: HOSTILE }, queued: 0 },
          },
        ],
      })
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  test("escapes a hostile file name and error", () => {
    const html =
      renderFiles(status({ files: [{ fileKey: HOSTILE, fileName: HOSTILE, connectedAt: NOW }] })) +
      renderActivity(
        status({ activity: [call({ fileName: HOSTILE, ok: false, error: HOSTILE })] })
      );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });
});

describe("renderActivity", () => {
  test("lists calls with origin, duration and result", () => {
    const html = renderActivity(
      status({
        activity: [
          call({
            ok: false,
            error: "Node not found",
            origin: { kind: "follower", instance: "5151" },
          }),
          call({ fileKey: null, fileName: null }),
        ],
      })
    );
    expect(html).toContain("Follower 5151");
    expect(html).toContain("This relay");
    expect(html).toContain("42 ms");
    expect(html).toContain("Node not found");
    expect(html).toContain("—");
  });

  test("a call answered running is shown as neither OK nor failed", () => {
    const running = status({ activity: [call({ running: true })] });
    const html = renderActivity(running);
    expect(html).toContain('<tr class="running">');
    expect(html).toContain("<td>Answered running</td>");
    expect(html).not.toContain("<td>OK</td>");
    expect(renderActivity(running, { errorsOnly: true })).toContain("No failed calls");
  });

  test("filters to failed calls, with its own empty message", () => {
    const passing = status({ activity: [call()] });
    expect(renderActivity(passing, { errorsOnly: true })).toContain("No failed calls");
    expect(renderActivity(status())).toContain("No tool calls yet");
  });
});

describe("renderFollowers", () => {
  test("explains followers when there are none, and lists them when there are", () => {
    expect(renderFollowers(status())).toContain("No other relay processes");
    const html = renderFollowers(
      status({ followers: [{ instance: "5151", lastSeen: NOW - 3_000, calls: 7 }] })
    );
    expect(html).toContain("5151");
    expect(html).toContain("just now");
    expect(html).toContain(">7<");
  });
});

describe("renderReliability", () => {
  const stats = (overrides: Record<string, unknown> = {}) => ({
    tool: "get_node",
    calls: 10,
    errors: { timeout: 0, "not-connected": 0, plugin: 0, validation: 0 },
    medianMs: 42,
    slowestMs: 1_260,
    duplicates: 0,
    answeredRunning: 0,
    cancelled: 0,
    ...overrides,
  });
  const reliability = (overrides: Record<string, unknown> = {}) => ({
    session: [] as unknown[],
    week: [] as unknown[],
    jobs: { running: 0, queued: 0, stalled: 0, lost: 0 },
    ...overrides,
  });

  test("table lists calls, errors by kind, median and slowest per tool", () => {
    const html = renderReliability(
      status({
        reliability: reliability({
          session: [
            stats({ tool: "get_node", calls: 5 }),
            stats({
              tool: "run_script",
              calls: 20,
              errors: { timeout: 2, "not-connected": 1, plugin: 0, validation: 0 },
              medianMs: 900,
              slowestMs: 12_000,
              answeredRunning: 3,
              cancelled: 1,
            }),
          ],
        }),
      }),
      "session"
    );
    expect(html.indexOf("run_script")).toBeLessThan(html.indexOf("get_node"));
    expect(html).toContain("900 ms");
    expect(html).toContain("12.0 s");
    expect(html).toContain("2 timeout");
    expect(html).toContain("1 not connected");
    expect(html).not.toContain("0 plugin");
    // The summary is a plain paragraph, not a labelled group.
    expect(html).toContain('<p class="summary">');
    expect(html).not.toContain('role="group"');
    // The heading and the switch live in the page's static HTML, not in what polling replaces.
    expect(html).not.toContain("<h2");
    expect(html).not.toContain("<button");
  });

  test("a Lost column shows the jobs each tool lost", () => {
    const html = renderReliability(
      status({
        reliability: reliability({
          session: [
            stats({ tool: "run_script", calls: 4, lost: 3 }),
            stats({ tool: "get_node", calls: 2 }),
            // An older server's stats have no lost count at all.
            { ...stats({ tool: "get_selection", calls: 1 }), lost: undefined },
          ],
        }),
      }),
      "session"
    );
    expect(html).toMatch(/<th class="num"[^>]*>Lost<\/th>/);
    expect(html).toMatch(/run_script<\/code><\/td>.*?<td class="num">3<\/td><\/tr>/);
    expect(html).toMatch(/get_selection<\/code><\/td>.*?<td class="num dim">0<\/td><\/tr>/);
  });

  test("the wide table scrolls inside its own wrapper", () => {
    const html = renderReliability(
      status({ reliability: reliability({ session: [stats()] }) }),
      "session"
    );
    expect(html).toContain('<div class="table-scroll"><table class="reliability">');
  });

  test("the week view says where a short history starts", () => {
    const since = new Date(2026, 9, 12, 8, 0, 0).getTime();
    const full = renderReliability(
      status({ reliability: reliability({ week: [stats()], weekSince: since }) }),
      "week"
    );
    expect(full).toContain("Since ");
    expect(full).toContain("history is shorter than 7 days");
    // The session view, and a full week, say nothing of the kind.
    expect(
      renderReliability(
        status({ reliability: reliability({ session: [stats()], weekSince: since }) }),
        "session"
      )
    ).not.toContain("Since ");
    expect(
      renderReliability(status({ reliability: reliability({ week: [stats()] }) }), "week")
    ).not.toContain("Since ");
  });

  test("the page's static HTML holds the heading and a radio switch", () => {
    const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
    expect(page).toContain('<h2 id="reliability-title">Reliability</h2>');
    expect(page).toContain('<section aria-labelledby="reliability-title">');
    expect(page).toContain("<fieldset");
    expect(page.match(/<input type="radio" name="reliability-window"/g)).toHaveLength(2);
    expect(page).toContain('value="session" checked');
    expect(page).toContain('<div id="reliability"></div>');
    expect(page).not.toMatch(/\sstyle=/);
  });

  test("job states and duplicates prevented shown", () => {
    const html = renderReliability(
      status({
        reliability: reliability({
          session: [
            stats({
              calls: 8,
              duplicates: 4,
              errors: { timeout: 2, "not-connected": 0, plugin: 0, validation: 0 },
            }),
          ],
          jobs: { running: 1, queued: 2, stalled: 3, lost: 4 },
        }),
      }),
      "session"
    );
    expect(html).toContain("4 duplicates prevented");
    expect(html).toContain("1 running");
    expect(html).toContain("2 queued");
    expect(html).toContain("3 stalled");
    expect(html).toContain("4 lost (last 30 min)");
    expect(html).toContain("25% errors");
  });

  test('empty history shows "no calls yet"', () => {
    const html = renderReliability(status({ reliability: reliability() }), "session");
    expect(html).toContain("No calls yet");
    const week = renderReliability(
      status({ reliability: reliability({ session: [stats()] }) }),
      "week"
    );
    expect(week).toContain("No calls in the last 7 days");
  });

  test("the history error shows once", () => {
    const st = status({
      reliability: reliability({ historyError: "Could not write the history file: EACCES" }),
    });
    const html = renderReliability(st, "week");
    expect(html).toContain("aren't being saved");
    expect(html.split("aren't being saved").length).toBe(2);
  });

  test("escapes a hostile tool name and history error; tolerates a missing section", () => {
    const html = renderReliability(
      status({
        reliability: reliability({ session: [stats({ tool: HOSTILE })], historyError: HOSTILE }),
      }),
      "session"
    );
    expect(html).not.toContain("<img");
    expect(renderReliability(status(), "session")).toContain("No calls yet");
  });
});
