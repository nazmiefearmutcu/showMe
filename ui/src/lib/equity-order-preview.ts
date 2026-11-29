/**
 * Equity order preview client (POST /api/broker/order-preview).
 *
 * Read-only: nothing is placed. Every figure is what the sidecar returned
 * from the broker account / asset record or the labelled Reg-T model.
 * A null is shown as an em dash, never as zero.
 */
import { sidecarFetch } from "./sidecar";

export const PRODUCT_TYPES = ["delivery", "intraday", "margin"] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];

export interface EquityPreviewRequest {
  broker: string;
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  order_type: string;
  limit_price?: number | null;
  product_type: ProductType;
}

export interface EquityPreviewFigures {
  quantity: number;
  price: number | null;
  notional: number | null;
  required_cash: number | null;
  required_rate: number | null;
  required_source: string;
  buying_power: number | null;
  balance_after: number | null;
  model_initial_margin: number | null;
  model_source: string;
  lot_size: number | null;
  min_order_size: number | null;
  lot_error: string | null;
  notes: string[];
}

export type EquityPreviewResponse =
  | { broker: string; symbol: string; supported: false; reason: string }
  | {
      broker: string;
      symbol: string;
      supported: true;
      side: string;
      product_type: ProductType;
      product_types: { supported: ProductType[]; source: string };
      price_source: string | null;
      lot: {
        lot_size: number | null;
        min_order_size: number | null;
        source: string | null;
      };
      preview: EquityPreviewFigures;
      account_source: string | null;
    };

/** True for broker names of the form "alpaca:<credential id>" (or bare "alpaca"). */
export function isAlpacaBrokerName(brokerName: string): boolean {
  const exchange = (brokerName || "").split(":")[0]?.trim().toLowerCase();
  return exchange === "alpaca";
}

/** Money or quantity for display. Null is an em dash, never zero. */
export function formatPreviewNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** Whether the preview request has the inputs the sidecar needs. */
export function canRequestPreview(symbol: string, quantity: number): boolean {
  return symbol.trim().length > 0 && Number.isFinite(quantity) && quantity > 0;
}

export async function fetchEquityOrderPreview(
  body: EquityPreviewRequest,
  signal?: AbortSignal,
): Promise<EquityPreviewResponse> {
  return sidecarFetch<EquityPreviewResponse>("/api/broker/order-preview", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}
