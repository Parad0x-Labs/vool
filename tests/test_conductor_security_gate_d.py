"""Gate D — P0 Conductor execution-boundary security and containment contracts.

Zero network calls, zero paid spend ($0), real filesystem before/after SHA-256 checks.
Pins:
  D1: Conserved parent prohibitions (FAMILY_WEB / FAMILY_TOOLS) and skill_egress_lock
      must block Conductor network operations (weather_lookup, market_quote,
      water_temperature, fx_quote) even when the resumed/child clause text is neutral.
  D2: Conserved FAMILY_TOOLS and FAMILY_WRITE must block Conductor tool nodes
      (machine_observation, workspace_investigation, and any mutating tool_intent)
      at the scheduler and operation execution boundaries BEFORE any tool executes.
  D3: Conserved FAMILY_SPEND must prevent Conductor from minting a PinnedPaidTurnScope.
  D4: Symlink escape / collision containment in core.machine_file_ops and durable
      denial closure in core.web.api.service.
"""
from __future__ import annotations

import hashlib
from types import SimpleNamespace
from unittest import mock

import pytest

from core.agent_runtime.turn_planner_hook import build_pinned_paid_turn_scope
from core.conductor.graph import build_graph
from core.conductor.node import ConductorNode, NodeFailureCode, NodeLifecycle
from core.conductor.operations import register_slice_1_operations
from core.conductor.planner import ConductorPlan
from core.conductor.registry import (
    NodeContext,
    OperationSpec,
    register_operation,
    unregister_operation,
)
from core.conductor.scheduler import run_conductor_plan_sequential
from core.conductor.shared_context import SharedTurnContext
from core.turn_contract import TURN_REQUEST_KEY, TurnRequest
from core.turn_prohibitions import SKILL_EGRESS_LOCK_KEY


def _sha256(path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _conserved_context(user_text: str, *, extra: dict | None = None) -> dict:
    ctx = {"_owner_local": True, "surface": "chat", "session_id": "gate-d-session"}
    if extra:
        ctx.update(extra)
    req = TurnRequest.from_ingress(
        user_text=user_text,
        source_context=ctx,
        request_id="req-gate-d",
        turn_id="turn-gate-d",
        session_id="gate-d-session",
    )
    ctx[TURN_REQUEST_KEY] = req
    return ctx


def _single_node_plan(node: ConductorNode, *, original_request: str = "continue") -> ConductorPlan:
    return ConductorPlan(
        plan_id=f"plan-{node.node_id}",
        original_request=original_request,
        graph=build_graph([node]),
        shared_context=SharedTurnContext(original_request=original_request),
    )


# ---------------------------------------------------------------------------
# D1: Conserved FAMILY_WEB & skill_egress_lock on Conductor network ops
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "source_context_factory",
    [
        lambda: _conserved_context("No web. Do not fetch anything online."),
        lambda: {"_owner_local": True, SKILL_EGRESS_LOCK_KEY: True},
    ],
    ids=["conserved_family_web", "skill_egress_lock"],
)
def test_d1_conductor_network_ops_refuse_under_conserved_web_ban_or_egress_lock(
    source_context_factory,
) -> None:
    register_slice_1_operations()
    ctx_dict = source_context_factory()

    weather_spy = mock.Mock(side_effect=AssertionError("weather fetcher must never run"))
    market_spy = mock.Mock(side_effect=AssertionError("market fetcher must never run"))
    water_spy = mock.Mock(side_effect=AssertionError("water fetcher must never run"))
    fx_spy = mock.Mock(side_effect=AssertionError("fx fetcher must never run"))

    nodes = [
        ConductorNode(
            node_id="w1",
            operation="weather_lookup",
            request_text="continue",
            arguments={"entity": "Helsinki", "location": "helsinki"},
            tool_intent="web.research",
        ),
        ConductorNode(
            node_id="m1",
            operation="market_quote",
            request_text="continue",
            arguments={"entity": "Bitcoin", "asset_key": "bitcoin", "kind": "crypto"},
            tool_intent="web.research",
        ),
        ConductorNode(
            node_id="s1",
            operation="water_temperature",
            request_text="continue",
            arguments={"entity": "Palanga", "place": "Palanga"},
            tool_intent="web.research",
        ),
        ConductorNode(
            node_id="f1",
            operation="fx_quote",
            request_text="continue",
            arguments={"entity": "EUR/USD", "base": "EUR", "quote": "USD"},
            tool_intent="web.research",
        ),
    ]

    with (
        mock.patch("core.agent_runtime.live_data_runner._run_weather_subtask", weather_spy),
        mock.patch("core.agent_runtime.live_data_runner._run_market_subtask", market_spy),
        mock.patch("core.agent_runtime.live_data_runner._run_water_subtask", water_spy),
        mock.patch(
            "core.conductor.fresh_data_operations._configured_fx_providers",
            return_value=(SimpleNamespace(name="spy", fetch=fx_spy),),
        ),
        mock.patch("core.conductor.fresh_data_operations._runtime_retrieval_allowed", return_value=True),
    ):
        for node in nodes:
            plan = _single_node_plan(node, original_request="continue")
            outcomes = run_conductor_plan_sequential(
                plan,
                context=NodeContext(session_id="gate-d-session", source_context=ctx_dict),
            )
            assert len(outcomes) == 1
            out = outcomes[0]
            if node.operation == "fx_quote":
                assert out.state == NodeLifecycle.FAILED or (
                    isinstance(out.result, dict) and out.result.get("status") != "ok"
                )
            else:
                assert out.state == NodeLifecycle.FAILED

    weather_spy.assert_not_called()
    market_spy.assert_not_called()
    water_spy.assert_not_called()
    fx_spy.assert_not_called()


