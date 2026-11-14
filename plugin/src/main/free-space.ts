/**
 * find_free_space: a spot on a page, or inside a section, where a box of a given size sits clear of
 * the existing top-level layers by a gap. It reads boxes and changes nothing.
 *
 * Nothing here names the `figma` global: the search is a pure function over rectangles, and the
 * tool's lookups come in through `FreeSpaceApi`, so Bun can test both.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FreeSpaceOptions {
  /** Clear space kept around the new box (default 200). */
  gap?: number;
  /** Place as close to this box as possible. */
  near?: Rect;
  /** When two spots are equally close, take the one right of (default) or below. */
  prefer?: "right" | "below";
  /** Stay inside this box (a section). */
  bounds?: Rect;
}

export interface FreeSpace extends Rect {
  /** Set only when `bounds` was given: false when nothing fit and the spot lies outside it. */
  fitsInBounds?: boolean;
}

export const DEFAULT_GAP = 200;
const EPSILON = 1e-9;

interface Candidate {
  x: number;
  y: number;
  kind: "right" | "below" | "anchor";
  distance: number;
}

/**
 * Picks the free spot nearest to `near` (or to the top-left of the occupied cluster).
 * Candidates sit right of and below each occupied box, lined up with its top or left edge, plus the
 * bounds' top-left; a spot counts only when the box, grown by the gap, overlaps nothing.
 * If nothing fits inside `bounds`, the best spot outside it comes back with `fitsInBounds: false`.
 */
export function findFreeSpace(
  occupied: readonly Rect[],
  size: { width: number; height: number },
  opts: FreeSpaceOptions = {}
): FreeSpace {
  const gap = opts.gap ?? DEFAULT_GAP;
  const { width, height } = size;
  const bounds = opts.bounds;
  const fitsIn = (x: number, y: number): boolean =>
    !bounds ||
    (x >= bounds.x - EPSILON &&
      y >= bounds.y - EPSILON &&
      x + width <= bounds.x + bounds.width + EPSILON &&
      y + height <= bounds.y + bounds.height + EPSILON);

  if (occupied.length === 0) {
    const x = bounds ? bounds.x + gap : 0;
    const y = bounds ? bounds.y + gap : 0;
    return bounds ? { x, y, width, height, fitsInBounds: fitsIn(x, y) } : { x, y, width, height };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const o of occupied) {
    minX = Math.min(minX, o.x);
    minY = Math.min(minY, o.y);
    maxRight = Math.max(maxRight, o.x + o.width);
    maxBottom = Math.max(maxBottom, o.y + o.height);
  }

  const distanceTo = (x: number, y: number): number => {
    if (opts.near) {
      const dx = x + width / 2 - (opts.near.x + opts.near.width / 2);
      const dy = y + height / 2 - (opts.near.y + opts.near.height / 2);
      return Math.hypot(dx, dy);
    }
    return Math.hypot(x - minX, y - minY);
  };

  const candidates: Candidate[] = [];
  const add = (x: number, y: number, kind: Candidate["kind"]) =>
    candidates.push({ x, y, kind, distance: distanceTo(x, y) });
  for (const o of occupied) {
    add(o.x + o.width + gap, o.y, "right");
    add(o.x, o.y + o.height + gap, "below");
  }
  if (bounds) add(bounds.x, bounds.y, "anchor");
  // These two always clear everything, so a spot always exists.
  add(maxRight + gap, minY, "right");
  add(minX, maxBottom + gap, "below");

  const preferred = opts.prefer ?? "right";
  const rank = (kind: Candidate["kind"]) => (kind === preferred ? 0 : 1);
  candidates.sort(
    (a, b) => a.distance - b.distance || rank(a.kind) - rank(b.kind) || a.y - b.y || a.x - b.x
  );

  const clear = (x: number, y: number): boolean => {
    for (const o of occupied) {
      if (
        x < o.x + o.width + gap - EPSILON &&
        x + width + gap > o.x + EPSILON &&
        y < o.y + o.height + gap - EPSILON &&
        y + height + gap > o.y + EPSILON
      ) {
        return false;
      }
    }
    return true;
  };

  let outside: Candidate | undefined;
  for (const c of candidates) {
    if (!clear(c.x, c.y)) continue;
    if (fitsIn(c.x, c.y)) {
      return bounds
        ? { x: c.x, y: c.y, width, height, fitsInBounds: true }
        : { x: c.x, y: c.y, width, height };
    }
    outside ??= c;
  }
  // The always-clear candidates guarantee `outside` is set here.
  const c = outside as Candidate;
  return { x: c.x, y: c.y, width, height, fitsInBounds: false };
}

