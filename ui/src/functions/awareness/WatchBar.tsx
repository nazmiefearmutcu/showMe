/**
 * Watch counter for a news pane: how many watches are active and how many stories matched them
 * in the window, with a toggle that opens the watch editor. Nothing opens by itself.
 */
import { useState } from "react";
import "./watch.css";
import { MonitorsPanel } from "./MonitorsPanel";
import { useMonitors } from "./monitors";

export function WatchBar() {
  const monitors = useMonitors();
  const [open, setOpen] = useState(false);

  if (!monitors.loaded && !monitors.error) return null;

  return (
    <div className="aw-watchbar" role="region" aria-label="Keyword watches">
      <div className="aw-watchbar__row">
        {monitors.loaded ? (
          <span className="aw-watchbar__count">
            Watches <span className="aw-mono">{monitors.watches}</span>
            <span aria-hidden="true"> · </span>
            Stories hit <span className="aw-mono">{monitors.hitStories}</span> in{" "}
            {monitors.windowHours}h
          </span>
        ) : null}
        {monitors.error ? (
          <span className="aw-watchbar__error" role="note">
            Watch state unavailable: {monitors.error}
          </span>
        ) : null}
        <span className="aw-toolbar__spacer" />
        <button
          type="button"
          className="aw-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Hide watches" : "Manage watches"}
        </button>
      </div>
      {open ? <MonitorsPanel /> : null}
    </div>
  );
}
