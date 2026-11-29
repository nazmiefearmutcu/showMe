/**
 * TOP — Awareness-backed news feed (story-first list).
 *
 * Source of truth is the awareness-markets service via the TOP function. Rows are
 * story leads (`story=true` collapse happens server-side); "+N sources" expands the
 * story's publishers and the drawer shows the full story. No sample data, no
 * fallback feeds: awareness down renders the unavailable state.
 *
 * TOP never shows low-quality news: the quality floor offers premium or standard only.
 *
 * Params sent: hours, limit, min_quality, topics, asset_classes, countries, q.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Pane, PaneBody, PaneHeader } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { NewsFrame } from "./awareness/NewsFrame";
import { floorOption, hourOption } from "./awareness/format";
import type { NewsPayload, NewsRow } from "./awareness/news-types";
import {
  LoadStatePill,
  RefreshButton,
  SegmentedControl,
  FunctionControlGroup,
} from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import "@/styles/awareness-corpact.css";

const REFRESH_MS = 60_000;
const HOUR_OPTIONS: readonly number[] = [6, 24, 72, 168];
// Premium or standard only. Low-quality news is never shown on TOP (the backend clamps a low request).
const FLOOR_OPTIONS: readonly string[] = ["premium", "standard"];
// Asset-class tags exactly as the awareness taxonomy and the TOP seed spell them.
const ASSET_OPTIONS: readonly string[] = [
  "all",
  "equities",
  "indices",
  "fx",
  "rates",
  "credit",
  "commodities",
  "crypto",
  "macro",
];
const ASSET_LABEL: Record<string, string> = {
  all: "All",
  equities: "Equities",
  indices: "Indices",
  fx: "FX",
  rates: "Rates",
  credit: "Credit",
  commodities: "Commodities",
  crypto: "Crypto",
  macro: "Macro",
};
const FLOOR_LABEL: Record<string, string> = {
  premium: "Premium",
  standard: "Standard and above",
};

/** The quality gate's counts for the window (Awareness /quality/gate, carried as data.gate). */
export interface QualityGate {
  available?: boolean;
  reason?: string | null;
  window_hours?: number | null;
  total?: number | null;
  by_label?: Partial<Record<"premium" | "standard" | "low" | "rejected", number>> | null;
  reasons?: Array<{ key: string; count: number }> | null;
}

/** Friendly labels for the gate's reject and cap reasons. Unknown keys are shown as readable words. */
export const GATE_REASON_LABEL: Record<string, string> = {
  non_finance: "Off-topic for markets",
  substance: "Headline only, no summary",
  tier4_cap: "Low-tier publisher cap",
  low_relevance_cap: "Low market relevance",
  future_timestamp: "Future timestamp",
  premium_cap: "Premium cap (not rejected)",
  learned_promo: "Promo / sponsored",
  learned_offtopic: "Off-topic (model)",
  title_too_short: "Title too short",
  roundup_cap: "Roundup / listicle",
  duplicate_of: "Duplicate of another item",
  missing_timestamp: "Missing timestamp",
  syndicated: "Syndicated copy",
  auto_generated: "Auto-generated",
};

