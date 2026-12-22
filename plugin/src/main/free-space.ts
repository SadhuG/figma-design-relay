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

/**
 * The most spots beside layers one search tries, nearest first. A page of 10,000 top-level layers
 * offers 20,000; trying each against every layer froze Figma. Past this many, the always-clear
 * spots past the content's right and bottom edges answer.
 */
export const MAX_CANDIDATES = 1000;

/**
 * In a section, the nearest this many layer edges on each axis make corners to try (at most
 * 100 × 100 spots), so a section of thousands of layers stays quick.
 */
const MAX_CORNER_EDGES = 100;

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
 * Only the MAX_CANDIDATES nearest spots beside layers are tried, each against the layers whose
 * left edge could reach it, so 10,000 top-level layers take milliseconds; past them, the spots
 * past the content's right and bottom edges, which are always clear, answer.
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
    if (!bounds) return { x: 0, y: 0, width, height };
    const x = bounds.x + gap;
    const y = bounds.y + gap;
    if (fitsIn(x, y)) return { x, y, width, height, fitsInBounds: true };
    // Nothing to keep clear of: the gap is only a margin, so drop it before giving up.
    if (fitsIn(bounds.x, bounds.y)) {
      return { x: bounds.x, y: bounds.y, width, height, fitsInBounds: true };
    }
    return { x, y, width, height, fitsInBounds: false };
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

  const preferred = opts.prefer ?? "right";
  const rank = (kind: Candidate["kind"]) => (kind === preferred ? 0 : 1);
  const order = (a: Candidate, b: Candidate) =>
    a.distance - b.distance || rank(a.kind) - rank(b.kind) || a.y - b.y || a.x - b.x;
  const at = (x: number, y: number, kind: Candidate["kind"]): Candidate => ({
    x,
    y,
    kind,
    distance: distanceTo(x, y),
  });

  /**
   * The spots to try with clear space `g`: beside each layer, and (in bounds) the bounds' corner
   * and the corners two layers' edges make together (one's right edge with another's bottom
   * edge, or the bounds' own edges), which is where a box fits between obstacles.
   */
  const candidatesFor = (g: number): Candidate[] => {
    const besideLayers: Candidate[] = [];
    for (const o of occupied) {
      besideLayers.push(at(o.x + o.width + g, o.y, "right"));
      besideLayers.push(at(o.x, o.y + o.height + g, "below"));
    }
    besideLayers.sort(order);
    // Only the nearest spots are tried, so a crowded page stays quick; the ones below always are.
    const candidates = besideLayers.slice(0, MAX_CANDIDATES);
    if (bounds) {
      candidates.push(at(bounds.x, bounds.y, "anchor"));
      const inX = (x: number) =>
        x >= bounds.x - EPSILON && x + width <= bounds.x + bounds.width + EPSILON;
      const inY = (y: number) =>
        y >= bounds.y - EPSILON && y + height <= bounds.y + bounds.height + EPSILON;
      const nearest = (values: number[]) =>
        [...new Set(values)].sort((a, b) => a - b).slice(0, MAX_CORNER_EDGES);
      const xs = nearest([bounds.x, ...occupied.map((o) => o.x + o.width + g)].filter(inX));
      const ys = nearest([bounds.y, ...occupied.map((o) => o.y + o.height + g)].filter(inY));
      for (const x of xs) for (const y of ys) candidates.push(at(x, y, "anchor"));
    }
    // These two always clear everything, so a spot always exists.
    candidates.push(at(maxRight + g, minY, "right"));
    candidates.push(at(minX, maxBottom + g, "below"));
    return candidates.sort(order);
  };

  // Layers by left edge, so a check looks only at those whose left edge could reach the box.
  const byX = [...occupied].sort((a, b) => a.x - b.x);
  let widest = 0;
  for (const o of byX) widest = Math.max(widest, o.width);
  /** The first layer in `byX` whose left edge is at or past `x`. */
  const firstFrom = (x: number): number => {
    let lo = 0;
    let hi = byX.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byX[mid].x < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const clear = (x: number, y: number, g: number): boolean => {
    // A layer whose left edge is further left than this cannot reach the box, gap included.
    const from = firstFrom(x - g - widest - 1);
    for (let i = from; i < byX.length; i++) {
      const o = byX[i];
      if (o.x >= x + width + g) break;
      if (
        x < o.x + o.width + g - EPSILON &&
        x + width + g > o.x + EPSILON &&
        y < o.y + o.height + g - EPSILON &&
        y + height + g > o.y + EPSILON
      ) {
        return false;
      }
    }
    return true;
  };

  /** The nearest clear spot inside the bounds with clear space `g`, and the nearest outside. */
  const search = (g: number): { inside?: Candidate; outside?: Candidate } => {
    let outside: Candidate | undefined;
    for (const c of candidatesFor(g)) {
      if (!clear(c.x, c.y, g)) continue;
      if (fitsIn(c.x, c.y)) return { inside: c, outside };
      outside ??= c;
    }
    return { outside };
  };

  /**
   * A complete search inside the bounds with clear space `g`, for when the capped candidates
   * found nothing: any spot that fits can slide up until it meets a layer's bottom edge (plus
   * the gap) or the bounds' top, so each such y is tried, and at each the leftmost x clear of
   * the layers in that band. Finds a fit whenever one exists, the topmost first.
   */
  const sweep = (g: number): { x: number; y: number } | undefined => {
    if (!bounds) return undefined;
    const right = bounds.x + bounds.width;
    const bottom = bounds.y + bounds.height;
    const ys = [...new Set([bounds.y, ...occupied.map((o) => o.y + o.height + g)])]
      .filter((y) => y >= bounds.y - EPSILON && y + height <= bottom + EPSILON)
      .sort((a, b) => a - b);
    // A sweep line moving down: layers join the band once their top is above the box's bottom
    // (gap included) and leave once their bottom (gap included) is above the box's top. Each is
    // sorted once; the band's blocked x-intervals stay sorted as layers join and leave.
    type Blocked = { from: number; to: number };
    const intervals: Blocked[] = occupied.map((o) => ({
      from: o.x - g - width,
      to: o.x + o.width + g,
    }));
    const byTop = occupied.map((_, i) => i).sort((a, b) => occupied[a].y - occupied[b].y);
    const bottomOf = (i: number) => occupied[i].y + occupied[i].height + g;
    const byBottom = occupied.map((_, i) => i).sort((a, b) => bottomOf(a) - bottomOf(b));
    const band: Blocked[] = [];
    /** The first place in `band` whose `from` is at or past `from`. */
    const placeOf = (from: number): number => {
      let lo = 0;
      let hi = band.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (band[mid].from < from) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const joined = new Uint8Array(occupied.length);
    let nextTop = 0;
    let nextBottom = 0;
    for (const y of ys) {
      while (nextTop < byTop.length && occupied[byTop[nextTop]].y < y + height + g - EPSILON) {
        const i = byTop[nextTop++];
        band.splice(placeOf(intervals[i].from), 0, intervals[i]);
        joined[i] = 1;
      }
      while (nextBottom < byBottom.length && bottomOf(byBottom[nextBottom]) - EPSILON <= y) {
        const i = byBottom[nextBottom++];
        if (!joined[i]) continue;
        joined[i] = 0;
        for (let at = placeOf(intervals[i].from); at < band.length; at++) {
          if (band[at] === intervals[i]) {
            band.splice(at, 1);
            break;
          }
        }
      }
      // The leftmost x in no open interval of the band; past the right edge, this row is full.
      let x = bounds.x;
      for (const { from, to } of band) {
        if (from >= x - EPSILON || x + width > right + EPSILON) break;
        if (to > x) x = to;
      }
      if (x + width <= right + EPSILON && clear(x, y, g)) return { x, y };
    }
    return undefined;
  };

  const found = search(gap);
  // In a section, the gap is a margin: a box that only fits touching its neighbours goes there
  // rather than outside the section. Before giving up, the complete sweep looks for any fit,
  // with the gap and then without it.
  const inside =
    found.inside ??
    (bounds ? (sweep(gap) ?? (gap > 0 ? (search(0).inside ?? sweep(0)) : undefined)) : undefined);
  if (inside) {
    return bounds
      ? { x: inside.x, y: inside.y, width, height, fitsInBounds: true }
      : { x: inside.x, y: inside.y, width, height };
  }
  // The always-clear candidates guarantee `outside` is set here.
  const c = found.outside as Candidate;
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

  let found = findFreeSpace(
    occupied,
    { width: params.width, height: params.height },
    { gap: params.gap, near, prefer: params.prefer, bounds }
  );
  // Nothing fits in the section: the spot outside it lands on the page, so it must clear the
  // page's own layers (the section among them), not just the section's children. Searched
  // near the section (or near nearNodeId when given).
  if (section && bounds && found.fitsInBounds === false) {
    const onPage: Rect[] = [];
    for (const child of page.children ?? []) {
      const box = boxOf(child);
      if (box) onPage.push(box);
    }
    const outside = findFreeSpace(
      onPage,
      { width: params.width, height: params.height },
      { gap: params.gap, near: near ?? bounds, prefer: params.prefer }
    );
    found = {
      x: outside.x,
      y: outside.y,
      width: outside.width,
      height: outside.height,
      fitsInBounds: false,
    };
  }
  const result: FreeSpaceResult = { ...found, pageId: page.id, occupiedCount: occupied.length };
  if (section && bounds) {
    result.sectionId = section.id;
    result.relativeX = found.x - bounds.x;
    result.relativeY = found.y - bounds.y;
  }
  return result;
}
