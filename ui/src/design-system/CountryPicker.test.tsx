import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CountryPicker } from "./CountryPicker";
import { countryName, COUNTRY_OPTIONS } from "./country-options";

describe("CountryPicker", () => {
  it("lists curated economies with their ISO3 codes and reports the chosen code", () => {
    const onChange = vi.fn();
    render(<CountryPicker label="Reporter" value="" onChange={onChange} />);
    const select = screen.getByLabelText("Reporter") as HTMLSelectElement;
    expect(select.querySelectorAll("option").length).toBe(COUNTRY_OPTIONS.length + 1);
    fireEvent.change(select, { target: { value: "DEU" } });
    expect(onChange).toHaveBeenCalledWith("DEU");
  });

  it("shows the current value and falls back to the placeholder for an unknown code", () => {
    const { rerender } = render(
      <CountryPicker label="Reporter" value="usa" onChange={() => {}} />,
    );
    expect((screen.getByLabelText("Reporter") as HTMLSelectElement).value).toBe("USA");
    rerender(<CountryPicker label="Reporter" value="ZZZ" onChange={() => {}} />);
    expect((screen.getByLabelText("Reporter") as HTMLSelectElement).value).toBe("");
  });

  it("looks up a country name from the curated list", () => {
    expect(countryName("chn")).toBe("China");
    expect(countryName("ZZZ")).toBeNull();
    expect(countryName(null)).toBeNull();
  });
});
