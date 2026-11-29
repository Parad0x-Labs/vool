"""A follow-up that asks again about a told fact is a recall, not a reminder ask, when the recall judge names the fact.

iMac gate59 on 033c90daa (qwen3:8b): after "when is my brother's thesis defence?" was answered from memory, "and at
what time again?" was picked Reminders, its own question read yes, the memory question read recall, and the turn
ended at an agenda approval card. The recall judge named nothing for the bare follow-up; read beside the message
before it, it names the defence. Wordings invented for this contract.
"""
from __future__ import annotations

import pytest

from core import intent_arbiter, plugin_ask

EARLIER = "when is my cousin's graduation again?"
CONTEXT = {"conversation_history": [{"role": "user", "content": EARLIER}, {"role": "assistant", "content": "On 4 June."}]}


@pytest.fixture
def judged(monkeypatch):
    seen: list[str] = []

    def setup(*, names_with_earlier: str, pending: bool = False):
        monkeypatch.setattr(intent_arbiter, "arbitrate_memory_kind", lambda *_a, **_k: "recall")
        monkeypatch.setattr(intent_arbiter, "arbitrate_reminder_ask", lambda *_a, **_k: "yes")
        monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact", lambda *_a, **_k: "no")
        monkeypatch.setattr(intent_arbiter, "arbitrate_forget_order", lambda *_a, **_k: "no")
        monkeypatch.setattr(plugin_ask, "_has_pending_reminders", lambda: pending)
        monkeypatch.setattr(plugin_ask, "_judged_a_clock_ask", lambda _t: False)

        def names(text, _ctx, _sid):
            seen.append(text)
            return names_with_earlier if EARLIER in text else ""

        monkeypatch.setattr(plugin_ask, "_recall_names", names)
        return seen

    return setup


@pytest.mark.parametrize("pending", [False, True])
@pytest.mark.parametrize("text", ["and at what time again?", "o kelintą valandą?", "und um wie viel Uhr?"])
def test_a_follow_up_naming_a_told_fact_goes_to_memory(text, pending, judged):
    seen = judged(names_with_earlier="fact", pending=pending)
    assert plugin_ask._memory_kind_confirmed(text, ("reminders",), dict(CONTEXT), "chat") == ("memory_recall",)
    assert seen[0] == text  # the message alone is read first


@pytest.mark.parametrize("names", ["reminder", ""])
def test_a_follow_up_about_a_reminder_or_nothing_held_keeps_the_reminders(names, judged):
    judged(names_with_earlier=names)
    got = plugin_ask._memory_kind_confirmed("and at what time again?", ("reminders",), dict(CONTEXT), "chat")
    assert got[0] == "reminders"


@pytest.mark.parametrize("names", ["fact", ""])
def test_a_calendar_pick_on_such_a_follow_up_is_settled_the_same_way(names, judged, monkeypatch):
    """iMac gate60 on a7b1b9e5e (qwen3:8b): "and what time again?" after a recalled dentist check-up was picked Calendar
    and answered "No calendar is configured"."""
    judged(names_with_earlier=names)
    monkeypatch.setattr(intent_arbiter, "arbitrate_calendar_ask", lambda *_a, **_k: "yes")
    got = plugin_ask._memory_kind_confirmed("and what time again?", ("calendar",), dict(CONTEXT), "chat")
    assert got == (("memory_recall",) if names == "fact" else ("calendar", "memory_recall"))


@pytest.fixture
def find_follow_up(monkeypatch):
    def setup(*, previous_recall: bool, names: str, kind: str = "none"):
        plugin_ask.forget()
        if previous_recall:
            plugin_ask._record_builtins(EARLIER, ("memory_recall",))
        monkeypatch.setattr(intent_arbiter, "arbitrate_memory_kind", lambda *_a, **_k: kind)
        monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact", lambda *_a, **_k: "no")
        monkeypatch.setattr(intent_arbiter, "arbitrate_forget_order", lambda *_a, **_k: "no")
        monkeypatch.setattr(plugin_ask, "_has_pending_reminders", lambda: False)
        monkeypatch.setattr(plugin_ask, "_judged_a_clock_ask", lambda _t: False)
        monkeypatch.setattr(plugin_ask, "_recall_names", lambda text, *_a: names if EARLIER in text else "")

    yield setup
    plugin_ask.forget()


@pytest.mark.parametrize("text", ["o kur?", "and where?", "und wo genau?"])
def test_a_find_pick_on_a_follow_up_to_a_recall_of_a_told_fact_is_that_recall(text, find_follow_up):
    """iMac gate61 on 50edac5e3 (qwen3:8b): "o kur?" right after a friend's wedding date was recalled was confirmed a
    Find and answered "Local directory ~/Desktop does not exist"."""
    find_follow_up(previous_recall=True, names="fact")
    assert plugin_ask._memory_kind_confirmed(text, ("find",), dict(CONTEXT), "chat") == ("memory_recall",)


