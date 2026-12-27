export type ExportFormat = "PNG" | "SVG" | "JPG" | "PDF";

/** An MCP tool result's content blocks. */
export type ContentBlock =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A type alias, not an interface: only an alias gets the index signature the MCP SDK needs. */
export type ToolResult = { content: ContentBlock[]; isError?: boolean };

/** Formats MCP clients render inline. Support for SVG and PDF varies, so they stay text. */
const IMAGE_MIME_TYPES: Partial<Record<ExportFormat, string>> = {
  PNG: "image/png",
  JPG: "image/jpeg",
};

export const textBlock = (text: string): ContentBlock => ({ type: "text", text });
export const textResult = (text: string): ToolResult => ({ content: [textBlock(text)] });
export const errorResult = (text: string): ToolResult => ({ ...textResult(text), isError: true });

/** An image block, or null when the format is not rendered inline. */
export function imageBlock(base64: string, format: ExportFormat): ContentBlock | null {
  const mimeType = IMAGE_MIME_TYPES[format];
  return mimeType && base64 !== "" ? { type: "image", data: base64, mimeType } : null;
}

/** Append the file-lookup notice, when the relay used a different file than the key named. */
export const appendNotice = (content: ContentBlock[], notice?: string): ContentBlock[] =>
  notice ? [...content, textBlock(notice)] : content;

/** Remembers the first notice among several calls to one tool, for `appendNotice`. */
export function noticeCollector() {
  const collector = {
    notice: undefined as string | undefined,
    note<T extends { notice?: string }>(resp: T): T {
      collector.notice ??= resp.notice;
      return resp;
    },
  };
  return collector;
}
