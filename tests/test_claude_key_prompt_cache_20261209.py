"""The Claude key reads its stable prefix from Anthropic's prompt cache, and the wallet pays for it.

Measured 2026-12-09 through a metering proxy, 250 tasks on claude-haiku-5-5 with a direct
Anthropic key: 2.90M input tokens, all at full price, 0 cache reads and 0 cache writes. The plan in
``core.prompt_cache`` marked only the OpenRouter route (behind a flag), and the Messages encoder
folded every system message into one string with no ``cache_control``, so nothing could be cached.

These are wire and money contracts against a recorded fake of the endpoint: no call leaves this
machine and no key exists here. Whether Anthropic then reports cache reads is a live-key check.
"""
from __future__ import annotations

import copy
import json
from datetime import datetime as real_datetime
from types import SimpleNamespace
from typing import Any
from unittest import mock

import pytest

from adapters.base_adapter import ModelRequest
from adapters.openai_compatible_adapter import OpenAICompatibleAdapter
from core import runtime_flags
from core.anthropic_messages_protocol import ProtocolTranslationError, openai_request_to_claude_api
from core.cloud_tool_call_contract import build_cloud_tool_definitions
from core.internal_message_schema import TURN_DIRECTIVES_HEADER
from core.model_pricing import estimate_call_usd, settlement_usd
from core.prompt_cache import unmarked_messages

KEY = "sk-ant-DUMMY-NOT-A-REAL-KEY"
FLAG = "prompt_cache_breakpoints"
HAIKU = "claude-haiku-5-5"
EPHEMERAL = {"type": "ephemeral"}
LEAD = "You are VOOL. " + "Stable rules for every turn. " * 60


@pytest.fixture(autouse=True)
def _isolated_runtime(tmp_path, monkeypatch):
    """The suite's own database (tests/conftest.py) is kept: the turn assembly below caches which
    tables it created, so a private database here would leave later tests without them."""
    from core import os_consent_gate, runtime_paths

    monkeypatch.setenv("VOOL_HOME", str(tmp_path))
    runtime_paths.configure_runtime_home(tmp_path)
    os_consent_gate.set_consent_override_for_tests(lambda reason: False)
    yield
    os_consent_gate.set_consent_override_for_tests(None)
    runtime_paths.configure_runtime_home(None)


def _claude_lane(monkeypatch, model_name: str = HAIKU):
    """The real Anthropic BYOK manifest, registered from a dummy key exactly as the UI does."""
    import core.runtime_provider_defaults as rpd
    from storage.model_provider_manifest import list_provider_manifests

    monkeypatch.setenv("ANTHROPIC_API_KEY", KEY)
    with mock.patch("core.credential_store.has_credential", lambda slot: slot == "llm.cloud.anthropic"):
        rpd.register_chat_cloud_model("anthropic", model_name)
    lanes = [m for m in list_provider_manifests(enabled_only=True) if m.provider_name == "anthropic-byok"]
    return next(m for m in lanes if m.model_name == model_name)


def _ok(body: dict) -> mock.Mock:
    response = mock.Mock(status_code=200, headers={"request-id": "req_1"})
    response.raise_for_status.return_value = None
    response.json.return_value = body
    return response


def _claude_reply(usage: dict | None, *, tool_name: str = "") -> dict:
    content = (
        [{"type": "tool_use", "id": "toolu_1", "name": tool_name, "input": {"command": "pwd"}}]
        if tool_name
        else [{"type": "text", "text": "ok"}]
    )
    body: dict[str, Any] = {
        "id": "msg_1",
        "type": "message",
        "model": HAIKU,
        "content": content,
        "stop_reason": "tool_use" if tool_name else "end_turn",
    }
    if usage is not None:
        body["usage"] = usage
    return body


def _history() -> list[dict[str, Any]]:
    return [
        {"role": "system", "content": LEAD},
        {"role": "user", "content": "first question"},
        {"role": "assistant", "content": "first answer"},
        {"role": "system", "content": TURN_DIRECTIVES_HEADER + "\nThe time is 20:41."},
        {"role": "user", "content": "second question"},
    ]


def _tools():
    return build_cloud_tool_definitions(
        [{"intent": "sandbox.run_command", "description": "Run a bounded command.", "arguments": {"command": "string"}}]
    )


