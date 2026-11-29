/**
 * deal-form components — the input side of the MNA and ALTV calculators.
 *
 * FormSection groups related inputs under a heading, FieldControl renders one
 * scalar input (number, percent, list, text or select), RowsEditor edits a
 * repeating table (debt tranches, cash flows, scenarios and so on). Every
 * control has a visible label and unit; nothing is hidden behind a click.
 */
import type { CSSProperties, ReactNode } from "react";
import { Field } from "@/design-system";
import {
  blankRow,
  type ColumnSpec,
  type FieldSpec,
  type Row,
  type TableSpec,
} from "./deal-form";

const sectionStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  padding: "10px 12px",
  margin: 0,
  display: "grid",
  gap: 8,
  minWidth: 0,
};

const legendStyle: CSSProperties = {
  padding: "0 4px",
  fontSize: 12,
  fontWeight: 600,
  color: "var(--text-primary)",
};

const rowsTableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12,
  fontVariantNumeric: "tabular-nums",
};

const cellStyle: CSSProperties = {
  padding: "3px 4px",
  borderBottom: "1px solid var(--border-subtle)",
  verticalAlign: "middle",
};

const cellInputStyle: CSSProperties = {
  width: "100%",
  minWidth: 56,
  font: "inherit",
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "2px 4px",
};

export function FormSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <fieldset style={sectionStyle}>
      <legend style={legendStyle}>{title}</legend>
      {hint && <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>{hint}</p>}
      {children}
    </fieldset>
  );
}

function unitSuffix(spec: FieldSpec): string {
  if (spec.unit) return ` (${spec.unit})`;
  if (spec.kind === "pct" || spec.kind === "pctlist") return " (%)";
  return "";
}

export function FieldControl({
  spec,
  value,
  onChange,
}: {
  spec: FieldSpec;
  value: string;
  onChange: (next: string) => void;
}) {
  const label = `${spec.label}${unitSuffix(spec)}`;
  if (spec.kind === "select") {
    return (
      <label className="ds-field" style={{ width: "100%" }}>
        <span className="ds-field__label">{label}</span>
        <select
          className="ds-field__input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          {(spec.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {spec.hint && <span className="ds-field__hint">{spec.hint}</span>}
      </label>
    );
  }
  const isList = spec.kind === "list" || spec.kind === "pctlist";
  return (
    <Field
      label={label}
      hint={spec.hint ?? (isList ? "Comma separated" : undefined)}
      type="text"
      inputMode={isList ? "text" : "decimal"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      spellCheck={false}
      autoComplete="off"
    />
  );
}

function cellInput(
  col: ColumnSpec,
  row: Row,
  label: string,
  onCell: (next: string) => void,
): ReactNode {
  const v = row[col.key] ?? "";
  if (col.kind === "flag") {
    return (
      <input
        type="checkbox"
        aria-label={label}
        checked={v === "yes"}
        onChange={(e) => onCell(e.target.checked ? "yes" : "")}
      />
    );
  }
  return (
    <input
      type="text"
      aria-label={label}
      inputMode={col.kind === "text" || col.kind === "pctlist" ? "text" : "decimal"}
      placeholder={col.placeholder}
      value={v}
      onChange={(e) => onCell(e.target.value)}
      style={cellInputStyle}
      spellCheck={false}
      autoComplete="off"
    />
  );
}

/** Editable table of repeating rows with add and remove controls. */
export function RowsEditor({
  spec,
  rows,
  onChange,
}: {
  spec: TableSpec;
  rows: Row[];
  onChange: (next: Row[]) => void;
}) {
  const setCell = (idx: number, key: string, value: string) => {
    onChange(rows.map((r, i) => (i === idx ? { ...r, [key]: value } : r)));
  };
  const removeRow = (idx: number) => onChange(rows.filter((_, i) => i !== idx));
  const addRow = () => onChange([...rows, blankRow(spec.columns)]);

  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <div style={{ fontSize: 12, color: "var(--text-primary)" }}>{spec.label}</div>
      {spec.hint && (
        <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>{spec.hint}</p>
      )}
      <div style={{ overflowX: "auto", minWidth: 0 }}>
        <table style={rowsTableStyle}>
          <thead>
            <tr>
              {spec.columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  style={{
                    ...cellStyle,
                    textAlign: c.kind === "text" || c.kind === "pctlist" ? "left" : "right",
                    fontWeight: 500,
                    color: "var(--text-mute)",
                  }}
                >
                  {c.label}
                </th>
              ))}
              <th scope="col" style={cellStyle}>
                <span className="u-sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td
                  colSpan={spec.columns.length + 1}
                  style={{ ...cellStyle, color: "var(--text-mute)" }}
                >
                  No rows. Add one or the analysis reports the missing input.
                </td>
              </tr>
            )}
            {rows.map((row, idx) => (
              <tr key={idx}>
                {spec.columns.map((c) => (
                  <td key={c.key} style={cellStyle}>
                    {cellInput(c, row, `${spec.label} row ${idx + 1} ${c.label}`, (next) =>
                      setCell(idx, c.key, next),
                    )}
                  </td>
                ))}
                <td style={cellStyle}>
                  <button
                    type="button"
                    className="btn btn--ghost"
                    aria-label={`Remove ${spec.label} row ${idx + 1}`}
                    onClick={() => removeRow(idx)}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={addRow}
          aria-label={`Add ${spec.label} row`}
        >
          Add row
        </button>
      </div>
    </div>
  );
}

/** Notice listing inputs that block the calculation. */
export function InputErrors({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  return (
    <div
      role="status"
      aria-label="Input problems"
      style={{ fontSize: 12, color: "var(--warn)" }}
    >
      {errors.join(" · ")}
    </div>
  );
}
