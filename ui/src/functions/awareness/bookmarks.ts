/**
 * Story bookmarks: saved on the local reading list through the news bookmark routes
 * (GET/POST /api/news/bookmarks, DELETE /api/news/bookmarks/{id}). Bookmarks are keyed by
 * the article link, the only stable key a story row carries; a story without an http(s)
 * link cannot be bookmarked and the control says so.
 *
 * The sidecar client is loaded on first use, so importing this module does not pull the
 * sidecar stack into a pane that never bookmarks.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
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

export interface Bookmarks {
  /** The list has been read at least once (false while loading or after an error). */
  loaded: boolean;
  error: string | null;
  count: number;
  isSaved: (row: NewsRow) => boolean;
  /** Save or remove the bookmark for a row; returns false when the row has no http(s) link. */
  toggle: (row: NewsRow) => Promise<boolean>;
}

export function useBookmarks(): Bookmarks {
  const [items, setItems] = useState<BookmarkItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    listBookmarks()
      .then((list) => {
        if (alive) setItems(list);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : "Bookmarks unavailable");
        setItems([]);
      });
    return () => {
      alive = false;
    };
  }, []);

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
      try {
        const existing = byUrl.get(url);
        if (existing) {
          await removeBookmark(existing.article_id);
          setItems((cur) =>
            (cur ?? []).filter((i) => i.article_id !== existing.article_id),
          );
        } else {
          const saved = await addBookmark(row, url);
          setItems((cur) => [
            saved,
            ...(cur ?? []).filter((i) => i.article_id !== saved.article_id),
          ]);
        }
        setError(null);
        return true;
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : "Bookmark not saved");
        return false;
      }
    },
    [byUrl],
  );

  return {
    loaded: items !== null,
    error,
    count: items?.length ?? 0,
    isSaved,
    toggle,
  };
}
