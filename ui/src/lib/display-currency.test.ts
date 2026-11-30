import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("./sidecar", () => ({
  sidecarFetch: (path: string) => fetchMock(path),
}));

import {
  __resetFxForTests,
  ageInDays,
  convertFromUsd,
  describeFxStatus,
  displayAmount,
  getDisplayCurrencyRevision,
  subscribeDisplayCurrency,
  useDisplayCurrencyRevision,
  getFxStatus,
  isFxFresh,
  loadFxRates,
  readDisplayCurrency,
  writeDisplayCurrency,
  type FxRatesResponse,
} from "./display-currency";

const NOW = new Date("2026-11-30T12:00:00Z");

const TABLE: FxRatesResponse = {
  source: "ECB",
  base: "EUR",
  state: "ok",
  error: null,
  as_of: "2026-11-27",
  fetched_at: "2026-11-30T11:00:00Z",
  rates: {
    USD: { rate: 1.1, as_of: "2026-11-27" },
    GBP: { rate: 0.88, as_of: "2026-11-27" },
    JPY: { rate: 165, as_of: "2026-11-27" },
  },
  missing: ["TRY"],
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fetchMock.mockReset();
  localStorage.clear();
  __resetFxForTests();
});

afterEach(() => {
  vi.useRealTimers();
  __resetFxForTests();
});

describe("saved display currency", () => {
  it("defaults to USD and ignores unknown codes", () => {
    expect(readDisplayCurrency()).toBe("USD");
    localStorage.setItem("showme.display.currency", "XYZ");
    expect(readDisplayCurrency()).toBe("USD");
  });

  it("saves a supported code and rejects an unsupported one", () => {
    expect(writeDisplayCurrency("GBP")).toBe("GBP");
    expect(readDisplayCurrency()).toBe("GBP");
    expect(writeDisplayCurrency("DOGE")).toBe("USD");
  });
});

describe("freshness", () => {
  it("counts whole days between the fixing date and today", () => {
    expect(ageInDays("2026-11-27", NOW)).toBe(3);
    expect(ageInDays("2026-11-30", NOW)).toBe(0);
    expect(ageInDays("not a date", NOW)).toBeNull();
    expect(ageInDays(null, NOW)).toBeNull();
  });

  it("treats rates older than four days as stale", () => {
    expect(isFxFresh(TABLE, NOW)).toBe(true);
    expect(isFxFresh({ ...TABLE, as_of: "2026-11-20" }, NOW)).toBe(false);
    expect(isFxFresh({ ...TABLE, state: "unavailable" }, NOW)).toBe(false);
  });
});

describe("convertFromUsd", () => {
  it("converts through the EUR base: USD -> EUR -> target", () => {
    // 110 USD = 100 EUR (USD per EUR = 1.10); 100 EUR = 88 GBP.
    const out = convertFromUsd(110, "GBP", TABLE, NOW);
    expect(out.currency).toBe("GBP");
    expect(out.fallback).toBe(false);
    expect(out.value).toBeCloseTo(88, 6);
  });

  it("returns USD unchanged for the source currency", () => {
    expect(convertFromUsd(50, "USD", TABLE, NOW)).toEqual({
      value: 50,
      currency: "USD",
      fallback: false,
    });
  });

  it("falls back to USD when rates are not loaded", () => {
    expect(convertFromUsd(50, "GBP", null, NOW)).toEqual({
      value: 50,
      currency: "USD",
      fallback: true,
    });
  });

  it("falls back to USD when the rates are stale", () => {
    const stale = { ...TABLE, as_of: "2026-11-10" };
    expect(convertFromUsd(50, "GBP", stale, NOW)).toEqual({
      value: 50,
      currency: "USD",
      fallback: true,
    });
  });

  it("falls back to USD for a currency the ECB did not publish, never zero", () => {
    const out = convertFromUsd(50, "TRY", TABLE, NOW);
    expect(out.currency).toBe("USD");
    expect(out.value).toBe(50);
    expect(out.fallback).toBe(true);
  });

  it("converts EUR with an implicit rate of one", () => {
    const out = convertFromUsd(110, "EUR", TABLE, NOW);
    expect(out.currency).toBe("EUR");
    expect(out.value).toBeCloseTo(100, 6);
  });
});

