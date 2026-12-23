// Icons exported from Figma's "Brand kit: Rising sun" (the `App icon` and `Icon` sets) as used on
// the "Plugin UI screens" page. Re-export from Figma rather than editing the path data. Colours
// never live here: glyphs paint with currentColor and the app icon with the role variables, so
// both themes draw them right.

import type { ReactNode } from "react";
import type { Chip } from "./panel-state";

const C = "currentColor";

function Svg({ size, box = size, children }: { size: number; box?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${box} ${box}`}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** A stroked path. */
const line = (d: string, width: number) => <path d={d} stroke={C} strokeWidth={width} />;

/** One mark on a 14 px grid, all in the text colour. */
interface Art {
  stroke?: string;
  fill?: string;
  /** Rounds the filled shape's corners with a thin stroke. */
  soft?: true;
  /** x, y, side and corner radius of each filled square. */
  squares?: [number, number, number, number][];
}

/** The chips' marks. Live and Connecting are text alone. */
export const CHIP_GLYPHS: Partial<Record<Chip["tone"], Art>> = {
  // A pixel cursor.
  working: {
    fill: "M3.8746 2H5.1246V3.25H6.3746V4.5H7.6246V5.75H8.8746V7H10.1246V8.25H11.3746V9.5H7.6246V10.75H8.8746V12H10.1246V13.25H7.6246V12H6.3746V10.75H5.1246V12H3.8746V13.25H2.6246V0.75H3.8746V2Z",
  },
  // The relay moved out of reach.
  lost: {
    stroke:
      "M1.75 5.50448V5.5H1.75448M1.75 7.74552V7.75448M1.75 9.99552V10.0045M1.75 12.2455V12.25H1.75448M3.99552 12.25H4.00448M6.24552 12.25H6.25448M8.49552 12.25H8.5V12.2455M8.5 10.0045V9.99552M8.5 7.75448V7.74552M8.5 5.50448V5.5H8.49552M6.25448 5.5H6.24552M4.00448 5.5H3.99552",
    squares: [[5.5, 1.75, 6.75, 1]],
  },
  // The selection, handed on.
  sent: {
    stroke: "M3 3H11V11H3V3ZM5.75 8.25L8.25 5.75M8.25 8V5.75H6",
    squares: [1.5, 9.5].flatMap((x) =>
      [1.5, 9.5].map((y): [number, number, number, number] => [x, y, 3, 0.75])
    ),
  },
  // Layers, read one by one.
  syncing: {
    fill: "M7 1.5L12.5 4.25L7 7L1.5 4.25L7 1.5Z",
    soft: true,
    stroke: "M1.5 7L7 9.75L12.5 7M1.5 9.75L7 12.5L12.5 9.75",
  },
  // Three shapes, connected: the first square is a circle.
  diagram: {
    fill: "M5.375 8.625L7 5.375L8.625 8.625H5.375Z",
    soft: true,
    squares: [
      [0.75, 5.125, 3.75, 1.875],
      [9.5, 5.125, 3.75, 1],
    ],
  },
  // One relay, many followers.
  leader: {
    fill: "M7 0.875L9.625 4.375L7 3.281L4.375 4.375L7 0.875ZM3.93799 5.25L6.56299 8.75L3.93799 7.656L1.31299 8.75L3.93799 5.25ZM10.063 5.25L12.688 8.75L10.063 7.656L7.43799 8.75L10.063 5.25ZM7 9.625L9.625 13.125L7 12.031L4.375 13.125L7 9.625Z",
    soft: true,
  },
};

/** A chip's mark: 12 px in the collapsed bar, with lines a little thinner, and 14 px in the open panel. */
export function Glyph({ art, size }: { art: Art; size: 12 | 14 }) {
  const { stroke, fill, soft, squares = [] } = art;
  const [thick, thin] = size === 14 ? [1.5, 1] : [1.25 * (14 / 12), 0.75 * (14 / 12)];
  return (
    <Svg size={size} box={14}>
      {fill && <path d={fill} fill={C} stroke={soft && C} strokeWidth={soft && thin} />}
      {stroke && line(stroke, thick)}
      {squares.map(([x, y, side, rx]) => (
        <rect key={`${x} ${y}`} x={x} y={y} width={side} height={side} rx={rx} fill={C} />
      ))}
    </Svg>
  );
}

/** The collapse toggle's mark. */
export const Chevron = ({ down }: { down: boolean }) => (
  <Svg size={14}>
    {line(down ? "M3.5 5.25L7 8.75L10.5 5.25" : "M3.5 8.75L7 5.25L10.5 8.75", 1.5)}
  </Svg>
);

/** The dev Theme switch's marks, from Figma's "Theme toggle" (Size=Small). */
const SUN =
  "M6.875 5C6.875 6.03553 6.03553 6.875 5 6.875C3.96447 6.875 3.125 6.03553 3.125 5C3.125 3.96447 3.96447 3.125 5 3.125C6.03553 3.125 6.875 3.96447 6.875 5ZM5 0.625V1.45833M5 8.54167V9.375M0.625 5H1.45833M8.54167 5H9.375M1.90833 1.90833L2.49167 2.49167M7.50833 7.50833L8.09167 8.09167M1.90833 8.09167L2.49167 7.50833M7.50833 2.49167L8.09167 1.90833";
const MOON =
  "M8.75002 6.08333C8.57323 6.7571 8.22177 7.37229 7.73114 7.86676C7.24051 8.36123 6.62808 8.71747 5.95571 8.89951C5.28334 9.08155 4.57484 9.08293 3.90176 8.90351C3.22869 8.7241 2.61488 8.37025 2.12232 7.87769C1.62977 7.38514 1.27591 6.77133 1.0965 6.09825C0.917088 5.42518 0.918469 4.71667 1.1005 4.0443C1.28254 3.37193 1.63878 2.75951 2.13325 2.26888C2.62773 1.77824 3.24291 1.42679 3.91668 1.25C3.27574 1.89094 2.91567 2.76024 2.91567 3.66667C2.91567 4.57309 3.27574 5.44239 3.91668 6.08333C4.55762 6.72427 5.42692 7.08435 6.33335 7.08435C7.23977 7.08435 8.10908 6.72427 8.75002 6.08333Z";
export const ThemeMark = ({ dark }: { dark: boolean }) => (
  <Svg size={10}>{line(dark ? MOON : SUN, 1.25)}</Svg>
);

/**
 * The app icon, one 16 px drawing scaled: the sun over the horizon, on an ink tile in a dev build.
 * The sun is up only while the relay answers.
 */
export function AppIcon({ dev, live, size }: { dev: boolean; live: boolean; size: number }) {
  const horizon = dev ? "var(--sun-on-ink)" : "var(--line-horizon)";
  const sun = !live ? "var(--sun-set)" : dev ? horizon : "var(--sun-rising)";
  const halves = dev
    ? "M11.8423 8C11.2421 9.53624 9.74879 10.625 8 10.625C6.25121 10.625 4.7579 9.53624 4.15771 8H11.8423ZM8 2.375C10.2782 2.375 12.125 4.22183 12.125 6.5C12.125 6.75617 12.1008 7.00675 12.0562 7.25H3.94385C3.89916 7.00675 3.875 6.75617 3.875 6.5C3.875 4.22183 5.72183 2.375 8 2.375Z"
    : "M13.123 8C12.3228 10.0483 10.3317 11.5 8 11.5C5.66828 11.5 3.6772 10.0483 2.87695 8H13.123ZM8 0.5C11.0376 0.5 13.5 2.96243 13.5 6C13.5 6.34157 13.4678 6.67566 13.4082 7H2.5918C2.53221 6.67566 2.5 6.34157 2.5 6C2.5 2.96243 4.96243 0.5 8 0.5Z";
  return (
    <span className="app-icon">
      <Svg size={size} box={16}>
        {dev && <rect width="16" height="16" rx="3.5" fill="var(--surface-ink)" />}
        <path d={halves} fill={sun} />
        <path
          d={dev ? "M3.5 12.5H12.5" : "M2 14H14"}
          stroke={horizon}
          strokeWidth={dev ? 1.5 : 2}
        />
      </Svg>
    </span>
  );
}
