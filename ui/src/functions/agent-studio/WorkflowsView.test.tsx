/**
 * Agent studio Workflows: placeholder highlighting, saving (unknown placeholders
 * refused before any request), running against the portfolio, the comparison
 * table with per-row provenance, and refusal messages. The sidecar is spied,
 * so the suite never touches the backend.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowsView } from "./WorkflowsView";
import * as studio from "@/lib/agent-studio";

const WORKFLOW: studio.StudioWorkflow = {
  id: "w1",
  name: "Risk scan",
  text: "Key risks for {TICKER} ({WEIGHT} of {PORTFOLIO})",
  created_at: "2026-11-01T00:00:00+00:00",
  updated_at: "2026-11-01T00:00:00+00:00",
};

const PORTFOLIO: studio.StudioPortfolio = {
  id: "local",
  name: "Local book",
  positions: 2,
  as_of: "2026-11-29T10:00:00+00:00",
  source: "local portfolio book (cost basis)",
};

function runResult(
  overrides: Partial<studio.WorkflowRunResult> = {},
): studio.WorkflowRunResult {
  return {
    workflow: { id: "w1", name: "Risk scan" },
    portfolio: PORTFOLIO,
    rows: [
      {
        symbol: "AAPL",
        weight_pct: 75,
        weight_basis: "cost basis",
        query: "Key risks for AAPL (75.0% of Local book)",
        status: "ok",
        answer: "AAPL answer text",
        method: "rule-based plan (no model call)",
        model_used: null,
        cost_usd: 0,
        elapsed_ms: 12.4,
        error: null,
      },
      {
        symbol: "MSFT",
        weight_pct: null,
        weight_basis: "book mixes currencies",
        query: "Key risks for MSFT",
        status: "error",
        answer: null,
        method: null,
        model_used: null,
        cost_usd: null,
        elapsed_ms: 30,
        error: "provider down",
      },
    ],
    count: 2,
    answered: 1,
    truncated: false,
    lite: true,
    total_cost_usd: 0,
    generated_at: "2026-11-29T10:05:00+00:00",
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(studio, "listStudioWorkflows").mockResolvedValue([WORKFLOW]);
  vi.spyOn(studio, "listStudioPortfolios").mockResolvedValue([PORTFOLIO]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openWorkflow() {
  render(<WorkflowsView onNotice={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Risk scan" }));
}

describe("placeholder highlighting", () => {
  it("marks known placeholders and flags unknown ones", () => {
    const segments = studio.workflowSegments("Risk {TICKER} with {SECTOR} at {WEIGHT}");
    expect(segments.filter((s) => s.placeholder).map((s) => [s.text, s.known])).toEqual([
      ["{TICKER}", true],
      ["{SECTOR}", false],
      ["{WEIGHT}", true],
    ]);
    expect(segments.map((s) => s.text).join("")).toBe(
      "Risk {TICKER} with {SECTOR} at {WEIGHT}",
    );
  });

  it("reports unknown placeholder names and leaves lowercase braces as text", () => {
    expect(studio.unknownWorkflowPlaceholders("{TICKER} {SECTOR} {json} {SECTOR}")).toEqual(
      ["SECTOR"],
    );
    expect(studio.workflowSegments("{json}")).toEqual([
      { text: "{json}", placeholder: false, known: true },
    ]);
  });

  it("shows the template preview with the placeholders highlighted when a workflow is opened", async () => {
    await openWorkflow();
    const preview = await screen.findByTestId("workflow-preview");
    const marks = within(preview).getAllByText(/^\{/);
    expect(marks.map((m) => m.textContent)).toEqual([
      "{TICKER}",
      "{WEIGHT}",
      "{PORTFOLIO}",
    ]);
    expect(marks[0]).toHaveAttribute("data-known", "yes");
  });
});

describe("saving a workflow", () => {
  it("refuses an unknown placeholder before any request is sent", async () => {
    const save = vi.spyOn(studio, "saveStudioWorkflow").mockResolvedValue(WORKFLOW);
    render(<WorkflowsView onNotice={vi.fn()} />);
    await screen.findByRole("button", { name: "Risk scan" });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    fireEvent.change(screen.getByLabelText("Template"), {
      target: { value: "Check {SECTOR}" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save workflow" }));
    expect(await screen.findByTestId("workflow-error")).toHaveTextContent(
      "Unknown placeholder {SECTOR}",
    );
    expect(save).not.toHaveBeenCalled();
  });

  it("creates a new workflow with its name and template", async () => {
    const save = vi
      .spyOn(studio, "saveStudioWorkflow")
      .mockResolvedValue({ ...WORKFLOW, id: "w2", name: "Outlook" });
    render(<WorkflowsView onNotice={vi.fn()} />);
    await screen.findByRole("button", { name: "Risk scan" });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Outlook" } });
    fireEvent.change(screen.getByLabelText("Template"), {
      target: { value: "Outlook for {TICKER}" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save workflow" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        { name: "Outlook", text: "Outlook for {TICKER}" },
        undefined,
      ),
    );
  });

  it("updates the opened workflow in place", async () => {
    const save = vi.spyOn(studio, "saveStudioWorkflow").mockResolvedValue(WORKFLOW);
    await openWorkflow();
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Risk scan" }),
        "w1",
      ),
    );
  });

  it("deletes only after a second confirmation click", async () => {
    const remove = vi.spyOn(studio, "deleteStudioWorkflow").mockResolvedValue(undefined);
    await openWorkflow();
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("w1"));
  });
});

describe("running against a portfolio", () => {
  it("needs a saved workflow selected before Run is enabled", async () => {
    render(<WorkflowsView onNotice={vi.fn()} />);
    await screen.findByRole("button", { name: "Risk scan" });
    expect(screen.getByRole("button", { name: "Run against portfolio" })).toBeDisabled();
  });

  it("shows one row per holding with method, cost and time, and a dash for a missing cost", async () => {
    const run = vi.spyOn(studio, "runStudioWorkflow").mockResolvedValue(runResult());
    await openWorkflow();
    fireEvent.click(await screen.findByRole("button", { name: "Run against portfolio" }));
    await waitFor(() => expect(run).toHaveBeenCalledWith("w1", "local"));

    const table = await screen.findByRole("table", { name: "Workflow comparison" });
    expect(table).toHaveTextContent("AAPL answer text");
    expect(table).toHaveTextContent("rule-based plan (no model call)");
    expect(table).toHaveTextContent("$0.0000");
    expect(table).toHaveTextContent("Error: provider down");
    // The failed holding has no cost and no weight: dashes, never zeros.
    const msftRow = within(table).getByText("MSFT").closest("tr");
    expect(msftRow).toHaveTextContent("—");
    expect(msftRow).not.toHaveTextContent("$0.0000");
    expect(screen.getByTestId("workflow-run-summary")).toHaveTextContent(
      "Lite: rule-based plans, no model call",
    );
    expect(screen.getByTestId("workflow-run-summary")).toHaveTextContent(
      "1 of 2 holdings answered",
    );
    expect(screen.getByTestId("workflow-run-summary")).toHaveTextContent(
      "local portfolio book (cost basis)",
    );
    // Weights are labelled as cost-basis approximations, in the header and the summary.
    expect(screen.getByTestId("workflow-run-summary")).toHaveTextContent(
      "weights are on cost basis, approximate relative to market value",
    );
    expect(table).toHaveTextContent("Weight (cost)");
  });

  it("shows the server refusal instead of a result when a placeholder has no value", async () => {
    vi.spyOn(studio, "runStudioWorkflow").mockRejectedValue(
      new Error("XYZ: {WEIGHT} has no value"),
    );
    await openWorkflow();
    fireEvent.click(await screen.findByRole("button", { name: "Run against portfolio" }));
    expect(await screen.findByTestId("workflow-error")).toHaveTextContent(
      "Run refused or failed: XYZ: {WEIGHT} has no value",
    );
    expect(screen.queryByRole("table", { name: "Workflow comparison" })).toBeNull();
  });

  it("says when the workflow store cannot be read", async () => {
    vi.spyOn(studio, "listStudioWorkflows").mockRejectedValue(new Error("offline"));
    render(<WorkflowsView onNotice={vi.fn()} />);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Workflow store unavailable: offline",
    );
  });
});

describe("refusals and unsaved edits", () => {
  it("lists every holding the server refused, with the placeholder it lacks", async () => {
    const refused = Object.assign(new Error("400: run refused"), {
      detail: {
        message: "run refused: the workflow cannot run against this portfolio",
        problems: ["AAPL: {WEIGHT} has no value", "MSFT: {WEIGHT} has no value"],
      },
    });
    vi.spyOn(studio, "runStudioWorkflow").mockRejectedValue(refused);
    await openWorkflow();
    fireEvent.click(await screen.findByRole("button", { name: "Run against portfolio" }));
    const list = await screen.findByTestId("workflow-refusals");
    expect(list).toHaveTextContent("AAPL: {WEIGHT} has no value");
    expect(list).toHaveTextContent("MSFT: {WEIGHT} has no value");
    expect(screen.getByTestId("workflow-error")).toHaveTextContent("Run refused:");
  });

  it("does not run an edited template that is not saved yet", async () => {
    const run = vi.spyOn(studio, "runStudioWorkflow").mockResolvedValue(runResult());
    await openWorkflow();
    const template = screen.getByRole("textbox", { name: "Template" });
    fireEvent.change(template, { target: { value: "Changed {TICKER} question" } });
    const button = screen.getByRole("button", { name: "Run against portfolio" });
    expect(button).toBeDisabled();
    expect(screen.getByText("Save changes before running.", { selector: "span" })).toBeInTheDocument();
    fireEvent.click(button);
    expect(run).not.toHaveBeenCalled();
  });
});
