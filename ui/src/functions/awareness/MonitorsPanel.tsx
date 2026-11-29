/**
 * Keyword watch editor: list the watches, edit a label, keywords, colour and on/off, delete,
 * and add a new watch. Every change goes to the server and the shared store refreshes from it.
 *
 * Validation mirrors the server: a label is required and at least one keyword (comma-separated).
 * A failed save shows the server's reason and keeps the text the user typed.
 */
import { useState, type FormEvent } from "react";
import { hhmmUtc } from "./format";
import {
  WATCH_COLORS,
  WATCH_COLOR_LABEL,
  keywordsFromText,
  useMonitors,
  type Monitor,
  type WatchColor,
} from "./monitors";

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

function MonitorRow({ monitor }: { monitor: Monitor }) {
  const { update, remove } = useMonitors();
  const [label, setLabel] = useState(monitor.label);
  const [keywords, setKeywords] = useState(monitor.keywords.join(", "));
  const [color, setColor] = useState<WatchColor>(monitor.color);
  const [enabled, setEnabled] = useState(monitor.enabled);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const kws = keywordsFromText(keywords);
    if (!label.trim()) return setError("Give the watch a label.");
    if (kws.length === 0) return setError("Add at least one keyword, separated by commas.");
    setBusy(true);
    setError(null);
    try {
      await update(monitor.id, { label: label.trim(), keywords: kws, color, enabled });
    } catch (e: unknown) {
      setError(messageOf(e, "The watch could not be saved."));
    } finally {
      setBusy(false);
    }
  };

  const drop = async () => {
    setBusy(true);
    setError(null);
    try {
      await remove(monitor.id);
    } catch (e: unknown) {
      setError(messageOf(e, "The watch could not be deleted."));
      setBusy(false);
    }
  };

  return (
    <li className="aw-watch-row">
      <div className="aw-watch-row__fields">
        <input
          className="aw-input"
          aria-label={`Label for ${monitor.label}`}
          value={label}
          maxLength={80}
          onChange={(e) => setLabel(e.target.value)}
        />
        <input
          className="aw-input"
          aria-label={`Keywords for ${monitor.label}`}
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
        />
        <select
          className="aw-input"
          aria-label={`Colour for ${monitor.label}`}
          value={color}
          onChange={(e) => setColor(e.target.value as WatchColor)}
        >
          {WATCH_COLORS.map((c) => (
            <option key={c} value={c}>
              {WATCH_COLOR_LABEL[c]}
            </option>
          ))}
        </select>
        <label className="aw-watch-row__on">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          Active
        </label>
      </div>
      <div className="aw-watch-row__actions">
        <button
          type="button"
          className="aw-btn"
          disabled={busy}
          onClick={() => void save()}
        >
          Save
        </button>
        <button
          type="button"
          className="aw-btn"
          disabled={busy}
          onClick={() => void drop()}
        >
          Delete
        </button>
      </div>
      {error ? (
        <p className="aw-drawer__empty" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}

export function MonitorsPanel() {
  const monitors = useMonitors();
  const [label, setLabel] = useState("");
  const [keywords, setKeywords] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const kws = keywordsFromText(keywords);
    if (!label.trim()) return setError("Give the watch a label.");
    if (kws.length === 0) return setError("Add at least one keyword, separated by commas.");
    setBusy(true);
    setError(null);
    try {
      await monitors.create({ label: label.trim(), keywords: kws });
      setLabel("");
      setKeywords("");
    } catch (err: unknown) {
      setError(messageOf(err, "The watch could not be added."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="aw-watch-panel" aria-label="Keyword watches">
      <h4 className="aw-drawer__h">Watches</h4>
      <p className="aw-muted">
        A story matches when a keyword appears as a whole word or phrase in its headline,
        summary or excerpt. Matches are checked on every news scan, over the last 24h.
        {monitors.lastScanUtc ? ` Last scan ${hhmmUtc(monitors.lastScanUtc)} UTC.` : ""}
      </p>
      {monitors.monitors.length === 0 ? (
        <p className="aw-drawer__empty">No watches yet. Add one below.</p>
      ) : (
        <ul className="aw-watch-list">
          {monitors.monitors.map((m) => (
            <MonitorRow key={m.id} monitor={m} />
          ))}
        </ul>
      )}
      <form
        className="aw-watch-form"
        onSubmit={(e) => void add(e)}
        aria-label="Add a watch"
      >
        <input
          className="aw-input"
          aria-label="New watch label"
          placeholder="Label, e.g. Central banks"
          value={label}
          maxLength={80}
          onChange={(e) => setLabel(e.target.value)}
        />
        <input
          className="aw-input"
          aria-label="New watch keywords"
          placeholder="Keywords, comma separated"
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
        />
        <button type="submit" className="aw-btn" disabled={busy}>
          Add watch
        </button>
      </form>
      {error ? (
        <p className="aw-drawer__empty" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
