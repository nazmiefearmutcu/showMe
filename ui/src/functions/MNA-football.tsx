/**
 * MNA football field prefill.
 *
 * Fills the valuation-range table from the existing outputs for the symbol:
 * the DCFS sensitivity grid (lowest and highest fair value per share) and the RV
 * peer implied-price range. It also supplies the DCFS base inputs the backend
 * needs for the reverse-DCF bound (-20% to 60% stage-1 growth, valued through the
 * DCF path). A source that is not available is a blank row, never a number.
 *
 * The table is overwritten only while the user has not edited it. The record of
 * what the table was last prefilled with lives in the pane, not in this component,
 * so leaving the football view and coming back keeps the user's edits.
 */
import { useEffect, useMemo, useRef } from "react";
import { useFunction } from "@/lib/useFunction";
import type { Row } from "./deal-form";

interface DcfsPayload {
  status?: string;
  reason?: string;
  grid?: { fair_value_per_share?: number | null }[];
  surface?: { fair_value_per_share?: number | null }[];
  assumptions?: Record<string, unknown>;
}

interface RvPayload {
  status?: string;
  reason?: string;
  implied_price?: {
    low?: number | null;
    high?: number | null;
    currency?: string | null;
  } | null;
}

export interface ReverseDcfInputs {
  fcfe?: number;
  years?: number;
  terminal_growth?: number;
  discount_rate?: number;
  shares_outstanding?: number;
  /** Total debt less total cash in millions of the price currency, from the provider (DCFS). Absent when the provider had no same-currency figure. */
  net_debt?: number;
  fade?: boolean;
}

/** The prefill the table was last written with, for which symbol. */
export interface PrefillMark {
  symbol: string;
  key: string;
}

export const DCFS_METHOD = "DCFS sensitivity (Ke x terminal growth)";
export const RV_METHOD = "RV peer implied price";

function finite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function rowFor(name: string, low: number | undefined, high: number | undefined): Row {
  return {
    name,
    low: low === undefined ? "" : String(low),
    high: high === undefined ? "" : String(high),
  };
}

/** Table rows and reverse-DCF inputs from the DCFS and RV payloads. Pure. */
export function buildFootballPrefill(
  dcfs: DcfsPayload | undefined,
  rv: RvPayload | undefined,
): { rows: Row[]; reverse: ReverseDcfInputs | null } {
  const grid = dcfs?.grid ?? dcfs?.surface ?? [];
  const values = grid
    .map((c) => finite(c.fair_value_per_share))
    .filter((v): v is number => v !== undefined);
  const dcfsOk = dcfs?.status === "ok" && values.length > 0;
  const dcfsRow = rowFor(
    DCFS_METHOD,
    dcfsOk ? Math.min(...values) : undefined,
    dcfsOk ? Math.max(...values) : undefined,
  );

  const implied = rv?.implied_price ?? undefined;
  const low = finite(implied?.low);
  const high = finite(implied?.high);
  const rvRow = rowFor(RV_METHOD, low, high);

  let reverse: ReverseDcfInputs | null = null;
  if (dcfs) {
    const a = dcfs.assumptions ?? {};
    reverse = {};
    const fcfe = finite(a.starting_fcfe);
    const years = finite(a.years);
    const g = finite(a.g_terminal);
    const rate = finite(a.discount_rate);
    const shares = finite(a.shares_outstanding);
    if (fcfe !== undefined) reverse.fcfe = fcfe;
    if (years !== undefined) reverse.years = years;
    if (g !== undefined) reverse.terminal_growth = g;
    if (rate !== undefined) reverse.discount_rate = rate;
    if (shares !== undefined) reverse.shares_outstanding = shares;
    const netDebt = finite(a.net_debt_millions);
    if (netDebt !== undefined) reverse.net_debt = netDebt;
    if (typeof a.growth_fade === "boolean") reverse.fade = a.growth_fade;
  }
  return { rows: [dcfsRow, rvRow], reverse };
}

function rowsKey(rows: Row[]): string {
  return JSON.stringify(rows);
}

function sourceLine(status: string | undefined, fallback: string): string {
  return status && status !== "ok" ? `${fallback} (${status})` : `${fallback} (ok)`;
}

export function FootballPrefill({
  symbol,
  rows,
  mark,
  onMark,
  onRows,
  onReverse,
}: {
  symbol: string;
  rows: Row[];
  /** What the table was last prefilled with, kept by the pane across remounts. */
  mark: PrefillMark | null;
  onMark: (mark: PrefillMark) => void;
  onRows: (rows: Row[]) => void;
  onReverse: (inputs: ReverseDcfInputs | null) => void;
}) {
  const dcfs = useFunction<DcfsPayload>({
    code: "DCFS",
    symbol,
    params: { years: 5 },
    enabled: !!symbol,
  });
  const rv = useFunction<RvPayload>({ code: "RV", symbol, enabled: !!symbol });
  const prefill = useMemo(
    () => buildFootballPrefill(dcfs.data?.data, rv.data?.data),
    [dcfs.data, rv.data],
  );
  const prefillKey = rowsKey(prefill.rows);
  const reverseKey = JSON.stringify(prefill.reverse);

  // The rows as of the last render, read by the effect below.
  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  useEffect(() => {
    onReverse(prefill.reverse);
    // Keyed on the serialised inputs so an unchanged payload does not re-render the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reverseKey]);

  useEffect(() => {
    if (!symbol) return;
    const current = rowsKey(rowsRef.current);
    const switched = mark?.symbol !== symbol;
    // Untouched means the table still equals what the model last wrote (or was never written).
    const untouched = mark === null || current === mark.key;
    if (switched || untouched) {
      if (current !== prefillKey) onRows(prefill.rows);
      onMark({ symbol, key: prefillKey });
    }
    // Runs when the symbol or the fetched model outputs change, not on every edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, prefillKey]);

  const edited = mark !== null && mark.symbol === symbol && rowsKey(rows) !== mark.key;
  return (
    <section
      aria-label="Football field prefill"
      style={{ display: "grid", gap: 6, minWidth: 0 }}
    >
      <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
        {symbol ? (
          <>
            Source for {symbol}: {sourceLine(dcfs.data?.data?.status, "DCFS")},{" "}
            {sourceLine(rv.data?.data?.status, "RV")}.{" "}
            {edited
              ? "The table has your edits, so the model ranges are not written over it."
              : "The table follows the model outputs until you edit it."}
          </>
        ) : (
          "Pick a symbol to prefill the ranges from DCFS and RV."
        )}
      </p>
      <div>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={!symbol}
          onClick={() => {
            onMark({ symbol, key: prefillKey });
            onRows(prefill.rows);
          }}
        >
          Reset to model outputs
        </button>
      </div>
    </section>
  );
}
