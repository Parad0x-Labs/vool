"""A live lookup the door refuses reads as the setting the person chose, never an internal fault.

Real app, 2026-12-01, fresh profile with Web lookups off: "Give me a short rundown of the
Antarctic Treaty. And what's the weather like in Lisbon right now?" planned a weather node, the
web switch refused it before any fetch, `_weather_run` re-raised the refusal as a ValueError, and
the person read "the runtime hit an internal fault while working on this (missing: condition,
temperature_c)". The wording below is written for this file.
"""
from __future__ import annotations

import json

import pytest

from core import policy_engine, runtime_paths
from core.conductor.compose import reason_for_outcome
from core.conductor.node import ConductorNode, NodeFailureCode, NodeLifecycle
from core.conductor.planner import plan_conductor_turn
from core.conductor.registry import NodeContext
from core.conductor.scheduler import run_conductor_plan
from tests.conductor_product import compose_product


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "home"))
    runtime_paths.configure_runtime_home(tmp_path / "home")
    yield
    runtime_paths.configure_runtime_home(None)


@pytest.fixture
def web_off(monkeypatch):
    monkeypatch.setattr(policy_engine, "allow_web_fallback", lambda: False)
    monkeypatch.setattr("core.remote_fetch_policy.local_only_active", lambda *a, **k: False)


def _no_fetch(*_a, **_k):
    raise AssertionError("a refused lookup must never reach the provider")


def _run(text, reply, monkeypatch):
    monkeypatch.setattr("tools.web.web_research.structured_weather_lookup", _no_fetch)
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: json.dumps(reply), plan_id="weboff")
    assert plan is not None
    outcomes = run_conductor_plan(plan, context=NodeContext(run_generation=lambda _s, _p: "Done."))
    return outcomes, compose_product(plan, outcomes)


def test_a_weather_ask_with_web_lookups_off_names_the_switch(web_off, monkeypatch):
    text = "Tell me what a quasar is, and how cold is it in Bergen at the moment?"
    reply = [
        {"request": "Tell me what a quasar is", "operation": "factual_explanation", "depends_on": []},
        {"request": "how cold is it in Bergen at the moment?", "operation": "weather_lookup", "depends_on": []},
    ]
    outcomes, composed = _run(text, reply, monkeypatch)
    weather = next(o for o in outcomes if o.node.operation == "weather_lookup")
    assert weather.state is NodeLifecycle.FAILED
    assert weather.failure_code is NodeFailureCode.LOOKUP_REFUSED
    assert reason_for_outcome(weather) == "Web lookups are off; turn them on in Settings > Privacy & Permissions"
    assert "Web lookups are off" in composed.text, composed.text
    assert "internal fault" not in composed.text, composed.text
    assert "missing:" not in composed.text, composed.text


def test_a_price_ask_with_web_lookups_off_names_the_switch(web_off, monkeypatch):
    monkeypatch.setattr("tools.web.web_research._market_quote_fallback_multi", _no_fetch)
    monkeypatch.setattr("tools.web.web_research._crypto_price_fallback_multi", _no_fetch)
    text = "Where is the gold price sitting today, and separately what is 46 x 12?"
    reply = [
        {"request": "Where is the gold price sitting today", "operation": "market_quote", "depends_on": []},
        {"request": "what is 46 x 12?", "operation": "calculation", "depends_on": []},
    ]
    outcomes, composed = _run(text, reply, monkeypatch)
    quote = next(o for o in outcomes if o.node.operation == "market_quote")
    assert quote.failure_code is NodeFailureCode.LOOKUP_REFUSED
    assert "Web lookups are off" in composed.text, composed.text
    assert "could not be reached" not in composed.text, composed.text


def test_the_door_refusal_is_filed_by_type_not_by_its_text(monkeypatch):
    from core.conductor import scheduler
    from core.conductor.registry import OperationSpec
    from core.remote_fetch_policy import LOCAL_ONLY_EGRESS_DENIAL, PrivateWebDownError, RemoteFetchRefusedError

    for raised, expected in (
        (RemoteFetchRefusedError(LOCAL_ONLY_EGRESS_DENIAL), None),
        (PrivateWebDownError("Private web is on, and its route is down right now."),
         "Private web is on, and its route is down right now."),
        (RemoteFetchRefusedError("no active turn or background effect ledger"),
         "this turn is not allowed to go online"),
    ):
        def run(_node, _ctx, exc=raised):
            raise exc

        spec = OperationSpec(name="probe_lookup", description="probe", expand_arguments=lambda _c: [],
                             run=run, render=lambda *_: "")
        monkeypatch.setattr(scheduler, "operation_spec", lambda _name, spec=spec: spec)
        node = ConductorNode(node_id="n1", operation="probe_lookup", request_text="probe")
        outcome = scheduler._run_one(node, NodeContext(), plan_id="p", queued_at=0.0, queued_at_iso="")
        assert outcome.failure_code is NodeFailureCode.LOOKUP_REFUSED
        reason = reason_for_outcome(outcome)
        assert "ledger" not in reason and "Error" not in reason
        if expected is not None:
            assert reason == expected


def test_a_lookup_that_raised_does_not_list_every_field_as_missing(monkeypatch):
    # Web on, and the provider gave nothing back: the node raised, it never returned a short
    # result, so "(missing: condition, temperature_c)" would misname what happened.
    monkeypatch.setattr(policy_engine, "allow_web_fallback", lambda: True)
    text = "Explain what a monsoon is, and is it raining in Porto right now?"
    reply = [
        {"request": "Explain what a monsoon is", "operation": "factual_explanation", "depends_on": []},
        {"request": "is it raining in Porto right now?", "operation": "weather_lookup", "depends_on": []},
    ]
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: json.dumps(reply), plan_id="short")
    monkeypatch.setattr("tools.web.web_research.structured_weather_lookup", lambda *_a, **_k: None)
    outcomes = run_conductor_plan(plan, context=NodeContext(run_generation=lambda _s, _p: "Done."))
    weather = next(o for o in outcomes if o.node.operation == "weather_lookup")
    assert weather.failure_code is NodeFailureCode.NODE_EXCEPTION
    assert "missing:" not in compose_product(plan, outcomes).text
