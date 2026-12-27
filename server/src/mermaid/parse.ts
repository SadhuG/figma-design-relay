/**
 * Parses the Mermaid subset the relay renders into FigJam. Deliberately strict: nobody proof-reads
 * a diagram they asked a tool to draw, so every statement matches a form this module understands
 * or the whole parse throws, naming the line. Nothing is ever skipped silently.
 */
export type Direction = "TD" | "BT" | "LR" | "RL";
export type EdgeStyle = "solid" | "dashed" | "thick";
/** What sits at one end of an edge. ER cardinalities map to FigJam's crow's-foot caps. */
export type EdgeCap =
  | "none"
  | "arrow"
  | "open-arrow"
  | "circle"
  | "zero-or-one"
  | "exactly-one"
  | "zero-or-more"
  | "one-or-more";

/** `shape` is one of the names the plugin's render_diagram maps to a FigJam shape. */
export interface DiagramNode {
  id: string;
  label: string;
  shape: string;
}

/** No `startCap` means a plain start; no `endCap` means an arrowhead. */
export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
  style: EdgeStyle;
  startCap?: EdgeCap;
  endCap?: EdgeCap;
}

export interface Diagram {
  kind: "flowchart" | "sequence" | "er" | "state";
  direction: Direction;
  nodes: DiagramNode[];
  edges: DiagramEdge[];
}

const SUPPORTED_DIAGRAMS = "flowchart, sequenceDiagram, erDiagram, stateDiagram-v2";
/** One render is one plugin request inside the bridge's 180 s timeout. */
const MAX_NODES = 200;
const MAX_EDGES = 400;

/** Mermaid diagram types outside the subset, so the refusal can name them. */
const KNOWN_UNSUPPORTED =
  /^(pie|gantt|classDiagram(-v2)?|journey|gitGraph|mindmap|timeline|quadrantChart|requirementDiagram|C4(Context|Container|Component|Dynamic|Deployment)|(sankey|xychart|block|packet|architecture|treemap)(-beta)?|kanban|zenuml|radar-beta)$/i;

/** A Map, not an object literal, so `constructor` or `toString` is not a diagram type. */
const HEADERS = new Map<string, Diagram["kind"]>([
  ["flowchart", "flowchart"],
  ["graph", "flowchart"],
  ["sequencediagram", "sequence"],
  ["erdiagram", "er"],
  ["statediagram", "state"],
  ["statediagram-v2", "state"],
]);

/** One statement, with its 1-based line in the caller's source. */
interface Statement {
  text: string;
  line: number;
}

const fail: (line: number, message: string) => never = (line, message) => {
  throw new Error(`Line ${line}: ${message}`);
};

/** One line's statements: cut at a `%%` comment, split on `;`, neither inside quotes (nor, for `;`, brackets or pipe labels). */
const splitLine = (line: string): string[] => {
  const parts = [""];
  let depth = 0;
  let quoted = false;
  let piped = false;
  for (let at = 0; at < line.length; at++) {
    const char = line[at];
    if (!quoted && line.startsWith("%%", at)) break;
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "|") piped = !piped;
    else if (!quoted && !piped && "[({".includes(char)) depth++;
    else if (!quoted && !piped && "])}".includes(char)) depth = Math.max(0, depth - 1);
    if (char === ";" && depth === 0 && !quoted && !piped) parts.push("");
    else parts[parts.length - 1] += char;
  }
  return parts;
};

/** Removes wrapping quotes and turns `<br>` into a line break. */
const cleanLabel = (raw = ""): string =>
  raw
    .trim()
    .replace(/^"([^]*)"$/, "$1")
    .replace(/<br\s*\/?>/gi, "\n")
    .trim();

class Builder {
  direction: Direction = "TD";
  readonly nodes = new Map<string, DiagramNode>();
  readonly edges: DiagramEdge[] = [];

  /** A bare mention: creates the node if it is new, never changes one that exists. */
  ref(id: string, shape: string, label = id): string {
    if (!this.nodes.has(id)) this.nodes.set(id, { id, label, shape });
    return id;
  }

  /** An explicit declaration: sets the label and shape, as Mermaid's last definition wins. */
  declare(id: string, label: string, shape: string): string {
    this.nodes.set(id, { id, label, shape });
    return id;
  }

  edge(from: string, to: string, style: EdgeStyle, extra: Partial<DiagramEdge> = {}): void {
    const { label, startCap, endCap } = extra;
    this.edges.push({
      from,
      to,
      style,
      ...(label && { label }),
      ...(startCap && startCap !== "none" && { startCap }),
      ...(endCap && endCap !== "arrow" && { endCap }),
    });
  }

