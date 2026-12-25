import { afterEach, beforeEach, expect, test } from "bun:test";
import { addLayerToFrame, clearFontCaches, processLayer, type HtmlLayer } from "./index";
import { HTML_IMPORT_DEADLINE_MS, HtmlImport } from "./images";

const previousFigma = globalThis.figma;
beforeEach(clearFontCaches);
afterEach(() => {
  globalThis.figma = previousFigma;
});

const box = { x: 0, y: 0, width: 10, height: 10 };
const picture = () => ({ type: "RECTANGLE", ...box, fills: [{ type: "IMAGE", intArr: [1] }] });
const root = (...children: object[]): HtmlLayer => ({ type: "FRAME", ...box, children });

/** A Figma that logs creations, property writes and appends in one list. */
const fakeFigma = (overrides: object = {}) => {
  const log: string[] = [];
  const make = (type: string) => () => {
    log.push(`create ${type}`);
    return new Proxy(
      {
        width: 1,
        height: 1,
        resize() {},
        appendChild: (child: { type: string }) => log.push(`${type} < ${child.type}`),
        type,
      } as Record<string, unknown>,
      {
        set(target, key: string, value) {
          log.push(`${type}.${key}=${JSON.stringify(value)}`);
          target[key] = value;
          return true;
        },
      }
    );
  };
  globalThis.figma = {
    createFrame: make("frame"),
    createRectangle: make("rect"),
    createText: make("text"),
    createImage: () => ({ hash: "h", getSizeAsync: async () => {} }),
    listAvailableFontsAsync: async () => [{ fontName: { family: "Inter", style: "Bold" } }],
    loadFontAsync: async ({ family, style }: FontName) => log.push(`load ${family} ${style}`),
    ...overrides,
  } as never;
  const parent = make("page")() as unknown as FrameNode;
  log.length = 0;
  return { log, parent, count: (type: string) => log.filter((l) => l === `create ${type}`).length };
};
const never = () => new Promise<never>(() => {});

test("a layer's properties reach its node, without the relay's keys or a fill's bytes", async () => {
  const { log, parent } = fakeFigma();
  const layer = { ...picture(), name: "Hero", relayImages: {}, relaySkipped: {}, ref: "x" };
  await processLayer(layer, parent, new HtmlImport());
  expect(log).toEqual([
    "create rect",
    "rect.x=0",
    "rect.y=0",
    "rect.x=0",
    "rect.y=0",
    'rect.fills=[{"type":"IMAGE","imageHash":"h"}]',
    'rect.name="Hero"',
    "page < rect",
  ]);
});

test("a failed upload still makes its layer, without the picture", async () => {
  const createImage = () => {
    throw new Error("Image is too large");
  };
  const { log, parent } = fakeFigma({ createImage });
  await processLayer(picture(), parent, new HtmlImport());
  expect(log).toContain("rect.fills=[]");
  expect(log).toContain("page < rect");
});

test("text gets the nearest style of the first family the file has, loaded first", async () => {
  const text = { type: "TEXT", ...box, height: 1, fontFamily: "Nope, inter", fontWeight: 600 };
  const { log, parent } = fakeFigma();
  await processLayer({ ...text }, parent, new HtmlImport());
  expect(log.slice(0, 3)).toEqual([
    "load Inter Bold",
    "create text",
    'text.fontName={"family":"Inter","style":"Bold"}',
  ]);
  expect(log.at(-1)).toBe("page < text");
  await processLayer({ ...text, fontFamily: "Nope" }, parent, new HtmlImport());
  expect(log).toContain("load Roboto Regular");
});

test("a failed layer's children go to the base frame; children are added last first", async () => {
  const { log, parent } = fakeFigma();
  let rendered = 0;
  const broken = { type: "NOPE", ...box, children: [{ type: "RECTANGLE", ...box }] };
  const layers = root({ type: "TEXT", ...box, height: undefined }, null as never, broken);
  await addLayerToFrame(layers, parent, new HtmlImport(), () => rendered++);
  expect(log.filter((line) => line.includes("<"))).toEqual([
    "page < frame",
    "page < rect",
    "frame < text",
  ]);
  expect(rendered).toBe(3);
});

// A new node lands on the current page until it is appended, so one made before the deadline
// passed would be left behind there: nothing is created until every wait is over.
test("a wait that outlasts the deadline creates no node, and the import still finishes", async () => {
  const calls = [
    [{ createImage: () => ({ hash: "h", getSizeAsync: never }) }, picture()],
    [{ listAvailableFontsAsync: never }, { type: "TEXT", ...box, fontFamily: "Inter" }],
  ] as const;
  for (const [overrides, child] of calls) {
    const { count, parent } = fakeFigma(overrides);
    const run = new HtmlImport(Date.now() + 30);
    await addLayerToFrame(root(child, root()), parent, run, () => {});
    expect([count("frame"), count("rect"), count("text")]).toEqual([2, 0, 0]);
    expect(run.stoppedAtDeadline).toBe(true);
  }
});

test("a create that straddles the deadline is finished; the next layer is skipped", async () => {
  let clock = 0;
  const { log, parent, count } = fakeFigma();
  const create = figma.createRectangle;
  figma.createRectangle = () => {
    clock = HTML_IMPORT_DEADLINE_MS;
    return create();
  };
  const run = new HtmlImport(undefined, {}, () => clock);
  const rect = { type: "RECTANGLE", ...box };
  await addLayerToFrame(root(rect, rect), parent, run, () => {});
  expect(count("rect")).toBe(1);
  expect(log.at(-1)).toBe("frame < rect");
  expect(run.stoppedAtDeadline).toBe(true);
});

// Ten images, each failing inside Figma after 10 s. The retry budget charges only the waits; the
// deadline counts the Figma time too, so the import ends near 150 s instead of reaching 190 s.
test("slow failures: no Figma call starts after the deadline", async () => {
  let clock = 0;
  const calls: number[] = [];
  const createImage = () => {
    calls.push(clock);
    const getSizeAsync = async () => {
      clock += 10_000;
      throw new Error("Unable to establish connection to Figma after 10 seconds");
    };
    return { hash: "h", getSizeAsync };
  };
  const { parent } = fakeFigma({ createImage });
  const run = new HtmlImport(undefined, {}, () => clock);
  run.sleep = async (ms) => void (clock += ms);
  const layers = Array.from({ length: 10 }, picture);
  await addLayerToFrame(root(...layers), parent, run, () => {});
  expect(Math.max(...calls)).toBeLessThan(HTML_IMPORT_DEADLINE_MS);
  expect(clock).toBeLessThanOrEqual(HTML_IMPORT_DEADLINE_MS + 10_000);
  expect(run.stoppedAtDeadline).toBe(true);
});
