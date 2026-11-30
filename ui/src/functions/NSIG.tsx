/**
 * NSIG — News signals. Five views over Awareness story leads: trending tickers,
 * category volume spikes, cross-story signals, geography and prediction markets.
 *
 * Every number is computed by the backend from real story rows. Missing values are
 * shown as "—" (never zero), the spike detector reports its warm-up honestly, and
 * each view names its source and as-of time.
 */
import { useMemo, type ReactNode } from "react";
import {
  DataGrid,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Sparkline,
  Tabs,
} from "@/design-system";
import type { DataGridColumn } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import {
  WorldMap,
  countryCentroid,
  countryKey,
  formatCompact,
  worldCountries,
  type MapMarker,
} from "@/viz";
import { AwarenessUnavailable } from "./awareness/AwarenessUnavailable";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import { BOARD_LIMIT, trendingBoard, type NSIGTrendRow, type NSIGWindowStory } from "./nsig-board";
import type { FunctionPaneProps } from "./registry-types";
import "./NSIG.css";

const WINDOWS: readonly number[] = [6, 24, 72];
const TABS = ["trending", "spikes", "signals", "geography", "markets"] as const;
type TabId = (typeof TABS)[number];

const TAB_LABEL: Record<TabId, string> = {
  trending: "Trending",
  spikes: "Volume spikes",
  signals: "Signals",
  geography: "Geography",
  markets: "Markets",
};

export type { NSIGHeadline, NSIGTrendRow, NSIGWindowStory } from "./nsig-board";

export interface NSIGSpikeRow {
  topic: string;
  last_hour: number;
  baseline_mean: number | null;
  baseline_std: number | null;
  z_score: number | null;
  spike: boolean;
  sparkline: number[];
}

export interface NSIGEvidence {
  id?: string | null;
  title?: string | null;
  url?: string | null;
}

export interface NSIGSignal {
  kind: "co_coverage" | "triangulated";
  title: string | null;
  symbols: string[];
  stories: number;
  strength: number | null;
  severity: "high" | "medium";
  evidence: NSIGEvidence[];
}

export interface NSIGGeoRow {
  iso2: string;
  stories: number;
  mean_tone: number | null;
}

export interface NSIGMarketRow {
  keyword: string;
  question: string | null;
  implied_yes_pct: number | null;
  volume: number | null;
  liquidity: number | null;
  end_date: string | null;
  slug: string | null;
  source: string;
}

export interface NSIGPayload {
  status: "ok" | "empty" | "provider_unavailable";
  reason?: string | null;
  as_of: string | null;
  window_hours: number;
  lookback_hours: number;
  stories_scanned: number;
  stories_in_window: number;
  undated_stories: number;
  older_stories: number;
  coverage_truncated: boolean;
  coverage_note: string | null;
  trending: { rows: NSIGTrendRow[]; previous_window: boolean; note: string | null };
  /** Compact stories in the window; the trending board is aggregated from these in the UI. */
  window_stories?: NSIGWindowStory[];
  /** Previous-window mentions per ticker (all tickers), absent on older payloads. */
  previous_counts?: Record<string, number>;
  spikes: {
    status: "ok" | "warming";
    samples: number;
    required_samples: number;
    baseline_hours: number;
    spikes: number;
    rows: NSIGSpikeRow[];
    spark_hours: number;
    note?: string | null;
  };
  signals: { rows: NSIGSignal[] };
  geography: {
    rows: NSIGGeoRow[];
    geocoded_stories: number;
    total_stories: number;
    geocoded_share: number | null;
  };
  markets: {
    status: "ok" | "empty" | "provider_unavailable";
    rows: NSIGMarketRow[];
    keywords: string[];
    reason: string | null;
    note: string;
  };
  rows: NSIGTrendRow[];
  count: number;
}

interface CountryPoint {
  lon: number;
  lat: number;
  name: string;
}

