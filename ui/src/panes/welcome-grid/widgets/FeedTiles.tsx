/**
 * Feed tiles: the crypto trade tape (the MICRO aggTrades feed), one economic
 * series over time (ECST) and a one-line question to the ASK assistant.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ChangeText, Empty } from "@/design-system";
import { MicroTapePanel } from "@/functions/MICRO-tape";
import { TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { ask, type AskResponse } from "@/lib/ask";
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
import { useChoice } from "./widget-storage";
import { useHomeRefreshEpoch } from "../home-refresh";
import { StatCell, TileFooter, asOfLabel } from "./TileParts";
import { latestAndChange, macroPoints } from "./widget-math";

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
      {share != null ? (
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

/* ---------- macro series ---------- */

const SERIES_OPTIONS = [
  { id: "CPIAUCSL", label: "CPI" },
  { id: "GDPC1", label: "GDP" },
  { id: "UNRATE", label: "Unemployment" },
  { id: "DGS10", label: "10Y" },
  { id: "DGS2", label: "2Y" },
] as const;
type SeriesId = (typeof SERIES_OPTIONS)[number]["id"];
const SERIES_IDS: readonly SeriesId[] = SERIES_OPTIONS.map((s) => s.id);

interface MacroRow {
  date?: string;
  value?: number | string | null;
}

interface MacroPayload {
  series_name?: string;
  unit?: string;
  rows?: MacroRow[];
  history?: MacroRow[];
  status?: string;
  reason?: string;
}

export function MacroSeriesTile() {
  const [seriesId, setSeriesId] = useChoice<SeriesId>(
    "macro-series",
    SERIES_IDS,
    "CPIAUCSL",
  );
  const epoch = useHomeRefreshEpoch();
  const params = useMemo(() => ({ series_id: seriesId }), [seriesId]);
  const { state, data, error, refetch } = useFunction<MacroPayload>({
    code: "ECST",
    params,
  });
  useEffect(() => {
    if (epoch === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch is the trigger
  }, [epoch]);

  const payload: MacroPayload = data?.data ?? {};
  const rawRows = payload.rows ?? payload.history;
  const points = useMemo(() => macroPoints(rawRows), [rawRows]);
  const latest = useMemo(() => latestAndChange(points), [points]);
  const label = SERIES_OPTIONS.find((s) => s.id === seriesId)?.label ?? seriesId;
  const series: TsSeries[] = [
    { id: seriesId, label: payload.series_name ?? label, points },
  ];
  const source = data?.sources?.length ? data.sources.join(", ") : "FRED via ECST";
  const asOf = typeof data?.metadata?.as_of === "string" ? data.metadata.as_of : null;

  return (
    <div className="wgt" data-testid="widget-macro-series">
      <div className="wgt__segmented" role="radiogroup" aria-label="Economic series">
        {SERIES_OPTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="radio"
            aria-checked={s.id === seriesId}
            className={`wgt__seg${s.id === seriesId ? " is-active" : ""}`}
            onClick={() => setSeriesId(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>
      <div className="wgt__stats" data-testid="macro-latest">
        <StatCell
          label="Latest"
          value={
            latest.latest?.v == null
              ? "—"
              : latest.latest.v.toLocaleString(undefined, { maximumFractionDigits: 3 })
          }
          testId="macro-latest-value"
        />
        <StatCell
          label="Change"
          value={
            latest.change == null
              ? "—"
              : latest.change.toLocaleString(undefined, {
                  maximumFractionDigits: 3,
                  signDisplay: "always",
                })
          }
          testId="macro-change"
        />
      </div>
      {state === "error" ? (
        <Empty
          title="Series unavailable"
          body={error?.message ?? "The provider did not answer."}
        />
      ) : state !== "ok" && state !== "refreshing" && points.length === 0 ? (
        <p className="wgt__muted">Loading {label}</p>
      ) : points.length === 0 ? (
        <Empty
          title="No observations"
          body={
            payload.reason ??
            payload.status ??
            "The provider returned no rows for this series."
          }
        />
      ) : (
        <TimeSeriesChart
          series={series}
          height={180}
          hidePresets
          hideValueModes
          source={source}
          asOf={asOf}
          testId="macro-series-chart"
          emptyText="No observations"
          exportName={`${seriesId}.csv`}
        />
      )}
      <TileFooter
        source={source}
        asOf={asOf ?? "provider timestamp missing"}
        note={payload.unit ? `Unit: ${payload.unit}` : undefined}
      />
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
