/**
 * TOP — quality gate side panel.
 *
 * Pins: the panel shows when data.gate is available, with Passed the gate = premium + standard, Held back (low) = low,
 * Rejected = rejected; the reasons carry their friendly labels (unknown keys as they come); the board's
 * explanatory sentence; an unavailable gate shows one muted reason line; no gate, no panel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const useFunctionMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));

import { TOPPane, gateReasonLabel, QualityGatePanel } from "./TOP";

const NOW_ISO = new Date().toISOString();
const GATE_OK = {
  available: true,
  window_hours: 24,
  total: 420,
  by_label: { premium: 40, standard: 210, low: 130, rejected: 40 },
  reasons: [
    { key: "non_finance", count: 70 },
    { key: "tier4_cap", count: 12 },
    { key: "brand_new_reason", count: 3 },
  ],
};

function setPayload(gate: unknown) {
  useFunctionMock.mockReturnValue({
    state: "ok",
    error: null,
    refetch: vi.fn(),
    data: {
      status: "ok",
      data: {
        status: "ok",
        rows: [
          {
            id: "a1",
            title: "Fed officials signal patience on rate cuts",
            url: "https://news.example/fed",
            publisher: "Reuters",
            publisher_tier: 1,
            published_at: NOW_ISO,
            summary: "Policymakers stressed a data-dependent path.",
            symbols: ["SPY"],
            countries: ["US"],
            topics: ["monetary_policy"],
            asset_classes: ["rates"],
            entities: [],
            sentiment: "negative",
            sentiment_score: -0.31,
            sentiment_confidence: 0.9,
            importance: 74,
            quality_label: "premium",
            quality_score: 84,
            quality_reasons: ["tier2:+10"],
            story_id: null,
            story_size: 1,
            is_paywalled: false,
          },
        ],
        count: 1,
        gate,
      },
    },
  });
}

beforeEach(() => {
  useFunctionMock.mockReset();
});
afterEach(() => cleanup());

describe("TOP quality gate panel", () => {
  it("labels the counts as the whole window's gate, not the list", () => {
    setPayload(GATE_OK);
    render(<TOPPane code="TOP" />);
    expect(screen.getByRole("complementary", { name: "Quality gate" })).toBeTruthy();
    expect(screen.getByText("Quality gate · all news, last 24 h")).toBeTruthy();
    expect(
      screen.getByText("Counts cover every item scored in the window, before this list's filters."),
    ).toBeTruthy();
    const passed = screen.getByText("Passed the gate").parentElement as HTMLElement;
    expect(passed.textContent).toContain("250");
    const held = screen.getByText("Held back (low)").parentElement as HTMLElement;
    expect(held.textContent).toContain("130");
    const rejected = screen.getByText("Rejected").parentElement as HTMLElement;
    expect(rejected.textContent).toContain("40");
    expect(screen.queryByText("Shown")).toBeNull();
    expect(screen.queryByText("Held back")).toBeNull();
  });

  it("keeps the gate counts when the quality floor changes", () => {
    setPayload(GATE_OK);
    render(<TOPPane code="TOP" />);
    const before = screen.getByRole("complementary", { name: "Quality gate" }).textContent;
    fireEvent.click(screen.getByRole("button", { name: "Premium" }));
    const after = screen.getByRole("complementary", { name: "Quality gate" }).textContent;
    expect(after).toBe(before);
    expect(screen.getByText("Passed the gate").parentElement?.textContent).toContain("250");
  });

  it("names reasons with friendly labels and keeps unknown keys as they come", () => {
    setPayload(GATE_OK);
    render(<TOPPane code="TOP" />);
    expect(screen.getByText("Off-topic for markets")).toBeTruthy();
    expect(screen.getByText("Low-tier publisher cap")).toBeTruthy();
    expect(screen.getByText("Brand new reason")).toBeTruthy();
    expect(gateReasonLabel("roundup_cap")).toBe("Roundup / listicle");
    expect(gateReasonLabel("learned_promo")).toBe("Promo / sponsored");
    expect(gateReasonLabel("substance")).toBe("Headline only, no summary");
    expect(gateReasonLabel("premium_cap")).toBe("Premium cap (not rejected)");
    expect(gateReasonLabel("title_too_short")).toBe("Title too short");
    expect(gateReasonLabel("future_timestamp")).toBe("Future timestamp");
    expect(gateReasonLabel("low_relevance_cap")).toBe("Low market relevance");
    expect(gateReasonLabel("learned_offtopic")).toBe("Off-topic (model)");
    expect(gateReasonLabel("never_seen")).toBe("Never seen");
    expect(gateReasonLabel("duplicate_of")).toBe("Duplicate of another item");
    expect(gateReasonLabel("missing_timestamp")).toBe("Missing timestamp");
  });

  it("carries the board's explanatory sentence", () => {
    setPayload(GATE_OK);
    render(<TOPPane code="TOP" />);
    expect(
      screen.getByText(
        "Every item is scored on its publisher tier, depth and market relevance. Rejected items are never shown and low-scoring ones are held back; headline-only and off-topic items that pass are labelled on their row.",
      ),
    ).toBeTruthy();
  });

  it("shows one muted reason line when the gate is unavailable and keeps the list", () => {
    setPayload({ available: false, reason: "quality gate not found" });
    render(<TOPPane code="TOP" />);
    expect(screen.getByText(/Quality gate counts unavailable: quality gate not found/)).toBeTruthy();
    expect(screen.queryByText("Passed the gate")).toBeNull();
    expect(screen.getByText("Fed officials signal patience on rate cuts")).toBeTruthy();
  });

  it("shows no panel when the payload carries no gate", () => {
    setPayload(undefined);
    render(<TOPPane code="TOP" />);
    expect(screen.queryByRole("complementary", { name: "Quality gate" })).toBeNull();
  });

  it("renders a missing count as the sentinel, not a zero", () => {
    render(<QualityGatePanel gate={{ available: true, window_hours: 6, by_label: {} }} hours={24} />);
    expect(screen.getByText("Quality gate · all news, last 6 h")).toBeTruthy();
    const shown = screen.getByText("Passed the gate").parentElement as HTMLElement;
    expect(shown.textContent).toContain("—");
  });
});
