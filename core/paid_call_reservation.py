"""
core/paid_call_reservation.py
=============================
The server-side paid-call reservation: the ONE place a paid cloud lane becomes executable.

Background
----------
:mod:`core.memory_first_router` refuses every paid-cloud manifest unless ``source_context``
carries an ``authorized_paid_call`` — a :class:`core.model_orchestration.AuthorizedPaidCall`
holding a real spend-ledger reservation. That key is in
:data:`core.request_trust.RESERVED_TRUST_KEYS`, so it is stripped from every inbound HTTP body
and can never arrive over the wire. Nothing in production built one, so the paid lane was
unreachable: a user could add a key, pick ``claude-*``, and the turn silently fell back to local.

This module builds that reservation, server-side, from server-held state ONLY:

* the manifest the explicit pick resolved to **in this process's own registry** (the caller
  supplies a model *name*, which is not a trust claim — it is looked up, and a name that
  resolves to nothing, or to a non-paid lane, produces no reservation),
* the server-stamped ``_owner_local`` flag (:func:`core.request_trust.request_is_owner_local`),
  derived from the real TCP peer, never from a body field,
* the persisted cloud-escalation daily cap and the spend ledger.

What it deliberately does NOT authorize
---------------------------------------
* **Auto fallback.** ``manifest`` is passed only for an EXPLICIT paid-cloud pick. A turn that
  merely became eligible for a paid fallback gets ``None`` here, so it can never reach a paid
  provider regardless of the escalation policy mode.
* **Non-owner surfaces.** A channel message or a request from a non-loopback peer is refused.
* **Verified-free models.** A catalog-priced-at-zero OpenRouter model needs no reservation and
  must not consume the paid cap, so it is refused a reservation and routes on the free lane.
* **Internal utility calls.** The pick authorizes the answer lane, not every tool-intent
  classification the turn makes internally.

Monetary limits bind at reservation. Historical daily call counts remain usage statistics;
legacy ``daily_cap`` values do not restrict either manual or automatic calls.
"""
from __future__ import annotations

import logging
import math
import uuid
from dataclasses import replace
from pathlib import Path
from threading import Lock
from typing import Any

logger = logging.getLogger("vool.paid_call_reservation")

# Per-call / per-task / per-day / per-month USD ceilings for an owner-picked paid call, enforced
# by the spend ledger (core.model_spend_ledger.reserve_spend) on top of the escalation call-count
# cap. Overridable through policy, but never unbounded: a non-positive value in the store falls
# back to the default rather than disabling the ceiling (reserve_spend treats cap<=0 as "refuse").
_DEFAULT_PER_CALL_USD = 0.25
_DEFAULT_PER_TASK_USD = 1.00
_DEFAULT_DAILY_USD = 5.00
_DEFAULT_MONTHLY_USD = 25.00

_POLICY_PREFIX = "model_orchestration.paid_call"
_TERMINAL_PAID_GENERATION_ROLES = frozenset(
    {"answer_generation", "conductor_generation", "audit_step", "tool_intent", "clean_loop_step"}
)
# Roles whose reservations this module emits spend receipts for, with the words the receipt uses.
# The conductor has its own owner. An audit step keeps the answer-generation wording it always had.
_RECEIPT_ROLES = {
    "answer_generation": "answer generation",
    "audit_step": "answer generation",
    "tool_intent": "tool selection",
    # A clean-loop step on the owner's paid cloud model writes (part of) the answer, one call a step.
    "clean_loop_step": "answer generation",
}
_GENERATION_KIND = {
    "conductor_generation": "conductor",
    "audit_step": "audit",
    "tool_intent": "tool_selection",
    "clean_loop_step": "clean_loop",
}


def _positive_policy_float(key: str, default: float) -> float:
    from core import policy_engine

    try:
        value = float(policy_engine.get(f"{_POLICY_PREFIX}_{key}", default))
    except (TypeError, ValueError):
        return default
    # "inf" and "nan" parse as floats: an infinite cap would lift every paid-model ceiling, and a NaN cap
    # compares false against any total. Neither is a ceiling, so both read as the default.
    return value if math.isfinite(value) and value > 0 else default


def _daily_call_cap() -> int | None:
    """No call-count quota. An unreadable policy still fails closed until repaired.

    Legacy daily_cap values are retained for compatibility but no longer limit paid calls.
    Per-call, task, daily and monthly monetary reservations remain enforced in the ledger.
    """
    from core import cloud_escalation_policy

    if cloud_escalation_policy.counter_store_is_corrupt():
        logger.warning("cloud policy unreadable; refusing paid picks until it is fixed")
        return 0
    return None


