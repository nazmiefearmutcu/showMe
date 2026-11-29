/**
 * ASK plan card: editable steps (code, params JSON, enable, reorder, remove,
 * add) and the Run button, which is disabled when nothing is enabled.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASKPlanCard } from "./ASK-plan";
import type { PlanStep } from "@/lib/ask-plan";
import type { AskUsage } from "@/lib/ask";

// The backend gate is mocked: EMSX is the one code it denies; everything else is allowed.
const gateMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ask", () => ({ fetchAskGate: gateMock }));

function allowAllButEmsx(codes: string[]) {
  return Promise.resolve(
    Object.fromEntries(
      codes.map((code) => [
        code,
        code === "EMSX"
          ? { code, allowed: false, reason: "explicit deny list (order, execution or account change)" }
          : { code, allowed: true, reason: "read-only category 'equity'" },
      ]),
    ),
  );
}

beforeEach(() => {
  gateMock.mockReset();
  gateMock.mockImplementation(allowAllButEmsx);
});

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

describe("ASKPlanCard backend gate", () => {
  it("marks a step the backend gate denies as blocked and passes that change up", async () => {
    const { onChange } = setup([step("a", "QUOT"), step("b", "EMSX")]);
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const next = onChange.mock.calls[0][0] as PlanStep[];
    expect(next[0].status).toBe("idle");
    expect(next[1].status).toBe("blocked");
    expect(next[1].error).toContain("Blocked by the assistant policy");
  });

  it("keeps Run disabled and says why when the policy check cannot be reached", async () => {
    gateMock.mockRejectedValueOnce(new Error("sidecar down"));
    const { onRun } = setup();
    expect(await screen.findByText(/could not be reached \(sidecar down\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run steps" })).toBeDisabled();
    expect(onRun).not.toHaveBeenCalled();
  });

  it("sends each distinct plan code to the gate once", async () => {
    setup([step("a", "QUOT"), step("b", "QUOT"), step("c", "DES")]);
    await waitFor(() => expect(gateMock).toHaveBeenCalled());
    expect(gateMock.mock.calls[0][0]).toEqual(["QUOT", "DES"]);
  });
});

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

  it("runs only when pressed and is disabled with no enabled steps", async () => {
    const { onRun } = setup();
    await waitFor(() => expect(screen.getByRole("button", { name: "Run steps" })).toBeEnabled());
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

describe("ASKPlanCard provenance", () => {
  const llmUsage: AskUsage = {
    input_tokens: 2300,
    output_tokens: 90,
    answer_cost_usd: 0.0003,
    plan: {
      method: "llm" as const,
      model: "claude-haiku-4-5",
      provider: "anthropic",
      input_tokens: 2000,
      output_tokens: 40,
      cost_usd: 0.0012,
    },
  };

  function mount(usage: AskUsage | null | undefined) {
    render(
      <ASKPlanCard
        steps={steps}
        rationale="user asked for a quote"
        running={false}
        onChange={vi.fn()}
        onRun={vi.fn()}
        usage={usage}
      />,
    );
  }

  it("shows the planner model, its token counts and the cost split for an LLM plan", () => {
    mount(llmUsage);
    const block = screen.getByTestId("ask-plan-provenance");
    expect(block).toHaveTextContent("anthropic · claude-haiku-4-5");
    expect(block).toHaveTextContent("2,000 in · 40 out");
    expect(block).toHaveTextContent("2,300 in · 90 out");
    expect(block).toHaveTextContent("planner $0.0012 · after plan $0.0003 · total $0.0015");
  });

  it("labels a deterministic plan as built by rules with no model called", () => {
    mount({
      input_tokens: 0,
      output_tokens: 0,
      answer_cost_usd: 0,
      plan: { method: "deterministic", model: null, provider: null, input_tokens: 0, output_tokens: 0, cost_usd: 0 },
    });
    expect(screen.getByTestId("ask-plan-provenance")).toHaveTextContent(
      /no model was called/i,
    );
  });

  it("says usage was not recorded for an answer that predates usage", () => {
    mount(null);
    expect(screen.getByTestId("ask-plan-provenance")).toHaveTextContent(
      /token usage was not recorded/i,
    );
  });

  it("renders no provenance block when the caller passes no usage prop", () => {
    setup();
    expect(screen.queryByTestId("ask-plan-provenance")).not.toBeInTheDocument();
  });
});
