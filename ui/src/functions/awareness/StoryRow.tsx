import { useState, type ReactNode } from "react";
import { copyTextToClipboard } from "@/design-system/clipboard";
import { relativeTimeLabel } from "@/lib/time";
import { useFunction } from "@/lib/useFunction";
import { useWorkspace } from "@/lib/workspace";
import { EntityChip } from "./EntityChip";
import { articleMarkdown, markdownFilename, saveTextFile } from "./article-actions";
import { ImportanceMeter } from "./ImportanceMeter";
import { PriorityChip } from "./PriorityChip";
import { QualityPill } from "./QualityPill";
import { SentimentChip } from "./SentimentChip";
import { TickerActionMenu } from "./TickerActionMenu";
import { TierBadge } from "./TierBadge";
import { cleanTickers } from "./ticker-actions-model";
import { VelocityChip } from "./VelocityChip";
import { useBookmarks, type Bookmarks } from "./bookmarks";
import { rowPlacement } from "./feed-geo";
import { hhmmUtc } from "./format";
import { useMonitors, watchColorVar } from "./monitors";
import type { NewsPayload, NewsRow, StoryItem } from "./news-types";

const ASSET_OR_PLACE = new Set(["equity", "crypto", "fx", "commodity", "index", "country"]);

const CONTENT_BADGES = new Set([
  "analysis",
  "opinion",
  "official",
  "press_release",
  "social",
]);

export interface StoryRowProps {
  row: NewsRow;
  /** Pane code used to fetch story detail on expand (TOP, NI, CN, NSE, NALRT). */
  code: string;
  symbol?: string;
  nowMs?: number;
  /** Open the story drawer for this row. */
  onOpenDrawer?: (row: NewsRow) => void;
  /** Add a filter from a country/topic chip. */
  onFilter?: (kind: "country" | "topic", value: string) => void;
  /** Extra meta node rendered before the sentiment chip (e.g. NALRT severity). */
  leading?: ReactNode;
  /** Pane-level row index used for keyboard focus. */
  index?: number;
  /** Reading direction for headline and summary; "auto" lets the browser decide per string. */
  direction?: ReadingDirection;
  /** Filter the host list to one ticker. Omit when the host cannot filter. */
  onFilterSymbol?: (symbol: string) => void;
  /** Reading-list state; when given, the row shows the Bookmark control. */
  bookmarks?: Bookmarks;
}

export type ReadingDirection = "auto" | "ltr" | "rtl";

/** Other-source titles shown inline in the expander before "Show all". */
export const SOURCE_PREVIEW_COUNT = 2;

/**
 * A feed-supplied article URL that is safe to open: only http and https. Anything else
 * (javascript:, data:, relative or malformed) is null and its control is disabled.
 */
export function safeArticleUrl(url: string | null | undefined): string | null {
  const text = (url ?? "").trim();
  if (!text) return null;
  try {
    const parsed = new URL(text);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? text : null;
  } catch {
    return null;
  }
}

export function openArticle(url: string | null | undefined) {
  const safe = safeArticleUrl(url);
  if (!safe) return;
  window.open(safe, "_blank", "noopener,noreferrer");
}

