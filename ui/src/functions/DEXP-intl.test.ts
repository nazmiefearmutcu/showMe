/**
 * DEXP specialty international providers: ILO ILOSTAT, UNESCO UIS, OWID and WTO
 * appear in the provider list, WTO is labelled as key-required, and the four
 * country-scoped providers take the Country field.
 */
import { describe, expect, it } from "vitest";
import { COUNTRY_PROVIDERS, PROVIDER_CODES, PROVIDER_FALLBACK_LABELS } from "./DEXP-math";

describe("DEXP specialty international providers", () => {
  it("lists ILOSTAT, UNESCO, OWID and WTO in the provider list", () => {
    for (const code of ["ilostat", "unesco", "owid", "wto"]) {
      expect(PROVIDER_CODES).toContain(code);
    }
  });

  it("labels every provider in the fallback table", () => {
    for (const code of PROVIDER_CODES) {
      expect(PROVIDER_FALLBACK_LABELS[code]).toBeTruthy();
    }
    expect(PROVIDER_FALLBACK_LABELS.wto).toContain("key required");
  });

  it("takes a Country field for the World Bank and the country-scoped providers only", () => {
    expect(COUNTRY_PROVIDERS).toEqual(
      expect.arrayContaining(["worldbank", "ilostat", "unesco", "owid"]),
    );
    expect(COUNTRY_PROVIDERS).not.toContain("wto");
    expect(COUNTRY_PROVIDERS).not.toContain("ecb");
  });
});
