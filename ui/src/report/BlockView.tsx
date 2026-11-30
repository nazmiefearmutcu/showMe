/**
 * Renders one report block on the canvas.
 *
 * Data blocks (table, chart, sparkline, price, fundamental) fetch their own data
 * through useFunction or the quote endpoint, so they refresh on the same live
 * policy as every other pane. Each one reports a BlockSnapshot upward: the source,
 * the as-of time and either the rows it showed or the reason it showed nothing.
 * The export and the print view read those snapshots, so the printed number is the
 * number on screen.
 *
 * Every live block also shows a freshness chip (LIVE, DEGRADED or STALE) with the
 * age of its as-of stamp, using the pane health rules. A value older than the
 * freshness window is marked "not current" and dimmed; it is never presented as the
 * current number. "Refresh all" on the toolbar bumps refreshKey, and each live block
 * re-runs its own bound call when the key changes.
 */
import { useEffect, useRef, useState } from "react";
import "@/styles/pane-health.css";
import { DataGrid, Sparkline, type DataGridColumn } from "@/design-system";
import { TimeSeriesChart, type TsPoint } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { fetchQuote, type QuoteSnapshot } from "@/lib/quotes";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { fundamentalCode, type Block, type OutlineEntry } from "./model";
import { parseMarkdown, type Span } from "./markdown";
import {
  cellText,
  extractRows,
  extractSeries,
  numericValue,
  pickFundamental,
  pickKeyStat,
  tableColumns,
  type ResultLike,
  type Row,
} from "./series";
import type { BlockSnapshot } from "./exportHtml";
import { BLOCK_TIER_LABEL, blockHealth, type BlockHealth } from "./blockHealth";
import "./BlockView.css";

export const QUOTE_REFRESH_MS = 15_000;
/** How often a block re-reads its as-of age, so a value visibly ages while on screen. */
export const AGE_TICK_MS = 5_000;

export interface BlockViewProps {
  block: Block;
  /** Headings of the whole report, used by a contents block. */
  outline?: OutlineEntry[];
  onSnapshot: (id: string, snapshot: BlockSnapshot) => void;
  /** Editing mode shows the block type and the binding; preview shows the content only. */
  preview?: boolean;
  /**
   * Changes each time the author asks to refresh every block. A live block re-runs its
   * own bound call when this value changes, and does nothing on first render.
   */
  refreshKey?: number;
}

/** "CODE · SYMBOL" for a bound block, or an empty label when unbound. */
export function sourceLabel(code: string, symbol: string): string {
  if (!code) return "";
  return symbol ? `${code} · ${symbol}` : code;
}

type LiveState = "idle" | "loading" | "ok" | "error" | "refreshing";

/**
 * Pure snapshot of a live function call. `bound` is false when the block names no
 * function; then nothing is fetched and the snapshot says so.
 */
export function liveSnapshot(args: {
  source: string;
  bound: boolean;
  state: LiveState;
  data?: (ResultLike & { fetched_at?: string; asOf?: string }) | undefined;
  error?: Error | null;
  field?: string;
  /** Chart and sparkline blocks need points; table blocks need rows only. */
  wantSeries?: boolean;
}): BlockSnapshot {
  const { source, bound, state, data, error, field = "", wantSeries = false } = args;
  if (!bound)
    return {
      source: "not bound",
      asOf: null,
      status: "unbound",
      reason: "Set a function code in the properties panel.",
    };
  const asOf = data?.fetched_at ?? data?.asOf ?? null;
  if (!data && (state === "idle" || state === "loading")) {
    return { source, asOf: null, status: "loading" };
  }
  if (state === "error" || (error && !data)) {
    return {
      source,
      asOf,
      status: "error",
      reason: error?.message ?? "The source did not answer.",
    };
  }
  if (!data) return { source, asOf: null, status: "loading" };
  const rows = extractRows(data);
  if (rows.length === 0) {
    return {
      source,
      asOf,
      status: "empty",
      reason: "The source returned no rows for these inputs.",
      rows: [],
    };
  }
  const series = wantSeries ? extractSeries(rows, field) : null;
  if (series && !series.ok) {
    return { source, asOf, status: "empty", reason: series.reason, rows };
  }
  const points: TsPoint[] | undefined =
    series && series.ok ? series.series.points : undefined;
  return { source, asOf, status: "ok", rows, points, values: points?.map((p) => p.v) };
}

