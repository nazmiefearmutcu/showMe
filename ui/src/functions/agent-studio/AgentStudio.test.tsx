/**
 * Agent studio panel: agents, memory and schedules. All sidecar calls are
 * spied, so the suite never touches the backend.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStudio } from "./AgentStudio";
import * as studio from "@/lib/agent-studio";
import { useAppStore } from "@/lib/store";

const askMock = vi.hoisted(() => ({
  fetchToolDetail: vi.fn(),
  fetchToolUsage: vi.fn(),
}));
vi.mock("@/lib/ask", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask")>();
  return { ...actual, fetchToolDetail: askMock.fetchToolDetail, fetchToolUsage: askMock.fetchToolUsage };
});

const AGENT: studio.StudioAgent = {
  id: "a1",
  name: "Value scout",
  description: "",
  instructions: "Check {{TICKER}}",
  functions: ["DES"],
  model: "none",
  created_at: "2026-11-01T00:00:00+00:00",
  updated_at: "2026-11-01T00:00:00+00:00",
};

const MEMORY: studio.StudioMemoryEntry = {
  id: "m1",
  type: "preference",
  text: "prefers EU banks",
  enabled: true,
  source: "manual",
  created_at: "2026-11-01T00:00:00+00:00",
};

beforeEach(() => {
  vi.spyOn(studio, "listStudioAgents").mockResolvedValue([AGENT]);
  vi.spyOn(studio, "listStudioMemory").mockResolvedValue([MEMORY]);
  vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([]);
  vi.spyOn(studio, "listStudioScheduleRuns").mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AgentStudio — agents", () => {
  it("lists saved agents and shows the placeholder hint in the editor", async () => {
    render(<AgentStudio hidden={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Value scout" }));
    expect(await screen.findByRole("note")).toHaveTextContent(
      "Placeholders in instructions: TICKER",
    );
  });

  it("creates an agent with parsed function codes", async () => {
    const save = vi
      .spyOn(studio, "saveStudioAgent")
      .mockResolvedValue({ ...AGENT, id: "a2", name: "New one" });
    render(<AgentStudio hidden={false} />);
    await screen.findByRole("button", { name: "Value scout" });
    fireEvent.click(screen.getByRole("button", { name: "New agent" }));
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "New one" } });
    fireEvent.change(screen.getByLabelText(/Allowed functions/), {
      target: { value: "des, fa" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ name: "New one", functions: ["DES", "FA"] }),
      undefined,
    );
  });

  it("shows the server validation message instead of failing silently", async () => {
    vi.spyOn(studio, "saveStudioAgent").mockRejectedValue(
      new Error("unknown function code: NOPE"),
    );
    render(<AgentStudio hidden={false} />);
    await screen.findByRole("button", { name: "Value scout" });
    fireEvent.click(screen.getByRole("button", { name: "New agent" }));
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByTestId("studio-error")).toHaveTextContent(
      "unknown function code: NOPE",
    );
  });

  it("renders the test trace with status and data mode, including failures", async () => {
    vi.spyOn(studio, "testStudioAgent").mockResolvedValue({
      agent_id: "a1",
      agent_name: "Value scout",
      query: "",
      symbol: "MSFT",
      trace: [
        {
          code: "DES",
          status: "unavailable",
          data_mode: "provider_unavailable",
          rows: null,
          elapsed_ms: 12,
          reason: "provider did not answer",
        },
      ],
      answered: 0,
      failed: 1,
      injected_memory: [{ id: "m1", type: "preference", text: "prefers EU banks" }],
      narrative: "0 of 1 allowed functions answered; 1 did not (see trace).",
      elapsed_ms: 30,
      completed_at: "2026-11-29T12:00:00Z",
    });
    render(<AgentStudio hidden={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Value scout" }));
    fireEvent.click(screen.getByRole("button", { name: "Run test" }));
    expect(await screen.findByText("unavailable")).toBeInTheDocument();
    expect(screen.getByTestId("studio-test-summary")).toHaveTextContent(
      "memory used: 1",
    );
    expect(screen.getByRole("list", { name: "Memory entries used in this run" })).toHaveTextContent(
      "prefers EU banks",
    );
    expect(screen.getByRole("table", { name: "Agent test trace" })).toBeInTheDocument();
  });

  it("deletes only after a confirmation click", async () => {
    const remove = vi.spyOn(studio, "deleteStudioAgent").mockResolvedValue(undefined);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Value scout" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("a1"));
  });
});

describe("AgentStudio — memory", () => {
  it("adds an entry with its type", async () => {
    const add = vi
      .spyOn(studio, "addStudioMemory")
      .mockResolvedValue({ ...MEMORY, id: "m2", text: "avoid penny stocks", type: "fact" });
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    expect(await screen.findByRole("list", { name: "Memory entries" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "fact" } });
    fireEvent.change(screen.getByLabelText("Text"), {
      target: { value: "avoid penny stocks" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    await waitFor(() => expect(add).toHaveBeenCalledWith("fact", "avoid penny stocks"));
  });

  it("searches memory through the backend and shows each score", async () => {
    const other: studio.StudioMemoryEntry = {
      ...MEMORY,
      id: "m3",
      text: "holds NVDA",
      type: "fact",
    };
    const list = vi
      .spyOn(studio, "listStudioMemory")
      .mockResolvedValue([MEMORY, other]);
    list.mockImplementation(async (query?: string) =>
      query ? [{ ...MEMORY, score: 1 }, { ...other, score: 0 }] : [MEMORY, other],
    );
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    await screen.findByRole("list", { name: "Memory entries" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search memory" }), {
      target: { value: "eu banks" },
    });
    await waitFor(() => expect(list).toHaveBeenCalledWith("eu banks"));
    expect(await screen.findByLabelText("Score 1")).toBeInTheDocument();
    expect(screen.getByLabelText("Score 0")).toBeInTheDocument();
    const rows = screen.getByRole("list", { name: "Memory entries" }).querySelectorAll("li");
    expect(rows[0]).toHaveTextContent("prefers EU banks");
  });

  it("returns to the full list when the search is cleared", async () => {
    const list = vi.spyOn(studio, "listStudioMemory").mockResolvedValue([MEMORY]);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    await screen.findByRole("list", { name: "Memory entries" });
    const box = screen.getByRole("searchbox", { name: "Search memory" });
    fireEvent.change(box, { target: { value: "banks" } });
    await waitFor(() => expect(list).toHaveBeenCalledWith("banks"));
    fireEvent.change(box, { target: { value: "" } });
    expect(screen.queryByLabelText(/^Score /)).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Memory entries" })).toHaveTextContent(
      "prefers EU banks",
    );
  });

  it("edits an entry's type and text in place and keeps the list in step", async () => {
    const update = vi
      .spyOn(studio, "updateStudioMemory")
      .mockResolvedValue({ ...MEMORY, text: "prefers EU and UK banks", type: "fact" });
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit memory: prefers EU banks" }));
    fireEvent.change(screen.getByLabelText("Entry type"), { target: { value: "fact" } });
    fireEvent.change(screen.getByLabelText("Entry text"), {
      target: { value: "prefers EU and UK banks" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith("m1", { type: "fact", text: "prefers EU and UK banks" }),
    );
  });

  it("cancelling an edit leaves the entry untouched", async () => {
    const update = vi.spyOn(studio, "updateStudioMemory");
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit memory: prefers EU banks" }));
    fireEvent.change(screen.getByLabelText("Entry text"), { target: { value: "changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByRole("list", { name: "Memory entries" })).toHaveTextContent("prefers EU banks");
  });

  it("shows where an entry came from", async () => {
    vi.spyOn(studio, "listStudioMemory").mockResolvedValue([
      { ...MEMORY, id: "m4", text: "saved answer", source: "ask" },
    ]);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    expect(await screen.findByText("from an answer")).toBeInTheDocument();
  });

  it("clears all only after confirmation", async () => {
    const clear = vi.spyOn(studio, "clearStudioMemory").mockResolvedValue(1);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    fireEvent.click(await screen.findByRole("button", { name: "Clear all" }));
    expect(clear).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Confirm clear all/ }));
    await waitFor(() => expect(clear).toHaveBeenCalled());
  });
});

describe("AgentStudio — schedules", () => {
  it("creates a schedule for the selected agent and interval", async () => {
    const create = vi.spyOn(studio, "createStudioSchedule").mockResolvedValue({
      id: "s1",
      agent_id: "a1",
      agent_name: "Value scout",
      query: "",
      interval_minutes: 240,
      enabled: true,
      created_at: "2026-11-01T00:00:00+00:00",
      last_run_at: null,
      run_count: 0,
    });
    render(<AgentStudio hidden={false} />);
    await screen.findByRole("button", { name: "Value scout" });
    fireEvent.click(screen.getByRole("tab", { name: "Schedules" }));
    fireEvent.change(await screen.findByLabelText("Interval"), {
      target: { value: "240" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add schedule" }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith({
        agent_id: "a1",
        query: "",
        interval_minutes: 240,
      }),
    );
  });

  it("shows the last run as never and the run count before the first run", async () => {
    vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([
      {
        id: "s1",
        agent_id: "a1",
        agent_name: "Value scout",
        query: "",
        interval_minutes: 60,
        enabled: true,
        created_at: "2026-11-01T00:00:00+00:00",
        last_run_at: null,
        run_count: 0,
      },
    ]);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Schedules" }));
    const list = await screen.findByRole("list", { name: "Schedules" });
    expect(list).toHaveTextContent("last never");
    expect(list).toHaveTextContent("runs 0");
  });
});

describe("AgentStudio — cron schedules", () => {
  it("creates a cron schedule when the cron option is chosen", async () => {
    const create = vi.spyOn(studio, "createStudioSchedule").mockResolvedValue({
      id: "s2",
      agent_id: "a1",
      agent_name: "Value scout",
      query: "",
      interval_minutes: null,
      cron: "30 8 * * 1-5",
      kind: "cron",
      enabled: true,
      created_at: "2026-11-01T00:00:00+00:00",
      last_run_at: null,
      next_run_at: "2026-11-02T08:30:00+00:00",
      run_count: 0,
    });
    render(<AgentStudio hidden={false} />);
    await screen.findByRole("button", { name: "Value scout" });
    fireEvent.click(screen.getByRole("tab", { name: "Schedules" }));
    fireEvent.change(await screen.findByLabelText("Interval"), { target: { value: "cron" } });
    const cron = screen.getByLabelText(/Cron \(minute hour/);
    fireEvent.change(cron, { target: { value: " 30 8 * * 1-5 " } });
    fireEvent.click(screen.getByRole("button", { name: "Add schedule" }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith({
        agent_id: "a1",
        query: "",
        cron: "30 8 * * 1-5",
      }),
    );
  });

  it("lists a cron schedule with its expression and backend next run", async () => {
    vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([
      {
        id: "s2",
        agent_id: "a1",
        agent_name: "Value scout",
        query: "",
        interval_minutes: null,
        cron: "30 8 * * 1-5",
        kind: "cron",
        enabled: true,
        created_at: "2026-11-01T00:00:00+00:00",
        last_run_at: null,
        next_run_at: "2026-11-02T08:30:00+00:00",
        run_count: 0,
      },
    ]);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Schedules" }));
    const list = await screen.findByRole("list", { name: "Schedules" });
    expect(list).toHaveTextContent("Cron 30 8 * * 1-5");
    expect(list).toHaveTextContent("last never");
  });
});

describe("AgentStudio — workflows and notify", () => {
  it("opens the Workflows section from its tab", async () => {
    vi.spyOn(studio, "listStudioWorkflows").mockResolvedValue([]);
    vi.spyOn(studio, "listStudioPortfolios").mockResolvedValue([
      { id: "local", name: "Local book", positions: 0 },
    ]);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Workflows" }));
    expect(await screen.findByTestId("workflows-view")).toBeInTheDocument();
    expect(await screen.findByText("No workflows yet")).toBeInTheDocument();
  });

  it("switches notify-on-done for a schedule and shows the notice of its last run", async () => {
    const schedule: studio.StudioSchedule = {
      id: "s1",
      agent_id: "a1",
      agent_name: "Value scout",
      query: "daily",
      interval_minutes: 60,
      enabled: true,
      created_at: "2026-11-01T00:00:00+00:00",
      last_run_at: "2026-11-29T09:00:00+00:00",
      run_count: 1,
      notify_on_done: false,
      conversation_id: "c1",
    };
    vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([schedule]);
    const setNotify = vi
      .spyOn(studio, "setStudioScheduleNotify")
      .mockResolvedValue({ ...schedule, notify_on_done: true });
    vi.spyOn(studio, "listStudioScheduleRuns").mockResolvedValue([
      {
        id: "r1",
        schedule_id: "s1",
        agent_id: "a1",
        agent_name: "Value scout",
        status: "ok",
        answered: 1,
        failed: 0,
        summary: "done",
        started_at: "2026-11-29T09:00:00+00:00",
        elapsed_ms: 5,
        notified: [],
      },
    ]);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(screen.getByRole("tab", { name: "Schedules" }));
    const list = await screen.findByRole("list", { name: "Schedules" });
    expect(list).toHaveTextContent("saved in ASK history");
    fireEvent.click(screen.getByRole("checkbox", { name: "Notify when a run finishes for Value scout" }));
    await waitFor(() => expect(setNotify).toHaveBeenCalledWith("s1", true));
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(await screen.findByText("no channel configured")).toBeInTheDocument();
  });
});

describe("AgentStudio — tool catalogue", () => {
  const CATALOG = [
    { code: "DES", name: "Description", category: "equity", description: "Company profile" },
    { code: "FA", name: "Fundamentals", category: "equity", description: "Statements" },
    { code: "ALRT", name: "Alerts", category: "misc", description: "Writes alerts" },
  ];

  beforeEach(() => {
    askMock.fetchToolUsage.mockResolvedValue({ usage: [], count: 0, source: "saved ASK conversations only", as_of: "t" });
    askMock.fetchToolDetail.mockImplementation(async (code: string) => ({
      code,
      registered: true,
      read_only: code !== "ALRT",
      has_manifest: false,
      name: null,
      intent: null,
      parameters: [],
      provider: null,
    }));
    useAppStore.setState({ functionIndex: CATALOG as never });
  });

  it("adds a read-only function from the catalogue to the agent's allowed list", async () => {
    vi.spyOn(studio, "saveStudioAgent").mockResolvedValue(AGENT);
    render(<AgentStudio hidden={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Value scout" }));
    fireEvent.click(screen.getByRole("button", { name: "Browse tools" }));
    fireEvent.click(screen.getByRole("button", { name: /FA/ }));
    const add = screen.getByRole("button", { name: "Add to agent" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    expect(screen.getByLabelText(/Allowed functions/)).toHaveValue("DES, FA");
    expect(screen.getByText("FA added. Save the agent to keep it.")).toBeInTheDocument();
  });

  it("does not offer a write-capable function to an agent", async () => {
    render(<AgentStudio hidden={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Value scout" }));
    fireEvent.click(screen.getByRole("button", { name: "Browse tools" }));
    fireEvent.click(screen.getByRole("button", { name: /ALRT/ }));
    await screen.findByText(/Agents can only use read-only functions/);
    expect(screen.getByRole("button", { name: "Add to agent" })).toBeDisabled();
    expect(screen.getByLabelText(/Allowed functions/)).toHaveValue("DES");
  });
});
