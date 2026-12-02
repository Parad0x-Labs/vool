"""A capability family the model made up goes back to the model, not to the person as a failed action.

Real app, 7cc8c17 with qwen3:8b: a plain running-plan question was classed general_advisory, the model called
capability.expand_family with a family named "fitness_advisory", the refusal ended the turn, and the whole reply
was "I wasn't able to turn that into a completed action". Seating a family is navigation: read-only, nothing ran.
The refusal is handed back so the model answers in plain words or calls a tool it already has, inside the same
per-turn correction budget as every other handed-back refusal."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import pytest

from core.agent_runtime.research_tool_loop_facade import ResearchToolLoopFacadeMixin
from core.runtime_execution_tools import _capability_expand_family


@dataclass
class _Execution:
    status: str
    mode: str = "tool_failed"
    response_text: str = ""
    details: dict[str, Any] = field(default_factory=dict)


class _Facade(ResearchToolLoopFacadeMixin):
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def _emit_runtime_event(self, source_context, **kwargs):  # type: ignore[override]
        self.events.append(kwargs)


def _retry(facade: _Facade, execution: Any, steps: list[dict[str, Any]], intent: str = "capability.expand_family") -> bool:
    return facade._retry_as_observation(
        execution=execution,
        tool_payload={"intent": intent},
        executed_steps=steps,
        loop_source_context={},
        seen_tool_payloads=set(),
    )


def test_the_real_refusal_of_a_made_up_family_is_handed_back() -> None:
    result = _capability_expand_family({"family": "fitness_advisory"}, source_context=None)
    assert result.ok is False and result.status == "unknown_family"
    facade, steps = _Facade(), []
    execution = _Execution(status=result.status, response_text=result.response_text)
    assert _retry(facade, execution, steps) is True
    observation = steps[0]["observation"]
    assert "fitness_advisory" in observation
    assert "plain words" in observation
    assert steps[0]["correction"] is True and steps[0]["ok"] is False
    assert facade.events[0]["event_type"] == "capability_family_refused"


@pytest.mark.parametrize("status", ["unknown_family", "family_unavailable", "expansion_limit_reached"])
def test_every_family_refusal_where_nothing_was_added_is_handed_back(status: str) -> None:
    assert _retry(_Facade(), _Execution(status=status), []) is True


def test_the_same_status_from_another_tool_keeps_its_meaning() -> None:
    assert _retry(_Facade(), _Execution(status="unknown_family"), [], intent="vool-jira.search_issues") is False


def test_a_family_refusal_that_is_not_navigation_is_not_handed_back() -> None:
    assert _retry(_Facade(), _Execution(status="no_turn_to_expand"), []) is False


def test_made_up_families_spend_the_turn_correction_budget() -> None:
    facade, steps = _Facade(), []
    assert _retry(facade, _Execution(status="unknown_family"), steps) is True
    assert _retry(facade, _Execution(status="unknown_family"), steps) is True
    assert _retry(facade, _Execution(status="unknown_family"), steps) is False