export function BlockView({
  block,
  onSnapshot,
  outline = [],
  preview = false,
  refreshKey = 0,
}: BlockViewProps) {
  switch (block.type) {
    case "heading": {
      const Tag = `h${block.level}` as "h1" | "h2" | "h3";
      return <Tag className="rpt-h">{block.text || "Heading"}</Tag>;
    }
    case "text":
      return (
        <div className="rpt-prose">
          {block.markdown.trim() ? (
            <Markdown source={block.markdown} />
          ) : (
            <p className="rpt-muted">Empty text block.</p>
          )}
        </div>
      );
    case "table":
      return (
        <LiveTable block={block} onSnapshot={onSnapshot} refreshKey={refreshKey} />
      );
    case "chart":
      return (
        <LiveChart block={block} onSnapshot={onSnapshot} refreshKey={refreshKey} />
      );
    case "sparkline":
      return (
        <LiveSparkline block={block} onSnapshot={onSnapshot} refreshKey={refreshKey} />
      );
    case "stat":
      return (
        <div className="rpt-stat">
          <div className="rpt-stat__label">{block.label || "Label"}</div>
          <div className="rpt-stat__value">
            {block.value || "—"}
            {block.unit ? <span className="rpt-stat__unit"> {block.unit}</span> : null}
          </div>
          <div className="rpt-muted rpt-source">
            Entered by the author, not from a data source.
          </div>
        </div>
      );
    case "market":
      return (
        <LiveMarket block={block} onSnapshot={onSnapshot} refreshKey={refreshKey} />
      );
    case "fundamental":
      return (
        <LiveFundamental block={block} onSnapshot={onSnapshot} refreshKey={refreshKey} />
      );
    case "callout":
      return (
        <aside className={`rpt-callout rpt-callout--${block.tone}`}>
          <Markdown source={block.text} />
        </aside>
      );
    case "code":
      return (
        <pre className="rpt-code">
          <code>{block.text || " "}</code>
        </pre>
      );
    case "quote":
      return (
        <blockquote className="rpt-quote">
          <p>{block.text}</p>
          {block.attribution ? <footer>{block.attribution}</footer> : null}
        </blockquote>
      );
    case "list": {
      const items = block.items.map((item, i) => <li key={`${i}-${item}`}>{item}</li>);
      return block.ordered ? (
        <ol className="rpt-list">{items}</ol>
      ) : (
        <ul className="rpt-list">{items}</ul>
      );
    }
    case "image":
      return block.src ? (
        <figure className="rpt-figure">
          <img src={block.src} alt={block.alt} />
          {block.alt ? <figcaption>{block.alt}</figcaption> : null}
        </figure>
      ) : (
        <p className="rpt-muted">
          Image block: set an https address or add image data in the properties panel.
        </p>
      );
    case "divider":
      return <hr className="rpt-divider" />;
    case "toc":
      return (
        <nav className="rpt-toc" aria-label="Contents">
          <div className="rpt-toc__title">{block.title || "Contents"}</div>
          {outline.length === 0 ? (
            <p className="rpt-muted">
              No headings yet. Add a heading block and it appears here.
            </p>
          ) : (
            <ol>
              {outline.map((entry, i) => (
                <li
                  key={`${i}-${entry.text}`}
                  className={`rpt-toc__item rpt-toc__item--${entry.level}`}
                >
                  {entry.text}
                </li>
              ))}
            </ol>
          )}
        </nav>
      );
    case "pagebreak":
      return (
        <div
          className={preview ? "rpt-pagebreak rpt-pagebreak--preview" : "rpt-pagebreak"}
          role="separator"
          aria-label="Page break"
        >
          {preview ? null : "Page break"}
        </div>
      );
  }
}

