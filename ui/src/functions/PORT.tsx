/**
 * PORT — Bloomberg-grade portfolio analytics.
 *
 * Round-redesign: KPI ribbon (StatCard) + asset-class progress strip + dense
 * position table with DeltaChip P&L pills, accent symbol links, weight
 * progress fills, and ghost action buttons. All colors token-driven.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ChangeText,
  DataGrid,
  type DataGridColumn,
  DeltaChip,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { tickFlashClass, useTickFlash } from "@/lib/tick-flash";
import { subscribeQuote, type StreamStatus } from "@/lib/stream";
import { navigate } from "@/lib/router";
import { sidecarFetch } from "@/lib/sidecar";
import { confirmAction } from "@/lib/confirm";
import {
  formatCompactNumber,
  formatDeclaredAmount,
  formatMissing,
  formatNumber,
  formatPercent,
  formatPrice,
} from "@/lib/format";
import { formatTime } from "@/lib/timezone";
import { usePortfolioStore, type PortfolioGroup } from "@/lib/portfolio-store";
import { useExchangeStore } from "@/lib/exchange-store";
import {
  normalizeSide,
  useTradingStore,
  type LastResult,
} from "@/lib/trading-store";
import { toastFor } from "@/lib/toast";
import { downloadCsv, fileSlug } from "@/viz";
import {
  activeSectorFilter,
  POSITIONS_CSV_HEADER,
  positionsCsvRows,
  sectorKey,
  sectorOptions,
} from "./PORT.holdings";
import { describeCloseLedger, type CloseLedger } from "./PORT.close-ledger";
import { HoldingsPanel } from "./PORT.holdings-panel";
import { PortIncomeCard, PortRiskRibbon, SparkCell } from "./PORT.risk-view";
import { OpenInMenu } from "./PORT.open-menu";
import type { PortIncome, PortRisk, SparkBlock } from "./PORT.risk";
import { OrderTicket, ConfirmModal as TradingConfirmModal } from "./OrderTicket";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import { NamedPortfolioPanel } from "./PORT.named-portfolios";
import { QuoteCoverageNote } from "./PORT.quote-coverage";
import { readActivePortfolio, writeActivePortfolio } from "./PORT.named-portfolios-model";
import type { FunctionPaneProps } from "./registry-types";

const fillToast = toastFor("fills");

interface Position {
  symbol: string;
  asset_class?: string;
  quantity?: number;
  avg_cost?: number | null;
  // UA-HIGH-10: some backend exchange adapters emit `entry_price` /
  // `current_price` instead of `avg_cost` / `last`. Keep both names in the
  // type and use the helpers below at the call sites. `null` is permitted
  // because PortfolioPosition (the upstream aggregator shape) declares
  // these fields as nullable.
  entry_price?: number | null;
  last?: number | null;
  current_price?: number | null;
  /** null when the row has no live price, so it has no market value (never a cost or a zero). */
  market_value?: number | null;
  unrealized_pnl?: number | null;
  weight?: number;
  currency?: string;
  /**
   * The unit of market_value and unrealized_pnl when it is not the row's own currency: the local
   * book's rows keep their native currency but are valued in the book's base currency (fx_rate).
   */
  value_ccy?: string | null;
  /** Units of value_ccy per one unit of currency (the backend FX rate); null when unknown. */
  fx_rate?: number | null;
  /** Previous-close based day change in percent; absent when no previous close. */
  day_change_pct?: number | null;
  /** Sector from the instrument profile; absent or null means unclassified. */
  sector?: string | null;
  /** One-year daily closes for this holding (backend, cached); values null with a reason when missing. */
  spark_1y?: SparkBlock | null;
  [key: string]: unknown;
}

