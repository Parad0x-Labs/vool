"""Plain arithmetic converts length and time from the runtime's own table, never a model constant.

Real app, 2026-12-01: "how many metres are in 4.6 kilometres?" reached the arithmetic step,
the model named `unit_kilometre_to_metre`, and the step was refused as "not a fact this message
established" because the runtime's conversion table only held trade units (mass and volume).
"""
import json

import pytest

from core.conductor.node import ConductorNode
from core.conductor.operations import (
    _AMOUNT_TOKEN_RE,
    _ARITHMETIC_UNITS,
    _quantitative_run,
    quantity_conversion_bindings,
)
from core.conductor.quantity_units import source_quantities
from core.conductor.registry import NodeContext
from core.conductor.shared_context import extract_shared_context


def _run(text, *expressions):
    prompts = []

    def propose(system, prompt):
        prompts.append(prompt)
        return json.dumps({"steps": [
            {"label": f"result_{index}", "expression": expression}
            for index, expression in enumerate(expressions, start=1)
        ]})

    result = _quantitative_run(
        ConductorNode(node_id="convert", operation="quantitative_reasoning",
                      request_text=text, arguments={"clause": text}),
        NodeContext(shared_context=extract_shared_context(text), run_generation=propose),
    )
    return result, prompts


@pytest.mark.parametrize("text,expression,expected,unit", [
    ("Separately, how many metres are in 7.3 kilometres?", "fact_1 * unit_kilometre_to_metre", 7300, "metre"),
    ("How many centimetres make 2.4 metres?", "fact_1 * unit_metre_to_centimetre", 240, "centimetre"),
    ("Convert 12 miles to km.", "fact_1 * unit_mile_to_kilometre", 19.312128, "kilometre"),
    ("What is 6 feet in inches?", "fact_1 * unit_foot_to_inch", 72, "inch"),
    ("How many minutes are in 3.25 hours?", "fact_1 * unit_hour_to_minute", 195, "minute"),
    ("How many hours is 2 weeks?", "fact_1 * unit_week_to_hour", 336, "hour"),
])
def test_a_length_or_time_conversion_is_offered_and_executed(text, expression, expected, unit):
    result, prompts = _run(text, expression)
    assert result["cannot_determine"] == []
    assert result["values"]["result_1"] == pytest.approx(expected)
    assert result["steps"][0]["unit"] == unit
    symbol = expression.split("* ")[1]
    assert symbol in prompts[0]
    assert result["conversion_provenance"][symbol]["authority"] == "runtime_quantity_units"


def test_one_distance_converted_twice_keeps_both_answers():
    result, _ = _run("Turn 8 km into metres, then into miles.",
                     "fact_1 * unit_kilometre_to_metre", "fact_1 * unit_kilometre_to_mile")
    assert result["cannot_determine"] == []
    assert result["values"]["result_1"] == pytest.approx(8000)
    assert result["values"]["result_2"] == pytest.approx(8000 / 1609.344)


def test_a_remembered_constant_still_cannot_stand_in_for_the_table():
    result, _ = _run("How many metres are in 7.3 kilometres?", "fact_1 * 1000")
    assert not result["values"]
    assert "1000" in result["cannot_determine"][0]


def test_length_never_converts_into_time_or_mass():
    bindings = quantity_conversion_bindings("Walk 3 km in 40 minutes carrying 2 kg.")
    assert not any(
        {item["source_unit"], item["target_unit"]} & {"kilometre"}
        and {item["source_unit"], item["target_unit"]} & {"minute", "kg"}
        for item in bindings.values()
    )
    result, _ = _run("Walk 3 km in 40 minutes.", "fact_1 + fact_2")
    assert not result["values"]


def test_ordinary_words_are_not_read_as_units():
    for text in ("I'm 5 m away, the second try", "Put 2 in a row", "Give me 3 h of rest"):
        units = {quantity.unit for quantity in
                 source_quantities(extract_shared_context(text), _ARITHMETIC_UNITS).values()}
        assert units <= {""}, (text, units)
        assert quantity_conversion_bindings(text) == {}


