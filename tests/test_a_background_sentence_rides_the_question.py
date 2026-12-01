"""The rest of a background statement, cut off at "and", is context for the question after it.

Mac run on b005ebd (qwen3:8b): "I'm 50 and want to start running again after ten years off. Should I run every
other day or just twice a week at first?" split "and want to start running again ..." off as a request of its own,
and the reply listed it under "Could not be answered". The fragment before it in the same sentence is a statement,
it asks nothing and opens no request, and a later sentence asks: it is the question's background.
"""
from __future__ import annotations

import pytest

from core.agent_runtime.answer_coverage import KIND_CONTEXT, KIND_REQUEST, interpret_request


def _kinds(text: str) -> list[tuple[str, str]]:
    return [(unit.kind, unit.text) for unit in interpret_request(text).units]


@pytest.mark.parametrize("text", [
    "I'm 50 and want to start running again after ten years off. Should I run every other day or just twice a week "
    "at first?",
    "I'm 50 and want to learn piano. Should I take lessons or use an app?",
    "I'm moving to Oslo and want to learn Norwegian. Should I take lessons or use an app?",
    "We just adopted a puppy and live on the third floor. Is it safe to let her climb the stairs?",
])
def test_the_background_is_context_and_the_question_is_the_one_request(text: str) -> None:
    units = interpret_request(text).units
    requests = [unit for unit in units if unit.kind == KIND_REQUEST]
    assert len(requests) == 1 and requests[0].text.rstrip().endswith("?"), _kinds(text)
    assert all(unit.kind == KIND_CONTEXT for unit in units if unit is not requests[0]), _kinds(text)
    assert all(unit.depends_on == (requests[0].unit_id,) for unit in units if unit is not requests[0]), _kinds(text)


@pytest.mark.parametrize("text", [
    "I'm bored, and rank every option for a weekend trip",
    "I'm in Rome and what's the weather?",
    "I'm in Rome and tell me the weather. Also what is the gold price?",
])
def test_an_ask_coordinated_onto_a_statement_stays_a_request(text: str) -> None:
    kinds = _kinds(text)
    assert any(kind == KIND_REQUEST and ("rank" in part or "weather" in part) for kind, part in kinds), kinds
