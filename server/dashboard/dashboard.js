import * as page from "./render.js";

const POLL_MS = 2_000;
const byId = (id) => document.getElementById(id);
let latest = null;
/** Which reliability window is shown: "session" or "week". */
let reliabilityWindow = "session";
/** The HTML each region last got. */
const shown = new Map();

/** Replace a region only when it changed: a rebuilt one loses its focus, selection and scroll. */
function setHtml(id, html) {
  if (shown.get(id) === html) return;
  shown.set(id, html);
  const left = byId(id).querySelector(".table-scroll")?.scrollLeft ?? 0;
  byId(id).innerHTML = html;
  const scroller = byId(id).querySelector(".table-scroll");
  if (scroller && left > 0) scroller.scrollLeft = left;
}

function draw() {
  if (!latest) return;
  setHtml("header", page.renderHeader(latest));
  setHtml("files", page.renderFiles(latest));
  setHtml("activity", page.renderActivity(latest, { errorsOnly: byId("errors-only").checked }));
  setHtml("reliability", page.renderReliability(latest, reliabilityWindow));
  setHtml("followers", page.renderFollowers(latest));
}

/** One snapshot at a time. A failure keeps the last view under the offline banner. */
async function poll() {
  try {
    const res = await fetch("/api/status", { cache: "no-store" });
    if (!res.ok) throw new Error(`Relay answered ${res.status}`);
    latest = await res.json();
    byId("offline").hidden = true;
    draw();
  } catch {
    byId("offline").hidden = false;
  } finally {
    setTimeout(poll, POLL_MS);
  }
}

byId("errors-only").addEventListener("change", draw);
for (const radio of document.querySelectorAll('input[name="reliability-window"]')) {
  radio.addEventListener("change", () => {
    if (!radio.checked) return;
    reliabilityWindow = radio.value;
    draw();
  });
}
poll();
