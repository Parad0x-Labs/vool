"""A bare sum asked in any language is computed, and a conversion target still leaves it alone.

Real app, 2026-12-01: "was ist 137 x 29?" was never computed while "what is 137 x 29?" was --
the shape reader accepted only English words around the sum. The guard against a sum that asks for
something else ("101 + 1 to binary") now keys on there being anything AFTER the sum, in any
language, instead of on the lead-in being English. The wording below is written for this file.
"""
from __future__ import annotations

import pytest

from core.task_router import evaluate_direct_math_request


def _value(reply):
    assert reply is not None
    return float(reply.rsplit("=", 1)[-1].strip().rstrip("."))


@pytest.mark.parametrize("text,expected", [
    ("Was ist 248 x 17?", 4216),
    ("Wie viel ergibt 96 / 8?", 12),
    ("Quanto fa 315 - 129?", 186),
    ("Combien font 64 * 3 ?", 192),
    ("¿Cuánto es 7 * 13?", 91),
    ("Wat is 1001 - 99?", 902),
    ("Ile to jest 144 / 12?", 12),
    ("Сколько будет 38 + 47?", 85),
    ("Hur mycket är (6+4)*5?", 50),
])
def test_a_bare_sum_after_any_lead_in_is_computed(text, expected):
    assert _value(evaluate_direct_math_request(text)) == expected


@pytest.mark.parametrize("text", [
    "convert 101 + 1 to binary",          # a conversion target after the sum
    "101 + 1 en binaire ?",
    "Was ist 2+2 in Binär?",
    "Quanto fa 10/3 arrotondato?",        # a format after the sum
    "en binaire, combien font 5 + 3 ?",   # a clause before the sum
    "Wie viel ist 3,5 + 2?",              # a decimal comma: the number is not knowable
    "Ich habe 3 + 4 Äpfel?",              # a unit after the sum
    "Was ist 137 x 29",                   # nothing marks it as asked
    "call 555-0123",
])
def test_a_sum_that_asks_for_something_else_is_left_to_the_model(text):
    assert evaluate_direct_math_request(text) is None


def test_a_planned_clause_in_german_reaches_the_exact_evaluator():
    from core.conductor.operations import _calculation_expand

    assert _calculation_expand("und was ist 46 x 12?") == [
        {"entity": "calculation", "expression_text": "und was ist 46 x 12?"}
    ]
