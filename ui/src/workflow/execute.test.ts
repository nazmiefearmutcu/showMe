import { describe, expect, it, vi } from "vitest";
import { buildNodeCatalog } from "./catalog";
import { LIVE_CONFIRMATION_TEXT, formatRunLog, liveGate, runGraph } from "./execute";
import type { NodeInstance, WorkflowGraph } from "./types";

const catalog = buildNodeCatalog([
  { code: "ANR", name: "Analyst", category: "equity" },
  { code: "BETA", name: "Beta", category: "equity" },
]);

function node(
  id: string,
  kind: string,
  params: NodeInstance["params"] = {},
  extra: Partial<NodeInstance> = {},
): NodeInstance {
  return { id, kind, x: 0, y: 0, params, continueOnFail: false, disabled: false, ...extra };
}

function wire(
  id: string,
  from: string,
  fromPort: string,
  to: string,
  toPort: string,
): WorkflowGraph["edges"][number] {
  return { id, from, fromPort, to, toPort };
}

function graph(nodes: NodeInstance[], edges: WorkflowGraph["edges"] = []): WorkflowGraph {
  return { schemaVersion: 1, id: "g", name: "g", description: "", nodes, edges };
}

const ROWS = [
  { symbol: "A", target: 120 },
  { symbol: "B", target: null },
  { symbol: "C", target: 80 },
];

function fnRunner(payloads: Record<string, unknown>): ReturnType<typeof vi.fn> {
  return vi.fn(async (code: string) => payloads[code] ?? { data: [] });
}

const tick = (): string => "2026-11-29T00:00:00.000Z";

describe("runGraph: happy path and data semantics", () => {
  it("runs a function, filters and maps, and records states and log", async () => {
    const g = graph(
      [
        node("a", "fn:ANR"),
        node("b", "transform.filter", { field: "target", op: "gte", value: 100 }),
        node("c", "transform.map", { field: "symbol", as: "ticker" }),
      ],
      [wire("e1", "a", "result", "b", "table"), wire("e2", "b", "table", "c", "table")],
    );
    const runFunction = fnRunner({ ANR: { data: ROWS } });
    const events: string[] = [];
    const result = await runGraph(g, catalog, {
      runFunction,
      now: tick,
      onEvent: (e) => events.push(`${e.nodeId}:${e.state}`),
    });
    expect(result.status).toBe("ok");
    expect(runFunction).toHaveBeenCalledWith("ANR", {});
    expect(result.outputs.c?.table).toEqual([{ ticker: "A" }]);
    expect(result.nodes.c?.state).toBe("ok");
    expect(events).toContain("b:running");
    expect(events.indexOf("a:ok")).toBeLessThan(events.indexOf("b:ok"));
    expect(result.log.length).toBeGreaterThan(0);
  });

  it("drops rows with a missing field instead of treating them as zero", async () => {
    const g = graph(
      [
        node("a", "fn:ANR"),
        node("b", "transform.filter", { field: "target", op: "lt", value: 1000 }),
      ],
      [wire("e1", "a", "result", "b", "table")],
    );
    const result = await runGraph(g, catalog, {
      runFunction: fnRunner({ ANR: { data: ROWS } }),
    });
    expect((result.outputs.b?.table as unknown[]).length).toBe(2);
  });

  it("maps a missing projected field to null, a gap", async () => {
    const g = graph(
      [node("a", "fn:ANR"), node("b", "transform.map", { field: "nothere", as: "x" })],
      [wire("e1", "a", "result", "b", "table")],
    );
    const result = await runGraph(g, catalog, {
      runFunction: fnRunner({ ANR: { data: [{ symbol: "A" }] } }),
    });
    expect(result.outputs.b?.table).toEqual([{ x: null }]);
  });

  it("computes a column and leaves a gap where an operand is missing", async () => {
    const g = graph(
      [
        node("a", "fn:ANR"),
        node("b", "transform.compute", {
          name: "double",
          leftField: "target",
          op: "mul",
          rightValue: 2,
        }),
      ],
      [wire("e1", "a", "result", "b", "table")],
    );
    const result = await runGraph(g, catalog, {
      runFunction: fnRunner({ ANR: { data: ROWS } }),
    });
    expect(result.outputs.b?.table).toEqual([
      { symbol: "A", target: 120, double: 240 },
      { symbol: "B", target: null, double: null },
      { symbol: "C", target: 80, double: 160 },
    ]);
  });

  it("joins two tables on a key (inner and left)", async () => {
    const left = [
      { id: 1, name: "x" },
      { id: 2, name: "y" },
    ];
    const right = [{ key: 1, price: 10 }];
    const make = (joinType: string): WorkflowGraph =>
      graph(
        [
          node("l", "fn:ANR"),
          node("r", "fn:BETA"),
          node("j", "transform.join", { leftKey: "id", rightKey: "key", joinType }),
        ],
        [wire("e1", "l", "result", "j", "left"), wire("e2", "r", "result", "j", "right")],
      );
    const runFunction = fnRunner({ ANR: { data: left }, BETA: { data: right } });
    const inner = await runGraph(make("inner"), catalog, { runFunction });
    expect(inner.outputs.j?.table).toEqual([{ key: 1, price: 10, id: 1, name: "x" }]);
    const outer = await runGraph(make("left"), catalog, { runFunction });
    expect((outer.outputs.j?.table as unknown[]).length).toBe(2);
  });
});

