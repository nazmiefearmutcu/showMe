/**
 * useDebouncedValue — return `value` once it has stopped changing for `delayMs`.
 *
 * Used for free-text inputs that feed a data request (a benchmark symbol). The input
 * shows every keystroke at once; the request params only move to the settled value,
 * so typing "SPY" does not send "S" and "SP" to the provider first. The first value is
 * returned straight away, so a persisted setting loads without a delay.
 */
import { useEffect, useState } from "react";

export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState<T>(value);
  useEffect(() => {
    const id = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return settled;
}
