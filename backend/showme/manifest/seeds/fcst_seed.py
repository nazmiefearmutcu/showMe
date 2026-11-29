"""FCST — Forecast Lab.

Model output, not consensus: ARIMA and Holt-Winters are fitted to the real
close (or a FRED series) and scored on rolling-origin backtests against naive
baselines. Every control below is read by the handler; a control the handler
ignores is not declared here.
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
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def fcst() -> FunctionManifest:
    return FunctionManifest(
        code="FCST",
        name="Forecast Lab",
        category=Category.CHARTS_TECH,
        intent=(
            "Fit statistical models to a real price or macro series: ARIMA with AIC order "
            "search, Holt-Winters, naive baselines and a rolling-origin scorecard; a seeded "
            "bootstrap fan chart; classical decomposition with anomaly flags; stationarity, "
            "autocorrelation, serial and causality tests; and four-way VaR with dated stress windows."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.ETF,
            AssetClass.INDEX,
            AssetClass.CRYPTO,
            AssetClass.FX,
            AssetClass.COMMODITY,
        ],
        inputs=[
            InputSpec(
                name="symbol",
                label="Symbol",
                control=ControlKind.SYMBOL_PICKER,
                required=False,
                description="Series to model: daily close of this instrument (or the portfolio for risk).",
            ),
            InputSpec(
                name="fred_id",
                label="FRED series id",
                control=ControlKind.TEXT,
                required=False,
                description="Optional macro series id (for example CPIAUCSL) used instead of the symbol.",
            ),
            InputSpec(
                name="view",
                label="View",
                control=ControlKind.SELECT,
                required=True,
                description="forecast, decompose, tests or risk.",
                options=["forecast", "decompose", "tests", "risk"],
            ),
            InputSpec(
                name="scope",
                label="Risk scope",
                control=ControlKind.SELECT,
                required=False,
                description="Risk view only: the symbol or the held portfolio.",
                options=["symbol", "portfolio"],
            ),
            InputSpec(
                name="target",
                label="Target",
                control=ControlKind.SELECT,
                required=False,
                description="Forecast on the price or level, or on simple daily returns.",
                options=["level", "return"],
            ),
            InputSpec(
                name="window",
                label="History (bars)",
                control=ControlKind.NUMBER,
                required=False,
                description="Most recent bars used for forecasts and tests.",
            ),
            InputSpec(
                name="horizon",
                label="Horizon (steps)",
                control=ControlKind.HORIZON,
                required=False,
                description="Forecast steps ahead, in business days.",
            ),
            InputSpec(
                name="season",
                label="Season length",
                control=ControlKind.MODEL_ASSUMPTION,
                required=False,
                description="Seasonal period for Holt-Winters and seasonal naive (5 = trading week).",
                options=[5, 7, 12, 21, 52],
            ),
            InputSpec(
                name="model",
                label="Model",
                control=ControlKind.SELECT,
                required=False,
                description="auto picks the lowest backtest MAE; or force one model.",
                options=["auto", "arima", "holt_winters", "naive", "seasonal_naive", "drift",
                         "linear", "ridge", "lasso", "elastic_net", "knn"],
            ),
            InputSpec(
                name="d",
                label="Differencing d",
                control=ControlKind.MODEL_ASSUMPTION,
                required=False,
                description="auto applies the ADF + KPSS verdict; 0, 1 or 2 forces it.",
                options=["auto", "0", "1", "2"],
            ),
            InputSpec(
                name="period",
                label="Decomposition period",
                control=ControlKind.NUMBER,
                required=False,
                description="Seasonal period for the decompose view: 5 (trading week), 7, 12, 21 (monthly) or 52 (weekly).",
            ),
            InputSpec(
                name="decompose_method",
                label="Decomposition method",
                control=ControlKind.SELECT,
                required=False,
                description="stl (LOESS seasonal-trend, default) or classical (centred moving average, not STL).",
                options=["stl", "classical"],
            ),
            InputSpec(
                name="anomaly_method",
                label="Anomaly method",
                control=ControlKind.SELECT,
                required=False,
                description="residual_mad on the decomposition residual, zscore / iqr on returns, or isolation_forest (seeded, univariate).",
                options=["residual_mad", "zscore", "iqr", "isolation_forest"],
            ),
            InputSpec(
                name="anomaly_threshold",
                label="Anomaly threshold",
                control=ControlKind.NUMBER,
                required=False,
                description="Robust z threshold (default 3.5), z-score (3), IQR multiplier (1.5) or isolation score cut-off (0.6).",
            ),
            InputSpec(
                name="granger_with",
                label="Granger cause symbol",
                control=ControlKind.SYMBOL_PICKER,
                required=False,
                description="Tests view: does this symbol's return help predict the series?",
            ),
            InputSpec(
                name="granger_lag",
                label="Granger lag",
                control=ControlKind.NUMBER,
                required=False,
                description="Lags used in the Granger F-test (1 to 10).",
            ),
            InputSpec(
                name="confidence",
                label="VaR confidence",
                control=ControlKind.MODEL_ASSUMPTION,
                required=False,
                description="Loss-tail confidence level for the risk view.",
                options=[0.95, 0.99],
            ),
            InputSpec(
                name="horizon_days",
                label="VaR horizon (days)",
                control=ControlKind.MODEL_ASSUMPTION,
                required=False,
                description="Risk horizon in trading days.",
                options=[1, 5, 10, 20],
            ),
            InputSpec(
                name="n_sims",
                label="Monte Carlo paths",
                control=ControlKind.NUMBER,
                required=False,
                description="Simulated paths for the Monte Carlo VaR (1,000 to 100,000).",
            ),
            InputSpec(
                name="seed",
                label="Random seed",
                control=ControlKind.NUMBER,
                required=False,
                description="Seed for the fan chart bootstrap and Monte Carlo VaR.",
            ),
        ],
        defaults={
            "view": "forecast",
            "scope": "symbol",
            "target": "level",
            "window": 756,
            "horizon": 30,
            "season": 5,
            "model": "auto",
            "d": "auto",
            "period": 5,
            "anomaly_method": "residual_mad",
            "confidence": 0.99,
            "horizon_days": 1,
            "n_sims": 20000,
            "seed": 42,
            "granger_lag": 2,
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=["fred"],
            acceptable_modes=[
                DataMode.DELAYED_REFERENCE,
                DataMode.LIVE_OFFICIAL,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "view", "series"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="", label="Date"),
            y_axis=AxisSpec(type="numeric", unit="", label="Value"),
            panes=[],
            overlay_support=True,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="model", label="Model", kind="text"),
                ColumnSpec(key="mae", label="MAE", kind="number", format="%.4f"),
                ColumnSpec(key="rmse", label="RMSE", kind="number", format="%.4f"),
                ColumnSpec(key="mase", label="MASE", kind="number", format="%.3f"),
                ColumnSpec(key="coverage80", label="Cover 80%", kind="percent", unit="%", format="%.1f"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="model", label="Model", kind="badge"),
                CardSlot(key="n", label="N", kind="kpi"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "Forecast view: the series is differenced by the ADF + KPSS verdict (or the chosen d), "
            "ARIMA(p,d,q) orders are compared by AIC on a common sample, and each candidate model "
            "is scored on rolling-origin backtests at up to ten steps. ARIMA is estimated by "
            "conditional least squares with Hannan-Rissanen starting values for MA terms. The fan "
            "chart resamples fitted residuals with a fixed seed. Risk view: parametric, historical, "
            "Monte Carlo VaR and historical CVaR on the same return sample, with Student-t "
            "innovations matched to sample moments in the simulation. Missing values are dropped, "
            "never zero-filled."
        ),
        formula_dict={
            "ARIMA": Formula(
                expression=r"\phi(B)(1-B)^d y_t = c + \theta(B)\varepsilon_t",
                variables={"B": "Backshift operator", "d": "Differencing order"},
            ),
            "ForecastVariance": Formula(
                expression=r"\sigma_h^2 = \sigma^2 \sum_{j=0}^{h-1} \psi_j^2",
                variables={"psi_j": "MA(infinity) weights of the integrated process"},
            ),
            "AugmentedDickeyFuller": Formula(
                expression=r"\Delta y_t = \alpha + \gamma y_{t-1} + \sum_i \delta_i \Delta y_{t-i} + e_t",
                variables={"gamma": "Unit-root coefficient; tau = gamma / se(gamma)"},
            ),
        },
        field_dict={
            "scorecard": FieldDef(unit="", description="Rolling-origin out-of-sample errors by model.", source="computed"),
            "var": FieldDef(unit="ratio", description="Loss fractions; positive = loss.", source="computed"),
            "anomalies": FieldDef(unit="", description="Statistical outlier flags, not trading signals.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="fcst_intervals_ordered",
                description="80% bands sit inside 95% bands at every horizon step.",
                inputs={"view": "forecast", "model": "arima"},
                assertions=["lo95 <= lo80 <= mean <= hi80 <= hi95"],
            ),
            SemanticTest(
                name="fcst_var_estimates_positive",
                description="Parametric, historical and Monte Carlo VaR are positive losses.",
                inputs={"view": "risk"},
                assertions=["parametric_var > 0", "historical_var > 0", "monte_carlo_var > 0"],
            ),
            SemanticTest(
                name="fcst_var_seeded",
                description="The same seed reproduces the Monte Carlo VaR.",
                inputs={"view": "risk", "seed": 42},
                assertions=["monte_carlo_var(seed=42) == monte_carlo_var(seed=42)"],
            ),
        ],
    )


__all__ = ["fcst"]
