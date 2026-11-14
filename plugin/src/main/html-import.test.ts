import { expect, test } from "bun:test";
import { takeRelayFields } from "./html-import";

test("takeRelayFields takes the relay's keys off the root and keeps the rest", () => {
  const root: Record<string, unknown> = {
    type: "FRAME",
    name: "body",
    relayImages: { i0: "AQ==" },
    relaySerializer: 1,
    relaySkipped: { gradient: 2 },
  };
  expect(takeRelayFields(root)).toEqual({
    relayImages: { i0: "AQ==" },
    relaySerializer: 1,
    relaySkipped: { gradient: 2 },
  });
  expect(root).toEqual({ type: "FRAME", name: "body" });
});

test("takeRelayFields ignores malformed values", () => {
  const root: Record<string, unknown> = {
    type: "FRAME",
    relayImages: ["x"],
    relaySerializer: "1",
    relaySkipped: { gradient: "many", transform: 1 },
  };
  expect(takeRelayFields(root)).toEqual({ relaySkipped: { transform: 1 } });
  expect(root).toEqual({ type: "FRAME" });
});
