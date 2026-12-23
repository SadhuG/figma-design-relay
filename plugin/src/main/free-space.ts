/**
 * find_free_space: a spot on a page, or inside a section, where a box of a given size sits clear of
 * the existing top-level layers by a gap. It reads boxes and changes nothing.
 */
import { fail } from "./util";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Size = Pick<Rect, "width" | "height">;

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

/** The most spots beside layers one search tries: a page of 10,000 layers offers 20,000. */
export const MAX_CANDIDATES = 1000;

/** In a section, the nearest this many layer edges on each axis make corners to try. */
const MAX_CORNER_EDGES = 100;

interface Spot {
  x: number;
  y: number;
}
type Candidate = Spot & { kind: "right" | "below" | "anchor"; distance: number };

/**
 * Picks the clear spot nearest to `near` (or to the top-left of the occupied cluster), among the
 * nearest ones right of and below each layer. In `bounds`, the corners layers' edges make together
 * are tried too, and a complete sweep looks for any fit before giving up.
 */
export function findFreeSpace(
  occupied: readonly Rect[],
  { width, height }: Size,
  { gap = DEFAULT_GAP, near, prefer = "right", bounds }: FreeSpaceOptions = {}
): FreeSpace {
  const fitsX = (x: number) =>
    !bounds || (x >= bounds.x - EPSILON && x + width <= bounds.x + bounds.width + EPSILON);
  const fitsY = (y: number) =>
    !bounds || (y >= bounds.y - EPSILON && y + height <= bounds.y + bounds.height + EPSILON);
  const fits = ({ x, y }: Spot) => fitsX(x) && fitsY(y);
  const place = (spot: Spot): FreeSpace => {
    const { x, y } = spot;
    return { x, y, width, height, ...(bounds ? { fitsInBounds: fits(spot) } : {}) };
  };

  if (occupied.length === 0) {
    if (!bounds) return place({ x: 0, y: 0 });
    // Nothing to keep clear of: the gap is only a margin, so drop it before giving up.
    const inset = { x: bounds.x + gap, y: bounds.y + gap };
    return place(!fits(inset) && fits(bounds) ? bounds : inset);
  }

  const extreme = (pick: (...values: number[]) => number, of: (o: Rect) => number) =>
    occupied.reduce((found, o) => pick(found, of(o)), of(occupied[0]));
  const left = extreme(Math.min, (o) => o.x);
  const top = extreme(Math.min, (o) => o.y);
  const right = extreme(Math.max, (o) => o.x + o.width);
  const bottom = extreme(Math.max, (o) => o.y + o.height);
  const widest = extreme(Math.max, (o) => o.width);

  const at = (x: number, y: number, kind: Candidate["kind"]): Candidate => ({
    x,
    y,
    kind,
    distance: near
      ? Math.hypot(
          x + width / 2 - (near.x + near.width / 2),
          y + height / 2 - (near.y + near.height / 2)
        )
      : Math.hypot(x - left, y - top),
  });
  const order = (a: Candidate, b: Candidate) =>
    a.distance - b.distance ||
    Number(b.kind === prefer) - Number(a.kind === prefer) ||
    a.y - b.y ||
    a.x - b.x;

  /** The spots to try with clear space `g`, nearest first. */
  const candidatesFor = (g: number): Candidate[] => {
    const candidates = occupied
      .flatMap((o) => [at(o.x + o.width + g, o.y, "right"), at(o.x, o.y + o.height + g, "below")])
      .sort(order)
      .slice(0, MAX_CANDIDATES);
    if (bounds) {
      const nearest = (values: number[], fit: (value: number) => boolean) =>
        [...new Set(values.filter(fit))].sort((a, b) => a - b).slice(0, MAX_CORNER_EDGES);
      const xs = nearest([bounds.x, ...occupied.map((o) => o.x + o.width + g)], fitsX);
      const ys = nearest([bounds.y, ...occupied.map((o) => o.y + o.height + g)], fitsY);
      candidates.push(at(bounds.x, bounds.y, "anchor"));
      for (const x of xs) for (const y of ys) candidates.push(at(x, y, "anchor"));
    }
    // These two always clear everything, so a spot always exists.
    candidates.push(at(right + g, top, "right"), at(left, bottom + g, "below"));
    return candidates.sort(order);
  };

  // Layers by left edge, so a check looks only at those that could reach the box.
  const byLeft = [...occupied].sort((a, b) => a.x - b.x);
  const isClear = ({ x, y }: Spot, g: number): boolean => {
    let i = 0;
    for (let end = byLeft.length; i < end;) {
      const middle = (i + end) >> 1;
      if (byLeft[middle].x < x - g - widest - 1) i = middle + 1;
      else end = middle;
    }
    for (; i < byLeft.length && byLeft[i].x < x + width + g; i++) {
      const o = byLeft[i];
      const hits =
        x < o.x + o.width + g - EPSILON &&
        x + width + g > o.x + EPSILON &&
        y < o.y + o.height + g - EPSILON &&
        y + height + g > o.y + EPSILON;
      if (hits) return false;
    }
    return true;
  };

  const bottomOf = (o: Rect) => o.y + o.height;

  /**
   * The topmost fit in the bounds, if there is any: a spot that fits can slide up until it meets
   * a layer's bottom edge or the bounds' top, so each such y is tried, moving down, with the
   * layers crossing that row.
   */
  const sweep = (area: Rect, g: number): Spot | undefined => {
    const byTop = [...occupied].sort((a, b) => a.y - b.y);
    const rows = new Set([area.y, ...occupied.map((o) => o.y + o.height + g)].filter(fitsY));
    const byBottom = [...occupied].sort((a, b) => bottomOf(a) - bottomOf(b));
    const crossing: Rect[] = [];
    let next = 0;
    let gone = 0;
    for (const y of [...rows].sort((a, b) => a - b)) {
      for (; next < byTop.length && byTop[next].y < y + height + g - EPSILON; next++) {
        const layer = byTop[next];
        const at = crossing.findIndex((o) => o.x > layer.x);
        crossing.splice(at < 0 ? crossing.length : at, 0, layer);
      }
      for (; gone < byBottom.length && bottomOf(byBottom[gone]) + g - EPSILON <= y; gone++) {
        crossing.splice(crossing.indexOf(byBottom[gone]), 1);
      }
      let { x } = area;
      for (const o of crossing) {
        if (o.x - g - width >= x - EPSILON || !fitsX(x)) break;
        x = Math.max(x, o.x + o.width + g);
      }
      if (fitsX(x) && isClear({ x, y }, g)) return { x, y };
    }
    return undefined;
  };

  const candidates = candidatesFor(gap);
  const inside =
    candidates.find((spot) => fits(spot) && isClear(spot, gap)) ??
    // A box that only fits touching its neighbours goes there rather than outside the section.
    (bounds &&
      (sweep(bounds, gap) ??
        candidatesFor(0).find((spot) => fits(spot) && isClear(spot, 0)) ??
        sweep(bounds, 0)));
  return place(inside ?? candidates.find((spot) => isClear(spot, gap))!);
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

export interface FreeSpaceParams extends Size, Pick<FreeSpaceOptions, "prefer" | "gap"> {
  pageId?: string;
  sectionId?: string;
  nearNodeId?: string;
}

export interface FreeSpaceResult extends FreeSpace {
  pageId: string;
  occupiedCount: number;
  /** With sectionId: the section, and the spot in its own coordinates, for a `parentId`. */
  sectionId?: string;
  relativeX?: number;
  relativeY?: number;
}

const pageOf = (node: FreeSpaceNode): FreeSpaceNode | undefined => {
  let current: FreeSpaceNode | null | undefined = node;
  while (current && current.type !== "PAGE") current = current.parent;
  return current ?? undefined;
};

const layersIn = ({ children = [] }: FreeSpaceNode): Rect[] =>
  children.flatMap((child) => child.absoluteRenderBounds ?? child.absoluteBoundingBox ?? []);

const positionOf = (node: FreeSpaceNode): Rect | undefined =>
  node.absoluteBoundingBox ?? node.absoluteRenderBounds ?? undefined;

/** Reads the occupied boxes and runs the search. Throws errors that say what to do next. */
export async function findFreeSpaceInFile(
  { pageId, sectionId, nearNodeId, width, height, prefer, gap }: FreeSpaceParams,
  api: FreeSpaceApi
): Promise<FreeSpaceResult> {
  const section = sectionId ? await api.getNodeByIdAsync(sectionId) : undefined;
  if (section === null) {
    fail(
      `Section ${sectionId} not found in this file. Check the id with get_metadata or get_selection.`
    );
  }
  if (section && section.type !== "SECTION") {
    fail(
      `${sectionId} is a ${section.type}, not a section. Pass a section's id, or omit sectionId to search the page.`
    );
  }
  const sectionPage = section ? pageOf(section) : undefined;
  const page = pageId ? await api.getNodeByIdAsync(pageId) : (sectionPage ?? api.currentPage);
  if (!page) {
    return fail(`Page ${pageId} not found in this file. Check the id with get_document.`);
  }
  if (page.type !== "PAGE" && pageId) {
    fail(
      `${pageId} is a ${page.type}, not a page. Pass a page's id from get_document, or use sectionId for a section.`
    );
  }
  if (section && sectionPage && sectionPage.id !== page.id) {
    fail(
      `Section ${section.id} is on another page than ${page.id}. Omit pageId, or pass the section's own page.`
    );
  }
  // Under dynamic-page access another page has no readable children until it is loaded.
  await page.loadAsync?.();

  let near: Rect | undefined;
  if (nearNodeId) {
    const target = await api.getNodeByIdAsync(nearNodeId);
    if (!target || target.type === "DOCUMENT") {
      return fail(
        `nearNodeId ${nearNodeId} not found in this file. Check the id with get_selection or get_metadata.`
      );
    }
    if (pageOf(target)?.id !== page.id) {
      fail(
        `nearNodeId ${nearNodeId} is on another page than the one searched (${page.id}). Pass a node on the same page, or pass that node's pageId.`
      );
    }
    near =
      positionOf(target) ??
      fail(
        `nearNodeId ${nearNodeId} has no position on the canvas. Pass a layer that is drawn on the page.`
      );
  }

  const size = { width, height };
  const occupied = layersIn(section ?? page);
  const bounds = section ? positionOf(section) : undefined;
  let found = findFreeSpace(occupied, size, { gap, near, prefer, bounds });
  if (bounds && !found.fitsInBounds) {
    // The spot outside the section lands on the page, so it must clear the page's own layers.
    const outside = findFreeSpace(layersIn(page), size, { gap, near: near ?? bounds, prefer });
    found = { ...outside, fitsInBounds: false };
  }
  return {
    ...found,
    pageId: page.id,
    occupiedCount: occupied.length,
    ...(section && bounds
      ? {
          sectionId: section.id,
          relativeX: found.x - bounds.x,
          relativeY: found.y - bounds.y,
        }
      : {}),
  };
}