export function StoryRow({
  row,
  code,
  symbol,
  nowMs,
  onOpenDrawer,
  onFilter,
  leading,
  index,
  direction = "auto",
  onFilterSymbol,
  bookmarks: sharedBookmarks,
}: StoryRowProps) {
  const [expanded, setExpanded] = useState(false);
  // The expander opens on a short preview; "Show all" reveals the full list. Collapsing resets it.
  const [showAllSources, setShowAllSources] = useState(false);
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  const url = safeArticleUrl(row.url) ?? safeArticleUrl(row.link);
  const rel = relativeTimeLabel(row.published_at, nowMs) ?? "";
  const abs = hhmmUtc(row.published_at);
  const body = row.excerpt ?? row.summary ?? "";
  const extraSources = Math.max(0, (row.story_size ?? 1) - 1);
  const showBadge = row.content_type && CONTENT_BADGES.has(row.content_type);
  const showLang = row.language && row.language !== "en";
  const sentimentModel = row.sentiment_model ?? null;
  // One reading list per feed when the host passes it, otherwise this row's own.
  const ownBookmarks = useBookmarks();
  const bookmarks = sharedBookmarks ?? ownBookmarks;
  const saved = bookmarks.isSaved(row);
  // Keyword watches: a matching row gets a colour stripe in the colour of its first watch.
  const monitors = useMonitors();
  const watchHits = monitors.hitsFor(row.id);
  const watchLabel = watchHits.map((h) => h.label).join(", ");

  // The detail call is keyed by the row id (the lead item): awareness answers /news/{id}
  // directly, while a story hash only resolves through the 720 h /stories window.
  const story = useFunction<NewsPayload>({
    code,
    symbol,
    params: { story_id: row.id },
    enabled: expanded && Boolean(row.story_id),
  });
  const detailItems: StoryItem[] = story.data?.data?.story?.items ?? [];
  // Alternate headlines: the other publishers' items for this story. The lead is already the row itself.
  const alternates: StoryItem[] = detailItems.filter((it) => it.id !== row.id);

  const label = `${row.publisher}, ${rel} ago: ${row.title}`;
  // Geo dot: only for a story the feed places (a country it names or its own coordinates).
  // Nothing is shown for an unplaced story, so the dot never implies a guessed location.
  const place = rowPlacement(row);
  const placeNames = place.countries.map((c) => c.name);
  const placeLabel =
    placeNames.length > 0
      ? `Located: ${placeNames.slice(0, 3).join(", ")}`
      : place.point
        ? "Located at coordinates"
        : null;

  // One chip per entity: tickers/assets and countries come from the salient `symbols` /
  // `countries` lists; `entities` only adds what those cannot show (central banks, people).
  const chipSymbols = Array.from(new Set(row.symbols));
  const chipCountries = Array.from(new Set(row.countries));
  const covered = new Set<string>([...chipSymbols, ...chipCountries]);
  const seenEntity = new Set<string>();
  const chipEntities = row.entities.filter((e) => {
    if (!e.id || covered.has(e.id) || ASSET_OR_PLACE.has(e.type ?? "")) return false;
    if (seenEntity.has(e.id)) return false;
    seenEntity.add(e.id);
    return true;
  });

  return (
    <article
      className="aw-row"
      aria-label={label}
      data-row-index={index}
      data-watch-hits={watchHits.length}
      title={watchHits.length > 0 ? `Watch: ${watchLabel}` : undefined}
      style={
        watchHits.length > 0
          ? { boxShadow: `inset 3px 0 0 ${watchColorVar(watchHits[0].color)}` }
          : undefined
      }
      tabIndex={-1}
      onClick={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest("button, a, input, select")) return;
        onOpenDrawer?.(row);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target === e.currentTarget) onOpenDrawer?.(row);
      }}
    >
      <div className="aw-row__meta">
        <span className="aw-row__publisher">{row.publisher}</span>
        <TierBadge tier={row.publisher_tier} />
        {showBadge ? <span className="aw-row__badge">{row.content_type}</span> : null}
        {showLang ? <span className="aw-row__badge">{row.language}</span> : null}
        <span className="aw-row__time" title={`${abs} UTC`}>
          {rel ? `${rel} ago` : ""} <span className="aw-mono">{abs} UTC</span>
        </span>
        {row.is_paywalled ? (
          <span className="aw-row__lock" role="img" aria-label="Paywalled at source">
            {"\u{1F512}"}
          </span>
        ) : null}
        {placeLabel ? (
          <span
            className="aw-geo-dot"
            role="img"
            aria-label={placeLabel}
            title={placeLabel}
          />
        ) : null}
        <span className="aw-row__spacer" />
        {leading}
        {leading ? null : <PriorityChip importance={row.importance} />}
        <ImportanceMeter importance={row.importance} />
        <SentimentChip
          score={row.sentiment_score}
          confidence={row.sentiment_confidence}
          model={sentimentModel}
          label={row.sentiment}
        />
        <QualityPill
          label={row.quality_label}
          score={row.quality_score}
          reasons={row.quality_reasons}
        />
        <TickerActionMenu
          symbols={cleanTickers([...(row.symbols ?? [])])}
          articleUrl={url}
          onFilterSymbol={onFilterSymbol}
          storyLabel={row.title}
        />
        <button
          type="button"
          className="aw-row__bookmark"
          aria-pressed={saved}
          aria-label={saved ? "Remove bookmark" : "Bookmark story"}
          title={url ? (saved ? "Remove from reading list" : "Save to reading list") : "This story has no web link to bookmark"}
          disabled={!url || !bookmarks.loaded}
          onClick={() => void bookmarks.toggle(row)}
        >
          {saved ? "\u2605" : "\u2606"}
        </button>
        <button
          type="button"
          className="aw-row__open"
          aria-label="Copy headline"
          title="Copy headline"
          onClick={() => copyTextToClipboard(row.title)}
        >
          {"\u2398"}
        </button>
        <button
          type="button"
          className="aw-row__open"
          aria-label="Save as Markdown"
          title="Save as Markdown"
          onClick={() => saveTextFile(markdownFilename(row), articleMarkdown(row))}
        >
          {"\u2193"}
        </button>
        <button
          type="button"
          className="aw-row__open"
          aria-label={`Open article at ${row.publisher}`}
          title="Open article"
          disabled={!url}
          onClick={() => openArticle(url)}
        >
          {"\u2197"}
        </button>
      </div>
      <button
        type="button"
        className="aw-row__headline"
        dir={direction}
        title={row.title}
        onClick={() => openArticle(url)}
        disabled={!url}
      >
        {row.title}
      </button>
      {body ? (
        <p className="aw-row__summary" dir={direction}>
          {body}
        </p>
      ) : null}
      <div className="aw-row__chips">
        {chipSymbols.map((s) => (
          <EntityChip
            key={`sym-${s}`}
            kind="symbol"
            label={s}
            onClick={() => setFocusedTarget("DES", s)}
          />
        ))}
        {chipEntities.map((e) => (
          <EntityChip
            key={`ent-${e.type}-${e.id}`}
            kind="entity"
            label={e.name ?? e.id}
            title={`${e.type} ${e.id}`}
            onClick={
              e.type === "equity" && e.id ? () => setFocusedTarget("DES", e.id) : undefined
            }
          />
        ))}
        {chipCountries.map((c) => (
          <EntityChip
            key={`cty-${c}`}
            kind="country"
            label={c}
            onClick={onFilter ? () => onFilter("country", c) : undefined}
          />
        ))}
        {row.topics.map((t) => (
          <EntityChip
            key={`top-${t}`}
            kind="topic"
            label={t}
            onClick={onFilter ? () => onFilter("topic", t) : undefined}
          />
        ))}
        <span className="aw-row__spacer" />
        <VelocityChip velocity={row.velocity} />
        {extraSources > 0 ? (
          <button
            type="button"
            className="aw-row__more"
            aria-expanded={expanded}
            onClick={() => {
              if (expanded) setShowAllSources(false);
              setExpanded(!expanded);
            }}
          >
            +{extraSources} sources {expanded ? "\u25B4" : "\u25BE"}
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div
          className="aw-corro"
          role="group"
          aria-label={`Other sources for ${row.title}`}
        >
          {!row.story_id ? (
            <div className="aw-corro__loading">No story group for this item.</div>
          ) : story.state === "loading" || story.state === "idle" ? (
            <div className="aw-corro__loading">Loading sources</div>
          ) : story.state === "error" ? (
            <div className="aw-corro__loading">Could not load the other sources.</div>
          ) : alternates.length === 0 ? (
            <div className="aw-corro__loading">
              No other sources returned for this story.
            </div>
          ) : (
            <>
              {(showAllSources ? alternates : alternates.slice(0, SOURCE_PREVIEW_COUNT)).map(
                (it) => {
                  const itemUrl = safeArticleUrl(it.url);
                  return (
                    <div key={it.id} className="aw-corro__row">
                      <span className="aw-mono">{hhmmUtc(it.published_at)}</span>
                      <TierBadge tier={it.publisher_tier} />
                      <span className="aw-corro__pub">{it.publisher_name}</span>
                      <span className="aw-corro__title" title={it.title}>
                        {it.title}
                      </span>
                      <button
                        type="button"
                        className="aw-row__open"
                        aria-label={`Open article at ${it.publisher_name}`}
                        disabled={!itemUrl}
                        onClick={() => openArticle(itemUrl)}
                      >
                        {"\u2197"}
                      </button>
                    </div>
                  );
                },
              )}
              {alternates.length > SOURCE_PREVIEW_COUNT ? (
                <button
                  type="button"
                  className="aw-link aw-linkbtn aw-corro__more"
                  aria-expanded={showAllSources}
                  onClick={() => setShowAllSources((v) => !v)}
                >
                  {showAllSources
                    ? "Show fewer sources"
                    : `Show all ${alternates.length} sources`}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </article>
  );
}
