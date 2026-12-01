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
 * Premium and max loss start from the chain quote the user sees: a bought option's
 * max loss is the premium paid. A sell is read against the PAPER book's own holdings by
 * the PAPR `option_risk` action: a sell that closes a long opens nothing, a call sold
 * against shares is covered, and only the rest is a naked short. The naked part gets an
 * approximate Reg T margin estimate, and a sold put's loss is bounded by its strike. While
 * holdings load, or if they cannot be read, a sell is shown as a naked short, the safe reading.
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
 * The reading used when the holdings check has not loaded: a sell is shown as a naked
 * short, the safe reading. The PAPR holdings check replaces it when it is available.
 */
const NAKED_SHORT_TEXT =
  "Short option, treated as naked until holdings are read: the loss is not bounded, because the option can rise without limit; broker margin is not estimated here.";
const NAKED_PUT_SHORT_TEXT =
  "Short put, treated as naked until holdings are read: the loss is bounded by the strike, at (strike minus premium) per unit; broker margin is not estimated here.";

/** Quantity, premium and max loss for a lots-sized order at a premium per unit. */
export function estimateOption(
  side: OrderSide,
  lots: number,
  premium: number | null,
  lotSize: number = OPTION_LOT_SIZE,
  optionType: OptionType = "CALL",
  strike: number | null = null,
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
  if (optionType === "PUT" && strike != null && strike > 0 && premium != null && strike - premium >= 0) {
    return {
      quantity,
      premiumPerUnit: premium,
      premiumTotal,
      maxLoss: {
        bounded: true,
        value: (strike - premium) * quantity,
        text: NAKED_PUT_SHORT_TEXT,
      },
    };
  }
  return {
    quantity,
    premiumPerUnit: premium,
    premiumTotal,
    maxLoss: optionType === "PUT" && strike != null && strike > 0 && premium == null
      ? { bounded: true, value: null, text: NAKED_PUT_SHORT_TEXT }
      : { bounded: false, text: NAKED_SHORT_TEXT },
  };
}

/** Holdings-aware risk of one order, as the PAPR `option_risk` action returns it. */
export interface OptionRisk {
  side: OrderSide;
  option_type: OptionType;
  quantity: number;
  /** The premium per unit the answer priced (PAPR echoes it); a different limit price means a stale answer. */
  premium?: number | null;
  held_units: number;
  closing_units: number;
  opening_units: number;
  covered_units: number;
  naked_units: number;
  max_loss: { bounded: boolean; value: number | null; text: string };
  margin: { method: string | null; per_unit: number | null; total: number | null; text: string };
  missing: string[];
  /** Shares already promised to other short calls on the underlier (PAPR; absent on older payloads). */
  shares_committed_units?: number;
}

