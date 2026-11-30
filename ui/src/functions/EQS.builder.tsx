/**
 * EQS visual criteria builder.
 *
 * Rows of field / operator / value compile to the EQS DSL through
 * lib/screener/criteria, so the builder and the typed query share one engine
 * path. The generated DSL is shown in an editable box. Hand edits are kept as
 * they are: while the box differs from the generated text, a note says so, and
 * "Regenerate from rows" puts the generated text back. Nothing overwrites a
 * hand edit silently.
 *
 * The sort control sends the backend `sort_by`, which decides which rows the
 * row limit keeps. Each picker says how many scanned rows reported its field.
 */
import { useState, type CSSProperties } from "react";
import {
  CRITERION_FIELDS,
  DEFAULT_EQS_SORT,
  EMPTY_FACET_COVERAGE,
  EQS_SORT_OPTIONS,
  SECTORS,
  applyUniversePick,
  compileCriteria,
  fieldByKey,
  newCriterion,
  opsFor,
  pickerCoverageNote,
  universePickValue,
  type Criterion,
  type CriterionOp,
  type FacetCoverage,
  type ScreenerFacets,
  type UniversePickerField,
  EMPTY_FACETS,
} from "@/lib/screener/criteria";

export interface EQSCriteriaBuilderProps {
  criteria: Criterion[];
  onChange: (next: Criterion[]) => void;
  onUseDsl: (dsl: string) => void;
  /** Region, exchange and sector values seen in the last scan; empty before the first run. */
  facets?: ScreenerFacets;
  /** Rows that reported each facet in the last scan; null before the first run. */
  facetCoverage?: FacetCoverage;
  /** Current backend sort key (`sort_by`). */
  sortBy?: string;
  onSortByChange?: (key: string) => void;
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
  facetCoverage = EMPTY_FACET_COVERAGE,
  sortBy = DEFAULT_EQS_SORT,
  onSortByChange,
}: EQSCriteriaBuilderProps) {
  const compiled = compileCriteria(criteria);
  const hasRows = criteria.length > 0;
  const generatedDsl = compiled.dsl ?? "";
  // null = the box follows the rows. A string = the user typed in it, and it is kept.
  const [dslDraft, setDslDraft] = useState<string | null>(null);
  const dslText = dslDraft ?? generatedDsl;
  const handEdited = dslDraft !== null && dslDraft.trim() !== generatedDsl.trim();
  const canUse = dslText.trim().length > 0;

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
          const note =
            p.field === SECTOR_FIELD
              ? null
              : pickerCoverageNote(facets[p.field], facetCoverage[p.field]);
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
              {note && (
                <span className="u-text-10 u-text-mute" data-testid={`eqs-picker-note-${p.field}`}>
                  {note}
                </span>
              )}
            </label>
          );
        })}
      </div>

      {onSortByChange && (
        <div className="u-flex u-gap-6 u-flex-wrap u-items-center" data-testid="eqs-sort">
          <label className="u-flex u-gap-4 u-items-center u-text-10 u-text-mute">
            <span>Sort</span>
            <select
              aria-label="Sort scan results"
              value={sortBy}
              onChange={(e) => onSortByChange(e.target.value)}
              style={selectStyle}
            >
              {EQS_SORT_OPTIONS.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <span className="u-text-10 u-text-mute">the row limit keeps the first rows in this order</span>
        </div>
      )}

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
                Criterion {index + 1}: {issue.message}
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
          <div className="u-flex u-gap-6 u-items-center u-flex-wrap">
            <label htmlFor="eqs-dsl-preview" className="u-text-10 u-text-mute">
              Generated DSL (editable)
            </label>
            {handEdited && (
              <span className="u-text-10" data-testid="eqs-dsl-edited" style={{ color: "var(--warn)" }}>
                Edited by hand. Rows no longer set this text.
              </span>
            )}
          </div>
          <textarea
            id="eqs-dsl-preview"
            className="u-mono u-text-11"
            rows={2}
            spellCheck={false}
            value={dslText}
            placeholder={compiled.dsl == null ? "Fix the highlighted criteria to generate the DSL." : undefined}
            onChange={(e) => setDslDraft(e.target.value)}
            style={codeStyle}
          />
          <div className="u-flex u-gap-6 u-flex-wrap">
            <button
              type="button"
              className="btn btn--accent u-btn-mini"
              disabled={!canUse}
              onClick={() => onUseDsl(dslText.trim())}
            >
              Use in query
            </button>
            {handEdited && (
              <button
                type="button"
                className="btn btn--ghost u-btn-mini"
                onClick={() => setDslDraft(null)}
              >
                Regenerate from rows
              </button>
            )}
          </div>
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
  flexDirection: "column",
  gap: 6,
  padding: "6px 8px",
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
};

const codeStyle: CSSProperties = {
  width: "100%",
  minWidth: 0,
  resize: "vertical",
  background: "var(--surface-1)",
  color: "var(--text-secondary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  padding: "4px 6px",
  fontFamily: "JetBrains Mono, monospace",
};
