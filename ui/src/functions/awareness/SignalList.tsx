/**
 * Cross-story signals for the loaded stories, ranked by the backend (news_signals.py).
 *
 * Each signal names its evidence: velocity spikes and triangulation point at one story row,
 * keyword spikes at every story that carries the term. "Open" opens the story drawer for the
 * first evidence row that is in the current view. The methodology and the as-of time sit in
 * a disclosure so the list stays quiet by default.
 */
import { useState } from "react";
import { hhmmUtc } from "./format";
import type { NewsRow, NewsSignal, SignalsMeta } from "./news-types";

const KIND_LABEL: Record<NewsSignal["kind"], string> = {
  velocity_spike: "Velocity spike",
  triangulation: "Triangulation",
  keyword_spike: "Keyword spike",
};

export interface SignalListProps {
  signals: NewsSignal[];
  meta: SignalsMeta | undefined;
  /** Rows shown in the current view; evidence outside it cannot be opened from here. */
  rows: NewsRow[];
  onOpen?: (row: NewsRow) => void;
  /** Rows loaded for the pane (for the empty-state count). */
  loadedCount: number;
}

export function SignalList({ signals, meta, rows, onOpen, loadedCount }: SignalListProps) {
  const [showMethod, setShowMethod] = useState(false);
  const byId = new Map(rows.map((r) => [r.id, r] as const));

  return (
    <section className="aw-signals" aria-label="Cross-story signals">
      <div className="aw-signals__head">
        <h4 className="aw-signals__title">Signals</h4>
        <span className="aw-mono aw-muted">
          {signals.length} {signals.length === 1 ? "signal" : "signals"}
          {meta?.as_of ? ` · as of ${hhmmUtc(meta.as_of)} UTC` : ""}
        </span>
      </div>
      {meta && !meta.velocity_available ? (
        <p className="aw-signals__note" role="note">
          Velocity unavailable{meta.velocity_reason ? `: ${meta.velocity_reason}` : ""}.
          Triangulation and keyword spikes still use the loaded stories.
        </p>
      ) : null}
      {signals.length === 0 ? (
        <p className="aw-signals__empty">
          No cross-story signals among the {loadedCount} loaded stories.
        </p>
      ) : (
        <ol className="aw-signals__list">
          {signals.map((s, index) => {
            const target = s.evidence
              .map((id) => byId.get(id))
              .find((r): r is NewsRow => Boolean(r));
            return (
              <li key={`${s.kind}-${index}`} className={`aw-signal aw-signal--${s.kind}`}>
                <span className="aw-signal__kind">{KIND_LABEL[s.kind]}</span>
                <span className="aw-signal__label">{s.label}</span>
                {s.title ? (
                  <span className="aw-signal__title" title={s.title}>
                    {s.title}
                  </span>
                ) : null}
                <span className="aw-signal__count aw-mono">
                  {s.evidence.length} evidence
                </span>
                {target && onOpen ? (
                  <button
                    type="button"
                    className="aw-link aw-linkbtn"
                    onClick={() => onOpen(target)}
                  >
                    Open story
                  </button>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      <button
        type="button"
        className="aw-link aw-linkbtn aw-signals__method"
        aria-expanded={showMethod}
        onClick={() => setShowMethod((v) => !v)}
      >
        {showMethod ? "Hide method" : "How signals are computed"}
      </button>
      {showMethod && meta ? (
        <p className="aw-signals__method-text">
          {meta.methodology} Wire items counted: {meta.wire_items}.
        </p>
      ) : null}
    </section>
  );
}