describe("runGraph: conditions and skipping", () => {
  const condGraph = (): WorkflowGraph =>
    graph(
      [
        node("a", "fn:BETA"),
        node("c", "logic.condition", { field: "beta", op: "gt", threshold: 1 }),
        node("alert", "alert.notify", {
          message: "beta {value}",
          field: "beta",
          op: "truthy",
        }),
        node("other", "alert.notify", { message: "never" }),
      ],
      [
        wire("e1", "a", "result", "c", "value"),
        wire("e2", "c", "true", "alert", "value"),
        wire("e3", "c", "false", "other", "value"),
      ],
    );

  it("routes to the true branch and skips the false branch", async () => {
    const notify = vi.fn();
    const result = await runGraph(condGraph(), catalog, {
      runFunction: fnRunner({ BETA: { data: { beta: 1.5 } } }),
      notify,
    });
    expect(result.nodes.alert?.state).toBe("ok");
    expect(result.nodes.other?.state).toBe("skipped");
    expect(result.nodes.other?.reason).toMatch(/upstream|no value/);
    expect(result.notifications).toHaveLength(1);
    expect(result.notifications[0]?.message).toContain("beta");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("ok");
  });

  it("takes no branch when the value is a gap, and skips downstream", async () => {
    const result = await runGraph(condGraph(), catalog, {
      runFunction: fnRunner({ BETA: { data: { beta: null } } }),
    });
    expect(result.nodes.c?.state).toBe("skipped");
    expect(result.nodes.c?.reason).toContain("missing");
    expect(result.nodes.alert?.state).toBe("skipped");
    expect(result.notifications).toEqual([]);
  });
});

