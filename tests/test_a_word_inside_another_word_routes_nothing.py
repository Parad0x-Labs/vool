"""An engineering word routes a turn only as a word of its own, never from inside another word.

Mac run of 149fa35 (local qwen3:8b, one model installed). Two conditional coffee questions held "brew" only inside
"brewing":

- "Is it okay to leave the coffee sitting in the press for an hour after brewing? ..."
- "... name one brewing method that suits that grind."

Both were routed as dependency_resolution. That class is an action_plan on the deep lane with a required verifier.
With one model there is no verifier, so the reply was marked "Model review unavailable" and lost its model line.
"leaking" (leak), "recipe" (pip) and "terror" (error) claimed turns the same way.
"""
from __future__ import annotations

import pytest

from core.task_router import classify

_ENGINEERING = {"security_hardening", "system_design", "debugging", "dependency_resolution", "config"}


@pytest.mark.parametrize("text", [
    "Is it okay to leave coffee sitting in the press for an hour after brewing? If it is, tell me how to keep it "
    "warm; otherwise, suggest what to do with the leftover coffee.",
    "Can I use that same coarse grind in an espresso machine? If I can, explain how to adjust the dose; if not, "
    "name one brewing method that suits that grind.",
    "My kitchen tap keeps dripping and the pipe under it is leaking a little. What should I check first?",
    "Which recipe uses fewer eggs, a sponge or a chiffon cake?",
    "Is that horror film more about terror or about grief?",
])
def test_a_word_inside_another_word_does_not_claim_an_engineering_class(text):
    assert classify(text)["task_class"] not in _ENGINEERING


@pytest.mark.parametrize(("text", "task_class"), [
    ("How do I fix 'module not found' after pip install requests?", "dependency_resolution"),
    ("Which dependencies does this package pull in?", "dependency_resolution"),
    ("brew install wget fails on my mac", "debugging"),
    ("where is the configuration file for nginx?", "config"),
    ("my password leaked, what now?", "security_hardening"),
])
def test_the_word_itself_still_routes(text, task_class):
    assert classify(text)["task_class"] == task_class
