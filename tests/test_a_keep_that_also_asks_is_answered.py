"""A message that tells something AND asks something is answered, not given a keep receipt alone.

Mac check of ad5b60e (local qwen3:8b, a fresh profile, base 09f0934 the same): "We just moved into a flat with a tiny
balcony, and it only gets sun in the morning. Which herbs would actually grow well out there?" was read as a keep by
the turn's judge. Its two statements were saved and the turn was answered "Locked in. I'll remember that." with no
model call, so the question was never answered. The everyday lane did the same to a list item that asked ("my bike
lock code changed. how do I reset it?": the question itself was saved as a fact).

A keep receipt answers a keep and nothing else. A message holding a sentence that ends in a question mark, in any
script, goes on to be answered. The judges are scripted here; every hand-on case below fails before this change.
"""
from __future__ import annotations

import pytest

from core.persistent_memory import _asks_something_too, everyday_memory_turn, maybe_handle_memory_command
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


def _turn(text: str) -> tuple[bool, str]:
    handled, reply = maybe_handle_memory_command(text, session_id=CHAT, access_policy=_policy(CHAT),
                                                 source_context=dict(OWNER))
    return bool(handled), str(reply)


@pytest.mark.parametrize("text", [
    "We finally got a little dog, she is three months old. How often should a puppy that age go outside?",
    "Wir haben gerade einen kleinen Garten gepachtet, und er liegt im Halbschatten. Welche Beeren wachsen dort gut?",
    "Acabamos de comprar una bici de segunda mano, tiene diez años. ¿Vale la pena cambiarle la cadena ya?",
    "先週、小さなベランダのある部屋に引っ越しました。朝しか日が当たりません。どんなハーブが育ちますか？",
])
def test_a_judged_keep_that_also_asks_is_handed_on_and_keeps_nothing(home, text):
    _judged(text, "keep")
    handled, reply = _turn(text)
    assert not handled and reply == "", reply
    assert _entries() == ""
    # The lanes ahead read it the same way: it is not the memory lane's turn.
    assert not everyday_memory_turn(text, session_id=CHAT, source_context=dict(OWNER))


def test_a_judged_keep_that_only_tells_is_still_kept(home):
    text = "Our neighbour's cat is called Pepper and she sleeps in our shed."
    _judged(text, "keep")
    handled, reply = _turn(text)
    assert handled and reply.startswith("Locked in"), reply
    assert "Pepper" in _entries()
    assert everyday_memory_turn(text, session_id=CHAT, source_context=dict(OWNER))


def test_an_everyday_list_item_that_asks_is_not_saved(home):
    text = "few things to remember for me pls: my bike lock code changed. how do I reset it?"
    handled, reply = _turn(text)
    assert not handled and reply == "", reply
    assert _entries() == ""


def test_an_everyday_keep_that_only_tells_is_still_kept(home):
    handled, reply = _turn("few things to remember for me pls: my bike lock is the orange one.")
    assert handled and reply.startswith("Locked in"), reply
    assert "orange" in _entries()


@pytest.mark.parametrize(("text", "asks"), [
    ("Is it ready?", True),
    ("Which one fits (the red or the blue?)", True),
    ("¿Qué hora es", True),
    ("これは何ですか？", True),
    ("ما هذا؟", True),
    ("The link is https://example.com/?q=tea and it works.", False),
    ("My code is 4?7B and it never changes.", False),
    ("We moved last week.", False),
])
def test_a_question_is_read_by_its_mark_in_any_script(text, asks):
    assert _asks_something_too(text) is asks


# ------------------------------------------------------------ the keep step, in passing
# Mac check of 7ac3951 (qwen3:8b): the two questions above were answered, and each reply ended with an unasked
# "Saved to memory:" line holding its opening sentence. Decided Dec 1: nothing is kept in passing beside a question.


@pytest.fixture
def judges_say_yes(monkeypatch):
    import core.intent_arbiter as intent_arbiter

    for name in ("arbitrate_lasting_fact", "arbitrate_standing_state", "arbitrate_told_as_fact",
                 "arbitrate_worth_recalling"):
        monkeypatch.setattr(intent_arbiter, name, lambda *_a, **_k: "yes")


