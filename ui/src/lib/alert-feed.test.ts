import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecarFetch = vi.fn();
const invoke = vi.fn(
  async (_cmd: string, _args?: unknown): Promise<undefined> => undefined,
);
let inTauri = false;

vi.mock("./sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));
vi.mock("./tauri", () => ({
  invoke: (cmd: string, args?: unknown) => invoke(cmd, args),
  isInTauri: () => inTauri,
}));

import { noteClientAlertFire, parseFireTs, pollAlertFires } from "./alert-feed";
import { toastFor, toast, useToastStore } from "./toast";
import { useNotificationCenter } from "./notification-center";

const CURSOR = "showme.alert-feed.cursor";

function setBackground(background: boolean) {
  Object.defineProperty(document, "hasFocus", {
    configurable: true,
    value: () => !background,
  });
}

beforeEach(() => {
  localStorage.clear();
  sidecarFetch.mockReset();
  invoke.mockClear();
  inTauri = false;
  setBackground(false);
  useToastStore.getState().clear();
  useNotificationCenter.setState({
    items: [],
    switches: { alerts: true, fills: true, news: true, system: true },
    desktop: { alerts: true, fills: true, news: false, system: false },
  });
});

describe("toastFor", () => {
  it("tags every toast it raises with the category", () => {
    const alerts = toastFor("alerts");
    alerts.warn("Alert · AAPL", "price above 200");
    toast.info("Plain toast");
    const items = useNotificationCenter.getState().items;
    expect(items.find((i) => i.title === "Alert · AAPL")?.category).toBe("alerts");
    expect(items.find((i) => i.title === "Plain toast")?.category).toBe("system");
  });
});

describe("notify (history without a toast)", () => {
  it("records an item and shows no toast", () => {
    useNotificationCenter.getState().notify({
      tone: "warn",
      title: "Alert · MSFT",
      category: "alerts",
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(useNotificationCenter.getState().items[0].title).toBe("Alert · MSFT");
  });

  it("drops an entry whose category is switched off", () => {
    useNotificationCenter.getState().setSwitch("alerts", false);
    useNotificationCenter
      .getState()
      .notify({ tone: "warn", title: "x", category: "alerts" });
    expect(useNotificationCenter.getState().items).toHaveLength(0);
  });
});

describe("desktop notifications", () => {
  it("sends nothing outside the desktop shell", () => {
    setBackground(true);
    toastFor("alerts").warn("Alert", "body");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("sends when the window is in the background and the category is on", () => {
    inTauri = true;
    setBackground(true);
    toastFor("alerts").warn("Alert · AAPL", "above");
    expect(invoke).toHaveBeenCalledTimes(1);
    const [cmd, payload] = invoke.mock.calls[0] as unknown as [
      string,
      { args: Record<string, unknown> },
    ];
    expect(cmd).toBe("notify");
    expect(payload.args).toMatchObject({
      title: "Alert · AAPL",
      thread: "alerts",
      severity: "warn",
    });
  });

  it("stays silent while the window has focus", () => {
    inTauri = true;
    setBackground(false);
    toastFor("alerts").warn("Alert", "x");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("respects the per-category desktop switch", () => {
    inTauri = true;
    setBackground(true);
    toast.info("System chatter");
    expect(invoke).not.toHaveBeenCalled();
    useNotificationCenter.getState().setDesktop("system", true);
    toast.info("System chatter again");
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("pollAlertFires", () => {
  it("starts the cursor at now on first run and fetches nothing", async () => {
    const recorded = await pollAlertFires(Date.UTC(2026, 0, 2));
    expect(recorded).toBe(0);
    expect(sidecarFetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(CURSOR)).toBe("2026-01-02T00:00:00.000Z");
  });

  it("records each new fire once and advances the cursor to the newest", async () => {
    localStorage.setItem(CURSOR, "2026-01-01T00:00:00.000000+00:00");
    sidecarFetch.mockResolvedValue({
      fires: [
        {
          ts: "2026-01-01T00:05:00.123456+00:00",
          alert_id: "a1",
          condition: "AAPL.price > 200",
          context: { symbol: "AAPL", field: "price", op: ">", value: 201 },
        },
        {
          ts: "2026-01-01T00:09:00.000000+00:00",
          alert_id: "a2",
          condition: "MSFT.price < 100",
          context: {},
        },
      ],
    });
    const recorded = await pollAlertFires();
    expect(recorded).toBe(2);
    expect(sidecarFetch.mock.calls[0][0]).toContain("/api/alerts/fires?");
    expect(sidecarFetch.mock.calls[0][0]).toContain(
      "since=2026-01-01T00%3A00%3A00.000000%2B00%3A00",
    );
    expect(localStorage.getItem(CURSOR)).toBe("2026-01-01T00:09:00.000000+00:00");
    const titles = useNotificationCenter.getState().items.map((i) => i.title);
    expect(titles).toEqual(
      expect.arrayContaining(["Alert · AAPL", "Alert · MSFT.price < 100"]),
    );
    expect(
      useNotificationCenter.getState().items.every((i) => i.category === "alerts"),
    ).toBe(true);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("labels a test fire as a test in the history", async () => {
    localStorage.setItem(CURSOR, "2026-01-01T00:00:00.000000+00:00");
    sidecarFetch.mockResolvedValue({
      fires: [
        {
          ts: "2026-01-01T00:01:00.000000+00:00",
          alert_id: "a3",
          condition: "AAPL.price > 200",
          test: true,
          context: { symbol: "AAPL", test: true },
        },
      ],
    });
    await pollAlertFires();
    const titles = useNotificationCenter.getState().items.map((i) => i.title);
    expect(titles).toEqual(["Alert test · AAPL"]);
  });

  it("skips the backend copy of a fire the ALRT pane already recorded", async () => {
    localStorage.setItem(CURSOR, "2026-01-01T00:00:00.000000+00:00");
    noteClientAlertFire("dup-1");
    sidecarFetch.mockResolvedValue({
      fires: [
        {
          ts: "2026-01-01T00:02:00.000000+00:00",
          alert_id: "dup-1",
          condition: "AAPL.price > 200",
          context: { symbol: "AAPL" },
        },
        {
          ts: "2026-01-01T00:03:00.000000+00:00",
          alert_id: "other-1",
          condition: "MSFT.price < 100",
          context: { symbol: "MSFT" },
        },
      ],
    });
    const recorded = await pollAlertFires();
    expect(recorded).toBe(1);
    const titles = useNotificationCenter.getState().items.map((i) => i.title);
    expect(titles).toEqual(["Alert · MSFT"]);
    expect(localStorage.getItem(CURSOR)).toBe("2026-01-01T00:03:00.000000+00:00");
  });

  it("does not fetch while the alerts category is off, but moves the cursor past the gap", async () => {
    useNotificationCenter.getState().setSwitch("alerts", false);
    localStorage.setItem(CURSOR, "2026-01-01T00:00:00.000000+00:00");
    await pollAlertFires(Date.UTC(2026, 0, 3));
    expect(sidecarFetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(CURSOR)).toBe("2026-01-03T00:00:00.000Z");
  });

  it("keeps the cursor and records nothing when the sidecar is unreachable", async () => {
    localStorage.setItem(CURSOR, "2026-01-01T00:00:00.000000+00:00");
    sidecarFetch.mockRejectedValue(new Error("offline"));
    expect(await pollAlertFires()).toBe(0);
    expect(localStorage.getItem(CURSOR)).toBe("2026-01-01T00:00:00.000000+00:00");
  });

  it("sends a desktop notification for a fire only when the switch and background state allow it", async () => {
    inTauri = true;
    setBackground(true);
    useNotificationCenter.getState().setDesktop("alerts", false);
    localStorage.setItem(CURSOR, "2026-01-01T00:00:00.000000+00:00");
    sidecarFetch.mockResolvedValue({
      fires: [
        {
          ts: "2026-01-01T00:01:00.000000+00:00",
          alert_id: "a",
          condition: "X",
          context: {},
        },
      ],
    });
    await pollAlertFires();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("parseFireTs", () => {
  it("reads microsecond timestamps", () => {
    expect(parseFireTs("2026-01-01T00:00:01.123456+00:00", 0)).toBe(
      Date.UTC(2026, 0, 1, 0, 0, 1, 123),
    );
  });

  it("falls back when the value cannot be parsed", () => {
    expect(parseFireTs("not a date", 42)).toBe(42);
  });
});
