/**
 * Market pulse leader boards: the largest S&P 500 names by market cap, with
 * NYSE-listed and Nasdaq-listed cuts. Ranking happens in the PLDR handler; this
 * component only shows what came back. A missing price or cap is a gap ("—"),
 * never a zero, and an outage names the reason instead of showing rows.
 */
import { useState } from "react";
import { ChangeText, Empty, Tabs } from "@/design-system";
import { formatPrice } from "@/lib/format";
import { useFunction } from "@/lib/useFunction";
import { formatCompact } from "@/viz";
import { TileFooter, asOfLabel } from "./TileParts";

export interface LeaderRow {
  symbol: string;
  name: string | null;
  exchange: string | null;
  price: number | null;
  change_pct: number | null;
  market_cap: number | null;
  currency: string | null;
  as_of: string | null;
}

interface LeaderBoard {
  label: string;
  venue: string | null;
  rows: LeaderRow[];
  eligible: number;
}

export interface LeadersPayload {
  status?: string;
  reason?: string;
  universe?: string;
  universe_size?: number;
  quoted?: number;
  capped?: number;
  as_of?: string | null;
  boards?: Record<string, LeaderBoard>;
}

const BOARD_TABS = [
  { id: "sp500", label: "S&P 500" },
  { id: "nyse", label: "NYSE" },
  { id: "nasdaq", label: "Nasdaq" },
] as const;

type BoardId = (typeof BOARD_TABS)[number]["id"];

/** Refresh cadence for the leader boards; the live policy honours it. */
const LEADERS_REFRESH_MS = 60_000;

function asOfMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function LeadersPanel() {
  const [board, setBoard] = useState<BoardId>("sp500");
  const call = useFunction<LeadersPayload>({
    code: "PLDR",
    autoRefreshMs: LEADERS_REFRESH_MS,
  });
  const payload = call.data?.data;
  const unavailable = call.state === "error" || payload?.status === "provider_unavailable";
  const current = payload?.boards?.[board];

  return (
    <div className="wgt__stack" data-testid="pulse-leaders">
      <Tabs
        items={BOARD_TABS.map((t) => ({ id: t.id, label: t.label }))}
        active={board}
        onChange={(id) => setBoard(id as BoardId)}
        variant="segmented"
        ariaLabel="Leader board"
      />
      {unavailable ? (
        <Empty
          title="Leader boards unavailable"
          body={
            payload?.reason ??
            "The quote provider did not answer. Boards appear when quotes return."
          }
        />
      ) : !payload || !current ? (
        <p className="wgt__muted" data-testid="pulse-leaders-loading">
          Loading leader boards…
        </p>
      ) : current.rows.length === 0 ? (
        <Empty
          title="Nothing ranked yet"
          body={`No ${current.label.toLowerCase()} name has both a price and a market cap.`}
        />
      ) : (
        <>
          <p className="wgt__caption" data-testid="pulse-leaders-caption">
            {current.label}: {current.rows.length} shown of {current.eligible} ranked.{" "}
            {payload.quoted ?? 0} of {payload.universe_size ?? 0} S&P 500 names priced.
          </p>
          <table className="wgt__table" data-testid="pulse-leaders-table">
            <caption className="wgt__sr">{current.label} by market cap</caption>
            <thead>
              <tr>
                <th scope="col" className="wgt__num">
                  #
                </th>
                <th scope="col">Symbol</th>
                <th scope="col" className="wgt__num">
                  Market cap
                </th>
                <th scope="col" className="wgt__num">
                  Price
                </th>
                <th scope="col" className="wgt__num">
                  Day
                </th>
              </tr>
            </thead>
            <tbody>
              {current.rows.map((row, i) => (
                <tr key={row.symbol} data-testid={`pulse-leader-${row.symbol}`}>
                  <td className="wgt__num">{i + 1}</td>
                  <td>
                    <span className="wgt__sym">{row.symbol}</span>
                    {row.name ? <span className="wgt__muted"> {row.name}</span> : null}
                  </td>
                  <td className="wgt__num">{formatCompact(row.market_cap)}</td>
                  <td className="wgt__num">{formatPrice(row.price)}</td>
                  <td className="wgt__num">
                    <ChangeText value={row.change_pct} suffix="%" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <TileFooter
        source="Yahoo quote batch (delayed, keyless); S&P 500 constituent snapshot"
        asOf={asOfLabel(asOfMs(payload?.as_of))}
      />
    </div>
  );
}
