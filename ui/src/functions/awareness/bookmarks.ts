/**
 * Story bookmarks: saved on the local reading list through the news bookmark routes
 * (GET/POST /api/news/bookmarks, DELETE /api/news/bookmarks/{id}). Bookmarks are keyed by
 * the article link, the only stable key a story row carries; a story without an http(s)
 * link cannot be bookmarked and the control says so.
 *
 * One shared store backs every `useBookmarks()` caller, so a toggle on a story row, in the
 * drawer or in the header count is seen everywhere at once. The list is fetched once, on the
 * first subscriber. The sidecar client is loaded on first use, so importing this module does
 * not pull the sidecar stack into a pane that never bookmarks.
 */
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { safeArticleUrl } from "./StoryRow";
import type { NewsRow } from "./news-types";

export interface BookmarkItem {
  article_id: string;
  url: string;
  title: string;
  source: string | null;
  published_utc: string | null;
  saved_utc: string | null;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const mod = await import("@/lib/sidecar");
  return mod.sidecarFetch<T>(path, init);
}

export async function listBookmarks(): Promise<BookmarkItem[]> {
  const res = await call<{ items?: BookmarkItem[] }>("/api/news/bookmarks");
  return Array.isArray(res?.items) ? res.items : [];
}

export async function addBookmark(row: NewsRow, url: string): Promise<BookmarkItem> {
  const res = await call<{ item: BookmarkItem }>("/api/news/bookmarks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url,
      title: row.title,
      source: row.publisher || null,
      published_utc: row.published_at || null,
    }),
  });
  return res.item;
}

export async function removeBookmark(articleId: string): Promise<boolean> {
  const res = await call<{ deleted: boolean }>(
    `/api/news/bookmarks/${encodeURIComponent(articleId)}`,
    { method: "DELETE" },
  );
  return Boolean(res?.deleted);
}

interface StoreState {
  /** null until the first list request settles. */
  items: BookmarkItem[] | null;
  error: string | null;
}

let store: StoreState = { items: null, error: null };
let loading = false;
const listeners = new Set<() => void>();

function publish(next: StoreState) {
  store = next;
  listeners.forEach((listener) => listener());
}

function ensureLoaded() {
  if (loading || store.items !== null) return;
  loading = true;
  listBookmarks()
    .then((items) => {
      loading = false;
      publish({ items, error: null });
    })
    .catch((e: unknown) => {
      loading = false;
      publish({
        items: store.items ?? [],
        error: e instanceof Error ? e.message : "Bookmarks unavailable",
      });
    });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  ensureLoaded();
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): StoreState {
  return store;
}

/** Test seam: drop the shared state so each test starts from an unloaded store. */
export function resetBookmarkStoreForTests(): void {
  store = { items: null, error: null };
  loading = false;
  listeners.clear();
}

export interface Bookmarks {
  /** The list has been read at least once (false while loading or after an error). */
  loaded: boolean;
  error: string | null;
  count: number;
  /** Saved items, newest first, as the server returns them. */
  items: BookmarkItem[];
  isSaved: (row: NewsRow) => boolean;
  /** Save or remove the bookmark for a row; returns false when the row has no http(s) link. */
  toggle: (row: NewsRow) => Promise<boolean>;
}

export function useBookmarks(): Bookmarks {
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const items = state.items;

  const byUrl = useMemo(() => new Map((items ?? []).map((i) => [i.url, i])), [items]);

  const isSaved = useCallback(
    (row: NewsRow) => {
      const url = safeArticleUrl(row.url) ?? safeArticleUrl(row.link);
      return url !== null && byUrl.has(url);
    },
    [byUrl],
  );

  const toggle = useCallback(
    async (row: NewsRow) => {
      const url = safeArticleUrl(row.url) ?? safeArticleUrl(row.link);
      if (!url) return false;
      const current = store.items ?? [];
      const existing = current.find((i) => i.url === url);
      try {
        if (existing) {
          await removeBookmark(existing.article_id);
          publish({
            items: current.filter((i) => i.article_id !== existing.article_id),
            error: null,
          });
        } else {
          const saved = await addBookmark(row, url);
          publish({
            items: [saved, ...current.filter((i) => i.article_id !== saved.article_id)],
            error: null,
          });
        }
        return true;
      } catch (e: unknown) {
        publish({
          items: store.items,
          error: e instanceof Error ? e.message : "Bookmark not saved",
        });
        return false;
      }
    },
    [],
  );

  return {
    loaded: items !== null,
    error: state.error,
    count: items?.length ?? 0,
    items: items ?? [],
    isSaved,
    toggle,
  };
}
