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
  const fetchedAt = usePortfolioStore((s) => s.lastFetchedAt);
  const loading = usePortfolioStore((s) => s.loading);
  const loadPortfolio = usePortfolioStore((s) => s.loadPortfolio);
  const lastResult = useTradingStore((s) => s.lastResult);

  useEffect(() => {
    if (requestedOnce || fetchedAt || loading) return;
    requestedOnce = true;
    void loadPortfolio();
  }, [fetchedAt, loading, loadPortfolio]);

  /* An order placed or a position closed from any surface refreshes the book. */
  useEffect(() => {
    if (lastResult?.ok && (lastResult.kind === "submit" || lastResult.kind === "close"))
      void loadPortfolio();
  }, [lastResult, loadPortfolio]);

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
