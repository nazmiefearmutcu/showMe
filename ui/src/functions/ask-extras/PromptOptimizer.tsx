/**
 * Prompt optimiser panel for the ASK composer.
 *
 * "Checklist" is deterministic and free. "Rewrite" asks the configured model
 * for a clearer question when a key is set, and otherwise shows the checklist
 * with the reason. The rewrite is shown beside the draft; it is never sent.
 */
import { useEffect, useRef, useState } from "react";
import { optimizePrompt, type OptimizeResponse } from "@/lib/ai-extras-api";

export interface PromptOptimizerProps {
  draft: string;
  onUse: (text: string) => void;
  onClose: () => void;
  /** Test seam: the request function. Defaults to the sidecar client. */
  fetcher?: typeof optimizePrompt;
}

export function PromptOptimizer({
  draft,
  onUse,
  onClose,
  fetcher = optimizePrompt,
}: PromptOptimizerProps) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<OptimizeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const run = async (mode: "lite" | "deep") => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setError(null);
    try {
      setResult(await fetcher(draft, mode, controller.signal));
    } catch (err) {
      if (controller.signal.aborted) return;
      setResult(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const hasDraft = draft.trim().length > 0;

  return (
    <section
      aria-label="Prompt optimiser"
      data-testid="ask-optimizer"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: 10,
        border: "1px solid var(--border-subtle)",
        borderRadius: 6,
        background: "var(--surface-1)",
      }}
    >
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <strong style={{ fontSize: 12 }}>Optimise draft</strong>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => void run("lite")}
          disabled={!hasDraft || busy}
        >
          Checklist
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => void run("deep")}
          disabled={!hasDraft || busy}
        >
          {busy ? "Working…" : "Rewrite with AI"}
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={onClose}
          style={{ marginLeft: "auto" }}
        >
          Close
        </button>
      </div>
      {!hasDraft ? (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
          Type a draft question first.
        </p>
      ) : null}
      {error ? (
        <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--negative)" }}>
          The optimiser could not run: {error}
        </p>
      ) : null}
      {result ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <ul
            aria-label="Draft checklist"
            style={{ margin: 0, paddingLeft: 0, listStyle: "none", fontSize: 12 }}
          >
            {result.checklist.map((item) => (
              <li key={item.id} style={{ display: "flex", gap: 8, padding: "2px 0" }}>
                <span
                  style={{
                    color: item.ok ? "var(--positive)" : "var(--warn)",
                    minWidth: 58,
                  }}
                >
                  {item.ok ? "Ready" : "Missing"}
                </span>
                <span>
                  {item.label}
                  {item.ok ? null : (
                    <span style={{ color: "var(--text-mute)" }}> — {item.hint}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
          {result.optimized ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 8,
                fontSize: 12,
              }}
            >
              <div>
                <div style={{ color: "var(--text-mute)", marginBottom: 4 }}>Your draft</div>
                <div style={{ whiteSpace: "pre-wrap" }}>{draft}</div>
              </div>
              <div>
                <div style={{ color: "var(--text-mute)", marginBottom: 4 }}>Optimised</div>
                <div style={{ whiteSpace: "pre-wrap" }} data-testid="ask-optimizer-rewrite">
                  {result.optimized}
                </div>
              </div>
            </div>
          ) : null}
          <div style={{ fontSize: 11, color: "var(--text-mute)" }} role="status">
            {result.method === "llm"
              ? `Rewritten by the configured model · cost $${result.cost_usd.toFixed(4)} · nothing was sent`
              : result.reason && result.reason !== "lite mode"
                ? result.reason
                : "Checklist only · no model call"}
          </div>
          {result.optimized ? (
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn btn--accent"
                onClick={() => {
                  onUse(result.optimized as string);
                  onClose();
                }}
              >
                Use optimised text
              </button>
              <button type="button" className="btn btn--ghost" onClick={onClose}>
                Keep my draft
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
