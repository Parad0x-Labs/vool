"""A clause the named operation refused, but the turn's proof projected whole, is served once.

Real app, 2026-12-01 (qwen3:8b): "Wie warm ist es heute in Lissabon? Und wie viel sind 18% von
350?" planned the first clause twice: the model named water_temperature, which refused it as
outside its domain, and the weather frame over the same words projected `weather_lookup:lissabon`.
The person read "I couldn't do this part" for a question the weather node was answering. The
wording below is written for this file.
"""
from __future__ import annotations

import json

import pytest

from core.conductor.operations import _weather_expand
from core.conductor.planner import UNRESOLVED_OPERATION, plan_conductor_turn


def _frames(*frames):
    return json.dumps({"frames": [
        {"family": family, "scope": scope, "predicate": predicate, "polarity": "affirmed",
         "roles": [{"role": role, "text": value}]}
        for family, scope, predicate, role, value in frames
    ]})


def _plan(text, clauses, frames):
    reply = json.dumps([{"request": r, "operation": op, "depends_on": []} for r, op in clauses])
    return plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="sup",
                               propose_semantics=lambda _s, _p: frames)


def test_a_warmth_question_named_as_water_is_planned_once_as_weather():
    ask = "Wie warm wird es morgen in Graz?"
    text = f"{ask} Und was ist 46 x 12?"
    plan = _plan(text, [(ask, "water_temperature"), ("was ist 46 x 12?", "calculation")],
                 _frames(("weather_lookup", ask, "warm", "location", "Graz")))
    assert plan is not None
    over_the_ask = [node for node in plan.nodes if node.request_text == ask]
    assert [node.operation for node in over_the_ask] == ["weather_lookup"], [
        (node.operation, node.unresolved_reason) for node in plan.nodes
    ]
    assert not plan.unresolved


def test_a_clause_the_named_weather_adapter_could_not_read_is_served_by_the_frame():
    # The weather adapter reads English place grammar; the frame carries the place itself.
    ask = "Fa caldo oggi a Torino?"
    text = f"{ask} E quanto fa 46 x 12?"
    plan = _plan(text, [(ask, "weather_lookup"), ("quanto fa 46 x 12?", "calculation")],
                 _frames(("weather_lookup", ask, "caldo", "location", "Torino")))
    assert plan is not None
    assert [node.operation for node in plan.nodes if node.request_text == ask] == ["weather_lookup"]


def test_a_projection_over_part_of_a_refused_clause_keeps_the_refusal():
    # Only the gold part was projected; the clause's other ask is still unanswered, so its row stays.
    ask = "price of gold and the tide times at Brest"
    text = f"Tell me the {ask}, and what is 46 x 12?"
    plan = _plan(text, [(ask, "water_temperature"), ("what is 46 x 12?", "calculation")],
                 _frames(("market_quote", "price of gold", "price", "asset_subject", "gold")))
    assert plan is not None
    assert any(node.operation == UNRESOLVED_OPERATION and node.request_text == ask for node in plan.nodes)


# The place a weather clause names, read by shape in any language. Real app, 2026-12-01: "Was ist
# eigentlich ein Fjord? Und wie ist das Wetter gerade in München?" minted no weather node, because
# the place grammar read English only.

@pytest.mark.parametrize("clause,place", [
    ("und wie ist das Wetter gerade in Würzburg?", "würzburg"),
    ("Schneit es morgen in Garmisch-Partenkirchen?", "garmisch-partenkirchen"),
    ("Il pleut à Rennes en ce moment ?", "rennes"),
    ("¿Hace frío hoy en Bilbao?", "bilbao"),
    ("Está a chover agora no Porto?", "porto"),
    ("Czy pada teraz w Gdańsku?", "gdańsku"),
    ("Какая сейчас погода в Казани?", "казани"),
    ("Wie wird das Wetter in Bad Ischl?", "bad ischl"),
])
def test_a_weather_clause_names_its_place_in_any_language(clause, place):
    assert [item["location"] for item in _weather_expand(clause)] == [place]


@pytest.mark.parametrize("clause", [
    "Wie ist das Wetter in Linz am Wochenende?",  # two runs qualify: left unread, never guessed
    "Wie warm ist es heute?",                      # no place named
    "Erklär mir, was ein Gletscher ist.",          # a noun after an article is no place
])
def test_a_clause_without_exactly_one_shaped_place_names_none(clause):
    assert _weather_expand(clause) == []


def test_the_floor_reading_the_whole_request_does_not_read_places_by_shape():
    from core.conductor.operations import _weather_subjects_named

    assert _weather_subjects_named("Was ist eigentlich ein Fjord? Und wie ist das Wetter in Ulm?") == []


def test_the_planner_catalog_puts_the_air_temperature_with_weather():
    # Mac, 2026-12-01: with "temperature" named only beside sea water, qwen3:8b named
    # water_temperature for "wie kalt ist es gerade in Bremen?" and the clause was refused.
    from core.conductor.registry import operation_spec

    assert "air temperature" in operation_spec("weather_lookup").description
    assert "sea" in operation_spec("water_temperature").description
