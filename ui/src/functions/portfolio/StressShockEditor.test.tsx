/**
 * STRS shock vector editor: the rows render, typing reports a new draft, blank rows are
 * not sent, and the executed echo states only what the engine returned.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  StressExecutedEcho,
  StressShockEditor,
  buildStressShockPayload,
  emptyShockDraft,
  newShockRow,
  parseShockPercent,
  type StressShockDraft,
} from "./StressShockEditor";

describe("parseShockPercent", () => {
  it("reads signed decimals and rejects blank or text (never 0)", () => {
    expect(parseShockPercent("-12.5")).toBe(-12.5);
    expect(parseShockPercent("+3")).toBe(3);
    expect(parseShockPercent("1,5")).toBe(1.5);
    expect(parseShockPercent("")).toBeNull();
    expect(parseShockPercent("abc")).toBeNull();
  });
});

describe("StressShockEditor", () => {
  it("adds a row and reports the typed shock through onChange", () => {
    const seen: StressShockDraft[] = [];
    const onChange = vi.fn((next: StressShockDraft) => seen.push(next));
    const draft = emptyShockDraft();
    const { rerender } = render(<StressShockEditor draft={draft} onChange={onChange} />);

    fireEvent.change(screen.getByLabelText("Row 1 asset class"), {
      target: { value: "equity" },
    });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ rows: [expect.objectContaining({ key: "equity" })] }),
    );

    const typed = {
      ...draft,
      rows: [{ ...draft.rows[0]!, key: "EQUITY", percent: "-25" }],
    };
    rerender(<StressShockEditor draft={typed} onChange={onChange} />);
    expect(screen.getByText(/1 shock\(s\) will be applied/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add shock" }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ rows: [expect.anything(), expect.anything()] }),
    );
  });

  it("lists a malformed percent by row number and counts only sent rows", () => {
    const draft: StressShockDraft = {
      name: "",
      horizonDays: "",
      rows: [
        newShockRow("symbol", "AAPL", "-5"),
        newShockRow("symbol", "MSFT", "x"),
        newShockRow("sector", "Energy", ""),
      ],
    };
    render(<StressShockEditor draft={draft} onChange={() => undefined} />);
    expect(screen.getByRole("alert").textContent).toContain("Row 2");
    expect(screen.getByText(/1 shock\(s\) will be applied/)).toBeTruthy();
  });

  it("removing the only row leaves one blank row instead of an empty table", () => {
    const onChange = vi.fn();
    const draft = emptyShockDraft();
    draft.rows[0] = newShockRow("asset_class", "EQUITY", "-1");
    render(<StressShockEditor draft={draft} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove row 1" }));
    const next = onChange.mock.calls[0]?.[0] as StressShockDraft;
    expect(next.rows).toHaveLength(1);
    expect(next.rows[0]?.percent).toBe("");
  });
});

describe("StressExecutedEcho", () => {
  it("echoes the executed custom scenario name, horizon and P&L", () => {
    render(
      <StressExecutedEcho
        payload={{
          scenario: "Desk shock",
          horizon_days: 7,
          total_pnl: -200,
          unpriced_positions: 1,
        }}
      />,
    );
    const echo = screen.getByTestId("strs-executed-echo");
    expect(echo.textContent).toContain("Desk shock");
    expect(echo.textContent).toContain("7-day horizon");
    expect(echo.textContent).toContain("1 position(s) unshocked");
  });

  it("renders nothing for a compare payload that carries no executed scenario", () => {
    const { container } = render(<StressExecutedEcho payload={{ comparisons: [] }} />);
    expect(container.firstChild).toBeNull();
  });
});

describe("buildStressShockPayload sector names", () => {
  const sectorDraft = (key: string): StressShockDraft => ({
    name: "",
    horizonDays: "",
    rows: [{ ...newShockRow("sector", key, "-10") }],
  });

  it("maps a sector typed in another case to the engine's exact name", () => {
    const built = buildStressShockPayload(sectorDraft("information technology"));
    expect(built.payload.sector_shocks).toEqual({ "Information Technology": -0.1 });
    expect(built.issues).toEqual([]);
  });

  it("names a sector the engine does not match instead of sending it", () => {
    const built = buildStressShockPayload(sectorDraft("Tech"));
    expect(built.payload.sector_shocks).toEqual({});
    expect(built.sentRows).toBe(0);
    expect(built.issues[0]).toContain('"Tech" is not a sector name');
  });
});
