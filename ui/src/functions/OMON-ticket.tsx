/**
 * OMON paper option ticket: one chain row becomes a PAPER order, never a live one.
 *
 * Opened by the Trade action on a chain row (inline below the chain, not a popup).
 * It places orders only into a PAPER portfolio (`paper:<id>`), and only when a
 * portfolio exists: with none, it states "No broker linked, paper only" and offers
 * no submit. Sizing is in lots (one lot = OPTION_LOT_SIZE units of the contract).
 * Before anything is sent, the ConfirmModal from OrderTicket shows the contract
 * symbol, the lot size and the premium, and the typed portfolio name must match.
 *
 * Premium and max loss are computed here from the chain quote the user sees:
 * a bought option's max loss is the premium paid. Every sold option is priced as a
 * naked short (its loss is not bounded, broker margin is not estimated): the ticket
 * does not read holdings, so it cannot tell a covered sell from a naked one.
 */
import { useMemo, useState, type CSSProperties } from "react";
import { useFunction } from "@/lib/useFunction";
import { useTradingStore, type OrderSide, type OrderType } from "@/lib/trading-store";
import { ConfirmModal } from "./OrderTicket";
import { SegmentedControl } from "./function-controls";

/** Units per lot of a listed equity option (the standard US contract). The provider does not report the multiplier. */
export const OPTION_LOT_SIZE = 100;
export const OPTION_LOT_NOTE =
  "1 lot = 100 units (standard US equity option contract; the provider does not report the multiplier)";
const MAX_LOTS = 1000;

export type OptionType = "CALL" | "PUT";

export interface OmonTicketContract {
  underlier: string;
  expiry: string | null;
  strike: number;
  optionType: OptionType;
  bid: number | null;
  ask: number | null;
  spot: number | null;
}

export interface PaperPortfolioChoice {
  portfolio_id: string;
  name: string;
}

interface PaperOverviewLite {
  portfolios?: PaperPortfolioChoice[];
}

/**
 * Contract symbol in the listed-option convention: underlier, YYMMDD expiry, C or P,
 * and the strike times 1000 as eight digits. Null when the expiry or strike is unusable.
 */
export function buildOptionSymbol(
  underlier: string,
  expiry: string | null,
  optionType: OptionType,
  strike: number,
): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry ?? "");
  const root = underlier
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.-]/g, "");
  if (!match || root.length === 0 || !Number.isFinite(strike) || strike <= 0) return null;
  const yymmdd = `${match[1].slice(2)}${match[2]}${match[3]}`;
  const cp = optionType === "CALL" ? "C" : "P";
  const strikePart = String(Math.round(strike * 1000)).padStart(8, "0");
  return `${root}${yymmdd}${cp}${strikePart}`;
}

/** Chain mid when both sides are quoted; null otherwise (never a guessed price). */
export function midPremium(bid: number | null, ask: number | null): number | null {
  if (bid == null || ask == null || !Number.isFinite(bid) || !Number.isFinite(ask))
    return null;
  if (ask <= 0 || bid < 0) return null;
  return (bid + ask) / 2;
}

/** `value` is null when there is no premium to price the loss; it is never a guessed zero. */
export type MaxLoss =
  { bounded: true; value: number | null; text: string } | { bounded: false; text: string };

export interface OptionEstimate {
  quantity: number;
  premiumPerUnit: number | null;
  premiumTotal: number | null;
  maxLoss: MaxLoss;
}

/**
 * Every sell is priced as a naked short: this ticket does not read the portfolio's
 * holdings, so a sell that closes a long position of the same contract is not
 * recognised as covered. The wording says so instead of claiming coverage.
 */
const NAKED_SHORT_TEXT =
  "Short option, treated as naked: the loss is not bounded, because the option can rise without limit. This ticket does not check holdings, so a sell that closes a long position is not recognised, and broker margin is not estimated here.";