/** Markdown subset rendered as React nodes. No innerHTML, so nothing in the text runs. */
export function Markdown({ source }: { source: string }) {
  const blocks = parseMarkdown(source);
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case "p":
            return (
              <p key={i}>
                <Spans spans={b.spans} />
              </p>
            );
          case "h": {
            const Tag = `h${b.level + 2}` as "h3" | "h4" | "h5";
            return (
              <Tag key={i}>
                <Spans spans={b.spans} />
              </Tag>
            );
          }
          case "ul":
            return (
              <ul key={i}>
                {b.items.map((it, j) => (
                  <li key={j}>
                    <Spans spans={it} />
                  </li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={i}>
                {b.items.map((it, j) => (
                  <li key={j}>
                    <Spans spans={it} />
                  </li>
                ))}
              </ol>
            );
        }
      })}
    </>
  );
}

function Spans({ spans }: { spans: Span[] }) {
  return (
    <>
      {spans.map((s, i) => {
        switch (s.kind) {
          case "text":
            return <span key={i}>{s.text}</span>;
          case "strong":
            return <strong key={i}>{s.text}</strong>;
          case "em":
            return <em key={i}>{s.text}</em>;
          case "code":
            return <code key={i}>{s.text}</code>;
          case "link":
            return s.href ? (
              <a key={i} href={s.href} target="_blank" rel="noopener noreferrer">
                {s.text}
              </a>
            ) : (
              <span key={i}>{s.text}</span>
            );
        }
      })}
    </>
  );
}

/** The freshness chip: the pane health tier, its age, and the same colours as the pane chip. */
function HealthChip({ health }: { health: BlockHealth }) {
  return (
    <span className="pane-health rpt-health" data-testid="rpt-health">
      <span
        className={`pane-health__chip pane-health__chip--${health.tier}`}
        data-tier={health.tier}
        title={health.summary}
      >
        <span aria-hidden className={`pane-health__dot pane-health__dot--${health.tier}`} />
        <span className="pane-health__age">
          {BLOCK_TIER_LABEL[health.tier]}
          {health.age ? ` · ${health.age}` : ""}
        </span>
      </span>
    </span>
  );
}

function SourceFooter({
  source,
  asOf,
  state,
  health,
}: {
  source: string;
  asOf: string | null | undefined;
  state?: string;
  health?: BlockHealth | null;
}) {
  const notes = [state, health?.stale ? "not current" : null].filter(Boolean).join(" · ");
  return (
    <div className="rpt-source rpt-muted">
      <span>Source: {source}</span>
      <span> · As of {asOf ? formatAsOf(asOf) : "not reported"}</span>
      {health ? <HealthChip health={health} /> : null}
      {notes ? <span> · {notes}</span> : null}
    </div>
  );
}

function StateNote({ text }: { text: string }) {
  return (
    <p className="rpt-state" role="status">
      {text}
    </p>
  );
}

/** Shown above a value that is older than the freshness window. */
function NotCurrentNote({ health }: { health: BlockHealth | null }) {
  if (!health?.stale) return null;
  return (
    <StateNote text="Not current: this value is older than the freshness window. It is kept for reference, not as the current number." />
  );
}

/** Current time, re-read every `intervalMs` so the as-of ages of visible blocks advance. */
function useNow(intervalMs: number): number {
  useVisibilityTick(intervalMs);
  return Date.now();
}

/**
 * Re-runs a block's own call when the report's refresh key changes. The first render
 * records the key and does nothing, so a block that mounts later does not fetch twice.
 */
