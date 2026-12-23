import { describe, expect, test } from "bun:test";
import { layoutDiagram } from "./layout.js";
import { parseMermaid } from "./parse.js";

const edgesOf = (source: string) =>
  parseMermaid(source).edges.map(({ from, to, label, style, startCap, endCap }) =>
    [from, to, label, style, startCap, endCap]
      .map((part) => part ?? "")
      .join(" ")
      .trim()
  );
const nodesOf = (source: string) =>
  parseMermaid(source).nodes.map(({ id, label, shape }) => `${id} ${label} ${shape}`);

describe("flowchart", () => {
  test("reads the kind, the nodes once each, and the edges", () => {
    const source = "\nflowchart TD\n A[Start] --> B{Ready?}\n B -->|yes| C(Ship)\n B -->|no| A\n";
    expect(parseMermaid(source)).toEqual({
      kind: "flowchart",
      direction: "TD",
      nodes: [
        { id: "A", label: "Start", shape: "rect" },
        { id: "B", label: "Ready?", shape: "diamond" },
        { id: "C", label: "Ship", shape: "round" },
      ],
      edges: [
        { from: "A", to: "B", style: "solid" },
        { from: "B", to: "C", label: "yes", style: "solid" },
        { from: "B", to: "A", label: "no", style: "solid" },
      ],
    });
  });

  test.each([
    ["A --> B --> C", "A B  solid", "B C  solid"],
    ["A -- yes --> B", "A B yes solid"],
    ["A -- ok --> B", "A B ok solid"],
    ["A -. maybe .-> B", "A B maybe dashed"],
    ["A == so ==> B", "A B so thick"],
    ["A --- B", "A B  solid  none"],
    ["A -.-> B", "A B  dashed"],
    ["A ==> B", "A B  thick"],
    ["A ----> B", "A B  solid"],
    ["A <--> B", "A B  solid arrow"],
    // A circle-ended link is `--o` with nothing between; `-- o` would open a text link.
    ["A --o B --> C", "A B  solid  circle", "B C  solid"],
    ["A ==o B ==> C", "A B  thick  circle", "B C  thick"],
    ["A --> B; B --> C;", "A B  solid", "B C  solid"],
    ['A["50%% done"] --> B %% trailing comment', "A B  solid"],
    // Only the lowercase spellings are keywords.
    ["End --> Style\nStyle --> Class", "End Style  solid", "Style Class  solid"],
    ["  %% a comment\n  A --> B", "A B  solid"],
  ])("reads the links of %p", (body, ...edges) => {
    expect(edgesOf(`flowchart LR\n${body}`)).toEqual(edges);
  });

  test.each([
    ["A((Hub))", "A Hub circle"],
    ["A[(Orders)]", "A Orders cylinder"],
    ["A{{Prep}}", "A Prep hexagon"],
    ["A[[Call]]", "A Call subroutine"],
    ["A([Go])", "A Go stadium"],
    ["A[/Input/]", "A Input parallelogram"],
    ["A[\\Output\\]", "A Output parallelogram-alt"],
    ["A[/Manual\\]", "A Manual trapezoid"],
    ['A["Say (hi) [now]"]', "A Say (hi) [now] rect"],
    ["A[One<br/>Two]", "A One\nTwo rect"],
    ['A["50%% done"]', "A 50%% done rect"],
    // A later explicit declaration replaces a bare reference.
    ["A\n A[Build]", "A Build rect"],
  ])("reads the node %p", (body, node) => {
    expect(nodesOf(`flowchart LR\n${body}`)).toEqual([node]);
  });

  test("reads every direction", () => {
    const headers = ["flowchart BT", "graph RL", "flowchart lr", "flowchart TB", "flowchart"];
    const directions = headers.map((header) => parseMermaid(`${header}\n A --> B`).direction);
    expect(directions).toEqual(["BT", "RL", "LR", "TD", "TD"]);
  });
});

test("sequenceDiagram reads participants and messages", () => {
  const source =
    "sequenceDiagram\n participant U as User\n actor S\n U->>S: GET\n S-->>U: OK\n S->U: plain\n U-)S: async\n U->>U";
  expect(nodesOf(source)).toEqual(["U User actor", "S S actor"]);
  const edges = ["U S GET solid", "S U OK dashed", "S U plain solid  none"];
  expect(edgesOf(source)).toEqual([...edges, "U S async solid  open-arrow", "U U  solid"]);
  const numbered = edgesOf("sequenceDiagram\n autonumber\n A->>B: one\n B->>A");
  expect(numbered).toEqual(["A B 1. one solid", "B A 2. solid"]);
});

