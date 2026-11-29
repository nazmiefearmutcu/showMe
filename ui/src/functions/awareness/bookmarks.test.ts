import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecarFetch = vi.fn();
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

import { addBookmark, listBookmarks, removeBookmark } from "./bookmarks";
import type { NewsRow } from "./news-types";

const ROW = {
  id: "s1",
  title: "Fed cuts rates",
  url: "https://news.example/fed",
  publisher: "Reuters",
  published_at: "2026-11-29T10:00:00Z",
} as unknown as NewsRow;

beforeEach(() => {
  sidecarFetch.mockReset();
});

describe("bookmark client", () => {
  it("lists the saved items from the bookmark route", async () => {
    sidecarFetch.mockResolvedValueOnce({
      items: [{ article_id: "a".repeat(16), url: ROW.url }],
      count: 1,
    });
    const items = await listBookmarks();
    expect(sidecarFetch.mock.calls[0][0]).toBe("/api/news/bookmarks");
    expect(items).toHaveLength(1);
  });

  it("posts the story title, link, publisher and time when saving", async () => {
    sidecarFetch.mockResolvedValueOnce({
      ok: true,
      item: { article_id: "b".repeat(16), url: ROW.url },
    });
    await addBookmark(ROW, "https://news.example/fed");
    const [path, init] = sidecarFetch.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/news/bookmarks");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      url: ROW.url,
      title: "Fed cuts rates",
      source: "Reuters",
      published_utc: "2026-11-29T10:00:00Z",
    });
  });

  it("removes by article id and reports whether a row was deleted", async () => {
    sidecarFetch.mockResolvedValueOnce({ article_id: "c".repeat(16), deleted: true });
    expect(await removeBookmark("c".repeat(16))).toBe(true);
    expect(String(sidecarFetch.mock.calls[0][0])).toBe(
      `/api/news/bookmarks/${"c".repeat(16)}`,
    );
    expect((sidecarFetch.mock.calls[0][1] as RequestInit).method).toBe("DELETE");
  });
});
