import { describe, expect, it } from "vitest";
import { describePaperBook } from "./TXNS.ledger";

describe("describePaperBook", () => {
  it("says nothing when no sync was reported", () => {
    expect(describePaperBook(undefined)).toBeNull();
    expect(describePaperBook(null)).toBeNull();
  });

  it("says nothing when the book did not change", () => {
    expect(describePaperBook({ status: "unchanged", changes: [] })).toBeNull();
  });

  it("names each added, updated and closed holding with its units", () => {
    const text = describePaperBook({
      status: "synced",
      changes: [
        { symbol: "AAA", account: "main", action: "added", quantity: 10, avg_cost: 100 },
        { symbol: "BBB", account: "ira", action: "updated", quantity: 2.5 },
        { symbol: "CCC", account: "main", action: "removed", quantity: 0 },
      ],
    });
    expect(text).toBe("PORT book updated: AAA 10 units, BBB (ira) 2.5 units, CCC closed.");
  });

  it("reports a degraded or failed book instead of claiming success", () => {
    expect(
      describePaperBook({ status: "degraded", reason: "corrupt file", changes: [] }),
    ).toBe("PORT book not updated: corrupt file");
    expect(describePaperBook({ status: "error", changes: [] })).toBe(
      "PORT book not updated.",
    );
  });
});
