import { describe, expect, test } from "bun:test";
import { pseudoContentText } from "./pseudo-content";

describe("pseudoContentText", () => {
  test("a quoted string gives its text", () => {
    expect(pseudoContentText('"NEW"')).toBe("NEW");
    expect(pseudoContentText("'NEW'")).toBe("NEW");
  });

  test("strings in a list are joined; counters, attr() and urls add nothing", () => {
    expect(pseudoContentText('"a" "b"')).toBe("ab");
    expect(pseudoContentText('counter(item) ". "')).toBe(". ");
    expect(pseudoContentText('attr(data-label) "!"')).toBe("!");
    expect(pseudoContentText('url("icon.png")')).toBe("");
    expect(pseudoContentText('url("icon.png") / "alt text"')).toBe("");
  });

  test("CSS escapes are decoded", () => {
    expect(pseudoContentText(String.raw`"say \"hi\""`)).toBe('say "hi"');
    expect(pseudoContentText(String.raw`"back\\slash"`)).toBe(String.raw`back\slash`);
    expect(pseudoContentText(String.raw`"\2014 dash"`)).toBe("—dash");
    expect(pseudoContentText(String.raw`"\201C"`)).toBe("“");
    expect(pseudoContentText(String.raw`"line\A next"`)).toBe("line\nnext");
  });

  test("none, normal and empty strings give no text", () => {
    expect(pseudoContentText("none")).toBe("");
    expect(pseudoContentText("normal")).toBe("");
    expect(pseudoContentText('""')).toBe("");
    expect(pseudoContentText("")).toBe("");
    expect(pseudoContentText(undefined)).toBe("");
  });

  test("an unterminated string keeps what it has", () => {
    expect(pseudoContentText('"open')).toBe("open");
  });
});
