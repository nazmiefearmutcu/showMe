/**
 * Properties panel for the selected block. Single-line fields commit as the author
 * types, multi-line fields commit on blur (a half-typed new line would otherwise be
 * dropped by the list sanitiser). Every commit carries a coalesce key, so one undo
 * step covers one property's typing.
 */
import { useEffect, useState, type ReactNode } from "react";
import { FUNDAMENTAL_SOURCES, TONES, type Block } from "./model";

export interface PropsEditorProps {
  block: Block;
  onChange: (patch: Record<string, unknown>, coalesceKey: string) => void;
}

function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="rpt-field">
      <span className="rpt-field__label">{label}</span>
      {children}
      {hint ? <span className="rpt-field__hint">{hint}</span> : null}
    </label>
  );
}

export function PropsEditor({ block, onChange }: PropsEditorProps) {
  const id = block.id;
  const text = (
    key: string,
    value: string,
    opts?: { mono?: boolean; upper?: boolean; hint?: string; label?: string },
  ) => (
    <Field label={opts?.label ?? key} hint={opts?.hint}>
      <input
        className={opts?.mono ? "rpt-input rpt-input--mono" : "rpt-input"}
        value={value}
        onChange={(e) =>
          onChange(
            { [key]: opts?.upper ? e.target.value.toUpperCase() : e.target.value },
            `${id}:${key}`,
          )
        }
      />
    </Field>
  );
  const area = (key: string, value: string, hint?: string, mono = false) => (
    <Field label={key} hint={hint}>
      <textarea
        className={
          mono ? "rpt-input rpt-input--mono rpt-input--area" : "rpt-input rpt-input--area"
        }
        value={value}
        rows={5}
        onChange={(e) => onChange({ [key]: e.target.value }, `${id}:${key}`)}
      />
    </Field>
  );
  const dataFields = (
    b: { code: string; symbol: string; field: string },
    withField: boolean,
  ) => (
    <>
      {text("code", b.code, {
        upper: true,
        hint: "Function code, for example DES or ECO. Empty means unbound.",
      })}
      {text("symbol", b.symbol, {
        upper: true,
        hint: "Ticker or pair for symbol functions, such as AAPL or BTCUSDT.",
      })}
      {withField
        ? text("field", b.field, {
            hint: "Column or key from the result, for example close. Empty uses the first numeric column.",
          })
        : null}
    </>
  );

  switch (block.type) {
    case "heading":
      return (
        <>
          {text("text", block.text, { label: "Text" })}
          <Field label="Level">
            <select
              className="rpt-input"
              value={block.level}
              onChange={(e) => onChange({ level: Number(e.target.value) }, `${id}:level`)}
            >
              <option value={1}>Level 1</option>
              <option value={2}>Level 2</option>
              <option value={3}>Level 3</option>
            </select>
          </Field>
        </>
      );
    case "text":
      return area(
        "markdown",
        block.markdown,
        "Supports **bold**, *italic*, `code`, lists and https links.",
      );
    case "table":
      return (
        <>
          {text("title", block.title)}
          {dataFields(block, false)}
          <Field label="Rows shown" hint="1 to 200">
            <input
              type="number"
              className="rpt-input rpt-input--num"
              min={1}
              max={200}
              value={block.maxRows}
              onChange={(e) =>
                onChange({ maxRows: Number(e.target.value) }, `${id}:maxRows`)
              }
            />
          </Field>
        </>
      );
    case "chart":
      return (
        <>
          {text("title", block.title)}
          {dataFields(block, true)}
        </>
      );
    case "sparkline":
      return (
        <>
          {text("label", block.label)}
          {dataFields(block, true)}
        </>
      );
    case "stat":
      return (
        <>
          {text("label", block.label)}
          {text("value", block.value, {
            hint: "Typed by you. Shown as entered, never as a live figure.",
          })}
          {text("unit", block.unit)}
        </>
      );
    case "market":
      return (
        <>
          {text("symbol", block.symbol, {
            upper: true,
            hint: "Live price from the quote feed, refreshed every 15 seconds.",
          })}
          {text("label", block.label)}
        </>
      );
    case "fundamental":
      return (
        <>
          {text("symbol", block.symbol, {
            upper: true,
            hint:
              block.source === "DES"
                ? "Key statistics from DES for this symbol."
                : "Filings ratios from FA for this symbol.",
          })}
          <Field
            label="source"
            hint="FA reads filings ratios. DES reads key statistics, including P/B (priceToBook)."
          >
            <select
              className="rpt-input"
              value={block.source}
              onChange={(e) =>
                onChange({ source: e.target.value }, `${id}:source`)
              }
            >
              {FUNDAMENTAL_SOURCES.map((opt) => (
                <option key={opt} value={opt}>
                  {opt === "DES" ? "DES key statistics" : "FA filings ratios"}
                </option>
              ))}
            </select>
          </Field>
          {text("field", block.field, {
            hint:
              block.source === "DES"
                ? "A DES key, for example priceToBook (P/B), trailingPE or forwardPE."
                : "An FA ratio, for example return_on_equity, gross_margin or current_ratio.",
          })}
          {text("label", block.label)}
        </>
      );
    case "callout":
      return (
        <>
          <Field label="Tone">
            <select
              className="rpt-input"
              value={block.tone}
              onChange={(e) => onChange({ tone: e.target.value }, `${id}:tone`)}
            >
              {TONES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </Field>
          {area("text", block.text)}
        </>
      );
    case "code":
      return area(
        "text",
        block.text,
        "Shown as preformatted text. Nothing is executed.",
        true,
      );
    case "quote":
      return (
        <>
          {area("text", block.text)}
          {text("attribution", block.attribution)}
        </>
      );
    case "list":
      return <ListEditor block={block} onChange={onChange} />;
    case "image":
      return (
        <>
          {text("src", block.src, {
            hint: "https address, or data:image/png;base64 data. Other schemes are refused.",
          })}
          {text("alt", block.alt)}
        </>
      );
    case "toc":
      return text("title", block.title, {
        hint: "Lists every heading in the report, in order.",
      });
    case "divider":
    case "pagebreak":
      return <p className="rpt-muted">This block has no settings.</p>;
  }
}

/** Items are edited as one line per entry and committed on blur, so a new empty line can be typed. */
function ListEditor({
  block,
  onChange,
}: {
  block: Extract<Block, { type: "list" }>;
  onChange: PropsEditorProps["onChange"];
}) {
  const joined = block.items.join("\n");
  const [draft, setDraft] = useState(joined);
  useEffect(() => {
    setDraft(joined);
  }, [block.id, joined]);
  return (
    <>
      <label className="rpt-field rpt-field--row">
        <input
          type="checkbox"
          checked={block.ordered}
          onChange={(e) => onChange({ ordered: e.target.checked }, `${block.id}:ordered`)}
        />
        <span className="rpt-field__label">Numbered</span>
      </label>
      <Field label="Items" hint="One item per line. Applied when you leave the field.">
        <textarea
          className="rpt-input rpt-input--area"
          rows={6}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => onChange({ items: draft.split("\n") }, `${block.id}:items:blur`)}
        />
      </Field>
    </>
  );
}
