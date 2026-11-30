"""A question with conditional branches ("If it does, give a swap; if not, name one spice") is ONE demand.

Mac run, 2026-11-30, qwen3:8b: "does it need any dairy? If it does, give a swap; if not, name one spice that would
lift it." minted "if not" and each branch as demands of their own, so the turn reported a branch unanswered beside
the answer. Each condition is context of the question and each branch is part of it: only one branch can apply.
"""
from __future__ import annotations

import pytest

from core.agent_runtime.answer_coverage import interpret_request

DAIRY = ("Back to the quick dish you chose: does it need any dairy? If it does, give a swap; if not, name one spice "
         "that would lift it.")
REPOT = ("Does it need repotting every year? If so, describe the signs that it is time; if not, name one mistake "
         "people make when they repot it.")


@pytest.mark.parametrize("text", [DAIRY, REPOT])
def test_the_question_is_the_one_demand_and_its_branches_ride_it(text) -> None:
    units = interpret_request(text).units
    requests = [unit for unit in units if unit.kind == "request"]
    assert len(requests) == 1 and requests[0].text.endswith("?")
    rest = [unit for unit in units if unit is not requests[0]]
    assert [unit.kind for unit in rest] == ["context", "enumeration", "context", "enumeration"]
    assert all(unit.depends_on == (requests[0].unit_id,) for unit in rest)


def test_a_headless_phrase_that_opens_the_turn_stays_a_request() -> None:
    units = {unit.text: unit.kind for unit in interpret_request("Rome weather, tell me the gold price").units}
    assert units == {"Rome weather": "request", "tell me the gold price": "request"}