def spend_limits() -> Any:
    """Monetary ceilings enforced together in the spend reservation transaction.

    A limit the person set in Settings (core.ai_spend) wins over the policy default; a missing or
    damaged one falls back to the default, never to no limit. One task may always hold at least one
    answer: a per-answer limit above the task ceiling raises the task ceiling to match, or the
    per-answer setting could never be used.
    """
    from core.model_spend_ledger import SpendLimits

    try:
        from core.ai_spend import person_limits

        mine = person_limits()
    except Exception:
        mine = {}
    per_call = float(mine.get("per_call") or _positive_policy_float("per_call_max_usd", _DEFAULT_PER_CALL_USD))
    per_task = _positive_policy_float("per_task_max_usd", _DEFAULT_PER_TASK_USD)
    return SpendLimits(
        per_call_usd=per_call,
        per_task_usd=max(per_task, per_call) if "per_call" in mine else per_task,
        daily_usd=float(mine.get("daily") or _positive_policy_float("daily_max_usd", _DEFAULT_DAILY_USD)),
        monthly_usd=float(mine.get("monthly") or _positive_policy_float("monthly_max_usd", _DEFAULT_MONTHLY_USD)),
        daily_call_cap=_daily_call_cap(),
    )


def daily_call_cap_available() -> bool:
    """Legacy entry point: only unreadable policy blocks; call counts never do."""
    return _daily_call_cap() is None


def _workspace_roots(source_context: dict[str, Any] | None) -> tuple[str, ...]:
    context = source_context or {}
    for key in ("workspace_root", "workspace"):
        raw = str(context.get(key) or "").strip()
        if raw:
            try:
                if Path(raw).expanduser().is_dir():
                    return (raw,)
            except OSError:
                continue
    return (str(Path.cwd()),)


def _int_attr(holder: Any, name: str) -> int:
    """A positive int off the task or its wrapped request, else 0."""
    for source in (holder, getattr(holder, "request", None)):
        value = getattr(source, name, None) if source is not None else None
        if isinstance(value, int) and value > 0:
            return value
    return 0


def _reservation_ceiling_usd(
    *,
    provider_id: str,
    model_id: str,
    prompt_tokens: int,
    completion_tokens: int,
    limits: Any,
    provider_tool_allowance_usd: float = 0.0,
) -> float:
    """What this specific call could cost, for the reservation to hold against the caps.

    A flat per-call ceiling makes the daily cap bound the number of calls that can be reserved at
    once rather than the money they spend: measured at the shipped defaults, a $0.25 ceiling let
    twenty reservations stand under a $5.00 day while each settled near $1.08, for $21.60 of real
    spend. Reserving what the call is actually likely to cost is what makes the dollar cap bound
    dollars.

    The prompt is known before the call; the completion is not, so it is reserved at the model's
    own output limit. That over-reserves a short answer, which is the safe direction -- the excess
    is released at settlement, and a reservation that is too small is the failure being fixed.
    """
    from core.model_pricing import estimate_call_usd

    per_call_ceiling = float(getattr(limits, "per_call_usd", 0.25) or 0.25)
    prompt_tokens = max(0, int(prompt_tokens or 0))
    completion_tokens = max(0, int(completion_tokens or 0))
    if not prompt_tokens and not completion_tokens:
        # Nothing to size against: keep the configured per-call ceiling rather than guess low.
        return per_call_ceiling
    try:
        estimate = estimate_call_usd(
            provider_id=provider_id,
            model_id=model_id,
            prompt_tokens=prompt_tokens or 0,
            completion_tokens=completion_tokens or 0,
        )
    except Exception:
        return per_call_ceiling
    # A provider-side tool the call carries ("use the model's own tools": a web search run and
    # billed at the provider) is part of what the call may cost, so it is held too.
    projected = float(getattr(estimate, "usd", 0.0) or 0.0) + max(0.0, float(provider_tool_allowance_usd or 0.0))
    # Never reserve less than the configured ceiling: it is the floor of what a call may cost here,
    # and dropping below it would reintroduce the amplification this exists to remove.
    return max(per_call_ceiling, projected)


#: The ledger's USD cap refusals (core.model_spend_ledger.reserve_spend).
_USD_CAP_CODES = frozenset(
    {
        "per_call_spend_cap_exceeded",
        "per_task_spend_cap_exceeded",
        "daily_spend_cap_exceeded",
        "monthly_spend_cap_exceeded",
        "spend_cap_exceeded",
    }
)
#: A USD cap refused a hold that was sized at the unknown-price ceiling (no published price).
UNPRICED_MODEL_CAP_CODE = "model_price_unknown"


def _price_is_known(manifest: Any, model_id: str) -> bool:
    """Whether VOOL has a published price for the model (else it is held at the ceiling).

    Only a price list VOOL could read and that does not carry the model counts as "no published
    price". A list that is not on this computer yet (the OpenRouter catalog before its first fetch)
    says nothing about the model, so the ledger's own code stands."""
    try:
        from core.model_pricing import lookup_model_price, provider_slot

        provider_id = str(getattr(manifest, "provider_id", "") or "")
        if lookup_model_price(provider_id, model_id).known:
            return True
        if provider_slot(provider_id) == "openrouter":
            from core.openrouter_catalog import safe_all_models

            models, _age = safe_all_models(allow_network=False)
            return not models
        return False
    except Exception:  # pragma: no cover - defensive: keep the ledger's own code
        return True


#: The limit each of the ledger's USD cap refusals names.
_CAP_CODE_LIMIT = {
    "per_call_spend_cap_exceeded": "per_call_usd",
    "per_task_spend_cap_exceeded": "per_task_usd",
    "daily_spend_cap_exceeded": "daily_usd",
    "monthly_spend_cap_exceeded": "monthly_usd",
}


