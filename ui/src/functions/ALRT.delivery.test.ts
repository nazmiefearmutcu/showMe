import { describe, expect, it } from "vitest";
import { deliveryLine } from "./ALRT";

const CHANNELS = [
  {
    id: "history",
    label: "App history",
    configured: true,
    note: "Every fire is written to the ALRT history.",
  },
  {
    id: "email",
    label: "Email",
    configured: false,
    note: "Not configured: set SMTP_HOST, SMTP_USER, SMTP_PASSWORD and ALERT_EMAIL_TO.",
  },
  {
    id: "webhook",
    label: "Webhook",
    configured: true,
    note: "POSTs each fire as JSON to ALERT_WEBHOOK_URL.",
  },
];

describe("deliveryLine", () => {
  it("lists the configured channels and names the setting a missing one needs", () => {
    const line = deliveryLine(CHANNELS, "2026-11-30T14:05:00+00:00");
    expect(line).toContain("Delivery: App history, Webhook");
    expect(line).toContain("last evaluation pass 14:05 UTC");
    expect(line).toContain("Not configured: set SMTP_HOST");
    expect(line).not.toContain("Delivery: App history, Webhook, Email");
  });

  it("says no evaluation pass has run yet when the server has none", () => {
    expect(deliveryLine(CHANNELS, null)).toContain("no evaluation pass has completed yet");
    expect(deliveryLine(CHANNELS, undefined)).toContain(
      "no evaluation pass has completed yet",
    );
  });

  it("does not invent a time for an unreadable server timestamp", () => {
    const line = deliveryLine(CHANNELS, "not-a-date");
    expect(line).toContain("no evaluation pass has completed yet");
  });

  it("says the server did not report channels instead of implying any", () => {
    const line = deliveryLine(undefined, "2026-11-30T14:05:00+00:00");
    expect(line).toBe(
      "Delivery channels were not reported by the server; last evaluation pass 14:05 UTC.",
    );
  });
});
