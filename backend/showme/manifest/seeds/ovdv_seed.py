"""OVDV — OTC FX Volatility Surface.

FX analogue of IVOL: tenor (1W/1M/3M/6M/1Y...) × delta bucket
(10P/25P/ATM/25C/10C) implied-vol surface for a chosen currency pair.
Inputs are quoted via the standard OTC FX vol triplet (ATM, 25Δ
risk-reversal, 25Δ butterfly) so the surface model assumptions are
explicit.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    ChartKind,
    ControlKind,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    AxisSpec,
    CachingPolicy,
    CardSchema,
    CardSlot,
    ChartGrammar,
    ColumnSpec,
    FieldDef,
    Formula,
    FunctionManifest,
    InputSpec,
    OutputContract,
    PaneGrammar,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def ovdv() -> FunctionManifest:
    return FunctionManifest(
        code="OVDV",
        name="FX Option Volatility Surface",
        category=Category.FX,
        intent=(
            "Render the OTC FX implied-volatility surface across standard "
            "tenors and delta buckets for a currency pair, with the ATM, "
            "25-delta risk-reversal, and 25-delta butterfly inputs visible."
        ),
        asset_classes=[AssetClass.FX, AssetClass.OPTION],
        inputs=[
            InputSpec(
                name="pair",
                label="Pair",
                control=ControlKind.SYMBOL_PICKER,
                required=True,
                description="FX pair, e.g. EURUSD, USDJPY, GBPUSD.",
            ),
            InputSpec(
                name="tenors",
                label="Tenors",
                control=ControlKind.MULTISELECT,
                required=True,
                description="Standard OTC FX expiry buckets.",
                options=["1W", "2W", "1M", "2M", "3M", "6M", "9M", "1Y", "2Y"],
            ),
            InputSpec(
                name="delta_buckets",
                label="Delta Buckets",
                control=ControlKind.MULTISELECT,
                required=True,
                description="Delta-quoted strike points across the smile.",
                options=["10P", "25P", "ATM", "25C", "10C"],
            ),
            InputSpec(
                name="atm_vol",
                label="ATM Vol",
                control=ControlKind.NUMBER,
                required=True,
                description="ATM implied vol (decimal, e.g. 0.085 = 8.5%).",
                min=0.0,
                max=2.0,
                step=0.0005,
                unit="vol",
            ),
            InputSpec(
                name="risk_reversal_25d",
                label="25Δ RR",
                control=ControlKind.NUMBER,
                required=False,
                description=(
                    "Optional 25-delta risk reversal, decimal vol (0.002 = 0.2 vol points). "
                    "Blank means not quoted; the smile is drawn only when both 25Δ RR and BF are given."
                ),
                min=-0.10,
                max=0.10,
                step=0.0001,
                unit="vol",
            ),
            InputSpec(
                name="butterfly_25d",
                label="25Δ BF",
                control=ControlKind.NUMBER,
                required=False,
                description=(
                    "Optional 25-delta butterfly, decimal vol (0.0015 = 0.15 vol points). "
                    "Blank means not quoted; the smile is drawn only when both 25Δ RR and BF are given."
                ),
                min=0.0,
                max=0.10,
                step=0.0001,
                unit="vol",
            ),
            InputSpec(
                name="vol_source",
                label="Vol Source",
                control=ControlKind.SELECT,
                required=True,
                description="Where the vol triplet comes from.",
                options=["user_inputs", "reference_model", "vendor_otc"],
            ),
            InputSpec(
                name="dte_min",
                label="DTE min",
                control=ControlKind.NUMBER,
                required=False,
                description=(
                    "Shortest days-to-expiry included, in calendar days (1M = 30.4). "
                    "Empty means no lower bound."
                ),
                min=0.0,
                max=3650.0,
                step=1.0,
                unit="days",
            ),
            InputSpec(
                name="dte_max",
                label="DTE max",
                control=ControlKind.NUMBER,
                required=False,
                description=(
                    "Longest days-to-expiry included, in calendar days. Empty means no upper bound. "
                    "Tenors outside the window are not computed and are named in the warnings."
                ),
                min=0.0,
                max=3650.0,
                step=1.0,
                unit="days",
            ),
            InputSpec(
                name="strike_window_pct",
                label="Strike window",
                control=ControlKind.NUMBER,
                required=False,
                description=(
                    "Keep a delta wing only when its strike lies within this percent of the forward. "
                    "The strike is the Black-76 forward-delta offset at that tenor's ATM vol. "
                    "0 keeps every delta bucket (seed default). The ATM point is always kept."
                ),
                min=0.0,
                max=100.0,
                step=5.0,
                unit="%",
            ),
            InputSpec(
                name="iv_method",
                label="IV method",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "Estimator behind the ATM vol. FX option quotes are not available, so there is no "
                    "solver to choose: realized_stdev (close-to-close sample stdev, default) or "
                    "realized_ewma (RiskMetrics EWMA, lambda 0.94). Ignored when atm_vol is supplied."
                ),
                options=["realized_stdev", "realized_ewma"],
            ),
            InputSpec(
                name="lookback",
                label="Lookback",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "Trailing daily-close history the realized-vol anchor is drawn from: 1D, 5D (7 calendar "
                    "days), 1M, 3M or 1Y (400 calendar days, the seed default). A tenor whose window is longer "
                    "than the history is computed over the returns available and says so. 1D holds one or two "
                    "daily closes, too few for a realized-vol estimate, so it reports the vol as unavailable. "
                    "Free yfinance history; option-chain history is not available."
                ),
                options=["1D", "5D", "1M", "3M", "1Y"],
            ),
            InputSpec(
                name="start_date",
                label="Start date",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "First day of the realized-vol history (YYYY-MM-DD). Overrides the lookback. "
                    "Blank means the lookback applies."
                ),
            ),
            InputSpec(
                name="end_date",
                label="End date",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Last day of the realized-vol history (YYYY-MM-DD). Blank means the latest close. "
                    "With only an end date the lookback counts back from it."
                ),
            ),
            InputSpec(
                name="provider_mode",
                label="Data mode",
                control=ControlKind.PROVIDER_MODE,
                required=False,
                description="Preferred data mode for the vol triplet.",
                options=[
                    DataMode.LIVE_OFFICIAL.value,
                    DataMode.DELAYED_REFERENCE.value,
                    DataMode.MODELED.value,
                    DataMode.CACHED_SNAPSHOT.value,
                ],
            ),
        ],
        defaults={
            "pair": "EURUSD",
            "tenors": ["1W", "1M", "3M", "6M", "1Y"],
            "delta_buckets": ["10P", "25P", "ATM", "25C", "10C"],
            "atm_vol": 0.085,
            "vol_source": "user_inputs",
            "strike_window_pct": 0.0,
            "iv_method": "realized_stdev",
            "lookback": "1Y",
            "provider_mode": DataMode.MODELED.value,
        },
        provider_chain=ProviderChain(
            primary="fx_vol_otc",
            fallbacks=["reference_model", "cached_snapshot"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.DELAYED_REFERENCE,
                DataMode.MODELED,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(
            ttl_seconds=120,
            scope="per_input",
            persist=False,
        ),
        output_contract=OutputContract(
            must_have=["pair", "as_of", "surface", "vol_source", "data_mode"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.SURFACE,
            x_axis=AxisSpec(type="category", unit="delta", label="Delta bucket"),
            y_axis=AxisSpec(type="category", unit="tenor", label="Tenor"),
            panes=[
                PaneGrammar(name="vol_surface", series_kind="area", height_pct=70),
                PaneGrammar(name="atm_term", series_kind="line", height_pct=30),
            ],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="tenor", label="Tenor", kind="text"),
                ColumnSpec(key="delta", label="Δ Bucket", kind="tag"),
                ColumnSpec(key="vol", label="Vol", kind="percent", format="%.4f"),
                ColumnSpec(key="vol_decimal", label="Vol (dec.)", kind="number", format="%.6f"),
                ColumnSpec(key="tenor_years", label="Years", kind="number", format="%.4f"),
                ColumnSpec(key="source_mode", label="Source", kind="tag"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="pair", label="Pair", kind="badge"),
                CardSlot(key="atm_vol_pct", label="ATM Vol", kind="big_number", unit="%"),
                CardSlot(key="risk_reversal_25d_pct", label="25Δ RR", kind="kpi", unit="%"),
                CardSlot(key="butterfly_25d_pct", label="25Δ BF", kind="kpi", unit="%"),
                CardSlot(key="vol_source", label="Source", kind="badge"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "OVDV builds an OTC FX volatility surface from the standard "
            "tenor × delta-bucket grid. The ATM vol anchors each tenor, "
            "shifted by a small term-structure step. Per-delta wings come "
            "from the 25-delta risk-reversal (RR) and 25-delta butterfly "
            "(BF): 25P uses BF − RR/2, 25C uses BF + RR/2; 10P/10C add "
            "extra smile curvature. When no live OTC FX vol vendor is "
            "configured the surface is labelled reference_model so the user "
            "can never mistake it for vendor-quoted data. vol_source is "
            "exposed on the card schema to keep the model assumptions "
            "first-class."
        ),
        formula_dict={
            "wing_25_put": Formula(
                expression=r"\sigma_{25P} = \sigma_{ATM} + BF_{25} - \tfrac{1}{2} RR_{25}",
                variables={
                    "sigma_ATM": "ATM vol at the tenor",
                    "BF_25": "25-delta butterfly",
                    "RR_25": "25-delta risk reversal",
                },
            ),
            "wing_25_call": Formula(
                expression=r"\sigma_{25C} = \sigma_{ATM} + BF_{25} + \tfrac{1}{2} RR_{25}",
                variables={},
            ),
            "term_step": Formula(
                expression=r"\sigma_{ATM}(t_i) = \sigma_{ATM}(t_0) + i \cdot \Delta_{term}",
                variables={"Delta_term": "Per-tenor term-structure step (calibration)"},
                notes="Reference-model term slope only; vendor mode replaces with the quoted ATM curve.",
            ),
        },
        field_dict={
            "surface[].tenor": FieldDef(description="Option expiry bucket.", source="user_inputs|vendor"),
            "surface[].delta": FieldDef(description="FX delta bucket (10P/25P/ATM/25C/10C).", source="convention"),
            "surface[].vol": FieldDef(unit="%", description="Implied volatility in percent.", source="derived"),
            "surface[].vol_decimal": FieldDef(unit="decimal", description="Implied volatility as a decimal.", source="derived"),
            "surface[].tenor_years": FieldDef(unit="years", description="Tenor expressed in years.", source="derived"),
            "atm_vol_pct": FieldDef(unit="%", description="Input ATM vol echoed back as percent.", source="input"),
            "risk_reversal_25d_pct": FieldDef(unit="%", description="Input 25Δ RR echoed back as percent.", source="input"),
            "butterfly_25d_pct": FieldDef(unit="%", description="Input 25Δ BF echoed back as percent.", source="input"),
            "controls": FieldDef(description="Applied DTE window, strike window and IV method, each with its source (user, seed_default or unbounded).", source="input|seed"),
            "excluded_tenors": FieldDef(description="Tenors left out by the DTE window.", source="derived"),
            "removed_cells": FieldDef(description="Delta wings left out by the strike window.", source="derived"),
            "history": FieldDef(description="Applied realized-vol history window: source, lookback (with its source), start and end dates, fetch start and any ignored input named in warnings.", source="input|seed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="ovdv_surface_axes_are_tenor_and_delta",
                description=(
                    "OVDV renders a tenor×delta vol surface; every cell carries a finite "
                    "implied-vol value."
                ),
                inputs={"pair": "EURUSD", "tenors": ["1W", "1M", "3M", "6M", "1Y"]},
                assertions=[
                    "y_axis_is_tenor",
                    "x_axis_is_delta",
                    "every_cell_has_finite_vol",
                ],
            ),
            SemanticTest(
                name="ovdv_inputs_visible_on_card",
                description=(
                    "Model assumptions are visible — ATM, RR, BF, and vol_source are "
                    "exposed on the card schema and echoed in the payload."
                ),
                inputs={
                    "pair": "EURUSD",
                    "atm_vol": 0.085,
                    "risk_reversal_25d": 0.002,
                    "butterfly_25d": 0.0015,
                    "vol_source": "reference_model",
                },
                assertions=[
                    "atm_vol_pct_card_present",
                    "risk_reversal_25d_pct_card_present",
                    "butterfly_25d_pct_card_present",
                    "vol_source_card_present",
                ],
            ),
            SemanticTest(
                name="ovdv_reference_surface_labels_source_mode",
                description=(
                    "Reference-model surface is labelled source_mode in every row so it "
                    "can never be confused with vendor-quoted vols."
                ),
                inputs={"pair": "EURUSD", "vol_source": "reference_model"},
                assertions=["every_surface_row_has_source_mode"],
            ),
        ],
    )


__all__ = ["ovdv"]
