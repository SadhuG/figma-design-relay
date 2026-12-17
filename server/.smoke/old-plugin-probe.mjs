// Connects to a relay exactly as the 0.11.1 plugin's panel does (its WebSocket URL has no
// pluginVersion or build), stays connected for HOLD_MS, then closes. Requests are not answered.
import { createRequire } from "node:module";
const [serverDir, port, holdMs = "20000"] = process.argv.slice(2);
const require = createRequire(`${serverDir}/package.json`);
const WebSocket = require("ws");
const qs = new URLSearchParams({
  fileKey: "unsaved-oldplugin-probe",
  fileName: "Old plugin probe",
  editorType: "figma",
  relayStatus: "1",
});
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${qs}`);
ws.on("open", () => console.log("old-plugin probe connected"));
ws.on("message", (m) => console.log("message from relay:", String(m).slice(0, 200)));
ws.on("close", (code) => console.log("closed", code));
ws.on("error", (e) => console.log("error", e.message));
setTimeout(() => ws.close(), Number(holdMs));
