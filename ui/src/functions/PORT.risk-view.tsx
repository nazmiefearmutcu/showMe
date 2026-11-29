/**
 * PORT risk ribbon, income card and sparkline cell. Figures come from the PORT
 * payload (risk, income, spark_1y on each row); nothing is fetched here.
 * Charts come from the viz kit (BarChart) and the design-system Sparkline.
 */
import { BarChart } from "@/viz";
import { Sparkline } from "@/design-system";
import {
  incomeSummary,
  riskChips,
  sparkTitle,
  sparkTone,
  type PortIncome,
  type PortRisk,
  type SparkBlock,
} from "./PORT.risk";

export function PortRiskRibbon({
  risk,
  utcNow,
}: {
  risk: PortRisk | null | undefined;
  utcNow: string;
}) {
  const chips = riskChips(risk);
  const coverage =
    risk?.coverage_pct != null && Number.isFinite(risk.coverage_pct)
      ? `${risk.coverage_pct.toFixed(0)}% covered`
      : "no history coverage";
  const span = risk?.from && risk?.to ? `${risk.from} to ${risk.to}` : "one-year window";
  return (
    <section className="port-risk-ribbon" aria-label="Portfolio risk ribbon">
      <ul className="port-risk-ribbon__chips">
        {chips.map((chip) => (
          <li
            key={chip.key}
            className="port-risk-chip"
            data-testid={`port-risk-${chip.key}`}
          >
            <span className="port-risk-chip__label port-label">{chip.label}</span>
            <strong
              className={`port-risk-chip__value terminal-grid-numeric port-risk-chip__value--${chip.tone}`}
              title={chip.title}
              tabIndex={0}
              aria-label={`${chip.label}: ${chip.text}. ${chip.title}`}
            >
              {chip.text}
            </strong>
          </li>
        ))}
      </ul>
      <p className="port-risk-ribbon__source">
        {risk?.source ?? "Risk figures are not available"} · {span} · {coverage} · as of{" "}
        {risk?.as_of ?? utcNow}
        {risk?.missing_symbols && risk.missing_symbols.length > 0
          ? ` · no history: ${risk.missing_symbols.join(", ")}`
          : ""}
      </p>
    </section>
  );
}

export function PortIncomeCard({ income }: { income: PortIncome | null | undefined }) {
  const s = incomeSummary(income);
  const categories = s.monthly.map((m) => m.month);
  return (
    <section className="port-income-card" aria-label="Dividend income">
      <header className="port-section-head port-section-head--compact">
        <h3>Income</h3>
      </header>
      <dl className="port-income-card__stats">
        <div>
          <dt className="port-label">Trailing 12m</dt>
          <dd className="terminal-grid-numeric">{s.headline}</dd>
        </div>
        <div>
          <dt className="port-label">Yield on cost</dt>
          <dd className="terminal-grid-numeric">{s.yoc}</dd>
        </div>
        <div>
          <dt className="port-label">Yield on value</dt>
          <dd className="terminal-grid-numeric">{s.ymv}</dd>
        </div>
      </dl>
      {s.monthly.length > 0 ? (
        <BarChart
          categories={categories}
          series={[
            { id: "income", label: "Income", values: s.monthly.map((m) => m.income) },
          ]}
          height={140}
          valueFormat={{ decimals: 0 }}
          source="yfinance dividends"
          asOf={income?.as_of ?? null}
          note={income?.basis ?? null}
          emptyText="No dividends in the last twelve months"
          testId="port-income-bars"
        />
      ) : null}
      {s.note ? <p className="port-income-card__note">{s.note}</p> : null}
    </section>
  );
}

export function SparkCell({ spark }: { spark: SparkBlock | null | undefined }) {
  const values = spark?.values ?? null;
  const title = sparkTitle(spark);
  if (!values || values.length < 2) {
    return (
      <span className="u-text-mute" title={title} aria-label={title}>
        —
      </span>
    );
  }
  return (
    <span title={title} className="port-spark-cell">
      <Sparkline
        values={values}
        width={84}
        height={22}
        tone={sparkTone(spark)}
        ariaLabel={title}
      />
    </span>
  );
}
