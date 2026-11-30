"""GC3D — Yield Curve Surface (tenor × time → yield grid).

A date-by-tenor US Treasury yield grid so the user can read curve drift
over a look-back window. The engine returns a ``surface`` array of
{date, tenor, tenor_years, yield} points. Live mode fans out the selected
FRED series for the chosen dataset (nominal, real, breakeven or forward). There
is no template: when FRED returns nothing the engine reports provider_unavailable.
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
def gc3d() -> FunctionManifest:
    return FunctionManifest(
        code="GC3D",
        name="Yield Curve Surface",
        category=Category.BONDS_RATES,
        intent=(
            "Render a tenor × time yield surface so the analyst can read curve"
            " drift, parallel shifts, and twist over a look-back window without"
            " flipping between historical snapshots."
        ),
        asset_classes=[AssetClass.BOND, AssetClass.RATE],
        inputs=[
            InputSpec(
                name="country",
                label="Country",
                control=ControlKind.SELECT,
                required=True,
                description="Sovereign issuer whose surface is rendered.",
                options=["US"],
            ),
            InputSpec(
                name="days",
                label="Look-back",
                control=ControlKind.NUMBER,
                required=False,
                description="Look-back window in days. Clamped to [1, 3650].",
                min=1,
                max=3650,
                step=1,
                unit="days",
            ),
            InputSpec(
                name="start",
                label="Start date",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Custom range start, YYYY-MM-DD. Used only with end; empty means the look-back applies."
                ),
            ),
            InputSpec(
                name="end",
                label="End date",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Custom range end, YYYY-MM-DD (capped at today). Used only with start; empty means the look-back applies."
                ),
            ),
            InputSpec(
                name="tenors",
                label="Tenors",
                control=ControlKind.MULTISELECT,
                required=False,
                description="Curve points to include along the tenor axis.",
                options=["3M", "6M", "1Y", "2Y", "3Y", "5Y", "7Y", "10Y", "20Y", "30Y"],
            ),
            InputSpec(
                name="reference",
                label="Reference template (retired)",
                control=ControlKind.BOOLEAN,
                required=False,
                description="Retired. Accepted for old callers; a true value returns an explicit unavailable state, never template numbers.",
            ),
            InputSpec(
                name="dataset",
                label="Dataset",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "nominal: Treasury par yields (DGS*). real: TIPS yields (DFII*, 5Y to 30Y). "
                    "breakeven: nominal minus real with FRED T5YIE/T10YIE cross-check. "
                    "forward: simple forwards between consecutive selected tenors."
                ),
                options=["nominal", "real", "breakeven", "forward"],
            ),
            InputSpec(
                name="provider_mode",
                label="Data mode",
                control=ControlKind.PROVIDER_MODE,
                required=False,
                description="Preferred provider mode; chain may downgrade and report it.",
                options=[
                    DataMode.LIVE_OFFICIAL.value,
                    DataMode.MODELED.value,
                    DataMode.CACHED_SNAPSHOT.value,
                ],
            ),
        ],
        defaults={
            "country": "US",
            "days": 365,
            "tenors": ["3M", "6M", "1Y", "2Y", "5Y", "10Y", "30Y"],
            "dataset": "nominal",
            "provider_mode": DataMode.LIVE_OFFICIAL.value,
        },
        provider_chain=ProviderChain(
            primary="fred",
            fallbacks=["cached_snapshot"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.MODELED,
                DataMode.CACHED_SNAPSHOT,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["surface", "tenors", "dates", "summary", "data_mode"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.SURFACE,
            x_axis=AxisSpec(type="numeric", unit="years", label="Tenor"),
            y_axis=[
                AxisSpec(type="time", unit="date", label="Date"),
                AxisSpec(type="numeric", unit="%", label="Yield"),
            ],
            panes=[
                PaneGrammar(name="surface", series_kind="area", height_pct=70),
                PaneGrammar(name="atm_term_today", series_kind="line", height_pct=30),
            ],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date", label="Date", kind="date"),
                ColumnSpec(key="tenor", label="Tenor", kind="tag", width_hint=72),
                ColumnSpec(key="tenor_years", label="Years", kind="number", format="%.2f"),
                ColumnSpec(key="yield", label="Yield", kind="percent", unit="%", format="%.3f"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="points", label="Points", kind="kpi"),
                CardSlot(key="dates", label="Dates", kind="kpi"),
                CardSlot(key="tenors", label="Tenors", kind="kpi"),
                CardSlot(key="days", label="Look-back", kind="kpi", unit="days"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "GC3D builds a date-by-tenor yield grid for the US Treasury curve. By default the engine fans out"
            " the selected tenors (FRED DGS3MO/DGS6MO/DGS1/DGS2/DGS3/DGS5/DGS7/DGS10/DGS20/DGS30) over the"
            " look-back window and emits a flat list of {date, tenor, tenor_years, yield} points with FRED"
            " observation dates passed through unchanged (no calendar normalisation). Other countries return"
            " input_error. The dataset input selects nominal DGS*, real DFII* (TIPS 5Y to 30Y), breakeven"
            " (nominal minus real on shared dates, cross-checked against FRED T5YIE/T10YIE) or forward"
            " (simple forwards between consecutive selected tenors, method stated in methodology). When FRED"
            " returns nothing the response is provider_unavailable with no surface: no template values are"
            " ever served as data. ``days`` is clamped to [7, 3650]."
        ),
        formula_dict={},
        field_dict={
            "surface[].date": FieldDef(unit="date", description="Observation date.", source="fred"),
            "surface[].tenor": FieldDef(description="Treasury maturity label.", source="catalog"),
            "surface[].tenor_years": FieldDef(unit="years", description="Numeric maturity for ordering.", source="catalog"),
            "surface[].value": FieldDef(
                unit="%",
                description="Dataset metric: nominal or real yield (%), breakeven (pp) or simple forward rate (%).",
                source="fred",
            ),
            "surface[].yield": FieldDef(
                unit="%",
                description="Legacy alias of surface[].value for nominal and real datasets.",
                source="fred",
            ),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="gc3d_surface_spans_dates_and_tenors",
                description=(
                    "Surface array contains points across at least 3 distinct dates × all selected tenors"
                    " so the date x tenor grid has real extent to draw."
                ),
                inputs={"days": 90},
                assertions=[
                    "surface_distinct_dates_at_least_3",
                    "surface_distinct_tenors_equals_selected",
                    "surface_total_points_equals_dates_times_tenors",
                ],
            ),
            SemanticTest(
                name="gc3d_days_clamped_to_bounds",
                description="A days=999999 request is clamped to 3650 and a days=0 to 7.",
                inputs={"days": 999999},
                assertions=["days_clamped_to_3650"],
            ),
            SemanticTest(
                name="gc3d_reference_template_removed",
                description=(
                    "A reference=true request returns an explicit unavailable state with no surface:"
                    " GC3D never serves template numbers as data."
                ),
                inputs={"reference": True},
                assertions=["status_provider_unavailable_and_no_surface_points"],
            ),
            SemanticTest(
                name="gc3d_breakeven_dataset_uses_fred_pair",
                description=(
                    "Breakeven is nominal minus real per tenor on shared dates, with the FRED published"
                    " breakeven cross-check reported in bp."
                ),
                inputs={"dataset": "breakeven"},
                assertions=["breakeven_points_are_nominal_minus_real"],
            ),
            SemanticTest(
                name="gc3d_live_routes_to_fred",
                description="Live mode (reference off) lists FRED in the provenance source list.",
                inputs={"reference": False},
                assertions=["provider_chain_used_fred"],
            ),
        ],
    )


__all__ = ["gc3d"]
