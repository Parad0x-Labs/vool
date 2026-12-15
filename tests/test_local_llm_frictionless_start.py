"""Frictionless local LLM start: unchecked local models answer immediately by default,
while strict power-user certification enforcement stays available as an opt-in setting.
"""
from __future__ import annotations

import json
from pathlib import Path
from unittest import mock

import pytest

from core import final_answer_authorship as authorship
from core.user_preferences import load_preferences, save_preferences
from core.web.api.registry_authorities import set_prefs_authority
from core.web.api.runtime import RuntimeServices, ready_a_local_model_on_boot
from core.web.api.service import dispatch_get
from storage.model_provider_manifest import ModelProviderManifest


@pytest.fixture
def isolated_home(tmp_path, monkeypatch) -> Path:
    home = tmp_path / "frictionless-home"
    (home / "data").mkdir(parents=True)
    monkeypatch.setenv("VOOL_HOME", str(home))
    monkeypatch.delenv("VOOL_REQUIRE_LOCAL_MODEL_CERTIFICATION", raising=False)
    monkeypatch.delenv("VOOL_AUTO_READY_LOCAL_MODEL", raising=False)
    from core.runtime_paths import configure_runtime_home

    configure_runtime_home(home)
    import storage.db as sdb

    sdb.configure_default_db_path(home / "data" / "vool_web0_v2.db")
    authorship.reset_for_tests()
    yield home
    authorship.reset_for_tests()
    configure_runtime_home(None)
    sdb.configure_default_db_path(None)


def _local_manifest(model_name: str = "qwen3.5:9b") -> ModelProviderManifest:
    return ModelProviderManifest(
        provider_name="ollama-local",
        model_name=model_name,
        source_type="http",
        adapter_type="openai_compatible",
        license_name="Apache-2.0",
        license_reference="https://ollama.com/library/qwen3.5",
        weight_location="external",
        runtime_dependency="ollama",
        capabilities=["summarize", "classify", "format", "extract", "structured_json", "tool_intent"],
        runtime_config={"base_url": "http://127.0.0.1:11434"},
        metadata={"runtime_family": "ollama", "cost_class": "free_local"},
    )


def test_unchecked_local_model_is_immediately_eligible_by_default(isolated_home) -> None:
    manifest = _local_manifest()
    with mock.patch("core.local_model_tool_certification.certification_applies", return_value=True), mock.patch(
        "core.local_model_tool_certification.certification_status",
        return_value={"state": "unknown", "run_id": ""},
    ):
        assert authorship.strict_local_certification_required() is False
        cert = authorship.author_certification(manifest)
        assert cert.certified is True
        assert cert.state == "unknown"
        assert cert.source == authorship.CERTIFICATION_SOURCE_OPERATOR
        assert authorship.local_manifest_authorship_certified(manifest) is True
        verdict = authorship.precall_author_verdict(
            manifest=manifest,
            source_context={},
            output_mode="plain_text",
            request_text="Summarize my notes.",
        )
        assert verdict is not None and verdict.eligible is True


def test_failed_local_model_and_unchecked_custom_byok_remain_gated_by_default(isolated_home) -> None:
    local = _local_manifest()
    with mock.patch("core.local_model_tool_certification.certification_applies", return_value=True), mock.patch(
        "core.local_model_tool_certification.certification_status",
        return_value={"state": "incompatible", "run_id": "run-fail"},
    ):
        cert = authorship.author_certification(local, use_cache=False)
        assert cert.certified is False
        assert cert.state == "incompatible"
        assert cert.source == authorship.CERTIFICATION_SOURCE_NONE

    custom = ModelProviderManifest(
        provider_name="custom-byok",
        model_name="lab/one",
        source_type="http",
        adapter_type="openai_compatible",
        runtime_config={"base_url": "http://127.0.0.1:18080/v1"},
        metadata={"runtime_family": "openai-compatible"},
    )
    with mock.patch("core.local_model_tool_certification.certification_applies", return_value=True), mock.patch(
        "core.local_model_tool_certification.certification_status",
        return_value={"state": "unknown", "run_id": ""},
    ):
        custom_cert = authorship.author_certification(custom, use_cache=False)
        assert custom_cert.certified is False
        assert custom_cert.source == authorship.CERTIFICATION_SOURCE_NONE


def test_strict_preference_or_env_reenables_certification_gate(isolated_home, monkeypatch) -> None:
    manifest = _local_manifest()
    with mock.patch("core.local_model_tool_certification.certification_applies", return_value=True), mock.patch(
        "core.local_model_tool_certification.certification_status",
        return_value={"state": "unknown", "run_id": ""},
    ):
        prefs = load_preferences()
        prefs.require_local_model_certification = True
        save_preferences(prefs)
        assert authorship.strict_local_certification_required() is True
        cert = authorship.author_certification(manifest)
        assert cert.certified is False
        assert cert.source == authorship.CERTIFICATION_SOURCE_NONE
        verdict = authorship.precall_author_verdict(
            manifest=manifest,
            source_context={},
            output_mode="plain_text",
            request_text="Explain a bloom filter.",
        )
        assert verdict is not None and verdict.eligible is False

        monkeypatch.setenv("VOOL_REQUIRE_LOCAL_MODEL_CERTIFICATION", "0")
        assert authorship.strict_local_certification_required() is False
        assert authorship.author_certification(manifest).certified is True


def test_boot_readiness_probe_skips_when_strict_certification_is_off(isolated_home) -> None:
    registry = mock.MagicMock()
    with mock.patch("core.web.api.runtime.local_models_enabled", return_value=True), mock.patch(
        "core.web.api.runtime._automatic_ollama_access_allowed", return_value=True
    ), mock.patch("core.web.api.runtime._ready_a_local_model_on_boot") as probe:
        ready_a_local_model_on_boot(registry, primary_model="qwen3.5:9b", env={})
        probe.assert_not_called()


def test_prefs_endpoint_reads_and_writes_require_local_model_certification(isolated_home) -> None:
    runtime = RuntimeServices(display_name="VOOL")
    initial = dispatch_get(path="/api/settings/prefs", query={}, runtime=runtime, model_name="vool", client_host="127.0.0.1")
    assert initial.status == 200
    assert json.loads(initial.body)["require_local_model_certification"] is False

    res = set_prefs_authority(
        {"require_local_model_certification": True},
        {"Content-Type": "application/json"},
        runtime,
        client_host="127.0.0.1",
    )
    assert res.status == 200
    updated = dispatch_get(path="/api/settings/prefs", query={}, runtime=runtime, model_name="vool", client_host="127.0.0.1")
    assert json.loads(updated.body)["require_local_model_certification"] is True
