import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OnboardingTour } from "./OnboardingTour";
import {
  TOUR_DONE_KEY,
  TOUR_STEPS,
  clampStep,
  isTourDone,
  markTourDone,
  tourTotal,
} from "@/lib/onboarding-tour";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("onboarding-tour model", () => {
  it("has six steps covering the command bar, panes, link groups, layout, watchlist and shortcuts", () => {
    expect(tourTotal()).toBe(6);
    expect(TOUR_STEPS.map((s) => s.id)).toEqual([
      "command-bar",
      "open-pane",
      "link-groups",
      "layout",
      "watchlist",
      "shortcuts",
    ]);
  });

  it("clamps step indexes into range", () => {
    expect(clampStep(-3)).toBe(0);
    expect(clampStep(99)).toBe(5);
    expect(clampStep(Number.NaN)).toBe(0);
    expect(clampStep(2.7)).toBe(2);
  });

  it("records done in localStorage and reads it back", () => {
    expect(isTourDone()).toBe(false);
    markTourDone();
    expect(localStorage.getItem(TOUR_DONE_KEY)).toBe("1");
    expect(isTourDone()).toBe(true);
  });
});

describe("OnboardingTour", () => {
  it("renders nothing until the first-run card has been answered in this session", () => {
    render(<OnboardingTour enabled={false} />);
    expect(screen.queryByTestId("onboarding-tour")).toBeNull();
  });

  it("walks through the six steps with a step counter and Back and Next", () => {
    render(<OnboardingTour enabled />);
    expect(screen.getByText("Step 1 of 6")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Step 2 of 6")).toBeInTheDocument();
    expect(screen.getByText("Panes")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Step 1 of 6")).toBeInTheDocument();
  });

  it("is non-blocking: a region, not a modal dialog", () => {
    render(<OnboardingTour enabled />);
    expect(screen.getByRole("region", { name: "Onboarding tour" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("can be skipped at any step and never shows again", () => {
    const { unmount } = render(<OnboardingTour enabled />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip the tour" }));
    expect(screen.queryByTestId("onboarding-tour")).toBeNull();
    expect(localStorage.getItem(TOUR_DONE_KEY)).toBe("1");
    unmount();
    render(<OnboardingTour enabled />);
    expect(screen.queryByTestId("onboarding-tour")).toBeNull();
  });

  it("finishes on the last step and records it as done", () => {
    render(<OnboardingTour enabled />);
    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
    }
    expect(screen.getByText("Step 6 of 6")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(screen.queryByTestId("onboarding-tour")).toBeNull();
    expect(isTourDone()).toBe(true);
  });
});
