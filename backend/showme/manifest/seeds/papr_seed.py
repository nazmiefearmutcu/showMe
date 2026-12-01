"""PAPR — Paper Trading (PAPER portfolios, live marks, baskets, broadcast, target position).

Handler is ``engine/functions/trade/papr.py:PAPRFunction``. Every portfolio, order,
fill and view is labelled PAPER. Marks and crossed limit or stop orders are driven
by live quotes. Live accounts are reached only through their broker adapters and
each live leg needs its typed account-label confirmation.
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
def papr() -> FunctionManifest:
    return FunctionManifest(
        code="PAPR",
        name="Paper Trading",
        category=Category.TRADE_EXECUTION,
        intent=(
            "Simulate trading in named PAPER portfolios with fees, slippage, live marks, limit and "
            "stop fills, crypto leverage with liquidation estimates, replication of a live portfolio, "
            "basket and broadcast orders, and target-position orders. Everything is labelled PAPER."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.ETF,
            AssetClass.CRYPTO,
        ],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "overview marks and shows a portfolio; option_risk previews one option order's holdings, "
                    "max loss and margin estimate without placing it; create/top_up/reset/delete manage portfolios; "
                    "order/cancel trade; replicate copies a live account; basket_preview/basket_submit, "
                    "broadcast_preview/broadcast_submit and target_preview/target_submit place multi-leg "
                    "or position-targeted orders. Submit actions place orders."
                ),
                options=[
                    "overview", "create", "top_up", "reset", "delete", "order", "cancel", "replicate",
                    "option_risk", "basket_preview", "basket_submit", "broadcast_preview", "broadcast_submit",
                    "target_preview", "target_submit",
                ],
            ),
            InputSpec(
                name="portfolio",
                label="Portfolio",
                control=ControlKind.TEXT,
                required=False,
                description="PAPER portfolio name or id (pf_...). Required by portfolio-scoped actions.",
            ),
            InputSpec(
                name="name",
                label="Portfolio name",
                control=ControlKind.TEXT,
                required=False,
                description="Name for action=create. Unique, 1-60 characters.",
                depends_on=["action"],
            ),
            InputSpec(
                name="new_name",
                label="Replica name",
                control=ControlKind.TEXT,
                required=False,
                description="Name of the new PAPER portfolio for action=replicate.",
                depends_on=["action"],
            ),
            InputSpec(
                name="starting_cash",
                label="Starting cash",
                control=ControlKind.NUMBER,
                required=False,
                description="Simulated starting cash for create or replicate. Replicate tops up to cover the copied notional.",
                min=1.0,
                step=100.0,
            ),
            InputSpec(
                name="amount",
                label="Top-up amount",
                control=ControlKind.NUMBER,
                required=False,
                description="Simulated cash added by action=top_up.",
                min=0.01,
                step=100.0,
            ),
            InputSpec(
                name="slippage_bps",
                label="Slippage (bps)",
                control=ControlKind.NUMBER,
                required=False,
                description="Market and stop fills move against the trader by this many basis points. Default 0, shown on every view.",
                min=0.0,
                max=1000.0,
                step=0.5,
                unit="bps",
            ),
            InputSpec(
                name="fee_bps",
                label="Fee (bps)",
                control=ControlKind.NUMBER,
                required=False,
                description="Fee charged on each fill as basis points of notional. Default 0, shown on every view.",
                min=0.0,
                max=1000.0,
                step=0.5,
                unit="bps",
            ),
            InputSpec(
                name="confirm",
                label="Confirm delete",
                control=ControlKind.TEXT,
                required=False,
                description="action=delete requires the exact portfolio name. Deletion is permanent.",
                depends_on=["action"],
            ),
            InputSpec(
                name="symbol",
                label="Symbol",
                control=ControlKind.SYMBOL_PICKER,
                required=False,
                description="Instrument for order, broadcast and target actions.",
            ),
            InputSpec(
                name="side",
                label="Side",
                control=ControlKind.SELECT,
                required=False,
                description="buy or sell.",
                options=["buy", "sell"],
            ),
            InputSpec(
                name="quantity",
                label="Quantity",
                control=ControlKind.NUMBER,
                required=False,
                description="Order quantity in base units; must be positive.",
                min=0.000001,
                step=0.001,
            ),
            InputSpec(
                name="order_type",
                label="Order type",
                control=ControlKind.SELECT,
                required=False,
                description="market fills at the live price; limit and stop rest until the live price crosses.",
                options=["market", "limit", "stop", "stop_limit"],
            ),
            InputSpec(
                name="limit_price",
                label="Limit price",
                control=ControlKind.NUMBER,
                required=False,
                description="Required for limit and stop_limit orders.",
                min=0.0,
                step=0.0001,
            ),
            InputSpec(
                name="stop_price",
                label="Stop price",
                control=ControlKind.NUMBER,
                required=False,
                description="Trigger price for stop and stop_limit orders.",
                min=0.0,
                step=0.0001,
            ),
            InputSpec(
                name="leverage",
                label="Leverage",
                control=ControlKind.NUMBER,
                required=False,
                description="1x to 125x. Above 1x only for crypto symbols. Margin is notional divided by leverage.",
                min=1.0,
                max=125.0,
                step=1.0,
                unit="x",
            ),
            InputSpec(
                name="margin_mode",
                label="Margin mode",
                control=ControlKind.SELECT,
                required=False,
                description="cross shares free cash as collateral for the liquidation estimate; isolated uses only the position margin.",
                options=["cross", "isolated"],
            ),
            InputSpec(
                name="reduce_only",
                label="Reduce only",
                control=ControlKind.BOOLEAN,
                required=False,
                description="The order may only shrink an existing opposite position.",
            ),
            InputSpec(
                name="time_in_force",
                label="Time in force",
                control=ControlKind.SELECT,
                required=False,
                description="day/gtc keep a resting order; ioc/fok cancel it if it does not trade at once.",
                options=["day", "gtc", "ioc", "fok"],
            ),
            InputSpec(
                name="client_id",
                label="Client id",
                control=ControlKind.TEXT,
                required=False,
                description="Idempotency key. A repeated id returns the original order.",
            ),
            InputSpec(
                name="order_id",
                label="Order id",
                control=ControlKind.TEXT,
                required=False,
                description="Order to cancel (action=cancel).",
                depends_on=["action"],
            ),
            InputSpec(
                name="order_status",
                label="Orders shown",
                control=ControlKind.SELECT,
                required=False,
                description="Which orders the overview lists.",
                options=["all", "open", "closed"],
            ),
            InputSpec(
                name="source",
                label="Source account",
                control=ControlKind.TEXT,
                required=False,
                description="Live or paper account to copy for action=replicate.",
                depends_on=["action"],
            ),
            InputSpec(
                name="legs",
                label="Basket legs (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON array of {broker, symbol, side, quantity, order_type, limit_price, stop_price, client_id}.",
                depends_on=["action"],
            ),
            InputSpec(
                name="previous",
                label="Previous result rows (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="Result rows of an earlier basket_submit. Legs already placed are skipped, so only failed legs are retried.",
                depends_on=["action"],
            ),
            InputSpec(
                name="accounts",
                label="Accounts (JSON array)",
                control=ControlKind.TEXT,
                required=False,
                description="Accounts for broadcast: paper:<id> names or connected account names.",
                depends_on=["action"],
            ),
            InputSpec(
                name="confirmations",
                label="Typed confirmations (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON object of {account name: typed account label} for every live leg.",
                depends_on=["action"],
            ),
            InputSpec(
                name="broker",
                label="Account",
                control=ControlKind.TEXT,
                required=False,
                description="Account for target_preview and target_submit.",
                depends_on=["action"],
            ),
            InputSpec(
                name="target_qty",
                label="Target quantity",
                control=ControlKind.NUMBER,
                required=False,
                description="Signed target position. The order sends the delta. Negative means short.",
                step=0.001,
                depends_on=["action"],
            ),
            InputSpec(
                name="option_type",
                label="Option type",
                control=ControlKind.SELECT,
                required=False,
                description="CALL or PUT for action=option_risk.",
                options=["CALL", "PUT"],
                depends_on=["action"],
            ),
            InputSpec(
                name="strike",
                label="Strike",
                control=ControlKind.NUMBER,
                required=False,
                description="Option strike for action=option_risk. Used for the bounded put loss and the margin.",
                step=0.01,
                depends_on=["action"],
            ),
            InputSpec(
                name="spot",
                label="Underlier price",
                control=ControlKind.NUMBER,
                required=False,
                description="Underlier spot for action=option_risk. Used for the margin estimate; null gives no margin.",
                step=0.01,
                depends_on=["action"],
            ),
            InputSpec(
                name="premium",
                label="Premium per unit",
                control=ControlKind.NUMBER,
                required=False,
                description="Premium per unit for action=option_risk (chain mid or limit).",
                step=0.01,
                depends_on=["action"],
            ),
            InputSpec(
                name="underlier",
                label="Underlier",
                control=ControlKind.TEXT,
                required=False,
                description="Underlier symbol for action=option_risk. Long shares of it can cover a sold call.",
                depends_on=["action"],
            ),
            InputSpec(
                name="lot_size",
                label="Lot size",
                control=ControlKind.NUMBER,
                required=False,
                description="Units per option lot for action=option_risk (100 for listed US equity options).",
                min=1,
                step=1,
                depends_on=["action"],
            ),
        ],
        defaults={
            "action": "overview",
            "starting_cash": 100000.0,
            "slippage_bps": 0.0,
            "fee_bps": 0.0,
            "leverage": 1.0,
            "margin_mode": "cross",
            "order_type": "market",
            "time_in_force": "day",
            "order_status": "all",
        },
        provider_chain=ProviderChain(
            primary="quotes",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_EXCHANGE,
                DataMode.DELAYED_REFERENCE,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=2, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "label", "as_of"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=None,
        table_schema=None,
        card_schema=None,
        methodology=(
            "PAPR keeps named PAPER portfolios in the app data folder. A market order fills at the live "
            "last price, moved against the trader by slippage_bps. A limit or stop order rests until a "
            "live price crosses it, then fills; limit fills take the better of the limit and the price. "
            "Fees are fee_bps of notional per fill. Margin is notional divided by leverage and is locked "
            "from cash. Mark-to-market P&L is quantity times (mark minus entry), signed by side. A symbol "
            "with no live quote is reported as unpriced and is not valued at zero or cost. Baskets are "
            "validated in full before any leg is placed. Live legs need the typed account label. Target "
            "orders are read fail-closed and send only the delta to the target."
        ),
        formula_dict={
            "PaperPnL": Formula(
                expression=r"pnl = q \times (p_{mark} - p_{entry}) \times s",
                variables={
                    "q": "Open quantity",
                    "p_mark": "Latest live mark",
                    "p_entry": "Average entry price",
                    "s": "+1 for a long, -1 for a short",
                },
            ),
            "LiquidationEstimate": Formula(
                expression=r"p_{liq} = \frac{p_{entry} \mp M/q}{1 \mp mmr}",
                variables={
                    "M": "Position margin, plus free cash in cross mode",
                    "mmr": "Flat maintenance rate (0.5%)",
                },
            ),
        },
        field_dict={
            "positions[].mark_price": FieldDef(unit="quote", description="Latest live mark for the symbol.", source="live_quotes"),
            "positions[].liquidation_price": FieldDef(unit="quote", description="Estimated liquidation price; null when no liquidation applies.", source="computed"),
            "positions[].unrealized_pnl": FieldDef(unit="quote", description="Mark-to-market P&L against average entry.", source="computed"),
            "account.equity": FieldDef(unit="quote", description="Cash plus margin plus unrealized P&L (PAPER).", source="computed"),
            "fills[].price": FieldDef(unit="quote", description="Fill price after slippage.", source="computed"),
            "fills[].quote_ts": FieldDef(description="Timestamp of the live quote used for the fill.", source="live_quotes"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        semantic_tests=[
            SemanticTest(
                name="papr_overview_without_portfolios_is_empty",
                description="With no PAPER portfolio stored, overview returns status=empty and never a live-looking balance.",
                inputs={"action": "overview"},
                assertions=["status in ('empty', 'ok')", "label == 'PAPER'"],
            ),
            SemanticTest(
                name="papr_unknown_action_refused",
                description="An unknown action returns invalid_request.",
                inputs={"action": "unknown"},
                assertions=["status == 'invalid_request'"],
            ),
            SemanticTest(
                name="papr_delete_needs_typed_name",
                description="action=delete without the exact portfolio name in confirm deletes nothing.",
                inputs={"action": "delete", "portfolio": "x"},
                assertions=["status in ('confirmation_required', 'not_found')"],
            ),
        ],
    )


__all__ = ["papr"]
