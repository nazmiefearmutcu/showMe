/**
 * The PORT_OPT banner for a GOAL hand-off: shown only when a hand-off is stored, states
 * the target and the frontier point that reaches it, and can be dismissed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GOAL_HANDOFF_KEY, writeGoalHandoff } from "../goal-handoff";
import { GoalHandoffBanner } from "./GoalHandoffBanner";

const frontier = [
  { vol: 0.05, ret: 0.03 },
  { vol: 0.11, ret: 0.085 },
  { vol: 0.2, ret: 0.12 },
];

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});

describe("GoalHandoffBanner", () => {
  it("renders nothing without a stored hand-off", () => {
    const { container } = render(<GoalHandoffBanner points={frontier} />);
    expect(container.textContent).toBe("");
  });

  it("states the target, horizon and the frontier point that reaches it", () => {
    writeGoalHandoff({
      source: "GOAL",
      targetReturn: 0.077,
      horizonYears: 20,
      goalNominal: 1806111,
      asOf: "2026-11-01",
    });
    render(<GoalHandoffBanner points={frontier} />);
    const status = screen.getByRole("status", { name: "GOAL hand-off" });
    expect(status.textContent).toContain("Target 7.7% a year over 20 years");
    expect(status.textContent).toContain("Goal 1,806,111 nominal");
    expect(status.textContent).toContain("GOAL as of 2026-11-01");
    expect(status.textContent).toContain("return 8.5%, volatility 11.0%");
    expect(status.textContent).toContain("not a forecast");
  });

  it("says when no frontier point reaches the target", () => {
    writeGoalHandoff({
      source: "GOAL",
      targetReturn: 0.5,
      horizonYears: 5,
      goalNominal: null,
      asOf: null,
    });
    render(<GoalHandoffBanner points={frontier} />);
    expect(
      screen.getByText(
        /No frontier point reaches it\. The highest frontier return is 12\.0%\./,
      ),
    ).toBeTruthy();
  });

  it("says the frontier is not loaded yet rather than guessing", () => {
    writeGoalHandoff({
      source: "GOAL",
      targetReturn: 0.05,
      horizonYears: 5,
      goalNominal: null,
      asOf: null,
    });
    render(<GoalHandoffBanner points={[]} />);
    expect(screen.getByText("The efficient frontier is not loaded yet.")).toBeTruthy();
  });

  it("can be dismissed, which clears the stored hand-off", () => {
    writeGoalHandoff({
      source: "GOAL",
      targetReturn: 0.05,
      horizonYears: 5,
      goalNominal: null,
      asOf: null,
    });
    render(<GoalHandoffBanner points={frontier} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear GOAL hand-off" }));
    expect(screen.queryByRole("status", { name: "GOAL hand-off" })).toBeNull();
    expect(window.sessionStorage.getItem(GOAL_HANDOFF_KEY)).toBeNull();
  });
});

describe("GoalHandoffBanner one-shot hand-off", () => {
  it("consumes the stored hand-off once shown, so a later visit does not bring it back", () => {
    writeGoalHandoff({ source: "GOAL", targetReturn: 0.077, horizonYears: 20, goalNominal: null, asOf: null });
    const first = render(<GoalHandoffBanner points={frontier} />);
    expect(screen.getByRole("status", { name: "GOAL hand-off" })).toBeTruthy();
    expect(window.sessionStorage.getItem(GOAL_HANDOFF_KEY)).toBeNull();
    first.unmount();
    const again = render(<GoalHandoffBanner points={frontier} />);
    expect(again.container.textContent).toBe("");
  });
});
