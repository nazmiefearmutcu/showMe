import { describe, expect, it } from "vitest";
import {
  categoriesOf,
  categoryLabel,
  columnFromPath,
  csvTable,
  defaultParamsText,
  draftsFromFields,
  filterChannels,
  filterConnectors,
  fmtCell,
  formatAgeMs,
  keyLabel,
  mappingFromDrafts,
  parseParams,
  canClone,
  canTest,
  isSwitchedOn,
  reasonLine,
  rowStatusWord,
  statusWord,
  type ConnectorRow,
  type HubChannel,
} from "./CONX-model";

function row(partial: Partial<ConnectorRow> & { id: string; name: string }): ConnectorRow {
  return {
    category: "crypto",
    origin: "data_sources",
    key_required: false,
    key_env: null,
    key_present: null,
    rate_limit: null,
    supported_kinds: [],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: false,
    endpoints: [],
    status: "not_observed",
    ...partial,
  };
}

describe("statusWord", () => {
  it("names every backend status and never maps a missing key to a failure", () => {
    expect(statusWord("no_key")).toEqual({ label: "Key missing", tone: "warn" });
    expect(statusWord("provider_unavailable").tone).toBe("negative");
    expect(statusWord("ready").label).toBe("Ready");
    expect(statusWord(undefined).label).toBe("Unknown");
    expect(statusWord("some_new_state").label).toBe("some new state");
  });
});

describe("reasonLine", () => {
  it("names the missing key variable", () => {
    expect(reasonLine({ status: "key_missing", key_env: "FRED_API_KEY" })).toBe(
      "Set FRED_API_KEY to use this connector.",
    );
  });
  it("prefers the backend reason when present", () => {
    expect(
      reasonLine({ status: "provider_unavailable", reason: "HTTP 503 from CoinGecko" }),
    ).toBe("HTTP 503 from CoinGecko");
  });
});

describe("filterConnectors", () => {
  const rows = [
    row({
      id: "crypto/coingecko",
      name: "coingecko",
      status: "ready",
      supported_kinds: ["QUOTE"],
    }),
    row({
      id: "macro/fred",
      name: "fred",
      category: "macro",
      key_required: true,
      key_present: false,
      status: "no_key",
    }),
    row({ id: "news/gdelt", name: "gdelt", category: "news", status: "error" }),
  ];

  it("matches name, category and supported kind case-insensitively", () => {
    expect(filterConnectors(rows, { query: "GECKO" }).map((r) => r.id)).toEqual([
      "crypto/coingecko",
    ]);
    expect(filterConnectors(rows, { query: "macro" }).map((r) => r.id)).toEqual([
      "macro/fred",
    ]);
    expect(filterConnectors(rows, { query: "quote" }).map((r) => r.id)).toEqual([
      "crypto/coingecko",
    ]);
  });

  it("combines category and status filters", () => {
    expect(
      filterConnectors(rows, { category: "news", status: "error" }).map((r) => r.id),
    ).toEqual(["news/gdelt"]);
    expect(filterConnectors(rows, { status: "no_key" }).map((r) => r.id)).toEqual([
      "macro/fred",
    ]);
    expect(filterConnectors(rows, {})).toHaveLength(3);
  });

  it("lists categories sorted and unique", () => {
    expect(categoriesOf(rows)).toEqual(["crypto", "macro", "news"]);
  });
});

describe("keyLabel", () => {
  it("separates keyless, key set, missing and unknown", () => {
    expect(keyLabel({ key_required: false, key_present: null, key_env: null })).toBe(
      "No key",
    );
    expect(keyLabel({ key_required: true, key_present: true, key_env: "X" })).toBe(
      "Key set",
    );
    expect(
      keyLabel({ key_required: true, key_present: false, key_env: "FRED_API_KEY" }),
    ).toBe("Needs FRED_API_KEY");
    expect(keyLabel({ key_required: null, key_present: null, key_env: null })).toBe(
      "Unknown",
    );
  });
});

