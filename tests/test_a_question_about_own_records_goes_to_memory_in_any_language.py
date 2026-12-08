"""A part that asks about the person's own past is answered from memory, in any language.

The clause-kind reader types clauses from English head words. A several-part message in another
language therefore reached the conductor with its memory question untyped: "Qu'est-ce que je
t'avais raconté ..." was refused as a part that could not be answered, and "Was hatte ich dir ...
gesagt?" read as a KNOW question on the English word "was" and was answered by a knowledge node,
which has no memory records. Only the memory lane reads them.

The turn's proof reads any language. Its `own_records` verdict over a clause hands the whole turn to
the memory lane, whatever the English reading said. Without that verdict -- no proof, a label over
part of the clause, a negated one -- the plan is exactly what it was. The wording below is written
for this file.
"""
from __future__ import annotations

import json

import pytest

from core.conductor.planner import (
    UNRESOLVED_OPERATION,
    ProposedClause,
    _without_clauses_that_ask_nothing,
    plan_conductor_turn,
)


def _verdict(family, scope, polarity="affirmed"):
    return {"family": family, "scope": scope, "polarity": polarity, "roles": []}


def _plan(text, clauses, frames=None, calls=None):
    reply = json.dumps([{"request": r, "operation": op, "depends_on": []} for r, op in clauses])
    kwargs = {}
    if frames is not None:
        payload = json.dumps({"frames": frames})

        def propose(_system, _prompt):
            if calls is not None:
                calls.append(_prompt)
            return payload

        kwargs["propose_semantics"] = propose
    return plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="own", **kwargs)


# (memory question, the planner's naming for it, a live part, a knowledge part)
TURNS = [
    ("Qu'est-ce que je t'avais raconté sur la fête de ma sœur ?", "factual_explanation",
     "Quel temps fait-il à Nantes ce soir ?", "Et qui a écrit Germinal ?"),
    # "Was" is also an English word: the reader typed this KNOW and a knowledge node answered it.
    ("Was hatte ich dir über das Geburtstagsgeschenk für meinen Bruder gesagt?", "factual_explanation",
     "Wie warm ist es gerade in Kiel?", "Und wer hat die Relativitätstheorie entwickelt?"),
    ("¿Qué te dije la semana pasada sobre la mudanza de mi tía?", "factual_explanation",
     "¿Qué tiempo hace ahora mismo en Valencia?", "¿Y quién compuso el Bolero?"),
    ("Co ci mówiłem o urodzinach mojej córki?", "missing_information",
     "Jaka jest teraz pogoda w Poznaniu?", "A kto napisał Quo Vadis?"),
]


@pytest.mark.parametrize("own,named,live,known", TURNS)
def test_the_turn_goes_to_memory_when_the_proof_reads_a_question_about_own_records(own, named, live, known):
    text = f"{own} {live} {known}"
    clauses = [(own, named), (live, "weather_lookup"), (known, "factual_explanation")]
    calls: list[str] = []
    plan = _plan(text, clauses, [_verdict("own_records", own)], calls)
    assert plan is None
    # The proof is asked once per turn, however many passes read it.
    assert len(calls) == 1


@pytest.mark.parametrize("own,named,live,known", TURNS)
@pytest.mark.parametrize("frames", [
    None,                                                     # no proof ran
    [],                                                       # the proof labelled nothing
    "part",                                                   # a label over part of the clause
    "negated",                                                # not affirmed
])
def test_without_a_whole_affirmed_verdict_the_plan_is_unchanged(own, named, live, known, frames):
    text = f"{own} {live} {known}"
    clauses = [(own, named), (live, "weather_lookup"), (known, "factual_explanation")]
    if frames == "part":
        frames = [_verdict("own_records", own.split()[-2])]
    elif frames == "negated":
        frames = [_verdict("own_records", own, "negated")]
    plan = _plan(text, clauses, frames)
    assert plan is not None
    assert [node.operation for node in plan.nodes if node.request_text == live] == ["weather_lookup"]


