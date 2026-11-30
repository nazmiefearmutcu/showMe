/**
 * Symbols mentioned in a note, each with its last quote from the shared quote
 * store (lib/market-data). A symbol with no quote shows a dash and its state,
 * never a zero; the source and the as-of time come from the quote itself.
 */
import { formatMissing, formatPercent, formatPrice } from "@/lib/format";
import { useLiveQuote } from "@/lib/market-data";

const MUTE = { color: "var(--text-mute)", fontSize: "var(--font-size-xs, 12px)" } as const;

function utcClock(at: number): string {
  return new Date(at).toISOString().slice(11, 19);
}

function SymbolQuoteRow({ symbol }: { symbol: string }) {
  const quote = useLiveQuote(symbol);
  const price = quote.price;
  const hasPrice = typeof price === "number" && Number.isFinite(price);
  let state: string;
  if (hasPrice) {
    // "live" only when the price came from a streamed tick; a REST snapshot is labelled as such.
    if (quote.stale) state = "stale";
    else state = quote.sourceKind === "tick" ? "live" : "snapshot";
  } else if (quote.error) {
    state = `no quote: ${quote.error}`;
  } else if (quote.loading) {
    state = "loading";
  } else {
    state = "no quote yet";
  }
  return (
    <li
      aria-label={`Quote for ${symbol}`}
      style={{
        display: "grid",
        gridTemplateColumns:
          "minmax(64px, auto) minmax(72px, auto) minmax(64px, auto) minmax(0, 1fr)",
        gap: 10,
        alignItems: "baseline",
        fontVariantNumeric: "tabular-nums",
        fontSize: "var(--font-size-sm, 13px)",
      }}
    >
      <strong>${symbol}</strong>
      <span style={{ textAlign: "right" }}>
        {hasPrice ? formatPrice(price) : formatMissing}
      </span>
      <span
        style={{
          textAlign: "right",
          color:
            quote.changePct == null
              ? "var(--text-mute)"
              : quote.changePct >= 0
                ? "var(--positive)"
                : "var(--negative)",
        }}
      >
        {formatPercent(quote.changePct, { signed: true })}
      </span>
      <span style={MUTE}>
        {state}
        {quote.source ? ` · ${quote.source}` : ""}
        {quote.fetchedAt != null ? ` · as of ${utcClock(quote.fetchedAt)} UTC` : ""}
      </span>
    </li>
  );
}

export function NoteSymbolQuotes({ symbols }: { symbols: string[] }) {
  return (
    <section aria-label="Note symbol quotes" style={{ marginTop: 8 }}>
      <div style={MUTE}>Symbols in this note · last quote from the shared quote store</div>
      <ul
        style={{
          listStyle: "none",
          margin: "4px 0 0",
          padding: 0,
          display: "grid",
          gap: 3,
        }}
      >
        {symbols.map((symbol) => (
          <SymbolQuoteRow key={symbol} symbol={symbol} />
        ))}
      </ul>
    </section>
  );
}
