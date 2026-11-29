/**
 * Sector KPIs — a disclosure in FA and RV that routes the issuer to the valuation
 * KPIs its sector uses.
 *
 * The sector comes from the SECTOR function (the provider snapshot), not from a
 * guess in the browser: a probe call returns the sector kind, then one card per
 * KPI in that sector's set runs with the inputs shown on the card. Banks: price to
 * tangible book and efficiency ratio. Insurers: price to book. Software: Rule of 40
 * and LTV/CAC. Biotech: risk-adjusted pipeline value. A sector with no set, or an
 * undetermined sector, is an explicit state. Blank inputs are left out so the backend
 * sources price and share count from the provider and names anything still missing.
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import { Empty, Skeleton } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { toNumber, type Row, type TableSpec } from "./deal-form";
import { RowsEditor } from "./deal-form-ui";

type KpiKey =
  | "p_tbv"
  | "efficiency_ratio"
  | "insurer_pb"
  | "rule_of_40"
  | "ltv_cac"
  | "biotech_pipeline";

interface SectorInfo {
  sector?: string | null;
  industry?: string | null;
  kind?: string | null;
  kind_label?: string | null;
  source?: string | null;
}

interface KpiData {
  status?: string;
  kpi?: string | null;
  label?: string;
  value?: number | null;
  unit?: string | null;
  reason?: string | null;
  formula?: string | null;
  missing?: string[];
  inputs?: Record<string, unknown>;
  input_sources?: Record<string, string>;
  sector?: SectorInfo;
  applicable_kpis?: string[];
  as_of?: string | null;
}

/** Sector kind to the KPI cards shown for it. Kinds without a set show an explicit notice. */
const KPI_SETS: Record<string, KpiKey[]> = {
  banks: ["p_tbv", "efficiency_ratio"],
  insurance: ["insurer_pb"],
  software: ["rule_of_40", "ltv_cac"],
  biotech: ["biotech_pipeline"],
};

const KPI_TITLES: Record<KpiKey, string> = {
  p_tbv: "Price / tangible book",
  efficiency_ratio: "Efficiency ratio",
  insurer_pb: "Price / book",
  rule_of_40: "Rule of 40",
  ltv_cac: "LTV / CAC",
  biotech_pipeline: "Risk-adjusted pipeline value",
};

const KPI_FORMULAS: Record<KpiKey, string> = {
  p_tbv: "Price divided by (book equity less intangibles) per share.",
  efficiency_ratio: "Non-interest expense divided by revenue. Lower is more efficient.",
  insurer_pb: "Price divided by book value per share.",
  rule_of_40: "Revenue growth plus profit margin; 40% or more passes.",
  ltv_cac:
    "Customer lifetime value (ARPA x gross margin / churn) divided by acquisition cost (S&M / new customers).",
  biotech_pipeline: "Sum of the risk-adjusted NPVs you enter for each pipeline asset.",
};

interface FieldDef {
  key: string;
  label: string;
  hint: string;
  /** "pct" fields are typed as percent and sent as a fraction. */
  kind: "number" | "pct";
}

const FIELDS: Record<Exclude<KpiKey, "biotech_pipeline">, FieldDef[]> = {
  p_tbv: [
    {
      key: "price",
      label: "Share price",
      hint: "Blank uses the provider quote",
      kind: "number",
    },
    {
      key: "book_equity",
      label: "Book equity",
      hint: "Shareholders' equity, full units",
      kind: "number",
    },
    {
      key: "intangibles",
      label: "Intangibles and goodwill",
      hint: "Full units",
      kind: "number",
    },
    {
      key: "shares_outstanding",
      label: "Shares outstanding",
      hint: "Blank uses the provider",
      kind: "number",
    },
  ],
  efficiency_ratio: [
    {
      key: "non_interest_expense",
      label: "Non-interest expense",
      hint: "Full units",
      kind: "number",
    },
    {
      key: "revenue",
      label: "Revenue",
      hint: "Net interest income plus non-interest income",
      kind: "number",
    },
  ],
  insurer_pb: [
    {
      key: "price",
      label: "Share price",
      hint: "Blank uses the provider quote",
      kind: "number",
    },
    {
      key: "book_equity",
      label: "Book equity",
      hint: "Shareholders' equity, full units",
      kind: "number",
    },
    {
      key: "shares_outstanding",
      label: "Shares outstanding",
      hint: "Blank uses the provider",
      kind: "number",
    },
  ],
  rule_of_40: [
    {
      key: "revenue_growth",
      label: "Revenue growth (%)",
      hint: "Blank uses the provider",
      kind: "pct",
    },
    {
      key: "margin",
      label: "EBITDA or FCF margin (%)",
      hint: "Blank uses the provider EBITDA margin",
      kind: "pct",
    },
  ],
  ltv_cac: [
    { key: "arr", label: "ARR", hint: "Same currency unit as S&M spend", kind: "number" },
    { key: "customers", label: "Customers", hint: "Period end", kind: "number" },
    {
      key: "annual_churn",
      label: "Annual churn (%)",
      hint: "Customer churn per year",
      kind: "pct",
    },
    { key: "gross_margin", label: "Gross margin (%)", hint: "", kind: "pct" },
    { key: "sm_spend", label: "S&M spend", hint: "For the same period", kind: "number" },
    {
      key: "new_customers",
      label: "New customers",
      hint: "Acquired in that period",
      kind: "number",
    },
  ],
};