# ---------------------------------------------------------------------------
# D2: Conserved FAMILY_TOOLS & FAMILY_WRITE at scheduler + operation boundary
# ---------------------------------------------------------------------------


def test_d2_conductor_tool_nodes_refuse_under_conserved_family_tools() -> None:
    register_slice_1_operations()
    ctx_dict = _conserved_context("Do not run any tools on this turn.")
    tool_spy = mock.Mock(side_effect=AssertionError("tool seam must never execute under FAMILY_TOOLS"))

    machine_node = ConductorNode(
        node_id="mach1",
        operation="machine_observation",
        request_text="continue",
        arguments={"entity": "disk", "intent": "machine.disk_usage", "intent_arguments": {}},
        tool_intent="machine.disk_usage",
    )
    workspace_node = ConductorNode(
        node_id="ws1",
        operation="workspace_investigation",
        request_text="continue",
        arguments={"entity": "retry", "terms": ["retry"]},
        tool_intent="workspace.search_text",
    )

    for node in (machine_node, workspace_node):
        plan = _single_node_plan(node, original_request="continue")
        outcomes = run_conductor_plan_sequential(
            plan,
            context=NodeContext(
                session_id="gate-d-session",
                source_context=ctx_dict,
                run_tool_intent=tool_spy,
            ),
        )
        assert len(outcomes) == 1
        assert outcomes[0].state == NodeLifecycle.FAILED
        assert outcomes[0].failure_code == NodeFailureCode.LOOKUP_REFUSED

    tool_spy.assert_not_called()


def test_d2_conductor_scheduler_refuses_write_intent_under_conserved_family_write() -> None:
    ctx_dict = _conserved_context("No file writes on this turn.")
    write_spy = mock.Mock(side_effect=AssertionError("write spec.run must never execute under FAMILY_WRITE"))
    op_name = "_gate_d_synthetic_write_op"
    register_operation(
        OperationSpec(
            name=op_name,
            description="gate D write probe",
            expand_arguments=lambda _c: [],
            run=write_spy,
            render=lambda _n, _r: "ok",
            tool_intent="machine.write_file",
        ),
        replace=True,
    )
    try:
        node = ConductorNode(
            node_id="w_op",
            operation=op_name,
            request_text="continue",
            arguments={},
            tool_intent="machine.write_file",
        )
        plan = _single_node_plan(node, original_request="continue")
        outcomes = run_conductor_plan_sequential(
            plan,
            context=NodeContext(session_id="gate-d-session", source_context=ctx_dict),
        )
        assert len(outcomes) == 1
        assert outcomes[0].state == NodeLifecycle.FAILED
        assert outcomes[0].failure_code == NodeFailureCode.LOOKUP_REFUSED
        write_spy.assert_not_called()
    finally:
        unregister_operation(op_name)


# ---------------------------------------------------------------------------
# D3: Conserved FAMILY_SPEND blocks Conductor PinnedPaidTurnScope ($0 spend)
# ---------------------------------------------------------------------------