  /** Reads a `direction LR` statement; TB is folded into TD, which means the same. */
  readDirection(token: string): boolean {
    const direction = token.match(/^(TB|TD|BT|LR|RL)$/i)?.[1].toUpperCase();
    if (direction) this.direction = direction === "TB" ? "TD" : (direction as Direction);
    return direction !== undefined;
  }

  directionStatement(text: string): boolean {
    const token = text.match(/^direction\s+(\w+)$/i)?.[1];
    return token !== undefined && this.readDirection(token);
  }
}

/** The statement's first word, when it is a word on its own. */
const keywordOf = (text: string): string => text.match(/^([A-Za-z]+)(?:\s|$)/)?.[1] ?? "";

// ---------------------------------------------------------------- flowchart

/** Matched case-sensitively: `End` or `Style` is a node id, as Mermaid's docs recommend. */
const FLOW_KEYWORDS =
  /^(subgraph|end|direction|classDef|class|style|linkStyle|click|accTitle|accDescr|title)$/;

const FLOW_SUBSET =
  "Supported flowchart syntax: nodes A, A[rect], A(round), A([stadium]), A[[subroutine]], A[(cylinder)], A((circle)), A{diamond}, A{{hexagon}}, A[/parallelogram/], A[\\parallelogram\\], A[/trapezoid\\]; links -->, ---, -.->, -.-, ==>, ===, --o, <-->, with labels as -->|text| or -- text -->.";

/** Delimiter pairs, longest opener first so `((` is not read as `(`. */
const FLOW_SHAPES = [
  ["((", "))", "circle"],
  ["([", "])", "stadium"],
  ["[(", ")]", "cylinder"],
  ["[[", "]]", "subroutine"],
  ["{{", "}}", "hexagon"],
  ["[", "]", "rect"],
  ["(", ")", "round"],
  ["{", "}", "diamond"],
];

const FLOW_REFUSED = [
  ["(((", "the double-circle shape A(((…)))"],
  ["@{", "the A@{ shape: … } syntax"],
  [">", "the asymmetric shape A>…]"],
];

/**
 * `-- text -->`, `-. text .->`, `== text ==>`, read as Mermaid's lexer does:
 * - `--o` / `==o` with nothing between is a circle-ended link, never a text link opening on "o";
 * - the text stops at the first `--` or `==`, so it cannot swallow a node from a chain;
 * - the closing mark is a whole link end (`---`, `-->`, `===`, `==>`, `.->`), never a bare `--`.
 */
const TEXT_LINK =
  /(<)?(--(?![ox])|==(?![ox])|-\.)\s*([^\s\-=.>|](?:(?!--|==)[^|])*?)\s*(-{2,}(?=[>ox])|-{3,}|={2,}(?=[>ox])|={3,}|\.-+)([>ox])?(?![-=.>])/y;
/** `-->`, `---`, `-.->`, `==>`, `--o`, `<-->` and their longer forms; a bare `--` is not a link. */
const PLAIN_LINK = /(<)?(-{2,}(?=[>ox])|-{3,}|={2,}(?=[>ox])|={3,}|-\.+-)([>ox])?/y;

/** Reads one flowchart statement left to right. */
class FlowReader {
  private at = 0;

  constructor(
    private readonly text: string,
    private readonly line: number,
    private readonly builder: Builder
  ) {}

  private fail(message: string): never {
    return fail(this.line, message);
  }

