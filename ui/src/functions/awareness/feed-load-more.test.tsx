import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedLoadMore, loadedCountLabel } from "./FeedControls";

type Callback = (entries: Array<{ isIntersecting: boolean }>) => void;

let observed: Callback[] = [];
let disconnects = 0;

class FakeObserver {
  constructor(cb: Callback) {
    observed.push(cb);
  }
  observe() {}
  disconnect() {
    disconnects += 1;
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
}

beforeEach(() => {
  observed = [];
  disconnects = 0;
  vi.stubGlobal("IntersectionObserver", FakeObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("FeedLoadMore near-bottom trigger", () => {
  it("raises the limit when the sentinel comes near the viewport", () => {
    const onMore = vi.fn();
    render(<FeedLoadMore loaded={50} limit={50} onMore={onMore} />);
    expect(observed).toHaveLength(1);
    observed[0]([{ isIntersecting: false }]);
    expect(onMore).not.toHaveBeenCalled();
    observed[0]([{ isIntersecting: true }]);
    expect(onMore).toHaveBeenCalledTimes(1);
  });

  it("keeps the Load button as the keyboard path", () => {
    const onMore = vi.fn();
    render(<FeedLoadMore loaded={50} limit={50} onMore={onMore} />);
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    expect(onMore).toHaveBeenCalledTimes(1);
  });

  it("does not observe a short page, which is complete for the window", () => {
    render(<FeedLoadMore loaded={12} limit={50} onMore={() => undefined} />);
    expect(observed).toHaveLength(0);
    expect(screen.getByText("All 12 stories for this window loaded.")).toBeTruthy();
  });

  it("stops at the row maximum and says so", () => {
    render(<FeedLoadMore loaded={200} limit={200} onMore={() => undefined} />);
    expect(observed).toHaveLength(0);
    expect(screen.getByText(/200 row maximum/)).toBeTruthy();
  });

  it("disconnects when the page is no longer full", () => {
    const { rerender } = render(
      <FeedLoadMore loaded={50} limit={50} onMore={() => undefined} />,
    );
    rerender(<FeedLoadMore loaded={12} limit={50} onMore={() => undefined} />);
    expect(disconnects).toBeGreaterThanOrEqual(1);
  });

  it("works without IntersectionObserver (button only)", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    render(<FeedLoadMore loaded={50} limit={50} onMore={() => undefined} />);
    expect(screen.getByRole("button", { name: "Load 50 more" })).toBeTruthy();
  });
});

describe("FeedLoadMore while a larger page loads", () => {
  it("keeps the old count visible, says more is loading, and offers no second trigger", () => {
    const onMore = vi.fn();
    render(<FeedLoadMore loaded={50} limit={100} onMore={onMore} loading />);
    expect(screen.getByRole("status").textContent).toContain("Showing 50. Loading more");
    expect(screen.queryByRole("button", { name: /more/ })).toBeNull();
    expect(observed).toHaveLength(0);
    expect(onMore).not.toHaveBeenCalled();
  });

  it("does not claim the window is complete while the next page is in flight", () => {
    render(<FeedLoadMore loaded={50} limit={100} onMore={() => undefined} loading />);
    expect(screen.queryByText(/All 50 stories/)).toBeNull();
    expect(screen.queryByText(/row maximum/)).toBeNull();
  });
});

describe("FeedLoadMore loaded count", () => {
  it("shows loaded of total when the provider reports a total larger than the loaded rows", () => {
    render(<FeedLoadMore loaded={50} limit={50} total={340} onMore={() => undefined} />);
    expect(screen.getByText(/Showing 50 of 340\./)).toBeTruthy();
  });

  it("shows only the loaded count when no total is reported", () => {
    render(<FeedLoadMore loaded={50} limit={50} total={null} onMore={() => undefined} />);
    expect(screen.getByText(/Showing 50\./)).toBeTruthy();
    expect(screen.queryByText(/ of /)).toBeNull();
  });

  it("never shows a total that is not larger than the loaded rows", () => {
    expect(loadedCountLabel(50, 50)).toBe("50");
    expect(loadedCountLabel(50, 10)).toBe("50");
    expect(loadedCountLabel(50, Number.NaN)).toBe("50");
    expect(loadedCountLabel(50, 340)).toBe("50 of 340");
  });
});
