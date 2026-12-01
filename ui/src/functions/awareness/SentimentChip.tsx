import { signedValue } from "./format";

export interface SentimentChipProps {
  score: number | null | undefined;
  confidence?: number | null;
  model?: string | null;
  /** Shown in the tooltip only, e.g. "lexicon (aw-fin-1)". */
  label?: string;
}

/** Half-width of the neutral band on the -1..+1 scale. Scores inside it read as neutral. */
export const SENTIMENT_NEUTRAL_BAND = 0.15;
const THRESHOLD = SENTIMENT_NEUTRAL_BAND;

/** Position of a score on the 0..100 track of the -1..+1 scale (clamped). */
export function sentimentScalePercent(score: number): number {
  const clamped = Math.max(-1, Math.min(1, score));
  return ((clamped + 1) / 2) * 100;
}

/** Tooltip text: names the scale, the neutral band and the scorer. Never a bare number. */
export function sentimentTitle(
  score: number,
  options: { label?: string; model?: string | null; confidence?: number | null },
): string {
  const tone = score >= THRESHOLD ? "Positive" : score <= -THRESHOLD ? "Negative" : "Neutral";
  const word = options.label ?? tone;
  const modelText = options.model ?? "unknown model";
  const conf =
    options.confidence != null ? `, confidence ${options.confidence.toFixed(2)}` : "";
  return (
    `${word} ${signedValue(score)} on a −1 to +1 scale ` +
    `(neutral band ±${SENTIMENT_NEUTRAL_BAND.toFixed(2)}), scored by ${modelText}${conf}`
  );
}

/**
 * Signed sentiment pill with a -1..+1 scale track. The neutral band is shaded on the track.
 * Direction carried by the glyph, the signed number and the marker position, never colour
 * alone. Renders nothing when the score is missing (no default value).
 */
export function SentimentChip({ score, confidence, model, label }: SentimentChipProps) {
  if (score === null || score === undefined || Number.isNaN(score)) return null;
  const tone = score >= THRESHOLD ? "pos" : score <= -THRESHOLD ? "neg" : "neu";
  const glyph = tone === "pos" ? "\u25B2" : tone === "neg" ? "\u25BC" : "\u25CF";
  const title = sentimentTitle(score, { label, model, confidence });
  return (
    <span className={`aw-sent aw-sent--${tone}`} title={title} aria-label={title}>
      <span aria-hidden="true">{glyph}</span> {signedValue(score)}
      <span className="aw-sent__scale" aria-hidden="true">
        <span
          className="aw-sent__band"
          style={{
            left: `${sentimentScalePercent(-SENTIMENT_NEUTRAL_BAND)}%`,
            width: `${sentimentScalePercent(SENTIMENT_NEUTRAL_BAND) - sentimentScalePercent(-SENTIMENT_NEUTRAL_BAND)}%`,
          }}
        />
        <span
          className="aw-sent__mark"
          style={{ left: `${sentimentScalePercent(score)}%` }}
        />
      </span>
    </span>
  );
}