def _one_hold_alone_exceeds(code: str, sized_context: dict[str, Any], model_id: str) -> bool:
    """Whether this call's own hold is over the limit ``code`` names, with nothing else held or spent.

    False when it cannot be told (an unnamed limit, an unreadable policy): the ledger's code stands."""
    try:
        limits = spend_limits()
        limit = float(getattr(limits, _CAP_CODE_LIMIT[code]))
        hold = _reservation_ceiling_usd(
            provider_id=str(sized_context.get("paid_call_provider_id") or ""),
            model_id=model_id,
            prompt_tokens=int(sized_context.get("paid_call_prompt_tokens") or 0),
            completion_tokens=int(sized_context.get("paid_call_completion_tokens") or 0),
            limits=limits,
            provider_tool_allowance_usd=float(sized_context.get("paid_call_provider_tool_allowance_usd") or 0.0),
        )
    except Exception:
        return False
    return hold > limit


def reserve_owner_pick_paid_call(
    *,
    manifest: Any,
    task: Any,
    source_context: dict[str, Any] | None,
    task_kind: str = "",
    call_role: str = "",
    denial: dict[str, str] | None = None,
) -> Any | None:
    """Build a paid-call reservation for an EXPLICIT, OWNER-LOCAL pick of a paid cloud model.

    ``manifest`` must be the manifest the explicit pick resolved to against the server's own
    registry, or ``None`` when the turn was not explicitly pointed at a paid model. Returns an
    :class:`~core.model_orchestration.AuthorizedPaidCall` when — and only when — every gate below
    passes, else ``None`` (the caller then keeps the paid lane unreachable).

    ``denial`` is an optional out-dict: when a reservation is refused, ``denial["reason"]`` is set
    to the stable, non-secret code of the gate that actually rejected it (the spend ledger's own
    ``*_cap_exceeded`` code, ``not_owner_local``, ``cloud_policy_unreadable`` …), so a caller can
    name the real cause in the user-facing refusal instead of guessing it. Existing callers that do
    not pass ``denial`` are unaffected. The reason is NEVER derived by the caller re-running a
    policy check — it comes from the authority that refused, here.

    Nothing in ``source_context`` is trusted as an authorization: the only field read from it is
    the server-stamped owner-local flag plus inert identifiers (session/turn/subtask). A
    caller-supplied ``authorized_paid_call`` is never read, here or by the caller.
    """
    from core.model_selection_policy import is_verified_free_cloud_manifest, provider_cost_class
    from core.request_trust import request_is_owner_local, turn_may_use_owner_models

    def _refuse(reason: str) -> None:
        if denial is not None:
            denial["reason"] = reason
        return None

    if manifest is None:
        return _refuse("no_explicit_paid_pick")
    # Only the owner's own local session, or a paired phone the owner gave "paid services" on the
    # computer, may spend the owner's key. The spend caps below apply to both.
    if not turn_may_use_owner_models(source_context):
        return _refuse("not_owner_local")
    # A free lane needs no reservation and must not consume the paid cap.
    if provider_cost_class(manifest) != "paid_cloud" or is_verified_free_cloud_manifest(manifest):
        return _refuse("free_pin_needs_no_reservation")
    # A tool-selection round (task_kind "tool_intent") is the picked model choosing the tool for
    # the request the owner asked it to serve, so it reserves like the answer does, against the
    # same caps, under its own call role. Refusing it (the rule until 2026-10-05) left a turn with
    # a paid pin and no free tool lane with no tools at all: measured on the served daemon with
    # openai/gpt-4.1-mini pinned, 0 of 4 tool requests ran a tool. An unpinned turn never reaches
    # here with a manifest (``no_explicit_paid_pick`` above), so paid fallback is not widened.

    # A paired phone's calls are booked to that phone, and its own monthly cloud limit (set on the
    # computer) is checked in the same transaction as the computer's caps.
    spender, spender_monthly_usd = "", None
    if not request_is_owner_local(source_context):
        from core.request_trust import remote_turn_chat_app, remote_turn_device

        # A chat app the owner allowed cloud models for: booked to that app, under the same caps.
        device = remote_turn_device(source_context) or remote_turn_chat_app(source_context)
        if device is None:
            return _refuse("not_owner_local")
        spender = f"phone:{device['device_id']}"
        limit = device.get("cloud_monthly_usd")
        if limit is not None:
            if type(limit) not in (int, float) or not limit > 0:
                return _refuse("device_monthly_spend_cap_exceeded")
            spender_monthly_usd = float(limit)

    context = source_context or {}
    task_id = str(getattr(task, "task_id", "") or context.get("task_id") or "").strip()
    model_id = str(getattr(manifest, "model_name", "") or "").strip()
    if not task_id or not model_id:
        return _refuse("missing_turn_or_model_identity")

    if not daily_call_cap_available():
        logger.info("paid model pick refused: cloud policy unreadable")
        return _refuse("cloud_policy_unreadable")

    # Carry the call's own shape so the reservation can be sized to what THIS call may cost.
    # Sized here rather than inside _authorize because this is the only frame that holds both the
    # manifest and the task. The completion side is the LANE-RESOLVED ceiling — the same
    # `core.output_budget_policy.lane_resolved_output_tokens` the adapter resolves the wire
    # `max_tokens` from for this manifest — so the funds held before dispatch cover the ceiling
    # actually sent, never a number the answering lane has already widened past. (Measured
    # 2026-09-16: a catalog-declared reasoning model on the byok lane sent the prompt table's
    # un-reserved 240–520-token ceiling, spent it all reasoning, and returned empty content; the
    # repair widens that ceiling, and the reservation widens with it by construction, from the
    # same function, rather than trusting the two numbers to coincide.) The reservation itself
    # still refuses closed when the resolved projection exceeds the ledger caps.
    from core.output_budget_policy import lane_resolved_output_tokens

    asked_completion_tokens = _int_attr(task, "max_output_tokens")
    sized_context = dict(context)
    sized_context["paid_call_provider_id"] = str(getattr(manifest, "provider_id", "") or "")
    sized_context["paid_call_prompt_tokens"] = _int_attr(task, "prompt_tokens")
    sized_context["paid_call_completion_tokens"] = lane_resolved_output_tokens(
        manifest, base_tokens=asked_completion_tokens
    )
    from core.model_own_tools import provider_tool_reservation_allowance_usd

    sized_context["paid_call_provider_tool_allowance_usd"] = provider_tool_reservation_allowance_usd(
        manifest, source_context=context
    )

    try:
        authorization = _authorize(
            context=sized_context,
            task_id=task_id,
            model_id=model_id,
            local_model_id=str(context.get("local_model_id") or "local"),
            spender=spender,
            spender_monthly_usd=spender_monthly_usd,
        )
    except PermissionError as exc:
        # A ledger cap (per-call / per-task / daily / monthly USD) refused the reservation. The
        # ledger raises the exact cap code (e.g. ``per_task_spend_cap_exceeded``) as the message;
        # carry that verbatim so the caller names the real gate rather than a generic "denied".
        logger.info("paid model pick refused by spend cap: %s", exc)
        code = str(exc).strip() or "spend_cap_exceeded"
        if (
            code in _USD_CAP_CODES
            and not _price_is_known(manifest, model_id)
            and _one_hold_alone_exceeds(code, sized_context, model_id)
        ):
            # The hold was sized at the ceiling an unpriced model is charged at, and that one hold
            # is over the limit with nothing else held: the cap is not what the owner can fix, VOOL
            # does not know this model's price. Say that instead. A limit reached by what is already
            # held or spent keeps the ledger's own code.
            code = UNPRICED_MODEL_CAP_CODE
        return _refuse(code)
    except Exception as exc:  # pragma: no cover - defensive: never fail OPEN into a paid call
        logger.warning("paid model pick could not be reserved (%s); staying local", exc)
        return _refuse("reservation_unavailable")
    if authorization is not None:
        authorization = replace(
            authorization,
            provider_id=str(getattr(manifest, "provider_id", "") or ""),
        )
        _emit_answer_spend_receipt(
            "paid_call.reserved",
            authorization,
            source_context=source_context,
            call_role=call_role,
            provider_id=str(getattr(manifest, "provider_id", "") or ""),
        )
    return authorization


