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

export interface VenueProductTypes {
  status: "idle" | "loading" | "ready" | "unavailable";
  types: VenueProductType[];
  source: string | null;
}

export const VENUE_PRODUCT_TYPES_IDLE: VenueProductTypes = {
  status: "idle",
  types: [],
  source: null,
};

/** Reads the server payload. Unknown names are dropped; no usable name means unavailable. */
export function parseVenueProductTypes(payload: unknown): VenueProductTypes {
  if (!payload || typeof payload !== "object") {
    return { status: "unavailable", types: [], source: null };
  }
  const raw = (payload as { product_types?: unknown }).product_types;
  const source = (payload as { source?: unknown }).source;
  const types = Array.isArray(raw) ? KNOWN.filter((name) => raw.includes(name)) : [];
  if (types.length === 0) {
    return {
      status: "unavailable",
      types: [],
      source: typeof source === "string" ? source : null,
    };
  }
  return { status: "ready", types, source: typeof source === "string" ? source : null };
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
    setState({ status: "loading", types: [], source: null });
    sidecarFetch<unknown>(
      `/api/broker/product-types?name=${encodeURIComponent(brokerName)}`,
    )
      .then((payload) => {
        if (alive) setState(parseVenueProductTypes(payload));
      })
      .catch(() => {
        if (alive) setState({ status: "unavailable", types: [], source: null });
      });
    return () => {
      alive = false;
    };
  }, [brokerName]);
  return state;
}
