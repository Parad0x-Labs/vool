"""An Anthropic key works with current Claude models: the lane speaks the Messages API.

Measured on main 3afe337 (2026-12-08, real key, claude-haiku-5-5): every chat call went to
``/v1/chat/completions`` (the OpenAI-compatibility endpoint) and came back HTTP 400
"`temperature` is deprecated for this model" (40 of 40), the person read "it did not return a
usable reply", and the unpriced model was then refused as "would exceed your spend cap".

These are request-shape and parsing contracts against a recorded fake of the endpoint: no call
leaves this machine and no key exists here. Live acceptance is a capped run with a real key.
"""
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest import mock

import pytest

from adapters.base_adapter import ModelRequest
from adapters.openai_compatible_adapter import OpenAICompatibleAdapter
from core.anthropic_messages_protocol import claude_output_schema, openai_request_to_claude_api
from core.cloud_tool_call_contract import build_cloud_tool_definitions
from core.model_output_contracts import json_schema_for_mode

KEY = "sk-ant-DUMMY-NOT-A-REAL-KEY"


@pytest.fixture(autouse=True)
def _isolated_runtime(tmp_path, monkeypatch):
    from core import os_consent_gate, runtime_paths
    from storage.db import configure_default_db_path

    monkeypatch.setenv("VOOL_HOME", str(tmp_path))
    runtime_paths.configure_runtime_home(tmp_path)
    configure_default_db_path(tmp_path / "data" / "test.db")
    os_consent_gate.set_consent_override_for_tests(lambda reason: False)
    yield
    os_consent_gate.set_consent_override_for_tests(None)
    configure_default_db_path(None)
    runtime_paths.configure_runtime_home(None)


def _registered_lane(monkeypatch, model_name: str = ""):
    """The real Anthropic BYOK manifest, registered from a dummy key exactly as the UI does."""
    import core.runtime_provider_defaults as rpd
    from storage.model_provider_manifest import list_provider_manifests

    monkeypatch.setenv("ANTHROPIC_API_KEY", KEY)
    with mock.patch("core.credential_store.has_credential", lambda slot: slot == "llm.cloud.anthropic"):
        if model_name:
            rpd.register_chat_cloud_model("anthropic", model_name)
        else:
            rpd.activate_provider_byok("anthropic", env={"ANTHROPIC_API_KEY": KEY})
    lanes = [m for m in list_provider_manifests(enabled_only=True) if m.provider_name == "anthropic-byok"]
    return next(m for m in lanes if not model_name or m.model_name == model_name)


def _adapter(monkeypatch, model_name: str = "claude-haiku-5-5") -> OpenAICompatibleAdapter:
    return OpenAICompatibleAdapter(_registered_lane(monkeypatch, model_name))


def _ok(body: dict) -> mock.Mock:
    response = mock.Mock()
    response.status_code = 200
    response.headers = {"request-id": "req_1"}
    response.raise_for_status.return_value = None
    response.json.return_value = body
    return response


def _message(content: list, stop: str = "end_turn", usage: dict | None = None) -> dict:
    return {
        "id": "msg_1",
        "type": "message",
        "model": "claude-haiku-5-5",
        "content": content,
        "stop_reason": stop,
        "usage": usage or {"input_tokens": 12, "output_tokens": 5},
    }


def _sent(post: mock.Mock) -> tuple[str, dict, dict]:
    """URL, the BYTES bound for the wire (what the disclosure boundary sealed), and headers."""
    call = post.call_args
    sent = call.kwargs["json"]
    assert hasattr(sent, "wire_body"), "a cloud chat request always passes the disclosure boundary"
    return call.args[0], json.loads(sent.wire_body), call.kwargs["headers"]


def _chat(prompt: str = "hi", **kw) -> ModelRequest:
    return ModelRequest(task_kind="chat", prompt=prompt, messages=[{"role": "user", "content": prompt}], **kw)


def test_the_registered_lane_records_the_messages_dialect_and_a_current_default(monkeypatch):
    lane = _registered_lane(monkeypatch)
    assert lane.model_name == "claude-sonnet-5-5"
    assert lane.runtime_config["protocol"] == "anthropic_messages"
    assert lane.runtime_config["api_path"] == "/messages"
    assert "temperature" not in lane.runtime_config


