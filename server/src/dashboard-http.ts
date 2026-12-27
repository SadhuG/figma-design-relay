import { readFile } from "node:fs/promises";
import type http from "node:http";
import { fileURLToPath } from "node:url";
import type { ActivityEntry, FollowerSeen } from "./activity.js";
import type { HistoryWindows } from "./history.js";
import type { FileJobsStatus } from "./jobs.js";
import type { ConnectedFile } from "./types.js";

/** What GET /api/status returns; the dashboard page renders exactly this. */
export interface RelayStatus {
  version: string;
  port: number;
  pid: number;
  startedAt: number;
  now: number;
  files: Array<ConnectedFile & { connectedAt: number; lastCallAt?: number; jobs: FileJobsStatus }>;
  followers: FollowerSeen[];
  activity: ActivityEntry[];
  reliability: HistoryWindows & {
    /** Every job the relay still holds, connected file or not. */
    jobs: Record<"running" | "queued" | "stalled" | "lost", number>;
    /** Why calls are not being saved. */
    historyError?: string;
  };
}

export const STATUS_PATH = "/api/status";

/** server/dashboard/, from src/ under test and from dist/ when built. */
export const DASHBOARD_DIR = new URL("../dashboard/", import.meta.url);

/** The only files the dashboard serves. Never build a path from the URL. */
export const DASHBOARD_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/dashboard.css": { file: "dashboard.css", type: "text/css; charset=utf-8" },
  "/dashboard.js": { file: "dashboard.js", type: "text/javascript; charset=utf-8" },
  "/render.js": { file: "render.js", type: "text/javascript; charset=utf-8" },
};

const COMMON_HEADERS = { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };

export const DASHBOARD_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  ...COMMON_HEADERS,
};

/** The browser serializer for import_html_layers, and dist/html-to-figma.js that holds it. */
export const SERIALIZER_PATH = "/html-to-figma.js";
export const SERIALIZER_FILE = new URL("./html-to-figma.js", import.meta.url);

const FOREIGN_SITE = "The relay dashboard does not answer requests from other websites.";

/**
 * Why a dashboard request is refused, or null to serve it. The page names the files open in
 * Figma, so no other site may read it, DNS rebinding (the attacker's Host) included.
 */
export function refuseDashboardRequest(
  headers: http.IncomingHttpHeaders,
  port: number,
  isApi: boolean
): string | null {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(headers.host ?? "")) {
    return `Open the relay dashboard at http://127.0.0.1:${port}/ — other host names are refused.`;
  }
  const { origin } = headers;
  if (origin !== undefined && !hosts.some((host) => origin === `http://${host}`)) {
    return FOREIGN_SITE;
  }
  const site = headers["sec-fetch-site"] ?? "none";
  return isApi && site !== "same-origin" && site !== "none" ? FOREIGN_SITE : null;
}

/**
 * Answers a GET for the status page, its files, its JSON or the serializer; false for any other
 * path. A page loads the serializer with a script tag, which sends no Origin, so the same guard
 * holds for it.
 */
export async function serveDashboard(
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  port: number,
  status: () => RelayStatus,
  serializer: URL
): Promise<boolean> {
  const isApi = pathname === STATUS_PATH;
  const isSerializer = pathname === SERIALIZER_PATH;
  if (!isApi && !isSerializer && !Object.hasOwn(DASHBOARD_FILES, pathname)) return false;
  const reply = (code: number, body: string | Buffer, type = "text/plain; charset=utf-8") => {
    const headers = isSerializer ? COMMON_HEADERS : DASHBOARD_HEADERS;
    res.writeHead(code, { ...headers, "Content-Type": type });
    res.end(body);
    return true;
  };
  const refusal = refuseDashboardRequest(req.headers, port, isApi);
  if (refusal !== null) {
    const url = `http://127.0.0.1:${port}${SERIALIZER_PATH}`;
    const serializerRefusal = `Load the html-to-figma serializer from ${url} with a <script src> tag, or Playwright's page.addScriptTag({ url: "${url}" }). The relay refuses fetch or XHR from another website, and host names other than 127.0.0.1 and localhost.`;
    return reply(403, isSerializer ? serializerRefusal : refusal);
  }
  if (isApi) return reply(200, JSON.stringify(status()), "application/json");
  const page = DASHBOARD_FILES[pathname];
  try {
    const body = await readFile(isSerializer ? serializer : new URL(page.file, DASHBOARD_DIR));
    return reply(200, body, isSerializer ? "text/javascript; charset=utf-8" : page.type);
  } catch {
    return isSerializer
      ? reply(
          404,
          `The html-to-figma serializer is missing from ${fileURLToPath(serializer)}. Rebuild the server (cd server && bun run build), or re-download the release.`
        )
      : reply(
          500,
          `The dashboard's files are missing from ${fileURLToPath(DASHBOARD_DIR)}. Rebuild the server, or re-download the release.`
        );
  }
}
