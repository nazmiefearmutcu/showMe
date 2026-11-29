import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedGeoMap, FeedGeoPanel } from "./FeedGeoMap";
import type { NewsRow } from "./news-types";

afterEach(() => cleanup());

function row(over: Partial<NewsRow> & { id: string }): NewsRow {
  return {
    title: `Headline ${over.id}`,
    url: `https://news.example/${over.id}`,
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-28T10:00:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "premium",
    quality_score: 90,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
    ...over,
  } as NewsRow;
}

describe("FeedGeoMap", () => {
  it("states the located share and the source, and never plots a guessed location", () => {
    render(
      <FeedGeoMap
        rows={[
          row({ id: "1", countries: ["US"], sentiment_score: 0.5 }),
          row({ id: "2", countries: [] }),
          row({ id: "3", countries: [] }),
          row({ id: "4", countries: [] }),
        ]}
        windowLabel="48h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    expect(screen.getByText(/Located 1 of 4 stories \(25%\)/)).toBeInTheDocument();
    expect(screen.getByText(/not placed/)).toBeInTheDocument();
    expect(screen.getByText("Source: Awareness news, loaded stories")).toBeInTheDocument();
  });

  it("filters through the place buttons, which carry the count and the tone", () => {
    const onFilter = vi.fn();
    render(
      <FeedGeoMap
        rows={[
          row({ id: "1", countries: ["DE"], sentiment_score: -0.4 }),
          row({ id: "2", countries: ["DE"], sentiment_score: -0.2 }),
        ]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={onFilter}
      />,
    );
    const place = screen.getByRole("button", { name: /Germany 2/ });
    expect(place).toHaveTextContent("-0.30");
    fireEvent.click(place);
    expect(onFilter).toHaveBeenCalledWith("DE", "Germany");
  });

  it("marks the active place as pressed", () => {
    render(
      <FeedGeoMap
        rows={[row({ id: "1", countries: ["JP"] })]}
        windowLabel="24h window"
        activeEntity="JP"
        onFilter={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: /Japan/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("says why nothing is plotted when no story is located", () => {
    render(
      <FeedGeoMap
        rows={[row({ id: "1" })]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    expect(screen.getByText(/names a country or carries coordinates/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Germany|Japan|United/ })).toBeNull();
  });
});

describe("FeedGeoPanel", () => {
  it("is collapsed by default and its label carries the located count before it opens", () => {
    render(
      <FeedGeoPanel
        rows={[row({ id: "1", countries: ["US"] }), row({ id: "2", countries: [] })]}
        windowLabel="48h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    const toggle = screen.getByRole("button", { name: /Where the stories are/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("1 of 2 located (50%), 48h window");
    expect(screen.queryByTestId("feed-geo")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("feed-geo")).toBeInTheDocument();
  });

  it("reports zero located of zero, not a percentage, when no stories are loaded", () => {
    render(
      <FeedGeoPanel
        rows={[]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: /Where the stories are/ })).toHaveTextContent(
      "0 of 0 located (—), 24h window",
    );
  });
});
