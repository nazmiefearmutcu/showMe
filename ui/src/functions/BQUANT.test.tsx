/**
 * BQUANT pane — not-configured honesty tests.
 *
 * The backend returns a readiness manifest, not notebook data. Without a
 * mounted Jupyter runtime the pane must render an explicit NOT-CONFIGURED
 * state (reason + next actions + what the pane WOULD render) and never a
 * faked notebook surface. These tests pin:
 *
 *  - the load states (loading / error / ok);
 *  - the not_configured payload renders the negative pill, the backend
 *    reason, the next actions, and the would-render note;
 *  - no notebook-launcher surface is faked for a not_configured payload;
 *  - a configured (status=ok) payload flips the pills positive;
 *  - a failed readiness probe can be retried.
 *
 * `useFunction` is mocked via mutable shared state (GEX pattern).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BQUANTPane } from "./BQUANT";

/* The readiness probe moved behind the Readiness tab; the Notebook tab is the default view. */
function renderReadiness() {
  const result = render(<BQUANTPane code="BQUANT" />);
  fireEvent.click(screen.getByRole("tab", { name: /Readiness/i }));
  return result;
}

const runFunctionMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/functions", () => ({ runFunction: runFunctionMock }));

/* ── useFunction mock ──────────────────────────────────────────────── */

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
const refetch = vi.fn();

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch,
  }),
}));

/* ── fixtures ──────────────────────────────────────────────────────── */

const notConfiguredPayload = {
  data: {
    data: {
      status: "not_configured",
      reason: "No mounted Jupyter runtime or local example notebooks were detected.",
      next_actions: [
        "Start a Jupyter server from the ShowMe launcher before using BQUANT.",
        "Mount /notebook or provide a reachable notebook_url in Advanced params.",
      ],
      rows: [
        {
          component: "Notebook route",
          status: "not_configured",
          value: "/notebook",
          action: "Open only after a Jupyter server is mounted by the launcher.",
        },
        {
          component: "Kernel modules",
          status: "available",
          value: "showme.data, showme.functions, showme.portfolio",
          action: "Import these modules in a notebook cell.",
        },
        {
          component: "Examples",
          status: "missing",
          value: "examples/01_quickstart.ipynb, examples/02_backtest.ipynb",
          action: "Create or mount notebooks before treating this as an executable notebook surface.",
        },
      ],
      summary: {
        notebook_ready: false,
        notebook_url: "/notebook",
        examples_found: 0,
        preloaded_modules: 3,
      },
    },
    sources: ["local_notebook_manifest"],
    elapsed_ms: 0.1,
  },
};

const configuredPayload = {
  data: {
    data: {
      ...notConfiguredPayload.data.data,
      status: "ok",
      reason: null,
      next_actions: [],
      rows: [
        {
          component: "Notebook route",
          status: "configured",
          value: "/notebook",
          action: "Open only after a Jupyter server is mounted by the launcher.",
        },
        {
          component: "Kernel modules",
          status: "available",
          value: "showme.data, showme.functions, showme.portfolio",
          action: "Import these modules in a notebook cell.",
        },
        {
          component: "Examples",
          status: "found",
          value: "examples/01_quickstart.ipynb, examples/02_backtest.ipynb",
          action: "Create or mount notebooks before treating this as an executable notebook surface.",
        },
      ],
      summary: {
        notebook_ready: true,
        notebook_url: "/notebook",
        examples_found: 2,
        preloaded_modules: 3,
      },
    },
    sources: ["local_notebook_manifest"],
    elapsed_ms: 0.1,
  },
};

beforeEach(() => {
  refetch.mockClear();
  setMockFn({ state: "idle", data: undefined });
});
afterEach(() => {
  cleanup();
});

