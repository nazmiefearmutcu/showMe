"""SWPM — Swap Manager (interest-rate swap pricer).

Values a vanilla fixed-for-floating swap on the FRED Treasury par-yield curve
(keyless, shared with CRVF and GC3D). Reports the value to the chosen side,
the par swap rate, fixed and floating leg PVs, DV01 by leg and per-period
schedules. The curve basis is a Treasury proxy, not a dealer OIS curve.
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
def swpm() -> FunctionManifest:
    return FunctionManifest(
        code="SWPM",
        name="Swap Manager",
        category=Category.DERIVATIVES,
        intent=(
            "Value a plain-vanilla interest-rate swap from the Treasury curve: swap value, par rate, "
            "leg PVs, DV01 and the cash-flow schedule, with the curve basis stated."
        ),
        asset_classes=[AssetClass.BOND, AssetClass.RATE],
        inputs=[
            InputSpec(
                name="notional",
                label="Notional",
                control=ControlKind.NUMBER,
                required=False,
                description="Swap notional in currency units. Sizing only; it does not change the rates.",
                min=1,
                step=100000,
            ),
            InputSpec(
                name="tenor_years",
                label="Tenor (years)",
                control=ControlKind.NUMBER,
                required=True,
                description="Swap maturity from the curve as-of date, up to the longest curve point (30Y).",
                min=0.25,
                max=30,
                step=0.25,
                unit="years",
            ),
            InputSpec(
                name="fixed_rate_pct",
                label="Fixed rate",
                control=ControlKind.NUMBER,
                required=False,
                description="Contract fixed rate in percent. Required for the swap value and fixed leg; the par rate is shown without it.",
                min=-50,
                max=50,
                step=0.01,
                unit="%",
            ),
            InputSpec(
                name="direction",
                label="Side",
                control=ControlKind.SELECT,
                required=False,
                description="payer pays fixed and receives floating; receiver is the reverse.",
                options=["payer", "receiver"],
            ),
            InputSpec(
                name="fixed_frequency",
                label="Fixed frequency",
                control=ControlKind.SELECT,
                required=False,
                description="Fixed coupons per year.",
                options=[1, 2],
            ),
            InputSpec(
                name="float_frequency",
                label="Floating frequency",
                control=ControlKind.SELECT,
                required=False,
                description="Floating resets per year.",
                options=[1, 2, 4, 12],
            ),
            InputSpec(
                name="use_sofr",
                label="Use SOFR fixing",
                control=ControlKind.BOOLEAN,
                required=False,
                description="Default true: FRED SOFR fixes only the first floating coupon when available.",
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
            "notional": 10000000,
            "tenor_years": 5,
            "direction": "payer",
            "fixed_frequency": 2,
            "float_frequency": 4,
            "use_sofr": True,
            "provider_mode": DataMode.LIVE_OFFICIAL.value,
        },
        provider_chain=ProviderChain(
            primary="fred_csv",
            fallbacks=[],
            acceptable_modes=[DataMode.LIVE_OFFICIAL, DataMode.PROVIDER_UNAVAILABLE],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "as_of", "curve_basis", "par_swap_rate", "floating_leg_pv", "curve"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.ATTRIBUTION_BAR,
            x_axis=AxisSpec(type="category", label="Leg"),
            y_axis=AxisSpec(type="numeric", unit="currency", label="PV"),
            panes=[PaneGrammar(name="legs", series_kind="bar", height_pct=100)],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="period", label="Period", kind="number", format="%d"),
                ColumnSpec(key="end_years", label="Years", kind="number", format="%.2f"),
                ColumnSpec(key="pay_date", label="Pay date", kind="date"),
                ColumnSpec(key="accrual", label="Accrual", kind="number", format="%.4f"),
                ColumnSpec(key="discount_factor", label="DF", kind="number", format="%.6f"),
                ColumnSpec(key="fixed_pv", label="Fixed PV", kind="currency"),
                ColumnSpec(key="float_pv", label="Floating PV", kind="currency"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="swap_value", label="Swap value", kind="big_number", unit="currency"),
                CardSlot(key="par_swap_rate", label="Par rate", kind="kpi", unit="%"),
                CardSlot(key="position_dv01", label="DV01", kind="kpi", unit="currency per bp"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
            ],
        ),
        methodology=(
            "SWPM bootstraps a discount curve from FRED Treasury par yields (DGS1MO to DGS30): bills under 1Y "
            "use the simple money-market formula and 1Y and longer tenors are par bonds with semi-annual coupons, with "
            "log-linear discount factors between nodes. The floating leg is the sum of curve forwards, with an "
            "optional SOFR fixing for the first coupon. The swap value is floating PV minus fixed PV for a payer. "
            "The par rate is the fixed rate that makes the legs equal. DV01 is each leg's PV change for a full "
            "+1bp parallel bump and re-bootstrap. The curve is a Treasury proxy, not a dealer OIS curve, and each "
            "panel states it. Without a fixed rate the swap value and fixed leg are null, not zero."
        ),
        formula_dict={
            "discount_factor": Formula(
                expression=r"DF(t) = \exp\left(\ln DF(t_0) + w\,(\ln DF(t_1) - \ln DF(t_0))\right)",
                variables={"t_0, t_1": "bracketing curve nodes", "w": "linear weight in t"},
                notes="Log-linear in discount factor between bootstrapped nodes.",
            ),
            "par_swap_rate": Formula(
                expression=r"K_{par} = \frac{PV_{float}}{N \sum_i \tau_i\,DF(t_i)}",
                variables={"N": "notional", "tau_i": "fixed accrual", "DF(t_i)": "fixed-leg discount factor"},
            ),
        },
        field_dict={
            "swap_value": FieldDef(unit="currency", description="Position value to the chosen side at the curve as-of. Null without a fixed rate.", source="fred_csv"),
            "par_swap_rate": FieldDef(unit="%", description="Par fixed rate on the Treasury curve.", source="fred_csv"),
            "floating_leg_pv": FieldDef(unit="currency", description="PV of the projected floating coupons.", source="fred_csv"),
            "fixed_leg_pv": FieldDef(unit="currency", description="PV of the fixed coupons. Null without a fixed rate.", source="fred_csv"),
            "dv01.position": FieldDef(unit="currency per bp", description="Position PV change for a +1bp parallel curve move.", source="fred_csv"),
            "curve_basis": FieldDef(description="Curve basis statement: Treasury proxy, not a dealer OIS curve.", source="fred_csv"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=AlertingSpec(conditions=["par_rate_above", "par_rate_below"], delivery=["tray", "log"]),
        semantic_tests=[
            SemanticTest(
                name="swpm_par_rate_prices_to_zero",
                description="At the par rate the swap value is zero: the legs are equal by construction.",
                inputs={"tenor_years": 5},
                assertions=["swap_value_zero_at_par_rate"],
            ),
            SemanticTest(
                name="swpm_missing_fixed_rate_is_null_not_zero",
                description="Without fixed_rate_pct the swap value and fixed leg are null with status input_required.",
                inputs={"tenor_years": 5},
                assertions=["status_input_required", "swap_value_is_null", "fixed_leg_pv_is_null"],
            ),
            SemanticTest(
                name="swpm_tenor_beyond_curve_is_input_error",
                description="A tenor longer than the longest curve point is an input error, never an extrapolated price.",
                inputs={"tenor_years": 45},
                assertions=["status_input_error"],
            ),
            SemanticTest(
                name="swpm_curve_outage_is_provider_unavailable",
                description="When FRED returns no usable DGS* yields the function reports provider_unavailable, not a model curve.",
                inputs={"tenor_years": 5, "fixed_rate_pct": 4},
                assertions=["status_provider_unavailable", "no_rows_returned"],
            ),
        ],
    )


__all__ = ["swpm"]
