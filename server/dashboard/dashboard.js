import {
  renderActivity,
  renderFiles,
  renderFollowers,
  renderHeader,
  renderReliability,
} from "./render.js";

const POLL_MS = 2_000;
/** Find a control or output region defined by the dashboard's static HTML shell. */
const byId = (id) => document.getElementById(id);
let latest = null;
/** Which reliability window is shown: "session" or "week". */
let reliabilityWindow = "session";
/** The HTML each region last got, so an unchanged poll touches nothing. */
const shown = new Map();

/**
 * Replace a region's HTML only when it changed; a region that is rebuilt on every poll loses
 * the focus, selection and scroll position inside it. Returns whether it was replaced.
 */
function setHtml(id, html) {
  if (shown.get(id) === html) return false;
  shown.set(id, html);
  byId(id).innerHTML = html;
  return true;
}

/** Render the reliability summary and table, keeping a scrolled-over table where it was. */
function drawReliability() {
  const region = byId("reliability");
  const scroller = region.querySelector(".table-scroll");
  const left = scroller ? scroller.scrollLeft : 0;
  if (!setHtml("reliability", renderReliability(latest, reliabilityWindow))) return;
  const next = region.querySelector(".table-scroll");
  if (next && left > 0) next.scrollLeft = left;
}

/** Render the latest successful snapshot using the current failed-call filter. */
function draw() {
  const errorsOnly = byId("errors-only").checked;
  setHtml("header", renderHeader(latest));
  setHtml("files", renderFiles(latest));
  setHtml("activity", renderActivity(latest, { errorsOnly }));
  drawReliability();
  setHtml("followers", renderFollowers(latest));
}

/**
 * Fetch one uncached snapshot and schedule the next attempt after it settles.
 * Preserve the last view on failure; clear the offline banner when any leader answers again.
 */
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

byId("errors-only").addEventListener("change", () => {
  if (latest) draw();
});
// The switch is static HTML, so these listeners are attached once and never replaced.
for (const radio of document.querySelectorAll('input[name="reliability-window"]')) {
  radio.addEventListener("change", () => {
    if (!radio.checked) return;
    reliabilityWindow = radio.value === "week" ? "week" : "session";
    if (latest) draw();
  });
}
poll();
