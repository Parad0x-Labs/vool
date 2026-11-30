"""A turn judged to ask for the web is not kept by a conductor plan that looks nothing up.

Mac real-app check of the model-written-egress card (2026-11-30, qwen3:8b, Web lookups on): a message of several
sentences that asked to search online went to the conductor. The conductor has no general web operation, so the web
part was planned as a knowledge answer or left unresolved and no search ran. Now, when the turn judge (any language)
picked the web (or the person's own words seat a web lookup, which is then never put to the judge), the web is
reachable and the plan holds no web lookup, the conductor stands down and the ordinary
path seats the web tools. A plan that does look something up keeps the turn, and with the web off the conductor
keeps it too, so its other clauses are still answered.

Plans are built by the real planner from a planner reply; the judgement is the turn judge's own record. Names, places
and values are invented for this contract.
"""
from __future__ import annotations

import json

import pytest

from core import plugin_ask
from core.agent_runtime.agent import _web_ask_the_plan_never_looks_up
from core.conductor.planner import build_plan_from_clauses, parse_clauses, plan_reaches_the_web

ASK = (
    "My gym is Ironvale Fitness. Search online for reviews of it and explain what a deadlift works."
)


def _plan(*clauses: tuple[str, str]):
    reply = json.dumps([{"request": text, "operation": op, "depends_on": []} for text, op in clauses])
    return build_plan_from_clauses(parse_clauses(reply), original_request=ASK, plan_id="web-ask")


def _no_lookup_plan():
    return _plan(
        ("Search online for reviews of Ironvale Fitness", "factual_explanation"),
        ("explain what a deadlift works", "factual_explanation"),
    )


@pytest.fixture
def web_on(monkeypatch):
    monkeypatch.setattr("core.policy_engine.allow_web_fallback", lambda: True)


@pytest.fixture
def judged(monkeypatch):
    def judge(text: str, keys: tuple[str, ...]) -> None:
        plugin_ask._record_builtins(text, keys)

    yield judge
    plugin_ask._BUILTINS.clear()


def test_a_plan_of_knowledge_answers_reaches_no_web() -> None:
    assert plan_reaches_the_web(_no_lookup_plan()) is False


def test_a_plan_with_a_live_quote_reaches_the_web() -> None:
    plan = _plan(("price of gold right now", "market_quote"), ("explain what a deadlift works", "factual_explanation"))
    assert any(node.operation == "market_quote" for node in plan.nodes)
    assert plan_reaches_the_web(plan) is True


def test_judged_web_and_no_lookup_in_the_plan_hands_the_turn_on(web_on, judged) -> None:
    judged(ASK, ("web",))
    assert _web_ask_the_plan_never_looks_up(_no_lookup_plan(), (ASK,), {}) is True


def test_the_judgement_is_read_for_the_persons_own_text_when_the_plan_text_differs(web_on, judged) -> None:
    judged(ASK, ("web",))
    assert _web_ask_the_plan_never_looks_up(_no_lookup_plan(), ("re-asked text", ASK), {}) is True


def test_no_web_judgement_and_no_web_words_keep_the_plan(web_on, judged) -> None:
    text = "My gym is Ironvale Fitness. Explain what a deadlift works and what a squat works."
    judged(text, ())
    plan = _plan(("Explain what a deadlift works", "factual_explanation"), ("what a squat works", "factual_explanation"))
    assert _web_ask_the_plan_never_looks_up(plan, (text,), {}) is False


def test_a_plan_that_looks_something_up_keeps_the_turn(web_on, judged) -> None:
    judged(ASK, ("web",))
    plan = _plan(("price of gold right now", "market_quote"), ("explain what a deadlift works", "factual_explanation"))
    assert _web_ask_the_plan_never_looks_up(plan, (ASK,), {}) is False


def test_with_web_lookups_off_the_conductor_keeps_the_turn(monkeypatch, judged) -> None:
    monkeypatch.setattr("core.policy_engine.allow_web_fallback", lambda: False)
    judged(ASK, ("web",))
    assert _web_ask_the_plan_never_looks_up(_no_lookup_plan(), (ASK,), {}) is False


WORDED = (
    "Look up on the web what water temperature suits a sourdough starter. "
    "Separately, what is the difference between yeast and baking powder?"
)


def test_the_persons_own_web_words_hand_the_turn_on_when_no_judge_was_asked(web_on, judged) -> None:
    # Mac recheck on d15ea3d: words that seat web.search by themselves are never put to the judge.
    plan = _plan(("Look up on the web what water temperature suits a sourdough starter", "factual_explanation"),
                 ("what is the difference between yeast and baking powder?", "factual_explanation"))
    assert plugin_ask.judged_builtins(WORDED) == ()
    assert _web_ask_the_plan_never_looks_up(plan, (WORDED,), {}) is True


def test_a_turn_that_forbids_the_web_keeps_the_plan(web_on, judged) -> None:
    text = "Do not search the web for this. Explain what a deadlift works and what a squat works."
    plan = _plan(("Explain what a deadlift works", "factual_explanation"), ("what a squat works", "factual_explanation"))
    assert _web_ask_the_plan_never_looks_up(plan, (text,), {}) is False


def test_an_ask_read_only_as_an_online_fact_is_not_the_persons_web_ask(web_on, judged) -> None:
    text = "Explain what a deadlift works. Also, what is the price of silver today?"
    plan = _plan(("Explain what a deadlift works", "factual_explanation"), ("what is the price of silver today?", "factual_explanation"))
    assert _web_ask_the_plan_never_looks_up(plan, (text,), {}) is False
