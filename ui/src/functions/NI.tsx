/**
 * NI — News Index (topic presets) and CN — company news (symbol-bound), one pane.
 *
 * Both are Awareness-backed story lists (see awareness/StoryList). NI sends a `topic`
 * preset; CN requires the pane symbol and sends it as the instrument. Market/price
 * rows never appear here: CN is news only.
 *
 * NI adds the shared feed chrome (awareness/FeedChrome): sort, auto-refresh interval,
 * a new-story counter, the held-symbols filter, the critical banner, the headline ticker,
 * the feed summary and incremental loading. CN keeps the plain list.
 */
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Pane, PaneBody, PaneEmpty, PaneHeader } from "@/design-system";
import { useFunction, type UseFunctionResult } from "@/lib/useFunction";
import { NewsFrame } from "./awareness/NewsFrame";
import { NewsSidePanels } from "./awareness/NewsSidePanels";
import { hourOption } from "./awareness/format";
import type { NewsPayload, NewsRow } from "./awareness/news-types";
import { useFeedChrome } from "./awareness/FeedChrome";
import { SignalList } from "./awareness/SignalList";
import type { OpenRequest } from "./awareness/StoryList";
import { TickerStrip, useCriticalTicker } from "./awareness/TickerStrip";
import { useFeedRefresh, useFeedState } from "./awareness/useFeedState";
import { useProgressivePage } from "./awareness/useProgressivePage";
import type { Bookmarks } from "./awareness/bookmarks";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

export const TOPIC_PRESETS: readonly string[] = [
  "MACRO",
  "FED",
  "EARN",
  "CHIPS",
  "OIL",
  "BANKS",
  "TECH",
  "CRYPTO",
  "WAR",
  "M&A",
  "IPO",
];
const NI_HOURS: readonly number[] = [24, 48, 168];
/** Stories: one row per story (default). Wire: the raw wire, one row per article. */
const NI_VIEWS: readonly ("stories" | "wire")[] = ["stories", "wire"];
const CN_HOURS: readonly number[] = [24, 168, 720];
const CN_REFRESH_MS = 60_000;

export function NIPane({ code, symbol }: FunctionPaneProps) {
  const isCN = code === "CN";
  const sym = (symbol ?? "").trim().toUpperCase();
  if (isCN && !sym) {
    return (
      <div className="u-pane-host">
        <Pane>
          <PaneHeader code={code} title="Company news" subtitle="Symbol required" />
          <PaneBody>
            <PaneEmpty
              title="Pick a symbol"
              body="Company news is symbol-bound. Select a ticker to see its stories."
            />
          </PaneBody>
        </Pane>
      </div>
    );
  }
  return isCN ? <CNBody code={code} symbol={sym} /> : <NIBody code={code} />;
}

function NIBody({ code }: { code: string }) {
  const [topic, setTopic] = usePersistentOption("aw.ni.topic", TOPIC_PRESETS, "MACRO");
  const [hours, setHours] = usePersistentOption("aw.ni.hours", NI_HOURS, 48);
  const [view, setView] = usePersistentOption("aw.ni.view", NI_VIEWS, "stories");
  const [openReq, setOpenReq] = useState<OpenRequest | null>(null);
  const openStory = useCallback(
    (row: NewsRow) => setOpenReq({ id: row.id, nonce: Date.now() + Math.random() }),
    [],
  );
  const resetKey = `${topic}|${hours}|${view}`;
  const feed = useFeedState("aw.ni", resetKey);
  const params = useMemo(
    () => (view === "wire" ? { topic, hours, limit: feed.limit, view } : { topic, hours, limit: feed.limit }),
    [topic, hours, feed.limit, view],
  );
  // Ticker first: its request must not displace the pane request in the render order.
  const ticker = useCriticalTicker();
  const live = useFunction<NewsPayload>({ code, params });
  const { refetch } = live;
  // Load more keeps the rows on screen while the larger page loads (no skeleton, scroll kept).
  const { state, data, error, loadingMore } = useProgressivePage<NewsPayload>({
    state: live.state,
    data: live.data,
    error: live.error,
    resetKey,
    limit: feed.limit,
  });
  useFeedRefresh(refetch, feed.refreshPeriodMs);
  const rows: NewsRow[] = useMemo(() => data?.data?.rows ?? [], [data]);
  const headlines = useMemo(() => rows.map((r) => r.title).filter(Boolean), [rows]);
  const status = data?.data?.status ?? data?.status;
  const available = status !== "provider_unavailable" && state !== "error";
  const windowLabel = `${hours}h window`;
  const chrome = useFeedChrome({
    rawRows: rows,
    data,
    feed,
    resetKey,
    windowLabel,
    available,
    limit: feed.limit,
    loadingMore,
    onOpenStory: openStory,
  });
  const signals = data?.data?.signals ?? [];
  const signalsMeta = data?.data?.signals_meta;

  return (
    <NewsPaneFrame
      code={code}
      title="News index"
      subtitle={`${topic} preset`}
      subject="news"
      state={state}
      error={error}
      data={chrome.viewData}
      refetch={refetch}
      emptyBody={`Topic ${topic}, window ${hours}h.`}
      summary={chrome.summaryText}
      toolbarControls={
        <>
          <SegmentedControl
            label="Topic"
            value={topic}
            options={TOPIC_PRESETS}
            onChange={setTopic}
          />
          <SegmentedControl
            label="Window"
            value={hours}
            options={NI_HOURS.map(hourOption)}
            onChange={setHours}
          />
          <SegmentedControl
            label="View"
            value={view}
            options={NI_VIEWS.map((v) => ({ value: v, label: v === "wire" ? "Wire" : "Stories" }))}
            onChange={setView}
          />
        </>
      }
      feedControls={chrome.controls}
      afterToolbar={
        <>
          {chrome.banner}
          {available ? (
            <>
              <SignalList
                signals={signals}
                meta={signalsMeta}
                rows={rows}
                onOpen={openStory}
                loadedCount={rows.length}
              />
              {chrome.geo}
              {chrome.summary}
            </>
          ) : null}
        </>
      }
      ticker={<TickerStrip {...ticker} />}
      footerExtra={chrome.footer}
      bookmarks={chrome.bookmarks}
      sidePanels={available ? <NewsSidePanels headlines={headlines} /> : null}
      ariaLabel="News index stories"
      openRequest={openReq}
    />
  );
}