def test_a_lane_saved_before_the_dialect_was_recorded_is_registered_again(monkeypatch):
    from storage.model_provider_manifest import upsert_provider_manifest

    lane = _registered_lane(monkeypatch, "claude-haiku-5-5")
    stale = dict(lane.runtime_config)
    stale.pop("protocol")
    stale.update({"api_path": "/chat/completions", "temperature": 0.3})
    upsert_provider_manifest(lane.model_copy(update={"runtime_config": stale}))
    again = _registered_lane(monkeypatch, "claude-haiku-5-5")
    assert again.runtime_config["protocol"] == "anthropic_messages"
    assert again.runtime_config["api_path"] == "/messages"


def test_chat_goes_to_messages_with_the_key_in_x_api_key_and_no_sampling_knobs(monkeypatch):
    adapter = _adapter(monkeypatch)
    reply = _message([{"type": "thinking", "thinking": ""}, {"type": "text", "text": "Hello."}])
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=_ok(reply)
    ) as post:
        result = adapter.run_text_task(_chat(temperature=0.7))
    url, body, headers = _sent(post)
    assert url == "https://api.anthropic.com/v1/messages"
    assert headers["x-api-key"] == KEY and "Authorization" not in headers
    assert headers["anthropic-version"] == "2023-06-01"
    assert not {"temperature", "top_p", "top_k", "response_format", "reasoning", "thinking"} & set(body)
    assert body["model"] == "claude-haiku-5-5" and body["max_tokens"] > 0
    assert body["messages"][-1] == {"role": "user", "content": [{"type": "text", "text": "hi"}]}
    assert result.output_text == "Hello."
    assert result.provider_attested_model == "claude-haiku-5-5"


def test_usage_with_cache_tokens_reaches_cost_accounting(monkeypatch):
    from core.model_pricing import settlement_usd

    adapter = _adapter(monkeypatch)
    usage = {"input_tokens": 1000, "output_tokens": 200, "cache_read_input_tokens": 3000, "cache_creation_input_tokens": 0}
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post",
        return_value=_ok(_message([{"type": "text", "text": "ok"}], usage=usage)),
    ):
        result = adapter.run_text_task(_chat())
    assert result.usage["prompt_tokens"] == 4000 and result.usage["completion_tokens"] == 200
    assert result.usage["cache_read_input_tokens"] == 3000
    cost = settlement_usd(provider_id=adapter.manifest.provider_id, model_id="claude-haiku-5-5", usage=result.usage)
    # $0.10 / $0.50 per 1M; the cache read is charged at the full input rate (never below the bill).
    assert cost.known and cost.prompt_tokens == 4000
    assert cost.usd == pytest.approx(4000 * 0.10e-6 + 200 * 0.50e-6)


def test_structured_turn_uses_output_config_format_and_never_json_object(monkeypatch):
    adapter = _adapter(monkeypatch)
    schema = json_schema_for_mode("summary_block")
    request = ModelRequest(
        task_kind="summarize",
        prompt="sum up",
        messages=[{"role": "user", "content": "sum up"}],
        output_mode="summary_block",
        contract={"json_schema": schema},
    )
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post",
        return_value=_ok(_message([{"type": "text", "text": '{"summary": "ok"}'}])),
    ) as post:
        result = adapter.run_structured_task(request)
    _, body, _ = _sent(post)
    assert body["output_config"]["format"]["type"] == "json_schema"
    assert body["output_config"]["format"]["schema"]["additionalProperties"] is False
    assert "response_format" not in body and "temperature" not in body
    assert json.loads(result.output_text) == {"summary": "ok"}


def test_an_open_json_object_turn_is_asked_for_json_in_the_instructions():
    body = openai_request_to_claude_api(
        {
            "model": "claude-sonnet-5-5",
            "messages": [{"role": "system", "content": "Be brief."}, {"role": "user", "content": "x"}],
            "max_tokens": 300,
            "temperature": 0.2,
            "top_p": 0.9,
            "response_format": {"type": "json_object"},
        }
    )
    assert "output_config" not in body and "temperature" not in body and "top_p" not in body
    assert body["system"].startswith("Be brief.")
    assert "exactly one JSON object" in body["system"]


def test_schema_translation_tightens_declared_objects_and_refuses_open_maps():
    tightened = claude_output_schema(json_schema_for_mode("action_plan"))
    assert tightened["additionalProperties"] is False
    assert claude_output_schema({"type": "object", "additionalProperties": True}) is None
    stripped = claude_output_schema(
        {"type": "object", "properties": {"n": {"type": "string", "minLength": 1, "format": "slug"}}}
    )
    assert stripped["properties"]["n"] == {"type": "string"}


