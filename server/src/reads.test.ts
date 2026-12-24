import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { CAPABILITIES } from "../../plugin/src/main/capabilities";
import { layoutActions } from "../../plugin/src/main/layout-actions";
import { registry } from "../../plugin/src/main/registry";
import { isEditingRequest } from "../../plugin/src/main/undo";
import { CHANGING_REQUESTS, READ_REQUESTS, isReadRequest } from "./reads.js";

/**
 * Every key of the dispatcher's `handlers` table, read with TypeScript's own parser, so no way of
 * writing one escapes classification. A spread is returned as `...name`, its keys being elsewhere,
 * and a computed key as written, `[…]`; neither can match a classified request type.
 */
const requestTypesIn = (source: string): string[] => {
  const file = ts.createSourceFile("code.ts", source, ts.ScriptTarget.Latest, true);
  const tables = file.statements
    .filter(ts.isVariableStatement)
    .flatMap(({ declarationList }) => [...declarationList.declarations])
    .filter(({ name }) => name.getText() === "handlers")
    .map(({ initializer }) =>
      initializer && ts.isSatisfiesExpression(initializer) ? initializer.expression : initializer
    );
  const [table] = tables;
  if (tables.length !== 1 || !table || !ts.isObjectLiteralExpression(table)) {
    throw new Error("code.ts has no single `handlers` table to read");
  }
  const keys = table.properties.map((property) => {
    if (ts.isSpreadAssignment(property)) return property.getText();
    const { name } = property;
    return ts.isStringLiteralLike(name) ? name.text : name.getText();
  });
  return [...new Set(keys)].sort();
};

/** What each spread in the table holds. Another one would fail the test below. */
const SPREADS: Record<string, object> = {
  "...layoutHandlers": layoutActions,
  "...upstreamHandlers": registry,
};

/** Every request type the plugin's dispatcher handles: its table and those two. */
const pluginRequestTypes = (): string[] => {
  const code = path.join(import.meta.dir, "..", "..", "plugin", "src", "main", "code.ts");
  return requestTypesIn(readFileSync(code, "utf8"))
    .flatMap((key) => (key in SPREADS ? Object.keys(SPREADS[key]) : key))
    .sort();
};

test("the table reader finds a key however it is written", () => {
  const source = `const handlers = {
    get_node: 1, "v2-read": { inner: 2 }, create_3d_shape() {}, async paged() {}, whoami,
    ...more, ["future_read"]: 4, [\`old\`]: 5, get lazy() { return 6; },
  } satisfies X;`;
  const expected =
    '...more ["future_read"] [`old`] create_3d_shape get_node lazy paged v2-read whoami';
  expect(requestTypesIn(source)).toEqual(expected.split(" "));
  expect(() => requestTypesIn("const other = {};")).toThrow("no single `handlers` table");
});

// The bridge forgives a wrong fileKey only for a read. A new request type must be classified,
// or this fails: unclassified, it would be refused a forgiven key, never quietly let through.
test("every request the plugin handles is classified as a read or a change", () => {
  const classified = [...READ_REQUESTS, ...CHANGING_REQUESTS].sort();
  expect(classified).toEqual(pluginRequestTypes());
});

test("no change is a read, by this table or the plugin's", () => {
  const editing = Object.keys(CAPABILITIES).filter(isEditingRequest);
  const moves = ["set_selection", "scroll_and_zoom_into_view", "some_future_tool", "process_image"];
  for (const type of [...CHANGING_REQUESTS, ...editing, ...moves]) {
    expect(isReadRequest(type), type).toBe(false);
  }
  for (const type of ["get_node", "check_layout", "list_fonts"]) {
    expect(isReadRequest(type), type).toBe(true);
  }
});
