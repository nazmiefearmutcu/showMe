"""QLAB - quant lab (labels, factor expressions, TopK-Dropout, CFA statistics, book walk, AS quotes).

Every input declared here is read by the handler in engine/functions/quant/qlab.py.
Research output only: nothing here places an order.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, ChartKind, ControlKind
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
def qlab() -> FunctionManifest:
    return FunctionManifest(
        code="QLAB",
        name="Quant Lab",
        category=Category.PORTFOLIO,
        intent=(
            "Quant research tools: supervised label generators (fixed horizon, triple barrier, "
            "trend scanning) with purge length, a safe factor expression engine over a universe, "
            "TopK-Dropout rotation, CFA-style statistics (trend, bootstrap, t-test, sample size), "
            "a level-by-level order-book slippage walk, Avellaneda-Stoikov market-making quotes, and a ranked "
            "universe signal table (MLSIG model score, OOS hit rate with interval, last bar, stale flag)."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF, AssetClass.CRYPTO, AssetClass.INDEX],
        inputs=[
            InputSpec(
                name="mode",
                label="Tool",
                control=ControlKind.SELECT,
                required=True,
                description="Which quant tool to run.",
                options=["labels", "factor", "topk", "cfa", "book", "avs", "library", "select", "signals", "toxicity"],
            ),
            InputSpec(
                name="symbol",
                label="Symbol",
                control=ControlKind.SYMBOL_PICKER,
                required=False,
                description="Single instrument for labels, CFA and the order-book walk.",
            ),
            InputSpec(
                name="universe",
                label="Universe",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated symbols (max 15) for factor and TopK-Dropout.",
            ),
            InputSpec(
                name="index",
                label="Index constituents",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "TopK-Dropout and Ranked signals: use the largest members of an index instead of Universe. "
                    "Members come from the bundled constituent list and are ranked by keyless Yahoo market caps "
                    "(dominant quote currency only); if no caps are available the run is not_configured. "
                    "Ranking by today's caps and rotating over past history is survivorship biased; the run says so. "
                    "none uses Universe."
                ),
                options=["none", "SPX", "NDX", "DJIA"],
            ),
            InputSpec(
                name="universe_size",
                label="Index universe size",
                control=ControlKind.NUMBER,
                required=False,
                description="Members taken from the index list for TopK-Dropout (each one is a price fetch).",
                min=5,
                max=30,
                step=1,
                unit="names",
            ),
            InputSpec(
                name="expression",
                label="Factor expression",
                control=ControlKind.TEXT,
                required=False,
                description="Whitelisted expression over open, high, low, close, volume.",
            ),
            InputSpec(
                name="processors",
                label="Processors",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated: zscore, winsorize, rank, tanh, fillna (applied in order).",
            ),
            InputSpec(
                name="signal_horizon",
                label="Signal label horizon",
                control=ControlKind.NUMBER,
                required=False,
                description="Forward bars the signal model is trained to predict (signals tool).",
                min=1,
                max=60,
                step=1,
                unit="bars",
            ),
            InputSpec(
                name="ic_horizon",
                label="IC horizon",
                control=ControlKind.NUMBER,
                required=False,
                description="Forward bars for the rank IC of the factor; 0 disables. select ranks factors on this horizon (default 5).",
                min=0,
                max=250,
                step=1,
                unit="bars",
            ),
            InputSpec(
                name="factors",
                label="Factors",
                control=ControlKind.TEXT,
                required=False,
                description="Select mode: 'library' (all documented factors) or comma-separated library names.",
            ),
            InputSpec(
                name="top_k",
                label="Top K",
                control=ControlKind.NUMBER,
                required=False,
                description="Select mode: how many of the highest-IC factors to pick.",
                min=1,
                max=50,
                step=1,
                unit="factors",
            ),
            InputSpec(
                name="label_method",
                label="Label method",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "Label family for the labels tool: fixed horizon, triple barrier, trend "
                    "scanning, mean reversion (z-score threshold) or Bollinger band position."
                ),
                options=["triple_barrier", "fixed_horizon", "trend_scanning",
                         "mean_reversion", "bollinger"],
            ),
            InputSpec(
                name="horizon",
                label="Horizon",
                control=ControlKind.HORIZON,
                required=False,
                description=(
                    "Label horizon in bars (sets the purge length). For mean_reversion and "
                    "bollinger it is the window the z-score or bands are computed over."
                ),
                min=1,
                max=250,
                step=1,
                unit="bars",
            ),
            InputSpec(
                name="k_sigma",
                label="Sigma threshold",
                control=ControlKind.NUMBER,
                required=False,
                description="Sigma multiple for the mean_reversion and bollinger labels.",
                min=0.1,
                max=10,
                step=0.1,
                depends_on=["label_method"],
            ),
            InputSpec(
                name="k",
                label="Top K",
                control=ControlKind.NUMBER,
                required=False,
                description="Positions held by the rotation strategy.",
                min=1,
                max=15,
                step=1,
            ),
            InputSpec(
                name="n_drop",
                label="Max drops per rebalance",
                control=ControlKind.NUMBER,
                required=False,
                description="Laggard holdings sold at each rebalance.",
                min=0,
                max=15,
                step=1,
            ),
            InputSpec(
                name="rebalance_every",
                label="Rebalance every",
                control=ControlKind.NUMBER,
                required=False,
                description="Bars between rebalances.",
                min=1,
                max=250,
                step=1,
                unit="bars",
            ),
            InputSpec(
                name="wf_windows",
                label="Walk-forward windows",
                control=ControlKind.NUMBER,
                required=False,
                description="Sequential out-of-sample windows the rotation path is split into.",
                min=1,
                max=12,
                step=1,
            ),
            InputSpec(
                name="analysis",
                label="Analysis",
                control=ControlKind.SELECT,
                required=False,
                description="CFA analysis type.",
                options=[
                    "trend",
                    "bootstrap",
                    "bootstrap_mean",
                    "t_test",
                    "permutation",
                    "data_validation",
                    "sample_size",
                ],
            ),
            InputSpec(
                name="statistic",
                label="Bootstrap statistic",
                control=ControlKind.SELECT,
                required=False,
                description="Statistic resampled by the bootstrap analysis.",
                options=["mean", "median"],
            ),
            InputSpec(
                name="min_n",
                label="Minimum sample",
                control=ControlKind.NUMBER,
                required=False,
                description="Finite observations below which data validation warns of a short sample.",
                min=3,
                max=100000,
                step=1,
            ),
            InputSpec(
                name="trade_limit",
                label="Trades",
                control=ControlKind.NUMBER,
                required=False,
                description="Latest Binance aggregate trades to read for toxicity (50 to 1000).",
                min=50,
                max=1000,
                step=1,
            ),
            InputSpec(
                name="periods",
                label="PIN periods",
                control=ControlKind.NUMBER,
                required=False,
                description="Equal time periods for the PIN buy and sell counts.",
                min=5,
                max=100,
                step=1,
            ),
            InputSpec(
                name="buckets",
                label="VPIN buckets",
                control=ControlKind.NUMBER,
                required=False,
                description="Equal-volume buckets for VPIN.",
                min=2,
                max=200,
                step=1,
            ),
            InputSpec(
                name="side",
                label="Side",
                control=ControlKind.SELECT,
                required=False,
                description="Order side for the book walk.",
                options=["buy", "sell"],
            ),
            InputSpec(
                name="size",
                label="Size",
                control=ControlKind.NUMBER,
                required=False,
                description="Base-asset units for the book walk.",
                min=0,
                step=0.0001,
            ),
            InputSpec(
                name="mid",
                label="Mid price",
                control=ControlKind.NUMBER,
                required=False,
                description="Mid price for the quote model.",
                min=0,
            ),
            InputSpec(
                name="inventory",
                label="Inventory",
                control=ControlKind.NUMBER,
                required=False,
                description="Signed inventory for the quote model.",
            ),
            InputSpec(
                name="gamma",
                label="Risk aversion (gamma)",
                control=ControlKind.MODEL_ASSUMPTION,
                required=False,
                description="Model assumption: inventory risk aversion.",
                min=0.000001,
                max=1000,
            ),
            InputSpec(
                name="sigma",
                label="Volatility (sigma)",
                control=ControlKind.NUMBER,
                required=False,
                description="Volatility per square root of time (quote model) or sample sd (sample size).",
                min=0,
            ),
            InputSpec(
                name="time_left",
                label="Time left",
                control=ControlKind.NUMBER,
                required=False,
                description="Time to horizon in the units of sigma.",
                min=0,
            ),
            InputSpec(
                name="margin",
                label="Margin of error",
                control=ControlKind.NUMBER,
                required=False,
                description="Allowed error for the sample-size calculator.",
                min=0,
            ),
            InputSpec(
                name="confidence",
                label="Confidence",
                control=ControlKind.NUMBER,
                required=False,
                description="Confidence level for the sample-size calculator.",
                min=0.5,
                max=0.999,
                step=0.005,
            ),
        ],
        defaults={
            "mode": "labels",
            "label_method": "triple_barrier",
            "horizon": 10,
            "expression": "ts_mean(close, 20) / close",
            "k": 5,
            "n_drop": 1,
            "rebalance_every": 5,
            "analysis": "trend",
            "statistic": "mean",
            "min_n": 30,
            "trade_limit": 1000,
            "periods": 12,
            "buckets": 20,
            "side": "buy",
            "size": 1,
            "mid": 100,
            "inventory": 0,
            "gamma": 0.1,
            "sigma": 0.02,
            "time_left": 1,
            "margin": 0.01,
            "confidence": 0.95,
            "ic_horizon": 0,
            "signal_horizon": 1,
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=["binance"],
            acceptable_modes=[],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["as_of", "mode", "status"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="ms", label="Date"),
            y_axis=AxisSpec(type="numeric", unit="", label="Value"),
            panes=[PaneGrammar(name="equity", series_kind="line", height_pct=100)],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="symbol", label="Symbol", kind="text"),
                ColumnSpec(key="score", label="Score", kind="number", format="%.4f"),
                ColumnSpec(key="rank", label="Rank", kind="number", format="%d"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="status", label="Status", kind="badge"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "Labels: fixed horizon uses the sign of the forward return; triple barrier labels the first "
            "touch of +/- multiplier times rolling volatility of log returns within the horizon; trend "
            "scanning uses the largest-|t| forward OLS slope. Each result reports its horizon as the purge "
            "length. Factor expressions are parsed with a whitelist (no eval). TopK-Dropout keeps the top K "
            "names and sells at most n_drop laggards per rebalance. Book walks fill the published Binance "
            "ladder; a size above displayed depth is reported, not extrapolated. Avellaneda-Stoikov quotes "
            "are a model output from user inputs; the arrival intensity k is an assumption. Toxicity: VPIN "
            "classifies the volume of the latest Binance aggregate trades into buy and sell shares with the "
            "normal CDF of standardised price changes (bulk volume classification) over equal-volume buckets. "
            "PIN fits the Easley-Kiefer-O'Hara-Paperman mixture to buy and sell counts per time period by grid "
            "maximum likelihood. Both are models of flow, not trading signals, and report their sample size."
        ),
        formula_dict={
            "TripleBarrier": Formula(
                expression=r"y_t = \pm 1 \text{ if first touch of } \ln p_t \pm m\,\sigma_t \text{ within } H",
                variables={"H": "horizon", "m": "profit_mult / stop_mult", "sigma_t": "rolling sd of log returns"},
            ),
            "VPIN": Formula(
                expression=r"\text{VPIN} = \frac{1}{n}\sum_{\tau}\frac{|V^{B}_\tau - V^{S}_\tau|}{V}",
                variables={"V": "volume per bucket", "V^B": "bulk-classified buy volume", "n": "completed buckets"},
            ),
            "PIN": Formula(
                expression=r"\text{PIN} = \frac{\alpha\mu}{\alpha\mu + 2\varepsilon}",
                variables={"alpha": "news probability", "mu": "informed arrival rate", "epsilon": "uninformed arrival rate"},
            ),
            "AvellanedaStoikov": Formula(
                expression=r"r = s - q\gamma\sigma^2(T-t),\; \delta = \gamma\sigma^2(T-t) + \tfrac{2}{\gamma}\ln(1+\gamma/k)",
                variables={"q": "inventory", "gamma": "risk aversion", "k": "arrival intensity (assumption)"},
            ),
        },
        field_dict={
            "scores[]": FieldDef(description="Latest cross-sectional factor scores.", source="computed"),
            "equity[]": FieldDef(description="TopK-Dropout equity from 1.0 at the first rebalance.", source="computed"),
            "walk": FieldDef(description="Book walk: average fill, slippage bps, depth used.", source="provider"),
            "quotes": FieldDef(description="Avellaneda-Stoikov bid, ask, reservation price.", source="computed"),
            "rows[]": FieldDef(
                description="Signals: per symbol score in [-1, 1] (null when no model ran), OOS hit rate with 95% interval, last bar, stale flag.",
                source="computed",
            ),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="qlab_labels_report_purge_horizon",
                description="Label results carry purge_bars equal to their horizon.",
                inputs={},
                assertions=["purge_bars == horizon"],
            ),
            SemanticTest(
                name="qlab_signals_null_score_when_data_missing",
                description="A symbol without bars gets a null score and a named status, never zero.",
                inputs={"mode": "signals"},
                assertions=["score is null for provider_unavailable rows"],
            ),
            SemanticTest(
                name="qlab_factor_expression_is_whitelisted",
                description="Expressions outside the whitelist are refused before evaluation.",
                inputs={},
                assertions=["invalid_input status for __import__('os')"],
            ),
        ],
    )


__all__ = ["qlab"]