/** The slice of a Figma node this tool reads. */
export interface FreeSpaceNode {
  id: string;
  type: string;
  parent?: FreeSpaceNode | null;
  children?: readonly FreeSpaceNode[];
  absoluteBoundingBox?: Rect | null;
  absoluteRenderBounds?: Rect | null;
  loadAsync?: () => Promise<void>;
}

export interface FreeSpaceApi {
  currentPage: FreeSpaceNode;
  getNodeByIdAsync(id: string): Promise<FreeSpaceNode | null>;
}

export interface FreeSpaceParams {
  pageId?: string;
  sectionId?: string;
  width: number;
  height: number;
  nearNodeId?: string;
  prefer?: "right" | "below";
  gap?: number;
}

export interface FreeSpaceResult extends FreeSpace {
  pageId: string;
  occupiedCount: number;
  /** With sectionId: the section, and the spot in its own coordinates, for a `parentId`. */
  sectionId?: string;
  relativeX?: number;
  relativeY?: number;
}

const pageOf = (node: FreeSpaceNode): FreeSpaceNode | null => {
  let current: FreeSpaceNode | null | undefined = node;
  while (current && current.type !== "PAGE") current = current.parent;
  return current ?? null;
};

const boxOf = (node: FreeSpaceNode): Rect | null =>
  node.absoluteRenderBounds ?? node.absoluteBoundingBox ?? null;

/** Reads the occupied boxes and runs the search. Throws errors that say what to do next. */
export async function findFreeSpaceInFile(
  params: FreeSpaceParams,
  api: FreeSpaceApi
): Promise<FreeSpaceResult> {
  let section: FreeSpaceNode | null = null;
  if (params.sectionId) {
    section = await api.getNodeByIdAsync(params.sectionId);
    if (!section) {
      throw new Error(
        `Section ${params.sectionId} not found in this file. Check the id with get_metadata or get_selection.`
      );
    }
    if (section.type !== "SECTION") {
      throw new Error(
        `${params.sectionId} is a ${section.type}, not a section. Pass a section's id, or omit sectionId to search the page.`
      );
    }
  }

  let page: FreeSpaceNode;
  if (params.pageId) {
    const found = await api.getNodeByIdAsync(params.pageId);
    if (!found) {
      throw new Error(
        `Page ${params.pageId} not found in this file. Check the id with get_document.`
      );
    }
    if (found.type !== "PAGE") {
      throw new Error(
        `${params.pageId} is a ${found.type}, not a page. Pass a page's id from get_document, or use sectionId for a section.`
      );
    }
    page = found;
  } else if (section) {
    page = pageOf(section) ?? api.currentPage;
  } else {
    page = api.currentPage;
  }
  if (section) {
    const sectionPage = pageOf(section);
    if (sectionPage && sectionPage.id !== page.id) {
      throw new Error(
        `Section ${section.id} is on another page than ${page.id}. Omit pageId, or pass the section's own page.`
      );
    }
  }
  // Under dynamic-page access another page has no readable children until it is loaded.
  await page.loadAsync?.();

  let near: Rect | undefined;
  if (params.nearNodeId) {
    const target = await api.getNodeByIdAsync(params.nearNodeId);
    if (!target || target.type === "DOCUMENT") {
      throw new Error(
        `nearNodeId ${params.nearNodeId} not found in this file. Check the id with get_selection or get_metadata.`
      );
    }
    const targetPage = pageOf(target);
    if (!targetPage || targetPage.id !== page.id) {
      throw new Error(
        `nearNodeId ${params.nearNodeId} is on another page than the one searched (${page.id}). Pass a node on the same page, or pass that node's pageId.`
      );
    }
    near = target.absoluteBoundingBox ?? target.absoluteRenderBounds ?? undefined;
    if (!near) {
      throw new Error(
        `nearNodeId ${params.nearNodeId} has no position on the canvas. Pass a layer that is drawn on the page.`
      );
    }
  }

  const container = section ?? page;
  const occupied: Rect[] = [];
  for (const child of container.children ?? []) {
    const box = boxOf(child);
    if (box) occupied.push(box);
  }
  const bounds = section
    ? (section.absoluteBoundingBox ?? section.absoluteRenderBounds ?? undefined)
    : undefined;

  const found = findFreeSpace(
    occupied,
    { width: params.width, height: params.height },
    { gap: params.gap, near, prefer: params.prefer, bounds }
  );
  const result: FreeSpaceResult = { ...found, pageId: page.id, occupiedCount: occupied.length };
  if (section && bounds) {
    result.sectionId = section.id;
    result.relativeX = found.x - bounds.x;
    result.relativeY = found.y - bounds.y;
  }
  return result;
}
