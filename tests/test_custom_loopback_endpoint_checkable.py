"""A custom endpoint typed in Keys at an address on this computer (127.0.0.1:8080) is a model app
like any other: it takes the same check before it writes an answer, so Settings > Local models
lists it with Check, Check again and Use anyway. Before, it was refused with no way to check it
(Strata user report, 2026-11-30). The check carries the key the person saved in Keys.

Real served Settings Save, real certification route, a loopback stand-in that needs the key.
"""
from __future__ import annotations

import hashlib

from tests._credential_intelligence_support import FakeProviderServer
from tests.first_run_pact_rig import pact_rig
from tests.test_quarantine_destination_isolation import LATER_KEY, _point_custom_at
from tests.test_r5_flows import _openai_chat, _served_verified_save

BEARER = hashlib.sha256(f"Bearer {LATER_KEY}".encode()).hexdigest()


def test_a_loopback_custom_endpoint_is_listed_checked_with_its_key_and_can_be_used_anyway(pact_rig, monkeypatch):
    from core import final_answer_authorship as authorship
    from core.model_registry import ModelRegistry

    monkeypatch.setenv("VOOL_REQUIRE_LOCAL_MODEL_CERTIFICATION", "1")

    with FakeProviderServer(_openai_chat([LATER_KEY])) as app:
        _point_custom_at(monkeypatch, app.url + "/v1")
        _served_verified_save(pact_rig, LATER_KEY, app.url + "/v1")
        status, _ = pact_rig.post("/api/cloud/model", {"provider": "custom", "model": "lab/one", "confirm_paid": True})
        assert status == 200
        manifest = ModelRegistry().get_manifest("custom-byok", "lab/one")

        status, listing = pact_rig.get("/api/models/local")
        rows = [r for r in listing["servers"] if r["provider_name"] == "custom-byok"]
        assert status == 200 and len(rows) == 1, listing["servers"]
        assert rows[0]["address"] == app.url.split("://", 1)[1] and rows[0]["readiness"] == "not_checked"

        sent = len(app.requests)
        status, run = pact_rig.post(
            "/api/model-tool-certification/run",
            {"provider_name": "custom-byok", "model_name": "lab/one", "timeout_seconds": 10},
        )
        assert status == 200, run
        checked = app.requests[sent:]
        assert checked and all(r["auth_sha256"] == BEARER for r in checked)  # the saved key, every request
        # The stand-in answers prose and calls no tool: not ready, and refused as a writer.
        assert run["readiness"] != "ready"
        authorship.invalidate_author_certification()
        assert authorship.author_certification(manifest).certified is False

        status, _ = pact_rig.post(
            "/api/models/local/use-anyway", {"provider_name": "custom-byok", "model_name": "lab/one", "enabled": True}
        )
        assert status == 200
        assert authorship.author_certification(manifest).certified is True
        status, listing = pact_rig.get("/api/models/local")
        assert [r["use_anyway"] for r in listing["servers"] if r["provider_name"] == "custom-byok"] == [True]


def test_an_ollama_lane_and_a_remote_custom_endpoint_get_no_such_row(pact_rig, monkeypatch):
    from core import local_model_servers as servers
    from core.model_registry import ModelProviderManifest, ModelRegistry

    registry = ModelRegistry()
    registry.register_manifest(ModelProviderManifest(
        provider_name="custom-byok", model_name="far/one", source_type="http", adapter_type="openai_compatible",
        runtime_config={"base_url": "https://models.example.net/v1"}, metadata={"runtime_family": "openai-compatible"},
    ))
    registry.register_manifest(ModelProviderManifest(
        provider_name="ollama-local", model_name="qwen3:8b", source_type="http", adapter_type="openai_compatible",
        runtime_config={"base_url": "http://127.0.0.1:11434"}, metadata={"runtime_family": "ollama"},
    ))
    assert servers.registered_server_models() == []


