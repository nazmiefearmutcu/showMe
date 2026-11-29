import { type CSSProperties, type ReactNode } from "react";
import { Pill } from "@/design-system";
import {
  NEWS_LIMITS,
  ROW_LIMITS,
  TOP_N_LIMITS,
  type LoadState,
  type NewsLimit,
  type PrimitiveControlValue,
  type RowLimit,
  type TopNLimit,
} from "./function-control-state";

interface SegmentOption<T extends PrimitiveControlValue> {
  value: T;
  label?: string;
  title?: string;
}

interface SegmentedControlProps<T extends PrimitiveControlValue> {
  label: string;
  value: T;
  options: readonly (T | SegmentOption<T>)[];
  onChange: (value: T) => void;
  disabled?: boolean;
  title?: string;
}

export function SegmentedControl<T extends PrimitiveControlValue>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  title,
}: SegmentedControlProps<T>) {
  return (
    <div aria-label={title ?? label} className="fn-segmented">
      <span style={controlLabelStyle}>{label}</span>
      {options.map((raw) => {
        const option = normalizeOption(raw);
        const active = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            disabled={disabled || active}
            onClick={() => onChange(option.value)}
            title={option.title ?? `${label} ${option.label ?? option.value}`}
            className={`fn-segmented__opt${active ? " fn-segmented__opt--active" : ""}${disabled && !active ? " fn-segmented__opt--disabled" : ""}`}
          >
            {option.label ?? option.value}
          </button>
        );
      })}
    </div>
  );
}

export function NewsLimitControl({
  value,
  onChange,
  disabled,
}: {
  value: NewsLimit;
  onChange: (value: NewsLimit) => void;
  disabled?: boolean;
}) {
  return (
    <SegmentedControl
      label="LAST"
      value={value}
      options={NEWS_LIMITS}
      onChange={onChange}
      disabled={disabled}
      title="Last news count"
    />
  );
}

export function RowLimitControl({
  value,
  onChange,
  disabled,
  label = "ROWS",
}: {
  value: RowLimit | TopNLimit;
  onChange: (value: RowLimit | TopNLimit) => void;
  disabled?: boolean;
  label?: string;
}) {
  const options = label === "TOP" ? TOP_N_LIMITS : ROW_LIMITS;
  return (
    <SegmentedControl
      label={label}
      value={value}
      options={options}
      onChange={(next) => onChange(next)}
      disabled={disabled}
      title={`${label} count`}
    />
  );
}

// An "ok" request whose payload says one of these is not a healthy (green) state.
const WARN_STATUSES = new Set([
  "empty",
  "provider_unavailable",
  "ready_no_positions",
  "key_missing",
  "not_configured",
  "no_data",
  "loading",
  "partial",
  "stale",
  "unavailable",
]);

// Waiting on the user, not a fault and not data: neutral, no green dot.
const NEUTRAL_STATUSES = new Set(["needs_input", "not_requested", "idle"]);

export function LoadStatePill({
  state,
  status,
}: {
  state: LoadState;
  status?: string | null;
}) {
  const normalized = status?.trim().toLowerCase();
  // Backend statuses are identifiers (key_missing); show them as words.
  const label = (state === "ok" && normalized && normalized !== "ok" ? normalized : state).replace(
    /_/g,
    " ",
  );
  const tone =
    state === "loading" || state === "refreshing"
      ? "warn"
      : state === "error" ||
          state === "timeout" ||
          normalized === "input_error" ||
          normalized === "calc_error"
        ? "negative"
        : normalized !== undefined && WARN_STATUSES.has(normalized)
          ? "warn"
          : normalized !== undefined && NEUTRAL_STATUSES.has(normalized)
            ? "muted"
          : state === "ok"
      ? "positive"
          : "muted";
  return (
    <Pill tone={tone} withDot={state === "loading" || state === "refreshing" || tone === "positive"}>
      {label}
    </Pill>
  );
}

export function FunctionControlGroup({ children }: { children: ReactNode }) {
  return <div className="fn-control-group">{children}</div>;
}

function normalizeOption<T extends PrimitiveControlValue>(
  raw: T | SegmentOption<T>,
): SegmentOption<T> {
  if (typeof raw === "object" && raw !== null && "value" in raw) return raw;
  return { value: raw };
}

const controlLabelStyle: CSSProperties = {
  padding: "0 5px",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.06em",
  whiteSpace: "nowrap",
};
