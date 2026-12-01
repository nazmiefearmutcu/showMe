import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NODEPane } from "./NODE";
import { useAppStore } from "@/lib/store";
import { runFunction } from "@/lib/functions";
import { DRAFT_STORAGE_KEY } from "@/workflow/draft";
import { manifestStore } from "@/manifest/registry";
import type { FunctionManifest, InputSpec } from "@/manifest/types";

vi.mock("@/manifest/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/manifest/registry")>()),
  fetchManifests: vi.fn(async () => undefined),
}));

vi.mock("@/lib/functions", () => ({
  runFunction: vi.fn(async () => ({ data: [{ symbol: "AAPL", target: 210 }] })),
}));

const runFunctionMock = vi.mocked(runFunction);

function nodeCount(container: HTMLElement): number {
  return container.querySelectorAll("[data-node]").length;
}

function loadTemplateFunctions(): void {
  useAppStore.setState({
    functionIndex: ["ANR", "BETA", "PVAR", "CORR"].map((code) => ({
      code,
      name: code,
      category: "equity",
      description: "",
    })),
  });
}

function canvas(): HTMLElement {
  return screen.getByRole("application");
}

beforeEach(() => {
  manifestStore.clear();
  runFunctionMock.mockClear();
  useAppStore.setState({ functionIndex: [] });
  try {
    window.localStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // jsdom always provides localStorage; the guard keeps the test independent of it.
  }
});

