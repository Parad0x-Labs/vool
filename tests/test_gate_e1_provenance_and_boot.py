"""Gate E1 — Boot certification discipline, manual-pin turn judge, and answer authorship parity."""
from __future__ import annotations

import hashlib
from types import SimpleNamespace
from unittest import mock

from core.agent_runtime.turn_judge import _local_judge_for
from core.proof_projection import _answered_by, _bound_answer_author
from core.web.api.runtime import ready_a_local_model_on_boot


def _sha256(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def test_ready_a_local_model_on_boot_skips_probes_even_with_auto_ready_env_when_strict_cert_off(
    monkeypatch,
) -> None:
    monkeypatch.setenv("VOOL_AUTO_READY_LOCAL_MODEL", "1")
    monkeypatch.setenv("VOOL_REQUIRE_LOCAL_AUTHOR_CERTIFICATION", "0")
    monkeypatch.delenv("VOOL_SKIP_PROVIDER_PREWARM", raising=False)
    probe_spy = mock.Mock(side_effect=AssertionError("boot certification probe must not run"))

    with mock.patch("core.web.api.runtime._ready_a_local_model_on_boot", probe_spy):
        ready_a_local_model_on_boot(
            mock.Mock(),
            primary_model="qwen3.5:9b",
            env={"VOOL_AUTO_READY_LOCAL_MODEL": "1", "VOOL_REQUIRE_LOCAL_AUTHOR_CERTIFICATION": "0"},
        )
    probe_spy.assert_not_called()


def test_explicit_local_model_pin_keeps_selected_model_for_turn_judge() -> None:
    manifest = SimpleNamespace(
        model_name="qwen3.5:9b",
        metadata={"runtime_family": "ollama", "bundle_role": "general"},
    )
    agent = SimpleNamespace(memory_router=mock.Mock())
    pinned_ctx = {
        "_owner_local": True,
        "requested_model": "qwen3.5:9b",
        "model_routing_mode": "manual",
    }
    auto_ctx = {
        "_owner_local": True,
        "model_routing_mode": "auto",
    }

    with (
        mock.patch("core.clean_loop.brain.resolve_local_manifest", return_value=manifest),
        mock.patch("core.judgement_model_record.judge_model_for", return_value="qwen3:8b") as swap_spy,
    ):
        pinned_judge = _local_judge_for(agent, pinned_ctx, "sess-1")
        assert pinned_judge is not None
        assert pinned_judge.turn_model() == ("qwen3.5:9b", "general")
        swap_spy.assert_not_called()

        auto_judge = _local_judge_for(agent, auto_ctx, "sess-1")
        assert auto_judge is not None
        assert auto_judge.turn_model() == ("qwen3:8b", "general")
        swap_spy.assert_called_once_with("qwen3.5:9b")


def test_bound_answer_author_verifies_model_deterministic_withdrawn_and_unknown_cases() -> None:
    text = "Exact verified answer."
    digest = _sha256(text)
    fin = {"availability": "AVAILABLE", "canonical_content": text, "content_hash": digest}

    # 1. Explicit model candidate + matching completion + non-withdrawn foreground dispatch
    events_model = [
        {
            "event_type": "provider_dispatch",
            "route_dispatch_id": "disp-1",
            "route_operation": "chat",
            "route_model": "ollama-local:qwen3.5:9b",
        },
        {
            "event_type": "model.call_completed",
            "model_call_id": "call-1",
            "response_id": "resp-1",
            "model_id": "qwen3.5:9b",
            "provider_id": "ollama-local:qwen3.5:9b",
            "provider_manifest_id": "disp-1",
            "output_sha256": digest,
        },
        {
            "event_type": "answer_authorship_candidate",
            "author_kind": "model",
            "author_model": "qwen3.5:9b",
            "author_provider": "ollama-local:qwen3.5:9b",
            "model_call_id": "call-1",
            "response_id": "resp-1",
            "answer_sha256": digest,
        },
    ]
    bound = _bound_answer_author(events_model, fin)
    assert bound is not None
    assert bound["kind"] == "model"
    assert bound["model"] == "qwen3.5:9b"
    assert bound["dispatch_id"] == "disp-1"

    # 2. Direct model.call_completed hash binding (normal chat/stream path without explicit candidate)
    bound_direct = _bound_answer_author(events_model[:2], fin)
    assert bound_direct == bound

    # 3. Withdrawn dispatch MUST fail closed to None (unknown stays unknown)
    events_withdrawn = [
        *events_model,
        {"event_type": "provider_dispatch_withdrawn", "route_dispatch_id": "disp-1"},
    ]
    assert _bound_answer_author(events_withdrawn, fin) is None

    # 4. Deterministic tool render binds only when preceded by matching terminal tool event
    events_det = [
        {"event_type": "tool_executed", "tool_name": "machine.disk_usage"},
        {
            "event_type": "answer_authorship_candidate",
            "author_kind": "deterministic",
            "author_tool": "machine.disk_usage",
            "author_status": "executed",
            "answer_sha256": digest,
        },
    ]
    bound_det = _bound_answer_author(events_det, fin)
    assert bound_det == {
        "kind": "deterministic",
        "tool": "machine.disk_usage",
        "status": "executed",
        "content_hash": digest,
    }

    # 5. Unmatched tool fails closed to None
    events_det_unmatched = [
        {"event_type": "tool_executed", "tool_name": "machine.read_file"},
        events_det[1],
    ]
    assert _bound_answer_author(events_det_unmatched, fin) is None

    # 6. Mismatched canonical content hash fails closed to None
    assert _bound_answer_author(events_model, {**fin, "canonical_content": "tampered"}) is None


def test_answered_by_ignores_embedding_calls_in_route_fallback() -> None:
    route = {
        "calls": [
            {"model": "nomic-embed-text:latest", "operation": "embedding", "operations": ["embedding"]},
            {"model": "ollama-local:qwen3.5:9b", "operation": "chat", "operations": ["chat"]},
        ]
    }
    assert _answered_by("", route) == "qwen3.5:9b"