  private match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.at;
    const match = pattern.exec(this.text);
    if (match) this.at += match[0].length;
    return match;
  }

  /** What is left of the statement, after any space. */
  rest(): string {
    this.match(/\s*/y);
    return this.text.slice(this.at);
  }

  /** Reads a label up to `close`; a quoted one may contain it. */
  private label(close: string): string {
    const { text, at } = this;
    const quoted = text[at] === '"';
    const end = text.indexOf(quoted ? '"' : close, quoted ? at + 1 : at) + (quoted ? 1 : 0);
    if (quoted && end === 0) this.fail(`unterminated quoted label.`);
    if (end < 0) this.fail(`"${close}" never closes the node label. ${FLOW_SUBSET}`);
    if (!text.startsWith(close, end)) this.fail(`expected "${close}" after the quoted label.`);
    this.at = end + close.length;
    return cleanLabel(text.slice(at, end));
  }

  /** Reads a node and registers it. */
  node(missing: (rest: string) => string): string {
    const rest = this.rest();
    const id = this.match(/[A-Za-z0-9_]+/y)?.[0];
    if (!id) return this.fail(missing(rest));
    const opens = (token: string): boolean => this.text.startsWith(token, this.at);
    const refused = FLOW_REFUSED.find(([token]) => opens(token));
    if (refused) this.fail(`${refused[1]} is not supported. ${FLOW_SUBSET}`);

    // Slanted shapes close with either slash, and which one decides the shape.
    const slanted = this.match(/\[([/\\])/y);
    if (slanted) {
      const [, opener] = slanted;
      const body = this.match(/([^]*?)([/\\])\]/y);
      if (!body) return this.fail(`"${opener}]" never closes the node label.`);
      const [, label, closer] = body;
      if (opener === "\\" && closer === "/") {
        this.fail(`the inverted trapezoid A[\\…/] is not supported. ${FLOW_SUBSET}`);
      }
      const forward = closer === "/" ? "parallelogram" : "trapezoid";
      const shape = opener === "/" ? forward : "parallelogram-alt";
      return this.builder.declare(id, cleanLabel(label), shape);
    }
    const shape = FLOW_SHAPES.find(([open]) => opens(open));
    if (!shape) return this.builder.ref(id, "rect");
    this.at += shape[0].length;
    return this.builder.declare(id, this.label(shape[1]), shape[2]);
  }

  link(from: string): Omit<DiagramEdge, "from" | "to"> {
    const rest = this.rest();
    if (rest[0] === "&") {
      this.fail(
        `"&" (several nodes on one side of a link) is not supported; write one link per statement.`
      );
    }
    const texted = this.match(TEXT_LINK);
    const match = texted ?? this.match(PLAIN_LINK);
    if (!match)
      return this.fail(`expected a link after "${from}", found "${rest}". ${FLOW_SUBSET}`);
    const [whole, tail] = match;
    const head = match[texted ? 5 : 3];
    const body = texted ? texted[2] + texted[4] : match[2];
    if (head === "x") {
      this.fail(`"${whole.trim()}" cross-ended links cannot be drawn in FigJam. ${FLOW_SUBSET}`);
    }
    if (tail && head !== ">") {
      this.fail(`a link that starts with "<" must end with ">". ${FLOW_SUBSET}`);
    }
    const piped = this.match(/\s*\|([^|]*)\|/y);
    return {
      style: body.includes(".") ? "dashed" : body.includes("=") ? "thick" : "solid",
      startCap: tail ? "arrow" : "none",
      endCap: head === ">" ? "arrow" : head === "o" ? "circle" : "none",
      label: cleanLabel(piped?.[1] ?? texted?.[3]),
    };
  }
}

const parseFlowchart = (statements: Statement[], builder: Builder): void => {
  for (const { text, line } of statements) {
    const keyword = keywordOf(text);
    if (FLOW_KEYWORDS.test(keyword)) {
      fail(line, `"${keyword}" statements are not supported. ${FLOW_SUBSET}`);
    }
    const reader = new FlowReader(text, line, builder);
    let from = reader.node(() => `expected a node id, found "${text}". ${FLOW_SUBSET}`);
    while (reader.rest() !== "") {
      const { style, ...extra } = reader.link(from);
      const to = reader.node((rest) => `expected a node after the link, found "${rest}".`);
      builder.edge(from, to, style, extra);
      from = to;
    }
  }
};

// ----------------------------------------------------------------- sequence

const SEQUENCE_SUBSET =
  "Supported sequence syntax: participant A [as Label], actor A [as Label], autonumber, and messages A->>B, A-->>B, A->B, A-->B, A-)B, A--)B with an optional : text.";

const SEQUENCE_BLOCKS =
  /^(loop|alt|else|opt|par|and|critical|option|break|rect|end|note|(de)?activate|box|create|destroy|links?|properties|details|title|acctitle|accdescr)$/;

/** A message's arrow without its second dash, which only makes the line dashed. */
const MESSAGE_CAPS = new Map<string, EdgeCap>([
  ["->>", "arrow"],
  ["->", "none"],
  ["-)", "open-arrow"],
]);

