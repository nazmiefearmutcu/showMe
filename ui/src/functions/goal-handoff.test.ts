/**
 * GOAL -> PORT_OPT hand-off: storage round trip, validation, the storage-blocked path and
 * the frontier point that reaches the target return.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GOAL_HANDOFF_KEY,
  clearGoalHandoff,
  frontierMaxReturn,
  frontierPointAtTarget,
  readGoalHandoff,
  writeGoalHandoff,
  type GoalHandoff,
} from "./goal-handoff";

const handoff: GoalHandoff = {
  source: "GOAL",
  targetReturn: 0.077,
  horizonYears: 20,
  goalNominal: 1806111,
  asOf: "2026-11-01",
};

afterEach(() => {
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("GOAL hand-off storage", () => {
  it("round-trips the hand-off through session storage", () => {
    expect(writeGoalHandoff(handoff)).toBe(true);
    expect(window.sessionStorage.getItem(GOAL_HANDOFF_KEY)).not.toBeNull();
    expect(readGoalHandoff()).toEqual(handoff);
  });

  it("reads nothing when no hand-off was stored", () => {
    expect(readGoalHandoff()).toBeNull();
  });

  it("treats malformed or foreign payloads as absent", () => {
    window.sessionStorage.setItem(GOAL_HANDOFF_KEY, "{not json");
    expect(readGoalHandoff()).toBeNull();
    window.sessionStorage.setItem(
      GOAL_HANDOFF_KEY,
      JSON.stringify({ ...handoff, source: "PORT_OPT" }),
    );
    expect(readGoalHandoff()).toBeNull();
    window.sessionStorage.setItem(
      GOAL_HANDOFF_KEY,
      JSON.stringify({ ...handoff, targetReturn: "0.07" }),
    );
    expect(readGoalHandoff()).toBeNull();
    window.sessionStorage.setItem(
      GOAL_HANDOFF_KEY,
      JSON.stringify({ ...handoff, horizonYears: -1 }),
    );
    expect(readGoalHandoff()).toBeNull();
    window.sessionStorage.setItem(GOAL_HANDOFF_KEY, "null");
    expect(readGoalHandoff()).toBeNull();
  });

  it("keeps an unknown goal amount and as-of as null rather than inventing them", () => {
    window.sessionStorage.setItem(
      GOAL_HANDOFF_KEY,
      JSON.stringify({
        source: "GOAL",
        targetReturn: 0.05,
        horizonYears: 10,
        goalNominal: "x",
        asOf: 7,
      }),
    );
    expect(readGoalHandoff()).toEqual({
      source: "GOAL",
      targetReturn: 0.05,
      horizonYears: 10,
      goalNominal: null,
      asOf: null,
    });
  });

  it("clears the stored hand-off", () => {
    writeGoalHandoff(handoff);
    clearGoalHandoff();
    expect(readGoalHandoff()).toBeNull();
  });

  it("reports a blocked store instead of throwing", () => {
    vi.spyOn(window.sessionStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(writeGoalHandoff(handoff)).toBe(false);
  });

  it("reads nothing and clears silently when the store throws", () => {
    vi.spyOn(window.sessionStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(window.sessionStorage, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readGoalHandoff()).toBeNull();
    expect(() => clearGoalHandoff()).not.toThrow();
  });
});

describe("frontier against the target return", () => {
  const frontier = [
    { vol: 0.05, ret: 0.03 },
    { vol: 0.09, ret: 0.06 },
    { vol: 0.12, ret: 0.08 },
    { vol: 0.11, ret: 0.085 },
    { vol: 0.2, ret: 0.12 },
  ];

  it("picks the lowest-volatility point at or above the target", () => {
    expect(frontierPointAtTarget(frontier, 0.077)).toEqual({ vol: 0.11, ret: 0.085 });
    expect(frontierPointAtTarget(frontier, 0.06)).toEqual({ vol: 0.09, ret: 0.06 });
  });

  it("is null when no point reaches the target", () => {
    expect(frontierPointAtTarget(frontier, 0.2)).toBeNull();
    expect(frontierPointAtTarget([], 0.01)).toBeNull();
  });

  it("ignores points with non-finite values", () => {
    const messy = [
      { vol: Number.NaN, ret: 0.5 },
      { vol: 0.1, ret: Number.POSITIVE_INFINITY },
      { vol: 0.15, ret: 0.1 },
    ];
    expect(frontierPointAtTarget(messy, 0.05)).toEqual({ vol: 0.15, ret: 0.1 });
  });

  it("reports the highest finite frontier return", () => {
    expect(frontierMaxReturn(frontier)).toBe(0.12);
    expect(frontierMaxReturn([{ vol: 0.1, ret: Number.NaN }])).toBeNull();
    expect(frontierMaxReturn([])).toBeNull();
  });
});
