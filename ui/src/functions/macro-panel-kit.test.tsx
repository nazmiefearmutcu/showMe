/**
 * Shared macro-pane kit: LATEST / CHG VS PREV cards, provenance text, offline
 * last-good copy and the all-rows CSV and clipboard exports.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import * as gridCsv from "@/design-system/grid-csv";
import * as clipboard from "@/design-system/clipboard";
import {
  ExportButtons,
  LatestChangeCards,
  OfflineBanner,
  ProvenanceLine,
  fmtChange,
  gridTsvText,
  isCachedPayload,
  latestChangeCards,
  provenanceText,
  useLastGood,
  withCellSource,
} from "./macro-panel-kit";
import type { DataGridColumn } from "@/design-system/DataGrid";

vi.mock("@/design-system/grid-csv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/design-system/grid-csv")>();
  return { ...actual, downloadGridCsv: vi.fn(() => true) };
});

vi.mock("@/design-system/clipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/design-system/clipboard")>();
  return { ...actual, copyTextToClipboard: vi.fn(() => true) };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const OBS = [
  { date: "2026-01-01", value: 2.5 },
  { date: "2026-02-01", value: null },
  { date: "2026-03-01", value: 3.1 },
  { date: "2026-04-01", value: 3.0 },
];

describe("LATEST and CHG VS PREV cards", () => {
  it("takes the latest non-null value and the change against the value before it", () => {
    const cards = latestChangeCards(OBS, { unit: "%", changeUnit: "pp", digits: 2 });
    expect(cards.latest.value).toBe("3");
    expect(cards.latest.caption).toBe("% · 2026-04-01");
    expect(cards.change.value).toBe("−0.1");
    expect(cards.change.caption).toBe("pp · vs 2026-03-01");
    expect(cards.change.tone).toBe("negative");
  });

  it("shows dashes and no change when there is no observation", () => {
    const cards = latestChangeCards([]);
    expect(cards.latest.value).toBe("—");
    expect(cards.latest.caption).toBe("no observation");
    expect(cards.change.value).toBe("—");
    expect(cards.change.tone).toBe("neutral");
  });

  it("does not invent a change from a single observation", () => {
    const cards = latestChangeCards([{ date: "2026-03-01", value: 1.5 }]);
    expect(cards.latest.value).toBe("1.5");
    expect(cards.change.value).toBe("—");
    expect(cards.change.caption).toBe("needs two observations");
  });

  it("renders both cards through the shared row", () => {
    render(
      <LatestChangeCards
        obs={OBS}
        title="Test"
        options={{ unit: "%", digits: 2 }}
        testId="kit-cards"
      />,
    );
    expect(screen.getByText("LATEST")).toBeTruthy();
    expect(screen.getByText("CHG VS PREV")).toBeTruthy();
    expect(screen.getByTestId("kit-cards")).toBeTruthy();
  });

  it("formats signed change with a true minus sign and dashes for gaps", () => {
    expect(fmtChange(-0.25, 2)).toBe("−0.25");
    expect(fmtChange(0.4, 2)).toBe("+0.4");
    expect(fmtChange(null)).toBe("—");
    expect(fmtChange(Number.NaN)).toBe("—");
  });
});

describe("provenance footer", () => {
  it("states source, as-of, fetched time and whether it is a cached copy", () => {
    const text = provenanceText({
      source: "BIS CBPOL",
      asOf: "2026-11-01",
      fetchedAt: "2026-11-29T10:00:00Z",
      cached: true,
    });
    expect(text).toBe(
      "Source: BIS CBPOL · as of 2026-11-01 · fetched 2026-11-29 10:00 UTC · cached copy",
    );
  });

  it("names missing parts as dashes rather than inventing them", () => {
    const text = provenanceText({ source: null, asOf: null, fetchedAt: "not a date" });
    expect(text).toBe("Source: — · as of — · fetched — · live");
  });

  it("renders as a footer line", () => {
    render(<ProvenanceLine source="X" asOf="2026-01-01" fetchedAt={null} cached={false} />);
    expect(screen.getByTestId("macro-provenance").textContent).toContain("Source: X");
  });

  it("reads the cache flag from any envelope spelling", () => {
    expect(isCachedPayload({ cached: true })).toBe(true);
    expect(isCachedPayload({ source_mode: "cache" })).toBe(true);
    expect(isCachedPayload({}, { from_cache: true })).toBe(true);
    expect(isCachedPayload({ source_mode: "live" })).toBe(false);
  });
});

describe("offline last-good copy", () => {
  it("keeps the last live payload when the next call fails", () => {
    const { result, rerender } = renderHook(
      ({
        state,
        payload,
        fetchedAt,
      }: {
        state: "ok" | "error" | "loading";
        payload?: { n: number };
        fetchedAt: string | null;
      }) => useLastGood(state, payload, fetchedAt),
      {
        initialProps: {
          state: "ok" as "ok" | "error" | "loading",
          payload: { n: 1 } as { n: number } | undefined,
          fetchedAt: "2026-11-29T09:00:00Z" as string | null,
        },
      },
    );
    expect(result.current.usingStoredCopy).toBe(false);
    rerender({ state: "error", payload: undefined, fetchedAt: null });
    expect(result.current.usingStoredCopy).toBe(true);
    expect(result.current.shown).toEqual({ n: 1 });
    expect(result.current.storedAt).toBe("2026-11-29T09:00:00Z");
  });

  it("never shows another selection's stored copy when the new selection fails", () => {
    type Props = {
      state: "ok" | "error" | "loading";
      payload?: { country: string };
      fetchedAt: string | null;
      scope: string;
    };
    const { result, rerender } = renderHook(
      ({ state, payload, fetchedAt, scope }: Props) =>
        useLastGood(state, payload, fetchedAt, scope),
      {
        initialProps: {
          state: "ok",
          payload: { country: "United States" },
          fetchedAt: "2026-11-29T09:00:00Z",
          scope: JSON.stringify({ country: "US" }),
        } as Props,
      },
    );
    // Selector changes to Japan: the hook clears data and reports loading, then the call fails.
    rerender({ state: "loading", payload: undefined, fetchedAt: null, scope: JSON.stringify({ country: "JP" }) });
    rerender({ state: "error", payload: undefined, fetchedAt: null, scope: JSON.stringify({ country: "JP" }) });
    expect(result.current.usingStoredCopy).toBe(false);
    expect(result.current.shown).toBeUndefined();
    // The same selection failing again still gets its own stored copy back.
    rerender({ state: "ok", payload: { country: "Japan" }, fetchedAt: "2026-11-29T10:00:00Z", scope: JSON.stringify({ country: "JP" }) });
    rerender({ state: "error", payload: undefined, fetchedAt: null, scope: JSON.stringify({ country: "JP" }) });
    expect(result.current.usingStoredCopy).toBe(true);
    expect(result.current.shown).toEqual({ country: "Japan" });
  });

  it("never shows a stored copy when nothing was ever loaded", () => {
    const { result } = renderHook(() =>
      useLastGood<{ n: number }>("error", undefined, null),
    );
    expect(result.current.usingStoredCopy).toBe(false);
    expect(result.current.shown).toBeUndefined();
  });

  it("the banner names the stored copy and offers a retry", () => {
    const retry = vi.fn();
    render(
      <OfflineBanner
        active
        storedAt="2026-11-29T09:00:00Z"
        hasStoredCopy
        onRetry={retry}
      />,
    );
    expect(
      screen.getByText(/Showing the last cached copy from 2026-11-29 09:00 UTC/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("the banner says so when there is no cached copy", () => {
    render(
      <OfflineBanner
        active
        storedAt={null}
        hasStoredCopy={false}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByText(/no cached copy yet/)).toBeTruthy();
  });

  it("is silent while the feed is live", () => {
    const { container } = render(
      <OfflineBanner
        active={false}
        storedAt={null}
        hasStoredCopy
        onRetry={() => undefined}
      />,
    );
    expect(container.textContent).toBe("");
  });
});

describe("exports cover every row, not only the visible page", () => {
  const columns = [
    { key: "name", header: "Name" },
    { key: "value", header: "Value" },
  ];
  const rows = Array.from({ length: 60 }, (_, i) => ({
    name: `row-${i}`,
    value: i === 3 ? null : i,
  }));

  it("the CSV export passes all 60 rows and keeps gaps empty", () => {
    render(<ExportButtons base="kit-test" columns={columns} rows={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(gridCsv.downloadGridCsv).toHaveBeenCalledTimes(1);
    const [filename, csv] = vi.mocked(gridCsv.downloadGridCsv).mock.calls[0]!;
    expect(filename).toMatch(/^kit-test-\d{4}-\d{2}-\d{2}\.csv$/);
    const lines = csv.split("\n");
    expect(lines).toHaveLength(61);
    expect(lines[0]).toBe("Name,Value");
    expect(lines[4]).toBe("row-3,");
  });

  it("the copy button writes a tab-separated header and every row", () => {
    render(<ExportButtons base="kit-test" columns={columns} rows={rows.slice(0, 2)} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy table" }));
    expect(clipboard.copyTextToClipboard).toHaveBeenCalledWith(
      "Name\tValue\nrow-0\t0\nrow-1\t1",
    );
  });

  it("the TSV builder collapses newlines inside cells", () => {
    expect(gridTsvText([{ key: "t", header: "T" }], [{ t: "a\nb" }])).toBe("T\na b");
  });

  it("export buttons are disabled with no rows", () => {
    render(<ExportButtons base="kit-test" columns={columns} rows={[]} />);
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Copy table" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("withCellSource per-cell tooltip", () => {
  interface SourcedRow {
    rate: number | null;
    label: string;
    source: string;
    as_of: string;
  }
  const columns: DataGridColumn<SourcedRow>[] = [
    { key: "label", header: "Label", render: (r) => <span>{r.label}</span> },
    { key: "rate", header: "Rate", render: (r) => (r.rate == null ? "—" : r.rate.toFixed(2)) },
  ];
  const wrapped = withCellSource<SourcedRow>(columns, (r) => ({ source: r.source, asOf: r.as_of }), ["label"]);

  it("titles each value cell with its source and as-of while keeping the caller's text", () => {
    const row: SourcedRow = { rate: 4.25, label: "Jan", source: "CME FedWatch", as_of: "2026-11-28" };
    const { container } = render(
      <table>
        <tbody>
          <tr>
            <td>{wrapped[1].render?.(row, 0)}</td>
          </tr>
        </tbody>
      </table>,
    );
    expect(container.querySelectorAll('span[title="CME FedWatch · 2026-11-28"]').length).toBe(1);
    expect(screen.getByText("4.25")).toBeTruthy();
  });

  it("leaves excluded columns untouched and shows a dash for a missing value", () => {
    const row: SourcedRow = { rate: null, label: "Feb", source: "", as_of: "" };
    expect(wrapped[0]).toBe(columns[0]);
    const { container } = render(
      <table>
        <tbody>
          <tr>
            <td>{wrapped[1].render?.(row, 0)}</td>
          </tr>
        </tbody>
      </table>,
    );
    expect(container.textContent).toContain("—");
  });
});
