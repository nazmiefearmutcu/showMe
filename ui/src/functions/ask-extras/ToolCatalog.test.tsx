import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FunctionEntry } from "@/lib/sidecar";

const detailMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ask", () => ({
  fetchToolDetail: detailMock,
}));

vi.mock("@/lib/ask-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask-markdown")>();
  return { ...actual, copyText: vi.fn(async () => true) };
});

import { copyText } from "@/lib/ask-markdown";
import { useAppStore } from "@/lib/store";
import {
  MAX_AGENT_FUNCTIONS,
  ToolCatalog,
  appendAgentFunction,
  describeCatalogSource,
  describeUsage,
  formatAsOf,
  groupByCategory,
  matchesCatalogFilter,
  rowProvenance,
} from "./ToolCatalog";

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
      example: { symbol: "<ticker>" },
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

const DETAIL_READ_ONLY = {
  code: "DES",
  registered: true,
  read_only: true,
  has_manifest: true,
  name: "Description",
  intent: "Company profile",
  parameters: [
    {
      name: "symbol",
      label: "Symbol",
      control: "text",
      required: true,
      description: "Ticker to look up",
      unit: null,
      options: [],
    },
  ],
  provider: { primary: "sec_edgar", fallbacks: ["yahoo"], acceptable_modes: ["live", "cached"] },
  usage: {
    calls: 3,
    last_used_at: "2026-11-28T09:00:00+00:00",
    source: "saved ASK conversations only",
    as_of: "2026-11-29T10:00:00+00:00",
  },
};

beforeEach(() => {
  detailMock.mockReset();
  detailMock.mockResolvedValue(DETAIL_READ_ONLY);
});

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

  it("adds a code to an agent's allowed list upper-cased and without duplicates", () => {
    expect(appendAgentFunction("DES", "fa")).toEqual({ value: "DES, FA", added: true, error: null });
    expect(appendAgentFunction("DES, FA", "des")).toEqual({
      value: "DES, FA",
      added: false,
      error: null,
    });
    expect(appendAgentFunction("", "DES")).toEqual({ value: "DES", added: true, error: null });
  });

  it("refuses a thirteenth function and says why", () => {
    const full = Array.from({ length: MAX_AGENT_FUNCTIONS }, (_, i) => `F${i}`).join(", ");
    const result = appendAgentFunction(full, "DES");
    expect(result.added).toBe(false);
    expect(result.value).toBe(full);
    expect(result.error).toMatch(/at most 12 functions/);
  });

  it("names the saved-conversation count, and never shows zero for an unloaded count", () => {
    expect(describeUsage(null, false)).toBe("Usage not loaded yet.");
    expect(describeUsage(null, true)).toBe("Not called in saved conversations.");
    expect(describeUsage({ code: "DES", calls: 1, last_used_at: null }, true)).toBe(
      "Called 1 time in saved conversations.",
    );
    expect(describeUsage({ code: "DES", calls: 3, last_used_at: null }, true)).toBe(
      "Called 3 times in saved conversations.",
    );
  });
});

describe("ToolCatalog", () => {
  it("filters the list and reports how many tools are shown", () => {
    render(<ToolCatalog entries={ENTRIES} />);
    expect(screen.getByText("3 of 3 tools · source: function index · as of not recorded")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter tools"), { target: { value: "fund" } });
    expect(screen.getByText("1 of 3 tools · source: function index · as of not recorded")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /DES/ })).toBeNull();
  });

  it("shows the usage example, the manifest parameters and the saved usage for the selected tool", async () => {
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /DES/ }));
    expect(screen.getByText("Profile a company")).toBeInTheDocument();
    expect(screen.getByText("Fetch profile")).toBeInTheDocument();
    expect(screen.getByText(/"symbol": "<ticker>"/)).toBeInTheDocument();
    expect(await screen.findByText("Parameters (manifest)")).toBeInTheDocument();
    expect(screen.getByText(/Ticker to look up/)).toBeInTheDocument();
    expect(screen.getByText(/Data source: sec_edgar, then yahoo/)).toBeInTheDocument();
    expect(screen.getByText(/From saved conversations only/)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("ask-tool-usage")).toHaveTextContent(
        /Called 3 times in saved conversations, last used/,
      ),
    );
    expect(detailMock).toHaveBeenCalledWith("DES");
  });

  it("says the usage is unavailable instead of showing zero when the detail call fails", async () => {
    detailMock.mockRejectedValueOnce(new Error("sidecar down"));
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /DES/ }));
    expect(await screen.findByText(/Usage unavailable: sidecar down/)).toBeInTheDocument();
    expect(screen.queryByText(/Called 0 times/)).toBeNull();
  });

  it("says usage is unavailable, not zero, when the store could not be read", async () => {
    detailMock.mockResolvedValueOnce({ ...DETAIL_READ_ONLY, usage: null });
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /DES/ }));
    expect(await screen.findByText(/saved conversations could not be read/)).toBeInTheDocument();
    expect(screen.queryByText(/Not called in saved conversations/)).toBeNull();
  });

  it("states the usage source and as-of time from the backend, and the manifest source and time", async () => {
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /DES/ }));
    await waitFor(() =>
      expect(screen.getByText(/source: saved ASK conversations only · as of 2026-11-29 10:00 UTC/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/Source: engine manifest · as of \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/)).toBeInTheDocument();
  });

  it("shows last-used times in UTC, matching the catalogue's other stamps", () => {
    expect(describeUsage({ code: "DES", calls: 3, last_used_at: "2026-11-28T09:00:00+00:00" }, true)).toBe(
      "Called 3 times in saved conversations, last used 2026-11-28 09:00 UTC.",
    );
  });

  it("says a tool no saved answer called is not called in saved conversations", async () => {
    detailMock.mockResolvedValueOnce({
      ...DETAIL_READ_ONLY,
      code: "FA",
      usage: { calls: 0, last_used_at: null, source: "saved ASK conversations only", as_of: "2026-11-29T10:00:00+00:00" },
    });
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: /FA/ }));
    await waitFor(() =>
      expect(screen.getByTestId("ask-tool-usage")).toHaveTextContent(
        "Not called in saved conversations.",
      ),
    );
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

  it("adds a read-only function to the agent through the handler", async () => {
    const onAdd = vi.fn();
    render(<ToolCatalog entries={ENTRIES} onAddToAgent={onAdd} />);
    fireEvent.click(screen.getByRole("button", { name: /DES/ }));
    const addButton = screen.getByRole("button", { name: "Add to agent" });
    await waitFor(() => expect(addButton).toBeEnabled());
    fireEvent.click(addButton);
    expect(onAdd).toHaveBeenCalledWith("DES");
  });

  it("keeps Add to agent disabled for a function agents may not use, and says why", async () => {
    detailMock.mockResolvedValueOnce({ ...DETAIL_READ_ONLY, code: "ALRT", read_only: false });
    const onAdd = vi.fn();
    render(<ToolCatalog entries={[...ENTRIES, { code: "ALRT", name: "Alerts", category: "misc", description: "" }]} onAddToAgent={onAdd} />);
    fireEvent.click(screen.getByRole("button", { name: /ALRT/ }));
    expect(await screen.findByText(/Agents can only use read-only functions/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to agent" })).toBeDisabled();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("says when the index has not loaded instead of showing an empty list", () => {
    render(<ToolCatalog entries={[]} />);
    expect(screen.getByText(/function index is not loaded yet/)).toBeInTheDocument();
  });
});

