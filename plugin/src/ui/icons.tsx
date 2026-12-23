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
/** A filled path, its corners rounded by a stroke. */
const solid = (d: string, width?: number) => (
  <path d={d} fill={C} stroke={width ? C : undefined} strokeWidth={width} />
);
/** A filled square with rounded corners. */
const square = (x: number, y: number, size: number, rx: number) => (
  <rect x={x} y={y} width={size} height={size} rx={rx} fill={C} />
);

/** One glyph drawn twice in the set: 12 px for the collapsed bar, 14 px for the open panel. */
type Art = Record<12 | 14, ReactNode>;

/** The chips' marks. Live and Connecting are text alone. */
export const CHIP_GLYPHS: Partial<Record<Chip["tone"], Art>> = {
  // A pixel cursor.
  working: {
    12: solid(
      "M3.32106 1.71431H4.39249V2.78574H5.46392V3.85717H6.53535V4.9286H7.60678V6.00003H8.67821V7.07146H9.74963V8.14288H6.53535V9.21431H7.60678V10.2857H8.67821V11.3572H6.53535V10.2857H5.46392V9.21431H4.39249V10.2857H3.32106V11.3572H2.24963V0.642883H3.32106V1.71431Z"
    ),
    14: solid(
      "M3.8746 2H5.1246V3.25H6.3746V4.5H7.6246V5.75H8.8746V7H10.1246V8.25H11.3746V9.5H7.6246V10.75H8.8746V12H10.1246V13.25H7.6246V12H6.3746V10.75H5.1246V12H3.8746V13.25H2.6246V0.75H3.8746V2Z"
    ),
  },
  // The relay moved out of reach.
  lost: {
    12: (
      <>
        {line(
          "M1.5 4.71874V4.71428H1.50446M1.5 6.63839V6.64731M1.5 8.56696V8.57589M1.5 10.4955V10.5H1.50446M3.42411 10.5H3.43304M5.35268 10.5H5.36161M7.28125 10.5H7.28571V10.4955M7.28571 8.57589V8.56696M7.28571 6.64732V6.63839M7.28571 4.71874V4.71428H7.28125M5.36161 4.71428H5.35268M3.43304 4.71428H3.42411",
          1.25
        )}
        {square(4.71436, 1.5, 5.78571, 0.857143)}
      </>
    ),
    14: (
      <>
        {line(
          "M1.75 5.50448V5.5H1.75448M1.75 7.74552V7.75448M1.75 9.99552V10.0045M1.75 12.2455V12.25H1.75448M3.99552 12.25H4.00448M6.24552 12.25H6.25448M8.49552 12.25H8.5V12.2455M8.5 10.0045V9.99552M8.5 7.75448V7.74552M8.5 5.50448V5.5H8.49552M6.25448 5.5H6.24552M4.00448 5.5H3.99552",
          1.5
        )}
        {square(5.5, 1.75, 6.75, 1)}
      </>
    ),
  },
  // The selection, handed on.
  sent: {
    12: (
      <>
        {line("M2.57141 2.57141H9.42855V9.42855H2.57141V2.57141Z", 1.25)}
        {square(1.28571, 1.28577, 2.57143, 0.642857)}
        {square(8.14288, 1.28577, 2.57143, 0.642857)}
        {square(1.28571, 8.14282, 2.57143, 0.642857)}
        {square(8.14288, 8.14282, 2.57143, 0.642857)}
        {line("M4.92859 7.07145L7.07145 4.92859M7.07145 6.85716V4.92859H5.14287", 1.25)}
      </>
    ),
    14: (
      <>
        {line("M3 3H11V11H3V3Z", 1.5)}
        {square(1.5, 1.5, 3, 0.75)}
        {square(9.5, 1.5, 3, 0.75)}
        {square(1.5, 9.5, 3, 0.75)}
        {square(9.5, 9.5, 3, 0.75)}
        {line("M5.75 8.25L8.25 5.75M8.25 8V5.75H6", 1.5)}
      </>
    ),
  },
  // Layers, read one by one.
  syncing: {
    12: (
      <>
        {solid(
          "M6.00005 1.28577L10.7143 3.64291L6.00005 6.00005L1.28577 3.64291L6.00005 1.28577Z",
          0.75
        )}
        {line("M1.28577 6L6.00005 8.35714L10.7143 6", 1.25)}
        {line("M1.28577 8.35718L6.00005 10.7143L10.7143 8.35718", 1.25)}
      </>
    ),
    14: (
      <>
        {solid("M7 1.5L12.5 4.25L7 7L1.5 4.25L7 1.5Z", 1)}
        {line("M1.5 7L7 9.75L12.5 7", 1.5)}
        {line("M1.5 9.75L7 12.5L12.5 9.75", 1.5)}
      </>
    ),
  },
  // Three shapes, connected.
  diagram: {
    12: (
      <>
        <circle cx="2.24997" cy="5.99997" r="1.60714" fill={C} />
        {solid("M4.60718 7.39289L6.00003 4.60718L7.39289 7.39289H4.60718Z", 0.75)}
        {square(8.14282, 4.39282, 3.21429, 0.857143)}
      </>
    ),
    14: (
      <>
        <circle cx="2.625" cy="7" r="1.875" fill={C} />
        {solid("M5.375 8.625L7 5.375L8.625 8.625H5.375Z", 1)}
        {square(9.5, 5.125, 3.75, 1)}
      </>
    ),
  },
  // One relay, many followers.
  leader: {
    12: solid(
      "M6 0.75L8.25 3.75L6 2.81229L3.75 3.75L6 0.75ZM3.37549 4.5L5.62549 7.5L3.37549 6.56229L1.12549 7.5L3.37549 4.5ZM8.62549 4.5L10.8755 7.5L8.62549 6.56229L6.37549 7.5L8.62549 4.5ZM6 8.25L8.25 11.25L6 10.3123L3.75 11.25L6 8.25Z",
      0.75
    ),
    14: solid(
      "M7 0.875L9.625 4.375L7 3.281L4.375 4.375L7 0.875ZM3.93799 5.25L6.56299 8.75L3.93799 7.656L1.31299 8.75L3.93799 5.25ZM10.063 5.25L12.688 8.75L10.063 7.656L7.43799 8.75L10.063 5.25ZM7 9.625L9.625 13.125L7 12.031L4.375 13.125L7 9.625Z",
      1
    ),
  },
};

