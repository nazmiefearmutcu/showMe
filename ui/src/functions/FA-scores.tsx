/**
 * FA scores — Altman Z, Piotroski F-score, Beneish M-score, and the DuPont
 * ROE decomposition shown on the Ratios tab.
 *
 * Each score lists the inputs it used and the inputs that were missing. A
 * test or index that could not be evaluated is shown as unknown and is not
 * counted toward the score.
 */
import {
  Card,
  CardBody,
  CardHeader,
  DataGrid,
  Empty,
  Pill,
  type DataGridColumn,
} from "@/design-system";
import {
  formatFraction,
  formatMultiple,
  formatScore,
  metricLabel,
  piotroskiUnitFormat,
  statusNote,
  testTone,
  zoneTone,
  type FAAltman,
  type FAAltmanComponent,
  type FABeneish,
  type FABeneishIndex,
  type FADupont,
  type FAPiotroski,
  type FAPiotroskiTest,
  type FAStatus,
} from "./fa-model";

export interface FAScoresProps {
  scores?: { altman?: FAAltman; piotroski?: FAPiotroski; beneish?: FABeneish };
  /** Human source label, e.g. "SEC EDGAR (XBRL)". */
  source?: string | null;
  /** Latest statement period end (the data date). */
  asOf?: string | null;
}

export function FAScores({ scores, source, asOf }: FAScoresProps) {
  return (
    <div className="u-grid-gap-10">
      <SourceLine source={source} asOf={asOf} />
      <div className="fa-scores-grid" data-testid="fa-scores">
        <AltmanCard altman={scores?.altman} />
        <PiotroskiCard piotroski={scores?.piotroski} />
        <BeneishCard beneish={scores?.beneish} />
      </div>
    </div>
  );
}

function SourceLine({ source, asOf }: { source?: string | null; asOf?: string | null }) {
  return (
    <p className="u-text-mute" data-testid="fa-source-line">
      Source: {source ?? "not reported"} · as of period end {asOf ?? "not reported"}. Scores
      use annual statements and are not investment advice.
    </p>
  );
}

function uniqueKeys(keys: string[]): string[] {
  return Array.from(new Set(keys));
}

function MissingList({ items }: { items?: string[] }) {
  if (!items || items.length === 0) return null;
  return (
    <p className="u-text-secondary fa-score-missing">
      Missing inputs: {items.map((k) => metricLabel(k)).join(", ")}. Not estimated.
    </p>
  );
}

function Inputs({ items }: { items?: string[] }) {
  if (!items || items.length === 0) return null;
  return (
    <p className="u-text-mute fa-score-inputs">
      Inputs used: {items.map((k) => metricLabel(k)).join(", ")}.
    </p>
  );
}