def _authorize(
    *,
    context: dict[str, Any],
    task_id: str,
    model_id: str,
    local_model_id: str,
    spender: str = "",
    spender_monthly_usd: float | None = None,
) -> Any | None:
    from core import cloud_escalation_policy
    from core.model_escalation_policy import EscalationReason, PaidModelMode, PaidModelPolicy
    from core.model_handoff_capsule import build_model_handoff_capsule
    from core.model_orchestration import ModelOrchestrator

    turn_id = str(context.get("turn_id") or "").strip() or f"turn-{uuid.uuid4().hex}"
    # One orchestration run per paid CALL. Runs are unique on (task, turn, subtask), and a turn can
    # now hold several paid calls of the owner's pick (tool-selection rounds, then the answer):
    # with one fixed subtask id the second reservation in a turn failed on that constraint and the
    # call was refused (measured 2026-10-05: the answer after a successful tool round).
    subtask_id = str(context.get("subtask_id") or "").strip() or f"owner_explicit_model_pick:{uuid.uuid4().hex[:16]}"
    session_id = str(context.get("runtime_session_id") or context.get("session_id") or "local").strip() or "local"

    limits = replace(spend_limits(), spender=spender, spender_monthly_usd=spender_monthly_usd)
    hard_cap_usd = _reservation_ceiling_usd(
        provider_id=str(context.get("paid_call_provider_id") or ""),
        model_id=model_id,
        prompt_tokens=int(context.get("paid_call_prompt_tokens") or 0),
        completion_tokens=int(context.get("paid_call_completion_tokens") or 0),
        limits=limits,
        provider_tool_allowance_usd=float(context.get("paid_call_provider_tool_allowance_usd") or 0.0),
    )

    orchestrator = ModelOrchestrator()
    run_id = orchestrator.start_local(
        task_id=task_id,
        turn_id=turn_id,
        subtask_id=subtask_id,
        session_id=session_id,
        lane="local",
        model_id=local_model_id,
        reason="owner_explicit_paid_model_pick",
    )
    # An empty capsule: the reservation authorizes the lane, and the router sends the turn's own
    # request through the adapter. Nothing extra leaves the device because of this call.
    capsule = build_model_handoff_capsule(
        task_id=task_id,
        turn_id=turn_id,
        subtask_id=subtask_id,
        user_goal="Owner explicitly selected this cloud model for this turn.",
        blocked_subtask="",
        rules=(),
        plan_state=(),
        expected_output_schema={},
        forbidden_operations=(),
        verification_criteria=(),
        items=(),
        approved_workspace_roots=_workspace_roots(context),
    )
    escalation = orchestrator.evaluate_paid(
        run_id,
        capsule=capsule,
        local_model_id=local_model_id,
        model_id=model_id,
        reason=EscalationReason.USER_REQUESTED_PREMIUM,
        policy=PaidModelPolicy(
            # PINNED_MODEL + an explicit user approval source: this authorizes exactly the model
            # the owner picked and nothing else. The allowlist pins it a second time so a
            # mismatch between the pinned name and the manifest cannot slip through.
            mode=PaidModelMode.PINNED_MODEL,
            per_call_max_usd=hard_cap_usd,
            per_task_max_usd=float(limits.per_task_usd),
            daily_max_usd=float(limits.daily_usd),
            monthly_max_usd=float(limits.monthly_usd),
            model_allowlist=(model_id,),
            pinned_model=model_id,
        ),
        openrouter_configured=True,
        network_allowed=True,
        data_categories=(),
        estimated_low_usd=0.0,
        estimated_high_usd=hard_cap_usd,
        hard_cap_usd=hard_cap_usd,
        approval_source="user",
    )
    if not escalation.decision.allowed:
        return None
    authorization = orchestrator.authorize_paid(escalation, limits=limits, user_approved=True)
    if authorization is None:
        return None
    # Preserve historical usage statistics. Call counts do not grant or deny spend;
    # the ledger's monetary limits are the enforcement point.
    cloud_escalation_policy.record_escalation()
    return authorization