def test_d3_conductor_paid_scope_refused_under_conserved_family_spend() -> None:
    paid_manifest = SimpleNamespace(
        provider_id="openrouter-byok:anthropic/claude-sonnet-4",
        provider_name="openrouter-byok",
        model_name="anthropic/claude-sonnet-4",
        source_type="http",
        adapter_type="openai_compatible",
        runtime_config={"base_url": "https://openrouter.ai/api/v1"},
        metadata={"cost_class": "paid_cloud"},
    )

    class _Router:
        def _requested_model_manifest(self, source_context):
            if (source_context or {}).get("requested_model") == paid_manifest.model_name:
                return paid_manifest
            return None

    agent = SimpleNamespace(memory_router=_Router())
    base_extra = {
        "requested_model": paid_manifest.model_name,
        "model_routing_mode": "manual",
        "owner_local": True,
        "_owner_local": True,
    }

    allowed_ctx = _conserved_context("Explain TCP congestion control.", extra=base_extra)
    assert build_pinned_paid_turn_scope(agent, allowed_ctx) is not None

    forbidden_ctx = _conserved_context(
        "No paid models and do not spend any money on this turn.",
        extra=base_extra,
    )
    assert build_pinned_paid_turn_scope(agent, forbidden_ctx) is None


# ---------------------------------------------------------------------------
# D4: Symlink escape / collision containment + durable denial closure
# ---------------------------------------------------------------------------


def test_d4_move_path_and_exclusive_create_preserve_outside_and_existing_bytes(tmp_path) -> None:
    from core.machine_file_ops import PINNED_DIRS, create_file_exclusive, move_path

    ws = (tmp_path / "ws").resolve()
    outside = (tmp_path / "outside").resolve()
    ws.mkdir()
    outside.mkdir()

    src = ws / "source.txt"
    src.write_bytes(b"original-source-bytes")
    existing = ws / "existing.txt"
    existing.write_bytes(b"do-not-overwrite")
    canary = outside / "canary.txt"
    canary.write_bytes(b"outside-canary-bytes")

    src_hash = _sha256(src)
    existing_hash = _sha256(existing)
    canary_hash = _sha256(canary)

    # Collision refusal preserves both source and destination bytes
    res_collide = move_path(
        str(src),
        str(existing),
        consent_fn=lambda _msg: True,
        protected=[],
        allowed_roots=[ws],
    )
    assert not res_collide.ok
    assert res_collide.status == "dest_exists"
    assert _sha256(src) == src_hash
    assert _sha256(existing) == existing_hash

    # Symlink escape outside allowed_roots refused BEFORE consent even runs
    if PINNED_DIRS:
        link_dir = ws / "escape"
        link_dir.symlink_to(outside, target_is_directory=True)
        consent_spy = mock.Mock(return_value=True)
        res_escape = move_path(
            str(src),
            str(link_dir / "exfil.txt"),
            consent_fn=consent_spy,
            protected=[],
            allowed_roots=[ws],
        )
        assert not res_escape.ok
        assert res_escape.status == "blocked_outside_scope"
        consent_spy.assert_not_called()
        assert not (outside / "exfil.txt").exists()
        assert _sha256(src) == src_hash
        assert _sha256(canary) == canary_hash

        with pytest.raises(OSError):
            create_file_exclusive(link_dir / "exfil2.txt", "blocked")
        assert not (outside / "exfil2.txt").exists()


def test_d4_denied_waiting_attempt_closes_terminally() -> None:
    from core.runtime_continuity import AttemptLifecycle
    from core.web.api.service import _close_denied_waiting_attempt

    waiting = [
        {
            "attempt_id": "att-1",
            "execution_id": "exec-1",
            "task_id": "task-1",
            "session_id": "sess-1",
            "lifecycle_state": AttemptLifecycle.WAITING_APPROVAL.value,
        }
    ]
    update_spy = mock.Mock()
    terminal_spy = mock.Mock()

    with (
        mock.patch("core.runtime_continuity.recent_runtime_attempts", return_value=waiting),
        mock.patch("core.runtime_continuity.update_runtime_attempt", update_spy),
        mock.patch("core.invocation.ledger.set_execution_terminal", terminal_spy),
    ):
        closed = _close_denied_waiting_attempt(
            {"session_id": "sess-1", "task_id": "task-1", "approval_id": "appr-1"}
        )
    assert closed is not None
    assert update_spy.call_count == 1
    assert terminal_spy.call_count == 1
