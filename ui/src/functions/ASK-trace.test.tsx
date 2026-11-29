/**
 * ASK activity trace: one row per call with params, status, rows, elapsed and
 * source. Unknown values are dashes, and a params preview is truncated.
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ASKActivityTrace, paramsPreview } from "./ASK-trace";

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
