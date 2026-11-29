/**
 * Headline ticker: a continuous strip of critical stories from the last 6 hours.
 *
 * Fed by the NALRT function (awareness importance at 85 and up), refreshed every 60 s
 * while the pane is visible. It scrolls with a CSS transform, pauses on hover and focus,
 * and becomes a static, scrollable list under prefers-reduced-motion. Only rows with a
 * real publisher and a parseable timestamp are shown. With nothing critical it says so.
 *
 * The data hook (`useCriticalTicker`) is called by the pane before the pane's own request,
 * so the ticker never displaces the pane's request in the render order.
 */
import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import { useFunction, type UseFunctionResult } from "@/lib/useFunction";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { hhmmUtc } from "./format";
import { CRITICAL_IMPORTANCE } from "./feed-model";
import { openArticle, safeArticleUrl } from "./StoryRow";
import type { NewsPayload, NewsRow } from "./news-types";

export const TICKER_REFRESH_MS = 60_000;
export const TICKER_HOURS = 6;

/** Rows the ticker can show: a publisher, a parseable time and a critical importance. */
export function tickerItems(rows: readonly NewsRow[]): NewsRow[] {
  return rows.filter(
    (r) =>
      typeof r.publisher === "string" &&
      r.publisher.trim() !== "" &&
      Number.isFinite(Date.parse(r.published_at)) &&
      typeof r.importance === "number" &&
      r.importance >= CRITICAL_IMPORTANCE,
  );
}

export interface CriticalTicker {
  state: UseFunctionResult<NewsPayload>["state"];
  items: NewsRow[];
}

/**
 * The ticker's request. The importance floor is sent to the server (not only applied in
 * the browser) so NALRT's row limit is spent on critical stories, not on the 70-84 band
 * that would otherwise push critical stories out of the page. The window is NALRT's
 * default `hours` (6), which equals TICKER_HOURS.
 */
export const TICKER_PARAMS = {
  min_importance: CRITICAL_IMPORTANCE,
  limit: 50,
} as const;

/** NALRT critical stories for the ticker, refreshed every 60 s while visible. */
export function useCriticalTicker(): CriticalTicker {
  const { state, data, refetch } = useFunction<NewsPayload>({
    code: "NALRT",
    params: TICKER_PARAMS,
  });
  const tick = useVisibilityTick(TICKER_REFRESH_MS);
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });
  useEffect(() => {
    if (tick > 0) refetchRef.current();
  }, [tick]);
  const items = useMemo(() => tickerItems(data?.data?.rows ?? []), [data]);
  return { state, items };
}

export function TickerStrip({ state, items }: CriticalTicker) {
  const label = `Critical headlines, last ${TICKER_HOURS} hours`;

  if (state === "loading" || state === "idle") {
    return (
      <div className="aw-ticker aw-ticker--quiet" role="status" aria-label={label}>
        Loading critical headlines
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="aw-ticker aw-ticker--quiet" role="status" aria-label={label}>
        No critical headlines in the last {TICKER_HOURS} hours.
      </div>
    );
  }

  const duration = Math.max(24, items.length * 7);
  return (
    <div className="aw-ticker" role="region" aria-label={label}>
      <div
        className="aw-ticker__track"
        style={{ "--aw-ticker-duration": `${duration}s` } as CSSProperties}
      >
        {items.map((row) => (
          <TickerItem key={row.id} row={row} />
        ))}
        {/* Duplicate run for a seamless loop; hidden from assistive tech and under reduced motion. */}
        <span className="aw-ticker__dup" aria-hidden="true">
          {items.map((row) => (
            <TickerItem key={`dup-${row.id}`} row={row} duplicate />
          ))}
        </span>
      </div>
    </div>
  );
}

function TickerItem({ row, duplicate = false }: { row: NewsRow; duplicate?: boolean }) {
  const url = safeArticleUrl(row.url) ?? safeArticleUrl(row.link);
  return (
    <button
      type="button"
      className="aw-ticker__item"
      tabIndex={duplicate ? -1 : undefined}
      disabled={!url}
      title={`${row.publisher}, ${hhmmUtc(row.published_at)} UTC`}
      onClick={() => openArticle(url)}
    >
      <span className="aw-ticker__meta">
        {row.publisher} {hhmmUtc(row.published_at)}
      </span>{" "}
      <span className="aw-ticker__title">{row.title}</span>
    </button>
  );
}
