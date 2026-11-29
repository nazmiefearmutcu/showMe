import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecarFetch = vi.hoisted(() => vi.fn());

vi.mock("@/lib/sidecar", () => ({ sidecarFetch }));

import {
  addSource,
  listSourceItems,
  probeSource,
  sourceErrorText,
  updateSource,
} from "./news-sources";

beforeEach(() => {
  sidecarFetch.mockReset();
  sidecarFetch.mockResolvedValue({});
});

describe("news source client", () => {
  it("posts a new feed as JSON and leaves the name out when it is blank", async () => {
    sidecarFetch.mockResolvedValue({ item: { source_id: "u1" } });
    await addSource("https://mine.example/rss.xml", "   ");
    const [path, init] = sidecarFetch.mock.calls[0];
    expect(path).toBe("/api/news/sources");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ url: "https://mine.example/rss.xml" });
  });

  it("sends only the changed fields when a feed is edited", async () => {
    await updateSource("u1 with space", { enabled: false });
    const [path, init] = sidecarFetch.mock.calls[0];
    expect(path).toBe("/api/news/sources/u1%20with%20space");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ enabled: false });
  });

  it("returns the probe object from the probe route", async () => {
    sidecarFetch.mockResolvedValue({
      probe: { url: "https://a.example/x", ok: true, items: 1 },
    });
    const probe = await probeSource("https://a.example/x");
    expect(probe.ok).toBe(true);
    expect(sidecarFetch.mock.calls[0][0]).toBe("/api/news/sources/probe");
  });

  it("clamps the items limit to the backend range", async () => {
    await listSourceItems(500);
    expect(sidecarFetch.mock.calls[0][0]).toBe("/api/news/sources/items?limit=200");
    await listSourceItems(0);
    expect(sidecarFetch.mock.calls[1][0]).toBe("/api/news/sources/items?limit=1");
  });

  it("shows the backend reason, or a generic line for a non-error value", () => {
    expect(sourceErrorText(new Error("feed not added: HTTP 404"))).toBe(
      "feed not added: HTTP 404",
    );
    expect(sourceErrorText("boom")).toBe("The request failed.");
    expect(sourceErrorText(new Error(""))).toBe("The request failed.");
  });
});
