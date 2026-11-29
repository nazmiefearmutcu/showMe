/**
 * Regional basket presets for the WATCH list menu.
 *
 * The member lists come from the backend (ASIA `baskets` view with basket
 * `catalog`, which reads the curated BASKETS table in asia.py and quotes
 * nothing). A preset becomes a WATCH list through the existing list path:
 * `createWatchlist` followed by `importSymbolsToList`, so the same validation,
 * duplicate and limit rules apply as for CSV import.
 */
import { runFunction } from "./functions";
import {
  createWatchlist,
  importSymbolsToList,
  type WatchlistGroup,
  type WatchlistImportResult,
} from "./watchlist";

export interface BasketPreset {
  basket: string;
  label: string;
  symbols: string[];
}

/** Turn the ASIA catalog rows into presets in catalogue order. Rows without a symbol are dropped. */
export function parseBasketCatalog(input: unknown): BasketPreset[] {
  const envelope =
    input && typeof input === "object"
      ? (input as { rows?: unknown; summary?: unknown })
      : {};
  const rows = Array.isArray(envelope.rows) ? envelope.rows : [];
  const presets = new Map<string, BasketPreset>();
  for (const item of rows) {
    if (item == null || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const basket = typeof row.basket === "string" ? row.basket : "";
    const symbol = typeof row.symbol === "string" ? row.symbol.trim() : "";
    if (!basket || !symbol) continue;
    const label =
      typeof row.basket_label === "string" && row.basket_label ? row.basket_label : basket;
    const preset = presets.get(basket) ?? { basket, label, symbols: [] };
    if (!preset.symbols.includes(symbol)) preset.symbols.push(symbol);
    presets.set(basket, preset);
  }
  return [...presets.values()];
}

/** Load the catalogue of basket presets from the backend (no quotes are requested). */
export async function loadBasketPresets(): Promise<BasketPreset[]> {
  const result = await runFunction<unknown>("ASIA", {
    params: { view: "baskets", basket: "catalog" },
  });
  return parseBasketCatalog(result.data);
}

export interface BasketListResult {
  group: WatchlistGroup | null;
  import: WatchlistImportResult | null;
}

/** Create a WATCH list named after the basket and seed it with the basket's members. */
export async function createListFromBasketPreset(
  preset: BasketPreset,
): Promise<BasketListResult> {
  const group = await createWatchlist(preset.label);
  if (!group) return { group: null, import: null };
  const result = await importSymbolsToList(group.id, preset.symbols);
  return { group, import: result };
}
