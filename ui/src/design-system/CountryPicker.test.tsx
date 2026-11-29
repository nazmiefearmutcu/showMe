import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CountryPicker } from "./CountryPicker";
import { countryName, COUNTRY_OPTIONS } from "./country-options";

describe("CountryPicker", () => {
  it("lists countries with their ISO3 codes and reports the chosen code", () => {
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

  it("offers every UN member state plus the four ISO territories, each code once", () => {
    const codes = COUNTRY_OPTIONS.map((c) => c.iso3);
    expect(COUNTRY_OPTIONS.length).toBe(197);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.every((c) => /^[A-Z]{3}$/.test(c))).toBe(true);
    expect(codes).toEqual(expect.arrayContaining(["KEN", "HKG", "MAC", "PSE", "TWN"]));
  });

  it("looks up a country name from the list", () => {
    expect(countryName("chn")).toBe("China");
    expect(countryName("ZZZ")).toBeNull();
    expect(countryName(null)).toBeNull();
  });
});