function CNBody({ code, symbol }: { code: string; symbol: string }) {
  const [hours, setHours] = usePersistentOption("aw.cn.hours", CN_HOURS, 168);
  const params = useMemo(() => ({ hours, limit: 50 }), [hours]);
  const { state, data, error, refetch } = useFunction<NewsPayload>({
    code,
    symbol,
    params,
  });
  useFeedRefresh(refetch, CN_REFRESH_MS);
  const rows: NewsRow[] = data?.data?.rows ?? [];

  return (
    <NewsPaneFrame
      code={code}
      symbol={symbol}
      title={`Company news — ${symbol}`}
      subtitle="Awareness news for the pane symbol"
      subject="company news"
      state={state}
      error={error}
      data={data}
      refetch={refetch}
      emptyBody={`No stories for ${symbol} in the last ${hours}h.`}
      summary={`${rows.length} stories for ${symbol} · ${hours}h`}
      toolbarControls={
        <SegmentedControl
          label="Window"
          value={hours}
          options={CN_HOURS.map(hourOption)}
          onChange={setHours}
        />
      }
      ariaLabel={`Company news for ${symbol}`}
    />
  );
}

interface NewsPaneFrameProps {
  code: string;
  symbol?: string;
  title: string;
  subtitle: string;
  subject: string;
  state: UseFunctionResult<NewsPayload>["state"];
  error: unknown;
  data: UseFunctionResult<NewsPayload>["data"];
  refetch: () => void;
  emptyBody: string;
  summary: string;
  toolbarControls: ReactNode;
  /** Feed controls row (sort, refresh, counters), placed under the pane filters. */
  feedControls?: ReactNode;
  /** Banner and summary, placed above the list when the provider answered. */
  afterToolbar?: ReactNode;
  /** Headline strip placed above the toolbar. */
  ticker?: ReactNode;
  footerExtra?: ReactNode;
  /** Reading-list state for the row Bookmark control (feed panes only). */
  bookmarks?: Bookmarks;
  /** Collapsed side panels under the list (prediction markets, sources). */
  sidePanels?: ReactNode;
  ariaLabel: string;
  openRequest?: OpenRequest | null;
}

function NewsPaneFrame(p: NewsPaneFrameProps) {
  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={p.code}
          title={p.title}
          subtitle={p.subtitle}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill
                state={p.state}
                status={p.data?.data?.status ?? p.data?.status}
              />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          {p.ticker}
          <NewsFrame
            code={p.code}
            symbol={p.symbol}
            subject={p.subject}
            state={p.state}
            error={p.error}
            data={p.data}
            onRetry={p.refetch}
            toolbar={
              <>
                <div className="aw-toolbar" role="toolbar" aria-label={`${p.code} filters`}>
                  {p.toolbarControls}
                </div>
                {p.feedControls}
                {p.afterToolbar}
              </>
            }
            emptyTitle="No stories match these filters"
            emptyBody={p.emptyBody}
            ariaLabel={p.ariaLabel}
            summary={p.summary}
            footerExtra={p.footerExtra}
            openRequest={p.openRequest}
            bookmarks={p.bookmarks}
          />
          {p.sidePanels}
        </PaneBody>
      </Pane>
    </div>
  );
}
