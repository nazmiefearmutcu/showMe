/**
 * DES overview — key stats, short interest, ownership, rule-based verdicts,
 * sector KPIs and periodic filings for one operating company.
 *
 * Every block is built on the backend (engine/functions/equity/des_overview.py)
 * from provider fields. This component only lays them out. A field the
 * provider did not return is not rendered: no dash rows, no zero fills. A
 * verdict that lacked its inputs says "Not enough data" and names what is
 * missing. Each panel states its source and as-of date.
 *
 * Panels are grouped behind a segmented control so the pane stays calm: one
 * tab's content is on screen at a time.
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import { Card, CardBody, CardHeader, Empty, Pill, Tabs } from "@/design-system";
import { Donut, type DonutSlice } from "@/viz";
import {
  formatCompactNumber,
  formatCurrency,
  formatNumber,
  formatPercent,
} from "@/lib/format";
import { safeHref } from "@/lib/safe-href";

export type OverviewUnit = "x" | "pct" | "ccy" | "count" | "days" | "date";

export interface OverviewItem {
  key: string;
  label: string;
  value: number | string | null;
  unit: OverviewUnit;
}

export interface KeyStatGroup {
  id: string;
  label: string;
  items: OverviewItem[];
}

export interface KeyStatsBlock {
  source?: string;
  as_of?: string;
  groups?: KeyStatGroup[];
  methodology?: string;
}

export interface ShortInterestBlock {
  status: "ok" | "unavailable";
  reason?: string;
  source?: string;
  source_url?: string | null;
  as_of?: string;
  settlement_date?: string | null;
  settlement_date_note?: string | null;
  age_days?: number | null;
  is_stale?: boolean;
  stale_after_days?: number;
  short_percent_of_float?: number | null;
  short_percent_note?: string | null;
  percent_of_float_basis?: string | null;
  shares_short?: number | null;
  shares_short_prior_month?: number | null;
  days_to_cover?: number | null;
  days_to_cover_basis?: string | null;
  primary_source?: {
    source?: string;
    status?: string;
    reason?: string | null;
    settlement_date?: string | null;
  };
}

export interface OwnershipBlock {
  source?: string;
  as_of?: string;
  insiders_pct?: number | null;
  institutions_pct?: number | null;
  other_pct?: number | null;
  float_pct_of_shares_out?: number | null;
}

export type VerdictTone = "positive" | "neutral" | "warn" | "negative";

export interface VerdictRule {
  rule: string;
  threshold: string;
  matched: boolean;
}

export interface VerdictCard {
  dimension: string;
  label: string;
  verdict: string | null;
  tone: VerdictTone;
  reason: string;
  inputs: OverviewItem[];
  missing_inputs: string[];
  rules: VerdictRule[];
}

export interface SectorMetric {
  key: string;
  label: string;
  value: number;
  unit: OverviewUnit;
  basis?: string;
  inputs?: OverviewItem[];
  threshold?: string;
  passes?: boolean;
}

export interface SectorMetricsBlock {
  kind: string;
  label: string;
  source?: string;
  as_of?: string;
  metrics: SectorMetric[];
}

export interface FilingRow {
  form: string;
  filed?: string | null;
  period_end?: string | null;
  description?: string | null;
  url?: string | null;
}

export interface FilingGroup {
  id: string;
  label: string;
  rows: FilingRow[];
}

export interface FilingsBlock {
  status: "ok" | "empty" | "unavailable";
  source?: string;
  as_of?: string;
  groups?: FilingGroup[];
  reason?: string | null;
}

/** The overview fields a DES payload may carry. All optional: absent means not returned. */
export interface DESOverviewPayload {
  key_stats?: KeyStatsBlock;
  short_interest?: ShortInterestBlock;
  ownership?: OwnershipBlock;
  verdicts?: VerdictCard[];
  sector_metrics?: SectorMetricsBlock;
  filings?: FilingsBlock;
}

export interface DESOverviewProps {
  overview: DESOverviewPayload;
  currency?: string;
  /** Latest price and the trailing 52-week range, for the range meter. */
  last?: number | null;
  low52?: number | null;
  high52?: number | null;
}

