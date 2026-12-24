import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExportFormat } from "./content.js";
import type { FileSender } from "./same-file.js";
import { compact, errorText } from "./types.js";
import { replaceWorkspaceFile, resolveWorkspacePath } from "./workspace-path.js";

const FORMATS: Partial<Record<string, ExportFormat>> = {
  ".png": "PNG",
  ".svg": "SVG",
  ".jpg": "JPG",
  ".jpeg": "JPG",
  ".pdf": "PDF",
};

/** Write a new file and its folders. False when the name is taken: nothing is overwritten. */
export async function writeNewFile(file: string, bytes: Uint8Array): Promise<boolean> {
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(file, bytes, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/** Write one fitted screenshot under the first free name: `-2`, `-3` and so on when taken. */
export async function writeScreenshotFile(file: string, bytes: Uint8Array): Promise<string> {
  const { dir, name, ext } = path.parse(file);
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const candidate = attempt === 1 ? file : path.join(dir, `${name}-${attempt}${ext}`);
    const safe = await resolveWorkspacePath(process.cwd(), candidate, "screenshot file");
    if (await writeNewFile(safe, bytes)) return safe;
  }
  throw new Error(`Every numbered name for ${file} is already taken.`);
}

interface ScreenshotSettings {
  format?: ExportFormat;
  scale?: number;
  clip?: boolean;
}

export interface ScreenshotItem extends ScreenshotSettings {
  nodeId: string;
  outputPath: string;
  /** Replace a file already there instead of failing. */
  overwrite?: boolean;
}

interface SavedScreenshot {
  index: number;
  nodeId: string;
  nodeName?: string;
  outputPath: string;
  format?: ExportFormat;
  width?: number;
  height?: number;
  bytesWritten?: number;
  success: boolean;
  error?: string;
}

const EXPORT_FIELDS = {
  nodeId: "string",
  nodeName: "string",
  base64: "string",
  width: "number",
  height: "number",
};

function firstExport(data: unknown) {
  if (!data || typeof data !== "object") {
    throw new Error("Invalid screenshot response from plugin");
  }
  const { exports } = data as { exports?: unknown };
  if (!Array.isArray(exports) || exports.length === 0) {
    throw new Error("No screenshot export returned by plugin");
  }
  const [first] = exports;
  if (Object.entries(EXPORT_FIELDS).some(([key, type]) => typeof first?.[key] !== type)) {
    throw new Error("Malformed screenshot export payload");
  }
  return first as Record<"nodeId" | "nodeName" | "base64", string> &
    Record<"width" | "height", number>;
}

/** Export one node after another into files. A failed item is reported and the rest go on. */
export async function executeSaveScreenshots(
  sender: FileSender,
  items: ScreenshotItem[],
  defaults: ScreenshotSettings = {}
) {
  const save = async (item: ScreenshotItem, index: number): Promise<SavedScreenshot> => {
    let { nodeId, outputPath } = item;
    try {
      outputPath = await resolveWorkspacePath(process.cwd(), outputPath, "outputPath");
      const asked = item.format ?? defaults.format;
      const named = FORMATS[path.extname(outputPath).toLowerCase()];
      if (asked && named && asked !== named) {
        throw new Error(`format ${asked} conflicts with outputPath extension (${named})`);
      }
      const format = asked ?? named ?? "PNG";
      const scale = item.scale ?? defaults.scale;
      const resp = await sender.sendWithParams(
        "get_screenshot",
        [nodeId],
        compact({
          format,
          scale: scale && scale > 0 ? scale : undefined,
          clip: item.clip ?? defaults.clip,
        })
      );
      if (resp.error) throw new Error(resp.error);
      const { base64, ...shot } = firstExport(resp.data);
      const bytes = Buffer.from(base64, "base64");
      // The export can take minutes: check the path again before creating anything.
      await resolveWorkspacePath(process.cwd(), outputPath, "outputPath");
      if (item.overwrite) {
        await replaceWorkspaceFile(process.cwd(), outputPath, bytes);
      } else if (!(await writeNewFile(outputPath, bytes))) {
        throw new Error(
          `File already exists at outputPath: ${outputPath}. Pass overwrite: true to replace it.`
        );
      }
      return {
        index,
        nodeId: shot.nodeId,
        nodeName: shot.nodeName,
        outputPath,
        format,
        width: shot.width,
        height: shot.height,
        bytesWritten: bytes.length,
        success: true,
      };
    } catch (err) {
      return { index, nodeId, outputPath, success: false, error: errorText(err) };
    }
  };
  const results: SavedScreenshot[] = [];
  for (const [index, item] of items.entries()) results.push(await save(item, index));
  const succeeded = results.filter(({ success }) => success).length;
  const failed = results.length - succeeded;
  return { total: results.length, succeeded, failed, hasErrors: failed > 0, results };
}
