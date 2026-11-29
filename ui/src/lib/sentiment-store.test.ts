import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MARKET_GAUGE_PATH,
  isGaugeStale,
  parseMarketGauge,
  useSentimentStore,
} from "./sentiment-store";

vi.mock("./sidecar", () => ({ sidecarFetch: vi.fn() }));
import { sidecarFetch } from "./sidecar";
const mock = sidecarFetch as ReturnType<typeof vi.fn>;

const OK_BODY = {
  ok: true,
  score: 22.4,
  rating: "Extreme Fear",
  as_of: "2026-11-06T23:59:00Z",
  previous_close: 20.2,
  source: "CNN Fear & Greed via Awareness",
};

beforeEach(() => {
  useSentimentStore.setState({
    gauge: null,
    unavailableReason: null,
    unavailableRegime: null,
    loading: false,
    error: null,
    lastUpdated: null,
    _inflight: null,
  });
  mock.mockReset();
});

describe("parseMarketGauge", () => {
  it("accepts a well-formed ok answer", () => {
    const parsed = parseMarketGauge(OK_BODY);
    expect("gauge" in parsed && parsed.gauge.score).toBe(22.4);
    expect("gauge" in parsed && parsed.gauge.previous_close).toBe(20.2);
  });

  it("returns the backend reason verbatim for ok:false", () => {
    expect(parseMarketGauge({ ok: false, reason: "awareness down: ECONNREFUSED" })).toEqual(
      {
        reason: "awareness down: ECONNREFUSED",
        regime: null,
      },
    );
  });

  it("never yields a score for ok:false without a reason", () => {
    expect(parseMarketGauge({ ok: false })).toEqual({
      reason: "Market gauge unavailable",
      regime: null,
    });
    expect(parseMarketGauge(null)).toEqual({ reason: "Market gauge unavailable", regime: null });
  });

  it("keeps the regime object of an ok:false answer so its own reason can show", () => {
    const parsed = parseMarketGauge({
      ok: false,
      reason: "awareness down",
      regime: { ok: false, reason: "regime: sentiment.market dataset stale" },
    });
    expect("gauge" in parsed).toBe(false);
    if ("gauge" in parsed) throw new Error("expected a refusal");
    expect(parsed.reason).toBe("awareness down");
    expect(parsed.regime).toEqual({
      ok: false,
      reason: "regime: sentiment.market dataset stale",
    });
  });

  it("rejects an ok answer whose score is out of range or missing", () => {
    expect("reason" in parseMarketGauge({ ...OK_BODY, score: 140 })).toBe(true);
    expect("reason" in parseMarketGauge({ ...OK_BODY, score: null })).toBe(true);
    expect("reason" in parseMarketGauge({ ...OK_BODY, score: Number.NaN })).toBe(true);
  });

  it("rejects an ok answer without a parseable timestamp", () => {
    expect("reason" in parseMarketGauge({ ...OK_BODY, as_of: "yesterday-ish" })).toBe(true);
  });
});

describe("parseMarketGauge F6 fields (M-6, M-7)", () => {
  it("carries the provider flag, the provider status and the crypto reading", () => {
    const parsed = parseMarketGauge({
      ...OK_BODY,
      stale: true,
      provider_status: {
        provider: "sent.cnn_fng",
        status: "degraded",
        last_error: "HTTP 503",
      },
      crypto_score: 28,
      crypto_rating: "Fear",
    });
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.stale).toBe(true);
    expect(parsed.gauge.providerStatus).toEqual({
      provider: "sent.cnn_fng",
      status: "degraded",
      last_error: "HTTP 503",
    });
    expect(parsed.gauge.cryptoScore).toBe(28);
    expect(parsed.gauge.cryptoRating).toBe("Fear");
  });

  it("defaults to not stale and no crypto when the route omits them", () => {
    const parsed = parseMarketGauge(OK_BODY);
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.stale).toBe(false);
    expect(parsed.gauge.providerStatus).toBeNull();
    expect(parsed.gauge.cryptoScore).toBeNull();
    expect(parsed.gauge.cryptoRating).toBeNull();
  });
});

describe("isGaugeStale", () => {
  it("flags readings older than 36 h", () => {
    const now = Date.parse("2026-11-08T12:00:00Z");
    expect(isGaugeStale("2026-11-06T11:59:00Z", now)).toBe(true);
    expect(isGaugeStale("2026-11-07T13:00:00Z", now)).toBe(false);
  });
});

