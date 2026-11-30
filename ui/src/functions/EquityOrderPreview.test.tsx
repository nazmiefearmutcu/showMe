import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EquityOrderPreview, lotGateFor } from "./EquityOrderPreview";

const sidecarFetch = vi.fn();
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

const PROPS = {
  brokerName: "alpaca:cred1",
  symbol: "AAPL",
  side: "buy" as const,
  orderType: "limit",
  quantity: 5,
  limitPrice: 100,
};

const READY = {
  broker: "alpaca:cred1",
  symbol: "AAPL",
  supported: true,
  side: "buy",
  product_type: "delivery",
  product_types: {
    supported: ["delivery"],
    source: "broker account multiplier 1 (cash account)",
  },
  price_source: "limit price",
  lot: { lot_size: 1, min_order_size: 1, source: "alpaca GET /v2/assets" },
  preview: {
    quantity: 5,
    price: 100,
    notional: 500,
    required_cash: 500,
    required_rate: 1,
    required_source: "delivery: full notional is paid in cash",
    buying_power: 5000,
    balance_after: 4500,
    model_initial_margin: 250,
    model_source: "Reg-T",
    lot_size: 1,
    min_order_size: 1,
    lot_error: null,
    notes: [],
  },
  account_source: "alpaca GET /v2/account",
};

beforeEach(() => {
  sidecarFetch.mockReset();
});

