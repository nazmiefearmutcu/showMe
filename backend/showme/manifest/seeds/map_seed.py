"""MAP — World market heatmap (major country equity-index ETFs).

Explicit ``view`` selects World, Equities, Crypto, Sectors or Indices.
World countries are equal-area ETF proxies alongside a crypto basket.
Security area uses reported capitalization with original currencies, with
explicit equal/volume alternatives. Calls without ``view`` retain the
legacy country-ETF API. Model rows never contain invented values.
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
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def market_map() -> FunctionManifest:
    return FunctionManifest(
        code="MAP",
        name="World Market Heatmap",
        category=Category.SCREENING,
        intent=(
            "Explore World, country Equities, Crypto, Sectors and Indices in one market map. "
            "Country ETF proxies have equal area; security weights use reported capitalization "
            "with explicit equal/volume alternatives. Coverage, currency, provider and delivered "
            "return window remain visible. Calls without view retain the country ETF contract."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF],
        inputs=[
            InputSpec(
                name="view", label="View", control=ControlKind.SELECT, required=False,
                options=["world", "equities", "crypto", "sectors", "indices", "history"],
                description="Opt in to normalized market-map views; omitted keeps the legacy country ETF API.",
            ),
            InputSpec(
                name="coin_id", label="CoinGecko ID", control=ControlKind.TEXT, required=False,
                description="Exact CoinGecko coin ID for view=history, e.g. figure-heloc; never a ticker or equity alias.",
            ),
            InputSpec(
                name="days", label="History range", control=ControlKind.SELECT, required=False,
                options=["1", "7", "30", "90", "365", "1825", "max"],
                description="USD price history: days (1825 = 5Y) or max available. Exact asset/source coverage is reported; default 30.",
            ),
            InputSpec(
                name="screen_timeout", label="Provider deadline", control=ControlKind.TEXT, required=False,
                description="Optional bounded provider budget in seconds (0.1–12, default 9).",
            ),
            InputSpec(
                name="market", label="Market", control=ControlKind.TEXT, required=False,
                description="Country ISO code or CRYPTO; a country without a bundled roster is unavailable, never replaced with US names.",
            ),
            InputSpec(
                name="index", label="Index", control=ControlKind.SELECT, required=False,
                options=["SPX", "NDX", "DJIA", "DAX", "CAC", "FTSE", "BIST", "STOXX"],
                description="Bundled ICX constituent universe; curated subsets carry partial coverage.",
            ),
            InputSpec(
                name="period", label="Window", control=ControlKind.SELECT, required=False,
                options=["1D", "MTD", "QTD", "YTD"],
                description="Sector ETF views support all windows. Other equity views deliver 1D and crypto rolling 24h, with explicit labels.",
            ),
            InputSpec(
                name="live",
                label="Live quotes",
                control=ControlKind.BOOLEAN,
                required=False,
                description=(
                    "True = quote-provider country ETF changes (default); False = explicitly "
                    "labelled model: the static country/ETF map with no prices or changes."
                ),
            ),
            InputSpec(
                name="provider_mode",
                label="Data mode",
                control=ControlKind.PROVIDER_MODE,
                required=False,
                description="Preferred mode; provider may downgrade and report it.",
                options=[
                    DataMode.LIVE_EXCHANGE.value,
                    DataMode.DELAYED_REFERENCE.value,
                    DataMode.MODELED.value,
                ],
            ),
        ],
        defaults={
            "live": True,
            "provider_mode": DataMode.LIVE_EXCHANGE.value,
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=["cached_snapshot", "internal"],
            acceptable_modes=[
                DataMode.LIVE_EXCHANGE,
                DataMode.DELAYED_REFERENCE,
                DataMode.MODELED,
                DataMode.CACHED_SNAPSHOT,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=120, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["rows", "period"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        # Heat grid keyed by country — pinned kind=HEATMAP per the wave2
        # chart-grammar contract.
        chart_grammar=ChartGrammar(
            kind=ChartKind.HEATMAP,
            x_axis=AxisSpec(type="category", unit="", label="Country"),
            y_axis=AxisSpec(type="numeric", unit="%", label="Change"),
            panes=[],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="country", label="Country", kind="text"),
                ColumnSpec(key="etf", label="ETF", kind="tag"),
                ColumnSpec(key="last", label="Last", kind="currency", format="%.2f"),
                ColumnSpec(key="change_pct", label="Δ %", kind="percent", format="%.2f"),
                ColumnSpec(key="period", label="Period", kind="tag"),
                ColumnSpec(key="quote_type", label="Source", kind="tag"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="best", label="Best", kind="trend_pill", unit="%"),
                CardSlot(key="worst", label="Worst", kind="trend_pill", unit="%"),
                CardSlot(key="breadth", label="Breadth", kind="kpi"),
                CardSlot(key="period", label="Window", kind="badge"),
                CardSlot(key="quote_type", label="Source", kind="mode_pill"),
            ],
        ),
        methodology=(
            "MAP quotes one MSCI single-country ETF per market (EUSA for the US, which is the iShares "
            "MSCI USA Equal Weighted ETF, equal-weighted and not the S&P 500; MCHI for China, "
            "EWG for Germany, and so on; the full map is wmap._COUNTRY_ETFS). Markets without a "
            "single-country MSCI ETF in the map are omitted rather than substituted. "
            "For each ETF the intraday change_pct = last / previous_close - 1 (null when either "
            "leg is missing — never a phantom -100% drop). Rows carry quote_type='live' when the "
            "quote provider answered, 'unavailable' when a single ETF failed, and 'model' in the "
            "model branch, which also sets status='model' (or "
            "status='provider_unavailable' with a reason + next_actions when no live row was "
            "usable). Explicit view=world adds a rolling-24h cap-weighted top-coin basket "
            "proxy and uses equal country areas. Equities reuse ICX rosters (curated subsets "
            "are disclosed); batch Yahoo marketCap retains its currency. Crypto uses one cached "
            "CoinGecko USD markets batch, falling back to Binance USDT quote-volume sizing with "
            "no capitalization. Explicit view=history retrieves genuine USD CoinGecko market_chart "
            "price observations for the exact coin_id, using 1/7/30/90/365-day ranges; points use "
            "epoch seconds and require two usable observations. No ticker resolution, equity or "
            "Binance fallback and no fabricated OHLC are used for that view. "
            "Sector views use SECT; indices use the WEI reference universe. "
            "Mixed-currency capitalization must not be aggregated. Unsupported return periods "
            "are disclosed and delivered periods are labeled per row. A missing change renders "
            "as an explicit em-dash — never 0.00%."
        ),
        field_dict={
            "rows[].country": FieldDef(description="ISO-style country key.", source="curated"),
            "rows[].etf": FieldDef(description="Country MSCI single-country ETF ticker (EUSA, EWG, MCHI, …).", source="curated"),
            "rows[].last": FieldDef(unit="quote_ccy", description="Latest quoted ETF price.", source="yfinance"),
            "rows[].change_pct": FieldDef(unit="%", description="Intraday change (last vs previous close); null when unavailable.", source="computed"),
            "rows[].period": FieldDef(description="Period the change covers (intraday 1D).", source="computed"),
            "rows[].quote_type": FieldDef(description="live | unavailable | model provenance flag.", source="computed"),
            "rows[].market_cap": FieldDef(description="Reported security capitalization; null for country ETF proxies, indices or absent provider data.", source="provider"),
            "rows[].market_cap_currency": FieldDef(description="Original capitalization currency; mixed currencies cannot be aggregated.", source="provider"),
            "rows[].as_of": FieldDef(description="Provider observation timestamp, null when absent; never replaced with request time.", source="provider"),
            "points[].time": FieldDef(unit="epoch_seconds", description="Unique UTC observation second for view=history, sorted ascending.", source="coingecko"),
            "points[].value": FieldDef(unit="USD", description="Positive finite observed CoinGecko price; not a candle or synthetic OHLC.", source="coingecko"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="map_chart_grammar_is_heatmap",
                description="MAP manifest pins chart_grammar.kind to heatmap (country heat grid).",
                inputs={},
                assertions=["manifest.chart_grammar.kind == 'heatmap'"],
            ),
            SemanticTest(
                name="map_model_fallback_is_labelled_not_live",
                description="Model mode / all-quotes-failed rows carry quote_type='model' (or status model/provider_unavailable) and never claim a live print.",
                inputs={"live": False},
                assertions=[
                    "rows_quote_type_model",
                    "status_in_model_or_provider_unavailable",
                ],
            ),
            SemanticTest(
                name="map_missing_change_is_null_not_zero",
                description="A failed country ETF quote surfaces change_pct=null (rendered '—'), never a fabricated 0.00% flat move.",
                inputs={},
                assertions=["missing_change_pct_is_null_not_zero"],
            ),
        ],
    )


__all__ = ["market_map"]
