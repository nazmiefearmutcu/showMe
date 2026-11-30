/**
 * Per-story analysis and translation calls (POST /api/news/analyze, POST /api/news/translate).
 *
 * Both routes answer with a status instead of throwing for a missing prerequisite
 * (`llm_required`, `provider_required`, `already_en`); the panels show that status verbatim.
 * Results are cached per story on the server, so a repeat call is free and says `cached`.
 */
import type { NewsRow } from "./news-types";

export interface StoryAnalysis {
  summary: string | null;
  key_points: string[];
  risk_signals: string[];
  topics: string[];
  sentiment: {
    label: "positive" | "negative" | "neutral" | null;
    confidence: number | null;
  };
  urgency: "low" | "medium" | "high" | null;
  outlook: string | null;
  keywords: string[];
}

export interface AnalyzeResponse {
  status: "ok" | "llm_required" | "error";
  analysis?: StoryAnalysis;
  model?: string;
  model_generated?: boolean;
  reason?: string;
  fetch_note?: string;
  generated_utc?: string;
  /** "full_article" when the publisher page text was analysed, "headline_and_summary" otherwise. */
  input_basis?: "full_article" | "headline_and_summary";
  cached: boolean;
}

export interface TranslateResponse {
  status: "ok" | "already_en" | "provider_required" | "error";
  detected_language?: string | null;
  provider?: string;
  translated?: { title: string; summary: string | null };
  reason?: string;
  translated_utc?: string;
  cached: boolean;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const mod = await import("@/lib/sidecar");
  return mod.sidecarFetch<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function storyText(row: NewsRow) {
  return {
    story_id: row.id,
    title: row.title,
    summary: row.excerpt ?? row.summary ?? null,
    language: row.language ?? null,
  };
}

/** The story's own public article link, or null. Only http(s) links are sent to the server. */
function articleLink(row: NewsRow): string | null {
  for (const candidate of [row.url, row.link]) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

export function analyzeStory(row: NewsRow, refresh = false): Promise<AnalyzeResponse> {
  return post<AnalyzeResponse>("/api/news/analyze", {
    ...storyText(row),
    url: articleLink(row),
    refresh,
  });
}

export function translateStory(row: NewsRow): Promise<TranslateResponse> {
  return post<TranslateResponse>("/api/news/translate", {
    ...storyText(row),
    target: "en",
  });
}
