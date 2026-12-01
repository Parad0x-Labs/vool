"""A sentence that tells what a tool is doing, before the one question, is context and buys no plan.

Mac run of 72c2386 (qwen3:8b, Dec 1): "pip install keeps failing with a dependency conflict between two
packages. What should I try first?" was planned as two parts. The first sentence was read as a request
because "install" is an imperative verb, the finite-verb reader stopped there, and the reply carried
"Could not be answered" over the person's own statement. The subject holds a verb-shaped word; the verb
that tells how it is ("keeps", "doesnt", "is") follows it. Read by that shape, not by tool names.
In any language, a whole sentence closed by a full stop beside the message's one question, that no
reader found a demand in, is what the question is about; the whole message still reaches the model.

The first wording is the measured one; the rest are new wordings. The planner model is a stub that
returns the measured split, so a planner call shows up as a recorded prompt.
"""
from __future__ import annotations

import json

import pytest

from core.agent_runtime.answer_coverage import interpret_request
from core.agent_runtime.turn_planner import plan_turn
from core.conductor.planner import plan_conductor_turn, without_sentences_that_ask_nothing

TROUBLE_THEN_QUESTION = (
    ("pip install keeps failing with a dependency conflict between two packages. What should I try first?",
     "What should I try first?",
     "pip install keeps failing with a dependency conflict between two packages."),
    ("npm run build doesnt finish on my laptop anymore. Any idea where to look?",
     "Any idea where to look?", "npm run build doesnt finish on my laptop anymore."),
    ("cargo test is stuck at compiling for ten minutes. how do I see what it waits on?",
     "how do I see what it waits on?", "cargo test is stuck at compiling for ten minutes."),
    ("brew upgrade stalls halfway through every night. What is the usual cause?",
     "What is the usual cause?", "brew upgrade stalls halfway through every night."),
    ("pip install schlägt ständig fehl wegen eines Versionskonflikts. Was soll ich zuerst probieren?",
     "Was soll ich zuerst probieren?", "pip install schlägt ständig fehl wegen eines Versionskonflikts."),
    ("npm install se queda colgado en mi portátil. ¿Qué reviso primero?",
     "¿Qué reviso primero?", "npm install se queda colgado en mi portátil."),
    ("poetry lock hangs forever on my work laptop since this morning. Where should I start looking?",
     "Where should I start looking?", "poetry lock hangs forever on my work laptop since this morning."),
    ("Mein Bruder wohnt in Rom. Wie ist das Wetter dort?",
     "Wie ist das Wetter dort?", "Mein Bruder wohnt in Rom."),
)


def _recording(split: list[str], calls: list[str]):
    def ask_model(_system: str, prompt: str) -> str:
        calls.append(prompt)
        return json.dumps([{"request": c, "operation": "factual_explanation", "depends_on": []} for c in split])

    return ask_model


@pytest.mark.parametrize(("text", "asked", "context"), TROUBLE_THEN_QUESTION)
def test_a_tool_in_trouble_beside_one_question_is_context(text, asked, context):
    calls: list[str] = []

    assert without_sentences_that_ask_nothing(text) == asked
    assert plan_conductor_turn(text, ask_model=_recording([context, asked], calls), plan_id="t") is None
    assert plan_turn(text, ask_model=_recording([context, asked], calls)) == []
    assert calls == []


@pytest.mark.parametrize("text", [
    "Check whether it is ready.",
    "brief me on the Sahel.",
    "summary of what this is please",
    "install the package that is missing",
    "run the tests that are failing",
])
def test_a_demand_is_still_a_request(text):
    kinds = [unit.kind for unit in interpret_request(text).units]
    assert "context" not in kinds, kinds


@pytest.mark.parametrize("text", [
    "How warm is Rome today? And what is 15% of 240?",
    "Wie warm ist es heute in Rom? Und was sind 15% von 240?",
    "Rome weather today. What is 15% of 240?",
])
def test_two_things_asked_still_plan_as_two(text):
    kinds = [unit.kind for unit in interpret_request(text).units]
    assert kinds.count("request") == 2, kinds
