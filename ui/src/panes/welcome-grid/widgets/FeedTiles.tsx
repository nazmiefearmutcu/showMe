/**
 * Feed tiles: the crypto trade tape (the MICRO aggTrades feed), the push-only
 * crypto ticker strip and a one-line question to the ASK assistant. The macro series tile lives in MacroSeriesTile.tsx.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChangeText } from "@/design-system";
import { MicroTapePanel } from "@/functions/MICRO-tape";
import { askStream } from "@/lib/ask";
import type { AskStreamEnvelope } from "@/lib/ask-stream";
import { formatPrice } from "@/lib/format";
import {
  CRYPTO_TICKER_PAIRS,
  CRYPTO_VENUES,
  CRYPTO_VENUE_LABEL,
  pairKey,
  type CryptoPair,
  type CryptoTick,
  type CryptoVenue,
} from "@/lib/crypto-ticker";
import { useCryptoTickerBook } from "@/lib/market-data";
import { tickFlashClass, useTickFlash } from "@/lib/tick-flash";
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

/* ---------- crypto ticker strip (push-only exchange WebSockets) ---------- */

const CRYPTO_SOURCE = "Binance, Kraken and HyperLiquid public WebSockets (no key)";
type SocketStatus = "connecting" | "open" | "reconnecting" | "offline";

/** Share of aggressor buys over the flow window, or null when not measured. */
export function buyShareLabel(tick: CryptoTick | undefined): string | null {
  if (!tick || tick.buyFlow == null || tick.sellFlow == null) return null;
  const total = tick.buyFlow + tick.sellFlow;
  if (!(total > 0)) return null;
  return `${Math.round((tick.buyFlow / total) * 100)}% buy`;
}

/** Venue states in which a held price is no longer being refreshed. */
const STALE_VENUE_STATES: readonly string[] = ["reconnecting", "degraded", "offline"];

function CryptoTickerRow({
  pair,
  tick,
  venueState,
}: {
  pair: CryptoPair;
  tick: CryptoTick | undefined;
  venueState: string;
}) {
  const key = pairKey(pair.venue, pair.symbol);
  const last = tick?.last ?? null;
  const flash = useTickFlash(last, key);
  const flashClass = tickFlashClass(flash);
  const share = buyShareLabel(tick);
  // A price held from a venue that stopped refreshing is labelled, not shown as live.
  const stale = tick != null && STALE_VENUE_STATES.includes(venueState);
  return (
    <li
      className={`wgt__ticker-item${flashClass ? ` ${flashClass}` : ""}`}
      data-testid={`crypto-row-${key}`}
      data-stale={stale ? "true" : undefined}
    >
      <span className="wgt__sym">
        {CRYPTO_VENUE_LABEL[pair.venue]} {pair.symbol}
      </span>
      <span className="wgt__num">
        {last != null ? formatPrice(last) : <span className="wgt__muted">—</span>}
      </span>
      <span className="wgt__num">
        <ChangeText value={tick?.changePct24h ?? null} suffix="%" />
      </span>
      {share != null && !stale ? (
        <span className="wgt__num wgt__muted" title="Aggressor buy share over the last 60 s">
          {share}
        </span>
      ) : null}
      {stale ? <span className="wgt__pill">stale</span> : null}
    </li>
  );
}

export function CryptoTickerStripTile() {
  // Exchange ticker topics in the quote channel: one shared upstream socket
  // for all pairs (see market-data.ts useCryptoTickerBook).
  const book = useCryptoTickerBook(CRYPTO_TICKER_PAIRS);
  const socket: SocketStatus = book.socket;

  // One stream pill per exchange. A dropped socket overrides the venue state.
  const pillState = (venue: CryptoVenue): string => {
    if (socket === "reconnecting" || socket === "offline") return socket;
    return book.venues[venue] ?? (socket === "open" ? "connecting" : socket);
  };

  return (
    <div className="wgt" data-testid="widget-crypto-ticker">
      <div className="wgt__pill-row" role="list" aria-label="Exchange streams">
        {CRYPTO_VENUES.map((venue) => (
          <span
            key={venue}
            role="listitem"
            className="wgt__pill"
            data-testid={`crypto-pill-${venue}`}
            data-state={pillState(venue)}
          >
            {CRYPTO_VENUE_LABEL[venue]}: {pillState(venue)}
          </span>
        ))}
      </div>
      <ul className="wgt__ticker" aria-label="Crypto ticker">
        {CRYPTO_TICKER_PAIRS.map((pair) => (
          <CryptoTickerRow
            key={pairKey(pair.venue, pair.symbol)}
            pair={pair}
            tick={book.ticks[pairKey(pair.venue, pair.symbol)]}
            venueState={pillState(pair.venue)}
          />
        ))}
      </ul>
      <TileFooter source={CRYPTO_SOURCE} asOf={asOfLabel(book.asOfMs)} />
    </div>
  );
}

/* ---------- quick ask ---------- */

type AskState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ok"; envelope: AskStreamEnvelope; at: number | null }
  | { kind: "error"; message: string };

export function AiQuickAskTile() {
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<AskState>({ kind: "idle" });
  // Provisional text streamed so far for the question in flight; the final answer replaces it.
  const [streamed, setStreamed] = useState("");
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const q = draft.trim();
    if (!q) return;
    controller.current?.abort();
    const c = new AbortController();
    controller.current = c;
    setStreamed("");
    setState({ kind: "loading" });
    askStream(q, c.signal, (chunk) => {
      if (c.signal.aborted) return;
      if (chunk.type === "reset") setStreamed("");
      else setStreamed((prev) => prev + chunk.text);
    })
      .then((envelope) => {
        if (c.signal.aborted) return;
        setStreamed("");
        // As-of is when the answer was generated (backend stamp), not when this tab received it.
        // Without the stamp the time stays unknown: the receive time is never shown as as-of.
        const generated = envelope.generated_at ? Date.parse(envelope.generated_at) : Number.NaN;
        setState({
          kind: "ok",
          envelope,
          at: Number.isFinite(generated) ? generated : null,
        });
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
          One question at a time. The answer streams in as it is written.
        </p>
      ) : null}
      {state.kind === "loading" && streamed === "" ? (
        <p className="wgt__muted">Waiting for the assistant</p>
      ) : null}
      {state.kind === "loading" && streamed !== "" ? (
        <div className="wgt__answer" data-testid="quick-ask-answer" aria-busy="true">
          <p>{streamed}</p>
          <p className="wgt__muted">Streaming</p>
        </div>
      ) : null}
      {state.kind === "error" ? (
        <p className="wgt__error" role="alert">
          {state.message}
        </p>
      ) : null}
      {state.kind === "ok" ? (
        <div className="wgt__answer" data-testid="quick-ask-answer">
          <p>{state.envelope.answer || "No answer was returned."}</p>
          {state.envelope.warnings?.length ? (
            <p className="wgt__muted">{state.envelope.warnings.join(" ")}</p>
          ) : null}
        </div>
      ) : null}
      <TileFooter
        source="ASK assistant"
        asOf={
          state.kind === "ok"
            ? state.at != null
              ? asOfLabel(state.at)
              : "time not reported"
            : "no answer yet"
        }
        note={
          state.kind === "ok" ? (
            <span data-testid="quick-ask-model">
              {state.envelope.model_used
                ? `Model: ${state.envelope.model_used}`
                : `No model: ${state.envelope.method_label ?? "deterministic answer"}`}
            </span>
          ) : undefined
        }
      />
    </div>
  );
}
