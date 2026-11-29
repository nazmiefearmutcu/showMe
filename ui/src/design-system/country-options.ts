/**
 * Major trading economies offered by the shared country picker. ISO 3166-1 alpha-3 codes,
 * the form UN Comtrade (reporter) and WITS (reporter) accept. This is a curated list, not the
 * full ISO table: a country outside it is entered through the numeric or ISO3 fallback where a
 * pane allows it.
 */
export interface CountryOption {
  iso3: string;
  name: string;
}

export const COUNTRY_OPTIONS: readonly CountryOption[] = [
  { iso3: "USA", name: "United States" },
  { iso3: "CHN", name: "China" },
  { iso3: "DEU", name: "Germany" },
  { iso3: "JPN", name: "Japan" },
  { iso3: "GBR", name: "United Kingdom" },
  { iso3: "FRA", name: "France" },
  { iso3: "ITA", name: "Italy" },
  { iso3: "CAN", name: "Canada" },
  { iso3: "KOR", name: "South Korea" },
  { iso3: "IND", name: "India" },
  { iso3: "MEX", name: "Mexico" },
  { iso3: "BRA", name: "Brazil" },
  { iso3: "RUS", name: "Russia" },
  { iso3: "AUS", name: "Australia" },
  { iso3: "ESP", name: "Spain" },
  { iso3: "NLD", name: "Netherlands" },
  { iso3: "CHE", name: "Switzerland" },
  { iso3: "SGP", name: "Singapore" },
  { iso3: "TUR", name: "Türkiye" },
  { iso3: "SAU", name: "Saudi Arabia" },
  { iso3: "IDN", name: "Indonesia" },
  { iso3: "THA", name: "Thailand" },
  { iso3: "VNM", name: "Vietnam" },
  { iso3: "MYS", name: "Malaysia" },
  { iso3: "POL", name: "Poland" },
  { iso3: "SWE", name: "Sweden" },
  { iso3: "BEL", name: "Belgium" },
  { iso3: "IRL", name: "Ireland" },
  { iso3: "ARE", name: "United Arab Emirates" },
  { iso3: "ZAF", name: "South Africa" },
  { iso3: "ARG", name: "Argentina" },
  { iso3: "CHL", name: "Chile" },
  { iso3: "COL", name: "Colombia" },
  { iso3: "PER", name: "Peru" },
  { iso3: "EGY", name: "Egypt" },
  { iso3: "NGA", name: "Nigeria" },
  { iso3: "NOR", name: "Norway" },
  { iso3: "DNK", name: "Denmark" },
  { iso3: "FIN", name: "Finland" },
  { iso3: "AUT", name: "Austria" },
  { iso3: "CZE", name: "Czechia" },
  { iso3: "PRT", name: "Portugal" },
  { iso3: "GRC", name: "Greece" },
  { iso3: "ISR", name: "Israel" },
  { iso3: "NZL", name: "New Zealand" },
  { iso3: "PHL", name: "Philippines" },
  { iso3: "PAK", name: "Pakistan" },
  { iso3: "BGD", name: "Bangladesh" },
];

/** Name for an ISO3 code from the curated list, or null when the code is not listed. */
export function countryName(iso3: string | null | undefined): string | null {
  const code = (iso3 ?? "").trim().toUpperCase();
  return COUNTRY_OPTIONS.find((c) => c.iso3 === code)?.name ?? null;
}
