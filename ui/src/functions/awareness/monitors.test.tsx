import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
  fireEvent,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  keywordsFromText,
  resetMonitorStoreForTests,
  useMonitors,
  watchColorVar,
  type MonitorsState,
} from "./monitors";
import { WatchBar } from "./WatchBar";
import { MonitorsPanel } from "./MonitorsPanel";
import { NewsAlertsPanel } from "./NewsAlertsPanel";

const sidecarFetch = vi.fn();

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

const SETTINGS = {
  monitor_hits: true,
  critical: true,
  volume_spikes: true,
  max_age_hours: 1,
};

function stateWith(overrides: Partial<MonitorsState> = {}): MonitorsState {
  return {
    monitors: [
      {
        id: "aaaaaaaaaaaa",
        label: "Central banks",
        keywords: ["fed", "ecb"],
        color: "warn",
        enabled: true,
        created_utc: "2026-11-29T09:00:00+00:00",
        updated_utc: "2026-11-29T09:00:00+00:00",
      },
    ],
    watches: 1,
    hits: {
      "story-1": [
        {
          monitor_id: "aaaaaaaaaaaa",
          label: "Central banks",
          color: "warn",
          matched: ["fed"],
          hit_utc: "2026-11-29T10:15:00+00:00",
        },
      ],
    },
    hit_stories: 1,
    window_hours: 24,
    last_scan_utc: "2026-11-29T10:16:00+00:00",
    as_of: "2026-11-29T10:17:00+00:00",
    settings: SETTINGS,
    ...overrides,
  };
}

function jsonResponse(path: string, init?: RequestInit, state = stateWith()) {
  const method = init?.method ?? "GET";
  if (path === "/api/news/monitors/state") return state;
  if (path === "/api/news/monitors" && method === "POST") {
    return { item: { ...state.monitors[0], id: "bbbbbbbbbbbb", label: "Oil" } };
  }
  if (path.startsWith("/api/news/alerts")) {
    return {
      items: [
        {
          dedupe_key: "critical:s9",
          kind: "critical",
          story_id: "s9",
          monitor_id: null,
          title: "Critical: Bank failure",
          detail: "Importance 90 from Example Wire",
          severity: "critical",
          created_utc: "2026-11-29T10:05:00+00:00",
        },
      ],
      settings: SETTINGS,
    };
  }
  if (path === "/api/news/alert-settings" && method === "PUT") {
    return { settings: { ...SETTINGS, monitor_hits: false } };
  }
  throw new Error(`unexpected ${method} ${path}`);
}

beforeEach(() => {
  sidecarFetch.mockReset();
  sidecarFetch.mockImplementation(async (path: string, init?: RequestInit) =>
    jsonResponse(path, init),
  );
  resetMonitorStoreForTests();
});

afterEach(() => {
  cleanup();
});

describe("pure helpers", () => {
  it("maps watch colours to theme tokens only", () => {
    expect(watchColorVar("warn")).toBe("var(--warn)");
    expect(watchColorVar("negative")).toBe("var(--negative)");
    expect(watchColorVar("positive")).toBe("var(--positive)");
    expect(watchColorVar("accent")).toBe("var(--accent)");
    expect(watchColorVar(undefined)).toBe("var(--accent)");
  });

  it("splits comma-separated keywords and drops empty ones", () => {
    expect(keywordsFromText(" fed, ,ECB ,")).toEqual(["fed", "ECB"]);
    expect(keywordsFromText("   ")).toEqual([]);
  });
});

describe("useMonitors store", () => {
  it("loads the state once and exposes the hits by story id", async () => {
    const { result } = renderHook(() => useMonitors());
    expect(result.current.loaded).toBe(false);

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.watches).toBe(1);
    expect(result.current.hitStories).toBe(1);
    expect(result.current.hitsFor("story-1")[0].label).toBe("Central banks");
    expect(result.current.hitsFor("missing")).toEqual([]);
    expect(sidecarFetch).toHaveBeenCalledWith("/api/news/monitors/state", undefined);
  });

  it("reports an unavailable read as an error and keeps the counts null-safe", async () => {
    sidecarFetch.mockRejectedValue(new Error("sidecar offline"));
    const { result } = renderHook(() => useMonitors());
    await waitFor(() => expect(result.current.error).toBe("sidecar offline"));
    expect(result.current.loaded).toBe(false);
    expect(result.current.watches).toBe(0);
    expect(result.current.hitsFor("story-1")).toEqual([]);
  });
});

