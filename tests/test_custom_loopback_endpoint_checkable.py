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
