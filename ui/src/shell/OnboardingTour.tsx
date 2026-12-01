import { useState } from "react";
import {
  TOUR_STEPS,
  clampStep,
  isTourDone,
  markTourDone,
  tourTotal,
} from "@/lib/onboarding-tour";

export interface OnboardingTourProps {
  /**
   * Armed by the host after the first-run card is answered in this session. The tour
   * never starts on its own for returning users.
   */
  enabled: boolean;
}

/**
 * Non-blocking coach card. It does not trap focus, it does not cover the desk
 * modally, and every step can be skipped. Finishing or skipping records the tour as
 * done so it is never shown again on this browser.
 */
export function OnboardingTour({ enabled }: OnboardingTourProps) {
  const [closed, setClosed] = useState(false);
  const [index, setIndex] = useState(0);

  if (!enabled || closed || isTourDone()) return null;

  const step = TOUR_STEPS[clampStep(index)];
  const last = index >= tourTotal() - 1;

  const finish = () => {
    markTourDone();
    setClosed(true);
  };

  return (
    <section
      className="onboarding-tour"
      role="region"
      aria-label="Onboarding tour"
      aria-live="polite"
      data-testid="onboarding-tour"
    >
      <div className="onboarding-tour__head">
        <span className="onboarding-tour__count">
          Step {index + 1} of {tourTotal()}
        </span>
        <button
          type="button"
          className="onboarding-tour__skip"
          onClick={finish}
          aria-label="Skip the tour"
        >
          Skip
        </button>
      </div>
      <h3 className="onboarding-tour__title">{step.title}</h3>
      <p className="onboarding-tour__body">{step.body}</p>
      {step.keys ? (
        <p className="onboarding-tour__keys">
          <span className="kbd">{step.keys}</span>
        </p>
      ) : null}
      <div className="onboarding-tour__nav">
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => setIndex((i) => clampStep(i - 1))}
          disabled={index === 0}
        >
          Back
        </button>
        {last ? (
          <button type="button" className="btn btn--accent" onClick={finish}>
            Finish
          </button>
        ) : (
          <button
            type="button"
            className="btn btn--accent"
            onClick={() => setIndex((i) => clampStep(i + 1))}
          >
            Next
          </button>
        )}
      </div>
    </section>
  );
}
