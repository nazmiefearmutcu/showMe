"""CDSW — CDS Pricer (single-name credit default swap, protection buyer's view).

ISDA-style simplified pricing on the shared FRED Treasury discount curve.
One user-supplied flat market spread and one recovery rate calibrate a flat
hazard rate. The response gives upfront value and points, risky PV01, the
par spread, the hazard rate and the survival curve. Nothing is filled in for
the spread or recovery: a missing value is an input_required state.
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
    AlertingSpec,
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
def cdsw() -> FunctionManifest:
    return FunctionManifest(
        code="CDSW",
        name="CDS Pricer",
        category=Category.DERIVATIVES,
        intent=(
            "Price a single-name CDS from the protection buyer's side: upfront value and points, risky PV01, "
            "par spread, hazard rate and survival, on the Treasury discount curve with the basis stated."
        ),
        asset_classes=[AssetClass.BOND],
        inputs=[
            InputSpec(
                name="spread_bps",
                label="Market spread",
                control=ControlKind.NUMBER,
                required=True,
                description="Flat market CDS spread in basis points, from a quote you trust. Never filled in by the function.",
                min=0,
                max=20000,
                step=1,
                unit="bp",
            ),
            InputSpec(
                name="recovery_pct",
                label="Recovery",
                control=ControlKind.NUMBER,
                required=True,
                description="Recovery rate on default, in percent. Required; a common assumption is 40.",
                min=0,
                max=99.9,
                step=0.5,
                unit="%",
            ),
            InputSpec(
                name="coupon_bps",
                label="Contract coupon",
                control=ControlKind.SELECT,
                required=False,
                description="Running premium of the contract in basis points. Standard contracts use 100 or 500.",
                options=[100, 500],
                unit="bp",
            ),
            InputSpec(
                name="maturity_years",
                label="Maturity (years)",
                control=ControlKind.NUMBER,
                required=False,
                description="Contract maturity from the curve as-of date, up to the longest curve point (30Y).",
                min=0.25,
                max=30,
                step=0.25,
                unit="years",
            ),
            InputSpec(
                name="notional",
                label="Notional",
                control=ControlKind.NUMBER,
                required=False,
                description="Protection notional in currency units. Sizing only.",
                min=1,
                step=100000,
            ),
            InputSpec(
                name="provider_mode",
                label="Data mode",
                control=ControlKind.PROVIDER_MODE,
                required=False,
                description="Preferred provider mode; the chain reports any downgrade.",
                options=[DataMode.LIVE_OFFICIAL.value, DataMode.PROVIDER_UNAVAILABLE.value],
            ),
        ],
        defaults={
            "coupon_bps": 100,
            "maturity_years": 5,
            "notional": 10000000,
            "provider_mode": DataMode.LIVE_OFFICIAL.value,
        },
        provider_chain=ProviderChain(
            primary="fred_csv",
            fallbacks=[],
            acceptable_modes=[DataMode.LIVE_OFFICIAL, DataMode.PROVIDER_UNAVAILABLE],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "as_of", "curve_basis", "upfront_points", "risky_pv01", "survival_curve"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", label="Date"),
            y_axis=AxisSpec(type="numeric", unit="%", label="Survival"),
            panes=[PaneGrammar(name="survival", series_kind="line", height_pct=100)],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="t_years", label="Years", kind="number", format="%.2f"),
                ColumnSpec(key="date", label="Date", kind="date"),
                ColumnSpec(key="survival_pct", label="Survival", kind="percent", unit="%", format="%.4f"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="upfront_points", label="Upfront", kind="big_number", unit="points"),
                CardSlot(key="breakeven_spread_bps", label="Par spread", kind="kpi", unit="bp"),
                CardSlot(key="risky_pv01", label="Risky PV01", kind="kpi", unit="currency"),
                CardSlot(key="hazard_rate", label="Hazard", kind="kpi", unit="%"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
            ],
        ),
        methodology=(
            "CDSW calibrates a flat hazard rate so the model par spread equals the supplied market spread, using "
            "survival exp(-h t) and quarterly premiums with accrual on default. The protection leg pays (1 - "
            "recovery) at each quarter's default probability, discounted at the midpoint. Value to the protection "
            "buyer is protection leg PV minus premium leg PV on the contract coupon; positive means the buyer "
            "receives an upfront payment. Risky PV01 is the premium-leg change per 1bp of coupon. Upfront points "
            "are the value as a percent of notional. Spread and recovery are never filled in: a missing value "
            "returns input_required. The hazard term structure is flat because only one spread is supplied. The "
            "discount curve is the Treasury proxy shared with SWPM, not a dealer OIS curve."
        ),
        formula_dict={
            "hazard_rate": Formula(
                expression=r"s \approx h\,(1 - R)",
                variables={"s": "market spread", "R": "recovery", "h": "flat hazard rate"},
                notes="Credit triangle is only the starting bracket; the calibrated h matches the model par spread to s.",
            ),
            "upfront_value": Formula(
                expression=r"V_{buyer} = N\,(1-R)\sum_i DF(t_i^{mid})\,\Delta Q_i - N\,c\,\mathrm{RPV01}",
                variables={"N": "notional", "c": "contract coupon", "RPV01": "risky annuity"},
            ),
        },
        field_dict={
            "upfront_value": FieldDef(unit="currency", description="Value to the protection buyer: positive means the buyer receives.", source="fred_csv"),
            "upfront_points": FieldDef(unit="points", description="Upfront value as a percent of notional.", source="fred_csv"),
            "risky_pv01": FieldDef(unit="currency per bp", description="Premium-leg PV change per 1bp of coupon.", source="fred_csv"),
            "breakeven_spread_bps": FieldDef(unit="bp", description="Model par spread (the coupon at which value is zero).", source="fred_csv"),
            "hazard_rate": FieldDef(unit="%", description="Flat annual hazard rate calibrated to the supplied spread.", source="fred_csv"),
            "survival_curve": FieldDef(unit="%", description="Model survival probability at each quarter.", source="fred_csv"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=AlertingSpec(conditions=["spread_above", "spread_below", "upfront_above"], delivery=["tray", "log"]),
        semantic_tests=[
            SemanticTest(
                name="cdsw_par_spread_reproduces_market_spread",
                description="The calibrated hazard makes the model par spread equal the supplied spread.",
                inputs={"spread_bps": 120, "recovery_pct": 40, "coupon_bps": 100},
                assertions=["breakeven_spread_bps_equals_spread_bps"],
            ),
            SemanticTest(
                name="cdsw_missing_spread_is_input_required",
                description="No spread means no price: missing spread_bps returns input_required and no upfront.",
                inputs={"recovery_pct": 40},
                assertions=["status_input_required", "upfront_value_absent"],
            ),
            SemanticTest(
                name="cdsw_missing_recovery_is_input_required",
                description="Recovery is never assumed: missing recovery_pct returns input_required.",
                inputs={"spread_bps": 120},
                assertions=["status_input_required", "upfront_value_absent"],
            ),
            SemanticTest(
                name="cdsw_survival_is_monotone_decreasing",
                description="The survival curve starts at 100 percent and never rises.",
                inputs={"spread_bps": 300, "recovery_pct": 40},
                assertions=["survival_starts_at_100", "survival_non_increasing"],
            ),
            SemanticTest(
                name="cdsw_curve_outage_is_provider_unavailable",
                description="When FRED returns no usable DGS* yields the function reports provider_unavailable, not a model curve.",
                inputs={"spread_bps": 120, "recovery_pct": 40},
                assertions=["status_provider_unavailable", "no_rows_returned"],
            ),
        ],
    )


__all__ = ["cdsw"]