const parseSequence = (statements: Statement[], builder: Builder): void => {
  let numbering = false;
  let count = 0;
  for (const { text, line } of statements) {
    const keyword = keywordOf(text).toLowerCase();
    if (SEQUENCE_BLOCKS.test(keyword)) {
      fail(line, `"${keyword}" is not supported in sequence diagrams. ${SEQUENCE_SUBSET}`);
    }
    if (text === "autonumber") {
      numbering = true;
      continue;
    }
    const participant = text.match(/^(?:participant|actor)\s+(\w+)(?:\s+as\s+(.+))?$/i);
    if (participant) {
      const [, id, alias] = participant;
      builder.declare(id, alias ? cleanLabel(alias) : id, "actor");
      continue;
    }
    const message = text.match(
      /^(\w+)\s*(<<-->>|<<->>|-->>|->>|-->|->|--\)|-\)|--x|-x)\s*([+-])?\s*(\w+)\s*(?::(.*))?$/
    );
    if (!message) return fail(line, `could not read "${text}". ${SEQUENCE_SUBSET}`);
    const [, from, arrow, activation, to, rawLabel] = message;
    if (activation) {
      fail(line, `"${activation}" activation shorthand is not supported. ${SEQUENCE_SUBSET}`);
    }
    const endCap = MESSAGE_CAPS.get(arrow.replace("--", "-"));
    if (!endCap) {
      fail(line, `"${arrow}" messages cannot be drawn in FigJam. ${SEQUENCE_SUBSET}`);
    }
    builder.ref(from, "actor");
    builder.ref(to, "actor");
    const label = `${numbering ? `${++count}. ` : ""}${cleanLabel(rawLabel)}`.trim();
    builder.edge(from, to, arrow.startsWith("--") ? "dashed" : "solid", { label, endCap });
  }
};

// ----------------------------------------------------------------------- ER

const ER_SUBSET =
  'Supported ER syntax: ENTITY, ENTITY { type name [PK|FK|UK] ["comment"] }, and relationships A ||--o{ B : label using the |o || }o }| (left) and o| || o{ |{ (right) markers with -- or ..';

const NAME = "[A-Za-z_][\\w-]*";
const ENTITY = new RegExp(String.raw`^(${NAME})(\s*\{)?$`);
const RELATION = new RegExp(String.raw`^(${NAME})\s+(\S+)\s+(${NAME})\s*:\s*(.*)$`);
const ATTRIBUTE =
  /^([\w()[\],-]+)\s+([\w*-]+)((?:\s+(?:PK|FK|UK)(?:\s*,\s*(?:PK|FK|UK))*)?)(?:\s+"([^"]*)")?$/;

/** A crow's-foot marker, whichever way round it is written. */
const capOf = (marker: string): EdgeCap => {
  const many = /[{}]/.test(marker);
  if (marker.includes("o")) return many ? "zero-or-more" : "zero-or-one";
  return many ? "one-or-more" : "exactly-one";
};

const parseEr = (statements: Statement[], builder: Builder): void => {
  let open: { name: string; line: number; attributes: string[] } | undefined;
  for (const { text, line } of statements) {
    if (open) {
      if (text === "}") {
        builder.declare(open.name, [open.name, ...open.attributes].join("\n"), "entity");
        open = undefined;
        continue;
      }
      const attribute = text.match(ATTRIBUTE);
      if (!attribute) return fail(line, `could not read the attribute "${text}". ${ER_SUBSET}`);
      const [, type, name, keys, comment] = attribute;
      open.attributes.push(
        `${type} ${name}${keys ? ` ${keys.trim()}` : ""}${comment ? ` "${comment}"` : ""}`
      );
      continue;
    }
    if (builder.directionStatement(text)) continue;
    const entity = text.match(ENTITY);
    if (entity) {
      if (entity[2]) open = { name: entity[1], line, attributes: [] };
      else builder.ref(entity[1], "entity");
      continue;
    }
    const relation = text.match(RELATION);
    if (!relation) return fail(line, `could not read "${text}". ${ER_SUBSET}`);
    const [, left, marker, right, label] = relation;
    const cardinality = marker.match(/^([|}][o|])(--|\.\.)([o|][|{])$/);
    if (!cardinality) {
      return fail(line, `"${marker}" is not a relationship marker this relay reads. ${ER_SUBSET}`);
    }
    const [, leftEnd, stroke, rightEnd] = cardinality;
    builder.ref(left, "entity");
    builder.ref(right, "entity");
    builder.edge(left, right, stroke === ".." ? "dashed" : "solid", {
      label: cleanLabel(label),
      startCap: capOf(leftEnd),
      endCap: capOf(rightEnd),
    });
  }
  if (open) fail(open.line, `the attribute block for ${open.name} is never closed with "}".`);
};

// -------------------------------------------------------------------- state

const STATE_SUBSET =
  'Supported state syntax: [*] --> A, A --> B [: label], state "Description" as A, A : description, state A <<choice>>, direction LR.';