def _kept_in_passing(text: str) -> int:
    from core.persistent_memory import keep_stated_facts

    return keep_stated_facts(text, session_id=CHAT, access_policy=_policy(CHAT), source_context=dict(OWNER))


@pytest.mark.parametrize("text", [
    "My sister keeps bees on her roof in Ghent. How much honey does one hive make in a summer?",
    "Ma tante a un potager de vingt mètres carrés derrière sa maison. Quels légumes pousser en premier ?",
    "Mi padre tiene un velero pequeño en el puerto. ¿Cada cuánto hay que revisar las velas",
    "私の祖父は毎朝五キロ歩きます。九十歳の人にはどんな靴がいいですか？",
])
def test_the_keep_step_keeps_nothing_said_beside_a_question(home, judges_say_yes, text):
    assert _kept_in_passing(text) == 0
    assert _entries() == ""


def test_the_keep_step_still_keeps_a_fact_said_alone(home, judges_say_yes):
    assert _kept_in_passing("My sister keeps bees on her roof in Ghent.") == 1
    assert "bees" in _entries()


# ------------------------------------------------------------ an ask with no question mark
# Coordinator review, Dec 1: "Tell me a good gift for her" asks too. The turn's clause reader decides; the mark is an
# extra signal.


@pytest.mark.parametrize("text", [
    "My grandmother just turned 90 and walks every morning. Tell me a good gift for her.",
    "Our boiler is fourteen years old. Suggest what to check before winter.",
])
def test_a_request_without_a_question_mark_asks_too(home, judges_say_yes, text):
    assert _asks_something_too(text)
    _judged(text, "keep")
    handled, _reply = _turn(text)
    assert not handled
    assert _kept_in_passing(text) == 0
    assert _entries() == ""


@pytest.mark.parametrize("text", [
    "Remember that my gym locker is number 27.",
    "Note that the bin men come on Wednesdays.",
    "Our neighbour's cat is called Pepper and she sleeps in our shed.",
])
def test_a_keep_ask_or_a_statement_alone_asks_nothing(text):
    assert not _asks_something_too(text)


# ------------------------------------------------------------ an explicit remember beside a question
# Mac check of fa79d38 (qwen3:8b): "Remember that my dentist is Dr Okafor. Which toothpaste is best for sensitive
# gums?" was answered and the remember was dropped without a word (the same on main). Only an explicit remember saves
# beside a question, so it does.


def test_an_explicit_remember_beside_a_question_is_kept_and_the_question_answered(home, judges_say_yes):
    from core.memory import keep_receipt

    text = "Remember that my dentist is Dr Okafor. Which toothpaste is best for sensitive gums?"
    handled, _reply = _turn(text)
    assert not handled  # the question is the model's to answer
    with keep_receipt.collecting() as receipt:
        assert _kept_in_passing(text) == 1
    assert receipt.saved == ["my dentist is Dr Okafor"], receipt.saved
    assert "Okafor" in _entries() and "toothpaste" not in _entries()


def test_only_the_remembered_clause_is_kept_beside_a_question(home, judges_say_yes):
    text = "My sister lives in Ghent. Note that her birthday is on 3 May. What should I send her?"
    assert _kept_in_passing(text) == 1
    saved = _entries()
    assert "3 May" in saved and "Ghent" not in saved


# ------------------------------------------------------------ "keep it short" is how to answer, not what to keep
# CI on ab5d438: the community-bot design brief ends "Keep it practical - something one developer could actually build
# and maintain." and its design came back with an unasked "Saved to memory:" line holding that clause. A bare
# keep/save/store beside a request names how to answer, or a file; only a remember or a note names a fact.


@pytest.mark.parametrize("text", [
    "Write a plan for a budgeting app for a family of four. Keep it practical, something one person could maintain.",
    "Write a cover letter for a barista job. Keep it short and warm.",
    "Sketch a plan for a garden shed. Save the draft as I go?",
])
def test_a_bare_keep_beside_a_request_keeps_nothing(home, judges_say_yes, text):
    assert _kept_in_passing(text) == 0
    assert _entries() == ""


