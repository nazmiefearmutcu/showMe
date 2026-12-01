/**
 * Held symbols for the news "Held" filter: open portfolio positions plus the saved
 * watchlist. Read-only: it never writes either store.
 *
 * The portfolio and watchlist modules are loaded on demand, not at import time, so a
 * news pane does not pull the sidecar and portfolio stack in before it is shown. The
 * portfolio is requested once when nothing has been fetched yet, the same one-time read
 * the chart position lines use. If either module fails to load, that source is simply
 * empty and the filter says so.
 */
import { useEffect, useMemo, useState } from "react";
import type { PortfolioGroup } from "@/lib/portfolio-store";
import type { WatchlistRow } from "@/lib/watchlist";

export interface HeldSymbols {
  /** Upper-case unique symbols from positions and the watchlist. */
  symbols: string[];
  /** Symbols that come from open positions only. */
  positionSymbols: string[];
  /** Symbols that come from the watchlist only. */
  watchlistSymbols: string[];
  /** The portfolio store has loaded at least once. */
  portfolioLoaded: boolean;
  /** The watchlist has been read at least once. */
  watchlistLoaded: boolean;
}

function normal(list: readonly string[]): string[] {
  return Array.from(
    new Set(list.map((s) => s.trim().toUpperCase()).filter(Boolean)),
  ).sort();
}

interface PortfolioSnapshot {
  groups: PortfolioGroup[];
  loaded: boolean;
}

export function useHeldSymbols(): HeldSymbols {
  const [portfolio, setPortfolio] = useState<PortfolioSnapshot>({
    groups: [],
    loaded: false,
  });
  const [watchRows, setWatchRows] = useState<WatchlistRow[] | null>(null);

  useEffect(() => {
    let alive = true;
    let unsubscribe: (() => void) | undefined;
    import("@/lib/portfolio-store")
      .then((mod) => {
        if (!alive) return;
        const store = mod.usePortfolioStore;
        const apply = () => {
          const s = store.getState();
          const groups = Array.isArray(s.groups) ? s.groups : [];
          setPortfolio({ groups, loaded: Boolean(s.lastFetchedAt) });
        };
        apply();
        unsubscribe = store.subscribe(apply);
        const s = store.getState();
        if (!s.lastFetchedAt && !s.loading) void s.loadPortfolio().catch(() => undefined);
      })
      .catch(() => {
        // Portfolio unavailable: positions stay empty and the filter says so.
      });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let unsubscribe: (() => void) | undefined;
    import("@/lib/watchlist")
      .then((mod) => {
        if (!alive) return;
        const load = () => {
          mod
            .ensureWatchlistLoaded()
            .then((rows) => {
              if (alive) setWatchRows(rows);
            })
            .catch(() => {
              if (alive) setWatchRows([]);
            });
        };
        load();
        unsubscribe = mod.subscribeWatchlist(load);
      })
      .catch(() => {
        if (alive) setWatchRows([]);
      });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, []);

  return useMemo<HeldSymbols>(() => {
    const positionSymbols = normal(
      portfolio.groups.flatMap((g) => (g.positions ?? []).map((p) => p.symbol)),
    );
    const watchlistSymbols = normal((watchRows ?? []).map((r) => r.symbol));
    return {
      symbols: normal([...positionSymbols, ...watchlistSymbols]),
      positionSymbols,
      watchlistSymbols,
      portfolioLoaded: portfolio.loaded,
      watchlistLoaded: watchRows !== null,
    };
  }, [portfolio, watchRows]);
}
