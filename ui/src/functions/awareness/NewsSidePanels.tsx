import { useState } from "react";
import { FeedRowsPanel } from "./FeedRowsPanel";
import { PredictionMarketsPanel } from "./PredictionMarkets";
import { SourcesDrawer } from "./SourcesDrawer";
import type { FeedRowsBlock } from "./news-sources";

type OpenPanel = "none" | "markets" | "sources" | "feed";

export interface NewsSidePanelsProps {
  headlines: string[];
  /**
   * The enabled-feed block NI or TOP returned (undefined when the pane has no feed block at all, null while
   * it has not loaded). The "Enabled sources" panel shows it; its count is named on the button.
   */
  feedRows?: FeedRowsBlock | null;
  /** Called after the Sources drawer changes a feed, so the pane reloads the block with the new registry. */
  onSourcesChanged?: () => void;
}

/**
 * Side panels under a news list: prediction markets linked to the visible headlines, the enabled feeds'
 * items, and the news sources drawer. All are closed by default and open only on a click, so nothing
 * appears on screen unasked.
 */
export function NewsSidePanels({ headlines, feedRows, onSourcesChanged }: NewsSidePanelsProps) {
  const [open, setOpen] = useState<OpenPanel>("none");
  const toggle = (panel: Exclude<OpenPanel, "none">) =>
    setOpen((cur) => (cur === panel ? "none" : panel));
  const feedCount = feedRows?.count ?? null;
  return (
    <div className="aw-sidepanels">
      <div className="aw-toolbar" role="toolbar" aria-label="News side panels">
        <button
          type="button"
          className="aw-btn aw-btn--ghost"
          aria-expanded={open === "markets"}
          aria-controls="aw-sidepanel-markets"
          onClick={() => toggle("markets")}
        >
          Prediction markets
        </button>
        {feedRows !== undefined ? (
          <button
            type="button"
            className="aw-btn aw-btn--ghost"
            aria-expanded={open === "feed"}
            aria-controls="aw-sidepanel-feed"
            onClick={() => toggle("feed")}
          >
            {feedCount === null ? "Enabled sources" : `Enabled sources (${feedCount})`}
          </button>
        ) : null}
        <button
          type="button"
          className="aw-btn aw-btn--ghost"
          aria-expanded={open === "sources"}
          aria-controls="aw-sidepanel-sources"
          onClick={() => toggle("sources")}
        >
          Sources
        </button>
      </div>
      {open === "markets" ? (
        <div id="aw-sidepanel-markets">
          <PredictionMarketsPanel headlines={headlines} />
        </div>
      ) : null}
      {open === "feed" && feedRows !== undefined ? (
        <div id="aw-sidepanel-feed">
          <FeedRowsPanel block={feedRows} />
        </div>
      ) : null}
      {open === "sources" ? (
        <div id="aw-sidepanel-sources">
          <SourcesDrawer onChanged={onSourcesChanged} />
        </div>
      ) : null}
    </div>
  );
}