export const Glyph = ({ art, size }: { art: Art; size: 12 | 14 }) => (
  <Svg size={size}>{art[size]}</Svg>
);

/** The collapse toggle's mark. */
export const Chevron = ({ down }: { down: boolean }) => (
  <Svg size={14}>
    {line(down ? "M3.5 5.25L7 8.75L10.5 5.25" : "M3.5 8.75L7 5.25L10.5 8.75", 1.5)}
  </Svg>
);

/** The dev Theme switch's marks, from Figma's "Theme toggle" (Size=Small). */
export const Sun = () => (
  <Svg size={10}>
    {line(
      "M6.875 5C6.875 6.03553 6.03553 6.875 5 6.875C3.96447 6.875 3.125 6.03553 3.125 5C3.125 3.96447 3.96447 3.125 5 3.125C6.03553 3.125 6.875 3.96447 6.875 5Z",
      1.25
    )}
    {line(
      "M5 0.625V1.45833M5 8.54167V9.375M0.625 5H1.45833M8.54167 5H9.375M1.90833 1.90833L2.49167 2.49167M7.50833 7.50833L8.09167 8.09167M1.90833 8.09167L2.49167 7.50833M7.50833 2.49167L8.09167 1.90833",
      1.25
    )}
  </Svg>
);
export const Moon = () => (
  <Svg size={10}>
    {line(
      "M8.75002 6.08333C8.57323 6.7571 8.22177 7.37229 7.73114 7.86676C7.24051 8.36123 6.62808 8.71747 5.95571 8.89951C5.28334 9.08155 4.57484 9.08293 3.90176 8.90351C3.22869 8.7241 2.61488 8.37025 2.12232 7.87769C1.62977 7.38514 1.27591 6.77133 1.0965 6.09825C0.917088 5.42518 0.918469 4.71667 1.1005 4.0443C1.28254 3.37193 1.63878 2.75951 2.13325 2.26888C2.62773 1.77824 3.24291 1.42679 3.91668 1.25C3.27574 1.89094 2.91567 2.76024 2.91567 3.66667C2.91567 4.57309 3.27574 5.44239 3.91668 6.08333C4.55762 6.72427 5.42692 7.08435 6.33335 7.08435C7.23977 7.08435 8.10908 6.72427 8.75002 6.08333Z",
      1.25
    )}
  </Svg>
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
        {dev ? (
          <rect x="2.75" y="11.75" width="10.5" height="1.5" rx="0.75" fill={horizon} />
        ) : (
          <rect x="1" y="13" width="14" height="2" rx="1" fill={horizon} />
        )}
      </Svg>
    </span>
  );
}
