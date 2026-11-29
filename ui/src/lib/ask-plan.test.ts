/**
 * Editable plan steps: seeding from the calls an answer ran, the edit
 * operations, the JSON params guard, the destructive-code block, and the
 * sequential runner with honest per-step status.
 */
import { describe, expect, it, vi } from "vitest";
import {
  addStep,
  BLOCKED_PLAN_CODES,
  moveStep,
  removeStep,
  rowsOfResult,
  runPlanSteps,
  setStepCode,
  setStepParamsText,
  stepsFromCalls,
  toggleStep,
  type PlanStep,
} from "./ask-plan";

function step(code: string, extra: Partial<PlanStep> = {}): PlanStep {
  return {
    id: `id-${code}`,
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

describe("stepsFromCalls", () => {
  it("seeds one step per distinct code and params pair, in call order", () => {
    const steps = stepsFromCalls([
      { code: "QUOT", params: undefined },
      { code: "DES", params: { symbol: "AAPL" } },
      { code: "QUOT", params: undefined },
      { code: null },
    ]);
    expect(steps.map((s) => s.code)).toEqual(["QUOT", "DES"]);
    expect(steps[1].params).toEqual({ symbol: "AAPL" });
  });

  it("keeps ids stable for the same input so React keys do not churn", () => {
    const a = stepsFromCalls([{ code: "QUOT" }]);
    const b = stepsFromCalls([{ code: "QUOT" }]);
    expect(a[0].id).toBe(b[0].id);
  });

  it("blocks destructive codes instead of enabling them", () => {
    const steps = stepsFromCalls([{ code: "EMSX" }, { code: "QUOT" }]);
    expect(steps[0]).toMatchObject({ enabled: false, status: "blocked" });
    expect(steps[0].error).toMatch(/blocked/i);
    expect(steps[1].enabled).toBe(true);
    expect(BLOCKED_PLAN_CODES.has("PORT_WHATIF")).toBe(true);
  });
});

describe("edit operations", () => {
  const base = [step("A"), step("B"), step("C")];

  it("moves a step up and down and ignores out-of-range moves", () => {
    expect(moveStep(base, 2, -1).map((s) => s.code)).toEqual(["A", "C", "B"]);
    expect(moveStep(base, 0, 1).map((s) => s.code)).toEqual(["B", "A", "C"]);
    expect(moveStep(base, 0, -1).map((s) => s.code)).toEqual(["A", "B", "C"]);
    expect(moveStep(base, 2, 1).map((s) => s.code)).toEqual(["A", "B", "C"]);
  });

  it("removes a step", () => {
    expect(removeStep(base, 1).map((s) => s.code)).toEqual(["A", "C"]);
  });

  it("adds a valid code, upper-cased, and refuses an invalid one", () => {
    const ok = addStep(base, " quot ");
    expect(ok.error).toBeNull();
    expect(ok.steps[3].code).toBe("QUOT");
    const bad = addStep(base, "not a code!");
    expect(bad.error).toMatch(/function code/);
    expect(bad.steps).toHaveLength(3);
  });

  it("will not toggle a blocked step on", () => {
    const list = [step("EMSX", { enabled: false, status: "blocked" })];
    expect(toggleStep(list, 0, true)[0].enabled).toBe(false);
    expect(toggleStep([step("QUOT")], 0, false)[0].enabled).toBe(false);
  });
});

describe("setStepParamsText", () => {
  const list = [step("QUOT", { params: { symbol: "AAPL" } })];

  it("accepts a JSON object and keeps the step when the text is invalid", () => {
    const good = setStepParamsText(list, 0, '{"symbol":"MSFT"}');
    expect(good.error).toBeNull();
    expect(good.steps[0].params).toEqual({ symbol: "MSFT" });

    const bad = setStepParamsText(list, 0, "{nope");
    expect(bad.error).toMatch(/valid JSON/);
    expect(bad.steps[0].params).toEqual({ symbol: "AAPL" });
  });

  it("rejects arrays and scalars; empty text means no params", () => {
    expect(setStepParamsText(list, 0, "[1,2]").error).toMatch(/JSON object/);
    expect(setStepParamsText(list, 0, "42").error).toMatch(/JSON object/);
    expect(setStepParamsText(list, 0, "   ").steps[0].params).toEqual({});
  });
});

describe("rowsOfResult", () => {
  it("reads a reported row count, a data array, or reports a gap", () => {
    expect(rowsOfResult({ rows: 7 })).toBe(7);
    expect(rowsOfResult({ data: [1, 2, 3] })).toBe(3);
    expect(rowsOfResult({ status: "ok" })).toBeNull();
    expect(rowsOfResult(null)).toBeNull();
  });
});

describe("runPlanSteps", () => {
  // Each clock read advances 5 ms, so every step measures 5 ms.
  const makeClock = () => {
    let t = 0;
    return () => {
      t += 5;
      return t;
    };
  };
  const clock = makeClock();

  it("runs enabled steps in order with per-step status and skips disabled ones", async () => {
    const calls: string[] = [];
    const runner = vi.fn(async (code: string) => {
      calls.push(code);
      return { data: [1, 2] };
    });
    const steps = [step("A"), step("B", { enabled: false }), step("C")];
    const updates: PlanStep[][] = [];
    const out = await runPlanSteps(steps, runner, (u) => updates.push(u), undefined, clock);
    expect(calls).toEqual(["A", "C"]);
    expect(out[0]).toMatchObject({ status: "done", rows: 2, elapsed_ms: 5 });
    expect(out[1].status).toBe("idle");
    expect(out[2]).toMatchObject({ status: "done", elapsed_ms: 5 });
    expect(updates.length).toBeGreaterThan(2);
  });

  it("marks a failed step as error and continues with the next one", async () => {
    const runner = vi.fn(async (code: string) => {
      if (code === "A") throw new Error("upstream 503");
      return { rows: 1 };
    });
    const out = await runPlanSteps(
      [step("A"), step("B")],
      runner,
      () => undefined,
      undefined,
      clock,
    );
    expect(out[0]).toMatchObject({ status: "error", error: "upstream 503" });
    expect(out[1]).toMatchObject({ status: "done", rows: 1 });
  });

  it("stops at an abort and marks the remaining enabled steps skipped", async () => {
    const controller = new AbortController();
    const runner = vi.fn(async () => {
      controller.abort();
      return {};
    });
    const out = await runPlanSteps(
      [step("A"), step("B")],
      runner,
      () => undefined,
      controller.signal,
      clock,
    );
    expect(runner).toHaveBeenCalledTimes(1);
    expect(out[0].status).toBe("done");
    expect(out[1].status).toBe("skipped");
  });

  it("never runs a blocked step even if the runner would accept it", async () => {
    const runner = vi.fn(async () => ({}));
    await runPlanSteps(
      [step("EMSX", { enabled: false, status: "blocked" })],
      runner,
      () => undefined,
      undefined,
      clock,
    );
    expect(runner).not.toHaveBeenCalled();
  });
});

describe("destructive codes cannot be run through an edited step", () => {
  it("blocks a step whose code is edited to a destructive code", () => {
    const next = setStepCode([step("QUOT")], 0, " emsx ");
    expect(next[0].code).toBe("EMSX");
    expect(next[0].status).toBe("blocked");
    expect(next[0].enabled).toBe(false);
  });

  it("re-enables a previously blocked step once its code is a safe one", () => {
    const blocked = setStepCode([step("QUOT")], 0, "EXEC");
    const safe = setStepCode(blocked, 0, "QUOT");
    expect(safe[0].status).toBe("idle");
    expect(safe[0].enabled).toBe(true);
    expect(safe[0].error).toBeNull();
  });

  it("the runner refuses a step that carries a destructive code even when enabled", async () => {
    const ran: string[] = [];
    const runner = async (code: string) => {
      ran.push(code);
      return {};
    };
    let t = 0;
    const out = await runPlanSteps(
      [step("QUOT"), step("EXEC")],
      runner,
      () => undefined,
      undefined,
      () => {
        t += 5;
        return t;
      },
    );
    expect(ran).toEqual(["QUOT"]);
    expect(out[1].status).toBe("blocked");
    expect(out[1].enabled).toBe(false);
  });
});
