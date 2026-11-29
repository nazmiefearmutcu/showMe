/**
 * MSENT positioning card: CFTC commitments of traders, CBOE put/call, FINRA
 * short volume and crypto derivatives volatility. Each section renders as a
 * small table built from the row keys the payload carries. A section with
 * available:false shows its header and reason and no table; no zeros are drawn.
 */
import "@/styles/awareness-sent.css";

export type PositioningSectionKey = "cot" | "put_call" | "short_volume" | "crypto_derivatives";

export interface PositioningSectionData {
  label?: string | null;
  available?: boolean | null;
  reason?: string | null;
  rows?: Array<Record<string, unknown>> | null;
}

export interface MsentPositioning {
  status?: string;
  reason?: string | null;
  sections?: Partial<Record<PositioningSectionKey, PositioningSectionData | null>> | null;
  notes?: string[] | null;
  generated_at?: string | null;
}

const SECTION_ORDER: PositioningSectionKey[] = [
  "cot",
  "put_call",
  "short_volume",
  "crypto_derivatives",
];

const SECTION_TITLES: Record<PositioningSectionKey, string> = {
  cot: "CFTC commitments of traders",
  put_call: "CBOE put/call ratio",
  short_volume: "FINRA short volume",
  crypto_derivatives: "Crypto derivatives volatility",
};

/** Row keys that hold nested objects (for example `meta`) are not table columns. */
function columnsOf(rows: Array<Record<string, unknown>>): string[] {
  const cols: string[] = [];
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (v !== null && typeof v === "object") continue;
      if (!cols.includes(k)) cols.push(k);
    }
  }
  return cols;
}

function humanize(key: string): string {
  return key.replace(/_/g, " ");
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "—";
    return v.toLocaleString("en-US", { maximumFractionDigits: 6 });
  }
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v === "" ? "—" : v;
  return "—";
}

function SectionBlock({
  id,
  section,
}: {
  id: PositioningSectionKey;
  section: PositioningSectionData | null | undefined;
}) {
  const title = section?.label ?? SECTION_TITLES[id];
  const headingId = `msent-pos-${id}`;
  if (!section) {
    return (
      <div className="aw-pos__section">
        <h4 id={headingId}>{title}</h4>
        <p className="aw-card__empty">Awareness did not return this section.</p>
      </div>
    );
  }
  if (section.available !== true) {
    return (
      <div className="aw-pos__section">
        <h4 id={headingId}>{title}</h4>
        <p className="aw-card__empty">{section.reason ?? "Not available."}</p>
      </div>
    );
  }
  const rows = section.rows ?? [];
  if (rows.length === 0) {
    return (
      <div className="aw-pos__section">
        <h4 id={headingId}>{title}</h4>
        <p className="aw-card__empty">{section.reason ?? "No rows returned."}</p>
      </div>
    );
  }
  const cols = columnsOf(rows);
  return (
    <div className="aw-pos__section">
      <h4 id={headingId}>{title}</h4>
      <div className="aw-pos__scroll">
        <table className="aw-pos__table" aria-labelledby={headingId}>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c} scope="col">
                  {humanize(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {cols.map((c) => (
                  <td key={c} className={typeof r[c] === "number" ? "aw-regime__num" : undefined}>
                    {cell(r[c])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function PositioningSection({
  positioning,
  fallbackNote,
}: {
  positioning: MsentPositioning | null | undefined;
  /** Honest note used when Awareness returned no positioning block at all. */
  fallbackNote: string;
}) {
  if (!positioning) {
    return (
      <section className="aw-card aw-card--positioning" aria-labelledby="msent-positioning">
        <h3 id="msent-positioning" className="aw-card__title">
          Positioning
        </h3>
        <p className="aw-card__empty">No data yet. {fallbackNote}</p>
      </section>
    );
  }
  const notOk = positioning.status !== "ok";
  return (
    <section className="aw-card aw-card--positioning" aria-labelledby="msent-positioning">
      <h3 id="msent-positioning" className="aw-card__title">
        Positioning
      </h3>
      {notOk && positioning.reason ? (
        <p className="aw-card__empty" role="status">
          {positioning.reason}
        </p>
      ) : null}
      {SECTION_ORDER.map((key) => (
        <SectionBlock key={key} id={key} section={positioning.sections?.[key]} />
      ))}
      {positioning.notes && positioning.notes.length > 0 ? (
        <ul className="aw-regime__notes" aria-label="Positioning notes">
          {positioning.notes.map((n, i) => (
            <li key={`${i}-${n}`}>{n}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
