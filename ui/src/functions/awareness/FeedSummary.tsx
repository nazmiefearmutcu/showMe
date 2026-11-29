/**
 * Feed summary: sentiment share, entity counts, the located-stories map and holdings for the
 * loaded stories.
 *
 * Collapsed by default so the list stays calm; one button opens it. Every figure states
 * its basis: the stories loaded for the window. The sentiment share is hidden until at
 * least five stories are scored, and says how many are scored in the meantime.
 */
import { useMemo, useState } from "react";
import { BarChart, type BarSeries } from "@/viz";
import { SegmentedControl } from "../function-controls";
import {
  MIN_SCORED_FOR_SHARE,
  entitySummary,
  sentimentShare,
  type EntityCount,
} from "./feed-model";
import { FeedGeoMap } from "./FeedGeoMap";
import type { NewsRow } from "./news-types";

export interface FeedSummaryProps {
  rows: readonly NewsRow[];
  windowLabel: string;
  holdingCounts: Record<string, number>;
  /** Count of held symbols known from positions and watchlist; 0 means none are loaded. */
  heldSymbolCount: number;
  heldSourceNote: string;
  activeEntity: string | null;
  onEntity: (key: string, name: string) => void;
}

type EntityGroup = "organisations" | "people" | "countries" | "tickers";
const GROUP_OPTIONS: readonly { value: EntityGroup; label: string }[] = [
  { value: "organisations", label: "Organisations" },
  { value: "people", label: "People" },
  { value: "countries", label: "Countries" },
  { value: "tickers", label: "Tickers" },
];

function signed(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
}

export function FeedSummary({
  rows,
  windowLabel,
  holdingCounts,
  heldSymbolCount,
  heldSourceNote,
  activeEntity,
  onEntity,
}: FeedSummaryProps) {
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState<EntityGroup>("organisations");
  const share = useMemo(() => sentimentShare(rows), [rows]);
  const entities = useMemo(() => entitySummary(rows), [rows]);
  const list: EntityCount[] = entities[group];
  const holdings = Object.entries(holdingCounts).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const shareSeries: BarSeries[] = [
    { id: "positive", label: "Positive", values: [share.positive] },
    { id: "neutral", label: "Neutral", values: [share.neutral] },
    { id: "negative", label: "Negative", values: [share.negative] },
  ];

  return (
    <section className="aw-feed-summary" aria-label="Feed summary">
      <button
        type="button"
        className="aw-link aw-linkbtn aw-feed-summary__toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        Feed summary {open ? "▴" : "▾"}
        <span className="aw-mono">
          {" "}
          {rows.length} stories, {windowLabel}
        </span>
      </button>
      {open ? (
        <div className="aw-feed-summary__body">
          <div className="aw-feed-summary__block">
            <h4 className="aw-drawer__h">Sentiment share</h4>
            {share.scored < MIN_SCORED_FOR_SHARE ? (
              <p className="aw-drawer__empty">
                Needs {MIN_SCORED_FOR_SHARE} scored stories; {share.scored} scored in{" "}
                {windowLabel}.
              </p>
            ) : (
              <>
                <BarChart
                  categories={[`${share.scored} scored stories`]}
                  series={shareSeries}
                  mode="stacked"
                  orientation="horizontal"
                  showValues="always"
                  height={96}
                  exportName="feed-sentiment-share"
                  source="Awareness news, loaded rows"
                  asOf={windowLabel}
                />
                <p className="aw-mono aw-feed-summary__mean">
                  Mean tone {share.mean === null ? "n/a" : signed(share.mean)}
                </p>
              </>
            )}
          </div>

          <div className="aw-feed-summary__block">
            <SegmentedControl
              label="Entities"
              value={group}
              options={GROUP_OPTIONS}
              onChange={setGroup}
            />
            {list.length === 0 ? (
              <p className="aw-drawer__empty">
                No {GROUP_OPTIONS.find((g) => g.value === group)?.label.toLowerCase()}{" "}
                tagged in these stories.
              </p>
            ) : (
              <ul
                className="aw-feed-summary__list"
                aria-label={`Top ${group} in ${windowLabel}`}
              >
                {list.map((e) => (
                  <li key={e.key}>
                    <button
                      type="button"
                      className="aw-chip aw-chip--filter"
                      aria-pressed={activeEntity === e.key}
                      onClick={() => onEntity(e.key, e.name)}
                    >
                      {e.name} <span className="aw-mono tabular-nums">{e.count}</span>
                      {e.meanTone === null ? null : (
                        <span
                          className="aw-mono tabular-nums"
                          title="Mean tone of the scored stories with this tag"
                        >
                          {" "}
                          {signed(e.meanTone)}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="aw-feed-summary__block">
            <h4 className="aw-drawer__h">Where the stories are</h4>
            <FeedGeoMap
              rows={rows}
              windowLabel={windowLabel}
              activeEntity={activeEntity}
              onCountry={onEntity}
            />
          </div>

          <div className="aw-feed-summary__block">
            <h4 className="aw-drawer__h">Holdings in the news</h4>
            {heldSymbolCount === 0 ? (
              <p className="aw-drawer__empty">{heldSourceNote}</p>
            ) : holdings.length === 0 ? (
              <p className="aw-drawer__empty">
                None of your {heldSymbolCount} held symbols appear in these stories.
              </p>
            ) : (
              <ul className="aw-feed-summary__list" aria-label="Held symbols in the news">
                {holdings.map(([sym, n]) => (
                  <li key={sym} className="aw-mono">
                    {sym} {n}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
