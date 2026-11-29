import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DOCSPane } from "./DOCS";
import { useFunction } from "@/lib/useFunction";
import { navigateToFunction } from "@/lib/palette-actions";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/palette-actions", () => ({ navigateToFunction: vi.fn() }));

const CATALOG = {
  status: "ok",
  rows: [
    {
      code: "NOTE",
      name: "Notes",
      category: "misc",
      intent: "Keep research notes",
      input_count: 13,
      primary_provider: "internal",
      has_handler: true,
    },
    {
      code: "FILES",
      name: "File Manager",
      category: "misc",
      intent: "Manage stored files",
      input_count: 12,
      primary_provider: "internal",
      has_handler: true,
    },
  ],
  count: 2,
  total_functions: 2,
  categories: [{ name: "misc", count: 2 }],
  as_of: "2026-11-02T10:00:00+00:00",
  source: "function manifest registry (seeds) and handler registry",
};

const NOTE_PAGE = {
  status: "ok",
  function: {
    code: "NOTE",
    name: "Notes",
    category: "misc",
    intent: "Keep research notes on this device",
    methodology: "Notes are stored in notes.json.",
    inputs: [
      {
        name: "action",
        label: "Action",
        required: true,
        description: "list, get, save, delete, flag or export.",
      },
    ],
    fields: [
      {
        name: "rows[].symbols",
        description: "Explicit tickers plus body mentions.",
        unit: null,
      },
    ],
    primary_provider: "internal",
    fallback_providers: [],
    semantic_tests: ["note_save_then_list_round_trip"],
    has_handler: true,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useFunction).mockImplementation(((args: {
    params?: { action?: string; code?: string };
  }) => {
    const action = args.params?.action;
    const data =
      action === "function"
        ? args.params?.code === "NOTE"
          ? NOTE_PAGE
          : null
        : action === "catalog"
          ? CATALOG
          : null;
    return {
      state: data ? "ok" : "idle",
      data: data
        ? ({
            code: "DOCS",
            data,
            metadata: {},
            fetched_at: "",
            sources: [],
            warnings: [],
            elapsed_ms: null,
          } as never)
        : undefined,
      refetch: vi.fn(),
    };
  }) as never);
});

describe("DOCS pane", () => {
  it("opens on the getting-started guide with its source line", () => {
    render(<DOCSPane code="DOCS" />);
    expect(screen.getByText(/showMe is a desktop financial terminal/)).toBeInTheDocument();
    expect(screen.getAllByText(/bundled help text/).length).toBeGreaterThan(0);
  });

  it("filters the topic list with the search box", () => {
    render(<DOCSPane code="DOCS" />);
    const nav = screen.getByRole("navigation", { name: "Help sections" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search help" }), {
      target: { value: "shortcut" },
    });
    expect(
      within(nav).getByRole("button", { name: "Keyboard shortcuts" }),
    ).toBeInTheDocument();
    expect(within(nav).queryByRole("button", { name: "Getting started" })).toBeNull();
  });

  it("lists generated functions and shows the selected function page", async () => {
    render(<DOCSPane code="DOCS" />);
    fireEvent.click(screen.getByRole("button", { name: /Function reference/ }));
    const table = await screen.findByRole("table", { name: "Function reference" });
    expect(within(table).getByText("File Manager")).toBeInTheDocument();
    fireEvent.click(within(table).getByText("Notes"));
    const page = await screen.findByRole("article", { name: "NOTE reference" });
    expect(
      within(page).getByText("Keep research notes on this device"),
    ).toBeInTheDocument();
    expect(within(page).getByText("handler registered")).toBeInTheDocument();
    expect(
      within(page).getByText(/Semantic tests: note_save_then_list_round_trip/),
    ).toBeInTheDocument();
  });

  it("opens a documented function in its pane", async () => {
    render(<DOCSPane code="DOCS" />);
    fireEvent.click(screen.getByRole("button", { name: /Function reference/ }));
    fireEvent.click(
      within(await screen.findByRole("table", { name: "Function reference" })).getByText(
        "Notes",
      ),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open NOTE" }));
    expect(navigateToFunction).toHaveBeenCalledWith("NOTE");
  });

  it("states the reference source and function count in the footer", async () => {
    render(<DOCSPane code="DOCS" />);
    fireEvent.click(screen.getByRole("button", { name: /Function reference/ }));
    await waitFor(() =>
      expect(screen.getByText(/Source: function manifest registry/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/2 functions/)).toBeInTheDocument();
  });
});
