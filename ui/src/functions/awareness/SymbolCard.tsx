/**
 * SOSC symbol card: the composite score with its label, the signals it used
 * and its method, then one compact card per section (news, social, short
 * volume, positioning, insider, attention) with its provider and as-of stamp.
 * An unavailable section shows its reason. Values are shown as the payload
 * gives them; nothing is computed here.
 */
import "@/styles/awareness-sent.css";
import { formatUtcStamp } from "./FearGreedGauge";

export type SymbolSectionKey = "news" | "social" | "short_volume" | "positioning" | "insider" | "attention";

export interface SymbolCardSection {
  available?: boolean | null;
  reason?: string | null;
  provider?: string | null;
  as_of?: string | null;
  data?: Record<string, unknown> | null;
}

export interface SymbolCardComposite {
  score?: number | null;
  label?: string | null;
  used?: string[] | null;
  method?: string | null;
  reason?: string | null;
}

export interface SymbolCardPayload {
  status?: string;
  reason?: string | null;
  as_of?: string | null;
  variants?: string[] | null;
  composite?: SymbolCardComposite | null;
  sections?: Partial<Record<SymbolSectionKey, SymbolCardSection | null>> | null;
  available_sections?: number | string[] | null;
  notes?: string[] | null;
}

const SECTION_ORDER: SymbolSectionKey[] = [
  "news",
  "social",
  "short_volume",
  "positioning",
  "insider",
  "attention",
];

const SECTION_TITLES: Record<SymbolSectionKey, string> = {
  news: "News",
  social: "Social",
  short_volume: "Short volume",
  positioning: "Positioning",
  insider: "Insider",
  attention: "Attention",
};

export const MENTION_CHANGE_LABEL = "Mention change (derived, mentions vs 24 h ago)";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Signed composite score with 3 decimals, as the payload gives it. */
export function fmtComposite(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const sign = v > 0 ? "+" : v < 0 ? "−" : "";
  return `${sign}${Math.abs(v).toFixed(3)}`;
}

function fmtNumber(v: number): string {
  if (!Number.isFinite(v)) return "—";
  return v.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

function labelFor(key: string): string {
  if (key === "mention_change_pct") return MENTION_CHANGE_LABEL;
  return key.replace(/_/g, " ");
}

function fmtField(key: string, v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "number") return fmtNumber(v);
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") {
    if (v === "") return "—";
    if (key === "as_of" || key.endsWith("_at")) return formatUtcStamp(v) || v;
    return v;
  }
  if (Array.isArray(v)) {
    const prim = v.filter((x) => typeof x !== "object" || x === null);
    return prim.length ? prim.map((x) => fmtField(key, x)).join(", ") : "—";
  }
  return "—";
}

