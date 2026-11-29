/**
 * GTAI — Trade Policy Interventions (Global Trade Alert).
 *
 * Interventions announced in the window, filtered by implementing country and keyword. Without a
 * free GTA key the pane says which variable to set and shows no row. Missing fields are em dashes.
 */
import { useState, type FormEvent } from "react";
import {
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

export interface GtaiRow {
  date_announced: string | null;
  country: string | null;
  affected: string | null;
  intervention_type: string | null;
  sector: string | null;
  status: string | null;
  source_url: string | null;
  id?: number | string | null;
}

export interface GtaiPayload {
  status: "ok" | "empty" | "key_missing" | "provider_unavailable";
  reason?: string | null;
  rows: GtaiRow[];
  window_days?: number;
  as_of?: string | null;
  sources?: { id: string; status: string; reason?: string | null; count?: number | null }[];
  notes?: string[];
}

const dash = (v: string | null | undefined) => (v && v.trim() ? v : "—");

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

export function GTAIPane({ code }: FunctionPaneProps) {
  const [days, setDays] = usePersistentOption<GtaiWindow>(
    "showme.gtai.days",
    GTAI_WINDOWS,
    90,
  );
  const [draft, setDraft] = useState({ country: "", keyword: "" });
  const [applied, setApplied] = useState({ country: "", keyword: "" });
  const { state, data, error } = useFunction<GtaiPayload>({
    code,
    params: {
      days,
      ...(applied.country.trim() ? { country: applied.country.trim() } : {}),
      ...(applied.keyword.trim() ? { keyword: applied.keyword.trim() } : {}),
    },
  });
  const payload = data?.data;
  const rows = payload?.rows ?? [];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setApplied({ ...draft });
  };

  const columns: DataGridColumn<GtaiRow>[] = [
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

  const sourceLine =
    (payload?.sources ?? []).map((s) => `${s.id}: ${s.status}`).join(" · ") ||
    "Global Trade Alert";

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Trade Policy Interventions"
          subtitle={`Last ${days} days · as of ${payload?.as_of ?? data?.fetched_at ?? "—"} · ${sourceLine}`}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={payload?.status ?? null} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div className="vsl-controls">
            <SegmentedControl
              label="WINDOW"
              value={days}
              options={GTAI_WINDOWS.map((d) => ({ value: d, label: `${d} d` }))}
              onChange={(v) => setDays(v)}
            />
          </div>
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
            <button type="submit" className="btn">
              Apply
            </button>
          </form>
          {error && (
            <div className="vsl-notice vsl-notice--warn" role="alert">
              Request failed: {error.message}
            </div>
          )}
          {payload &&
            (payload.status === "key_missing" ||
              payload.status === "provider_unavailable") && (
              <div className="vsl-notice vsl-notice--warn" role="status">
                {payload.reason ?? "Global Trade Alert is unavailable."}
              </div>
            )}
          {payload?.status === "empty" && (
            <div className="vsl-notice vsl-notice--muted" role="status">
              No intervention matches these filters in the window.
            </div>
          )}
          {rows.length > 0 && (
            <DataGrid
              columns={columns}
              rows={rows}
              rowKey={(r, i) => String(r.id ?? `${r.date_announced}-${i}`)}
              density="compact"
              ariaLabel="Trade policy interventions"
              defaultSortKey="date"
              defaultSortDir="descending"
            />
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="source" value="Global Trade Alert (free key)" />
          {(payload?.notes ?? []).slice(0, 1).map((n) => (
            <StatusSection key={n} label="note" value={n} />
          ))}
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default GTAIPane;
