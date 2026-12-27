import { expect, test } from "bun:test";
import { cleanAgentName } from "./agent.js";

// Characters by code point, so this file holds no invisible ones.
const at = (...codes: number[]) => String.fromCodePoint(...codes);

test("an agent's name is trimmed, cut to 64 characters, and dropped when it is none", () => {
  expect(cleanAgentName("claude-code")).toBe("claude-code");
  expect(cleanAgentName("  Cursor  ")).toBe("Cursor");
  for (const raw of ["", "   ", 42, {}, undefined, null])
    expect(cleanAgentName(raw)).toBeUndefined();
  expect(cleanAgentName("x".repeat(200))).toBe("x".repeat(64));
  // Never through the middle of a character made of two code units.
  const emoji = at(0x1f600);
  expect(cleanAgentName("a".repeat(63) + emoji)).toBe("a".repeat(63) + emoji);
  expect(cleanAgentName("a".repeat(64) + emoji)).toBe("a".repeat(64));
});

test("characters that hide or reorder text are removed, their visible neighbours kept", () => {
  const hidden = [
    ...[0x00, 0x0a, 0x7f, 0x85, 0xad, 0x61c, 0x200b, 0x200f, 0x2028, 0x2029, 0x202e],
    ...[0x2060, 0x2064, 0x2066, 0x2069, 0xfeff],
  ];
  for (const code of hidden) expect(cleanAgentName(`a${at(code)}b`), code.toString(16)).toBe("ab");
  for (const code of [0x202f, 0x205f]) {
    expect(cleanAgentName(`a${at(code)}b`)).toBe(`a${at(code)}b`);
  }
});
