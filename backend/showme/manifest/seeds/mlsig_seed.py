"""MLSIG — ML signal generator.

Generic feature-set + label-horizon ML signal pipeline. Trains a chosen
model family (tree ensemble or linear) on engineered features, outputs
per-bar predictions and feature importances. Paper-safe — signal is
research output, not an order router.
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
def mlsig() -> FunctionManifest:
    return FunctionManifest(
        code="MLSIG",
        name="ML Signal Generator",
        category=Category.PORTFOLIO,
        intent=(
            "Train a chosen ML model family (tree ensemble or linear) on "
            "an engineered feature set to predict labels at a chosen "
            "horizon; output per-bar predictions, feature importances, and "
            "validation metrics. Strictly research — predictions never wire "
            "directly to a live broker."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.ETF,
            AssetClass.CRYPTO,
            AssetClass.FX,
            AssetClass.COMMODITY,
            AssetClass.BOND,
            AssetClass.INDEX,
        ],
        inputs=[
            InputSpec(
                name="symbol",
                label="Symbol",
                control=ControlKind.SYMBOL_PICKER,
                required=True,
                description="Single instrument; multi-symbol training uses BMTX hand-off.",
            ),
            InputSpec(
                name="feature_set",
                label="Feature set",
                control=ControlKind.MULTISELECT,
                required=True,
                description=(
                    "Engineered features to include. Each maps to a "
                    "deterministic function over the OHLCV history."
                ),
                options=[
                    "returns_1d",
                    "returns_5d",
                    "rsi_14",
                    "macd",
                    "atr_14",
                    "bb_pct",
                    "volume_zscore",
                    "ema_cross",
                    "ichimoku",
                    "vwap_distance",
                ],
            ),
            InputSpec(
                name="label_horizon",
                label="Label horizon",
                control=ControlKind.MODEL_ASSUMPTION,
                required=True,
                description=(
                    "Bars ahead the model predicts. Defines the target. "
                    "Choice is consequential — exposed for the user."
                ),
                min=1,
                max=60,
                step=1,
                unit="bars",
            ),
            InputSpec(
                name="label_type",
                label="Label type",
                control=ControlKind.SELECT,
                required=True,
                description=(
                    "Target the model learns. binary_updown is the sign of the forward return. "
                    "fixed_horizon, mean_reversion, trend_scanning and bollinger are label generators; "
                    "each sets the purge length to its own horizon and the report shows class balance. "
                    "regression_return and ternary_signal are declared but not built."
                ),
                options=[
                    "binary_updown",
                    "fixed_horizon",
                    "mean_reversion",
                    "trend_scanning",
                    "bollinger",
                    "regression_return",
                    "ternary_signal",
                ],
            ),
            InputSpec(
                name="label_threshold",
                label="Fixed-horizon threshold",
                control=ControlKind.NUMBER,
                required=False,
                description=(
                    "fixed_horizon only: a forward return inside plus or minus this fraction of price "
                    "is labelled flat (0). 0 labels every bar up or down."
                ),
                min=0.0,
                max=0.2,
                step=0.001,
                unit="fraction",
            ),
            InputSpec(
                name="label_k_sigma",
                label="Band width (sigma)",
                control=ControlKind.NUMBER,
                required=False,
                description="mean_reversion and bollinger only: stretch or band width in standard deviations of log price.",
                min=0.5,
                max=5.0,
                step=0.1,
                unit="sigma",
            ),
            InputSpec(
                name="model_family",
                label="Model family",
                control=ControlKind.SELECT,
                required=True,
                description=(
                    "auto runs the model zoo and selects the winner by the selection rule; ensemble averages "
                    "the top-k probabilities; a single family runs only that model (the zoo runs instead, and "
                    "the report says so, if it cannot run). lightgbm and xgboost fall through the "
                    "gradient-boosting chain when not installed."
                ),
                options=[
                    "auto",
                    "ensemble",
                    "logistic_l2",
                    "ridge",
                    "lasso",
                    "knn",
                    "random_forest",
                    "lightgbm",
                    "xgboost",
                ],
            ),
            InputSpec(
                name="selection_rule",
                label="Selection rule",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "oos_logloss picks the model with the lowest mean out-of-sample log-loss; oos_sharpe picks the "
                    "highest out-of-sample Sharpe of its positions. Both use walk-forward folds only."
                ),
                options=["oos_logloss", "oos_sharpe"],
            ),
            InputSpec(
                name="ensemble_k",
                label="Ensemble top-k",
                control=ControlKind.NUMBER,
                required=False,
                description="How many top-ranked models the ensemble averages.",
                min=1,
                max=10,
                step=1,
                unit="models",
            ),
            InputSpec(
                name="train_pct",
                label="Initial train split",
                control=ControlKind.NUMBER,
                required=False,
                description="Share of labelled rows in the first training block; the rest is walk-forward OOS.",
                min=0.3,
                max=0.9,
                step=0.05,
            ),
            InputSpec(
                name="folds",
                label="Walk-forward folds",
                control=ControlKind.NUMBER,
                required=False,
                description="Number of expanding out-of-sample test blocks.",
                min=2,
                max=8,
                step=1,
            ),
            InputSpec(
                name="tune",
                label="Tune hyperparameters",
                control=ControlKind.BOOLEAN,
                required=False,
                description=(
                    "Pick each tunable model's hyperparameters on an inner validation slice of the first training "
                    "block, before any OOS row."
                ),
            ),
            InputSpec(
                name="search_mode",
                label="Tuning search",
                control=ControlKind.SELECT,
                required=False,
                description="grid tries every combination; random tries a seeded sample of n_samples.",
                options=["grid", "random"],
            ),
            InputSpec(
                name="n_samples",
                label="Random samples",
                control=ControlKind.NUMBER,
                required=False,
                description="Combinations tried when tuning uses random search.",
                min=1,
                max=50,
                step=1,
            ),
            InputSpec(
                name="frequency",
                label="Bar frequency",
                control=ControlKind.SELECT,
                required=True,
                description="Bar size.",
                options=["5m", "15m", "1h", "4h", "1d"],
            ),
            InputSpec(
                name="paper_mode",
                label="Paper mode (safe)",
                control=ControlKind.BOOLEAN,
                required=True,
                description="Always true — signal cannot directly route orders.",
            ),
            InputSpec(
                name="provider_mode",
                label="Data mode",
                control=ControlKind.PROVIDER_MODE,
                required=False,
                description="Preferred data mode for OHLCV.",
                options=[
                    DataMode.DELAYED_REFERENCE.value,
                    DataMode.CACHED_SNAPSHOT.value,
                ],
            ),
        ],
        defaults={
            # Matches the horizon the routed run uses (_agent_runtime sets horizon 1).
            "label_horizon": 1,
            "label_type": "binary_updown",
            "label_threshold": 0.0,
            "label_k_sigma": 2.0,
            "model_family": "auto",
            "selection_rule": "oos_logloss",
            "ensemble_k": 3,
            "folds": 4,
            "tune": False,
            "search_mode": "grid",
            "n_samples": 8,
            "train_pct": 0.7,
            "frequency": "1d",
            "paper_mode": True,
            "provider_mode": DataMode.DELAYED_REFERENCE.value,
        },
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=["yfinance", "binance", "cached_snapshot"],
            acceptable_modes=[
                DataMode.DELAYED_REFERENCE,
                DataMode.MODELED,
                DataMode.CACHED_SNAPSHOT,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=1800, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=[
                "as_of",
                "symbol",
                "predictions",
                "feature_importances",
                "validation_metrics",
                "model_family",
                "data_mode",
            ],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="ms", label="Time"),
            y_axis=AxisSpec(type="numeric", unit="", label="Prediction"),
            panes=[
                PaneGrammar(name="price", series_kind="line", height_pct=50),
                PaneGrammar(name="prediction", series_kind="line", height_pct=30),
                PaneGrammar(name="confidence", series_kind="area", height_pct=20),
            ],
            overlay_support=True,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="feature", label="Feature", kind="text"),
                ColumnSpec(key="importance", label="Importance", kind="number", format="%.4f"),
                ColumnSpec(key="rank", label="Rank", kind="number", format="%d"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="latest_prediction", label="Latest", kind="big_number"),
                CardSlot(key="test_accuracy", label="Test accuracy", kind="kpi"),
                CardSlot(key="strategy_sharpe", label="OOS Sharpe", kind="kpi"),
                CardSlot(key="horizon_days", label="Horizon", kind="kpi", unit="days"),
                CardSlot(key="backend", label="Model", kind="badge"),
                CardSlot(key="source_mode", label="Data", kind="mode_pill"),
                CardSlot(key="latest_bar", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "MLSIG builds the feature matrix from OHLCV at the chosen "
            "frequency by applying each feature_set entry as a "
            "deterministic transform. Labels are constructed at "
            "label_horizon: regression_return = return over the next H "
            "bars; binary_updown = sign of that return; ternary_signal "
            "= {down, flat, up} bucketed by volatility-adjusted "
            "thresholds. Validation is purged walk-forward: an initial "
            "train_pct block, then expanding OOS blocks, with the last "
            "label_horizon training rows purged before each block. Every "
            "zoo model is fit on the same blocks; the selection rule picks "
            "the winner (or the top-k probability average for ensemble), "
            "and each candidate reports train and OOS metrics. OOS "
            "predictions and validation metrics come only from the held-out "
            "blocks. Feature importances use tree gain (XGBoost / LightGBM "
            "/ RF) or normalized abs(coef) (linear). The latest_prediction "
            "is the model's view at the most recent bar — surfaced as "
            "research output, never auto-routed to execution."
        ),
        formula_dict={
            "Label": Formula(
                expression=r"y_t = sign(p_{t+H} / p_t - 1)",
                variables={"H": "label_horizon"},
                notes="Variant for regression: y_t = p_{t+H}/p_t - 1 (continuous).",
            ),
            "TrainTestSplit": Formula(
                expression=r"|train| = \lfloor train\_pct \cdot T \rfloor, \; |test| = T - |train|",
                variables={"T": "Total bars after feature alignment"},
                notes="Chronological — first train_pct of bars to train, rest to test.",
            ),
            "OOSScore": Formula(
                expression=r"AUC (classification) \text{ or } R^2 (regression)",
                variables={},
            ),
        },
        field_dict={
            "predictions[]": FieldDef(description="Per-bar OOS prediction time series.", source="computed"),
            "feature_importances[]": FieldDef(description="Per-feature importance with rank.", source="computed"),
            "validation_metrics": FieldDef(description="AUC / R² / accuracy on the OOS slice.", source="computed"),
            "model_family": FieldDef(description="Echo of the chosen model class.", source="input"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="mlsig_paper_mode_always_true",
                description="ML signals cannot wire directly to live execution.",
                inputs={},
                assertions=["defaults.paper_mode == True"],
            ),
            SemanticTest(
                name="mlsig_label_horizon_is_model_assumption",
                description="label_horizon ships as a model_assumption control.",
                inputs={},
                assertions=["input 'label_horizon' has control == model_assumption"],
            ),
            SemanticTest(
                name="mlsig_train_test_split_is_chronological_not_random",
                description="Split is by time, not random shuffle (no peek).",
                inputs={},
                assertions=["test_min_timestamp > train_max_timestamp"],
            ),
            SemanticTest(
                name="mlsig_feature_importance_count_matches_feature_set",
                description="Returned importance list length equals len(feature_set).",
                inputs={},
                assertions=["len(feature_importances) == len(feature_set)"],
            ),
            SemanticTest(
                name="mlsig_predictions_length_matches_test_bars",
                description="Predictions cover the OOS slice exactly.",
                inputs={},
                assertions=["len(predictions) == len(test_slice)"],
            ),
        ],
    )


__all__ = ["mlsig"]
