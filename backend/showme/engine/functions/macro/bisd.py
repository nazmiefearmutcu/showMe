"""BISD — BIS statistics by country (credit, property prices, debt securities).

Reads the BIS bulk statistics files (keyless, the same host and format as the BTMM
CBPOL policy-rate feed). Each dataset is one bulk CSV with one row per series and one
column per period. BISD picks the series that matches the country and the dataset's
published dimension codes, then returns its periods from ``from_year`` onward.

Honesty: a period with no published value is a null, never zero; the dataset id,
series key, series title and unit come from the file itself, so the pane can show
exactly which BIS series was used. When the feed cannot be read the answer is
``provider_unavailable`` with the reason; when no series matches, ``empty``.
The zip is cached on disk with the BTMM cache helpers (6 hours; a stale copy is
used only when the network fails).
"""

from __future__ import annotations

import asyncio
import csv
import io
import math
import re
import zipfile
from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.calendar._common import parse_int
from showme.engine.functions.macro import btmm

BIS_BULK_BASE = "https://data.bis.org/static/bulk"
SOURCE_LABEL = "BIS bulk statistics (data.bis.org)"

DATASETS: dict[str, dict[str, Any]] = {
    "credit": {
        "label": "Credit to the private non-financial sector",
        "flow": "WS_TC",
        "country_col": "BORROWERS_CTY",
        "filters": {"TC_BORROWERS": "P", "TC_LENDERS": "A", "VALUATION": "M", "UNIT_TYPE": "770", "TC_ADJUST": "A"},
        "filter_note": "Private non-financial borrowers, all lenders, market value, percentage of GDP, adjusted for breaks.",
    },
    "property_prices": {
        "label": "Residential property prices (selected)",
        "flow": "WS_SPP",
        "country_col": "REF_AREA",
        "filters": {"VALUE": "R"},
        "filter_note": "Real (deflated) property price series as published by BIS.",
    },
    "debt_securities": {
        "label": "Debt securities outstanding by issuer nationality",
        "flow": "WS_DEBT_SEC2_PUB",
        "country_col": "ISSUER_NAT",
        "filters": {"ISSUER_BUS_IMM": "1", "MEASURE": "I", "ISSUE_TYPE": "A", "ISSUE_CUR_GROUP": "A"},
        "filter_note": "All issuers, all issue types and currencies, amounts outstanding.",
    },
}

_PERIOD_RE = re.compile(r"^\d{4}(-Q[1-4]|-\d{2})?$")
_COUNTRY_RE = re.compile(r"^[A-Z0-9]{2,3}$")


def _cache_name(flow: str) -> str:
    return f"bis_{flow.lower()}.zip"


def _bulk_bytes(flow: str, timeout: float) -> tuple[bytes, str]:
    """The BIS bulk zip for one flow, and where it came from (live_official or cached_snapshot)."""
    name = _cache_name(flow)
    cached = btmm._read_disk_cache(max_age_seconds=btmm.CACHE_TTL_SECONDS, name=name)
    if cached is not None:
        return cached, "cached_snapshot"
    import httpx

    url = f"{BIS_BULK_BASE}/{flow}_csv_col.zip"
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            response = client.get(
                url,
                headers={
                    "Accept": "application/zip,application/octet-stream,*/*",
                    "User-Agent": "showMe/1.0 bis-statistics",
                },
            )
            response.raise_for_status()
            payload = response.content
    except Exception:
        stale = btmm._read_disk_cache(max_age_seconds=None, name=name)
        if stale is None:
            raise
        return stale, "cached_snapshot"
    btmm._write_disk_cache(payload, name=name)
    return payload, "live_official"


