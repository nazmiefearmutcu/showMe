/**
 * Warning badge for a derived surface whose grid is sparse (for example Dupire local
 * vol on a thin IV chain). It names the gap count and states that the 3D shape is not
 * extrapolated, so the warning is never hidden behind the picture.
 */
import type { CSSProperties } from "react";

export interface SparseGridBadgeProps {
  /** Full sentence from sparseGridWarning(). */
  text: string;
  testId?: string;
}

const badgeStyle: CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: 8,
  border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)",
  background: "var(--warn-soft)",
  borderRadius: "var(--radius-sm)",
  padding: "6px 10px",
  fontSize: "var(--font-size-2xs)",
  fontVariantNumeric: "tabular-nums",
};

export function SparseGridBadge({
  text,
  testId = "sparse-grid-badge",
}: SparseGridBadgeProps) {
  const [label, ...rest] = text.split(": ");
  return (
    <div role="status" data-testid={testId} style={badgeStyle}>
      <strong className="u-text-warn">{label}:</strong>{" "}
      <span className="u-text-secondary">{rest.join(": ")}</span>
    </div>
  );
}