describe("ToolCatalog row provenance", () => {
  it("gives every row its own source label that names the function index and opens on click", () => {
    render(<ToolCatalog entries={ENTRIES} />);
    const rows = screen.getAllByTestId("tool-catalog-row");
    expect(rows).toHaveLength(ENTRIES.length);
    const labels = screen.getAllByRole("button", { name: /^Sources for / });
    expect(labels).toHaveLength(ENTRIES.length);
    fireEvent.click(screen.getByRole("button", { name: "Sources for Fundamentals: 1" }));
    expect(screen.getByRole("region", { name: "Sources for Fundamentals" })).toHaveTextContent(
      "Function index (/api/function-index)",
    );
    expect(screen.getByText("equity · manifest entry FA")).toBeInTheDocument();
  });

  it("keeps the row label and the row selection as separate controls", () => {
    render(<ToolCatalog entries={ENTRIES} />);
    fireEvent.click(screen.getByRole("button", { name: "Sources for Crypto scan: 1" }));
    expect(screen.queryByRole("button", { name: /CRYPTO/ })).not.toBeNull();
    expect(screen.getByRole("region", { name: "Sources for Crypto scan" })).toBeInTheDocument();
  });
});

describe("ToolCatalog as-of time", () => {
  const META = { source: "engine" as const, asOf: "2026-11-30T14:05:09.000Z" };

  it("formats the as-of stamp in UTC and refuses an unparsable one", () => {
    expect(formatAsOf(META.asOf)).toBe("2026-11-30 14:05 UTC");
    expect(formatAsOf("not a date")).toBeNull();
    expect(formatAsOf(null)).toBeNull();
  });

  it("says the as-of time in the header when the index fetch time is known", () => {
    expect(describeCatalogSource(META)).toBe(
      "source: function index · as of 2026-11-30 14:05 UTC",
    );
    expect(describeCatalogSource(null)).toBe("source: function index · as of not recorded");
    expect(describeCatalogSource({ source: "bundled", asOf: null })).toBe(
      "source: bundled fallback index · engine index not loaded · as of not recorded",
    );
  });

  it("carries the fetch time on each row's provenance and names the bundled fallback", () => {
    expect(rowProvenance(ENTRIES[0], META).fetched_at).toBe(META.asOf);
    expect(rowProvenance(ENTRIES[0]).fetched_at).toBeNull();
    const bundled = rowProvenance(ENTRIES[0], { source: "bundled", asOf: null });
    expect(bundled.provider).toBe("Bundled function index (fallback, engine index not loaded)");
    expect(bundled.fetched_at).toBeNull();
  });

  it("shows the as-of time in the header and in a row's source popover", () => {
    render(<ToolCatalog entries={ENTRIES} indexMeta={META} />);
    expect(
      screen.getByText("3 of 3 tools · source: function index · as of 2026-11-30 14:05 UTC"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sources for Fundamentals: 1" }));
    expect(screen.getByRole("region", { name: "Sources for Fundamentals" })).toHaveTextContent(
      "14:05 UTC",
    );
  });

  it("reads the index source from the app store when no test seam is given", () => {
    useAppStore.getState().setFunctionIndex(ENTRIES, META);
    try {
      render(<ToolCatalog />);
      expect(
        screen.getByText("3 of 3 tools · source: function index · as of 2026-11-30 14:05 UTC"),
      ).toBeInTheDocument();
    } finally {
      useAppStore.getState().setFunctionIndex([], undefined);
    }
  });
});
