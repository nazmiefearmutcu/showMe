import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useNotificationCenter, unreadCount } from "@/lib/notification-center";
import { toast, useToastStore } from "@/lib/toast";
import { NotificationBell } from "./NotificationBell";

beforeEach(() => {
  localStorage.clear();
  useToastStore.getState().clear();
  useNotificationCenter.setState({
    items: [],
    switches: { alerts: true, fills: true, news: true, system: true },
  });
});
afterEach(() => cleanup());

describe("notification centre", () => {
  it("records every toast in the history and counts unread", () => {
    toast.info("Feed reconnected", "BTC stream back");
    toast.error("Order rejected");
    const { items } = useNotificationCenter.getState();
    expect(items.map((i) => i.title)).toEqual(["Order rejected", "Feed reconnected"]);
    expect(unreadCount(items)).toBe(2);
  });

  it("skips a category that the user switched off", () => {
    useNotificationCenter.getState().setSwitch("news", false);
    useNotificationCenter.getState().record({
      id: "n1",
      tone: "info",
      title: "Headline",
      category: "news",
      ts: Date.now(),
    } as never);
    expect(useNotificationCenter.getState().items).toHaveLength(0);
  });

  it("keeps at most the history cap", () => {
    for (let i = 0; i < 105; i += 1) toast.info(`t${i}`);
    expect(useNotificationCenter.getState().items.length).toBe(100);
  });
});

describe("NotificationBell", () => {
  it("shows the unread count and clears it when opened", () => {
    render(<NotificationBell />);
    expect(screen.queryByTestId("notification-unread")).toBeNull();
    act(() => {
      toast.info("One");
      toast.warn("Two");
    });
    expect(screen.getByTestId("notification-unread").textContent).toBe("2");
    fireEvent.click(screen.getByTestId("notification-bell"));
    expect(screen.getByRole("dialog", { name: "Notification history" })).toBeTruthy();
    expect(screen.getAllByTestId("notification-item")).toHaveLength(2);
    expect(screen.queryByTestId("notification-unread")).toBeNull();
  });

  it("closes on Escape and shows an empty state with no history", () => {
    render(<NotificationBell />);
    fireEvent.click(screen.getByTestId("notification-bell"));
    expect(screen.getByTestId("notification-empty")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
