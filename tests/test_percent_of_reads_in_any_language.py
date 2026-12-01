"""A percentage of a number is computed in any language, by its shape.

Real app, 2026-12-01 (qwen3:8b): "Wie warm ist es heute in Lissabon? Und wie viel sind 18% von 350?"
answered the second part "nothing in it was something this step could work on". The evaluator
read only the English "of", and the planner named quantitative_reasoning, which found no stated
facts and no other operation was offered the clause. The wording below is written for this file.
"""
from __future__ import annotations

import json

import pytest

from core.conductor.planner import plan_conductor_turn
from core.task_router import evaluate_direct_math_request


@pytest.mark.parametrize("text,expected", [
    ("Was ergeben 15% von 240?", "36"),
    ("Combien font 35 % de 80 ?", "28"),
    ("Quanto fa il 12% di 450?", "54"),
    ("Cuánto es el 7% de 900?", "63"),
    ("Hoeveel is 40% van 75?", "30"),
    ("Ile to jest 25% z 64?", "16"),
    ("Сколько будет 30% из 120?", "36"),
    ("Hur mycket är 20% av 55?", "11"),
    ("What's 8 percent of 625?", "50"),
    ("15％ von 60", "9"),
])
def test_a_percent_sign_then_one_linking_word_reads_as_of(text, expected):
    answer = evaluate_direct_math_request(text)
    assert answer is not None, text
    assert answer.rstrip(".").endswith(f"= {expected}"), answer


@pytest.mark.parametrize("text", [
    "Was ergeben 15% mehr als 240?",   # two words between: not "of", left to the model
    "Combien font 35 % de 80 plus 4 ?",  # more arithmetic beside it
    "Die Quote stieg um 15% im Jahr 2024",  # a year after two words is no operand
])
def test_other_shapes_beside_a_percent_are_not_read_as_of(text):
    assert evaluate_direct_math_request(text) is None


@pytest.mark.parametrize("text,ask,named", [
    ("Wie ist das Wetter in Graz? Und was sind 15% von 240?", "was sind 15% von 240?", "quantitative_reasoning"),
    ("Quel temps fait-il à Nantes ? Et combien font 35 % de 80 ?", "combien font 35 % de 80 ?", "quantitative_reasoning"),
    ("What's the weather in Leeds? And what is 8% of 625?", "what is 8% of 625?", "quantitative_reasoning"),
    ("Wie ist das Wetter in Graz? Und was sind 15% von 240?", "was sind 15% von 240?", "calculation"),
])
def test_a_percent_clause_named_for_reasoning_is_computed_exactly(text, ask, named):
    first = text.split("?")[0] + "?"
    reply = json.dumps([
        {"request": first, "operation": "weather_lookup", "depends_on": []},
        {"request": ask, "operation": named, "depends_on": []},
    ])
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="pct")
    assert plan is not None
    node = next(node for node in plan.nodes if ask in node.request_text or node.request_text in ask)
    assert node.operation == "calculation", [(n.operation, n.unresolved_reason) for n in plan.nodes]


def test_a_knowledge_question_named_for_reasoning_still_reaches_knowledge():
    text = "What's the weather in Leeds? And who painted the Night Watch?"
    reply = json.dumps([
        {"request": "What's the weather in Leeds?", "operation": "weather_lookup", "depends_on": []},
        {"request": "who painted the Night Watch?", "operation": "quantitative_reasoning", "depends_on": []},
    ])
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="know")
    assert "calculation" not in [node.operation for node in plan.nodes]
