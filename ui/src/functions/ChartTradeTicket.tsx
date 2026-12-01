/**
 * Chart trade ticket — "Buy / Sell @ price" from a chart's right-click menu.
 *
 * Fincept opens a two-field dialog for the one focused account. showMe's
 * ticket picks among every trade-enabled connection, chooses the order type
 * from where the click sits against the market (a buy below the last price
 * rests as a limit, above it waits as a stop — and the reverse for sells),
 * converts the chart symbol to the broker's own symbol form, and then hands
 * the order to the same confirmation gate as the OrderTicket: nothing is
 * sent until the user re-types the account label in the confirm modal.
 */
import { useMemo, useState } from "react";
import { usePortfolioStore, type PortfolioGroup } from "@/lib/portfolio-store";
import { useTradingStore, type OrderSide, type OrderType } from "@/lib/trading-store";
import { symbolKey } from "@/chart/position-lines";
import { ConfirmModal, isValidSymbolForExchange } from "./OrderTicket";
import "./chart-ticket.css";

const QUOTES = ["USDT", "USDC", "FDUSD", "BUSD", "TUSD", "DAI", "BTC", "ETH", "BNB", "TRY", "EUR", "USD"];

/**
 * The symbol the broker expects: a symbol the account already holds keeps
 * its broker spelling; a crypto pair is split ("BTCUSDT" → "BTC/USDT");
 * anything else passes through unchanged.
 */
export function brokerSymbolFor(chartSymbol: string, group: PortfolioGroup | undefined): string {
  const key = symbolKey(chartSymbol);
  const held =
    group?.positions.find((p) => symbolKey(p.symbol) === key)?.symbol ??
    (group?.orders as { symbol?: unknown }[] | undefined)
      ?.map((o) => (typeof o?.symbol === "string" ? o.symbol : ""))
      .find((s) => s && symbolKey(s) === key);
  if (held) return held;
  const s = chartSymbol.trim().toUpperCase();
  if (s.includes("/") || s.includes(".") || s.includes("=") || s.startsWith("^")) return s;
  if (s.includes("-")) {
    const [base, quote] = s.split("-");
    return base && quote ? `${base}/${quote}` : s;
  }
  for (const q of QUOTES) {
    if (s.length > q.length + 1 && s.endsWith(q)) return `${s.slice(0, -q.length)}/${q}`;
  }
  return s;
}

/** Limit when the click is on the passive side of the market, stop otherwise. */
export function orderTypeForClick(side: OrderSide, price: number, lastPrice: number | null): OrderType {
  if (lastPrice == null || !Number.isFinite(lastPrice) || lastPrice <= 0) return "limit";
  if (side === "buy") return price <= lastPrice ? "limit" : "stop";
  return price >= lastPrice ? "limit" : "stop";
}

