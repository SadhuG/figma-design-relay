import { existsSync, readFileSync } from "node:fs";

export const STABLE_PORT = 1994;

// Mirrors plugin/dev-slot.ts, which owns the slot rules.
const FIRST_SLOT_PORT = 1995;
const LAST_SLOT_PORT = 2019;

const isPort = (value: unknown, first: number, last: number): value is number =>
  Number.isInteger(value) && (value as number) >= first && (value as number) <= last;

/**
 * The port of a feature worktree's dev slot (`.dev-slot.json` at the checkout root), or null in
 * the stable checkout. A broken slot file throws: falling back to 1994 would join the dev server
 * to the stable relay.
 */
export function readSlotPort(file: string): number | null {
  if (!existsSync(file)) return null;
  let port: unknown;
  try {
    port = JSON.parse(readFileSync(file, "utf8"))?.port;
  } catch {
    throw new Error(`${file} is not valid JSON. Delete it and run bun scripts/dev-slot.mjs.`);
  }
  if (isPort(port, FIRST_SLOT_PORT, LAST_SLOT_PORT)) return port;
  throw new Error(
    `${file}: port must be an integer between ${FIRST_SLOT_PORT} and ${LAST_SLOT_PORT}, got ${JSON.stringify(port)}.`
  );
}

/** FIGMA_DESIGN_RELAY_PORT, which must be valid when set, else the slot's port, else 1994. */
export function resolvePort(raw: string | undefined, slotPort: number | null): number {
  if (raw === undefined) return slotPort ?? STABLE_PORT;
  const port = Number(raw.trim());
  if (isPort(port, 1, 65535)) return port;
  throw new Error(
    `Invalid FIGMA_DESIGN_RELAY_PORT "${raw}" — expected an integer between 1 and 65535`
  );
}
