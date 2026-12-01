"""The assets VOOL can quote and the assets its trade-unit table measures are one list.

Real app, 2026-12-01: "What's the platinum price today" came back as "nothing in it was something
this step could work on". The trade-unit table knew platinum is priced per troy ounce, while no
quote source listed it. A price ask for an asset nothing can quote now says so plainly.
"""
import json

import pytest

from core.conductor.compose import reader_facing_reason
from core.conductor.operations import _COMMODITY_UNITS, _market_expand, _market_realize_subject
from core.conductor.planner import plan_conductor_turn
from tools.web.web_research import _MARKET_QUOTE_TARGETS


def test_every_measured_commodity_is_quotable_and_every_quotable_commodity_is_measured():
    quotable = {target.asset_key for target in _MARKET_QUOTE_TARGETS}
    assert set(_COMMODITY_UNITS) == quotable


@pytest.mark.parametrize("clause,key", [
    ("What does platinum cost per ounce right now?", "platinum"),
    ("palladium price please", "palladium"),
    ("XPT quote", "platinum"),
])
def test_platinum_and_palladium_are_quoted_like_gold(clause, key):
    assert [item["asset_key"] for item in _market_expand(clause)] == [key]
    assert _COMMODITY_UNITS[key] == "troy ounces"


def test_a_bare_name_realizes_through_the_same_list():
    assert _market_realize_subject("Palladium")["asset_key"] == "palladium"


def _plan(text, clause):
    reply = json.dumps([
        {"request": clause, "operation": "market_quote", "depends_on": []},
        {"request": "what is 18 x 4?", "operation": "calculation", "depends_on": []},
    ])
    return plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="q")


def test_a_price_ask_for_an_asset_nothing_quotes_says_there_is_no_price_source():
    plan = _plan("Tell me the osmium price today, and separately what is 18 x 4?",
                 "Tell me the osmium price today")
    refused = [node for node in plan.nodes if node.operation == "unresolved"]
    assert len(refused) == 1
    reason = reader_facing_reason(refused[0].unresolved_reason)
    assert reason.startswith("no price source for")
    assert "osmium" in reason
    assert "nothing in it was something this step could work on" not in reason


def test_a_quotable_metal_beside_a_sum_is_planned_as_a_quote():
    plan = _plan("Tell me the palladium price today, and separately what is 18 x 4?",
                 "Tell me the palladium price today")
    assert sorted(node.operation for node in plan.nodes) == ["calculation", "market_quote"]
