/**
 * Sub-system C: <OrderTicket> — manual order placement form.
 *
 * Renders inline inside a trade-permitted CredentialGroup. Hosts the
 * form fields + confirmation modal that gates write. Backend POST
 * /api/broker/orders + the adapter-level _require("trade") in
 * CcxtBroker are the two safety layers; this component enforces the
 * UI-level confirmation as a third (defense in depth).
 *
 * QA-2026-05-23 fixes:
 *  - Symbol validation uses `isValidSymbolForExchange()` — accepts spot
 *    (`BTC/USDT`), ccxt-swap (`BTC/USDT:USDT`), Deribit/dYdX perp
 *    (`BTC-PERP`), and Alpaca equity (`AAPL`, `BRK.B`). Previously the
 *    regex was hard-coded to spot, which rejected 60+ exchanges in the
 *    catalog.
 *  - Numeric inputs no longer use `parseFloat(...) || 0` — the silent
 *    NaN→0 coalesce ate user typos. Each field tracks its own raw string
 *    + parsed number + error flag; Continue stays disabled until every
 *    visible numeric field is finite-positive.
 *  - When the modal closes, `clearLastResult()` is fired so the toast in
 *    PORT.tsx doesn't double-fire on the next ticket.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  useTradingStore,
  type OrderType,
  type OrderSide,
  type TimeInForce,
  type MarginMode,
  type TicketState,
  productStoreNote,
} from "@/lib/trading-store";
import { useQuote } from "@/lib/market-data";
import { formatPrice } from "@/lib/format";
import { isAlpacaBrokerName } from "@/lib/equity-order-preview";
import {
  useVenueProductTypes,
  type VenueProductOption,
  type VenueProductType,
} from "@/lib/venue-product-types";
import { EquityOrderPreview } from "./EquityOrderPreview";

interface Props {
  credentialId: string;
  brokerName: string;        // "{exchange_id}:{credential_id}"
  accountLabel: string;
}

const ORDER_TYPES: OrderType[] = ["market", "limit", "stop", "stop_limit"];
const TIFS: TimeInForce[] = ["day", "gtc", "ioc", "fok"];

// Permissive symbol shapes the broker layer actually accepts.
// Ordered most-specific first so the spot rule doesn't swallow a
// `BTC/USDT:USDT` swap suffix.
const SYMBOL_SHAPE_SWAP = /^[A-Z0-9]+\/[A-Z0-9]+:[A-Z0-9]+$/;   // BTC/USDT:USDT
const SYMBOL_SHAPE_SPOT = /^[A-Z0-9]+\/[A-Z0-9]+$/;             // BTC/USDT
const SYMBOL_SHAPE_PERP = /^[A-Z0-9]+-PERP$/;                   // BTC-PERP
const SYMBOL_SHAPE_EQUITY = /^[A-Z][A-Z0-9.]{0,9}$/;            // AAPL, BRK.B

const EQUITY_EXCHANGE_IDS = new Set(["alpaca"]);
const PERP_EXCHANGE_IDS = new Set(["deribit", "dydx"]);

/** Leverage steps offered in the ticket. The engine accepts 1-125x. */
const LEVERAGE_STEPS = [1, 2, 3, 5, 10, 20, 50, 100, 125];

/** Crypto symbol shapes (spot, swap, perp). Leverage applies to these only. */
export function isCryptoSymbolShape(symbol: string): boolean {
  return (
    SYMBOL_SHAPE_SWAP.test(symbol) || SYMBOL_SHAPE_SPOT.test(symbol) || SYMBOL_SHAPE_PERP.test(symbol)
  );
}

/** PAPER portfolio brokers are named `paper:<id>` by the broker factory. */
export function isPaperPortfolioBroker(brokerName: string): boolean {
  return brokerName.startsWith("paper:");
}

/** True when the ticket carries a margin value that differs from the default. */
function hasMarginSet(t: TicketState): boolean {
  return (t.leverage ?? 1) !== 1 || (t.marginMode ?? "cross") !== "cross" || t.reduceOnly === true;
}