def _tool_turn(prompt: str, messages: list[dict[str, Any]]) -> ModelRequest:
    return ModelRequest(task_kind="tool_intent", prompt=prompt, messages=messages, output_mode="tool_intent", tools=_tools())


def _send(adapter: OpenAICompatibleAdapter, request: ModelRequest, *, usage: dict | None = None):
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=_ok(_claude_reply(usage, tool_name=request.tools[0].name if request.tools else ""))
    ) as post:
        result = adapter.invoke(request) if request.tools else adapter.run_text_task(request)
    sent = post.call_args.kwargs["json"]
    return json.loads(sent.wire_body), result


def _markers(node: Any, path: str = "") -> list[str]:
    """Every place in a request body that carries ``cache_control``."""
    found: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "cache_control":
                found.append(path)
            found.extend(_markers(value, f"{path}.{key}"))
    elif isinstance(node, list):
        for index, value in enumerate(node):
            found.extend(_markers(value, f"{path}[{index}]"))
    return found


# --- the wire -------------------------------------------------------------------------------------


@pytest.mark.parametrize("flag", [False, True])
def test_the_claude_key_marks_the_stable_lead_once_whatever_the_flag_says(monkeypatch, flag):
    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    request = _tool_turn("second question", _history())
    with runtime_flags.override(FLAG, flag):
        body, _ = _send(adapter, request, usage={"input_tokens": 10, "output_tokens": 1})

    assert _markers(body) == [".system[0]"]
    lead, tail = body["system"]
    assert lead == {"type": "text", "text": LEAD, "cache_control": EPHEMERAL}
    # The per-turn header and any instruction live after the breakpoint, never inside it.
    assert tail["text"].startswith(TURN_DIRECTIVES_HEADER) and "cache_control" not in tail
    assert "Answer this turn by calling" not in lead["text"]
    # History is not marked; the tools are inside the cached prefix (render order tools, system).
    assert not _markers(body["messages"]) and not _markers(body["tools"])
    assert [m["role"] for m in body["messages"]] == ["user", "assistant", "user"]


def test_the_model_reads_the_same_system_text_as_before_the_marker():
    payload = {"model": HAIKU, "max_tokens": 64, "messages": _history()}
    plain = openai_request_to_claude_api(payload)
    marked_messages = copy.deepcopy(_history())
    marked_messages[0]["content"] = [{"type": "text", "text": LEAD, "cache_control": dict(EPHEMERAL)}]
    marked = openai_request_to_claude_api({**payload, "messages": marked_messages})
    assert isinstance(plain["system"], str)
    assert [block["text"] for block in marked["system"]] == [LEAD, plain["system"][len(LEAD) + 2 :]]
    assert plain["system"] == "\n\n".join(block["text"] for block in marked["system"])
    assert marked["messages"] == plain["messages"]


