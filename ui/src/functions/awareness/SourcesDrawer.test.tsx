import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewsSource, SourceItemsListing, SourcesListing } from "./news-sources";
import { SourcesDrawer, testLine } from "./SourcesDrawer";

const api = vi.hoisted(() => ({
  listSources: vi.fn(),
  listSourceItems: vi.fn(),
  probeSource: vi.fn(),
  addSource: vi.fn(),
  updateSource: vi.fn(),
  removeSource: vi.fn(),
  testSource: vi.fn(),
  sourceErrorText: vi.fn((err: unknown) =>
    err instanceof Error ? err.message : "The request failed.",
  ),
}));

vi.mock("./news-sources", () => api);

function source(extra: Partial<NewsSource> = {}): NewsSource {
  return {
    source_id: "b1",
    kind: "builtin",
    provenance: "DEF",
    url: "https://feeds.example/markets.rss",
    name: "feeds.example",
    enabled: true,
    created_utc: "2026-11-01T00:00:00+00:00",
    updated_utc: "2026-11-01T00:00:00+00:00",
    last_test_utc: null,
    last_status: null,
    last_error: null,
    last_items: null,
    last_newest_utc: null,
    last_latency_ms: null,
    last_feed_title: null,
    ...extra,
  };
}

const user = source({
  source_id: "u1",
  kind: "user",
  provenance: "USR",
  url: "https://mine.example/rss.xml",
  name: "My wire",
  last_test_utc: "2026-11-29T09:00:00+00:00",
  last_status: "ok",
  last_items: 2,
  last_newest_utc: "2026-11-28T10:00:00+00:00",
});

function listing(items: NewsSource[]): SourcesListing {
  return {
    items,
    counts: {
      builtin: items.filter((s) => s.kind === "builtin").length,
      user: items.filter((s) => s.kind === "user").length,
      enabled: items.filter((s) => s.enabled).length,
    },
    as_of: "2026-11-29T09:00:00+00:00",
  };
}

const emptyItems: SourceItemsListing = {
  items: [],
  count: 0,
  sources: [],
  as_of: "2026-11-29T09:00:00+00:00",
  note: "Items from enabled feeds.",
};

beforeEach(() => {
  vi.clearAllMocks();
  api.listSources.mockResolvedValue(listing([source(), user]));
  api.listSourceItems.mockResolvedValue(emptyItems);
  api.sourceErrorText.mockImplementation((err: unknown) =>
    err instanceof Error ? err.message : "The request failed.",
  );
});

afterEach(() => {
  cleanup();
});

describe("testLine", () => {
  it("never reads an untested feed as healthy", () => {
    expect(testLine(source())).toBe("Not tested yet");
  });

  it("names the item count and newest item for an ok test", () => {
    expect(testLine(user)).toBe(
      "OK, 2 items, newest 2026-11-28 10:00 UTC · tested 2026-11-29 09:00 UTC",
    );
  });

  it("names the error text for a failed test", () => {
    const failed = { ...user, last_status: "error" as const, last_error: "HTTP 500" };
    expect(testLine(failed)).toContain("Error: HTTP 500");
  });
});

