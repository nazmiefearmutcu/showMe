"""Curated starting points for the Data Explorer.

Each preset names one series a provider serves today: provider, series id,
the label shown to the user, and the unit as the provider documents it.
``options`` carries provider inputs (a World Bank country, Eurostat
dimension filters). A preset never carries a value; it only points at a
series, and the value always comes from the provider at fetch time.

Preset series ids are provider codes the user can also type by hand. A
code that a provider no longer serves comes back as not_found, not as a
stale number.
"""

from __future__ import annotations

from typing import Any

PRESETS: tuple[dict[str, Any], ...] = (
    # ECB Data Portal (SDMX, keyless)
    {"key": "ecb-dfr", "group": "ECB", "provider": "ecb",
     "series_id": "FM/B.U2.EUR.4F.KR.DFR.LEV", "label": "ECB deposit facility rate", "unit": "%"},
    {"key": "ecb-mro", "group": "ECB", "provider": "ecb",
     "series_id": "FM/B.U2.EUR.4F.KR.MRR_FR.LEV", "label": "ECB main refinancing operations rate", "unit": "%"},
    {"key": "ecb-hicp", "group": "ECB", "provider": "ecb",
     "series_id": "ICP/M.U2.N.000000.4.ANR", "label": "Euro area HICP, annual rate of change", "unit": "%"},
    # Keys verified against the ECB Data Portal (SDMX 2.1, jsondata) before commit.
    {"key": "ecb-gdp-growth", "group": "ECB", "provider": "ecb",
     "series_id": "MNA/Q.Y.I9.W2.S1.S1.B.B1GQ._Z._Z._Z.EUR.LR.GY",
     "label": "Euro area real GDP, change on the same quarter a year earlier (quarterly)", "unit": "%"},
    {"key": "ecb-unemployment", "group": "ECB", "provider": "ecb",
     "series_id": "LFSI/M.I9.S.UNEHRT.TOTAL0.15_74.T",
     "label": "Euro area unemployment rate, 15-74, seasonally adjusted (monthly)", "unit": "%"},
    # World Bank (keyless)
    {"key": "wb-gdp-usd", "group": "World Bank", "provider": "worldbank",
     "series_id": "NY.GDP.MKTP.CD", "options": {"country": "USA"},
     "label": "GDP (current US$), United States", "unit": "current US$"},
    {"key": "wb-cpi-yoy", "group": "World Bank", "provider": "worldbank",
     "series_id": "FP.CPI.TOTL.ZG", "options": {"country": "USA"},
     "label": "Inflation, consumer prices, United States", "unit": "% per year"},
    {"key": "wb-population", "group": "World Bank", "provider": "worldbank",
     "series_id": "SP.POP.TOTL", "options": {"country": "USA"},
     "label": "Population, total, United States", "unit": "persons"},
    # Eurostat (keyless)
    {"key": "es-gdp-growth", "group": "Eurostat", "provider": "eurostat",
     "series_id": "nama_10_gdp", "options": {"filters": "geo=EU27_2020,unit=CLV_PCH_PRE,na_item=B1GQ"},
     "label": "GDP growth, EU27 (chain-linked volumes)", "unit": "% change on previous period"},
    # The euro area code moved to EA21 for une_rt_m in 2026 (EA20 now answers zero rows).
    {"key": "es-unemployment", "group": "Eurostat", "provider": "eurostat",
     "series_id": "une_rt_m", "options": {"filters": "geo=EA21,s_adj=SA,age=TOTAL,sex=T,unit=PC_ACT"},
     "label": "Unemployment rate, euro area (seasonally adjusted)", "unit": "%"},
    {"key": "es-hicp", "group": "Eurostat", "provider": "eurostat",
     "series_id": "prc_hicp_manr", "options": {"filters": "geo=EA20,coicop=CP00"},
     "label": "HICP inflation, euro area, annual rate", "unit": "%"},
    # demo_pjan: one value per dimension, verified against the live Eurostat API (freq, unit, sex, age, geo).
    {"key": "es-population", "group": "Eurostat", "provider": "eurostat",
     "series_id": "demo_pjan", "options": {"filters": "freq=A,unit=NR,sex=T,age=TOTAL,geo=EU27_2020"},
     "label": "Population on 1 January, EU27 (persons)", "unit": "persons"},
    # US BLS (keyless v1; BLS_API_KEY for v2)
    {"key": "bls-unemployment", "group": "BLS", "provider": "bls",
     "series_id": "LNS14000000", "label": "Unemployment rate, 16+ (SA)", "unit": "%"},
    {"key": "bls-payrolls", "group": "BLS", "provider": "bls",
     "series_id": "CES0000000001", "label": "Total nonfarm payroll employment (SA)", "unit": "thousands"},
    {"key": "bls-lfpr", "group": "BLS", "provider": "bls",
     "series_id": "LNS11300000", "label": "Labor force participation rate (SA)", "unit": "%"},
    {"key": "bls-cpi", "group": "BLS", "provider": "bls",
     "series_id": "CUUR0000SA0", "label": "CPI-U, all items (not seasonally adjusted)", "unit": "1982-84=100"},
    {"key": "bls-cpi-sa", "group": "BLS", "provider": "bls",
     "series_id": "CUSR0000SA0", "label": "CPI-U, all items (SA)", "unit": "1982-84=100"},
    # FRED (keyless CSV; title and unit need FRED_API_KEY)
    {"key": "fred-cpi", "group": "FRED", "provider": "fred",
     "series_id": "CPIAUCSL", "label": "CPI, all urban consumers (SA)", "unit": "index 1982-84=100"},
    {"key": "fred-unemployment", "group": "FRED", "provider": "fred",
     "series_id": "UNRATE", "label": "Unemployment rate", "unit": "%"},
    {"key": "fred-gdp-real", "group": "FRED", "provider": "fred",
     "series_id": "GDPC1", "label": "Real GDP (chained 2017 US$)", "unit": "billions of chained 2017 US$"},
    {"key": "fred-dff", "group": "Fed H.15", "provider": "fred",
     "series_id": "DFF", "label": "Effective federal funds rate", "unit": "%"},
    {"key": "fred-dtb3", "group": "Fed H.15", "provider": "fred",
     "series_id": "DTB3", "label": "3-month Treasury bill, secondary market", "unit": "%"},
    {"key": "fred-dgs2", "group": "Fed H.15", "provider": "fred",
     "series_id": "DGS2", "label": "2-year Treasury constant maturity", "unit": "%"},
    {"key": "fred-dgs5", "group": "Fed H.15", "provider": "fred",
     "series_id": "DGS5", "label": "5-year Treasury constant maturity", "unit": "%"},
    {"key": "fred-dgs10", "group": "Fed H.15", "provider": "fred",
     "series_id": "DGS10", "label": "10-year Treasury constant maturity", "unit": "%"},
    {"key": "fred-dgs30", "group": "Fed H.15", "provider": "fred",
     "series_id": "DGS30", "label": "30-year Treasury constant maturity", "unit": "%"},
    # Central-bank rates behind the BTMM currency strip (FRED, keyless fredgraph CSV).
    # Each is the closest keyless series to the bank's policy rate, and its label says so.
    # Series ids verified live against fredgraph.csv; the as-of date shown is the provider's.
    {"key": "fred-cb-gbp-sonia", "group": "Central bank rates", "provider": "fred",
     "series_id": "IUDSOIA", "label": "SONIA overnight rate, sterling (market rate that tracks the Bank of England Bank Rate, daily)",
     "unit": "%"},
    {"key": "fred-cb-jpy-policy", "group": "Central bank rates", "provider": "fred",
     "series_id": "IRSTCB01JPM156N", "label": "Bank of Japan policy rate (OECD via FRED, monthly; FRED may lag, check the as-of date)",
     "unit": "%"},
    {"key": "fred-cb-try-discount", "group": "Central bank rates", "provider": "fred",
     "series_id": "INTDSRTRM193N", "label": "Turkey central bank discount rate (IMF via FRED, monthly)",
     "unit": "%"},
    # UK ONS (keyless)
    {"key": "ons-gdp", "group": "ONS", "provider": "ons",
     "series_id": "ABMI/UKEA", "label": "UK GDP, chained volume measure (index)", "unit": "index"},
    {"key": "ons-cpi", "group": "ONS", "provider": "ons",
     "series_id": "D7BT/MM23", "label": "UK CPI, all items (index)", "unit": "index 2015=100"},
    {"key": "ons-unemployment", "group": "ONS", "provider": "ons",
     "series_id": "MGSX/LMS", "label": "UK unemployment rate", "unit": "%"},
    # Statistics Canada (keyless WDS)
    {"key": "statcan-cpi", "group": "Statistics Canada", "provider": "statcan",
     "series_id": "v41690973", "label": "Canada CPI, all-items", "unit": "index"},
    # Vector ids verified against getSeriesInfoFromVector / getSeriesInfoFromCubePidCoord before commit.
    # Province presets carry options.province_vectors; the pane swaps series_id for the chosen province.
    {"key": "statcan-gdp", "group": "Statistics Canada", "provider": "statcan",
     "series_id": "v65201210",
     "label": "Canada GDP, all industries, monthly (SAAR, chained 2017 dollars)",
     "unit": "millions of chained 2017 dollars, SAAR"},
    {"key": "statcan-gdp-provincial", "group": "Statistics Canada", "provider": "statcan",
     "series_id": "v64598657",
     "label": "GDP at basic prices, all industries, by province (annual, table 36-10-0487)",
     "unit": "millions of dollars, as published",
     "options": {"province_vectors": {
         "Canada": "v64598657", "Newfoundland and Labrador": "v64599916",
         "Prince Edward Island": "v64600146", "Nova Scotia": "v64600354",
         "New Brunswick": "v64600597", "Quebec": "v64600841", "Ontario": "v64601098",
         "Manitoba": "v64601354", "Saskatchewan": "v64601605", "Alberta": "v64598918",
         "British Columbia": "v64599173", "Yukon": "v64599431",
         "Northwest Territories": "v64599610", "Nunavut": "v64599777"}}},
    {"key": "statcan-labour-force", "group": "Statistics Canada", "provider": "statcan",
     "series_id": "v2062810",
     "label": "Labour force, population 15 and over, seasonally adjusted (monthly)",
     "unit": "thousands of persons",
     "options": {"province_vectors": {
         "Canada": "v2062810", "Newfoundland and Labrador": "v2062999",
         "Prince Edward Island": "v2063188", "Nova Scotia": "v2063377",
         "New Brunswick": "v2063566", "Quebec": "v2063755", "Ontario": "v2063944",
         "Manitoba": "v2064133", "Saskatchewan": "v2064322", "Alberta": "v2064511",
         "British Columbia": "v2064700"}}},
    {"key": "statcan-housing-starts", "group": "Statistics Canada", "provider": "statcan",
     "series_id": "v52300157",
     "label": "Housing starts, all areas (monthly, seasonally adjusted at annual rates)",
     "unit": "thousands of units, SAAR",
     "options": {"province_vectors": {
         "Canada": "v52300157", "Newfoundland and Labrador": "v52300159",
         "Prince Edward Island": "v52300160", "Nova Scotia": "v52300161",
         "New Brunswick": "v52300162", "Quebec": "v52300163", "Ontario": "v52300164",
         "Manitoba": "v52300166", "Saskatchewan": "v52300167", "Alberta": "v52300168",
         "British Columbia": "v52300169"}}},
    # Banco Central do Brasil SGS (keyless)
    {"key": "bcb-selic-target", "group": "BCB Brazil", "provider": "bcb",
     "series_id": "432", "label": "Selic target rate", "unit": "% per year"},
    {"key": "bcb-ipca", "group": "BCB Brazil", "provider": "bcb",
     "series_id": "433", "label": "IPCA inflation, monthly variation", "unit": "%"},
    {"key": "bcb-usd", "group": "BCB Brazil", "provider": "bcb",
     "series_id": "1", "label": "US dollar, selling rate", "unit": "BRL per USD"},
    # US EIA (EIA_API_KEY)
    {"key": "eia-henry-hub", "group": "EIA", "provider": "eia",
     "series_id": "RNGWHHD", "label": "Henry Hub natural gas spot price", "unit": "$/MMBtu"},
    {"key": "eia-wti", "group": "EIA", "provider": "eia",
     "series_id": "RWTC", "label": "WTI Cushing crude oil spot price", "unit": "$/barrel"},
    {"key": "eia-gas-storage", "group": "EIA", "provider": "eia",
     "series_id": "NW2_EPG0_SWO_R48_BCF", "label": "Working gas in storage, Lower 48", "unit": "Bcf"},
    # ILO ILOSTAT (SDMX, keyless). The {area} token takes the preset's country.
    # Dataflow keys verified against the live sdmx.ilo.org SDMX-JSON 2.0 answer on 2026-11-30
    # (recorded in backend/tests/fixtures/dexp/ilostat_live_*.json).
    {"key": "ilo-unemployment", "group": "ILO labour", "provider": "ilostat",
     "series_id": "DF_UNE_DEAP_SEX_AGE_RT/{area}.A.UNE_DEAP_RT.SEX_T.AGE_YTHADULT_YGE15",
     "options": {"country": "USA"},
     "label": "Unemployment rate, 15+ (ILO), United States", "unit": "%"},
    {"key": "ilo-lfpr", "group": "ILO labour", "provider": "ilostat",
     "series_id": "DF_EAP_DWAP_SEX_AGE_RT/{area}.A.EAP_DWAP_RT.SEX_T.AGE_YTHADULT_YGE15",
     "options": {"country": "USA"},
     "label": "Labour force participation rate, 15+ (ILO), United States", "unit": "%"},
    # UNESCO UIS (keyless). Indicator code in series_id; country in options.
    {"key": "unesco-primary-completion", "group": "UNESCO education", "provider": "unesco",
     "series_id": "CR.1", "options": {"country": "USA"},
     "label": "Primary completion rate, both sexes (UIS CR.1), United States", "unit": "%"},
    {"key": "unesco-adult-literacy", "group": "UNESCO education", "provider": "unesco",
     "series_id": "LR.AG15T99", "options": {"country": "BRA"},
     "label": "Adult literacy rate, 15+ (UIS LR.AG15T99), Brazil (the US does not report it)", "unit": "%"},
    {"key": "unesco-edu-spend", "group": "UNESCO education", "provider": "unesco",
     "series_id": "XGDP.FSGOV", "options": {"country": "USA"},
     "label": "Government expenditure on education, % of GDP (UIS XGDP.FSGOV), United States", "unit": "% of GDP"},
    # UIS indicator codes verified against the live api.uis.unesco.org records answer on 2026-11-30.
    # Our World in Data (grapher CSV, keyless). Slug in series_id; entity in options.
    # Slugs verified against the live grapher CSV on 2026-11-30 (Entity, Code, Year, value column).
    {"key": "owid-life-expectancy", "group": "OWID", "provider": "owid",
     "series_id": "life-expectancy", "options": {"country": "USA"},
     "label": "Life expectancy at birth (OWID), United States", "unit": "years"},
    {"key": "owid-co2-per-capita", "group": "OWID", "provider": "owid",
     "series_id": "co-emissions-per-capita", "options": {"country": "USA"},
     "label": "CO2 emissions per capita (OWID), United States", "unit": "tonnes per person"},
    # World Bank health (SH.* indicators, keyless; same adapter as the World Bank group).
    {"key": "wb-health-spend", "group": "WB health", "provider": "worldbank",
     "series_id": "SH.XPD.CHEX.GD.ZS", "options": {"country": "USA"},
     "label": "Current health expenditure, % of GDP (SH.XPD.CHEX.GD.ZS), United States", "unit": "% of GDP"},
    {"key": "wb-life-expectancy", "group": "WB health", "provider": "worldbank",
     "series_id": "SP.DYN.LE00.IN", "options": {"country": "USA"},
     "label": "Life expectancy at birth (SP.DYN.LE00.IN), United States", "unit": "years"},
    {"key": "wb-under5-mortality", "group": "WB health", "provider": "worldbank",
     "series_id": "SH.DYN.MORT", "options": {"country": "USA"},
     "label": "Under-5 mortality rate (SH.DYN.MORT), United States", "unit": "per 1,000 live births"},
    {"key": "wb-physicians", "group": "WB health", "provider": "worldbank",
     "series_id": "SH.MED.PHYS.ZS", "options": {"country": "USA"},
     "label": "Physicians per 1,000 people (SH.MED.PHYS.ZS), United States", "unit": "per 1,000"},
    # WTO trade (needs WTO_API_KEY; without it the explorer answers key_missing and sends no request).
    # Indicator code HS_M_0010 is read from the WTO Timeseries documentation and is NOT yet checked
    # against a keyed response: a wrong code answers not_found, never a number. Reporter 840 = United States (M49).
    {"key": "wto-merchandise-trade", "group": "WTO trade", "provider": "wto",
     "series_id": "HS_M_0010/840",
     "label": "Merchandise trade, United States (WTO HS_M_0010; needs WTO_API_KEY; code unchecked)",
     "unit": "as published by WTO"},
)

_BY_KEY = {preset["key"]: preset for preset in PRESETS}


def find(key: str) -> dict[str, Any] | None:
    """Return the preset with this key, or None."""
    return _BY_KEY.get(key.strip().lower()) if key else None


def preset_keys() -> list[str]:
    return [preset["key"] for preset in PRESETS]


__all__ = ["PRESETS", "find", "preset_keys"]