const TRANSITION = new RegExp(String.raw`^(\[\*\]|${NAME})\s*-->\s*(\[\*\]|${NAME})\s*(?::(.*))?$`);
const STATE_AS = new RegExp(String.raw`^state\s+"([^"]*)"\s+as\s+(${NAME})$`);
const STEREOTYPE = new RegExp(String.raw`^state\s+(${NAME})\s+<<(\w+)>>$`);
/** `A : description`, or `A` alone. */
const STATE = new RegExp(String.raw`^(${NAME})(?:\s*:\s*(.+))?$`);

const parseState = (statements: Statement[], builder: Builder): void => {
  const endpoint = (token: string, side: "start" | "end"): string =>
    token === "[*]" ? builder.ref(`__${side}`, side, "") : builder.ref(token, "state");

  for (const { text, line } of statements) {
    const refuse = (what: string): never => fail(line, `${what} not supported. ${STATE_SUBSET}`);
    if (/^state\b.*\{$/.test(text) || text === "}") refuse("composite states ({ … }) are");
    if (/^note\b/i.test(text)) refuse("notes are");
    if (text === "--") refuse("concurrent regions (--) are");
    if (builder.directionStatement(text)) continue;

    const transition = text.match(TRANSITION);
    const described = text.match(STATE_AS);
    const stereotype = text.match(STEREOTYPE);
    const state = text.match(STATE);
    if (transition) {
      const [, left, right, label] = transition;
      builder.edge(endpoint(left, "start"), endpoint(right, "end"), "solid", {
        label: cleanLabel(label),
      });
    } else if (described) {
      builder.declare(described[2], cleanLabel(described[1]), "state");
    } else if (stereotype) {
      const [, id, kind] = stereotype;
      if (kind.toLowerCase() !== "choice") refuse(`<<${kind}>> states are`);
      builder.declare(id, id, "diamond");
    } else if (state?.[2]) {
      const [, id, description] = state;
      const existing = builder.nodes.get(id);
      // Mermaid stacks repeated descriptions; the first replaces the bare id.
      const stacked = existing && existing.label !== id ? `${existing.label}\n` : "";
      builder.declare(id, stacked + cleanLabel(description), existing?.shape ?? "state");
    } else if (state) {
      builder.ref(state[1], "state");
    } else {
      fail(line, `could not read "${text}". ${STATE_SUBSET}`);
    }
  }
};

const PARSERS = {
  flowchart: parseFlowchart,
  sequence: parseSequence,
  er: parseEr,
  state: parseState,
};

/**
 * Parses Mermaid source into the renderer's intermediate representation.
 * @throws When the diagram type is unsupported or unrecognisable, when any statement falls
 * outside the subset, or when the diagram is empty or too large.
 */
export const parseMermaid = (source: string): Diagram => {
  if (/^\s*---[^\S\n]*(\n|$)/.test(source)) {
    throw new Error(
      "Front matter (a --- block before the diagram) is not supported. Remove it and start with the diagram type."
    );
  }
  const [header, ...body] = source
    .split(/\r?\n/)
    .flatMap((raw, index) => splitLine(raw).map((part) => ({ text: part.trim(), line: index + 1 })))
    .filter(({ text }) => text !== "");
  if (!header) throw new Error(`Empty diagram. Supported types: ${SUPPORTED_DIAGRAMS}.`);

  const [word, ...rest] = header.text.split(/\s+/);
  const kind = HEADERS.get(word.toLowerCase());
  if (!kind) {
    throw new Error(
      KNOWN_UNSUPPORTED.test(word)
        ? `Unsupported diagram type "${word}". Supported types: ${SUPPORTED_DIAGRAMS}.`
        : `Could not determine the diagram type from "${header.text}". Start with one of: ${SUPPORTED_DIAGRAMS}.`
    );
  }
  const builder = new Builder();
  if (rest.length > 0) {
    if (kind !== "flowchart") {
      fail(header.line, `"${word}" takes nothing after it on the first line.`);
    }
    if (rest.length > 1 || !builder.readDirection(rest[0])) {
      fail(
        header.line,
        `expected "${word}" followed by an optional direction (TD, TB, BT, LR or RL).`
      );
    }
  }
  PARSERS[kind](body, builder);

  const { direction, edges } = builder;
  const nodes = [...builder.nodes.values()];
  if (nodes.length === 0) {
    throw new Error(
      `The ${kind} diagram declared no nodes. Check the syntax against the supported subset: ${SUPPORTED_DIAGRAMS}.`
    );
  }
  if (nodes.length > MAX_NODES || edges.length > MAX_EDGES) {
    throw new Error(
      `The diagram is too large to draw in one call: ${nodes.length} nodes and ${edges.length} edges, against limits of ${MAX_NODES} and ${MAX_EDGES}. Split it into several diagrams.`
    );
  }
  return { kind, direction, nodes, edges };
};