def test_a_required_tool_call_is_sent_as_auto_with_an_instruction_and_read_back(monkeypatch):
    adapter = _adapter(monkeypatch)
    tools = build_cloud_tool_definitions(
        [{"intent": "sandbox.run_command", "description": "Run a bounded command.", "arguments": {"command": "string"}}]
    )
    request = ModelRequest(
        task_kind="tool_intent",
        prompt="pwd",
        messages=[{"role": "user", "content": "show the current directory"}],
        output_mode="tool_intent",
        tools=tools,
    )
    reply = _message(
        [{"type": "tool_use", "id": "toolu_1", "name": tools[0].name, "input": {"command": "pwd"}}], stop="tool_use"
    )
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=_ok(reply)
    ) as post:
        result = adapter.invoke(request)
    _, body, _ = _sent(post)
    # Forced choice (any/tool) is refused by current models, so auto plus an instruction.
    assert body["tool_choice"] == {"type": "auto"}
    assert "calling one of the provided tools" in body["system"]
    assert body["tools"][0]["input_schema"]["type"] == "object"
    assert "temperature" not in body and "response_format" not in body
    assert [call.arguments for call in result.tool_calls] == [{"command": "pwd"}]


def test_reasoning_disabled_goes_out_as_low_effort_and_never_as_a_disable_flag(monkeypatch):
    adapter = _adapter(monkeypatch)
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post",
        return_value=_ok(_message([{"type": "text", "text": "Hi."}])),
    ) as post:
        adapter.run_text_task(_chat(reasoning_mode="disabled", max_output_tokens=200))
    assert post.call_count == 1
    _, body, _ = _sent(post)
    assert body["output_config"]["effort"] == "low"
    assert "thinking" not in body and "reasoning" not in body


@pytest.mark.parametrize(
    ("status", "error", "expected"),
    [
        (400, {"type": "invalid_request_error", "message": "`temperature` is deprecated for this model."},
         "`temperature` is deprecated for this model."),
        (401, {"type": "authentication_error", "message": "invalid x-api-key"}, "refused the API key"),
        (404, {"type": "not_found_error", "message": "model: claude-nope"}, "cannot use it (404): model: claude-nope"),
        (400, {"type": "invalid_request_error", "message": "Your credit balance is too low"}, "no credit left"),
        (429, {"type": "rate_limit_error", "message": "Number of requests exceeded"}, "Number of requests exceeded"),
        (529, {"type": "overloaded_error", "message": "Overloaded"}, "having trouble right now (529, overloaded_error): Overloaded"),
    ],
)
def test_a_refusal_carries_the_providers_own_message(monkeypatch, status, error, expected):
    adapter = _adapter(monkeypatch)
    response = mock.Mock()
    response.status_code = status
    response.headers = {}
    response.json.return_value = {"type": "error", "error": error}
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=response
    ) as post:
        with pytest.raises(Exception) as caught:
            adapter.run_text_task(_chat())
    assert post.call_count == 1, "a refusal is not re-sent on this lane"
    assert str(caught.value).startswith(f"{status} ")
    assert expected in str(caught.value)
    assert getattr(caught.value, "response", None) is response
    assert KEY not in str(caught.value)


def test_the_owner_reads_what_claude_said_and_that_no_other_model_answered():
    from core.agent_runtime.memory_runtime import chat_surface_honest_degraded_response

    said = "400 Claude rejected the request (400, invalid_request_error): `temperature` is deprecated for this model."
    execution = SimpleNamespace(
        source="selected_model_blocked",
        model_name="",
        provider_id=None,
        details={
            "requested_model": "anthropic-byok:claude-haiku-5-5",
            "attempted": ["anthropic-byok:claude-haiku-5-5"],
            "attempted_error_reasons": [said],
            "block_reason": said,
            "model_was_attempted": True,
        },
    )
    text = chat_surface_honest_degraded_response(SimpleNamespace(), execution)
    assert "claude-haiku-5-5 could not answer" in text
    assert "`temperature` is deprecated for this model." in text
    assert "only model this turn was allowed" not in text and "did not return a usable reply" not in text
    # A 5xx is worth a retry; a rejected request is not.
    assert "try again" not in text.lower()


