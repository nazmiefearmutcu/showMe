/**
 * YAS review fixes: every warning the sidecar reports (for example a settlement
 * date assumed to be today) is listed on the pane, not only in the payload.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const seen = vi.hoisted(() => ({
  data: undefined as unknown,
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({ state: "ok", data: seen.data, error: null, refetch: vi.fn() }),
}));

import { YASPane } from "./YAS";

describe("YAS pane — reported assumptions", () => {
  beforeEach(() => {
    localStorage.clear();
    seen.data = undefined;
  });
  afterEach(() => {
    cleanup();
  });

  it("lists the warnings the sidecar reported, such as a settlement date assumed to be today", () => {
    seen.data = {
      sources: ["yield_spread_model"],
      warnings: ["Not given, so assumed: settlement=2026-11-29 (today)."],
      data: {
        status: "ok",
        rows: [],
        curve: [{ shock_bps: 0, ytm_pct: 4.5, price: 99.5 }],
        summary: { bond: "US10Y", price: 99.5, clean_price: 99.5 },
      },
    };
    render(<YASPane code="YAS" symbol="US10Y" />);
    expect(screen.getByTestId("yas-assumptions").textContent).toContain(
      "Not given, so assumed: settlement=2026-11-29 (today).",
    );
  });
});
