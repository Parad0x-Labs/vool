"""A paid pin's hold never outlives its provider task when nothing was sent under it.

Measured 2026-12-03 on an owner's install: a turn pinned to a paid model reserved $0.25, the free
cloud route then answered it (its signed route receipt names the free model), and the pin's
reservation stayed "reserved" a day later, counted against the day and the month. The exit that
returned the free answer (``return cloud_decision`` after ``_try_free_cloud_boost``) was one of
several that did not hand the reservation back.

The guard sits around the whole provider task, so it covers every exit. This drives it with the
real spend ledger and the real release path; the inner task stands in for the routing that ends
with another lane answering, or with an error, after the pin was reserved.
"""
from __future__ import annotations

import pytest

from core import model_spend_ledger as ml
from core.memory_first_router import MemoryFirstRouter

LIMITS = ml.SpendLimits(per_call_usd=0.25, per_task_usd=5, daily_usd=5, monthly_usd=25)


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    from storage.db import configure_default_db_path

    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "home"))
    configure_default_db_path(tmp_path / "data" / "ledger.db")
    yield
    configure_default_db_path(None)


class _Authorization:
    def __init__(self, model_call_id: str) -> None:
        self.model_call_id = model_call_id


def _router(inner):
    """The real guard around the real method's place: the routing body is the scenario's stand-in."""
    from core.memory_first_router import _closes_unused_pin_holds

    class _Router(MemoryFirstRouter):
        _execute_provider_task = _closes_unused_pin_holds(lambda self, **kwargs: inner(**kwargs))

    return _Router.__new__(_Router)


def test_a_pin_reserved_then_answered_by_another_lane_is_handed_back(ledger):
    def answered_elsewhere(*, _opened_paid_calls, **_):
        ml.reserve_spend(model_call_id="mc-pin", task_id="t1", subtask_id="s", model_id="z-ai/model", maximum_usd=0.25, limits=LIMITS)
        _opened_paid_calls.append(_Authorization("mc-pin"))
        return "free cloud answer"

    assert _router(answered_elsewhere)._execute_provider_task(source_context={}) == "free cloud answer"
    row = ml.get_spend_reservation("mc-pin")
    assert row.status not in {"reserved", "billing_ambiguous"} and row.reserved_usd == 0, row
    assert ml.spend_totals()["today"]["held_usd"] == 0


def test_an_exit_by_error_hands_it_back_too(ledger):
    def fails(*, _opened_paid_calls, **_):
        ml.reserve_spend(model_call_id="mc-err", task_id="t2", subtask_id="s", model_id="z-ai/model", maximum_usd=0.25, limits=LIMITS)
        _opened_paid_calls.append(_Authorization("mc-err"))
        raise RuntimeError("routing failed before any call")

    with pytest.raises(RuntimeError):
        _router(fails)._execute_provider_task(source_context={})
    assert ml.get_spend_reservation("mc-err").status not in {"reserved", "billing_ambiguous"}


def test_a_call_the_pin_already_ended_is_left_as_it_ended(ledger):
    def possibly_billed(*, _opened_paid_calls, **_):
        ml.reserve_spend(model_call_id="mc-held", task_id="t3", subtask_id="s", model_id="z-ai/model", maximum_usd=0.25, limits=LIMITS)
        _opened_paid_calls.append(_Authorization("mc-held"))
        ml.settle_spend("mc-held", actual_usd=0.0, billing_ambiguous=True)  # the adapter's own terminal
        return "failed"

    _router(possibly_billed)._execute_provider_task(source_context={})
    row = ml.get_spend_reservation("mc-held")
    assert row.status == "billing_ambiguous" and row.reserved_usd == pytest.approx(0.25), row
