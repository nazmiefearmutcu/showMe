/**
 * ASK activity trace: one row per call with params, status, rows, elapsed and
 * source. Unknown values are dashes, and a params preview is truncated.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASKActivityTrace, liveElapsedLabel, paramsPreview } from "./ASK-trace";

afterEach(() => cleanup());

describe("ASKActivityTrace", () => {
  it("renders the call's code, params, status, rows, elapsed and source", () => {
    render(
      <ASKActivityTrace
        calls={[
          {
            code: "QUOT",
            status: "ok",
            rows: 123,
            elapsed_ms: 12.6,
            as_of: "2026-11-29",
            sources: ["yahoo"],
            params: { symbol: "AAPL" },
          },
        ]}
      />,
    );
    const row = screen.getByRole("row", { name: /QUOT/ });
    const cells = within(row).getAllByRole("cell");
    expect(cells[0]).toHaveTextContent("QUOT");
    expect(cells[1]).toHaveTextContent('{"symbol":"AAPL"}');
    expect(cells[2]).toHaveTextContent("ok");
    expect(cells[3]).toHaveTextContent("123");
    expect(cells[4]).toHaveTextContent("13 ms");
    expect(cells[5]).toHaveTextContent("yahoo · 2026-11-29");
  });

  it("writes dashes and 'not reported' for values the backend did not send", () => {
    render(
      <ASKActivityTrace
        calls={[
          {
            code: "NEWS",
            status: "error",
            rows: null,
            elapsed_ms: null,
            sources: [],
            as_of: null,
          },
        ]}
      />,
    );
    const cells = within(screen.getByRole("row", { name: /NEWS/ })).getAllByRole("cell");
    expect(cells[1]).toHaveTextContent("default");
    expect(cells[3]).toHaveTextContent("—");
    expect(cells[4]).toHaveTextContent("—");
    expect(cells[5]).toHaveTextContent("source not reported · as-of not reported");
  });

  it("says so when the answer recorded no calls", () => {
    render(<ASKActivityTrace calls={[]} />);
    expect(screen.getByText(/no function calls were recorded/i)).toBeInTheDocument();
  });
});

describe("ASKActivityTrace background records", () => {
  const NOW = Date.parse("2026-11-29T10:00:30.000Z");

  it("marks a finished slow call as slow (foreground) and names it in the summary", () => {
    render(
      <ASKActivityTrace
        nowMs={NOW}
        calls={[
          { n: 1, code: "SCAN", status: "ok", rows: 4, elapsed_ms: 7200, sources: ["s"], as_of: "t", data_mode: "live" },
          { n: 2, code: "QUOT", status: "ok", rows: 1, elapsed_ms: 40, sources: ["s"], as_of: "t", data_mode: "live" },
        ]}
      />,
    );
    const slowCells = within(screen.getByRole("row", { name: /SCAN/ })).getAllByRole("cell");
    expect(slowCells[2]).toHaveTextContent("ok · slow");
    expect(slowCells[2]).not.toHaveTextContent("background");
    const fastCells = within(screen.getByRole("row", { name: /QUOT/ })).getAllByRole("cell");
    expect(fastCells[2]).toHaveTextContent(/^ok$/);
    const summary = screen.getByTestId("ask-background-records");
    expect(summary).toHaveTextContent("1 call took 5 s or more");
    expect(summary).toHaveTextContent("ran in the foreground");
    expect(summary).toHaveTextContent("SCAN");
    expect(summary).not.toHaveTextContent("QUOT");
  });

  it("does not mark a finished call with an unknown elapsed time as background", () => {
    render(
      <ASKActivityTrace
        nowMs={NOW}
        calls={[{ n: 1, code: "NEWS", status: "ok", rows: 2, elapsed_ms: null, sources: [], as_of: null }]}
      />,
    );
    const cells = within(screen.getByRole("row", { name: /NEWS/ })).getAllByRole("cell");
    expect(cells[2]).toHaveTextContent(/^ok$/);
    expect(screen.queryByTestId("ask-background-records")).toBeNull();
  });

  it("keeps a slow running call's status line and adds no completed-call summary for it", () => {
    render(
      <ASKActivityTrace
        live
        nowMs={NOW}
        calls={[{ n: 1, code: "SCAN", status: "running", started_at: "2026-11-29T10:00:10.000Z" }]}
      />,
    );
    expect(screen.getByTestId("ask-slow-call")).toHaveTextContent("Still running after 5 s: SCAN");
    expect(screen.queryByTestId("ask-background-records")).toBeNull();
  });
});

describe("paramsPreview", () => {
  it("shows 'default' for empty params and truncates long ones", () => {
    expect(paramsPreview(undefined)).toBe("default");
    expect(paramsPreview({})).toBe("default");
    const long = paramsPreview({ text: "x".repeat(200) });
    expect(long.endsWith("…")).toBe(true);
    expect(long.length).toBe(80);
  });
});

describe("ASKActivityTrace data mode", () => {
  it("labels each call's data mode and says so when a call reported none", () => {
    render(
      <ASKActivityTrace
        calls={[
          { code: "QUOT", status: "ok", rows: 1, elapsed_ms: 4, sources: ["yahoo"], data_mode: "cached" },
          { code: "NEWS", status: "ok", rows: 3, elapsed_ms: 9, sources: ["gdelt"], data_mode: null },
          { code: "SYN", status: "ok", rows: 2, elapsed_ms: 2, sources: [], data_mode: "synthetic" },
        ]}
      />,
    );
    const table = screen.getByRole("table");
    const rows = within(table).getAllByRole("row");
    expect(rows[1].textContent).toContain("cached · yahoo");
    expect(rows[2].textContent).toContain("mode not reported · gdelt");
    expect(rows[3].textContent).toContain("synthetic (not market data)");
  });
});

describe("ASKActivityTrace live status", () => {
  const NOW = Date.parse("2026-11-29T10:00:10.000Z");

  it("shows a running call with its elapsed time on the client clock and no outcome", () => {
    render(
      <ASKActivityTrace
        live
        nowMs={NOW}
        calls={[
          { n: 1, code: "QUOT", status: "running", params: { symbol: "AAPL" }, started_at: "2026-11-29T10:00:08.000Z" },
        ]}
      />,
    );
    const row = screen.getByRole("row", { name: /QUOT/ });
    expect(row).toHaveAttribute("data-running", "true");
    const cells = within(row).getAllByRole("cell");
    expect(cells[2]).toHaveTextContent("running");
    expect(cells[4]).toHaveTextContent("2.0 s");
    expect(cells[5]).toHaveTextContent("waiting for result");
    expect(screen.queryByTestId("ask-slow-call")).toBeNull();
  });

  it("calls out a call that has run past the threshold and names it", () => {
    render(
      <ASKActivityTrace
        live
        nowMs={NOW}
        calls={[
          { n: 1, code: "SCAN", status: "running", started_at: "2026-11-29T10:00:01.000Z" },
          { n: 2, code: "NEWS", status: "ok", rows: 3, elapsed_ms: 40, sources: ["gdelt"], as_of: "x" },
        ]}
      />,
    );
    const note = screen.getByTestId("ask-slow-call");
    expect(note).toHaveTextContent("Still running after 5 s: SCAN");
    expect(note).toHaveTextContent("The call keeps running in the foreground");
    expect(screen.queryByRole("button", { name: "Run in background" })).toBeNull();
    expect(screen.getByRole("row", { name: /SCAN/ })).toHaveTextContent("running · slow");
  });

  it("offers to run the question in the background for a slow call, and calls back once", async () => {
    const onMove = vi.fn();
    render(
      <ASKActivityTrace
        live
        nowMs={NOW}
        onMoveToBackground={onMove}
        calls={[{ n: 1, code: "SCAN", status: "running", started_at: "2026-11-29T10:00:01.000Z" }]}
      />,
    );
    expect(screen.getByTestId("ask-slow-call")).toHaveTextContent("run this question as a background task");
    fireEvent.click(screen.getByRole("button", { name: "Run in background" }));
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it("keeps a completed call's own status and elapsed time once it has finished", () => {
    render(
      <ASKActivityTrace
        live
        nowMs={NOW}
        calls={[{ n: 1, code: "DES", status: "ok", rows: 1, elapsed_ms: 9.4, sources: ["s"], as_of: "t", data_mode: "live" }]}
      />,
    );
    const cells = within(screen.getByRole("row", { name: /DES/ })).getAllByRole("cell");
    expect(cells[2]).toHaveTextContent("ok");
    expect(cells[4]).toHaveTextContent("9 ms");
  });

  it("formats live elapsed time and shows a dash when the start is unknown", () => {
    expect(liveElapsedLabel(null)).toBe("—");
    expect(liveElapsedLabel(420)).toBe("420 ms");
    expect(liveElapsedLabel(6100)).toBe("6.1 s");
  });
});
