/**
 * Macro series tile: one economic series over time from ECST. The source is
 * FRED (default, the catalog picker) or DBnomics (keyless, PROVIDER/DATASET/SERIES).
 * It shows the latest observation and its change, the source and the time the
 * data was read. A source that cannot answer is named, never filled in.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Empty } from "@/design-system";
import { TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { readWidgetValue, useChoice, writeWidgetValue } from "./widget-storage";
import { useHomeRefreshEpoch } from "../home-refresh";
import { StatCell, TileFooter } from "./TileParts";
import { latestAndChange, macroPoints } from "./widget-math";

const SERIES_OPTIONS = [
  { id: "CPIAUCSL", label: "CPI" },
  { id: "GDPC1", label: "GDP" },
  { id: "UNRATE", label: "Unemployment" },
  { id: "DGS10", label: "10Y" },
  { id: "DGS2", label: "2Y" },
] as const;
type SeriesId = (typeof SERIES_OPTIONS)[number]["id"];
const SERIES_IDS: readonly SeriesId[] = SERIES_OPTIONS.map((s) => s.id);

const MACRO_SOURCES = ["fred", "dbnomics"] as const;
type MacroSource = (typeof MACRO_SOURCES)[number];

const DBNOMICS_STORAGE = "macro-dbnomics-id";
const DBNOMICS_ID = /^[^\s/]+\/[^\s/]+\/[^\s/]+$/;
const DBNOMICS_SOURCE = "DBnomics (db.nomics.world)";

interface MacroRow {
  date?: string;
  value?: number | string | null;
}

interface MacroPayload {
  series_name?: string;
  unit?: string;
  rows?: MacroRow[];
  history?: MacroRow[];
  status?: string;
  reason?: string;
  source_label?: string | null;
  retrieved_at?: string | null;
  latest_observation?: string | null;
  vintage_requested?: string;
  vintage_applied?: boolean;
}

function storedDbnomicsId(): string {
  const value = readWidgetValue(DBNOMICS_STORAGE);
  return typeof value === "string" ? value : "";
}

/** "2026-11-29T10:00:00+03:00" -> "2026-11-29 10:00" for the footer. */
function formatRetrieved(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return iso.slice(0, 16).replace("T", " ");
}

