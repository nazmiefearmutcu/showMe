import { describe, expect, it } from "vitest";
import { applyGateDecisions, type PlanStep } from "./ask-plan";

function step(id: string, code: string, extra: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    code,
    params: {},
    enabled: true,
    status: "idle",
    elapsed_ms: null,
    rows: null,
    error: null,
    ...extra,
  };
}

describe("applyGateDecisions", () => {
  it("blocks only the denied codes, with the backend reason", () => {
    const steps = [step("a", "quot"), step("b", "EMSX")];
    const next = applyGateDecisions(steps, {
      QUOT: { allowed: true, reason: "read-only" },
      EMSX: { allowed: false, reason: "explicit deny list" },
    });
    expect(next[0]).toBe(steps[0]);
    expect(next[1]).toMatchObject({
      status: "blocked",
      error: "Blocked by the assistant policy: explicit deny list",
      code: "EMSX",
    });
  });

  it("returns the same array when nothing is newly denied, so no update fires", () => {
    const steps = [step("a", "QUOT")];
    expect(applyGateDecisions(steps, { QUOT: { allowed: true, reason: "ok" } })).toBe(
      steps,
    );
  });

  it("blocks a step the gate did not answer for, so an unchecked step never runs", () => {
    // The backend answers at most 50 codes per request; an unanswered code must not stay runnable.
    const steps = [step("a", "QUOT"), step("b", "NEWS")];
    const next = applyGateDecisions(steps, { QUOT: { allowed: true, reason: "ok" } });
    expect(next[0]).toBe(steps[0]);
    expect(next[1]).toMatchObject({ status: "blocked", code: "NEWS" });
    expect(next[1].error).toMatch(/did not answer/);
    expect(applyGateDecisions(steps, {})[0]).toMatchObject({ status: "blocked" });
  });

  it("leaves a step already blocked alone", () => {
    const steps = [step("a", "EMSX", { status: "blocked", error: "local" })];
    expect(applyGateDecisions(steps, { EMSX: { allowed: false, reason: "x" } })).toBe(
      steps,
    );
  });
});