def test_other_lanes_send_what_they_sent_before(monkeypatch):
    """OpenRouter keeps its flag; a non-Claude OpenAI-compatible lane is never marked."""
    import core.runtime_provider_defaults as rpd
    from storage.model_provider_manifest import list_provider_manifests

    reply = {"choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 1}}
    with mock.patch("core.credential_store.has_credential", lambda slot: slot == "llm.cloud.openai"):
        rpd.activate_provider_byok("openai", env={})
    openai_lane = next(m for m in list_provider_manifests(enabled_only=True) if m.provider_name == "openai-byok")
    openrouter_claude = SimpleNamespace(
        provider_name="openrouter-byok",
        provider_id="openrouter-byok:anthropic/claude-sonnet-4.5",
        model_name="anthropic/claude-sonnet-4.5",
        adapter_type="openai_compatible",
        source_type="http",
        metadata={"cost_class": "paid_cloud", "runtime_family": "openai-compatible"},
        runtime_config={"base_url": "https://openrouter.ai/api/v1", "api_path": "/chat/completions", "timeout_seconds": 5.0},
    )
    for manifest in (openai_lane, openrouter_claude):
        adapter = OpenAICompatibleAdapter(manifest)
        request = ModelRequest(task_kind="chat", prompt="second question", messages=_history())
        with mock.patch.object(adapter, "_dispatch_credential", return_value="sk-x"), mock.patch(
            "adapters.openai_compatible_adapter.requests.post", return_value=_ok(reply)
        ) as post:
            adapter.run_text_task(request)
        sent = json.loads(post.call_args.kwargs["json"].wire_body)
        assert not _markers(sent), manifest.provider_name
        assert sent["messages"][0] == {"role": "system", "content": LEAD}


def test_without_a_system_prompt_or_tools_nothing_is_marked_and_nothing_breaks(monkeypatch):
    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    for messages in (
        [{"role": "user", "content": "hi"}],
        [{"role": "system", "content": ""}, {"role": "user", "content": "hi"}],
        [{"role": "system", "content": "   "}, {"role": "user", "content": "hi"}],
    ):
        body, _ = _send(adapter, ModelRequest(task_kind="chat", prompt="hi", messages=messages), usage={"input_tokens": 3, "output_tokens": 1})
        assert "system" not in body and not _markers(body)


def test_a_system_prompt_already_in_parts_is_marked_on_its_last_text_part(monkeypatch):
    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    messages = [
        {"role": "system", "content": [{"type": "text", "text": LEAD}, {"type": "text", "text": "More stable rules."}]},
        {"role": "user", "content": "hi"},
    ]
    body, _ = _send(adapter, ModelRequest(task_kind="chat", prompt="hi", messages=messages), usage={"input_tokens": 3, "output_tokens": 1})
    assert body["system"] == [{"type": "text", "text": LEAD + "\n" + "More stable rules.", "cache_control": EPHEMERAL}]


def test_a_cache_marker_the_reservation_did_not_price_is_refused_before_sending():
    messages = _history()
    messages[0] = {"role": "system", "content": [{"type": "text", "text": LEAD, "cache_control": {"type": "ephemeral", "ttl": "1h"}}]}
    with pytest.raises(ProtocolTranslationError, match="cache_control_not_expressible"):
        openai_request_to_claude_api({"model": HAIKU, "max_tokens": 64, "messages": messages})


def test_the_evidence_seal_reads_the_marked_request_as_the_model_reads_it():
    marked = copy.deepcopy(_history())
    marked[0]["content"] = [{"type": "text", "text": LEAD, "cache_control": dict(EPHEMERAL)}]
    assert unmarked_messages(marked) == _history()


# --- the stable prefix across turns ---------------------------------------------------------------


def _assembled_turn(monkeypatch, prompt: str, *, minute: int) -> list[dict[str, Any]]:
    """The messages VOOL assembles for one chat turn, with the clock pinned to ``minute``."""
    import core.prompt_normalizer as prompt_normalizer
    from tests.test_prompt_assembly_profiles import _build_request

    class _Clock(real_datetime):
        @classmethod
        def now(cls, tz=None):
            return real_datetime(2026, 12, 9, 14, minute, tzinfo=tz)

    monkeypatch.setattr(prompt_normalizer, "datetime", _Clock)
    request, _ = _build_request(
        prompt,
        task_class="general_chat",
        task_kind="summarization",
        output_mode="plain_text",
        source_context={"surface": "openclaw", "platform": "openclaw", "requested_model": HAIKU},
    )
    return request.as_openai_messages()


def test_the_cached_prefix_is_byte_identical_across_two_user_turns(monkeypatch):
    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    bodies = []
    for prompt, minute in (("What should I plant on a sunny balcony?", 3), ("And how often should I water it?", 41)):
        messages = _assembled_turn(monkeypatch, prompt, minute=minute)
        request = _tool_turn(prompt, messages)
        body, _ = _send(adapter, request, usage={"input_tokens": 10, "output_tokens": 1})
        bodies.append(body)
    first, second = bodies

    def _prefix(body: dict) -> bytes:
        cached = {"tools": body["tools"], "system": body["system"][:1]}
        return json.dumps(cached, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    assert _markers(first) == _markers(second) == [".system[0]"]
    assert _prefix(first) == _prefix(second)
    # The turns did differ, after the breakpoint: the clock and the question.
    assert first["system"][1:] != second["system"][1:]
    assert first["messages"] != second["messages"]
    assert "14:03" in first["system"][1]["text"] and "14:41" in second["system"][1]["text"]


# --- the wallet -----------------------------------------------------------------------------------


def test_the_reservation_holds_the_write_price_for_the_claude_key_with_the_flag_off():
    from core import paid_call_reservation

    limits = SimpleNamespace(per_call_usd=1e-9)
    for flag in (False, True):
        with runtime_flags.override(FLAG, flag):
            held = paid_call_reservation._reservation_ceiling_usd(
                provider_id="anthropic-byok:" + HAIKU, model_id=HAIKU,
                prompt_tokens=1_000_000, completion_tokens=0, limits=limits,
            )
        # $0.10 per 1M at the 1.25x five-minute write rate (Haiku 5.5 tiers up past 100K prompt
        # tokens: $0.50 per 1M there).
        assert held == pytest.approx(1_000_000 * 0.50e-6 * 1.25), flag


def test_an_unpriced_claude_model_is_held_at_the_ceiling_write_price():
    plain = estimate_call_usd(
        provider_id="anthropic-byok:claude-unpriced-9-9", model_id="claude-unpriced-9-9",
        prompt_tokens=10_000, completion_tokens=0, include_cache_write=False,
    )
    held = estimate_call_usd(
        provider_id="anthropic-byok:claude-unpriced-9-9", model_id="claude-unpriced-9-9",
        prompt_tokens=10_000, completion_tokens=0,
    )
    assert not held.known and held.usd == pytest.approx(plain.usd * 1.25)


def test_settlement_prices_what_claude_reported_writing_and_reading(monkeypatch):
    from core.memory_first_router import _response_actual_usd

    manifest = _claude_lane(monkeypatch)
    adapter = OpenAICompatibleAdapter(manifest)
    request = ModelRequest(task_kind="chat", prompt="second question", messages=_history())

    # Turn 1 writes the 3000-token prefix: 200 fresh + 3000 written = 3200 prompt tokens.
    # 3200 x $0.10/1M + 3000 x $0.10/1M x 0.25 write premium + 100 x $0.50/1M = $0.000445
    _, written = _send(adapter, request, usage={"input_tokens": 200, "cache_creation_input_tokens": 3000, "cache_read_input_tokens": 0, "output_tokens": 100})
    assert written.usage["prompt_tokens"] == 3200
    assert _response_actual_usd(manifest, written) == pytest.approx(0.000445)

    # Turn 2 reads it: no write premium. A read is charged at no less than the full input rate
    # (tests/test_anthropic_messages_lane.py pins that), so this is an upper bound of the bill.
    # 3200 x $0.10/1M + 100 x $0.50/1M = $0.00037
    _, read = _send(adapter, request, usage={"input_tokens": 200, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 3000, "output_tokens": 100})
    assert _response_actual_usd(manifest, read) == pytest.approx(0.00037)


def test_a_response_without_cache_counts_settles_at_the_worst_case_write(monkeypatch):
    from core.memory_first_router import _response_actual_usd

    manifest = _claude_lane(monkeypatch)
    adapter = OpenAICompatibleAdapter(manifest)
    request = ModelRequest(task_kind="chat", prompt="second question", messages=_history())
    _, result = _send(adapter, request, usage={"input_tokens": 3200, "output_tokens": 100})
    # Every prompt token at the write rate: 3200 x $0.10/1M x 1.25 + 100 x $0.50/1M
    assert _response_actual_usd(manifest, result) == pytest.approx(0.0004 + 0.00005)

    no_usage = settlement_usd(provider_id=manifest.provider_id, model_id=HAIKU, usage={})
    assert no_usage.basis == "no_usage" and not no_usage.known  # the hold stays; nothing is guessed


def test_the_flag_moving_between_reserve_and_settle_changes_nothing(monkeypatch):
    from core.memory_first_router import _response_actual_usd

    manifest = _claude_lane(monkeypatch)
    adapter = OpenAICompatibleAdapter(manifest)
    request = ModelRequest(task_kind="chat", prompt="second question", messages=_history())
    usage = {"input_tokens": 200, "cache_creation_input_tokens": 3000, "cache_read_input_tokens": 0, "output_tokens": 100}
    charges = []
    for at_send, at_settle in ((True, False), (False, True)):
        with runtime_flags.override(FLAG, at_send):
            body, result = _send(adapter, request, usage=usage)
        assert _markers(body) == [".system[0]"]
        with runtime_flags.override(FLAG, at_settle):
            charges.append(_response_actual_usd(manifest, result))
    assert charges == [pytest.approx(0.000445)] * 2


def test_a_streamed_marked_call_carries_the_same_billing_fact(monkeypatch):
    manifest = _claude_lane(monkeypatch)
    adapter = OpenAICompatibleAdapter(manifest)
    events = [
        'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-haiku-5-5","usage":{"input_tokens":3200}}}',
        "",
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}',
        "",
        'data: {"type":"content_block_stop","index":0}',
        "",
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":100}}',
        "",
        'data: {"type":"message_stop"}',
        "",
    ]
    response = mock.Mock(status_code=200, headers={})
    response.raise_for_status.return_value = None
    response.iter_lines.return_value = list(events)
    request = ModelRequest(task_kind="chat", prompt="second question", messages=_history())
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=response
    ) as post:
        chunks = list(adapter.stream_text_task(request))
    assert _markers(json.loads(post.call_args.kwargs["json"].wire_body)) == [".system[0]"]
    usage = chunks[-1].usage
    # No write count came back from a marked call: every prompt token at the write rate.
    assert settlement_usd(provider_id=manifest.provider_id, model_id=HAIKU, usage=usage).usd == pytest.approx(0.0004 + 0.00005)


