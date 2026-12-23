import { describe, expect, test } from "bun:test";
import {
  capFor,
  fontLoader,
  joinEnds,
  labelFont,
  placementOrigin,
  readDiagramPayload,
  removeOnFailure,
  shapeFor,
  strokeFor,
  type ConnectorEnd,
} from "./diagram";

const node = { id: "A", label: "Start", shape: "rect", x: 0, y: 0, width: 160, height: 80 };
const edge = { from: "A", to: "B", style: "solid" };
const line = { start: { x: 80, y: 80 }, end: { x: 80, y: 300 }, style: "dashed" };
const payload = {
  kind: "flowchart",
  nodes: [node, { ...node, id: "B", y: 180 }],
  edges: [edge],
  segments: [{ role: "lifeline", ...line }],
};

// Checked before anything is created, so a bad part never leaves half a diagram on the board.
test("a laid-out diagram passes; anything that could not be drawn exactly is refused", () => {
  expect(readDiagramPayload({ ...payload, width: 160 })).toEqual(payload);
  const refused: Array<[unknown, RegExp]> = [
    [undefined, /no diagram object/],
    [{ nodes: "nope" }, /must all be arrays/],
    [{ ...payload, nodes: ["x"] }, /node 0 is not an object/],
    [{ ...payload, nodes: [{ ...node, label: 5 }] }, /node 0 lacks an id or label/],
    [{ ...payload, nodes: [{ ...node, x: undefined }] }, /node 0 \(A\) has no position/],
    [{ ...payload, nodes: [{ ...node, width: 0 }] }, /node 0 \(A\) has no position or size/],
    [{ ...payload, nodes: [{ ...node, shape: "blob" }] }, /"blob" has no FigJam equivalent/],
    // A built-in property name must not pass a table lookup.
    [{ ...payload, nodes: [{ ...node, shape: "toString" }] }, /toString/],
    [{ ...payload, edges: [{ ...edge, endCap: "constructor" }] }, /unknown cap constructor/],
    [{ ...payload, edges: [{ ...edge, to: "Z" }] }, /edge 0 names Z/],
    [{ ...payload, edges: [{ ...edge, style: "wavy" }] }, /edge 0 has style wavy/],
    [{ ...payload, edges: [{ ...edge, label: 5 }] }, /edge 0 has a non-text label/],
    [{ ...payload, segments: [{ ...line, end: {} }] }, /segment 0 has no start or end point/],
    [{ ...payload, segments: [{ ...line, style: "x" }] }, /segment 0 has style x/],
  ];
  for (const [value, message] of refused) {
    expect(() => readDiagramPayload(value)).toThrow(message);
    expect(() => readDiagramPayload(value)).toThrow(/generate_diagram/);
  }
});

test("shapes, caps and strokes map to FigJam's", () => {
  const shapes = ["rect", "diamond", "cylinder", "subroutine", "parallelogram-alt", "start"];
  expect(shapes.map(shapeFor).join(" ")).toBe(
    "SQUARE DIAMOND ENG_DATABASE PREDEFINED_PROCESS PARALLELOGRAM_LEFT ELLIPSE"
  );
  // By default a link ends in an arrow and starts with nothing.
  expect([capFor(undefined, "end"), capFor(undefined, "start")]).toEqual([
    "ARROW_EQUILATERAL",
    "NONE",
  ]);
  expect(capFor("zero-or-more", "end")).toBe("ERD_ZERO_OR_MORE");
  expect(capFor("open-arrow", "end")).toBe("ARROW_LINES");
  expect(["solid", "dashed", "thick"].map(strokeFor)).toEqual([
    { dashPattern: [], strokeWeight: 2 },
    { dashPattern: [8, 8], strokeWeight: 2 },
    { dashPattern: [], strokeWeight: 5 },
  ]);
});

