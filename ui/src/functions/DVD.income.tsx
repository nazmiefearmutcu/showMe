/**
 * DVD — portfolio dividend income and manual dividend recording.
 *
 * Income is built from the local ledger: each dividend is multiplied by the units the
 * book held before its ex-date. Provider history comes from the free yfinance feed and
 * is cached locally; a symbol whose history is missing is named, and the totals are
 * marked partial. Missing values are shown as "—", never as zero.
 *
 * Refresh is automatic (a 5 minute pane tick while visible). There is no refresh button.
 */
import {
  useCallback,
  useEffect,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Field,
  FieldRow,
  Pill,
  StatCard,
  Tabs,
} from "@/design-system";
import { BarChart } from "@/viz";
import { confirmAction } from "@/lib/confirm";
import {
  deleteDividend,
  fetchDividendIncome,
  listManualDividends,
  recordDividend,
  type DividendIncomeEvent,
  type DividendIncomeReport,
  type DividendIncomeSymbol,
  type ManualDividend,
} from "@/lib/ledger";
import { formatMissing } from "@/lib/format";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { todayUtc } from "./TXNS.ledger";

const REFRESH_MS = 300_000;
const SYMBOL_RE = /^[A-Z0-9.^=-]{1,24}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type IncomeView = "symbols" | "events" | "record";

interface DividendForm {
  symbol: string;
  ex_date: string;
  amount: string;
  shares: string;
  notes: string;
}

function emptyDividend(): DividendForm {
  return { symbol: "", ex_date: todayUtc(), amount: "", shares: "", notes: "" };
}