/** Quantity, premium and max loss for a lots-sized order at a premium per unit. */
export function estimateOption(
  side: OrderSide,
  lots: number,
  premium: number | null,
  lotSize: number = OPTION_LOT_SIZE,
): OptionEstimate {
  const quantity = lots * lotSize;
  const premiumTotal = premium == null ? null : premium * quantity;
  if (side === "buy") {
    return {
      quantity,
      premiumPerUnit: premium,
      premiumTotal,
      maxLoss: {
        bounded: true,
        value: premiumTotal,
        text:
          premiumTotal == null
            ? "Max loss is the premium paid; no price yet for this strike."
            : "Max loss is the premium paid.",
      },
    };
  }
  return {
    quantity,
    premiumPerUnit: premium,
    premiumTotal,
    maxLoss: { bounded: false, text: NAKED_SHORT_TEXT },
  };
}

const money = (value: number | null): string =>
  value == null || !Number.isFinite(value)
    ? "—"
    : value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const premiumText = (value: number | null): string =>
  value == null || !Number.isFinite(value) ? "—" : value.toFixed(2);

export interface OmonOrderTicketProps {
  contract: OmonTicketContract;
  onClose: () => void;
}

export function OmonOrderTicket({ contract, onClose }: OmonOrderTicketProps) {
  const symbol = buildOptionSymbol(
    contract.underlier,
    contract.expiry,
    contract.optionType,
    contract.strike,
  );
  const mid = midPremium(contract.bid, contract.ask);
  const portfolios = useFunction<PaperOverviewLite>({
    code: "PAPR",
    params: { action: "overview" },
  });
  const choices = portfolios.data?.data?.portfolios ?? [];
  const lastResult = useTradingStore((s) => s.lastResult);

  const [side, setSide] = useState<OrderSide>("buy");
  const [orderType, setOrderType] = useState<OrderType>("market");
  const [lots, setLots] = useState<number>(1);
  const [limitText, setLimitText] = useState<string>("");
  const [product, setProduct] = useState<"MIS" | "NRML">("MIS");
  const [pickedId, setPickedId] = useState<string | null>(null);

  const selected = choices.find((p) => p.portfolio_id === pickedId) ?? choices[0] ?? null;
  const limit = limitText.trim() === "" ? null : Number(limitText);
  const premium =
    orderType === "limit" ? (limit != null && Number.isFinite(limit) ? limit : null) : mid;
  const estimate = useMemo(
    () => estimateOption(side, lots, premium),
    [side, lots, premium],
  );

  const lotsValid = Number.isInteger(lots) && lots >= 1 && lots <= MAX_LOTS;
  const limitValid =
    orderType !== "limit" || (limit != null && Number.isFinite(limit) && limit > 0);
  const marketPriced = orderType !== "market" || mid != null;
  const canReview =
    symbol != null && selected != null && lotsValid && limitValid && marketPriced;

  const gate =
    (portfolios.state === "idle" || portfolios.state === "loading") && choices.length === 0
      ? "Reading PAPER portfolios…"
      : portfolios.state === "error" && choices.length === 0
        ? "Could not read PAPER portfolios, so no paper order can be staged. Live submission is not offered from the chain."
        : choices.length === 0
          ? "No broker linked, paper only. Create a PAPER portfolio in PAPR to place this order; live submission is not offered from the chain."
          : null;

  // The shared pendingConfirm belongs to whichever ticket staged it. This ticket shows its
  // modal only for its own paper submit (same portfolio, same contract, lot-sized), so a
  // close or cancel from another pane never appears with this contract's summary.
  const pending = useTradingStore((s) => s.pendingConfirm);
  const ownPending =
    pending &&
    pending.kind === "submit" &&
    selected != null &&
    pending.brokerName === `paper:${selected.portfolio_id}` &&
    pending.payload.symbol === symbol &&
    pending.payload.lot_size === OPTION_LOT_SIZE
      ? pending
      : null;

  const review = () => {
    if (!canReview || !selected || !symbol) return;
    const store = useTradingStore.getState();
    store.openTicket("paper", `paper:${selected.portfolio_id}`, selected.name);
    store.setTicketField("symbol", symbol);
    store.setTicketField("side", side);
    store.setTicketField("orderType", orderType);
    store.setTicketField("quantity", estimate.quantity);
    store.setTicketField("limitPrice", orderType === "limit" ? limit : null);
    store.setTicketField("tif", "day");
    store.setTicketField("product", product);
    store.setTicketField("lotSize", OPTION_LOT_SIZE);
    store.setTicketField(
      "referencePrice",
      orderType === "market" && mid != null ? mid : undefined,
    );
    store.requestSubmit(selected.name, "ticket");
  };

  const placed = lastResult?.ok && lastResult.kind === "submit" ? lastResult : null;
  const failed =
    lastResult && !lastResult.ok && lastResult.kind === "submit" ? lastResult : null;

  return (
    <section aria-label="Paper option ticket" data-testid="omon-ticket" style={wrapStyle}>
      <div style={headStyle}>
        <span style={titleStyle}>
          Paper option ticket · {contract.underlier} {contract.expiry ?? "expiry —"}{" "}
          {contract.strike} {contract.optionType === "CALL" ? "call" : "put"}
        </span>
        <span style={pillStyle} data-testid="omon-ticket-mode">
          PAPER ONLY
        </span>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={onClose}
          aria-label="Close paper option ticket"
        >
          Close
        </button>
      </div>

      {gate ? (
        <p role="status" data-testid="omon-ticket-gate" style={noteStyle}>
          {gate}
        </p>
      ) : (
        <>
          {choices.length > 1 && (
            <label style={fieldStyle}>
              <span style={labelStyle}>PAPER portfolio</span>
              <select
                value={selected?.portfolio_id ?? ""}
                onChange={(e) => setPickedId(e.target.value)}
                aria-label="PAPER portfolio"
                data-testid="omon-ticket-portfolio"
              >
                {choices.map((p) => (
                  <option key={p.portfolio_id} value={p.portfolio_id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div style={rowStyle}>
            <SegmentedControl<OrderSide>
              label="SIDE"
              title="Order side"
              value={side}
              options={[
                { value: "buy", label: "Buy" },
                { value: "sell", label: "Sell" },
              ]}
              onChange={setSide}
            />
            <SegmentedControl<OrderType>
              label="TYPE"
              title="Order type"
              value={orderType}
              options={[
                { value: "market", label: "Market" },
                { value: "limit", label: "Limit" },
              ]}
              onChange={setOrderType}
            />
            <SegmentedControl<"MIS" | "NRML">
              label="PRODUCT"
              title="Product"
              value={product}
              options={[
                { value: "MIS", label: "MIS" },
                { value: "NRML", label: "NRML" },
              ]}
              onChange={setProduct}
            />
          </div>
          <div style={rowStyle}>
            <label style={fieldStyle}>
              <span style={labelStyle}>Lots</span>
              <input
                type="number"
                min={1}
                max={MAX_LOTS}
                step={1}
                value={lots}
                onChange={(e) => setLots(Number(e.target.value))}
                aria-label="Lots"
                aria-invalid={!lotsValid}
                style={inputStyle}
              />
            </label>
            {orderType === "limit" && (
              <label style={fieldStyle}>
                <span style={labelStyle}>Limit premium</span>
                <input
                  type="number"
                  min={0}
                  step="0.05"
                  value={limitText}
                  placeholder={mid != null ? premiumText(mid) : "price"}
                  onChange={(e) => setLimitText(e.target.value)}
                  aria-label="Limit premium"
                  aria-invalid={!limitValid}
                  style={inputStyle}
                />
              </label>
            )}
            <span style={noteStyle}>{OPTION_LOT_NOTE}</span>
          </div>

          <dl style={estimateStyle} data-testid="omon-ticket-estimate">
            <div>
              <dt>Contract</dt>
              <dd data-testid="omon-ticket-symbol">{symbol ?? "—"}</dd>
            </div>
            <div>
              <dt>Quantity</dt>
              <dd>
                {estimate.quantity} units ({lots} lot{lots === 1 ? "" : "s"})
              </dd>
            </div>
            <div>
              <dt>Premium per unit</dt>
              <dd>
                {premiumText(estimate.premiumPerUnit)}
                {orderType === "market" && mid != null ? " (chain mid)" : ""}
              </dd>
            </div>
            <div>
              <dt>Premium estimate</dt>
              <dd>{money(estimate.premiumTotal)}</dd>
            </div>
            <div>
              <dt>Max loss</dt>
              <dd data-testid="omon-ticket-maxloss">
                {estimate.maxLoss.bounded && estimate.maxLoss.value != null
                  ? `${money(estimate.maxLoss.value)}. `
                  : ""}
                {estimate.maxLoss.text}
              </dd>
            </div>
          </dl>
          {orderType === "market" && mid == null && (
            <p role="status" style={noteStyle}>
              No bid and ask for this strike, so a market order has no premium to fill at.
              Use a limit price.
            </p>
          )}
          <p style={noteStyle}>
            Paper fills use the premium shown plus the portfolio slippage and fee. Live
            submission is not offered from the chain.
          </p>

          <div style={rowStyle}>
            <button
              type="button"
              className="btn btn--accent"
              disabled={!canReview}
              onClick={review}
              data-testid="omon-ticket-review"
            >
              Review paper order
            </button>
          </div>
        </>
      )}

      {placed && (
        <p role="status" style={noteStyle} data-testid="omon-ticket-placed">
          PAPER order accepted{placed.orderId ? ` · ${placed.orderId}` : ""}.
        </p>
      )}
      {failed && (
        <p role="alert" style={errorStyle} data-testid="omon-ticket-error">
          {failed.error ?? "The paper order was not placed."}
        </p>
      )}

      {selected && ownPending && (
        <ConfirmModal
          accountLabel={selected.name}
          paper
          details={<OrderSummary payload={ownPending.payload} />}
        />
      )}
    </section>
  );
}

/**
 * Human summary of the staged order, read from the exact payload the modal confirms
 * (not from the ticket's current fields), so what is shown is what will be sent.
 */
function OrderSummary({ payload }: { payload: Record<string, unknown> }) {
  const contract = typeof payload.symbol === "string" ? payload.symbol : "—";
  const side: OrderSide = payload.side === "sell" ? "sell" : "buy";
  const quantity = Number(payload.quantity);
  const lotSize = Number(payload.lot_size ?? OPTION_LOT_SIZE);
  const lots = lotSize > 0 ? quantity / lotSize : Number.NaN;
  const premium =
    typeof payload.limit_price === "number" && Number.isFinite(payload.limit_price)
      ? payload.limit_price
      : null;
  const estimate = estimateOption(side, lots, premium, lotSize);
  const lotText = Number.isFinite(lots) ? `${lots} lot${lots === 1 ? "" : "s"}` : "— lots";
  return (
    <ul style={detailsListStyle} data-testid="omon-ticket-confirm-details">
      <li>Contract: {contract}</li>
      <li>
        Lot size: {lotSize} units per lot · {lotText} = {Number.isFinite(quantity) ? quantity : "—"}{" "}
        units
      </li>
      <li>
        Premium: {premiumText(estimate.premiumPerUnit)} per unit · estimate{" "}
        {money(estimate.premiumTotal)}
      </li>
      <li>
        Max loss:{" "}
        {estimate.maxLoss.bounded
          ? money(estimate.maxLoss.value)
          : "not bounded (short option, naked unless it closes a long)"}
      </li>
    </ul>
  );
}

const wrapStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 10,
  padding: 12,
  marginTop: 10,
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  background: "var(--surface-1)",
};
const headStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
};
const titleStyle: CSSProperties = {
  fontWeight: 600,
  color: "var(--text-primary)",
  flex: 1,
};
const pillStyle: CSSProperties = {
  fontSize: 11,
  padding: "2px 8px",
  borderRadius: 999,
  border: "1px solid var(--warn)",
  color: "var(--warn)",
};
const rowStyle: CSSProperties = {
  display: "flex",
  gap: 12,
  alignItems: "flex-end",
  flexWrap: "wrap",
};
const fieldStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 4 };
const labelStyle: CSSProperties = { fontSize: 11, color: "var(--text-mute)" };
const inputStyle: CSSProperties = {
  width: 120,
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};
const noteStyle: CSSProperties = { margin: 0, fontSize: 12, color: "var(--text-mute)" };
const errorStyle: CSSProperties = { margin: 0, fontSize: 12, color: "var(--negative)" };
const estimateStyle: CSSProperties = {
  margin: 0,
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 8,
  fontVariantNumeric: "tabular-nums",
};
const detailsListStyle: CSSProperties = {
  margin: "0 0 8px",
  paddingLeft: 18,
  fontSize: 12,
};
