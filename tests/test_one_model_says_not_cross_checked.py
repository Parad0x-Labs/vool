"""On a computer with one model, a turn that wanted a second model's review says so calmly.

Mac run of 149fa35 (qwen3:8b alone): a turn routed to a deep task kind required a verifier, none could exist, and
the reply was marked "Model review unavailable" with a red cross, like a failure. Now it reads "Not cross-checked by
a second model": no review is faked, the requirement is not dropped, and nothing is shown as an error.
"""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from core import memory_first_router as router
from core.memory_first_router import ModelExecutionDecision, _apply_verifier_gate, _verifier_status

ROOT = Path(__file__).resolve().parents[1]


def test_a_required_review_with_no_second_model_is_its_own_state():
    plan = {"verifier_required": True, "selected_provider_id": "ollama-local:qwen3:8b", "verifier_provider_id": None}
    assert _verifier_status(plan) == "single_model"
    assert _verifier_status({"verifier_required": False}) == "not_required"


def test_the_router_says_it_as_a_note_and_never_as_a_pass(monkeypatch):
    seen = []
    monkeypatch.setattr(router, "_emit_model_routing_event", lambda _ctx, event, message, **kw: seen.append((event, message, kw)))
    status = router.MemoryFirstRouter._verify_primary_response(
        None, primary_manifest=SimpleNamespace(provider_id="ollama-local:qwen3:8b", model_name="qwen3:8b"),
        primary_request=None, primary_response=None, ranked_manifests=[],
        autopilot_plan={"verifier_required": True, "verifier_provider_id": None}, task=None, classification={},
        task_kind="action_plan", output_mode="plain_text", source_context={})
    assert status == "single_model"
    assert [event for event, _m, _k in seen] == ["model_lane_verifier_single_model"]
    assert "no second model" in seen[0][1]
    decision = ModelExecutionDecision(source="provider_execution", task_hash="t", used_model=True, trust_score=0.8)
    _apply_verifier_gate(decision, status)
    assert not decision.details.get("needs_review")
    assert decision.details["verifier_status"] == "single_model"
    assert decision.trust_score == 0.8


def test_the_page_shows_a_calm_note_in_every_language():
    page = (ROOT / "core" / "vool_chat_page.py").read_text(encoding="utf-8")
    assert "model_lane_verifier_single_model: 'single_model'" in page
    assert "single_model: { cls: 'meta'" in page
    for catalog in sorted((ROOT / "core" / "i18n" / "catalogs").glob("*.json")):
        text = catalog.read_text(encoding="utf-8")
        for key in ("run.review.label.single_model", "run.review.detail.single_model", "run.review.meta.single_model",
                    "activity.plain.review_single_model", "activity.ledger.model_lane_verifier_single_model"):
            assert f'"{key}"' in text, (catalog.name, key)
        json.loads(text)
