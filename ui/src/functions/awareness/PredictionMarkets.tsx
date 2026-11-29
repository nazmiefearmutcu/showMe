import { useMemo, useState } from "react";
import { useFunction } from "@/lib/useFunction";
import { TimeSeriesChart, formatCompact } from "@/viz";
import type { TsPoint, TsSeries } from "@/viz/timeseries";

/** PMHL refreshes on its own; the cadence matches the market feeds' own update rate. */
export const PMHL_REFRESH_MS = 300_000;

export interface PmhlHistory {
  points: { t: string; p: number }[];
  fetched_at: string | null;
  source_label?: string | null;
  reason: string | null;
}

export interface PmhlMarket {
  source: "polymarket" | "manifold";
  market_id: string;
  question: string;
  url: string | null;
  yes_probability: number | null;
  volume: number | null;
  liquidity: number | null;
  end_date: string | null;
  currency: string;
  matched_terms: string[];
  headline_index: number;
  /** The headline text the backend matched this market to (the cleaned list the backend saw). */
  headline?: string;
  history?: PmhlHistory;
}

/** The headline a market was matched to: the backend's text when sent, else the list index as a fallback. */
export function matchedHeadline(market: PmhlMarket, headlines: string[]): string | null {
  if (typeof market.headline === "string" && market.headline.trim()) return market.headline;
  return headlines[market.headline_index] ?? null;
}

export interface PmhlSource {
  id: string;
  status: "ok" | "error";
  count: number | null;
  reason: string | null;
}

export interface PmhlPayload {
  status: "ok" | "empty" | "provider_unavailable";
  reason?: string | null;
  markets: PmhlMarket[];
  sources: PmhlSource[];
  label: string;
  as_of: string;
  headline_count?: number;
}

function pct(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return "—";
  return `${(p * 100).toFixed(1)}%`;
}

function stamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

/** Yes-probability history as chart points; a null or non-finite value stays a gap in the kit. */
export function historySeries(market: PmhlMarket): TsSeries {
  const points: TsPoint[] = (market.history?.points ?? []).map((pt) => ({
    t: Date.parse(pt.t),
    v: Number.isFinite(pt.p) ? pt.p : null,
  }));
  return { id: market.market_id, label: "Yes probability", points, kind: "line" };
}

/**
 * Prediction markets linked to the headlines on screen: open Polymarket (real money) and Manifold
 * (play money) markets whose questions share distinctive words with a headline. Odds are
 * market-implied, never a forecast of record. A source that failed is named; a headline with no
 * match gets no market.
 */
export function PredictionMarketsPanel({ headlines }: { headlines: string[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const enabled = headlines.length > 0;
  const params = useMemo(() => ({ headlines: headlines.slice(0, 50) }), [headlines]);
  const result = useFunction<PmhlPayload>({
    code: "PMHL",
    params,
    enabled,
    autoRefreshMs: PMHL_REFRESH_MS,
  });
  const payload = result.data?.data ?? null;

  return (
    <section className="aw-drawer__section aw-pmkt" aria-label="Prediction markets">
      <h4 className="aw-drawer__h">
        Prediction markets{" "}
        <span className="aw-mono">market-implied odds, not a forecast</span>
      </h4>
      {!enabled ? (
        <p className="aw-drawer__empty">
          Prediction markets link to the headlines on screen; none are shown yet.
        </p>
      ) : result.state === "loading" || result.state === "idle" ? (
        <p className="aw-drawer__empty">Linking prediction markets to headlines.</p>
      ) : result.state === "error" || !payload ? (
        <p className="aw-drawer__empty" role="note">
          Prediction markets could not be loaded.
        </p>
      ) : payload.status === "provider_unavailable" ? (
        <p className="aw-drawer__empty" role="note">
          Neither market source answered. {payload.reason ?? ""}
        </p>
      ) : payload.markets.length === 0 ? (
        <p className="aw-drawer__empty">
          No open market shares at least two distinctive words with the headlines on screen.
        </p>
      ) : (
        <PmktBody
          payload={payload}
          selected={selected}
          onSelect={setSelected}
          headlines={headlines}
        />
      )}
      {payload ? (
        <p className="aw-drawer__empty aw-mono">
          {payload.sources
            .map((s) =>
              s.status === "ok"
                ? `${s.id === "polymarket" ? "Polymarket" : "Manifold"} ${s.count ?? 0} open`
                : `${s.id === "polymarket" ? "Polymarket" : "Manifold"} unavailable (${s.reason ?? "no reason given"})`,
            )
            .join(" · ")}
          {payload.as_of ? ` · as of ${stamp(payload.as_of)}` : ""}
        </p>
      ) : null}
    </section>
  );
}

function PmktBody({
  payload,
  selected,
  onSelect,
  headlines,
}: {
  payload: PmhlPayload;
  selected: string | null;
  onSelect: (id: string) => void;
  headlines: string[];
}) {
  const active =
    payload.markets.find((m) => `${m.source}:${m.market_id}` === selected) ??
    payload.markets[0];
  const activeKey = `${active.source}:${active.market_id}`;
  const series = historySeries(active);
  const hasPoints = series.points.some((p) => p.v !== null);
  return (
    <>
      <ul className="aw-pmkt__list" aria-label="Linked markets">
        {payload.markets.map((m) => {
          const key = `${m.source}:${m.market_id}`;
          const on = key === activeKey;
          const headline = matchedHeadline(m, headlines);
          return (
            <li key={key} className="aw-pmkt__row">
              <button
                type="button"
                className="aw-pmkt__pick"
                aria-pressed={on}
                onClick={() => onSelect(key)}
              >
                <span className="aw-chip aw-mono">
                  {m.source === "polymarket"
                    ? "Polymarket · real money"
                    : "Manifold · play money"}
                </span>{" "}
                <span className="aw-pmkt__q">{m.question}</span>
              </button>
              <span
                className="aw-pmkt__yes aw-mono"
                style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}
              >
                Yes {pct(m.yes_probability)}
              </span>
              <span className="aw-pmkt__meta aw-mono">
                vol {formatCompact(m.volume)} {m.currency.startsWith("M$") ? "M$" : "USD"}
                {m.matched_terms.length ? ` · matched ${m.matched_terms.join(", ")}` : ""}
                {headline ? ` · “${headline.slice(0, 80)}”` : ""}
              </span>
            </li>
          );
        })}
      </ul>
      {hasPoints ? (
        <TimeSeriesChart
          series={[series]}
          height={150}
          hidePresets
          hideValueModes
          valueFormat={{ suffix: "%", multiplier: 100, decimals: 0 }}
          source={active.history?.source_label ?? null}
          asOf={active.history?.fetched_at ?? null}
          exportName={`prediction-market-${active.market_id}`}
          testId="pmkt-history"
        />
      ) : (
        <p className="aw-drawer__empty" role="note">
          {active.history?.reason ?? "No probability history for this market."}
        </p>
      )}
    </>
  );
}
