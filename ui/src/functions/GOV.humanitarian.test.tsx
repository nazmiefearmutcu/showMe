/**
 * GOV pane — Humanitarian view (HDX preset). Pinned here: locations, topic counts and publishers
 * come from HDX counts and are shown as numbers or dashes (never zero for a gap); choosing a location
 * lists its datasets; a topic filters that list; resource previews go through the preview query only
 * for CSV or JSON resources with an http(s) link; failed sections name their own reason.
 *
 * useFunction is mocked per call: the main query, the preview, and the humanitarian query are told
 * apart by their params.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GOVPane } from "./GOV";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data: unknown };
  error?: Error | null;
}

const mocks: { main: MockState; preview: MockState } = {
  main: { state: "idle" },
  preview: { state: "idle" },
};
const calls: Record<string, unknown>[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    params?: Record<string, unknown>;
    enabled?: boolean;
  }) => {
    calls.push(args.params ?? {});
    const which = args.params && "resource_url" in args.params ? "preview" : "main";
    const m = mocks[which];
    return { state: m.state, data: m.data, error: m.error ?? null, refetch: vi.fn() };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const React = await import("react");
  return {
    ...actual,
    TimeSeriesChart: () => React.createElement("div", { "data-testid": "ts-chart" }),
    BarChart: () => React.createElement("div", { "data-testid": "bar-chart" }),
  };
});

const SOURCE_KEY = "showme.gov.source";

const HDX = {
  status: "ok",
  reason: null,
  source: "Humanitarian Data Exchange (HDX) · humanitarian",
  as_of: "2026-11-29T10:00:00",
  fetched_at: "2026-11-29T10:00:01",
  view: "humanitarian",
  country: null,
  theme: null,
  countries: [
    { code: "syr", name: "Syrian Arab Republic", dataset_count: 390 },
    { code: "ssd", name: "South Sudan", dataset_count: null },
  ],
  themes: [
    {
      term: "conflict",
      label: "Conflict and violence",
      dataset_count: 2242,
      gap_reason: null,
    },
    { term: "flood", label: "Floods", dataset_count: null, gap_reason: "HTTP 429" },
  ],
  organizations: [{ name: "wfp", title: "WFP", package_count: 457 }],
  datasets: [],
  dataset_count: null,
  section_notes: {},
};

const SYRIA_DATASETS = {
  ...HDX,
  country: "syr",
  dataset_count: 390,
  datasets: [
    {
      id: "ds-1",
      name: "cerf-allocations-syr",
      title: "Syrian Arab Republic - CERF Allocations",
      organization: "UN CERF",
      modified: "2026-11-29T06:03:11",
      formats: ["CSV", "XLSX"],
      resource_count: 2,
      url: "https://data.humdata.org/dataset/cerf-allocations-syr",
      resources: [
        {
          id: "r1",
          name: "Allocations",
          format: "CSV",
          url: "https://data.humdata.org/r1.csv",
        },
        {
          id: "r2",
          name: "Workbook",
          format: "XLSX",
          url: "https://data.humdata.org/r2.xlsx",
        },
        { id: "r3", name: "Bad link", format: "CSV", url: "javascript:alert(1)" },
      ],
    },
  ],
};

function setMain(state: MockState["state"], data?: unknown, error: Error | null = null) {
  mocks.main = { state, data: data === undefined ? undefined : { data }, error };
}

function lastMain(): Record<string, unknown> | undefined {
  return [...calls].reverse().find((c) => !("resource_url" in c));
}

function openHumanitarian() {
  fireEvent.click(screen.getByRole("button", { name: "Humanitarian" }));
}

beforeEach(() => {
  mocks.main = { state: "idle" };
  mocks.preview = { state: "idle" };
  calls.length = 0;
  window.localStorage.clear();
  window.localStorage.setItem(SOURCE_KEY, "ckan");
});

afterEach(() => {
  cleanup();
});

describe("GOV pane — Humanitarian view", () => {
  it("offers the Humanitarian view and asks HDX for the preset", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    expect(lastMain()).toMatchObject({ source: "ckan", view: "humanitarian", country: "" });
  });

  it("lists locations by dataset count and shows a missing count as a dash", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    expect(screen.getByRole("button", { name: "Syrian Arab Republic" })).toBeTruthy();
    expect(screen.getByText("390")).toBeTruthy();
    const row = screen.getByRole("button", { name: "South Sudan" }).closest("tr");
    expect(row?.textContent).toContain("—");
    expect(row?.textContent).not.toContain("0");
  });

  it("shows topic counts as text matches and names the reason for a failed topic", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    expect(screen.getByRole("button", { name: /Conflict and violence/ })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Conflict and violence/ }).textContent,
    ).toContain("2,242");
    expect(screen.getByRole("button", { name: /Floods/ }).getAttribute("title")).toBe(
      "HTTP 429",
    );
  });

  it("choosing a location asks for its datasets and lists them with the HDX count", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", SYRIA_DATASETS);
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    expect(lastMain()).toMatchObject({ country: "syr" });
    expect(screen.getByText(/390 datasets in HDX/)).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Syrian Arab Republic - CERF Allocations" })
        .getAttribute("href"),
    ).toBe("https://data.humdata.org/dataset/cerf-allocations-syr");
  });

  it("offers preview only for CSV or JSON resources with an http link", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", SYRIA_DATASETS);
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    expect(screen.getByRole("button", { name: "Preview Allocations" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Preview Workbook" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Preview Bad link" })).toBeNull();
  });

  it("a chosen topic is sent with the location query and can be cleared", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", SYRIA_DATASETS);
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    fireEvent.click(screen.getByRole("button", { name: /Conflict and violence/ }));
    expect(lastMain()).toMatchObject({ country: "syr", theme: "conflict" });
    fireEvent.click(screen.getByRole("button", { name: /Conflict and violence/ }));
    expect(lastMain()).toMatchObject({ theme: "" });
  });

  it("explains an unavailable HDX without inventing rows", () => {
    setMain("ok", {
      status: "provider_unavailable",
      reason: "HDX did not answer (unreachable (ConnectError)).",
      source: "Humanitarian Data Exchange (HDX) · humanitarian",
      as_of: null,
    });
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    expect(screen.getByText("Source unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Syrian Arab Republic" })).toBeNull();
  });

  it("shows a failed section note from the backend", () => {
    setMain("ok", {
      ...HDX,
      countries: [],
      section_notes: { countries: "HDX location counts did not answer (HTTP 500)." },
    });
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    expect(screen.getByText("HDX location counts did not answer (HTTP 500).")).toBeTruthy();
  });

  it("shows no manual refresh control in the humanitarian view", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});

describe("GOV pane — Humanitarian pager and resource count", () => {
  it("shows the resource count of each dataset in a Resources column", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", SYRIA_DATASETS);
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    expect(screen.getByRole("columnheader", { name: "Resources" })).toBeTruthy();
    const row = screen.getByRole("link", { name: "Syrian Arab Republic - CERF Allocations" }).closest("tr");
    expect(row?.textContent).toContain("2");
  });

  it("pages the dataset list with Next and Previous, sending start and rows", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", SYRIA_DATASETS);
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    expect(lastMain()).toMatchObject({ country: "syr", start: 0, rows: 20 });
    expect(screen.getByRole("button", { name: "Previous" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Showing the newest 1\./)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastMain()).toMatchObject({ country: "syr", start: 20 });
    expect(screen.getByText(/Showing 21 to 21, newest first\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Previous" }).hasAttribute("disabled")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(lastMain()).toMatchObject({ start: 0 });
  });

  it("starts again at the first page when the location or the topic changes", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", SYRIA_DATASETS);
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastMain()).toMatchObject({ start: 20 });
    fireEvent.click(screen.getByRole("button", { name: /Conflict and violence/ }));
    expect(lastMain()).toMatchObject({ theme: "conflict", start: 0 });
  });

  it("hides the pager when the location has no more than one page", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", { ...SYRIA_DATASETS, dataset_count: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    expect(screen.queryByRole("group", { name: "Dataset pages" })).toBeNull();
  });

  it("does not offer Next past the last offset the backend accepts", () => {
    setMain("ok", HDX);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", { ...SYRIA_DATASETS, dataset_count: 10100 });
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    for (let i = 0; i < 500; i += 1) fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastMain()).toMatchObject({ start: 10000 });
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  }, 60_000);
});

describe("GOV pane — Humanitarian curated groups", () => {
  const WITH_GROUPS = {
    ...HDX,
    curated_groups: [
      {
        key: "sahel",
        label: "Sahel",
        members: ["bfa", "mli", "ner", "tcd"],
        note: "Sahel countries, selected by showMe.",
        dataset_count: 1300,
        gap_reason: null,
      },
      {
        key: "horn_of_africa",
        label: "Horn of Africa",
        members: ["dji", "eth", "ken", "som", "ssd"],
        note: "Horn of Africa, selected by showMe.",
        dataset_count: null,
        gap_reason: "HTTP 500",
      },
    ],
  };

  it("lists curated groups with HDX counts, and a missing count is a dash", () => {
    setMain("ok", WITH_GROUPS);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    const sahel = screen.getByRole("button", { name: /Sahel/ });
    expect(sahel.getAttribute("aria-pressed")).toBe("false");
    expect(sahel.textContent).toContain("1,300");
    const horn = screen.getByRole("button", { name: /Horn of Africa/ });
    expect(horn.textContent).toContain("—");
    expect(horn.getAttribute("title")).toContain("HTTP 500");
  });

  it("choosing a group sends it as the dataset scope and clears a chosen location", () => {
    setMain("ok", WITH_GROUPS);
    render(<GOVPane code="GOV" />);
    openHumanitarian();
    setMain("ok", { ...SYRIA_DATASETS, curated_groups: WITH_GROUPS.curated_groups });
    fireEvent.click(screen.getByRole("button", { name: "Syrian Arab Republic" }));
    expect(lastMain()).toMatchObject({ country: "syr", group: "" });
    fireEvent.click(screen.getByRole("button", { name: /Sahel/ }));
    expect(lastMain()).toMatchObject({ country: "", group: "sahel", start: 0 });
    fireEvent.click(screen.getByRole("button", { name: /Sahel/ }));
    expect(lastMain()).toMatchObject({ group: "" });
  });
});
