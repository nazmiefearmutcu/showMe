/**
 * Six named home-grid templates. Each one is a fixed, valid placement (no
 * overlaps, inside 12 columns) built from the widget registry's minimums.
 */
import {
  clampItem,
  compact,
  isValidLayout,
  type GridLayout,
  type GridItem,
} from "./layout-math";
import { widgetDef } from "./widget-registry";

export interface TemplatePlacement {
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface GridTemplate {
  id: string;
  name: string;
  description: string;
  placements: readonly TemplatePlacement[];
}

export const GRID_TEMPLATES: readonly GridTemplate[] = [
  {
    id: "overview",
    name: "Overview",
    description: "Ticker, brief and market read on top; movers and watchlist below.",
    placements: [
      { kind: "ticker-strip", x: 0, y: 0, w: 12, h: 3 },
      { kind: "brief", x: 0, y: 3, w: 6, h: 8 },
      { kind: "market-pulse", x: 6, y: 3, w: 6, h: 8 },
      { kind: "movers", x: 0, y: 11, w: 6, h: 8 },
      { kind: "watchlist", x: 6, y: 11, w: 6, h: 8 },
    ],
  },
  {
    id: "trader",
    name: "Trader",
    description: "Tape, movers and watchlist side by side for fast execution reads.",
    placements: [
      { kind: "ticker-strip", x: 0, y: 0, w: 12, h: 3 },
      { kind: "watchlist", x: 0, y: 3, w: 4, h: 9 },
      { kind: "movers", x: 4, y: 3, w: 4, h: 9 },
      { kind: "crypto-trade-tape", x: 8, y: 3, w: 4, h: 9 },
      { kind: "status-clock", x: 0, y: 12, w: 4, h: 3 },
    ],
  },
  {
    id: "crypto",
    name: "Crypto",
    description: "Trade tape, top list and quick ask for the crypto desk.",
    placements: [
      { kind: "crypto-trade-tape", x: 0, y: 0, w: 4, h: 8 },
      { kind: "crypto-top", x: 4, y: 0, w: 4, h: 7 },
      { kind: "basket-performance", x: 8, y: 0, w: 4, h: 6 },
      { kind: "ai-quick-ask", x: 0, y: 8, w: 6, h: 3 },
      { kind: "status-clock", x: 6, y: 8, w: 4, h: 3 },
    ],
  },
  {
    id: "options",
    name: "Options",
    description: "Options snapshot with the max-pain and open-interest profile.",
    placements: [
      { kind: "options-snapshot", x: 0, y: 0, w: 4, h: 7 },
      { kind: "max-pain-oi", x: 4, y: 0, w: 8, h: 7 },
      { kind: "watchlist", x: 0, y: 7, w: 6, h: 6 },
      { kind: "status-clock", x: 6, y: 7, w: 6, h: 3 },
    ],
  },
  {
    id: "research",
    name: "Research",
    description: "Macro series, brief and basket returns for longer reads.",
    placements: [
      { kind: "macro-series", x: 0, y: 0, w: 6, h: 6 },
      { kind: "basket-performance", x: 6, y: 0, w: 6, h: 6 },
      { kind: "brief", x: 0, y: 6, w: 8, h: 8 },
      { kind: "ai-quick-ask", x: 8, y: 6, w: 4, h: 4 },
    ],
  },
  {
    id: "minimal",
    name: "Minimal",
    description: "Only the ticker strip and the status clock.",
    placements: [
      { kind: "ticker-strip", x: 0, y: 0, w: 12, h: 3 },
      { kind: "status-clock", x: 0, y: 3, w: 4, h: 3 },
    ],
  },
];

export function templateById(id: string): GridTemplate | undefined {
  return GRID_TEMPLATES.find((t) => t.id === id);
}

/** Builds a GridLayout from a template; item ids equal their kind (one instance each). */
export function layoutFromTemplate(template: GridTemplate): GridLayout {
  const items: GridItem[] = template.placements.map((p) => {
    const def = widgetDef(p.kind);
    return clampItem({
      id: p.kind,
      kind: p.kind,
      x: p.x,
      y: p.y,
      w: p.w,
      h: p.h,
      minW: def?.minW ?? 2,
      minH: def?.minH ?? 2,
    });
  });
  const layout: GridLayout = { version: 1, items: compact(items) };
  if (!isValidLayout(layout)) {
    throw new Error(`grid template "${template.id}" has an invalid placement`);
  }
  return layout;
}
