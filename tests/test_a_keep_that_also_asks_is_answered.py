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
