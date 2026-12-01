import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DeltaChip } from "./DeltaChip";

function textOf(el: HTMLElement): string {
  return el.getAttribute("aria-label") ?? "";
}

describe("DeltaChip currency unit", () => {
  it("keeps the legacy dollar prefix when no unit is given", () => {
    const { container } = render(
      <DeltaChip value={12} format="currency" fractionDigits={0} />,
    );
    expect(textOf(container.firstElementChild as HTMLElement)).toContain("$12");
  });

  it("writes a declared non-USD code instead of a dollar sign", () => {
    const { container } = render(
      <DeltaChip value={-12} format="currency" fractionDigits={0} currency="USDT" />,
    );
    const label = textOf(container.firstElementChild as HTMLElement);
    expect(label).toContain("USDT 12");
    expect(label).not.toContain("$");
  });

  it("shows no symbol when the unit is unverified", () => {
    const { container } = render(
      <DeltaChip value={7} format="currency" fractionDigits={0} currency={null} />,
    );
    const label = textOf(container.firstElementChild as HTMLElement);
    expect(label).toContain("+7");
    expect(label).not.toContain("$");
  });
});
