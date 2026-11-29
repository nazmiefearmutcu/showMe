import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedLoadMore } from "./FeedControls";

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