/** Key/value list of the scalar fields of one object. */
function KeyValues({ values }: { values: Record<string, unknown> }) {
  const entries = Object.entries(values).filter(
    ([, v]) => !isPlainObject(v) && !(Array.isArray(v) && v.some((x) => isPlainObject(x))),
  );
  if (entries.length === 0) return null;
  return (
    <dl className="aw-symcard__kv">
      {entries.map(([k, v]) => (
        <div key={k}>
          <dt>{labelFor(k)}</dt>
          <dd>{fmtField(k, v)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A list of objects (one row each) as a small table; columns are the scalar keys present. */
function ObjectTable({ name, rows }: { name: string; rows: Array<Record<string, unknown>> }) {
  const cols: string[] = [];
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (isPlainObject(v) || Array.isArray(v)) continue;
      if (!cols.includes(k)) cols.push(k);
    }
  }
  if (cols.length === 0) return null;
  return (
    <div className="aw-symcard__group">
      <h5>{name.replace(/_/g, " ")}</h5>
      <table className="aw-pos__table">
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c} scope="col">
                {labelFor(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {cols.map((c) => (
                <td key={c}>{fmtField(c, r[c])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Section data: scalar fields as key/value pairs; a nested object (for example
 * the wsb or apewisdom block of social) as its own group with its own as-of;
 * a list of objects as a small table.
 */
function SectionData({ data }: { data: Record<string, unknown> | null | undefined }) {
  const values = data ?? {};
  const entries = Object.entries(values);
  if (entries.length === 0) {
    return <p className="aw-card__empty">No values returned.</p>;
  }
  const nested = entries.filter(([, v]) => isPlainObject(v));
  const lists = entries.filter(
    (entry): entry is [string, Array<Record<string, unknown>>] =>
      Array.isArray(entry[1]) && entry[1].some((x) => isPlainObject(x)),
  );
  return (
    <>
      <KeyValues values={values} />
      {nested.map(([k, v]) => (
        <div key={k} className="aw-symcard__group">
          <h5>{k.replace(/_/g, " ")}</h5>
          <KeyValues values={v as Record<string, unknown>} />
        </div>
      ))}
      {lists.map(([k, rows]) => (
        <ObjectTable key={k} name={k} rows={rows.filter(isPlainObject)} />
      ))}
    </>
  );
}

function SectionCard({
  id,
  section,
}: {
  id: SymbolSectionKey;
  section: SymbolCardSection | null | undefined;
}) {
  const title = SECTION_TITLES[id];
  const headingId = `sym-${id}`;
  const provider = section?.provider ?? null;
  const asOf = section?.as_of ? formatUtcStamp(section.as_of) || section.as_of : null;
  return (
    <section className="aw-symcard" aria-labelledby={headingId} data-section={id}>
      <h4 id={headingId}>{title}</h4>
      <p className="aw-symcard__meta">
        {provider ?? "provider not reported"} · as of {asOf ?? "—"}
      </p>
      {!section ? (
        <p className="aw-card__empty">Awareness did not return this section.</p>
      ) : section.available !== true ? (
        <p className="aw-card__empty">{section.reason ?? "Not available."}</p>
      ) : (
        <SectionData data={section.data} />
      )}
    </section>
  );
}

export function SymbolCard({ card }: { card: SymbolCardPayload | null | undefined }) {
  if (!card) return null;
  const composite = card.composite ?? null;
  // `used` absent or null: the payload says nothing, so the line is omitted.
  // Only an explicit empty list means no directional signal was used.
  const used = composite?.used;
  const usingText = Array.isArray(used)
    ? used.length > 0
      ? `using ${used.join(" · ")}`
      : "no directional signal used"
    : null;
  const available =
    typeof card.available_sections === "number"
      ? card.available_sections
      : Array.isArray(card.available_sections)
        ? card.available_sections.length
        : null;
  const variants = card.variants ?? [];
  const notOk = card.status !== undefined && card.status !== "ok";
  const asOf = card.as_of ? formatUtcStamp(card.as_of) || card.as_of : null;

  return (
    <section className="aw-card aw-card--symbol" aria-labelledby="sosc-symbol-card">
      <h3 id="sosc-symbol-card" className="aw-card__title">
        Symbol card
      </h3>
      {notOk && card.reason ? (
        <p className="aw-card__empty" role="status">
          {card.reason}
        </p>
      ) : null}
      {composite ? (
        <div className="aw-symcard__composite" data-testid="sosc-composite">
          <span className="aw-symcard__score" aria-label="Composite score">
            {fmtComposite(composite.score)}
          </span>
          <strong className="aw-symcard__label">{composite.label ?? "—"}</strong>
          {usingText ? <span className="aw-symcard__meta">{usingText}</span> : null}
          {composite.score == null && composite.reason ? (
            <span className="aw-symcard__meta">{composite.reason}</span>
          ) : null}
          {composite.method ? (
            <p className="aw-regime__method">{composite.method}</p>
          ) : null}
        </div>
      ) : null}
      <p className="aw-symcard__meta">
        {available != null ? `${available} of ${SECTION_ORDER.length} sections available` : null}
        {available != null && variants.length > 0 ? " · " : null}
        {variants.length > 0 ? `symbol variants ${variants.join(", ")}` : null}
        {asOf ? ` · as of ${asOf}` : ""}
      </p>
      <div className="aw-symcard-grid">
        {SECTION_ORDER.map((key) => (
          <SectionCard key={key} id={key} section={card.sections?.[key]} />
        ))}
      </div>
      {card.notes && card.notes.length > 0 ? (
        <ul className="aw-regime__notes" aria-label="Symbol card notes">
          {card.notes.map((n, i) => (
            <li key={`${i}-${n}`}>{n}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