/** ISO alpha-2 → centroid and name, built once from the bundled world geometry. */
function useCountryPoints(): Map<string, CountryPoint> {
  return useMemo(() => {
    const out = new Map<string, CountryPoint>();
    for (const country of worldCountries()) {
      const iso2 = countryKey(country, "iso2");
      const centroid = countryCentroid(country);
      if (!iso2 || !centroid) continue;
      out.set(iso2.toUpperCase(), {
        lon: centroid[0],
        lat: centroid[1],
        name: country.name,
      });
    }
    return out;
  }, []);
}

function fmtTone(tone: number | null): string {
  if (tone == null || !Number.isFinite(tone)) return "—";
  return `${tone > 0 ? "+" : ""}${tone.toFixed(2)}`;
}

function fmtSigned(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n > 0 ? `+${n}` : `${n}`;
}

function fmtNum(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toFixed(digits);
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

function TrendingView({ payload }: { payload: NSIGPayload }) {
  // The board is aggregated in the UI from the window stories with the shared feed aggregator.
  // Older payloads without window stories keep the backend ranking.
  const board = useMemo(
    () =>
      payload.window_stories
        ? trendingBoard(payload.window_stories, payload.previous_counts ?? null, BOARD_LIMIT)
        : payload.trending.rows,
    [payload],
  );
  const columns: DataGridColumn<NSIGTrendRow>[] = [
    {
      key: "symbol",
      header: "Ticker",
      width: "9%",
      sortable: true,
      render: (r) => <strong>{r.symbol}</strong>,
    },
    { key: "mentions", header: "Stories", align: "right", numeric: true, sortable: true },
    {
      key: "change",
      header: "Change",
      align: "right",
      numeric: true,
      sortable: true,
      render: (r) => <span className="tabular-nums">{fmtSigned(r.change)}</span>,
    },
    {
      key: "mean_tone",
      header: "Tone",
      align: "right",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.mean_tone ?? -Infinity,
      render: (r) => <span className="tabular-nums">{fmtTone(r.mean_tone)}</span>,
    },
    { key: "bullish", header: "Bullish", align: "right", numeric: true, sortable: true },
    { key: "bearish", header: "Bearish", align: "right", numeric: true, sortable: true },
    {
      key: "latest",
      header: "Latest headline",
      width: "46%",
      sortable: false,
      render: (r) => {
        const h = r.latest_headline;
        if (!h?.title) return "—";
        const label = h.publisher ? `${h.title} (${h.publisher})` : h.title;
        return h.url ? (
          <a href={h.url} target="_blank" rel="noreferrer noopener">
            {label}
          </a>
        ) : (
          label
        );
      },
    },
  ];
  const trend = payload.trending;
  const changeNote = payload.window_stories
    ? payload.previous_counts
      ? `Change compares with the previous ${payload.window_hours}h.`
      : "Change is not reported for this window."
    : `Change compares with the previous ${payload.window_hours}h.`;
  return (
    <>
      <p className="nsig-note">
        Tickers ranked by stories in the last {payload.window_hours}h, with the mean signed tone
        of each ticker's scored stories. A missing score is left out, never counted as zero.{" "}
        {trend.note ?? changeNote}
      </p>
      {board.length === 0 ? (
        <Empty
          title="No tickers in this window"
          body="No sourced story in the window names a ticker."
        />
      ) : (
        <DataGrid
          ariaLabel="Trending tickers from news mentions"
          columns={columns}
          rows={board}
          rowKey={(r) => r.symbol}
          defaultSortKey="mentions"
          defaultSortDir="descending"
        />
      )}
    </>
  );
}

function SpikesView({ payload }: { payload: NSIGPayload }) {
  const s = payload.spikes;
  if (s.status === "warming") {
    return (
      <div className="nsig-warming" role="status">
        <strong>Collecting baseline</strong>
        <p>
          {s.samples} of {s.required_samples} hours with stories. Spikes are not judged
          until the baseline is complete, so no volume alert is shown yet.
        </p>
        <progress
          value={s.samples}
          max={s.required_samples}
          aria-label="Baseline progress"
        />
      </div>
    );
  }
  const columns: DataGridColumn<NSIGSpikeRow>[] = [
    {
      key: "topic",
      header: "Topic",
      sortable: true,
      render: (r) => <strong>{r.topic}</strong>,
    },
    {
      key: "last_hour",
      header: "Last hour",
      align: "right",
      numeric: true,
      sortable: true,
    },
    {
      key: "baseline_mean",
      header: `Baseline (${s.baseline_hours}h)`,
      align: "right",
      numeric: true,
      sortable: true,
      render: (r) => <span className="tabular-nums">{fmtNum(r.baseline_mean)}</span>,
    },
    {
      key: "z_score",
      header: "z-score",
      align: "right",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.z_score ?? -Infinity,
      render: (r) => <span className="tabular-nums">{fmtNum(r.z_score)}</span>,
    },
    {
      key: "spike",
      header: "State",
      render: (r) =>
        r.spike ? <Pill tone="negative">Spike</Pill> : <Pill tone="neutral">Normal</Pill>,
    },
    {
      key: "sparkline",
      header: `Last ${s.spark_hours}h`,
      sortable: false,
      render: (r) => (
        <Sparkline
          values={r.sparkline}
          tone={r.spike ? "negative" : "neutral"}
          ariaLabel={`${r.topic} hourly stories`}
        />
      ),
    },
  ];
  return (
    <>
      <p className="nsig-note">
        A spike is a last-hour count at z of 3 or more with at least 3 stories, against an
        hourly baseline of {s.baseline_hours} hours (standard deviation floor 1 story).{" "}
        {s.spikes} spike{s.spikes === 1 ? "" : "s"} now.
      </p>
      {payload.coverage_note ? (
        <p className="nsig-note nsig-note--warn">{payload.coverage_note}</p>
      ) : null}
      {s.rows.length === 0 ? (
        <Empty
          title="No topic has enough stories"
          body="Topics need at least 3 stories in the lookback."
        />
      ) : (
        <DataGrid
          ariaLabel="Category volume against baseline"
          columns={columns}
          rows={s.rows}
          rowKey={(r) => r.topic}
          defaultSortKey="z_score"
          defaultSortDir="descending"
        />
      )}
    </>
  );
}

function SignalsView({ payload }: { payload: NSIGPayload }) {
  const columns: DataGridColumn<NSIGSignal>[] = [
    {
      key: "kind",
      header: "Type",
      render: (r) => (r.kind === "co_coverage" ? "Co-coverage" : "Corroborated"),
    },
    {
      key: "title",
      header: "Signal",
      render: (r) => {
        const first = r.evidence[0];
        const label = r.title ?? "—";
        return first?.url ? (
          <a href={first.url} target="_blank" rel="noreferrer noopener">
            {label}
          </a>
        ) : (
          label
        );
      },
    },
    {
      key: "symbols",
      header: "Tickers",
      render: (r) => (r.symbols.length ? r.symbols.join(", ") : "—"),
    },
    { key: "stories", header: "Stories", align: "right", numeric: true, sortable: true },
    {
      key: "strength",
      header: "Overlap",
      align: "right",
      render: (r) => (
        <span className="tabular-nums">
          {r.strength == null ? "—" : `${Math.round(r.strength * 100)}%`}
        </span>
      ),
    },
    {
      key: "severity",
      header: "Severity",
      render: (r) => (
        <Pill tone={r.severity === "high" ? "negative" : "neutral"}>
          {r.severity === "high" ? "High" : "Medium"}
        </Pill>
      ),
    },
  ];
  return (
    <>
      <p className="nsig-note">
        Co-coverage: two tickers named together in two or more stories. Overlap is the stories
        naming both divided by the stories naming either (Jaccard, full window). Corroborated:
        a story picked up by three or more publishers.
      </p>
      {payload.signals.rows.length === 0 ? (
        <Empty
          title="No cross-story signals"
          body="No ticker pair or corroborated story meets the thresholds in this window."
        />
      ) : (
        <DataGrid
          ariaLabel="Cross-story signals"
          columns={columns}
          rows={payload.signals.rows}
          rowKey={(r, i) => `${r.kind}-${i}`}
        />
      )}
    </>
  );
}

function GeographyView({ payload }: { payload: NSIGPayload }) {
  const points = useCountryPoints();
  const geo = payload.geography;
  const values = useMemo(() => {
    const out: Record<string, number> = {};
    for (const row of geo.rows) out[row.iso2] = row.stories;
    return out;
  }, [geo.rows]);
  const markers = useMemo<MapMarker[]>(() => {
    const out: MapMarker[] = [];
    for (const row of geo.rows) {
      const point = points.get(row.iso2);
      if (!point) continue;
      out.push({
        id: row.iso2,
        lat: point.lat,
        lon: point.lon,
        label: point.name,
        value: row.stories,
        detail: [`Stories: ${row.stories}`, `Mean tone: ${fmtTone(row.mean_tone)}`],
      });
    }
    return out;
  }, [geo.rows, points]);
  const share =
    geo.geocoded_share == null ? "—" : `${Math.round(geo.geocoded_share * 100)}%`;
  const columns: DataGridColumn<NSIGGeoRow>[] = [
    { key: "iso2", header: "Country", render: (r) => points.get(r.iso2)?.name ?? r.iso2 },
    { key: "stories", header: "Stories", align: "right", numeric: true, sortable: true },
    {
      key: "mean_tone",
      header: "Tone",
      align: "right",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.mean_tone ?? -Infinity,
      render: (r) => <span className="tabular-nums">{fmtTone(r.mean_tone)}</span>,
    },
  ];
  return (
    <>
      <WorldMap
        title="Stories by country"
        subtitle="Shading and bubbles: stories whose country field names the place. Colour is not tone here; see the table."
        values={values}
        keyBy="iso2"
        markers={markers}
        valueLabel="Stories"
        height={320}
        source="Awareness story leads (country field)"
        asOf={payload.as_of}
        exportName="news-geography"
        emptyText="No story in this window carries a country."
        testId="nsig-geo-map"
        note={`Geocoded ${geo.geocoded_stories} of ${geo.total_stories} stories (${share}). Stories without a country are not placed.`}
      />
      {geo.rows.length > 0 ? (
        <DataGrid
          ariaLabel="Stories by country"
          columns={columns}
          rows={geo.rows}
          rowKey={(r) => r.iso2}
        />
      ) : null}
    </>
  );
}

function MarketsView({ payload }: { payload: NSIGPayload }) {
  const m = payload.markets;
  const columns: DataGridColumn<NSIGMarketRow>[] = [
    { key: "keyword", header: "Ticker", render: (r) => <strong>{r.keyword}</strong> },
    { key: "question", header: "Market" },
    {
      key: "implied_yes_pct",
      header: "Implied Yes",
      align: "right",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.implied_yes_pct ?? -Infinity,
      render: (r) => (
        <span className="tabular-nums">
          {r.implied_yes_pct == null ? "—" : `${r.implied_yes_pct.toFixed(1)}%`}
        </span>
      ),
    },
    {
      key: "volume",
      header: "Volume (USD)",
      align: "right",
      numeric: true,
      sortable: true,
      render: (r) => <span className="tabular-nums">{formatCompact(r.volume)}</span>,
    },
    {
      key: "end_date",
      header: "Ends",
      render: (r) => (r.end_date ? r.end_date.slice(0, 10) : "—"),
    },
  ];
  return (
    <>
      <p className="nsig-note">{m.note}</p>
      {m.status === "ok" ? (
        <DataGrid
          ariaLabel="Prediction markets matched to tickers"
          columns={columns}
          rows={m.rows}
          rowKey={(r, i) => `${r.slug ?? i}`}
        />
      ) : m.status === "provider_unavailable" ? (
        <Empty
          title="Prediction markets unavailable"
          body={m.reason ?? "The Polymarket feed did not answer."}
        />
      ) : (
        <Empty
          title="No matching markets"
          body={m.reason ?? "No open market matched the trending tickers."}
        />
      )}
    </>
  );
}

export function NSIGPane({ code }: FunctionPaneProps) {
  const [hours, setHours] = usePersistentOption("nsig.hours", WINDOWS, 24);
  const [tab, setTab] = usePersistentOption<TabId>("nsig.tab", TABS, "trending");
  const params = useMemo(() => ({ hours, limit: 200 }), [hours]);
  // Live cadence comes from the function live policy (60 s, visible tab only), not a pane timer.
  const { state, data, error, refetch } = useFunction<NSIGPayload>({ code, params });

  const payload = data?.data;
  const status = payload?.status ?? data?.status;
  const asOf = payload?.as_of ?? null;

  const toolbar = (
    <div className="nsig-toolbar" role="toolbar" aria-label="News signal controls">
      <SegmentedControl
        label="Window"
        value={hours}
        options={WINDOWS.map((h) => ({ value: h, label: `${h}h` }))}
        onChange={setHours}
      />
      <FunctionControlGroup>
        <LoadStatePill state={state} status={status} />
      </FunctionControlGroup>
    </div>
  );

  let body: ReactNode;
  if (state === "error" && !payload) {
    body = (
      <Empty
        title="Signals unavailable"
        body={error instanceof Error ? error.message : "The request failed."}
      />
    );
  } else if (status === "provider_unavailable") {
    body = (
      <AwarenessUnavailable
        reason={payload?.reason ?? data?.reason}
        onRetry={refetch}
        subject="news signals"
      />
    );
  } else if (!payload) {
    body = <Empty title="Loading signals" body="Reading Awareness story leads." />;
  } else if (payload.stories_in_window === 0) {
    body = (
      <Empty
        title="No stories in this window"
        body={`No sourced story was published in the last ${hours}h. Widen the window to see signals.`}
      />
    );
  } else {
    body = (
      <>
        <div className="nsig-kpis" aria-label="Coverage">
          <span>
            Stories in window:{" "}
            <strong className="tabular-nums">{payload.stories_in_window}</strong>
          </span>
          <span>
            Scanned: <strong className="tabular-nums">{payload.stories_scanned}</strong>
          </span>
          {payload.undated_stories > 0 ? (
            <span>Undated (excluded): {payload.undated_stories}</span>
          ) : null}
        </div>
        <Tabs
          variant="segmented"
          ariaLabel="News signal views"
          active={tab}
          onChange={(id) => setTab(id as TabId)}
          items={TABS.map((id) => ({ id, label: TAB_LABEL[id] }))}
        />
        <div role="tabpanel" aria-label={TAB_LABEL[tab]} className="nsig-panel">
          {tab === "trending" ? <TrendingView payload={payload} /> : null}
          {tab === "spikes" ? <SpikesView payload={payload} /> : null}
          {tab === "signals" ? <SignalsView payload={payload} /> : null}
          {tab === "geography" ? <GeographyView payload={payload} /> : null}
          {tab === "markets" ? <MarketsView payload={payload} /> : null}
        </div>
      </>
    );
  }

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="News signals"
          subtitle={`Last ${hours}h, ${payload ? payload.stories_in_window : "—"} stories`}
        />
        <PaneBody>
          {toolbar}
          {body}
        </PaneBody>
        <PaneFooter>
          Source: Awareness story leads, 168-hour lookback. As of {fmtDate(asOf)}.
          {payload?.coverage_truncated
            ? " Story limit reached: counts are lower bounds."
            : ""}
        </PaneFooter>
      </Pane>
    </div>
  );
}