describe("runGraph: failures, continue-on-fail and stop", () => {
  const chain = (continueOnFail = false): WorkflowGraph =>
    graph(
      [
        node("a", "fn:ANR"),
        node("b", "transform.map", { field: "symbol" }, { continueOnFail }),
        node("c", "transform.map", { field: "symbol" }),
        node("side", "fn:BETA"),
      ],
      [wire("e1", "a", "result", "b", "table"), wire("e2", "b", "table", "c", "table")],
    );

  it("halts the run on the first error and skips the rest", async () => {
    const runFunction = vi.fn(async (code: string) => {
      if (code === "ANR") return { error: "provider down" };
      return { data: {} };
    });
    const result = await runGraph(chain(), catalog, { runFunction });
    expect(result.status).toBe("error");
    expect(result.nodes.a?.state).toBe("error");
    expect(result.nodes.a?.error).toBe("provider down");
    expect(result.nodes.c?.state).toBe("skipped");
    expect(result.nodes.side?.state).toBe("skipped");
    expect(result.log.some((l) => l.level === "error")).toBe(true);
  });

  it("with continue-on-fail, skips only the failed branch and runs independent nodes", async () => {
    const runFunction = vi.fn(async (code: string) => {
      if (code === "ANR") return { error: "provider down" };
      return { data: { beta: 1 } };
    });
    const result = await runGraph(chain(), catalog, { runFunction, continueOnFail: true });
    expect(result.status).toBe("error");
    expect(result.nodes.b?.state).toBe("skipped");
    expect(result.nodes.b?.reason).toContain("failed");
    expect(result.nodes.side?.state).toBe("ok");
  });

  it("refuses a graph with a cycle before any node runs", async () => {
    const g = graph(
      [
        node("a", "transform.map", { field: "x" }),
        node("b", "transform.map", { field: "x" }),
      ],
      [wire("e1", "a", "table", "b", "table"), wire("e2", "b", "table", "a", "table")],
    );
    const runFunction = vi.fn();
    const result = await runGraph(g, catalog, { runFunction });
    expect(result.status).toBe("refused");
    expect(result.refusedReason).toContain("error");
    expect(runFunction).not.toHaveBeenCalled();
  });

  it("stops a run when the signal aborts during a node", async () => {
    const controller = new AbortController();
    const runFunction = vi.fn(async () => {
      controller.abort();
      return { data: [] };
    });
    const g = graph([node("a", "fn:ANR"), node("b", "fn:BETA")]);
    const result = await runGraph(g, catalog, { runFunction, signal: controller.signal });
    expect(result.status).toBe("stopped");
    expect(result.nodes.a?.state).toBe("skipped");
    expect(result.nodes.b?.state).toBe("skipped");
    expect(runFunction).toHaveBeenCalledTimes(1);
  });

  it("does not start any node when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const runFunction = vi.fn();
    const result = await runGraph(graph([node("a", "fn:ANR")]), catalog, {
      runFunction,
      signal: controller.signal,
    });
    expect(result.status).toBe("stopped");
    expect(runFunction).not.toHaveBeenCalled();
  });
});

describe("runGraph: run from a node", () => {
  it("re-runs only the downstream subgraph and reuses cached upstream outputs", async () => {
    const g = graph(
      [node("a", "fn:ANR"), node("b", "transform.map", { field: "symbol" })],
      [wire("e1", "a", "result", "b", "table")],
    );
    const first = await runGraph(g, catalog, {
      runFunction: fnRunner({ ANR: { data: ROWS } }),
    });
    const runFunction = vi.fn();
    const second = await runGraph(g, catalog, {
      runFunction,
      fromNodeId: "b",
      cachedOutputs: first.outputs,
    });
    expect(runFunction).not.toHaveBeenCalled();
    expect(second.nodes.a?.reason).toContain("cached");
    expect(second.outputs.b?.table).toEqual([
      { symbol: "A" },
      { symbol: "B" },
      { symbol: "C" },
    ]);
  });

  it("marks upstream nodes idle and downstream skipped when no cache exists", async () => {
    const g = graph(
      [node("a", "fn:ANR"), node("b", "transform.map", { field: "symbol" })],
      [wire("e1", "a", "result", "b", "table")],
    );
    const result = await runGraph(g, catalog, {
      runFunction: fnRunner({}),
      fromNodeId: "b",
    });
    expect(result.nodes.a?.state).toBe("idle");
    expect(result.nodes.b?.state).toBe("skipped");
  });

  it("refuses an unknown start node", async () => {
    const result = await runGraph(graph([node("a", "fn:ANR")]), catalog, {
      fromNodeId: "zz",
    });
    expect(result.status).toBe("refused");
  });
});

