import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  addSource,
  listSourceItems,
  listSources,
  probeSource,
  removeSource,
  sourceErrorText,
  testSource,
  updateSource,
  type NewsSource,
  type SourceItem,
  type SourceItemsListing,
  type SourcesListing,
} from "./news-sources";

/** Items refresh on their own while the drawer is open; there is no manual refresh control. */
export const SOURCE_ITEMS_REFRESH_MS = 300_000;
const ITEMS_SHOWN = 20;

function stamp(iso: string | null | undefined): string {
  if (!iso) return "never";
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

export function testLine(source: NewsSource): string {
  if (source.last_status === null || source.last_test_utc === null) return "Not tested yet";
  if (source.last_status === "ok") {
    const items = source.last_items ?? 0;
    const newest = source.last_newest_utc
      ? `, newest ${stamp(source.last_newest_utc)}`
      : "";
    return `OK, ${items} items${newest} · tested ${stamp(source.last_test_utc)}`;
  }
  return `Error: ${source.last_error ?? "feed did not answer"} · tested ${stamp(source.last_test_utc)}`;
}

/** Sources drawer: built-in (DEF) and user (USR) feeds with enable, test, edit and remove, plus the latest items. */
export function SourcesDrawer({ onChanged }: { onChanged?: () => void } = {}) {
  const [listing, setListing] = useState<SourcesListing | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [items, setItems] = useState<SourceItemsListing | null>(null);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editUrl, setEditUrl] = useState("");

  const loadList = useCallback(async () => {
    try {
      setListing(await listSources());
      setListError(null);
    } catch (err) {
      setListError(sourceErrorText(err));
    }
  }, []);

  const loadItems = useCallback(async () => {
    try {
      setItems(await listSourceItems(ITEMS_SHOWN));
      setItemsError(null);
    } catch (err) {
      setItemsError(sourceErrorText(err));
    }
  }, []);

  useEffect(() => {
    void loadList();
    void loadItems();
    const timer = window.setInterval(() => void loadItems(), SOURCE_ITEMS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadList, loadItems]);

  async function onAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = url.trim();
    if (!target) return;
    setAdding(true);
    setAddError(null);
    try {
      const probe = await probeSource(target);
      if (!probe.ok) {
        setAddError(`Not added: ${probe.error ?? "the feed did not probe ok"}`);
        return;
      }
      await addSource(target, name);
      setUrl("");
      setName("");
      await Promise.all([loadList(), loadItems()]);
      onChanged?.();
    } catch (err) {
      setAddError(sourceErrorText(err));
    } finally {
      setAdding(false);
    }
  }

  async function act(source: NewsSource, run: () => Promise<unknown>, fallback: string) {
    setBusyId(source.source_id);
    setRowError((prev) => ({ ...prev, [source.source_id]: "" }));
    try {
      await run();
      await Promise.all([loadList(), loadItems()]);
      onChanged?.();
    } catch (err) {
      setRowError((prev) => ({
        ...prev,
        [source.source_id]: sourceErrorText(err) || fallback,
      }));
    } finally {
      setBusyId(null);
    }
  }

  async function saveEdit(source: NewsSource) {
    const patch: { name?: string; url?: string } = {};
    if (editName.trim() && editName.trim() !== source.name) patch.name = editName.trim();
    if (editUrl.trim() && editUrl.trim() !== source.url) patch.url = editUrl.trim();
    if (Object.keys(patch).length === 0) {
      setEditingId(null);
      return;
    }
    await act(source, () => updateSource(source.source_id, patch), "Edit not saved.");
    setEditingId(null);
  }

  const sources = listing?.items ?? [];

  return (
    <section className="aw-drawer__section aw-sources" aria-label="News sources">
      <h4 className="aw-drawer__h">
        News sources{" "}
        {listing ? (
          <span className="aw-mono">
            {listing.counts.builtin} built-in · {listing.counts.user} yours ·{" "}
            {listing.counts.enabled} enabled
          </span>
        ) : null}
      </h4>

      <form className="aw-sources__add" onSubmit={onAdd} aria-label="Add a feed">
        <label className="aw-sources__field">
          <span>Feed URL</span>
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/rss.xml"
            required
          />
        </label>
        <label className="aw-sources__field">
          <span>Name (optional)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
        </label>
        <button type="submit" className="aw-btn" disabled={adding || !url.trim()}>
          {adding ? "Checking feed" : "Add and test"}
        </button>
        {addError ? (
          <p role="alert" className="aw-drawer__empty">
            {addError}
          </p>
        ) : null}
      </form>

      {listError ? (
        <p className="aw-drawer__empty" role="note">
          Sources could not be loaded: {listError}
        </p>
      ) : null}

      {listing && sources.length === 0 ? (
        <p className="aw-drawer__empty">No sources are registered.</p>
      ) : null}

      <ul className="aw-sources__list" aria-label="Registered sources">
        {sources.map((source) => {
          const editing = editingId === source.source_id;
          const busy = busyId === source.source_id;
          return (
            <li key={source.source_id} className="aw-sources__row">
              <div className="aw-sources__head">
                <span
                  className="aw-chip aw-mono"
                  title={source.kind === "builtin" ? "Built-in feed" : "Your feed"}
                >
                  {source.provenance}
                </span>
                <span className="aw-sources__name">{source.name}</span>
                <label className="aw-sources__toggle">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={`Enabled: ${source.name}`}
                    checked={source.enabled}
                    disabled={busy}
                    onChange={(e) =>
                      void act(
                        source,
                        () => updateSource(source.source_id, { enabled: e.target.checked }),
                        "Could not change the enabled state.",
                      )
                    }
                  />
                  <span>{source.enabled ? "On" : "Off"}</span>
                </label>
              </div>
              <div className="aw-mono aw-sources__meta">{source.url}</div>
              <div className="aw-sources__status" aria-live="polite">
                {busy ? "Testing feed" : testLine(source)}
              </div>
              {rowError[source.source_id] ? (
                <p role="alert" className="aw-drawer__empty">
                  {rowError[source.source_id]}
                </p>
              ) : null}
              {editing ? (
                <div className="aw-sources__edit">
                  <label className="aw-sources__field">
                    <span>Name</span>
                    <input
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      maxLength={120}
                    />
                  </label>
                  <label className="aw-sources__field">
                    <span>Feed URL</span>
                    <input
                      type="url"
                      value={editUrl}
                      onChange={(e) => setEditUrl(e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="aw-btn"
                    onClick={() => void saveEdit(source)}
                    disabled={busy}
                  >
                    Save and test
                  </button>
                  <button
                    type="button"
                    className="aw-btn aw-btn--ghost"
                    onClick={() => setEditingId(null)}
                  >
                    Cancel
                  </button>
                </div>
              ) : null}
              <div className="aw-sources__actions">
                <button
                  type="button"
                  className="aw-btn aw-btn--ghost"
                  disabled={busy}
                  aria-label={`Test ${source.name}`}
                  onClick={() =>
                    void act(source, () => testSource(source.source_id), "Test failed.")
                  }
                >
                  Test
                </button>
                {source.kind === "user" && !editing ? (
                  <button
                    type="button"
                    className="aw-btn aw-btn--ghost"
                    aria-label={`Edit ${source.name}`}
                    onClick={() => {
                      setEditingId(source.source_id);
                      setEditName(source.name);
                      setEditUrl(source.url);
                    }}
                  >
                    Edit
                  </button>
                ) : null}
                {source.kind === "user" ? (
                  <button
                    type="button"
                    className="aw-btn aw-btn--ghost"
                    aria-label={`Remove ${source.name}`}
                    disabled={busy}
                    onClick={() =>
                      void act(
                        source,
                        async () => {
                          await removeSource(source.source_id);
                        },
                        "Could not remove the feed.",
                      )
                    }
                  >
                    Remove
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>

      <h4 className="aw-drawer__h">
        Latest from enabled feeds{" "}
        {items ? <span className="aw-mono">as of {stamp(items.as_of)}</span> : null}
      </h4>
      {itemsError ? (
        <p className="aw-drawer__empty" role="note">
          Items could not be loaded: {itemsError}
        </p>
      ) : null}
      {items && items.items.length === 0 ? (
        <p className="aw-drawer__empty">
          {items.sources.length === 0
            ? "No feed is enabled. Turn one on to list its items."
            : "The enabled feeds returned no items right now. Each feed's status is shown above."}
        </p>
      ) : null}
      {items && items.items.length > 0 ? (
        <ol className="aw-sources__items">
          {items.items.map((item: SourceItem, idx) => (
            <li key={`${item.provenance.source_id}-${idx}`}>
              <span className="aw-chip aw-mono">{item.provenance.label}</span>{" "}
              {item.link && /^https?:\/\//i.test(item.link) ? (
                <a href={item.link} target="_blank" rel="noreferrer noopener">
                  {item.title}
                </a>
              ) : (
                <span>{item.title}</span>
              )}{" "}
              <span className="aw-mono">
                {item.provenance.source_name} · {stamp(item.published_at)}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {items ? <p className="aw-drawer__empty aw-mono">{items.note}</p> : null}
    </section>
  );
}