def test_a_proof_that_contradicts_itself_over_the_question_changes_nothing():
    # Two verdicts over one region are no reading at all: the proof drops both (CONFLICTING_FRAMES)
    # and the plan stays what the runtime's own reading made of it.
    own = "Was hatte ich dir über das Geburtstagsgeschenk für meinen Bruder gesagt?"
    live, known = "Wie warm ist es gerade in Kiel?", "Und wer hat die Relativitätstheorie entwickelt?"
    clauses = [(own, "factual_explanation"), (live, "weather_lookup"), (known, "factual_explanation")]
    contradicted = _plan(f"{own} {live} {known}", clauses,
                         [_verdict("settled_fact", own), _verdict("own_records", own)])
    unproven = _plan(f"{own} {live} {known}", clauses, [])
    assert contradicted is not None and unproven is not None
    assert [n.operation for n in contradicted.nodes] == [n.operation for n in unproven.nodes]


def test_an_english_memory_question_the_reader_types_know_goes_to_memory_too():
    own = "What did I say about my cousin's wedding plans?"
    live, known = "What's the weather in Leeds right now?", "And who discovered penicillin?"
    plan = _plan(
        f"{own} {live} {known}",
        [(own, "factual_explanation"), (live, "weather_lookup"), (known, "factual_explanation")],
        [_verdict("own_records", own)],
    )
    assert plan is None


def test_a_settled_question_the_message_reading_holds_as_context_is_kept():
    # "Dime quién pintó Las Meninas." has no English head and reads as a statement; dropped as
    # asking nothing, it vanished from the plan. The proof's verdict says it asks.
    text = "¿Qué tiempo hace ahora en Sevilla? Dime quién pintó Las Meninas."
    ask = "Dime quién pintó Las Meninas."
    clauses = [
        ProposedClause(0, "¿Qué tiempo hace ahora en Sevilla?", "weather_lookup", ()),
        ProposedClause(1, ask, "factual_explanation", ()),
    ]
    assert [c.request for c in _without_clauses_that_ask_nothing(clauses, text)] == [clauses[0].request]

    from core.conductor.requirements import capture_requirements

    payload = json.dumps({"frames": [_verdict("settled_fact", ask)]})
    ledger = capture_requirements(text, propose=lambda _s, _p: payload)
    kept = _without_clauses_that_ask_nothing(clauses, text, ledger)
    assert [c.request for c in kept] == [clauses[0].request, ask]


def test_a_question_the_proof_calls_settled_keeps_its_knowledge_answer():
    known = "A kto napisał Quo Vadis?"
    live = "Jaka jest teraz pogoda w Poznaniu?"
    plan = _plan(f"{live} {known}", [(live, "weather_lookup"), (known, "factual_explanation")],
                 [_verdict("settled_fact", "kto napisał Quo Vadis?")])
    assert plan is not None
    assert [n.operation for n in plan.nodes if n.request_text == known] == ["factual_explanation"]
    assert UNRESOLVED_OPERATION not in [n.operation for n in plan.nodes]


def test_an_own_records_verdict_is_never_work_of_its_own():
    from core.conductor.realization import plan_realizations
    from core.conductor.requirements import capture_requirements

    ask = "Co ci mówiłem o urodzinach mojej córki?"
    payload = json.dumps({"frames": [_verdict("own_records", ask)]})
    ledger = capture_requirements(ask, propose=lambda _s, _p: payload)
    assert [r.family for r in ledger.requirements] == ["own_records"]
    assert ledger.executable == ()
    assert plan_realizations(ledger).realizations == ()


def test_the_proof_is_told_what_own_records_exclude():
    from core.conductor.semantic_proof import proposal_prompt

    line = next(row for row in proposal_prompt().splitlines() if row.startswith("- own_records"))
    assert "NEVER general knowledge" in line and "remember something new" in line
