import { describe, expect, test } from "bun:test";
import { paintOrder } from "./paint-order";

const layer = (name: string, zIndex?: number) => ({ name, zIndex });
const names = (layers: { name: string }[]) => layers.map((l) => l.name);

describe("paintOrder puts the top-most sibling first", () => {
  test("equal z-index: the later DOM sibling comes first", () => {
    const children = [layer("a"), layer("b"), layer("c")];
    expect(names(paintOrder({ children }))).toEqual(["c", "b", "a"]);
  });

  test("a higher z-index comes first, whatever its DOM position", () => {
    const children = [layer("raised", 2), layer("plain"), layer("lowered", -1), layer("mid", 1)];
    expect(names(paintOrder({ children }))).toEqual(["raised", "mid", "plain", "lowered"]);
  });

  test("within a tie: ::after over children over ::before over borders", () => {
    const result = paintOrder({
      borders: [layer("borders")],
      before: layer("::before"),
      children: [layer("first"), layer("second")],
      after: layer("::after"),
    });
    expect(names(result)).toEqual(["::after", "second", "first", "::before", "borders"]);
  });

  test("z-index still beats the paint sequence", () => {
    const result = paintOrder({
      borders: [layer("borders")],
      before: layer("::before", 3),
      children: [layer("child")],
      after: layer("::after", -1),
    });
    expect(names(result)).toEqual(["::before", "child", "borders", "::after"]);
  });

  test("missing parts are skipped and the input arrays are not mutated", () => {
    const children = [layer("a"), layer("b")];
    expect(names(paintOrder({ children, before: undefined }))).toEqual(["b", "a"]);
    expect(names(children)).toEqual(["a", "b"]);
    expect(paintOrder({})).toEqual([]);
  });
});
