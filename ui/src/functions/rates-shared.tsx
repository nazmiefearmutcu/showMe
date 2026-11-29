/**
 * Shared helpers for the rates derivative panes (SWPM, CDSW).
 *
 * Kept here so both panes format numbers, dates and missing values the same
 * way: a missing value is an em-dash, never a zero; signs come from the
 * value, never from a guess; the epoch conversion for the curve charts uses
 * the backend as-of date, not today.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Field } from "@/design-system";

const MONO = "JetBrains Mono, monospace";

export const ratesMonoStyle: CSSProperties = {
  fontFamily: MONO,
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};

export const ratesMuteStyle: CSSProperties = {
  fontFamily: MONO,
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
};

export const ratesKpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: 10,
};

export const ratesInputRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "flex-end",
  gap: 10,
  padding: "6px 10px",
};

export const ratesNoticeStyle: CSSProperties = {
  border: "1px solid var(--text-mute)",
  borderRadius: 6,
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
};

export const ratesTabBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
};

const NUMBER = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0,
  minimumFractionDigits: 0,
});

function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Currency amount with thousands separators; signed when asked. Missing is an em-dash. */
export function fmtMoney(v: number | null | undefined, signed = false): string {
  if (!finite(v)) return "—";
  const text = NUMBER.format(Math.abs(v));
  if (v < 0) return `−${text}`;
  return signed && v > 0 ? `+${text}` : text;
}

/** Plain number with fixed decimals (no unit). */
export function fmtNum(v: number | null | undefined, decimals = 2): string {
  if (!finite(v)) return "—";
  return v.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** A value already in percent units, e.g. 4.25 -> "4.2500%". */
export function fmtPercent(v: number | null | undefined, decimals = 4): string {
  if (!finite(v)) return "—";
  return `${fmtNum(v, decimals)}%`;
}

/** A value already in basis points, e.g. 120 -> "120.00 bp". */
export function fmtBps(v: number | null | undefined, decimals = 2): string {
  if (!finite(v)) return "—";
  return `${fmtNum(v, decimals)} bp`;
}

/** Tone for a signed headline value: positive, negative, or neutral when missing or zero. */
export function signTone(
  v: number | null | undefined,
): "positive" | "negative" | "neutral" {
  if (!finite(v) || v === 0) return "neutral";
  return v > 0 ? "positive" : "negative";
}

/** Epoch milliseconds for `asOf` (YYYY-MM-DD) plus `years`; null when the as-of is missing. */
export function epochAfterAsOf(
  asOf: string | null | undefined,
  years: number,
): number | null {
  if (!asOf || !Number.isFinite(years)) return null;
  const base = Date.parse(`${asOf.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(base)) return null;
  return base + years * 365.25 * 86_400_000;
}

/** Parses a number from user text, tolerating a decimal comma; null when empty or invalid. */
export function parseNumberText(text: string): number | null {
  const trimmed = text.trim().replace(",", ".");
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

interface RatesNumFieldProps {
  label: string;
  /** null = not entered yet: the field stays empty rather than showing a number. */
  value: number | null;
  onChange: (v: number) => void;
  step?: number;
  min?: number;
  max?: number;
  width?: number;
  ariaLabel: string;
  hint?: string;
  /** Called when the text is empty, unparsable or out of range, so the caller stops sending the old value. */
  onInvalid?: () => void;
}

/**
 * Numeric input that tolerates a locale decimal comma and never shows a
 * prefilled number the user did not enter. Invalid or out-of-range text is
 * kept on screen but not sent (onChange is not called).
 */
export function RatesNumField({
  label,
  value,
  onChange,
  step = 1,
  min,
  max,
  width,
  ariaLabel,
  hint,
  onInvalid,
}: RatesNumFieldProps) {
  const [text, setText] = useState<string>(() => (value == null ? "" : String(value)));
  useEffect(() => {
    // Keep what the user is typing (for example a lone "-") unless the parsed text disagrees with the value.
    setText((current) =>
      parseNumberText(current) === value ? current : value == null ? "" : String(value),
    );
  }, [value]);
  return (
    <Field
      label={label}
      type="text"
      inputMode="decimal"
      value={text}
      step={step}
      width={width}
      hint={hint}
      aria-label={ariaLabel}
      onChange={(e) => {
        setText(e.target.value);
        const n = parseNumberText(e.target.value);
        if (n != null && (min == null || n >= min) && (max == null || n <= max)) {
          onChange(n);
        } else {
          onInvalid?.();
        }
      }}
    />
  );
}

/** Honest notice block for input_required and similar states. */
export function RatesNotice({ children }: { children: ReactNode }) {
  return (
    <div role="note" style={ratesNoticeStyle}>
      {children}
    </div>
  );
}
