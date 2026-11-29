/**
 * IPO pane — Awareness v2 fields (lane uical): the "Date passed, no update" section,
 * the closed-deals footer, SPAC tag, amended date and row links. Every key is optional:
 * the pane must render the same as before when they are absent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { IPOPane } from "./IPO";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: Record<string, unknown> | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function ipoRow(overrides: Record<string, unknown>) {
  return {
    date: day(-3),
    symbol: "ACME",
    company: "Acme Holdings",
    exchange: "NASDAQ",
    price: null,
    price_range: [10, 12],
    shares_offered: 5_000_000,
    deal_size_usd: 60_000_000,
    status: "upcoming",
    sources: [{ provider: "nasdaq" }],
    ...overrides,
  };
}

function setOk(payload: Record<string, unknown>) {
  mockFn.state = "ok";
  mockFn.data = {
    data: { status: "ok", sections: { upcoming: [], priced: [], filed: [], withdrawn: [] }, meta: { providers: [] }, ...payload },
    sources: ["awareness:corporate"],
    elapsed_ms: 4,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  mockFn.state = "idle";
  mockFn.data = undefined;
});

describe("IPO date passed, no update", () => {
  it("lists date_passed rows in a collapsed section with the source note", () => {
    setOk({
      sections: { upcoming: [ipoRow({ symbol: "UPC", company: "Upcoming Co" })], priced: [], filed: [], withdrawn: [] },
      date_passed: [ipoRow({ symbol: "PAST", company: "Passed Co", date: day(-10) })],
    });
    const { container } = render(<IPOPane code="IPO" />);
    const section = screen.getByRole("region", { name: "Date passed, no update" });
    const details = section.querySelector("details") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(section.textContent).toContain("scheduled date passed; the source has not reported pricing or withdrawal");
    expect(section.textContent).toContain("Passed Co");
    expect(section.textContent).toContain("date passed");
    expect(container.textContent).toContain("Upcoming Co");
  });

  it("shows the section under a status filter too, below the sections", () => {
    setOk({
      sections: { upcoming: [], priced: [ipoRow({ symbol: "PRC", status: "priced", price: 11 })], filed: [], withdrawn: [] },
      date_passed: [ipoRow({ symbol: "PAST", company: "Passed Co" })],
    });
    localStorage.setItem("showme.ipo.filter", "priced");
    const { container } = render(<IPOPane code="IPO" />);
    const section = screen.getByRole("region", { name: "Date passed, no update" });
    expect(section.textContent).toContain("Passed Co");
    expect(container.textContent).toContain("PRC");
  });

  it("still shows the section when every status section is empty", () => {
    setOk({
      sections: { upcoming: [], priced: [], filed: [], withdrawn: [] },
      date_passed: [ipoRow({ symbol: "PAST", company: "Passed Co" })],
    });
    render(<IPOPane code="IPO" />);
    expect(screen.getByRole("region", { name: "Date passed, no update" }).textContent).toContain("Passed Co");
  });

  it("renders nothing extra when date_passed is absent", () => {
    setOk({ sections: { upcoming: [ipoRow({ symbol: "UPC" })], priced: [], filed: [], withdrawn: [] } });
    const { container } = render(<IPOPane code="IPO" />);
    expect(screen.queryByRole("region", { name: "Date passed, no update" })).toBeNull();
    expect(container.querySelector(".aw-ipo__closed")).toBeNull();
    expect(container.querySelector(".aw-ipo__tag")).toBeNull();
  });
});

describe("IPO closed deals footer", () => {
  it("states how many closed SEC deals are not shown when closed_deals is above zero", () => {
    setOk({
      sections: { upcoming: [ipoRow({ symbol: "UPC" })], priced: [], filed: [], withdrawn: [] },
      closed_deals: 4,
    });
    render(<IPOPane code="IPO" />);
    expect(
      screen.getByText("4 closed SEC deals not shown (never priced within 365 days or superseded)"),
    ).toBeTruthy();
  });

  it("still states the closed deals when every section is empty", () => {
    setOk({
      sections: { upcoming: [], priced: [], filed: [], withdrawn: [] },
      closed_deals: 4,
    });
    render(<IPOPane code="IPO" />);
    expect(screen.getByText("No IPO activity in this window")).toBeTruthy();
    expect(
      screen.getByText("4 closed SEC deals not shown (never priced within 365 days or superseded)"),
    ).toBeTruthy();
  });

  it("shows no footer when closed_deals is zero", () => {
    setOk({
      sections: { upcoming: [ipoRow({ symbol: "UPC" })], priced: [], filed: [], withdrawn: [] },
      closed_deals: 0,
    });
    render(<IPOPane code="IPO" />);
    expect(screen.queryByText(/closed SEC deals not shown/)).toBeNull();
  });
});

describe("IPO row tags and links", () => {
  it("shows a SPAC tag, the amended date and an http(s) company link", () => {
    setOk({
      sections: {
        upcoming: [
          ipoRow({
            symbol: "SPC",
            company: "Target Acquisition Corp",
            spac: true,
            amended_at: "2026-11-20",
            url: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=1",
          }),
        ],
        priced: [],
        filed: [],
        withdrawn: [],
      },
    });
    render(<IPOPane code="IPO" />);
    expect(screen.getByText("SPAC")).toBeTruthy();
    expect(screen.getByText("amended 20 Nov")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Target Acquisition Corp" });
    expect(link.getAttribute("href")).toBe("https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=1");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("does not link a non-http url", () => {
    setOk({
      sections: {
        upcoming: [ipoRow({ symbol: "BAD", company: "Unsafe Co", url: "javascript:alert(1)" })],
        priced: [],
        filed: [],
        withdrawn: [],
      },
    });
    render(<IPOPane code="IPO" />);
    expect(screen.queryByRole("link", { name: "Unsafe Co" })).toBeNull();
    expect(screen.getByText("Unsafe Co")).toBeTruthy();
  });
});

describe("IPO dataset freshness strip", () => {
  it("passes dataset_freshness to the health strip so a stale dataset warns", () => {
    setOk({
      sections: { upcoming: [ipoRow({ symbol: "UPC" })], priced: [], filed: [], withdrawn: [] },
      dataset_freshness: [
        { dataset: "corporate", status: "stale", reason: "no provider update", newest_at: day(0), source: "awareness:/status", live: true },
      ],
    });
    render(<IPOPane code="IPO" />);
    expect(screen.getByText(/corporate data stale/)).toBeTruthy();
  });
});
