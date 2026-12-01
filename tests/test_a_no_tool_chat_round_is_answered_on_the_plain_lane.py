"""A chat turn the tool round closes without calling anything is answered on the plain chat lane.

Mac run on 6ad18da (qwen3:8b): two advice questions took the identical route, a tool round that called nothing.
One respond.direct message was an answer; the other was "I'll help you analyze the best running schedule ... Let me
know if you'd like ...", and it shipped as the reply. The round's message is a tool-selection field, and no reader
of its words tells a preamble from an answer in every language. The turn goes back (None) to the plain chat lane,
whose whole call is the answer. Work turns, research, and rounds that ran a tool keep the round's reply.
"""
from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest

from apps.vool_agent import VoolAgent
from core.agent_runtime.research_tool_loop_facade import _plain_chat_turn
from core.memory_first_router import ModelExecutionDecision

PREAMBLE = "I'll help you analyze the schedule. Let me know if you'd like to explore different options."


def _direct(message: str) -> ModelExecutionDecision:
    call = SimpleNamespace(intent="respond.direct", arguments={"message": message}, call_id="c-1", name="respond.direct")
    return ModelExecutionDecision(source="scripted", task_hash="h", used_model=True, confidence=0.8,
                                  structured_output={"intent": "respond.direct", "arguments": {"message": message}},
                                  tool_calls=(call,), validation_state="validated", provider_id="p")


class _Model:
    def __init__(self) -> None:
        self.rounds = 0

    def resolve_tool_intent(self, **_kwargs):
        self.rounds += 1
        return _direct(PREAMBLE)


def _run(task_class: str, ask: str):
    model = _Model()
    agent = VoolAgent.__new__(VoolAgent)
    agent.memory_router = model
    agent._should_keep_ai_first_chat_lane = lambda **_kw: False
    agent._should_run_builder_controller = lambda **_kw: False
    # On the Mac the round ran because a matched skill seated tools; here the gate is opened directly.
    agent._should_attempt_tool_intent = lambda *_a, **_kw: True
    agent._plan_tool_workflow = lambda **_kw: SimpleNamespace(handled=False, stop_after=False, next_payload=None,
                                                             reason="")
    agent.hive_activity_tracker = None
    agent.public_hive_bridge = None
    events: list[dict] = []
    real_emit = agent._emit_runtime_event

    def _spy(context, **payload):
        events.append(payload)
        return real_emit(context, **payload)

    agent._emit_runtime_event = _spy
    result = agent._maybe_execute_model_tool_intent(
        task=SimpleNamespace(task_id="t1"), effective_input=ask, classification={"task_class": task_class},
        interpretation=SimpleNamespace(), context_result=SimpleNamespace(), persona=SimpleNamespace(),
        session_id=f"openclaw:{uuid.uuid4().hex[:20]}", source_context={"surface": "api"}, surface="api",
    )
    return result, model, events


@pytest.mark.parametrize(("task_class", "ask"), [
    ("unknown", "My cousin starts a couch-to-10k plan in March. Three short runs a week or two long ones?"),
    ("general_advisory", "Should a first-time gardener start from seeds or from seedlings?"),
    ("food_nutrition", "Is oatmeal or toast the better breakfast before a long hike?"),
])
def test_a_chat_turn_closed_with_no_tool_goes_to_the_plain_lane(task_class: str, ask: str) -> None:
    result, model, events = _run(task_class, ask)
    assert result is None, result
    assert model.rounds == 1
    assert any(e.get("event_type") == "tool_round_no_tool_chat_answer" for e in events)


@pytest.mark.parametrize("task_class", ["research", "debugging"])
def test_a_work_or_research_turn_keeps_the_round_reply(task_class: str) -> None:
    result, _model, events = _run(task_class, "Why does my build fail on the second run?")
    assert result is not None and PREAMBLE in str(result.get("response") or ""), result
    assert not any(e.get("event_type") == "tool_round_no_tool_chat_answer" for e in events)


@pytest.mark.parametrize("task_class", ["research", "debugging", "file_inspection", "shell_guidance"])
def test_work_and_research_turns_keep_the_round_reply(task_class: str) -> None:
    assert _plain_chat_turn({"task_class": task_class}) is False


@pytest.mark.parametrize("task_class", ["unknown", "chat_conversation", "general_advisory", "business_advisory",
                                        "food_nutrition", "relationship_advisory", "creative_ideation"])
def test_chat_classes_are_plain_chat_turns(task_class: str) -> None:
    assert _plain_chat_turn({"task_class": task_class}) is True