function AltmanCard({ altman }: { altman?: FAAltman }) {
  const status: FAStatus | undefined = altman?.status;
  return (
    <Card>
      <CardHeader
        trailing={
          altman?.zone ? (
            <Pill tone={zoneTone(altman.zone)} variant="soft" withDot={false}>
              {altman.zone} zone
            </Pill>
          ) : null
        }
      >
        Altman Z-score
      </CardHeader>
      <CardBody>
        {!altman ? (
          <Empty
            title="Altman Z not returned"
            body="The backend did not return this score."
          />
        ) : status !== "ok" ? (
          <div className="u-grid-gap-8">
            <p className="u-text-secondary">
              {statusNote(status, altman.reason ?? altman.model_reason) ?? "Not available."}
            </p>
            <MissingList items={altman.missing_inputs} />
          </div>
        ) : (
          <div className="u-grid-gap-10">
            <div className="fa-score-headline">
              <span className="fa-score-value terminal-grid-numeric">
                {formatScore(altman.score)}
              </span>
              <span className="u-text-secondary">{altman.model_name}</span>
            </div>
            {altman.model_reason ? (
              <p className="u-text-secondary">{altman.model_reason}</p>
            ) : null}
            {altman.components ? (
              <DataGrid<FAAltmanComponent>
                ariaLabel="Altman Z components"
                density="compact"
                rows={altman.components}
                rowKey={(row) => row.key}
                columns={[
                  { key: "label", header: "Component", render: (row) => row.label },
                  {
                    key: "ratio",
                    header: "Ratio",
                    numeric: true,
                    align: "right",
                    render: (row) => (
                      <span className="terminal-grid-numeric">
                        {formatScore(row.ratio, 3)}
                      </span>
                    ),
                  },
                  {
                    key: "weight",
                    header: "Weight",
                    numeric: true,
                    align: "right",
                    render: (row) => (
                      <span className="terminal-grid-numeric">
                        {formatScore(row.weight, 2)}
                      </span>
                    ),
                  },
                  {
                    key: "contribution",
                    header: "Contribution",
                    numeric: true,
                    align: "right",
                    render: (row) => (
                      <span className="terminal-grid-numeric">
                        {formatScore(row.contribution, 3)}
                      </span>
                    ),
                  },
                ]}
              />
            ) : null}
            {altman.zone_thresholds ? (
              <p className="u-text-mute">
                Distress below {formatScore(altman.zone_thresholds.distress)}; safe above{" "}
                {formatScore(altman.zone_thresholds.safe)}.
              </p>
            ) : null}
            <Inputs items={altman.inputs_used} />
            {altman.reference_emerging?.status === "ok" ? (
              <p className="u-text-secondary" data-testid="fa-altman-emerging">
                Reference, emerging-market variant:{" "}
                {formatScore(altman.reference_emerging.score)} (
                {altman.reference_emerging.zone} zone).
              </p>
            ) : null}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function PiotroskiCard({ piotroski }: { piotroski?: FAPiotroski }) {
  const ok = piotroski?.status === "ok";
  return (
    <Card>
      <CardHeader
        trailing={
          ok ? (
            <Pill tone="accent" variant="soft" withDot={false}>
              {piotroski?.score} / {piotroski?.evaluated ?? 0}
            </Pill>
          ) : null
        }
      >
        Piotroski F-score
      </CardHeader>
      <CardBody>
        {!piotroski ? (
          <Empty
            title="F-score not returned"
            body="The backend did not return this score."
          />
        ) : !ok ? (
          <p className="u-text-secondary">
            {statusNote(piotroski.status, piotroski.reason) ?? "Not available."}
          </p>
        ) : (
          <div className="u-grid-gap-10">
            <Inputs items={uniqueKeys((piotroski.tests ?? []).flatMap((t) => t.inputs))} />
            <p className="u-text-secondary">
              {piotroski.evaluated} of {piotroski.max_score ?? 9} tests evaluated
              {piotroski.unknown ? `; ${piotroski.unknown} unknown and not counted` : ""}.
            </p>
            <DataGrid<FAPiotroskiTest>
              ariaLabel="Piotroski tests"
              density="compact"
              rows={piotroski.tests ?? []}
              rowKey={(row) => row.key}
              columns={
                [
                  { key: "label", header: "Test", render: (row) => row.label },
                  {
                    key: "group",
                    header: "Area",
                    render: (row) => <span className="u-text-secondary">{row.group}</span>,
                  },
                  {
                    key: "result",
                    header: "Result",
                    render: (row) => (
                      <Pill tone={testTone(row.result)} variant="soft" withDot={false}>
                        {row.result}
                      </Pill>
                    ),
                  },
                  {
                    key: "current",
                    header: "Current",
                    numeric: true,
                    align: "right",
                    render: (row) => (
                      <span className="terminal-grid-numeric">
                        {piotroskiUnitFormat(row.key)(row.current)}
                      </span>
                    ),
                  },
                  {
                    key: "prior",
                    header: "Prior",
                    numeric: true,
                    align: "right",
                    render: (row) => (
                      <span className="terminal-grid-numeric">
                        {piotroskiUnitFormat(row.key)(row.prior)}
                      </span>
                    ),
                  },
                ] as DataGridColumn<FAPiotroskiTest>[]
              }
            />
            {(piotroski.tests ?? []).some((t) => t.note) ? (
              <p className="u-text-mute">
                {(piotroski.tests ?? []).find((t) => t.note)?.note}
              </p>
            ) : null}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function BeneishCard({ beneish }: { beneish?: FABeneish }) {
  const ok = beneish?.status === "ok" && typeof beneish.m_score === "number";
  const flagged = beneish?.flag === "above_threshold";
  return (
    <Card>
      <CardHeader
        trailing={
          ok ? (
            <Pill tone={flagged ? "negative" : "positive"} variant="soft" withDot={false}>
              {flagged ? "above threshold" : "below threshold"}
            </Pill>
          ) : null
        }
      >
        Beneish M-score
      </CardHeader>
      <CardBody>
        {!beneish ? (
          <Empty
            title="M-score not returned"
            body="The backend did not return this score."
          />
        ) : !ok ? (
          <div className="u-grid-gap-8">
            <p className="u-text-secondary">
              {statusNote(beneish.status, beneish.reason) ?? "Not available."}
            </p>
            <MissingList items={beneish.missing_inputs} />
          </div>
        ) : (
          <div className="u-grid-gap-10">
            <div className="fa-score-headline">
              <span className="fa-score-value terminal-grid-numeric">
                {formatScore(beneish.m_score)}
              </span>
              <span className="u-text-secondary">
                threshold {formatScore(beneish.threshold)}
              </span>
            </div>
            <DataGrid<FABeneishIndex>
              ariaLabel="Beneish indices"
              density="compact"
              rows={beneish.indices ?? []}
              rowKey={(row) => row.key}
              columns={[
                { key: "label", header: "Index", render: (row) => row.label },
                {
                  key: "value",
                  header: "Value",
                  numeric: true,
                  align: "right",
                  render: (row) => (
                    <span className="terminal-grid-numeric">
                      {formatScore(row.value, 3)}
                    </span>
                  ),
                },
                {
                  key: "note",
                  header: "Reading",
                  render: (row) => <span className="u-text-secondary">{row.note}</span>,
                },
              ]}
            />
            <Inputs items={uniqueKeys((beneish.indices ?? []).flatMap((i) => i.inputs))} />
            <MissingList items={beneish.missing_inputs} />
            <p className="u-text-mute">
              {beneish.model}. Above the threshold flags possible manipulation; it is a
              screen, not a finding.
            </p>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

/** DuPont ROE decomposition: three-step and five-step strips with a reconciliation check. */
export function DuPontPanel({
  dupont,
  source,
  asOf,
}: {
  dupont?: FADupont | null;
  source?: string | null;
  asOf?: string | null;
}) {
  if (!dupont) {
    return (
      <Empty
        title="DuPont not returned"
        body="The statement values needed for ROE decomposition were not returned."
      />
    );
  }
  const three = dupont.three_step;
  const five = dupont.five_step;
  return (
    <Card>
      <CardHeader
        trailing={
          dupont.reconciles === true ? (
            <Pill tone="positive" variant="soft" withDot={false}>
              matches net income / equity
            </Pill>
          ) : dupont.reconciles === false ? (
            <Pill tone="negative" variant="soft" withDot={false}>
              does not match net income / equity
            </Pill>
          ) : null
        }
      >
        DuPont ROE decomposition
      </CardHeader>
      <CardBody>
        <div className="u-grid-gap-10">
          <DuPontStrip
            title="Three-step"
            cells={[
              { label: "Net margin", value: formatFraction(three.net_margin) },
              { label: "Asset turnover", value: formatMultiple(three.asset_turnover) },
              {
                label: "Equity multiplier",
                value: formatMultiple(three.equity_multiplier),
              },
              { label: "ROE", value: formatFraction(three.roe) },
            ]}
          />
          <DuPontStrip
            title="Five-step"
            cells={[
              { label: "Tax burden", value: formatScore(five.tax_burden, 3) },
              { label: "Interest burden", value: formatScore(five.interest_burden, 3) },
              { label: "EBIT margin", value: formatFraction(five.ebit_margin) },
              { label: "Asset turnover", value: formatMultiple(five.asset_turnover) },
              { label: "Equity multiplier", value: formatMultiple(five.equity_multiplier) },
              { label: "ROE", value: formatFraction(five.roe) },
            ]}
          />
          <p className="u-text-secondary">
            ROE from net income / total equity: {formatFraction(dupont.reported_roe)}.
            {three.missing_inputs.length
              ? ` Three-step missing: ${three.missing_inputs.map((k) => metricLabel(k)).join(", ")}.`
              : ""}
            {five.missing_inputs.length
              ? ` Five-step missing: ${five.missing_inputs.map((k) => metricLabel(k)).join(", ")}.`
              : ""}
          </p>
          {dupont.note ? <p className="u-text-mute">{dupont.note}</p> : null}
          <SourceLine source={source} asOf={asOf} />
        </div>
      </CardBody>
    </Card>
  );
}

function DuPontStrip({
  title,
  cells,
}: {
  title: string;
  cells: { label: string; value: string }[];
}) {
  return (
    <div className="fa-dupont-strip" role="group" aria-label={`${title} DuPont`}>
      <span className="u-text-secondary fa-dupont-strip__title">{title}</span>
      <dl className="fa-dupont-strip__cells">
        {cells.map((cell) => (
          <div key={cell.label} className="fa-dupont-cell">
            <dt className="u-text-mute">{cell.label}</dt>
            <dd className="terminal-grid-numeric">{cell.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
