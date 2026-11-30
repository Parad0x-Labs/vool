"""A message that asks to search online reads as a web ask whatever the earlier message was.

Mac real-app check of the model-written-egress card (2026-11-30): after an earlier message, an ask like "search
online for ..." was judged as not needing the web, so the web pick was dropped and nothing was searched. The web
question's follow-up block had one example only, a "no", and qwen3:8b leaned on it for every message that came after
another one (3 of 12 yes with an earlier message, 24 of 24 asked alone). The block now carries a rule and a "yes" next
to its "no" examples. Probes on qwen3:8b, 2 runs per item: tuning 42/44 (was 32/44), held-out 52/60 (was 48/60);
asked alone the prompt is unchanged. Wordings here are fresh.
"""
from __future__ import annotations

from core import intent_arbiter


def _follow_up_block(prompt: str) -> list[str]:
    lines = prompt.split("\n")
    start = next(i for i, line in enumerate(lines) if "points back" in line)
    return lines[start:]


def test_the_follow_up_block_says_an_online_ask_is_yes_whatever_came_before() -> None:
    prompt = intent_arbiter._web_ask_prompt(
        "look up online whether the ferry to Skye runs on Sunday", "my parents live on Skye")
    block = _follow_up_block(prompt)
    assert any("search or look something up online is yes whatever came before" in line for line in block)


def test_the_follow_up_examples_are_not_all_no() -> None:
    block = _follow_up_block(intent_arbiter._web_ask_prompt("and the day after?", "rain in Bergen tomorrow?"))
    joined = "\n".join(block[:-2])  # the examples, not the message being judged and the reply line
    assert joined.count('{"answer": "yes"}') >= 1
    assert joined.count('{"answer": "no"}') >= 2


def test_a_message_asked_alone_keeps_the_same_prompt() -> None:
    alone = intent_arbiter._web_ask_prompt("search online for the ferry times to Skye")
    assert "points back" not in alone and "Earlier:" not in alone
    assert "whatever came before" not in alone
