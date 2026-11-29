/**
 * Feed tiles: the crypto trade tape (the MICRO aggTrades feed) and a one-line
 * question to the ASK assistant. The macro series tile lives in MacroSeriesTile.tsx.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { MicroTapePanel } from "@/functions/MICRO-tape";
import { ask, type AskResponse } from "@/lib/ask";
import { TileFooter, asOfLabel } from "./TileParts";

export const TAPE_SYMBOL = "BTCUSDT";

/* ---------- crypto trade tape ---------- */

export function CryptoTapeTile() {
  // MicroTapePanel already polls the keyless Binance aggTrades feed, shows
  // its own source and as-of, and offers pause and CSV export.
  return (
    <div className="wgt wgt--tape" data-testid="widget-crypto-trade-tape">
      <MicroTapePanel code="MICRO" symbol={TAPE_SYMBOL} />
    </div>
  );
}

/* ---------- quick ask ---------- */

type AskState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ok"; response: AskResponse; at: number }
  | { kind: "error"; message: string };

export function AiQuickAskTile() {
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<AskState>({ kind: "idle" });
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const q = draft.trim();
    if (!q) return;
    controller.current?.abort();
    const c = new AbortController();
    controller.current = c;
    setState({ kind: "loading" });
    ask(q, c.signal)
      .then((response) => {
        if (c.signal.aborted) return;
        setState({ kind: "ok", response, at: Date.now() });
      })
      .catch((err: unknown) => {
        if (c.signal.aborted) return;
        const message =
          err instanceof Error && err.message
            ? err.message
            : "The assistant did not answer.";
        setState({ kind: "error", message });
      });
  };

  return (
    <div className="wgt" data-testid="widget-ai-quick-ask">
      <form className="wgt__ask" onSubmit={submit} aria-label="Quick ask">
        <label className="wgt__sr" htmlFor="quick-ask-input">
          Question for the assistant
        </label>
        <input
          id="quick-ask-input"
          className="wgt__input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask one question"
          maxLength={400}
          autoComplete="off"
        />
        {/* Never disabled while a question is in flight: a new question aborts the old one. */}
        <button type="submit" className="wgt__btn">
          Ask
        </button>
      </form>
      {state.kind === "idle" ? (
        <p className="wgt__muted">
          One question at a time. The answer arrives whole, not streamed.
        </p>
      ) : null}
      {state.kind === "loading" ? (
        <p className="wgt__muted">Waiting for the assistant</p>
      ) : null}
      {state.kind === "error" ? (
        <p className="wgt__error" role="alert">
          {state.message}
        </p>
      ) : null}
      {state.kind === "ok" ? (
        <div className="wgt__answer" data-testid="quick-ask-answer">
          <p>{state.response.narrative || "No narrative was returned."}</p>
          {state.response.warnings?.length ? (
            <p className="wgt__muted">{state.response.warnings.join(" ")}</p>
          ) : null}
        </div>
      ) : null}
      <TileFooter
        source="ASK assistant"
        asOf={state.kind === "ok" ? asOfLabel(state.at) : "no answer yet"}
      />
    </div>
  );
}
