"""CONX echoes the click sequence number of one-shot actions (clone, feed fetch)."""

from __future__ import annotations

import asyncio

from showme.engine.functions.misc.conx import CONXFunction


def test_the_sequence_number_is_echoed_and_absent_without_one():
    with_seq = asyncio.run(CONXFunction().execute(None, action="catalogue", seq="3")).data
    assert with_seq["request_seq"] == 3
    without = asyncio.run(CONXFunction().execute(None, action="catalogue")).data
    assert "request_seq" not in without
    bad = asyncio.run(CONXFunction().execute(None, action="catalogue", seq="x")).data
    assert bad["request_seq"] is None
