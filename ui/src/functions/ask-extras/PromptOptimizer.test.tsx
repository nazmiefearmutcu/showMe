import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OptimizeResponse } from "@/lib/ai-extras-api";

vi.mock("@/lib/ai-extras-api", () => ({
  optimizePrompt: vi.fn(),
}));

import { optimizePrompt } from "@/lib/ai-extras-api";
import { PromptOptimizer } from "./PromptOptimizer";

const optimizeMock = optimizePrompt as unknown as ReturnType<typeof vi.fn>;

const CHECKLIST = [
  { id: "symbol", label: "Names a symbol or ticker", ok: true, hint: "" },
  {
    id: "time_range",
    label: "States a time range",
    ok: false,
    hint: "Add a period such as 1y.",
  },
  { id: "output", label: "Says what output to return", ok: false, hint: "Add the shape." },
  { id: "question", label: "Is a clear question or command", ok: true, hint: "" },
];

beforeEach(() => optimizeMock.mockReset());
afterEach(() => cleanup());

describe("PromptOptimizer", () => {
  it("asks for the checklist only in lite mode and shows missing parts", async () => {
    const response: OptimizeResponse = {
      method: "deterministic",
      optimized: null,
      checklist: CHECKLIST,
      reason: "lite mode",
      cost_usd: 0,
    };
    optimizeMock.mockResolvedValue(response);
    render(<PromptOptimizer draft="compare AAPL" onUse={() => {}} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Checklist" }));
    await waitFor(() =>
      expect(screen.getByRole("list", { name: "Draft checklist" })).toBeInTheDocument(),
    );
    expect(optimizeMock).toHaveBeenCalledWith(
      "compare AAPL",
      "lite",
      expect.any(AbortSignal),
    );
    expect(screen.getAllByText("Missing")).toHaveLength(2);
    // "lite mode" is an internal reason; the panel states what actually happened.
    expect(screen.getByRole("status").textContent).toBe("Checklist only · no model call");
  });

  it("shows the rewrite beside the draft and only inserts it when the user accepts", async () => {
    optimizeMock.mockResolvedValue({
      method: "llm",
      optimized: "Compare AAPL and MSFT over the last 1y in a table.",
      checklist: CHECKLIST,
      reason: null,
      cost_usd: 0.0012,
    } satisfies OptimizeResponse);
    const onUse = vi.fn();
    const onClose = vi.fn();
    render(<PromptOptimizer draft="compare aapl msft" onUse={onUse} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Rewrite with AI" }));
    await waitFor(() =>
      expect(screen.getByTestId("ask-optimizer-rewrite")).toHaveTextContent(
        "Compare AAPL and MSFT",
      ),
    );
    expect(onUse).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toMatch(/nothing was sent/);
    fireEvent.click(screen.getByRole("button", { name: "Use optimised text" }));
    expect(onUse).toHaveBeenCalledWith(
      "Compare AAPL and MSFT over the last 1y in a table.",
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the draft when the user declines the rewrite", async () => {
    optimizeMock.mockResolvedValue({
      method: "llm",
      optimized: "Rewritten",
      checklist: CHECKLIST,
      reason: null,
      cost_usd: 0,
    } satisfies OptimizeResponse);
    const onUse = vi.fn();
    render(<PromptOptimizer draft="draft" onUse={onUse} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Rewrite with AI" }));
    await waitFor(() => screen.getByRole("button", { name: "Keep my draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
    expect(onUse).not.toHaveBeenCalled();
  });

  it("reports a failed request and does not invent a rewrite", async () => {
    const fetcher = () => Promise.reject(new Error("sidecar down"));
    render(
      <PromptOptimizer
        draft="draft"
        onUse={() => {}}
        onClose={() => {}}
        fetcher={fetcher}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Rewrite with AI" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("sidecar down"),
    );
    expect(screen.queryByTestId("ask-optimizer-rewrite")).toBeNull();
  });

  it("needs a draft before it runs", () => {
    render(<PromptOptimizer draft="   " onUse={() => {}} onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "Checklist" })).toBeDisabled();
    expect(optimizeMock).not.toHaveBeenCalled();
  });
});
