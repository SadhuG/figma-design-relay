# Phase 3: Code output

[← Overview](00-overview.md) · Previous: [2 Grid](02-grid.md)

## What changes for you

- Code made from a see-through card with a shadow has both. Today it is a solid white box.
- When a layer uses something CSS has no match for, such as glass, the code says so beside that layer.

## Goal and scope

Release 0.21.0, branch `feat/code-effects`. Server only, apart from the version.

- **In:** R-STYLE-08, R-STYLE-09, for the `react`, `html` and `css` formats.
- **Out:** gradients, strokes, `justify-content`, an imitation of glass, and naming the variable behind a shadow.

## Requirements

From the [spec](../../specs/2027-01-02-newer-styling-requirements.md):

- **R-STYLE-08** Code carries a fill's opacity, shadows and blurs, as Figma's own CSS does.
- **R-STYLE-09** Code names an effect or fill it can't carry.

## Dependencies

Phases 1 and 2 merged into `main`: the effect shape, and the parent passed down in both generators.

## Tasks

### Task 1: Fill opacity [R-STYLE-08]

**Files:**

- Modify: `server/src/codegen/css.ts` (`solidFill`), `server/src/codegen/tokens.ts` (fills get `opacity?: number`)
- Test: `server/src/codegen/codegen.test.ts`

**Interfaces:**

- Produces: `cssColor(hex: string, opacity?: number): string`, exported from `css.ts`. Task 2 uses it for shadows.

- [ ] **Step 1: Write the failing tests.** `#ffffff` at 0.12 is `rgba(255, 255, 255, 0.12)`, and at
      0.11999999731779099 too: two decimals. At 1, or with no opacity, it stays `#ffffff`. A fill at 0.12 bound to
      `color/surface` is `color-mix(in srgb, var(--color-surface) 12%, transparent)`; at 1 it stays
      `var(--color-surface)`. Text takes the same values as its `color`.
- [ ] **Step 2: The fill on top wins.** Figma's last fill is the top one (seen live in phase 1), and
      `solidFill` takes the first. Test: with `#111111` below and `#eeeeee` above, the code says `#eeeeee`.
- [ ] **Step 3: Run them.** Run: `cd server && bun test src/codegen`. Expected: FAIL, `#ffffff`.
- [ ] **Step 4: Implement**, and run them again. Expected: PASS, with the card fixture unchanged.
- [ ] **Step 5: Commit** `fix(server): code keeps a fill's opacity`.

### Task 2: Shadows, blurs and what CSS can't do [R-STYLE-08, R-STYLE-09]

**Files:**

- Create: `server/src/codegen/effects.ts`, `server/src/codegen/effects.test.ts`
- Modify: `server/src/codegen/tokens.ts` (`styles.effects`), `css.ts`, `react.ts`, `index.ts` (`toHtml`)
- Test: `server/src/codegen/codegen.test.ts`

**Interfaces:**

- Consumes: `cssColor`, `px` from `css.ts`.
- Produces:

```ts
/** CSS declarations in order, and the kinds that have none. */
export function effectStyles(node: SerializedNode): {
  declarations: Array<[property: string, value: string]>;
  unmatched: string[];
};
```

- [ ] **Step 1: Write the failing tests** for `effectStyles`. Values are from Figma's own CSS, in the spec:
  - Effects `[drop, inner]`, both `0 4 8 2` black at 0.4, on a frame give one `box-shadow`:
    `inset 0px 4px 8px 2px rgba(0, 0, 0, 0.4), 0px 4px 8px 2px rgba(0, 0, 0, 0.4)`. The last effect comes first.
  - A drop shadow on text gives `text-shadow: 0px 4px 8px rgba(0, 0, 0, 0.4)`, with no spread; an inner one on
    text is unmatched.
  - `LAYER_BLUR` 10 gives `filter: blur(5px)`, and `BACKGROUND_BLUR` 10 gives `backdrop-filter: blur(5px)`.
  - Hidden effects give nothing, and are not unmatched.
  - Glass, noise, texture, a shader, a progressive blur and an `unsupported` kind are unmatched, by type; a
    progressive blur as `PROGRESSIVE LAYER_BLUR`. So is a visible pattern, video or shader fill, as `PATTERN fill`.
- [ ] **Step 2: Write the failing format tests** for a frame with a 12% white fill, glass and a shadow:
  - CSS: the declarations, then `/* No CSS match in Figma's effects: GLASS */` as the last line of the rule. A
    layer with only an unmatched effect still gets a rule.
  - React: `{/* No CSS match: GLASS */}` above the element, after any annotations, and
    `style={{ background: "rgba(255, 255, 255, 0.12)", boxShadow: "0px 12px 24px 0px rgba(0, 0, 0, 0.35)" }}`.
  - HTML: `style="background: rgba(255, 255, 255, 0.12); box-shadow: 0px 12px 24px 0px rgba(0, 0, 0, 0.35)"`, and
    `backdropFilter` becomes `backdrop-filter`.
  - A mapped component gets no styles, as now, and an exported image gets none: its picture has them.
- [ ] **Step 3: Run them.** Run: `cd server && bun test src/codegen`. Expected: FAIL.
- [ ] **Step 4: Implement.** `toHtml` rewrites React's output with a regex made for one property. It must take
      several, and turn camel case into hyphens, without touching text that looks like a style. Write it with the
      Edit tool.
- [ ] **Step 5: Run the whole suite.** Run: `cd server && bun run build && bun test`. Expected: 0 fail.
- [ ] **Step 6: Commit** `feat(server): code carries shadows and blurs, and names what CSS can't`.

### Task 3: Live check and ship

- [ ] **Step 1:** in DS, through a follower: a see-through card with two shadows, one with each blur, one with glass,
      and text with a shadow, in all three formats. Compare each value with `getCSSAsync()`.
- [ ] **Step 2:** render the HTML output in a browser beside Figma's picture, and save both to the previews folder.
- [ ] **Step 3:** docs: `docs/guides/design-context.md`. Record the live check and remove the test layers.
- [ ] **Step 4: `finish-task`** for 0.21.0.

## Acceptance

- The reproduction's card, as HTML, is see-through and casts its shadow, and its code names the glass.
- Every shadow and blur value matches Figma's own CSS.
