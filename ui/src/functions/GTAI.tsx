/**
 * GTAI — Trade Policy Interventions.
 *
 * Two sources behind one toggle:
 *  - Global Trade Alert: interventions announced in the window, filtered by implementing country,
 *    keyword and product sector. Without a free GTA key the pane names GTA_API_KEY and shows no row.
 *  - World Bank WITS (keyless): MFN simple-average tariff per partner for one reporter country and
 *    year, filtered by a 2-digit HS product sector. A missing tariff is an em dash, never zero.
 * Missing fields are em dashes; every answer names its source and as-of.
 */
import { useState, type FormEvent } from "react";
import {
  CountryPicker,
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import "./VSL.css";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

export const GTAI_WINDOWS = [30, 90, 365] as const;
type GtaiWindow = (typeof GTAI_WINDOWS)[number];
export const GTAI_SOURCES = ["gta", "wits"] as const;
export type GtaiSource = (typeof GTAI_SOURCES)[number];

export interface GtaiRow {
  date_announced: string | null;
  country: string | null;
  affected: string | null;
  intervention_type: string | null;
  sector: string | null;
  status: string | null;
  source_url: string | null;
  /** WITS rows only: MFN simple-average tariff in percent, null when WITS has no value. */
  tariff_pct?: number | null;
  /** WITS rows only: tariff year. */
  year?: number | null;
  id?: number | string | null;
}

export interface GtaiPayload {
  status: "ok" | "empty" | "key_missing" | "provider_unavailable" | "input_error";
  source?: GtaiSource;
  reason?: string | null;
  rows: GtaiRow[];
  window_days?: number | null;
  as_of?: string | null;
  sources?: { id: string; status: string; reason?: string | null; count?: number | null }[];
  notes?: string[];
}

const dash = (v: string | null | undefined) => (v && v.trim() ? v : "—");

const pctText = (v: number | null | undefined) =>
  typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(2)}%` : "—";

/** Only http(s) links are linked; anything else is shown as text. */
export function safeLink(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

const gtaColumns: DataGridColumn<GtaiRow>[] = [
  {
    key: "date",
    header: "Announced",
    width: "11%",
    sortable: true,
    sortValue: (r) => r.date_announced ?? "",
    render: (r) => dash(r.date_announced),
  },
  {
    key: "country",
    header: "Implementing",
    width: "16%",
    sortable: true,
    sortValue: (r) => r.country ?? "",
    render: (r) => dash(r.country),
  },
  { key: "affected", header: "Affected", width: "16%", render: (r) => dash(r.affected) },
  {
    key: "type",
    header: "Type",
    width: "18%",
    sortable: true,
    sortValue: (r) => r.intervention_type ?? "",
    render: (r) => dash(r.intervention_type),
  },
  { key: "sector", header: "Sector", width: "18%", render: (r) => dash(r.sector) },
  { key: "status", header: "Status", width: "10%", render: (r) => dash(r.status) },
  {
    key: "source",
    header: "Source",
    width: "11%",
    render: (r) => {
      const href = safeLink(r.source_url);
      return href ? (
        <a href={href} target="_blank" rel="noreferrer">
          Open
        </a>
      ) : (
        "—"
      );
    },
  },
];

const witsColumns: DataGridColumn<GtaiRow>[] = [
  {
    key: "partner",
    header: "Partner",
    width: "40%",
    sortable: true,
    sortValue: (r) => r.affected ?? "",
    render: (r) => dash(r.affected),
  },
  {
    key: "tariff",
    header: "MFN tariff",
    width: "20%",
    align: "right",
    sortable: true,
    sortValue: (r) => r.tariff_pct ?? Number.NEGATIVE_INFINITY,
    render: (r) => <span className="u-num">{pctText(r.tariff_pct)}</span>,
  },
  { key: "sector", header: "HS sector", width: "20%", render: (r) => dash(r.sector ?? "all") },
  { key: "year", header: "Year", width: "20%", align: "right", render: (r) => (r.year ? String(r.year) : "—") },
];

export function GTAIPane({ code }: FunctionPaneProps) {
  const [source, setSource] = usePersistentOption<GtaiSource>("showme.gtai.source", GTAI_SOURCES, "gta");
  const [days, setDays] = usePersistentOption<GtaiWindow>("showme.gtai.days", GTAI_WINDOWS, 90);
  const [draft, setDraft] = useState({ country: "", keyword: "", sector: "" });
  const [applied, setApplied] = useState({ country: "", keyword: "", sector: "" });
  const isWits = source === "wits";

  const params: Record<string, unknown> = { source };
  if (isWits) {
    if (applied.country.trim()) params.country = applied.country.trim().toUpperCase();
  } else {
    params.days = days;
    if (applied.country.trim()) params.country = applied.country.trim();
    if (applied.keyword.trim()) params.keyword = applied.keyword.trim();
  }
  if (applied.sector.trim()) params.sector = applied.sector.trim();

  const { state, data, error } = useFunction<GtaiPayload>({ code, params });
  const payload = data?.data;
  const rows = payload?.rows ?? [];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setApplied({ ...draft });
  };

  const switchSource = (next: GtaiSource) => {
    setSource(next);
    // A GTA country name is not an ISO3 code and a WITS code is not a GTA name: start clean.
    setDraft((d) => ({ ...d, country: "" }));
    setApplied((a) => ({ ...a, country: "" }));
  };

  const sourceLine =
    (payload?.sources ?? []).map((s) => `${s.id}: ${s.status}`).join(" · ") ||
    (isWits ? "World Bank WITS" : "Global Trade Alert");
  const subtitleWindow = isWits ? "MFN simple-average tariff by partner" : `Last ${days} days`;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Trade Policy Interventions"
          subtitle={`${subtitleWindow} · as of ${payload?.as_of ?? data?.fetched_at ?? "—"} · ${sourceLine}`}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={payload?.status ?? null} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div className="vsl-controls">
            <SegmentedControl
              label="SOURCE"
              value={source}
              options={[
                { value: "gta", label: "GTA" },
                { value: "wits", label: "WITS" },
              ]}
              onChange={(v) => switchSource(v)}
            />
            {!isWits && (
              <SegmentedControl
                label="WINDOW"
                value={days}
                options={GTAI_WINDOWS.map((d) => ({ value: d, label: `${d} d` }))}
                onChange={(v) => setDays(v)}
              />
            )}
          </div>
          {isWits ? (
            <form className="vsl-filters" onSubmit={submit} aria-label="Tariff filters">
              <CountryPicker
                label="Reporter"
                value={draft.country}
                onChange={(iso3) => {
                  const next = { ...draft, country: iso3 };
                  setDraft(next);
                  setApplied((a) => ({ ...a, country: iso3 }));
                }}
              />
              <label className="vsl-field">
                <span>Product sector (HS chapter)</span>
                <input
                  value={draft.sector}
                  onChange={(e) => setDraft({ ...draft, sector: e.target.value })}
                  aria-label="Product sector"
                  placeholder="all or 85"
                />
              </label>
              <button type="submit" className="btn">
                Apply
              </button>
            </form>
          ) : (
            <form className="vsl-filters" onSubmit={submit} aria-label="Intervention filters">
              <label className="vsl-field">
                <span>Implementing country</span>
                <input
                  value={draft.country}
                  onChange={(e) => setDraft({ ...draft, country: e.target.value })}
                  aria-label="Implementing country"
                  placeholder="China"
                />
              </label>
              <label className="vsl-field">
                <span>Keyword</span>
                <input
                  value={draft.keyword}
                  onChange={(e) => setDraft({ ...draft, keyword: e.target.value })}
                  aria-label="Keyword"
                  placeholder="tariff"
                />
              </label>
              <label className="vsl-field">
                <span>Product sector (HS chapter)</span>
                <input
                  value={draft.sector}
                  onChange={(e) => setDraft({ ...draft, sector: e.target.value })}
                  aria-label="Product sector"
                  placeholder="all or 85"
                />
              </label>
              <button type="submit" className="btn">
                Apply
              </button>
            </form>
          )}
          {error && (
            <div className="vsl-notice vsl-notice--warn" role="alert">
              Request failed: {error.message}
            </div>
          )}
          {payload &&
            (payload.status === "key_missing" ||
              payload.status === "provider_unavailable" ||
              payload.status === "input_error") && (
              <div className="vsl-notice vsl-notice--warn" role="status">
                {payload.reason ??
                  (isWits ? "World Bank WITS is unavailable." : "Global Trade Alert is unavailable.")}
              </div>
            )}
          {payload?.status === "empty" && (
            <div className="vsl-notice vsl-notice--muted" role="status">
              {isWits
                ? "WITS has no tariff rows for this reporter, year and sector."
                : "No intervention matches these filters in the window."}
            </div>
          )}
          {rows.length > 0 && (
            <DataGrid
              columns={isWits ? witsColumns : gtaColumns}
              rows={rows}
              rowKey={(r, i) => String(r.id ?? `${r.date_announced ?? r.affected ?? ""}-${i}`)}
              density="compact"
              ariaLabel={isWits ? "WITS partner tariffs" : "Trade policy interventions"}
              defaultSortKey={isWits ? "tariff" : "date"}
              defaultSortDir="descending"
            />
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection
            label="source"
            value={isWits ? "World Bank WITS (keyless)" : "Global Trade Alert (free key)"}
          />
          {(payload?.notes ?? []).slice(0, 1).map((n) => (
            <StatusSection key={n} label="note" value={n} />
          ))}
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default GTAIPane;
