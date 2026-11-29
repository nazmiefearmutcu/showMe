import "@/styles/awareness-news.css";
import { SUBSTANCE_LABELS, isSubstance } from "./format";

/**
 * "Full text" / "Summary" / "Headline only" marker for a news row, with a token-coloured
 * dot. The text label carries the meaning, so the colour is never the only signal.
 * A missing or unknown substance renders nothing (no badge is not a claim of any level).
 */
export function SubstanceBadge({ substance }: { substance: string | null | undefined }) {
  if (!isSubstance(substance)) return null;
  return (
    <span className={`aw-substance aw-substance--${substance}`}>
      <span className="aw-substance__dot" aria-hidden="true" />
      {SUBSTANCE_LABELS[substance]}
    </span>
  );
}