def test_keep_in_mind_beside_a_question_is_still_a_remember(home, judges_say_yes):
    assert _kept_in_passing("Keep in mind that my dentist is Dr Okafor. Which toothpaste is best?") == 1
    assert "Okafor" in _entries()


# ------------------------------------------------------------ an ask no shape reads
# Q8tb's Mac proof of #308 (qwen3:8b, German): a turn that told how many crates the person has and asked something
# beside it, with no question mark, was answered and ended with an unasked "Saved to memory:" line holding the crates
# sentence. No shape reads that ask (the clause reader knows English heads, the mark was not typed); the keep
# judgement's own told-as-fact question does, asked of the sentence that was not kept.

_ASKS_NO_SHAPE_READS = (
    "Wie lange halten die im Keller",
    "Sag mir, wie ich sie am besten lagere.",
    "Combien de temps elles se gardent dans la cave",
)


@pytest.fixture()
def judges_read_the_ask(monkeypatch):
    """A lasting fact reads yes to every question; a sentence said to the assistant reads no."""
    import core.intent_arbiter as intent_arbiter

    def told(sentence, *_a, **_k):
        return "no" if sentence in _ASKS_NO_SHAPE_READS else "yes"

    for name in ("arbitrate_standing_state", "arbitrate_worth_recalling"):
        monkeypatch.setattr(intent_arbiter, name, lambda *_a, **_k: "yes")
    monkeypatch.setattr(intent_arbiter, "arbitrate_lasting_fact", told)
    monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact", told)


@pytest.mark.parametrize("text", [
    "Ich habe drei Kisten Äpfel im Keller. Wie lange halten die im Keller",
    "Ich habe drei Kisten Äpfel im Keller. Sag mir, wie ich sie am besten lagere.",
    "J'ai trois caisses de pommes dans la cave. Combien de temps elles se gardent dans la cave",
])
def test_an_ask_no_shape_reads_keeps_nothing_beside_it(home, judges_read_the_ask, text):
    assert not _asks_something_too(text)  # no shape reads it: the judge does
    assert _kept_in_passing(text) == 0
    assert _entries() == ""


def test_two_told_sentences_are_both_still_kept(home, judges_read_the_ask):
    assert _kept_in_passing("Ich habe drei Kisten Äpfel im Keller. Meine Schwester wohnt in Gent.") == 2


# ------------------------------------------------------------ a judged keep with an ask no shape reads
# Mac check of db5d120 (qwen3:8b): "Merke dir, dass mein Fahrradschloss 4471 ist. Wie lange hält so ein Schloss" kept
# the code and was answered "Gemerkt. Das behalte ich." alone: the question was dropped. The keep's own told-as-fact
# question reads the ask as not told; the fact is kept and the turn goes on so the ask is answered.


@pytest.fixture()
def told_only_the_fact(monkeypatch):
    import core.intent_arbiter as intent_arbiter

    asks = {"Wie lange hält so ein Schloss", "Combien de temps tient un tel cadenas"}
    monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact",
                        lambda sentence, *_a, **_k: "no" if sentence in asks else "yes")


@pytest.mark.parametrize("text, kept", [
    ("Merke dir, dass mein Fahrradschloss 4471 ist. Wie lange hält so ein Schloss", "4471"),
    ("Retiens que mon cadenas de vélo est le 5582. Combien de temps tient un tel cadenas", "5582"),
])
def test_a_judged_keep_with_an_unmarked_ask_keeps_the_fact_and_hands_the_ask_on(home, told_only_the_fact, text,
                                                                                    kept):
    from core.memory import keep_receipt

    _judged(text, "keep")
    with keep_receipt.collecting() as receipt:
        handled, reply = _turn(text)
    assert not handled and reply == "", reply  # the ask is the model's to answer
    assert kept in _entries() and "wie lange" not in _entries().lower() and "combien" not in _entries().lower()
    assert receipt.saved and kept in receipt.saved[0], receipt.saved


def test_a_judged_keep_of_two_told_sentences_is_still_answered_by_its_receipt(home, told_only_the_fact):
    text = "Merke dir, dass mein Fahrradschloss 4471 ist. Mein Helm ist rot."
    _judged(text, "keep")
    handled, reply = _turn(text)
    assert handled and reply, reply
    assert "4471" in _entries() and "rot" in _entries()
