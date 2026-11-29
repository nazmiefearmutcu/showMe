/**
 * Prediction-market strip for the home grid: the YES price of the newest open
 * markets on Polymarket and on Kalshi, side by side, each venue with its own
 * source, as-of and honest empty or outage state. A missing quote or a missing
 * 24h change is a dash, never zero.
 */
import { useEffect, useMemo } from "react";
import { Empty } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { useHomeRefreshEpoch } from "../home-refresh";
import { TileFooter, asOfLabel } from "./TileParts";

export type PredictionVenue = "polymarket" | "kalshi";

export interface PredictionRow {
  marketId: string;
  question: string;
  yesPrice: number;
  change24h: number | null;
  priceBasis: string | null;
  url: string | null;
}

interface PolyOutcomeRow {
  market_id?: string | null;
  question?: string | null;
  outcome?: string | null;
  price?: number | null;
  change_24h?: number | null;
  price_basis?: string | null;
  url?: string | null;
}

export interface PolyPayload {
  status?: string;
  reason?: string;
  rows?: PolyOutcomeRow[];
  as_of?: string | null;
  data_mode?: string;
}

const EMPTY_PAYLOAD: PolyPayload = {};
const YES_LABELS = new Set(["yes", "up", "true"]);
export const PREDICTION_ROWS = 4;
const VENUE_LABEL: Record<PredictionVenue, string> = {
  polymarket: "Polymarket",
  kalshi: "Kalshi",
};
const VENUE_SOURCE: Record<PredictionVenue, string> = {
  polymarket: "Polymarket Gamma (keyless)",
  kalshi: "Kalshi public markets (keyless)",
};

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * YES rows only, one per market, first `limit` in the provider's order. Rows without
 * a finite price are dropped rather than shown as zero.
 */
export function yesRows(
  payload: PolyPayload | undefined,
  limit = PREDICTION_ROWS,
): PredictionRow[] {
  const out: PredictionRow[] = [];
  const seen = new Set<string>();
  for (const r of payload?.rows ?? []) {
    if (
      !YES_LABELS.has(
        String(r.outcome ?? "")
          .trim()
          .toLowerCase(),
      )
    )
      continue;
    const price = finite(r.price);
    const id = String(r.market_id ?? r.question ?? "");
    if (price === null || !id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      marketId: id,
      question: String(r.question ?? id),
      yesPrice: price,
      change24h: finite(r.change_24h),
      priceBasis: r.price_basis ?? null,
      url: typeof r.url === "string" && /^https?:\/\//.test(r.url) ? r.url : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function formatYesPct(price: number): string {
  return `${(price * 100).toFixed(1)}%`;
}

/** Change in percentage points; null renders as a dash. */
export function formatChange24h(change: number | null): string {
  if (change === null) return "—";
  const pts = change * 100;
  const sign = pts > 0 ? "+" : pts < 0 ? "−" : "";
  return `${sign}${Math.abs(pts).toFixed(1)} pt`;
}

const BASIS_LABEL: Record<string, string> = {
  mid: "mid",
  last_trade: "last trade",
  derived_from_yes: "derived",
};

/** Stable params per venue so the fetch key does not change between renders. */
const VENUE_PARAMS: Record<
  PredictionVenue,
  { exchange: PredictionVenue; status: "open"; limit: number }
> = {
  polymarket: { exchange: "polymarket", status: "open", limit: PREDICTION_ROWS },
  kalshi: { exchange: "kalshi", status: "open", limit: PREDICTION_ROWS },
};

function VenueColumn({ venue }: { venue: PredictionVenue }) {
  const epoch = useHomeRefreshEpoch();
  const { state, data, error, refetch } = useFunction<PolyPayload>({
    code: "POLY",
    params: VENUE_PARAMS[venue],
  });
  useEffect(() => {
    if (epoch === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch is the trigger
  }, [epoch]);

  const payload: PolyPayload = data?.data ?? EMPTY_PAYLOAD;
  const rows = useMemo(() => yesRows(payload), [payload]);
  const asOf = typeof payload.as_of === "string" ? payload.as_of : null;
  const asOfMs = asOf ? Date.parse(asOf) : Number.NaN;
  const unavailable = payload.status === "provider_unavailable";

  let body;
  if (state === "error") {
    body = (
      <Empty
        title={`${VENUE_LABEL[venue]} unreachable`}
        body={error?.message ?? "Request failed."}
      />
    );
  } else if (unavailable) {
    body = (
      <Empty
        title={`${VENUE_LABEL[venue]} data unavailable`}
        body={payload.reason ?? "The provider did not answer. No odds are shown."}
      />
    );
  } else if (state !== "ok") {
    body = <p className="wgt__empty">Loading {VENUE_LABEL[venue]} markets</p>;
  } else if (rows.length === 0) {
    body = (
      <Empty title="No open markets" body="The provider returned no open YES quotes." />
    );
  } else {
    body = (
      <table className="wgt__table" aria-label={`${VENUE_LABEL[venue]} YES prices`}>
        <thead>
          <tr>
            <th scope="col">Market</th>
            <th scope="col" className="wgt__num">
              YES
            </th>
            <th scope="col" className="wgt__num">
              24h
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={r.marketId}
              title={
                r.priceBasis
                  ? `Price: ${BASIS_LABEL[r.priceBasis] ?? r.priceBasis}`
                  : undefined
              }
            >
              <td className="wgt__cell-text">
                {r.url ? (
                  <a href={r.url} target="_blank" rel="noopener noreferrer">
                    {r.question}
                  </a>
                ) : (
                  r.question
                )}
              </td>
              <td className="wgt__num u-tabular">{formatYesPct(r.yesPrice)}</td>
              <td
                className={`wgt__num u-tabular ${
                  r.change24h === null
                    ? "u-text-mute"
                    : r.change24h >= 0
                      ? "u-text-positive"
                      : "u-text-negative"
                }`}
                aria-label={r.change24h === null ? "24h change not published" : undefined}
              >
                {formatChange24h(r.change24h)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <section className="wgt__col" aria-label={`${VENUE_LABEL[venue]} markets`}>
      <h4 className="wgt__col-title">{VENUE_LABEL[venue]}</h4>
      {body}
      <TileFooter
        source={VENUE_SOURCE[venue]}
        asOf={asOfLabel(Number.isNaN(asOfMs) ? null : asOfMs)}
        note={rows.length > 0 ? "24h dash = not published" : undefined}
      />
    </section>
  );
}

export function PredictionStripTile() {
  return (
    <div className="wgt wgt--predictions" data-testid="widget-prediction-strip">
      <VenueColumn venue="polymarket" />
      <VenueColumn venue="kalshi" />
    </div>
  );
}
