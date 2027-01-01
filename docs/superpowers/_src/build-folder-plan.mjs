// Renders a folder plan (00-overview.md plus numbered phase files) into linked HTML pages, one
// beside each markdown file, in the Rising sun identity used by the specs.
//
//   node docs/superpowers/_src/build-folder-plan.mjs docs/superpowers/plans/<folder>
//
// The markdown stays the source of truth: tick steps there, then rebuild. The overview's
// "Phases" table supplies each phase's release and status; the spec it links to
// (`…requirements.md`) supplies requirement titles and priorities.
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const folder = process.argv[2];
if (!folder || !existsSync(join(folder, "00-overview.md"))) {
  console.error(
    "Usage: node docs/superpowers/_src/build-folder-plan.mjs <plan folder with 00-overview.md>"
  );
  process.exit(1);
}

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const esc = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const slug = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
/** The Phases table's rows: with the overview, the files that become pages. */
const phaseRows = [];
/** A Markdown link's page: one built here or there already. A file with no page keeps its link. */
const toHtmlHref = (u) => {
  const html = u.replace(/\.md(?=#|$)/, ".html");
  const at = (href) => resolve(folder, href.split("#")[0]);
  const built = ["00-overview.md", ...phaseRows.map((r) => r.file)].some((f) => at(f) === at(u));
  return /^[a-z]+:/i.test(u) || (!built && !existsSync(at(html)) && existsSync(at(u))) ? u : html;
};

// Every markdown file in the folder: the Phases table chooses which become pages, and every
// other one (numbered or not, such as notes.md) is reported as skipped rather than ignored.
const files = readdirSync(folder)
  .filter((f) => f.endsWith(".md"))
  .sort();
const overviewMd = read(join(folder, "00-overview.md"));

// ---- Spec requirements (titles + priorities) ------------------------------------------------
const specLink = overviewMd.match(/\]\(([^)]*requirements\.md)\)/);
const specMdPath = specLink ? resolve(folder, specLink[1]) : null;
const specHref = specLink ? toHtmlHref(specLink[1]) : null;
const spec = new Map();
if (specMdPath && existsSync(specMdPath)) {
  const lines = read(specMdPath).split("\n");
  lines.forEach((line, i) => {
    const m = line.match(/^### (R-[A-Z]+-\d+) · (.+)/);
    if (!m) return;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    const prio = (lines[j].split(" · ")[1] || "").trim().toLowerCase();
    spec.set(m[1], { title: m[2].replace(/`/g, ""), prio });
  });
}

// ---- Overview metadata: phase table and release versions -----------------------------------
const cells = (r) =>
  r
    .trim()
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());
{
  // The first table of the "## Phases" section, read in one pass that skips fenced code: a
  // fence closes only on the same character repeated at least as often as it opened, so a "#",
  // "|", "~~~" or "## Phases" line inside an example never counts.
  const table = [];
  let fence = null; // the opening marker while inside fenced code
  let inPhases = false;
  for (const line of overviewMd.split("\n")) {
    // A fence is indented at most three spaces; four or more is literal indented code.
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      )
        fence = null;
      continue;
    }
    if (marker) {
      if (inPhases && table.length) break; // a fence right after the table ends it
      fence = marker[1];
      continue;
    }
    if (/^## Phases\s*$/.test(line)) {
      inPhases = true;
      continue;
    }
    if (!inPhases) continue;
    if (/^#{1,2} /.test(line)) break;
    if (line.startsWith("|")) table.push(line);
    else if (table.length) break; // the table has ended
  }
  for (const row of table.slice(2)) {
    const c = cells(row);
    if (c.length < 2) continue;
    const link = c[1].match(/\[([^\]]+)\]\(([^)]+)\)/);
    if (!link) continue;
    phaseRows.push({
      id: c[0],
      title: link[1],
      file: link[2],
      summary: c[2],
      release: c[3],
      status: c[4],
    });
  }
}
const versions = {};
for (const m of overviewMd.matchAll(/Release (\d+) \(([\d.]+)\)/g)) versions[m[1]] = m[2];
const planTitle = (overviewMd.match(/^# (.+?)(: overview)?$/m) || [, "Plan"])[1];

// ---- Markdown → HTML ------------------------------------------------------------------------
function inline(text) {
  const store = [];
  const keep = (html) => `\u0000${store.push(html) - 1}\u0000`;
  let s = text.replace(/`([^`]+)`/g, (_, c) => keep(`<code>${esc(c)}</code>`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) =>
    keep(`<a href="${esc(toHtmlHref(u))}">${esc(t)}</a>`)
  );
  s = esc(s);
  s = s.replace(/\bR-[A-Z]+-\d+\b/g, (id) => {
    const r = spec.get(id);
    if (!r || !specHref) return id;
    return keep(
      `<a class="rq p-${r.prio}" href="${esc(specHref)}#${id}" title="${esc(r.title)} (${r.prio})">${id}</a>`
    );
  });
  s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[\s(])_([^_\s][^_]*)_(?=[\s).,;:]|$)/g, "$1<em>$2</em>");
  for (let n = 0; n < 4 && s.includes("\u0000"); n++)
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => store[+i]);
  return s;
}

function parseList(blockLines) {
  const root = { indent: -1, items: [] };
  const stack = [root];
  let last = null;
  for (const raw of blockLines) {
    const m = raw.match(/^(\s*)(-|\d+\.) (.*)$/);
    if (m) {
      const indent = m[1].length;
      while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
      const item = { indent, ordered: m[2] !== "-", text: m[3], items: [] };
      stack[stack.length - 1].items.push(item);
      stack.push(item);
      last = item;
    } else if (last) last.text += " " + raw.trim();
  }
  return root.items;
}

function renderList(items) {
  const tag = items[0].ordered ? "ol" : "ul";
  const lis = items.map((it) => {
    const sub = it.items.length ? renderList(it.items) : "";
    const box = it.text.match(/^\[( |x)\] (.*)$/);
    if (box) {
      const done = box[1] === "x";
      return `<li class="step${done ? " done" : ""}"><span class="box" aria-hidden="true"></span><div>${inline(box[2])}${sub}</div></li>`;
    }
    const run = it.text.match(/^(Run|Expected):\s*(.*)$/);
    if (run)
      return `<li class="${run[1].toLowerCase()}"><span class="k">${run[1]}</span><span>${inline(run[2])}</span>${sub}</li>`;
    return `<li>${inline(it.text)}${sub}</li>`;
  });
  return `<${tag}>${lis.join("")}</${tag}>`;
}

function renderTable(rows) {
  const head = cells(rows[0]);
  const body = rows.slice(2).map(cells);
  return (
    `<div class="tablewrap"><table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead><tbody>` +
    body.map((r) => `<tr>${r.map((d) => `<td>${inline(d)}</td>`).join("")}</tr>`).join("") +
    "</tbody></table></div>"
  );
}

// Splits a markdown file into its title and "## " sections, each a list of rendered blocks.
// "### Task N: …" headings become task objects inside their section.
function parse(md) {
  const lines = md.split("\n");
  const doc = { title: "", lead: [], sections: [] };
  let section = null;
  let task = null;
  const out = () => (task ? task.blocks : section ? section.blocks : doc.lead);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    let m;
    if (line.startsWith("```")) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) code.push(lines[i++]);
      i++;
      out().push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    if ((m = line.match(/^# (.+)/))) {
      doc.title = m[1];
      i++;
      continue;
    }
    if ((m = line.match(/^## (.+)/))) {
      task = null;
      section = { title: m[1], id: slug(m[1]), blocks: [], tasks: [] };
      doc.sections.push(section);
      i++;
      continue;
    }
    if ((m = line.match(/^### Task (\d+): (.+?)(?: \[([^\]]+)\])?$/))) {
      task = {
        n: m[1],
        name: m[2],
        reqs: m[3] ? m[3].split(/,\s*/) : [],
        blocks: [],
        steps: 0,
        done: 0,
      };
      (section ? section.tasks : []).push(task);
      i++;
      continue;
    }
    if ((m = line.match(/^### (.+)/))) {
      task = null;
      out().push(`<h3>${inline(m[1])}</h3>`);
      i++;
      continue;
    }
    // Deeper headings stay inside the current task or section.
    if ((m = line.match(/^(#{4,6}) (.+)/))) {
      const level = m[1].length;
      out().push(`<h${level}>${inline(m[2])}</h${level}>`);
      i++;
      continue;
    }
    if (line.startsWith(">")) {
      const q = [];
      while (i < lines.length && lines[i].startsWith(">")) q.push(lines[i++].replace(/^>\s?/, ""));
      out().push(`<aside class="note">${inline(q.join(" "))}</aside>`);
      continue;
    }
    if (line.startsWith("|")) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
      out().push(renderTable(rows));
      continue;
    }
    if (/^(- |\d+\. )/.test(line)) {
      const block = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        (/^\s*(- |\d+\. )/.test(lines[i]) || /^\s+\S/.test(lines[i]))
      )
        block.push(lines[i++]);
      for (const l of block) {
        const b = l.match(/^\s*- \[( |x)\] /);
        if (b && task) {
          task.steps++;
          if (b[1] === "x") task.done++;
        }
      }
      out().push(renderList(parseList(block)));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#|\||>|- |\d+\. |```)/.test(lines[i]))
      para.push(lines[i++].trim());
    // A line no branch above placed (say "#tag") would stop the reader without moving it, and
    // the loop would never end: it becomes a paragraph of its own instead.
    if (para.length === 0) para.push(lines[i++].trim());
    const text = para.join(" ");
    const lab = text.match(/^\*\*(Files|Interfaces):\*\*$/);
    out().push(lab ? `<h4 class="lab">${lab[1]}</h4>` : `<p>${inline(text)}</p>`);
  }
  return doc;
}

// ---- Per-file facts used by the visuals ------------------------------------------------------
const LANES = [
  {
    key: "plugin",
    name: "Plugin in Figma",
    test: (p) => /^plugin\/(src\/main|src\/html-figma|dev-slot)/.test(p),
  },
  { key: "panel", name: "Plugin panel", test: (p) => p.startsWith("plugin/src/ui") },
  { key: "server", name: "Relay server", test: (p) => p.startsWith("server/src") },
  { key: "status", name: "Status page", test: (p) => p.startsWith("server/dashboard") },
  { key: "smoke", name: "Live tests", test: (p) => p.startsWith("server/.smoke") },
  { key: "docs", name: "Docs and rules", test: (p) => /^(docs\/|README\.md|\.claude\/)/.test(p) },
];
function touched(md) {
  const paths = new Set();
  for (const m of md.matchAll(/`((?:plugin|server|docs|\.claude)\/[^`\s]+|README\.md)`/g))
    paths.add(m[1].replace(/[:,]$/, ""));
  return LANES.map((l) => ({ ...l, files: [...paths].filter(l.test) }));
}
function reqsOf(md) {
  const sec = md.split(/^## Requirements\s*$/m)[1];
  if (!sec) return [];
  const body = sec.split(/^## /m)[0];
  return [...new Set([...body.matchAll(/\*\*(R-[A-Z]+-\d+)\*\*/g)].map((m) => m[1]))];
}

const allPages = files.map((f) => {
  const md = read(join(folder, f));
  const doc = parse(md);
  const tasks = doc.sections.flatMap((s) => s.tasks);
  const row = phaseRows.find((r) => r.file === f);
  return {
    file: f,
    html: f.replace(/\.md$/, ".html"),
    md,
    doc,
    tasks,
    steps: tasks.reduce((a, t) => a + t.steps, 0),
    done: tasks.reduce((a, t) => a + t.done, 0),
    row,
    reqs: reqsOf(md),
    lanes: touched(md),
  };
});
// The renderable pages: the overview, then the files the Phases table lists. Nav, pagers and
// output all use this one list, so a markdown file the table does not list (notes beside the
// plan) is never linked or paged to; it is reported as skipped.
const pages = allPages.filter((p) => p.file === "00-overview.md" || p.row);
const skippedFiles = allPages.filter((p) => !pages.includes(p)).map((p) => p.file);
const phases = pages.filter((p) => p.row);
const statusClass = (s = "") =>
  /done/.test(s) ? "s-done" : /progress/.test(s) ? "s-prog" : "s-todo";

// ---- Shared chrome --------------------------------------------------------------------------
const CSS = `
:root{--paper:#f7f4ee;--well:#ede7db;--raised:#fff;--ink:#1a1a1a;--muted:#635c4e;--sun:#bc002d;--set:#7a7364;--line:#dcd4c4;--ok:#446c33;--ui:"Zen Kaku Gothic New",system-ui,sans-serif;--mono:"M PLUS 1 Code",ui-monospace,Consolas,monospace}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--paper);color:var(--ink);font:400 16px/1.65 var(--ui)}
.wrap{max-width:1240px;margin:0 auto;padding:56px 32px 96px;display:grid;grid-template-columns:230px minmax(0,1fr);gap:56px}
nav{position:sticky;top:28px;align-self:start;font-size:13px;max-height:calc(100vh - 56px);overflow:auto}
nav b{display:block;font:500 11px var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--sun);margin:18px 0 6px}
nav a{display:flex;gap:8px;justify-content:space-between;color:var(--muted);text-decoration:none;padding:5px 0 5px 12px;border-left:2px solid var(--line)}
nav a:hover{color:var(--ink);border-color:var(--ink)}nav a.cur{color:var(--ink);border-color:var(--sun);font-weight:700}
nav a small{font:400 11px var(--mono);color:var(--set)}
.hero{position:relative;border-bottom:2px solid var(--ink);padding-bottom:32px;margin-bottom:36px}
.sun{position:absolute;right:0;bottom:-2px;width:140px;height:70px;border-radius:140px 140px 0 0;background:var(--sun)}
.sun.half{clip-path:inset(0 50% 0 0)}.sun.todo{background:transparent;box-shadow:inset 0 0 0 2px var(--sun)}
.eyebrow{font:500 12px var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--sun)}
h1{font-size:40px;line-height:1.12;margin:12px 0;max-width:720px}
.hero p{color:var(--muted);max-width:640px;margin:0 0 12px}
.meta{display:flex;flex-wrap:wrap;gap:6px;max-width:700px}
.chip{font:400 11px var(--mono);border:1px solid var(--line);padding:2px 8px;color:var(--muted);background:var(--raised)}
.chip.s-done{background:var(--ok);border-color:var(--ok);color:#fff}.chip.s-prog{background:var(--ink);border-color:var(--ink);color:var(--paper)}
h2{font-size:24px;margin:56px 0 14px;padding-top:12px;border-top:1px solid var(--line)}
h3{font-size:18px;margin:26px 0 8px}
p,li{max-width:780px}ul,ol{padding-left:22px}li{margin:4px 0}
code{font:500 .84em var(--mono);background:var(--well);padding:1px 5px;overflow-wrap:anywhere}
pre{background:var(--well);padding:14px;overflow:auto}pre code{background:none;padding:0}
a{color:var(--sun)}
a.rq{font:500 .8em var(--mono);text-decoration:none;padding:1px 6px;border-radius:999px;white-space:nowrap;color:var(--paper);background:var(--ink)}
a.rq.p-must{background:var(--sun)}a.rq.p-could{background:transparent;color:var(--set);box-shadow:inset 0 0 0 1px var(--set)}
.tablewrap{overflow-x:auto;margin:12px 0 20px}
table{border-collapse:collapse;width:100%;font-size:14px;background:var(--raised)}
th{text-align:left;font:500 11px var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--set);border-bottom:2px solid var(--ink);padding:10px 12px}
td{border-bottom:1px solid var(--line);padding:9px 12px;vertical-align:top}
aside.note{border-left:3px solid var(--set);padding:8px 14px;color:var(--muted);background:var(--well);font-size:14px}
.foryou{background:var(--raised);border:1px solid var(--line);border-top:4px solid var(--sun);padding:20px 26px;margin:0 0 8px}
.foryou h2{border:0;margin:0 0 8px;padding:0;font-size:20px}.foryou li{margin:8px 0}
.task{background:var(--raised);border:1px solid var(--line);border-left:5px solid var(--ink);padding:18px 24px 10px;margin:18px 0}
.task.complete{border-left-color:var(--ok)}
.task header{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;margin-bottom:6px}
.task .tn{font:500 12px var(--mono);color:var(--sun);letter-spacing:.06em}.task h3{margin:0;font-size:19px;flex:1 1 300px}
.task .count{font:400 12px var(--mono);color:var(--set)}
h4.lab{font:500 10px var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--set);margin:14px 0 2px}
li.step{list-style:none;display:flex;gap:10px;margin:10px 0 10px -22px}
li.step .box{flex:0 0 14px;height:14px;margin-top:5px;border:1.5px solid var(--ink);background:var(--raised)}
li.step.done .box{background:var(--ok);border-color:var(--ok)}li.step.done>div{color:var(--muted)}
li.step ul{padding-left:18px}
li.run,li.expected{list-style:none;margin:4px 0 4px -18px;display:flex;gap:10px;font-size:14px}
li.run .k,li.expected .k{flex:0 0 72px;font:500 10px/2.2 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--set)}
li.expected .k{color:var(--ok)}
.viz{background:var(--raised);border:1px solid var(--line);padding:20px 22px;margin:0 0 28px}
.viz h4{margin:0 0 2px;font-size:15px}.viz .k{font:400 12px var(--mono);color:var(--set);margin:0 0 16px}
.lanes{display:grid;grid-template-columns:repeat(6,1fr);gap:8px}
.lane{border:1.5px solid var(--ink);padding:10px 10px 8px;min-height:92px;position:relative}
.lane.off{border-color:var(--line);color:var(--set)}
.lane b{display:block;font-size:13px;line-height:1.25}.lane .n{font:500 26px var(--mono);color:var(--sun)}.lane.off .n{color:var(--line)}
.lane small{display:block;font:400 11px var(--mono);color:var(--set)}
.lane:not(:last-child)::after{content:"";position:absolute;right:-9px;top:50%;width:10px;border-top:1.5px solid var(--line)}
.strip{display:flex;gap:3px;height:34px;margin-top:4px}
.seg{position:relative;background:var(--well);text-decoration:none;color:var(--ink);font:500 11px/34px var(--mono);text-align:center;min-width:26px;overflow:hidden}
.seg i{position:absolute;inset:0 auto 0 0;background:var(--ok);opacity:.85}.seg span{position:relative}
.road{display:grid;grid-template-columns:repeat(4,1fr);border-top:2px solid var(--ink)}
.rel{padding:14px 12px 4px 0}.rel>b{display:block;font-size:15px}.rel>small{display:block;font:400 12px var(--mono);color:var(--set);margin-bottom:10px}
.card{display:block;text-decoration:none;color:var(--ink);background:var(--paper);border:1px solid var(--line);border-left:4px solid var(--ink);padding:10px 12px;margin:0 0 8px}
.card:hover{border-color:var(--ink)}.card.s-done{border-left-color:var(--ok)}.card.s-prog{border-left-color:var(--sun)}
.card .id{font:500 11px var(--mono);color:var(--sun)}.card b{display:block;font-size:14px;line-height:1.3;margin:2px 0 6px}
.card .bar{height:6px;background:var(--well);margin:6px 0}.card .bar i{display:block;height:100%;background:var(--ink)}
.card .bar i.fill{background:var(--ok)}
.card small{display:block;font:400 11px/1.5 var(--mono);color:var(--set)}
.dots{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
.dot{width:10px;height:10px;border-radius:50%;background:var(--ink)}.dot.p-must{background:var(--sun)}.dot.p-could{background:transparent;box-shadow:inset 0 0 0 1.5px var(--set)}
.cover{display:flex;flex-wrap:wrap;gap:6px}
.cover a{font:500 10px/1 var(--mono);padding:7px;border-radius:999px;text-decoration:none;color:var(--paper);background:var(--ink)}
.cover a.p-must{background:var(--sun)}.cover a.p-could{background:transparent;color:var(--set);box-shadow:inset 0 0 0 1px var(--set)}
.cover a.miss{background:transparent;color:var(--sun);box-shadow:inset 0 0 0 1.5px var(--sun);outline:2px dashed var(--sun);outline-offset:2px}
.legend{display:flex;flex-wrap:wrap;gap:18px;font:400 12px var(--mono);color:var(--set);padding-top:12px;margin-top:14px;border-top:1px solid var(--line)}
.legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:-1px}
.pager{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:56px}
.pager a{display:block;border:1px solid var(--line);background:var(--raised);padding:14px 16px;text-decoration:none;color:var(--ink)}
.pager a:hover{border-color:var(--sun)}.pager small{display:block;font:400 11px var(--mono);color:var(--set);text-transform:uppercase;letter-spacing:.1em}
.pager .next{text-align:right;grid-column:2}
footer{margin-top:40px;border-top:1px solid var(--line);padding-top:14px;font:400 12px var(--mono);color:var(--set)}
@media(max-width:960px){.wrap{grid-template-columns:1fr}nav{position:static;max-height:none}.lanes{grid-template-columns:repeat(3,1fr)}.road{grid-template-columns:1fr 1fr}.lane::after{display:none}}
`;

const specBacklogLinks = () => {
  const out = [];
  if (specHref) out.push(`<a href="${esc(specHref)}">Requirements</a>`);
  const back = overviewMd.match(/\]\(([^)]*backlog\.md)\)/);
  if (back) out.push(`<a href="${esc(toHtmlHref(back[1]))}">Backlog</a>`);
  return out.join("");
};
const navFor = (cur) =>
  `<nav><b>This plan</b>` +
  pages
    .map((p) => {
      const label = p.row ? `${p.row.id} · ${p.row.title}` : "Overview";
      const count = p.row ? `<small>${p.done}/${p.steps}</small>` : "";
      return `<a class="${p.file === cur ? "cur" : ""}" href="${p.html}"><span>${esc(label)}</span>${count}</a>`;
    })
    .join("") +
  `<b>Spec</b>${specBacklogLinks()}</nav>`;

const shell = (title, cur, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)} · Figma Design Relay</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link href="https://fonts.googleapis.com/css2?family=M+PLUS+1+Code:wght@400;500&family=Zen+Kaku+Gothic+New:wght@400;500;700&display=swap" rel="stylesheet" />
<style>${CSS}</style>
</head>
<body><div class="wrap">
${navFor(cur)}
<main>
${body}
<footer>Source of truth: ${esc(cur)} · rebuild with <code>node docs/superpowers/_src/build-folder-plan.mjs ${esc(folder.replace(/\\/g, "/"))}</code></footer>
</main></div></body></html>
`;

const renderSection = (s) => {
  const tasks = s.tasks
    .map((t) => {
      const chips = t.reqs.map((r) => inline(r)).join(" ");
      const cls = t.steps && t.done === t.steps ? " complete" : "";
      return `<article class="task${cls}" id="task-${t.n}"><header><span class="tn">TASK ${t.n}</span><h3>${inline(t.name)}</h3>${chips}<span class="count">${t.done}/${t.steps} steps</span></header>${t.blocks.join("\n")}</article>`;
    })
    .join("\n");
  const inner = `<h2 id="${s.id}">${inline(s.title)}</h2>${s.blocks.join("\n")}${tasks}`;
  return /^what changes for you$/i.test(s.title)
    ? `<section class="foryou">${inner}</section>`
    : `<section>${inner}</section>`;
};

// ---- Phase pages ----------------------------------------------------------------------------
function phasePage(p, idx) {
  const { doc, row } = p;
  const goal = doc.sections.find((s) => /^goal/i.test(s.title));
  const goalText = goal ? goal.blocks.find((b) => b.startsWith("<p>")) || "" : "";
  const sunClass =
    statusClass(row.status) === "s-done"
      ? ""
      : statusClass(row.status) === "s-prog"
        ? " half"
        : " todo";
  const version = versions[row.release] ? ` · ${versions[row.release]}` : "";
  const lanes = p.lanes
    .map(
      (l) =>
        `<div class="lane${l.files.length ? "" : " off"}" title="${esc(l.files.join("\n"))}"><span class="n">${l.files.length}</span><b>${l.name}</b><small>${l.files.length ? (l.files.length === 1 ? "1 file" : `${l.files.length} files`) : "untouched"}</small></div>`
    )
    .join("");
  const strip = p.tasks
    .map(
      (t) =>
        `<a class="seg" href="#task-${t.n}" style="flex:${Math.max(t.steps, 1)}" title="Task ${t.n}: ${esc(t.name.replace(/`/g, ""))} · ${t.done}/${t.steps} steps"><i style="width:${t.steps ? (100 * t.done) / t.steps : 0}%"></i><span>T${t.n}</span></a>`
    )
    .join("");
  const prev = pages[idx - 1];
  const next = pages[idx + 1];
  const pager =
    `<div class="pager">` +
    (prev
      ? `<a href="${prev.html}"><small>← Previous</small>${esc(prev.row ? `${prev.row.id} · ${prev.row.title}` : "Overview")}</a>`
      : "") +
    (next
      ? `<a class="next" href="${next.html}"><small>Next →</small>${esc(`${next.row.id} · ${next.row.title}`)}</a>`
      : "") +
    `</div>`;
  const body = `
<div class="hero"><div class="eyebrow">${esc(planTitle)} · Phase ${esc(row.id)} · Release ${esc(row.release)}${esc(version)}</div>
<h1>${esc(row.title)}</h1>${goalText.replace("<p>", "<p>")}
<div class="meta"><span class="chip ${statusClass(row.status)}">${esc(row.status)}</span><span class="chip">${p.tasks.length} tasks</span><span class="chip">${p.done} of ${p.steps} steps done</span>${p.reqs.map((r) => inline(r)).join(" ")}</div>
<div class="sun${sunClass}" aria-hidden="true"></div></div>
<section class="viz"><h4>Where this phase works</h4><p class="k">Files this phase creates or changes, by part of the relay, from Figma to the agent's side. Hover a box for the list.</p><div class="lanes">${lanes}</div></section>
<section class="viz"><h4>Tasks, sized by their steps</h4><p class="k">Each block is one task; its width is its number of steps and the green fill is how many are ticked. Click to jump.</p><div class="strip">${strip}</div></section>
${doc.sections.map(renderSection).join("\n")}
${pager}`;
  return shell(`${row.id} ${row.title}`, p.file, body);
}

// ---- Overview page --------------------------------------------------------------------------
function overviewPage(p) {
  const { doc } = p;
  const maxSteps = Math.max(...phases.map((x) => x.steps), 1);
  const releases = [...new Set(phases.map((x) => x.row.release))];
  const road = releases
    .map((r) => {
      const ps = phases.filter((x) => x.row.release === r);
      const steps = ps.reduce((a, x) => a + x.steps, 0);
      const cards = ps
        .map((x) => {
          const dots = x.reqs
            .filter((id) => spec.has(id))
            .map(
              (id) =>
                `<span class="dot p-${spec.get(id).prio}" title="${id} · ${esc(spec.get(id).title)}"></span>`
            )
            .join("");
          return `<a class="card ${statusClass(x.row.status)}" href="${x.html}"><span class="id">${esc(x.row.id)}</span><b>${esc(x.row.title)}</b><div class="bar"><i style="width:${(100 * x.steps) / maxSteps}%"></i></div><small>${x.tasks.length} tasks · ${x.steps} steps · ${esc(x.row.status)}</small><div class="dots">${dots}</div></a>`;
        })
        .join("");
      return `<div class="rel"><b>Release ${esc(r)}</b><small>${esc(versions[r] || "")} · ${steps} steps</small>${cards}</div>`;
    })
    .join("");
  const owner = new Map();
  for (const x of phases) for (const id of x.reqs) if (!owner.has(id)) owner.set(id, x);
  const specIds = [...spec.keys()].filter((id) => !id.startsWith("R-X-"));
  const missing = specIds.filter((id) => !owner.has(id));
  const cover = specIds
    .map((id) => {
      const r = spec.get(id);
      const o = owner.get(id);
      return o
        ? `<a class="p-${r.prio}" href="${o.html}" title="${esc(r.title)} → phase ${esc(o.row.id)}">${id.replace(/^R-/, "")}</a>`
        : `<a class="miss" href="${esc(specHref)}#${id}" title="${esc(r.title)}: no phase lists it">${id.replace(/^R-/, "")}</a>`;
    })
    .join("");
  const allSteps = phases.reduce((a, x) => a + x.steps, 0);
  const allDone = phases.reduce((a, x) => a + x.done, 0);
  const allTasks = phases.reduce((a, x) => a + x.tasks.length, 0);
  const goal = doc.sections[0]?.blocks.find((b) => b.includes("<strong>Goal:</strong>")) || "";
  const body = `
<div class="hero"><div class="eyebrow">Figma Design Relay · Plan · Overview</div><h1>${esc(planTitle)}</h1>${goal}
<div class="meta"><span class="chip">${phases.length} phases</span><span class="chip">${allTasks} tasks</span><span class="chip">${allDone} of ${allSteps} steps done</span><span class="chip">${specIds.length - missing.length} of ${specIds.length} requirements placed</span></div>
<div class="sun${allDone === allSteps ? "" : allDone ? " half" : " todo"}" aria-hidden="true"></div></div>
<section class="viz"><h4>The road, release by release</h4><p class="k">Each card is a phase; its bar is its number of steps (the longest phase fills it). Dots are the requirements it builds, coloured by priority.</p><div class="road">${road}</div>
<div class="legend"><span><i style="background:var(--sun)"></i>Must</span><span><i style="background:var(--ink)"></i>Should</span><span><i style="box-shadow:inset 0 0 0 1.5px var(--set)"></i>Could</span><span>Card edge: black not started · red in progress · green done</span></div></section>
<section class="viz"><h4>Every requirement has a home</h4><p class="k">All ${specIds.length} spec requirements (the cross-cutting R-X rules apply everywhere and sit under Global constraints). Click one to open the phase that builds it.${missing.length ? ` ${missing.length} not placed yet: dashed.` : " None is left without a phase."}</p><div class="cover">${cover}</div></section>
${doc.lead.join("\n")}
${doc.sections.map(renderSection).join("\n")}
${pages[1] ? `<div class="pager"><a class="next" href="${pages[1].html}"><small>Start →</small>${esc(`${pages[1].row.id} · ${pages[1].row.title}`)}</a></div>` : ""}`;
  return { html: shell(planTitle, p.file, body), missing };
}

let report = [];
pages.forEach((p, idx) => {
  if (p.file === "00-overview.md") {
    const { html, missing } = overviewPage(p);
    writeFileSync(join(folder, p.html), html);
    report.push(
      `${p.html}: ${phases.length} phases, requirements unplaced: ${missing.length ? missing.join(", ") : "none"}`
    );
  } else {
    writeFileSync(join(folder, p.html), phasePage(p, idx));
    report.push(
      `${p.html}: ${p.tasks.length} tasks, ${p.done}/${p.steps} steps, ${p.reqs.length} reqs`
    );
  }
});
for (const file of skippedFiles) report.push(`skipped ${file} (not in the Phases table)`);
console.log(report.join("\n"));
console.log(
  `spec requirements read: ${spec.size} from ${specMdPath ? basename(specMdPath) : "none"}`
);