test("erDiagram reads entities, attributes and cardinalities", () => {
  const source =
    'erDiagram\n direction LR\n C ||--o{ O : places\n A |o..|{ B : has\n C {\n string name PK, FK\n int age "years"\n }';
  expect(edgesOf(source)).toEqual([
    "C O places solid exactly-one zero-or-more",
    "A B has dashed zero-or-one one-or-more",
  ]);
  expect(nodesOf(source)[0]).toBe('C C\nstring name PK, FK\nint age "years" entity');
  expect(nodesOf("erDiagram\n A }o--o| B : x\n C }|--|| D : y")).toHaveLength(4);
  expect(parseMermaid(source).direction).toBe("LR");
});

test("stateDiagram reads transitions, descriptions, choices and one start and end", () => {
  const source =
    'stateDiagram-v2\n direction LR\n state "Waiting <br> now" as W\n state pick <<choice>>\n [*] --> W\n [*] --> pick\n R : Running\n R : fast\n W --> R : go\n R --> [*]\n W --> [*]';
  expect(nodesOf(source)).toEqual([
    "W Waiting \n now state",
    "pick pick diamond",
    "__start  start",
    "R Running\nfast state",
    "__end  end",
  ]);
  expect(edgesOf(source)[2]).toBe("W R go solid");
  expect(parseMermaid(source).direction).toBe("LR");
});

// Silently skipping a statement would draw a diagram that looks complete and is not: the one
// outcome worse than an error.
describe("refusals", () => {
  const chain = (nodes: number) =>
    Array.from({ length: nodes - 1 }, (_, index) => `N${index} --> N${index + 1}`).join("\n");
  test.each([
    ["pie title Votes", /"pie".*flowchart, sequenceDiagram/],
    ["classDiagram-v2", /Unsupported diagram type/],
    ["just some text", /Could not determine/],
    // Not a built-in object property read as a diagram type.
    ["constructor\n A --> B", /Could not determine/],
    ["  \n", /Empty diagram/],
    ["flowchart TD", /no nodes/],
    ["flowchart sideways\n A", /Line 1: expected "flowchart" followed/],
    ["erDiagram LR\n A", /Line 1: "erDiagram" takes nothing/],
    ["---\ntitle: Flow\n---\nflowchart TD\n A --> B", /Front matter/],
    [`flowchart TD\n${chain(201)}`, /too large.*201 nodes and 200 edges/],
    [`flowchart TD\n${"A --> B\n".repeat(401)}`, /too large/],
    ["flowchart TD\n A --> B\n subgraph one\n C\n end", /Line 3: "subgraph"/],
    ["flowchart TD\n A --> B\n click A callback", /"click"/],
    ["flowchart TD\n A --x B", /--x.*cross-ended/],
    ["flowchart TD\n A <--- B", /must end with ">"/],
    ["flowchart TD\n A & B --> C", /"&"/],
    ["flowchart TD\n A>Flag]", /Line 2: the asymmetric/],
    ["flowchart TD\n A(((x)))", /double-circle/],
    ["flowchart TD\n A@{ shape: x }", /syntax is not supported/],
    ["flowchart TD\n A[\\x/]", /inverted trapezoid/],
    ["flowchart TD\n A[/x", /never closes/],
    ["flowchart TD\n A[x", /"]" never closes/],
    ['flowchart TD\n A["x]', /unterminated/],
    ['flowchart TD\n A["x" y]', /expected "]" after/],
    ["flowchart TD\n A -->", /expected a node after the link/],
    ["flowchart TD\n --> A", /expected a node id/],
    // Mermaid ends link text at the first `--`; reading the rest as a node invents one.
    ["flowchart LR\nA -- text with -- dashes --> B", /Line 2/],
    ["flowchart LR\nA -- a -- B --> C", /Line 2/],
    ["flowchart LR\nA -- B", /Line 2: expected a link/],
    ["sequenceDiagram\n loop Every minute\n A->>B: ping\n end", /"loop"/],
    ["sequenceDiagram\n A->>B: hi\n Note over A: x", /Line 3: "note"/],
    ["sequenceDiagram\n A->>+B: hi", /activation/],
    ["sequenceDiagram\n A-xB: lost", /"-x" messages/],
    ["sequenceDiagram\n hello", /could not read "hello"/],
    ["erDiagram\n A one to many B : has", /Line 2/],
    ["erDiagram\n A xx--xx B : has", /not a relationship marker/],
    ["erDiagram\n A {\n one", /Line 3: could not read the attribute/],
    ["erDiagram\n B\n A {\n string a", /Line 3: .*never closed/],
    ["stateDiagram-v2\n state Busy {\n A --> B\n }", /composite/],
    ["stateDiagram-v2\n A\n --", /concurrent regions/],
    ["stateDiagram-v2\n note left of A", /notes are/],
    ["stateDiagram-v2\n state A <<fork>>", /<<fork>>/],
    ["stateDiagram-v2\n A -> B", /could not read/],
  ])("%p", (source, message) => {
    expect(() => parseMermaid(source)).toThrow(message);
  });
});

