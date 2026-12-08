"""A part that asks about the person's own past is read from their records, in any language.

The clause-kind reader types clauses from English head words. A several-part message in another
language therefore reached the conductor with its memory question untyped: "Qu'est-ce que je
t'avais raconté ..." was refused as a part that could not be answered, and "Was hatte ich dir ...
gesagt?" read as a KNOW question on the English word "was" and was answered by a knowledge node,
which has no memory records.

Now such a part is a RECALL, read by the conductor's `own_records` step through the memory lane's own
recall: when the turn's proof gives it the `own_records` verdict, or when the planner (which reads any
language) names that step for it. Without either, the plan is what it was. The wording below is
written for this file.

Mac gate of the first version (qwen3:8b): the proof alone missed recall parts on 2 of 4 turns, and the
memory lane, given a recall beside other questions, answered the recall and dropped the rest. Both are
pinned at the end of this file.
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


def _op(plan, ask):
    return [node.operation for node in plan.nodes if node.request_text == ask]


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
def test_a_part_the_proof_reads_as_own_records_is_read_from_the_records(own, named, live, known):
    text = f"{own} {live} {known}"
    clauses = [(own, named), (live, "weather_lookup"), (known, "factual_explanation")]
    calls: list[str] = []
    plan = _plan(text, clauses, [_verdict("own_records", own)], calls)
    assert plan is not None
    assert _op(plan, own) == ["own_records"], [(n.operation, n.unresolved_reason) for n in plan.nodes]
    assert _op(plan, live) == ["weather_lookup"]
    # The whole message is put to the proof once, however many passes read it; a part that proof left unread may be
    # put to it once more on its own (test_a_part_the_turns_proof_left_unread_is_read_on_its_own).
    assert sum(own in call for call in calls) == 1
    assert len(calls) <= 1 + len(clauses) - 1


@pytest.mark.parametrize("own,named,live,known", TURNS)
def test_a_part_the_planner_names_own_records_for_is_read_from_the_records(own, named, live, known):
    # The proof missed it (the Mac gate's case); the planner, which reads any language, named the step.
    text = f"{own} {live} {known}"
    plan = _plan(text, [(own, "own_records"), (live, "weather_lookup"), (known, "factual_explanation")], [])
    assert plan is not None
    assert _op(plan, own) == ["own_records"]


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
    assert _op(plan, live) == ["weather_lookup"]
    assert _op(plan, own) != ["own_records"]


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
    assert "own_records" not in [n.operation for n in contradicted.nodes]


def test_an_english_memory_question_the_reader_types_know_is_read_from_the_records_too():
    own = "What did I say about my cousin's wedding plans?"
    live, known = "What's the weather in Leeds right now?", "And who discovered penicillin?"
    plan = _plan(
        f"{own} {live} {known}",
        [(own, "factual_explanation"), (live, "weather_lookup"), (known, "factual_explanation")],
        [_verdict("own_records", own)],
    )
    assert plan is not None and _op(plan, own) == ["own_records"]


def test_a_general_question_the_planner_did_not_name_for_records_is_never_read_from_them():
    own = "Co ci mówiłem o urodzinach mojej córki?"
    known, live = "A kto napisał Quo Vadis?", "Jaka jest teraz pogoda w Poznaniu?"
    plan = _plan(f"{own} {live} {known}",
                 [(own, "own_records"), (live, "weather_lookup"), (known, "factual_explanation")],
                 [_verdict("settled_fact", "kto napisał Quo Vadis?")])
    assert plan is not None
    assert _op(plan, known) == ["factual_explanation"]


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


# ------------------------------------------------------------ the step reads the memory lane's own recall

from core.persistent_memory import (
    JUDGED_RECALL_NOTHING,
    a_recall_beside_other_asks,
    answer_from_own_records,
    maybe_handle_memory_command,
)
from tests.test_memory_asked_in_any_language_v08 import (
    CHAT,
    OWNER,
    _fresh,
    _judged,
    _policy,
    _stem_oracle,
    home,
    isolated_home,
)

__all__ = ["_fresh", "home", "isolated_home"]  # fixtures


def _keep(text):
    _judged(text, "keep")
    handled, reply = maybe_handle_memory_command(text, session_id=CHAT, access_policy=_policy(CHAT),
                                                 source_context=dict(OWNER))
    assert handled, reply


def test_the_own_records_step_answers_from_what_was_saved(home, monkeypatch):
    import core.intent_arbiter as intent_arbiter

    _keep("Zapamiętaj: rower mojej siostry Igi stoi w piwnicy u babci.")
    monkeypatch.setattr(intent_arbiter, "arbitrate_recall_facts", _stem_oracle(["rower"]))
    answer = answer_from_own_records("Gdzie mówiłem, że stoi rower Igi?", session_id=CHAT,
                                     source_context=dict(OWNER))
    assert "piwnicy" in answer and "You told me" in answer


def test_the_own_records_step_says_plainly_when_nothing_is_saved(home, monkeypatch):
    import core.intent_arbiter as intent_arbiter

    _keep("Zapamiętaj: rower mojej siostry Igi stoi w piwnicy u babci.")
    monkeypatch.setattr(intent_arbiter, "arbitrate_recall_facts", lambda *_a, **_k: ())
    answer = answer_from_own_records("Jak ma na imię pies mojego szefa?", session_id=CHAT,
                                     source_context=dict(OWNER))
    assert answer == JUDGED_RECALL_NOTHING


def test_the_own_records_step_reads_nothing_for_an_agents_brief(home, monkeypatch):
    import core.intent_arbiter as intent_arbiter

    _keep("Zapamiętaj: rower mojej siostry Igi stoi w piwnicy u babci.")
    monkeypatch.setattr(intent_arbiter, "arbitrate_recall_facts", _stem_oracle(["rower"]))
    answer = answer_from_own_records("Gdzie stoi rower Igi?", session_id=CHAT,
                                     source_context={**OWNER, "turn_author": "agent"})
    assert "piwnicy" not in answer


# ------------------------------------------------------------ the memory lane hands a mixed recall on

_WORLD = ("Und wie warm ist es heute in Kiel?", "Et quelle est la capitale du Chili ?")


@pytest.fixture()
def own_or_world(monkeypatch):
    import core.intent_arbiter as intent_arbiter

    monkeypatch.setattr(intent_arbiter, "arbitrate_asks_own_records",
                        lambda _m, question, **_k: "no" if question in _WORLD else "yes")


@pytest.mark.parametrize("text", [
    "Wo hatte ich gesagt, dass Igas Fahrrad steht? Und wie warm ist es heute in Kiel?",
    "Comment s'appelle le chat de ma voisine ? Et quelle est la capitale du Chili ?",
])
def test_a_recall_beside_a_question_about_the_world_is_handed_on(home, own_or_world, text):
    _judged(text, "recall")
    assert a_recall_beside_other_asks(text, session_id=CHAT, source_context=dict(OWNER))
    handled, reply = maybe_handle_memory_command(text, session_id=CHAT, access_policy=_policy(CHAT),
                                                 source_context=dict(OWNER))
    assert not handled and reply == ""


@pytest.mark.parametrize("text", [
    "Wo steht Igas Fahrrad? Und welche Farbe hat es?",     # two questions about her own things
    "Wo steht Igas Fahrrad?",                              # one question
])
def test_a_recall_about_own_things_only_stays_the_memory_lanes(home, own_or_world, text):
    assert not a_recall_beside_other_asks(text, session_id=CHAT, source_context=dict(OWNER))


def test_no_answer_keeps_a_recall_with_several_questions_the_memory_lanes(home, monkeypatch):
    import core.intent_arbiter as intent_arbiter

    monkeypatch.setattr(intent_arbiter, "arbitrate_asks_own_records", lambda *_a, **_k: None)
    assert not a_recall_beside_other_asks("Wo steht Igas Fahrrad? Und wie warm ist es heute in Kiel?",
                                          session_id=CHAT, source_context=dict(OWNER))


def test_the_own_records_question_shows_the_message_for_a_follow_up():
    from core.intent_arbiter import _asks_own_records_prompt

    prompt = _asks_own_records_prompt("Wo steht Igas Fahrrad? Und welche Farbe hat es?", "Und welche Farbe hat es?")
    assert "Wo steht Igas Fahrrad?" in prompt and "weather, time, prices" in prompt


def test_a_planned_message_answers_its_recall_part_from_the_records_and_its_other_part(home, monkeypatch):
    import core.intent_arbiter as intent_arbiter
    from core.conductor.node import NodeLifecycle
    from core.conductor.registry import NodeContext
    from core.conductor.scheduler import run_conductor_plan
    from tests.conductor_product import compose_product

    _keep("Zapamiętaj: rower mojej siostry Igi stoi w piwnicy u babci.")
    monkeypatch.setattr(intent_arbiter, "arbitrate_recall_facts", _stem_oracle(["rower"]))
    own, calc = "Gdzie mówiłem, że stoi rower Igi?", "Ile to jest 46 * 12?"
    plan = _plan(f"{own} {calc}", [(own, "own_records"), (calc, "calculation")])
    assert plan is not None
    outcomes = run_conductor_plan(plan, context=NodeContext(session_id=CHAT, source_context=dict(OWNER)))
    states = {o.node.operation: o.state for o in outcomes}
    assert states == {"own_records": NodeLifecycle.SUCCEEDED, "calculation": NodeLifecycle.SUCCEEDED}, states
    composed = str(compose_product(plan, outcomes))
    assert "piwnicy" in composed and "552" in composed, composed


# Mac gate 3 on bcc893c (qwen3:8b): the turn's proof read the recall and left the knowledge question beside it unread,
# so that part, untyped by the English head-word reader, was "Could not be answered" (B2 DE, B9 ES).
MIXED = [
    ("Wie war nochmal die PIN von unserem Gartentor?", "Und wie lang ist die Elbe?"),
    ("¿Qué te conté del perro de mi vecina?", "¿Y cuál es la capital de Chile?"),
    ("Co ci mówiłam o kocie mojej ciotki?", "A ile kości ma dorosły człowiek?"),
]


def _proof_by_text(whole, own, alone_frames, calls):
    def propose(_system, prompt):
        calls.append(prompt)
        if own in prompt:
            return json.dumps({"frames": [_verdict("own_records", own)]})
        return json.dumps({"frames": alone_frames})
    return propose


@pytest.mark.parametrize("own,known", MIXED)
def test_a_part_the_turns_proof_left_unread_is_read_on_its_own(own, known):
    calls: list[str] = []
    reply = json.dumps([{"request": own, "operation": "own_records", "depends_on": []},
                        {"request": known, "operation": "factual_explanation", "depends_on": []}])
    plan = plan_conductor_turn(f"{own} {known}", ask_model=lambda _s, _p: reply, plan_id="own",
                               propose_semantics=_proof_by_text(f"{own} {known}", own,
                                                                [_verdict("settled_fact", known)], calls))
    assert plan is not None
    assert _op(plan, own) == ["own_records"]
    assert _op(plan, known) == ["factual_explanation"], [(n.operation, n.unresolved_reason) for n in plan.nodes]
    # The whole message once, and the part it left unread once more on its own.
    assert sum(own in call for call in calls) == 1 and len(calls) == 2


@pytest.mark.parametrize("own,known", MIXED)
@pytest.mark.parametrize("alone", [[], "negated"])
def test_a_part_its_own_proof_does_not_read_stays_unanswered(own, known, alone):
    calls: list[str] = []
    frames = [_verdict("settled_fact", known, "negated")] if alone == "negated" else alone
    reply = json.dumps([{"request": own, "operation": "own_records", "depends_on": []},
                        {"request": known, "operation": "factual_explanation", "depends_on": []}])
    plan = plan_conductor_turn(f"{own} {known}", ask_model=lambda _s, _p: reply, plan_id="own",
                               propose_semantics=_proof_by_text(f"{own} {known}", own, frames, calls))
    assert plan is None or _op(plan, known) in ([UNRESOLVED_OPERATION], [])


def test_an_english_part_is_never_put_to_the_proof_again():
    calls: list[str] = []
    own, known = "What did I tell you about my neighbour's dog?", "And what is the capital of Chile?"
    reply = json.dumps([{"request": own, "operation": "own_records", "depends_on": []},
                        {"request": known, "operation": "factual_explanation", "depends_on": []}])
    plan_conductor_turn(f"{own} {known}", ask_model=lambda _s, _p: reply, plan_id="own",
                        propose_semantics=_proof_by_text(f"{own} {known}", own, [], calls))
    assert len(calls) <= 1 and not any(known in call and own not in call for call in calls)