describe("BQUANT pane — load states", () => {
  it("renders a skeleton while loading", () => {
    setMockFn({ state: "loading", data: undefined });
    const { container } = renderReadiness();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("renders the error state when the fetch errors", () => {
    setMockFn({
      state: "error",
      data: undefined,
      error: new Error("sidecar exploded"),
    });
    renderReadiness();
    expect(screen.getByText(/sidecar exploded/i)).toBeInTheDocument();
  });
});

describe("BQUANT pane — not-configured honesty", () => {
  it("renders the explicit not-configured state with reason + next actions", () => {
    setMockFn({ state: "ok", ...notConfiguredPayload });
    renderReadiness();
    expect(screen.getByText(/BQuant is not configured/i)).toBeInTheDocument();
    expect(
      screen.getByText(/No mounted Jupyter runtime/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Start a Jupyter server from the ShowMe launcher/i),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/not configured/i).length).toBeGreaterThan(0);
  });

  it("states what the pane WOULD render once configured", () => {
    setMockFn({ state: "ok", ...notConfiguredPayload });
    renderReadiness();
    expect(
      screen.getByText(/bridge is ready for/i),
    ).toBeInTheDocument();
  });

  it("renders the readiness checklist rows", () => {
    setMockFn({ state: "ok", ...notConfiguredPayload });
    const { container } = renderReadiness();
    expect(container.textContent).toContain("Notebook route");
    expect(container.textContent).toContain("Kernel modules");
    expect(container.textContent).toContain("Examples");
  });

  it("never fakes a notebook surface while unconfigured", () => {
    setMockFn({ state: "ok", ...notConfiguredPayload });
    const { container } = renderReadiness();
    expect(container.textContent).toContain("does not need this bridge");
    expect(screen.queryByTitle("Open notebook")).toBeNull();
    expect(screen.queryByText(/Launch notebook/i)).toBeNull();
  });
});

describe("BQUANT pane — configured payload", () => {
  it("flips the readiness pills positive when status=ok", () => {
    setMockFn({ state: "ok", ...configuredPayload });
    renderReadiness();
    expect(screen.getByText(/notebook ready/i)).toBeInTheDocument();
    expect(screen.queryByText(/BQuant is not configured/i)).toBeNull();
  });
});

describe("BQUANT pane — probe-based readiness copy", () => {
  it("does not claim modules are preloaded and says readiness comes from the probe", () => {
    setMockFn({ state: "ok", ...notConfiguredPayload });
    renderReadiness();
    const note = screen.getByLabelText("BQUANT would-render note").textContent ?? "";
    expect(note).not.toMatch(/preloaded/i);
    expect(note).toMatch(/answers its probe/i);
  });
});

describe("BQUANT pane — retry", () => {
  it("re-checks readiness after a failed probe", () => {
    setMockFn({ state: "error", error: new Error("Readiness probe failed") });
    renderReadiness();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

describe("BQUANT pane — readiness grid upgrade (L7)", () => {
  it("sorts readiness rows by status rank from the header", () => {
    setMockFn({ state: "ok", ...notConfiguredPayload });
    const { container } = renderReadiness();
    // Original order: route (not_configured), modules (available), examples (missing).
    expect(container.querySelector("tbody tr")?.textContent).toContain("Notebook route");
    fireEvent.click(screen.getByRole("columnheader", { name: /Readiness/i }));
    // Ascending rank promotes the available component to the top.
    expect(container.querySelector("tbody tr")?.textContent).toContain("Kernel modules");
  });

  it("copies a readiness value from the per-row copy cell", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    setMockFn({ state: "ok", ...notConfiguredPayload });
    renderReadiness();
    fireEvent.click(screen.getByTitle("Copy Notebook route value"));
    expect(writeText).toHaveBeenCalledWith("/notebook");
    Reflect.deleteProperty(navigator, "clipboard");
  });
});

/* ── notebook tab ──────────────────────────────────────────────────── */

describe("BQUANT notebook — kernel is opt-in", () => {
  beforeEach(() => {
    runFunctionMock.mockReset();
    window.localStorage.clear();
    setMockFn({ state: "idle", data: undefined });
  });

  it("opens on the Notebook tab with no kernel started and nothing executed", () => {
    render(<BQUANTPane code="BQUANT" />);
    expect(screen.getByRole("button", { name: "Start kernel" })).toBeInTheDocument();
    expect(screen.getByText("KERNEL NOT STARTED")).toBeInTheDocument();
    expect(runFunctionMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Run cell 2" })).toBeDisabled();
  });

  it("starts the kernel only when the user clicks Start kernel", async () => {
    runFunctionMock.mockResolvedValueOnce({
      data: { request: "ok", session_id: "s1", kernel: { kernel_state: "idle", python: "3.13.15", packages: { numpy: "2.4.4" } } },
    });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Start kernel" }));
    expect(await screen.findByText("KERNEL IDLE")).toBeInTheDocument();
    expect(runFunctionMock).toHaveBeenCalledWith("BQUANT", expect.objectContaining({ params: { action: "kernel_start" } }));
    expect(screen.getByRole("button", { name: "Stop kernel" })).toBeInTheDocument();
  });

  it("shows the reason when no interpreter is available", async () => {
    runFunctionMock.mockResolvedValueOnce({
      data: { request: "error", reason: "No Python interpreter was found on PATH, so notebook cells cannot run." },
    });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Start kernel" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No Python interpreter");
    expect(screen.getByText("KERNEL NOT STARTED")).toBeInTheDocument();
  });

  it("a cell whose request fails is an error on that cell and the pane is not left BUSY", async () => {
    runFunctionMock
      .mockResolvedValueOnce({ data: { request: "ok", session_id: "s1", kernel: { kernel_state: "idle" } } })
      .mockRejectedValueOnce(new Error("sidecar went away"))
      .mockResolvedValueOnce({ data: { request: "ok", session_id: "s1", kernel: { kernel_state: "idle" } } });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Start kernel" }));
    await screen.findByText("KERNEL IDLE");
    fireEvent.click(screen.getByRole("button", { name: "Run cell 2" }));
    expect(await screen.findByText(/RequestFailed: sidecar went away/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText("KERNEL IDLE")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run cell 2" })).toBeEnabled();
  });

  it("runs a cell through submit and poll and shows its output", async () => {
    runFunctionMock
      .mockResolvedValueOnce({ data: { request: "ok", session_id: "s1", kernel: { kernel_state: "idle" } } })
      .mockResolvedValueOnce({ data: { request: "ok", session_id: "s1", run: { run_id: "r1", status: "running" } } })
      .mockResolvedValueOnce({
        data: {
          request: "ok",
          session_id: "s1",
          run: { run_id: "r1", status: "ok", outputs: [{ type: "text", text: "6" }], execution_count: 1, duration_ms: 4, python: "3.13.15" },
          kernel: { kernel_state: "idle" },
        },
      });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Start kernel" }));
    await screen.findByText("KERNEL IDLE");
    fireEvent.click(screen.getByRole("button", { name: "Run cell 2" }));
    expect(await screen.findByText("6", {}, { timeout: 3000 })).toBeInTheDocument();
    const submit = runFunctionMock.mock.calls[1][1] as { params: Record<string, unknown> };
    expect(submit.params.action).toBe("kernel_run");
    expect(submit.params.session_id).toBe("s1");
    expect(submit.params.timeout_s).toBe(60);
  });

  it("runs the code cell on Ctrl+Enter and reports a failed cell as an error", async () => {
    runFunctionMock
      .mockResolvedValueOnce({ data: { request: "ok", session_id: "s1", kernel: { kernel_state: "idle" } } })
      .mockResolvedValueOnce({ data: { request: "ok", session_id: "s1", run: { run_id: "r1", status: "running" } } })
      .mockResolvedValueOnce({
        data: {
          request: "ok",
          session_id: "s1",
          run: {
            run_id: "r1",
            status: "timeout",
            outputs: [{ type: "error", ename: "TimeoutError", evalue: "limit" }],
            reset_note: "The cell hit its time limit; the kernel was stopped and its variables are lost.",
          },
          kernel: { kernel_state: "dead" },
        },
      });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Start kernel" }));
    await screen.findByText("KERNEL IDLE");
    const editor = screen.getByLabelText("Code source 2");
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(await screen.findByText(/TimeoutError: limit/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText(/variables are lost/)).toBeInTheDocument();
    expect(screen.getByText("KERNEL STOPPED · restarts on next run")).toBeInTheDocument();
  });

  it("renders markdown cells as text and escapes anything that looks like HTML", () => {
    render(<BQUANTPane code="BQUANT" />);
    expect(screen.getByRole("heading", { level: 1, name: "Notebook" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+ Text" }));
    const editor = screen.getByLabelText("Text source 3");
    fireEvent.change(editor, { target: { value: "<img src=x onerror=alert(1)> **safe**" } });
    fireEvent.blur(editor);
    const rendered = screen.getByRole("button", { name: /Text cell 3/ });
    expect(rendered.querySelector("img")).toBeNull();
    expect(rendered.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("asks before deleting a cell and removes it on confirm", () => {
    render(<BQUANTPane code="BQUANT" />);
    const before = screen.getAllByRole("region", { name: /cell \d+/i }).length;
    fireEvent.click(screen.getByRole("button", { name: "Delete cell 1" }));
    expect(screen.getByText("Delete this cell?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete cell" }));
    expect(screen.getAllByRole("region", { name: /cell \d+/i })).toHaveLength(before - 1);
  });

  it("moves and duplicates cells", () => {
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Duplicate cell 2" }));
    expect(screen.getAllByRole("region", { name: /cell \d+/i })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Move cell 2 up" }));
    expect(screen.getByRole("region", { name: "Code cell 1" })).toBeInTheDocument();
  });

  it("lists examples in the Library tab and opens one as a copy after confirmation", async () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          request: "ok",
          examples: [
            { name: "01_quickstart.ipynb", title: "Quickstart", tier: "Beginner", topic: "platform", cells: 4, readable: true },
            { name: "02_backtest.ipynb", title: "Backtest a symbol", tier: "Intermediate", topic: "strategy", cells: 3, readable: true },
          ],
        },
      },
    });
    runFunctionMock.mockResolvedValueOnce({
      data: {
        request: "ok",
        name: "01_quickstart.ipynb",
        notebook: {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {},
          cells: [{ cell_type: "markdown", id: "ex1", metadata: {}, source: "# Example copy\n" }],
        },
      },
    });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("tab", { name: /Library/i }));
    expect(screen.getByText("Backtest a symbol")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Intermediate 1" }));
    expect(screen.queryByText("Quickstart")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Beginner 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Quickstart as a copy" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace" }));
    expect(await screen.findByRole("heading", { name: "Example copy" })).toBeInTheDocument();
    expect(runFunctionMock).toHaveBeenCalledWith("BQUANT", expect.objectContaining({ params: { action: "example", name: "01_quickstart.ipynb" } }));
  });
});

/* ── Python environment choice ───────────────────────────────────────── */

const TWO_ENVIRONMENTS = {
  request: "ok",
  status: "ok",
  as_of: "2026-11-30T09:00:00+00:00",
  note: null,
  interpreters: [
    { path: "C:/py313/python.exe", origin: "py launcher", usable: true, version: "3.13.1", numpy: "2.4.4", pandas: "2.3.0", reason: null },
    { path: "C:/py311/python.exe", origin: "PATH (python)", usable: true, version: "3.11.9", numpy: "1.26.4", pandas: null, reason: null },
    { path: "C:/broken/python.exe", origin: "PATH (python3)", usable: false, version: null, numpy: null, pandas: null, reason: "exited with code 9009" },
  ],
};

describe("BQUANT notebook — Python environment choice", () => {
  beforeEach(() => {
    runFunctionMock.mockReset();
    window.localStorage.clear();
    setMockFn({ state: "idle", data: undefined });
  });

  it("does not probe interpreters on mount; the list is detected when the picker opens", () => {
    render(<BQUANTPane code="BQUANT" />);
    expect(runFunctionMock).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "Python environment" })).toHaveValue("");
  });

  it("lists only usable environments with their numpy and pandas versions, missing ones as not installed", async () => {
    runFunctionMock.mockResolvedValueOnce({ data: TWO_ENVIRONMENTS });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Python environment" }));
    expect(await screen.findByRole("option", { name: /Python 3\.13\.1 · numpy 2\.4\.4 · pandas 2\.3\.0/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Python 3\.11\.9 · numpy 1\.26\.4 · pandas not installed/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /C:\/broken/ })).toBeNull();
    expect(screen.queryByText(/exited with code 9009/)).toBeNull();
    expect(screen.getByText(/Detected 2026-11-30T09:00:00\+00:00/)).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Python environment" }));
    expect(runFunctionMock).toHaveBeenCalledTimes(1);
    expect(runFunctionMock).toHaveBeenCalledWith("BQUANT", expect.objectContaining({ params: { action: "interpreters" } }));
  });

  it("says plainly when only one interpreter is found, instead of offering a choice", async () => {
    runFunctionMock.mockResolvedValueOnce({
      data: {
        request: "ok",
        status: "ok",
        as_of: "2026-11-30T09:00:00+00:00",
        note: "Only one Python interpreter was found on this machine, so there is no other environment to choose.",
        interpreters: [TWO_ENVIRONMENTS.interpreters[0]],
      },
    });
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Python environment" }));
    expect(await screen.findByText(/Only one Python interpreter was found/)).toHaveAttribute("role", "note");
    expect((screen.getByRole("combobox", { name: "Python environment" }) as HTMLSelectElement).options).toHaveLength(2);
  });

  it("starts the kernel under the chosen environment and sends only that path", async () => {
    runFunctionMock
      .mockResolvedValueOnce({ data: TWO_ENVIRONMENTS })
      .mockResolvedValueOnce({ data: { request: "ok", session_id: "s9", kernel: { kernel_state: "idle", python: "3.11.9" } } });
    render(<BQUANTPane code="BQUANT" />);
    const picker = screen.getByRole("combobox", { name: "Python environment" });
    fireEvent.mouseDown(picker);
    await screen.findByRole("option", { name: /Python 3\.11\.9/ });
    fireEvent.change(picker, { target: { value: "C:/py311/python.exe" } });
    fireEvent.click(screen.getByRole("button", { name: "Start kernel" }));
    expect(await screen.findByText("KERNEL IDLE")).toBeInTheDocument();
    const start = runFunctionMock.mock.calls[1][1] as { params: Record<string, unknown> };
    expect(start.params).toEqual({ action: "kernel_start", interpreter: "C:/py311/python.exe" });
    expect(screen.getByRole("combobox", { name: "Python environment" })).toBeDisabled();
  });

  it("shows the backend reason when a chosen environment is refused", async () => {
    runFunctionMock
      .mockResolvedValueOnce({ data: TWO_ENVIRONMENTS })
      .mockResolvedValueOnce({ data: { request: "error", reason: "That interpreter is not in the detected list. Choose one of the environments the picker lists." } });
    render(<BQUANTPane code="BQUANT" />);
    const picker = screen.getByRole("combobox", { name: "Python environment" });
    fireEvent.mouseDown(picker);
    await screen.findByRole("option", { name: /Python 3\.13\.1/ });
    fireEvent.change(picker, { target: { value: "C:/py313/python.exe" } });
    fireEvent.click(screen.getByRole("button", { name: "Start kernel" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("not in the detected list");
    expect(screen.getByText("KERNEL NOT STARTED")).toBeInTheDocument();
  });
});

describe("BQUANT notebook — titles, drag reorder and FILES", () => {
  beforeEach(() => {
    runFunctionMock.mockReset();
    window.localStorage.clear();
    setMockFn({ state: "idle", data: undefined });
  });

  it("renames a cell inline and keeps the title on screen", () => {
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Rename cell 2" }));
    const input = screen.getByRole("textbox", { name: "Title of cell 2" });
    fireEvent.change(input, { target: { value: "Load prices" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("Load prices")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Title of cell 2" })).toBeNull();
  });

  it("Escape cancels a rename without saving the draft", () => {
    render(<BQUANTPane code="BQUANT" />);
    fireEvent.click(screen.getByRole("button", { name: "Rename cell 2" }));
    const input = screen.getByRole("textbox", { name: "Title of cell 2" });
    fireEvent.change(input, { target: { value: "Discarded" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByText("Discarded")).toBeNull();
  });

  it("drag and drop moves a cell to the drop target's position", () => {
    render(<BQUANTPane code="BQUANT" />);
    const store = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "",
      setData: (key: string, value: string) => store.set(key, value),
      getData: (key: string) => store.get(key) ?? "",
    };
    fireEvent.dragStart(screen.getByRole("button", { name: "Drag to reorder cell 2" }), { dataTransfer });
    fireEvent.drop(screen.getByRole("region", { name: "Text cell 1" }), { dataTransfer });
    expect(screen.getByRole("region", { name: "Code cell 1" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Text cell 2" })).toBeInTheDocument();
  });

  describe("FILES store", () => {
    const files = new Map<string, string>();
    function filesAnswer(params: Record<string, unknown>) {
      const name = String(params.name ?? "");
      if (params.action === "list") {
        const rows = [...files.keys()].map((n) => ({ name: n, size_bytes: files.get(n)!.length, modified: "2026-11-29T09:00:00Z" }));
        return { status: rows.length ? "ok" : "empty", rows };
      }
      if (params.action === "save_as") {
        let saved = name;
        let renamed = false;
        if (files.has(saved)) {
          saved = name.replace(/\.ipynb$/, " (1).ipynb");
          renamed = true;
        }
        files.set(saved, String(params.content));
        return { status: "saved", saved_as: saved, renamed_to_avoid_overwrite: renamed, row: { name: saved } };
      }
      if (params.action === "preview") {
        const text = files.get(name);
        if (text === undefined) return { status: "input_error", reason: `${name} is not in the managed store.` };
        return { status: "ok", text, binary: false, empty: text.length === 0, truncated: false, row: { name } };
      }
      return { status: "input_error", reason: "unknown action" };
    }

    beforeEach(() => {
      files.clear();
      runFunctionMock.mockImplementation(async (code: string, opts: { params: Record<string, unknown> }) => {
        if (code === "FILES") return { data: filesAnswer(opts.params) };
        return { data: {} };
      });
    });

    afterEach(() => {
      runFunctionMock.mockReset();
    });

    it("saves the notebook to FILES and opens it back with the same cells", async () => {
      render(<BQUANTPane code="BQUANT" />);
      fireEvent.click(screen.getByRole("button", { name: "Save to FILES" }));
      await vi.waitFor(() => expect(files.has("bquant-notebook.ipynb")).toBe(true));
      const saved = JSON.parse(files.get("bquant-notebook.ipynb") ?? "{}") as { nbformat: number; cells: unknown[] };
      expect(saved.nbformat).toBe(4);
      expect(saved.cells).toHaveLength(2);
      expect(runFunctionMock).toHaveBeenCalledWith(
        "FILES",
        expect.objectContaining({ params: expect.objectContaining({ action: "save_as", encoding: "text" }) }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Duplicate cell 2" }));
      fireEvent.click(screen.getByRole("button", { name: "Open from FILES" }));
      fireEvent.click(await screen.findByRole("button", { name: "Open bquant-notebook.ipynb from FILES" }));
      fireEvent.click(await screen.findByRole("button", { name: "Replace" }));
      await vi.waitFor(() => expect(screen.getAllByRole("region", { name: /cell \d+/i })).toHaveLength(2));
      expect(runFunctionMock).toHaveBeenCalledWith(
        "FILES",
        expect.objectContaining({ params: { action: "preview", name: "bquant-notebook.ipynb", full: true } }),
      );
    });

    it("reports an unreadable notebook in FILES with a readable reason", async () => {
      files.set("broken.ipynb", "{oops");
      render(<BQUANTPane code="BQUANT" />);
      fireEvent.click(screen.getByRole("button", { name: "Open from FILES" }));
      fireEvent.click(await screen.findByRole("button", { name: "Open broken.ipynb from FILES" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/not valid JSON/i);
      expect(screen.getAllByRole("region", { name: /cell \d+/i })).toHaveLength(2);
    });

    it("says when FILES has no notebooks yet", async () => {
      render(<BQUANTPane code="BQUANT" />);
      fireEvent.click(screen.getByRole("button", { name: "Open from FILES" }));
      expect(await screen.findByText(/no \.ipynb files in files yet/i)).toBeInTheDocument();
    });

    it("explains a picked file that is not JSON instead of showing the raw parser message", async () => {
      const { container } = render(<BQUANTPane code="BQUANT" />);
      const input = container.querySelector('input[type="file"]') as HTMLInputElement;
      expect(input).not.toBeNull();
      fireEvent.change(input, { target: { files: [new File(["{oops"], "broken.ipynb")] } });
      expect(await screen.findByRole("alert")).toHaveTextContent(/not valid JSON/i);
      expect(screen.getAllByRole("region", { name: /cell \d+/i })).toHaveLength(2);
    });
  });
});