describe("layoutDiagram", () => {
  const boxes = (source: string) =>
    layoutDiagram(parseMermaid(source)).nodes.map(({ x, y, width, height }) => [
      ...[x, y, width, height],
    ]);

  test.each([
    ["a chain, top down", "flowchart TD\n A --> B --> C", [0, 0], [0, 180], [0, 360]],
    ["left to right", "flowchart LR\n A --> B", [0, 0], [260, 0]],
    ["bottom up", "flowchart BT\n A --> B", [0, 180], [0, 0]],
    ["siblings side by side", "flowchart TD\n A --> B\n A --> C", [110, 0], [0, 180], [220, 180]],
    ["a cycle", "flowchart TD\n A --> B\n B --> A", [0, 0], [0, 180]],
    ["the longest path", "flowchart TD\n A --> C\n A --> B\n B --> C", [0, 0], [0, 360], [0, 180]],
    // C and D swap to sit under their parents.
    ["fewer crossings", "flowchart TD\n A --> D\n B --> C", [0, 0], [0, 180], [220, 0], [220, 180]],
  ])("places %s", (_name, source, ...expected) => {
    expect(boxes(source).map(([x, y]) => [x, y])).toEqual(expected);
  });

  test("sizes each node to its label and shape", () => {
    const long = "word ".repeat(20).trim();
    expect(boxes(`flowchart TD\n A[${long}]`)[0]).toEqual([0, 0, 360, 102]);
    expect(boxes(`flowchart TD\n A[${long.repeat(2)}]`)[0].slice(2)).toEqual([360, 168]);
    expect(boxes("flowchart TD\n A{x}")[0].slice(2)).toEqual([240, 120]);
    expect(boxes("flowchart TD\n A{{x}}")[0].slice(2)).toEqual([192, 96]);
    expect(boxes("flowchart TD\n A((x))")[0].slice(2)).toEqual([160, 160]);
    expect(boxes("stateDiagram\n [*] --> A")[0].slice(2)).toEqual([40, 40]);
    expect(boxes("erDiagram\n A {\n string a\n string b\n string c\n }")[0][3]).toBe(124);
  });

  test("ranks a dense graph without blowing up, and keeps every edge", () => {
    const links = Array.from({ length: 39 }, (_, from) =>
      [1, 2, 3].filter((by) => from + by < 40).map((by) => `N${from} --> N${from + by}`)
    ).flat();
    const started = performance.now();
    const dense = layoutDiagram(parseMermaid(`flowchart TD\n${links.join("\n")}`));
    // A few milliseconds alone; the bound only catches a blow-up.
    expect(performance.now() - started).toBeLessThan(2000);
    expect(dense.edges).toHaveLength(links.length);
    expect(dense.nodes[39].y).toBe(39 * 180);
    expect([dense.width, dense.height]).toEqual([160, 39 * 180 + 80]);
  });

  test("draws a sequence as lifelines and free segments, in message order", () => {
    const { nodes, edges, segments, width, height } = layoutDiagram(
      parseMermaid("sequenceDiagram\n A->>B: hi\n B-->>A: bye\n B->>B: check")
    );
    expect(nodes.map(({ x, y }) => [x, y])).toEqual([
      [0, 0],
      [220, 0],
    ]);
    expect(edges).toEqual([]);
    const drawn = segments.map(({ role, start, end, label, style, endCap }) =>
      [role, start.x, start.y, end.x, end.y, label ?? "-", style, endCap ?? "arrow"].join(" ")
    );
    expect(drawn).toEqual([
      "lifeline 80 80 80 316 - dashed none",
      "lifeline 300 80 300 316 - dashed none",
      "message 80 136 300 136 hi solid arrow",
      "message 300 192 80 192 bye dashed arrow",
      // A self-message is drawn as three: out, down, and back with the arrowhead.
      "message 300 248 360 248 check solid none",
      "message 360 248 360 276 - solid none",
      "message 360 276 300 276 - solid arrow",
    ]);
    expect([width, height]).toEqual([380, 316]);
  });
});
