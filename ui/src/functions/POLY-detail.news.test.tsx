/**
 * POLY market detail: the NEWS button maps a market question to an NI topic
 * preset (NI takes presets, not free text) and remembers it for the News Index.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newsTopicForMarket, rememberNewsTopic } from "./POLY-detail";
import { TOPIC_PRESETS } from "./NI";

describe("newsTopicForMarket", () => {
  it("maps a crypto question to the CRYPTO preset", () => {
    expect(newsTopicForMarket("Will Bitcoin hit $100,000 in 2026?")).toEqual({
      topic: "CRYPTO",
      matched: true,
    });
  });

  it("maps a rates question to the FED preset", () => {
    expect(newsTopicForMarket("Will the Fed cut rates by December 2026?")).toEqual({
      topic: "FED",
      matched: true,
    });
  });

  it("maps a geopolitical question to WAR", () => {
    expect(newsTopicForMarket("Will the ceasefire hold through March?")).toEqual({
      topic: "WAR",
      matched: true,
    });
  });

  it("falls back to MACRO and says it did not match", () => {
    expect(newsTopicForMarket("Will it snow in Ankara?")).toEqual({
      topic: "MACRO",
      matched: false,
    });
    expect(newsTopicForMarket("")).toEqual({ topic: "MACRO", matched: false });
    expect(newsTopicForMarket(null)).toEqual({ topic: "MACRO", matched: false });
  });

  it("only returns presets the News Index offers", () => {
    const presets = new Set(TOPIC_PRESETS);
    for (const q of [
      "bitcoin",
      "fed rates",
      "war",
      "oil prices",
      "nvidia chips",
      "apple tech",
      "earnings",
      "ipo",
      "merger",
      "bank",
    ]) {
      expect(presets.has(newsTopicForMarket(q).topic)).toBe(true);
    }
  });

  it("does not match a substring inside a longer word", () => {
    expect(newsTopicForMarket("Will Warren win?").topic).toBe("MACRO");
  });
});

describe("rememberNewsTopic", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    window.localStorage.clear();
  });

  it("stores the preset under the key the News Index control reads", () => {
    rememberNewsTopic("CRYPTO");
    expect(window.localStorage.getItem("aw.ni.topic")).toBe("CRYPTO");
  });
});
