"""ARENA - Alpha Arena manifest.

Paper-only competition between LLM trading agents on a shared hourly snapshot.
Each agent's targets run in its own paper book with fees and slippage. The
contract states the honesty rules: no live orders, null for missing values,
sources and as-of on every payload.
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
    FieldDef,
    Formula,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def arena() -> FunctionManifest:
    return FunctionManifest(
        code="ARENA",
        name="Alpha Arena",
        category=Category.PORTFOLIO,
        intent=(
            "Paper-only LLM trading competition: several model agents receive the same market "
            "snapshot, answer with target weights as JSON, and are scored on separate paper books "
            "with fees and slippage. No live orders are ever placed."
        ),
        asset_classes=[AssetClass.CRYPTO, AssetClass.EQUITY, AssetClass.ETF],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "view reads the competition and runs a due round; report adds the evaluation "
                    "bundle; configure starts a new competition from config; pause, resume, "
                    "force_round and reset change the running competition."
                ),
                options=["view", "report", "configure", "pause", "resume", "force_round", "reset"],
            ),
            InputSpec(
                name="config",
                label="Competition config (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Used by configure only: agents (name, provider anthropic or openai, model, prompt), "
                    "symbols, starting_capital, fee_bps, slippage_bps and round_seconds (60 to 3600)."
                ),
            ),
        ],
        defaults={"action": "view"},
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=[
                DataMode.DELAYED_REFERENCE,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="global", persist=False),
        output_contract=OutputContract(
            must_have=["status", "as_of", "mode", "leaderboard", "sources"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", label="Round time (UTC)"),
            y_axis=AxisSpec(type="numeric", unit="currency", label="Paper equity"),
            overlay_support=True,
            compare_support=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="rounds", label="Rounds completed", kind="big_number"),
                CardSlot(key="leader", label="Leader return", kind="kpi"),
                CardSlot(key="agents", label="Agents", kind="kpi"),
            ],
        ),
        methodology=(
            "Each round fetches the latest hourly closes for the configured symbols (keyless, delayed "
            "reference). Every agent with a configured key returns JSON target weights; invalid or "
            "failed replies leave its book unchanged and are logged. Valid targets are executed as market "
            "orders on a paper broker at the snapshot close, adjusted by the configured slippage, with the "
            "configured fee on notional. Holdings without a fresh price are carried at the last known "
            "price. Metrics are null until enough rounds exist: Sharpe needs 10 round returns, win rate "
            "needs a reducing or closing fill. The function does not place orders with any broker."
        ),
        formula_dict={
            "RoundReturn": Formula(
                expression=r"r_t = \frac{E_t}{E_{t-1}} - 1",
                variables={"E": "Paper equity marked at the round snapshot"},
            ),
            "Sharpe": Formula(
                expression=r"S = \frac{\bar{r}}{\sigma_r}\sqrt{\frac{T_{year}}{T_{round}}}",
                variables={
                    "r": "Round returns",
                    "T_year": "Seconds per year",
                    "T_round": "Configured round length in seconds",
                },
            ),
        },
        field_dict={
            "leaderboard[].equity": FieldDef(unit="currency", description="Paper equity at the last completed round; null before the first round.", source="paper_book"),
            "leaderboard[].return_pct": FieldDef(unit="percent", description="Equity over starting capital minus one.", source="computed"),
            "leaderboard[].max_drawdown_pct": FieldDef(unit="percent", description="Largest peak-to-trough fall of the round equity curve.", source="computed"),
            "leaderboard[].sharpe": FieldDef(description="Annualised Sharpe of round returns; null below 10 returns.", source="computed"),
            "leaderboard[].win_rate_pct": FieldDef(unit="percent", description="Share of reducing or closing fills with a net profit; null with none.", source="paper_book"),
            "equity[].points[].v": FieldDef(unit="currency", description="Paper equity marked at the round snapshot.", source="paper_book"),
            "decisions[].targets": FieldDef(description="Validated target weights from the model; empty means flat.", source="llm"),
            "report.json.schema": FieldDef(description="Schema id of the evaluation bundle.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        semantic_tests=[
            SemanticTest(
                name="arena_is_paper_only",
                description="Every payload reports mode paper and live_trading false.",
                inputs={},
                assertions=["mode == 'paper'", "live_trading == false"],
            ),
            SemanticTest(
                name="arena_missing_key_is_named",
                description="An agent without its provider key is reported blocked with the env var name.",
                inputs={},
                assertions=["leaderboard[].status == 'blocked' names the missing variable"],
            ),
            SemanticTest(
                name="arena_gap_is_null_not_zero",
                description="Metrics without enough rounds are null, not zero.",
                inputs={},
                assertions=["sharpe is null when fewer than 10 returns", "win_rate_pct is null with no closing fill"],
            ),
        ],
    )
