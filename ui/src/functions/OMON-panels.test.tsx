import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BuildupPanel, ScreenerPanel } from "./OMON-panels";
import { EMPTY_FILTERS, type ChainRow } from "./OMON-math";

afterEach(cleanup);

const rows: ChainRow[] = [
  { strike: 95, call_oi: 100, call_iv: 0.3, call_volume: 5 },
  { strike: 100, call_oi: 500, call_iv: 0.25, call_volume: 50 },
  { strike: 105, call_oi: null, call_iv: 0.2, call_volume: 10 },
];

describe("ScreenerPanel", () => {
  it("says why nothing can be screened by ATM distance without a spot", () => {
    render(
      <ScreenerPanel
        rows={rows}
        spot={null}
        side="call"
        filters={{ ...EMPTY_FILTERS, atmWindow: 2 }}
        onChange={vi.fn()}
        source="yfinance"
        asOf="2026-11-27"
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("ATM window needs a spot price");
  });

  it("counts strikes excluded for missing data instead of hiding them", () => {
    render(
      <ScreenerPanel
        rows={rows}
        spot={100}
        side="call"
        filters={{ ...EMPTY_FILTERS, minOi: 50 }}
        onChange={vi.fn()}
        source="yfinance"
        asOf="2026-11-27"
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "2 of 3 strikes match · 1 excluded for missing data",
    );
  });

  it("reports each edit through onChange with a parsed number, and empty input as null", () => {
    const onChange = vi.fn();
    render(
      <ScreenerPanel
        rows={rows}
        spot={100}
        side="call"
        filters={EMPTY_FILTERS}
        onChange={onChange}
        source="yfinance"
        asOf={null}
      />,
    );
    fireEvent.change(screen.getByLabelText("IV minimum percent"), {
      target: { value: "20" },
    });
    expect(onChange).toHaveBeenLastCalledWith({ ...EMPTY_FILTERS, ivMin: 0.2 });
  });

  it("clears a numeric filter to null when its input is emptied", () => {
    const onChange = vi.fn();
    render(
      <ScreenerPanel
        rows={rows}
        spot={100}
        side="call"
        filters={{ ...EMPTY_FILTERS, minVolume: 5 }}
        onChange={onChange}
        source="yfinance"
        asOf={null}
      />,
    );
    fireEvent.change(screen.getByLabelText("Minimum volume"), { target: { value: "" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...EMPTY_FILTERS, minVolume: null });
  });
});

describe("BuildupPanel", () => {
  it("falls back to the no-history message when there is no collecting date", () => {
    render(
      <BuildupPanel
        buildup={{
          status: "collecting_since",
          baseline_date: null,
          collecting_since: null,
          live: false,
          rows: [],
          counts: {},
        }}
        side="call"
        source="yfinance"
        asOf={null}
      />,
    );
    expect(screen.getByTestId("omon-buildup-empty")).toHaveTextContent(
      "No local history yet",
    );
  });

  it("names a stale chain instead of presenting it as today's flow", () => {
    render(
      <BuildupPanel
        buildup={{
          status: "ok",
          baseline_date: "2026-11-26",
          collecting_since: null,
          live: false,
          counts: {},
          rows: [
            {
              strike: 100,
              side: "call",
              ltp: 2,
              ltp_prev: 1,
              ltp_change_pct: 100,
              oi: 10,
              oi_prev: 5,
              oi_change: 5,
              oi_change_pct: 100,
              state: "long_buildup",
            },
          ],
        }}
        side="call"
        source="yfinance"
        asOf="2026-11-27"
      />,
    );
    expect(screen.getByText(/chain not live/)).toBeInTheDocument();
  });

  it("counts build-up states for the side on screen, not both sides", () => {
    const put = (strike: number, state: string) => ({
      strike,
      side: "put" as const,
      ltp: 2,
      ltp_prev: 1,
      ltp_change_pct: 100,
      oi: 10,
      oi_prev: 5,
      oi_change: 5,
      oi_change_pct: 100,
      state,
    });
    render(
      <BuildupPanel
        buildup={{
          status: "ok",
          baseline_date: "2026-11-26",
          collecting_since: null,
          live: true,
          counts: { short_buildup: 2 },
          rows: [put(100, "short_buildup"), put(110, "short_buildup")],
        }}
        side="call"
        source="yfinance"
        asOf="2026-11-27"
      />,
    );
    // The call side has no rows, so the Short build-up count shown here is 0.
    expect(screen.getByText("Short build-up:")).toHaveTextContent("Short build-up: 0");
  });

  it("writes IV bounds back as clean percent text", () => {
    render(
      <ScreenerPanel
        rows={rows}
        spot={100}
        side="call"
        filters={{ ...EMPTY_FILTERS, ivMin: 0.07 }}
        onChange={vi.fn()}
        source="yfinance"
        asOf="2026-11-27"
      />,
    );
    expect(screen.getByLabelText("IV minimum percent")).toHaveValue(7);
  });
});
