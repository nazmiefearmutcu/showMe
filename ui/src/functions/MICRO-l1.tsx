/**
 * MICRO helpers for the two states that have no full ladder:
 *
 *  - MicroL1Card: an equity top-of-book quote. The feed carries bid and ask
 *    prices only, so the card shows one level per side with an explicit L1
 *    badge and says that Level 2 needs a broker feed. No sizes are invented.
 *  - MicroDepthFooter: a footer under the cumulative depth chart with the
 *    spread band and the book imbalance (bid share vs ask share).
 *
 * Both states show their source and as-of; a missing value renders as an
 * em dash, never as zero.
 */
import type { CSSProperties } from "react";
import { Pill, StatCard } from "@/design-system";

const SPREAD_BAND_SCALE_BPS = 20;

/** Share of bid and ask size and the signed imbalance in [-1, 1]; null when empty. */
export function imbalanceShares(
  bidQty: number | null | undefined,
  askQty: number | null | undefined,
): { bidShare: number; askShare: number; imbalance: number } | null {
  if (bidQty == null || askQty == null) return null;
  if (!Number.isFinite(bidQty) || !Number.isFinite(askQty)) return null;
  const total = bidQty + askQty;
  if (!(total > 0)) return null;
  return {
    bidShare: bidQty / total,
    askShare: askQty / total,
    imbalance: (bidQty - askQty) / total,
  };
}

/** Spread drawn on a fixed 0..20 bps scale, clamped to [0, 1]; null when unknown. */
export function spreadBandFraction(spreadBps: number | null | undefined): number | null {
  if (spreadBps == null || !Number.isFinite(spreadBps) || spreadBps < 0) return null;
  return Math.min(1, spreadBps / SPREAD_BAND_SCALE_BPS);
}

function fmtPx(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const digits = a >= 1000 ? 2 : a >= 1 ? 4 : 6;
  return v.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: digits,
  });
}

function fmtBps(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? "—" : `${v.toFixed(2)} bps`;
}

function fmtPct(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(1)}%`;
}

function fmtSigned(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}`;
}

export interface MicroL1CardProps {
  symbol: string;
  bestBid: number | null;
  bestAsk: number | null;
  mid: number | null;
  spread: number | null;
  spreadBps: number | null;
  /** Provider observation time of the quote; null when the provider gave none. */
  asOf: string | null;
  /** When showMe fetched the quote (retrieval clock, not the quote time). */
  retrievedAt?: string | null;
  source: string | null;
  methodology?: string;
}

export function MicroL1Card({
  symbol,
  bestBid,
  bestAsk,
  mid,
  spread,
  spreadBps,
  asOf,
  retrievedAt,
  source,
  methodology,
}: MicroL1CardProps) {
  return (
    <section aria-label="Top-of-book quote" style={wrapStyle} data-testid="micro-l1-card">
      <div style={badgeRowStyle}>
        <Pill tone="warn" variant="soft" withDot={false}>
          L1 · quote only
        </Pill>
        <span style={noteStyle}>
          {symbol}: Level 2 depth needs a broker feed. Sizes and extra levels are not shown.
        </span>
      </div>
      <div style={gridStyle}>
        <StatCard
          label="Best bid"
          value={fmtPx(bestBid)}
          caption="top of book"
          tone="neutral"
        />
        <StatCard
          label="Best ask"
          value={fmtPx(bestAsk)}
          caption="top of book"
          tone="neutral"
        />
        <StatCard label="Mid" value={fmtPx(mid)} caption="(bid + ask) / 2" tone="neutral" />
        <StatCard
          label="Spread"
          value={spread != null ? fmtPx(spread) : "—"}
          caption={fmtBps(spreadBps)}
          tone="neutral"
        />
      </div>
      <p style={metaStyle}>
        Source: {source ?? "quote provider"} · as of {asOf ?? "— (provider gave no quote time)"}
        {retrievedAt ? ` · retrieved ${retrievedAt}` : ""}
      </p>
      {methodology ? <p style={metaStyle}>{methodology}</p> : null}
    </section>
  );
}

export interface MicroDepthFooterProps {
  spreadBps: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  bidQty: number | null;
  askQty: number | null;
}

export function MicroDepthFooter({
  spreadBps,
  bestBid,
  bestAsk,
  bidQty,
  askQty,
}: MicroDepthFooterProps) {
  const band = spreadBandFraction(spreadBps);
  const shares = imbalanceShares(bidQty, askQty);
  return (
    <footer style={footerStyle} aria-label="Depth footer" data-testid="micro-depth-footer">
      <div style={cellStyle}>
        <span style={labelStyle}>Spread band</span>
        <div style={bandRowStyle}>
          <span style={tabularStyle}>{fmtPx(bestBid)}</span>
          <div
            role="meter"
            aria-label="Spread on a 0 to 20 bps scale"
            aria-valuemin={0}
            aria-valuemax={SPREAD_BAND_SCALE_BPS}
            aria-valuenow={spreadBps ?? undefined}
            style={trackStyle}
          >
            <div
              style={{
                ...fillStyle,
                width: band == null ? "0%" : `${Math.max(band * 100, 1).toFixed(1)}%`,
              }}
            />
          </div>
          <span style={tabularStyle}>{fmtPx(bestAsk)}</span>
        </div>
        <span style={metaStyle}>{fmtBps(spreadBps)} · scale 0 to 20 bps</span>
      </div>
      <div style={cellStyle}>
        <span style={labelStyle}>Imbalance</span>
        <span style={{ ...tabularStyle, fontSize: 15 }}>
          {shares ? fmtSigned(shares.imbalance) : "—"}
        </span>
        <span style={metaStyle}>
          bid {shares ? fmtPct(shares.bidShare) : "—"} · ask{" "}
          {shares ? fmtPct(shares.askShare) : "—"}
        </span>
      </div>
    </footer>
  );
}

const wrapStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 12,
  padding: "4px 0",
};
const badgeRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
};
const noteStyle: CSSProperties = { color: "var(--text-mute)", fontSize: 12 };
const gridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
};
const metaStyle: CSSProperties = { color: "var(--text-mute)", fontSize: 11, margin: 0 };
const footerStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
  gap: 16,
  padding: "10px 12px",
  borderTop: "1px solid var(--border-subtle)",
};
const cellStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  minWidth: 0,
};
const labelStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: 11,
  textTransform: "uppercase",
  letterSpacing: "0.04em",
};
const bandRowStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 8 };
const trackStyle: CSSProperties = {
  flex: 1,
  height: 6,
  borderRadius: 3,
  background: "var(--surface-2)",
  overflow: "hidden",
};
const fillStyle: CSSProperties = { height: "100%", background: "var(--accent)" };
const tabularStyle: CSSProperties = {
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};
