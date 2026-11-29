import type { AwarenessProvider, DatasetFreshness, FeedHealth } from "./types";

/**
 * 24px strip under a pane toolbar that tells the trader how fresh the data is.
 *
 * - Normal variant: green/amber/red dots with feed counts (when `feedHealth` is
 *   given), each dataset's freshness (when `datasets` is given) and the newest
 *   successful provider update.
 * - Warn variant (a dataset stale/down/empty, or a provider degraded/down): keeps the
 *   data visible and says which dataset or provider is behind and since when.
 */
export interface ProviderHealthStripProps {
  providers?: AwarenessProvider[];
  feedHealth?: FeedHealth;
  generatedAt?: string | null;
  /** `data.dataset_freshness` rows (Awareness `/status`) for the datasets this pane shows. */
  datasets?: DatasetFreshness[] | null;
  /**
   * `data.freshness` rows of a calendar answer: the providers the function relies on, each with
   * `backs_rows`. When given, a failing provider that is not relied on, or that backs no row of the
   * answer, is a muted coverage note instead of the warning (the backend already said so).
   */
  relied?: unknown;
  nowMs?: number;
}

interface ReliedRow {
  provider: string;
  backs_rows?: boolean;
}

function reliedRows(raw: unknown): ReliedRow[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (r): r is ReliedRow => Boolean(r) && typeof (r as { provider?: unknown }).provider === "string",
  );
}

const DATASET_PROBLEM = new Set(["stale", "down", "empty"]);

/** A provider error as one readable line: whitespace collapsed, capped at 140 characters (full text in the title). */
const ERROR_MAX = 140;
function shortError(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > ERROR_MAX ? `${flat.slice(0, ERROR_MAX - 1)}…` : flat;
}

function datasetLine(d: DatasetFreshness, nowMs: number): string {
  const newest = d.newest_at ?? null;
  const ago = newest ? minutesAgo(newest, nowMs) : null;
  const when = newest
    ? ` (newest ${hhmmUtc(newest)} UTC${ago !== null ? `, ${ago} min ago` : ""})`
    : "";
  return `${d.dataset} data ${d.status}${d.reason ? `: ${d.reason}` : ""}${when}`;
}

function minutesAgo(iso: string, nowMs: number): number | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.round((nowMs - t) / 60000));
}

function hhmmUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--";
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function ProviderHealthStrip({
  providers = [],
  feedHealth,
  generatedAt,
  datasets,
  relied,
  nowMs = Date.now(),
}: ProviderHealthStripProps) {
  const down = providers.filter((p) => p.status === "degraded" || p.status === "down");
  const reliedList = reliedRows(relied);
  const backing = reliedList
    ? new Map(reliedList.map((r) => [r.provider, r.backs_rows !== false]))
    : null;
  // Without relied rows every failing provider warns (unchanged). With them, only a relied provider
  // that backs rows warns; the others only miss coverage.
  const failing = backing ? down.filter((p) => backing.get(p.provider) === true) : down;
  const coverageOnly = backing ? down.filter((p) => backing.get(p.provider) !== true) : [];
  const sets = (datasets ?? []).filter((d) => d && typeof d.dataset === "string");
  const behind = sets.filter((d) => DATASET_PROBLEM.has(String(d.status)));
  const lastOk = providers
    .map((p) => p.last_ok_at)
    .filter((v): v is string => Boolean(v))
    .sort()
    .at(-1);

  if (failing.length > 0 || behind.length > 0) {
    // Staleness belongs to the failing provider: show its own last successful
    // fetch, never the global max (which can be fresh while this one is down).
    const first = failing[0];
    const ownOk = first?.last_ok_at ?? null;
    const ago = ownOk ? minutesAgo(ownOk, nowMs) : null;
    const since = ownOk
      ? ` (last good ${hhmmUtc(ownOk)} UTC${ago !== null ? `, ${ago} min ago` : ""})`
      : " (no successful fetch on record)";
    return (
      <div className="aw-health aw-health--warn" role="status">
        <span aria-hidden="true">⏱</span>
        {behind.length > 0 ? (
          <span data-testid="aw-health-dataset">
            {datasetLine(behind[0], nowMs)}
            {behind.length > 1 ? ` (+${behind.length - 1} more dataset${behind.length > 2 ? "s" : ""})` : ""}
          </span>
        ) : null}
        {first ? (
          <span title={first.last_error ?? undefined}>
            {first.provider} {first.status === "down" ? "failing" : "degraded"}
            {first.last_error ? `: ${shortError(first.last_error)}` : ""}
            {since}
            {failing.length > 1 ? ` (+${failing.length - 1} more)` : ""}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="aw-health" role="status">
      {coverageOnly.length > 0 ? (
        <span
          className="aw-health__coverage"
          data-testid="aw-health-coverage"
          title={coverageOnly.map((p) => `${p.provider}: ${p.last_error ?? p.status}`).join(" | ")}
        >
          <span className="aw-dot aw-dot--warn" aria-hidden="true" /> {coverageOnly.map((p) => p.provider).join(", ")}{" "}
          {coverageOnly.length === 1 ? "is" : "are"} down; no row here comes from{" "}
          {coverageOnly.length === 1 ? "it" : "them"}
        </span>
      ) : null}
      {sets.length > 0 ? (
        <span className="aw-health__datasets" data-testid="aw-health-datasets">
          {sets.map((d, i) => {
            const newest = d.newest_at ?? null;
            const ago = newest ? minutesAgo(newest, nowMs) : null;
            const fresh = d.status === "fresh";
            return (
              <span key={d.dataset}>
                {i > 0 ? " · " : null}
                <span className={`aw-dot ${fresh ? "aw-dot--ok" : "aw-dot--warn"}`} aria-hidden="true" />{" "}
                {d.dataset} {fresh ? "fresh" : `freshness ${d.status}`}
                {ago !== null ? ` (newest ${ago} min ago)` : ""}
              </span>
            );
          })}
        </span>
      ) : null}
      {feedHealth ? (
        <span className="aw-health__feeds">
          <span className="aw-dot aw-dot--ok" aria-hidden="true" /> {feedHealth.ok ?? 0} feeds fresh
          {(feedHealth.degraded ?? 0) + (feedHealth.down ?? 0) > 0 ? (
            <>
              {" · "}
              <span className="aw-dot aw-dot--warn" aria-hidden="true" />{" "}
              {(feedHealth.degraded ?? 0) + (feedHealth.down ?? 0)} stale
            </>
          ) : null}
        </span>
      ) : null}
      {lastOk ? (
        <span className="aw-health__updated">
          Most recent successful fetch of any provider {hhmmUtc(lastOk)} UTC
        </span>
      ) : generatedAt ? (
        <span className="aw-health__updated">Generated {hhmmUtc(generatedAt)} UTC</span>
      ) : null}
    </div>
  );
}
