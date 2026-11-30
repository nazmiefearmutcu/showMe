/**
 * Sheet cell links on the model panes: a bound input reads its SHEET cell and sends that number;
 * an unset or unusable link keeps the typed value and says why.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Workbook } from "@/sheet/workbook";
import { publishSheetSource, resetSheetLinksForTests } from "@/sheet/cell-links";
import { useFunction } from "@/lib/useFunction";
import { DCFPane } from "./DCF";
import { WACCPane } from "./WACC";
import { SheetLinkRow, describeSheetReading } from "./sheet-link-field";

vi.mock("@/lib/useFunction", () => ({
  useFunction: vi.fn(() => ({
    state: "idle",
    data: undefined,
    error: null,
    refetch: vi.fn(),
  })),
}));

function lastParams(): Record<string, unknown> {
  const calls = vi.mocked(useFunction).mock.calls;
  const last = calls[calls.length - 1]?.[0] as
    { params?: Record<string, unknown> } | undefined;
  return last?.params ?? {};
}

function workbookWith(cells: Array<[string, number]>): Workbook {
  const wb = new Workbook();
  for (const [addr, value] of cells) {
    const row = Number(addr.slice(1)) - 1;
    const col = addr.charCodeAt(0) - 65;
    wb.setCell("Sheet1", row, col, value);
  }
  return wb;
}

beforeEach(() => {
  localStorage.clear();
  resetSheetLinksForTests();
  vi.mocked(useFunction).mockClear();
});

afterEach(() => {
  cleanup();
  resetSheetLinksForTests();
});

describe("WACC pane sheet links", () => {
  it("sends the decimal of a linked percent cell and disables the typed field", () => {
    publishSheetSource(workbookWith([["B3", 5]]), "2026-11-30T09:00:00Z");
    render(<WACCPane code="WACC" symbol="AAPL" />);
    expect(lastParams().rf).toBeUndefined();

    fireEvent.change(screen.getByRole("textbox", { name: "Sheet cell for rf %" }), {
      target: { value: "Sheet1!B3" },
    });

    expect(lastParams().rf).toBeCloseTo(0.05, 9);
    const rf = screen.getByRole("spinbutton", { name: "Risk-free rate (rf) %" });
    expect(rf).toBeDisabled();
    expect(rf).toHaveValue(5);
    expect(
      screen.getByText("Linked to Sheet1!B3 = 5 (SHEET, as of 2026-11-30 09:00 UTC)."),
    ).toBeInTheDocument();
  });

  it("keeps the typed value and names the missing sheet when the link cannot resolve", () => {
    publishSheetSource(workbookWith([["B3", 5]]), null);
    render(<WACCPane code="WACC" symbol="AAPL" />);
    fireEvent.change(screen.getByRole("textbox", { name: "Sheet cell for β" }), {
      target: { value: "Budget!B3" },
    });
    expect(lastParams().beta).toBeUndefined();
    expect(screen.getByRole("spinbutton", { name: "Beta (β)" })).not.toBeDisabled();
    expect(screen.getByText(/No sheet named "Budget"/)).toBeInTheDocument();
  });

  it("never sends an empty cell as zero", () => {
    publishSheetSource(workbookWith([]), null);
    render(<WACCPane code="WACC" symbol="AAPL" />);
    fireEvent.change(screen.getByRole("textbox", { name: "Sheet cell for Rd %" }), {
      target: { value: "Sheet1!D4" },
    });
    expect(lastParams().rd).toBeUndefined();
    expect(screen.getByText(/is empty/)).toBeInTheDocument();
  });

  it("says to open SHEET when no workbook is on screen", () => {
    render(<WACCPane code="WACC" symbol="AAPL" />);
    fireEvent.change(screen.getByRole("textbox", { name: "Sheet cell for ERP %" }), {
      target: { value: "Sheet1!B2" },
    });
    expect(screen.getByText(/Open SHEET to read Sheet1!B2/)).toBeInTheDocument();
  });
});

describe("DCF pane sheet links", () => {
  it("sends the linked growth percent as a decimal and locks the growth field", () => {
    publishSheetSource(workbookWith([["B3", 6]]), null);
    // needs_input keeps the inputs on screen without cashflow rows.
    vi.mocked(useFunction).mockImplementation((() => ({
      state: "ok",
      data: {
        data: { status: "needs_input", rows: [] },
        metadata: {},
        sources: [],
        warnings: [],
      },
      error: null,
      refetch: vi.fn(),
    })) as never);
    render(<DCFPane code="DCF" symbol="AAPL" />);

    fireEvent.click(screen.getByText("Link inputs to SHEET cells"));
    fireEvent.change(screen.getByRole("textbox", { name: "Sheet cell for GROWTH %" }), {
      target: { value: "Sheet1!B3" },
    });

    expect(lastParams().growth_high).toBeCloseTo(0.06, 9);
    expect(screen.getByRole("spinbutton", { name: "High growth percent" })).toBeDisabled();
  });
});

describe("SheetLinkRow captions", () => {
  it("states the typed fallback for each non-linked state", () => {
    expect(describeSheetReading({ status: "unlinked" }, "8%")).toBe(
      "Typed value used (8%).",
    );
    expect(
      describeSheetReading({ status: "no_workbook", ref: "Sheet1!B1" }, "8%"),
    ).toContain("Open SHEET");
    expect(
      describeSheetReading({ status: "missing_sheet", ref: "X!B1", sheet: "X" }, "8%"),
    ).toContain('No sheet named "X"');
  });

  it("renders the link input with its label and the fallback caption", () => {
    render(
      <SheetLinkRow
        field="MARK $"
        linkRef=""
        onLinkRef={() => undefined}
        reading={{ status: "unlinked" }}
        fallbackText="$0"
      />,
    );
    expect(screen.getByRole("textbox", { name: "Sheet cell for MARK $" })).toHaveValue("");
    expect(screen.getByText("Typed value used ($0).")).toBeInTheDocument();
  });
});
