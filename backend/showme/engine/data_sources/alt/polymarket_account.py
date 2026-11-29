"""Polymarket signed-account state for the open-orders blotter.

Open orders, cancel, amend and cancel-all sit behind the SIGNED Polymarket
CLOB user endpoints (L2 API credentials). showMe has no signed-account feature
yet, so this module never fabricates an order list:

- It reports the account state from the environment: which of the three
  Polymarket CLOB API credentials are set. Credential values are never read
  into the result; only their presence is reported.
- ``open_orders`` is always ``None`` (a gap), never an empty list that could
  be mistaken for "no open orders".
- Nothing here changes an order. Cancel, amend and cancel-all are absent.

Statuses:
- ``not_connected``: one or more credentials are missing (the default).
- ``signed_listing_unavailable``: all credentials are present, but showMe does
  not yet sign CLOB user-order requests, so no orders can be listed.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any

CREDENTIAL_ENV_VARS: tuple[str, ...] = (
    "POLYMARKET_API_KEY",
    "POLYMARKET_API_SECRET",
    "POLYMARKET_API_PASSPHRASE",
)
SOURCE = "polymarket_clob_user_orders"
NOT_CONNECTED_REASON = (
    "Open orders need a signed Polymarket account (CLOB user endpoint with L2 API "
    "credentials). Set POLYMARKET_API_KEY, POLYMARKET_API_SECRET and "
    "POLYMARKET_API_PASSPHRASE to connect. No orders are listed or changed until then."
)
SIGNED_UNAVAILABLE_REASON = (
    "Polymarket API credentials are set, but showMe does not sign CLOB user-order "
    "requests yet, so no open orders are listed."
)


def account_state(environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Return the signed-account state from credential presence. Never returns a value."""
    env = os.environ if environ is None else environ
    present = [name for name in CREDENTIAL_ENV_VARS if (env.get(name) or "").strip()]
    missing = [name for name in CREDENTIAL_ENV_VARS if name not in present]
    as_of = datetime.now(timezone.utc).isoformat()
    if missing:
        status = "not_connected"
        reason = NOT_CONNECTED_REASON
    else:
        status = "signed_listing_unavailable"
        reason = SIGNED_UNAVAILABLE_REASON
    return {
        "status": status,
        "connected": False,
        "credentials_present": present,
        "missing": missing,
        "open_orders": None,
        "source": SOURCE,
        "as_of": as_of,
        "reason": reason,
    }


__all__ = ["CREDENTIAL_ENV_VARS", "account_state"]
