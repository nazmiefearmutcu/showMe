import type { NewsVelocity } from "./news-types";

const TREND_LABEL: Record<NewsVelocity["trend"], string> = {
  rising: "Rising",
  stable: "Stable",
  falling: "Falling",
};

const TREND_ARROW: Record<NewsVelocity["trend"], string> = {
  rising: "▲",
  stable: "►",
  falling: "▼",
};

/**
 * Per-story velocity from the wire: items in the last hour against the hour before.
 * A null velocity (no wire history known for the story) renders nothing, never a zero.
 */
export function VelocityChip({ velocity }: { velocity: NewsVelocity | null | undefined }) {
  if (!velocity) return null;
  const detail = `${velocity.recent} wire items in the last hour, ${velocity.prior} in the hour before`;
  return (
    <span
      className={`aw-vel aw-vel--${velocity.trend}`}
      title={`${TREND_LABEL[velocity.trend]} velocity: ${detail}`}
      aria-label={`${TREND_LABEL[velocity.trend]} velocity: ${detail}`}
    >
      <span aria-hidden="true">{TREND_ARROW[velocity.trend]}</span>{" "}
      <span className="aw-mono">
        {velocity.recent}/{velocity.prior}
      </span>
    </span>
  );
}
