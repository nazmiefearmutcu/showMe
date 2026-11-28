/**
 * INSTANT renders only sourced Awareness news rows. Each row shows its publisher,
 * tier, quality and link. A generated summary field, if one ever arrived, is not
 * shown on the news view.
 */
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INSTANTPane } from "../INSTANT";
import * as instant from "@/lib/instant";
import * as xai from "@/lib/xai";

vi.mock("@/lib/timezone", () => ({
  readTimezone: () => "UTC",
}));

beforeEach(() => {
  vi.spyOn(xai, "fetchXInstantEvents").mockResolvedValue({ events: [] } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("INSTANT news rows are sourced from Awareness", () => {
  it("shows publisher, tier, quality and link, and never a generated summary", async () => {
    vi.spyOn(instant, "fetchInstantStatus").mockResolvedValue({
      ok: true,
      mode: "secondary",
      primary: false,
      transport: "awareness",
      health: { status: "ok", sources: [], metrics: {} },
      performance: { speedups: [] },
    } as unknown as instant.InstantStatus);
    vi.spyOn(instant, "fetchInstantEvents").mockResolvedValue({
      ok: true,
      transport: "awareness",
      events: [
        {
          id: 1,
          title: "Fed holds rates, signals cut in March",
          link: "https://www.reuters.com/markets/fed-holds",
          official_url: "https://www.reuters.com/markets/fed-holds",
          source_name: "Reuters",
          publisher_tier: 1,
          quality_label: "standard",
          summary: "The Federal Reserve held its target range.",
          // Legacy field from the removed firehose: must not be shown.
          generated_summary: "INVENTED-SUMMARY-SHOULD-NOT-RENDER",
          priority_score: 82,
          published_at: "2026-11-29T09:00:00Z",
          fetched_at: "2026-11-29T09:01:00Z",
          matched_keywords: ["central_bank"],
        } as instant.InstantEvent,
      ],
    });

    const { getByText, queryByText, container } = render(
      <INSTANTPane code="INSTANT" symbol={undefined} />,
    );

    await waitFor(() => {
      expect(getByText("Fed holds rates, signals cut in March")).toBeTruthy();
    });
    expect(getByText("The Federal Reserve held its target range.")).toBeTruthy();
    expect(container.textContent).toContain("quality standard");
    expect(container.textContent).toContain("tier 1");
    expect(queryByText(/INVENTED-SUMMARY-SHOULD-NOT-RENDER/)).toBeNull();
    const link = getByText("Fed holds rates, signals cut in March").closest("a");
    expect(link?.getAttribute("href")).toBe("https://www.reuters.com/markets/fed-holds");
  });
});