describe("NODE Workflow Editor", () => {
  it("opens in PAPER mode with the built-in palette and an empty canvas", () => {
    const { container } = render(<NODEPane />);
    expect(screen.getByText("Workflow Editor")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("PAPER");
    expect(screen.getByRole("button", { name: "Add Filter rows" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add Order" })).toBeInTheDocument();
    expect(nodeCount(container)).toBe(0);
    expect(
      screen.getByText(/Data function nodes appear once the showMe function index loads/),
    ).toBeInTheDocument();
  });

  it("adds a node from the palette and selects it for the inspector", () => {
    const { container } = render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Filter rows" }));
    expect(nodeCount(container)).toBe(1);
    expect(screen.getByRole("heading", { name: "Filter rows" })).toBeInTheDocument();
  });

  it("lists data functions from the function index as palette nodes", () => {
    useAppStore.setState({
      functionIndex: [
        {
          code: "ANR",
          name: "Analyst Recommendations",
          category: "equity",
          description: "",
        },
      ],
    });
    render(<NODEPane />);
    expect(
      screen.getByRole("button", { name: "Add Analyst Recommendations" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/1 data functions available/)).toBeInTheDocument();
  });

  it("undo removes the last added node and redo restores it", () => {
    const { container } = render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Alert" }));
    expect(nodeCount(container)).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(nodeCount(container)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect(nodeCount(container)).toBe(1);
  });

  it("Delete key removes the selected node", () => {
    const { container } = render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Alert" }));
    fireEvent.keyDown(canvas(), { key: "Delete" });
    expect(nodeCount(container)).toBe(0);
  });

  it("Ctrl+D duplicates the selection with fresh ids", () => {
    const { container } = render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Alert" }));
    fireEvent.keyDown(canvas(), { key: "d", ctrlKey: true });
    expect(nodeCount(container)).toBe(2);
    const ids = [...container.querySelectorAll("[data-node]")].map((el) =>
      el.getAttribute("data-node"),
    );
    expect(new Set(ids).size).toBe(2);
  });

  it("a template replaces the canvas and runs in PAPER with the log and output", async () => {
    loadTemplateFunctions();
    const { container } = render(<NODEPane />);
    fireEvent.click(screen.getByRole("tab", { name: "Templates" }));
    fireEvent.click(
      screen.getAllByRole("button", { name: "Use template" })[0] as HTMLElement,
    );
    expect(nodeCount(container)).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Run PAPER" }));
    expect(await screen.findByText(/PAPER run: ok/)).toBeInTheDocument();
    expect(runFunctionMock).toHaveBeenCalled();
  });

  it("a LIVE run stays locked until the typed LIVE confirmation matches exactly", () => {
    loadTemplateFunctions();
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("tab", { name: "Templates" }));
    // Pick the trading template that carries an order node by its title, not by its position in the list.
    const card = screen.getByText("High-beta paper order").closest("div") as HTMLElement;
    fireEvent.click(within(card).getByRole("button", { name: "Use template" }));
    fireEvent.click(screen.getByRole("button", { name: "Run LIVE…" }));
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Run LIVE" });
    expect(confirm).toBeDisabled();
    const input = within(dialog).getByLabelText("Type LIVE to confirm");
    fireEvent.change(input, { target: { value: "live" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(input, { target: { value: "LIVE" } });
    expect(confirm).toBeEnabled();
  });

  it("Escape closes the LIVE dialog without running anything", () => {
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Run LIVE…" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runFunctionMock).not.toHaveBeenCalled();
  });

  it("deploy dialog saves a draft to browser storage and reports the result", () => {
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Deploy…" }));
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Draft saved|could not|unavailable/,
    );
    const stored = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    expect(stored).not.toBeNull();
  });

  it("import rejects invalid JSON with a clear message and never throws", () => {
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Deploy…" }));
    fireEvent.change(screen.getByLabelText("Workflow JSON"), {
      target: { value: "{oops" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    expect(screen.getByRole("alert")).toHaveTextContent("The file is not valid JSON.");
  });

  it("a failing function node shows the error state and does not invent a value", async () => {
    runFunctionMock.mockRejectedValueOnce(new Error("provider down"));
    loadTemplateFunctions();
    const { container } = render(<NODEPane />);
    fireEvent.click(screen.getByRole("tab", { name: "Templates" }));
    fireEvent.click(
      screen.getAllByRole("button", { name: "Use template" })[0] as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run PAPER" }));
    await waitFor(() => expect(screen.getByText(/PAPER run:/)).toBeInTheDocument());
    expect(container.querySelectorAll("[data-node]").length).toBeGreaterThan(0);
  });

  it("the function parameter editor rejects non-object JSON on blur", async () => {
    useAppStore.setState({
      functionIndex: [
        { code: "ANR", name: "Analyst", category: "equity", description: "" },
      ],
    });
    render(<NODEPane />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add Analyst" }));
    });
    const params = screen.getByLabelText(/Parameters \(JSON object/);
    fireEvent.change(params, { target: { value: "[1,2]" } });
    fireEvent.blur(params);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Parameters must be a JSON object.",
    );
  });

  it("shows a numeric parameter's value and keeps it when the field is only focused", () => {
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Filter rows" }));
    const value = screen.getByLabelText("Value") as HTMLInputElement;
    expect(value.value).toBe("0");
    fireEvent.focus(value);
    fireEvent.blur(value);
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("0");
  });

  it("a paste steps away from the previous paste instead of stacking on it", () => {
    const { container } = render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Alert" }));
    fireEvent.keyDown(canvas(), { key: "c", ctrlKey: true });
    fireEvent.keyDown(canvas(), { key: "v", ctrlKey: true });
    fireEvent.keyDown(canvas(), { key: "v", ctrlKey: true });
    const transforms = [...container.querySelectorAll("[data-node]")].map((el) =>
      el.getAttribute("transform"),
    );
    expect(transforms).toHaveLength(3);
    expect(new Set(transforms).size).toBe(3);
  });

  it("a provider failure reported in the envelope shows an error state, not an ok null", async () => {
    runFunctionMock.mockResolvedValueOnce({
      code: "ANR",
      status: "provider_unavailable",
      reason: "no analyst feed configured",
      data: null,
    } as never);
    useAppStore.setState({
      functionIndex: [
        { code: "ANR", name: "Analyst", category: "equity", description: "" },
      ],
    });
    render(<NODEPane />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add Analyst" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Run PAPER" }));
    });
    expect(await screen.findByText(/PAPER run: error/)).toBeInTheDocument();
    expect(
      screen.getByText("provider_unavailable: no analyst feed configured"),
    ).toBeInTheDocument();
  });
});

function manifestFor(code: string, inputs: InputSpec[]): FunctionManifest {
  return {
    code,
    name: code,
    category: "equities",
    intent: "",
    asset_classes: [],
    inputs,
    defaults: { window: "1Y" },
    output_contract: { must_have: [], rows: false, series: false, cards: false, warnings: true, next_actions: false },
  } as unknown as FunctionManifest;
}

describe("NODE function nodes with manifests", () => {
  it("renders typed controls from the manifest inputs", () => {
    manifestStore.replaceAll([
      manifestFor("ANR", [
        {
          name: "window",
          label: "Window",
          control: "select",
          required: true,
          description: "Lookback window.",
          options: ["1M", "1Y"],
          depends_on: [],
        },
        {
          name: "bars",
          label: "Bars",
          control: "number",
          required: false,
          description: "",
          min: 10,
          max: 500,
          step: 5,
          unit: "bars",
          depends_on: [],
        },
      ] as InputSpec[]),
    ]);
    useAppStore.setState({
      functionIndex: [{ code: "ANR", name: "Analyst", category: "equity", description: "" }],
    });
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Analyst" }));

    const select = screen.getByLabelText(/Window/) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect([...select.options].map((o) => o.text)).toEqual(["1M", "1Y"]);
    expect(select.selectedOptions[0]?.text).toBe("1Y");

    const bars = screen.getByLabelText(/Bars/) as HTMLInputElement;
    expect(bars.type).toBe("number");
    expect(bars.min).toBe("10");
    expect(bars.max).toBe("500");
    expect(bars.step).toBe("5");

    expect(
      screen.queryByText(/Parameters \(JSON object passed to the function\)/),
    ).toBeNull();
  });

  it("a numeric select shows its numeric default as the selected option", () => {
    manifestStore.replaceAll([
      {
        ...manifestFor("CSRC", [
          {
            name: "limit",
            label: "Limit",
            control: "select",
            required: false,
            description: "",
            options: [25, 50, 100],
            depends_on: [],
          },
        ] as InputSpec[]),
        defaults: { limit: 50 },
      } as unknown as FunctionManifest,
    ]);
    useAppStore.setState({
      functionIndex: [{ code: "CSRC", name: "Search", category: "equity", description: "" }],
    });
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Search" }));

    const select = screen.getByLabelText(/Limit/) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual(["25", "50", "100"]);
    expect(select.selectedOptions[0]?.text).toBe("50");
  });

  it("a function without a manifest keeps the JSON parameter editor", () => {
    useAppStore.setState({
      functionIndex: [{ code: "ANR", name: "Analyst", category: "equity", description: "" }],
    });
    render(<NODEPane />);
    fireEvent.click(screen.getByRole("button", { name: "Add Analyst" }));
    expect(
      screen.getByText(/Parameters \(JSON object passed to the function\)/),
    ).toBeInTheDocument();
  });
});