describe("sentiment-store.refresh", () => {
  it("fetches the market-gauge route and stores the reading", async () => {
    mock.mockResolvedValueOnce(OK_BODY);
    await useSentimentStore.getState().refresh();
    expect(mock.mock.calls[0][0]).toBe(MARKET_GAUGE_PATH);
    const s = useSentimentStore.getState();
    expect(s.gauge?.score).toBe(22.4);
    expect(s.gauge?.rating).toBe("Extreme Fear");
    expect(s.unavailableReason).toBeNull();
    expect(s.error).toBeNull();
    expect(s.loading).toBe(false);
    expect(s.lastUpdated).toBeInstanceOf(Date);
  });

  it("ok:false clears any number and surfaces the reason", async () => {
    mock.mockResolvedValueOnce(OK_BODY);
    await useSentimentStore.getState().refresh();
    mock.mockResolvedValueOnce({ ok: false, reason: "awareness down" });
    await useSentimentStore.getState().refresh();
    const s = useSentimentStore.getState();
    expect(s.gauge).toBeNull();
    expect(s.unavailableReason).toBe("awareness down");
  });

  it("transport failure keeps the last good reading and sets error", async () => {
    mock.mockResolvedValueOnce(OK_BODY);
    await useSentimentStore.getState().refresh();
    mock.mockRejectedValueOnce(new Error("sidecar offline"));
    await useSentimentStore.getState().refresh();
    const s = useSentimentStore.getState();
    expect(s.error).toBe("sidecar offline");
    expect(s.gauge?.score).toBe(22.4);
    expect(s.loading).toBe(false);
  });

  it("a newer refresh aborts the older one and its answer is dropped", async () => {
    let firstResolve!: (v: unknown) => void;
    mock.mockReturnValueOnce(new Promise((res) => (firstResolve = res)));
    mock.mockResolvedValueOnce({ ...OK_BODY, score: 80 });

    const p1 = useSentimentStore.getState().refresh();
    const firstController = useSentimentStore.getState()._inflight;
    expect(firstController).not.toBeNull();

    const p2 = useSentimentStore.getState().refresh();
    expect(firstController!.signal.aborted).toBe(true);

    firstResolve({ ...OK_BODY, score: 5 });
    await Promise.all([p1, p2]);
    expect(useSentimentStore.getState().gauge?.score).toBe(80);
  });
});

describe("parseMarketGauge regime (Awareness regime key)", () => {
  const REGIME_OK = {
    ok: true,
    score: 20.5,
    label: "fear",
    components_used: 9,
    components_total: 9,
    crypto: {
      BTC: { score: 37.5, label: "fear" },
      ETH: { score: 41, label: "neutral" },
    },
    source: "Awareness regime",
    generated_at: "2026-11-29T01:59:59Z",
    notes: ["one note"],
  };

  it("keeps an ok regime from the response", () => {
    const parsed = parseMarketGauge({ ...OK_BODY, regime: REGIME_OK });
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.regime).toEqual({
      ok: true,
      score: 20.5,
      label: "fear",
      components_used: 9,
      components_total: 9,
      crypto: {
        BTC: { score: 37.5, label: "fear" },
        ETH: { score: 41, label: "neutral" },
      },
      source: "Awareness regime",
      generated_at: "2026-11-29T01:59:59Z",
      notes: ["one note"],
    });
  });

  it("keeps the backend reason for a regime that is not ok", () => {
    const parsed = parseMarketGauge({
      ...OK_BODY,
      regime: { ok: false, reason: "regime: sentiment.market dataset stale" },
    });
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.regime).toEqual({
      ok: false,
      reason: "regime: sentiment.market dataset stale",
    });
  });

  it("is null when the route has no regime key", () => {
    const parsed = parseMarketGauge(OK_BODY);
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.regime).toBeNull();
  });

  it("treats an ok regime without a valid score as not ok, never as a value", () => {
    const parsed = parseMarketGauge({ ...OK_BODY, regime: { ok: true, score: 140 } });
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.regime).toEqual({ ok: false, reason: null });
  });

  it("invents no reason for a regime with no valid score and no reason", () => {
    const parsed = parseMarketGauge({ ...OK_BODY, regime: { ok: true, score: Number.NaN } });
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.regime).toEqual({ ok: false, reason: null });
  });

  it("keeps the backend reason when a regime has no valid score", () => {
    const parsed = parseMarketGauge({
      ...OK_BODY,
      regime: { ok: true, score: null, reason: "regime: no components" },
    });
    if (!("gauge" in parsed)) throw new Error("expected a gauge");
    expect(parsed.gauge.regime).toEqual({ ok: false, reason: "regime: no components" });
  });
});

describe("sentiment-store.refresh keeps the regime of a refused gauge", () => {
  it("stores the regime of an ok:false answer and clears the gauge", async () => {
    mock.mockResolvedValueOnce(OK_BODY);
    await useSentimentStore.getState().refresh();
    mock.mockResolvedValueOnce({
      ok: false,
      reason: "awareness down",
      regime: { ok: false, reason: "regime: sentiment.market dataset stale" },
    });
    await useSentimentStore.getState().refresh();
    const s = useSentimentStore.getState();
    expect(s.gauge).toBeNull();
    expect(s.unavailableReason).toBe("awareness down");
    expect(s.unavailableRegime).toEqual({
      ok: false,
      reason: "regime: sentiment.market dataset stale",
    });
  });

  it("clears the kept regime when a later answer is ok", async () => {
    mock.mockResolvedValueOnce({ ok: false, reason: "down", regime: { ok: false, reason: "x" } });
    await useSentimentStore.getState().refresh();
    mock.mockResolvedValueOnce(OK_BODY);
    await useSentimentStore.getState().refresh();
    expect(useSentimentStore.getState().unavailableRegime).toBeNull();
  });
});
