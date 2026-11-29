/**
 * Asset-type slash prefixes for the symbol box: "/crypto btc" searches only
 * coins, "/stock apple" only listed companies. The prefix is a scope, not a
 * symbol, so it never reaches the symbol resolver on its own.
 */

/** Asset classes as the backend names them (`asset_class` on the search route). */
export type SearchAssetClass = "EQUITY" | "CRYPTO" | "FX" | "ETF" | "INDEX";

export interface AssetTypeScope {
  assetClass: SearchAssetClass;
  /** Text typed after the prefix ("" when only the prefix is typed). */
  term: string;
  /** The prefix as typed, lower-case, without the slash ("stock", "crypto"…). */
  prefix: string;
}

const PREFIXES: Record<string, SearchAssetClass> = {
  stock: "EQUITY",
  crypto: "CRYPTO",
  fx: "FX",
  etf: "ETF",
  index: "INDEX",
};

/** Human label for the scope hint shown in the symbol box. */
export const ASSET_TYPE_LABELS: Record<SearchAssetClass, string> = {
  EQUITY: "Stocks",
  CRYPTO: "Crypto",
  FX: "FX",
  ETF: "ETFs",
  INDEX: "Indices",
};

/**
 * Parse a leading "/<asset type>" prefix. Returns null for any other input,
 * including an unknown prefix ("/foo bar"), so ordinary text is untouched.
 */
export function parseAssetTypeScope(input: string): AssetTypeScope | null {
  const match = /^\s*\/([a-z]+)(?:\s+(.*))?$/i.exec(String(input ?? ""));
  if (!match) return null;
  const prefix = match[1].toLowerCase();
  const assetClass = PREFIXES[prefix];
  if (!assetClass) return null;
  return { assetClass, term: (match[2] ?? "").trim(), prefix };
}
