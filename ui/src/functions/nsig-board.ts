/**
 * NSIG trending board, built in the UI from the compact window stories the backend sends.
 *
 * The board ranks tickers with the shared feed tag aggregator (aggregateTags in
 * awareness/feed-model.ts), so the same stories give the same count and mean tone here as in the
 * feed's entity panel: one signed-tone rule, each story counted once per ticker. The two surfaces
 * read different story sets (this board its own window, the feed its loaded rows), so their
 * numbers agree for a shared story set, not automatically. Bullish and bearish counts come from
 * the story labels, the change column compares with the previous-window counts the backend
 * reports for every ticker, and a missing score stays a gap ("—"), never a zero.
 */
import { aggregateTags } from "./awareness/feed-model";

/** Board length, matching the number of tickers the feed panel ranks. */
export const BOARD_LIMIT = 25;

export interface NSIGHeadline {
  id?: string | null;
  title?: string | null;
  url?: string | null;
  publisher?: string | null;
  published_at?: string | null;
}

export interface NSIGTrendRow {
  symbol: string;
  mentions: number;
  /** Null when the previous-window counts are not known, so the change is not claimed. */
  previous_mentions: number | null;
  change: number | null;
  bullish: number;
  bearish: number;
  mean_tone: number | null;
  score: number;
  latest_headline: NSIGHeadline | null;
}

/** One story in the window, as the backend sends it for the board (see nsig._window_story). */
export interface NSIGWindowStory {
  id: string | null;
  title: string | null;
  url: string | null;
  publisher: string | null;
  published_at: string | null;
  symbols: string[];
  sentiment: string | null;
  sentiment_score: number | null;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Ranks the window's tickers. `previousCounts` is the backend's previous-window count per ticker,
 * or null when the backend did not report it (the change column is then null, not zero).
 */
export function trendingBoard(
  stories: readonly NSIGWindowStory[],
  previousCounts: Readonly<Record<string, number>> | null,
  limit = BOARD_LIMIT,
): NSIGTrendRow[] {
  const tickers = aggregateTags(
    stories,
    (s) => s.symbols.map((sym) => ({ key: sym, name: sym })),
    limit,
  );
  const wanted = new Set(tickers.map((t) => t.key));
  const stats = new Map<
    string,
    { bullish: number; bearish: number; latest: NSIGWindowStory | null; latestTs: number }
  >();
  for (const story of stories) {
    const ts = Date.parse(story.published_at ?? "");
    for (const sym of new Set(story.symbols)) {
      if (!wanted.has(sym)) continue;
      let st = stats.get(sym);
      if (!st) {
        st = { bullish: 0, bearish: 0, latest: null, latestTs: Number.NaN };
        stats.set(sym, st);
      }
      if (story.sentiment === "positive") st.bullish += 1;
      else if (story.sentiment === "negative") st.bearish += 1;
      const newer =
        Number.isFinite(ts) && (!Number.isFinite(st.latestTs) || ts > st.latestTs);
      if (st.latest === null || newer) {
        st.latest = story;
        st.latestTs = Number.isFinite(ts) ? ts : st.latestTs;
      }
    }
  }
  return tickers.map((t) => {
    const st = stats.get(t.key);
    // The score uses the unrounded mean, as nsig._trending does, so both sides agree to 3 dp.
    const tone = t.meanTone === null ? null : round3(t.meanTone);
    const previous = previousCounts ? (previousCounts[t.key] ?? 0) : null;
    const latest = st?.latest ?? null;
    return {
      symbol: t.key,
      mentions: t.count,
      previous_mentions: previous,
      change: previous === null ? null : t.count - previous,
      bullish: st?.bullish ?? 0,
      bearish: st?.bearish ?? 0,
      mean_tone: tone,
      score: round3(t.count * (1 + Math.abs(t.meanTone ?? 0))),
      latest_headline: latest
        ? {
            id: latest.id,
            title: latest.title,
            url: latest.url,
            publisher: latest.publisher,
            published_at: latest.published_at,
          }
        : null,
    };
  });
}