describe("parseParams", () => {
  it("treats empty text as no overrides", () => {
    expect(parseParams("   ")).toEqual({ ok: true, value: {} });
  });
  it("accepts a JSON object only", () => {
    expect(parseParams('{"query":"btc"}')).toEqual({ ok: true, value: { query: "btc" } });
    expect(parseParams("[1,2]").ok).toBe(false);
    expect(parseParams("not json").ok).toBe(false);
  });
});

describe("defaultParamsText", () => {
  it("renders the documented defaults or an empty object", () => {
    expect(defaultParamsText(undefined)).toBe("{}");
    expect(
      defaultParamsText({
        id: "a",
        label: "A",
        doc: "",
        needs_key: false,
        params: { ids: "bitcoin" },
      }),
    ).toContain('"ids": "bitcoin"');
  });
});

describe("fmtCell", () => {
  it("shows gaps as a dash and never as zero", () => {
    expect(fmtCell(null)).toBe("—");
    expect(fmtCell(undefined)).toBe("—");
    expect(fmtCell("")).toBe("—");
    expect(fmtCell(0)).toBe("0");
    expect(fmtCell(Number.NaN)).toBe("—");
    expect(fmtCell(true)).toBe("true");
  });
});

describe("csvTable", () => {
  it("keeps the column order and writes a gap as null", () => {
    const { header, body } = csvTable(["a", "b"], [{ a: 1, b: null }, { a: 2 }]);
    expect(header).toEqual(["a", "b"]);
    expect(body).toEqual([
      [1, null],
      [2, null],
    ]);
  });

  it("writes an object or list cell as JSON text, never as [object Object]", () => {
    const { body } = csvTable(["a", "b"], [{ a: { usd: 1 }, b: [1, 2] }]);
    expect(body).toEqual([['{"usd":1}', "[1,2]"]]);
  });

  it("never throws on a channel without a topic when filtering", () => {
    const channels = [{ topic: null, status: "live" }, { topic: "BTCUSDT" }] as unknown as HubChannel[];
    expect(filterChannels(channels, "btc").map((c) => c.topic)).toEqual(["BTCUSDT"]);
  });
});

describe("mapping drafts", () => {
  it("builds unique column names from the last two path parts", () => {
    const drafts = draftsFromFields([
      { path: "data.price", type: "number" },
      { path: "quote.price", type: "number" },
      { path: "weird", type: "unknown" },
    ]);
    expect(drafts.map((d) => d.column)).toEqual(["data_price", "quote_price", "weird"]);
    expect(drafts[2].type).toBe("text");
    expect(columnFromPath("a.b.c")).toBe("b_c");
  });

  it("rejects an empty selection, a blank name and a duplicate name", () => {
    const base = draftsFromFields([
      { path: "x", type: "text" },
      { path: "y", type: "text" },
    ]);
    expect(mappingFromDrafts(base.map((d) => ({ ...d, enabled: false }))).ok).toBe(false);
    expect(mappingFromDrafts([{ ...base[0], column: " " }]).ok).toBe(false);
    const dup = mappingFromDrafts([
      { ...base[0], column: "same" },
      { ...base[1], column: "same" },
    ]);
    expect(dup).toEqual({ ok: false, error: 'Column name "same" is used twice.' });
  });

  it("emits only enabled fields as the backend mapping", () => {
    const base = draftsFromFields([
      { path: "x", type: "number" },
      { path: "y", type: "text" },
    ]);
    const out = mappingFromDrafts([
      { ...base[0], enabled: true },
      { ...base[1], enabled: false },
    ]);
    expect(out).toEqual({ ok: true, value: [{ column: "x", path: "x", type: "number" }] });
  });
});