export function DividendIncomePanel() {
  const tick = useVisibilityTick(REFRESH_MS);
  const [report, setReport] = useState<DividendIncomeReport | null>(null);
  const [manual, setManual] = useState<ManualDividend[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<IncomeView>("symbols");
  const [form, setForm] = useState<DividendForm>(emptyDividend);
  const [formErrors, setFormErrors] = useState<Partial<Record<keyof DividendForm, string>>>(
    {},
  );
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(
    null,
  );

  const load = useCallback(async () => {
    try {
      const [income, dividends] = await Promise.all([
        fetchDividendIncome(),
        listManualDividends(),
      ]);
      setReport(income);
      setManual(dividends.rows);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, tick]);

  const onRecord = async (event: FormEvent) => {
    event.preventDefault();
    const symbol = form.symbol.trim().toUpperCase();
    const errors: Partial<Record<keyof DividendForm, string>> = {};
    if (!SYMBOL_RE.test(symbol)) errors.symbol = "Symbol is required.";
    if (!DATE_RE.test(form.ex_date) || form.ex_date > todayUtc())
      errors.ex_date = "Ex-dividend date is required and cannot be in the future.";
    const amount = Number(form.amount);
    if (form.amount.trim() === "" || !Number.isFinite(amount) || amount <= 0) {
      errors.amount = "Amount per share must be greater than zero.";
    }
    if (form.shares.trim() !== "") {
      const shares = Number(form.shares);
      if (!Number.isFinite(shares) || shares <= 0)
        errors.shares =
          "Shares must be greater than zero, or leave empty to use the ledger.";
    }
    setFormErrors(errors);
    if (Object.keys(errors).length > 0) return;
    try {
      await recordDividend({
        symbol,
        ex_date: form.ex_date,
        amount_per_share: amount,
        shares: form.shares.trim() === "" ? undefined : Number(form.shares),
        notes: form.notes.trim(),
      });
      setMessage({ tone: "ok", text: `Recorded ${symbol} dividend for ${form.ex_date}.` });
      setForm(emptyDividend());
      await load();
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const onDelete = async (row: ManualDividend) => {
    const ok = await confirmAction({
      title: `Delete ${row.symbol} dividend for ${row.ex_date}?`,
      body: "Only this manual row is removed. Provider history is not affected. This cannot be undone.",
      primary: "Delete",
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteDividend(row.id);
      setMessage({ tone: "ok", text: `Deleted the manual ${row.symbol} dividend.` });
      await load();
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const symbolColumns: DataGridColumn<DividendIncomeSymbol>[] = [
    {
      key: "symbol",
      header: "Symbol",
      width: 96,
      render: (r) => <span style={monoStyle}>{r.symbol}</span>,
    },
    {
      key: "status",
      header: "History",
      width: 120,
      render: (r) => (
        <Pill
          tone={
            r.status === "live" ? "positive" : r.status === "cached" ? "muted" : "negative"
          }
          variant="soft"
          withDot={false}
        >
          {r.status}
        </Pill>
      ),
    },
    {
      key: "shares_now",
      header: "Units now",
      numeric: true,
      align: "right",
      width: 104,
      render: (r) => <span style={monoStyle}>{fmtNum(r.shares_now)}</span>,
    },
    {
      key: "cost_basis",
      header: "Cost basis",
      numeric: true,
      align: "right",
      width: 120,
      render: (r) => <span style={monoStyle}>{fmtNum(r.cost_basis)}</span>,
    },
    {
      key: "ttm_income",
      header: "Income 12m",
      numeric: true,
      align: "right",
      width: 120,
      render: (r) => <span style={monoStyle}>{fmtNum(r.ttm_income)}</span>,
    },
    {
      key: "payments_ttm",
      header: "Payments",
      numeric: true,
      align: "right",
      width: 90,
      render: (r) => (
        <span style={monoStyle}>
          {r.status === "unavailable" ? formatMissing : r.payments_ttm}
        </span>
      ),
    },
    {
      key: "reason",
      header: "Note",
      render: (r) => (
        <span className="u-text-secondary">
          {r.status === "cached" && r.fetched_at
            ? `cached ${r.fetched_at.slice(0, 16).replace("T", " ")} UTC`
            : (r.reason ?? "live")}
        </span>
      ),
    },
  ];

  const eventColumns: DataGridColumn<DividendIncomeEvent>[] = [
    {
      key: "ex_date",
      header: "Ex-date",
      width: 112,
      render: (r) => <span style={monoStyle}>{r.ex_date}</span>,
    },
    {
      key: "symbol",
      header: "Symbol",
      width: 96,
      render: (r) => <span style={monoStyle}>{r.symbol}</span>,
    },
    {
      key: "amount_per_share",
      header: "Per share",
      numeric: true,
      align: "right",
      width: 110,
      render: (r) => <span style={monoStyle}>{fmtNum(r.amount_per_share)}</span>,
    },
    {
      key: "shares",
      header: "Units",
      numeric: true,
      align: "right",
      width: 96,
      render: (r) => <span style={monoStyle}>{fmtNum(r.shares)}</span>,
    },
    {
      key: "income",
      header: "Income",
      numeric: true,
      align: "right",
      width: 110,
      render: (r) => <span style={monoStyle}>{fmtNum(r.income)}</span>,
    },
    {
      key: "source",
      header: "Source",
      render: (r) => <span className="u-text-secondary">{r.source}</span>,
    },
  ];

  const manualColumns: DataGridColumn<ManualDividend>[] = [
    {
      key: "ex_date",
      header: "Ex-date",
      width: 112,
      render: (r) => <span style={monoStyle}>{r.ex_date}</span>,
    },
    {
      key: "symbol",
      header: "Symbol",
      width: 96,
      render: (r) => <span style={monoStyle}>{r.symbol}</span>,
    },
    {
      key: "amount_per_share",
      header: "Per share",
      numeric: true,
      align: "right",
      width: 110,
      render: (r) => <span style={monoStyle}>{fmtNum(r.amount_per_share)}</span>,
    },
    {
      key: "shares",
      header: "Units",
      numeric: true,
      align: "right",
      width: 96,
      render: (r) => (
        <span style={monoStyle}>{r.shares == null ? "from ledger" : fmtNum(r.shares)}</span>
      ),
    },
    {
      key: "actions",
      header: "",
      width: 96,
      render: (r) => (
        <button
          type="button"
          className="btn"
          aria-label={`Delete manual ${r.symbol} dividend ${r.ex_date}`}
          onClick={() => void onDelete(r)}
        >
          Delete
        </button>
      ),
    },
  ];

  if (error && !report) {
    return (
      <Empty
        title="Income is unavailable"
        body={`${error}. The ledger and provider history could not be read; nothing is estimated.`}
        icon="!"
      />
    );
  }
  if (!report) {
    return <p className="u-text-secondary">Loading portfolio income…</p>;
  }

  const monthly = report.monthly;
  const hasIncome = report.income_ttm != null;
  return (
    <div className="u-grid-gap-12" aria-label="Portfolio dividend income">
      <section style={kpiGridStyle} aria-label="Dividend income summary">
        <StatCard
          label="Income, last 12 months"
          value={hasIncome ? fmtNum(report.income_ttm) : formatMissing}
          caption={`${report.ttm_from} → ${report.ttm_to}`}
          tone="neutral"
        />
        <StatCard
          label="Yield on cost"
          value={
            report.yield_on_cost_pct == null
              ? formatMissing
              : `${report.yield_on_cost_pct.toFixed(2)}%`
          }
          caption="TTM ON HELD COST"
          tone="neutral"
        />
        <StatCard
          label="Yield on market"
          value={
            report.yield_on_market_pct == null
              ? formatMissing
              : `${report.yield_on_market_pct.toFixed(2)}%`
          }
          caption={
            report.yield_basis.market_value_missing.length
              ? `NO PRICE: ${report.yield_basis.market_value_missing.join(", ")}`
              : "TTM ON LAST PRICE"
          }
          tone="neutral"
        />
      </section>
      {report.reason ? (
        <p role="status" className="u-text-secondary">
          {report.complete ? "" : "Partial: "}
          {report.reason}
        </p>
      ) : null}
      <BarChart
        title="Monthly dividend income"
        subtitle="by ex-date month, shares held on each ex-date"
        categories={monthly.map((m) => m.month)}
        series={[{ id: "income", label: "Income", values: monthly.map((m) => m.income) }]}
        valueFormat={{ decimals: 2 }}
        showValues="never"
        height={190}
        source="local ledger + yfinance"
        asOf={report.as_of}
        exportName="dividend-income-monthly"
        emptyText="No dividend income in the last 12 months"
        testId="dividend-income-monthly"
        note={report.currency_note}
      />
      <Tabs
        ariaLabel="Dividend income views"
        variant="segmented"
        active={view}
        onChange={(id) => setView(id as IncomeView)}
        items={[
          { id: "symbols", label: "By symbol" },
          { id: "events", label: "Events", badge: report.events.length },
          { id: "record", label: "Record dividend", badge: manual?.length ?? undefined },
        ]}
      />
      {view === "symbols" ? (
        report.by_symbol.length === 0 ? (
          <Empty
            title="No holdings in the ledger"
            body="Record a buy on the Manual ledger tab in TXNS, then dividends appear here."
            icon="⌗"
          />
        ) : (
          <DataGrid
            columns={symbolColumns}
            rows={report.by_symbol}
            rowKey={(r) => r.symbol}
            density="compact"
            ariaLabel="Dividend income by symbol"
          />
        )
      ) : null}
      {view === "events" ? (
        report.events.length === 0 ? (
          <Empty
            title="No dividend events in the last 12 months"
            body="Nothing is estimated: an empty list means no recorded or provider dividend fell in the window."
            icon="—"
          />
        ) : (
          <DataGrid
            columns={eventColumns}
            rows={report.events}
            rowKey={(r) => `${r.symbol}-${r.ex_date}-${r.source}`}
            density="compact"
            ariaLabel="Dividend income events"
          />
        )
      ) : null}
      {view === "record" ? (
        <div className="u-grid-gap-12">
          <form
            aria-label="Record dividend"
            className="u-grid-gap-8"
            onSubmit={(e) => void onRecord(e)}
          >
            <FieldRow>
              <Field
                label="Symbol"
                value={form.symbol}
                onChange={(e) => setForm({ ...form, symbol: e.target.value.toUpperCase() })}
                aria-invalid={formErrors.symbol ? true : undefined}
              />
              <Field
                label="Ex-dividend date"
                type="date"
                max={todayUtc()}
                value={form.ex_date}
                onChange={(e) => setForm({ ...form, ex_date: e.target.value })}
                aria-invalid={formErrors.ex_date ? true : undefined}
              />
              <Field
                label="Amount per share"
                inputMode="decimal"
                value={form.amount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })}
                aria-invalid={formErrors.amount ? true : undefined}
              />
              <Field
                label="Shares (optional)"
                inputMode="decimal"
                hint="Empty = units held on the ex-date, from the ledger"
                value={form.shares}
                onChange={(e) => setForm({ ...form, shares: e.target.value })}
                aria-invalid={formErrors.shares ? true : undefined}
              />
              <Field
                label="Notes"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
              />
            </FieldRow>
            {Object.values(formErrors).length > 0 ? (
              <ul role="alert" aria-label="Dividend problems">
                {Object.values(formErrors).map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            ) : null}
            <div className="u-row-gap">
              <button type="submit" className="btn btn--accent">
                Record dividend
              </button>
            </div>
          </form>
          {message ? (
            <p
              role="status"
              className={
                message.tone === "error" ? "txns-ledger__error" : "txns-ledger__ok"
              }
            >
              {message.text}
            </p>
          ) : null}
          <h3 style={sectionTitleStyle}>Manual dividends</h3>
          {manual && manual.length > 0 ? (
            <DataGrid
              columns={manualColumns}
              rows={manual}
              rowKey={(r) => r.id}
              density="compact"
              ariaLabel="Manual dividend rows"
            />
          ) : (
            <p className="u-text-secondary">No manual dividends recorded.</p>
          )}
        </div>
      ) : null}
      <p className="u-text-secondary" data-testid="dividend-income-basis">
        {report.basis} {report.currency_note} Sources: {report.sources.join(", ")}. As of{" "}
        {report.as_of}.
      </p>
    </div>
  );
}

function fmtNum(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return formatMissing;
  return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const monoStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};

const sectionTitleStyle: CSSProperties = {
  margin: 0,
  fontFamily: "var(--font-display)",
  fontSize: "var(--font-size-md)",
  fontWeight: 600,
  color: "var(--text-display)",
};
