import { describe, expect, it } from "vitest";
import { unsavedPlanNotice } from "@/lib/ask-plan";

describe("unsavedPlanNotice", () => {
  it("returns null when the answer is stored and its conversation is open", () => {
    expect(unsavedPlanNotice("sess-1", "a-42")).toBeNull();
  });

  it("names the conversation when an unsaved answer has none open", () => {
    expect(unsavedPlanNotice(null, "n-1700000000000")).toMatch(/not in a conversation/);
  });

  it("says an unsaved answer has no stored turn even when a conversation is open (no silent drop)", () => {
    const notice = unsavedPlanNotice("sess-1", "n-1700000000000");
    expect(notice).not.toBeNull();
    expect(notice).toMatch(/no stored turn yet/);
  });

  it("warns that a stored answer's edits are only kept while its conversation is reopened", () => {
    expect(unsavedPlanNotice(null, "a-42")).toMatch(/until you reopen/);
  });
});
