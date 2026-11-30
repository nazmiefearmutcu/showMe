/**
 * FA valuation — EV/EBITDA, EV/Revenue, price/sales, FCF yield and the Graham
 * number against price. Market inputs come from the keyless yfinance snapshot;
 * statement inputs come from the same annual period as the statements.
 *
 * A multiple whose inputs are missing shows the names of those inputs. No
 * input is defaulted to zero.
 */
import { Card, CardBody, CardHeader, Empty, Pill, StatCard } from "@/design-system";
import { formatCompactNumber, formatCurrency } from "@/lib/format";
import {
  formatFraction,
  formatMultiple,
  formatScore,
  metricLabel,
  statusNote,
  type FAMarketSnapshot,
  type FAMultiple,
  type FAValuation,
} from "./fa-model";

const MULTIPLE_SPECS: {
  key: string;
  label: string;
  kind: "multiple" | "yield";
  hint: string;
}[] = [
  {
    key: "ev_ebitda",
    label: "EV / EBITDA",
    kind: "multiple",
    hint: "Enterprise value over operating income plus D&A.",
  },
  {
    key: "ev_revenue",
    label: "EV / Revenue",
    kind: "multiple",
    hint: "Enterprise value over revenue.",
  },
  {
    key: "price_to_sales",
    label: "Price / Sales",
    kind: "multiple",
    hint: "Market cap over revenue.",
  },
  {
    key: "fcf_yield",
    label: "FCF yield",
    kind: "yield",
    hint: "Free cash flow over market cap.",
  },
];

export interface FAValuationProps {
  valuation?: FAValuation;
  currency: string;
  snapshot?: FAMarketSnapshot | null;
}

export function FAValuationPanel({ valuation, currency, snapshot }: FAValuationProps) {
  if (!valuation) {
    return (
      <Empty
        title="Valuation not returned"
        body="The backend did not return valuation inputs."
      />
    );
  }
  if (valuation.status !== "ok") {
    return (
      <div className="u-grid-gap-8" data-testid="fa-valuation">
        <Empty
          title="Market snapshot unavailable"
          body={
            statusNote(valuation.status, valuation.reason) ?? "Market inputs are missing."
          }
          icon="!"
        />
        {valuation.missing_inputs?.length ? (
          <p className="u-text-secondary">
            Missing inputs: {valuation.missing_inputs.map((k) => metricLabel(k)).join(", ")}
            . Not estimated.
          </p>
        ) : null}
      </div>
    );
  }
  const market = valuation.market;
  return (
    <div className="u-grid-gap-12" data-testid="fa-valuation">
      <div className="fa-valuation-strip">
        <StatCard
          label="Price"
          value={
            <span className="terminal-grid-numeric">
              {formatMarketPrice(market?.price, currency)}
            </span>
          }
        />
        <StatCard
          label="Market cap"
          value={
            <span className="terminal-grid-numeric">
              {formatMarketCap(market?.market_cap, currency)}
            </span>
          }
        />
        <StatCard
          label="Shares"
          value={
            <span className="terminal-grid-numeric">
              {formatCount(market?.shares_outstanding)}
            </span>
          }
        />
        <StatCard
          label="Enterprise value"
          value={
            <span className="terminal-grid-numeric">
              {formatMarketCap(market?.enterprise_value, currency)}
            </span>
          }
        />
      </div>
      <p className="u-text-secondary">
        {market?.sector ? `Sector: ${market.sector}. ` : ""}
        {snapshot?.as_of ? `Market snapshot retrieved ${snapshot.as_of}. ` : ""}
        {snapshot?.source ? `Source: ${snapshot.source}.` : ""}
      </p>
      <div className="fa-multiples-grid">
        {MULTIPLE_SPECS.map((spec) => (
          <MultipleCard
            key={spec.key}
            spec={spec}
            multiple={valuation.multiples?.[spec.key]}
          />
        ))}
      </div>
      <GrahamCard graham={valuation.graham} currency={currency} />
      {valuation.note ? <p className="u-text-mute">{valuation.note}</p> : null}
    </div>
  );
}

function MultipleCard({
  spec,
  multiple,
}: {
  spec: { label: string; kind: "multiple" | "yield"; hint: string };
  multiple?: FAMultiple;
}) {
  const value = multiple?.value ?? null;
  return (
    <Card density="compact">
      <CardHeader>{spec.label}</CardHeader>
      <CardBody>
        <div className="u-grid-gap-6">
          <span className="fa-score-value terminal-grid-numeric">
            {spec.kind === "yield" ? formatFraction(value) : formatMultiple(value)}
          </span>
          <span className="u-text-mute">{spec.hint}</span>
          {multiple?.reason ? (
            <span className="u-text-secondary">{multiple.reason}</span>
          ) : null}
          {multiple?.missing_inputs?.length ? (
            <span className="u-text-secondary">
              Missing: {multiple.missing_inputs.map((k) => metricLabel(k)).join(", ")}.
            </span>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}

function GrahamCard({
  graham,
  currency,
}: {
  graham?: FAValuation["graham"];
  currency: string;
}) {
  if (!graham) return null;
  const ok = graham.status === "ok" && graham.value != null;
  const premium = graham.premium_to_price;
  const tone = premium == null ? "muted" : premium > 0 ? "positive" : "warn";
  return (
    <Card>
      <CardHeader
        trailing={
          ok && premium != null ? (
            <Pill tone={tone} variant="soft" withDot={false}>
              {premium > 0 ? "price below Graham number" : "price above Graham number"}
            </Pill>
          ) : null
        }
      >
        Graham number
      </CardHeader>
      <CardBody>
        {ok ? (
          <div className="u-grid-gap-8">
            <div className="fa-score-headline">
              <span className="fa-score-value terminal-grid-numeric">
                {graham.value != null
                  ? formatCurrency(graham.value, { fractionDigits: 2, currency })
                  : "—"}
              </span>
              <span className="u-text-secondary">
                sqrt(22.5 x EPS x book value per share)
              </span>
            </div>
            <p className="u-text-secondary">
              EPS {formatScore(graham.eps, 2)} and book value per share{" "}
              {formatScore(graham.book_value_per_share, 2)} {currency}, against a price of{" "}
              {graham.price != null
                ? formatCurrency(graham.price, { fractionDigits: 2, currency })
                : "—"}
              {premium != null
                ? ` (${formatFraction(Math.abs(premium))} ${premium > 0 ? "upside to" : "above"} the number).`
                : "."}
            </p>
          </div>
        ) : (
          <div className="u-grid-gap-6">
            <span className="u-text-secondary">
              {statusNote(graham.status, graham.reason) ?? "Not available."}
            </span>
            {graham.missing_inputs.length ? (
              <span className="u-text-secondary">
                Missing: {graham.missing_inputs.map((k) => metricLabel(k)).join(", ")}.
              </span>
            ) : null}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function formatMarketPrice(value: number | null | undefined, currency: string): string {
  return typeof value === "number" && Number.isFinite(value)
    ? formatCurrency(value, { fractionDigits: 2, currency })
    : "—";
}

function formatMarketCap(value: number | null | undefined, currency: string): string {
  return typeof value === "number" && Number.isFinite(value)
    ? formatCurrency(value, { compact: true, fractionDigits: 2, currency })
    : "—";
}

function formatCount(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? formatCompactNumber(value)
    : "—";
}
