/**
 * Pinned banner for the most urgent loaded story (critical priority, importance 85+).
 *
 * It names the count and the lead headline with its publisher and time, and opens the
 * article. Dismiss hides the banner for this session only; a different lead story brings
 * it back. With nothing critical it says so in one quiet line instead of hiding.
 */
import { useState } from "react";
import { relativeTimeLabel } from "@/lib/time";
import { hhmmUtc } from "./format";
import { criticalRows } from "./feed-model";
import { openArticle, safeArticleUrl } from "./StoryRow";
import type { NewsRow } from "./news-types";

export interface FeedBannerProps {
  /** All loaded rows for the pane (not the filtered view). */
  rows: readonly NewsRow[];
  /** Plain-language window, e.g. "the last 48h". */
  windowLabel: string;
  /** False when the provider is down: the banner then says nothing about criticality. */
  available: boolean;
  nowMs?: number;
  /** Open the story drawer for the lead story. Without it the banner opens the article. */
  onOpen?: (row: NewsRow) => void;
}

/** Shown in place of the banner while the news provider is not answering. */
const BANNER_UNAVAILABLE_TEXT =
  "Critical-story check unavailable: the news provider is not answering.";

/** Session-scoped dismissal: survives pane remounts in this session, never reaches the server. */
const DISMISS_KEY = "showme.news.banner.dismissed";

function readDismissed(): string | null {
  try {
    return window.sessionStorage.getItem(DISMISS_KEY);
  } catch {
    return null;
  }
}

function writeDismissed(id: string): void {
  try {
    window.sessionStorage.setItem(DISMISS_KEY, id);
  } catch {
    // Storage blocked: the dismissal lasts until the pane remounts.
  }
}

export function FeedBanner({ rows, windowLabel, available, nowMs, onOpen }: FeedBannerProps) {
  const [dismissedId, setDismissedId] = useState<string | null>(readDismissed);
  if (!available) {
    return (
      <div className="aw-banner aw-banner--quiet" role="status">
        {BANNER_UNAVAILABLE_TEXT}
      </div>
    );
  }

  // No loaded stories (still loading, or an empty window): nothing is known, so no claim is made.
  if (rows.length === 0) return null;

  const critical = criticalRows(rows);
  if (critical.length === 0) {
    return (
      <div className="aw-banner aw-banner--quiet" role="status">
        No critical stories among the {rows.length} loaded for {windowLabel}.
      </div>
    );
  }

  const lead: NewsRow = critical[0];
  if (lead.id === dismissedId) return null;

  const url = safeArticleUrl(lead.url) ?? safeArticleUrl(lead.link);
  const rel = relativeTimeLabel(lead.published_at, nowMs);
  // Only the parts the row really has: no publisher or time means no placeholder text.
  const stamp = hhmmUtc(lead.published_at);
  const timePart = stamp === "--:--" ? null : `${stamp} UTC${rel ? ` · ${rel} ago` : ""}`;
  const leadMeta = [lead.publisher, timePart].filter(Boolean).join(", ");
  return (
    <div
      className="aw-banner aw-banner--critical"
      role="status"
      aria-label="Critical stories"
    >
      <span className="aw-banner__tag">Critical</span>
      <span className="aw-banner__count">
        {critical.length} {critical.length === 1 ? "story" : "stories"} at importance 85+
      </span>
      <span className="aw-banner__lead" title={lead.title}>
        {lead.title}
      </span>
      {leadMeta ? <span className="aw-mono aw-banner__meta">{leadMeta}</span> : null}
      <span className="aw-row__spacer" />
      {onOpen ? (
        <button type="button" className="aw-btn aw-btn--accent" onClick={() => onOpen(lead)}>
          Open story
        </button>
      ) : null}
      <button
        type="button"
        className={onOpen ? "aw-btn" : "aw-btn aw-btn--accent"}
        disabled={!url}
        onClick={() => openArticle(url)}
      >
        {onOpen ? "Article" : "Open"}
      </button>
      <button
        type="button"
        className="aw-btn aw-btn--ghost"
        onClick={() => {
          writeDismissed(lead.id);
          setDismissedId(lead.id);
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
