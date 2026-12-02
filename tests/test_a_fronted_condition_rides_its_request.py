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


BIKE = ("Is aluminium heavier than carbon for a frame like that? If it is, explain how much difference riders actually "
        "notice; if not, name one advantage carbon still has.")


@pytest.mark.parametrize("text", [DAIRY, REPOT, BIKE])
def test_the_conductor_leaves_a_question_with_branches_whole(text) -> None:
    """Planned apart, the question became a "comparison that needs earlier results" and the untaken branch was
    reported unanswered (Mac run, 2026-11-30). No planner call is spent: one model answers the turn whole."""
    from core.agent_runtime.answer_coverage import answers_one_question_with_branches
    from core.conductor.planner import plan_conductor_turn

    def no_planner(_system: str, _prompt: str) -> str:
        raise AssertionError("the planner must not be asked")

    assert answers_one_question_with_branches(text)
    assert plan_conductor_turn(text, ask_model=no_planner) is None


@pytest.mark.parametrize("text", [
    "Search the live web for the BTC and gold prices. Once you have both, calculate the ratio.",
    "Rome weather, tell me the gold price",
    "What is the capital of Peru? Also, what is the capital of Chile?",
])
def test_a_step_after_a_statement_or_two_questions_is_not_a_branch(text) -> None:
    from core.agent_runtime.answer_coverage import answers_one_question_with_branches

    assert not answers_one_question_with_branches(text)
