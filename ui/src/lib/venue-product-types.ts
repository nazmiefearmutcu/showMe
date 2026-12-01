/**
 * Equity product types a live venue places, from GET /api/broker/product-types.
 *
 * The list comes from the adapter's own declaration on the server, so the ticket
 * never offers a product type the venue would send under a different label. A
 * missing or unreadable answer is "unavailable", never a guessed list.
 */
import { useEffect, useState } from "react";
import { sidecarFetch } from "./sidecar";

export type VenueProductType = "delivery" | "intraday" | "margin";

const KNOWN: readonly VenueProductType[] = ["delivery", "intraday", "margin"];

/** One product type in the selector: whether this venue places it, and why not when it does not. */
export interface VenueProductOption {
  value: VenueProductType;
  placed: boolean;
  reason: string | null;
}

export interface VenueProductTypes {
  status: "idle" | "loading" | "ready" | "unavailable";
  /** Types the venue places (the only ones an order may use). */
  types: VenueProductType[];
  source: string | null;
  /**
   * Whether the ticket shows a Product selector. Set from the venue's asset-class
   * metadata (equity venues, PAPER books) or when it places more than one type.
   */
  selector: boolean;
  /** Every canonical product type with its placed flag; unplaced ones show disabled. */
  options: VenueProductOption[];
  assetClasses: string[];
}

export const VENUE_PRODUCT_TYPES_IDLE: VenueProductTypes = {
  status: "idle",
  types: [],
  source: null,
  selector: false,
  options: [],
  assetClasses: [],
};

function unavailable(source: string | null): VenueProductTypes {
  return { status: "unavailable", types: [], source, selector: false, options: [], assetClasses: [] };
}

/** Reads the server payload. Unknown names are dropped; no usable name means unavailable. */
export function parseVenueProductTypes(payload: unknown): VenueProductTypes {
  if (!payload || typeof payload !== "object") {
    return unavailable(null);
  }
  const raw = (payload as { product_types?: unknown }).product_types;
  const rawSource = (payload as { source?: unknown }).source;
  const source = typeof rawSource === "string" ? rawSource : null;
  const types = Array.isArray(raw) ? KNOWN.filter((name) => raw.includes(name)) : [];
  if (types.length === 0) {
    return unavailable(source);
  }
  const rawOptions = (payload as { options?: unknown }).options;
  const options: VenueProductOption[] = [];
  if (Array.isArray(rawOptions)) {
    for (const item of rawOptions) {
      if (!item || typeof item !== "object") continue;
      const value = (item as { value?: unknown }).value;
      if (typeof value !== "string" || !KNOWN.includes(value as VenueProductType)) continue;
      const placed = (item as { placed?: unknown }).placed === true;
      const reason = (item as { reason?: unknown }).reason;
      options.push({
        value: value as VenueProductType,
        placed,
        reason: typeof reason === "string" ? reason : null,
      });
    }
  }
  const rawClasses = (payload as { asset_classes?: unknown }).asset_classes;
  const assetClasses = Array.isArray(rawClasses)
    ? rawClasses.filter((x): x is string => typeof x === "string")
    : [];
  return {
    status: "ready",
    types,
    source,
    selector: (payload as { selector?: unknown }).selector === true,
    options: options.length > 0 ? options : types.map((value) => ({ value, placed: true, reason: null })),
    assetClasses,
  };
}

/** Product types for one live venue. Pass null to skip the request (for example for Alpaca). */
export function useVenueProductTypes(brokerName: string | null): VenueProductTypes {
  const [state, setState] = useState<VenueProductTypes>(VENUE_PRODUCT_TYPES_IDLE);
  useEffect(() => {
    if (!brokerName) {
      setState(VENUE_PRODUCT_TYPES_IDLE);
      return;
    }
    let alive = true;
    setState({ ...VENUE_PRODUCT_TYPES_IDLE, status: "loading" });
    sidecarFetch<unknown>(
      `/api/broker/product-types?name=${encodeURIComponent(brokerName)}`,
    )
      .then((payload) => {
        if (alive) setState(parseVenueProductTypes(payload));
      })
      .catch(() => {
        if (alive) setState(unavailable(null));
      });
    return () => {
      alive = false;
    };
  }, [brokerName]);
  return state;
}