def test_an_unmarked_claude_call_without_cache_counts_settles_plain(monkeypatch):
    """No breakpoint went out (no system prompt), so there was nothing to write."""
    from core.memory_first_router import _response_actual_usd

    manifest = _claude_lane(monkeypatch)
    adapter = OpenAICompatibleAdapter(manifest)
    request = ModelRequest(task_kind="chat", prompt="hi", messages=[{"role": "user", "content": "hi"}])
    _, result = _send(adapter, request, usage={"input_tokens": 3200, "output_tokens": 100})
    assert _response_actual_usd(manifest, result) == pytest.approx(0.00032 + 0.00005)


def test_pure_static_multi_step_claude_api_opt_in_marks_system_and_last_prior_user(monkeypatch):
    from core.prompt_cache import (
        CACHE_BREAKPOINTS_SENT_KEY,
        CachePlan,
        apply_prefix_breakpoint,
        count_cache_breakpoints,
    )

    adapter = OpenAICompatibleAdapter(_claude_lane(monkeypatch))
    static_steps = [
        {"role": "system", "content": LEAD},
        {"role": "user", "content": "step 1 query"},
        {"role": "assistant", "content": '{"tool": "find", "query": "budget"}'},
        {"role": "user", "content": "[tool result]\nbudget.csv"},
        {"role": "assistant", "content": '{"tool": "read_file", "path": "budget.csv"}'},
        {"role": "user", "content": "[tool result]\nrow1,10.00\nrow2,20.00"},
    ]
    request = ModelRequest(task_kind="chat", prompt="step", messages=static_steps)
    # Default remains single-breakpoint on system lead
    body_default, result_default = _send(adapter, request, usage={"input_tokens": 200, "output_tokens": 20})
    assert _markers(body_default) == [".system[0]"]
    assert result_default.usage.get(CACHE_BREAKPOINTS_SENT_KEY) == 1

    # Opt-in enables second breakpoint on last prior user message
    monkeypatch.setenv("VOOL_PROMPT_CACHE_STATIC_HISTORY", "1")
    body, result = _send(adapter, request, usage={"input_tokens": 200, "output_tokens": 20})
    assert ".system[0]" in _markers(body)
    assert _markers(body["messages"]) == ["[2].content[0]"]
    assert body["messages"][2]["content"][0]["cache_control"] == EPHEMERAL
    assert count_cache_breakpoints(static_steps) == 0  # input never mutated
    assert result.usage.get(CACHE_BREAKPOINTS_SENT_KEY) == 2

    marked_msgs, _, count = apply_prefix_breakpoint(
        static_steps, None, CachePlan(True, "claude_messages_api", 1.25, marks_request_prefix=True)
    )
    assert count == 2
    assert unmarked_messages(marked_msgs) == static_steps