function useRefreshOnKey(refreshKey: number, refetch: () => void) {
  const seen = useRef(refreshKey);
  useEffect(() => {
    if (seen.current === refreshKey) return;
    seen.current = refreshKey;
    refetch();
  }, [refreshKey, refetch]);
}

function useSnapshotReporter(
  id: string,
  snapshot: BlockSnapshot,
  onSnapshot: BlockViewProps["onSnapshot"],
) {
  const key = JSON.stringify(snapshot);
  useEffect(() => {
    onSnapshot(id, JSON.parse(key) as BlockSnapshot);
  }, [id, key, onSnapshot]);
}

function LiveTable({
  block,
  onSnapshot,
  refreshKey,
}: {
  block: Extract<Block, { type: "table" }>;
  onSnapshot: BlockViewProps["onSnapshot"];
  refreshKey: number;
}) {
  const bound = block.code.length > 0;
  const source = sourceLabel(block.code, block.symbol);
  const live = useFunction<unknown>({
    code: bound ? block.code : "RPT",
    symbol: block.symbol || undefined,
    enabled: bound,
  });
  useRefreshOnKey(refreshKey, live.refetch);
  const now = useNow(AGE_TICK_MS);
  const data = live.data as
    (ResultLike & { fetched_at?: string; asOf?: string }) | undefined;
  const snap = liveSnapshot({
    source,
    bound,
    state: live.state,
    data,
    error: live.error ?? null,
  });
  useSnapshotReporter(block.id, snap, onSnapshot);
  const health =
    bound && snap.status !== "loading"
      ? blockHealth(snap.asOf, snap.status === "ok", now)
      : null;
  const rows = snap.rows ?? [];
  const shown = rows.slice(0, block.maxRows);
  const columns: DataGridColumn<Row>[] = tableColumns(rows).map((key) => ({
    key,
    header: key,
    numeric: rows.some((r) => typeof r[key] === "number"),
    align: rows.some((r) => typeof r[key] === "number") ? "right" : "left",
    render: (row: Row) => cellText(row[key]),
  }));
  return (
    <div className="rpt-data">
      <div className="rpt-data__title">{block.title || "Table"}</div>
      {!bound ? (
        <StateNote text="Choose a function code in the properties panel to fill this table." />
      ) : null}
      {bound && snap.status === "loading" ? <StateNote text="Loading…" /> : null}
      {bound && snap.status === "error" ? (
        <StateNote text={`Unavailable: ${snap.reason ?? "the source did not answer"}`} />
      ) : null}
      {bound && snap.status === "empty" ? (
        <StateNote text={snap.reason ?? "No rows."} />
      ) : null}
      <NotCurrentNote health={health} />
      {snap.status === "ok" ? (
        <div className={health?.stale ? "rpt-stale" : undefined}>
          <DataGrid<Row>
            columns={columns}
            rows={shown}
            rowKey={(_, i) => i}
            density="compact"
            ariaLabel={block.title || "Report table"}
          />
        </div>
      ) : null}
      {bound ? (
        <SourceFooter
          source={source}
          asOf={snap.asOf}
          health={health}
          state={
            shown.length < rows.length
              ? `${shown.length} of ${rows.length} rows`
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

function LiveChart({
  block,
  onSnapshot,
  refreshKey,
}: {
  block: Extract<Block, { type: "chart" }>;
  onSnapshot: BlockViewProps["onSnapshot"];
  refreshKey: number;
}) {
  const bound = block.code.length > 0;
  const source = sourceLabel(block.code, block.symbol);
  const live = useFunction<unknown>({
    code: bound ? block.code : "RPT",
    symbol: block.symbol || undefined,
    enabled: bound,
  });
  useRefreshOnKey(refreshKey, live.refetch);
  const now = useNow(AGE_TICK_MS);
  const data = live.data as
    (ResultLike & { fetched_at?: string; asOf?: string }) | undefined;
  const snap = liveSnapshot({
    source,
    bound,
    state: live.state,
    data,
    error: live.error ?? null,
    field: block.field,
    wantSeries: true,
  });
  useSnapshotReporter(block.id, snap, onSnapshot);
  const health =
    bound && snap.status !== "loading"
      ? blockHealth(snap.asOf, snap.status === "ok", now)
      : null;
  const points = snap.points ?? [];
  return (
    <div className="rpt-data">
      {!bound ? (
        <StateNote text="Choose a function code in the properties panel to draw this chart." />
      ) : null}
      {bound && snap.status === "loading" ? <StateNote text="Loading…" /> : null}
      {bound && snap.status === "error" ? (
        <StateNote text={`Unavailable: ${snap.reason ?? "the source did not answer"}`} />
      ) : null}
      {bound && snap.status === "empty" ? (
        <StateNote text={snap.reason ?? "No points."} />
      ) : null}
      <NotCurrentNote health={health} />
      {snap.status === "ok" ? (
        <TimeSeriesChart
          series={[{ id: block.id, label: block.title || source, points }]}
          title={block.title || undefined}
          source={source}
          asOf={snap.asOf}
          exportName={`report-${block.id}`}
          height={260}
          testId={`rpt-chart-${block.id}`}
        />
      ) : null}
      {bound ? <SourceFooter source={source} asOf={snap.asOf} health={health} /> : null}
    </div>
  );
}

function LiveSparkline({
  block,
  onSnapshot,
  refreshKey,
}: {
  block: Extract<Block, { type: "sparkline" }>;
  onSnapshot: BlockViewProps["onSnapshot"];
  refreshKey: number;
}) {
  const bound = block.code.length > 0;
  const source = sourceLabel(block.code, block.symbol);
  const live = useFunction<unknown>({
    code: bound ? block.code : "RPT",
    symbol: block.symbol || undefined,
    enabled: bound,
  });
  useRefreshOnKey(refreshKey, live.refetch);
  const now = useNow(AGE_TICK_MS);
  const data = live.data as
    (ResultLike & { fetched_at?: string; asOf?: string }) | undefined;
  const snap = liveSnapshot({
    source,
    bound,
    state: live.state,
    data,
    error: live.error ?? null,
    field: block.field,
    wantSeries: true,
  });
  useSnapshotReporter(block.id, snap, onSnapshot);
  const health =
    bound && snap.status !== "loading"
      ? blockHealth(snap.asOf, snap.status === "ok", now)
      : null;
  const values = (snap.values ?? []).filter((v): v is number => v !== null);
  const gaps = (snap.values ?? []).length - values.length;
  return (
    <div className="rpt-data">
      <div className="rpt-data__title">{block.label || "Trend"}</div>
      {!bound ? <StateNote text="Choose a function code to draw this trend." /> : null}
      {bound && snap.status !== "ok" && snap.status !== "unbound" ? (
        <StateNote text={snap.reason ?? "Loading…"} />
      ) : null}
      <NotCurrentNote health={health} />
      {snap.status === "ok" && values.length >= 2 ? (
        <div className={health?.stale ? "rpt-stale" : undefined}>
          <Sparkline
            values={values}
            ariaLabel={`${block.label || "Trend"} sparkline`}
            width={240}
            height={40}
          />
        </div>
      ) : null}
      {snap.status === "ok" && values.length < 2 ? (
        <StateNote text="Not enough points to draw a trend." />
      ) : null}
      {bound ? (
        <SourceFooter
          source={source}
          asOf={snap.asOf}
          health={health}
          state={gaps > 0 ? `${gaps} gap(s) not drawn` : undefined}
        />
      ) : null}
    </div>
  );
}

function LiveMarket({
  block,
  onSnapshot,
  refreshKey,
}: {
  block: Extract<Block, { type: "market" }>;
  onSnapshot: BlockViewProps["onSnapshot"];
  refreshKey: number;
}) {
  const [quote, setQuote] = useState<QuoteSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const symbol = block.symbol;
  const runRef = useRef<(() => void) | null>(null);
  const now = useNow(AGE_TICK_MS);

  useEffect(() => {
    // A new symbol starts empty: the previous symbol's price must not stay on the
    // block while the new one loads, or fail to load, under the new title.
    setQuote(null);
    setError(null);
    if (!symbol) return;
    let cancelled = false;
    const run = () => {
      setLoading(true);
      fetchQuote(symbol)
        .then((q) => {
          if (cancelled) return;
          setQuote(q);
          setError(null);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : "quote unavailable");
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    runRef.current = run;
    run();
    const timer = window.setInterval(run, QUOTE_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      runRef.current = null;
    };
  }, [symbol]);

  // Refresh all asks the quote feed again without clearing the price on screen.
  const seenRefresh = useRef(refreshKey);
  useEffect(() => {
    if (seenRefresh.current === refreshKey) return;
    seenRefresh.current = refreshKey;
    runRef.current?.();
  }, [refreshKey]);

  const bound = symbol.length > 0;
  const price = quote ? numericValue(quote.last ?? quote.price) : null;
  const change = quote ? numericValue(quote.change_pct) : null;
  const usable = quote !== null && price !== null && error === null;
  const health =
    bound && quote && price !== null
      ? blockHealth(quote.fetched_at ?? null, usable, now)
      : null;
  const snap: BlockSnapshot = !bound
    ? {
        source: "QUOTE",
        asOf: null,
        status: "unbound",
        reason: "Set a symbol in the properties panel.",
      }
    : quote && price !== null
      ? {
          source: `QUOTE · ${quote.source || "quote"} · ${quote.symbol}`,
          asOf: quote.fetched_at ?? null,
          status: "ok",
          value: formatNumber(price),
          pairs: [
            [
              "Change",
              change === null ? "—" : `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`,
            ],
            ["Currency", quote.currency ?? "—"],
          ],
        }
      : {
          source: `QUOTE · ${symbol}`,
          asOf: null,
          status: error ? "error" : "loading",
          reason: error ?? undefined,
        };
  useSnapshotReporter(block.id, snap, onSnapshot);

  return (
    <div className="rpt-data rpt-market">
      <div className="rpt-data__title">{block.label || `${symbol || "Price"}`}</div>
      {!bound ? (
        <StateNote text="Set a symbol in the properties panel to show its price." />
      ) : null}
      {bound && !quote && !error ? (
        <StateNote text={loading ? "Loading…" : "Waiting for the first quote…"} />
      ) : null}
      {bound && error && !quote ? <StateNote text={`Unavailable: ${error}`} /> : null}
      <NotCurrentNote health={health} />
      {quote && price !== null ? (
        <div
          className={`rpt-stat__value${health?.stale ? " rpt-stale" : ""}`}
          aria-label={`${symbol} last price`}
        >
          {formatNumber(price)}
        </div>
      ) : null}
      {quote && change !== null ? (
        <div className={change >= 0 ? "rpt-pos" : "rpt-neg"}>
          {change >= 0 ? "+" : ""}
          {change.toFixed(2)}%
        </div>
      ) : null}
      {bound ? (
        <SourceFooter
          source={snap.source}
          asOf={snap.asOf}
          health={health}
          state={error && quote ? `refresh failed: ${error}` : undefined}
        />
      ) : null}
    </div>
  );
}

/** The as-of stamp a DES result carries inside its key statistics, when present. */
function keyStatsAsOf(result: ResultLike | undefined): string | null {
  const data = result?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const stats = (data as Row).key_stats;
  if (!stats || typeof stats !== "object" || Array.isArray(stats)) return null;
  const asOf = (stats as Row).as_of;
  return typeof asOf === "string" && asOf ? asOf : null;
}

/**
 * A fundamental block reads one value from its chosen source. FA gives filings ratios
 * (return_on_equity, gross_margin, current_ratio) and carries no price. DES gives the provider's
 * key statistics, which include price-based multiples such as priceToBook (P/B). The block names
 * its source, so the value, the source label and the as-of always come from the same call.
 */
function LiveFundamental({
  block,
  onSnapshot,
  refreshKey,
}: {
  block: Extract<Block, { type: "fundamental" }>;
  onSnapshot: BlockViewProps["onSnapshot"];
  refreshKey: number;
}) {
  const bound = block.symbol.length > 0;
  const code = fundamentalCode(block.source);
  const source = `${code} · ${block.symbol}`;
  const live = useFunction<unknown>({
    code,
    symbol: block.symbol || undefined,
    enabled: bound,
  });
  useRefreshOnKey(refreshKey, live.refetch);
  const now = useNow(AGE_TICK_MS);
  const data = live.data as (ResultLike & { fetched_at?: string; asOf?: string }) | undefined;
  const statsAsOf = keyStatsAsOf(data);
  const asOf = data?.fetched_at ?? data?.asOf ?? statsAsOf ?? null;
  const raw =
    data && block.field
      ? code === "DES"
        ? pickKeyStat(data, block.field)
        : pickFundamental(data, block.field)
      : null;
  const value = numericValue(raw);
  const text =
    value !== null ? formatNumber(value) : typeof raw === "string" && raw ? raw : null;
  const keyHint =
    code === "DES"
      ? "DES keys are statistics such as priceToBook (P/B), trailingPE or forwardPE."
      : "FA ratios are keys such as return_on_equity or gross_margin.";
  let snap: BlockSnapshot;
  if (!bound)
    snap = {
      source: code,
      asOf: null,
      status: "unbound",
      reason: "Set a symbol in the properties panel.",
    };
  else if (!data)
    snap = {
      source,
      asOf: null,
      status: live.state === "error" ? "error" : "loading",
      reason: live.error?.message,
    };
  else if (!block.field)
    snap = {
      source,
      asOf,
      status: "empty",
      reason: `Choose a field from the ${code} output in the properties panel.`,
    };
  else if (text === null)
    snap = {
      source,
      asOf,
      status: "empty",
      reason: `${code} did not return "${block.field}" for ${block.symbol}; nothing is filled in. ${keyHint}`,
    };
  else snap = { source, asOf, status: "ok", value: text };
  useSnapshotReporter(block.id, snap, onSnapshot);
  const health =
    bound && snap.status !== "loading" ? blockHealth(asOf, snap.status === "ok", now) : null;
  return (
    <div className="rpt-data">
      <div className="rpt-data__title">{block.label || block.field || "Fundamental"}</div>
      {!bound ? <StateNote text="Set a symbol in the properties panel." /> : null}
      {snap.status === "loading" ? <StateNote text="Loading…" /> : null}
      <NotCurrentNote health={health} />
      {snap.status === "ok" ? (
        <div className={`rpt-stat__value${health?.stale ? " rpt-stale" : ""}`}>
          {snap.value}
        </div>
      ) : null}
      {snap.status === "error" || snap.status === "empty" ? (
        <StateNote text={snap.reason ?? "No value."} />
      ) : null}
      {bound ? <SourceFooter source={source} asOf={asOf} health={health} /> : null}
    </div>
  );
}

/**
 * Display text for a live number. Values from one unit up keep four decimals; smaller
 * values keep six significant digits, so a sub-cent price shows its real value rather
 * than rounding to 0.0000.
 */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const options: Intl.NumberFormatOptions =
    Math.abs(value) >= 1 || value === 0
      ? { maximumFractionDigits: 4 }
      : { maximumSignificantDigits: 6 };
  return new Intl.NumberFormat("en-US", options).format(value);
}

export function formatAsOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}