def _select_series(payload: bytes, cfg: dict[str, Any], country: str) -> dict[str, Any]:
    """The first series matching the country and dimension codes, plus the period columns."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        csv_name = next((n for n in archive.namelist() if n.lower().endswith(".csv")), None)
        if csv_name is None:
            raise RuntimeError("BIS bulk zip did not contain a CSV")
        with archive.open(csv_name) as raw:
            reader = csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8-sig", newline=""))
            fields = list(reader.fieldnames or [])
            required = [cfg["country_col"], *cfg["filters"].keys()]
            missing = [column for column in required if column not in fields]
            if missing:
                raise RuntimeError(f"BIS feed layout changed: missing column(s) {', '.join(missing)}")
            periods = [field for field in fields if _PERIOD_RE.match(field)]
            selected: dict[str, str] | None = None
            matches = 0
            for row in reader:
                if (row.get(cfg["country_col"]) or "").strip().upper() != country:
                    continue
                if any((row.get(column) or "").strip() != value for column, value in cfg["filters"].items()):
                    continue
                matches += 1
                if selected is None:
                    selected = row
    return {"periods": periods, "row": selected, "matches": matches}


def _to_float(value: Any) -> float | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() == "nan":
        return None
    try:
        number = float(text)
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def _period_start(period: str) -> datetime:
    """Start of a period as a UTC datetime: ``YYYY``, ``YYYY-MM`` or ``YYYY-Qn``."""
    year = int(period[:4])
    if "-Q" in period:
        month = (int(period[-1]) - 1) * 3 + 1
    elif len(period) == 7:
        month = int(period[5:7])
    else:
        month = 1
    return datetime(year, month, 1, tzinfo=UTC)


def _series_rows(row: dict[str, str], periods: list[str], from_year: int) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for period in periods:
        if int(period[:4]) < from_year:
            continue
        rows.append({"period": period, "value": _to_float(row.get(period))})
    return rows


@FunctionRegistry.register
class BISDFunction(BaseFunction):
    code = "BISD"
    name = "BIS Statistics"
    category = "macro"
    description = (
        "BIS statistics by country (keyless bulk files): credit to the private non-financial sector, "
        "residential property prices and debt securities outstanding, with dataset id, series key and unit."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        dataset = str(params.get("dataset") or "credit").strip().lower()
        country = str(params.get("country") or "US").strip().upper()
        from_year = parse_int(params.get("from_year"), default=2000, floor=1940, ceiling=2100)
        timeout = float(params.get("timeout", 25))
        cfg = DATASETS.get(dataset)
        if cfg is None:
            return self._answer(
                status="input_error", dataset=dataset, country=country, from_year=from_year,
                reason=f"Dataset must be one of {', '.join(DATASETS)}, got {dataset!r}.",
                warnings=[f"unknown BISD dataset {dataset!r}"],
            )
        if not _COUNTRY_RE.match(country):
            return self._answer(
                status="input_error", dataset=dataset, country=country, from_year=from_year,
                reason=f"Country must be a BIS area code such as US, GB, JP or XM, got {country!r}.",
                warnings=[f"invalid BISD country {country!r}"],
            )
        try:
            payload, origin = await asyncio.wait_for(
                asyncio.to_thread(_bulk_bytes, cfg["flow"], timeout), timeout=timeout + 5,
            )
            selection = await asyncio.to_thread(_select_series, payload, cfg, country)
        except Exception as exc:
            error = f"bis_bulk: {type(exc).__name__}: {exc}"
            detail = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
            return self._answer(
                status="provider_unavailable", dataset=dataset, country=country, from_year=from_year,
                reason=f"BIS bulk statistics did not answer for {cfg['flow']} ({detail}).",
                warnings=[error], cfg=cfg,
            )
        row = selection["row"]
        if row is None:
            return self._answer(
                status="empty", dataset=dataset, country=country, from_year=from_year, origin=origin,
                reason=(
                    f"BIS {cfg['flow']} has no series for {country} with the dataset filter "
                    f"({cfg['filter_note']}). Try another area code."
                ),
                warnings=[], cfg=cfg, matches=0,
            )
        rows = _series_rows(row, selection["periods"], from_year)
        observed = [r for r in rows if r["value"] is not None]
        as_of = observed[-1]["period"] if observed else None
        unit = (row.get("Unit of measure") or "").strip() or None
        multiplier = (row.get("Unit Multiplier") or "").strip() or None
        status = "ok" if observed else "empty"
        return self._answer(
            status=status, dataset=dataset, country=country, from_year=from_year, origin=origin,
            reason=None if observed else f"BIS {cfg['flow']} has no values for {country} from {from_year}.",
            warnings=[], cfg=cfg, rows=rows, observed=len(observed), as_of=as_of, matches=selection["matches"],
            series_key=(row.get("Series") or "").strip() or None,
            series_title=(row.get("TITLE_TS") or "").strip() or None,
            unit=unit, unit_multiplier=multiplier,
        )

    def _answer(
        self,
        *,
        status: str,
        dataset: str,
        country: str,
        from_year: int,
        reason: str | None,
        warnings: list[str],
        origin: str = "",
        cfg: dict[str, Any] | None = None,
        rows: list[dict[str, Any]] | None = None,
        observed: int = 0,
        as_of: str | None = None,
        matches: int = 0,
        series_key: str | None = None,
        series_title: str | None = None,
        unit: str | None = None,
        unit_multiplier: str | None = None,
    ) -> FunctionResult:
        ok = status in ("ok",)
        rows = rows or []
        flow = cfg["flow"] if cfg else None
        data: dict[str, Any] = {
            "status": status,
            "reason": reason,
            "dataset": dataset,
            "dataset_label": cfg["label"] if cfg else None,
            "dataset_id": flow,
            "dataset_filter": cfg["filter_note"] if cfg else None,
            "country": country,
            "from_year": from_year,
            "series_key": series_key,
            "series_title": series_title,
            "unit": unit,
            "unit_multiplier": unit_multiplier,
            "rows": [
                {
                    "period": r["period"],
                    "date": _period_start(r["period"]).date().isoformat(),
                    "value": r["value"],
                }
                for r in rows
            ],
            "n": observed,
            "gaps": len(rows) - observed,
            "as_of": as_of if ok else None,
            "matches": matches,
            "source": SOURCE_LABEL,
            "source_url": f"{BIS_BULK_BASE}/{flow}_csv_col.zip" if flow else None,
            "source_mode": "live_official" if origin == "live_official" else (origin or status),
            "fetched_at": datetime.now(UTC).isoformat(),
            "methodology": (
                "BISD reads one BIS bulk statistics file per dataset. It selects the first series whose "
                "country and dimension codes match the dataset filter and returns its periods from from_year. "
                "A period with no published value is a null (gap), never zero. The series key, title and "
                "unit come from the file."
            ),
            "field_dictionary": {
                "period": "BIS period label: YYYY, YYYY-MM or YYYY-Qn.",
                "date": "Start of the period (UTC).",
                "value": "Published value in the stated unit; null when BIS has no value for the period.",
                "series_key": "BIS series key for the selected series (dimension codes joined with colons).",
                "unit": "Unit of measure as published in the file.",
            },
        }
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[SOURCE_LABEL] if ok or status == "empty" else [],
            warnings=warnings,
            metadata={
                "live": origin == "live_official",
                "degraded": status not in ("ok",),
                "data_mode": data["source_mode"],
                "dataset_id": flow,
            },
        )
