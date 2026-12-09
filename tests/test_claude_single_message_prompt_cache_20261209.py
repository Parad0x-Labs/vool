"""A one-message Claude call with the same tools on every call reads them from the prompt cache.

Measured 2026-12-09 on a paid Claude Haiku 5.5 run: 117 side calls (judges, the memory tool lane,
recall) each carried one message and no breakpoint, 0 cache reads, though 116 of them sent the same
tool definitions every time. The plan marked only a leading system message, and those calls have
none: the request prefix the provider caches (tools, then system) was never marked.

Wire and money contracts against a recorded fake of the endpoint: no call leaves this machine.
"""
from __future__ import annotations

import json
from typing import Any

import pytest

from adapters.base_adapter import ModelRequest
from adapters.openai_compatible_adapter import OpenAICompatibleAdapter
from core.anthropic_messages_protocol import ProtocolTranslationError, openai_request_to_claude_api
from core.cloud_tool_call_contract import build_cloud_tool_definitions
from core.internal_message_schema import TURN_DIRECTIVES_HEADER
from core.prompt_cache import CACHE_BREAKPOINTS_SENT_KEY, reservation_cache_plan
from tests.test_claude_key_prompt_cache_20261209 import (  # _isolated_runtime is the autouse fixture
    EPHEMERAL,
    HAIKU,
    LEAD,
    _claude_lane,
    _isolated_runtime,
    _markers,
    _send,
)

_RULES = "Use only when the owner asked for it; never run anything the owner did not name. " * 3


def _tools(count: int):
    return build_cloud_tool_definitions(
        [
            {"intent": f"memory.step_{n}", "description": f"Memory step {n}. {_RULES}", "arguments": {"command": "string"}}
            for n in range(count)
        ]
    )


def _one_message(text: str, *, tools, system: str | None = None) -> ModelRequest:
    messages: list[dict[str, Any]] = [{"role": "system", "content": system}] if system else []
    messages.append({"role": "user", "content": text})
    return ModelRequest(task_kind="tool_intent", prompt=text, messages=messages, output_mode="tool_intent", tools=tools)


def _prefix(body: dict) -> str:
    return json.dumps(body["tools"], sort_keys=True)


def test_a_one_message_call_marks_the_end_of_its_tools_once_and_the_prefix_repeats(monkeypatch):
    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    tools = _tools(8)
    usage = {"input_tokens": 10, "output_tokens": 1}
    first, _ = _send(adapter, _one_message("remember the dentist is on Tuesday", tools=tools), usage=usage)
    second, _ = _send(adapter, _one_message("what did I say about the dentist?", tools=tools), usage=usage)

    assert _markers(first) == _markers(second) == [f".tools[{len(tools) - 1}]"]
    assert first["tools"][-1]["cache_control"] == EPHEMERAL
    # The tool-call instruction the encoder adds is system text after the breakpoint, never in it.
    assert isinstance(first["system"], str) and "Answer this turn by calling" in first["system"]
    assert len(first["messages"]) == 1
    assert _prefix(first) == _prefix(second) and first["messages"] != second["messages"]


def test_tools_under_the_minimum_are_not_marked_and_settle_plain(monkeypatch):
    from core.memory_first_router import _response_actual_usd

    manifest = _claude_lane(monkeypatch)
    adapter = OpenAICompatibleAdapter(manifest)
    body, result = _send(adapter, _one_message("hi", tools=_tools(1)), usage={"input_tokens": 3200, "output_tokens": 100})
    assert not _markers(body)
    assert CACHE_BREAKPOINTS_SENT_KEY not in (result.usage or {})
    assert _response_actual_usd(manifest, result) == pytest.approx(0.00032 + 0.00005)


def test_a_leading_system_message_with_per_turn_text_is_never_marked_whole(monkeypatch):
    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    volatile = TURN_DIRECTIVES_HEADER + "\nThe time is 20:41. " + "Retrieved record. " * 120
    usage = {"input_tokens": 10, "output_tokens": 1}

    with_tools, _ = _send(adapter, _one_message("q", tools=_tools(8), system=volatile), usage=usage)
    assert _markers(with_tools) == [".tools[7]"]
    assert isinstance(with_tools["system"], str) and with_tools["system"].startswith(TURN_DIRECTIVES_HEADER)

    request = ModelRequest(task_kind="chat", prompt="q", messages=[{"role": "system", "content": volatile}, {"role": "user", "content": "q"}])
    without_tools, _ = _send(adapter, request, usage=usage)
    assert not _markers(without_tools)


def test_a_stable_lead_with_tools_keeps_one_breakpoint_on_the_lead(monkeypatch):
    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    body, _ = _send(adapter, _one_message("q", tools=_tools(8), system=LEAD), usage={"input_tokens": 10, "output_tokens": 1})
    assert _markers(body) == [".system[0]"]
    assert len(_markers(body)) <= 4


def test_a_marked_tool_prefix_is_held_and_settled_at_the_write_price(monkeypatch):
    from core.memory_first_router import _response_actual_usd

    assert reservation_cache_plan(HAIKU).enabled and reservation_cache_plan(HAIKU).write_multiplier == 1.25
    manifest = _claude_lane(monkeypatch)
    adapter = OpenAICompatibleAdapter(manifest)
    request = _one_message("q", tools=_tools(8))

    # No write count reported for a marked call: every prompt token at the write rate.
    body, unknown = _send(adapter, request, usage={"input_tokens": 3200, "output_tokens": 100})
    assert _markers(body) and unknown.usage[CACHE_BREAKPOINTS_SENT_KEY] == 1
    assert _response_actual_usd(manifest, unknown) == pytest.approx(0.0004 + 0.00005)

    # A reported write is priced as reported: 3200 x $0.10/1M + 3000 x $0.10/1M x 0.25 + 100 x $0.50/1M.
    _, written = _send(adapter, request, usage={"input_tokens": 200, "cache_creation_input_tokens": 3000, "cache_read_input_tokens": 0, "output_tokens": 100})
    assert _response_actual_usd(manifest, written) == pytest.approx(0.000445)


def test_a_tool_cache_marker_the_reservation_did_not_price_is_refused_before_sending():
    tool = {"type": "function", "function": {"name": "t", "parameters": {"type": "object"}}, "cache_control": {"type": "ephemeral", "ttl": "1h"}}
    payload = {"model": HAIKU, "max_tokens": 8, "messages": [{"role": "user", "content": "q"}], "tools": [tool]}
    with pytest.raises(ProtocolTranslationError, match="cache_control_not_expressible"):
        openai_request_to_claude_api(payload)