describe("WatchBar", () => {
  it("shows the watch and hit counts and opens the editor on request", async () => {
    render(<WatchBar />);
    await waitFor(() => expect(screen.getByText(/Stories hit/)).toBeTruthy());
    const toggle = screen.getByRole("button", { name: "Manage watches" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("heading", { name: "Watches" })).toBeNull();

    fireEvent.click(toggle);
    expect(
      screen.getByRole("button", { name: "Hide watches" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getByRole("heading", { name: "Watches" })).toBeTruthy();
  });
});

describe("MonitorsPanel", () => {
  it("lists existing watches with their keywords", async () => {
    render(<MonitorsPanel />);
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Keywords for Central banks") as HTMLInputElement).value,
      ).toBe("fed, ecb"),
    );
  });

  it("refuses to add a watch without a label or keywords and calls nothing", async () => {
    render(<MonitorsPanel />);
    await waitFor(() => expect(screen.getByLabelText("New watch label")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Add watch" }));
    expect(screen.getByRole("alert").textContent).toContain("Give the watch a label");
    fireEvent.change(screen.getByLabelText("New watch label"), {
      target: { value: "Oil" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add watch" }));
    expect(screen.getByRole("alert").textContent).toContain("at least one keyword");
    expect(sidecarFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("posts a new watch with its keywords and clears the form", async () => {
    render(<MonitorsPanel />);
    await waitFor(() => expect(screen.getByLabelText("New watch label")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("New watch label"), {
      target: { value: "Oil" },
    });
    fireEvent.change(screen.getByLabelText("New watch keywords"), {
      target: { value: "opec, brent" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add watch" }));
    });
    const post = sidecarFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(post?.[0]).toBe("/api/news/monitors");
    expect(JSON.parse(post?.[1].body as string)).toEqual({
      label: "Oil",
      keywords: ["opec", "brent"],
    });
    await waitFor(() =>
      expect((screen.getByLabelText("New watch label") as HTMLInputElement).value).toBe(""),
    );
  });
});

describe("NewsAlertsPanel", () => {
  it("lists delivered alerts with their kind and the age cutoff", async () => {
    render(<NewsAlertsPanel />);
    await waitFor(() => expect(screen.getByText("Critical: Bank failure")).toBeTruthy());
    expect(screen.getByRole("list", { name: "Delivered alerts" })).toBeTruthy();
    expect(
      (screen.getByLabelText("Ignore stories older than") as HTMLSelectElement).value,
    ).toBe("1");
  });

  it("saves a toggle to the server and keeps the server answer", async () => {
    render(<NewsAlertsPanel />);
    const box = await screen.findByRole("checkbox", { name: "Watch matches" });
    expect((box as HTMLInputElement).checked).toBe(true);
    await act(async () => {
      fireEvent.click(box);
    });
    const put = sidecarFetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(put?.[0]).toBe("/api/news/alert-settings");
    expect(JSON.parse(put?.[1].body as string)).toEqual({ monitor_hits: false });
    await waitFor(() =>
      expect(
        (screen.getByRole("checkbox", { name: "Watch matches" }) as HTMLInputElement)
          .checked,
      ).toBe(false),
    );
  });

  it("says when there are no alerts yet and names the cutoff", async () => {
    sidecarFetch.mockImplementation(async () => ({ items: [], settings: SETTINGS }));
    render(<NewsAlertsPanel />);
    await waitFor(() => expect(screen.getByText(/No alerts delivered yet/)).toBeTruthy());
    expect(screen.getByText(/last 1h/)).toBeTruthy();
  });

  it("names the source and the time of the last scan", async () => {
    sidecarFetch.mockImplementation(async () => ({
      items: [],
      settings: SETTINGS,
      last_scan_utc: "2026-11-29T10:15:00+00:00",
    }));
    render(<NewsAlertsPanel />);
    await waitFor(() => expect(screen.getByText(/Last scan 10:15 UTC/)).toBeTruthy());
    expect(screen.getByText(/local alert log/)).toBeTruthy();
  });

  it("says the scanner has not reported a run when none is recorded", async () => {
    sidecarFetch.mockImplementation(async () => ({ items: [], settings: SETTINGS, last_scan_utc: null }));
    render(<NewsAlertsPanel />);
    await waitFor(() => expect(screen.getByText(/has not reported a run yet/)).toBeTruthy());
  });

  it("keeps a saved age cutoff that is not one of the standard options", async () => {
    sidecarFetch.mockImplementation(async () => ({
      items: [],
      settings: { ...SETTINGS, max_age_hours: 12 },
    }));
    render(<NewsAlertsPanel />);
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Ignore stories older than") as HTMLSelectElement).value,
      ).toBe("12"),
    );
  });
});
