/**
 * MSENT Awareness regime card: the market score and label, components used of
 * total, the method, the BTC/ETH sub-scores, one row per market component and
 * the notes. An unused component stays visible, muted, with its reason and a
 * "—" score. A regime that is not ok shows its reason instead of any number.
 */
import "@/styles/awareness-sent.css";
import { fearGreedZone, formatUtcStamp } from "./FearGreedGauge";

export interface RegimeComponent {
  key: string;
  label: string;
  indicator?: string | null;
  provider?: string | null;
  /** 1 = a higher value scores as greed; -1 = a higher value scores as fear. */
  direction?: number | null;
  value?: unknown;
  as_of?: string | null;
  percentile_1y?: number | null;
  z_252?: number | null;
  score?: number | null;
  used?: boolean | null;
  reason?: string | null;
}

export interface RegimeBlock {
  score?: number | null;
  label?: string | null;
  components_used?: number | null;
  components_total?: number | null;
  method?: string | null;
  components?: RegimeComponent[] | null;
}

export interface MsentRegime {
  status?: string;
  reason?: string | null;
  market?: RegimeBlock | null;
  crypto?: { BTC?: RegimeBlock | null; ETH?: RegimeBlock | null } | null;
  notes?: string[] | null;
  generated_at?: string | null;
}

/** Literal hint for the sign of a component's direction. */
export function directionHint(direction: number | null | undefined): string | null {
  if (direction === 1) return "higher = greed";
  if (direction === -1) return "higher = fear";
  return null;
}

function fmtDigits(v: number | null | undefined, digits: number): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toFixed(digits);
}

/** The component value exactly as the payload gives it. */
function fmtValue(v: unknown): string {
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "—";
  if (typeof v === "string" && v.trim()) return v;
  return "—";
}

function fmtStamp(iso: string | null | undefined): string {
  return iso ? formatUtcStamp(iso) || "—" : "—";
}

export function RegimeSection({
  regime,
  fallbackNote,
}: {
  regime: MsentRegime | null | undefined;
  /** Honest note used when Awareness returned no regime at all. */
  fallbackNote: string;
}) {
  if (!regime) {
    return (
      <section className="aw-card aw-card--regime" aria-labelledby="msent-regime">
        <h3 id="msent-regime" className="aw-card__title">
          Awareness regime
        </h3>
        <p className="aw-card__empty">No data yet. {fallbackNote}</p>
      </section>
    );
  }

  const market = regime.market ?? null;
  const notOk = regime.status !== "ok";
  if (notOk || !market || market.score == null || !Number.isFinite(market.score)) {
    return (
      <section className="aw-card aw-card--regime" aria-labelledby="msent-regime">
        <h3 id="msent-regime" className="aw-card__title">
          Awareness regime
        </h3>
        <p className="aw-card__empty" role="status">
          {regime.reason ?? "No regime score returned."}
        </p>
        <p className="aw-card__asof">{regime.generated_at ? `as of ${fmtStamp(regime.generated_at)}` : "as of —"}</p>
      </section>
    );
  }

  const used = market.components_used ?? null;
  const total = market.components_total ?? null;
  const components = market.components ?? [];
  const color = fearGreedZone(market.score).color;

  return (
    <section className="aw-card aw-card--regime" aria-labelledby="msent-regime">
      <h3 id="msent-regime" className="aw-card__title">
        Awareness regime
      </h3>
      <div className="aw-regime__head">
        <span
          className="aw-regime__score"
          style={{ color }}
          data-testid="msent-regime-score"
        >
          {fmtDigits(market.score, 1)} · {market.label ?? "—"}
        </span>
        <span className="aw-regime__count" data-testid="msent-regime-count">
          {used ?? "—"} of {total ?? "—"} components
        </span>
      </div>
      {market.method ? <p className="aw-regime__method">{market.method}</p> : null}
      <ul className="aw-regime__crypto" aria-label="Crypto regime sub-scores">
        {(["BTC", "ETH"] as const).map((k) => {
          const c = regime.crypto?.[k];
          if (!c) return null;
          const cUsed = c.components_used ?? null;
          const cTotal = c.components_total ?? null;
          return (
            <li key={k} data-testid={`msent-regime-${k.toLowerCase()}`}>
              <strong>{k}</strong> {fmtDigits(c.score, 1)} · {c.label ?? "—"}
              {cUsed != null || cTotal != null ? (
                <span className="aw-regime__count">
                  {" "}
                  ({cUsed ?? "—"} of {cTotal ?? "—"} components)
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {components.length > 0 ? (
        <div className="aw-pos__scroll">
          <table className="aw-regime__table">
            <caption className="aw-card__empty" style={{ textAlign: "left" }}>
              Market components
            </caption>
            <thead>
              <tr>
                <th scope="col">Label</th>
                <th scope="col">Indicator</th>
                <th scope="col">Value</th>
                <th scope="col">1y percentile</th>
                <th scope="col">z (252d)</th>
                <th scope="col">Score</th>
                <th scope="col">As of</th>
              </tr>
            </thead>
            <tbody>
              {components.map((c) => {
                const unused = c.used === false;
                const hint = directionHint(c.direction);
                return (
                  <tr
                    key={c.key}
                    className={unused ? "aw-regime__row aw-regime__row--unused" : "aw-regime__row"}
                    data-used={unused ? "false" : "true"}
                  >
                    <th scope="row">
                      {c.label}
                      {unused ? (
                        <span className="aw-regime__reason">{c.reason ?? "not used"}</span>
                      ) : null}
                    </th>
                    <td>
                      {c.indicator ?? "—"}
                      {c.provider ? (
                        <span className="aw-regime__source"> {c.provider}</span>
                      ) : null}
                      {hint ? <span className="aw-regime__dir">{hint}</span> : null}
                    </td>
                    <td className="aw-regime__num">{fmtValue(c.value)}</td>
                    <td className="aw-regime__num">{fmtDigits(c.percentile_1y, 1)}</td>
                    <td className="aw-regime__num">{fmtDigits(c.z_252, 2)}</td>
                    <td className="aw-regime__num">
                      {unused ? "—" : fmtDigits(c.score, 1)}
                    </td>
                    <td>{fmtStamp(c.as_of)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="aw-card__empty">No market components returned.</p>
      )}
      {regime.notes && regime.notes.length > 0 ? (
        <ul className="aw-regime__notes" aria-label="Regime notes">
          {regime.notes.map((n, i) => (
            <li key={`${i}-${n}`}>{n}</li>
          ))}
        </ul>
      ) : null}
      <p className="aw-card__asof">
        {regime.generated_at ? `as of ${fmtStamp(regime.generated_at)}` : "as of —"}
      </p>
    </section>
  );
}
