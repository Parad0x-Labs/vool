"""A verb whose object is the owner ("remind me", "email us") says what VOOL should do, not what a file is
about, so the files loop never throws away a read for not holding it.

Gate 78 on 3a7db75c6: "remind me what the last gas bill was" read Documents/Home/gas-bill.txt ("Amount: 71.60 EUR"),
then fell through as "irrelevant" because, with the topic noun "bill" set aside and "gas" too short to count, the
only word left to look for was "remind". The turn answered "I don't have that saved". Files and names are invented.
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from core.clean_loop import hook, route


def _read(path: str, line: str, answer: str) -> SimpleNamespace:
    steps = [{"tool": "find", "ok": True, "result_chars": 40, "status": "ok"},
             {"tool": "read_file", "ok": True, "result_chars": 80, "status": "ok"}]
    return SimpleNamespace(steps=steps, seen=[path, line], staged="", answer=answer)


GAS = _read("Documents/Home/gas-bill.txt", "2: Amount: 71.60 EUR", "The last gas bill came to 71.60 EUR.")
VET = _read("Documents/Pets/vet-bill.txt", "Total due: 48.90 EUR", "The vet bill was 48.90 EUR.")


@pytest.mark.parametrize("ask, read", [
    ("remind me what the last gas bill was", GAS),
    ("what was the last gas bill, remind me", GAS),
    ("could you email us the vet bill", VET),
    ("please give me the total on the vet bill", VET),
])
def test_a_read_that_answers_is_kept_whatever_verb_the_ask_opens_with(ask, read):
    assert hook.loop_should_decline(ask, read, [], judged=lambda *_a: True) == ""


def test_the_reply_is_still_weighed_once_the_verb_is_set_aside():
    reason = hook.loop_should_decline("remind me what the last gas bill was", GAS, [], judged=lambda *_a: False)
    assert reason == "found_nothing_fell_through", reason


def test_a_distinctive_name_still_has_to_be_in_what_was_read():
    other = _read("Documents/Bills/bolt-invoice.txt", "Bolt Energy, 39.00 EUR", "Your invoice is 39.00 EUR.")
    reason = hook.loop_should_decline("remind me what the acme invoice came to", other, [], judged=lambda *_a: True)
    assert reason == "irrelevant_matches_fell_through", reason


def test_only_the_verb_for_the_owner_is_set_aside():
    assert route.own_content_words("could you please remind us when the acme invoice is due") == {"acme"}
    assert "starlink" in route.own_content_words("how fast is starlink download")
    assert "boiler" in route.own_content_words("what did the boiler cost us")