/**
 * Decide which symbol shape(s) are valid for the selected exchange adapter.
 * `brokerName` is "{exchange_id}:{credential_id}"; the exchange id picks the
 * rule. Unknown exchanges accept the spot OR swap shapes (the dominant ccxt
 * pattern across the catalog).
 */
export function isValidSymbolForExchange(symbol: string, exchangeId: string): boolean {
  const id = exchangeId.toLowerCase();
  if (EQUITY_EXCHANGE_IDS.has(id)) {
    return SYMBOL_SHAPE_EQUITY.test(symbol);
  }
  if (PERP_EXCHANGE_IDS.has(id)) {
    // Deribit/dYdX accept both PERP and ccxt-swap forms in practice.
    return SYMBOL_SHAPE_PERP.test(symbol) || SYMBOL_SHAPE_SWAP.test(symbol);
  }
  // Default: spot or swap. The order matters — try the longer pattern first
  // so the spot rule can't half-match a swap suffix.
  return SYMBOL_SHAPE_SWAP.test(symbol) || SYMBOL_SHAPE_SPOT.test(symbol);
}

function exchangeIdFromBrokerName(brokerName: string): string {
  const idx = brokerName.indexOf(":");
  return idx >= 0 ? brokerName.slice(0, idx) : brokerName;
}

/**
 * Parse a numeric input. Returns `null` if the field is empty (which means
 * "no value") or non-finite. Non-finite is the explicit error case — the
 * caller decides whether `null` is allowed (e.g. limit_price is null on
 * market orders) or disqualifying (quantity must be > 0).
 */
function parseNumericInput(raw: string): { value: number | null; error: boolean } {
  const trimmed = raw.trim();
  if (trimmed === "") return { value: null, error: false };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return { value: null, error: true };
  return { value: parsed, error: false };
}

