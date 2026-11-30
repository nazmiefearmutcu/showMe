/**
 * Basket input for the option surfaces.
 *
 * A basket is a list of underlyings typed by the user. The option-chain surfaces (IVOL,
 * OVDV) draw one underlying at a time, so a basket of more than one name is not
 * computed: the pane says so, names the symbols it did not use, and keeps showing the
 * symbol from the symbol bar. Nothing is averaged or invented across names.
 */

const SYMBOL_PATTERN = /^\^?[A-Z][A-Z0-9.-]{0,11}$/;

/** Split a typed list on commas, semicolons or spaces; upper-case, drop invalid and repeated names. */
export function parseBasket(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const symbol = raw.trim().toUpperCase();
    if (!symbol || !SYMBOL_PATTERN.test(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push(symbol);
  }
  return out;
}

/**
 * The notice for a basket the surface cannot draw. Null when the basket names nothing
 * beyond the surface's own underlying (no notice is needed then).
 */
export function basketNotice(
  symbols: readonly string[],
  surfaceSymbol: string,
  surfaceLabel: string,
): string | null {
  const primary = surfaceSymbol.trim().toUpperCase();
  const unused = symbols.filter((s) => s !== primary);
  if (unused.length === 0) return null;
  const shown = primary || "the symbol-bar underlying";
  return `Basket surfaces are not supported for ${surfaceLabel}. The surface shows ${shown} only; not used: ${unused.join(", ")}.`;
}