interface PaperRiskPayload {
  action?: string;
  risk?: OptionRisk;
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
    () =>
      estimateOption(
        side,
        lots,
        premium,
        OPTION_LOT_SIZE,
        contract.optionType,
        contract.strike,
      ),
    [side, lots, premium, contract.optionType, contract.strike],
  );

  const lotsValid = Number.isInteger(lots) && lots >= 1 && lots <= MAX_LOTS;
  const limitValid =
    orderType !== "limit" || (limit != null && Number.isFinite(limit) && limit > 0);
  const marketPriced = orderType !== "market" || mid != null;
  const canReview =
    symbol != null && selected != null && lotsValid && limitValid && marketPriced;

  // Holdings-aware risk from the PAPER book (no order is placed). Only the answer for the
  // current side and quantity is used, so a stale answer never shows for a new size.
  const risk = useFunction<PaperRiskPayload>({
    code: "PAPR",
    params: {
      action: "option_risk",
      portfolio: selected?.portfolio_id ?? "",
      symbol: symbol ?? "",
      side,
      quantity: estimate.quantity,
      option_type: contract.optionType,
      strike: contract.strike,
      spot: contract.spot ?? undefined,
      premium: premium ?? undefined,
      underlier: contract.underlier,
      lot_size: OPTION_LOT_SIZE,
    },
    enabled: canReview,
  });
  const riskAnswer = risk.data?.data?.risk;
  const riskView: OptionRisk | null =
    canReview &&
    risk.data?.data?.action === "option_risk" &&
    riskAnswer != null &&
    riskAnswer.side === side &&
    riskAnswer.quantity === estimate.quantity &&
    riskAnswer.option_type === contract.optionType &&
    samePremium(riskAnswer.premium, premium)
      ? riskAnswer
      : null;
  // The holdings reading for the dl: a sell is read against holdings once it loads, and is a
  // naked short until then or if holdings cannot be read.
  const holdingsLoading =
    canReview && riskView == null && (risk.state === "idle" || risk.state === "loading");
  const holdingsText = (() => {
    if (!canReview) return "—";
    if (riskView) {
      if (side === "buy") {
        return riskView.closing_units > 0
          ? `Buys back ${unitsText(riskView.closing_units)} short · nothing opened`
          : "Opens a long position";
      }
      const committed = riskView.shares_committed_units ?? 0;
      return `Closes ${unitsText(riskView.closing_units)} long · covered by shares ${unitsText(
        riskView.covered_units,
      )} · naked ${unitsText(riskView.naked_units)}${
        committed > 0 ? ` · ${unitsText(committed)} shares already cover other short calls` : ""
      }`;
    }
    if (side === "buy") return "—";
    if (holdingsLoading) return "Reading holdings…";
    return "Holdings could not be read; shown as a naked short";
  })();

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
                {riskView && side === "sell" ? (
                  <>
                    {riskView.max_loss.bounded &&
                    riskView.max_loss.value != null &&
                    riskView.max_loss.value > 0
                      ? `${money(riskView.max_loss.value)}. `
                      : ""}
                    {riskView.max_loss.text}
                  </>
                ) : (
                  <>
                    {estimate.maxLoss.bounded && estimate.maxLoss.value != null
                      ? `${money(estimate.maxLoss.value)}. `
                      : ""}
                    {estimate.maxLoss.text}
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt>Holdings</dt>
              <dd data-testid="omon-ticket-holdings">{holdingsText}</dd>
            </div>
            <div>
              <dt>Margin estimate</dt>
              <dd data-testid="omon-ticket-margin">
                {riskView && riskView.margin.total != null ? money(riskView.margin.total) : "—"}
              </dd>
            </div>
          </dl>
          {riskView && riskView.naked_units > 0 && (
            <p style={noteStyle} data-testid="omon-ticket-margin-note">
              {riskView.margin.text}
            </p>
          )}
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
          details={
            <OrderSummary
              payload={ownPending.payload}
              risk={riskView}
              optionType={contract.optionType}
              strike={contract.strike}
            />
          }
        />
      )}
    </section>
  );
}

/**
 * Human summary of the staged order, read from the exact payload the modal confirms
 * (not from the ticket's current fields), so what is shown is what will be sent.
 */
function OrderSummary({
  payload,
  risk,
  optionType,
  strike,
}: {
  payload: Record<string, unknown>;
  risk?: OptionRisk | null;
  optionType: OptionType;
  strike: number;
}) {
  const contract = typeof payload.symbol === "string" ? payload.symbol : "—";
  const side: OrderSide = payload.side === "sell" ? "sell" : "buy";
  const quantity = Number(payload.quantity);
  const lotSize = Number(payload.lot_size ?? OPTION_LOT_SIZE);
  const lots = lotSize > 0 ? quantity / lotSize : Number.NaN;
  const premium =
    typeof payload.limit_price === "number" && Number.isFinite(payload.limit_price)
      ? payload.limit_price
      : null;
  // Without the holdings answer, the fallback reads the contract's own type and strike (a short put is bounded).
  const estimate = estimateOption(side, lots, premium, lotSize, optionType, strike);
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
      {risk ? (
        <>
          {side === "sell" && (
            <li>
              Holdings: closes {unitsText(risk.closing_units)} · covered by shares{" "}
              {unitsText(risk.covered_units)} · naked {unitsText(risk.naked_units)}
            </li>
          )}
          <li data-testid="omon-ticket-confirm-maxloss">
            Max loss:{" "}
            {risk.max_loss.bounded
              ? risk.max_loss.value != null
                ? money(risk.max_loss.value)
                : "—"
              : "not bounded"}
            . {risk.max_loss.text}
          </li>
          <li data-testid="omon-ticket-confirm-margin">
            Margin estimate: {risk.margin.total != null ? money(risk.margin.total) : "—"}.{" "}
            {risk.margin.text}
          </li>
        </>
      ) : (
        <li>
          Max loss:{" "}
          {estimate.maxLoss.bounded
            ? money(estimate.maxLoss.value)
            : "not bounded (short option, naked unless it closes a long)"}
        </li>
      )}
    </ul>
  );
}

/**
 * True when a holdings answer priced the same premium as the ticket now shows. An answer
 * that does not echo a premium, or priced another one, is stale: its margin and loss
 * would belong to a different limit price.
 */
function samePremium(answered: number | null | undefined, current: number | null): boolean {
  if (current == null) return answered == null;
  return typeof answered === "number" && Math.abs(answered - current) < 1e-9;
}

/** Units as a whole number with grouping, for the holdings line. */
function unitsText(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 0 }) : "—";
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
