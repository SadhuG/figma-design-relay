// The relay's own module (not upstream): the stacking order of a layer's children.

export interface Stackable {
  zIndex?: number;
}

/** A parent's child layers, by where each part sits in CSS paint order. */
export interface PaintParts<T extends Stackable> {
  /** The `::borders` frame: painted with the element's own box, under everything else. */
  borders?: T[];
  before?: T;
  /** DOM children, in DOM order. */
  children?: T[];
  after?: T;
}

/**
 * Orders a parent's child layers top-most first. A higher z-index comes first; within a tie,
 * the later part of the paint sequence (borders → `::before` → children → `::after`) comes first.
 *
 * Top-most first because the Figma half (`traverseAsync`) reverses each children array before
 * appending, and Figma paints the last-appended child on top.
 */
export function paintOrder<T extends Stackable>(parts: PaintParts<T>): T[] {
  const sequence: T[] = [
    ...(parts.borders ?? []),
    ...(parts.before ? [parts.before] : []),
    ...(parts.children ?? []),
    ...(parts.after ? [parts.after] : []),
  ].filter(Boolean);

  return sequence
    .map((layer, index) => ({ layer, index }))
    .sort((a, b) => (b.layer.zIndex || 0) - (a.layer.zIndex || 0) || b.index - a.index)
    .map(({ layer }) => layer);
}
