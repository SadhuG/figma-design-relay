// getBoundingClientRectPseudo (browser/dom-utils.ts) against a fake DOM: bun has none.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { getBoundingClientRectPseudo } from "./browser/dom-utils";
import { context, setContext } from "./browser/utils";

const saved = { window: context.window, document: context.document };

class FakeNode {
  tag: string;
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  textContent = "";
  constructor(tag: string) {
    this.tag = tag;
  }
  get parentNode() {
    return this.parent;
  }
  prepend(child: FakeNode) {
    child.parent = this;
    this.children.unshift(child);
  }
  append(child: FakeNode) {
    child.parent = this;
    this.children.push(child);
  }
  appendChild(child: FakeNode) {
    this.append(child);
    return child;
  }
  removeChild(child: FakeNode) {
    const index = this.children.indexOf(child);
    if (index < 0) throw new Error("not a child");
    this.children.splice(index, 1);
    child.parent = null;
    return child;
  }
  remove() {
    this.parent?.removeChild(this);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
}

/** What the fake page looked like while the copy was measured. */
let seen: {
  text: string;
  index: number;
  marked: boolean;
  rules: string[];
  styleFont?: string;
} | null;
let measure: (copy: FakeNode) => DOMRect;

const head = new FakeNode("head");
const fakeDocument = {
  head,
  documentElement: new FakeNode("html"),
  createElement(tag: string) {
    const node = new FakeNode(tag);
    if (tag === "span") {
      (node as unknown as { getBoundingClientRect(): DOMRect }).getBoundingClientRect = () => {
        const parent = node.parent!;
        seen = {
          text: node.textContent,
          index: parent.children.indexOf(node),
          marked: [...parent.attributes.keys()].some((name) => name.startsWith("data-relay")),
          rules: head.children.map((style) => style.textContent),
          // Browsers accept a property's CSS name on `style`, as the copy loop uses it.
          styleFont: node.style["font-weight"],
        };
        return measure(node);
      };
    }
    return node;
  },
};

const rect = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
  }) as DOMRect;

/** A computed style with two properties, `content` among them. */
const pseudoStyle = (content: string) => {
  const values: Record<string, string> = { content, "font-weight": "700" };
  const names = Object.keys(values);
  return Object.assign(names, {
    content,
    getPropertyValue: (name: string) => values[name] ?? "",
  }) as unknown as CSSStyleDeclaration;
};

/** An element holding one text child, like `<div class="badge">Label</div>`. */
const badge = () => {
  const el = new FakeNode("div");
  el.append(new FakeNode("#text"));
  return el;
};

beforeAll(() => {
  setContext({ document: fakeDocument } as unknown as Window);
});
afterAll(() => {
  context.window = saved.window;
  context.document = saved.document;
});
beforeEach(() => {
  seen = null;
  measure = () => rect(8, 4, 45, 17);
});

const asElement = (node: FakeNode) => node as unknown as Element;

describe("getBoundingClientRectPseudo", () => {
  test("::before is measured with its text, first, while the real one is switched off", () => {
    const el = badge();
    const result = getBoundingClientRectPseudo(asElement(el), "before", pseudoStyle('"NEW"'));
    expect(result).toMatchObject({ left: 8, top: 4, width: 45, height: 17 });
    expect(seen).not.toBeNull();
    expect(seen!.text).toBe("NEW");
    expect(seen!.index).toBe(0);
    expect(seen!.styleFont).toBe("700");
    expect(seen!.marked).toBe(true);
    expect(seen!.rules).toHaveLength(1);
    expect(seen!.rules[0]).toMatch(
      /^\[data-relay-measure="[^"]+"\]::before\s*\{\s*content:\s*none\s*!important;?\s*\}$/
    );
  });

  test("::after is measured last", () => {
    const el = badge();
    getBoundingClientRectPseudo(asElement(el), "after", pseudoStyle("'!'"));
    expect(seen!.text).toBe("!");
    expect(seen!.index).toBe(1);
    expect(seen!.rules[0]).toContain("::after");
  });

  test("the page is restored afterwards: no copy, no mark, no style", () => {
    const el = badge();
    getBoundingClientRectPseudo(asElement(el), "before", pseudoStyle('"NEW"'));
    expect(el.children.map((child) => child.tag)).toEqual(["#text"]);
    expect([...el.attributes.keys()]).toEqual([]);
    expect(head.children).toEqual([]);
  });

  test("the page is restored when measuring throws", () => {
    const el = badge();
    el.setAttribute("class", "badge");
    measure = () => {
      throw new Error("layout failed");
    };
    expect(() =>
      getBoundingClientRectPseudo(asElement(el), "before", pseudoStyle('"NEW"'))
    ).toThrow("layout failed");
    expect(el.children.map((child) => child.tag)).toEqual(["#text"]);
    expect([...el.attributes.entries()]).toEqual([["class", "badge"]]);
    expect(head.children).toEqual([]);
  });

  test("content without text (a counter) still gets a box, with no text", () => {
    const el = badge();
    const result = getBoundingClientRectPseudo(asElement(el), "before", pseudoStyle("counter(n)"));
    expect(seen!.text).toBe("");
    expect(result.width).toBe(45);
  });
});
