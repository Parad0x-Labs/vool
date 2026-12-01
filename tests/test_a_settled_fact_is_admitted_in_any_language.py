"""A knowledge question in any language is answered when the turn's proof says it is settled.

Real app, 2026-12-01 (qwen3:8b, web off): "Wie viel sind 22% von 450? Und wie viele Kontinente
gibt es?" computed the percent and refused the second half -- "knowledge explanation capability
does not serve unknown requests". The clause-kind reader types questions from English head words,
so a German or French question was UNKNOWN and the knowledge family needs a KNOW reading.

The proof reads any language. Its `settled_fact` verdict is the KNOW reading for a clause the
reader could not type; without it -- no proof, a verdict over part of the clause, a negated one, or
one beside a price or reading -- the clause is refused exactly as before, so a current-price
question in any language is never answered from memory. The wording below is written for this file.
"""
from __future__ import annotations

import json

import pytest

from core.conductor.planner import UNRESOLVED_OPERATION, plan_conductor_turn


def _verdict(scope, polarity="affirmed"):
    return {"family": "settled_fact", "scope": scope, "polarity": polarity, "roles": []}


def _plan(text, clauses, frames=None):
    reply = json.dumps([{"request": r, "operation": op, "depends_on": []} for r, op in clauses])
    kwargs = {}
    if frames is not None:
        payload = json.dumps({"frames": frames})
        kwargs["propose_semantics"] = lambda _s, _p: payload
    return plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="settled", **kwargs)


def _over(plan, ask):
    return [node for node in plan.nodes if node.request_text == ask]


@pytest.mark.parametrize("ask,scope,named", [
    ("Und wer hat den Zauberberg geschrieben?", "wer hat den Zauberberg geschrieben?",
     "factual_explanation"),
    ("Et qui a sculpté Le Penseur ?", "qui a sculpté Le Penseur ?", "reviewed_safe_knowledge"),
    ("¿Y cuántos lados tiene un octógono?", "cuántos lados tiene un octógono?",
     "factual_explanation"),
    ("A ile nóg ma pająk?", "ile nóg ma pająk?", "factual_explanation"),
    # Mac, 2026-12-01: French sets a space before "?", and a scope without the mark still covers
    # the whole question.
    ("Et combien de pattes a une araignée ?", "combien de pattes a une araignée",
     "reviewed_safe_knowledge"),
])
def test_a_question_the_proof_calls_settled_is_answered(ask, scope, named):
    text = f"What is 46 x 12? {ask}"
    plan = _plan(text, [("What is 46 x 12?", "calculation"), (ask, named)], [_verdict(scope)])
    assert plan is not None
    assert [node.operation for node in _over(plan, ask)] == ["factual_explanation"], [
        (node.operation, node.request_text, node.unresolved_reason) for node in plan.nodes
    ]


ASK = "Und wer hat den Zauberberg geschrieben?"


@pytest.mark.parametrize("frames", [
    None,                                                          # no proof ran
    [],                                                            # the proof labelled nothing
    [_verdict("den Zauberberg")],                                  # a label over part of it
    [_verdict("wer hat den Zauberberg geschrieben?", "negated")],  # not affirmed
])
def test_without_a_whole_affirmed_verdict_the_clause_stays_refused(frames):
    text = f"What is 46 x 12? {ASK}"
    plan = _plan(text, [("What is 46 x 12?", "calculation"), (ASK, "factual_explanation")], frames)
    assert plan is not None
    assert [node.operation for node in _over(plan, ASK)] == [UNRESOLVED_OPERATION]


def test_a_price_question_labelled_settled_is_still_not_answered_from_memory():
    # The proof contradicts itself: a price AND a settled fact over one clause. Mixed is not settled.
    ask = "Und wie viel kostet Silber gerade?"
    scope = "wie viel kostet Silber gerade?"
    frames = [
        _verdict(scope),
        {"family": "market_quote", "scope": scope, "polarity": "affirmed",
         "roles": [{"role": "asset_subject", "text": "Silber"}]},
    ]
    text = f"What is 46 x 12? {ask}"
    plan = _plan(text, [("What is 46 x 12?", "calculation"), (ask, "factual_explanation")], frames)
    assert plan is not None
    assert "factual_explanation" not in [node.operation for node in _over(plan, ask)]


def test_a_settled_verdict_is_never_work_of_its_own():
    from core.conductor.realization import plan_realizations
    from core.conductor.requirements import capture_requirements

    ask = "wer hat den Zauberberg geschrieben?"
    payload = json.dumps({"frames": [_verdict(ask)]})
    ledger = capture_requirements(ask, propose=lambda _s, _p: payload)
    assert [r.family for r in ledger.requirements] == ["settled_fact"]
    assert ledger.executable == ()
    assert plan_realizations(ledger).realizations == ()


def test_the_proof_is_told_what_a_settled_fact_excludes():
    from core.conductor.semantic_proof import proposal_prompt

    line = next(row for row in proposal_prompt().splitlines() if row.startswith("- settled_fact"))
    assert "NEVER a price" in line and "who holds a post now" in line