type TabId = "overview" | "verdicts" | "holders" | "sector" | "filings";

const isFiniteNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** Format one overview value by its declared unit. Callers never pass a missing value. */
export function formatOverviewValue(
  value: number | string,
  unit: OverviewUnit,
  currency?: string,
): string {
  if (typeof value === "string") return value;
  switch (unit) {
    case "x":
      return `${formatNumber(value, 2)}x`;
    case "pct":
      return formatPercent(value, { fromFraction: true, digits: 1 });
    case "ccy":
      return formatCurrency(value, { compact: true, currency: currency || "USD" });
    case "count":
      return formatCompactNumber(value);
    case "days":
      return `${formatNumber(value, 1)} days`;
    default:
      return String(value);
  }
}

function asOfText(source?: string, asOf?: string): string {
  const parts: string[] = [];
  if (source) parts.push(`Source: ${source}`);
  if (asOf) parts.push(`as of ${asOf.slice(0, 10)}`);
  return parts.join(" · ");
}

/** Tabs with content only. A panel whose block is absent does not get a tab. */
export function overviewTabs(overview: DESOverviewPayload): { id: TabId; label: string }[] {
  const tabs: { id: TabId; label: string }[] = [];
  if (overview.key_stats?.groups?.some((g) => g.items.length > 0)) {
    tabs.push({ id: "overview", label: "Key stats" });
  }
  if (overview.verdicts && overview.verdicts.length > 0) {
    tabs.push({ id: "verdicts", label: "Verdicts" });
  }
  if (overview.ownership || overview.short_interest) {
    tabs.push({ id: "holders", label: "Ownership and short" });
  }
  if (overview.sector_metrics?.metrics?.length) {
    tabs.push({ id: "sector", label: overview.sector_metrics.label || "Sector KPIs" });
  }
  if (overview.filings) {
    tabs.push({ id: "filings", label: "Filings" });
  }
  return tabs;
}

export function DESOverview({ overview, currency, last, low52, high52 }: DESOverviewProps) {
  const tabs = overviewTabs(overview);
  const [picked, setPicked] = useState<TabId>("overview");
  if (tabs.length === 0) return null;
  const active: TabId = tabs.some((t) => t.id === picked) ? picked : tabs[0].id;

  let content: ReactNode;
  if (active === "overview") {
    content = (
      <KeyStatsPanel
        block={overview.key_stats}
        currency={currency}
        last={last}
        low52={low52}
        high52={high52}
      />
    );
  } else if (active === "verdicts") {
    content = <VerdictsPanel verdicts={overview.verdicts ?? []} />;
  } else if (active === "holders") {
    content = (
      <HoldersPanel
        ownership={overview.ownership}
        shortInterest={overview.short_interest}
      />
    );
  } else if (active === "sector") {
    content = <SectorPanel block={overview.sector_metrics} />;
  } else {
    content = <FilingsPanel block={overview.filings} />;
  }

  return (
    <div data-testid="des-overview">
      <Card>
        <CardHeader
          trailing={
            <Pill tone="muted" withDot={false}>
              Rule-based
            </Pill>
          }
        >
          Company overview
        </CardHeader>
        <CardBody>
          <div style={tabRowStyle}>
            <Tabs
              variant="segmented"
              ariaLabel="Company overview panels"
              items={tabs.map((t) => ({ id: t.id, label: t.label }))}
              active={active}
              onChange={(id) => setPicked(id as TabId)}
            />
          </div>
          <div
            role="tabpanel"
            aria-label={tabs.find((t) => t.id === active)?.label}
            style={panelStyle}
          >
            {content}
          </div>
        </CardBody>
      </Card>
    </div>
  );
}

