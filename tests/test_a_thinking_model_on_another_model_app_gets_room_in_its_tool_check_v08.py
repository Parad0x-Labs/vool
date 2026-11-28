"""A thinking model served by another model app passes its tool check when it answers right.

iMac gate74 on 5a4a0546a: qwen3:8b served at 127.0.0.1:1234 (an OpenAI-compatible door, as LM
Studio and llama.cpp's server are) spent the check's 160-token continuation reasoning, came back
finish_reason "length" without the sealed sum, and was refused "wrong_continuation". The native
Ollama door already pays for the reasoning on top of the answer's budget; this door now does too.
"""
from __future__ import annotations

import pytest

from adapters.openai_compatible_adapter import _THINKING_RESERVE_TOKENS, OpenAICompatibleAdapter
from storage.model_provider_manifest import ModelProviderManifest


def _server_manifest(model_name: str) -> ModelProviderManifest:
    return ModelProviderManifest(
        provider_name="local-server-1234",
        model_name=model_name,
        source_type="http",
        adapter_type="openai_compatible",
        runtime_config={
            "base_url": "http://127.0.0.1:1234/v1",
            "api_path": "/chat/completions",
            "context_window": 32768,
        },
        metadata={"runtime_family": "openai-compatible"},
    )


def _sent(monkeypatch, model_name: str, budget: int) -> dict:
    captured: dict = {}

    class Permit:
        def __init__(self, payload):
            self.payload = payload

        def consume(self):
            return self.payload

    class Response:
        status_code = 200
        ok = True

        @staticmethod
        def json():
            return {"choices": [{"message": {"role": "assistant", "content": "42"}, "finish_reason": "stop"}]}

    def fake_seal(**kwargs):
        captured["sealed_max"] = kwargs["max_output_tokens"]
        return Permit(kwargs["payload"])

    def fake_post(url, **kwargs):
        captured["url"] = url
        captured["payload"] = kwargs["json"]
        return Response()

    monkeypatch.setattr("adapters.openai_compatible_adapter.seal_direct_provider_invocation", fake_seal)
    monkeypatch.setattr("adapters.openai_compatible_adapter.requests.post", fake_post)
    adapter = OpenAICompatibleAdapter(_server_manifest(model_name))
    result = adapter.tool_certification_exchange(
        messages=[{"role": "user", "content": "probe"}],
        tools=(),
        tool_choice=None,
        max_output_tokens=budget,
        timeout_seconds=3,
    )
    assert result["dialect"] == "openai"
    assert captured["url"] == "http://127.0.0.1:1234/v1/chat/completions"
    return captured


@pytest.mark.parametrize("model_name", ["qwen3:8b", "qwen/qwen3-8b", "Qwen3-8B-Q4_K_M.gguf"])
def test_a_thinking_model_is_given_room_to_reason_before_its_answer(monkeypatch, model_name):
    captured = _sent(monkeypatch, model_name, 160)
    assert captured["payload"]["max_tokens"] == 160 + _THINKING_RESERVE_TOKENS
    assert captured["sealed_max"] == captured["payload"]["max_tokens"]


def test_a_model_that_does_not_think_keeps_the_answers_budget(monkeypatch):
    captured = _sent(monkeypatch, "mistral-nemo-instruct", 160)
    assert captured["payload"]["max_tokens"] == 160
