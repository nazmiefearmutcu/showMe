/**
 * TAXR — tax-year realized report from the local tax-lot ledger.
 *
 * Shows the year's sales with short and long term realized P&L, flags loss sales
 * that have a ledger purchase of the same symbol within 30 days, and exports the
 * rows to CSV with provenance. Informational only, not tax advice. A missing value
 * is a dash, never a zero.
 */
import { useMemo, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { formatMissing } from "@/lib/format";
import { downloadCsv, fileSlug } from "@/viz";
import type { FunctionPaneProps } from "./registry-types";

export interface TaxSide {
  pnl?: number | null;
  qty?: number | null;
  n?: number | null;
}

export interface TaxRow {
  sold_at: string;
  symbol: string;
  lot_id: string;
  quantity: number | null;
  sale_price: number | null;
  proceeds: number | null;
  cost_basis: number | null;
  realized_pnl: number | null;
  holding_days: number | null;
  term: string | null;
  wash_sale_flag: boolean | null;
  wash_sale_reason: string | null;
}

interface TaxPayload {
  status?: string;
  reason?: string | null;
  year?: number;
  as_of?: string;
  short?: TaxSide;
  long?: TaxSide;
  total_pnl?: number | null;
  rows?: TaxRow[];
  count?: number;
  wash_sale_flagged?: number;
  disclaimer?: string;
  methodology?: string;
}

const CSV_HEADER = [
  "sold_at",
  "symbol",
  "lot_id",
  "quantity",
  "sale_price",
  "proceeds",
  "cost_basis",
  "realized_pnl",
  "holding_days",
  "term",
  "wash_sale_flag",
  "wash_sale_reason",
] as const;

function money(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return formatMissing;
  const sign = v < 0 ? "-" : "";
  return `${sign}${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function csvCell(v: number | string | boolean | null | undefined): string | number {
  if (v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? v : "";
  return String(v);
}

export function TAXRPane({ code }: FunctionPaneProps) {
  const [yearText, setYearText] = useState<string>("");
  const { state, data, error, refetch } = useFunction<TaxPayload>({
    code,
    params: yearText.trim() ? { year: yearText.trim() } : undefined,
  });
  const payload: TaxPayload = data?.data ?? {};
  const rows = useMemo(() => payload.rows ?? [], [payload.rows]);
  const asOf = payload.as_of ?? "—";
  const year = payload.year ?? null;
  const flagged = payload.wash_sale_flagged ?? 0;

  const columns: DataGridColumn<TaxRow>[] = useMemo(
    () => [
      { key: "sold_at", header: "Sold", width: 150, render: (r) => r.sold_at.slice(0, 10) },
      { key: "symbol", header: "Symbol", width: 96, render: (r) => r.symbol },
      {
        key: "quantity",
        header: "Qty",
        numeric: true,
        width: 96,
        render: (r) => (
          <span className="terminal-grid-numeric">
            {r.quantity == null
              ? formatMissing
              : r.quantity.toLocaleString("en-US", { maximumFractionDigits: 6 })}
          </span>
        ),
      },
      {
        key: "proceeds",
        header: "Proceeds",
        numeric: true,
        width: 112,
        render: (r) => <span className="terminal-grid-numeric">{money(r.proceeds)}</span>,
      },
      {
        key: "cost_basis",
        header: "Cost basis",
        numeric: true,
        width: 112,
        render: (r) => <span className="terminal-grid-numeric">{money(r.cost_basis)}</span>,
      },
      {
        key: "realized_pnl",
        header: "Realized P&L",
        numeric: true,
        width: 122,
        render: (r) => (
          <span className="terminal-grid-numeric">{money(r.realized_pnl)}</span>
        ),
      },
      {
        key: "term",
        header: "Term",
        width: 84,
        render: (r) => (
          <Pill tone="muted" variant="soft" withDot={false}>
            {r.term ?? formatMissing}
          </Pill>
        ),
      },
      {
        key: "wash",
        header: "Wash-sale check",
        width: 170,
        render: (r) =>
          r.wash_sale_flag === true ? (
            <span title={r.wash_sale_reason ?? undefined}>
              <Pill tone="accent" variant="soft" withDot={false}>
                Flagged
              </Pill>
            </span>
          ) : (
            <span className="u-text-mute" title={r.wash_sale_reason ?? undefined}>
              {r.wash_sale_flag === false ? "Not flagged" : formatMissing}
            </span>
          ),
      },
    ],
    [],
  );

  const exportCsv = () => {
    downloadCsv(
      fileSlug("taxr", String(year ?? "year")),
      CSV_HEADER,
      rows.map((r) => [
        r.sold_at,
        r.symbol,
        r.lot_id,
        csvCell(r.quantity),
        csvCell(r.sale_price),
        csvCell(r.proceeds),
        csvCell(r.cost_basis),
        csvCell(r.realized_pnl),
        csvCell(r.holding_days),
        csvCell(r.term),
        csvCell(r.wash_sale_flag),
        csvCell(r.wash_sale_reason),
      ]),
      {
        source: "TAXR · local tax-lot ledger · informational, not tax advice",
        asOf,
        note: year != null ? `tax year ${year}` : undefined,
      },
    );
  };

  const body =
    state === "loading" || state === "idle" ? (
      <Skeleton />
    ) : state === "error" ? (
      <Empty
        title="Tax report failed"
        body={error?.message ?? "—"}
        icon="!"
        action={
          <button type="button" className="btn" onClick={refetch}>
            Retry
          </button>
        }
      />
    ) : payload.status === "input_error" ? (
      <Empty
        title="Year not recognised"
        body={payload.reason ?? "Enter a year such as 2026."}
        icon="!"
      />
    ) : rows.length === 0 ? (
      <Empty
        title={`No sales recorded for ${year ?? "this year"}`}
        body="The report reads only sales in the local tax-lot ledger. Record sales in LOTS to see them here."
        icon="∅"
      />
    ) : (
      <>
        <section className="port-terminal-summary" aria-label="Tax-year totals">
          <StatCard
            label="Short-term P&L"
            value={money(payload.short?.pnl)}
            caption={`${payload.short?.n ?? 0} sales`}
            tone="neutral"
          />
          <StatCard
            label="Long-term P&L"
            value={money(payload.long?.pnl)}
            caption={`${payload.long?.n ?? 0} sales`}
            tone="neutral"
          />
          <StatCard
            label="Total realized"
            value={money(payload.total_pnl)}
            caption="LEDGER ONLY"
            tone="neutral"
          />
          <StatCard
            label="Wash-sale flags"
            value={String(flagged)}
            caption="30-DAY LEDGER CHECK"
            tone="neutral"
          />
        </section>
        <DataGrid
          columns={columns}
          rows={rows}
          rowKey={(r, idx) => `${r.lot_id}-${r.sold_at}-${idx}`}
          density="compact"
          ariaLabel="Realized sales for the tax year"
        />
        {payload.disclaimer ? <p className="u-text-mute">{payload.disclaimer}</p> : null}
      </>
    );

  return (
    <Pane>
      <PaneHeader
        code={code}
        title={`Tax report${year ? ` · ${year}` : ""}`}
        subtitle="Realized sales from the local tax-lot ledger"
        trailing={
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label>
              <span className="port-label">Year</span>{" "}
              <input
                inputMode="numeric"
                value={yearText}
                placeholder={year != null ? String(year) : "current"}
                onChange={(e) => setYearText(e.target.value)}
                aria-label="Tax year"
                style={{ width: 84 }}
              />
            </label>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={exportCsv}
              disabled={rows.length === 0}
            >
              Export CSV
            </button>
          </div>
        }
      />
      <PaneBody>{body}</PaneBody>
      <PaneFooter>
        <StatusSection label="source" value="local tax-lot ledger" />
        <StatusDivider />
        <StatusSection label="as of" value={asOf} />
        <StatusDivider />
        <StatusSection label="rows" value={rows.length} />
      </PaneFooter>
    </Pane>
  );
}
