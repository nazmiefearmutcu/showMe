"""NSIG — News Signals (trending tickers, volume spikes, cross-story signals, geography, markets).

Backend handler is ``engine/functions/news/nsig.py``. Every panel is derived from Awareness
story leads over a 168-hour lookback; the spike detector stays in ``warming`` until 24 hours
with stories exist, and prediction markets come from the POLY handler as market-implied odds.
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
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def nsig() -> FunctionManifest:
    return FunctionManifest(
        code="NSIG",
        name="News Signals",
        category=Category.NEWS_INTEL,
        intent=(
            "Trending tickers from news mentions, category volume spikes, cross-story ticker signals, "
            "a country geography count and prediction markets matched to the top tickers."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.CRYPTO,
            AssetClass.ETF,
            AssetClass.INDEX,
        ],
        inputs=[
            InputSpec(
                name="hours",
                label="Window (hours)",
                control=ControlKind.NUMBER,
                required=False,
                description="Window for mentions and signals (1 to 84). Change compares with the equal window before it.",
                min=1.0,
                max=84.0,
                step=1.0,
                unit="hours",
            ),
            InputSpec(
                name="limit",
                label="Stories scanned",
                control=ControlKind.NUMBER,
                required=False,
                description="Maximum Awareness story leads scanned over the lookback (20 to 200).",
                min=20.0,
                max=200.0,
                step=1.0,
            ),
        ],
        defaults={"hours": 24, "limit": 200},
        provider_chain=ProviderChain(
            primary="awareness",
            fallbacks=["polymarket"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "rows", "trending", "spikes", "signals", "geography", "markets", "meta"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="symbol", label="Ticker", kind="tag"),
                ColumnSpec(key="mentions", label="Mentions", kind="number", format="%.0f"),
                ColumnSpec(key="change", label="Change", kind="number", format="%+.0f"),
                ColumnSpec(key="mean_tone", label="Tone", kind="number", format="%.2f"),
                ColumnSpec(key="bullish", label="Bullish", kind="number", format="%.0f"),
                ColumnSpec(key="bearish", label="Bearish", kind="number", format="%.0f"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="stories_in_window", label="Stories", kind="kpi"),
                CardSlot(key="spikes", label="Spikes", kind="kpi"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "NSIG reads Awareness story leads over a 168-hour lookback and derives five panels. Trending "
            "tickers count stories per ticker in the window, bullish and bearish counts from the row label, "
            "the mean signed tone, and the change against the previous equal window when two windows fit. "
            "Volume spikes compare each topic's last hour with a zero-filled hourly baseline (z-score, std "
            "floor of 1 story); the detector stays in warming until 24 hours with stories exist. Cross-story "
            "signals list ticker pairs covered together in two or more stories and stories corroborated by "
            "three or more publishers. Geography counts stories per ISO country code and discloses the "
            "geocoded share. Prediction markets are the POLY handler's Polymarket results for the top tickers, "
            "shown as market-implied odds. Missing values are null, never zero; a truncated story scan is "
            "disclosed as lower bounds."
        ),
        field_dict={
            "trending.rows[].symbol": FieldDef(description="Ticker symbol in story entity tags.", source="awareness"),
            "trending.rows[].mentions": FieldDef(description="Stories in the window naming the ticker.", source="awareness"),
            "trending.rows[].change": FieldDef(description="Mentions minus the previous equal window; null when unavailable.", source="computed"),
            "trending.rows[].mean_tone": FieldDef(unit="-1..+1", description="Mean signed sentiment.", source="finbert"),
            "spikes.rows[].z_score": FieldDef(description="Last-hour count minus baseline mean over baseline std (floor 1).", source="computed"),
            "geography.rows[].iso2": FieldDef(description="ISO 3166-1 alpha-2 country code from story countries.", source="awareness"),
            "markets.rows[].implied_yes_pct": FieldDef(unit="percent", description="Polymarket Yes price times 100 (market-implied).", source="polymarket"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        semantic_tests=[
            SemanticTest(
                name="nsig_spikes_warm_until_24_hours",
                description="Spike detection reports warming with a sample count until 24 hours with stories exist.",
                inputs={"hours": 24},
                assertions=["warming_below_24_samples"],
            ),
            SemanticTest(
                name="nsig_no_synthetic_rows",
                description="When no story falls inside the window, every panel is empty and no numbers are invented.",
                inputs={"hours": 1},
                assertions=["rows_empty_when_no_story_in_window"],
            ),
        ],
    )


__all__ = ["nsig"]
