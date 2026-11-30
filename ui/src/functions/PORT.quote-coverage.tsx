/**
 * Named-portfolio quote coverage note (PORT).
 *
 * When PORT values a named book, the backend reports how many holdings were
 * priced and, for each unpriced holding, why (no provider, a timeout, or no
 * usable price). The note is silent for the default broker book. Missing prices
 * are shown as gaps with their reason; nothing is marked at cost.
 */
import { useMemo } from "react";

export interface QuoteCoverageInput {
  holdings: number;
  priced: number;
  unpriced: number;
  source?: string | null;
  as_of?: string | null;
}

export interface UnpricedHolding {
  symbol: string;
  reason: string;
}

export interface QuoteCoverage {
  coverage: QuoteCoverageInput | null;
  unpriced: UnpricedHolding[];
  cashNote: string | null;
}

interface PositionLike {
  symbol?: unknown;
  quote_reason?: unknown;
  market_value?: unknown;
}

const MAX_LISTED = 5;

/** Pulls coverage and unpriced reasons out of a PORT payload. Pure; tolerant of missing fields. */
export function quoteCoverageFrom(data: unknown): QuoteCoverage {
  const root = (data ?? {}) as { data?: Record<string, unknown> };
  const body = root.data ?? {};
  const namedBook = body.named_portfolio;
  if (!namedBook || typeof namedBook !== "object") {
    return { coverage: null, unpriced: [], cashNote: null };
  }
  const raw = body.quote_coverage as Partial<QuoteCoverageInput> | undefined;
  const coverage: QuoteCoverageInput | null =
    raw && typeof raw.holdings === "number" && typeof raw.priced === "number"
      ? {
          holdings: raw.holdings,
          priced: raw.priced,
          unpriced:
            typeof raw.unpriced === "number" ? raw.unpriced : raw.holdings - raw.priced,
          source: typeof raw.source === "string" ? raw.source : null,
          as_of: typeof raw.as_of === "string" ? raw.as_of : null,
        }
      : null;
  const positions = Array.isArray(body.positions) ? (body.positions as PositionLike[]) : [];
  const unpriced: UnpricedHolding[] = [];
  for (const row of positions) {
    if (typeof row.symbol !== "string") continue;
    if (typeof row.quote_reason !== "string" || !row.quote_reason) continue;
    if (row.market_value !== null && row.market_value !== undefined) continue;
    unpriced.push({ symbol: row.symbol, reason: row.quote_reason });
  }
  const cashNote = typeof body.cash_note === "string" ? body.cash_note : null;
  return { coverage, unpriced, cashNote };
}

export function QuoteCoverageNote({ data }: { data: unknown }) {
  const info = useMemo(() => quoteCoverageFrom(data), [data]);
  if (!info.coverage) return null;
  const { coverage, unpriced, cashNote } = info;
  const listed = unpriced.slice(0, MAX_LISTED);
  const hidden = unpriced.length - listed.length;
  return (
    <section
      aria-label="Named book quote coverage"
      className="port-quote-coverage"
      style={{
        display: "grid",
        gap: 4,
        fontSize: 12,
        color: "var(--text-mute)",
        padding: "4px 0",
      }}
    >
      <div>
        <span style={{ color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
          Priced {coverage.priced} of {coverage.holdings} holdings
        </span>
        {coverage.source ? ` · source ${coverage.source}` : ""}
        {coverage.as_of ? ` · as of ${coverage.as_of}` : ""}
      </div>
      {listed.map((item) => (
        <div key={item.symbol}>
          <strong style={{ color: "var(--text-primary)" }}>{item.symbol}</strong> unpriced:{" "}
          {item.reason}
        </div>
      ))}
      {hidden > 0 ? (
        <div>{hidden} more unpriced holding(s) are listed in the blotter.</div>
      ) : null}
      {cashNote ? <div>{cashNote}</div> : null}
    </section>
  );
}