def _llama_server(valid_key: str):
    """llama-server --api-key: /models stays open, the chat door wants the key, and a chat body
    whose messages are not a list is rejected (400) before anything runs."""
    accepted = hashlib.sha256(f"Bearer {valid_key}".encode()).hexdigest()

    def respond(record):
        if record["path"].endswith("/models"):
            return (200, {"object": "list", "data": [{"id": "lab/one", "object": "model"}]})
        if record["path"].endswith("/chat/completions"):
            if record["auth_sha256"] != accepted:
                return (401, {"error": {"code": 401, "message": "Invalid API Key", "type": "authentication_error"}})
            return (400, {"error": {"message": "'messages' must be an array"}})
        return (404, {"error": "not found"})

    return respond


def test_an_endpoint_with_an_open_model_list_and_a_keyed_chat_door_verifies_its_key(monkeypatch):
    """Mac gate 2026-11-30: llama-server --api-key at 127.0.0.1:8080 saved in Keys read "answers
    without any key" and nothing could be stored. Its chat door is what the key guards."""
    from core.credential_intelligence.verification import verify_provider_credential
    from tests.test_custom_endpoint_auth import _custom_at

    with FakeProviderServer(_llama_server(LATER_KEY)) as app:
        right = verify_provider_credential(LATER_KEY, _custom_at(app.url, "bearer"))
        sent = list(app.requests)
        wrong = verify_provider_credential("not-the-key-0000", _custom_at(app.url, "bearer"))
    assert right.status == "verified", right
    assert wrong.status == "invalid", wrong
    chat = [r for r in sent if r["path"].endswith("/chat/completions")]
    assert [r["auth_present"] for r in chat] == [False, True]  # keyless first, then the key once
    assert all(r["method"] == "POST" for r in chat)
    assert not any(r["auth_present"] for r in sent if r["path"].endswith("/models"))


def test_an_endpoint_open_at_the_chat_door_too_still_needs_no_key():
    from core.credential_intelligence.verification import verify_provider_credential
    from tests.test_custom_endpoint_auth import _custom_at

    def open_everywhere(record):
        if record["path"].endswith("/models"):
            return (200, {"object": "list", "data": [{"id": "lab/one"}]})
        return (400, {"error": {"message": "'messages' must be an array"}})

    with FakeProviderServer(open_everywhere) as app:
        outcome = verify_provider_credential(LATER_KEY, _custom_at(app.url, "bearer"))
    assert outcome.status == "public_endpoint", outcome
    assert not any(r["auth_present"] for r in app.requests)  # the key was never sent


def test_a_keyed_llama_server_saved_in_keys_gets_a_row_and_is_checked_with_its_key(pact_rig, monkeypatch):
    from core.model_registry import ModelRegistry

    with FakeProviderServer(_llama_server(LATER_KEY)) as app:
        _point_custom_at(monkeypatch, app.url + "/v1")
        _served_verified_save(pact_rig, LATER_KEY, app.url + "/v1")
        # The picker's own request, with no refresh flag: a key just saved has never been looked
        # at, so the list is read once from the endpoint (the Mac showed "No matching models").
        status, models = pact_rig.get("/api/cloud/models", query={"provider": ["custom"]})
        assert status == 200 and [m["id"] for m in models["models"]] == ["lab/one"], models  # the picker lists it
        asked = len(app.requests)
        status, again = pact_rig.get("/api/cloud/models", query={"provider": ["custom"]})
        assert status == 200 and [m["id"] for m in again["models"]] == ["lab/one"]
        assert len(app.requests) == asked  # looked once: the next page load reads what was seen
        status, _ = pact_rig.post("/api/cloud/model", {"provider": "custom", "model": "lab/one", "confirm_paid": True})
        assert status == 200
        assert ModelRegistry().get_manifest("custom-byok", "lab/one") is not None
        status, listing = pact_rig.get("/api/models/local")
        assert [r["model_name"] for r in listing["servers"] if r["provider_name"] == "custom-byok"] == ["lab/one"]
