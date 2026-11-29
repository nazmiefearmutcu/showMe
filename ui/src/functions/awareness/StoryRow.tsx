import { useState, type ReactNode } from "react";
import { relativeTimeLabel } from "@/lib/time";
import { useFunction } from "@/lib/useFunction";
import { useWorkspace } from "@/lib/workspace";
import "@/styles/awareness-news.css";
import { EntityChip } from "./EntityChip";
import { ImportanceMeter } from "./ImportanceMeter";
import { QualityPill } from "./QualityPill";
import { SentimentChip } from "./SentimentChip";
import { SubstanceBadge } from "./SubstanceBadge";
import { TierBadge } from "./TierBadge";
import {
  hhmmUtc,
  relevanceTag,
  resolveNewsBody,
  reportsLabel,
  whyShownParts,
  type NewsBody,
} from "./format";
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
}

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
}: {
  body: NewsBody | null;
  maxChars?: number;
}) {
  if (!body) return null;
  const text = maxChars ? body.text.slice(0, maxChars) : body.text;
  if (body.kind === "own") {
    return <p className="aw-row__summary">{text}</p>;
  }
  const pubUrl = safeArticleUrl(body.publisherUrl);
  return (
    <div className="aw-row__attributed">
      <p className="aw-row__summary">{text}</p>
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
}: StoryRowProps) {
  const [expanded, setExpanded] = useState(false);
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  const url = safeArticleUrl(row.url) ?? safeArticleUrl(row.link);
  const rel = relativeTimeLabel(row.published_at, nowMs) ?? "";
  const abs = hhmmUtc(row.published_at);
  const extraSources = Math.max(0, (row.story_size ?? 1) - 1);
  const showBadge = row.content_type && CONTENT_BADGES.has(row.content_type);
  const showLang = row.language && row.language !== "en";
  const sentimentModel = row.sentiment_model ?? null;
  const body = resolveNewsBody(row);
  // OPEN DEVIATION from brief rule 4 ("N sources" counting independent sources): the row
  // payload carries only story_size (collapsed reports), not an independent-source count.
  // The independent count exists only on the story detail (after expansion). Until the
  // backend adds a row-level field or the brief owner accepts "reports", the row says reports.
  const corro = reportsLabel(row.story_size);
  const relTag = relevanceTag(row.relevance);

  // The detail call is keyed by the row id (the lead item): awareness answers /news/{id}
  // directly, while a story hash only resolves through the 720 h /stories window.
  const story = useFunction<NewsPayload>({
    code,
    symbol,
    params: { story_id: row.id },
    enabled: expanded && Boolean(row.story_id),
  });
  const detailItems: StoryItem[] = story.data?.data?.story?.items ?? [];

  const label = `${row.publisher}, ${rel} ago: ${row.title}`;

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
          {rel ? `${rel} ago` : ""} <span className="aw-mono">{abs} UTC</span>
        </span>
        {row.is_paywalled ? (
          <span className="aw-row__lock" role="img" aria-label="Paywalled at source">
            {"\u{1F512}"}
          </span>
        ) : null}
        {corro ? <span className="aw-row__corro">{corro}</span> : null}
        {relTag ? <span className="aw-row__relevance">{relTag}</span> : null}
        <span className="aw-row__spacer" />
        {leading}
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
        title={row.title}
        onClick={() => openArticle(url)}
        disabled={!url}
      >
        {row.title}
      </button>
      <NewsBodyBlock body={body} />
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
        {extraSources > 0 ? (
          <button
            type="button"
            className="aw-row__more"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            +{extraSources} reports {expanded ? "\u25B4" : "\u25BE"}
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
          ) : detailItems.length === 0 ? (
            <div className="aw-corro__loading">
              No other sources returned for this story.
            </div>
          ) : (
            detailItems.map((it) => {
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
            })
          )}
        </div>
      ) : null}
    </article>
  );
}
