"""TPCL - Trade Policy Calculator (tariff cost and benefit, barrier removal, sensitivity grid)."""

from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def tpcl() -> FunctionManifest:
    return FunctionManifest(
        code="TPCL",
        name="Trade Policy Calculator",
        category=Category.MACRO,
        intent=(
            "Tariff cost and benefit for user-set inputs: tariff revenue, deadweight loss, the efficiency gain "
            "from barrier removal and a sensitivity grid over tariff rate and elasticity. Every formula is shown "
            "with the result. Elasticity has no default: it must be set."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[
            InputSpec(
                name="mode",
                label="Calculator",
                control=ControlKind.SELECT,
                required=True,
                description="Which calculator to run. Each mode reads only the inputs it names.",
                options=[
                    "tariff",
                    "trade_gdp",
                    "viner",
                    "quota",
                    "subsidy",
                    "ntb",
                ],
            ),
            InputSpec(
                name="import_value_usd",
                label="Import value (USD)",
                control=ControlKind.NUMBER,
                required=False,
                description="Baseline imports of the good at world price, in USD (tariff, quota and NTB modes).",
            ),
            InputSpec(
                name="trade_usd",
                label="Total trade (USD)",
                control=ControlKind.NUMBER,
                required=False,
                description="Exports plus imports for one year, in USD (trade-to-GDP mode).",
            ),
            InputSpec(
                name="gdp_usd",
                label="GDP (USD)",
                control=ControlKind.NUMBER,
                required=False,
                description="Nominal GDP for the same year and currency (trade-to-GDP mode).",
            ),
            InputSpec(
                name="country",
                label="Country (ISO3)",
                control=ControlKind.TEXT,
                required=False,
                description="Trade-to-GDP mode: fetch the latest World Bank NE.TRD.GNFS.ZS value for this country (for example USA). Empty means use the trade and GDP you type.",
            ),
            InputSpec(
                name="nonmember_imports_usd",
                label="Imports from non-member (USD)",
                control=ControlKind.NUMBER,
                required=False,
                description="Imports before the agreement, from the outside partner at world price (Viner mode).",
            ),
            InputSpec(
                name="cost_ratio",
                label="Cost ratio (member / non-member)",
                control=ControlKind.NUMBER,
                required=False,
                description="Your estimate of member world price divided by non-member world price (Viner mode).",
            ),
            InputSpec(
                name="creation_volume_usd",
                label="Trade creation volume (USD)",
                control=ControlKind.NUMBER,
                required=False,
                description="Member imports replacing domestic output, at world price (Viner mode, optional).",
            ),
            InputSpec(
                name="domestic_premium_pct",
                label="Domestic cost premium (%)",
                control=ControlKind.NUMBER,
                required=False,
                description="Domestic cost above member cost, in percent (Viner mode, optional).",
            ),
            InputSpec(
                name="cut_pct",
                label="Import cut from quota (%)",
                control=ControlKind.NUMBER,
                required=False,
                description="Share of imports removed by the quota, between 0 and 100 (quota mode).",
            ),
            InputSpec(
                name="output_value_usd",
                label="Domestic output value (USD)",
                control=ControlKind.NUMBER,
                required=False,
                description="Baseline domestic output value at world price (subsidy mode).",
            ),
            InputSpec(
                name="supply_elasticity",
                label="Supply elasticity",
                control=ControlKind.NUMBER,
                required=False,
                description="Your assumption: percentage rise in output per percent rise in price (subsidy mode).",
            ),
            InputSpec(
                name="subsidy_pct",
                label="Subsidy (% of price)",
                control=ControlKind.NUMBER,
                required=False,
                description="Production subsidy as a share of world price, 0 to 100 (subsidy mode).",
            ),
            InputSpec(
                name="ave_pct",
                label="Ad valorem equivalent (%)",
                control=ControlKind.NUMBER,
                required=False,
                description="Your estimate of a non-tariff barrier as a tariff-equivalent percent (NTB mode).",
            ),
            InputSpec(
                name="tariff_pct",
                label="Tariff (%)",
                control=ControlKind.NUMBER,
                required=False,
                description="Ad valorem tariff in percent (0 to 500). Tariff and Viner modes.",
            ),
            InputSpec(
                name="elasticity",
                label="Import demand elasticity",
                control=ControlKind.NUMBER,
                required=False,
                description="Your assumption: percentage fall in imports per percent rise in price (above 0). Tariff, quota and NTB modes.",
            ),
            InputSpec(
                name="pass_through",
                label="Pass-through (0 to 1)",
                control=ControlKind.NUMBER,
                required=False,
                description="Share of the tariff passed to domestic prices. Defaults to 1.0 and is labelled an assumption.",
            ),
        ],
        defaults={"pass_through": 1.0},
        provider_chain=ProviderChain(
            primary="user_inputs",
            fallbacks=[],
            acceptable_modes=[DataMode.MODELED],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "mode"],
            rows=False,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "Small-country partial equilibrium: world prices fixed, no retaliation. Import change = -e*p*t, "
            "revenue = t*M1, deadweight loss = 0.5*p*t*(M0-M1). Inputs are tagged user or assumption in the output."
        ),
        field_dict={
            "scenario.deadweight_loss_usd": FieldDef(unit="USD", description="Triangle loss from the tariff.", source="derived"),
            "scenario.tariff_revenue_usd": FieldDef(unit="USD", description="Tariff times post-tariff imports.", source="derived"),
            "barrier_removal_efficiency_gain_usd": FieldDef(unit="USD", description="Deadweight loss avoided on removal.", source="derived"),
            "inputs": FieldDef(description="Each input with its value and source (user or assumption).", source="user"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="tpcl_missing_elasticity_is_needs_input",
                description="Without an elasticity the status is needs_input and no default is used.",
                inputs={"import_value_usd": 1000, "tariff_pct": 10},
                assertions=["status_needs_input", "missing_contains_elasticity"],
            ),
        ],
    )


__all__ = ["tpcl"]
