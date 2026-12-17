import { afterEach, expect, test } from "bun:test";
import { addLayersToFrame } from "./index";
import { HTML_IMPORT_DEADLINE_MS, newImportTally, partialImportWarning } from "./images";

const previousFigma = globalThis.figma;
afterEach(() => {
  globalThis.figma = previousFigma;
});

const node = () => ({
  resize() {},
  appendChild() {},
  set fills(_value: unknown) {},
});

// The relay stops waiting at 180 s without telling the plugin. However slow each upload is,
// the import must stop at its own deadline: no upload and no node after it.
test("slow uploads that cross the deadline: nothing is created after it", async () => {
  let clock = 0;
  const created: number[] = [];
  let uploads = 0;
  globalThis.figma = {
    createFrame: () => {
      created.push(clock);
      return node();
    },
    createRectangle: () => {
      created.push(clock);
      return node();
    },
    // Each upload takes 10 s and succeeds.
    createImage: () => {
      uploads += 1;
      clock += 10_000;
      return { hash: `h${uploads}`, getSizeAsync: async () => ({ width: 1, height: 1 }) };
    },
  } as any;
  const rect = (i: number) => ({
    type: "RECTANGLE",
    x: i,
    y: 0,
    width: 10,
    height: 10,
    fills: [{ type: "IMAGE", scaleMode: "FILL", intArr: [i] }],
  });
  const root = {
    type: "FRAME",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    children: [1, 2, 3, 4, 5].map(rect),
  };
  const tally = newImportTally(() => clock);
  tally.deadline!.at = 25_000;
  let processed = 0;
  await addLayersToFrame(
    [root as any],
    { appendChild() {} } as any,
    () => {
      processed += 1;
    },
    tally
  );
  // The frame and two rectangles (uploads done at 10 s and 20 s) are made; the third upload
  // ends at 30 s, past the deadline, so its rectangle is not; the last two never upload.
  expect(uploads).toBe(3);
  expect(processed).toBe(3);
  expect(created.every((at) => at <= 25_000)).toBe(true);
  expect(tally.stoppedAtDeadline).toBe(true);
});

// The invariant: no new Figma work STARTS after the deadline, but a synchronous step already
// started finishes atomically, so nothing is orphaned. A create that straddles the deadline is
// appended and counted; the next layer sees the deadline and is skipped, with the stop warning.
test("a create that straddles the deadline is finished; the next layer is skipped", async () => {
  let clock = 0;
  const appended: unknown[] = [];
  let rectangles = 0;
  globalThis.figma = {
    createFrame: () => ({ ...node(), appendChild: (child: unknown) => appended.push(child) }),
    // Starts before the deadline and returns just after it.
    createRectangle: () => {
      rectangles += 1;
      clock = 25_001;
      return node();
    },
  } as any;
  const rect = (i: number) => ({ type: "RECTANGLE", x: i, y: 0, width: 10, height: 10 });
  const root = { type: "FRAME", x: 0, y: 0, width: 100, height: 100, children: [rect(1), rect(2)] };
  const tally = newImportTally(() => clock);
  tally.deadline!.at = 25_000;
  let processed = 0;
  await addLayersToFrame(
    [root as any],
    { appendChild() {} } as any,
    () => {
      processed += 1;
    },
    tally
  );
  expect(rectangles).toBe(1);
  expect(appended).toHaveLength(1);
  expect(processed).toBe(2);
  expect(tally.stoppedAtDeadline).toBe(true);
  expect(partialImportWarning(1, 3, "1:5", tally)).toContain(
    "Stopped at the 150 s import deadline: 2 of 3 layers created"
  );
});

// The import answers by its deadline even while a Figma call never answers at all.
test("a Figma call that never answers: the import still finishes at its deadline", async () => {
  let created = 0;
  globalThis.figma = {
    createFrame: () => {
      created += 1;
      return node();
    },
    createRectangle: () => {
      created += 1;
      return node();
    },
    createImage: () => ({ hash: "h", getSizeAsync: () => new Promise(() => {}) }),
  } as any;
  const root = {
    type: "FRAME",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    children: [1, 2, 3].map((i) => ({
      type: "RECTANGLE",
      x: i,
      y: 0,
      width: 10,
      height: 10,
      fills: [{ type: "IMAGE", scaleMode: "FILL", intArr: [i] }],
    })),
  };
  const tally = newImportTally();
  tally.deadline = { at: Date.now() + 40, now: Date.now };
  const started = Date.now();
  await addLayersToFrame([root as any], { appendChild() {} } as any, undefined, tally);
  // Stopped at the 40 ms deadline; the bound allows for a loaded machine.
  expect(Date.now() - started).toBeLessThan(2000);
  expect(created).toBe(1); // only the frame, made before the deadline
  expect(tally.stoppedAtDeadline).toBe(true);
});

// The reviewer's case: ten images in a row, each failing inside Figma after 10 s on the size
// round trip. The retry budget only charges the waits; the deadline counts the Figma time too,
// so the import ends near 150 s instead of reaching 190 s.
test("delayed async failures: no Figma call starts after the deadline", async () => {
  let clock = 0;
  const calls: number[] = [];
  globalThis.figma = {
    createFrame: () => node(),
    createRectangle: () => node(),
    createImage: () => {
      calls.push(clock);
      return {
        hash: "h",
        getSizeAsync: async () => {
          await Promise.resolve();
          clock += 10_000;
          throw new Error("Unable to establish connection to Figma after 10 seconds");
        },
      };
    },
  } as any;
  const root = {
    type: "FRAME",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    children: Array.from({ length: 10 }, (_, i) => ({
      type: "RECTANGLE",
      x: i,
      y: 0,
      width: 10,
      height: 10,
      fills: [{ type: "IMAGE", scaleMode: "FILL", intArr: [i] }],
    })),
  };
  const tally = newImportTally(() => clock);
  tally.sleep = async (ms) => {
    clock += ms;
  };
  await addLayersToFrame([root as any], { appendChild() {} } as any, undefined, tally);
  expect(calls.every((at) => at < HTML_IMPORT_DEADLINE_MS)).toBe(true);
  expect(clock).toBeLessThanOrEqual(HTML_IMPORT_DEADLINE_MS + 10_000);
  expect(calls.length).toBeLessThan(30);
  expect(tally.stoppedAtDeadline).toBe(true);
});