describe("describeFxStatus", () => {
  it("states the source currency when USD is shown", () => {
    expect(describeFxStatus({ kind: "idle" }, "USD", NOW)).toMatch(/shown in USD/);
  });

  it("names the fixing date when rates are usable", () => {
    expect(describeFxStatus({ kind: "ready", table: TABLE }, "GBP", NOW)).toBe(
      "ECB reference rates as of 2026-11-27.",
    );
  });

  it("says the ECB does not publish a missing currency", () => {
    expect(describeFxStatus({ kind: "ready", table: TABLE }, "TRY", NOW)).toMatch(
      /does not publish TRY/,
    );
  });

  it("says when rates are old or unavailable, with the fallback", () => {
    expect(
      describeFxStatus(
        { kind: "ready", table: { ...TABLE, as_of: "2026-11-01" } },
        "GBP",
        NOW,
      ),
    ).toMatch(/older than 4 days. Showing USD/);
    expect(
      describeFxStatus({ kind: "unavailable", reason: "ECB down" }, "GBP", NOW),
    ).toMatch(/unavailable \(ECB down\)/);
  });
});

describe("loadFxRates", () => {
  it("asks the sidecar for the display currencies and stores the table", async () => {
    fetchMock.mockResolvedValue(TABLE);
    const st = await loadFxRates();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\/fx\/rates\?currencies=USD,/),
    );
    expect(st.kind).toBe("ready");
    expect(getFxStatus().kind).toBe("ready");
  });

  it("reports unavailable when the backend says so", async () => {
    fetchMock.mockResolvedValue({
      ...TABLE,
      state: "unavailable",
      error: "ECB down",
      rates: {},
    });
    const st = await loadFxRates();
    expect(st).toEqual({ kind: "unavailable", reason: "ECB down" });
  });

  it("reports unavailable when the sidecar is unreachable", async () => {
    fetchMock.mockRejectedValue(new Error("connection refused"));
    const st = await loadFxRates();
    expect(st).toEqual({ kind: "unavailable", reason: "connection refused" });
  });
});

describe("displayAmount", () => {
  it("is USD unless a non-USD currency is saved and rates are loaded", async () => {
    expect(displayAmount(110)).toEqual({ value: 110, currency: "USD", fallback: false });
    writeDisplayCurrency("GBP");
    expect(displayAmount(110).fallback).toBe(true);
    fetchMock.mockResolvedValue(TABLE);
    await loadFxRates();
    const shown = displayAmount(110);
    expect(shown.currency).toBe("GBP");
    expect(shown.value).toBeCloseTo(88, 6);
  });
});

describe("live re-render on currency change", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  it("bumps the revision when the display currency is saved", () => {
    const before = getDisplayCurrencyRevision();
    writeDisplayCurrency("EUR");
    expect(getDisplayCurrencyRevision()).toBeGreaterThan(before);
  });

  it("notifies subscribers when rates are loaded", async () => {
    fetchMock.mockResolvedValueOnce(TABLE);
    const cb = vi.fn();
    const off = subscribeDisplayCurrency(cb);
    await loadFxRates();
    off();
    expect(cb).toHaveBeenCalled();
  });

  it("re-renders a component that reads the revision hook", () => {
    const seen: number[] = [];
    function Probe() {
      seen.push(useDisplayCurrencyRevision());
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => root.render(createElement(Probe)));
    act(() => {
      writeDisplayCurrency("GBP");
    });
    act(() => root.unmount());
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[seen.length - 1]).toBeGreaterThan(seen[0]);
  });
});
