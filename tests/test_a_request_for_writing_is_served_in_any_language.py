"""A request for new writing beside a live ask is answered in any language.

The message's reading tells a request from a statement by English sentence shape, and the content
operation finds a request for writing only from English words. So "Écris-moi un petit poème sur la
pluie." beside a weather question was read as a statement and cut before the planner saw it, and a
planned one was refused as outside the content operation's domain, while the same message in English
was answered.

The turn's proof reads any language. Its `requested_writing` verdict types the clause CREATE and the
content operation serves it on that reading, keeping its own refusal of anything written into a file
or a path. Where the reading cut a sentence of a message in another language as asking nothing, the proof is asked
first, and a sentence it gives a verdict over is planned. The wording below is
written for this file.
"""
from __future__ import annotations

import json

import pytest

from core.conductor.planner import (
    UNRESOLVED_OPERATION,
    plan_conductor_turn,
    without_sentences_that_ask_nothing,
)


def _verdict(scope, polarity="affirmed", family="requested_writing"):
    return {"family": family, "scope": scope, "polarity": polarity, "roles": []}


def _plan(text, clauses, frames=None):
    reply = json.dumps([{"request": r, "operation": op, "depends_on": []} for r, op in clauses])
    kwargs = {}
    if frames is not None:
        payload = json.dumps({"frames": frames})
        kwargs["propose_semantics"] = lambda _s, _p: payload
    return plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="write", **kwargs)


TURNS = [
    ("Quel temps fait-il à Rennes en ce moment ?", "weather_lookup",
     "Écris-moi une courte histoire sur un phare."),
    ("Wie viel sind 18 % von 350?", "calculation",
     "Schreib mir ein Gedicht über den ersten Schnee."),
    ("¿Cuánto es 64 / 8?", "calculation",
     "Escríbeme una receta sencilla de gazpacho."),
    ("Jaka jest teraz temperatura w Lublinie?", "weather_lookup",
     "Napisz mi krótką funkcję w Pythonie, która odwraca napis."),
]


@pytest.mark.parametrize("live,live_op,write", TURNS)
def test_the_writing_part_is_planned_beside_the_live_part(live, live_op, write):
    plan = _plan(f"{live} {write}", [(live, live_op), (write, "safe_content_generation")],
                 [_verdict(write)])
    assert plan is not None
    assert [(n.operation, n.request_text) for n in plan.nodes] == [
        (live_op, live), ("safe_content_generation", write)
    ], [(n.operation, n.unresolved_reason) for n in plan.nodes]


def test_the_proof_is_asked_once_and_only_where_the_reading_cut_a_sentence():
    live, write = "Quel temps fait-il à Rennes en ce moment ?", "Écris-moi une courte histoire sur un phare."
    calls: list[str] = []
    payload = json.dumps({"frames": [_verdict(write)]})
    reply = json.dumps([{"request": live, "operation": "weather_lookup", "depends_on": []},
                        {"request": write, "operation": "safe_content_generation", "depends_on": []}])
    plan = plan_conductor_turn(f"{live} {write}", ask_model=lambda _s, _p: reply, plan_id="once",
                               propose_semantics=lambda _s, p: calls.append(p) or payload)
    assert plan is not None and len(calls) == 1


def test_a_sentence_that_only_tells_is_still_cut_when_the_proof_reads_no_request_in_it():
    # "Mein Bruder wohnt in Rom." is what the question is about: the proof labels the question only,
    # the turn is one request, and no planner call is made.
    text = "Mein Bruder wohnt in Rom. Wie ist das Wetter dort?"
    planned: list[str] = []
    payload = json.dumps({"frames": [_verdict("Wie ist das Wetter dort?", family="settled_fact")]})
    plan = plan_conductor_turn(text, ask_model=lambda _s, p: planned.append(p) or "[]", plan_id="ctx",
                               propose_semantics=lambda _s, _p: payload)
    assert plan is None and planned == []


@pytest.mark.parametrize("frames", [
    None,                                                     # no proof ran
    [],                                                       # the proof labelled nothing
    "part",                                                   # a label over part of the clause
    "negated",                                                # not affirmed
])
def test_without_a_whole_affirmed_verdict_no_writing_node_is_made(frames):
    live, write = "Quel temps fait-il à Rennes en ce moment ?", "Écris-moi une courte histoire sur un phare."
    if frames == "part":
        frames = [_verdict("un phare")]
    elif frames == "negated":
        frames = [_verdict(write, "negated")]
    plan = _plan(f"{live} {write}", [(live, "weather_lookup"), (write, "safe_content_generation")], frames)
    operations = [] if plan is None else [n.operation for n in plan.nodes]
    assert "safe_content_generation" not in operations


def test_writing_into_a_file_is_still_refused_whatever_the_proof_says():
    live = "Jaka jest teraz temperatura w Lublinie?"
    write = "Napisz skrypt, który zapisze pogodę do /tmp/pogoda.txt."
    plan = _plan(f"{live} {write}", [(live, "weather_lookup"), (write, "safe_content_generation")],
                 [_verdict(write)])
    assert plan is not None
    assert [n.operation for n in plan.nodes if n.request_text == write] == [UNRESOLVED_OPERATION]


def test_an_english_statement_beside_a_question_is_still_cut():
    # The reading still reads English: what the person tells about themselves asks nothing.
    text = "i knit wool socks for a market stall. what should i post this week?"
    assert without_sentences_that_ask_nothing(text) != text


def test_the_proof_is_told_what_requested_writing_excludes():
    from core.conductor.semantic_proof import proposal_prompt

    line = next(row for row in proposal_prompt().splitlines() if row.startswith("- requested_writing"))
    assert "NEVER saving or writing into a file" in line and "translation" in line
