"""SURF — Surface Catalogue and computed surfaces (keyless).

The catalogue lists every surface showMe can draw with its data tier and the
views it supports. Selecting one computes it from keyless providers (FRED,
Yahoo) or from a user CSV. Gaps are null cells, never zeros.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    ControlKind,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
    ColumnSpec,
    FieldDef,
    Formula,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)

SURFACE_OPTIONS = [
    "catalogue",
    "oas",
    "forward_curve",
    "crack_crush",
    "realised_vol",
    "realised_vol_roots",
    "policy_path",
    "fx_forward_points",
    "basket_var",
    "rolling_beta",
    "rolling_drawdown",
    "pca",
    "stress_pnl",
    "custom_csv",
    "ois_basis",
    "country_yields",
    "xccy_basis",
]

XCCY_PAIR_OPTIONS = ["EURUSD", "GBPUSD", "AUDUSD", "USDJPY", "USDCAD", "USDCHF"]


@manifest()
def surf() -> FunctionManifest:
    return FunctionManifest(
        code="SURF",
        name="Surface Catalogue",
        category=Category.MISC,
        intent=(
            "List every surface showMe can draw, grouped by category with its data tier and "
            "supported views, and compute the keyless surfaces: OAS, forward curves, spreads, "
            "realised vol, policy path, FX forward points, VaR, beta, drawdown, PCA, stress P&L "
            "and a user CSV."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF, AssetClass.FUTURE, AssetClass.FX, AssetClass.BOND],
        inputs=[
            InputSpec(
                name="surface",
                label="Surface",
                control=ControlKind.SELECT,
                required=True,
                description="Catalogue, or one computed surface.",
                options=SURFACE_OPTIONS,
            ),
            InputSpec(
                name="root",
                label="Futures root",
                control=ControlKind.SELECT,
                required=False,
                description="Root for forward_curve (CL, NG, GC, ZC, ZS) or realised_vol (adds RB, HO).",
                options=["CL", "NG", "GC", "ZC", "ZS", "RB", "HO"],
            ),
            InputSpec(
                name="spread",
                label="Spread",
                control=ControlKind.SELECT,
                required=False,
                description="crack_crush: 3-2-1 refining crack or soybean board crush.",
                options=["crack321", "crush"],
            ),
            InputSpec(
                name="symbols",
                label="Basket symbols",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated tickers for basket_var, rolling_beta, rolling_drawdown and pca.",
            ),
            InputSpec(
                name="benchmark",
                label="Benchmark",
                control=ControlKind.BENCHMARK_PICKER,
                required=False,
                description="Benchmark for rolling_beta and stress_pnl (default SPY).",
            ),
            InputSpec(
                name="positions",
                label="Positions",
                control=ControlKind.TEXT,
                required=False,
                description="SYMBOL:VALUE pairs for stress_pnl, for example SPY:50000,TLT:20000.",
            ),
            InputSpec(
                name="method",
                label="VaR method",
                control=ControlKind.SELECT,
                required=False,
                description="basket_var: historical or parametric grid in the main view.",
                options=["historical", "parametric"],
            ),
            InputSpec(
                name="days",
                label="Look-back (days)",
                control=ControlKind.HORIZON,
                required=False,
                description="Calendar days of history requested (60 to 3650).",
            ),
            InputSpec(
                name="custom_shock",
                label="Custom shock",
                control=ControlKind.NUMBER,
                required=False,
                description="stress_pnl: extra benchmark move as a fraction, for example -0.15.",
            ),
            InputSpec(
                name="pair",
                label="FX pair",
                control=ControlKind.SELECT,
                required=False,
                description="xccy_basis: currency pair the implied 3M basis is computed for.",
                options=XCCY_PAIR_OPTIONS,
            ),
            InputSpec(
                name="grid",
                label="FX forward grid",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "fx_forward_points: tenor = pair x tenor at the latest date (1M, 3M, 6M, 1Y; "
                    "non-USD legs have 3M only, other tenors are gaps); date = pair x date at 3M history "
                    "(the API default when grid is not sent)."
                ),
                options=["tenor", "date"],
            ),
            InputSpec(
                name="forward",
                label="3M market forward",
                control=ControlKind.NUMBER,
                required=False,
                description="xccy_basis: your 3M forward quote in the pair's quote currency per base unit.",
            ),
            InputSpec(
                name="csv_text",
                label="CSV text",
                control=ControlKind.TEXT,
                required=False,
                description="custom_csv: CSV with x, y, z columns (header aliases accepted).",
            ),
            InputSpec(
                name="schema",
                label="CSV column schema",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "custom_csv: per-surface column set. ivol reads strike, dte, iv; ovdv reads "
                    "delta, dte, skew; matrix reads col_key, row_key, value. Blank uses the generic "
                    "x, y, z aliases."
                ),
                options=["", "ivol", "ovdv", "matrix"],
            ),
        ],
        defaults={
            "surface": "catalogue",
            "root": "CL",
            "spread": "crack321",
            "symbols": "SPY,TLT,GLD",
            "benchmark": "SPY",
            "positions": "",
            "method": "historical",
            "days": 756,
            "custom_shock": None,
            "csv_text": "",
            "schema": "",
            "grid": "date",
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=["fred"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.DELAYED_REFERENCE,
                DataMode.MODELED,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "surface"],
            rows=False,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="surface", label="Surface", kind="text"),
                ColumnSpec(key="unit", label="Unit", kind="text"),
                ColumnSpec(key="points", label="Points", kind="number"),
            ],
            sortable=False,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="surface", label="Surface", kind="badge"),
                CardSlot(key="points", label="Points", kind="kpi"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "SURF builds each surface from keyless data and states its source and as-of date. "
            "Missing observations are gaps (null cells), never zeros. A provider failure returns "
            "provider_unavailable with the reason. The catalogue groups surfaces into Volatility, "
            "Rates, Credit, Commodities, FX, Risk and Custom, with each surface's data tier "
            "(live, computed, reference, user or unavailable)."
        ),
        formula_dict={
            "CIPForward": Formula(
                expression=r"F = S \cdot \frac{1 + r_{quote} t}{1 + r_{base} t}",
                variables={"S": "Spot", "r_base": "Base money-market rate", "r_quote": "Quote money-market rate", "t": "tenor / 360"},
                notes="Covered interest parity, money-market ACT/360.",
            ),
            "Crack321": Formula(
                expression=r"\frac{2 \cdot RBOB \cdot 42 + HO \cdot 42}{3} - WTI",
                variables={"RBOB": "$/gal", "HO": "$/gal", "WTI": "$/bbl"},
            ),
        },
        field_dict={
            "surface": FieldDef(description="Surface id that was computed.", source="input"),
            "surface_grid": FieldDef(description="Grid z[y][x] with x_labels and y_labels; null is a gap.", source="computed"),
            "missing": FieldDef(description="Requested items with no data.", source="computed"),
            "lineage": FieldDef(description="Sources, as-of, row counts and the fetch log.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="surf_catalogue_lists_every_category",
                description="The catalogue returns the seven categories and each surface names its tier and views.",
                inputs={"surface": "catalogue"},
                assertions=["status_equals_ok", "categories_complete"],
            ),
            SemanticTest(
                name="surf_provider_outage_does_not_fabricate_cells",
                description="When FRED returns nothing for OAS, status is provider_unavailable and no grid values are invented.",
                inputs={"surface": "oas"},
                assertions=["status_equals_provider_unavailable", "surface_grid_is_null"],
            ),
        ],
    )


__all__ = ["surf"]
