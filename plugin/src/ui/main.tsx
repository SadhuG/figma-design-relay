import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PanelState } from "./panel-state";
import "./fonts.css";
import "./index.css";

const slot = import.meta.env.VITE_FIGMA_DESIGN_RELAY_SLOT;
const version = import.meta.env.VITE_FIGMA_DESIGN_RELAY_VERSION ?? "";
// `||` (not `??`) so an empty build-time value falls back to the default. A custom endpoint must
// also be listed in manifest.json's networkAccess.allowedDomains, or Figma blocks it.
const wsUrl = import.meta.env.VITE_FIGMA_DESIGN_RELAY_WS || "ws://localhost:1994/ws";

const page = document.documentElement;
const root = createRoot(document.getElementById("root")!);
const post = (message: object) => parent.postMessage({ pluginMessage: message }, "*");

const panel = new PanelState({ wsUrl, version, slot }, post, render);

function render() {
  // data-theme wins over Figma's class in index.css; only a dev build ever has an override.
  if (panel.override) page.dataset.theme = panel.override;
  else delete page.dataset.theme;
  root.render(<App panel={panel} slot={slot} version={version} />);
}

window.addEventListener("message", ({ data }) => {
  if (data?.pluginMessage) panel.onPluginMessage(data.pluginMessage);
});
// Figma changes the class on <html> when the user switches its theme.
new MutationObserver(render).observe(page, { attributes: true, attributeFilter: ["class"] });
render();
// The main thread reads its stored state asynchronously, so ask for it.
post({ type: "request-ui-state" });