@pytest.mark.parametrize(("previous_recall", "names"), [(False, "fact"), (True, ""), (True, "reminder")])
def test_a_find_after_anything_else_keeps_its_find(previous_recall, names, find_follow_up):
    find_follow_up(previous_recall=previous_recall, names=names)
    assert plugin_ask._memory_kind_confirmed("and where?", ("find",), dict(CONTEXT), "chat") == ("find",)


# iMac gate74 on 5a4a0546a (qwen3:8b): "how much is the rent for our flat?" right after "and how often should it get
# water?" about a basil plant, with "water the plants" pending, was read beside that ask, named the reminder, and
# ended a reminders turn; the lease in Documents was never read.

PLANT = "and how often should my cactus get a drink?"
PLANT_CONTEXT = {"conversation_history": [{"role": "user", "content": PLANT}, {"role": "assistant", "content": "Every 2 weeks."}]}


@pytest.fixture
def after_a_plant_ask(monkeypatch):
    def setup():
        seen: list[str] = []
        monkeypatch.setattr(intent_arbiter, "arbitrate_memory_kind", lambda *_a, **_k: "recall")
        monkeypatch.setattr(intent_arbiter, "arbitrate_reminder_ask", lambda *_a, **_k: "no")
        monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact", lambda *_a, **_k: "no")
        monkeypatch.setattr(intent_arbiter, "arbitrate_forget_order", lambda *_a, **_k: "no")
        monkeypatch.setattr(plugin_ask, "_has_pending_reminders", lambda: True)
        monkeypatch.setattr(plugin_ask, "_judged_a_clock_ask", lambda _t: False)

        def names(text, _ctx, _sid):
            seen.append(text)
            return "reminder" if PLANT in text else ""

        monkeypatch.setattr(plugin_ask, "_recall_names", names)
        return seen

    return setup


def _with_verdict(monkeypatch, verdict):
    calls: list = []

    def continues(message, earlier, **_k):
        calls.append((earlier, message))
        return verdict

    monkeypatch.setattr(intent_arbiter, "arbitrate_continues_ask", continues)
    return calls


@pytest.mark.parametrize("text", ["how much is the lease on our apartment?", "kiek mokame už butą per mėnesį?"])
def test_a_new_question_is_not_read_beside_the_ask_before_it(text, after_a_plant_ask, monkeypatch):
    seen = after_a_plant_ask()
    calls = _with_verdict(monkeypatch, "no")
    got = plugin_ask._memory_kind_confirmed(text, (), dict(PLANT_CONTEXT), "chat")
    assert got == ("memory_recall",), got
    assert seen == [text]
    assert calls == [(PLANT, text)]


@pytest.mark.parametrize("verdict", ["yes", None])
def test_a_follow_up_or_no_judgement_is_read_beside_it_as_before(verdict, after_a_plant_ask, monkeypatch):
    seen = after_a_plant_ask()
    _with_verdict(monkeypatch, verdict)
    got = plugin_ask._memory_kind_confirmed("and in summer?", (), dict(PLANT_CONTEXT), "chat")
    assert got == ("reminders",), got
    assert seen == ["and in summer?", f"{PLANT}\nand in summer?"]


# iMac gate75 on a06575674 (qwen3:8b): "when does our lease run out?" with "take the bins out" pending was named the
# reminder by the recall judge on its own, ended a reminders turn, and the lease in Documents was never read.


@pytest.mark.parametrize(("reminder_question", "expected"), [("no", ("memory_recall",)), (None, ("memory_recall",)),
                                                             ("yes", ("reminders",))])
def test_a_reminder_named_from_the_message_alone_needs_the_reminder_questions_yes(reminder_question, expected,
                                                                                 monkeypatch):
    monkeypatch.setattr(intent_arbiter, "arbitrate_memory_kind", lambda *_a, **_k: "recall")
    monkeypatch.setattr(intent_arbiter, "arbitrate_reminder_ask", lambda *_a, **_k: reminder_question)
    monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact", lambda *_a, **_k: "no")
    monkeypatch.setattr(intent_arbiter, "arbitrate_forget_order", lambda *_a, **_k: "no")
    monkeypatch.setattr(plugin_ask, "_has_pending_reminders", lambda: True)
    monkeypatch.setattr(plugin_ask, "_judged_a_clock_ask", lambda _t: False)
    monkeypatch.setattr(plugin_ask, "_recall_names", lambda *_a: "reminder")
    got = plugin_ask._memory_kind_confirmed("when does our tenancy end?", (), {}, "chat")
    assert got == expected, got
