/**
 * Story drawer sections for model-generated analysis and for translation.
 *
 * Both are on demand: nothing is sent until the user presses the button. The analysis is
 * labelled model-generated and names the model; it is built from the headline and the feed
 * summary, and says so. Translation names the provider. Missing prerequisites (no LLM, no
 * translation provider) are shown as they are, with the reason from the server.
 */
import { useState } from "react";
import { hhmmUtc } from "./format";
import {
  analyzeStory,
  translateStory,
  type AnalyzeResponse,
  type TranslateResponse,
} from "./ai-actions";
import type { NewsRow } from "./news-types";

type Busy<T> =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "done"; result: T }
  | { kind: "failed"; message: string };

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/**
 * Panel state scoped to one story. The drawer moves between stories without remounting these
 * panels, so a result is only shown for the story it was produced for; a request that resolves
 * after the drawer moved on is stored under its own story and never shown for the new one.
 */
function useStoryState<T>(storyId: string) {
  const [entry, setEntry] = useState<{ storyId: string; state: Busy<T> }>({
    storyId,
    state: { kind: "idle" },
  });
  const state: Busy<T> = entry.storyId === storyId ? entry.state : { kind: "idle" };
  const update = (id: string, next: Busy<T>) => setEntry({ storyId: id, state: next });
  return { state, update };
}

export function AnalysisPanel({ row }: { row: NewsRow }) {
  const { state, update } = useStoryState<AnalyzeResponse>(row.id);

  const run = async (refresh: boolean) => {
    const id = row.id;
    update(id, { kind: "loading" });
    try {
      const result = await analyzeStory(row, refresh);
      update(id, { kind: "done", result });
    } catch (e: unknown) {
      update(id, { kind: "failed", message: messageOf(e, "Analysis could not be run.") });
    }
  };

  const busy = state.kind === "loading";
  const done = state.kind === "done" ? state.result : null;

  return (
    <section className="aw-drawer__section" aria-label="Analysis">
      <h4 className="aw-drawer__h">Analysis</h4>
      <div className="aw-drawer__actions">
        <button
          type="button"
          className="aw-btn"
          disabled={busy}
          onClick={() => void run(done !== null)}
        >
          {busy ? "Analysing" : done?.status === "ok" ? "Re-run analysis" : "Analyse"}
        </button>
        <span className="aw-muted">
          One model call per story; the result is cached for this story.
        </span>
      </div>
      {state.kind === "failed" ? (
        <p className="aw-drawer__empty" role="alert">
          {state.message}
        </p>
      ) : null}
      {done && done.status !== "ok" ? (
        <p className="aw-drawer__empty" role="note">
          {done.reason ?? "Analysis is not available."}
        </p>
      ) : null}
      {done && done.status === "ok" && done.analysis ? (
        <div className="aw-ai">
          {done.analysis.summary ? (
            <p className="aw-ai__summary">{done.analysis.summary}</p>
          ) : null}
          {done.analysis.key_points.length > 0 ? (
            <>
              <h5 className="aw-ai__h">Key points</h5>
              <ul className="aw-ai__list">
                {done.analysis.key_points.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </>
          ) : null}
          {done.analysis.risk_signals.length > 0 ? (
            <>
              <h5 className="aw-ai__h">Risk signals</h5>
              <ul className="aw-ai__list">
                {done.analysis.risk_signals.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </>
          ) : null}
          <dl className="aw-ai__facts">
            <dt>Sentiment</dt>
            <dd>
              {done.analysis.sentiment.label ?? "not stated"}
              {done.analysis.sentiment.confidence != null
                ? ` (confidence ${done.analysis.sentiment.confidence.toFixed(2)})`
                : ""}
            </dd>
            <dt>Urgency</dt>
            <dd>{done.analysis.urgency ?? "not stated"}</dd>
            {done.analysis.outlook ? (
              <>
                <dt>Outlook</dt>
                <dd>{done.analysis.outlook}</dd>
              </>
            ) : null}
            {done.analysis.topics.length > 0 ? (
              <>
                <dt>Topics</dt>
                <dd>{done.analysis.topics.join(", ")}</dd>
              </>
            ) : null}
            {done.analysis.keywords.length > 0 ? (
              <>
                <dt>Keywords</dt>
                <dd>{done.analysis.keywords.join(", ")}</dd>
              </>
            ) : null}
          </dl>
          <p className="aw-ai__foot aw-mono">
            Model-generated by {done.model ?? "an LLM"}
            {done.fetch_note ? `. ${done.fetch_note}` : ""}{" "}
            {done.cached ? "Cached" : "Generated"}
            {done.generated_utc ? ` ${hhmmUtc(done.generated_utc)} UTC` : ""}.
          </p>
        </div>
      ) : null}
    </section>
  );
}

export function TranslatePanel({ row }: { row: NewsRow }) {
  const { state, update } = useStoryState<TranslateResponse>(row.id);
  const english = (row.language ?? "").toLowerCase() === "en";

  const run = async () => {
    const id = row.id;
    update(id, { kind: "loading" });
    try {
      const result = await translateStory(row);
      update(id, { kind: "done", result });
    } catch (e: unknown) {
      update(id, { kind: "failed", message: messageOf(e, "Translation could not be run.") });
    }
  };

  const done = state.kind === "done" ? state.result : null;

  return (
    <section className="aw-drawer__section" aria-label="Translate">
      <h4 className="aw-drawer__h">Translate</h4>
      {english ? (
        <p className="aw-drawer__empty">Already in English.</p>
      ) : (
        <div className="aw-drawer__actions">
          <button
            type="button"
            className="aw-btn"
            disabled={state.kind === "loading"}
            onClick={() => void run()}
          >
            {state.kind === "loading" ? "Translating" : "Translate to English"}
          </button>
        </div>
      )}
      {state.kind === "failed" ? (
        <p className="aw-drawer__empty" role="alert">
          {state.message}
        </p>
      ) : null}
      {done && done.status === "already_en" ? (
        <p className="aw-drawer__empty">Already in English.</p>
      ) : null}
      {done && (done.status === "provider_required" || done.status === "error") ? (
        <p className="aw-drawer__empty" role="note">
          {done.reason ?? "Translation is not available."}
        </p>
      ) : null}
      {done && done.status === "ok" && done.translated ? (
        <div className="aw-ai">
          <p className="aw-ai__summary">{done.translated.title}</p>
          {done.translated.summary ? <p>{done.translated.summary}</p> : null}
          <p className="aw-ai__foot aw-mono">
            Detected {(done.detected_language ?? "unknown").toUpperCase()} · translated by{" "}
            {done.provider ?? "the provider"} · {done.cached ? "cached" : "fresh"}
          </p>
        </div>
      ) : null}
    </section>
  );
}
