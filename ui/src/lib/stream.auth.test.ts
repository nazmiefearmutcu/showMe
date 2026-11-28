import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSidecarAuthToken } from "./sidecar";
import { subscribeQuote, type StreamHandle, type StreamOpts } from "./stream";
import { useToastStore } from "./toast";

vi.mock("./sidecar", () => ({
  loadSidecarAuthToken: vi.fn(),
  sidecarWsUrl: () => "ws://127.0.0.1:8765",
}));

class MockSocket {
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  close = vi.fn(() => {
    this.readyState = 3;
    this.onclose?.();
  });

  constructor(
    public url: string,
    public protocols?: string | string[],
  ) {}
}

let sockets: MockSocket[];
let handles: StreamHandle[];
let construct: ReturnType<typeof vi.fn>;
const loadToken = vi.mocked(loadSidecarAuthToken);

function subscribe(opts: Partial<StreamOpts> = {}, symbol = "AAPL") {
  const handle = subscribeQuote(symbol, { onTick: vi.fn(), ...opts });
  handles.push(handle);
  return handle;
}

function deferredToken() {
  let resolve!: (token: string | null) => void;
  const promise = new Promise<string | null>((done) => {
    resolve = done;
  });
  loadToken.mockReturnValueOnce(promise);
  return resolve;
}

function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  handles = [];
  loadToken.mockReset().mockResolvedValue("native-secret");
  construct = vi.fn(function (url: string, protocols?: string | string[]) {
    const socket = new MockSocket(url, protocols);
    sockets.push(socket);
    return socket;
  });
  vi.stubGlobal("WebSocket", construct);
  setVisibility("visible");
});

afterEach(() => {
  handles.forEach((handle) => handle.close());
  useToastStore.getState().clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("subscribeQuote authenticated connection lifecycle", () => {
  it("returns a synchronous handle and authenticates with a subprotocol", async () => {
    const handle = subscribe({}, " btc/usdt ");
    expect(handle.close).toBeTypeOf("function");
    expect(sockets).toHaveLength(0);
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe("ws://127.0.0.1:8765/ws/quote/BTC%2FUSDT");
    expect(sockets[0].protocols).toEqual(["showme.token.native-secret"]);
    expect(sockets[0].url).not.toContain("native-secret");
  });

  it("connects in browser development when no token exists", async () => {
    loadToken.mockResolvedValueOnce(null);
    subscribe();
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].protocols).toBeUndefined();
  });

  it("does not create a socket after close while the token is pending", async () => {
    const resolve = deferredToken();
    const onStatus = vi.fn();
    const handle = subscribe({ onStatus });
    handle.close();
    resolve("late-secret");
    await Promise.resolve();
    expect(sockets).toHaveLength(0);
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not load authentication for a pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    subscribe({ signal: controller.signal });
    await Promise.resolve();
    expect(loadToken).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  it("cancels a pending auth invoke on abort and detaches its listener", async () => {
    const resolve = deferredToken();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    subscribe({ signal: controller.signal });
    controller.abort();
    resolve("late-secret");
    await Promise.resolve();
    expect(sockets).toHaveLength(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for visibility if the tab hides while loading authentication", async () => {
    const resolve = deferredToken();
    const onStatus = vi.fn();
    subscribe({ onStatus });
    setVisibility("hidden");
    resolve("native-secret");
    await Promise.resolve();
    expect(sockets).toHaveLength(0);
    expect(onStatus).toHaveBeenCalledWith("offline", "paused (tab hidden)");
    setVisibility("visible");
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(loadToken).toHaveBeenCalledTimes(2);
  });

  it("removes a hidden-tab resume listener when closed", async () => {
    setVisibility("hidden");
    const handle = subscribe();
    expect(loadToken).not.toHaveBeenCalled();
    handle.close();
    setVisibility("visible");
    await Promise.resolve();
    expect(loadToken).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  it("retries failed token loading without an unhandled rejection", async () => {
    loadToken.mockRejectedValueOnce(new Error("native invoke failed"));
    const onStatus = vi.fn();
    subscribe({ onStatus });
    await Promise.resolve();
    expect(onStatus).toHaveBeenCalledWith("error", "could not connect quote stream");
    expect(sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(loadToken).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
  });

  it("retries a WebSocket constructor error with bounded backoff", async () => {
    construct.mockImplementationOnce(() => {
      throw new Error("invalid protocol");
    });
    construct.mockImplementationOnce(() => {
      throw new Error("network unavailable");
    });
    subscribe();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(construct).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(construct).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(1);
    expect(loadToken).toHaveBeenCalledTimes(3);
  });

  it("reloads a rotated token on reconnect and ignores the retired socket", async () => {
    loadToken.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    const onStatus = vi.fn();
    const onTick = vi.fn();
    const handle = subscribe({ onStatus, onTick });
    await Promise.resolve();
    const first = sockets[0];
    first.onopen?.();
    handle.reconnect?.();
    // A duplicate close callback must not create an extra retry timer.
    const timers = vi.getTimerCount();
    first.onclose?.();
    expect(vi.getTimerCount()).toBe(timers);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].protocols).toEqual(["showme.token.second"]);
    onStatus.mockClear();
    first.onopen?.();
    first.onerror?.();
    first.onmessage?.({ data: JSON.stringify({ symbol: "AAPL", price: 1 }) });
    first.onclose?.();
    expect(onStatus).not.toHaveBeenCalled();
    expect(onTick).not.toHaveBeenCalled();
    sockets[1].onopen?.();
    sockets[1].onmessage?.({ data: JSON.stringify({ symbol: "AAPL", price: 2 }) });
    expect(onTick).toHaveBeenCalledWith({ symbol: "AAPL", price: 2 });
  });

  it("reconnects if a wedged socket throws while closing", async () => {
    const handle = subscribe();
    await Promise.resolve();
    sockets[0].close.mockImplementationOnce(() => {
      throw new Error("wedged");
    });
    handle.reconnect?.();
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
  });

  it("cancels a scheduled retry and ignores socket callbacks after close", async () => {
    const onStatus = vi.fn();
    const onTick = vi.fn();
    const handle = subscribe({ onStatus, onTick });
    await Promise.resolve();
    sockets[0].onclose?.();
    handle.close();
    onStatus.mockClear();
    sockets[0].onopen?.();
    sockets[0].onmessage?.({ data: "{}" });
    sockets[0].onerror?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loadToken).toHaveBeenCalledTimes(1);
    expect(onStatus).not.toHaveBeenCalled();
    expect(onTick).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
