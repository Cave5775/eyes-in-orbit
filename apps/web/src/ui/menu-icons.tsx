import type { ReactNode } from 'react';

/**
 * The icons of the View and Settings menus: one set, drawn on a 16 px grid with a 1.3 stroke in currentColor (a tile's state
 * therefore colours its icon). Solid parts carry their own fill.
 */
const dot = (cx: number, cy: number, r = 1.1) => <circle cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />;

const PATHS = {
  // View
  labels: <><path d="M2 2.5h5.5L14 9l-5 5-7-7z" />{dot(5, 5.5)}</>,
  sunlight: <><circle cx="8" cy="8" r="5.8" /><path d="M8 2.2a5.8 5.8 0 0 1 0 11.6z" fill="currentColor" /></>,
  legend: <>{dot(3.2, 3.5, 1.5)}{dot(3.2, 8, 1.5)}{dot(3.2, 12.5, 1.5)}<path d="M7 3.5h7M7 8h5M7 12.5h6" /></>,
  ticker: <><rect x="1.5" y="3.5" width="13" height="9" rx="1.5" /><path d="M4 6.5h3.5M4 9.5h5M10.5 6l2 2-2 2" /></>,
  drawAll: <>{[3.5, 8, 12.5].flatMap((y) => [3.5, 8, 12.5].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.3" fill="currentColor" stroke="none" />))}</>,
  highlight: <><circle cx="8" cy="8" r="6.3" strokeDasharray="1.6 2.35" />{dot(8, 8, 3)}</>,
  minorPlanets: <><path d="M4.5 5 7.5 3.5 10.5 5l.8 3.2-2.3 2.6-3.6-.3L3.5 8z" />{dot(13, 3.5)}{dot(13.2, 12.6)}{dot(3, 13)}{dot(2.2, 2.6, 0.8)}</>,
  objects: <><path d="M2 3h6M6 8h8M6 13h8M3 3v10h3M3 8h3" /></>,
  selection: <><path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3" />{dot(8, 8, 2.2)}</>,
  launches: <><path d="M8 1.5c2.400 1.900 3.100 4.900 2.300 9H5.7c-.8-4.1-.1-7.1 2.3-9zM5.700 8l-2.2 2.5V13l2.5-2.5M10.300 8l2.2 2.500V13L10 10.500M8 12.5v2.3" /><circle cx="8" cy="6" r="1.1" /></>,
  observatories: <path d="M1.5 14h13M3 14V9a5 5 0 0 1 10 0v5M3 9h10M8.200 8.800 12.500 2.500M6.500 14v-2.500h3V14" />,
  // Settings
  earthDetail: <><circle cx="6.800" cy="6.800" r="5" /><path d="m10.500 10.500 4 4M2 6.800h9.6M6.800 1.800c-2.800 2.800-2.800 7.2 0 10 2.800-2.8 2.800-7.200 0-10z" /></>,
  opening: <><circle cx="8" cy="8" r="6.3" /><path d="M6.300 5.200 11 8l-4.700 2.8z" fill="currentColor" /></>,
  surface: <path d="M1.500 13.500q6.5-4.500 13 0M8 8.500v-6M5.500 5 8 2.500 10.500 5" />,
  smooth: <><path d="M2 13.500c6 0 4.500-11 12-11" />{dot(2.2, 13.5, 1.5)}{dot(13.8, 2.6, 1.5)}</>,
  youtube: <><rect x="1.5" y="3" width="13" height="10" rx="2.800" /><path d="M6.500 5.800 10.500 8l-4 2.2z" fill="currentColor" /></>,
  makeWay: <><rect x="1.5" y="3" width="5.500" height="10" rx="1" /><circle cx="11.500" cy="8" r="3.2" /></>,
  hints: <path d="M6 11.500c0-1.8-2.300-2.700-2.3-5.3a4.300 4.300 0 0 1 8.600 0c0 2.600-2.300 3.500-2.300 5.300zM6.200 14.500h3.6" />,
  layout: <><rect x="1.5" y="2.500" width="13" height="11" rx="1.5" /><path d="M6 2.500v11M6 9h8.5" /></>,
  restore: <path d="M3.200 5.500A5.500 5.500 0 1 1 2.500 8M2.600 1.800v3.900h3.900" />,
  // sky view transitions
  crossfade: <><rect x="1.500" y="1.500" width="9" height="9" rx="1" strokeDasharray="2 1.700" /><rect x="5.500" y="5.500" width="9" height="9" rx="1" /></>,
  iris: <><circle cx="8" cy="8" r="6.300" /><circle cx="8" cy="8" r="2.500" /></>,
  zoom: <path d="M2 5.500V2h3.500M2 2l4 4M14 5.500V2h-3.500M14 2l-4 4M2 10.500V14h3.500M2 14l4-4M14 10.500V14h-3.500M14 14l-4-4" />,
  sweep: <><rect x="1.500" y="3" width="13" height="10" rx="1" /><path d="M2 3h5v10H2z" fill="currentColor" stroke="none" opacity="0.55" /><path d="M7.500 1v14" /></>,
  cut: <><circle cx="3.800" cy="4" r="2" /><circle cx="3.800" cy="12" r="2" /><path d="m5.500 5 8.5 7.500M5.500 11 14 3.500" /></>,
} satisfies Record<string, ReactNode>;

export type IconId = keyof typeof PATHS;
export const ICON_IDS = Object.keys(PATHS) as IconId[];

export function MenuIcon({ id }: { id: IconId }) {
  return (
    <svg className="menu-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      {PATHS[id]}
    </svg>
  );
}
