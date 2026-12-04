"""A paid answer the privacy boundary stopped before sending holds no money.

Measured 2026-12-04 on an owner's install: 13 paid turns from a chat bridge were stopped with "This
request needs your review before it goes to a cloud model ... Nothing was sent", and at the same
13 seconds the spend ledger moved 13 reservations to "billing ambiguous", each held at its full
$0.25 per-answer limit: $3.25 of a $5.00 day counted while $0.0009 had been charged. The router
treated every failed call as possibly billed.

This drives the real chain below the router: a real spend-ledger reservation, the provider
gateway's real seal (which runs the real disclosure boundary), and the router's own choice of how
the failed call ends, then the real release. A request stopped before it ever passed the boundary
is handed back; a call that passed the boundary once (an attempt that may have been sent) keeps
its hold even when a later attempt is refused.
"""
from __future__ import annotations

import pytest

from core import model_spend_ledger as ml
from core.disclosure import wire
from core.disclosure.sources import SourceCatalog
from core.paid_call_reservation import release_owner_pick_paid_call
from core.provider_invocation_gateway import DirectProviderRequest, seal_provider_invocation
from core.remote_fetch_policy import remote_fetch_policy_scope

URL = "https://cloud-model.invalid/v1/chat/completions"
LIMITS = ml.SpendLimits(per_call_usd=0.25, per_task_usd=5, daily_usd=5, monthly_usd=25)


@pytest.fixture
def home(tmp_path, monkeypatch):
    from storage.db import configure_default_db_path

    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "home"))
    configure_default_db_path(tmp_path / "data" / "ledger.db")
    monkeypatch.setattr("core.cloud_transport._operator_cloud_network_allowed", lambda: True)
    yield
    wire.close_chat("hold-chat")
    configure_default_db_path(None)


class _Authorization:
    def __init__(self, model_call_id: str) -> None:
        self.model_call_id = model_call_id


def _seal(model_call_id: str, *, sensitive: bool, attempt: int = 0) -> BaseException | None:
    catalog = SourceCatalog()
    catalog.add("When did the tomatoes go in?", "conversation", "*")
    turn = f"turn-{model_call_id}-{attempt}"
    request = DirectProviderRequest(trace_id=turn, context={},
                                    metadata={"_disclosure_sensitive": True} if sensitive else {},
                                    max_output_tokens=10, model_call_id=model_call_id)
    bound = {"chat_id": "hold-chat", "request_id": turn, "_disclosure_sources": catalog}
    try:
        with remote_fetch_policy_scope(bound):
            seal_provider_invocation(request=request, provider_id="openrouter-byok:z-ai/model", model_id="z-ai/model",
                                     operation="chat", destination_url=URL, cloud_destination=True,
                                     payload={"model": "z-ai/model", "messages": [{"role": "user", "content": "When did the tomatoes go in?"}]})
    except Exception as exc:  # the boundary's own refusal, as the adapter would raise it
        return exc
    return None


def _end(model_call_id: str, exc: BaseException) -> ml.SpendReservation:
    from core.memory_first_router import _paid_failure_release_reason

    release_owner_pick_paid_call(_Authorization(model_call_id), reason=_paid_failure_release_reason(exc, _Authorization(model_call_id)))
    return ml.get_spend_reservation(model_call_id)


def test_a_call_stopped_for_review_hands_its_hold_back(home):
    ml.reserve_spend(model_call_id="mc-unsent", task_id="t1", subtask_id="s", model_id="z-ai/model", maximum_usd=0.25, limits=LIMITS)
    refused = _seal("mc-unsent", sensitive=True)
    assert isinstance(refused, wire.DisclosurePreviewNeeded), refused
    assert "Nothing was sent" in str(refused.preview.get("detail")) or refused.preview.get("approve_at") == "chat_page"
    ended = _end("mc-unsent", refused)
    assert ended.status not in {"reserved", "billing_ambiguous"} and ended.reserved_usd == 0, ended
    assert ml.spend_totals()["today"]["held_usd"] == 0


def test_a_call_that_passed_the_boundary_once_keeps_its_hold(home):
    ml.reserve_spend(model_call_id="mc-sent", task_id="t2", subtask_id="s", model_id="z-ai/model", maximum_usd=0.25, limits=LIMITS)
    assert _seal("mc-sent", sensitive=False) is None  # cleared to leave: this attempt may have been billed
    refused = _seal("mc-sent", sensitive=True, attempt=1)  # a retry that the boundary stops
    assert isinstance(refused, wire.DisclosureRefused), refused
    ended = _end("mc-sent", refused)
    assert ended.status == "billing_ambiguous" and ended.reserved_usd == pytest.approx(0.25), ended


def test_any_other_failure_keeps_its_hold(home):
    ml.reserve_spend(model_call_id="mc-timeout", task_id="t3", subtask_id="s", model_id="z-ai/model", maximum_usd=0.25, limits=LIMITS)
    ended = _end("mc-timeout", TimeoutError("read timed out"))
    assert ended.status == "billing_ambiguous", ended
