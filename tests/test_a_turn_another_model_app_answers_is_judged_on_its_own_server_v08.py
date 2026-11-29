"""A turn answered by a model on another model app is judged by that model, on its own server.

iMac gate76 on db8f1e3c4: a chat pinned to qwen3:8b served by llama.cpp's server had every judgement asked of
Ollama's copy of the same model. Ollama loaded it beside llama-server's, the Metal GPU ran out of memory, Ollama's
answers came back empty, the memory and own-papers judgements read nothing ("how much did the gas cost us last
time?" got "I don't have access"), and llama-server's own next answers failed out of memory too.
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from core import intent_arbiter, request_trust
from core.agent_runtime import turn_judge
from core.clean_loop import brain
from core.runtime_provider_defaults import register_local_server_model
from storage.model_provider_manifest import ModelProviderManifest


def _server_manifest(kind: str = "llamacpp", base_url: str = "http://127.0.0.1:8080/v1") -> ModelProviderManifest:
    """Registered the way Settings adds a model from another model app (`register_local_server_model`)."""

    class _Registry:
        def register_manifest(self, manifest):
            self.manifest = manifest

        def get_manifest(self, *_a):
            return self.manifest

    return register_local_server_model(_Registry(), base_url=base_url, model_name="qwen3-8b-llamacpp", kind=kind)


@pytest.fixture
def owner_turn(monkeypatch):
    monkeypatch.setattr(request_trust, "request_is_owner_local", lambda _c: True)
    monkeypatch.setattr(request_trust, "turn_speaks_for_owner", lambda _c, _s: True)


def test_the_judge_of_a_model_server_turn_asks_that_server_and_never_ollama(monkeypatch, owner_turn):
    manifest = _server_manifest()
    monkeypatch.setattr(brain, "resolve_local_manifest", lambda _r, _c: manifest)
    monkeypatch.setattr(intent_arbiter, "ask_local_model",
                        lambda *_a, **_k: pytest.fail("Ollama was asked to judge a turn llama-server answers"))
    asked: list[object] = []
    monkeypatch.setattr(intent_arbiter, "ask_local_server_model",
                        lambda prompt, served, **_k: asked.append(served) or '{"answer": "yes"}')
    judge = turn_judge._local_judge_for(SimpleNamespace(memory_router=object()), {}, "s1")
    # No Ollama model is named: the arbiter hands every judgement to this judge, none goes to Ollama directly.
    assert judge.turn_model() is None
    assert judge("is this a fact?") == '{"answer": "yes"}' and asked == [manifest]


def test_every_judgement_of_such_a_turn_reaches_its_server(monkeypatch, owner_turn):
    manifest = _server_manifest()
    monkeypatch.setattr(brain, "resolve_local_manifest", lambda _r, _c: manifest)
    monkeypatch.setattr(intent_arbiter, "_local_models_disabled", lambda: False)
    monkeypatch.delenv("VOOL_KEEP_JUDGE_MODEL", raising=False)
    monkeypatch.setattr(intent_arbiter, "arbitrate_followup",
                        lambda *_a, **_k: pytest.fail("a judgement went to the Ollama site"))
    prompts: list[str] = []
    monkeypatch.setattr(intent_arbiter, "ask_local_server_model",
                        lambda prompt, _served, **_k: prompts.append(prompt) or '{"answer": "yes"}')
    context = {"session_id": "s1"}
    intent_arbiter.bind_turn_judge(context, turn_judge._local_judge_for(SimpleNamespace(memory_router=object()),
                                                                        context, "s1"))
    try:
        assert intent_arbiter.arbitrate_own_papers_ask("how much did the gas cost us last time?",
                                                       source_context=context) == "yes"
        assert intent_arbiter.arbitrate_keep_ask("note to self", "the car is due in April",
                                                 source_context=context) == "yes"
    finally:
        intent_arbiter.bind_turn_judge(context, None)
    assert len(prompts) == 2 and "gas" in prompts[0]


class _Response:
    def __init__(self, body):
        self._body = body

    def raise_for_status(self):
        return None

    def json(self):
        return self._body


class _Http:
    def __init__(self, content):
        self.content = content
        self.sent: list[tuple[str, dict]] = []

    def post(self, url, json=None, **_k):
        self.sent.append((url, json))
        return _Response({"choices": [{"message": {"role": "assistant", "content": self.content}}]})


def _adapter(manifest, http):
    from core.model_registry import ModelRegistry

    adapter = ModelRegistry().build_adapter(manifest)
    adapter._http = lambda: http
    return adapter


@pytest.mark.parametrize(("kind", "told_not_to_reason"), [("llamacpp", True), ("lmstudio", False)])
def test_the_server_is_asked_one_short_sealed_question(kind, told_not_to_reason):
    http = _Http('<think>\nthe person asks about a bill\n</think>\n{"answer": "yes"}')
    answer = _adapter(_server_manifest(kind), http).local_server_judgement(
        "Question: yes or no?", answer_tokens=24, timeout_seconds=30, request_id="t1")
    assert json.loads(answer) == {"answer": "yes"}
    (url, sent), = http.sent
    assert url == "http://127.0.0.1:8080/v1/chat/completions"
    assert sent["model"] == "qwen3-8b-llamacpp" and sent["messages"] == [{"role": "user", "content": "Question: yes or no?"}]
    assert sent["temperature"] == 0 and sent["max_tokens"] >= 24 and sent["stream"] is False
    # llama.cpp's server documents the switch; another server is not sent a field it may refuse.
    assert ("chat_template_kwargs" in sent) is told_not_to_reason


def test_a_judgement_never_leaves_this_computer():
    manifest = _server_manifest()
    moved = manifest.model_copy(update={"runtime_config": {**manifest.runtime_config,
                                                           "base_url": "http://169.254.10.20:8080/v1"}})
    http = _Http('{"answer": "yes"}')
    with pytest.raises(ValueError):
        _adapter(moved, http).local_server_judgement("q", answer_tokens=24, timeout_seconds=5, request_id="t2")
    assert http.sent == []


def test_a_server_that_does_not_answer_is_no_judgement(monkeypatch):
    monkeypatch.setattr(intent_arbiter, "arbiter_enabled", lambda *_a: True)

    class _Down:
        def post(self, *_a, **_k):
            raise ConnectionError("refused")

    from core.model_registry import ModelRegistry

    real = ModelRegistry.build_adapter

    def build(self, manifest):
        adapter = real(self, manifest)
        adapter._http = lambda: _Down()
        return adapter

    monkeypatch.setattr(ModelRegistry, "build_adapter", build)
    assert intent_arbiter.ask_local_server_model("q", _server_manifest(), source_context={}) is None
    assert intent_arbiter.last_failure().startswith("request:")