describe("runGraph: PAPER and LIVE gate for order nodes", () => {
  const orderGraph = (): WorkflowGraph =>
    graph(
      [
        node("a", "fn:BETA"),
        node("c", "logic.condition", { field: "beta", op: "gt", threshold: 1 }),
        node("o", "trade.order", {
          symbol: "tsla",
          side: "buy",
          quantity: 5,
          orderType: "market",
        }),
      ],
      [wire("e1", "a", "result", "c", "value"), wire("e2", "c", "true", "o", "trigger")],
    );
  const runFunction = fnRunner({ BETA: { data: { beta: 2 } } });

  it("simulates the order in PAPER and never calls the broker", async () => {
    const placeOrder = vi.fn();
    const result = await runGraph(orderGraph(), catalog, { runFunction, placeOrder });
    expect(result.status).toBe("ok");
    expect(result.mode).toBe("paper");
    expect(placeOrder).not.toHaveBeenCalled();
    expect(result.orders).toHaveLength(1);
    expect(result.orders[0]).toMatchObject({
      mode: "paper",
      status: "simulated",
      symbol: "TSLA",
      limitPrice: null,
    });
  });

  it("refuses a LIVE run without the typed LIVE confirmation", async () => {
    const placeOrder = vi.fn();
    const result = await runGraph(orderGraph(), catalog, {
      runFunction,
      placeOrder,
      mode: "live",
    });
    expect(result.status).toBe("refused");
    expect(result.refusedReason).toContain(LIVE_CONFIRMATION_TEXT);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("refuses a LIVE run when the confirmation is not exactly LIVE", async () => {
    const result = await runGraph(orderGraph(), catalog, {
      runFunction,
      mode: "live",
      liveConfirmation: "live",
    });
    expect(result.status).toBe("refused");
  });

  it("sends the order in LIVE only with the confirmation and a broker", async () => {
    const placeOrder = vi.fn(async () => ({
      status: "submitted" as const,
      detail: "accepted",
    }));
    const result = await runGraph(orderGraph(), catalog, {
      runFunction,
      placeOrder,
      mode: "live",
      liveConfirmation: LIVE_CONFIRMATION_TEXT,
    });
    expect(result.status).toBe("ok");
    expect(placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: "TSLA", quantity: 5 }),
    );
    expect(result.orders[0]).toMatchObject({ mode: "live", status: "submitted" });
  });

  it("fails the order node, and sends nothing, when no broker is configured in LIVE", async () => {
    const result = await runGraph(orderGraph(), catalog, {
      runFunction,
      mode: "live",
      liveConfirmation: LIVE_CONFIRMATION_TEXT,
    });
    expect(result.nodes.o?.state).toBe("error");
    expect(result.nodes.o?.error).toContain("not sent");
    expect(result.status).toBe("error");
  });

  it("records a rejected order as a node error", async () => {
    const placeOrder = vi.fn(async () => ({
      status: "rejected" as const,
      detail: "insufficient buying power",
    }));
    const result = await runGraph(orderGraph(), catalog, {
      runFunction,
      placeOrder,
      mode: "live",
      liveConfirmation: LIVE_CONFIRMATION_TEXT,
    });
    expect(result.nodes.o?.state).toBe("error");
    expect(result.nodes.o?.error).toContain("insufficient buying power");
  });

  it("skips the order when its trigger did not fire", async () => {
    const g = orderGraph();
    const result = await runGraph(g, catalog, {
      runFunction: fnRunner({ BETA: { data: { beta: 0.5 } } }),
    });
    expect(result.nodes.c?.state).toBe("ok");
    expect(result.nodes.o?.state).toBe("skipped");
    expect(result.nodes.o?.reason).toContain("no value");
    expect(result.orders).toEqual([]);
  });

  it("needs no confirmation for a LIVE run that has no order nodes", async () => {
    const g = graph([node("a", "fn:ANR")]);
    const result = await runGraph(g, catalog, { runFunction: fnRunner({}), mode: "live" });
    expect(result.status).toBe("ok");
  });

  it("describes the gate in a banner that counts enabled order nodes only", () => {
    expect(liveGate(orderGraph(), catalog).moneyNodeIds).toEqual(["o"]);
    expect(liveGate(orderGraph(), catalog).requiresConfirmation).toBe(true);
    const disabled = orderGraph();
    disabled.nodes = disabled.nodes.map((n) =>
      n.id === "o" ? { ...n, disabled: true } : n,
    );
    const gate = liveGate(disabled, catalog);
    expect(gate.requiresConfirmation).toBe(false);
    expect(gate.banner).toContain("nothing");
  });
});

describe("formatRunLog", () => {
  it("writes one line per entry for the copy action", async () => {
    const result = await runGraph(graph([node("a", "fn:ANR")]), catalog, {
      runFunction: fnRunner({ ANR: { data: [] } }),
      now: tick,
    });
    const text = formatRunLog(result.log);
    expect(text.split("\n")).toHaveLength(result.log.length);
    expect(text).toContain("a");
  });
});