/** The friendly label, or the key made readable ("paywalled_no_summary" -> "Paywalled no summary"). */
export function gateReasonLabel(key: string): string {
  const known = GATE_REASON_LABEL[key];
  if (known) return known;
  const words = key.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

const GATE_EXPLAINER =
  "Every item is scored on its publisher tier, depth and market relevance. Rejected items are never shown and low-scoring ones are held back; headline-only and off-topic items that pass are labelled on their row.";
const GATE_SCOPE_NOTE = "Counts cover every item scored in the window, before this list's filters.";

/** Sum of the given label counts, or null when none of them is reported (never a guessed zero). */
function labelSum(
  by: QualityGate["by_label"],
  keys: Array<"premium" | "standard" | "low" | "rejected">,
): number | null {
  if (!by) return null;
  const present = keys.map((k) => by[k]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (present.length === 0) return null;
  return present.reduce((n, v) => n + v, 0);
}

function countText(value: number | null): string {
  return value === null ? "—" : value.toLocaleString("en-US");
}

export function QualityGatePanel({ gate, hours }: { gate: QualityGate | undefined; hours: number }) {
  if (!gate) return null;
  const windowHours = typeof gate.window_hours === "number" ? gate.window_hours : hours;
  const heading = `Quality gate · all news, last ${windowHours} h`;
  if (gate.available !== true) {
    // The gate is an aside: when it cannot be read, say why in one muted line and keep the news list.
    return (
      <aside className="aw-gate" aria-label="Quality gate">
        <h3 className="aw-gate__title">{heading}</h3>
        <p className="aw-gate__muted">
          Quality gate counts unavailable{gate.reason ? `: ${gate.reason}` : "."}
        </p>
      </aside>
    );
  }
  const by = gate.by_label ?? null;
  const shown = labelSum(by, ["premium", "standard"]);
  const held = labelSum(by, ["low"]);
  const rejected = labelSum(by, ["rejected"]);
  const reasons = Array.isArray(gate.reasons) ? gate.reasons : [];
  return (
    <aside className="aw-gate" aria-label="Quality gate">
      <h3 className="aw-gate__title">{heading}</h3>
      <p className="aw-gate__muted">{GATE_SCOPE_NOTE}</p>
      <dl className="aw-gate__counts">
        <div className="aw-gate__count">
          <dt>Passed the gate</dt>
          <dd>{countText(shown)}</dd>
        </div>
        <div className="aw-gate__count aw-gate__count--held">
          <dt>Held back (low)</dt>
          <dd>{countText(held)}</dd>
        </div>
        <div className="aw-gate__count aw-gate__count--rejected">
          <dt>Rejected</dt>
          <dd>{countText(rejected)}</dd>
        </div>
      </dl>
      {reasons.length > 0 ? (
        <ul className="aw-gate__reasons" aria-label="Reasons held back or rejected">
          {reasons.map((r) => (
            <li key={r.key}>
              <span>{gateReasonLabel(r.key)}</span>
              <span>{countText(typeof r.count === "number" ? r.count : null)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="aw-gate__explain">{GATE_EXPLAINER}</p>
    </aside>
  );
}

export function TOPPane({ code }: FunctionPaneProps) {
  const [hours, setHours] = usePersistentOption("aw.top.hours", HOUR_OPTIONS, 24);
  const [floor, setFloor] = usePersistentOption("aw.top.floor", FLOOR_OPTIONS, "standard");
  const [assetClass, setAssetClass] = usePersistentOption(
    "aw.top.asset",
    ASSET_OPTIONS,
    "all",
  );
  const [topic, setTopic] = useState("");
  const [country, setCountry] = useState("");
  const [qDraft, setQDraft] = useState("");
  const [q, setQ] = useState("");

  const params = useMemo(() => {
    const p: Record<string, unknown> = { hours, limit: 50, min_quality: floor };
    if (topic) p.topics = topic;
    if (assetClass !== "all") p.asset_classes = assetClass;
    if (country) p.countries = country;
    if (q) p.q = q;
    return p;
  }, [hours, floor, assetClass, topic, country, q]);

  const { state, data, error, refetch } = useFunction<NewsPayload>({ code, params });
  const gate = (data?.data as { gate?: QualityGate } | undefined)?.gate;

  // Refresh every 60 s while visible. The tick is a trigger only and never enters params.
  const tick = useVisibilityTick(REFRESH_MS);
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });
  useEffect(() => {
    if (tick > 0) refetchRef.current();
  }, [tick]);

  const rows = useMemo<NewsRow[]>(() => data?.data?.rows ?? [], [data]);
  const topics = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) for (const t of r.topics) set.add(t);
    if (topic) set.add(topic);
    return Array.from(set).sort();
  }, [rows, topic]);

  const clearFilters = () => {
    setTopic("");
    setCountry("");
    setAssetClass("all");
    setQ("");
    setQDraft("");
  };

  const toolbar = (
    <div className="aw-toolbar" role="toolbar" aria-label="TOP news filters">
      <div className="aw-toolbar__row">
        <label className="aw-field">
          <span className="aw-field__label">Topic</span>
          <select
            className="aw-select"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            aria-label="Topic"
          >
            <option value="">All topics</option>
            {topics.map((t) => (
              <option key={t} value={t}>
                {t.replace(/_/g, " ")}
              </option>
            ))}
          </select>
        </label>
        <form
          className="aw-field"
          onSubmit={(e) => {
            e.preventDefault();
            setQ(qDraft.trim());
          }}
        >
          <label className="aw-field__label" htmlFor={`${code}-q`}>
            Search
          </label>
          <input
            id={`${code}-q`}
            className="aw-input"
            placeholder="Search headlines"
            value={qDraft}
            onChange={(e) => setQDraft(e.target.value)}
            onBlur={() => setQ(qDraft.trim())}
          />
        </form>
        {country ? (
          <button
            type="button"
            className="aw-chip aw-chip--filter"
            aria-label={`Remove country filter ${country}`}
            onClick={() => setCountry("")}
          >
            Country {country} {"×"}
          </button>
        ) : null}
        <span className="aw-toolbar__spacer" />
        <FunctionControlGroup>
          <LoadStatePill state={state} status={data?.data?.status ?? data?.status} />
          <RefreshButton
            loading={state === "loading"}
            onClick={refetch}
            title="Refresh news"
          />
        </FunctionControlGroup>
      </div>
      <div className="aw-toolbar__row">
        <SegmentedControl
          label="Asset class"
          value={assetClass}
          options={ASSET_OPTIONS.map((v) => ({ value: v, label: ASSET_LABEL[v] ?? v }))}
          onChange={setAssetClass}
        />
        <SegmentedControl
          label="Quality floor"
          value={floor}
          options={FLOOR_OPTIONS.map(floorOption)}
          onChange={setFloor}
        />
        <SegmentedControl
          label="Window"
          value={hours}
          options={HOUR_OPTIONS.map(hourOption)}
          onChange={setHours}
        />
      </div>
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader code={code} title="Top news" subtitle="Awareness news, story-first" />
        <PaneBody>
          <div className="aw-top-split">
            <div className="aw-top-split__main">
              <NewsFrame
                code={code}
                subject="news"
                state={state}
                error={error}
                data={data}
                datasets={data?.data?.dataset_freshness}
                onRetry={refetch}
                toolbar={toolbar}
                emptyTitle="No stories match these filters"
                emptyBody={
                  <>
                    Window {hours}h, quality {FLOOR_LABEL[floor] ?? floor}
                    {topic ? `, topic ${topic.replace(/_/g, " ")}` : ""}
                    {assetClass !== "all" ? `, asset class ${assetClass}` : ""}
                    {country ? `, country ${country}` : ""}
                    {q ? `, search "${q}"` : ""}.
                  </>
                }
                emptyAction={
                  <div className="aw-relaxers">
                    {hours < 168 ? (
                      <button type="button" className="aw-btn" onClick={() => setHours(168)}>
                        Widen to 7d
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="aw-btn aw-btn--ghost"
                      onClick={clearFilters}
                    >
                      Clear filters
                    </button>
                  </div>
                }
                ariaLabel="Top news stories"
                onFilter={(kind, value) => {
                  if (kind === "topic") setTopic(value);
                  if (kind === "country") setCountry(value);
                }}
                summary={`${rows.length} stories in ${hours}h, quality ${FLOOR_LABEL[floor] ?? floor}`}
              />
            </div>
            <QualityGatePanel gate={gate} hours={hours} />
          </div>
        </PaneBody>
      </Pane>
    </div>
  );
}
