/**
 * Shared pieces for the home-grid tiles: the source / as-of footer, the
 * symbol editor used by the symbol-list tiles, and a small stat cell.
 */
import { useState, type FormEvent, type ReactNode } from "react";
import { parseSymbolInput, MAX_SYMBOLS } from "./widget-math";

export function asOfLabel(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "no data yet";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "no data yet";
  return `${d.toISOString().slice(11, 19)} UTC`;
}

export function TileFooter({
  source,
  asOf,
  note,
}: {
  source: string;
  asOf: string;
  note?: ReactNode;
}) {
  return (
    <footer className="wgt__foot">
      <span>Source: {source}</span>
      <span>As of {asOf}</span>
      {note ? <span className="wgt__note">{note}</span> : null}
    </footer>
  );
}

export function StatCell({
  label,
  value,
  testId,
  title,
}: {
  label: string;
  value: ReactNode;
  testId?: string;
  title?: string;
}) {
  return (
    <div className="wgt__stat" data-testid={testId} title={title}>
      <span className="wgt__stat-label">{label}</span>
      <span className="wgt__stat-value">{value}</span>
    </div>
  );
}

/**
 * Adds and removes symbols of a list. Invalid input is refused with a message
 * instead of being dropped silently. The list is capped at MAX_SYMBOLS.
 */
export function SymbolEditor({
  label,
  symbols,
  onChange,
  testId,
  maxSymbols = MAX_SYMBOLS,
}: {
  label: string;
  symbols: readonly string[];
  onChange: (next: string[]) => void;
  testId: string;
  /** Cap for this list; defaults to the standard MAX_SYMBOLS. */
  maxSymbols?: number;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const sym = parseSymbolInput(draft);
    if (!sym) {
      setError("Enter a ticker such as AAPL or BTC-USD.");
      return;
    }
    if (symbols.includes(sym)) {
      setError(`${sym} is already in the list.`);
      return;
    }
    if (symbols.length >= maxSymbols) {
      setError(`The list holds at most ${maxSymbols} symbols.`);
      return;
    }
    setError(null);
    setDraft("");
    onChange([...symbols, sym]);
  };

  return (
    <div className="wgt__editor" data-testid={testId}>
      <form className="wgt__editor-form" onSubmit={submit} aria-label={label}>
        <label className="wgt__sr" htmlFor={`${testId}-input`}>
          {label}
        </label>
        <input
          id={`${testId}-input`}
          className="wgt__input"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError(null);
          }}
          placeholder="Add symbol"
          autoComplete="off"
          spellCheck={false}
          maxLength={24}
        />
        <button type="submit" className="wgt__btn" aria-label={`Add to ${label}`}>
          Add
        </button>
      </form>
      {error ? (
        <p className="wgt__error" role="alert">
          {error}
        </p>
      ) : null}
      <ul className="wgt__chips" aria-label={`${label} symbols`}>
        {symbols.map((s) => (
          <li key={s} className="wgt__chip">
            <span>{s}</span>
            <button
              type="button"
              className="wgt__chip-x"
              aria-label={`Remove ${s}`}
              onClick={() => onChange(symbols.filter((x) => x !== s))}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Horizontal share meter (0..1). A null share renders an empty track, not zero. */
export function ShareBar({
  value,
  label,
  testId,
}: {
  value: number | null;
  label: string;
  testId?: string;
}) {
  const pct = value == null ? null : Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className="wgt__share" data-testid={testId}>
      <div
        className="wgt__share-track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct == null ? undefined : Math.round(pct)}
        aria-valuetext={
          pct == null ? "no priced symbols" : `${Math.round(pct)} percent advancing`
        }
      >
        <span className="wgt__share-fill" style={{ width: `${pct ?? 0}%` }} />
      </div>
      <span className="wgt__share-label">{label}</span>
    </div>
  );
}