# Legacy per-process retry diagnostics. This tally is not spend authority: uncertain
# billing is held durably in model_spend_reservations, including across restarts.
_ATTEMPTS_LOCK = Lock()
_ATTEMPTS: dict[str, dict[str, float]] = {}


def _attempt_state(model_call_id: str) -> dict[str, float]:
    return _ATTEMPTS.setdefault(model_call_id, {"billed_usd": 0.0, "unpriced_attempts": 0.0})


def note_unbilled_paid_attempt(authorization: Any) -> None:
    """Record a diagnostic count of attempts with no priceable response."""
    model_call_id = str(getattr(authorization, "model_call_id", "") or "")
    if not model_call_id:
        return
    with _ATTEMPTS_LOCK:
        _attempt_state(model_call_id)["unpriced_attempts"] += 1.0


def attempt_charge_total(model_call_id: str, *, this_attempt_usd: float) -> float:
    """Legacy retry estimate for diagnostics; never a measured bill or settlement authority."""
    with _ATTEMPTS_LOCK:
        state = _attempt_state(str(model_call_id or ""))
        this_attempt = max(0.0, float(this_attempt_usd or 0.0))
        # Each unpriced prior attempt is charged at this attempt's cost -- the attempts multiplier
        # in core.model_pricing, applied to the attempts nobody could price directly.
        return round(state["billed_usd"] + this_attempt * (1.0 + state["unpriced_attempts"]), 8)


def forget_paid_attempts(model_call_id: str) -> None:
    """Drop the per-reservation attempt tally (the reservation is closed)."""
    with _ATTEMPTS_LOCK:
        _ATTEMPTS.pop(str(model_call_id or ""), None)
        _DISPATCH_STARTED.discard(str(model_call_id or ""))


# Paid calls whose request passed the privacy boundary and was handed to the wire at least once.
# From then on a later failure, even a refusal on a retry, cannot prove that nothing was billed.
_DISPATCH_STARTED: set[str] = set()


def note_paid_dispatch_started(model_call_id: str) -> None:
    """Record that this paid call's request was cleared to leave this computer (see the provider gateway)."""
    if model_call_id:
        with _ATTEMPTS_LOCK:
            _DISPATCH_STARTED.add(str(model_call_id))


def paid_dispatch_started(model_call_id: str) -> bool:
    with _ATTEMPTS_LOCK:
        return str(model_call_id or "") in _DISPATCH_STARTED


# Reservations this process moved to billing_ambiguous ahead of a same-call correction dispatch.
# That move is not the call's terminal: the receipt and the paid run's close are still owed, and
# whichever of settle/release ends the call next owns them exactly once.
_CORRECTION_HOLDS: set[str] = set()


def hold_paid_call_for_correction(authorization: Any) -> bool:
    """Keep the first attempt's possible charge held before a correction dispatch.

    The provider already replied, so that attempt may be billed; it is held as billing-ambiguous
    durably, before anything else is sent. Returns False (send nothing more) unless the held
    reservation moved from ``reserved`` to ``billing_ambiguous`` here.
    """
    model_call_id = str(getattr(authorization, "model_call_id", "") or "")
    if not model_call_id:
        return False
    from core.model_spend_ledger import get_spend_reservation, settle_spend

    before = get_spend_reservation(model_call_id)
    if before is None or str(before.status) != "reserved":
        return False
    terminal = settle_spend(model_call_id, actual_usd=None)
    if str(terminal.status) != "billing_ambiguous":
        return False
    with _ATTEMPTS_LOCK:
        _CORRECTION_HOLDS.add(model_call_id)
    return True


