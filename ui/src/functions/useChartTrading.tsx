/**
 * Chart trading layer shared by every price-chart pane (GP, HP, TECH, DES,
 * CHGS): position / order lines for the chart, right-click Buy / Sell at a
 * price, and the floating position card. Render `overlay` inside the chart's
 * positioned frame and spread `chartProps` onto <Chart>.
 */
import { useState, type ReactNode } from "react";
import type { PositionLine } from "@/chart/types";
import { usePositionsForSymbol } from "@/lib/usePositionsForSymbol";
import { addSymbol } from "@/lib/watchlist";
import { toast } from "@/lib/toast";
import { ChartPositionCard } from "./ChartPositionCard";
import { ChartTradeTicket } from "./ChartTradeTicket";

export interface ChartTrading {
  chartProps: {
    positionLines: PositionLine[];
    onTradeAtPrice: (side: "buy" | "sell", price: number) => void;
    onAddToWatchlist: (symbol: string) => void;
  };
  overlay: ReactNode;
}

export function useChartTrading(
  scope: string,
  symbol: string | null | undefined,
  livePrice: number | null,
): ChartTrading {
  const { positions, lines } = usePositionsForSymbol(symbol, livePrice);
  const [trade, setTrade] = useState<{ side: "buy" | "sell"; price: number } | null>(null);
  const overlay = symbol ? (
    <>
      {positions.length > 0 && (
        <ChartPositionCard scope={scope} positions={positions} livePrice={livePrice} />
      )}
      {trade && (
        <ChartTradeTicket
          key={`${trade.side}-${trade.price}`}
          symbol={symbol}
          side={trade.side}
          price={trade.price}
          lastPrice={livePrice}
          onClose={() => setTrade(null)}
        />
      )}
    </>
  ) : null;
  return {
    chartProps: {
      positionLines: lines,
      onTradeAtPrice: (side, price) => setTrade({ side, price }),
      onAddToWatchlist: (sym) => {
        addSymbol(sym)
          .then(() => toast.success(`${sym} added to the watchlist`))
          .catch((err: unknown) =>
            toast.error(`Could not add ${sym}: ${err instanceof Error ? err.message : String(err)}`),
          );
      },
    },
    overlay,
  };
}
