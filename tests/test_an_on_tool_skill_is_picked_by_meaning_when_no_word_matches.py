"""An ON tool skill is picked by what the ask means, not only by the words it shares with the skill's card.

Mac recheck on main e7a7e77d (qwen3:8b, from source): with csv-insights on, "Look at <file>.csv: which week sold the
most?" and "Dans <file>.csv, quelles lignes sont vides ?" went to the folder and file fast paths, because they share
no word with the card ("Read a CSV ... answer questions about its rows and totals"); the skill was never weighed.
The word ranker stays the first reader. Where it picks nothing, the turn's own model is asked once which of the
person's turned-on tool skills, if any, the ask is for. The judge here is a stand-in that answers as told; the
prompt it is shown, who is asked and when, and what each lane does with the answer are what is checked.
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

import core.tool_offer_assembly as toa

OWNER = {"surface": "desktop", "_owner_local": True, "client_host": "127.0.0.1"}


def _skill(name: str, description: str, tools: tuple[str, ...]):
    from core.plugin_skills import Skill

    return Skill(name=name, description=description, allowed_tools=tools, body="Follow the steps.")


CSV = _skill(
    "csv-insights", "Read a CSV or spreadsheet export and answer questions about its rows, totals and odd entries.",
    ("workspace.read_file", "machine.read_file"),
)
HABIT = _skill("habit-builder", "Plan one small daily habit and a way to keep it going.", ())
PDF = _skill(
    "pdf-share-check", "Before a PDF is shared, list the personal details in it that the reader would see.",
    ("pdf.extract_text",),
)


@pytest.fixture
def judge(monkeypatch):
    """A stand-in turn judge: answers the number it is told, records every prompt it is shown."""
    asked: list[str] = []
    state = {"answer": 0}

    def fake(prompt: str) -> str:
        asked.append(prompt)
        return json.dumps({"answer": state["answer"]})

    monkeypatch.setattr("core.intent_arbiter._judge_model_for", lambda _ctx: "")
    monkeypatch.setattr("core.intent_arbiter._bound_judge", lambda _ctx: fake)
    monkeypatch.setattr(toa, "_JUDGED_PICKS", {})
    return SimpleNamespace(asked=asked, state=state)


@pytest.fixture
def installed(monkeypatch):
    """The person's added skills, all on unless listed in ``off``."""
    shelf = {"skills": (CSV, HABIT, PDF), "off": set()}
    monkeypatch.setattr(toa, "_installed_and_scoped_skills", lambda _ctx: list(shelf["skills"]))
    monkeypatch.setattr(toa, "loaded_skills", lambda: tuple(shelf["skills"]))
    monkeypatch.setattr(toa, "_disabled_skill_names", lambda: set(shelf["off"]))
    monkeypatch.setattr("core.native_skill_library.disabled_skill_ids", lambda: set(shelf["off"]))
    monkeypatch.setattr("core.skill_origin.origin_of", lambda _skill: "file_import")
    return shelf


_NO_SHARED_WORDS = (
    "Dans ~/Downloads/ventes-marche.csv, quelles lignes sont vides ?",
    "Look at ~/Downloads/stall-log.csv: which week moved the most?",
    "¿En ~/Downloads/caja-feria.csv hay filas repetidas?",
    "Sprawdź ~/Downloads/kiermasz.csv, który tydzień był najlepszy",
)


@pytest.mark.parametrize("ask", _NO_SHARED_WORDS)
def test_the_judged_tool_skill_releases_the_lane_in_any_language(judge, installed, ask):
    from core.execution.planner import _matched_tool_skill_releases_the_lane

    judge.state["answer"] = 1  # csv-insights is first of the tool skills shown
    assert _matched_tool_skill_releases_the_lane(ask, dict(OWNER)) is True
    assert len(judge.asked) == 1
    prompt = judge.asked[0]
    assert ask in prompt
    assert '1. "csv-insights:' in prompt and '2. "pdf-share-check:' in prompt
    assert "habit-builder" not in prompt.split('Message: "' + ask)[-1], "a skill that declares no tool is not named"


def test_a_judged_none_releases_nothing(judge, installed):
    from core.execution.planner import _matched_tool_skill_releases_the_lane

    judge.state["answer"] = 0
    assert _matched_tool_skill_releases_the_lane("¿Qué es exactamente un archivo CSV?", dict(OWNER)) is False


def test_no_judge_releases_nothing(monkeypatch, installed):
    from core.execution.planner import _matched_tool_skill_releases_the_lane

    monkeypatch.setattr("core.intent_arbiter._judge_model_for", lambda _ctx: "")
    monkeypatch.setattr("core.intent_arbiter._bound_judge", lambda _ctx: None)
    monkeypatch.setattr(toa, "_JUDGED_PICKS", {})
    assert _matched_tool_skill_releases_the_lane(_NO_SHARED_WORDS[0], dict(OWNER)) is False


