"""A fronted condition ("if not, name one spice") is context of the request after it, never a demand of its own.

Mac run, 2026-11-30, qwen3:8b: "does it need any dairy? If it does, give a swap; if not, name one spice that would
lift it." minted "if not" as a request no lane could serve, so the turn reported it unanswered beside the answer.
"""
from __future__ import annotations

import pytest

from core.agent_runtime.answer_coverage import interpret_request


@pytest.mark.parametrize("text, condition, asked", [
    ("Back to the quick dish you chose: does it need any dairy? If it does, give a swap; if not, name one spice "
     "that would lift it.", "if not", "name one spice that would lift it."),
    ("Is the museum open on Monday? If yes, when does it close; otherwise, suggest another one nearby.",
     "otherwise", "suggest another one nearby."),
])
def test_a_fronted_condition_is_context_of_the_request_after_it(text, condition, asked) -> None:
    units = {unit.text: unit for unit in interpret_request(text).units}
    assert units[condition].kind == "context"
    assert units[asked].kind == "request"
    assert units[condition].depends_on == (units[asked].unit_id,)


def test_a_headless_phrase_that_opens_the_turn_stays_a_request() -> None:
    units = {unit.text: unit.kind for unit in interpret_request("Rome weather, tell me the gold price").units}
    assert units == {"Rome weather": "request", "tell me the gold price": "request"}
