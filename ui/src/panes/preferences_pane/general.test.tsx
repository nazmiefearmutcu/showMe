import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { setLocale } from "@/i18n";

const { fetchMock, navigateMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  navigateMock: vi.fn(),
}));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (path: string) => fetchMock(path),
}));

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: () => false,
}));

vi.mock("@/lib/router", () => ({
  navigate: (hash: string) => navigateMock(hash),
}));

import { GeneralSection } from "./general";
import { __resetFxForTests } from "@/lib/display-currency";

const TABLE = {
  source: "ECB",
  base: "EUR",
  state: "ok",
  error: null,
  as_of: new Date().toISOString().slice(0, 10),
  fetched_at: new Date().toISOString(),
  rates: {
    USD: { rate: 1.1, as_of: new Date().toISOString().slice(0, 10) },
    GBP: { rate: 0.88, as_of: new Date().toISOString().slice(0, 10) },
  },
  missing: [],
};

beforeEach(() => {
  fetchMock.mockReset();
  navigateMock.mockReset();
  localStorage.clear();
  __resetFxForTests();
  fetchMock.mockResolvedValue(TABLE);
});

afterEach(() => {
  cleanup();
  __resetFxForTests();
});

describe("GeneralSection", () => {
  it("offers quit and keep-in-tray for the last window close, quit by default", async () => {
    render(<GeneralSection />);
    const quit = screen.getByRole("radio", { name: "Quit showMe" });
    const tray = screen.getByRole("radio", { name: "Keep running in the tray" });
    expect(quit).toHaveAttribute("aria-checked", "true");
    expect(tray).toHaveAttribute("aria-checked", "false");
    fireEvent.click(tray);
    await waitFor(() => expect(tray).toHaveAttribute("aria-checked", "true"));
    expect(localStorage.getItem("showme.window.closeBehaviour")).toBe("hide");
    expect(screen.getByText(/hides it/)).toBeTruthy();
  });

  it("saves the display currency and shows the rate date once loaded", async () => {
    render(<GeneralSection />);
    const select = screen.getByLabelText("Display currency") as HTMLSelectElement;
    expect(select.value).toBe("USD");
    expect(screen.getByTestId("fx-status").textContent).toMatch(/shown in USD/);
    fireEvent.change(select, { target: { value: "GBP" } });
    expect(localStorage.getItem("showme.display.currency")).toBe("GBP");
    await waitFor(() =>
      expect(screen.getByTestId("fx-status").textContent).toMatch(
        /ECB reference rates as of/,
      ),
    );
    expect(fetchMock).toHaveBeenCalled();
  });

  it("names the fallback when the ECB rates cannot be loaded", async () => {
    fetchMock.mockRejectedValue(new Error("sidecar offline"));
    localStorage.setItem("showme.display.currency", "GBP");
    render(<GeneralSection />);
    await waitFor(() =>
      expect(screen.getByTestId("fx-status").textContent).toMatch(
        /unavailable \(sidecar offline\)\. Showing USD\./,
      ),
    );
  });

  it("offers every interface language and marks the active one", async () => {
    render(<GeneralSection />);
    await waitFor(() => expect(screen.getByTestId("fx-status")).toBeTruthy());
    const group = screen.getByRole("radiogroup", { name: "Interface language" });
    expect(within(group).getAllByRole("radio")).toHaveLength(12);
    const english = within(group).getByRole("radio", { name: "English" });
    expect(english).toHaveAttribute("aria-checked", "true");
  });

  it("switches the interface language from here and saves it", async () => {
    render(<GeneralSection />);
    const group = screen.getByRole("radiogroup", { name: "Interface language" });
    fireEvent.click(within(group).getByRole("radio", { name: "Deutsch" }));
    await waitFor(() =>
      expect(within(group).getByRole("radio", { name: "Deutsch" })).toHaveAttribute("aria-checked", "true"),
    );
    expect(localStorage.getItem("showme.locale.v1")).toBe("de");
    setLocale("en");
  });
});
