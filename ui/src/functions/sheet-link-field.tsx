/**
 * Sheet cell links for model inputs (DCF, WACC).
 *
 * An input can be bound to a SHEET cell such as `Sheet1!B3`. The bound number is read live
 * from the open workbook (ui/src/sheet/cell-links.ts). When the link cannot give a number, the
 * pane keeps the typed value and says why in the row: nothing is silently replaced, and an
 * empty cell is never read as zero.
 *
 * The link text is persisted per pane (a per-viewer convenience); the linked value itself is
 * never persisted, so a reopened pane reads the workbook as it is now.
 */
import { useSyncExternalStore, type CSSProperties } from "react";
import {
  getSheetLinkVersion,
  readSheetCell,
  subscribeSheetLinks,
  type SheetCellReading,
} from "@/sheet/cell-links";

/** The reading for a link, re-rendering whenever SHEET publishes a recalculation. */
export function useSheetCellReading(refText: string): SheetCellReading {
  // The version only triggers the re-render; the reading itself is cheap to recompute.
  useSyncExternalStore(subscribeSheetLinks, getSheetLinkVersion, getSheetLinkVersion);
  return readSheetCell(refText);
}

/**
 * The linked number when the link resolved, otherwise the typed value (may be null). `scale`
 * converts the cell's unit into the pane's unit: a percent cell feeding a decimal input uses 100.
 */
export function linkedOrTyped(
  typed: number | null,
  reading: SheetCellReading,
  scale = 1,
): number | null {
  return reading.status === "linked" ? reading.value / scale : typed;
}

/** True when a link is set and resolved, so the matching input must show and not edit the value. */
export function isLinked(reading: SheetCellReading): boolean {
  return reading.status === "linked";
}

/**
 * The as-of time SHEET recorded for a publish, in the form the panes show: "2026-11-30 09:00 UTC".
 * A publish without a time says so instead of showing none.
 */
export function formatSheetAsOf(asOf: string | null): string {
  if (!asOf) return "as of time not recorded";
  return `as of ${asOf.replace("T", " ").slice(0, 16)} UTC`;
}

/** The plain-language state of a link, for the row caption. */
export function describeSheetReading(
  reading: SheetCellReading,
  fallbackText: string,
): string {
  switch (reading.status) {
    case "unlinked":
      return `Typed value used (${fallbackText}).`;
    case "linked":
      return `Linked to ${reading.sheet}!${reading.address} = ${reading.value} (SHEET, ${formatSheetAsOf(reading.asOf)}).`;
    case "no_workbook":
      return `Open SHEET to read ${reading.ref}. Typed value used (${fallbackText}).`;
    case "missing_sheet":
      return `No sheet named "${reading.sheet}" in the open workbook. Typed value used (${fallbackText}).`;
    case "invalid_ref":
      return `${reading.reason} Typed value used (${fallbackText}).`;
    case "not_numeric":
      return `${reading.reason} Typed value used (${fallbackText}).`;
  }
}

export function SheetLinkRow({
  field,
  linkRef,
  onLinkRef,
  reading,
  fallbackText,
}: {
  /** The input's display name, such as "RF %". */
  field: string;
  linkRef: string;
  onLinkRef: (next: string) => void;
  reading: SheetCellReading;
  /** The typed value as it reads in the pane, used in the caption when the link gives no number. */
  fallbackText: string;
}) {
  const linked = isLinked(reading);
  return (
    <div style={rowStyle}>
      <label style={labelStyle}>
        <span style={captionStyle}>{field} cell</span>
        <input
          type="text"
          aria-label={`Sheet cell for ${field}`}
          placeholder="Sheet1!B3"
          value={linkRef}
          onChange={(e) => onLinkRef(e.target.value)}
          style={inputStyle}
        />
      </label>
      <span
        aria-live="polite"
        style={{
          ...captionStyle,
          color: linked ? "var(--text-primary)" : "var(--text-mute)",
        }}
      >
        {describeSheetReading(reading, fallbackText)}
      </span>
    </div>
  );
}

const rowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(120px, 180px) minmax(0, 1fr)",
  gap: 10,
  alignItems: "center",
};

const labelStyle: CSSProperties = {
  display: "grid",
  gap: 3,
};

const captionStyle: CSSProperties = {
  fontSize: "var(--font-size-xs, 12px)",
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
};

const inputStyle: CSSProperties = {
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "4px 8px",
  font: "inherit",
  fontVariantNumeric: "tabular-nums",
};
