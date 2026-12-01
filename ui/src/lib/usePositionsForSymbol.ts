/**
 * Open positions and working orders on one symbol, across every connected
 * account — the shared feed for chart position lines and the position card.
 *
 * Reads the portfolio store; the first chart to mount triggers one portfolio
 * read when nothing has been fetched yet (PORT and order fills refresh the
 * store after that). With no connected accounts the lists are simply empty.
 */
import { useEffect, useMemo } from "react";
import {
  usePortfolioStore,
  type PortfolioGroup,
  type PortfolioPosition,
} from "./portfolio-store";
import { useTradingStore } from "./trading-store";
import { useAppStore } from "./store";
import { buildPositionLines, symbolKey } from "@/chart/position-lines";
import type { PositionLine } from "@/chart/types";

export interface SymbolPosition {
  group: PortfolioGroup;
  position: PortfolioPosition;
}

export interface PositionsForSymbol {
  positions: SymbolPosition[];
  lines: PositionLine[];
  groups: PortfolioGroup[];
}

let requestedOnce = false;
const EMPTY_GROUPS: PortfolioGroup[] = [];

/** Test seam: let the next mount request the portfolio again. */
export function __resetPositionsRequestForTests(): void {
  requestedOnce = false;
}

export function usePositionsForSymbol(
  symbol: string | null | undefined,
  markPrice?: number | null,
): PositionsForSymbol {
  const storeGroups = usePortfolioStore((s) => s.groups);
  /* A malformed aggregate payload must never take a chart pane down. */
  const groups = Array.isArray(storeGroups) ? storeGroups : EMPTY_GROUPS;
  const lastResult = useTradingStore((s) => s.lastResult);

  /* One portfolio read when the first chart mounts. The load flags are read,
     not subscribed: a background read toggling `loading` must not re-render
     the host pane (only real position changes should). */
  /* …and only once the sidecar port is known: a request issued before boot
     would make sidecarFetch discover the port mid-mount and re-run every
     data hook on the pane. */
  const sidecarPort = useAppStore((s) => s.sidecarPort);
  useEffect(() => {
    if (sidecarPort == null) return;
    const st = usePortfolioStore.getState();
    if (requestedOnce || st.lastFetchedAt || st.loading) return;
    requestedOnce = true;
    void st.loadPortfolio();
  }, [sidecarPort]);

  /* An order placed or a position closed from any surface refreshes the book. */
  useEffect(() => {
    if (lastResult?.ok && (lastResult.kind === "submit" || lastResult.kind === "close"))
      void usePortfolioStore.getState().loadPortfolio();
  }, [lastResult]);

  return useMemo(() => {
    if (!symbol) return { positions: [], lines: [], groups };
    const key = symbolKey(symbol);
    const positions: SymbolPosition[] = [];
    for (const group of groups) {
      for (const position of Array.isArray(group.positions) ? group.positions : []) {
        if (symbolKey(position.symbol) === key && Number(position.quantity) !== 0)
          positions.push({ group, position });
      }
    }
    return { positions, lines: buildPositionLines(symbol, groups, markPrice), groups };
  }, [symbol, groups, markPrice]);
}
