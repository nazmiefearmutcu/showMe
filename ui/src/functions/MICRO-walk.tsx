/**
 * MICRO slippage walk — pre-trade fill estimate on the crypto L2 snapshot.
 *
 * The user enters an order size in base units and a side. The backend walks the
 * same Binance ladder the pane displays (MICRO handler, `walk` block) and reports
 * the average fill, slippage against the touch in basis points, the levels used,
 * and whether the size exceeds the displayed depth. The size-to-depth chart plots
 * the slippage a fill of each cumulative size would carry (`walk.curve`).
 *
 * Crypto only: the walk needs a Binance L2 snapshot. Nothing here is estimated
 * client-side; a missing value shows as a dash.
 */
import { StatCard, Pill } from "@/design-system";
import { BarChart, Segmented } from "@/viz";
import type { CSSProperties } from "react";

export type WalkSide = "buy" | "sell";

export interface MicroWalkLevel {
  level: number;
  price: number | null;
  cum_size: number | null;
  avg_fill: number | null;
  slippage_bps: number | null;
}

export interface MicroWalk {
  status?: string;
  reason?: string | null;
  side?: string;
  size?: number | null;
  best_price?: number | null;
  avg_fill?: number | null;
  filled?: number | null;
  unfilled?: number | null;
  levels_used?: number | null;
  slippage_bps?: number | null;
  depth_total?: number | null;
  levels_per_side?: number | null;
  touch_basis?: string | null;
  source?: string | null;
  curve?: MicroWalkLevel[] | null;
}

export const WALK_SIDE_OPTIONS: { id: WalkSide; label: string; title: string }[] = [
  { id: "buy", label: "Buy (asks)", title: "Walk the ask ladder from the best ask upward" },
  {
    id: "sell",
    label: "Sell (bids)",
    title: "Walk the bid ladder from the best bid downward",
  },
];

const controlRow: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 12,
  alignItems: "flex-end",
};

const fieldLabel: CSSProperties = {
  display: "grid",
  gap: 4,
  fontSize: 12,
  color: "var(--text-mute)",
};

const numberInput: CSSProperties = {
  width: 160,
  padding: "6px 8px",
  borderRadius: 6,
  border: "1px solid var(--border-strong)",
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};

const statGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
};

const muted: CSSProperties = { margin: 0, color: "var(--text-mute)", fontSize: 12 };

function fmtPrice(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function fmtBps(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const v = Math.abs(value) < 0.005 ? 0 : value;
  return `${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} bps`;
}

function fmtSize(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

/** A walk that succeeded (has numbers) versus one that was refused or has no depth. */
function walkHasFill(walk: MicroWalk): boolean {
  return walk.status === "full" || walk.status === "exceeds_displayed_depth";
}

export interface MicroSlippageWalkProps {
  /** Walk block from the MICRO payload; null until a size is requested. */
  walk: MicroWalk | null;
  sizeText: string;
  onSizeChange: (text: string) => void;
  side: WalkSide;
  onSideChange: (side: WalkSide) => void;
  symbol: string;
  asOf: string | null;
}

export function MicroSlippageWalk({
  walk,
  sizeText,
  onSizeChange,
  side,
  onSideChange,
  symbol,
  asOf,
}: MicroSlippageWalkProps) {
  const curve = walk?.curve ?? [];
  const size = walk?.size ?? null;
  const categories = curve.map((row) => fmtSize(row.cum_size));
  // The marker sits on the first level whose cumulative size reaches the walk size.
  const markerLevel =
    size != null
      ? curve.find((row) => row.cum_size != null && row.cum_size >= size)
      : undefined;
  const markers =
    markerLevel && markerLevel.cum_size != null
      ? [{ at: fmtSize(markerLevel.cum_size), label: "walk size" }]
      : [];
  const slippageValues = curve.map((row) => row.slippage_bps ?? null);
  const exceeds = walk?.status === "exceeds_displayed_depth";
  const levelsPerSide = walk?.levels_per_side ?? null;

  return (
    <section aria-label="Pre-trade slippage walk" className="micro-walk u-grid-gap-14">
      <div style={controlRow}>
        <label style={fieldLabel}>
          <span>Order size ({symbol.replace(/USDT$/, "") || "base"})</span>
          <input
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            value={sizeText}
            onChange={(e) => onSizeChange(e.target.value)}
            placeholder="e.g. 0.5"
            aria-label="Order size in base units"
            style={numberInput}
          />
        </label>
        <div style={fieldLabel}>
          <span>Side</span>
          <Segmented<WalkSide>
            ariaLabel="Walk side"
            value={side}
            onChange={onSideChange}
            options={WALK_SIDE_OPTIONS}
          />
        </div>
        <Pill tone="muted">Crypto only · Binance spot L2 snapshot</Pill>
      </div>

      {walk == null ? (
        <p style={muted}>
          Enter an order size to walk the book. The walk fills from the same snapshot as the
          ladder, so it is a pre-trade estimate, not a quote.
        </p>
      ) : walk.status === "invalid_input" ? (
        <p role="alert" style={{ margin: 0, color: "var(--negative)", fontSize: 12 }}>
          {walk.reason ?? "The walk size was refused."}
        </p>
      ) : walkHasFill(walk) ? (
        <>
          <section style={statGrid} aria-label="Walk result">
            <StatCard
              label="Average fill"
              value={fmtPrice(walk.avg_fill)}
              caption={`touch ${fmtPrice(walk.best_price)} · ${walk.touch_basis ?? "snapshot touch"}`}
              tone="neutral"
            />
            <StatCard
              label="Slippage vs touch"
              value={fmtBps(walk.slippage_bps)}
              caption="positive = worse fill than the touch"
              tone={
                walk.slippage_bps == null
                  ? "neutral"
                  : walk.slippage_bps > 0
                    ? "negative"
                    : "neutral"
              }
            />
            <StatCard
              label="Depth used"
              value={
                walk.levels_used != null && levelsPerSide != null
                  ? `${walk.levels_used} of ${levelsPerSide} levels`
                  : "—"
              }
              caption={`filled ${fmtSize(walk.filled)} of ${fmtSize(walk.size)} · book ${fmtSize(walk.depth_total)}`}
              tone="neutral"
            />
          </section>
          {exceeds ? (
            <p role="status" style={{ margin: 0, color: "var(--warn)", fontSize: 12 }}>
              The size exceeds the {levelsPerSide ?? "displayed"} levels per side fetched:{" "}
              {fmtSize(walk.unfilled)} base units could not be filled, so the average fill
              and slippage above cover only the filled part.
            </p>
          ) : null}
          <BarChart
            testId="micro-walk-curve"
            title="Size to depth"
            subtitle={`${walk.side ?? side} walk on ${symbol}: slippage a fill of each cumulative size would carry`}
            categories={categories}
            series={[
              { id: "slippage", label: "Slippage vs touch (bps)", values: slippageValues },
            ]}
            markers={markers}
            valueFormat={{ decimals: 2 }}
            showValues="never"
            height={220}
            source={walk.source ?? "Binance spot L2 snapshot (keyless)"}
            asOf={asOf}
            exportName={`micro-walk-${symbol}`}
            emptyText="No displayed depth on this side to draw a size-to-depth curve."
          />
        </>
      ) : (
        <p style={muted}>
          No fill: {walk.reason ?? "the displayed side of the book is empty."}
        </p>
      )}

      <p style={muted}>
        Pre-trade estimate on the snapshot at {asOf ?? "—"} UTC. TCA reports the same touch
        basis after an order fills, where a touch was recorded.
      </p>
    </section>
  );
}
