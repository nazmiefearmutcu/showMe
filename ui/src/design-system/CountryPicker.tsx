/**
 * Shared country picker (ISO3). A native select so it is keyboard and screen-reader accessible
 * without a dependency. Used by the trade-flow and trade-policy panes. The value is the ISO3
 * code; an empty value means "no country chosen".
 */
import { useId, type ReactNode } from "react";
import { COUNTRY_OPTIONS, type CountryOption } from "./country-options";

export interface CountryPickerProps {
  /** Visible label (also the accessible name). */
  label: ReactNode;
  /** Selected ISO3 code, or "" for none. */
  value: string;
  onChange: (iso3: string) => void;
  /** Override the default list (tests, or a pane with its own universe). */
  options?: readonly CountryOption[];
  /** Placeholder shown as the first, empty option. */
  placeholder?: string;
  id?: string;
  disabled?: boolean;
}

export function CountryPicker({
  label,
  value,
  onChange,
  options = COUNTRY_OPTIONS,
  placeholder = "Choose a country",
  id,
  disabled = false,
}: CountryPickerProps) {
  const generated = useId();
  const selectId = id ?? `country-picker-${generated.replace(/:/g, "")}`;
  const selectValue = value.trim().toUpperCase();
  const known = options.some((o) => o.iso3 === selectValue);
  return (
    <div style={{ display: "inline-flex", flexDirection: "column", gap: 4 }}>
      <label
        htmlFor={selectId}
        className="u-text-mute"
        style={{ fontSize: 11, letterSpacing: "0.04em" }}
      >
        {label}
      </label>
      <select
        id={selectId}
        value={known ? selectValue : ""}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="input"
        style={{ minWidth: 180 }}
      >
        <option value="">{placeholder}</option>
        {options.map((o) => (
          <option key={o.iso3} value={o.iso3}>
            {o.name} ({o.iso3})
          </option>
        ))}
      </select>
    </div>
  );
}

export default CountryPicker;
