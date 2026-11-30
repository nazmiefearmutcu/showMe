/**
 * RV — Relative Valuation (peer multiples comp table).
 *
 * Body: a comp sheet over the target + peer set returned by the backend —
 * market cap, P/E, fwd P/E, P/B, P/S, EV/EBITDA, ROE, ROA, D/E, div yield
 * and the target's PE rank/percentile. A "Median (peer set, computed)" row
 * is derived client-side from the RETURNED rows (never fabricated) and each
 * metric's best value in the peer set is tinted (lowest for valuation
 * multiples / leverage, highest for returns and yield).
 *
 * Data honesty: when the provider is unavailable the backend returns a
 * single null row; the pane renders an explicit provider-unavailable state
 * listing the resolved peer set instead of an empty comp sheet.
 */
import { useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { SectorKpiDisclosure } from "./SectorKpis";
import { navigate } from "@/lib/router";
import { useWorkspace } from "@/lib/workspace";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";

interface ImpliedItem {
  multiple?: string;
  key?: string;
  implied_price?: number | null;
  inputs?: { target_multiple?: number; peer_median?: number };
}

interface ImpliedSkip {
  multiple?: string;
  reason?: string;
}

interface ImpliedBlock {
  price?: number | null;
  /** ISO code of the target quote currency (rv.py); null when the provider did not return one. */
  currency?: string | null;
  items?: ImpliedItem[];
  skipped?: ImpliedSkip[];
  average?: number | null;
  low?: number | null;
  high?: number | null;
  upside_pct?: number | null;
  peer_set?: string[];
  method?: string;
}

interface SentimentComponent {
  key?: string;
  label?: string;
  value?: number | null;
  base_weight?: number;
  effective_weight?: number | null;
  source?: string;
  reason?: string | null;
}

interface SentimentHeadline {
  id?: string;
  title?: string;
  publisher_name?: string | null;
  url?: string | null;
  published_at?: string | null;
  sentiment?: string | null;
  sentiment_score?: number | null;
  scoring_tier?: string | null;
}

interface SentimentBlock {
  status?: string;
  reason?: string | null;
  score?: number | null;
  label?: string | null;
  confidence_pct?: number | null;
  headline_count?: number;
  min_headlines?: number;
  components?: SentimentComponent[];
  tally?: { bullish?: number; neutral?: number; bearish?: number };
  /** Headlines the scorer gave no tone label; they are not counted as neutral. */
  unscored?: number;
  headlines?: SentimentHeadline[];
  as_of?: string | null;
  notes?: string[];
  weights_note?: string;
  return_21d_pct?: number | null;
}

const VIEW_OPTIONS = [
  { value: "implied", label: "Implied price" },
  { value: "sentiment", label: "Sentiment" },
] as const;

interface RVRow {
  symbol?: string;
  marketCap?: number | null;
  pe?: number | null;
  fwd_pe?: number | null;
  pb?: number | null;
  ps?: number | null;
  ev_ebitda?: number | null;
  roe?: number | null;
  roa?: number | null;
  debt_equity?: number | null;
  div_yield?: number | null;
  rank_pe?: number | null;
  percentile_pe?: number | null;
  is_target?: boolean;
  is_median_row?: boolean;
  source_mode?: string;
}

interface RVData {
  status?: string;
  rows?: RVRow[];
  peers?: string[];
  peer_source?: string;
  reason?: string;
  methodology?: string;
  field_dictionary?: Record<string, unknown>;
  implied_price?: ImpliedBlock | null;
  sentiment?: SentimentBlock | null;
}

type Better = "low" | "high";

interface MetricDef {
  key: keyof RVRow;
  header: string;
  better: Better;
  fmt: (v: unknown) => string;
}

const METRICS: MetricDef[] = [
  { key: "marketCap", header: "Mkt cap", better: "low", fmt: (v) => fmtCompact(v) },
  { key: "pe", header: "P/E", better: "low", fmt: (v) => fmtMult(v) },
  { key: "fwd_pe", header: "Fwd P/E", better: "low", fmt: (v) => fmtMult(v) },
  { key: "pb", header: "P/B", better: "low", fmt: (v) => fmtMult(v) },
  { key: "ps", header: "P/S", better: "low", fmt: (v) => fmtMult(v) },
  { key: "ev_ebitda", header: "EV/EBITDA", better: "low", fmt: (v) => fmtMult(v) },
  { key: "roe", header: "ROE", better: "high", fmt: (v) => fmtRatioPct(v) },
  { key: "roa", header: "ROA", better: "high", fmt: (v) => fmtRatioPct(v) },
  { key: "debt_equity", header: "D/E", better: "low", fmt: (v) => fmtDeRatio(v) },
  { key: "div_yield", header: "Div yld", better: "high", fmt: (v) => fmtYieldPct(v) },
];

const MEDIAN_LABEL = "Median (peer set, computed)";

export function RVPane({ code, symbol }: FunctionPaneProps) {
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY"]);
  // DES cross-link (B2): each comp-sheet ticker opens its profile.
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  // Peers draft is edited in the header; the list is applied on Enter or blur
  // so each keystroke does not refetch. Blank means the backend auto-resolves.
  const [peersDraft, setPeersDraft] = useState("");
  const [peersApplied, setPeersApplied] = useState("");
  const peerList = useMemo(() => parsePeerList(peersApplied), [peersApplied]);
  const { state, data, error, refetch } = useFunction<RVData>({
    code,
    symbol: effectiveSymbol,
    params: peerList.length ? { peers: peerList } : {},
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const rows: RVRow[] = useMemo(() => payload?.rows ?? [], [payload]);
  const status = payload?.status ?? "—";
  const providerDown =
    state === "ok" &&
    (status === "provider_unavailable" ||
      (rows.length === 1 && rows[0].source_mode === "provider_unavailable"));

  const target = rows.find((r) => r.is_target) ?? null;
  const medianRow = useMemo(() => computeMedianRow(rows), [rows]);
  const bestByMetric = useMemo(() => computeBestByMetric(rows), [rows]);
  // Panels below the comp table share one slot, chosen by a segmented control.
  const [view, setView] = useState<string>("implied");
  const cheapestPeer = useMemo(() => {
    const peers = rows.filter((r) => !r.is_target && finite(r.pe) != null);
    if (!peers.length) return null;
    return peers.reduce((a, b) => ((finite(a.pe) ?? Infinity) <= (finite(b.pe) ?? Infinity) ? a : b));
  }, [rows]);

  const COLS: DataGridColumn<RVRow>[] = useMemo(
    () => [
      {
        key: "symbol",
        header: "Symbol",
        width: 200,
        render: (r) => {
          if (r.is_median_row) {
            return <span style={medianLabelStyle}>{MEDIAN_LABEL}</span>;
          }
          const sym = r.symbol ?? "";
          return (
            <span>
              {sym ? (
                <button
                  type="button"
                  className="u-symbol-link"
                  style={monoStrongLinkStyle}
                  aria-label={`Open DES for ${sym}`}
                  title="Open DES"
                  onClick={() => {
                    setFocusedTarget("DES", sym);
                    navigate(`/symbol/${sym}/DES`);
                  }}
                >
                  {sym}
                </button>
              ) : (
                <span style={monoStrongStyle}>—</span>
              )}
              {r.is_target ? (
                <Pill tone="accent" variant="soft" withDot={false}>
                  target
                </Pill>
              ) : null}
            </span>
          );
        },
      },
      ...METRICS.map(
        (m): DataGridColumn<RVRow> => ({
          key: String(m.key),
          header: m.header,
          numeric: true,
          width: m.key === "marketCap" ? 116 : 96,
          render: (r) => {
            if (r.is_median_row) {
              return <span style={monoMedianStyle}>{m.fmt(r[m.key])}</span>;
            }
            const best = bestByMetric.get(String(m.key)) === r.symbol;
            return (
              <span
                className={best ? "rv-best" : undefined}
                style={best ? bestCellStyle : monoPrimaryStyle}
                title={
                  best
                    ? m.better === "low"
                      ? "Lowest in peer set"
                      : "Highest in peer set"
                    : undefined
                }
              >
                {m.fmt(r[m.key])}
              </span>
            );
          },
        }),
      ),
      {
        key: "rank_pe",
        header: "PE rank",
        numeric: true,
        width: 104,
        render: (r) =>
          r.is_median_row ? (
            <span style={monoMedianStyle}>—</span>
          ) : (
            <span style={monoMutedStyle}>
              {finite(r.rank_pe) != null
                ? `${finite(r.rank_pe)} · ${finite(r.percentile_pe)?.toFixed(0) ?? "—"}pct`
                : "—"}
            </span>
          ),
      },
      {
        key: "source_mode",
        header: "Source",
        width: 150,
        render: (r) =>
          r.is_median_row ? (
            <span style={monoMedianStyle}>computed</span>
          ) : r.source_mode ? (
            <Pill
              tone={
                (r.source_mode ?? "").includes("unavailable") ? "warn" : "muted"
              }
              variant="soft"
              withDot={false}
            >
              {r.source_mode}
            </Pill>
          ) : (
            <span className="u-text-mute">—</span>
          ),
      },
    ],
    [bestByMetric, setFocusedTarget],
  );

  const targetPeDeltaPct = useMemo(() => {
    const tpe = finite(target?.pe);
    const mpe = finite(medianRow.pe);
    if (tpe == null || mpe == null || mpe === 0) return null;
    return ((tpe - mpe) / mpe) * 100;
  }, [target, medianRow]);

  const tableRows: RVRow[] = useMemo(
    () => (rows.length ? [...rows, { ...medianRow, is_median_row: true }] : []),
    [rows, medianRow],
  );

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="RV needs an equity ticker." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
    <div className="u-grid-gap-8">
      <Skeleton height={56} />
      <Skeleton height={20} />
      <Skeleton height={20} />
      <Skeleton height={20} width="80%" />
    </div>
  ) : state === "error" ? (
    <Empty
      title="Function error"
      body={error?.message ?? "—"}
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : providerDown || rows.length === 0 ? (
    <Empty
      title="Provider unavailable"
      body={
        payload?.reason
          ? payload.reason
          : payload?.peers?.length
            ? `Peer set resolved (${payload.peers.join(", ")}) but multiples could not be fetched. Retry when the refdata provider recovers.`
            : "No peer multiples were returned for this symbol."
      }
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : (
    <div className="u-grid-gap-14">
      <section style={kpiGridStyle} aria-label="RV KPI ribbon">
        <StatCard
          label="Peer set"
          value={String(rows.length)}
          caption={payload?.peers?.slice(0, 4).join(" ") ?? "—"}
          tone="neutral"
        />
        <StatCard
          label="Target P/E"
          value={fmtMult(target?.pe)}
          caption={
            targetPeDeltaPct != null
              ? `${targetPeDeltaPct >= 0 ? "+" : ""}${targetPeDeltaPct.toFixed(1)}% VS MEDIAN`
              : "VS MEDIAN —"
          }
          tone={targetPeDeltaPct == null ? "neutral" : targetPeDeltaPct <= 0 ? "positive" : "negative"}
        />
        <StatCard
          label="PE percentile"
          value={finite(target?.percentile_pe) != null ? `${finite(target?.percentile_pe)?.toFixed(0)}th` : "—"}
          caption="LOWER = CHEAPER"
          tone="neutral"
        />
        <StatCard
          label="Cheapest peer"
          value={cheapestPeer?.symbol ?? "—"}
          caption={`P/E ${fmtMult(cheapestPeer?.pe)}`}
          tone="neutral"
        />
      </section>
      <DataGrid
        columns={COLS}
        rows={tableRows}
        rowKey={(r, i) => `${r.symbol ?? ""}-${r.is_median_row ? "med" : i}`}
        density="compact"
        ariaLabel="RV peer multiples comp table"
      />
      <section aria-label="RV valuation panels" className="u-grid-gap-8">
        <SegmentedControl
          label="VIEW"
          value={view}
          options={VIEW_OPTIONS}
          onChange={setView}
        />
        {view === "implied" ? (
          <ImpliedPricePanel block={payload?.implied_price ?? null} />
        ) : (
          <SentimentPanel block={payload?.sentiment ?? null} />
        )}
      </section>
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Relative Valuation — ${effectiveSymbol || ""}`}
          subtitle={`${effectiveSymbol || "—"} vs ${rows.filter((r) => !r.is_target).length} peers`}
          trailing={
            <FunctionControlGroup>
              <label className="portfolio-control-field" htmlFor={`rv-${code}-peers`}>
                <span>Peers</span>
                <input
                  id={`rv-${code}-peers`}
                  value={peersDraft}
                  placeholder="auto"
                  spellCheck={false}
                  onChange={(event) => setPeersDraft(event.target.value.toUpperCase())}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") setPeersApplied(peersDraft);
                  }}
                  onBlur={() => setPeersApplied(peersDraft)}
                  title="Comma-separated peer tickers (max 8). Blank uses the Finnhub or reference peer set."
                />
              </label>
              <Pill tone="muted" variant="soft" withDot={false}>
                {rows.length} names
              </Pill>
              <Pill
                tone={status === "ok" ? "positive" : "warn"}
                variant="soft"
              >
                {status === "ok" ? "live" : status}
              </Pill>
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>
          {body}
          {effectiveSymbol ? <SectorKpiDisclosure symbol={effectiveSymbol} /> : null}
        </PaneBody>
        <PaneFooter>
          <StatusSection
            label="sources"
            value={data?.sources?.join(", ") || "—"}
          />
          <StatusDivider />
          <StatusSection label="peers" value={payload?.peer_source ?? "—"} />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="rows" value={rows.length} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection label="median" value="computed" tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── derived rows ──────────────────────────────────────────────────── */

/** Median per metric across the RETURNED rows (client-side derivation). */
/** Implied target share price at each peer-median multiple, with the peer set listed. */
function ImpliedPricePanel({ block }: { block: ImpliedBlock | null }) {
  const items = useMemo(() => block?.items ?? [], [block]);
  const ccy = block?.currency ?? null;
  const cols: DataGridColumn<ImpliedItem>[] = useMemo(
    () => [
      {
        key: "multiple",
        header: "Multiple",
        width: 130,
        render: (r) => <span style={monoStrongStyle}>{r.multiple ?? "—"}</span>,
      },
      {
        key: "target",
        header: "Target",
        numeric: true,
        width: 110,
        render: (r) => <span style={monoPrimaryStyle}>{fmtMult(r.inputs?.target_multiple)}</span>,
      },
      {
        key: "peer",
        header: "Peer median",
        numeric: true,
        width: 130,
        render: (r) => <span style={monoPrimaryStyle}>{fmtMult(r.inputs?.peer_median)}</span>,
      },
      {
        key: "implied",
        header: "Implied price",
        numeric: true,
        width: 140,
        sortValue: (r) => r.implied_price ?? null,
        render: (r) => <span style={monoStrongStyle}>{fmtPrice(r.implied_price, ccy)}</span>,
      },
    ],
    [ccy],
  );
  const nothingComputed = items.length === 0 && (block?.skipped?.length ?? 0) === 0;
  if (!block || block.price == null || nothingComputed) {
    return (
      <Empty
        title="Implied price unavailable"
        body={
          block?.skipped?.[0]?.reason
            ? `No implied price: ${block.skipped[0].reason}.`
            : "The target share price or the peer multiples were not returned, so no implied price is computed."
        }
        icon="∅"
      />
    );
  }
  const upside = finite(block.upside_pct);
  return (
    <div className="u-grid-gap-8">
      <section style={kpiGridStyle} aria-label="RV implied price ribbon">
        <StatCard
          label="Average implied"
          value={fmtPrice(block.average, ccy)}
          caption={`VS PRICE ${fmtPrice(block.price, ccy)}`}
          tone={upside == null ? "neutral" : upside >= 0 ? "positive" : "negative"}
        />
        <StatCard
          label="Implied range"
          value={block.low != null && block.high != null ? `${fmtPrice(block.low, ccy)} to ${fmtPrice(block.high, ccy)}` : "—"}
          caption={`${items.length} MULTIPLE${items.length === 1 ? "" : "S"} USED`}
          tone="neutral"
        />
        <StatCard
          label="Upside"
          value={upside == null ? "—" : `${upside >= 0 ? "+" : ""}${upside.toFixed(1)}%`}
          caption="AVERAGE IMPLIED VS PRICE"
          tone={upside == null ? "neutral" : upside >= 0 ? "positive" : "negative"}
        />
      </section>
      {items.length > 0 ? (
        <DataGrid
          columns={cols}
          rows={items}
          rowKey={(r, i) => `${r.key ?? "m"}-${i}`}
          density="compact"
          ariaLabel="RV implied price by multiple"
          keyboardNavigable
        />
      ) : null}
      {block.skipped && block.skipped.length > 0 ? (
        <span className="u-text-mute" style={panelNoteStyle}>
          Not computed: {block.skipped.map((s) => `${s.multiple ?? "multiple"} (${s.reason ?? "missing input"})`).join("; ")}
        </span>
      ) : null}
      <span className="u-text-mute" style={panelNoteStyle}>
        Peer set: {block.peer_set && block.peer_set.length ? block.peer_set.join(", ") : "—"}. {block.method ?? ""}
      </span>
    </div>
  );
}

/** Per-ticker sentiment composite: weights shown, coverage threshold, headline tally. */
function SentimentPanel({ block }: { block: SentimentBlock | null }) {
  const components = useMemo(() => block?.components ?? [], [block]);
  const headlines = useMemo(() => block?.headlines ?? [], [block]);
  const componentCols: DataGridColumn<SentimentComponent>[] = useMemo(
    () => [
      {
        key: "component",
        header: "Component",
        width: 200,
        render: (r) => <span style={monoStrongStyle}>{r.label ?? r.key ?? "—"}</span>,
      },
      {
        key: "value",
        header: "Value",
        numeric: true,
        width: 96,
        render: (r) => <span style={monoPrimaryStyle}>{fmtSigned(r.value)}</span>,
      },
      {
        key: "base",
        header: "Base wt",
        numeric: true,
        width: 88,
        render: (r) => <span style={monoMutedStyle}>{fmtWeight(r.base_weight)}</span>,
      },
      {
        key: "effective",
        header: "Used wt",
        numeric: true,
        width: 96,
        render: (r) => <span style={monoMutedStyle}>{fmtWeight(r.effective_weight)}</span>,
      },
      {
        key: "source",
        header: "Source",
        width: 260,
        render: (r) =>
          r.value == null ? (
            <span className="u-text-mute">{r.reason ?? "No value"}</span>
          ) : (
            <span className="u-text-mute">{r.source ?? "—"}</span>
          ),
      },
    ],
    [],
  );
  const headlineCols: DataGridColumn<SentimentHeadline>[] = useMemo(
    () => [
      {
        key: "published",
        header: "Published",
        width: 130,
        render: (r) => (
          <span style={monoMutedStyle}>{String(r.published_at ?? "—").slice(0, 16).replace("T", " ")}</span>
        ),
      },
      {
        key: "publisher",
        header: "Source",
        width: 140,
        render: (r) => <span className="u-text-mute">{r.publisher_name ?? "—"}</span>,
      },
      {
        key: "title",
        header: "Headline",
        width: 360,
        render: (r) =>
          r.url && r.url.startsWith("https://") ? (
            <a href={r.url} target="_blank" rel="noopener noreferrer">
              {r.title ?? "Untitled"}
            </a>
          ) : (
            <span>{r.title ?? "Untitled"}</span>
          ),
      },
      {
        key: "score",
        header: "Score",
        numeric: true,
        width: 90,
        render: (r) => <span style={monoPrimaryStyle}>{fmtSigned(r.sentiment_score)}</span>,
      },
      {
        key: "tone",
        header: "Tone",
        width: 110,
        render: (r) =>
          r.sentiment ? (
            <Pill
              tone={r.sentiment === "positive" ? "positive" : r.sentiment === "negative" ? "negative" : "muted"}
              variant="soft"
              withDot={false}
            >
              {r.sentiment}
            </Pill>
          ) : (
            <span className="u-text-mute">not scored</span>
          ),
      },
      {
        key: "tier",
        header: "Scoring model",
        width: 200,
        render: (r) => <span className="u-text-mute">{r.scoring_tier ?? "not reported"}</span>,
      },
    ],
    [],
  );
  if (!block) {
    return (
      <Empty
        title="Sentiment unavailable"
        body="The sentiment inputs were not returned for this ticker."
        icon="∅"
      />
    );
  }
  const ok = block.status === "ok";
  const tally = block.tally ?? {};
  return (
    <div className="u-grid-gap-8">
      <section style={kpiGridStyle} aria-label="RV sentiment ribbon">
        <StatCard
          label="Composite"
          value={ok ? fmtSigned(block.score) : "—"}
          caption={
            ok
              ? `${(block.label ?? "neutral").toUpperCase()} · CONFIDENCE ${block.confidence_pct?.toFixed(0) ?? "—"}%`
              : "INSUFFICIENT COVERAGE"
          }
          tone={block.label === "bullish" ? "positive" : block.label === "bearish" ? "negative" : "neutral"}
        />
        <StatCard
          label="Headlines scored"
          value={String(block.headline_count ?? 0)}
          caption={`MINIMUM ${block.min_headlines ?? "—"}`}
          tone="neutral"
        />
        <StatCard
          label="Bullish / neutral / bearish"
          value={`${tally.bullish ?? 0} / ${tally.neutral ?? 0} / ${tally.bearish ?? 0}`}
          caption={`HEADLINE TONE TALLY · ${block.unscored ?? 0} UNSCORED`}
          tone="neutral"
        />
      </section>
      {!ok ? (
        <div role="note" style={panelNoteStyle}>
          {block.reason ?? "Not enough scored headlines for a composite."}
        </div>
      ) : null}
      <DataGrid
        columns={componentCols}
        rows={components}
        rowKey={(r, i) => `${r.key ?? "c"}-${i}`}
        density="compact"
        ariaLabel="RV sentiment components and weights"
      />
      {headlines.length > 0 ? (
        <DataGrid
          columns={headlineCols}
          rows={headlines}
          rowKey={(r, i) => `${r.id ?? "h"}-${i}`}
          density="compact"
          ariaLabel="RV scored headlines"
          keyboardNavigable
        />
      ) : null}
      <span className="u-text-mute" style={panelNoteStyle}>
        As of {block.as_of ? String(block.as_of).slice(0, 19).replace("T", " ") : "—"} UTC. {block.weights_note ?? ""}
        {(block.notes ?? []).length > 0 ? ` ${(block.notes ?? []).join(" ")}` : ""}
      </span>
    </div>
  );
}

/**
 * A share price with its currency. USD uses the $ sign; another ISO code is written as
 * a prefix (TRY 120.00). With no currency from the provider the bare number is shown,
 * never a guessed dollar sign.
 */
function fmtPrice(v: number | null | undefined, currency: string | null = null): string {
  const n = finite(v);
  if (n == null) return "—";
  const digits = n.toFixed(2);
  if (!currency) return digits;
  return currency === "USD" ? `$${digits}` : `${currency} ${digits}`;
}

function fmtSigned(v: number | null | undefined): string {
  const n = finite(v);
  if (n == null) return "—";
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
}

function fmtWeight(v: number | null | undefined): string {
  const n = finite(v);
  return n == null ? "—" : `${(n * 100).toFixed(0)}%`;
}

const panelNoteStyle: CSSProperties = { fontSize: "var(--font-size-sm)" };

function computeMedianRow(rows: RVRow[]): RVRow {
  const out: RVRow = { symbol: MEDIAN_LABEL };
  const writable = out as unknown as Record<string, unknown>;
  for (const m of METRICS) {
    const vals = rows
      .map((r) => finite(r[m.key]))
      .filter((v): v is number => v != null)
      .sort((a, b) => a - b);
    if (!vals.length) {
      writable[String(m.key)] = null;
      continue;
    }
    const mid = Math.floor(vals.length / 2);
    writable[String(m.key)] =
      vals.length % 2 === 1 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  }
  return out;
}

/** Best symbol per metric according to the metric direction. */
function computeBestByMetric(rows: RVRow[]): Map<string, string | undefined> {
  const best = new Map<string, string | undefined>();
  if (rows.length < 2) return best;
  for (const m of METRICS) {
    let bestSym: string | undefined;
    let bestVal: number | null = null;
    for (const r of rows) {
      const v = finite(r[m.key]);
      if (v == null || !r.symbol) continue;
      if (
        bestVal == null ||
        (m.better === "low" && v < bestVal) ||
        (m.better === "high" && v > bestVal)
      ) {
        bestVal = v;
        bestSym = r.symbol;
      }
    }
    best.set(String(m.key), bestSym);
  }
  return best;
}

/* ── formatting ────────────────────────────────────────────────────── */

function fmtMult(v: unknown): string {
  const n = finite(v);
  return n == null ? "—" : n.toFixed(2);
}

/** ROE/ROA are always fractions from the backend (0.25 = 25%); no magnitude guess. */
function fmtRatioPct(v: unknown): string {
  const n = finite(v);
  if (n == null) return "—";
  return `${(n * 100).toFixed(1)}%`;
}

/** Dividend yield is always a decimal fraction from the backend (0.0032 = 0.32%). */
function fmtYieldPct(v: unknown): string {
  const n = finite(v);
  if (n == null) return "—";
  return `${(n * 100).toFixed(2)}%`;
}

/** Debt/equity is a ratio from the backend (0.84 = 0.84x); shown as a multiple. */
function fmtDeRatio(v: unknown): string {
  return fmtMult(v);
}

/** Comma/space separated tickers from the Peers control; empty means auto-resolve. */
function parsePeerList(text: string): string[] {
  const tickers = text
    .split(/[\s,]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  return Array.from(new Set(tickers)).slice(0, 8);
}

function fmtCompact(v: unknown): string {
  if (v == null) return "—";
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function finite(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/* ── styles ────────────────────────────────────────────────────────── */

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const bestCellStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--positive)",
  fontWeight: 700,
  background: "var(--positive-soft)",
  borderRadius: "var(--radius-sm)",
  padding: "1px 4px",
};

const medianLabelStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontStyle: "italic",
  fontSize: "var(--font-size-xs)",
};

const monoMedianStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-mute)",
  fontStyle: "italic",
};

const monoStrongStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
};

/**
 * R2 — DES-link variant of {@link monoStrongStyle} with NO inline `color`:
 * the `.u-symbol-link` class owns the accent (+ hover underline).
 */
const monoStrongLinkStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontWeight: 600,
};

const monoPrimaryStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};

const monoMutedStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-mute)",
};
