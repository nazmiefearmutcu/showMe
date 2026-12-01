/**
 * 30-day close trend cell for screener result tables (EQS, SCAN).
 *
 * Draws the real daily-close series from `useDailyTrends`. No series yet (no
 * history, provider down, or outside the fetched set) shows a dash: never a
 * drawn guess, and a missing value stays a gap.
 */
import { Sparkline } from "@/design-system";

export function ScreenerTrendCell({
  symbol,
  closes,
  loaded,
}: {
  symbol: string;
  closes?: number[];
  loaded: boolean;
}) {
  if (!closes || closes.length < 2) {
    return (
      <span
        className="u-text-mute"
        title={
          loaded
            ? "No 30-day daily closes yet (not loaded or unavailable)"
            : "Trend loading"
        }
        aria-label={`${symbol}: no 30-day trend`}
      >
        —
      </span>
    );
  }
  const tone = closes[closes.length - 1] >= closes[0] ? "positive" : "negative";
  return (
    <Sparkline
      values={closes}
      width={72}
      height={16}
      tone={tone}
      ariaLabel={`${symbol} 30-day close trend`}
    />
  );
}