def test_a_rate_keeps_its_denominator():
    units = {label: quantity.unit for label, quantity in source_quantities(
        extract_shared_context("A ferry sails at 30 km per hour for 1.5 hours."), _ARITHMETIC_UNITS
    ).items()}
    assert units == {"fact_1": "kilometre/hour", "fact_2": "hour"}
    result, _ = _run("A ferry sails at 30 km per hour for 1.5 hours.", "fact_1 * fact_2")
    assert result["values"]["result_1"] == pytest.approx(45)
    assert result["steps"][0]["unit"] == "kilometre"


def test_the_purchase_amount_grammar_does_not_learn_length_or_time():
    assert _AMOUNT_TOKEN_RE.search("sell 5 km bitcoin")[2] is None
    assert _AMOUNT_TOKEN_RE.search("sell 2 kg silver")[2] == "kg"


@pytest.mark.parametrize("clause,kind", [
    ("convert 6.5 hours into minutes", "compute"),
    ("Convert 42 km to miles", "compute"),
    ("Convert 250 EUR to JPY", "transform"),
    ("Convert this note to German", "transform"),
    ("Convert 3 kg to litres", "transform"),
    ("convert hours into minutes", "transform"),
])
def test_converting_a_stated_quantity_is_arithmetic_not_a_rewrite(clause, kind):
    # Real app, 2026-12-01: "convert 3.5 hours into minutes" was read as a transform, the
    # arithmetic step refused transforms, and the conversion was reported as not answered.
    from core.turn_ir import classify_clause_kind

    assert classify_clause_kind(clause).value == kind


def test_a_convert_clause_beside_a_live_quote_is_planned_as_arithmetic():
    from core.conductor.planner import plan_conductor_turn

    text = "Give me today's silver price, and separately convert 6.5 hours into minutes."
    reply = json.dumps([
        {"request": "Give me today's silver price", "operation": "market_quote", "depends_on": []},
        {"request": "convert 6.5 hours into minutes", "operation": "quantitative_reasoning", "depends_on": []},
    ])
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="conv")
    operations = sorted(node.operation for node in plan.nodes)
    assert operations == ["market_quote", "quantitative_reasoning"]
    result, _ = _run("convert 6.5 hours into minutes", "fact_1 * unit_hour_to_minute")
    assert result["values"]["result_1"] == pytest.approx(390)


def _frames(family, scope, predicate, role, text):
    return json.dumps({"frames": [{"family": family, "scope": scope, "predicate": predicate,
                                   "polarity": "affirmed", "roles": [{"role": role, "text": text}]}]})


def test_a_proposed_calculation_frame_over_a_conversion_adds_no_node_that_can_only_fail():
    # Real app, 2026-12-01: the arithmetic node answered 135 minutes, and a second, calculation
    # node over the same words failed ("no evaluable arithmetic"), adding "could not be answered".
    from core.conductor.planner import plan_conductor_turn

    text = "What's the copper price today, and separately convert 1.75 hours into minutes."
    reply = json.dumps([
        {"request": "What's the copper price today", "operation": "market_quote", "depends_on": []},
        {"request": "convert 1.75 hours into minutes", "operation": "quantitative_reasoning", "depends_on": []},
    ])
    frames = _frames("calculation", "convert 1.75 hours into minutes", "convert", "expression",
                     "1.75 hours into minutes")
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="dup",
                               propose_semantics=lambda _s, _p: frames)
    operations = [node.operation for node in plan.nodes]
    assert "calculation" not in operations
    assert "quantitative_reasoning" in operations


def test_a_proposed_calculation_frame_over_real_arithmetic_still_runs():
    from core.conductor.planner import plan_conductor_turn

    text = "What's the copper price today, and separately what is 137 x 29?"
    reply = json.dumps([
        {"request": "What's the copper price today", "operation": "market_quote", "depends_on": []},
        {"request": "what is 137 x 29?", "operation": "calculation", "depends_on": []},
    ])
    frames = _frames("calculation", "137 x 29", "x", "expression", "137 x 29")
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="sum",
                               propose_semantics=lambda _s, _p: frames)
    assert [node.operation for node in plan.nodes].count("calculation") == 1