def _take_correction_hold(model_call_id: str) -> bool:
    with _ATTEMPTS_LOCK:
        if model_call_id in _CORRECTION_HOLDS:
            _CORRECTION_HOLDS.discard(model_call_id)
            return True
        return False


def settle_owner_pick_paid_call(
    authorization: Any,
    *,
    actual_usd: float | None,
    source_context: dict[str, Any] | None = None,
    call_role: str = "",
    invocation_id: str = "",
    cost_basis: str = "",
) -> None:
    """Record one priced response exactly once; retain the hold for missing usage or uncertain billing.

    ``invocation_id`` names the physical provider response (the router passes the id it mints once
    per response). The ledger records it with the money in one transaction, so the same response
    settled again books nothing, while a second physical call under a reservation that already
    closed (a paid retry) is still charged. A settlement that names no invocation on a closed
    reservation is recorded and flagged, because it cannot be told apart from a replay.

    A retry's usage cannot tell us what an earlier failed attempt cost. Keep that uncertainty
    durable instead of manufacturing a second charge from the successful attempt's price.
    """
    model_call_id = str(getattr(authorization, "model_call_id", "") or "")
    if not model_call_id:
        return
    invocation = str(invocation_id or "")
    settled = None
    try:
        from core.model_spend_ledger import get_spend_reservation, settle_spend

        before = get_spend_reservation(model_call_id)
        _take_correction_hold(model_call_id)
        ambiguous = before is not None and before.status == "billing_ambiguous"
        options: dict[str, Any] = {"billing_ambiguous": ambiguous}
        if cost_basis:
            options["cost_basis"] = str(cost_basis)
        if ambiguous or invocation:
            # The ledger re-reads the row inside its transaction: an earlier attempt that turned
            # the row ambiguous after the read above keeps its hold and its known charges.
            options["add_to_ambiguous"] = True
        if invocation:
            options["invocation_id"] = invocation
        settled = settle_spend(model_call_id, actual_usd=actual_usd, **options)
    except (ValueError, KeyError) as exc:
        # The reservation is closed (or was never written): book the response as a later charge.
        logger.info("paid call %s is not open for settlement (%r)", model_call_id, exc)
    except Exception as exc:  # pragma: no cover - metering must never break a turn
        # Nothing was committed: the reservation still holds its ceiling, which is the safe side.
        logger.warning("paid call %s not settled (%s)", model_call_id, exc)
        return
    if settled is None:
        # A historical closed (or missing) row: the response is real money and still has to enter
        # the ledger, keyed on its invocation so a replay books nothing.
        _post_supplemental_charge(authorization, usd=actual_usd, model_call_id=model_call_id, invocation_id=invocation)
        forget_paid_attempts(model_call_id)
        return
    forget_paid_attempts(model_call_id)
    if getattr(settled, "replayed", False):
        logger.info("paid call %s invocation %s already settled; nothing charged again", model_call_id, invocation)
        return
    # The money is committed above. A failure from here on is about evidence, never about the
    # charge, so it is logged and must not send the same response down the charge path again.
    try:
        _emit_answer_spend_receipt(
            "paid_call.billing_ambiguous" if settled.status == "billing_ambiguous" else "paid_call.settled",
            authorization,
            source_context=source_context,
            call_role=call_role,
            terminal=settled,
        )
        _terminalize_paid_generation_orchestration(
            authorization,
            succeeded=True,
            actual_usd=settled.actual_usd,
            billing_ambiguous=settled.status == "billing_ambiguous",
            call_role=call_role,
        )
    except Exception as exc:  # pragma: no cover - evidence must never break a turn
        logger.warning("paid call %s settled but its receipt was not written (%s)", model_call_id, exc)