function KeyStatsPanel({
  block,
  currency,
  last,
  low52,
  high52,
}: {
  block?: KeyStatsBlock;
  currency?: string;
  last?: number | null;
  low52?: number | null;
  high52?: number | null;
}) {
  const groups = (block?.groups ?? []).filter((g) => g.items.length > 0);
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <RangeMeter last={last} low={low52} high={high52} currency={currency} />
      <div style={keyGridStyle}>
        {groups.map((g) => (
          <section key={g.id} aria-label={g.label} style={groupStyle}>
            <h4 style={groupTitleStyle}>{g.label}</h4>
            <dl style={dlStyle}>
              {g.items.map((item) => (
                <div key={item.key} style={rowStyle}>
                  <dt style={labelStyle}>{item.label}</dt>
                  <dd style={valueStyle}>
                    {item.value === null
                      ? null
                      : formatOverviewValue(item.value, item.unit, currency)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <Footer text={asOfText(block?.source, block?.as_of)} />
    </div>
  );
}

/** Position of the last price inside the trailing 52-week range. Hidden unless all three are finite and high > low. */
function RangeMeter({
  last,
  low,
  high,
  currency,
}: {
  last?: number | null;
  low?: number | null;
  high?: number | null;
  currency?: string;
}) {
  if (!isFiniteNum(last) || !isFiniteNum(low) || !isFiniteNum(high) || high <= low)
    return null;
  const pct = Math.min(100, Math.max(0, ((last - low) / (high - low)) * 100));
  return (
    <div style={rangeWrapStyle}>
      <div style={rangeTextStyle}>
        <span>52-week low {formatCurrency(low, { currency: currency || "USD" })}</span>
        <span>{formatPercent(pct, { digits: 0 })} from low</span>
        <span>52-week high {formatCurrency(high, { currency: currency || "USD" })}</span>
      </div>
      <div
        role="meter"
        aria-label="Position of the last price in the 52-week range"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-valuetext={`${Math.round(pct)}% of the 52-week range`}
        style={rangeTrackStyle}
      >
        <span style={{ ...rangeFillStyle, width: `${pct}%` }} />
        <span style={{ ...rangeMarkerStyle, left: `${pct}%` }} />
      </div>
    </div>
  );
}

function VerdictsPanel({ verdicts }: { verdicts: VerdictCard[] }) {
  return (
    <div style={verdictGridStyle}>
      {verdicts.map((v) => (
        <article
          key={v.dimension}
          aria-label={v.label}
          style={verdictCardStyle}
          data-testid={`verdict-${v.dimension}`}
        >
          <header style={verdictHeadStyle}>
            <span style={verdictLabelStyle}>{v.label}</span>
            {v.verdict ? (
              <Pill tone={v.tone} variant="soft" withDot={false}>
                {v.verdict}
              </Pill>
            ) : (
              <Pill tone="muted" variant="soft" withDot={false}>
                Not enough data
              </Pill>
            )}
          </header>
          <p style={reasonStyle}>{v.reason}</p>
          {v.inputs.length > 0 && (
            <dl style={dlStyle}>
              {v.inputs.map((input) => (
                <div key={input.key} style={rowStyle}>
                  <dt style={labelStyle}>{input.label}</dt>
                  <dd style={valueStyle}>
                    {input.value === null ? (
                      <span style={mutedStyle}>not reported</span>
                    ) : (
                      formatOverviewValue(input.value, input.unit)
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {v.rules.length > 0 && (
            <ul style={ruleListStyle} aria-label={`${v.label} rules`}>
              {v.rules.map((rule) => (
                <li key={rule.rule} style={ruleItemStyle}>
                  <span style={rule.matched ? firedStyle : mutedStyle}>
                    {rule.matched ? "Applied" : "Not met"}
                  </span>
                  <span>
                    {rule.rule} <span style={mutedStyle}>({rule.threshold})</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </article>
      ))}
    </div>
  );
}

function HoldersPanel({
  ownership,
  shortInterest,
}: {
  ownership?: OwnershipBlock;
  shortInterest?: ShortInterestBlock;
}) {
  const slices: DonutSlice[] = [];
  if (ownership && isFiniteNum(ownership.insiders_pct) && ownership.insiders_pct > 0) {
    slices.push({ id: "insiders", label: "Insiders", value: ownership.insiders_pct });
  }
  if (
    ownership &&
    isFiniteNum(ownership.institutions_pct) &&
    ownership.institutions_pct > 0
  ) {
    slices.push({
      id: "institutions",
      label: "Institutions",
      value: ownership.institutions_pct,
    });
  }
  if (ownership && isFiniteNum(ownership.other_pct) && ownership.other_pct > 0) {
    slices.push({ id: "other", label: "Other holders", value: ownership.other_pct });
  }
  const heldPct =
    ownership &&
    isFiniteNum(ownership.insiders_pct) &&
    isFiniteNum(ownership.institutions_pct)
      ? formatPercent(ownership.insiders_pct + ownership.institutions_pct, {
          fromFraction: true,
          digits: 1,
        })
      : undefined;

  return (
    <div style={holdersGridStyle}>
      <section aria-label="Ownership breakdown" style={subPanelStyle}>
        <h4 style={groupTitleStyle}>Insider and institutional ownership</h4>
        {slices.length > 0 ? (
          <Donut
            slices={slices}
            centerLabel="Insiders + institutions"
            centerValue={heldPct}
            height={220}
            source={ownership?.source ?? null}
            asOf={ownership?.as_of ?? null}
            exportName="des-ownership"
            emptyText="No ownership split reported"
          />
        ) : (
          <p style={mutedStyle}>
            The provider did not return an insider or institutional split.
          </p>
        )}
        {ownership && isFiniteNum(ownership.float_pct_of_shares_out) && (
          <dl style={dlStyle}>
            <div style={rowStyle}>
              <dt style={labelStyle}>Float as share of shares outstanding</dt>
              <dd style={valueStyle}>
                {formatOverviewValue(ownership.float_pct_of_shares_out, "pct")}
              </dd>
            </div>
          </dl>
        )}
        <Footer text={asOfText(ownership?.source, ownership?.as_of)} />
      </section>
      <section aria-label="Short interest" style={subPanelStyle}>
        <h4 style={groupTitleStyle}>Short interest</h4>
        <ShortInterestBody block={shortInterest} />
      </section>
    </div>
  );
}

function ShortInterestBody({ block }: { block?: ShortInterestBlock }) {
  if (!block) {
    return <p style={mutedStyle}>Short-interest data is not available for this ticker.</p>;
  }
  if (block.status !== "ok") {
    return (
      <Empty
        title="Short interest unavailable"
        body={block.reason ?? "The provider did not return short-interest fields."}
        icon="∅"
      />
    );
  }
  const dated = block.settlement_date
    ? `${block.source ?? "Provider"} · settlement ${block.settlement_date}`
    : undefined;
  const rows: { key: string; label: string; value: string | null; note?: string }[] = [
    {
      key: "pct",
      label: "Short % of float",
      value: isFiniteNum(block.short_percent_of_float)
        ? formatOverviewValue(block.short_percent_of_float, "pct")
        : null,
      note: isFiniteNum(block.short_percent_of_float) ? dated : (block.short_percent_note ?? undefined),
    },
    {
      key: "short",
      label: "Shares short",
      value: isFiniteNum(block.shares_short)
        ? formatCompactNumber(block.shares_short)
        : null,
    },
    {
      key: "prior",
      label: "Shares short, prior month",
      value: isFiniteNum(block.shares_short_prior_month)
        ? formatCompactNumber(block.shares_short_prior_month)
        : null,
    },
    {
      key: "dtc",
      label: "Days to cover",
      value: isFiniteNum(block.days_to_cover)
        ? formatOverviewValue(block.days_to_cover, "days")
        : null,
      note: isFiniteNum(block.days_to_cover)
        ? [block.days_to_cover_basis, dated].filter(Boolean).join(" · ")
        : undefined,
    },
  ].filter(
    (r): r is { key: string; label: string; value: string; note?: string } =>
      r.value !== null,
  );
  return (
    <>
      <dl style={dlStyle}>
        {rows.map((r) => (
          <div key={r.key} style={rowStyle}>
            <dt style={labelStyle}>
              {r.label}
              {r.note && <span style={noteStyle}> {r.note}</span>}
            </dt>
            <dd style={valueStyle}>{r.value}</dd>
          </div>
        ))}
      </dl>
      {block.is_stale && (
        <p style={noteBlockStyle} role="status">
          <Pill tone="warn" variant="soft" withDot={false}>
            Stale
          </Pill>{" "}
          {`Settlement date is ${block.age_days ?? "more than"} days old (older than ${block.stale_after_days ?? 45} days). Values are shown with their date.`}
        </p>
      )}
      <p style={noteBlockStyle}>
        {block.settlement_date
          ? `Settlement date ${block.settlement_date}.`
          : (block.settlement_date_note ?? "Settlement date not reported by the provider.")}
        {block.source_url && safeHref(block.source_url) && (
          <>
            {" "}
            <a href={safeHref(block.source_url)} target="_blank" rel="noreferrer">
              Source file
            </a>
          </>
        )}
        {block.primary_source?.status && block.source?.startsWith("yfinance") && (
          <> {`FINRA: ${block.primary_source.reason ?? block.primary_source.status}`}</>
        )}
      </p>
      <Footer text={asOfText(block.source, block.as_of)} />
    </>
  );
}

function SectorPanel({ block }: { block?: SectorMetricsBlock }) {
  if (!block || block.metrics.length === 0) {
    return (
      <Empty
        title="No sector KPIs"
        body="This sector has no KPIs the provider supplies."
        icon="∅"
      />
    );
  }
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <dl style={dlStyle}>
        {block.metrics.map((m) => (
          <div key={m.key} style={rowStyle}>
            <dt style={labelStyle}>
              {m.label}
              {m.passes !== undefined && (
                <span style={{ marginLeft: 8 }}>
                  <Pill
                    tone={m.passes ? "positive" : "warn"}
                    variant="soft"
                    withDot={false}
                  >
                    {m.passes ? "Meets 40" : "Below 40"}
                  </Pill>
                </span>
              )}
            </dt>
            <dd style={valueStyle}>{formatOverviewValue(m.value, m.unit)}</dd>
          </div>
        ))}
      </dl>
      {block.metrics
        .filter((m) => m.inputs && m.inputs.length > 0)
        .map((m) => (
          <p key={`${m.key}-inputs`} style={noteBlockStyle}>
            {m.label}:{" "}
            {m.inputs
              ?.map(
                (i) =>
                  `${i.label} ${i.value === null ? "not reported" : formatOverviewValue(i.value, i.unit)}`,
              )
              .join(" + ")}
            {m.threshold ? ` (threshold ${m.threshold})` : ""}
          </p>
        ))}
      <Footer text={asOfText(block.source, block.as_of)} />
    </div>
  );
}

function FilingsPanel({ block }: { block?: FilingsBlock }) {
  if (!block) return null;
  if (block.status === "unavailable") {
    return (
      <Empty
        title="Filings unavailable"
        body={block.reason ?? "SEC EDGAR did not return filings."}
        icon="∅"
      />
    );
  }
  const groups = (block.groups ?? []).filter((g) => g.rows.length > 0);
  if (groups.length === 0) {
    return (
      <Empty
        title="No periodic filings"
        body={block.reason ?? "No filings in the latest SEC submissions."}
        icon="∅"
      />
    );
  }
  return (
    <div style={{ display: "grid", gap: 14 }}>
      {groups.map((g) => (
        <section key={g.id} aria-label={g.label} style={groupStyle}>
          <h4 style={groupTitleStyle}>{g.label}</h4>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Form</th>
                <th style={thStyle}>Period end</th>
                <th style={thStyle}>Filed</th>
                <th style={{ ...thStyle, textAlign: "right" }}>Index</th>
              </tr>
            </thead>
            <tbody>
              {g.rows.map((row, i) => {
                const href = safeHref(row.url);
                return (
                  <tr key={`${row.form}-${row.filed ?? i}-${i}`}>
                    <td style={tdStyle}>{row.form}</td>
                    <td style={tdStyle}>{row.period_end ?? ""}</td>
                    <td style={tdStyle}>{row.filed ?? ""}</td>
                    <td style={{ ...tdStyle, textAlign: "right" }}>
                      {href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="des-link"
                          aria-label={`${row.form} filing index (opens in new tab)`}
                        >
                          Open
                        </a>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      ))}
      <Footer text={asOfText(block.source, block.as_of)} />
    </div>
  );
}

function Footer({ text }: { text: string }) {
  if (!text) return null;
  return <p style={footerStyle}>{text}</p>;
}

const tabRowStyle: CSSProperties = { marginBottom: 12 };
const panelStyle: CSSProperties = { minWidth: 0 };
const keyGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
  gap: 16,
};
const groupStyle: CSSProperties = { minWidth: 0 };
const subPanelStyle: CSSProperties = {
  minWidth: 0,
  display: "grid",
  gap: 8,
  alignContent: "start",
};
const groupTitleStyle: CSSProperties = {
  margin: "0 0 6px",
  fontSize: 11,
  fontWeight: 600,
  letterSpacing: 0.4,
  textTransform: "uppercase",
  color: "var(--text-mute)",
};
const dlStyle: CSSProperties = { margin: 0, display: "grid", gap: 4 };
const rowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: 12,
  padding: "4px 0",
  borderBottom: "1px solid var(--border-subtle)",
  fontSize: 13,
};
const labelStyle: CSSProperties = { margin: 0, color: "var(--text-mute)", minWidth: 0 };
const valueStyle: CSSProperties = {
  margin: 0,
  color: "var(--text-primary)",
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
  whiteSpace: "nowrap",
};
const mutedStyle: CSSProperties = { color: "var(--text-mute)", fontStyle: "normal" };
const noteStyle: CSSProperties = { color: "var(--text-mute)", fontSize: 11 };
const noteBlockStyle: CSSProperties = {
  margin: 0,
  color: "var(--text-mute)",
  fontSize: 12,
  lineHeight: 1.5,
};
const footerStyle: CSSProperties = {
  margin: "8px 0 0",
  color: "var(--text-mute)",
  fontSize: 11,
};

const rangeWrapStyle: CSSProperties = { display: "grid", gap: 6 };
const rangeTextStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: 12,
  flexWrap: "wrap",
  fontSize: 12,
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
};
const rangeTrackStyle: CSSProperties = {
  position: "relative",
  height: 6,
  borderRadius: 3,
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
};
const rangeFillStyle: CSSProperties = {
  position: "absolute",
  left: 0,
  top: 0,
  bottom: 0,
  borderRadius: 3,
  background: "var(--accent)",
  opacity: 0.45,
};
const rangeMarkerStyle: CSSProperties = {
  position: "absolute",
  top: -4,
  width: 2,
  height: 14,
  marginLeft: -1,
  background: "var(--text-primary)",
};

const verdictGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
  gap: 12,
};
const verdictCardStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 8,
  padding: 12,
  background: "var(--surface-1)",
  display: "grid",
  gap: 8,
  alignContent: "start",
  minWidth: 0,
};
const verdictHeadStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 8,
};
const verdictLabelStyle: CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: "var(--text-primary)",
};
const reasonStyle: CSSProperties = {
  margin: 0,
  fontSize: 12,
  color: "var(--text-mute)",
  lineHeight: 1.5,
};
const ruleListStyle: CSSProperties = {
  margin: 0,
  padding: 0,
  listStyle: "none",
  display: "grid",
  gap: 4,
  fontSize: 11,
};
const ruleItemStyle: CSSProperties = {
  display: "flex",
  gap: 8,
  color: "var(--text-primary)",
};
const firedStyle: CSSProperties = { color: "var(--accent)", fontWeight: 600, minWidth: 56 };

const holdersGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
  gap: 20,
};
const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12,
};
const thStyle: CSSProperties = {
  textAlign: "left",
  fontWeight: 500,
  color: "var(--text-mute)",
  padding: "4px 6px",
  borderBottom: "1px solid var(--border-strong)",
};
const tdStyle: CSSProperties = {
  padding: "4px 6px",
  borderBottom: "1px solid var(--border-subtle)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};