def test_a_skill_turned_off_is_never_named_to_the_judge(judge, installed):
    installed["off"] = {"csv-insights"}
    judge.state["answer"] = 1
    assert toa.judged_tool_skill_name(_NO_SHARED_WORDS[1], source_context=dict(OWNER)) == "pdf-share-check"
    listed = judge.asked[0].split('Message: "' + _NO_SHARED_WORDS[1])[-1]
    assert "csv-insights" not in listed and '1. "pdf-share-check:' in listed


def test_with_no_tool_skill_on_nothing_is_asked(judge, installed):
    installed["skills"] = (HABIT,)
    assert toa.judged_tool_skill_name(_NO_SHARED_WORDS[2], source_context=dict(OWNER)) == ""
    assert judge.asked == []


def test_every_lane_of_one_turn_shares_one_judgement(judge, installed):
    judge.state["answer"] = 1
    ask = _NO_SHARED_WORDS[3]
    assert toa.judged_tool_skill_name(ask, source_context=dict(OWNER)) == "csv-insights"
    assert toa.added_skill_for(ask, source_context=dict(OWNER)) == "csv-insights"
    assert len(judge.asked) == 1


def test_an_out_of_range_or_unreadable_answer_picks_nothing(judge, installed, monkeypatch):
    judge.state["answer"] = 9
    assert toa.judged_tool_skill_name("Zerknij na ~/Downloads/x.csv", source_context=dict(OWNER)) == ""
    monkeypatch.setattr(toa, "_JUDGED_PICKS", {})
    monkeypatch.setattr("core.intent_arbiter._bound_judge", lambda _ctx: (lambda _p: "csv-insights, I think"))
    assert toa.judged_tool_skill_name("Zerknij na ~/Downloads/y.csv", source_context=dict(OWNER)) == ""


def test_words_that_match_still_decide_without_asking_the_model(judge, installed):
    from core.execution.planner import _matched_tool_skill_releases_the_lane

    ask = "use csv insights to read the csv export rows and totals in ~/Downloads/stall.csv"
    assert _matched_tool_skill_releases_the_lane(ask, dict(OWNER)) is True
    assert judge.asked == []


# Several ON tool skills that the words both pick. Mac recheck on main e7a7e77d: csv-insights was ranked first for an
# ask about disk space and seated its whole body; the skill the ask was for no longer fitted the tool lane's share,
# was dropped for budget, and the reply was tagged "Skill used: csv-insights".
def _big(name: str, description: str, tools: tuple[str, ...]):
    from core.plugin_skills import Skill

    return Skill(
        name=name, description=description, allowed_tools=tools, body=("Step. " * 500), plugin_id="registry-test",
    )


CSV_BIG = _big(
    "csv-insights", "Read a CSV or spreadsheet export and answer questions about its rows, totals and odd entries.",
    ("machine.read_file",),
)
DISK_BIG = _big(
    "disk-space-advisor", "See which folders and files take the most disk space and what is safe to clear.",
    ("machine.list_dir",),
)
_BOTH_WORDS = "My disk is almost full: give me totals per folder and the odd entries that are safe to clear"


def _seated(ask: str) -> list[str]:
    guidance = toa.skill_guidance_for(
        ask, task_chars=toa.MAX_TOOL_LANE_SKILL_CHARS, doctrine_chars=toa.MAX_TOOL_LANE_DOCTRINE_CHARS,
        source_context=dict(OWNER),
    )
    return [
        str(row["name"]) for row in guidance.skills
        if row.get("complete", True) and row.get("name") in ("csv-insights", "disk-space-advisor")
    ]


@pytest.mark.parametrize(("answer", "expected"), [(1, "csv-insights"), (2, "disk-space-advisor")])
def test_when_the_words_pick_two_tool_skills_the_one_the_ask_is_for_is_seated(judge, installed, answer, expected):
    from core.plugin_skills import rank_skills

    installed["skills"] = (CSV_BIG, DISK_BIG, HABIT)
    assert {s.name for s in rank_skills((CSV_BIG, DISK_BIG), _BOTH_WORDS, limit=3)} == {
        "csv-insights", "disk-space-advisor",
    }, "the premise: the words pick both"
    judge.state["answer"] = answer
    assert _seated(_BOTH_WORDS) == [expected], "only one body fits the tool lane, and it is the judged one"
    assert toa.added_skill_for(_BOTH_WORDS, source_context=dict(OWNER)) == expected
    assert len(judge.asked) == 1


def test_a_judged_none_keeps_the_word_order(judge, installed):
    from core.plugin_skills import rank_skills

    installed["skills"] = (CSV_BIG, DISK_BIG)
    judge.state["answer"] = 0
    word_first = rank_skills((CSV_BIG, DISK_BIG), _BOTH_WORDS, limit=3)[0].name
    assert _seated(_BOTH_WORDS) == [word_first]


def test_one_tool_skill_picked_by_the_words_asks_nobody(judge, installed):
    installed["skills"] = (CSV_BIG, DISK_BIG)
    assert _seated("Which folders take the most disk space on this Mac?") == ["disk-space-advisor"]
    assert judge.asked == []
