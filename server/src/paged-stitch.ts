/**
 * R7: `get_document` with `fields` keeps today's reply. The plugin pages by the unfiltered size,
 * so a page that filters down to a small reply may still come in parts; the server follows the
 * cursors itself, joins the parts into the whole tree, and the caller filters it as before.
 */
import { isPagedReply, type PagedItem, type PagedReply } from "./fields.js";
import type { BridgeResponse } from "./types.js";

/** The most parts one stitched read follows before it answers in the paged shape instead. */
export const MAX_STITCH_PARTS = 50;

/** What the plugin's stale-cursor refusal says (paged-read.ts, CURSOR_STALE). */
const STALE_TEXT = "the document changed since this cursor";

type TreeNode = { id: string; children?: unknown[] };

/**
 * Puts each item's node at `children[index]` of its parent, in order, and returns the root.
 * @param items - Every part's items, first part first.
 * @returns The whole tree, as an unpaged read returns it.
 * @throws When an item names a parent no earlier item holds.
 */
export function joinParts(items: readonly PagedItem[]): unknown {
  const byId = new Map<string, TreeNode>();
  let root: unknown;
  const register = (node: TreeNode): void => {
    byId.set(node.id, node);
    for (const child of node.children ?? []) register(child as TreeNode);
  };
  for (const item of items) {
    if (item.parentId === null) {
      root = item.node;
    } else {
      const parent = byId.get(item.parentId);
      if (!parent || !Array.isArray(parent.children)) {
        throw new Error(
          `The paged read could not be joined: no layer ${item.parentId} came before its child. Read again without fields.`
        );
      }
      parent.children[item.index] = item.node;
    }
    register(item.node as TreeNode);
  }
  return root;
}

const TOO_MANY_NOTE = `This page is too large to join into one reply: its first ${MAX_STITCH_PARTS} parts are joined here as items, with fields applied to each. Put each node at children[index] of the node whose id is parentId; a node marked split has its children in later items. For the rest, call get_document again with fields and this reply's cursor.`;

/**
 * Reads a whole document through its cursors. An unpaged reply or an error comes back as it is.
 * A stale cursor part-way restarts the read once; a second one is returned as the error.
 * @param send - Sends get_document with the cursor, or none for the start.
 * @returns A response whose data is the whole tree, or past MAX_STITCH_PARTS the joined items
 * in the paged shape with the next cursor and a note.
 */
export async function stitchDocument(
  send: (cursor?: string) => Promise<BridgeResponse>
): Promise<BridgeResponse> {
  let stale: BridgeResponse | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await send();
    if (first.error || !isPagedReply(first.data)) return first;
    const items: PagedItem[] = [...first.data.nodes];
    let cursor = first.data.cursor;
    let last: BridgeResponse = first;
    let parts = 1;
    stale = undefined;
    while (cursor) {
      if (parts >= MAX_STITCH_PARTS) {
        const reply: PagedReply = {
          paged: true,
          rootId: first.data.rootId,
          nodes: items,
          cursor,
          note: TOO_MANY_NOTE,
        };
        return { ...last, data: reply };
      }
      const next = await send(cursor);
      if (next.error?.includes(STALE_TEXT)) {
        stale = next;
        break;
      }
      if (next.error || !isPagedReply(next.data)) return next;
      items.push(...next.data.nodes);
      cursor = next.data.cursor;
      last = next;
      parts++;
    }
    if (!stale) return { ...last, data: joinParts(items) };
  }
  return stale!;
}