describe("SourcesDrawer", () => {
  it("lists built-in (DEF) and user (USR) feeds with counts", async () => {
    render(<SourcesDrawer />);
    expect(await screen.findByText("DEF")).toBeInTheDocument();
    expect(screen.getByText("USR")).toBeInTheDocument();
    expect(screen.getByText(/1 built-in · 1 yours · 2 enabled/)).toBeInTheDocument();
    expect(screen.getByText("Not tested yet")).toBeInTheDocument();
  });

  it("refuses to add a feed that does not probe ok, and says why", async () => {
    api.probeSource.mockResolvedValue({
      url: "https://x.example/page",
      ok: false,
      error: "not an RSS, Atom or RDF feed",
      items: 0,
      status_code: 200,
      latency_ms: 10,
      newest_utc: null,
      feed: null,
    });
    render(<SourcesDrawer />);
    await screen.findByText("USR");
    fireEvent.change(screen.getByLabelText("Feed URL"), {
      target: { value: "https://x.example/page" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add and test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not added: not an RSS, Atom or RDF feed",
    );
    expect(api.addSource).not.toHaveBeenCalled();
  });

  it("adds a feed that probes ok with the typed name", async () => {
    api.probeSource.mockResolvedValue({
      url: "https://new.example/rss.xml",
      ok: true,
      items: 3,
      status_code: 200,
      latency_ms: 9,
      newest_utc: null,
      feed: "New",
      error: null,
    });
    api.addSource.mockResolvedValue(
      source({
        source_id: "u2",
        kind: "user",
        provenance: "USR",
        url: "https://new.example/rss.xml",
        name: "Desk",
      }),
    );
    render(<SourcesDrawer />);
    await screen.findByText("USR");
    fireEvent.change(screen.getByLabelText("Feed URL"), {
      target: { value: "https://new.example/rss.xml" },
    });
    fireEvent.change(screen.getByLabelText("Name (optional)"), {
      target: { value: "Desk" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add and test" }));
    await waitFor(() =>
      expect(api.addSource).toHaveBeenCalledWith("https://new.example/rss.xml", "Desk"),
    );
  });

  it("toggles a feed's enabled state through the switch", async () => {
    api.updateSource.mockResolvedValue({ ...source(), enabled: false });
    render(<SourcesDrawer />);
    const toggle = await screen.findByRole("switch", { name: "Enabled: feeds.example" });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.updateSource).toHaveBeenCalledWith("b1", { enabled: false }),
    );
  });

  it("tells the pane when a feed's enabled state changes, so the feed block reloads", async () => {
    api.updateSource.mockResolvedValue({ ...source(), enabled: false });
    const onChanged = vi.fn();
    render(<SourcesDrawer onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Enabled: feeds.example" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it("does not report a change when the update fails", async () => {
    api.updateSource.mockRejectedValue(new Error("not saved"));
    const onChanged = vi.fn();
    render(<SourcesDrawer onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Enabled: feeds.example" }));
    await waitFor(() => expect(api.updateSource).toHaveBeenCalled());
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("offers remove and edit only on user feeds, never on built-in ones", async () => {
    render(<SourcesDrawer />);
    await screen.findByText("USR");
    expect(screen.getByRole("button", { name: "Remove My wire" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit My wire" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove feeds.example" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit feeds.example" })).toBeNull();
  });

  it("tests one feed on demand", async () => {
    api.testSource.mockResolvedValue(source());
    render(<SourcesDrawer />);
    fireEvent.click(await screen.findByRole("button", { name: "Test feeds.example" }));
    await waitFor(() => expect(api.testSource).toHaveBeenCalledWith("b1"));
  });

  it("lists the latest items with their provenance and the note that Awareness is not merged", async () => {
    api.listSourceItems.mockResolvedValue({
      items: [
        {
          title: "Chip export rules tighten",
          link: "https://mine.example/9",
          summary: null,
          published_at: "2026-11-28T11:30:00+00:00",
          feed: "My wire",
          provenance: {
            kind: "user",
            label: "USR",
            source_id: "u1",
            source_name: "My wire",
            url: "https://mine.example/rss.xml",
          },
        },
      ],
      count: 1,
      sources: [],
      as_of: "2026-11-29T09:00:00+00:00",
      note: "Items from enabled feeds. Awareness stories in NI and TOP are not merged with these.",
    });
    render(<SourcesDrawer />);
    expect(
      await screen.findByRole("link", { name: "Chip export rules tighten" }),
    ).toHaveAttribute("href", "https://mine.example/9");
    expect(screen.getByText(/not merged with these/)).toBeInTheDocument();
  });

  it("never renders a feed item link that is not http or https as a clickable link", async () => {
    api.listSourceItems.mockResolvedValue({
      items: [
        {
          title: "Unsafe headline",
          link: "javascript:alert(1)",
          summary: null,
          published_at: null,
          feed: "My wire",
          provenance: { kind: "user", label: "USR", source_id: "u1", source_name: "My wire", url: "https://mine.example/rss.xml" },
        },
      ],
      count: 1,
      sources: [],
      as_of: "2026-11-29T09:00:00+00:00",
      note: "n",
    });
    render(<SourcesDrawer />);
    expect(await screen.findByText("Unsafe headline")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Unsafe headline" })).not.toBeInTheDocument();
  });

  it("says when no feed is enabled rather than showing an empty list silently", async () => {
    api.listSourceItems.mockResolvedValue(emptyItems);
    render(<SourcesDrawer />);
    expect(await screen.findByText(/No feed is enabled/)).toBeInTheDocument();
  });

  it("names a failed registry load instead of an empty drawer", async () => {
    api.listSources.mockRejectedValue(new Error("sidecar down"));
    render(<SourcesDrawer />);
    expect(
      await screen.findByText(/Sources could not be loaded: sidecar down/),
    ).toBeInTheDocument();
  });
});
