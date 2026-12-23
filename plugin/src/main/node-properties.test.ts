import { expect, test } from "bun:test";
import {
  applyNodeProperties,
  preflightNodeProperties,
  readNodePropertyPatch,
} from "./node-properties";

const rect = (type = "RECTANGLE") => {
  const node: Record<string, any> = { id: "1:1", type, name: "Rect", x: 0, y: 0, width: 10 };
  return Object.assign(node, {
    height: 20,
    rotation: 0,
    opacity: 1,
    visible: true,
    cornerRadius: 0,
    resize: (width: number, height: number) => Object.assign(node, { width, height }),
  });
};
const everything = {
  name: "n",
  x: 1,
  y: 2,
  width: 3,
  height: 4,
  rotation: 5,
  opacity: 0.5,
  visible: false,
  cornerRadius: 2,
};

test("the patch keeps known keys of the right type", () => {
  expect(readNodePropertyPatch({ ...everything, opacity: "1", fills: [] })).toEqual({
    ...everything,
    opacity: undefined as never,
  });
});

test("a node takes what it supports, and is refused the rest by id before any write", () => {
  const node = rect();
  preflightNodeProperties(node as never, everything);
  expect(node.x).toBe(0);
  const bare = { id: "2:2", type: "GROUP" };
  const refused: Array<[object, object, RegExp]> = [
    [bare, { x: 1 }, /Node 2:2 \(GROUP\) does not support x\/y positioning/],
    [bare, { height: 1 }, /resizing/],
    [bare, { rotation: 1 }, /rotation/],
    [bare, { opacity: 1 }, /opacity/],
    [bare, { cornerRadius: 1 }, /setting cornerRadius/],
    // FigJam reports the property there, read-only.
    [rect("SHAPE_WITH_TEXT"), { cornerRadius: 4 }, /setting cornerRadius/],
    [rect("CONNECTOR"), { cornerRadius: 4 }, /setting cornerRadius/],
  ];
  for (const [target, patch, message] of refused) {
    expect(() => preflightNodeProperties(target as never, patch)).toThrow(message);
  }
});

test("applying answers with what the node then has; one of a pair brings the other", () => {
  const node = rect();
  expect(applyNodeProperties(node as never, everything)).toEqual(everything);
  expect(node).toMatchObject(everything);
  expect(applyNodeProperties(node as never, { width: 30 })).toEqual({ width: 30, height: 4 });
  expect(applyNodeProperties(node as never, { y: 9, name: "m" })).toEqual({
    name: "m",
    x: 1,
    y: 9,
  });
});