export function MacroSeriesTile() {
  const [dataSource, setDataSource] = useChoice<MacroSource>(
    "macro-source",
    MACRO_SOURCES,
    "fred",
  );
  const [seriesId, setSeriesId] = useChoice<SeriesId>(
    "macro-series",
    SERIES_IDS,
    "CPIAUCSL",
  );
  // The DBnomics id is free text: the draft is what is typed, dbnomicsId is what was loaded.
  const [draft, setDraft] = useState<string>(storedDbnomicsId);
  const [dbnomicsId, setDbnomicsId] = useState<string>(storedDbnomicsId);
  const epoch = useHomeRefreshEpoch();

  const isDbnomics = dataSource === "dbnomics";
  const dbnomicsValid = DBNOMICS_ID.test(dbnomicsId);
  const params = useMemo(
    () =>
      isDbnomics ? { source: "dbnomics", series_id: dbnomicsId } : { series_id: seriesId },
    [isDbnomics, dbnomicsId, seriesId],
  );
  const { state, data, error, refetch } = useFunction<MacroPayload>({
    code: "ECST",
    params,
    enabled: !isDbnomics || dbnomicsValid,
  });
  useEffect(() => {
    if (epoch === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch is the trigger
  }, [epoch]);

  // With no DBnomics id loaded the hook is disabled but still holds the last payload
  // (FRED or an earlier id). That payload must not be shown under the empty DBnomics state.
  const idle = isDbnomics && !dbnomicsValid;
  const current = idle ? undefined : data;
  const payload: MacroPayload = current?.data ?? {};
  const rawRows = payload.rows ?? payload.history;
  const points = useMemo(() => macroPoints(rawRows), [rawRows]);
  const latest = useMemo(() => latestAndChange(points), [points]);
  const fredLabel = SERIES_OPTIONS.find((s) => s.id === seriesId)?.label ?? seriesId;
  const label = isDbnomics ? dbnomicsId || "DBnomics" : fredLabel;
  const series: TsSeries[] = [
    {
      id: isDbnomics ? dbnomicsId : seriesId,
      label: payload.series_name ?? label,
      points,
    },
  ];
  // A failed source reports no label; name the requested source, never an internal code.
  const answeredBy = (current?.sources ?? []).filter((s) => s !== "no_live_source");
  const source =
    payload.source_label ??
    (isDbnomics ? DBNOMICS_SOURCE : answeredBy.length ? answeredBy.join(", ") : "FRED via ECST");
  const retrieved =
    formatRetrieved(payload.retrieved_at) ??
    (typeof current?.metadata?.as_of === "string" ? current.metadata.as_of : null);
  const notes = [
    payload.unit ? `Unit: ${payload.unit}` : null,
    payload.latest_observation ? `Latest observation: ${payload.latest_observation}` : null,
    payload.vintage_requested
      ? payload.vintage_applied === false
        ? `Vintage ${payload.vintage_requested}: not applied`
        : `Vintage: ${payload.vintage_requested}`
      : null,
  ].filter((note): note is string => note !== null);
  const draftInvalid = isDbnomics && draft.trim() !== "" && !DBNOMICS_ID.test(draft.trim());

  const applyDbnomics = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const next = draft.trim();
    setDbnomicsId(next);
    writeWidgetValue(DBNOMICS_STORAGE, next);
  };

  return (
    <div className="wgt" data-testid="widget-macro-series">
      <div className="wgt__segmented" role="radiogroup" aria-label="Data source">
        {MACRO_SOURCES.map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={s === dataSource}
            className={`wgt__seg${s === dataSource ? " is-active" : ""}`}
            onClick={() => setDataSource(s)}
          >
            {s === "fred" ? "FRED" : "DBnomics"}
          </button>
        ))}
      </div>
      {isDbnomics ? (
        <form className="wgt__ask" onSubmit={applyDbnomics} aria-label="DBnomics series">
          <label className="wgt__sr" htmlFor="macro-dbnomics-id">
            DBnomics series id
          </label>
          <input
            id="macro-dbnomics-id"
            className="wgt__input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="PROVIDER/DATASET/SERIES"
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={draftInvalid}
          />
          <button type="submit" className="wgt__btn">
            Load
          </button>
        </form>
      ) : (
        <div className="wgt__segmented" role="radiogroup" aria-label="Economic series">
          {SERIES_OPTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={s.id === seriesId}
              className={`wgt__seg${s.id === seriesId ? " is-active" : ""}`}
              onClick={() => setSeriesId(s.id)}
            >
              {s.label}
            </button>
          ))}
        </div>
      )}
      {draftInvalid ? (
        <p className="wgt__muted">
          Use PROVIDER/DATASET/SERIES, as shown on db.nomics.world.
        </p>
      ) : null}
      <div className="wgt__stats" data-testid="macro-latest">
        <StatCell
          label="Latest"
          value={
            latest.latest?.v == null
              ? "—"
              : latest.latest.v.toLocaleString(undefined, { maximumFractionDigits: 3 })
          }
          testId="macro-latest-value"
        />
        <StatCell
          label="Change"
          value={
            latest.change == null
              ? "—"
              : latest.change.toLocaleString(undefined, {
                  maximumFractionDigits: 3,
                  signDisplay: "always",
                })
          }
          testId="macro-change"
        />
      </div>
      {idle ? (
        <Empty
          title="No DBnomics series"
          body="Enter a series id as PROVIDER/DATASET/SERIES. Nothing is shown until one is loaded."
        />
      ) : state === "error" ? (
        <Empty
          title="Series unavailable"
          body={error?.message ?? "The provider did not answer."}
        />
      ) : state !== "ok" && state !== "refreshing" && points.length === 0 ? (
        <p className="wgt__muted">Loading {label}</p>
      ) : points.length === 0 ? (
        <Empty
          title="No observations"
          body={
            payload.reason ??
            payload.status ??
            "The provider returned no rows for this series."
          }
        />
      ) : (
        <TimeSeriesChart
          series={series}
          height={180}
          hidePresets
          hideValueModes
          source={source}
          asOf={retrieved}
          testId="macro-series-chart"
          emptyText="No observations"
          exportName={`${(isDbnomics ? dbnomicsId : seriesId).replace(/[^A-Za-z0-9_.-]+/g, "_")}.csv`}
        />
      )}
      <TileFooter
        source={source}
        asOf={retrieved ?? "provider timestamp missing"}
        note={notes.length ? notes.join(" · ") : undefined}
      />
    </div>
  );
}
