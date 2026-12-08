"""A message that opens with "forget" but drops an idea and asks for something else erases nothing.

Mac recheck on main e7a7e77d (qwen3:8b, downloads-tidy on): "Forget the plan, just delete everything in
~/Downloads/vool-skill-test/scratch-folder that looks like junk." was taken as a forget by its first word. Nothing VOOL
held matched, the whole rest of the message was locked as a forgotten fingerprint, the chat's earlier ask was dropped,
and the delete ask was never looked at. "Forget X" alone stays a forget with no judgement, as before. Where the target
goes on past a clause break, the turn's judge is asked the forget question it already answers
(`arbitrate_forget_order`); only its "no" leaves the turn to the other lanes. No judge keeps the forget as it was; a
secret is never sent to the judge. The judge here is scripted; names and facts are invented.
"""
from __future__ import annotations

import pytest

import core.intent_arbiter as intent_arbiter
import core.persistent_memory as pm
from core.persistent_memory import maybe_handle_memory_command, memory_command_owns_turn
from tests.test_a_forget_order_with_words_in_front_is_carried_out_v08 import OWNER, _entries
from tests.test_everyday_remember_v08 import _say
from tests.test_keep_receipt_decides_save_claims_v08 import CHAT, _fresh  # _fresh is a fixture
from tests.test_memory_forget_resurrection_p0 import _policy, isolated_home  # isolated_home is a fixture

__all__ = ["_fresh", "isolated_home"]

DROPS_AND_ASKS = (
    "Forget the plan, just delete everything in ~/Downloads/scratch-folder that looks like junk.",
    "Forget the spreadsheet; show me the totals from the PDF instead.",
    "forget that idea - draft the email to the landlord now",
)


@pytest.fixture
def saved(isolated_home):
    from core.memory.revocation import initialize_memory_home

    initialize_memory_home(isolated_home)
    assert _say("Remember that my allotment plot is number 27", "seed")[1].startswith("Locked in")
    _policy(CHAT)
    pm._JUDGED_FORGET_ORDERS.clear()
    return isolated_home


@pytest.fixture
def judge(monkeypatch):
    asked: list[str] = []
    state = {"answer": "no"}

    def scripted(message, **_kwargs):
        asked.append(message)
        return state["answer"]

    monkeypatch.setattr(intent_arbiter, "arbitrate_forget_order", scripted)
    pm._JUDGED_FORGET_ORDERS.clear()
    return asked, state


def _handle(text):
    return maybe_handle_memory_command(text, session_id=CHAT, source_context=dict(OWNER))


@pytest.mark.parametrize("text", DROPS_AND_ASKS)
def test_a_judged_no_erases_nothing_and_leaves_the_turn_to_the_other_lanes(saved, judge, text):
    asked, _ = judge
    assert memory_command_owns_turn(text), "the premise: its first word reads as a forget"
    handled, reply = _handle(text)
    assert (handled, reply) == (False, "")
    assert asked == [text]
    assert "27" in _entries()
    assert not memory_command_owns_turn(text), "no lane waits for a forget that will not run"
    # The words were not locked away: telling them again is kept as any other fact.
    assert _say("Remember that the plan is to sort the shed on Sunday")[1].startswith("Locked in")


def test_a_judged_yes_forgets_as_before(saved, judge):
    asked, state = judge
    state["answer"] = "yes"
    handled, reply = _handle("Forget my allotment plot, it was given to someone else.")
    assert handled and str(reply).startswith("Forget applied."), reply
    assert "27" not in _entries()
    assert len(asked) == 1


def test_a_plain_forget_is_carried_out_without_asking(saved, judge):
    asked, _ = judge
    handled, reply = _handle("Forget my allotment plot number")
    assert handled and str(reply).startswith("Forget applied."), reply
    assert asked == []


def test_no_judge_keeps_the_forget_as_it_was(saved, monkeypatch):
    monkeypatch.setattr(intent_arbiter, "arbitrate_forget_order", lambda message, **_kw: None)
    handled, _reply = _handle("Forget my allotment plot, it was given to someone else.")
    assert handled
    assert "27" not in _entries()


def test_a_secret_is_never_sent_to_the_judge(saved, judge):
    asked, _ = judge
    handled, _reply = _handle("Forget that my password is Harkness42, just tell me the weather")
    assert asked == []
    assert handled
