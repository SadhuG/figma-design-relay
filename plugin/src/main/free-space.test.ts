import { describe, expect, test } from "bun:test";
import { CAPABILITIES, assertEditorSupports } from "./capabilities";
import { findFreeSpace, findFreeSpaceInFile, type FreeSpaceNode, type Rect } from "./free-space";
import { isEditingRequest } from "./undo";

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

/** Strict overlap of `a` grown by `gap` with `b`. */
const tooClose = (a: Rect, b: Rect, gap: number): boolean =>
  a.x < b.x + b.width + gap - 1e-9 &&
  a.x + a.width + gap > b.x + 1e-9 &&
  a.y < b.y + b.height + gap - 1e-9 &&
  a.y + a.height + gap > b.y + 1e-9;

describe("findFreeSpace in a crowded section", () => {
  test("a box that fits between two obstacles with no gap is found there", () => {
    // A 10×10 section with an L of boxes at its origin: the 4×4 fits at (2,2) touching both.
    const obstacles = [rect(0, 0, 2, 8), rect(0, 0, 8, 2)];
    const placed = findFreeSpace(
      obstacles,
      { width: 4, height: 4 },
      { bounds: rect(0, 0, 10, 10) }
    );
    expect(placed.fitsInBounds).toBe(true);
    for (const o of obstacles) expect(tooClose(placed, o, 0)).toBe(false);
    expect(placed.x + 4).toBeLessThanOrEqual(10);
    expect(placed.y + 4).toBeLessThanOrEqual(10);
  });

  test("the gap is kept when it fits, at a corner two obstacles make", () => {
    const obstacles = [rect(0, 0, 20, 300), rect(0, 0, 300, 20)];
    const placed = findFreeSpace(
      obstacles,
      { width: 100, height: 100 },
      { bounds: rect(0, 0, 300, 300), gap: 50 }
    );
    expect(placed).toMatchObject({ x: 70, y: 70, fitsInBounds: true });
  });

  test("a fit the capped corner list misses is still found (1000×1000, 300×300, 110 tiny layers)", () => {
    // Two bands leave a 310×310 hole at the bottom right. 110 tiny layers inside the bands
    // give 110 nearer edges on each axis, so the hole's edges (690) fall past the corner cap.
    const bands = [rect(0, 0, 1000, 690), rect(0, 0, 690, 1000)];
    const tiny = Array.from({ length: 110 }, (_, i) => rect(i * 6, i * 6, 1, 1));
    const obstacles = [...bands, ...tiny];
    const placed = findFreeSpace(
      obstacles,
      { width: 300, height: 300 },
      {
        bounds: rect(0, 0, 1000, 1000),
      }
    );
    expect(placed.fitsInBounds).toBe(true);
    for (const o of obstacles) expect(tooClose(placed, o, 0)).toBe(false);
    expect(placed.x + 300).toBeLessThanOrEqual(1000);
    expect(placed.y + 300).toBeLessThanOrEqual(1000);
  });

  test("the sweep keeps the gap when the gap fits", () => {
    // A 600×600 hole: with gap 50 the box fits 50 px past the bands' edges, which the capped
    // corner list drops behind the tiny layers' nearer edges.
    const bands = [rect(0, 0, 1000, 400), rect(0, 0, 400, 1000)];
    const tiny = Array.from({ length: 110 }, (_, i) => rect(i * 3, i * 3, 1, 1));
    const obstacles = [...bands, ...tiny];
    const placed = findFreeSpace(
      obstacles,
      { width: 300, height: 300 },
      {
        bounds: rect(0, 0, 1000, 1000),
        gap: 50,
      }
    );
    expect(placed.fitsInBounds).toBe(true);
    for (const o of obstacles) expect(tooClose(placed, o, 50)).toBe(false);
  });

  test("a full section of 3,000 layers with no room answers quickly", () => {
    const tiles = Array.from({ length: 3000 }, (_, i) =>
      rect((i % 60) * 10, Math.floor(i / 60) * 10, 9, 9)
    );
    const started = performance.now();
    const placed = findFreeSpace(
      tiles,
      { width: 50, height: 50 },
      {
        bounds: rect(0, 0, 600, 500),
      }
    );
    expect(placed.fitsInBounds).toBe(false);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("10,000 staggered, overlapping layers filling a section answer in well under a second", () => {
    // Rows of 50 overlapping 250×300 layers, each a little lower than the last, so every layer
    // has its own bottom edge (10,000 rows for the sweep) and no box fits anywhere.
    const layers = Array.from({ length: 10_000 }, (_, i) =>
      rect((i % 50) * 200, Math.floor(i / 50) * 50 + (i % 50) * 0.5, 250, 300)
    );
    const bounds = rect(0, 0, 10_000, 10_000);
    const started = performance.now();
    const placed = findFreeSpace(layers, { width: 100, height: 100 }, { bounds });
    const took = performance.now() - started;
    expect(placed.fitsInBounds).toBe(false);
    expect(took).toBeLessThan(1000);
  });

  test("the sweep still finds the one hole left in a dense section", () => {
    // The same rows with a 400×400 hole cut out near the bottom right.
    const hole = rect(9200, 9200, 400, 400);
    const overlaps = (a: Rect, b: Rect) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
    const layers = Array.from({ length: 10_000 }, (_, i) =>
      rect((i % 50) * 200, Math.floor(i / 50) * 50 + (i % 50) * 0.5, 250, 300)
    ).filter((layer) => !overlaps(layer, hole));
    const started = performance.now();
    const placed = findFreeSpace(
      layers,
      { width: 100, height: 100 },
      {
        bounds: rect(0, 0, 10_000, 10_000),
      }
    );
    expect(performance.now() - started).toBeLessThan(1000);
    expect(placed.fitsInBounds).toBe(true);
    for (const layer of layers) expect(tooClose(placed, layer, 0)).toBe(false);
  });

  test("a section with no room at any gap still says so", () => {
    const placed = findFreeSpace(
      [rect(0, 0, 8, 8)],
      { width: 4, height: 4 },
      {
        bounds: rect(0, 0, 10, 10),
      }
    );
    expect(placed.fitsInBounds).toBe(false);
  });
});

describe("findFreeSpace", () => {
  test("empty page returns origin", () => {
    const placed = findFreeSpace([], { width: 100, height: 50 });
    expect(placed).toMatchObject({ x: 0, y: 0, width: 100, height: 50 });
  });

  test("an empty section returns its top-left plus the gap", () => {
    const placed = findFreeSpace(
      [],
      { width: 100, height: 50 },
      { bounds: rect(1000, 500, 800, 600) }
    );
    expect(placed).toMatchObject({ x: 1200, y: 700, fitsInBounds: true });
  });

  test("an empty section too small for the gap still fits the box at its origin", () => {
    // Nothing to keep clear of, so the 200 px gap must not push a 400 px box out of 500 px.
    const placed = findFreeSpace(
      [],
      { width: 400, height: 400 },
      { bounds: rect(1000, 500, 500, 500) }
    );
    expect(placed).toMatchObject({ x: 1000, y: 500, fitsInBounds: true });
  });

  test("an empty section the box can't fit at all says so", () => {
    const placed = findFreeSpace([], { width: 600, height: 100 }, { bounds: rect(0, 0, 500, 500) });
    expect(placed.fitsInBounds).toBe(false);
  });

  test("never overlaps with the gap", () => {
    let seed = 12345;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    for (let layout = 0; layout < 200; layout++) {
      const count = 1 + Math.floor(random() * 15);
      const occupied: Rect[] = [];
      for (let i = 0; i < count; i++) {
        occupied.push(
          rect(
            Math.floor(random() * 3000) - 1000,
            Math.floor(random() * 3000) - 1000,
            1 + Math.floor(random() * 600),
            1 + Math.floor(random() * 600)
          )
        );
      }
      const size = {
        width: 1 + Math.floor(random() * 500),
        height: 1 + Math.floor(random() * 500),
      };
      const gap = Math.floor(random() * 300);
      const near = random() < 0.5 ? occupied[0] : undefined;
      const prefer = random() < 0.5 ? ("below" as const) : undefined;
      const placed = findFreeSpace(occupied, size, { gap, near, prefer });
      for (const other of occupied) {
        expect(tooClose(placed, other, gap)).toBe(false);
      }
    }
  });

  test("prefers right of the near node", () => {
    const near = rect(0, 0, 100, 100);
    const placed = findFreeSpace(
      [near, rect(5000, 5000, 100, 100)],
      { width: 100, height: 100 },
      { near }
    );
    expect(placed).toMatchObject({ x: 300, y: 0 });
  });

  test("prefer below", () => {
    const near = rect(0, 0, 100, 100);
    const placed = findFreeSpace(
      [near, rect(5000, 5000, 100, 100)],
      { width: 100, height: 100 },
      { near, prefer: "below" }
    );
    expect(placed).toMatchObject({ x: 0, y: 300 });
  });

  test("skips a taken spot beside the near node", () => {
    const near = rect(0, 0, 100, 100);
    const blocker = rect(300, 0, 100, 100);
    const placed = findFreeSpace([near, blocker], { width: 100, height: 100 }, { near });
    expect(placed).toMatchObject({ x: 0, y: 300 });
  });

  test("section bounds respected", () => {
    const bounds = rect(0, 0, 1000, 1000);
    const occupied = [rect(100, 100, 300, 300)];
    const placed = findFreeSpace(occupied, { width: 200, height: 200 }, { bounds, gap: 50 });
    expect(placed.fitsInBounds).toBe(true);
    expect(placed.x).toBeGreaterThanOrEqual(0);
    expect(placed.y).toBeGreaterThanOrEqual(0);
    expect(placed.x + placed.width).toBeLessThanOrEqual(1000);
    expect(placed.y + placed.height).toBeLessThanOrEqual(1000);
    expect(tooClose(placed, occupied[0], 50)).toBe(false);
  });

  test("nothing fits in bounds returns fitsInBounds false", () => {
    const bounds = rect(0, 0, 400, 400);
    const occupied = [rect(0, 0, 400, 400)];
    const placed = findFreeSpace(occupied, { width: 200, height: 200 }, { bounds, gap: 50 });
    expect(placed.fitsInBounds).toBe(false);
    expect(tooClose(placed, occupied[0], 50)).toBe(false);
  });

  test("2000 rects under 200 ms", () => {
    const occupied: Rect[] = [];
    for (let i = 0; i < 2000; i++) {
      occupied.push(rect((i % 50) * 150, Math.floor(i / 50) * 150, 100, 100));
    }
    const started = performance.now();
    const placed = findFreeSpace(occupied, { width: 300, height: 300 }, { near: occupied[0] });
    expect(performance.now() - started).toBeLessThan(200);
    for (const other of occupied) expect(tooClose(placed, other, 200)).toBe(false);
  });

  test("10,000 crowded top-level layers finish quickly and never overlap", () => {
    // A 100 × 100 grid with gaps far below 200 px: every spot beside a layer is taken, so a
    // search that tries each one against every layer would make about 2 × 10^8 checks.
    const occupied: Rect[] = [];
    for (let i = 0; i < 10_000; i++) {
      occupied.push(rect((i % 100) * 150, Math.floor(i / 100) * 150, 100, 100));
    }
    const near = occupied[5050];
    for (const options of [
      { near },
      { near, prefer: "below" as const },
      {},
      { bounds: rect(0, 0, 15_000, 15_000) },
    ]) {
      const started = performance.now();
      const placed = findFreeSpace(occupied, { width: 300, height: 300 }, options);
      expect(performance.now() - started).toBeLessThan(100);
      for (const other of occupied) expect(tooClose(placed, other, 200)).toBe(false);
    }
  });

  test("10,000 scattered layers: still clear of all of them, near the anchor", () => {
    let seed = 777;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const occupied: Rect[] = [];
    for (let i = 0; i < 10_000; i++) {
      occupied.push(
        rect(
          Math.floor(random() * 200_000),
          Math.floor(random() * 200_000),
          1 + Math.floor(random() * 800),
          1 + Math.floor(random() * 800)
        )
      );
    }
    const near = occupied[0];
    const started = performance.now();
    const placed = findFreeSpace(occupied, { width: 400, height: 400 }, { near });
    expect(performance.now() - started).toBeLessThan(100);
    for (const other of occupied) expect(tooClose(placed, other, 200)).toBe(false);
    // A sparse page has room right beside the anchor: the bound does not push the spot away.
    expect(Math.hypot(placed.x - near.x, placed.y - near.y)).toBeLessThan(5_000);
  });
});

/** A fake page tree. */
interface FakeInit {
  id: string;
  type: string;
  box?: Rect;
  render?: Rect;
  children?: FakeInit[];
}
const build = (init: FakeInit, parent: FreeSpaceNode | null, all: Map<string, FreeSpaceNode>) => {
  const node: FreeSpaceNode = {
    id: init.id,
    type: init.type,
    parent,
    absoluteBoundingBox: init.box ?? null,
    absoluteRenderBounds: init.render ?? null,
    children: [],
    loadAsync: async () => {
      loaded.push(init.id);
    },
  };
  all.set(init.id, node);
  (node as { children: FreeSpaceNode[] }).children = (init.children ?? []).map((child) =>
    build(child, node, all)
  );
  return node;
};
let loaded: string[] = [];

const world = () => {
  loaded = [];
  const all = new Map<string, FreeSpaceNode>();
  const page1 = build(
    {
      id: "0:1",
      type: "PAGE",
      children: [
        {
          id: "1:1",
          type: "FRAME",
          box: rect(0, 0, 100, 100),
          children: [{ id: "1:9", type: "TEXT", box: rect(5000, 5000, 10, 10) }],
        },
        {
          id: "1:2",
          type: "STICKY",
          box: rect(300, 0, 100, 100),
          render: rect(290, -10, 120, 120),
        },
        {
          id: "1:3",
          type: "SECTION",
          box: rect(0, 1000, 1000, 800),
          children: [{ id: "1:4", type: "FRAME", box: rect(100, 1100, 200, 200) }],
        },
        { id: "1:5", type: "FRAME", box: undefined },
      ],
    },
    null,
    all
  );
  const page2 = build(
    { id: "0:2", type: "PAGE", children: [{ id: "2:1", type: "FRAME", box: rect(0, 0, 50, 50) }] },
    null,
    all
  );
  return {
    page1,
    page2,
    api: {
      currentPage: page1,
      getNodeByIdAsync: async (id: string) => all.get(id) ?? null,
    },
  };
};

describe("findFreeSpaceInFile", () => {
  test("collects top-level boxes only, preferring render bounds", async () => {
    const { api } = world();
    const result = await findFreeSpaceInFile({ width: 100, height: 100, gap: 10 }, api);
    expect(result.pageId).toBe("0:1");
    // 1:1, 1:2 and the section count; the frame without a box does not; children do not.
    expect(result.occupiedCount).toBe(3);
    expect(result.fitsInBounds).toBeUndefined();
  });

  test("loads the page it is asked about", async () => {
    const { api } = world();
    const result = await findFreeSpaceInFile({ pageId: "0:2", width: 10, height: 10 }, api);
    expect(result.pageId).toBe("0:2");
    expect(result.occupiedCount).toBe(1);
    expect(loaded).toContain("0:2");
  });

  test("a section searches its direct children, inside its bounds", async () => {
    const { api } = world();
    const result = await findFreeSpaceInFile(
      { sectionId: "1:3", width: 100, height: 100, gap: 50 },
      api
    );
    expect(result.occupiedCount).toBe(1);
    expect(result.fitsInBounds).toBe(true);
    expect(result.relativeX).toBe(result.x - 0);
    expect(result.relativeY).toBe(result.y - 1000);
    expect(result.sectionId).toBe("1:3");
    expect(result.y).toBeGreaterThanOrEqual(1000);
  });

  test("a full section's outside spot is clear of the page's own layers, the section included", async () => {
    loaded = [];
    const all = new Map<string, FreeSpaceNode>();
    const page = build(
      {
        id: "0:1",
        type: "PAGE",
        children: [
          {
            id: "1:3",
            type: "SECTION",
            box: rect(0, 1000, 1000, 800),
            children: [{ id: "1:4", type: "FRAME", box: rect(0, 1000, 1000, 800) }],
          },
          // Right beside the section, where a spot found among its children alone would land.
          { id: "1:6", type: "FRAME", box: rect(1100, 900, 600, 1000) },
          { id: "1:7", type: "FRAME", box: rect(0, 1900, 1000, 400) },
        ],
      },
      null,
      all
    );
    const api = { currentPage: page, getNodeByIdAsync: async (id: string) => all.get(id) ?? null };
    const gap = 50;
    const result = await findFreeSpaceInFile(
      { sectionId: "1:3", width: 300, height: 300, gap },
      api
    );
    expect(result.fitsInBounds).toBe(false);
    for (const layer of [
      rect(0, 1000, 1000, 800),
      rect(1100, 900, 600, 1000),
      rect(0, 1900, 1000, 400),
    ]) {
      expect(tooClose(result, layer, gap)).toBe(false);
    }
  });

  test("refuses a nearNodeId on another page", async () => {
    const { api } = world();
    await expect(
      findFreeSpaceInFile({ width: 10, height: 10, nearNodeId: "2:1" }, api)
    ).rejects.toThrow(/another page/);
  });

  test("uses nearNodeId on the same page", async () => {
    const { api } = world();
    const result = await findFreeSpaceInFile(
      { width: 100, height: 100, gap: 200, nearNodeId: "1:2", prefer: "below" },
      api
    );
    expect(result.x).toBe(290); // the sticky's render bounds start at 290
    expect(result.y).toBe(310);
  });

  test("refuses a missing or wrong-type section, page and near node", async () => {
    const { api } = world();
    await expect(
      findFreeSpaceInFile({ width: 1, height: 1, sectionId: "9:9" }, api)
    ).rejects.toThrow(/not found/);
    await expect(
      findFreeSpaceInFile({ width: 1, height: 1, sectionId: "1:1" }, api)
    ).rejects.toThrow(/not a section/i);
    await expect(findFreeSpaceInFile({ width: 1, height: 1, pageId: "1:1" }, api)).rejects.toThrow(
      /not a page/i
    );
    await expect(
      findFreeSpaceInFile({ width: 1, height: 1, nearNodeId: "9:9" }, api)
    ).rejects.toThrow(/not found/);
  });

  test("a section on another page than pageId is refused", async () => {
    const { api } = world();
    await expect(
      findFreeSpaceInFile({ width: 1, height: 1, pageId: "0:2", sectionId: "1:3" }, api)
    ).rejects.toThrow(/another page/);
  });
});

describe("find_free_space in every editor", () => {
  test("is a read: not an editing request, and no editor refuses it", () => {
    expect(CAPABILITIES.find_free_space).toBeUndefined();
    expect(isEditingRequest("find_free_space")).toBe(false);
    for (const editor of ["figma", "figjam", "slides", "dev"] as const) {
      expect(() => assertEditorSupports("find_free_space", editor)).not.toThrow();
    }
  });
});
