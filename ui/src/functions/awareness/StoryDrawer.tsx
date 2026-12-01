import { useEffect, useRef, type KeyboardEvent } from "react";
import { relativeTimeLabel } from "@/lib/time";
import { useFunction } from "@/lib/useFunction";
import { EntityChip } from "./EntityChip";
import { ImportanceMeter } from "./ImportanceMeter";
import { SentimentChip } from "./SentimentChip";
import { NearbyInfra } from "./NearbyInfra";
import { TierBadge } from "./TierBadge";
import { SubstanceBadge } from "./SubstanceBadge";
import {
  SUBSTANCE_LABELS,
  SUBSTANCE_LETTERS,
  hhmmUtc,
  independentLabel,
  isSubstance,
  parseQualityReason,
  prettyToken,
  reportsLabel,
  resolveNewsBody,
} from "./format";
import { QualityTag, qualityText } from "./QualityPill";
import { NewsBodyBlock, openArticle, safeArticleUrl } from "./StoryRow";
import { articleMarkdown, markdownFilename, saveTextFile } from "./article-actions";
import { useBookmarks, type Bookmarks } from "./bookmarks";
import { AnalysisPanel, TranslatePanel } from "./StoryAiPanels";
import { useMonitors, watchColorVar } from "./monitors";
import type { NewsPayload, NewsRow } from "./news-types";

