"""A keep the person asks for, said beside a question, is kept AND the question is answered, in any language.

Two cases, both measured on main:
- "Merk dir, dass ... . Welche ...?" (a remember and a question, in German or French): the turn was handed on so the
  question was answered, and the remember was dropped without a word. Only an explicit remember saves beside a question
  (decided Dec 1), and "explicit" was read from English words alone.
- "Merk dir, dass mein Zahnarzt Dr. Okafor heißt, und sag mir, welche Zahnpasta hilft." (one sentence, no question
  mark): the whole sentence was saved as the fact, question included, and the turn was answered with the keep receipt
  alone.

The judges are scripted here: whether the person ASKED to keep (`arbitrate_keep_asked`) and whether a part tells how
something is (`arbitrate_told_as_fact`). Each case below fails before this change. The wording is written for this file.
"""
from __future__ import annotations

import pytest

from core.persistent_memory import maybe_handle_memory_command
from tests.test_memory_asked_in_any_language_v08 import (
    CHAT,
    OWNER,
    _entries,
    _fresh,
    _judged,
    _policy,
    home,
    isolated_home,
)

__all__ = ["_fresh", "home", "isolated_home"]  # fixtures

_ASKS = (
    "und sag mir, welche Zahnpasta bei empfindlichem Zahnfleisch hilft",
    "et dis-moi quel dentifrice convient aux gencives sensibles",
    "y dime qué pasta de dientes va bien para encías sensibles",
    "i powiedz mi, jaka pasta pomaga na wrażliwe dziąsła",
)


def _turn(text: str) -> tuple[bool, str]:
    handled, reply = maybe_handle_memory_command(text, session_id=CHAT, access_policy=_policy(CHAT),
                                                 source_context=dict(OWNER))
    return bool(handled), str(reply)


@pytest.fixture()
def judges(monkeypatch):
    """The person asked to keep when the message says remember in its own words; an ask beside tells nothing."""
    import core.intent_arbiter as intent_arbiter

    state = {"asked": "yes", "told_calls": []}

    def told(sentence, *_a, **_k):
        state["told_calls"].append(sentence)
        return "no" if any(sentence.startswith(ask) for ask in _ASKS) or "?" in sentence else "yes"

    monkeypatch.setattr(intent_arbiter, "arbitrate_keep_asked", lambda *_a, **_k: state["asked"])
    monkeypatch.setattr(intent_arbiter, "arbitrate_keep_wanted", lambda *_a, **_k: "yes")
    monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact", told)
    monkeypatch.setattr(intent_arbiter, "arbitrate_kept_fact", lambda _m, versions, **_k: None)
    return state


@pytest.mark.parametrize("text, kept, not_kept", [
    ("Merk dir, dass meine Nachbarin Odile heißt. Was schenkt man jemandem zum 80. Geburtstag?", "Odile",
     "schenkt"),
    ("Retiens que le code du portail est 7342. Combien de temps dure une batterie de télécommande ?", "7342",
     "batterie"),
    ("Apunta que mi tía vive en Cádiz. ¿Qué tiempo suele hacer allí en marzo?", "Cádiz", "marzo"),
])
def test_a_remember_beside_a_question_is_kept_and_the_turn_goes_on(home, judges, text, kept, not_kept):
    from core.memory import keep_receipt

    _judged(text, "keep")
    with keep_receipt.collecting() as receipt:
        handled, reply = _turn(text)
    assert not handled and reply == "", reply  # the question is the model's to answer
    assert kept in _entries() and not_kept not in _entries(), _entries()
    assert receipt.saved and kept in receipt.saved[0], receipt.saved


def test_what_is_only_told_beside_a_question_is_still_not_kept(home, judges):
    judges["asked"] = "no"
    text = "Wir sind in eine Wohnung mit kleinem Balkon gezogen. Welche Kräuter wachsen dort gut?"
    _judged(text, "keep")
    handled, reply = _turn(text)
    assert not handled and reply == ""
    assert _entries() == ""


def test_no_answer_on_the_ask_to_keep_keeps_nothing_beside_a_question(home, judges):
    judges["asked"] = None
    text = "Merk dir, dass meine Nachbarin Odile heißt. Was schenkt man jemandem zum 80. Geburtstag?"
    _judged(text, "keep")
    handled, _reply = _turn(text)
    assert not handled
    assert _entries() == ""


@pytest.mark.parametrize("lead, fact, ask, kept", [
    ("Merk dir, dass", "mein Zahnarzt Dr. Okafor heißt", _ASKS[0], "Okafor"),
    ("Retiens que", "mon dentiste s'appelle le docteur Okafor", _ASKS[1], "Okafor"),
    ("Recuerda que", "mi dentista se llama doctor Okafor", _ASKS[2], "Okafor"),
    ("Zapamiętaj, że", "mój dentysta nazywa się doktor Okafor", _ASKS[3], "Okafor"),
])
def test_an_ask_in_the_same_sentence_is_not_kept_and_is_answered(home, judges, lead, fact, ask, kept):
    text = f"{lead} {fact}, {ask}."
    _judged(text, "keep")
    handled, reply = _turn(text)
    assert not handled and reply == "", reply  # not the keep receipt alone: the ask is answered
    saved = _entries()
    assert kept in saved, saved
    assert ask.split()[2] not in saved, saved


def test_a_second_told_clause_after_a_comma_stays_with_the_fact(home, judges):
    text = "Merk dir, dass unsere Hausärztin Dr. Haddad ist, die Praxis liegt in der Lindenstraße."
    _judged(text, "keep")
    handled, reply = _turn(text)
    assert handled and reply, reply
    assert "Haddad" in _entries() and "Lindenstraße" in _entries()