describe("EquityOrderPreview", () => {
  it("renders broker-derived figures and states its source", async () => {
    sidecarFetch.mockResolvedValue(READY);
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() => expect(screen.getByTestId("equity-preview")).toBeInTheDocument());
    expect(screen.getByTestId("equity-preview-lot").textContent).toBe("1.000000");
    expect(screen.getByTestId("equity-preview-balance").textContent).toBe("4,500.00");
    expect(screen.getByTestId("equity-preview-source").textContent).toContain(
      "alpaca GET /v2/account",
    );
    expect(screen.getByTestId("equity-preview-source").textContent).toContain(
      "The product type is sent with the order",
    );
  });

  it("posts the request body to the order-preview route", async () => {
    sidecarFetch.mockResolvedValue(READY);
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() => expect(sidecarFetch).toHaveBeenCalled());
    const [path, init] = sidecarFetch.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/broker/order-preview");
    expect(JSON.parse(String(init.body))).toMatchObject({
      broker: "alpaca:cred1",
      symbol: "AAPL",
      side: "buy",
      quantity: 5,
      product_type: "delivery",
    });
  });

  it("names the selected product in the required and buying-power-after labels", async () => {
    sidecarFetch.mockResolvedValue(READY);
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() => expect(screen.getByTestId("equity-preview")).toBeInTheDocument());
    const table = screen.getByTestId("equity-preview").querySelector("table");
    expect(table?.textContent).toContain("Required cash / margin (delivery)");
    expect(table?.textContent).toContain("Buying power after order (delivery)");
    expect(table?.textContent).toContain("Reg-T model estimate (not broker)");
  });

  it("shows an em dash for null values instead of zero", async () => {
    sidecarFetch.mockResolvedValue({
      ...READY,
      lot: { lot_size: null, min_order_size: null, source: null },
      preview: {
        ...READY.preview,
        required_cash: null,
        balance_after: null,
        notional: null,
        model_initial_margin: null,
      },
    });
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() => expect(screen.getByTestId("equity-preview")).toBeInTheDocument());
    expect(screen.getByTestId("equity-preview-lot").textContent).toBe("not reported");
    expect(screen.getByTestId("equity-preview-required").textContent).toBe("—");
    expect(screen.getByTestId("equity-preview-balance").textContent).toBe("—");
  });

  it("disables product types the account does not offer", async () => {
    sidecarFetch.mockResolvedValue(READY);
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() =>
      expect(screen.getByTestId("equity-preview-product")).toBeInTheDocument(),
    );
    const options = Array.from(
      (screen.getByTestId("equity-preview-product") as HTMLSelectElement).options,
    );
    expect(options.find((o) => o.value === "intraday")?.disabled).toBe(true);
    expect(options.find((o) => o.value === "delivery")?.disabled).toBe(false);
  });

  it("surfaces a lot-size error from the sidecar", async () => {
    sidecarFetch.mockResolvedValue({
      ...READY,
      preview: {
        ...READY.preview,
        lot_error: "quantity 2.5 is not a multiple of the lot size 1",
      },
    });
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() =>
      expect(screen.getByTestId("equity-preview-lot-error")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("equity-preview-lot-error").textContent).toContain(
      "not a multiple",
    );
  });

  it("renders the unsupported reason for non-Alpaca preview responses", async () => {
    sidecarFetch.mockResolvedValue({
      broker: "paper",
      symbol: "AAPL",
      supported: false,
      reason:
        "equity product types, lot size and margin preview are implemented for Alpaca accounts only",
    });
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() =>
      expect(screen.getByTestId("equity-preview-unsupported")).toBeInTheDocument(),
    );
  });

  it("shows a clear error when the sidecar call fails", async () => {
    sidecarFetch.mockRejectedValue(new Error("alpaca unreachable"));
    render(<EquityOrderPreview {...PROPS} />);
    await waitFor(() =>
      expect(screen.getByTestId("equity-preview-error")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("equity-preview-error").textContent).toContain(
      "alpaca unreachable",
    );
  });

  it("renders nothing until symbol and quantity are valid", () => {
    const { container } = render(<EquityOrderPreview {...PROPS} quantity={0} />);
    expect(container.firstChild).toBeNull();
    expect(sidecarFetch).not.toHaveBeenCalled();
  });

  it("reports an ok gate when the lot size and product type clear", async () => {
    sidecarFetch.mockResolvedValue(READY);
    const onGateChange = vi.fn();
    render(<EquityOrderPreview {...PROPS} onGateChange={onGateChange} />);
    await waitFor(() =>
      expect(onGateChange).toHaveBeenLastCalledWith({ status: "ok" }),
    );
  });

  it("reports a blocked gate naming the lot error, so the ticket cannot submit", async () => {
    sidecarFetch.mockResolvedValue({
      ...READY,
      preview: { ...READY.preview, lot_error: "quantity 2.5 is not a multiple of the lot size 1" },
    });
    const onGateChange = vi.fn();
    render(<EquityOrderPreview {...PROPS} onGateChange={onGateChange} />);
    await waitFor(() =>
      expect(onGateChange).toHaveBeenLastCalledWith({
        status: "blocked",
        reason: "quantity 2.5 is not a multiple of the lot size 1",
      }),
    );
  });

  it("blocks a product type the account does not offer and reports it upward", async () => {
    sidecarFetch.mockResolvedValue(READY);
    const onGateChange = vi.fn();
    const onProductTypeChange = vi.fn();
    render(
      <EquityOrderPreview
        {...PROPS}
        productType="margin"
        onProductTypeChange={onProductTypeChange}
        onGateChange={onGateChange}
      />,
    );
    await waitFor(() =>
      expect(onGateChange).toHaveBeenLastCalledWith({
        status: "blocked",
        reason: "product type 'margin' is not offered by this account",
      }),
    );
  });

  it("reports the chosen product type to the ticket when the selector changes", async () => {
    sidecarFetch.mockResolvedValue(READY);
    const onProductTypeChange = vi.fn();
    render(<EquityOrderPreview {...PROPS} onProductTypeChange={onProductTypeChange} />);
    await waitFor(() =>
      expect(screen.getByTestId("equity-preview-product")).toBeInTheDocument(),
    );
    (screen.getByTestId("equity-preview-product") as HTMLSelectElement).value = "intraday";
    screen.getByTestId("equity-preview-product").dispatchEvent(new Event("change", { bubbles: true }));
    expect(onProductTypeChange).toHaveBeenCalledWith("intraday");
  });

  it("keeps the gate pending while the preview loads and blocks when it fails", () => {
    expect(lotGateFor({ status: "loading" }, "delivery").status).toBe("pending");
    expect(lotGateFor({ status: "idle" }, "delivery").status).toBe("pending");
    expect(lotGateFor({ status: "error", message: "down" }, "delivery")).toEqual({
      status: "blocked",
      reason: "lot size not verified: down",
    });
  });
});
