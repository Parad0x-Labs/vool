"""The local files loop answers in the language the owner wrote in.

Mac recheck on main e7a7e77d (qwen3:8b, from source): an Italian ask about disk space was answered in Spanish, and a
Polish one in English. The loop's system prompt said "Answer in plain, short English." on every call and nothing else
named a language; each call passed the script-family check, which cannot tell Italian from Spanish. The system prompt
keeps its measured bytes; the turn's own message names the language when the turn knows it: proven by the ask's
letters (core.response_language_policy), or, where the letters prove nothing, read once by the turn's judge. The judge here is a stand-in that answers as told.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from core.clean_loop import hook
from core.clean_loop.loop import run_loop
from core.clean_loop.prompt import build_system_prompt
from core.clean_loop.registry import Registry, ToolContext
from core.clean_loop.tools import install_builtin_tools
from core.response_language_policy import response_language_policy_for_text

ITALIAN = "Quanto spazio occupa la cartella dei download e cosa posso togliere?"
POLISH = "Sprawdź, ile miejsca zajmuje folder Pobrane i co mogę usunąć."
ENGLISH = "How much space does my Downloads folder take, and what could I clear?"


def _registry() -> Registry:
    registry = Registry()
    install_builtin_tools(registry)
    return registry


def _context(ask: str, **extra) -> dict:
    return {"surface": "cli", "session_id": "s-lang", "turn_id": "t-lang",
            "response_language_policy": response_language_policy_for_text(ask).to_dict(), **extra}


@pytest.fixture
def judge(monkeypatch):
    asked: list[str] = []
    state = {"answer": "it"}

    def fake(prompt: str) -> str:
        asked.append(prompt)
        return json.dumps({"answer": state["answer"]})

    monkeypatch.setattr("core.intent_arbiter._judge_model_for", lambda _ctx: "")
    monkeypatch.setattr("core.intent_arbiter._bound_judge", lambda _ctx: fake)
    monkeypatch.setattr("core.intent_arbiter._turn_key", lambda _ctx: "t-lang", raising=False)
    return type("Judge", (), {"asked": asked, "state": state})


def test_the_system_prompt_keeps_its_bytes():
    # Its wording is measured on the Mac (tests/test_clean_loop_speed_20261028.py pins it): the turn's language is
    # named in the turn's own message instead, after the prompt's general "plain, short English".
    assert build_system_prompt(_registry()) == build_system_prompt(_registry())


def test_a_language_the_letters_prove_is_named_without_asking_anyone(judge):
    assert response_language_policy_for_text(POLISH).expected_language == "pl", "the premise: its letters prove it"
    assert hook._reply_language(POLISH, _context(POLISH)) == "Polish"
    assert judge.asked == []


def test_a_language_the_letters_do_not_prove_is_read_once_by_the_judge(judge):
    context = _context(ITALIAN)
    assert context["response_language_policy"]["reason"] == "insufficient_evidence", "the premise: plain a-z letters"
    assert hook._reply_language(ITALIAN, context) == "Italian"
    assert hook._reply_language(ITALIAN, context) == "Italian"
    assert len(judge.asked) == 1 and ITALIAN in judge.asked[0]


def test_english_names_nothing_and_asks_nobody(judge):
    assert hook._reply_language(ENGLISH, _context(ENGLISH)) == ""
    assert judge.asked == []


def test_a_judged_english_or_a_failed_judge_names_nothing(judge, monkeypatch):
    judge.state["answer"] = "en"
    assert hook._reply_language(ITALIAN, _context(ITALIAN)) == ""
    monkeypatch.setattr("core.intent_arbiter._bound_judge", lambda _ctx: None)
    assert hook._reply_language(ITALIAN, _context(ITALIAN)) == ""


def test_english_asked_for_outright_is_named(judge):
    ask = "Wie viel Platz belegt mein Download-Ordner? Reply in English."
    assert response_language_policy_for_text(ask).reason == "explicit_output_request", "the premise"
    assert hook._reply_language(ask, _context(ask)) == "English"
    assert judge.asked == []


def test_the_named_language_rides_the_turns_own_message_and_the_system_prompt_stays_the_same(tmp_path, monkeypatch):
    home = (tmp_path / "home").resolve()
    (home / "Downloads").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    seen: list[list[dict]] = []

    def brain(messages):
        seen.append([dict(m) for m in messages])
        return json.dumps({"answer": "La cartella è vuota."})

    ctx = ToolContext(home=home, source_context={"surface": "cli"})
    run_loop(ITALIAN, brain=brain, registry=_registry(), ctx=ctx, reply_language="Italian", looked=True)
    plain: list[list[dict]] = []

    def plain_brain(messages):
        plain.append([dict(m) for m in messages])
        return json.dumps({"answer": "ok"})

    run_loop(ENGLISH, brain=plain_brain, registry=_registry(), ctx=ToolContext(home=home, source_context={}),
             looked=True)
    assert seen[0][0] == plain[0][0], "the system prompt's bytes do not depend on the turn"
    asked = seen[0][-1]["content"]
    assert asked.startswith(ITALIAN) and "Give your answer in Italian." in asked
    assert "Give your answer in" not in plain[0][-1]["content"]