def _post_supplemental_charge(
    authorization: Any, *, usd: float | None, model_call_id: str, invocation_id: str = ""
) -> bool:
    """Record an already-incurred charge against a reservation that is no longer open.

    The caps exist to refuse spend that has not happened yet. This money is a fait accompli, so
    the row is admitted regardless of the caps -- refusing to write it would leave the real charge
    invisible, which is the defect this whole path exists to close. Recording it is what makes the
    NEXT reservation see a larger day/month total and refuse. An unknown amount holds one call's
    ceiling instead of reading as free.
    """
    try:
        from core.model_spend_ledger import record_supplemental_charge

        escalation = getattr(authorization, "escalation", None)
        capsule = getattr(escalation, "capsule", None)
        task_id = str(getattr(capsule, "task_id", "") or "") or "unknown_task"
        hold = 0.0
        if usd is None:
            # The call's own approved ceiling, as reserved (the ledger row zeroes it on settlement),
            # and never less than the per-call floor.
            reservation = getattr(authorization, "reservation", None)
            ceiling = getattr(reservation, "reserved_usd", 0.0)
            numeric = isinstance(ceiling, (int, float)) and not isinstance(ceiling, bool) and not math.isnan(ceiling)
            hold = max(float(ceiling) if numeric else 0.0, float(spend_limits().per_call_usd))
        row = record_supplemental_charge(
            model_call_id,
            invocation_id=invocation_id,
            task_id=task_id,
            model_id=str(getattr(escalation, "model_id", "") or ""),
            actual_usd=usd,
            hold_usd=hold,
        )
        if row is None:
            return True  # nothing was spent; there is nothing to record
        if row.replayed:
            logger.info("paid retry %s for %s already recorded; nothing charged again", invocation_id, model_call_id)
        elif not invocation_id:
            logger.warning(
                "paid charge for %s recorded with no invocation id; flagged as a possible replay", model_call_id
            )
        else:
            logger.info("paid retry charge recorded for %s (%s)", model_call_id, row.status)
        return True
    except Exception as exc:  # pragma: no cover - metering must never break a turn
        logger.warning("paid retry charge for %s not recorded (%s)", model_call_id, exc)
        return False


def unverified_paid_charges() -> list[dict[str, Any]]:
    """Charges recorded with no invocation on a closed reservation: real money that may be a replay."""
    from core.model_spend_ledger import unverified_supplemental_charges

    return unverified_supplemental_charges()


def release_owner_pick_paid_call(
    authorization: Any,
    *,
    reason: str = "call_failed",
    source_context: dict[str, Any] | None = None,
    call_role: str = "",
) -> None:
    """Release a provably unsent call; keep uncertain post-dispatch billing held durably.

    A later preflight refusal cannot clear an earlier ambiguous hold. Only reconciliation
    with a known total can close it. The attempt tally is diagnostic, never budget authority.
    """
    model_call_id = str(getattr(authorization, "model_call_id", "") or "")
    if not model_call_id:
        return
    if str(reason or "") == "call_failed":
        note_unbilled_paid_attempt(authorization)
    else:
        forget_paid_attempts(model_call_id)
    try:
        from core.model_spend_ledger import get_spend_reservation, release_spend, settle_spend

        before = get_spend_reservation(model_call_id)
        # A correction hold moved the row before this terminal; the receipt is still owed once.
        owes_terminal = _take_correction_hold(model_call_id)
        if reason == "call_failed" and before is not None and before.status in {"reserved", "billing_ambiguous"}:
            settle_spend(model_call_id, actual_usd=None)
        else:
            release_spend(model_call_id, reason=reason)
        terminal = get_spend_reservation(model_call_id)
        # Only the transaction that changed `reserved` to a terminal state owns the event. Repeated
        # cleanup calls are intentionally idempotent and cannot append contradictory terminals.
        if (
            before is not None
            and (str(before.status or "") == "reserved" or owes_terminal)
            and terminal is not None
            and str(terminal.status or "") != "reserved"
        ):
            _emit_answer_spend_receipt(
                "paid_call.billing_ambiguous" if terminal.status == "billing_ambiguous" else "paid_call.released",
                authorization,
                source_context=source_context,
                call_role=call_role,
                terminal=terminal,
                reason=reason,
            )
            _terminalize_paid_generation_orchestration(
                authorization,
                succeeded=False,
                actual_usd=float(getattr(terminal, "actual_usd", 0.0) or 0.0),
                billing_ambiguous=terminal.status == "billing_ambiguous",
                reason=reason,
                call_role=call_role,
            )
    except Exception as exc:  # pragma: no cover - metering must never break a turn
        logger.warning("paid call %s not released (%s)", model_call_id, exc)


def _emit_answer_spend_receipt(
    event_type: str,
    authorization: Any,
    *,
    source_context: dict[str, Any] | None,
    call_role: str,
    terminal: Any | None = None,
    reason: str = "",
    provider_id: str = "",
) -> None:
    """Emit spend evidence only for the roles this seam owns: ordinary answers and paid audit steps.

    Conductor generation already has a stricter one-call scope and emits the same schema from that
    scope. Keeping its existing owner avoids duplicate receipts while putting ordinary generation
    beside it under the shared event contract.
    """
    role = str(call_role or "").strip().lower()
    if role not in _RECEIPT_ROLES or not isinstance(source_context, dict):
        return
    reservation = getattr(authorization, "reservation", None)
    escalation = getattr(authorization, "escalation", None)
    model_call_id = str(getattr(authorization, "model_call_id", "") or "")
    reservation_id = str(getattr(reservation, "reservation_id", "") or "")
    if not model_call_id or not reservation_id:
        return
    try:
        limits = spend_limits()
    except Exception:
        limits = None
    try:
        from core.model_spend_ledger import calls_today

        daily_count = calls_today()
    except Exception:
        daily_count = 0
    reserved_usd = float(getattr(reservation, "reserved_usd", 0.0) or 0.0)
    actual_usd = float(getattr(terminal, "actual_usd", 0.0) or 0.0)
    details = {
        "call_role": role,
        "provider_id": str(provider_id or getattr(authorization, "provider_id", "") or ""),
        "model_call_id": model_call_id,
        "reservation_id": reservation_id,
        "model_id": str(getattr(escalation, "model_id", "") or ""),
        "reserved_usd": reserved_usd,
        "actual_usd": None if getattr(terminal, "status", "") == "billing_ambiguous" else actual_usd,
        "known_charges_usd": actual_usd,
        "held_usd": float(getattr(terminal, "reserved_usd", reserved_usd) or 0.0),
        "per_call_cap_usd": float(getattr(limits, "per_call_usd", 0.0) or 0.0),
        "daily_call_count": int(daily_count),
        "daily_call_cap": getattr(limits, "daily_call_cap", None),
        "spend_status": str(getattr(terminal, "status", "reserved") or "reserved"),
        # "provider_reported" is the provider's own bill; any other basis is VOOL's estimate.
        "cost_basis": str(getattr(terminal, "cost_basis", "") or ""),
        **({"reason": str(reason)} if reason else {}),
    }
    try:
        from core.runtime_task_events import emit_runtime_event

        emit_runtime_event(
            source_context,
            event_type=event_type,
            message=f"Paid {_RECEIPT_ROLES[role]} {details['spend_status']}.",
            details=details,
        )
    except Exception:
        # Evidence failure must not change spend authority or break an otherwise valid turn.
        return


