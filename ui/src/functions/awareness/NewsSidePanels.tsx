import { useState } from "react";
import { PredictionMarketsPanel } from "./PredictionMarkets";
import { SourcesDrawer } from "./SourcesDrawer";

type OpenPanel = "none" | "markets" | "sources";

/**
 * Two collapsed side panels under a news list: prediction markets linked to the visible headlines,
 * and the news sources drawer. Both are closed by default and open only on a click, so nothing
 * appears on screen unasked.
 */
export function NewsSidePanels({ headlines }: { headlines: string[] }) {
  const [open, setOpen] = useState<OpenPanel>("none");
  const toggle = (panel: Exclude<OpenPanel, "none">) =>
    setOpen((cur) => (cur === panel ? "none" : panel));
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
      {open === "sources" ? (
        <div id="aw-sidepanel-sources">
          <SourcesDrawer />
        </div>
      ) : null}
    </div>
  );
}