// UA-HIGH-10: tolerant accessors for cross-broker payload drift. Narrow
// parameter shape so they work for both the strict `Position` declared in
// this file AND the upstream `PortfolioPosition` (which declares nullable
// number fields) without a cast at every call site.
type PriceFields = {
  entry_price?: number | null;
  avg_cost?: number | null;
  current_price?: number | null;
  last?: number | null;
};
function positionEntryPrice(p: PriceFields): number | undefined {
  const v = p.entry_price ?? p.avg_cost;
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
function positionCurrentPrice(p: PriceFields): number | undefined {
  const v = p.current_price ?? p.last;
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

interface CloseRecord {
  symbol: string;
  asset_class?: string;
  /** ISO code (or stablecoin code) of the closed position; absent on older records. */
  currency?: string | null;
  quantity?: number;
  avg_cost?: number;
  exit_price?: number;
  market_value?: number;
  realized_pnl?: number | null;
  closed_at?: string;
  dry_run?: boolean;
  reason?: string;
}

interface CloseResponse {
  ok: boolean;
  dry_run: boolean;
  record: CloseRecord;
  ledger?: CloseLedger | null;
  remaining_positions: number;
  closed_symbols: string[];
}

interface PortData {
  status?: string;
  reason?: string;
  next_actions?: string[];
  positions?: Position[];
  totals?: {
    market_value?: number;
    cost_basis?: number;
    unrealized_pnl?: number;
    cash?: number;
    /** Every cash balance in base ccy (foreign balances converted); null when one has no FX rate. */
    cash_total_base?: number | null;
    n_positions?: number;
    /** Cash + market value; null/absent when cash is untracked or a row is unpriced. */
    total_equity?: number | null;
    /** Previous-close based day move; null when a previous close is missing. */
    day_pnl?: number | null;
    /** Realized P&L from closes dated this year. */
    realized_pnl_ytd?: number | null;
    /** Positions with no valued market value (no quote, no rate). */
    n_unpriced?: number;
  };
  /** Currency every local-book total is expressed in (the function's base ccy; USD when absent). */
  ccy?: string;
  by_asset_class?: Record<string, number>;
  by_currency?: Record<string, number>;
  /** Risk KPIs over the past year of closes, current weights (back-cast). */
  risk?: PortRisk | null;
  /** Trailing-12-month dividend income for the book. */
  income?: PortIncome | null;
  [key: string]: unknown;
}

/**
 * A total in the currency it is expressed in. `ccy` null means the totals mix currencies or
 * have no verified unit: the amount is then a plain number, never converted or labelled as USD.
 */
const fmtTotalMoney = (n: number | null | undefined, ccy: string | null) =>
  formatDeclaredAmount(n, ccy, { compact: true });

/**
 * A position's amount in the row's own currency (never converted). A row with no declared code
 * is an unverified unit: it is shown as a plain number, never assumed to be dollars.
 */
const fmtPositionMoney = (n: number | null | undefined, ccy: string | null | undefined) =>
  formatDeclaredAmount(n, ccy, { compact: true });

/**
 * The currency a row's market_value and unrealized_pnl are expressed in: the backend's value_ccy
 * when it sends one (a local-book row is valued in the base currency), else the row's own
 * currency. Null when neither is declared, so the amount shows as a plain number.
 */
function valueCurrencyOf(p: { currency?: string | null; value_ccy?: string | null }): string | null {
  const value = (p.value_ccy ?? "").trim();
  if (value !== "") return value;
  const own = (p.currency ?? "").trim();
  return own === "" ? null : own;
}

/**
 * Units of the value currency per one unit of the row's own currency: 1 when they are the same
 * code, the backend's fx_rate when they differ, and null when the rate is unknown.
 */
function valueFxOf(p: { currency?: string | null; value_ccy?: string | null; fx_rate?: number | null }): number | null {
  const value = valueCurrencyOf(p);
  const own = (p.currency ?? "").trim();
  if (value == null || own === "" || value.toUpperCase() === own.toUpperCase()) return 1;
  return typeof p.fx_rate === "number" && Number.isFinite(p.fx_rate) && p.fx_rate > 0 ? p.fx_rate : null;
}

/** The local book's base currency (the function's ccy; USD when the payload omits it). */
function localBookCurrency(ccy: string | undefined): string {
  const clean = (ccy ?? "").trim();
  return clean === "" ? "USD" : clean;
}

/**
 * The ChangeText affixes that name a currency: "$" for USD, the code after the number for any
 * other currency, and no symbol when the currency is unverified (null).
 */
function currencyAffixes(ccy: string | null | undefined): { prefix: string; suffix: string } {
  const code = (ccy ?? "").trim();
  if (code === "") return { prefix: "", suffix: "" };
  return code.toUpperCase() === "USD" ? { prefix: "$", suffix: "" } : { prefix: "", suffix: ` ${code}` };
}

/**
 * The one declared currency every row is in, or null when the rows mix currencies or any row has
 * no declared code (an unverified unit is never assumed to be USD).
 */
function singleCurrencyOf(rows: Position[]): string | null {
  const codes = new Set(rows.map((r) => (r.currency ?? "").trim()));
  if (codes.size !== 1) return null;
  const [only] = [...codes];
  return only === "" ? null : only;
}

function PortfolioExchangeDeck({ hasAnyCredential }: { hasAnyCredential: boolean }) {
  const groups = usePortfolioStore((s) => s.groups);
  const loading = usePortfolioStore((s) => s.loading);
  const aggregateError = usePortfolioStore((s) => s.error);

  if (!hasAnyCredential) {
    return <PortfolioOnboarding />;
  }

  return (
    <section className="port-exchange-deck" aria-label="Connected exchange portfolio">
      <PortfolioCommandBar />
      <SourceFilter />
      {aggregateError ? (
        <div className="port-alert port-alert--error">{aggregateError}</div>
      ) : null}
      {groups.length === 0 ? (
        <div className="port-empty-terminal">
          {loading ? (
            <>
              <Skeleton height={20} width="28%" />
              <Skeleton height={78} />
            </>
          ) : (
            <span>Broker snapshot is empty.</span>
          )}
        </div>
      ) : (
        <div className="port-accounts-grid">
          {groups.map((g) => (
            <CredentialGroup key={g.credential_id} g={g} />
          ))}
        </div>
      )}
    </section>
  );
}

function PortfolioOnboarding() {
  return (
    <section className="port-empty-terminal port-empty-terminal--action">
      <div className="port-empty-terminal__copy">
        <strong>Connect Exchange</strong>
        <span>No connected exchange. Add a read-only or trade-enabled connection via /CONN.</span>
      </div>
      <button type="button" className="btn btn--accent" onClick={() => navigate("/fn/CONN")}>
        Open CONN
      </button>
    </section>
  );
}

function PortfolioCommandBar() {
  const totals = usePortfolioStore((s) => s.totals);
  const lastFetched = usePortfolioStore((s) => s.lastFetchedAt);
  const loading = usePortfolioStore((s) => s.loading);
  const groups = usePortfolioStore((s) => s.groups);
  const credentials = useExchangeStore((s) => s.credentials);
  const errors = groups.filter((g) => g.error).length;
  const accountEquity = groups.reduce((sum, g) => sum + (g.account?.equity ?? 0), 0);
  // Broker equity is summed in each account's own currency. One currency is shown
  // in that currency (never converted as if it were USD); mixed currencies are not
  // added together, so the total shows as a plain number with a "mixed" note.
  // An account with no declared currency is an unverified unit (null), never assumed to be USD.
  const equityCurrencies = Array.from(
    new Set(groups.map((g) => (g.account?.currency ?? "").trim() || null)),
  );
  // No connection means no equity to show: a gap, not a zero.
  const brokerEquityText =
    groups.length === 0
      ? formatMissing
      : equityCurrencies.length <= 1
        ? formatDeclaredAmount(accountEquity, equityCurrencies[0] ?? null, { compact: true })
        : `${formatCompactNumber(accountEquity)} mixed`;
  const positions = groups.reduce((sum, g) => sum + g.positions.length, 0);
  const orders = groups.reduce((sum, g) => sum + g.orders.length, 0);
  const currencies = Object.keys(totals.equity_by_currency ?? {});

  return (
    <div className="port-command-bar">
      <div className="port-command-bar__hero">
        <span className="port-label">Net liquidation</span>
        <strong>
          {totals.stable_usd_equivalent == null
            ? formatMissing
            : formatDeclaredAmount(totals.stable_usd_equivalent, "USD", { compact: true })}
        </strong>
        <span className="port-subtle">
          {currencies.length ? currencies.join(" / ") : "USD stable eq."}
        </span>
      </div>
      <div className="port-command-bar__stats">
        <AccountStat label="Connections" value={`${groups.length}/${credentials.length}`} />
        <AccountStat label="Positions" value={formatNumber(positions)} />
        <AccountStat label="Open orders" value={formatNumber(orders)} />
        <AccountStat label="Broker equity" value={brokerEquityText} />
        <AccountStat
          label="Status"
          value={errors ? `${errors} error` : loading ? "syncing" : "ready"}
          tone={errors ? "negative" : loading ? "warn" : "positive"}
        />
      </div>
      <div className="port-command-bar__actions">
        <span className="port-subtle">
          {lastFetched
            ? `Last ${formatTime(lastFetched, { seconds: true })}`
            : "Not fetched"}
        </span>

      </div>
    </div>
  );
}

function AccountStat({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: ReactNode;
  tone?: "neutral" | "positive" | "negative" | "warn";
}) {
  return (
    <div className={`port-account-stat port-account-stat--${tone}`}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function SourceFilter() {
  const credentials = useExchangeStore((s) => s.credentials);
  const selected = usePortfolioStore((s) => s.selectedCredentialIds);
  const setSel = usePortfolioStore((s) => s.setSelectedCredentialIds);
  const includeOrders = usePortfolioStore((s) => s.includeOrders);
  const setIncludeOrders = usePortfolioStore((s) => s.setIncludeOrders);
  if (credentials.length === 0) return null;
  const isAll = selected === null;
  const toggle = (id: string) => () => {
    if (isAll) {
      setSel([id]);
    } else {
      const cur = new Set(selected);
      if (cur.has(id)) cur.delete(id); else cur.add(id);
      setSel(cur.size === credentials.length || cur.size === 0 ? null : Array.from(cur));
    }
  };
  return (
    <div className="port-source-filter">
      <button
        type="button"
        onClick={() => setSel(null)}
        aria-pressed={isAll}
        className={`port-source-chip${isAll ? " port-source-chip--active" : ""}`}
      >
        All
      </button>
      {credentials.map((c) => {
        const active = isAll || selected?.includes(c.id);
        return (
          <button
            key={c.id}
            type="button"
            onClick={toggle(c.id)}
            aria-pressed={!!active}
            className={`port-source-chip${active ? " port-source-chip--active" : ""}`}
          >
            {c.exchange_id}:{c.account_label}
          </button>
        );
      })}
      <span className="port-source-filter__divider" />
      <button
        type="button"
        onClick={() => setIncludeOrders(!includeOrders)}
        aria-pressed={includeOrders}
        data-testid="port-include-orders-toggle"
        title="Include open orders in the portfolio fetch"
        className={`port-source-chip${includeOrders ? " port-source-chip--active" : ""}`}
      >
        {includeOrders ? "Orders included" : "Orders hidden"}
      </button>
    </div>
  );
}

/**
 * Toast bridge — fires once per new `lastResult` for close/cancel kinds.
 * The submit kind keeps the inline OrderTicket banner (legacy). PORT renders
 * its own toast because the original implementation only showed the result
 * inside OrderTicket, which leaves PORT users staring at a silent button.
 *
 * Sentinel ref pattern avoids re-firing on every render: zustand subscribe
 * gives us the new lastResult identity, and we only fire when the identity
 * differs from what we already toasted.
 */
function useTradingResultToasts() {
  useEffect(() => {
    let last: LastResult | null = null;
    const fire = (r: LastResult | null) => {
      if (!r || r === last) return;
      last = r;
      if (r.kind !== "close" && r.kind !== "cancel") return;
      if (r.ok) {
        const title =
          r.kind === "close"
            ? `Position closed${r.symbol ? `: ${r.symbol}` : ""}`
            : `Order cancelled${r.symbol ? `: ${r.symbol}` : r.orderId ? ` (${r.orderId})` : ""}`;
        fillToast.success(title);
      } else {
        const title =
          r.kind === "close" ? "Failed to close position" : "Failed to cancel order";
        fillToast.error(title, r.error ?? "Unknown error");
      }
    };
    // Fire immediately for any pre-existing state, then subscribe.
    fire(useTradingStore.getState().lastResult);
    const unsub = useTradingStore.subscribe((s) => {
      fire(s.lastResult);
    });
    return () => unsub();
  }, []);
}

/**
 * BUG #12 — mirror of the backend `_STABLE_TO_USD` allowlist.  Balances in
 * any currency NOT in this set are excluded from the aggregate USD total;
 * the UI surfaces this with a "not converted to USD" badge so users don't
 * mistakenly think a EUR/GBP/TRY group is being counted.
 */
const STABLE_USD_CURRENCIES = new Set([
  "USD", "USDT", "USDC", "DAI", "BUSD", "TUSD",
]);

export function isStableUsd(currency: string | undefined | null): boolean {
  if (!currency) return false;
  return STABLE_USD_CURRENCIES.has(currency.toUpperCase());
}

function NonStableCurrencyBadge({ currency }: { currency: string }) {
  return (
    <span
      data-testid="port-non-stable-badge"
      title="This account's balance is not included in the total USD."
      className="port-non-stable-badge"
    >
      {currency} (not converted to USD)
    </span>
  );
}

function CredentialGroup({ g }: { g: PortfolioGroup }) {
  if (g.error) {
    return (
      <section className="port-account-card port-account-card--error">
        <header className="port-account-card__head">
          <strong>{g.exchange_id}:{g.account_label}</strong>
          <Pill tone="negative" variant="soft">error</Pill>
        </header>
        <div className="port-alert port-alert--error">{g.error}</div>
      </section>
    );
  }
  const ccy = g.account?.currency;
  const showNonStableBadge = Boolean(
    ccy && !isStableUsd(ccy) && g.account && g.account.equity !== 0,
  );
  return (
    <section className="port-account-card">
      <header className="port-account-card__head">
        <div className="port-account-card__identity">
          <strong>{g.exchange_id}:{g.account_label}</strong>
          <span>{g.permissions.includes("trade") ? "read + trade" : "read-only"}</span>
        </div>
        <div className="port-account-card__pills">
          <Pill tone={g.permissions.includes("trade") ? "warn" : "muted"} variant="soft" withDot={false}>
            {g.permissions.includes("trade") ? "trade" : "read"}
          </Pill>
          <Pill tone={g.positions.length ? "positive" : "muted"} variant="soft" withDot={g.positions.length > 0}>
            {g.positions.length} pos
          </Pill>
        </div>
      </header>
      {g.account && (
        <div className="port-account-card__metrics">
          <AccountStat
            label="Equity"
            value={`${formatNumber(g.account.equity, 2)} ${g.account.currency}`}
            tone={g.account.equity > 0 ? "positive" : g.account.equity < 0 ? "negative" : "neutral"}
          />
          <AccountStat label="Cash" value={`${formatNumber(g.account.cash, 2)} ${g.account.currency}`} />
          <AccountStat label="Buying power" value={`${formatNumber(g.account.buying_power, 2)} ${g.account.currency}`} />
          {showNonStableBadge && ccy ? <NonStableCurrencyBadge currency={ccy} /> : null}
        </div>
      )}
      {g.positions.length > 0 && (
        <table className="port-broker-table">
          <thead>
            <tr>
              <th align="left">Symbol</th>
              <th align="right">Qty</th>
              <th align="right">Entry</th>
              <th align="right">Mark</th>
              <th align="right">Notional</th>
              <th align="right">PnL</th>
              <th align="right">Action</th>
            </tr>
          </thead>
          <tbody>
            {g.positions.map((p, i) => {
              // UA-HIGH-10 + UA-HIGH-26: tolerant field accessors AND a
              // group-scoped unique key (multiple credentials can hold the
              // same symbol — `${symbol}-${i}` collides at the React level).
              const entry = positionEntryPrice(p);
              const current = positionCurrentPrice(p);
              const qty = Number(p.quantity) || 0;
              const notional = qty * (current ?? entry ?? 0);
              // HNT-03: refuse to close when the broker reports a side we
              // can't map — a guessed direction is a wrong-way live order.
              const side = normalizeSide(p.side);
              const sideUnknown = side == null;
              return (
              <tr key={`${g.credential_id ?? "g"}-${p.symbol}-${i}`}>
                <td>{p.symbol}</td>
                <td align="right" className="terminal-grid-numeric">{formatNumber(p.quantity, 6)}</td>
                <td align="right" className="terminal-grid-numeric">
                  {entry != null ? formatPrice(entry) : formatMissing}
                </td>
                <td align="right" className="terminal-grid-numeric">
                  {current != null ? formatPrice(current) : formatMissing}
                </td>
                <td align="right" className="terminal-grid-numeric">{formatDeclaredAmount(notional, g.account?.currency, { compact: true })}</td>
                <td
                  align="right"
                  className="terminal-grid-numeric"
                  data-testid={`port-broker-pnl-${p.symbol}`}
                >
                  {typeof p.unrealized_pnl === "number" && Number.isFinite(p.unrealized_pnl) ? (
                    <DeltaChip
                      value={p.unrealized_pnl}
                      format="currency"
                      fractionDigits={2}
                      currency={g.account?.currency ?? null}
                    />
                  ) : (
                    formatMissing
                  )}
                </td>
                <td align="right">
                  {g.permissions.includes("trade") && (
                    <button
                      type="button"
                      disabled={sideUnknown}
                      onClick={() => useTradingStore.getState().closePosition(
                        `${g.exchange_id}:${g.credential_id}`,
                        p.symbol,
                        side,
                        p.quantity,
                        g.account_label,
                      )}
                      data-testid={`port-broker-close-${p.symbol}`}
                      title={sideUnknown
                        ? "Cannot close: unknown position side from broker"
                        : "Closes the position at the real broker (irreversible)"}
                      className="btn btn--ghost port-danger-btn"
                    >
                      Close
                    </button>
                  )}
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {g.orders.length > 0 && (
        <details className="port-orders-panel">
          <summary>Open orders ({g.orders.length})</summary>
          <table className="port-broker-table">
            <thead>
              <tr>
                <th align="left">Symbol</th><th>Side</th><th align="right">Qty</th>
                <th align="right">Type</th><th align="right">Status</th><th></th>
              </tr>
            </thead>
            <tbody>
              {(g.orders as Array<Record<string, unknown>>).map((o, i) => (
                <tr key={String(o.id ?? i)}>
                  <td>{String(o.symbol ?? formatMissing)}</td>
                  <td>{String(o.side ?? formatMissing)}</td>
                  <td align="right">{String(o.quantity ?? formatMissing)}</td>
                  <td align="right">{String(o.order_type ?? formatMissing)}</td>
                  <td align="right">{String(o.status ?? formatMissing)}</td>
                  <td align="right">
                    {g.permissions.includes("trade") && (
                      <button
                        type="button"
                        onClick={() => useTradingStore.getState().requestCancel(
                          `${g.exchange_id}:${g.credential_id}`,
                          String(o.id ?? ""),
                          g.account_label,
                          o.symbol != null ? String(o.symbol) : undefined,
                        )}
                        data-testid={`port-order-cancel-${String(o.id ?? "")}`}
                        title="Cancels the order — confirmation required"
                        className="btn btn--ghost port-danger-btn"
                      >
                        Cancel
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      {g.permissions.includes("trade") && (
        <div className="port-ticket-shell">
          <OrderTicket
            credentialId={g.credential_id}
            brokerName={`${g.exchange_id}:${g.credential_id}`}
            accountLabel={g.account_label}
          />
        </div>
      )}
    </section>
  );
}

/**
 * A position's weight against the book total. A row with no market value
 * (unpriced) has no weight: it is undefined, never a 0% weight.
 */
function weightOf(marketValue: unknown, total: number): number | undefined {
  const mv = marketValue == null ? Number.NaN : Number(marketValue);
  return total > 0 && Number.isFinite(mv) ? mv / total : undefined;
}

/**
 * Apply live ticks to the snapshot positions and compute each weight.
 *
 * PORT#4: the weight denominator must be the same total the rows are valued
 * against. With a live overlay that is the live-adjusted sum, so weights keep
 * summing to 100% next to live marks. The guard matches `liveTotals`: a live
 * sum more than 3x away from the snapshot is treated as bad data and the
 * snapshot total is used for both the totals and the weights.
 */
export function overlayLivePositions(
  positions: Position[],
  live: Record<string, { price: number; ts: number }>,
  totals: PortData["totals"] | undefined,
): Position[] {
  const overlaid = positions.map((p) => {
    const tick = live[p.symbol];
    if (!tick) return p;
    // The live price is in the row's own currency; the row's value is in value_ccy. Convert it
    // with the row's FX rate, and keep the snapshot when no rate is known (never mix units).
    const fx = valueFxOf(p);
    if (fx == null) return p;
    const last = tick.price;
    const qty = Number(p.quantity) || 0;
    const cost = positionEntryPrice(p) ?? 0;
    const market_value = qty * last * fx;
    const unrealized_pnl = market_value - qty * cost * fx;
    return {
      ...p,
      last,
      market_value,
      unrealized_pnl,
      _live_ts: tick.ts,
    };
  });
  const liveSum = overlaid.reduce((s, p) => s + (Number(p.market_value) || 0), 0);
  const snapshotMv = totals?.market_value;
  const hasOverlay = Object.keys(live).length > 0;
  const guarded =
    typeof snapshotMv === "number" &&
    snapshotMv > 0 &&
    (liveSum > snapshotMv * 3 || liveSum < snapshotMv / 3);
  const total = hasOverlay && !guarded ? liveSum : (snapshotMv ?? liveSum);
  return overlaid.map((p) => ({
    ...p,
    weight: weightOf(p.market_value, total),
  }));
}

/**
 * PORT#2: snapshot totals re-derived from the live overlay. `total_equity` is
 * recomputed as live market value + cash, with the backend's rule: it is
 * withheld while cash is untracked or any position is unpriced. Without this
 * the headline kept the snapshot equity while the marks moved. A live sum more
 * than 3x away from the snapshot is treated as bad data, and the snapshot
 * totals object is returned unchanged (same reference).
 */
export function overlayLiveTotals(
  totals: PortData["totals"] | undefined,
  enriched: Position[],
  hasOverlay: boolean,
): PortData["totals"] | undefined {
  if (!hasOverlay) return totals;
  const mv = enriched.reduce((s, p) => s + (Number(p.market_value) || 0), 0);
  const cost = enriched.reduce(
    (s, p) => s + (Number(p.quantity) || 0) * (positionEntryPrice(p) ?? 0),
    0,
  );
  const snapshotMv = totals?.market_value ?? 0;
  if (snapshotMv > 0 && (mv > snapshotMv * 3 || mv < snapshotMv / 3)) {
    return totals;
  }
  // Same cash basis as the backend: every balance in base ccy. A null
  // cash_total_base means a balance has no FX rate, so equity is withheld
  // rather than falling back to stable cash alone.
  const cashBase =
    totals && "cash_total_base" in totals ? totals.cash_total_base : totals?.cash;
  const cash = typeof cashBase === "number" && Number.isFinite(cashBase) ? cashBase : null;
  const unpriced = enriched.filter(
    (p) => typeof p.market_value !== "number" || !Number.isFinite(p.market_value),
  ).length;
  return {
    ...totals,
    market_value: mv,
    cost_basis: cost,
    unrealized_pnl: mv - cost,
    total_equity: cash != null && unpriced === 0 ? mv + cash : null,
  };
}

export function PORTPane({ code }: FunctionPaneProps) {
  const portfolioGroups = usePortfolioStore((s) => s.groups);
  const credentialsCount = useExchangeStore((s) => s.credentials.length);
  const loadPortfolio = usePortfolioStore((s) => s.loadPortfolio);
  const loadCredentials = useExchangeStore((s) => s.loadCredentials);
  const pendingConfirm = useTradingStore((s) => s.pendingConfirm);

  // Surface close/cancel results as toasts — without this hook, PORT's Close
  // and Cancel buttons fail silently (QA-2026-05-23).
  useTradingResultToasts();

  // Bundle D / PERF-04. Pause the 30s aggregate-portfolio poll while the tab
  // is hidden. The browser was hammering the sidecar even when the user was
  // off in another desktop space; resume on visibilitychange.
  const portfolioTick = useVisibilityTick(30_000);
  useEffect(() => {
    loadCredentials();
    loadPortfolio();
  }, [loadPortfolio, loadCredentials, portfolioTick]);

  const hasAnyCredential = credentialsCount > 0;

  // The switcher scopes the pane: no id values the default broker book, an id
  // values that named portfolio (PORT reads it from the local store).
  const [namedId, setNamedIdState] = useState<string | null>(() => readActivePortfolio());
  const setNamedId = useCallback((id: string | null) => {
    writeActivePortfolio(id);
    setNamedIdState(id);
  }, []);
  const portParams = useMemo(() => (namedId ? { portfolio_id: namedId } : undefined), [namedId]);
  const { state, data, error, refetch } = useFunction<PortData>({ code, params: portParams });
  const positions = useMemo(() => data?.data?.positions ?? [], [data?.data?.positions]);
  const totals = data?.data?.totals;
  const payloadStatus = data?.status ?? data?.data?.status;
  const [live, setLive] = useState<Record<string, { price: number; ts: number }>>({});
  const [streamStatus, setStreamStatus] = useState<Record<string, StreamStatus>>({});
  const [closePreview, setClosePreview] = useState<CloseResponse | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [busySymbol, setBusySymbol] = useState<string | null>(null);

  // Bundle D / SOCKET-01. The previous effect listed `positions` directly,
  // so every poll cycle (new array identity from `useFunction`) tore down
  // every WebSocket and reopened the lot — a reconnect storm that hammered
  // the sidecar each minute even when no actual symbol set had changed.
  // Derive a stable signature from the *unique sorted symbol set* and key
  // the subscribe effect off that; identity changes on the parent array no
  // longer matter, only set membership does.
  const symbolsKey = useMemo(
    () => {
      const seen = new Set<string>();
      for (const p of positions) {
        if (p.symbol) seen.add(p.symbol);
      }
      return Array.from(seen).sort().join(",");
    },
    [positions],
  );

  useEffect(() => {
    if (!symbolsKey) return;
    const symbols = symbolsKey.split(",").filter(Boolean);
    const handles = symbols.map((sym) =>
      subscribeQuote(sym, {
        onTick: (tick) =>
          setLive((m) => ({ ...m, [sym]: { price: tick.price, ts: tick.ts * 1000 } })),
        onStatus: (status) =>
          setStreamStatus((s) => ({ ...s, [sym]: status })),
      }),
    );
    return () => {
      for (const h of handles) h.close();
    };
  }, [symbolsKey]);

  const enriched = useMemo<Position[]>(
    () => overlayLivePositions(positions, live, totals),
    [positions, totals, live],
  );

  const liveTotals = useMemo(
    () => overlayLiveTotals(totals, enriched, Object.keys(live).length > 0),
    [enriched, totals, live],
  );

  const liveCount = Object.values(streamStatus).filter((s) => s === "live").length;
  const hasLiveOverlay = Object.keys(live).length > 0;
  const liveTotalsGuarded = hasLiveOverlay && liveTotals === totals;
  const classBreakdown =
    hasLiveOverlay && !liveTotalsGuarded
      ? aggregateByClass(enriched)
      : data?.data?.by_asset_class ?? aggregateByClass(positions);

  // DATA-SUFFICIENCY (P4): the PORT function only returns *local paper*
  // positions, which are empty for most users. Connected-broker positions
  // arrive via the portfolio store (already fetched for the account cards).
  // When the main table would otherwise be empty, surface those real broker
  // positions here so a user with connected brokers never sees a false
  // "Empty portfolio". We reuse data already in memory — nothing fabricated.
  const brokerPositions = useMemo<Position[]>(() => {
    if (enriched.length > 0) return [];
    const rows: Position[] = [];
    for (const g of portfolioGroups) {
      for (const bp of g.positions) {
        const entry = positionEntryPrice(bp);
        const current = positionCurrentPrice(bp);
        const qty = Number(bp.quantity) || 0;
        // A row with no live price has no market value. The mark is never the entry price or 0,
        // so an unpriced row cannot show a cost-as-value or a zero that the totals then sum.
        const market_value = current !== undefined ? qty * current : null;
        // Use the broker-reported asset class when present (e.g. Alpaca tags
        // equities via raw.asset_class) instead of mislabelling every position
        // as CRYPTO. Tolerant accessor — PortfolioPosition has no typed field,
        // and vendors surface it under different keys. Default to OTHER, never
        // fabricate CRYPTO.
        const rawBp = bp as unknown as {
          asset_class?: string;
          assetClass?: string;
          raw?: { asset_class?: string; assetClass?: string };
        };
        const assetClass =
          rawBp.asset_class ??
          rawBp.assetClass ??
          rawBp.raw?.asset_class ??
          rawBp.raw?.assetClass ??
          "OTHER";
        rows.push({
          symbol: bp.symbol,
          asset_class: assetClass,
          quantity: qty,
          entry_price: entry ?? null,
          current_price: current ?? null,
          market_value,
          unrealized_pnl:
            typeof bp.unrealized_pnl === "number"
              ? bp.unrealized_pnl
              : current !== undefined && entry !== undefined
                ? (current - entry) * qty
                : null,
          currency: g.account?.currency,
          _broker: `${g.exchange_id}:${g.account_label}`,
        });
      }
    }
    // A weight is a share of one currency's total. Rows in several currencies have no common
    // total, and a row with no market value leaves the total incomplete: both withhold weights
    // rather than dividing by a mixed-currency or partial sum.
    const weightsKnown =
      singleCurrencyOf(rows) != null && rows.every((p) => typeof p.market_value === "number");
    const totalMv = rows.reduce((s, p) => s + (Number(p.market_value) || 0), 0);
    return rows.map((p) => ({
      ...p,
      weight: weightsKnown ? weightOf(p.market_value, totalMv) : undefined,
    }));
  }, [enriched.length, portfolioGroups]);

  // The view shows local positions when present, else surfaced broker rows.
  const viewPositions = enriched.length > 0 ? enriched : brokerPositions;
  const brokerSurfaced = enriched.length === 0 && brokerPositions.length > 0;
  // Every total in the view is in one currency: the local book's base ccy, or the single
  // currency all surfaced broker rows share. Rows in several currencies are never added up:
  // their money totals are withheld (undefined, so the view shows the missing mark) and the
  // class breakdown is hidden, instead of a mixed-currency sum shown as a bare number.
  const brokerCurrency = brokerSurfaced ? singleCurrencyOf(brokerPositions) : null;
  // A sum is also withheld when any surfaced row lacks its live price, entry price or P&L: a
  // partial sum would read as the full total.
  const brokerSumsKnown =
    brokerSurfaced &&
    brokerCurrency != null &&
    brokerPositions.every(
      (p) =>
        typeof p.market_value === "number" &&
        typeof p.unrealized_pnl === "number" &&
        positionEntryPrice(p) !== undefined,
    );
  const viewTotals = brokerSurfaced
    ? {
        market_value: brokerSumsKnown
          ? brokerPositions.reduce((s, p) => s + (Number(p.market_value) || 0), 0)
          : undefined,
        cost_basis: brokerSumsKnown
          ? brokerPositions.reduce(
              (s, p) => s + (Number(p.quantity) || 0) * (positionEntryPrice(p) ?? 0),
              0,
            )
          : undefined,
        unrealized_pnl: brokerSumsKnown
          ? brokerPositions.reduce((s, p) => s + (Number(p.unrealized_pnl) || 0), 0)
          : undefined,
        n_positions: brokerPositions.length,
      }
    : liveTotals;
  const viewClassBreakdown = brokerSurfaced
    ? brokerSumsKnown
      ? aggregateByClass(brokerPositions)
      : {}
    : classBreakdown;
  const viewTotalsCurrency = brokerSurfaced
    ? brokerCurrency
    : localBookCurrency(data?.data?.ccy);

  async function previewClose(position: Position) {
    setBusySymbol(position.symbol);
    setCloseError(null);
    try {
      const out = await requestPortfolioClose(position, true);
      setClosePreview(out);
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySymbol(null);
    }
  }

  async function closePosition(position: Position) {
    const qty = Number(position.quantity) || 0;
    const px = Number(positionCurrentPrice(position) ?? positionEntryPrice(position) ?? 0);
    const confirmed = await confirmAction({
      title: `Close ${position.symbol}`,
      body:
        "This removes the local paper position and records a legacy skip marker. " +
        `Quantity ${qty}; exit price ${px}.`,
      primary: "Close position",
      destructive: true,
    });
    if (!confirmed) return;
    setBusySymbol(position.symbol);
    setCloseError(null);
    try {
      const out = await requestPortfolioClose(position, false);
      setClosePreview(out);
      refetch();
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySymbol(null);
    }
  }

  const utcNow = new Date().toISOString().slice(11, 16);
  // Honesty (audit A5 PORT M): a missing unrealized P&L must render the shared
  // em-dash, not a confident $0.00. Keep `null` all the way to ChangeText.
  const pnlValue =
    typeof viewTotals?.unrealized_pnl === "number" && Number.isFinite(viewTotals.unrealized_pnl)
      ? viewTotals.unrealized_pnl
      : null;
  const pnlTone: "positive" | "negative" | "neutral" =
    pnlValue == null ? "neutral" : pnlValue > 0 ? "positive" : pnlValue < 0 ? "negative" : "neutral";
  const pnlPct =
    pnlValue != null && viewTotals?.cost_basis && viewTotals.cost_basis !== 0
      ? (pnlValue / Math.abs(viewTotals.cost_basis)) * 100
      : null;
  const positionCount = viewTotals?.n_positions ?? positions.length;
  const liveProvider = data?.sources?.[0] ?? "—";

  const body =
    state === "loading" || state === "idle" ? (
      <div
        className="skeleton-stack"
        role="status"
        aria-busy="true"
        aria-live="polite"
        aria-label="Loading portfolio"
      >
        <Skeleton height={20} width="40%" />
        <Skeleton height={14} />
        <Skeleton height={14} width="80%" />
        <Skeleton height={120} />
      </div>
    ) : state === "error" ? (
      <Empty
        title="Function error"
        body={error?.message ?? "—"}
        icon="!"
        action={
          <button onClick={refetch} className="btn">Retry</button>
        }
      />
    ) : viewPositions.length === 0 ? (
      <Empty
        title="Empty portfolio"
        body={
          data?.data?.next_actions?.[0] ??
          "No local positions are attached to this runtime. Connect a broker account or use Portfolio What-If to simulate trades."
        }
        icon="∅"
        action={
          <div style={{ display: "flex", gap: "8px" }}>
            <button type="button" className="btn btn--accent" onClick={() => navigate("/fn/CONN")}>
              Connect Broker
            </button>
            <button type="button" className="btn" onClick={() => navigate("/fn/PORT_WHATIF")}>
              Open What-If
            </button>
          </div>
        }
      />
    ) : (
      <>
        {brokerSurfaced ? (
          <div className="port-alert port-alert--info" data-testid="port-broker-surfaced-note">
            Showing live <strong>connected-broker</strong> positions (no local paper
            positions yet). These mirror the account cards above; close actions
            for them live in those cards. Use <em>Open What-If</em> to add paper
            positions.
            {brokerCurrency == null ? (
              <>
                {" "}
                These positions span several currencies, so totals and weights are withheld
                rather than added together.
              </>
            ) : null}
          </div>
        ) : null}
        <PORTView
          positions={viewPositions}
          totals={viewTotals}
          byClass={viewClassBreakdown}
          totalsCurrency={viewTotalsCurrency}
          closePreview={closePreview}
          closeError={closeError}
          busySymbol={busySymbol}
          utcNow={utcNow}
          pnlTone={pnlTone}
          pnlPct={pnlPct}
          brokerReadOnly={brokerSurfaced}
          risk={brokerSurfaced ? null : data?.data?.risk}
          income={brokerSurfaced ? null : data?.data?.income}
          onPreviewClose={previewClose}
          onClosePosition={closePosition}
        />
      </>
    );

  // Cancel + close confirmations come from the credential-group table buttons
  // (close-position) or the per-order Cancel button. The OrderTicket only
  // mounts inside trade-permitted credential groups, but the cancel flow can
  // fire on read+trade credentials that aren't currently showing the ticket
  // — so the modal needs a host at the PORT level.
  const orphanedConfirm =
    pendingConfirm &&
    pendingConfirm.origin !== "chart" &&
    (pendingConfirm.kind === "cancel" || pendingConfirm.kind === "close");

  return (
    <div className="showme-port showme-port-motion port-pane-host">
      {orphanedConfirm && (
        <TradingConfirmModal accountLabel={pendingConfirm.accountLabel} />
      )}
      <h2 className="u-sr-only">{code} — Portfolio</h2>
      <Pane>
        <PaneHeader
          code={code}
          title="Portfolio Terminal"
          subtitle={`${portfolioGroups.length} account(s) · ${positions.length} local position(s) · ${liveProvider}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {portfolioGroups.length} acct
              </Pill>
              <Pill tone="muted" variant="soft" withDot={false}>
                {positionCount} local
              </Pill>
              <Pill
                tone={liveCount > 0 ? "positive" : "muted"}
                variant="soft"
                withDot={liveCount > 0}
              >
                {liveCount > 0 ? `LIVE · ${liveCount}` : "OFFLINE"}
              </Pill>
              <LoadStatePill state={state} status={payloadStatus} />

            </FunctionControlGroup>
          }
        />
        <PaneBody className="port-pane-body">
          <NamedPortfolioPanel activeId={namedId} onSelect={setNamedId} onBookChanged={refetch} />
          <QuoteCoverageNote data={data} />
          <PortfolioExchangeDeck hasAnyCredential={hasAnyCredential} />
          {body}
        </PaneBody>
        <PaneFooter>
          <span>elapsed · {data?.elapsed_ms?.toFixed(0) ?? "—"} ms</span>
          <span>sources · {data?.sources?.join(", ") || "—"}</span>
          <span>
            {positions.length > 0
              ? `ws · ${liveCount}/${positions.length} live`
              : brokerSurfaced
                ? `ws · broker snapshot (${brokerPositions.length} rows)`
                : "ws · no local positions"}
          </span>
          {data?.warnings?.length ? <span>{data.warnings.length} warn</span> : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

function PORTView({
  positions,
  totals,
  byClass,
  totalsCurrency,
  closePreview,
  closeError,
  busySymbol,
  utcNow,
  pnlTone,
  pnlPct,
  brokerReadOnly = false,
  risk,
  income,
  onPreviewClose,
  onClosePosition,
}: {
  positions: Position[];
  totals?: PortData["totals"];
  byClass?: Record<string, number>;
  /** Currency of every total in this view; null when the totals mix currencies. */
  totalsCurrency: string | null;
  risk?: PortRisk | null;
  income?: PortIncome | null;
  closePreview: CloseResponse | null;
  closeError: string | null;
  busySymbol: string | null;
  utcNow: string;
  pnlTone: "positive" | "negative" | "neutral";
  pnlPct: number | null;
  brokerReadOnly?: boolean;
  onPreviewClose: (position: Position) => void;
  onClosePosition: (position: Position) => void;
}) {
  const cardClasses = byClass ?? aggregateByClass(positions);
  // The fallback sum is only meaningful when every position shares the view's currency; with
  // no shared currency the total is withheld (null) rather than a mixed-currency sum.
  // A supplied totals object is authoritative: a total it withholds stays null, and the
  // positions sum is never used to fill a gap (it would add the unpriced rows as zero).
  const totalMV: number | null = totals
    ? typeof totals.market_value === "number" && Number.isFinite(totals.market_value)
      ? totals.market_value
      : null
    : totalsCurrency != null
      ? positions.reduce((s, p) => s + (p.market_value ?? 0), 0)
      : null;
  // Only positions with a reported weight can be "largest": a missing weight
  // is not a 0% weight.
  const maxPosition = positions.reduce<Position | null>(
    (best, p) =>
      p.weight != null && Number.isFinite(p.weight) &&
      (best == null || (best.weight as number) < p.weight)
        ? p
        : best,
    null,
  );
  // Largest weight first; a missing weight sorts after every reported one
  // (including short, negative weights) instead of ranking as 0%.
  const topPositions = [...positions]
    .sort((a, b) => {
      if (a.weight == null && b.weight == null) return 0;
      if (a.weight == null) return 1;
      if (b.weight == null) return -1;
      return b.weight - a.weight;
    })
    .slice(0, 5);

  // P5 — local column sort. DataGrid supports sortBy/sortDir/onSort but PORT
  // never wired them. Clicking a sortable header cycles desc → asc → off.
  const [sortBy, setSortBy] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"ascending" | "descending">("descending");
  const onSort = (key: string) => {
    if (sortBy !== key) {
      setSortBy(key);
      setSortDir("descending");
    } else if (sortDir === "descending") {
      setSortDir("ascending");
    } else {
      setSortBy(null); // third click clears the sort
    }
  };
  const sortedPositions = useMemo(() => {
    if (!sortBy) return positions;
    const accessor = (p: Position): number | null | undefined => {
      if (sortBy === "quantity") return p.quantity;
      if (sortBy === "avg_cost") return positionEntryPrice(p);
      if (sortBy === "last") return positionCurrentPrice(p);
      if (sortBy === "market_value") return p.market_value;
      if (sortBy === "unrealized_pnl") return p.unrealized_pnl;
      if (sortBy === "weight") return p.weight;
      return undefined;
    };
    const dir = sortDir === "ascending" ? 1 : -1;
    return [...positions].sort((a, b) => {
      const av = accessor(a);
      const bv = accessor(b);
      // Push missing values to the bottom regardless of direction.
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return (av - bv) * dir;
    });
  }, [positions, sortBy, sortDir]);

  // Sector filter and tile selection are shared by the holdings panel and the
  // blotter: a donut slice filters the table, a tile highlights its row.
  const [sectorFilter, setSectorFilter] = useState<string | null>(null);
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const sectors = useMemo(() => sectorOptions(positions), [positions]);
  // A selection whose sector left the book is dropped, so the table never goes
  // silently empty behind a filter the user cannot see.
  const activeSector = activeSectorFilter(sectorFilter, sectors);
  const visiblePositions = useMemo(
    () => (activeSector ? sortedPositions.filter((p) => sectorKey(p) === activeSector) : sortedPositions),
    [sortedPositions, activeSector],
  );
  const onSelectSector = (sector: string) =>
    setSectorFilter((current) => (current === sector ? null : sector));
  const exportPositionsCsv = () => {
    downloadCsv(
      fileSlug("port", "positions", activeSector ?? "all"),
      POSITIONS_CSV_HEADER,
      positionsCsvRows(visiblePositions),
      {
        source: "PORT · local book; marks as shown in the table",
        asOf: utcNow,
        note: activeSector ? `sector filter: ${activeSector}` : "no sector filter",
      },
    );
  };

  const cols = useMemo(
    () => positionColumns({ busySymbol, brokerReadOnly, onPreviewClose, onClosePosition }),
    [busySymbol, brokerReadOnly, onPreviewClose, onClosePosition],
  );

  // Live adoption (campaign 2026-09-11): the hero equity + unrealized P&L
  // pulse with the shared themed flash when a poll/broker tick moves them.
  // First render never flashes (nothing to compare against).
  // PORT#2: the headline is total equity (cash + market value) when the backend
  // provides it. Otherwise it is market value and the label says it excludes
  // cash, so the number never claims to be equity.
  const reportedEquity =
    typeof totals?.total_equity === "number" && Number.isFinite(totals.total_equity)
      ? totals.total_equity
      : null;
  const headlineValue = reportedEquity ?? totalMV;
  const equityFlash = useTickFlash(headlineValue);
  const pnlFlash = useTickFlash(totals?.unrealized_pnl ?? null);

  return (
    <div className="showme-port__view showme-card-reveal port-view">
      <section className="port-terminal-summary" aria-label="Portfolio summary">
        <div className="port-terminal-summary__primary">
          <span className="port-label">
            {reportedEquity != null ? "Total equity" : "Market value (excl. cash)"}
          </span>
          <strong
            className={`terminal-grid-numeric${tickFlashClass(equityFlash) ? ` ${tickFlashClass(equityFlash)}` : ""}`}
          >
            {fmtTotalMoney(headlineValue, totalsCurrency)}
          </strong>
          <span
            className={`port-terminal-summary__pnl port-terminal-summary__pnl--${pnlTone}${tickFlashClass(pnlFlash) ? ` ${tickFlashClass(pnlFlash)}` : ""}`}
          >
            <ChangeText
              value={
                typeof totals?.unrealized_pnl === "number" && Number.isFinite(totals.unrealized_pnl)
                  ? totals.unrealized_pnl
                  : null
              }
              {...currencyAffixes(totalsCurrency)}
              digits={0}
            />
            {pnlPct != null ? <em>{formatPercent(pnlPct, { signed: true })}</em> : null}
          </span>
        </div>
        <div className="port-terminal-summary__tiles">
          <PortfolioMetric label="Cost basis" value={fmtTotalMoney(totals?.cost_basis, totalsCurrency)} />
          <PortfolioMetric label="Cash" value={fmtTotalMoney(totals?.cash, totalsCurrency)} />
          <PortfolioMetric label="Positions" value={formatNumber(positions.length)} />
          <PortfolioMetric
            label="Largest"
            value={maxPosition ? `${maxPosition.symbol} ${formatPercent(maxPosition.weight! * 100)}` : formatMissing}
          />
        </div>
        {/* Honest real metric replaces the former seeded fake sparkline
            (DATA-HONESTY): no tick history is available to draw a true
            series, so we surface the genuine unrealized return vs cost
            basis instead of a synthetic squiggle that looked like data. */}
        <div
          className={`port-terminal-summary__return port-terminal-summary__return--${pnlTone}`}
          data-testid="port-return-badge"
        >
          <span className="port-label">Unrealized return</span>
          <strong className="terminal-grid-numeric">
            {pnlPct != null ? formatPercent(pnlPct, { signed: true, digits: 2 }) : formatMissing}
          </strong>
        </div>
      </section>

      {brokerReadOnly ? null : <PortRiskRibbon risk={risk} />}

      <div className="port-workbench">
        <section className="port-positions-panel">
          <header className="port-section-head">
            <div>
              <h3>Positions</h3>
              <span>{positions.length} rows · as of {utcNow} UTC</span>
            </div>
            <Pill tone={Object.keys(cardClasses).length > 1 ? "accent" : "muted"} variant="soft" withDot={false}>
              {Object.keys(cardClasses).length} classes
            </Pill>
          </header>
          <div className="port-blotter-tools">
            <label className="port-blotter-tools__sector">
              <span className="port-label">Sector</span>
              <select
                value={activeSector ?? ""}
                onChange={(e) => setSectorFilter(e.target.value || null)}
                aria-label="Filter positions by sector"
              >
                <option value="">All sectors</option>
                {sectors.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <span className="port-blotter-tools__count terminal-grid-numeric">
              {visiblePositions.length} of {positions.length} shown
            </span>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={exportPositionsCsv}
              disabled={visiblePositions.length === 0}
            >
              Export CSV
            </button>
          </div>
          <DataGrid
            className="showme-port__grid showme-motion-grid port-main-grid"
            columns={cols}
            rows={visiblePositions}
            rowKey={(p, idx) => `${p.symbol}-${idx}`}
            rowClassName={(p, idx) =>
              [
                "showme-motion-grid__row",
                "showme-row-reveal",
                `showme-motion-grid__row--${Math.min(idx, 10)}`,
                p._live_ts ? "showme-motion-grid__row--live" : "",
                p.symbol === selectedSymbol ? "port-row--selected" : "",
              ].filter(Boolean).join(" ")
            }
            density="compact"
            ariaLabel="Portfolio positions"
            columnsMenu
            persistKey="port-positions"
            sortBy={sortBy ?? undefined}
            sortDir={sortBy ? sortDir : "none"}
            onSort={onSort}
          />
        </section>

        <aside className="port-risk-rail" aria-label="Portfolio risk and allocation">
          <section className="port-rail-panel">
            <HoldingsPanel
              positions={positions}
              selectedSymbol={selectedSymbol}
              selectedSector={activeSector}
              onSelectSymbol={setSelectedSymbol}
              onSelectSector={onSelectSector}
              asOf={utcNow}
            />
          </section>

          <section className="port-rail-panel">
            <header className="port-section-head port-section-head--compact">
              <h3>Allocation</h3>
            </header>
            <div className="port-allocation-stack">
              {Object.entries(cardClasses).map(([cls, mv]) => (
                <AssetClassCard
                  key={cls}
                  cls={cls}
                  mv={mv}
                  totalMV={totalMV ?? 0}
                  currency={totalsCurrency}
                />
              ))}
            </div>
          </section>

          <section className="port-rail-panel">
            <header className="port-section-head port-section-head--compact">
              <h3>Concentration</h3>
            </header>
            <div className="port-concentration-list">
              {topPositions.map((p) => (
                <div key={p.symbol} className="port-concentration-row">
                  <span>{p.symbol}</span>
                  <WeightFill pct={p.weight != null ? p.weight * 100 : null} />
                </div>
              ))}
            </div>
          </section>

          {brokerReadOnly ? null : (
            <section className="port-rail-panel">
              <PortIncomeCard income={income} />
            </section>
          )}

          {closePreview || closeError ? (
            <ClosePreviewPanel preview={closePreview} error={closeError} />
          ) : null}
        </aside>
      </div>
    </div>
  );
}

function PortfolioMetric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="port-metric-tile">
      <span>{label}</span>
      <strong className="terminal-grid-numeric">{value}</strong>
    </div>
  );
}

function AssetClassCard({
  cls,
  mv,
  totalMV,
  currency,
}: {
  cls: string;
  mv: number;
  totalMV: number;
  currency: string | null;
}) {
  const share = totalMV > 0 ? Math.max(0, Math.min(1, mv / totalMV)) : 0;
  const pct = share * 100;
  return (
    <div className="showme-port__class-card showme-card-reveal port-class-card">
      <span
        aria-hidden
        className="port-class-card__bg"
        style={{ ["--u-pct" as string]: `${pct}%` }}
      />
      <div className="port-class-card__caption">{cls}</div>
      <div className="port-class-card__value">
        <span
          key={`${cls}-mv-${mv}`}
          className={`${liveCellClass("neutral")} terminal-grid-numeric`}
        >
          {fmtTotalMoney(mv, currency)}
        </span>
      </div>
      {totalMV > 0 && (
        <div className="port-class-card__share terminal-grid-numeric">
          {formatPercent(pct, { digits: 1 })}
        </div>
      )}
    </div>
  );
}

function positionColumns({
  busySymbol,
  brokerReadOnly = false,
  onPreviewClose,
  onClosePosition,
}: {
  busySymbol: string | null;
  brokerReadOnly?: boolean;
  onPreviewClose: (position: Position) => void;
  onClosePosition: (position: Position) => void;
}): DataGridColumn<Position>[] {
  return [
    {
      key: "symbol",
      header: "Symbol",
      width: 100,
      render: (p) => (
        <button
          type="button"
          onClick={() => navigate(`/symbol/${p.symbol}/DES`)}
          className="u-symbol-link"
          aria-label={`View ${p.symbol} details`}
        >
          {p.symbol}
        </button>
      ),
    },
    {
      key: "asset_class",
      header: "Class",
      width: 86,
      render: (p) =>
        p.asset_class ? (
          <Pill tone="muted" variant="soft" withDot={false}>
            {p.asset_class}
          </Pill>
        ) : (
          "—"
        ),
    },
    {
      key: "quantity",
      header: "Qty",
      numeric: true,
      sortable: true,
      width: 90,
      render: (p) => (
        <span className="terminal-grid-numeric">
          {p.quantity != null ? formatNumber(p.quantity, 6) : formatMissing}
        </span>
      ),
    },
    {
      key: "avg_cost",
      header: "Entry",
      numeric: true,
      sortable: true,
      width: 96,
      render: (p) => (
        <span className="terminal-grid-numeric">
          {positionEntryPrice(p) != null
            ? `$${formatPrice(positionEntryPrice(p))}`
            : formatMissing}
        </span>
      ),
    },
    {
      key: "last",
      header: "Mark",
      numeric: true,
      sortable: true,
      width: 96,
      render: (p) => {
        const px = positionCurrentPrice(p);
        return px != null ? (
          <span
            key={liveMotionKey(p, "last")}
            className={`${liveCellClass("neutral")} terminal-grid-numeric`}
          >
            ${formatPrice(px)}
          </span>
        ) : (
          <span className="terminal-grid-numeric">{formatMissing}</span>
        );
      },
    },
    {
      key: "spark_1y",
      header: "1Y",
      width: 98,
      render: (p) => <SparkCell spark={p.spark_1y} />,
    },
    {
      key: "market_value",
      header: "MV",
      numeric: true,
      sortable: true,
      width: 110,
      render: (p) => (
        <span
          key={liveMotionKey(p, "market_value")}
          className={`${liveCellClass("neutral")} terminal-grid-numeric`}
        >
          {fmtPositionMoney(p.market_value, valueCurrencyOf(p))}
        </span>
      ),
    },
    {
      key: "unrealized_pnl",
      header: "Unrl P&L",
      numeric: true,
      sortable: true,
      width: 122,
      render: (p) => {
        const v = p.unrealized_pnl;
        if (v == null || !Number.isFinite(v))
          return <span className="u-text-mute terminal-grid-numeric">—</span>;
        return (
          <span key={liveMotionKey(p, "unrealized_pnl")} className="terminal-grid-numeric">
            <DeltaChip value={v} format="currency" fractionDigits={0} currency={valueCurrencyOf(p)} />
          </span>
        );
      },
    },
    {
      key: "weight",
      header: "%",
      numeric: true,
      sortable: true,
      width: 88,
      render: (p) => <WeightFill pct={p.weight != null ? p.weight * 100 : null} />,
    },
    {
      key: "open_in",
      header: "Open",
      width: 96,
      render: (p) => <OpenInMenu symbol={p.symbol} />,
    },
    {
      key: "actions",
      header: "Actions",
      width: 154,
      render: (p) => {
        // Broker-surfaced rows are real exchange positions, not local paper —
        // the local paper close/preview would be misleading. Point users to
        // the account cards instead of showing inert buttons.
        if (brokerReadOnly) {
          return (
            <span className="u-text-mute" title="Manage this position in the account card above">
              broker
            </span>
          );
        }
        const busy = busySymbol === p.symbol;
        return (
          <div className="port-action-row">
            <button
              type="button"
              className="btn btn--ghost port-action-btn"
              disabled={busy}
              onClick={() => onPreviewClose(p)}
              title="Preview the local paper close order without changing state"
              data-testid={`port-paper-preview-${p.symbol}`}
            >
              Preview
            </button>
            <button
              type="button"
              className="btn btn--ghost port-action-btn"
              disabled={busy}
              onClick={() => onClosePosition(p)}
              title="Local paper engine close — writes a legacy skip marker, does NOT touch the live broker"
              data-testid={`port-paper-close-${p.symbol}`}
            >
              <span aria-hidden style={{ marginRight: 4, opacity: 0.6 }}>◇</span>
              Close (paper)
            </button>
          </div>
        );
      },
    },
  ];
}

function WeightFill({ pct }: { pct: number | null }) {
  if (pct == null || !Number.isFinite(pct))
    return <span className="u-text-mute">—</span>;
  // The bar is clamped to 0..100 for drawing only; the label shows the real
  // weight, so a leveraged or short-heavy 120% does not read as 100.0%.
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <span className="port-weight">
      <span
        aria-hidden
        className="port-weight__track"
        style={{ ["--u-empty" as string]: `${100 - clamped}%` }}
      />
      <span className="port-weight__label terminal-grid-numeric">
        {formatPercent(pct, { digits: 1 })}
      </span>
    </span>
  );
}

export function ClosePreviewPanel({
  preview,
  error,
}: {
  preview: CloseResponse | null;
  error: string | null;
}) {
  if (error) {
    return (
      <div className="showme-port__close-panel showme-card-reveal port-close-panel">
        <div className="port-close-panel__head port-close-panel__head--error">
          <strong>Close failed</strong>
        </div>
        <span>{error}</span>
      </div>
    );
  }
  if (!preview) return null;
  const r = preview.record;
  return (
    <div className="showme-port__close-panel showme-card-reveal port-close-panel">
      <div className="port-close-panel__head">
        <strong>{preview.dry_run ? "Close preview" : "Position closed"}</strong>
        <Pill
          tone={preview.dry_run ? "muted" : "positive"}
          variant="soft"
          withDot={!preview.dry_run}
        >
          remaining {preview.remaining_positions}
        </Pill>
      </div>
      <div className="port-close-panel__kpi-grid">
        <Kpi label="Symbol" value={r.symbol} />
        <Kpi label="Quantity" numeric value={formatNumber(r.quantity, 6)} />
        <Kpi
          label="Exit"
          numeric
          value={
            r.exit_price != null && Number.isFinite(r.exit_price)
              ? `${currencyAffixes(r.currency).prefix}${formatPrice(r.exit_price)}${currencyAffixes(r.currency).suffix}`
              : formatMissing
          }
        />
        <Kpi
          label="Notional"
          numeric
          value={formatDeclaredAmount(r.market_value, r.currency, { compact: true })}
        />
        <Kpi
          label="Realized P&L"
          numeric
          value={
            <ChangeText
              value={
                typeof r.realized_pnl === "number" && Number.isFinite(r.realized_pnl)
                  ? r.realized_pnl
                  : null
              }
              {...currencyAffixes(r.currency)}
              digits={0}
            />
          }
        />
      </div>
      {describeCloseLedger(preview.ledger) ? (
        <span className="port-close-panel__hint" data-testid="close-ledger-status">
          {describeCloseLedger(preview.ledger)}
        </span>
      ) : null}
      {preview.dry_run ? (
        <span className="port-close-panel__hint">
          Preview is non-destructive. Close requires a confirmation dialog and writes a legacy skip marker.
        </span>
      ) : null}
    </div>
  );
}

function Kpi({
  label,
  value,
  numeric = false,
}: {
  label: string;
  value: ReactNode;
  numeric?: boolean;
}) {
  return (
    <div className="showme-port__kpi showme-card-reveal u-kpi-surface">
      <div className="port-class-card__caption">{label}</div>
      <div className={`port-class-card__value${numeric ? " terminal-grid-numeric" : ""}`}>
        {value}
      </div>
    </div>
  );
}

function liveMotionKey(position: Position, key: keyof Position): string {
  const stamp = Number(position._live_ts ?? 0);
  const raw = position[key];
  const value = typeof raw === "number" ? raw : String(raw ?? "na");
  return `${position.symbol}-${String(key)}-${stamp}-${value}`;
}

function liveCellClass(tone: "positive" | "negative" | "neutral", compact = false): string {
  const direction =
    tone === "positive" ? "up" : tone === "negative" ? "down" : "changed";
  return [
    "showme-live-value",
    "showme-live-cell",
    "is-showme-updated",
    compact ? "showme-live-value--compact" : "",
    `showme-live-value--${tone}`,
    `showme-live-cell--${direction}`,
  ].filter(Boolean).join(" ");
}

function aggregateByClass(positions: Position[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of positions) {
    const key = p.asset_class ?? "OTHER";
    out[key] = (out[key] ?? 0) + (p.market_value ?? 0);
  }
  return out;
}

async function requestPortfolioClose(position: Position, dryRun: boolean): Promise<CloseResponse> {
  const exit = Number(positionCurrentPrice(position) ?? positionEntryPrice(position) ?? 0);
  // Routed through sidecarFetch so the auth header (X-ShowMe-Token) and the
  // shared port-discovery / health-wait pipeline both apply. See ARCH-05 P2.
  return sidecarFetch<CloseResponse>(
    `/api/portfolio/positions/${encodeURIComponent(position.symbol)}/close`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dry_run: dryRun,
        exit_price: Number.isFinite(exit) && exit > 0 ? exit : undefined,
        reason: dryRun ? "ui_preview" : "ui_close",
      }),
    },
  );
}
