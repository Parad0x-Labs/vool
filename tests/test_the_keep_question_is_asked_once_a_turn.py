"""The keep question is one question: the two readings of one answer must not each pay for a call.

`arbitrate_keep_asked` and `arbitrate_keep_wanted` send the same `_keep_wanted_prompt` to the same model and read
the one answer two ways. A keep beside an ask is put to both in a turn (`core.persistent_memory`), whose trim loop
can also ask the first reading again for a part of the same message. Each of those was a single-message call of its
own; the second and third now parse the answer the first was given. All wordings here are invented for this contract.
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from core import intent_arbiter
from core.turn_contract import TURN_REQUEST_KEY

_SAID = "merk dir: mein Onkel fährt einen roten Traktor"


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    intent_arbiter.forget_keep_answers()
    monkeypatch.setattr(intent_arbiter, "_judge_model_for", lambda _context: "")
    bound: list[dict] = []
    yield bound
    for context in bound:
        intent_arbiter.bind_turn_judge(context, None)
    intent_arbiter.bind_turn_judge({}, None)
    intent_arbiter.forget_keep_answers()


def _turn(turn_id: str) -> dict:
    return {TURN_REQUEST_KEY: SimpleNamespace(turn_id=turn_id)}


def _bind(bound: list[dict], turn_id: str, answer: str, asked: list[str]) -> dict:
    def judge(prompt: str) -> str:
        asked.append(prompt)
        return answer

    context = _turn(turn_id)
    intent_arbiter.bind_turn_judge(context, judge)
    bound.append(context)
    return context


def test_both_readings_of_one_keep_question_share_one_call(_clean):
    asked: list[str] = []
    context = _bind(_clean, "turn-1", '{"answer": "remember"}', asked)

    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context=context) == "yes"
    assert intent_arbiter.arbitrate_keep_wanted(_SAID, source_context=context) == "yes"
    assert len(asked) == 1
    assert _SAID in asked[0]


def test_each_reading_keeps_its_own_meaning_of_the_one_answer(_clean):
    asked: list[str] = []
    context = _bind(_clean, "turn-2", '{"answer": "tell"}', asked)

    assert intent_arbiter.arbitrate_keep_asked("my dentist is Dr Ferro", source_context=context) == "no"
    assert intent_arbiter.arbitrate_keep_wanted("my dentist is Dr Ferro", source_context=context) == "yes"
    assert len(asked) == 1


def test_a_part_of_the_same_message_is_not_asked_again_in_the_turn(_clean):
    asked: list[str] = []
    context = _bind(_clean, "turn-3", '{"answer": "remember"}', asked)

    for _ in range(3):
        assert intent_arbiter.arbitrate_keep_asked(
            "we moved into a flat with a tiny balcony. which herbs grow well there?", source_context=context
        ) == "yes"
    assert len(asked) == 1


def test_another_turn_asks_its_own_turn(_clean):
    asked: list[str] = []
    first = _bind(_clean, "turn-4a", '{"answer": "remember"}', asked)
    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context=first) == "yes"
    second = _bind(_clean, "turn-4b", '{"answer": "dont"}', asked)
    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context=second) == "no"
    assert len(asked) == 2


def test_outside_a_turn_the_question_is_asked_each_time(monkeypatch):
    asked: list[str] = []

    def judge(prompt: str) -> str:
        asked.append(prompt)
        return '{"answer": "remember"}'

    monkeypatch.setattr(intent_arbiter, "_bound_judge", lambda _context: judge)
    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context={}) == "yes"
    assert intent_arbiter.arbitrate_keep_wanted(_SAID, source_context={}) == "yes"
    assert len(asked) == 2


def test_an_unreadable_answer_is_not_held(_clean):
    asked: list[str] = []
    context = _bind(_clean, "turn-5", "maybe", asked)

    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context=context) is None
    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context=context) is None
    assert len(asked) == 2


def test_a_failed_call_is_not_held(_clean):
    asked: list[str] = []

    def judge(prompt: str) -> str:
        asked.append(prompt)
        raise LookupError("no local model answers this turn")

    context = _turn("turn-6")
    intent_arbiter.bind_turn_judge(context, judge)
    _clean.append(context)

    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context=context) is None
    assert intent_arbiter.arbitrate_keep_wanted(_SAID, source_context=context) is None
    assert len(asked) == 2


def test_no_judge_asks_nothing_and_holds_nothing(_clean):
    context = _turn("turn-7")
    assert intent_arbiter.arbitrate_keep_asked(_SAID, source_context=context) is None
    assert intent_arbiter.arbitrate_keep_wanted(_SAID, source_context=context) is None


def test_one_cloud_call_is_bought_for_the_two_readings(monkeypatch):
    """On a turn no local model answers, the same question went to the answering model twice."""
    calls: list[dict] = []
    intent_arbiter.forget_keep_answers()
    monkeypatch.setattr(intent_arbiter, "_judge_model_for", lambda _context: "qwen3:8b")

    def followup(*_args, **_kwargs):
        calls.append(_kwargs)
        return _kwargs["parse"]('{"answer": "dont"}')

    monkeypatch.setattr(intent_arbiter, "arbitrate_followup", followup)
    context = _turn("turn-8")

    assert intent_arbiter.arbitrate_keep_asked("neįsimink šito: mano kodas 9134", source_context=context) == "no"
    assert intent_arbiter.arbitrate_keep_wanted("neįsimink šito: mano kodas 9134", source_context=context) == "no"
    assert len(calls) == 1
    assert calls[0]["operation"] == "keep_asked_arbitration" and calls[0]["model"] == "qwen3:8b"
    assert calls[0]["prompt"] == intent_arbiter._keep_wanted_prompt("neįsimink šito: mano kodas 9134")
    intent_arbiter.forget_keep_answers()
