import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScraperTile, isNumericCell, sourceHost } from "./ScraperTile";

const useFunctionMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));

beforeEach(() => {
  localStorage.clear();
  useFunctionMock.mockReset();
  useFunctionMock.mockReturnValue({ state: "idle", refetch: () => undefined });
});

afterEach(() => {
  cleanup();
});

describe("ScraperTile", () => {
  it("does not fetch until the user submits a URL", () => {
    render(<ScraperTile />);
    const first = useFunctionMock.mock.calls[0][0] as { enabled: boolean };
    expect(first.enabled).toBe(false);
    expect(screen.getByText(/read once when you load it/)).toBeInTheDocument();
  });

  it("requests SCRAPE with the entered URL, format and table index when submitted", () => {
    render(<ScraperTile />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "https://example.com/t" },
    });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "html" } });
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    const last = useFunctionMock.mock.calls.at(-1)?.[0] as {
      code: string;
      enabled: boolean;
      params: Record<string, unknown>;
    };
    expect(last.code).toBe("SCRAPE");
    expect(last.enabled).toBe(true);
    expect(last.params).toEqual({
      url: "https://example.com/t",
      format: "html",
      table_index: 2,
    });
    expect(localStorage.getItem("showme.home.scraper.url")).toBe("https://example.com/t");
  });

  it("renders the rows of an ok result with a source line", () => {
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: {
        data: {
          status: "ok",
          columns: ["Symbol", "Price"],
          rows: [
            { Symbol: "AAA", Price: 1.5 },
            { Symbol: "BBB", Price: null },
          ],
          as_of: "2026-11-29T10:00:00Z",
        },
      },
    });
    render(<ScraperTile />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "https://example.com/t" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    const table = screen.getByRole("table", { name: "Rows from example.com" });
    expect(table).toHaveTextContent("AAA");
    expect(table.querySelector("td.wgt__num")).toHaveTextContent("1.5");
    expect(screen.getByText(/Source: example.com/)).toBeInTheDocument();
  });

  it("names a refused or failed read instead of showing rows", () => {
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: {
        data: {
          status: "rejected",
          reason: "Private, loopback and reserved addresses are not read.",
        },
      },
    });
    render(<ScraperTile />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "http://127.0.0.1/" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    expect(screen.getByText("Address not read")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("derives a host for the source line and tolerates unparseable text", () => {
    expect(sourceHost("https://feeds.example.com/rss")).toBe("feeds.example.com");
    expect(sourceHost("not a url")).toBe("not a url");
  });

  it("right-aligns numeric cells, including number-like text from HTML and CSV", () => {
    expect(isNumericCell(3.5)).toBe(true);
    expect(isNumericCell("1,234.5")).toBe(true);
    expect(isNumericCell("−2%")).toBe(true);
    expect(isNumericCell("3.1e2")).toBe(true);
    expect(isNumericCell("AAPL")).toBe(false);
    expect(isNumericCell("12 Oak St")).toBe(false);
    expect(isNumericCell(null)).toBe(false);
    expect(isNumericCell(Number.NaN)).toBe(false);
  });
});
