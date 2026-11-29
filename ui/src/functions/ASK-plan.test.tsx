/**
 * ASK plan card: editable steps (code, params JSON, enable, reorder, remove,
 * add) and the Run button, which is disabled when nothing is enabled.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASKPlanCard } from "./ASK-plan";
import type { PlanStep } from "@/lib/ask-plan";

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

const steps = [step("a", "QUOT", { params: { symbol: "AAPL" } }), step("b", "DES")];

function setup(list: PlanStep[] = steps, running = false) {
  const onChange = vi.fn();
  const onRun = vi.fn();
  render(
    <ASKPlanCard
      steps={list}
      rationale="user asked for a quote"
      running={running}
      onChange={onChange}
      onRun={onRun}
    />,
  );
  return { onChange, onRun };
}

afterEach(() => cleanup());

describe("ASKPlanCard", () => {
  it("summarises enabled steps and shows the rationale", () => {
    setup([step("a", "QUOT"), step("b", "DES", { enabled: false })]);
    expect(screen.getByText(/1 of 2 enabled/i)).toBeInTheDocument();
    expect(screen.getByText("user asked for a quote")).toBeInTheDocument();
  });

  it("moves and removes steps through the callbacks", () => {
    const { onChange } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Move step 2 up" }));
    expect(onChange.mock.calls[0][0].map((s: PlanStep) => s.code)).toEqual(["DES", "QUOT"]);
    fireEvent.click(screen.getByRole("button", { name: "Remove step 1" }));
    expect(onChange.mock.calls[1][0].map((s: PlanStep) => s.code)).toEqual(["DES"]);
  });

  it("disables the first step's move-up and the last step's move-down", () => {
    setup();
    expect(screen.getByRole("button", { name: "Move step 1 up" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move step 2 down" })).toBeDisabled();
  });

  it("applies valid params JSON and shows an error for invalid JSON without saving it", () => {
    const { onChange } = setup();
    const area = screen.getByRole("textbox", { name: "Step 1 params JSON" });
    fireEvent.change(area, { target: { value: '{"symbol":"MSFT"}' } });
    expect(onChange).toHaveBeenLastCalledWith([
      expect.objectContaining({ code: "QUOT", params: { symbol: "MSFT" } }),
      expect.anything(),
    ]);
    onChange.mockClear();
    fireEvent.change(area, { target: { value: "{bad" } });
    expect(screen.getByText(/params must be valid json/i)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("toggles a step on and off", () => {
    const { onChange } = setup();
    fireEvent.click(screen.getByRole("checkbox", { name: "Run step 2" }));
    expect(onChange.mock.calls[0][0][1].enabled).toBe(false);
  });

  it("adds a valid step and refuses an invalid code with a message", () => {
    const { onChange } = setup();
    const input = screen.getByRole("textbox", { name: "New step function code" });
    fireEvent.change(input, { target: { value: "bad code!" } });
    fireEvent.click(screen.getByRole("button", { name: "Add step" }));
    expect(screen.getByText(/enter a function code/i)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "news" } });
    fireEvent.click(screen.getByRole("button", { name: "Add step" }));
    expect(onChange.mock.calls[0][0].at(-1).code).toBe("NEWS");
  });

  it("runs only when pressed and is disabled with no enabled steps", () => {
    const { onRun } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Run steps" }));
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it("disables Run when every step is switched off or blocked", () => {
    setup([step("a", "EMSX", { enabled: false, status: "blocked" })]);
    expect(screen.getByRole("button", { name: "Run steps" })).toBeDisabled();
  });

  it("shows per-step status with a dash for an unknown row count", () => {
    setup([step("a", "QUOT", { status: "done", elapsed_ms: 12, rows: null })]);
    expect(screen.getByTestId("ask-plan-step-status")).toHaveTextContent(
      /done · 12 ms · rows —/,
    );
  });
});
