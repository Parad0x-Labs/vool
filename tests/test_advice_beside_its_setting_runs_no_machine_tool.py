"""A question that asks the person's next step, beside a sentence that sets the scene on their computer, is advice.

Mac run of 079e667 (qwen3:8b, Dec 1): "poetry lock hangs forever on my work laptop since this morning. Where should I
start looking?" was picked a Find and the model scanned the disk with `machine.find_largest`; "Gradle sync takes ages on
my desktop since yesterday's update. Any quick fix I should try first?" was admitted to the files-and-computer loop on
"my desktop", which listed processes and specs and answered with generic advice. The computer is only where something
else misbehaves; the question asks what the person should do. A question that itself points at the computer or a file
is read as before.
"""
from __future__ import annotations

import pytest

from core import intent_arbiter, plugin_ask
from core.clean_loop import route
from core.clean_loop.route import advice_asked_beside_its_setting

ADVICE_BESIDE_A_SETTING = (
    "poetry lock hangs forever on my work laptop since this morning. Where should I start looking?",
    "Gradle sync takes ages on my desktop since yesterday's update. Any quick fix I should try first?",
    "pnpm install keeps timing out on my mac at the office. What should I check first?",
)
STILL_ABOUT_THE_COMPUTER_OR_FILES = (
    "where should I look for poetry logs on my laptop?",
    "my laptop is slow lately. what is using all the memory?",
    "I saved the lease last week. Where should I look for it in my downloads?",
    "which folders take the most space on my disk?",
)


@pytest.mark.parametrize("text", ADVICE_BESIDE_A_SETTING)
def test_advice_beside_its_setting_is_read_as_advice(text):
    assert advice_asked_beside_its_setting(text)


@pytest.mark.parametrize("text", STILL_ABOUT_THE_COMPUTER_OR_FILES)
def test_a_question_about_the_computer_or_a_file_is_read_as_before(text):
    assert not advice_asked_beside_its_setting(text)


def test_the_files_loop_does_not_take_advice():
    decision = route.decide(ADVICE_BESIDE_A_SETTING[1], session_id="s", source_context={})
    assert not decision.admit and decision.reason == "advice_ask", decision


def test_a_find_pick_on_advice_is_dropped_before_its_yes_no(monkeypatch):
    monkeypatch.setattr(intent_arbiter, "arbitrate_find_ask", lambda *_a, **_k: pytest.fail("the find yes/no was asked"))
    assert plugin_ask._actions_confirmed(ADVICE_BESIDE_A_SETTING[0], ("find",), {}, "chat-poetry") == ()


def test_the_person_first_should_is_advice_too():
    assert advice_asked_beside_its_setting("Docker builds crawl on my laptop. Any setting I should change first?")
    assert not advice_asked_beside_its_setting("Old logs fill my laptop. Delete the ones I should not keep.")


@pytest.mark.parametrize("text", ADVICE_BESIDE_A_SETTING)
def test_the_tool_round_is_not_opened_for_advice(text):
    from core.execution.planner import has_explicit_tool_intent_request

    assert not has_explicit_tool_intent_request(text, task_class="general_advisory")