export function OrderTicket({ credentialId, brokerName, accountLabel }: Props) {
  const ticket = useTradingStore((s) => s.ticket);
  const pending = useTradingStore((s) => s.pendingConfirm);
  const submitting = useTradingStore((s) => s.submitting);
  const lastResult = useTradingStore((s) => s.lastResult);
  const isMyTicket = ticket?.credentialId === credentialId;

  const open = useTradingStore((s) => s.openTicket);
  const close = useTradingStore((s) => s.closeTicket);
  const setField = useTradingStore((s) => s.setTicketField);
  const request = useTradingStore((s) => s.requestSubmit);

  // Raw strings + parse errors for the three numeric fields. Stored separate
  // from the ticket so we can keep the user's typo on screen without polluting
  // the payload that goes to the API.
  const [qtyRaw, setQtyRaw] = useState("");
  const [qtyErr, setQtyErr] = useState(false);
  const [limitRaw, setLimitRaw] = useState("");
  const [limitErr, setLimitErr] = useState(false);
  const [stopRaw, setStopRaw] = useState("");
  const [stopErr, setStopErr] = useState(false);
  const [symbolErr, setSymbolErr] = useState(false);

  useEffect(() => {
    // Reset the raw-string mirrors when a new ticket is opened.
    if (!isMyTicket) {
      setQtyRaw(""); setQtyErr(false);
      setLimitRaw(""); setLimitErr(false);
      setStopRaw(""); setStopErr(false);
      setSymbolErr(false);
    }
  }, [isMyTicket]);

  // Margin controls exist only for PAPER portfolio tickets on crypto symbols.
  // If the ticket leaves that scope, drop any margin value so it can never be
  // sent to a venue that would refuse it.
  const marginCapable =
    isMyTicket && ticket != null &&
    isPaperPortfolioBroker(ticket.brokerName) && isCryptoSymbolShape(ticket.symbol);
  useEffect(() => {
    if (!isMyTicket || !ticket || marginCapable || !hasMarginSet(ticket)) return;
    setField("leverage", 1);
    setField("marginMode", "cross");
    setField("reduceOnly", false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset once per scope change
  }, [isMyTicket, marginCapable]);

  // Live non-Alpaca venues declare the product types they place (server-side). A venue
  // that places one type gets that type automatically; one that places several shows a
  // Product select. Alpaca keeps its own preview (account-dependent offer).
  const venueTypes = useVenueProductTypes(
    isMyTicket && ticket != null && !isAlpacaBrokerName(brokerName) ? brokerName : null,
  );
  const venueTypesKey = venueTypes.types.join(",");
  // Older payloads and test doubles carry only the placed types; every placed type is then enabled.
  const productOptions: VenueProductOption[] =
    venueTypes.options ?? venueTypes.types.map((value) => ({ value, placed: true, reason: null }));
  useEffect(() => {
    if (!isMyTicket || !ticket || venueTypes.status !== "ready") return;
    if (venueTypes.types.includes(ticket.productType ?? "delivery")) return;
    setField("productType", venueTypes.types[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the declared list, not its identity
  }, [isMyTicket, venueTypes.status, venueTypesKey, ticket?.productType]);

  if (!isMyTicket) {
    return (
      <div className="order-ticket-closed">
        <button
          type="button"
          className="btn btn--accent order-ticket-open"
          onClick={() => open(credentialId, brokerName, accountLabel)}
          data-testid="order-ticket-trade-btn"
        >
          Trade
        </button>
      </div>
    );
  }

  const t = ticket!;
  const showLimit = t.orderType === "limit" || t.orderType === "stop_limit";
  const showStop = t.orderType === "stop" || t.orderType === "stop_limit";

  const exchangeId = exchangeIdFromBrokerName(brokerName);
  const symbolValid = isValidSymbolForExchange(t.symbol, exchangeId);
  const symbolPlaceholder = EQUITY_EXCHANGE_IDS.has(exchangeId.toLowerCase())
    ? "AAPL"
    : PERP_EXCHANGE_IDS.has(exchangeId.toLowerCase())
      ? "BTC-PERP"
      : "BTC/USDT";
  const symbolHint = EQUITY_EXCHANGE_IDS.has(exchangeId.toLowerCase())
    ? "Expected format: TICKER (e.g. AAPL, BRK.B)."
    : PERP_EXCHANGE_IDS.has(exchangeId.toLowerCase())
      ? "Expected format: BASE-PERP or BASE/QUOTE:QUOTE."
      : "Expected format: BASE/QUOTE or BASE/QUOTE:QUOTE.";
  const qtyValid = !qtyErr && Number.isFinite(t.quantity) && t.quantity > 0;
  const limitValid = !showLimit || (!limitErr && t.limitPrice != null && t.limitPrice > 0);
  const stopValid = !showStop || (!stopErr && t.stopPrice != null && t.stopPrice > 0);
  // An Alpaca ticket may not submit until its lot and product check is clear.
  const equityGateOpen = !isAlpacaBrokerName(brokerName) || t.lotGate?.status === "ok";
  const formValid =
    symbolValid && qtyValid && limitValid && stopValid && !submitting && equityGateOpen;
  const showMargin = marginCapable;
  const cryptoOnLiveVenue =
    !isPaperPortfolioBroker(brokerName) && symbolValid && isCryptoSymbolShape(t.symbol);

  return (
    <div className="order-ticket">
      <div className="order-ticket__head">
        <strong>New order — {brokerName}</strong>
        <button type="button" onClick={close} className="btn btn--ghost order-ticket__close" aria-label="Close">×</button>
      </div>

      <div className="order-ticket__grid">
        <label className="order-ticket__field">
          <span>Symbol</span>
          <input
            value={t.symbol}
            onChange={(e) => {
              const v = e.target.value.toUpperCase();
              setField("symbol", v);
              setSymbolErr(v.length > 0 && !isValidSymbolForExchange(v, exchangeId));
            }}
            placeholder={symbolPlaceholder}
            maxLength={24}
            autoComplete="off"
            spellCheck={false}
            data-testid="order-ticket-symbol-input"
            aria-invalid={symbolErr || undefined}
          />
          {symbolErr && (
            <div
              data-testid="order-ticket-symbol-err"
              className="order-ticket__error"
            >
              {symbolHint}
            </div>
          )}
        </label>
        <label className="order-ticket__field">
          <span>Side</span>
          <select value={t.side} onChange={(e) => setField("side", e.target.value as OrderSide)}>
            <option value="buy">Buy</option>
            <option value="sell">Sell</option>
          </select>
        </label>
        <label className="order-ticket__field">
          <span>Type</span>
          <select value={t.orderType}
                  onChange={(e) => setField("orderType", e.target.value as OrderType)}>
            {ORDER_TYPES.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        </label>
        <label className="order-ticket__field">
          <span>Quantity</span>
          <input
            type="number"
            step="any"
            min="0"
            inputMode="decimal"
            value={qtyRaw}
            onChange={(e) => {
              const raw = e.target.value;
              setQtyRaw(raw);
              const { value, error } = parseNumericInput(raw);
              setQtyErr(error || (value !== null && value <= 0));
              // UA-HIGH-21: never persist a non-positive quantity to the store.
              // qtyValid is the submit-gate; the store should reflect the last
              // *valid* quantity so a momentary "0" while editing doesn't get
              // accidentally serialized to a queued order.
              if (value !== null && value > 0) {
                setField("quantity", value);
              }
            }}
            data-testid="order-ticket-quantity-input"
            aria-invalid={qtyErr || undefined}
          />
          {qtyErr && (
            <div
              data-testid="order-ticket-quantity-err"
              className="order-ticket__error"
            >
              Enter a valid positive number.
            </div>
          )}
        </label>
        {showLimit && (
          <label className="order-ticket__field">
            <span>Limit price</span>
            <input
              type="number"
              step="any"
              min="0"
              inputMode="decimal"
              value={limitRaw}
              onChange={(e) => {
                const raw = e.target.value;
                setLimitRaw(raw);
                const { value, error } = parseNumericInput(raw);
                setLimitErr(error || (value !== null && value <= 0));
                setField("limitPrice", value);
              }}
              data-testid="order-ticket-limit-input"
              aria-invalid={limitErr || undefined}
            />
            {limitErr && (
              <div
                data-testid="order-ticket-limit-err"
                className="order-ticket__error"
              >
                Limit price must be positive.
              </div>
            )}
          </label>
        )}
        {showLimit && symbolValid && (
          <BookFill symbol={t.symbol} onPick={(price) => {
            setLimitRaw(String(price));
            setLimitErr(false);
            setField("limitPrice", price);
          }} />
        )}
        {showStop && (
          <label className="order-ticket__field">
            <span>Stop price</span>
            <input
              type="number"
              step="any"
              min="0"
              inputMode="decimal"
              value={stopRaw}
              onChange={(e) => {
                const raw = e.target.value;
                setStopRaw(raw);
                const { value, error } = parseNumericInput(raw);
                setStopErr(error || (value !== null && value <= 0));
                setField("stopPrice", value);
              }}
              data-testid="order-ticket-stop-input"
              aria-invalid={stopErr || undefined}
            />
            {stopErr && (
              <div
                data-testid="order-ticket-stop-err"
                className="order-ticket__error"
              >
                Stop price must be positive.
              </div>
            )}
          </label>
        )}
        <label className="order-ticket__field">
          <span>TIF</span>
          <select value={t.tif} onChange={(e) => setField("tif", e.target.value as TimeInForce)}>
            {TIFS.map((v) => <option key={v} value={v}>{v.toUpperCase()}</option>)}
          </select>
        </label>
        {showMargin && (
          <>
            <label className="order-ticket__field">
              <span>Leverage</span>
              <select
                value={t.leverage ?? 1}
                onChange={(e) => setField("leverage", Number(e.target.value))}
                data-testid="order-ticket-leverage"
              >
                {LEVERAGE_STEPS.map((x) => <option key={x} value={x}>{x}x</option>)}
              </select>
            </label>
            <label className="order-ticket__field">
              <span>Margin mode</span>
              <select
                value={t.marginMode ?? "cross"}
                onChange={(e) => setField("marginMode", e.target.value as MarginMode)}
                data-testid="order-ticket-margin-mode"
              >
                <option value="cross">Cross</option>
                <option value="isolated">Isolated</option>
              </select>
            </label>
            <label className="order-ticket__field">
              <span>Reduce only</span>
              <input
                type="checkbox"
                checked={t.reduceOnly === true}
                onChange={(e) => setField("reduceOnly", e.target.checked)}
                data-testid="order-ticket-reduce-only"
              />
            </label>
          </>
        )}
        <label className="order-ticket__field order-ticket__field--wide">
          <span>Notes</span>
          <input value={t.notes} onChange={(e) => setField("notes", e.target.value)} maxLength={64} />
        </label>
      </div>

      {cryptoOnLiveVenue && (
        <div className="order-ticket__hint" data-testid="order-ticket-margin-note">
          Leverage, margin mode and reduce-only are PAPER-only. This live order is sent without them.
        </div>
      )}

      {!isAlpacaBrokerName(brokerName) && venueTypes.status === "ready" &&
        (venueTypes.selector || venueTypes.types.length > 1) && (
        <label className="order-ticket__field">
          <span>Product</span>
          <select
            value={t.productType ?? "delivery"}
            onChange={(e) => setField("productType", e.target.value as VenueProductType)}
            data-testid="venue-product-type"
            title={venueTypes.source ?? undefined}
          >
            {productOptions.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={!option.placed}
                title={option.reason ?? undefined}
              >
                {option.placed ? option.value : `${option.value} (not placed here)`}
              </option>
            ))}
          </select>
          {(venueTypes.assetClasses ?? []).length > 0 && (
            <small className="order-ticket__hint" data-testid="venue-product-asset-classes">
              Asset classes: {venueTypes.assetClasses.join(", ")}
            </small>
          )}
        </label>
      )}

      {isAlpacaBrokerName(brokerName) && (
        <EquityOrderPreview
          brokerName={brokerName}
          symbol={t.symbol}
          side={t.side}
          orderType={t.orderType}
          quantity={t.quantity}
          limitPrice={t.limitPrice}
          productType={t.productType ?? "delivery"}
          onProductTypeChange={(value) => setField("productType", value)}
          onGateChange={(gate) => setField("lotGate", gate)}
        />
      )}

      <button
        type="button"
        className="btn btn--accent order-ticket__continue"
        onClick={() => request(accountLabel || t.accountLabel)}
        disabled={!formValid}
        data-testid="order-ticket-continue-btn"
      >
        Continue…
      </button>

      {lastResult && lastResult.kind === "submit" && (
        <div
          data-testid="order-ticket-last-result"
          className={`order-ticket__result${lastResult.ok ? " order-ticket__result--ok" : " order-ticket__result--err"}`}
        >
          {lastResult.ok
            ? `Order submitted (id ${lastResult.orderId ?? "?"})${productStoreNote(lastResult.productTypeStore)}${lastResult.lotSizeNote ? ` ${lastResult.lotSizeNote}.` : ""}`
            : `Error: ${lastResult.error ?? "unknown"}`}
        </div>
      )}

      {pending &&
        pending.brokerName === brokerName &&
        pending.kind === "submit" &&
        pending.origin !== "chart" && (
        <ConfirmModal accountLabel={accountLabel || t.accountLabel} />
      )}
    </div>
  );
}

/**
 * Limit-from-book: fills the limit price from the live best bid / best ask.
 * A snapshot from the offline template (source `showme_quote_template`) is
 * synthetic, so its bid/ask are never offered as a book price.
 */
export function BookFill({ symbol, onPick }: { symbol: string; onPick: (price: number) => void }) {
  const view = useQuote(symbol);
  const snap = view.snapshot;
  const live = snap != null && snap.source !== "showme_quote_template";
  const bid = live && snap ? snap.bid : null;
  const ask = live && snap ? snap.ask : null;
  return (
    <div className="order-ticket__field order-ticket__book" role="group" aria-label="Limit from order book">
      <span>From book</span>
      <div>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={bid == null}
          onClick={() => { if (bid != null) onPick(bid); }}
          data-testid="order-ticket-book-bid"
        >
          Best bid {formatPrice(bid)}
        </button>{" "}
        <button
          type="button"
          className="btn btn--ghost"
          disabled={ask == null}
          onClick={() => { if (ask != null) onPick(ask); }}
          data-testid="order-ticket-book-ask"
        >
          Best ask {formatPrice(ask)}
        </button>
      </div>
      <div className="order-ticket__hint">
        {live && snap ? `Source ${snap.source}` : "No live bid or ask for this symbol."}
      </div>
    </div>
  );
}

/**
 * Typed-label confirmation for a staged order. `paper` names the PAPER portfolio as
 * the target (simulated, no broker) instead of the real account; `details` is a
 * human summary (contract, lots, premium) shown above the raw payload.
 */
function ConfirmModal({
  accountLabel,
  paper = false,
  details,
}: {
  accountLabel: string;
  paper?: boolean;
  details?: ReactNode;
}) {
  const pending = useTradingStore((s) => s.pendingConfirm);
  const submitting = useTradingStore((s) => s.submitting);
  const confirm = useTradingStore((s) => s.confirm);
  const dismiss = useTradingStore((s) => s.dismissConfirm);
  const [typed, setTyped] = useState("");

  // Round 24 HIGH — modal a11y. Esc cancels (unless submitting, in which
  // case the in-flight POST has to complete first), backdrop click also
  // cancels via the outer div's onClick (target===currentTarget check).
  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        e.preventDefault();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, submitting, dismiss]);

  if (!pending) return null;

  const verb = pending.kind === "close" ? "close a position" :
               pending.kind === "cancel" ? "cancel an order" : "place an order";
  // Source-of-truth for the expected label is the pendingConfirm itself —
  // the prop is just a hint that may lag behind on rapid state changes.
  const expected = pending.accountLabel || accountLabel;
  const okLabel = expected.length > 0 && typed === expected;

  return (
    <div role="dialog" aria-modal="true"
         data-testid="confirm-modal-backdrop"
         className="order-confirm-backdrop"
         onClick={(e) => {
           // Round 24 HIGH — backdrop click dismisses; ignore bubbled
           // clicks from inside the modal body. Short-circuit when
           // submitting because the in-flight POST can't be aborted from
           // here and closing the modal mid-flight is a UX surprise.
           if (e.target === e.currentTarget && !submitting) dismiss();
         }}>
      <div
        onClick={(e) => e.stopPropagation()}
        data-testid="confirm-modal-body"
        className="order-confirm"
      >
        <h3>Confirmation required — {verb}</h3>
        <div className="order-confirm__copy">
          {expected ? (
            <>
              {paper
                ? <>This will {verb} in the PAPER portfolio (simulated fills, no broker).</>
                : <>This will {verb} on the real account.</>}
              {paper
                ? <> Type the portfolio name to continue: <code>{expected}</code></>
                : <> Type the connection's <strong>account_label</strong> to continue: <code>{expected}</code></>}
            </>
          ) : (
            <span className="order-ticket__error">
              No active account selected (account_label empty). The order will be rejected.
            </span>
          )}
        </div>
        <input value={typed} onChange={(e) => setTyped(e.target.value)}
               placeholder={expected}
               disabled={!expected || submitting}
               autoFocus
               data-testid="confirm-modal-typed-input"
               className="order-confirm__input" />
        {details && <div className="order-confirm__details" data-testid="confirm-modal-details">{details}</div>}
        <pre className="order-confirm__payload">
{JSON.stringify(pending.payload, null, 2)}
        </pre>
        <div className="order-confirm__actions">
          <button type="button" className="btn btn--ghost" onClick={dismiss} disabled={submitting}
                  data-testid="confirm-modal-cancel-btn">Cancel</button>
          <button type="button" className="btn btn--accent order-confirm__danger" onClick={() => {
                    // Round 24 CRITICAL (REAL MONEY) — local short-circuit
                    // is the cheapest layer: hardware double-clicks fire
                    // onClick twice within ~50ms; the second event races
                    // React's `disabled` re-render. Combined with the
                    // store-level `if (get().submitting) return` in
                    // trading-store.confirm() this is now three-deep:
                    //   (1) inline `if (submitting) return` here,
                    //   (2) `disabled={submitting}` on the button,
                    //   (3) store-level guard in confirm() itself,
                    //   (4) backend dedupe via `Idempotency-Key` header.
                    if (submitting || !okLabel) return;
                    confirm(typed);
                  }}
                  disabled={!okLabel || submitting}
                  data-testid="confirm-modal-confirm-btn">
            {submitting ? "…" : "Submit"}
          </button>
        </div>
      </div>
    </div>
  );
}

export { ConfirmModal };
export default OrderTicket;
