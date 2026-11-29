import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedGeoMap } from "./FeedGeoMap";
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
        onCountry={() => undefined}
      />,
    );
    expect(screen.getByText(/Located 1 of 4 stories \(25%\)/)).toBeInTheDocument();
    expect(screen.getByText(/not placed/)).toBeInTheDocument();
    expect(screen.getByText("Source: Awareness news, loaded stories")).toBeInTheDocument();
  });

  it("filters through the place buttons, which carry the count and the tone", () => {
    const onCountry = vi.fn();
    render(
      <FeedGeoMap
        rows={[
          row({ id: "1", countries: ["DE"], sentiment_score: -0.4 }),
          row({ id: "2", countries: ["DE"], sentiment_score: -0.2 }),
        ]}
        windowLabel="24h window"
        activeEntity={null}
        onCountry={onCountry}
      />,
    );
    const place = screen.getByRole("button", { name: /Germany 2/ });
    expect(place).toHaveTextContent("-0.30");
    fireEvent.click(place);
    expect(onCountry).toHaveBeenCalledWith("DE", "Germany");
  });

  it("marks the active place as pressed", () => {
    render(
      <FeedGeoMap
        rows={[row({ id: "1", countries: ["JP"] })]}
        windowLabel="24h window"
        activeEntity="JP"
        onCountry={() => undefined}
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
        onCountry={() => undefined}
      />,
    );
    expect(screen.getByText(/names a country or carries coordinates/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Germany|Japan|United/ })).toBeNull();
  });
});
