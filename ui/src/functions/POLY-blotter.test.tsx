/**
 * POLY open-orders blotter — account states.
 *
 * Open orders need a signed Polymarket account. The blotter renders only the
 * state the POLY payload reports (never order rows), and exposes no cancel,
 * amend or cancel-all controls in any state.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { formatAsOf, POLYBlotter, type PolyAccountState } from "./POLY-blotter";

afterEach(() => cleanup());

const NOT_CONNECTED: PolyAccountState = {
  status: "not_connected",
  connected: false,
  credentials_present: [],
  missing: ["POLYMARKET_API_KEY", "POLYMARKET_API_SECRET", "POLYMARKET_API_PASSPHRASE"],
  open_orders: null,
  source: "polymarket_clob_user_orders",
  as_of: "2026-11-29T10:05:00+00:00",
  reason:
    "Open orders need a signed Polymarket account (CLOB user endpoint with L2 API credentials).",
};

const CREDENTIALS_SET: PolyAccountState = {
  status: "signed_listing_unavailable",
  connected: false,
  credentials_present: [
    "POLYMARKET_API_KEY",
    "POLYMARKET_API_SECRET",
    "POLYMARKET_API_PASSPHRASE",
  ],
  missing: [],
  open_orders: null,
  source: "polymarket_clob_user_orders",
  as_of: "2026-11-29T10:05:00+00:00",
  reason:
    "Polymarket API credentials are set, but showMe does not sign CLOB user-order requests yet.",
};

function noOrderControls(section: HTMLElement) {
  expect(within(section).queryAllByRole("button")).toHaveLength(0);
  expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /amend/i })).toBeNull();
  expect(within(section).queryByRole("table")).toBeNull();
}

describe("POLYBlotter — not connected", () => {
  it("names the signed account requirement and the missing credentials", () => {
    render(<POLYBlotter account={NOT_CONNECTED} />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("Open orders")).toBeTruthy();
    expect(within(section).getByText("not connected")).toBeTruthy();
    expect(within(section).getByText("Polymarket account not connected")).toBeTruthy();
    expect(within(section).getByText(/signed Polymarket account/)).toBeTruthy();
    expect(within(section).getByText("POLYMARKET_API_KEY")).toBeTruthy();
    expect(within(section).getByText("POLYMARKET_API_PASSPHRASE")).toBeTruthy();
  });

  it("renders no cancel, amend or cancel-all controls", () => {
    render(<POLYBlotter account={NOT_CONNECTED} />);
    noOrderControls(screen.getByTestId("poly-blotter"));
  });

  it("states the as-of from the payload and the orders gap", () => {
    render(<POLYBlotter account={NOT_CONNECTED} />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("2026-11-29 10:05 UTC")).toBeTruthy();
    expect(within(section).getByText("not available")).toBeTruthy();
  });
});

describe("POLYBlotter — credentials set", () => {
  it("says orders are not listed and shows no order controls", () => {
    render(<POLYBlotter account={CREDENTIALS_SET} />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("credentials set")).toBeTruthy();
    expect(within(section).getByText("Open orders not listed")).toBeTruthy();
    expect(within(section).queryByText("Polymarket account not connected")).toBeNull();
    noOrderControls(section);
  });
});

describe("POLYBlotter — loading and gaps", () => {
  it("shows a skeleton while the payload is loading, not a not-connected claim", () => {
    render(<POLYBlotter account={null} loading />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).queryByText("Polymarket account not connected")).toBeNull();
    expect(within(section).queryByText("not connected")).toBeNull();
    noOrderControls(section);
  });

  it("reports the account state as not reported when the response omits it", () => {
    render(<POLYBlotter account={undefined} />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("Account state not reported")).toBeTruthy();
    expect(within(section).queryByText("Polymarket account not connected")).toBeNull();
    noOrderControls(section);
  });

  it("treats an unknown status as unavailable, never as connected", () => {
    render(<POLYBlotter account={{ status: "weird" }} />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("Account state unavailable")).toBeTruthy();
    noOrderControls(section);
  });

  it("shows a dash for a missing as-of instead of a timestamp", () => {
    render(<POLYBlotter account={{ status: "not_connected", missing: [] }} />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("—")).toBeTruthy();
  });
});

describe("formatAsOf", () => {
  it("formats an ISO timestamp as a UTC stamp", () => {
    expect(formatAsOf("2026-11-29T10:05:00+00:00")).toBe("2026-11-29 10:05 UTC");
  });

  it("treats a missing or invalid timestamp as a gap", () => {
    expect(formatAsOf(undefined)).toBe("—");
    expect(formatAsOf(null)).toBe("—");
    expect(formatAsOf("not a date")).toBe("—");
  });
});
