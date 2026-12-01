import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  quoteTopic,
  recordTopicPublish,
  recordTopicTransport,
  resetDataHubInspector,
  setTopicSubscribers,
} from "@/lib/datahub-inspector";
import { DataHubInspector } from "./datahub-inspector";

beforeEach(() => {
  resetDataHubInspector();
});

afterEach(() => {
  cleanup();
  resetDataHubInspector();
});

describe("DataHubInspector", () => {
  it("says so when no quote topic exists yet", () => {
    render(<DataHubInspector />);
    expect(screen.getByText(/No quote topics yet/)).toBeTruthy();
  });

  it("lists each topic with its subscribers, publishes and derived state", () => {
    setTopicSubscribers(quoteTopic("AAPL"), 2);
    recordTopicTransport(quoteTopic("AAPL"), "live");
    recordTopicPublish(quoteTopic("AAPL"));
    recordTopicPublish(quoteTopic("AAPL"));
    recordTopicTransport(quoteTopic("MSFT"), "error", "socket closed");
    setTopicSubscribers(quoteTopic("MSFT"), 1);

    render(<DataHubInspector />);
    expect(screen.getByText("quote:AAPL")).toBeTruthy();
    expect(screen.getByText("quote:MSFT")).toBeTruthy();
    expect(screen.getByText("PUSH")).toBeTruthy();
    expect(screen.getByText("ERROR")).toBeTruthy();
    expect(screen.getByText(/socket closed/)).toBeTruthy();
    expect(screen.getByText("2 of 2 topics subscribed")).toBeTruthy();
  });

  it("filters topics by substring", () => {
    setTopicSubscribers(quoteTopic("AAPL"), 1);
    setTopicSubscribers(quoteTopic("MSFT"), 1);
    render(<DataHubInspector />);

    fireEvent.change(screen.getByLabelText("Filter topics"), { target: { value: "msf" } });
    expect(screen.queryByText("quote:AAPL")).toBeNull();
    expect(screen.getByText("quote:MSFT")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Filter topics"), {
      target: { value: "nothing" },
    });
    expect(screen.getByText("No topic matches this filter.")).toBeTruthy();
  });

  it("sorts numerically when a numeric header is clicked", () => {
    recordTopicPublish(quoteTopic("AAPL"));
    recordTopicPublish(quoteTopic("AAPL"));
    recordTopicPublish(quoteTopic("AAPL"));
    recordTopicPublish(quoteTopic("MSFT"));
    render(<DataHubInspector />);

    const header = screen.getByRole("columnheader", { name: /Publishes/ });
    expect(header.getAttribute("aria-sort")).toBe("descending");
    fireEvent.click(screen.getByRole("button", { name: "Sort by Publishes" }));
    expect(header.getAttribute("aria-sort")).toBe("ascending");

    const firstRow = screen.getAllByRole("row")[1];
    expect(firstRow?.textContent).toContain("quote:MSFT");
  });
});
