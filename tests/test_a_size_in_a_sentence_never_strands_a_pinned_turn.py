"""A size in the person's words ("a 135b synonym for fast") never overrides the model they pinned, and a turn
whose size request nothing can serve says so instead of "I couldn't get a usable model response"."""
from __future__ import annotations

from types import SimpleNamespace

from core.agent_runtime.memory_runtime import _unmet_size_request_hint
from core.local_inference_autopilot import _explicit_heavy_requested, _requested_heavy_marker

TEXT = "[spend] a 135b synonym for fast"


def test_a_pinned_model_is_not_overridden_by_a_size_in_the_sentence():
    pinned = {"requested_model": "openrouter-byok:synthetic/design-lane"}
    assert not _explicit_heavy_requested(user_text=TEXT, source_context=pinned)
    assert _requested_heavy_marker(user_text=TEXT, source_context=pinned) is None


def test_a_pinned_heavy_model_is_still_heavy_by_its_own_size():
    pinned = {"requested_model": "qwen3:32b"}
    assert _explicit_heavy_requested(user_text="hello", source_context=pinned)


def test_without_a_pin_the_sentence_still_asks_for_a_size():
    for selection in ({}, {"requested_model": "auto"}):
        assert _explicit_heavy_requested(user_text="use the 70b model for this", source_context=selection)


def test_an_unmet_size_request_says_what_happened():
    blocked = SimpleNamespace(source="autopilot_blocked", details={"reason": "explicit_heavy_lane_unavailable"})
    hint = _unmet_size_request_hint(blocked, "use the 70b model for this")
    assert "70B model" in hint and "no model that size is set up here" in hint
    other = SimpleNamespace(source="autopilot_blocked", details={"reason": "no_ranked_provider"})
    assert _unmet_size_request_hint(other, "use the 70b model") == ""
