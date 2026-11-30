import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecarFetch = vi.fn();
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

import { analyzeStory, translateStory } from "./ai-actions";
import type { NewsRow } from "./news-types";

const ROW = {
  id: "lead-9",
  title: "Wirtschaft wächst",
  excerpt: null,
  summary: "Kurz",
  publisher: "Spiegel",
  published_at: "2026-11-29T10:00:00Z",
  language: "de",
} as unknown as NewsRow;

beforeEach(() => {
  sidecarFetch.mockReset();
  sidecarFetch.mockResolvedValue({ status: "ok", cached: false });
});

describe("ai-actions client", () => {
  it("posts the story text and refresh flag to the analyze route", async () => {
    await analyzeStory(ROW);
    const [path, init] = sidecarFetch.mock.calls[0];
    expect(path).toBe("/api/news/analyze");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      story_id: "lead-9",
      title: "Wirtschaft wächst",
      summary: "Kurz",
      language: "de",
      url: null,
      refresh: false,
    });
  });

  it("sends the public article link so the server can read the lead article", async () => {
    await analyzeStory({ ...ROW, url: "https://news.example.com/a/1" } as unknown as NewsRow);
    expect(JSON.parse(sidecarFetch.mock.calls[0][1].body).url).toBe("https://news.example.com/a/1");
  });

  it("never sends a non-http link to the analysis route", async () => {
    await analyzeStory({ ...ROW, url: "file:///etc/passwd", link: "javascript:alert(1)" } as unknown as NewsRow);
    expect(JSON.parse(sidecarFetch.mock.calls[0][1].body).url).toBeNull();
  });

  it("asks for a refresh when re-running an analysis", async () => {
    await analyzeStory(ROW, true);
    expect(JSON.parse(sidecarFetch.mock.calls[0][1].body).refresh).toBe(true);
  });

  it("posts to the translate route with English as the target", async () => {
    await translateStory(ROW);
    const [path, init] = sidecarFetch.mock.calls[0];
    expect(path).toBe("/api/news/translate");
    expect(JSON.parse(init.body)).toMatchObject({
      story_id: "lead-9",
      target: "en",
      language: "de",
    });
  });

  it("uses the excerpt in preference to the summary", async () => {
    await analyzeStory({ ...ROW, excerpt: "Longer excerpt" } as unknown as NewsRow);
    expect(JSON.parse(sidecarFetch.mock.calls[0][1].body).summary).toBe("Longer excerpt");
  });
});
