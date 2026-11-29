/**
 * OSA strategy ribbon — net premium, max gain / loss, breakevens, probability
 * of profit, net Greeks and the margin estimate, each with its method.
 *
 * Every figure is a Black-Scholes model output from the backend `analytics`
 * block. A null value renders an em-dash with its reason, never a zero. The
 * ribbon states its source and as-of time.
 */
import type { CSSProperties } from "react";
import { formatNumber, formatNumberFixed } from "@/lib/format";
import type { OsaAnalytics, OsaAnalyticsValue } from "./OSA-model";

export interface OsaRibbonProps {
  analytics: OsaAnalytics | undefined;
  /** Net premium fallback when the analytics block is missing. */
  netDebit: number | null;
}

const DASH = "—";

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function signed(v: number | null, digits = 2): string {
  if (v == null) return DASH;
  return `${v > 0 ? "+" : ""}${formatNumberFixed(v, digits)}`;
}

function extremeValue(
  ext: OsaAnalyticsValue | undefined,
  unlimitedWhen: "unbounded" | null,
): string {
  if (!ext) return DASH;
  if (ext.state === "unbounded" && unlimitedWhen) return "Unlimited";
  return signed(finite(ext.value));
}

function extremeCaption(ext: OsaAnalyticsValue | undefined, kind: "gain" | "loss"): string {
  if (!ext || finite(ext.value) == null) return "no value on the visible grid";
  if (ext.state === "unbounded")
    return kind === "gain" ? "rises past the grid high" : "falls past the grid high";
  if (ext.state === "grid_edge")
    return kind === "gain"
      ? "best at the grid low; may extend lower"
      : "worst at the grid low; may extend lower";
  return "best within the visible grid";
}

export function OsaRibbon({ analytics, netDebit }: OsaRibbonProps) {
  const premium = finite(analytics?.net_premium) ?? netDebit;
  const premiumNote =
    premium == null ? "no price yet" : premium < 0 ? "credit received" : "debit paid";
  const pop = finite(analytics?.pop?.value);
  const sigma = finite(analytics?.pop?.sigma);
  const greeks = analytics?.greeks;
  const margin = analytics?.margin;
  const breakevens = analytics?.breakevens ?? [];
  const multiplier = analytics?.contract_multiplier ?? 100;
  const asOf = analytics?.as_of ? formatAsOf(analytics.as_of) : null;

  return (
    <section aria-label="Strategy ribbon" style={ribbonStyle}>
      <div style={rowStyle}>
        <span className="u-text-mute" style={labelStyle}>
          NET PREMIUM
        </span>
        <span style={valueStyle}>{signed(premium)}</span>
        <span className="u-text-mute" style={noteStyle}>
          {premiumNote}
        </span>
      </div>

      <div style={rowStyle}>
        <span className="u-text-mute" style={labelStyle}>
          PROBABILITY OF PROFIT
        </span>
        <span style={valueStyle}>
          {pop == null ? DASH : `${formatNumberFixed(pop * 100, 1)}%`}
        </span>
        <span className="u-text-mute" style={noteStyle}>
          {pop == null
            ? (analytics?.pop?.reason ?? "needs a valid IV and expiry")
            : `risk-neutral lognormal, sigma ${sigma == null ? DASH : formatNumberFixed(sigma * 100, 1)}% (weighted leg IV)`}
        </span>
      </div>

      <div style={rowStyle}>
        <span className="u-text-mute" style={labelStyle}>
          MAX GAIN
        </span>
        <span style={valueStyle}>{extremeValue(analytics?.max_gain, "unbounded")}</span>
        <span className="u-text-mute" style={noteStyle}>
          {extremeCaption(analytics?.max_gain, "gain")}
        </span>
        <span className="u-text-mute" style={labelStyle}>
          MAX LOSS
        </span>
        <span style={valueStyle}>{extremeValue(analytics?.max_loss, "unbounded")}</span>
        <span className="u-text-mute" style={noteStyle}>
          {extremeCaption(analytics?.max_loss, "loss")}
        </span>
        <span className="u-text-mute" style={labelStyle}>
          BREAKEVENS
        </span>
        <span style={valueStyle}>
          {breakevens.length
            ? breakevens.map((b) => formatNumber(b, 2)).join(" / ")
            : "none on grid"}
        </span>
      </div>

      <div style={rowStyle}>
        <span className="u-text-mute" style={labelStyle}>
          NET GREEKS PER SHARE
        </span>
        <GreekCell label="Delta" value={finite(greeks?.delta)} digits={3} />
        <GreekCell label="Gamma" value={finite(greeks?.gamma)} digits={4} />
        <GreekCell label="Theta /day" value={finite(greeks?.theta)} digits={3} />
        <GreekCell label="Vega /vol pt" value={finite(greeks?.vega)} digits={3} />
      </div>

      <div style={rowStyle}>
        <span className="u-text-mute" style={labelStyle}>
          MARGIN ESTIMATE
        </span>
        <span style={valueStyle}>
          {finite(margin?.value) == null
            ? DASH
            : formatNumberFixed(finite(margin?.value) as number, 2)}
        </span>
        <span className="u-text-mute" style={noteStyle}>
          {finite(margin?.value) == null
            ? (margin?.reason ?? "no estimate")
            : `${margin?.method ?? ""} · per share, x${multiplier} per contract`}
        </span>
      </div>

      <div className="u-text-mute" style={sourceStyle}>
        source: {analytics?.source ?? "black_scholes_formula"}
        {asOf ? ` · as of ${asOf}` : ""} · model output, not a market quote
      </div>
    </section>
  );
}

function GreekCell({
  label,
  value,
  digits,
}: {
  label: string;
  value: number | null;
  digits: number;
}) {
  return (
    <span style={greekStyle}>
      <span className="u-text-mute">{label}</span>
      <span style={valueStyle}>{value == null ? DASH : signed(value, digits)}</span>
    </span>
  );
}

function formatAsOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

const ribbonStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  minWidth: 0,
};

const rowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "baseline",
  gap: 14,
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-sm)",
};

const labelStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.05em",
};

const greekStyle: CSSProperties = {
  display: "inline-flex",
  gap: 6,
  alignItems: "baseline",
};

const valueStyle: CSSProperties = {
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
  color: "var(--text-primary)",
  fontWeight: 600,
};

const noteStyle: CSSProperties = { fontSize: "var(--font-size-2xs)" };

const sourceStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  fontFamily: "var(--font-mono)",
};

export const __ribbonInternals = { signed, formatAsOf };
