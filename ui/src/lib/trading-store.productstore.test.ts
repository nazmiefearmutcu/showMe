import { describe, expect, it } from "vitest";
import { productStoreNote } from "@/lib/trading-store";

describe("productStoreNote", () => {
  it("says where a PAPER order kept the product type", () => {
    expect(productStoreNote("paper_book")).toBe(
      " · product type stored on the PAPER order",
    );
  });

  it("says a live venue kept it in the local order record", () => {
    expect(productStoreNote("local_order_meta")).toBe(
      " · product type stored in showMe's local order record",
    );
  });

  it("states plainly when the product type was only echoed", () => {
    expect(productStoreNote(null)).toBe(" · product type echoed only (not stored)");
  });

  it("adds nothing when the server did not say", () => {
    expect(productStoreNote(undefined)).toBe("");
  });
});
