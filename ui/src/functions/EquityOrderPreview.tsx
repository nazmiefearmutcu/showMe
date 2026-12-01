/**
 * Equity order preview panel: product type, lot-size check and margin preview.
 *
 * Shown inside OrderTicket for Alpaca accounts only. It never submits: the
 * order still goes through the ticket's own confirmation. The product type is
 * chosen here and sent with the order; the server refuses one the account does
 * not offer. The lot and product result is reported upward as a gate, so the
 * ticket refuses to submit while the lot check is not clear.
 */
import { useEffect, useState } from "react";
import type { LotGate } from "@/lib/trading-store";
import {
  PRODUCT_TYPES,
  canRequestPreview,
  fetchEquityOrderPreview,
  formatPreviewNumber,
  type EquityPreviewResponse,
  type ProductType,
} from "@/lib/equity-order-preview";

interface Props {
  brokerName: string;
  symbol: string;
  side: "buy" | "sell";
  orderType: string;
  quantity: number;
  limitPrice: number | null;
  /** Controlled product type; the component keeps its own choice when omitted. */
  productType?: ProductType;
  onProductTypeChange?: (value: ProductType) => void;
  /** Reports the lot and product gate whenever it changes. */
  onGateChange?: (gate: LotGate) => void;
}

type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: EquityPreviewResponse; asOf: string };

const DEBOUNCE_MS = 350;

/**
 * The submit gate for the current preview state. Only a ready, supported
 * preview with no lot error and an offered product type clears it; anything
 * else keeps the ticket from submitting.
 */
export function lotGateFor(state: PreviewState, productType: ProductType): LotGate {
  if (state.status === "idle") {
    return { status: "pending", reason: "enter a symbol and quantity to check the lot size" };
  }
  if (state.status === "loading") {
    return { status: "pending", reason: "lot size check is still loading" };
  }
  if (state.status === "error") {
    return { status: "blocked", reason: `lot size not verified: ${state.message}` };
  }
  const data = state.data;
  if (!data.supported) {
    return { status: "blocked", reason: data.reason };
  }
  if (!data.product_types.supported.includes(productType)) {
    return { status: "blocked", reason: `product type '${productType}' is not offered by this account` };
  }
  if (data.preview.lot_error) {
    return { status: "blocked", reason: data.preview.lot_error };
  }
  return { status: "ok" };
}

export function EquityOrderPreview({
  brokerName,
  symbol,
  side,
  orderType,
  quantity,
  limitPrice,
  productType: controlledType,
  onProductTypeChange,
  onGateChange,
}: Props) {
  const [localType, setLocalType] = useState<ProductType>("delivery");
  const productType = controlledType ?? localType;
  const setProductType = (value: ProductType) => {
    setLocalType(value);
    onProductTypeChange?.(value);
  };
  const [state, setState] = useState<PreviewState>({ status: "idle" });
  const ready = canRequestPreview(symbol, quantity);
  const limitKey = limitPrice ?? "";
  const gate = lotGateFor(state, productType);
  const gateKey = `${gate.status}|${gate.reason ?? ""}`;

  useEffect(() => {
    onGateChange?.(gate);
    // The gate is re-reported when its status or reason changes, not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gateKey]);

  useEffect(() => {
    if (!ready) {
      setState({ status: "idle" });
      return;
    }
    const controller = new AbortController();
    setState({ status: "loading" });
    const timer = window.setTimeout(() => {
      fetchEquityOrderPreview(
        {
          broker: brokerName,
          symbol: symbol.trim().toUpperCase(),
          side,
          quantity,
          order_type: orderType,
          limit_price: limitPrice,
          product_type: productType,
        },
        controller.signal,
      )
        .then((data) => {
          if (!controller.signal.aborted) {
            setState({ status: "ready", data, asOf: new Date().toLocaleTimeString() });
          }
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setState({
            status: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        });
    }, DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // limitKey mirrors limitPrice so the effect re-runs on every limit change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brokerName, symbol, side, orderType, quantity, limitKey, productType, ready]);

  if (!ready) return null;

  if (state.status === "error") {
    return (
      <div className="order-ticket__hint" data-testid="equity-preview-error" role="status">
        Order preview unavailable: {state.message}
      </div>
    );
  }
  if (state.status !== "ready") {
    return (
      <div
        className="order-ticket__hint"
        data-testid="equity-preview-loading"
        role="status"
      >
        Loading preview from the broker account…
      </div>
    );
  }

  const data = state.data;
  if (!data.supported) {
    return (
      <div className="order-ticket__hint" data-testid="equity-preview-unsupported">
        {data.reason}
      </div>
    );
  }

  const offered = new Set<string>(data.product_types.supported);
  const p = data.preview;
  // Required and buying-power-after are computed for the selected product type,
  // which the order itself does not carry, so the labels name that product.
  const rows: Array<{ key: string; label: string; value: string }> = [
    {
      key: "price",
      label: "Price",
      value: p.price === null ? "—" : formatPreviewNumber(p.price, 4),
    },
    { key: "notional", label: "Notional", value: formatPreviewNumber(p.notional) },
    {
      key: "required",
      label: `Required cash / margin (${productType})`,
      value: formatPreviewNumber(p.required_cash),
    },
    { key: "buying", label: "Buying power", value: formatPreviewNumber(p.buying_power) },
    {
      key: "balance",
      label: `Buying power after order (${productType})`,
      value: formatPreviewNumber(p.balance_after),
    },
    {
      key: "model",
      label: "Reg-T model estimate (not broker)",
      value: formatPreviewNumber(p.model_initial_margin),
    },
  ];

  return (
    <section
      className="order-ticket__preview"
      aria-label="Equity order preview"
      data-testid="equity-preview"
    >
      <div className="order-ticket__grid">
        <label className="order-ticket__field">
          <span>Product</span>
          <select
            value={productType}
            onChange={(e) => setProductType(e.target.value as ProductType)}
            data-testid="equity-preview-product"
          >
            {PRODUCT_TYPES.map((t) => (
              <option key={t} value={t} disabled={!offered.has(t)}>
                {t}
                {offered.has(t) ? "" : " (not on this account)"}
              </option>
            ))}
          </select>
        </label>
        <div className="order-ticket__field">
          <span>Lot size</span>
          <strong
            data-testid="equity-preview-lot"
            style={{ fontVariantNumeric: "tabular-nums" }}
          >
            {data.lot.lot_size === null
              ? "not reported"
              : formatPreviewNumber(data.lot.lot_size, 6)}
          </strong>
        </div>
      </div>

      <table
        className="order-ticket__preview-table"
        style={{ width: "100%", fontVariantNumeric: "tabular-nums" }}
      >
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <th scope="row" style={{ textAlign: "left", fontWeight: 400 }}>
                {row.label}
              </th>
              <td style={{ textAlign: "right" }} data-testid={`equity-preview-${row.key}`}>
                {row.value}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {p.lot_error && (
        <div className="order-ticket__error" data-testid="equity-preview-lot-error">
          {p.lot_error}
        </div>
      )}
      {p.notes.map((note, i) => (
        <div key={`${i}-${note}`} className="order-ticket__hint">
          {note}
        </div>
      ))}
      <div className="order-ticket__hint" data-testid="equity-preview-source">
        As of {state.asOf}. Source: {data.account_source ?? "account unavailable"}; price{" "}
        {data.price_source ?? "unavailable"}; {p.required_source};{" "}
        {data.product_types.source}. The product type is sent with the order and the server
        refuses one the account does not offer.
      </div>
    </section>
  );
}