def _terminalize_paid_generation_orchestration(
    authorization: Any,
    *,
    succeeded: bool,
    actual_usd: float,
    billing_ambiguous: bool = False,
    reason: str = "",
    call_role: str = "",
) -> None:
    """Close the run paired with a terminal, explicitly authorized paid generation.

    Ordinary answer generation and the bounded conductor helper have separate receipt owners,
    but both reservations originate from this module and therefore share this lifecycle owner.
    Keeping the role allowlist closed prevents internal paid utility calls from acquiring terminal
    answer semantics merely by reaching the spend seam.
    """
    role = str(call_role or "").strip().lower()
    if role not in _TERMINAL_PAID_GENERATION_ROLES:
        return
    generation_kind = _GENERATION_KIND.get(role, "answer")
    escalation = getattr(authorization, "escalation", None)
    run_id = str(getattr(escalation, "run_id", "") or "")
    paid_model = str(getattr(escalation, "model_id", "") or "")
    local_model = str(getattr(escalation, "local_model_id", "") or "")
    if not run_id:
        return
    try:
        from core.model_orchestration_state import ModelOrchestrationState, ModelOrchestrationStore

        store = ModelOrchestrationStore()
        current = store.current(run_id)
        if current is None or str(current.get("state") or "") != ModelOrchestrationState.PAID_RUNNING:
            return
        if succeeded:
            store.transition(
                run_id,
                ModelOrchestrationState.PAID_VALIDATING,
                source_model=paid_model,
                target_model=paid_model,
                reason=f"paid_{generation_kind}_received",
                actual_spend_usd=actual_usd,
                metadata={"billing_ambiguous": billing_ambiguous, "actual_total_known": not billing_ambiguous},
                verification_result="provider_response_received",
            )
            store.transition(
                run_id,
                ModelOrchestrationState.TASK_VERIFYING,
                source_model=paid_model,
                target_model=paid_model,
                reason=f"paid_{generation_kind}_output_controls_completed",
                actual_spend_usd=actual_usd,
                metadata={"billing_ambiguous": billing_ambiguous, "actual_total_known": not billing_ambiguous},
                verification_result="accepted",
            )
            store.transition(
                run_id,
                ModelOrchestrationState.COMPLETED,
                source_model=paid_model,
                target_model=paid_model,
                reason=f"paid_{generation_kind}_served",
                actual_spend_usd=actual_usd,
                metadata={"billing_ambiguous": billing_ambiguous, "actual_total_known": not billing_ambiguous},
                verification_result="completed",
            )
        else:
            store.transition(
                run_id,
                ModelOrchestrationState.PAID_FAILED,
                source_model=paid_model,
                target_model=local_model,
                reason=str(reason or f"paid_{generation_kind}_failed"),
                actual_spend_usd=actual_usd,
                metadata={"billing_ambiguous": billing_ambiguous, "actual_total_known": not billing_ambiguous},
                verification_result="not_served",
            )
            store.transition(
                run_id,
                ModelOrchestrationState.FAILED_SAFE,
                source_model=paid_model,
                target_model=local_model,
                reason="exact_paid_pin_failed_without_substitution",
                actual_spend_usd=actual_usd,
                metadata={"billing_ambiguous": billing_ambiguous, "actual_total_known": not billing_ambiguous},
                verification_result="failed_safe",
            )
    except Exception as exc:
        # State evidence must not alter spend settlement or turn delivery. It fails loudly in logs
        # and remains recoverable by the existing interrupted-paid-run recovery routine.
        logger.warning("paid generation orchestration run %s was not terminalized (%s)", run_id, exc)


__all__ = [
    "attempt_charge_total",
    "daily_call_cap_available",
    "forget_paid_attempts",
    "note_unbilled_paid_attempt",
    "release_owner_pick_paid_call",
    "reserve_owner_pick_paid_call",
    "settle_owner_pick_paid_call",
    "spend_limits",
    "unverified_paid_charges",
]
