import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FunctionEntry } from "@/lib/sidecar";

vi.mock("@/lib/ask-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask-markdown")>();
  return { ...actual, copyText: vi.fn(async () => true) };
});

import { copyText } from "@/lib/ask-markdown";
import { ToolCatalog, groupByCategory, matchesCatalogFilter } from "./ToolCatalog";

const ENTRIES: FunctionEntry[] = [
  {
    code: "DES",
    name: "Description",
    category: "equity",
    description: "Company profile",
    usage: {
      purpose: "Profile a company",
      inputs: ["symbol"],
      steps: ["Resolve symbol", "Fetch profile"],
    },
  },
  {
    code: "FA",
    name: "Fundamentals",
    category: "equity",
    description: "Financial statements",
  },
  { code: "CRYPTO", name: "Crypto scan", category: "crypto", description: "Scan coins" },
];

afterEach(() => cleanup());

describe("ToolCatalog helpers", () => {
  it("matches code, name, category and description case-insensitively", () => {
    expect(matchesCatalogFilter(ENTRIES[0], "des")).toBe(true);
    expect(matchesCatalogFilter(ENTRIES[1], "STATEMENTS")).toBe(true);
    expect(matchesCatalogFilter(ENTRIES[2], "equity")).toBe(false);
    expect(matchesCatalogFilter(ENTRIES[2], "  ")).toBe(true);
  });

  it("groups by category and sorts codes inside each group", () => {
    const groups = groupByCategory([ENTRIES[1], ENTRIES[0], ENTRIES[2]]);
    expect(groups.map((g) => g.category)).toEqual(["crypto", "equity"]);
    expect(groups[1].items.map((i) => i.code)).toEqual(["DES", "FA"]);
  });
});

describe("ToolCatalog", () => {
  it("filters the list and reports how many tools are shown", () => {
    render(<ToolCatalog entries={ENTRIES} />);
    expect(screen.getByText("3 of 3 tools · source: function index")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter tools"), { target: { value: "fund" } });
    expect(screen.getByText("1 of 3 tools · source: function index")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /DES/ })).toBeNull();
  });

  it("shows detail for the selected tool and says call counts are not exposed", () => {
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /DES/ }));
    expect(screen.getByText("Profile a company")).toBeInTheDocument();
    expect(screen.getByText("symbol")).toBeInTheDocument();
    expect(screen.getByText("Fetch profile")).toBeInTheDocument();
    expect(screen.getByText(/Call counts: not exposed/)).toBeInTheDocument();
  });

  it("copies the function code and confirms it", async () => {
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /FA/ }));
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(screen.getByText("Copied")).toBeInTheDocument());
    expect(copyText).toHaveBeenCalledWith("FA");
  });

  it("says when the copy was blocked instead of staying silent", async () => {
    vi.mocked(copyText).mockResolvedValueOnce(false);
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /FA/ }));
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() =>
      expect(screen.getByText(/Copy was blocked/)).toBeInTheDocument(),
    );
    expect(screen.queryByText("Copied")).toBeNull();
  });

  it("offers Ask about a tool when a handler is supplied", () => {
    const onUse = vi.fn();
    render(<ToolCatalog entries={ENTRIES} onUseInAsk={onUse} />);
    fireEvent.click(screen.getByRole("button", { name: /CRYPTO/ }));
    fireEvent.click(screen.getByRole("button", { name: "Ask about CRYPTO" }));
    expect(onUse).toHaveBeenCalledWith("CRYPTO");
  });

  it("says when the index has not loaded instead of showing an empty list", () => {
    render(<ToolCatalog entries={[]} />);
    expect(screen.getByText(/function index is not loaded yet/)).toBeInTheDocument();
  });
});