def test_stream_is_assembled_from_messages_events_and_refuses_a_cut_off_stream(monkeypatch):
    adapter = _adapter(monkeypatch)
    events = [
        "event: message_start",
        'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-haiku-5-5","usage":{"input_tokens":9}}}',
        "",
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        "",
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}',
        "",
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
        "",
        'data: {"type":"content_block_stop","index":0}',
        "",
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
        "",
        'data: {"type":"message_stop"}',
        "",
    ]

    def _stream(lines):
        response = mock.Mock()
        response.status_code = 200
        response.headers = {}
        response.raise_for_status.return_value = None
        response.iter_lines.return_value = list(lines)
        return response

    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=_stream(events)
    ) as post:
        chunks = list(adapter.stream_text_task(_chat()))
    url, body, _ = _sent(post)
    assert url == "https://api.anthropic.com/v1/messages"
    assert body["stream"] is True and "stream_options" not in body and "temperature" not in body
    assert "".join(chunk.delta_text for chunk in chunks) == "Hello"
    assert chunks[-1].done and chunks[-1].finish_reason == "stop"
    assert chunks[-1].usage["prompt_tokens"] == 9 and chunks[-1].usage["completion_tokens"] == 3

    from core.anthropic_messages_protocol import IncompleteStreamError

    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=_stream(events[:8])
    ):
        with pytest.raises(IncompleteStreamError):
            list(adapter.stream_text_task(_chat()))


def test_a_json_turn_answer_loses_the_code_fence_claude_put_around_it(monkeypatch):
    adapter = _adapter(monkeypatch)
    fenced = '```json\n{"city": "Paris", "country": "France"}\n```'
    request = ModelRequest(
        task_kind="extract", prompt="x", messages=[{"role": "user", "content": "x"}], output_mode="json_object"
    )
    with mock.patch.object(adapter, "_dispatch_credential", return_value=KEY), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=_ok(_message([{"type": "text", "text": fenced}]))
    ):
        result = adapter.invoke(request)
    assert json.loads(result.output_text) == {"city": "Paris", "country": "France"}


