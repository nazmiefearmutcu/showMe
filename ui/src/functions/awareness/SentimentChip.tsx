import { signedValue } from "./format";

export interface SentimentChipProps {
  score: number | null | undefined;
  confidence?: number | null;
  model?: string | null;
  /** Shown in the tooltip only, e.g. "lexicon (aw-fin-1)". */
  label?: string;
}

/** Half-width of the neutral band; the same THRESHOLD is used for tone and for the tooltip. */
const THRESHOLD = 0.15;

/**
 * Signed sentiment pill. Direction carried by the glyph and the signed number,
 * never colour alone. Renders nothing when the score is missing (no default value).
 */
export function SentimentChip({ score, confidence, model, label }: SentimentChipProps) {
  if (score === null || score === undefined || Number.isNaN(score)) return null;
  const tone = score >= THRESHOLD ? "pos" : score <= -THRESHOLD ? "neg" : "neu";
  const glyph = tone === "pos" ? "\u25B2" : tone === "neg" ? "\u25BC" : "\u25CF";
  const modelText = model ?? "unknown model";
  const conf = confidence != null ? `, confidence ${confidence.toFixed(2)}` : "";
  // A score inside the neutral band is called Neutral, even when the caller gives no label.
  const defaultLabel = tone === "neu" ? "Neutral" : tone === "pos" ? "Positive" : "Negative";
  const base = `${label ?? defaultLabel} ${signedValue(score)}, ${modelText}${conf}`;
  const title = `${base}
Scale -1 (most negative) to +1 (most positive). Neutral band: within ${THRESHOLD.toFixed(2)} of zero, shown as neutral.`;
  return (
    <span className={`aw-sent aw-sent--${tone}`} title={title} aria-label={title}>
      <span aria-hidden="true">{glyph}</span> {signedValue(score)}
    </span>
  );
}