describe("joinEnds", () => {
  /** As FigJam's: a new connector starts straight here, and a straight one refuses side magnets. */
  const join = (start: ConnectorEnd, end: ConnectorEnd, parent?: object) => {
    const ends: object[] = [];
    const connector = {
      connectorLineType: "STRAIGHT",
      set connectorStart(value: object) {
        if (connector.connectorLineType === "STRAIGHT") throw new Error("CENTER or NONE only");
        ends.push(value);
      },
      set connectorEnd(value: object) {
        connector.connectorStart = value;
      },
    };
    joinEnds(connector as never, start, end, parent as never);
    return ends;
  };
  const [a, b] = [{ nodeId: "1:1" }, { nodeId: "1:2" }];

  test("FigJam picks the sides, a caller may, and a self-loop gets two", () => {
    const magnets = (...ends: [ConnectorEnd, ConnectorEnd]) =>
      join(...ends).map((end) => (end as { magnet: string }).magnet);
    expect(join(a, b)).toEqual([
      { endpointNodeId: "1:1", magnet: "AUTO" },
      { endpointNodeId: "1:2", magnet: "AUTO" },
    ]);
    expect(magnets({ ...a, anchor: "top" }, { ...b, anchor: "bottom" })).toEqual(["TOP", "BOTTOM"]);
    expect(magnets(a, a)).toEqual(["RIGHT", "TOP"]);
    expect(magnets({ ...a, anchor: "left" }, a)).toEqual(["LEFT", "TOP"]);
    expect(magnets({ ...a, anchor: "auto" }, a)).toEqual(["AUTO", "TOP"]);
  });

  test("free points are mapped to the canvas, or anchored to the parent beside a node", () => {
    const [p, q] = [{ position: { x: 1, y: 2 } }, { position: { x: 3, y: 4 } }];
    const turned = [
      [0, -1, 100],
      [1, 0, 200],
    ];
    const section = { id: "9:9", type: "SECTION", absoluteTransform: turned };
    expect(join(p, q, section)).toEqual([
      { position: { x: 98, y: 201 } },
      { position: { x: 96, y: 203 } },
    ]);
    expect(join(p, q, { type: "PAGE", absoluteTransform: turned })).toEqual([p, q]);
    expect(join(p, q)).toEqual([p, q]);
    expect(join(a, q, section)[1]).toEqual({ endpointNodeId: "9:9", ...q });
    expect(join(a, q)[1]).toEqual(q);
  });
});

test("removeOnFailure removes what was created and rethrows; success leaves it", async () => {
  const fake = (removed = false) => {
    const created = { removed, calls: 0, remove: () => (created.removed = !!++created.calls) };
    return created;
  };
  const nodes = [fake(), fake(true)];
  expect(await removeOnFailure(nodes, async () => 42)).toBe(42);
  expect(nodes[0].removed).toBe(false);
  const failing = removeOnFailure(nodes, async () => {
    throw new Error("font failed");
  });
  await expect(failing).rejects.toThrow("font failed");
  expect(nodes.map((n) => [n.removed, n.calls])).toEqual([
    [true, 1],
    [true, 0],
  ]);
});

test("fontLoader loads each font once, and again after a failure", async () => {
  const calls: string[] = [];
  const load = fontLoader(async ({ family, style }) => {
    calls.push(`${family} ${style}`);
    if (calls.length === 1) throw new Error("offline");
  });
  const medium = { family: "Inter", style: "Medium" };
  await expect(load(medium)).rejects.toThrow("offline");
  await Promise.all([load(medium), load(medium), load({ ...medium, style: "Bold" })]);
  expect(calls).toEqual(["Inter Medium", "Inter Medium", "Inter Bold"]);
});

// Seen live: a new connector reports an empty font until it has text, and loading that throws.
test("labelFont falls back to FigJam's default only for an empty font", () => {
  expect(labelFont({ family: "", style: "" })).toEqual({ family: "Inter", style: "Medium" });
  expect(labelFont({ family: "Roboto", style: "Bold" }).family).toBe("Roboto");
});

test("a new diagram goes right of everything on the page, top-aligned", () => {
  const boxes = [
    { x: 0, y: 50, width: 100, height: 100 },
    { x: 300, y: -20, width: 50, height: 10 },
  ];
  expect([placementOrigin([]), placementOrigin(boxes)]).toEqual([
    { x: 0, y: 0 },
    { x: 550, y: -20 },
  ]);
});