describe("hub helpers", () => {
  const channels: HubChannel[] = [
    {
      topic: "btcusdt",
      subscribers: 2,
      status: "live",
      source: "binance",
      last_publish_ts: 1,
      last_tick_age_ms: 120,
      reconnects: 0,
      errors: 0,
      dropped: 0,
      last_error: null,
    },
    {
      topic: "ethusdt",
      subscribers: 1,
      status: "stale",
      source: "polling",
      last_publish_ts: null,
      last_tick_age_ms: null,
      reconnects: 1,
      errors: 2,
      dropped: 0,
      last_error: "timeout",
    },
  ];

  it("filters topics by substring and keeps unknown ages as a dash", () => {
    expect(filterChannels(channels, "ETH").map((c) => c.topic)).toEqual(["ethusdt"]);
    expect(filterChannels(channels, "")).toHaveLength(2);
    expect(formatAgeMs(null)).toBe("—");
    expect(formatAgeMs(120)).toBe("120 ms");
    expect(formatAgeMs(2500)).toBe("2.5 s");
  });
});

/* ------------------------------------------------------ switch, clone, disabled */

function rowFor(over: Partial<ConnectorRow>): ConnectorRow {
  return {
    id: "crypto/demo",
    name: "demo",
    category: "crypto",
    origin: "data_sources",
    key_required: false,
    key_env: null,
    key_present: null,
    rate_limit: null,
    supported_kinds: [],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: true,
    endpoints: [],
    status: "ready",
    ...over,
  };
}

describe("CONX switch state", () => {
  it("treats a row without an enabled flag as switched on", () => {
    expect(isSwitchedOn(rowFor({}))).toBe(true);
    expect(isSwitchedOn(rowFor({ enabled: false }))).toBe(false);
  });

  it("shows Switched off instead of the last outcome for a switched-off row", () => {
    expect(rowStatusWord(rowFor({ enabled: false, status: "ready" })).label).toBe("Switched off");
    expect(rowStatusWord(rowFor({ enabled: true, status: "ready" })).label).toBe("Ready");
  });

  it("filters to switched-off rows with the disabled status option", () => {
    const rows = [rowFor({ id: "a", name: "a", enabled: false }), rowFor({ id: "b", name: "b" })];
    expect(filterConnectors(rows, { status: "disabled" }).map((r) => r.id)).toEqual(["a"]);
    // The outcome filter reads the stored status, not the switch: both rows are "ready".
    expect(filterConnectors(rows, { status: "ready" }).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("allows a clone only for a connector with a free probe", () => {
    expect(canClone(rowFor({ probe: true }))).toBe(true);
    expect(canClone(rowFor({ probe: false }))).toBe(false);
  });
});

describe("declared connectors", () => {
  it("names the new backend states with a plain label and a tone", () => {
    expect(statusWord("not_configured")).toEqual({ label: "Not configured", tone: "muted" });
    expect(statusWord("driver_missing").label).toBe("Driver not installed");
    expect(statusWord("adapter_pending").label).toBe("No adapter yet");
  });

  it("offers a test for a declared connector even without a free probe", () => {
    expect(canTest(rowFor({ probe: false, origin: "declared" }))).toBe(true);
    expect(canTest(rowFor({ probe: true, origin: "data_sources" }))).toBe(true);
    expect(canTest(rowFor({ probe: false, origin: "data_sources" }))).toBe(false);
  });

  it("never offers a clone for a declared connector (it has no probe to copy)", () => {
    expect(canClone(rowFor({ probe: false, origin: "declared" }))).toBe(false);
  });
});

describe("categoryLabel", () => {
  it("names the catalogue categories for readers", () => {
    expect(categoryLabel("cloud_storage")).toBe("Cloud storage");
    expect(categoryLabel("database")).toBe("Databases");
    expect(categoryLabel("core")).toBe("Providers");
  });

  it("never drops an unknown key and never shows a blank", () => {
    expect(categoryLabel("future_group")).toBe("future group");
    expect(categoryLabel("")).toBe("Other");
    expect(categoryLabel(null)).toBe("Other");
  });
});
