/**
 * OVME review fixes: the rate's provenance (source and as-of date) and every
 * assumed input are visible, not only in the payload; and a Black-76 option is
 * moneyness-checked against the forward the user typed, never against spot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const seen = vi.hoisted(() => ({
  data: undefined as unknown,
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({ state: "ok", data: seen.data, error: null, refetch: vi.fn() }),
}));

import { OVMEPane } from "./OVME";

describe("OVME pane — provenance and moneyness", () => {
  beforeEach(() => {
    localStorage.clear();
    seen.data = undefined;
  });
  afterEach(() => {
    cleanup();
  });

  it("shows the FRED series and its as-of date for a live rate, with the assumed inputs", () => {
    seen.data = {
      sources: ["black_scholes_formula", "fred"],
      warnings: ["Not given, so assumed: type=CALL."],
      data: {
        status: "ok",
        rate: 0.04,
        rate_source: "fred_DGS1",
        rate_as_of: "2026-11-25",
        curve: [],
        sensitivity: [],
        rows: [],
        vol_curve: [],
      },
    };
    render(<OVMEPane code="OVME" symbol="SPY" />);
    const note = screen.getByTestId("ovme-provenance");
    expect(note.textContent).toContain("rate 4.00%");
    expect(note.textContent).toContain("FRED DGS1, as of 2026-11-25");
    expect(note.textContent).toContain("Not given, so assumed: type=CALL.");
  });

  it("labels an unentered rate as a default assumption, not as an input", () => {
    seen.data = {
      sources: ["black_scholes_formula"],
      warnings: [],
      data: {
        status: "ok",
        rate: 0.045,
        rate_source: "default_0.045",
        rate_as_of: null,
        curve: [],
        sensitivity: [],
        rows: [],
        vol_curve: [],
      },
    };
    render(<OVMEPane code="OVME" symbol="SPY" />);
    expect(screen.getByTestId("ovme-provenance").textContent).toContain(
      "default, assumed (not entered)",
    );
  });

  it("strikes a Black-76 option against the forward, never against the spot field", () => {
    localStorage.setItem("showme.ovme.model", "black76");
    seen.data = {
      sources: [],
      warnings: [],
      data: { status: "ok", curve: [], sensitivity: [], rows: [], vol_curve: [] },
    };
    render(<OVMEPane code="OVME" symbol="SPY" />);
    fireEvent.change(screen.getByLabelText("Forward price"), { target: { value: "90" } });
    fireEvent.change(screen.getByLabelText("Option strike price"), {
      target: { value: "100" },
    });
    expect(screen.getByText(/CALL 100 · OTM/)).toBeTruthy();
  });
});