def test_an_openai_compatible_lane_still_sends_its_own_request(monkeypatch):
    import core.runtime_provider_defaults as rpd
    from storage.model_provider_manifest import list_provider_manifests

    with mock.patch("core.credential_store.has_credential", lambda slot: slot == "llm.cloud.openai"):
        rpd.activate_provider_byok("openai", env={})
    lane = next(m for m in list_provider_manifests(enabled_only=True) if m.provider_name == "openai-byok")
    assert "protocol" not in lane.runtime_config
    adapter = OpenAICompatibleAdapter(lane)
    reply = {"choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}], "model": "gpt-4.1-mini"}
    with mock.patch.object(adapter, "_dispatch_credential", return_value="sk-proj-x"), mock.patch(
        "adapters.openai_compatible_adapter.requests.post", return_value=_ok(reply)
    ) as post:
        adapter.run_text_task(_chat(temperature=0.7))
    url, body, headers = _sent(post)
    assert url == "https://api.openai.com/v1/chat/completions"
    assert headers["Authorization"] == "Bearer sk-proj-x" and "x-api-key" not in headers
    assert body["temperature"] == 0.7 and body["messages"][-1] == {"role": "user", "content": "hi"}


def test_catalog_and_prices_name_current_claude_models():
    from core.cloud_model_catalog import curated_models
    from core.cloud_providers import PROVIDERS
    from core.model_pricing import lookup_model_price

    ids = [row["id"] for row in curated_models("anthropic")]
    for current in ("claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"):
        assert current in ids
    assert PROVIDERS["anthropic"].default_model == "claude-sonnet-5-5"
    expected = {
        "claude-haiku-5-5": (0.10, 0.50),
        "claude-sonnet-5-5": (2.00, 10.00),
        "claude-opus-5-5": (4.00, 20.00),
        "claude-fable-5-2": (8.00, 40.00),
    }
    rows = {row["id"]: row for row in curated_models("anthropic")}
    for model, (prompt, completion) in expected.items():
        price = lookup_model_price(f"anthropic-byok:{model}", model)
        assert price.known and "read 2026-12-08" in price.source
        assert round(price.prompt_usd_per_token * 1e6, 4) == prompt
        assert round(price.completion_usd_per_token * 1e6, 4) == completion
        assert (rows[model]["prompt_usd_per_m"], rows[model]["completion_usd_per_m"]) == (prompt, completion)
    long_prompt = lookup_model_price("anthropic-byok:claude-haiku-5-5", "claude-haiku-5-5", prompt_tokens=150_000)
    assert round(long_prompt.prompt_usd_per_token * 1e6, 4) == 0.50
    assert round(long_prompt.completion_usd_per_token * 1e6, 4) == 2.50


def test_an_unpriced_model_is_refused_as_unpriced_not_as_over_the_cap(monkeypatch):
    from core import paid_call_reservation
    from core.agent_runtime.memory_runtime import _selected_model_block_cause
    from core.model_spend_ledger import SpendLimits

    monkeypatch.setattr(
        paid_call_reservation,
        "spend_limits",
        lambda: SpendLimits(per_call_usd=0.25, per_task_usd=1.0, daily_usd=5.0, monthly_usd=25.0),
    )
    task = SimpleNamespace(task_id="task-1", prompt_tokens=50_000, max_output_tokens=4_000)
    context = {"_owner_local": True}

    unpriced = _registered_lane(monkeypatch, "claude-unpriced-9-9")
    denial: dict[str, str] = {}
    assert paid_call_reservation.reserve_owner_pick_paid_call(
        manifest=unpriced, task=task, source_context=context, denial=denial
    ) is None
    assert denial["reason"] == "model_price_unknown"
    cause = _selected_model_block_cause(denial["reason"], model_was_attempted=False)
    assert "no published price" in cause and "spend cap" not in cause

    # The same call shape on a priced model is held at its real price, and still settles normally.
    priced = _registered_lane(monkeypatch, "claude-haiku-5-5")
    assert paid_call_reservation.reserve_owner_pick_paid_call(
        manifest=priced, task=SimpleNamespace(task_id="task-2", prompt_tokens=50_000, max_output_tokens=4_000),
        source_context=context,
    ) is not None

    # A priced model over the cap keeps the ledger's own cap code.
    monkeypatch.setattr(
        paid_call_reservation,
        "spend_limits",
        lambda: SpendLimits(per_call_usd=0.25, per_task_usd=1.0, daily_usd=0.0, monthly_usd=25.0),
    )
    denial = {}
    assert paid_call_reservation.reserve_owner_pick_paid_call(
        manifest=priced, task=SimpleNamespace(task_id="task-3"), source_context=context, denial=denial
    ) is None
    assert denial["reason"] == "daily_spend_cap_exceeded"


def test_a_limit_reached_by_what_is_already_held_keeps_its_own_code(monkeypatch):
    """An unpriced model whose one hold fits is refused by the limit its standing holds reached, under that
    limit's own code: the price is not the cause there."""
    from core import paid_call_reservation
    from core.model_spend_ledger import SpendLimits

    monkeypatch.setattr(
        paid_call_reservation,
        "spend_limits",
        lambda: SpendLimits(per_call_usd=0.25, per_task_usd=100.0, daily_usd=0.6, monthly_usd=25.0),
    )
    unpriced = _registered_lane(monkeypatch, "claude-unpriced-9-9")
    context = {"_owner_local": True}
    reasons, standing = [], []
    for n in range(4):
        denial: dict[str, str] = {}
        task = SimpleNamespace(task_id=f"task-held-{n}", prompt_tokens=0, max_output_tokens=0)
        granted = paid_call_reservation.reserve_owner_pick_paid_call(
            manifest=unpriced, task=task, source_context=context, denial=denial
        )
        if granted is None:
            reasons.append(denial["reason"])
            break
        standing.append(granted)
    try:
        assert standing and reasons == ["daily_spend_cap_exceeded"]
    finally:
        for granted in standing:
            paid_call_reservation.release_owner_pick_paid_call(granted, reason="call_failed")


def test_a_price_list_that_is_not_here_yet_does_not_call_the_model_unpriced(monkeypatch):
    """An OpenRouter model is "unpriced" only against a catalog VOOL could read."""
    from core import openrouter_catalog, paid_call_reservation

    manifest = SimpleNamespace(provider_id="openrouter-byok:some-lab/some-model")
    monkeypatch.setattr(openrouter_catalog, "safe_all_models", lambda **_kw: ((), None))
    assert paid_call_reservation._price_is_known(manifest, "some-lab/some-model") is True

    other = SimpleNamespace(model_id="another-lab/another-model")
    monkeypatch.setattr(openrouter_catalog, "safe_all_models", lambda **_kw: ((other,), 10.0))
    assert paid_call_reservation._price_is_known(manifest, "some-lab/some-model") is False