/** Watches that matched this story at the last scan (24h window). */
function WatchMatches({ row }: { row: NewsRow }) {
  const monitors = useMonitors();
  const hits = monitors.hitsFor(row.id);
  return (
    <section className="aw-drawer__section" aria-label="Watch matches">
      <h4 className="aw-drawer__h">
        Matches <span className="aw-mono">{hits.length}</span>
      </h4>
      {monitors.error ? (
        <p className="aw-drawer__empty" role="note">
          Watch state unavailable: {monitors.error}
        </p>
      ) : !monitors.loaded ? (
        <p className="aw-drawer__empty">Loading watches</p>
      ) : hits.length === 0 ? (
        <p className="aw-drawer__empty">
          No watch matches this story. Matches are checked on each news scan.
        </p>
      ) : (
        <ul className="aw-watch-matches">
          {hits.map((hit) => (
            <li key={hit.monitor_id} className="aw-watch-matches__item">
              <span
                className="aw-watch-matches__swatch"
                aria-hidden="true"
                style={{ background: watchColorVar(hit.color) }}
              />
              <span>{hit.label}</span>
              <span className="aw-muted">matched {hit.matched.join(", ")}</span>
              <span className="aw-mono aw-muted">{hhmmUtc(hit.hit_utc)} UTC</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface StoryDrawerProps {
  row: NewsRow;
  code: string;
  symbol?: string;
  nowMs?: number;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  /** Reading-list state shared with the list; the drawer loads its own when absent. */
  bookmarks?: Bookmarks;
}

const FOCUSABLE =
  'button:not([disabled]), a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function signedPoints(points: number | null): string {
  if (points === null) return "";
  if (points > 0) return `+${points}`;
  if (points < 0) return `−${Math.abs(points)}`;
  return "0";
}

/** Right-anchored story drawer. Focus is trapped while open; Esc closes. */
export function StoryDrawer({
  row,
  code,
  symbol,
  nowMs,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onClose,
  bookmarks: sharedBookmarks,
}: StoryDrawerProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // Keyed by the row id (the lead item); see StoryRow for why a story hash is not used.
  const story = useFunction<NewsPayload>({
    code,
    symbol,
    params: { story_id: row.id },
    enabled: Boolean(row.story_id),
  });
  const ownBookmarks = useBookmarks();
  const bookmarks = sharedBookmarks ?? ownBookmarks;
  const detail = story.data?.data?.story ?? null;
  const items = detail?.items ?? [];
  const sorted = [...items].sort((a, b) => a.published_at.localeCompare(b.published_at));
  const sources = [...(detail?.sources ?? [])].sort((a, b) =>
    (a.published_at ?? "").localeCompare(b.published_at ?? ""),
  );
  const firstSeen = detail?.first_seen_at ?? row.first_seen_at ?? row.published_at;
  // The story time is the newest publication in the group, falling back to the last update.
  const storyTime = detail?.latest_published_at ?? detail?.last_updated_at ?? null;
  // A corroboration of 0 or null is no count: fall back to the number of sources, or nothing.
  const corroboration =
    typeof detail?.corroboration === "number" && detail.corroboration > 0
      ? detail.corroboration
      : null;
  // "Independent" is claimed only with the story's own corroboration count. Without it the sources are
  // listed, not vouched for as independent.
  const sourceHeading =
    corroboration !== null
      ? independentLabel(corroboration)
      : sources.length > 0
        ? `${sources.length} ${sources.length === 1 ? "source" : "sources"} listed`
        : null;
  const reports = reportsLabel(row.story_size);
  const url = safeArticleUrl(row.url) ?? safeArticleUrl(row.link);

  useEffect(() => {
    dialogRef.current?.querySelector<HTMLElement>("button")?.focus();
  }, [row.id]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab" || !dialogRef.current) return;
    const nodes = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="aw-drawer-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Story"
        className="aw-drawer"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <header className="aw-drawer__head">
          <span className="aw-drawer__title">Story</span>
          <span className="aw-mono aw-drawer__meta">
            {[reports, `first seen ${hhmmUtc(firstSeen)} UTC`].filter(Boolean).join(", ")}
          </span>
          {storyTime ? (
            <span className="aw-mono aw-drawer__meta">latest {hhmmUtc(storyTime)} UTC</span>
          ) : null}
          <span className="aw-row__spacer" />
          <button
            type="button"
            className="aw-icon-btn"
            aria-label="Previous story"
            disabled={!hasPrev}
            onClick={onPrev}
          >
            {"‹"}
          </button>
          <button
            type="button"
            className="aw-icon-btn"
            aria-label="Next story"
            disabled={!hasNext}
            onClick={onNext}
          >
            {"›"}
          </button>
          <button
            type="button"
            className="aw-icon-btn"
            aria-label="Close story"
            onClick={onClose}
          >
            {"×"}
          </button>
        </header>

        <section className="aw-drawer__section" aria-label="Lead item">
          <div className="aw-row__meta">
            <span className="aw-row__publisher">{row.publisher}</span>
            <TierBadge tier={row.publisher_tier} />
            <span className="aw-badge">Lead</span>
            <SubstanceBadge substance={row.substance} />
            <span className="aw-mono">
              {hhmmUtc(row.published_at)} UTC
              {relativeTimeLabel(row.published_at, nowMs)
                ? ` · ${relativeTimeLabel(row.published_at, nowMs)}`
                : ""}
            </span>
          </div>
          <h3 className="aw-drawer__headline" dir="auto">{row.title}</h3>
          <NewsBodyBlock body={resolveNewsBody(row)} maxChars={400} />
          <div className="aw-drawer__actions">
            <button
              type="button"
              className="aw-btn aw-btn--accent"
              disabled={!url}
              onClick={() => openArticle(url)}
            >
              Open at {row.publisher}
            </button>
            <button
              type="button"
              className="aw-btn"
              disabled={!url}
              onClick={() => {
                if (url && typeof navigator !== "undefined")
                  void navigator.clipboard?.writeText(url).catch(() => undefined);
              }}
            >
              Copy link
            </button>
            <button
              type="button"
              className="aw-btn"
              onClick={() => {
                if (typeof navigator !== "undefined")
                  void navigator.clipboard?.writeText(row.title).catch(() => undefined);
              }}
            >
              Copy headline
            </button>
            <button
              type="button"
              className="aw-btn"
              onClick={() => saveTextFile(markdownFilename(row), articleMarkdown(row))}
            >
              Save as Markdown
            </button>
            <button
              type="button"
              className="aw-btn"
              aria-pressed={bookmarks.isSaved(row)}
              disabled={!url || !bookmarks.loaded}
              title={url ? "Bookmark on the local reading list" : "This story has no web link to bookmark"}
              onClick={() => void bookmarks.toggle(row)}
            >
              {bookmarks.isSaved(row) ? "Bookmarked" : "Bookmark"}
            </button>
            {bookmarks.error ? (
              <span className="aw-drawer__empty" role="note">
                {bookmarks.error}
              </span>
            ) : null}
            <SentimentChip
              score={row.sentiment_score}
              confidence={row.sentiment_confidence}
              model={row.sentiment_model}
              label={row.sentiment}
            />
            <ImportanceMeter importance={row.importance} />
          </div>
        </section>

        <section className="aw-drawer__section" aria-label="Quality reasons">
          <h4 className="aw-drawer__h">
            Why this is {qualityText(row.quality_label).toLowerCase()}{" "}
            <span className="aw-mono">{row.quality_score}/100</span>
          </h4>
          {row.quality_reasons.length === 0 ? (
            <p className="aw-drawer__empty">No reasons supplied by Awareness.</p>
          ) : (
            <table className="aw-why__table">
              <tbody>
                {row.quality_reasons.map((raw) => {
                  const r = parseQualityReason(raw);
                  return (
                    <tr key={raw}>
                      <td>{r.label}</td>
                      <td className="aw-why__pts">{signedPoints(r.points)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>

        <section className="aw-drawer__section" aria-label="Entities">
          <h4 className="aw-drawer__h">Entities and entity sentiment</h4>
          {row.entities.length === 0 ? (
            <p className="aw-drawer__empty">No entities linked.</p>
          ) : (
            <div className="aw-ent-grid">
              {row.entities.map((e) => {
                const es = row.entity_sentiment?.[e.id];
                return (
                  <div key={`${e.type}-${e.id}`} className="aw-ent-grid__row">
                    <span className="aw-mono aw-muted">{e.type}</span>
                    <EntityChip kind="entity" label={e.name ?? e.id} title={e.id} />
                    <span className="aw-mono aw-muted">
                      {e.confidence != null ? e.confidence.toFixed(2) : ""}
                    </span>
                    {es ? (
                      <SentimentChip
                        score={es.score}
                        confidence={es.confidence}
                        model={es.model}
                        label={es.label}
                      />
                    ) : (
                      <span />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <NearbyInfra row={row} />
        <WatchMatches row={row} />
        <AnalysisPanel row={row} />
        <TranslatePanel row={row} />

        <section className="aw-drawer__section" aria-label="Saved">
          <h4 className="aw-drawer__h">
            Saved on your reading list <span className="aw-mono">{bookmarks.count}</span>
          </h4>
          {bookmarks.error ? (
            <p className="aw-drawer__empty" role="note">
              Saved stories are unavailable: {bookmarks.error}
            </p>
          ) : !bookmarks.loaded ? (
            <div className="aw-corro__loading">Loading saved stories</div>
          ) : bookmarks.items.length === 0 ? (
            <p className="aw-drawer__empty">No saved stories yet. Use Bookmark to save this one.</p>
          ) : (
            <ul className="aw-ai__list">
              {bookmarks.items.slice(0, 5).map((item) => (
                <li key={item.article_id}>
                  {item.title}
                  {item.saved_utc ? ` · saved ${hhmmUtc(item.saved_utc)} UTC` : ""}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          className="aw-drawer__section aw-drawer__section--grow"
          aria-label="All sources"
        >
          <h4 className="aw-drawer__h">
            {sourceHeading ?? "Sources, oldest first"}
          </h4>
          {sources.length > 0 ? (
            <>
              <p className="aw-drawer__legend">
                F / S / H = full text / summary / headline only. Syndicated copies and
                verbatim wire reposts count once.
              </p>
              <ul className="aw-source-chips">
                {sources.map((s) => {
                  const sUrl = safeArticleUrl(s.url);
                  const letter = isSubstance(s.substance) ? SUBSTANCE_LETTERS[s.substance] : null;
                  return (
                    <li key={s.item_id}>
                      <span className="aw-source-chip">
                        {sUrl ? (
                          <a href={sUrl} target="_blank" rel="noopener noreferrer">
                            {s.publisher_name}
                          </a>
                        ) : (
                          <span>{s.publisher_name}</span>
                        )}
                        <TierBadge tier={s.tier} />
                        {letter && isSubstance(s.substance) ? (
                          <span
                            className="aw-source-chip__sub"
                            title={SUBSTANCE_LABELS[s.substance]}
                          >
                            {letter}
                          </span>
                        ) : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : !row.story_id ? (
            <div className="aw-corro__loading">No story group for this item.</div>
          ) : story.state === "loading" || story.state === "idle" ? (
            <div className="aw-corro__loading">Loading sources</div>
          ) : story.state === "error" ? (
            <div className="aw-corro__loading">
              Could not load the sources for this story.
            </div>
          ) : sorted.length === 0 ? (
            <div className="aw-corro__loading">
              No other sources returned for this story.
            </div>
          ) : (
            sorted.map((it) => {
              const itemUrl = safeArticleUrl(it.url);
              return (
                <div key={it.id} className="aw-corro__row">
                  <span className="aw-mono">{hhmmUtc(it.published_at)}</span>
                  <TierBadge tier={it.publisher_tier} />
                  <span className="aw-corro__pub">
                    {it.publisher_name}
                    {it.id === row.id ? " (lead)" : ""}
                  </span>
                  <span className="aw-corro__title" title={it.title}>
                    {it.title}
                  </span>
                  <QualityTag label={it.quality_label} />
                  <button
                    type="button"
                    className="aw-row__open"
                    aria-label={`Open article at ${it.publisher_name}`}
                    disabled={!itemUrl}
                    onClick={() => openArticle(itemUrl)}
                  >
                    {"↗"}
                  </button>
                </div>
              );
            })
          )}
        </section>

        <footer className="aw-drawer__foot">
          {row.topics.map((t) => (
            <span key={t} className="aw-chip aw-chip--topic">
              {prettyToken(t)}
            </span>
          ))}
          <span className="aw-mono aw-muted">{row.story_id ?? "no story id"}</span>
        </footer>
      </div>
    </div>
  );
}