function parsePositive(raw: string): number | null {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export interface ChartTradeTicketProps {
  symbol: string;
  side: OrderSide;
  price: number;
  lastPrice: number | null;
  onClose: () => void;
}

export function ChartTradeTicket({ symbol, side, price, lastPrice, onClose }: ChartTradeTicketProps) {
  const groups = usePortfolioStore((s) => s.groups);
  const tradeGroups = useMemo(
    () => groups.filter((g) => g.permissions.includes("trade") && !g.error),
    [groups],
  );
  const [credentialId, setCredentialId] = useState(tradeGroups[0]?.credential_id ?? "");
  const group = tradeGroups.find((g) => g.credential_id === credentialId) ?? tradeGroups[0];
  const [orderType, setOrderType] = useState<OrderType>(() => orderTypeForClick(side, price, lastPrice));
  const [priceRaw, setPriceRaw] = useState(String(price));
  const [qtyRaw, setQtyRaw] = useState("");
  const [brokerSymbol, setBrokerSymbol] = useState(() => brokerSymbolFor(symbol, group));

  const openTicket = useTradingStore((s) => s.openTicket);
  const setField = useTradingStore((s) => s.setTicketField);
  const requestSubmit = useTradingStore((s) => s.requestSubmit);
  const pending = useTradingStore((s) => s.pendingConfirm);
  const submitting = useTradingStore((s) => s.submitting);
  const lastResult = useTradingStore((s) => s.lastResult);

  const qty = parsePositive(qtyRaw);
  const level = parsePositive(priceRaw);
  const symbolOk = !!group && isValidSymbolForExchange(brokerSymbol, group.exchange_id);
  const ready = !!group && qty != null && level != null && symbolOk && !submitting;
  const chartPending = pending?.kind === "submit" && pending.origin === "chart";

  const review = () => {
    if (!ready || !group || qty == null || level == null) return;
    openTicket(group.credential_id, `${group.exchange_id}:${group.credential_id}`, group.account_label);
    setField("symbol", brokerSymbol);
    setField("side", side);
    setField("orderType", orderType);
    setField("quantity", qty);
    setField("limitPrice", orderType === "limit" ? level : null);
    setField("stopPrice", orderType === "stop" ? level : null);
    setField("tif", "gtc");
    setField("notes", `chart ${side} @ ${level}`);
    requestSubmit(group.account_label, "chart");
  };

  const verb = side === "buy" ? "Buy" : "Sell";

  return (
    <div className="chart-ticket" role="dialog" aria-label={`${verb} ${symbol}`} data-testid="chart-trade-ticket">
      <div className="chart-ticket__head">
        <span className={`chart-ticket__side chart-ticket__side--${side}`}>{verb.toUpperCase()}</span>
        <span className="chart-ticket__symbol">{symbol}</span>
        <button type="button" className="btn btn--ghost chart-ticket__close" onClick={onClose} aria-label="Close ticket">
          ×
        </button>
      </div>

      {tradeGroups.length === 0 ? (
        <p className="chart-ticket__empty" data-testid="chart-ticket-no-account">
          No trade-enabled connection. Add an exchange or broker key with trade permission in CONN, then
          right-click the chart again.
        </p>
      ) : (
        <>
          {tradeGroups.length > 1 && (
            <label className="chart-ticket__field">
              <span>Account</span>
              <select
                value={group?.credential_id ?? ""}
                onChange={(e) => {
                  setCredentialId(e.target.value);
                  const next = tradeGroups.find((g) => g.credential_id === e.target.value);
                  setBrokerSymbol(brokerSymbolFor(symbol, next));
                }}
                data-testid="chart-ticket-account"
              >
                {tradeGroups.map((g) => (
                  <option key={g.credential_id} value={g.credential_id}>
                    {g.account_label || g.exchange_id} · {g.exchange_id}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="chart-ticket__field">
            <span>Symbol</span>
            <input
              value={brokerSymbol}
              onChange={(e) => setBrokerSymbol(e.target.value.toUpperCase())}
              aria-invalid={!symbolOk}
              data-testid="chart-ticket-symbol"
            />
          </label>
          <div className="chart-ticket__types" role="radiogroup" aria-label="Order type">
            {(["limit", "stop"] as OrderType[]).map((t) => (
              <button
                key={t}
                type="button"
                role="radio"
                aria-checked={orderType === t}
                className={`chart-ticket__type${orderType === t ? " is-active" : ""}`}
                onClick={() => setOrderType(t)}
                data-testid={`chart-ticket-type-${t}`}
              >
                {t === "limit" ? "Limit" : "Stop"}
              </button>
            ))}
          </div>
          <label className="chart-ticket__field">
            <span>{orderType === "limit" ? "Limit price" : "Stop price"}</span>
            <input
              inputMode="decimal"
              value={priceRaw}
              onChange={(e) => setPriceRaw(e.target.value)}
              aria-invalid={level == null}
              data-testid="chart-ticket-price"
            />
          </label>
          <label className="chart-ticket__field">
            <span>Quantity</span>
            <input
              inputMode="decimal"
              value={qtyRaw}
              placeholder="0"
              onChange={(e) => setQtyRaw(e.target.value)}
              aria-invalid={qtyRaw !== "" && qty == null}
              autoFocus
              data-testid="chart-ticket-qty"
            />
          </label>
          {lastPrice != null && level != null && (
            <p className="chart-ticket__hint">
              {((level / lastPrice - 1) * 100).toFixed(2)}% from last {lastPrice.toLocaleString("en-US")}
              {qty != null ? ` · notional ${(qty * level).toLocaleString("en-US", { maximumFractionDigits: 2 })}` : ""}
            </p>
          )}
          {lastResult?.kind === "submit" && (
            <p
              className={`chart-ticket__result${lastResult.ok ? " is-ok" : " is-err"}`}
              data-testid="chart-ticket-result"
            >
              {lastResult.ok ? `Order submitted (id ${lastResult.orderId ?? "?"})` : `Error: ${lastResult.error ?? "unknown"}`}
            </p>
          )}
          <button
            type="button"
            className={`btn chart-ticket__submit chart-ticket__submit--${side}`}
            disabled={!ready}
            onClick={review}
            data-testid="chart-ticket-review"
          >
            Review {verb.toLowerCase()} order
          </button>
        </>
      )}

      {chartPending && <ConfirmModal accountLabel={pending?.accountLabel ?? ""} />}
    </div>
  );
}

export default ChartTradeTicket;
