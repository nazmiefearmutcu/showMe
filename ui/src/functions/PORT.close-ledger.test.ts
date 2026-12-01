import { describe, expect, it } from "vitest";
import { describeCloseLedger } from "./PORT.close-ledger";

describe("describeCloseLedger", () => {
  it("says nothing when the server did not report a ledger status", () => {
    expect(describeCloseLedger(undefined)).toBeNull();
    expect(describeCloseLedger(null)).toBeNull();
  });

  it("states that a previewed sale will be booked, and that the paper quantity is imported first when missing", () => {
    expect(describeCloseLedger({ status: "ready" })).toBe(
      "Ledger: this sale will be booked in the local tax-lot ledger.",
    );
    const text = describeCloseLedger({ status: "needs_import", import_quantity: 4 });
    expect(text).toContain("4 units of the paper position are not in the ledger yet");
    expect(text).toContain("imported at average cost");
  });

  it("names the refusal reason when the ledger would not book the sale", () => {
    expect(
      describeCloseLedger({
        status: "blocked",
        reason: "no open XYZ quantity on 2026-11-30 to close",
      }),
    ).toBe(
      "Ledger: the sale would not be booked. no open XYZ quantity on 2026-11-30 to close",
    );
  });

  it("confirms a booked sale and how much was imported first", () => {
    expect(describeCloseLedger({ status: "booked", imported_quantity: 0 })).toBe(
      "Booked in the local tax-lot ledger.",
    );
    expect(describeCloseLedger({ status: "booked", imported_quantity: 2.5 })).toBe(
      "Booked in the local tax-lot ledger (imported 2.5 units first).",
    );
  });
});