const ASSETS_TABLE: TableSpec = {
  id: "assets",
  path: "assets",
  label: "Pipeline assets",
  hint: "Each asset's risk-adjusted NPV (NPV times your probability of success), full units. A row without a value is named as missing.",
  columns: [
    { key: "name", label: "Asset", kind: "text" },
    { key: "risk_adjusted_npv", label: "Risk-adjusted NPV", kind: "number" },
  ],
  rows: [],
};

const cardStyle: CSSProperties = {
  display: "grid",
  gap: 10,
  padding: 12,
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  minWidth: 0,
};

const fieldGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 180px), 1fr))",
  gap: 8,
};

const monoStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
};

function fmtValue(value: number, unit: string | null | undefined): string {
  if (!Number.isFinite(value)) return "—";
  if (unit === "x") return `${value.toFixed(2)}x`;
  if (unit === "pct") return `${(value * 100).toFixed(1)}%`;
  return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

function toParam(raw: string, kind: "number" | "pct"): number | undefined {
  if (raw.trim() === "") return undefined;
  const n = toNumber(raw);
  if (!Number.isFinite(n)) return undefined;
  return kind === "pct" ? n / 100 : n;
}

function sourceLabel(source: string | undefined): string {
  if (source === "yfinance") return "provider";
  if (source === "user") return "you";
  return "missing";
}

function KpiCard({ kpi, symbol }: { kpi: KpiKey; symbol: string }) {
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [assets, setAssets] = useState<Row[]>([]);

  const params: Record<string, unknown> = { kpi };
  if (kpi !== "biotech_pipeline") {
    for (const f of FIELDS[kpi]) {
      const v = toParam(raw[f.key] ?? "", f.kind);
      if (v !== undefined) params[f.key] = v;
    }
  } else {
    const list = assets
      .map((r) => ({
        name: (r.name ?? "").trim(),
        risk_adjusted_npv: toParam(r.risk_adjusted_npv ?? "", "number"),
      }))
      .filter((a) => a.name !== "" || a.risk_adjusted_npv !== undefined)
      .map((a) => ({ ...a, name: a.name || "unnamed asset" }));
    if (list.length > 0) params.assets = JSON.stringify(list);
  }

  const { state, data, error } = useFunction<KpiData>({
    code: "SECTOR",
    symbol,
    params,
    enabled: !!symbol,
  });
  const payload = data?.data;
  const title = KPI_TITLES[kpi];
  const status = payload?.status;
  const sources = payload?.input_sources ?? {};
  const sourceLine = Object.entries(sources)
    .map(([k, v]) => `${k.replace(/_/g, " ")} (${sourceLabel(v)})`)
    .join(", ");

  let result: ReactNode;
  if (state === "loading" || state === "idle") {
    result = <Skeleton height={28} />;
  } else if (state === "error") {
    result = <span role="alert">{error?.message ?? "The KPI could not be computed."}</span>;
  } else if (status === "ok" && typeof payload?.value === "number") {
    result = (
      <span
        style={{
          ...monoStyle,
          fontSize: "var(--font-size-lg)",
          color: "var(--text-primary)",
        }}
      >
        {fmtValue(payload.value, payload.unit)}
      </span>
    );
  } else if (status === "not_applicable") {
    result = (
      <span className="u-text-mute">
        {payload?.reason ?? "Not applicable to this sector."}
      </span>
    );
  } else if (status === "sector_unknown") {
    result = (
      <span className="u-text-mute">
        {payload?.reason ?? "The sector is not determined."}
      </span>
    );
  } else if (status === "input_error") {
    result = <span role="alert">{payload?.reason ?? "The input is not valid."}</span>;
  } else {
    result = (
      <span className="u-text-mute">
        {payload?.reason ??
          (payload?.missing?.length
            ? `Enter ${payload.missing.join(", ")} to compute this.`
            : "Not computed.")}
      </span>
    );
  }

  return (
    <article aria-label={`${title} KPI`} style={cardStyle}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <strong style={{ fontSize: "var(--font-size-md)", color: "var(--text-primary)" }}>
          {title}
        </strong>
        <span style={{ fontSize: 11, color: "var(--text-mute)" }}>{KPI_FORMULAS[kpi]}</span>
      </div>
      {kpi === "biotech_pipeline" ? (
        <RowsEditor spec={ASSETS_TABLE} rows={assets} onChange={setAssets} />
      ) : (
        <div style={fieldGridStyle}>
          {FIELDS[kpi].map((f) => (
            <label
              key={f.key}
              style={{ display: "grid", gap: 3, fontSize: 12, color: "var(--text-mute)" }}
            >
              <span>{f.label}</span>
              <input
                type="text"
                inputMode="decimal"
                aria-label={`${title}: ${f.label}`}
                value={raw[f.key] ?? ""}
                placeholder={f.hint}
                onChange={(e) => setRaw((prev) => ({ ...prev, [f.key]: e.target.value }))}
                style={{
                  ...monoStyle,
                  padding: "4px 6px",
                  background: "var(--surface-1)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 4,
                  minWidth: 0,
                }}
              />
            </label>
          ))}
        </div>
      )}
      <div style={{ display: "grid", gap: 4 }} aria-live="polite">
        {result}
        {status === "insufficient_input" && payload?.missing?.length ? (
          <span
            style={{ fontSize: 11, color: "var(--text-mute)" }}
          >{`Missing: ${payload.missing.join(", ")}.`}</span>
        ) : null}
        {sourceLine && status === "ok" ? (
          <span
            style={{ fontSize: 11, color: "var(--text-mute)" }}
          >{`Inputs: ${sourceLine}.`}</span>
        ) : null}
      </div>
    </article>
  );
}

/** The panel: routes by sector and shows one card per KPI in that sector's set. */
export function SectorKpiPanel({ symbol }: { symbol: string }) {
  const probe = useFunction<KpiData>({
    code: "SECTOR",
    symbol,
    params: { kpi: "rule_of_40" },
    enabled: !!symbol,
  });
  const payload = probe.data?.data;
  const sector = payload?.sector;
  const kind = sector?.kind ?? null;
  const set = kind ? KPI_SETS[kind] : undefined;

  if (!symbol)
    return (
      <Empty title="Pick a symbol" body="Sector KPIs need an equity ticker." icon="⌖" />
    );
  if (probe.state === "loading" || probe.state === "idle") return <Skeleton height={80} />;
  if (probe.state === "error") {
    return (
      <Empty
        title="Sector KPIs unavailable"
        body={probe.error?.message ?? "The sector lookup failed."}
        icon="!"
      />
    );
  }
  if (payload?.status === "sector_unknown" || !kind) {
    return (
      <Empty
        title="Sector not determined"
        body={`${payload?.reason ?? "The provider did not classify this issuer."} No sector KPI is shown rather than guessing a sector.`}
        icon="⌖"
      />
    );
  }
  if (!set) {
    return (
      <Empty
        title="No sector KPI set yet"
        body={`No sector KPI set is defined for ${sector?.sector ?? sector?.industry ?? "this"} issuers, so the generic ratios apply.`}
        icon="⌖"
      />
    );
  }
  return (
    <section aria-label="Sector KPIs" style={{ display: "grid", gap: 10, minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
        {`Sector ${sector?.sector ?? "—"}${sector?.industry ? ` · ${sector.industry}` : ""}. Values use the inputs shown on each card; blank provider-backed inputs come from the provider snapshot. Source: SECTOR function, your inputs · as of ${payload?.as_of ?? "—"}.`}
      </p>
      {set.map((k) => (
        <KpiCard key={`${symbol}-${k}`} kpi={k} symbol={symbol} />
      ))}
    </section>
  );
}

/** Collapsed by default, so the KPI calls only run once the user opens the section. */
export function SectorKpiDisclosure({ symbol }: { symbol: string }) {
  const [open, setOpen] = useState(false);
  return (
    <section
      aria-label="Sector valuation"
      style={{ display: "grid", gap: 8, minWidth: 0, marginTop: 12 }}
    >
      <div>
        <button
          type="button"
          className="btn btn--ghost"
          aria-expanded={open}
          aria-controls="sector-kpi-panel"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? "Hide sector KPIs" : "Sector KPIs"}
        </button>
      </div>
      {open && (
        <div id="sector-kpi-panel" style={{ minWidth: 0 }}>
          <SectorKpiPanel symbol={symbol} />
        </div>
      )}
    </section>
  );
}
