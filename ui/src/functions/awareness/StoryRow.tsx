import { Markdown } from "@/design-system/Markdown";
import { useState, type ReactNode } from "react";
import { copyTextToClipboard } from "@/design-system/clipboard";
import { relativeTimeLabel } from "@/lib/time";
import { useFunction } from "@/lib/useFunction";
import { useWorkspace } from "@/lib/workspace";
import "@/styles/awareness-news.css";
import { EntityChip } from "./EntityChip";
import { articleMarkdown, markdownFilename, saveTextFile } from "./article-actions";
import { ImportanceMeter } from "./ImportanceMeter";
import { PriorityChip } from "./PriorityChip";
import { QualityPill } from "./QualityPill";
import { SentimentChip } from "./SentimentChip";
import { SubstanceBadge } from "./SubstanceBadge";
import { TierBadge } from "./TierBadge";
import {
  hhmmUtc,
  relevanceTag,
  resolveNewsBody,
  rowCorroborationLabel,
  whyShownParts,
  type NewsBody,
} from "./format";
import { TickerActionMenu } from "./TickerActionMenu";
import { cleanTickers } from "./ticker-actions-model";
import { VelocityChip } from "./VelocityChip";
import { useBookmarks, type Bookmarks } from "./bookmarks";
import { rowPlacement } from "./feed-geo";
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

/**
 * The body of a news row: the row's own text, or a `display_summary` with its
 * attribution ("Summary from <publisher>"). The publisher links only for http(s).
 * Renders nothing for a headline-only row.
 */
export function NewsBodyBlock({
  body,
  maxChars,
  dir,
  markdown = false,
  testId,
}: {
  body: NewsBody | null;
  maxChars?: number;
  /** Reading direction of the text ("auto" lets the browser decide per string). */
  dir?: ReadingDirection;
  /** Render the text through the themed Markdown renderer (emphasis, code; raw HTML stays literal). */
  markdown?: boolean;
  testId?: string;
}) {
  if (!body) return null;
  const text = maxChars ? body.text.slice(0, maxChars) : body.text;
  const textBlock = markdown ? (
    <div className="aw-row__summary" dir={dir} data-testid={testId}>
      <Markdown source={text} />
    </div>
  ) : (
    <p className="aw-row__summary" dir={dir} data-testid={testId}>
      {text}
    </p>
  );
  if (body.kind === "own") {
    return textBlock;
  }
  const pubUrl = safeArticleUrl(body.publisherUrl);
  return (
    <div>
      {textBlock}
      <span className="aw-row__attr">
        Summary from{" "}
        {pubUrl ? (
          <a
            className="aw-row__attr-link"
            href={pubUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {body.publisher}
          </a>
        ) : (
          body.publisher
        )}
        {body.suffix}
      </span>
    </div>
  );
}

/** "why shown: tier3 +28 · relevance +19 · ..." from the signed quality components. */
export function WhyShown({ reasons }: { reasons: string[] | null | undefined }) {
  const parts = whyShownParts(reasons);
  if (parts.length === 0) return null;
  return (
    <p className="aw-why-line">
      why shown: {parts.map((p) => p.text).join(" · ")}
    </p>
  );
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
  const extraSources = Math.max(0, (row.story_size ?? 1) - 1);
  const showBadge = row.content_type && CONTENT_BADGES.has(row.content_type);
  const showLang = row.language && row.language !== "en";
  const sentimentModel = row.sentiment_model ?? null;
  const body = resolveNewsBody(row);
  // "N independent sources" when Awareness gives story_corroboration; otherwise "N reports"
  // from story_size (collapsed reports, which include syndicated copies).
  const corro = rowCorroborationLabel(row);
  const relTag = relevanceTag(row.relevance);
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

  const label = rel ? `${row.publisher}, ${rel}: ${row.title}` : `${row.publisher}: ${row.title}`;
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
        {row.author ? <span className="aw-row__author">{row.author}</span> : null}
        <SubstanceBadge substance={row.substance} />
        {showBadge ? <span className="aw-row__badge">{row.content_type}</span> : null}
        {showLang ? <span className="aw-row__badge">{row.language}</span> : null}
        <span className="aw-row__time" title={`${abs} UTC`}>
          {rel ? `${rel} ` : ""}<span className="aw-mono">{abs} UTC</span>
        </span>
        {row.is_paywalled ? (
          <span className="aw-row__lock" role="img" aria-label="Paywalled at source">
            {"\u{1F512}"}
          </span>
        ) : null}
        {corro ? <span className="aw-row__corro">{corro}</span> : null}
        {relTag ? <span className="aw-row__relevance">{relTag}</span> : null}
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
      <NewsBodyBlock body={body} dir={direction} />
      <WhyShown reasons={row.quality_reasons} />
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
            +{extraSources} {extraSources === 1 ? "report" : "reports"} {expanded ? "\u25B4" : "\u25BE"}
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
