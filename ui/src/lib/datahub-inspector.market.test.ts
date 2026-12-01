import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { subscribeQuoteMultiplexed, __resetMultiplexForTests } from "./market-data";
import { resetDataHubInspector, snapshotDataHub } from "./datahub-inspector";
import type { StreamOpts } from "./stream";
import type { subscribeQuote } from "./stream";

interface FakeUpstream {
  symbol: string;
  opts: StreamOpts;
  closed: boolean;
}

let upstreams: FakeUpstream[] = [];

// Test double for the low-level socket helper: records what the multiplexer hands it.
function fakeSubscriber(symbol: string, opts: StreamOpts) {
  const up: FakeUpstream = { symbol, opts, closed: false };
  upstreams.push(up);
  return {
    close: () => {
      up.closed = true;
    },
  };
}
const subscriber = fakeSubscriber as unknown as typeof subscribeQuote;

function row(topic: string) {
  const found = snapshotDataHub().find((r) => r.topic === topic);
  if (!found) throw new Error(`no row for ${topic}`);
  return found;
}

beforeEach(() => {
  upstreams = [];
  __resetMultiplexForTests();
  resetDataHubInspector();
});

afterEach(() => {
  __resetMultiplexForTests();
  resetDataHubInspector();
});

describe("multiplexer reports into the data-hub inspector", () => {
  it("shares one upstream, counts listeners and publishes, and clears subscribers on the last close", () => {
    const noop = () => undefined;
    const a = subscribeQuoteMultiplexed("aapl", {
      onTick: noop,
      onTransportState: noop,
      subscriber,
    });
    const b = subscribeQuoteMultiplexed("AAPL", {
      onTick: noop,
      onTransportState: noop,
      subscriber,
    });
    expect(upstreams.length).toBe(1);
    expect(row("quote:AAPL").subscribers).toBe(2);

    upstreams[0]?.opts.onStatus?.("live");
    upstreams[0]?.opts.onTick({
      symbol: "AAPL",
      price: 190,
      change_pct: 1,
      ts: Date.now(),
      source: "test",
    });
    expect(row("quote:AAPL").state).toBe("push");
    expect(row("quote:AAPL").publishes).toBe(1);
    expect(row("quote:AAPL").lastPublishAt).not.toBeNull();

    a.close();
    expect(row("quote:AAPL").subscribers).toBe(1);
    b.close();
    expect(row("quote:AAPL").subscribers).toBe(0);
    expect(row("quote:AAPL").state).toBe("idle");
    expect(upstreams[0]?.closed).toBe(true);
  });

  it("keeps the transport error and its message after the socket reports one", () => {
    const noop = () => undefined;
    subscribeQuoteMultiplexed("MSFT", { onTick: noop, onTransportState: noop, subscriber });
    upstreams[0]?.opts.onStatus?.("error", "protocol error: unparsable frame");
    const r = row("quote:MSFT");
    expect(r.state).toBe("error");
    expect(r.errors).toBe(1);
    expect(r.lastError?.message).toBe("protocol error: unparsable frame");
  });
});
