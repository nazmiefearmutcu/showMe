/**
 * EQS visual criteria builder.
 *
 * Rows of field / operator / value compile to the EQS DSL through
 * lib/screener/criteria. The generated DSL is shown read-only with an explicit
 * "Use in query" action, so the typed query is never overwritten silently.
 */
import type { CSSProperties } from "react";
import {
  CRITERION_FIELDS,
  EMPTY_FACETS,
  SECTORS,
  applyUniversePick,
  compileCriteria,
  fieldByKey,
  newCriterion,
  opsFor,
  universePickValue,
  type Criterion,
  type CriterionOp,
  type ScreenerFacets,
  type UniversePickerField,
} from "@/lib/screener/criteria";

export interface EQSCriteriaBuilderProps {
  criteria: Criterion[];
  onChange: (next: Criterion[]) => void;
  onUseDsl: (dsl: string) => void;
  /** Region and exchange values seen in the last scan; empty before the first run. */
  facets?: ScreenerFacets;
}

const SECTOR_FIELD = "sector";

const PICKERS: ReadonlyArray<{
  field: UniversePickerField;
  label: string;
  anyLabel: string;
}> = [
  { field: "country", label: "Region", anyLabel: "Any region" },
  { field: "exchange", label: "Exchange", anyLabel: "Any exchange" },
  { field: "sector", label: "Sector", anyLabel: "Any sector" },
];

export function EQSCriteriaBuilder({
  criteria,
  onChange,
  onUseDsl,
  facets = EMPTY_FACETS,
}: EQSCriteriaBuilderProps) {
  const compiled = compileCriteria(criteria);
  const hasRows = criteria.length > 0;
  const canUse = compiled.dsl != null && compiled.dsl.length > 0;

  /** Options for a picker: scan facets (or the sector list), plus the current value so it never vanishes. */
  const pickerOptions = (field: UniversePickerField): string[] => {
    const base = field === "sector" ? [...SECTORS] : [...facets[field]];
    const current = universePickValue(criteria, field);
    if (current && !base.includes(current)) base.push(current);
    return base;
  };

  const update = (id: string, patch: Partial<Criterion>) =>
    onChange(
      criteria.map((c) => {
        if (c.id !== id) return c;
        const next = { ...c, ...patch };
        // Changing the field resets the operator when it no longer applies.
        if (patch.field !== undefined) {
          const ops = opsFor(fieldByKey(next.field));
          if (!ops.includes(next.op)) next.op = ops[0] as CriterionOp;
          next.value = "";
          next.value2 = "";
        }
        return next;
      }),
    );

  return (
    <div data-testid="eqs-builder" className="u-flex u-flex-col u-gap-8">
      <div
        role="group"
        aria-label="Universe filters"
        data-testid="eqs-universe-pickers"
        className="u-flex u-gap-6 u-flex-wrap u-items-center"
      >
        {PICKERS.map((p) => {
          const current = universePickValue(criteria, p.field);
          const options = pickerOptions(p.field);
          const noScan = p.field !== "sector" && facets[p.field].length === 0;
          return (
            <label key={p.field} className="u-flex u-gap-4 u-items-center u-text-10 u-text-mute">
              <span>{p.label}</span>
              <select
                aria-label={`${p.label} filter`}
                value={current}
                onChange={(e) => onChange(applyUniversePick(criteria, p.field, e.target.value))}
                style={selectStyle}
              >
                <option value="">{p.anyLabel}</option>
                {options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
              {noScan && (
                <span className="u-text-10 u-text-mute">run a screen to list values</span>
              )}
            </label>
          );
        })}
      </div>
      {criteria.map((c, index) => {
        const field = fieldByKey(c.field);
        const ops = opsFor(field);
        const issue = compiled.issues.find((i) => i.id === c.id);
        const isSector = c.field === SECTOR_FIELD;
        return (
          <div key={c.id} style={rowStyle} data-testid="eqs-criterion-row">
            <select
              aria-label={`Criterion ${index + 1} field`}
              value={c.field}
              onChange={(e) => update(c.id, { field: e.target.value })}
              style={selectStyle}
            >
              {CRITERION_FIELDS.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label}
                </option>
              ))}
            </select>
            <select
              aria-label={`Criterion ${index + 1} operator`}
              value={c.op}
              onChange={(e) => update(c.id, { op: e.target.value as CriterionOp })}
              style={selectStyle}
            >
              {ops.map((op) => (
                <option key={op} value={op}>
                  {op === "between" ? "between" : op}
                </option>
              ))}
            </select>
            {isSector ? (
              <select
                aria-label={`Criterion ${index + 1} value`}
                value={c.value}
                onChange={(e) => update(c.id, { value: e.target.value })}
                style={{ ...selectStyle, flex: 1, minWidth: 140 }}
              >
                <option value="">Choose a sector</option>
                {SECTORS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            ) : (
              <input
                aria-label={`Criterion ${index + 1} value`}
                value={c.value}
                placeholder={field?.unit ?? "value"}
                onChange={(e) => update(c.id, { value: e.target.value })}
                spellCheck={false}
                style={{ ...inputStyle, width: 110 }}
              />
            )}
            {c.op === "between" && (
              <>
                <span className="u-text-mute u-text-10">and</span>
                <input
                  aria-label={`Criterion ${index + 1} upper value`}
                  value={c.value2}
                  placeholder={field?.unit ?? "value"}
                  onChange={(e) => update(c.id, { value2: e.target.value })}
                  spellCheck={false}
                  style={{ ...inputStyle, width: 110 }}
                />
              </>
            )}
            <button
              type="button"
              className="btn btn--ghost u-btn-mini"
              aria-label={`Remove criterion ${index + 1}`}
              onClick={() => onChange(criteria.filter((x) => x.id !== c.id))}
            >
              Remove
            </button>
            {issue && (
              <span role="alert" className="u-text-10" style={issueStyle}>
                {issue.message}
              </span>
            )}
          </div>
        );
      })}

      <div className="u-flex u-gap-6 u-flex-wrap u-items-center">
        <button
          type="button"
          className="btn btn--ghost u-btn-mini"
          onClick={() => onChange([...criteria, newCriterion()])}
        >
          Add criterion
        </button>
        {hasRows && (
          <button
            type="button"
            className="btn btn--ghost u-btn-mini"
            onClick={() => onChange([])}
          >
            Clear criteria
          </button>
        )}
      </div>

      {hasRows && (
        <div style={previewStyle} data-testid="eqs-generated-dsl">
          <span className="u-text-10 u-text-mute">Generated DSL</span>
          <code className="u-mono u-text-11" style={codeStyle}>
            {compiled.dsl ?? "Fix the highlighted criteria to generate the DSL."}
          </code>
          <button
            type="button"
            className="btn btn--accent u-btn-mini"
            disabled={!canUse}
            onClick={() => compiled.dsl && onUseDsl(compiled.dsl)}
          >
            Use in query
          </button>
        </div>
      )}
    </div>
  );
}

const rowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};

const selectStyle: CSSProperties = {
  height: 26,
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  fontSize: "var(--font-size-sm)",
  padding: "0 6px",
};

const inputStyle: CSSProperties = {
  ...selectStyle,
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};

const issueStyle: CSSProperties = {
  color: "var(--negative)",
  flexBasis: "100%",
};

const previewStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
  padding: "6px 8px",
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
};

const codeStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflowWrap: "anywhere",
  color: "var(--text-secondary)",
};
