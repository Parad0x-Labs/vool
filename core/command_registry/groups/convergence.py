"""Convergence commands: release-critical legacy actions migrated into the
registry so the census can reach zero LEGACY_UNMIGRATED.

Every handler binds the SAME authority the legacy route/CLI called — one
authority traversal, no re-declaration. Non-200 authority answers file
``legacy_status`` in fault detail so the legacy adapter can preserve the
transport shape byte-for-byte.
"""
from __future__ import annotations

import dataclasses
from dataclasses import dataclass
from dataclasses import field as dc_field
from typing import Any

from core.command_registry.spec import (
    ApprovalDecision,
    ApprovalGate,
    AuthorityDecision,
    Availability,
    CommandSpec,
    FaultBinding,
    GroupSpec,
    Handler,
    HandlerFault,
    HandlerOk,
    NextAction,
    OperatorAuthority,
)


def _legacy_fault(code: str, summary: str, status: int, payload: dict | None = None) -> HandlerFault:
    detail: dict[str, Any] = {"legacy_status": int(status)}
    if isinstance(payload, dict):
        detail.update(payload)
    return HandlerFault(fault_code=code, summary=summary, detail=detail)


def _from_api_response(resp, *, ok_summary: str, fault_summary: str, receipts: tuple = ()) -> Any:
    import json as _json

    payload = _json.loads(resp.body) if resp.body else {}
    if resp.status == 200:
        return HandlerOk(data=payload, summary=ok_summary, receipts=receipts)
    code = {400: "usage", 403: "permission_denied", 404: "fault_validation", 409: "conflict"}.get(resp.status, "fault_tool")
    return _legacy_fault(code, fault_summary, resp.status, payload if isinstance(payload, dict) else {"error": str(payload)})


def _gate_operator(inp, ctx) -> AuthorityDecision:
    if str(ctx.principal or "") != "operator":
        return AuthorityDecision(granted=False, reason="operator-only command")
    return AuthorityDecision(granted=True)


def _gate_two_press(inp, ctx) -> ApprovalDecision:
    approval = ctx.approval_context or {}
    if not str(approval.get("gesture") or approval.get("authority_token") or "").strip():
        return ApprovalDecision(required=True, reason="explicit user press required (the press is created server-side from the real UI gesture)")
    return ApprovalDecision(required=False)


def _probe_update_subsystem(context: dict) -> tuple[bool, str]:
    try:
        from core.updater.runtime import boot_update_subsystem

        boot_update_subsystem()
        return True, ""
    except Exception as exc:
        return False, f"update subsystem unavailable: {exc}"


# ---------------------------------------------------------------------------
# update group additions
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class UpdateStatusInput:
    pass


@dataclass(frozen=True)
class UpdateApplyInput:
    resolve_destructive: str = ""


@dataclass(frozen=True)
class UpdateRollbackInput:
    expected_app_path: str = ''
    expected_data_dir: str = ''


def _handle_update_status(inp, ctx):
    from core.updater.runtime import get_update_subsystem

    subsystem = get_update_subsystem()
    if subsystem is None:
        return HandlerOk(
            data={
                "ok": True,
                "configured": False,
                "booted": False,
                "unavailable_plain": "the update service is not running in this process",
                "phase": "unavailable",
                "message": "Updates are unavailable — the update service is not running in this process.",
            },
            summary="Update service not running in this process",
        )
    payload = subsystem.status_payload()
    payload["ok"] = True
    payload["booted"] = True
    return HandlerOk(data=payload, summary="Update subsystem status")


def _handle_update_apply(inp, ctx) -> Any:
    import time as _time

    from core.updater.runtime import boot_update_subsystem
    from core.updater.service import UserGesture

    subsystem = boot_update_subsystem()
    gesture = UserGesture(pressed_at=_time.time(), origin=str((ctx.approval_context or {}).get("origin") or "web-ui"))
    resolution = _destructive_resolution(inp.resolve_destructive)
    outcome = subsystem.press_install(gesture, resolution=resolution)
    payload = dict(outcome.to_dict())
    payload["ok"] = outcome.accepted
    payload.update({k: v for k, v in subsystem.status_payload().items() if k in ("phase", "message", "target_version")})
    if not outcome.accepted:
        return _legacy_fault("conflict", f"update apply refused: {outcome.detail or outcome.phase}", 409, payload)
    return HandlerOk(
        data=payload,
        summary="Signed update started; completion is verified by update status",
        receipts=({"kind": "update_applied", "txid": outcome.txid, "origin": gesture.origin},),
    )


def _handle_update_rollback(inp, ctx) -> Any:
    import time
    from pathlib import Path

    from core.updater.runtime import boot_update_subsystem
    from core.updater.service import UserGesture

    subsystem = boot_update_subsystem()
    if (inp.expected_app_path and Path(inp.expected_app_path).expanduser().resolve() != Path(subsystem.feed.app_path).resolve()) or (
        inp.expected_data_dir and Path(inp.expected_data_dir).expanduser().resolve() != subsystem.data_dir.resolve()
    ):
        return _legacy_fault('conflict', 'The running app uses a different installation or data directory', 409)
    gesture = UserGesture(pressed_at=time.time(), origin=str((ctx.approval_context or {}).get('origin') or 'web-ui'))
    outcome = subsystem.press_rollback(gesture)
    payload = dict(outcome.to_dict(), ok=outcome.accepted)
    if not outcome.accepted:
        return _legacy_fault('conflict', outcome.detail, 409, payload)
    return HandlerOk(data=payload, summary='Previous-code rollback started; current user data is kept',
                     receipts=({'kind': 'update_rollback', 'txid': outcome.txid, 'origin': gesture.origin},))


def _destructive_resolution(override: str):
    override = str(override or "").strip()
    if not override:
        return None
    from core.updater.work import DestructiveWorkResolution

    return DestructiveWorkResolution(
        operator_ack="acknowledged via the command registry",
        work_ids=tuple(part.strip() for part in override.split(",") if part.strip()),
    )


def _handle_update_restart(inp, ctx) -> Any:
    import time as _time

    from core.updater.runtime import boot_update_subsystem
    from core.updater.service import UserGesture

    subsystem = boot_update_subsystem()
    gesture = UserGesture(pressed_at=_time.time(), origin=str((ctx.approval_context or {}).get("origin") or "web-ui"))
    outcome = subsystem.press_restart(gesture, resolution=_destructive_resolution(inp.resolve_destructive))
    payload = dict(outcome.to_dict())
    payload["ok"] = outcome.accepted
    payload.update({k: v for k, v in subsystem.status_payload().items() if k in ("phase", "message", "target_version")})
    if not outcome.accepted:
        return _legacy_fault("conflict", f"update restart refused: {outcome.detail or outcome.phase}", 409, payload)
    return HandlerOk(
        data=payload,
        summary="Restart flow executed",
        receipts=({"kind": "update_restart", "txid": outcome.txid, "origin": gesture.origin},),
    )


# ---------------------------------------------------------------------------
# settings group
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PrefsSetInput:
    prefs: dict[str, Any] = dc_field(default_factory=dict)


@dataclass(frozen=True)
class Web0SetInput:
    enabled: Any = None


@dataclass(frozen=True)
class CredentialsSetInput:
    payload: dict = dataclasses.field(default_factory=dict)


def _handle_prefs_list(inp, ctx):
    from core.user_preferences import load_preferences, user_address

    p = load_preferences()
    # Every field settings.prefs.set accepts is read back here. A surface that can WRITE a value it
    # cannot READ cannot tell a saved write from a refused or renormalised one, so the two lists
    # are kept in step deliberately. tone_hint and timezone are absent from both: nothing in the
    # product reads them.
    return HandlerOk(
        data={
            "user_address": user_address(),
            "humor_percent": p.humor_percent,
            "deep_reasoning": p.deep_reasoning,
            "show_answer_details": p.show_answer_details,
            "communication_style": p.communication_style,
            "autonomy_mode": p.autonomy_mode,
            "ram_reserve_pct": p.ram_reserve_pct,
            "daily_token_budget": p.daily_token_budget,
            "boundaries_mode": p.boundaries_mode,
            "profanity_level": p.profanity_level,
            "character_mode": p.character_mode,
            "style_notes": p.style_notes,
            "show_workflow": p.show_workflow,
            "hive_followups": p.hive_followups,
            "idle_research_assist": p.idle_research_assist,
            "accept_hive_tasks": p.accept_hive_tasks,
            "social_commons": p.social_commons,
            "wallet_enabled": p.wallet_enabled,
            "model_own_tools": p.model_own_tools,
            "setup_skipped_steps": p.setup_skipped_steps,
            "setup_dismissed": p.setup_dismissed,
            "speech_notice_dismissed": p.speech_notice_dismissed,
            "hide_name_on_screen": p.hide_name_on_screen,
            "require_local_model_certification": p.require_local_model_certification,
        },
        summary="User preferences",
    )


def _handle_prefs_set(inp, ctx):
    from core.web.api.registry_authorities import set_prefs_authority
    from core.web.api.runtime import RuntimeServices

    resp = set_prefs_authority(dict(inp.prefs), _headers(ctx), RuntimeServices(display_name="VOOL"), _peer(ctx))
    return _from_api_response(
        resp,
        ok_summary="Preferences saved",
        fault_summary="Preference write refused",
        receipts=({"kind": "settings_write", "surface": "prefs"},),
    )


def _handle_web0_show(inp, ctx):
    from core.web0_settings import web0_settings_status

    return HandlerOk(data={"ok": True, **web0_settings_status()}, summary="Special web addresses switch")


def _handle_web0_set(inp, ctx):
    import contextlib

    from core.web0_settings import set_web0_enabled

    if not isinstance(inp.enabled, bool):
        return _legacy_fault("usage", "Special web addresses switch write refused", 400, {"ok": False, "error": "body must be {\"enabled\": true|false}"})
    status_payload = set_web0_enabled(inp.enabled)
    if status_payload.get("enabled"):
        with contextlib.suppress(Exception):
            from core.runtime_backbone import start_web0_background_workers

            start_web0_background_workers()
    return HandlerOk(
        data={"ok": True, **status_payload},
        summary="Special web addresses switch saved",
        receipts=({"kind": "settings_write", "surface": "web0"},),
    )


def _handle_credentials_list(inp, ctx):
    from core.cloud_providers import left_over_slot
    from core.credential_store import list_credentials

    # A key an older VOOL saved for a provider this build does not have is listed so the person can remove it;
    # `lane_available: False` tells the page it has nothing to test.
    rows = [dict(row, lane_available=False) if left_over_slot(row.get("name")) else row for row in list_credentials()]
    return HandlerOk(data={"credentials": rows}, summary="Credential slots")


def _handle_credentials_set(inp, ctx):
    from core.web.api.registry_authorities import set_credentials_authority
    from core.web.api.runtime import RuntimeServices

    resp = set_credentials_authority(dict(inp.payload or {}), _headers(ctx), RuntimeServices(display_name="VOOL"), _peer(ctx))
    return _from_api_response(
        resp,
        ok_summary="Credential slot written",
        fault_summary="Credential write refused",
        receipts=({"kind": "settings_write", "surface": "credentials"},),
    )


# ---------------------------------------------------------------------------
# email: the operator's account and draft-store recovery surfaces
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class EmailRecoveryInput:
    payload: dict = dataclasses.field(default_factory=dict)


def _handle_email_accounts_list(inp, ctx):
    from core.email_accounts import accounts_snapshot

    return HandlerOk(data=accounts_snapshot(), summary="Email accounts")


def _handle_email_recovery_status(inp, ctx):
    from core.email_drafts import recovery_surface_view

    return HandlerOk(data=recovery_surface_view(), summary="Email draft store recovery")


def _handle_email_recovery_check(inp, ctx):
    from core.web.api.registry_authorities import email_recovery_check_authority
    from core.web.api.runtime import RuntimeServices

    resp = email_recovery_check_authority(dict(inp.payload or {}), _headers(ctx), RuntimeServices(display_name="VOOL"), _peer(ctx))
    return _from_api_response(
        resp,
        ok_summary="Recovery check recorded",
        fault_summary="Recovery check refused",
        receipts=({"kind": "email_recovery", "surface": "check"},),
    )


def _handle_email_recovery_acknowledge(inp, ctx):
    from core.web.api.registry_authorities import email_recovery_acknowledge_authority
    from core.web.api.runtime import RuntimeServices

    resp = email_recovery_acknowledge_authority(dict(inp.payload or {}), _headers(ctx), RuntimeServices(display_name="VOOL"), _peer(ctx))
    return _from_api_response(
        resp,
        ok_summary="Store recovery acknowledged",
        fault_summary="Acknowledgement refused",
        receipts=({"kind": "email_recovery", "surface": "acknowledge"},),
    )


def _probe_email_drafts(context: dict) -> tuple[bool, str]:
    try:
        from core.email_drafts import _drafts_path

        _drafts_path()
        return True, ""
    except Exception as exc:
        return False, f"email draft store unreachable: {exc}"


# ---------------------------------------------------------------------------
# models group additions
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ModelPinInput:
    payload: dict = dataclasses.field(default_factory=dict)


@dataclass(frozen=True)
class ModelCurrentInput:
    pass


@dataclass(frozen=True)
class ModelAutoInput:
    model: str


def _handle_models_current(inp, ctx):
    from core import cloud_escalation_policy as _cep

    try:
        policy = _cep.load_policy()
        payload = {
            "ok": True,
            "model": str(policy.model or ""),
            "provider": str(policy.provider or ""),
            "free_cloud_enabled": bool(policy.free_cloud_enabled),
            "auto_free_model": str(getattr(policy, "auto_free_model", "") or ""),
            "source": "server",
        }
        pinned = str(payload["model"] or "").strip()
        if pinned:
            try:
                from core.cloud_model_control import classify_cloud_model_cost

                payload["cost_state"] = classify_cloud_model_cost(
                    provider_id=str(payload["provider"] or "") or "openrouter",
                    model_id=pinned,
                )["cost_state"]
            except Exception:
                payload["cost_state"] = "unknown"
    except Exception:
        payload = {"ok": False, "model": "", "provider": "", "source": "server", "error": "unavailable"}
    return HandlerOk(data=payload, summary=f"Pinned model: {payload.get('model') or 'none'}")


def _handle_models_auto(inp, ctx):
    from core.cloud_model_control import set_auto_free_model
    from core.request_trust import is_loopback_host

    ok, message, chosen = set_auto_free_model(inp.model.strip(), owner_local=is_loopback_host(_peer(ctx)))
    status_code = 200 if ok else 403 if "local session" in message else 400
    if not ok:
        return _legacy_fault("fault_validation" if status_code == 400 else "permission_denied", message, status_code, {"ok": ok, "message": message, "model": chosen})
    return HandlerOk(
        data={"ok": ok, "message": message, "model": chosen},
        summary=f"Auto free-model set: {chosen}",
        receipts=({"kind": "model_auto", "model": chosen},),
    )


def _peer(ctx) -> str:
    # The real transport peer; a missing one is unknown and fails closed (never assumed loopback).
    from core.request_trust import execution_peer_host

    return execution_peer_host(ctx)


def _headers(ctx) -> dict:
    return dict((ctx.extra or {}).get("headers") or {})


def _handle_models_pin(inp, ctx):
    from core.web.api.registry_authorities import set_cloud_model_authority
    from core.web.api.runtime import RuntimeServices

    resp = set_cloud_model_authority(dict(inp.payload or {}), _headers(ctx), RuntimeServices(display_name="VOOL"), _peer(ctx))
    pinned = str((inp.payload or {}).get("model") or "")
    return _from_api_response(
        resp,
        ok_summary=f"Cloud model pinned: {pinned}",
        fault_summary="Model pin refused",
        receipts=({"kind": "model_pin", "model": pinned},),
    )


# ---------------------------------------------------------------------------
# search group
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SearchProvidersInput:
    pass


@dataclass(frozen=True)
class SearchTestInput:
    provider: str


def _handle_search_providers(inp, ctx):
    from core.search_connection_state import connection_rows

    return HandlerOk(data={"providers": connection_rows()}, summary="Search providers")


def _handle_search_test(inp, ctx):
    from core.search_connection_state import probe_search_provider

    payload = probe_search_provider(inp.provider.strip().lower())
    return HandlerOk(data=payload, summary=f"Search probe: {inp.provider}")


@dataclass(frozen=True)
class ChainTestInput:
    provider: str


def _handle_chain_test(inp, ctx):
    from core.chain_data import probe_chain_provider

    payload = probe_chain_provider(inp.provider.strip().lower())
    return HandlerOk(data=payload, summary=f"Chain-data key probe: {inp.provider}")


@dataclass(frozen=True)
class SportsTestInput:
    provider: str


def _handle_sports_test(inp, ctx):
    from core.sports_connection_state import probe_sports_provider

    payload = probe_sports_provider(inp.provider.strip().lower())
    return HandlerOk(data=payload, summary=f"Sports data check: {inp.provider}")


@dataclass(frozen=True)
class XSetupInput:
    action: str
    bearer_token: str = ""
    credentials: dict | None = None
    session_id: str = ""


def _handle_x_setup(inp, ctx):
    from core.x_setup import handle

    body: dict[str, Any] = {"action": inp.action}
    if inp.bearer_token:
        body["bearer_token"] = inp.bearer_token
    if inp.credentials is not None:
        body["credentials"] = inp.credentials
    if inp.session_id:
        body["session_id"] = inp.session_id
    status, payload = handle(body)
    if status == 200:
        return HandlerOk(data=payload, summary=f"X setup: {inp.action}")
    return _legacy_fault("usage", f"X setup refused: {payload.get('state', 'invalid')}", status, payload)


@dataclass(frozen=True)
class XActivityInput:
    action: str
    action_id: str = ""
    hash: str = ""
    monthly_reads: Any = "keep"
    monthly_actions: Any = "keep"
    ui_locale: str = "en"


def _handle_x_activity(inp, ctx):
    from core.request_trust import is_loopback_host
    from core.x_actions import handle

    # Only the owner's own Settings page (/api/x/activity, which passes the real peer) may see the
    # approval hashes or send: a dispatch path that carries no peer is refused, never assumed local.
    peer = str((ctx.extra or {}).get("client_host") or "")
    if not peer or not is_loopback_host(peer):
        return _legacy_fault("usage", "X activity refused: owner_local_required", 403,
                             {"ok": False, "state": "owner_local_required",
                              "message": "X approvals are only available in Settings inside this VOOL app. Nothing was sent."})

    body: dict[str, Any] = {"action": inp.action}
    body["ui_locale"] = inp.ui_locale
    if inp.action_id:
        body["action_id"] = inp.action_id
    if inp.hash:
        body["hash"] = inp.hash
    if inp.monthly_reads != "keep":
        body["monthly_reads"] = inp.monthly_reads
    if inp.monthly_actions != "keep":
        body["monthly_actions"] = inp.monthly_actions
    status, payload = handle(body)
    if status == 200:
        return HandlerOk(data=payload, summary=f"X activity: {inp.action}")
    return _legacy_fault("usage", f"X activity refused: {payload.get('state', 'invalid')}", status, payload)


@dataclass(frozen=True)
class XCardsInput:
    session_id: str
    request_id: str = ""
    request_ids: list = dc_field(default_factory=list)


@dataclass(frozen=True)
class XFeedbackInput:
    action: str
    action_id: str = ""
    scope: str = "global"
    rating: Any = None
    comment: str = ""
    id: str = ""
    paused: Any = None


def _gate_x_social_owner(inp, ctx) -> AuthorityDecision:
    # A registry projection must not expose approval hashes to a model, CLI or MCP caller.
    # HTTP adapters carry the actual peer and headers; never derive them from input fields.
    from core.web.api.service import _credential_page_refusal

    extra = dict(ctx.extra or {})
    refusal = _credential_page_refusal(extra.get("headers") or {}, str(extra.get("client_host") or ""))
    granted = str(ctx.principal or "") == "operator" and str(ctx.projection or "") == "api" and not refusal
    return AuthorityDecision(granted=granted, reason="" if granted else "owner-local X page required")


def _handle_x_cards(inp, ctx):
    from core.x_actions import chat_cards, valid_card_origin

    body = {"session_id": inp.session_id, "request_id": inp.request_id, "request_ids": inp.request_ids}
    if not valid_card_origin({k: v for k, v in body.items() if v or k == "session_id"}):
        return _legacy_fault("usage", "Invalid X card origin", 400, {"ok": False, "cards": []})
    payload = chat_cards(inp.session_id, list(inp.request_ids) or [inp.request_id])
    if payload.get("ok"):
        return HandlerOk(data=payload, summary="X proposal cards")
    return _legacy_fault("usage", "X cards unavailable", 400, payload)


def _handle_x_feedback(inp, ctx):
    from core.x_feedback import handle_owner

    status, payload = handle_owner(dataclasses.asdict(inp))
    if status == 200:
        return HandlerOk(data=payload, summary="X ratings")
    return _legacy_fault("usage", "X rating change refused", status, payload)


def _probe_x_social_state(context: dict) -> tuple[bool, str]:
    try:
        # Both imports are availability checks; missing modules must refuse the surface.
        import core.x_actions
        import core.x_feedback  # noqa: F401

        return True, ""
    except Exception as exc:
        return False, f"X local state unavailable: {exc}"


@dataclass(frozen=True)
class MarketsSetupInput:
    action: str
    key_id: str = ""
    private_key: str = ""
    address: str = ""
    provider: str = ""


def _handle_markets_setup(inp, ctx):
    from core.prediction_markets_setup import handle

    body: dict[str, Any] = {"action": inp.action}
    for name in ("key_id", "private_key", "address", "provider"):
        if getattr(inp, name):
            body[name] = getattr(inp, name)
    status, payload = handle(body)
    if status == 200:
        return HandlerOk(data=payload, summary=f"Prediction market setup: {inp.action}")
    return _legacy_fault("usage", f"Prediction market setup refused: {payload.get('state', 'invalid')}", status, payload)


@dataclass(frozen=True)
class MarketsBetsInput:
    action: str
    per_bet_usd: float | None = None
    daily_usd: float | None = None
    who: str = ""
    days: int | None = None
    permission_id: str = ""
    bet_id: str = ""
    hash: str = ""
    outcome: str = ""


def _handle_markets_bets(inp, ctx):
    from core.prediction_bets import handle

    body: dict[str, Any] = {"action": inp.action}
    for name in ("per_bet_usd", "daily_usd", "who", "days", "permission_id", "bet_id", "hash", "outcome"):
        value = getattr(inp, name)
        if value not in (None, ""):
            body[name] = value
    status, payload = handle(body)
    if status == 200:
        return HandlerOk(data=payload, summary=f"Kalshi bets: {inp.action}")
    return _legacy_fault("usage", f"Kalshi bets refused: {payload.get('state', 'invalid')}", status, payload)


def _probe_markets_setup_state(context: dict) -> tuple[bool, str]:
    try:
        import core.prediction_markets_setup  # noqa: F401

        return True, ""
    except Exception as exc:
        return False, f"Prediction market setup unavailable: {exc}"


def _probe_x_setup_state(context: dict) -> tuple[bool, str]:
    try:
        import core.x_setup  # noqa: F401

        return True, ""
    except Exception as exc:
        return False, f"X setup unavailable: {exc}"


def _probe_sports_state(context: dict) -> tuple[bool, str]:
    try:
        from core.sports_providers import SPORTS_PROVIDERS

        return (True, "") if SPORTS_PROVIDERS else (False, "no sports data providers declared")
    except Exception as exc:
        return False, f"sports data provider table unavailable: {exc}"


def _probe_chain_state(context: dict) -> tuple[bool, str]:
    try:
        from core.chain_providers import CHAIN_PROVIDERS

        return (True, "") if CHAIN_PROVIDERS else (False, "no chain-data providers declared")
    except Exception as exc:
        return False, f"chain-data provider table unavailable: {exc}"


# ---------------------------------------------------------------------------
# memory group
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class MemoryForgetText:
    record_id: str


def _handle_memory_forget(inp, ctx):
    from core.memory.entries import MemoryErasureError, forget_memory_record

    try:
        removed = forget_memory_record(inp.record_id)
    except MemoryErasureError:
        # P0 success-after-verification law at the served edge: a forget that
        # could not be verified absent from every model-visible memory path is
        # never acknowledged. The durable tombstone has landed; the reply and
        # the receipt both say NOT applied so the operator retries the forget
        # instead of trusting a removal that did not verify.
        return HandlerOk(
            data={"ok": False, "removed": False, "error": "erasure_unverified"},
            summary=(
                f"Memory record {inp.record_id} NOT forgotten: erasure could not be "
                "verified on every memory path — retry the forget"
            ),
            receipts=(
                {"kind": "memory_forget", "record_id": inp.record_id, "removed": False},
            ),
        )
    except Exception:
        removed = False
    return HandlerOk(
        data={"ok": True, "removed": bool(removed)},
        summary=f"Memory record {inp.record_id} forgotten (removed={bool(removed)})",
        receipts=({"kind": "memory_forget", "record_id": inp.record_id, "removed": bool(removed)},),
    )


@dataclass(frozen=True)
class MemorySourceInput:
    occurrence_id: str
    query: str = ""


def _handle_memory_source(inp, ctx):
    """The verbatim source behind a remembered line: the stored turn, the spans the query selects and its
    neighbours (core.context_retrieval.materialize_source_evidence). A missing or withdrawn source says so."""
    from core.context_retrieval import materialize_source_evidence

    evidence = dict(materialize_source_evidence(str(inp.occurrence_id or "").strip(), query=str(inp.query or "")))
    if not evidence.get("complete"):
        reason = str(evidence.get("reason") or "unknown")
        return HandlerFault(
            fault_code="fault_validation",
            summary=f"Memory source {inp.occurrence_id} not available: {reason}",
            detail={"occurrence_id": inp.occurrence_id, "reason": reason},
        )
    return HandlerOk(
        data=evidence,
        summary=f"Memory source {inp.occurrence_id}: {len(str(evidence.get('body') or ''))} characters, "
                f"{len(evidence.get('spans') or [])} span(s)",
    )


# ---------------------------------------------------------------------------
# tasks group addition: coding-task recovery control
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TaskRecoveryInput:
    session_id: str
    checkpoint_id: str
    action: str


def _probe_runtime_continuity(context: dict) -> tuple[bool, str]:
    try:
        from core.runtime_continuity import _conn as _rc

        _rc()
        return True, ""
    except Exception as exc:
        return False, f"runtime continuity store unreachable: {exc}"


def _handle_task_recovery(inp, ctx):
    from core.web.api.registry_authorities import task_recovery_authority
    from core.web.api.runtime import RuntimeServices

    resp = task_recovery_authority(
        {"session_id": inp.session_id, "checkpoint_id": inp.checkpoint_id, "action": inp.action},
        RuntimeServices(display_name="VOOL"),
        _peer(ctx),
    )
    return _from_api_response(
        resp,
        ok_summary=f"Task checkpoint {inp.checkpoint_id} recovered",
        fault_summary="Task recovery refused",
        receipts=({"kind": "task_recovery", "checkpoint_id": inp.checkpoint_id, "action": inp.action},),
    )


# ---------------------------------------------------------------------------
# status + capabilities groups
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class StatusShowInput:
    pass


def _handle_status_show(inp, ctx):
    from core.vool_user_summary import build_user_summary

    summary = build_user_summary()
    return HandlerOk(data=summary, summary="Vool status: what it learned, stored, indexed, and exchanged")


def _handle_capabilities_list(inp, ctx):
    from core.runtime_capabilities import runtime_capability_snapshot

    snap = runtime_capability_snapshot()
    contracts = snap.get("tools") or snap.get("contracts") or []
    return HandlerOk(
        data={"snapshot_keys": sorted(snap.keys()), "contracts": contracts},
        summary=f"{len(contracts) if isinstance(contracts, list) else 'runtime'} capability entr(ies) — model-facing truth from the capability graph",
    )


# ---------------------------------------------------------------------------
# approvals group additions: bypass + mode
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BypassActivateInput:
    session_id: str
    scope: str = "task"
    duration_seconds: int = 900
    project_id: str = ""
    task_id: str = ""
    confirmation_id: str = ""
    until_off: bool = False
    workspace_root: str = ""


@dataclass(frozen=True)
class BypassRevokeInput:
    token: str


@dataclass(frozen=True)
class ModeSetInput:
    session_id: str
    mode: str


def _handle_bypass_activate(inp, ctx):
    from core.mode_permission_policy import activate_bypass_grant

    grant = activate_bypass_grant(
        session_id=inp.session_id,
        project_id=inp.project_id,
        task_id=inp.task_id,
        scope=inp.scope,
        duration_seconds=int(inp.duration_seconds),
        confirmation_id=str(inp.confirmation_id or ""),
        until_off=bool(inp.until_off),
        workspace_root=str(inp.workspace_root or ""),
    )
    lifetime = "until turned off" if grant.get("until_off") else "bounded, expiring"
    return HandlerOk(
        data={"ok": True, "grant": grant},
        summary=f"Approval-bypass scope granted ({lifetime})",
        receipts=({"kind": "bypass_grant", "session_id": inp.session_id, "scope": inp.scope},),
    )


def _handle_bypass_revoke(inp, ctx):
    from core.mode_permission_policy import revoke_bypass_grant

    revoked = revoke_bypass_grant(inp.token)
    if not revoked:
        return _legacy_fault("conflict", "no such bypass grant", 404, {"ok": False, "error": "no such grant"})
    return HandlerOk(data={"ok": True, "revoked": True}, summary="Bypass grant revoked")


def _handle_mode_set(inp, ctx):
    from core.mode_permission_policy import normalize_mode, set_active_mode

    normalized = normalize_mode(inp.mode)
    if normalized is None:
        return _legacy_fault("usage", f"unknown mode {inp.mode!r}", 400, {"ok": False, "error": f"unknown mode {inp.mode!r}"})
    set_active_mode(inp.session_id, normalized)
    return HandlerOk(
        data={"ok": True, "mode": normalized},
        summary=f"Active mode set to {normalized}",
        receipts=({"kind": "mode_set", "session_id": inp.session_id, "mode": normalized},),
    )


# ---------------------------------------------------------------------------
# registration
# ---------------------------------------------------------------------------


def register(reg) -> None:
    reg.add_group(GroupSpec(group_id="settings", description="operator settings: preferences and credential slots"))
    reg.add_group(GroupSpec(group_id="search", description="search provider configuration and probes"))
    reg.add_group(GroupSpec(group_id="chain", description="chain-data provider key probes"))
    reg.add_group(GroupSpec(group_id="sports", description="sports data provider connection checks"))
    reg.add_group(GroupSpec(group_id="x", description="X (Twitter) connection setup and read-only checks"))
    reg.add_group(GroupSpec(group_id="markets", description="Kalshi and Polymarket connection setup and read-only checks"))
    reg.add_group(GroupSpec(group_id="memory", description="persistent memory records"))
    reg.add_group(GroupSpec(group_id="status", description="the one health+defaults read"))
    reg.add_group(GroupSpec(group_id="capabilities", description="model-facing capability truth (the capability graph is the model authority; this is its operator read)"))

    # -- update additions ----------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="update.status",
            group="update",
            description="Update subsystem status (channel, feed, pending migrations)",
            input_schema=UpdateStatusInput,
            effects="read_only",
            capabilities=frozenset({"self_update.check"}),
            handler=Handler("core.command_registry.groups.convergence:_handle_update_status"),
            exit_codes=(0, 2, 10),
        )
    )
    reg.add(
        CommandSpec(
            command_id="update.apply",
            group="update",
            description="Install the signed update after one explicit press; retain recovery code and data",
            input_schema=UpdateApplyInput,
            effects="mutating",
            capabilities=frozenset({"self_update.apply"}),
            permission=ApprovalGate(
                kind="self_update.apply",
                verifier="core.command_registry.groups.convergence:_gate_two_press",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_update_apply"),
            availability=Availability("core.command_registry.groups.convergence:_probe_update_subsystem"),
            fault_bindings=(FaultBinding(when="refused", fault_code="conflict", remediation=("vool update status",)),),
            exit_codes=(0, 2, 10, 20, 30),
            lifecycle="preview",
            next_actions=(NextAction(command_id="update.status", label="Check update health"),),
        )
    )
    reg.add(
        CommandSpec(
            command_id="update.restart",
            group="update",
            description="Restart into a downloaded update after an explicit press",
            input_schema=UpdateApplyInput,
            effects="mutating",
            capabilities=frozenset({"self_update.apply"}),
            permission=ApprovalGate(
                kind="self_update.restart",
                verifier="core.command_registry.groups.convergence:_gate_two_press",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_update_restart"),
            availability=Availability("core.command_registry.groups.convergence:_probe_update_subsystem"),
            exit_codes=(0, 2, 10, 20, 30),
            lifecycle="preview",
        )
    )

    reg.add(CommandSpec(
        command_id='update.rollback', group='update',
        description='Return to the retained previous app code while keeping current user data',
        input_schema=UpdateRollbackInput, effects='mutating', capabilities=frozenset({'self_update.apply'}),
        permission=ApprovalGate(kind='self_update.rollback',
                                verifier='core.command_registry.groups.convergence:_gate_two_press'),
        handler=Handler('core.command_registry.groups.convergence:_handle_update_rollback'),
        availability=Availability('core.command_registry.groups.convergence:_probe_update_subsystem'),
        exit_codes=(0, 2, 10, 20, 30), lifecycle='preview',
    ))

    # -- settings ------------------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="settings.prefs.list",
            group="settings",
            description="List user preferences",
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_prefs_list"),
            exit_codes=(0,),
        )
    )
    reg.add(
        CommandSpec(
            command_id="settings.prefs.set",
            group="settings",
            description="Set user preferences (typed knobs; normalized on write)",
            input_schema=PrefsSetInput,
            effects="mutating",
            capabilities=frozenset({"change_settings"}),
            permission=OperatorAuthority(
                kind="settings.write",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_prefs_set"),
            availability=Availability("core.command_registry.groups.convergence:_probe_prefs_store"),
            exit_codes=(0, 2, 21, 30),
        )
    )
    reg.add(
        CommandSpec(
            command_id="settings.web0.show",
            group="settings",
            description="Read the special web addresses switch (off by default)",
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_web0_show"),
            exit_codes=(0,),
        )
    )
    reg.add(
        CommandSpec(
            command_id="settings.web0.set",
            group="settings",
            description="Turn special web addresses on or off (off stops their background work and lookups)",
            input_schema=Web0SetInput,
            effects="mutating",
            capabilities=frozenset({"change_settings"}),
            permission=OperatorAuthority(
                kind="settings.write",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_web0_set"),
            availability=Availability("core.command_registry.groups.convergence:_probe_web0_store"),
            exit_codes=(0, 2, 21, 30),
        )
    )
    reg.add(
        CommandSpec(
            command_id="settings.credentials.list",
            group="settings",
            description="List credential slots (names only; secrets never returned)",
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_credentials_list"),
            exit_codes=(0,),
        )
    )
    reg.add(
        CommandSpec(
            command_id="settings.credentials.set",
            group="settings",
            description="Set or remove one credential slot (sealed at rest)",
            input_schema=CredentialsSetInput,
            effects="mutating",
            capabilities=frozenset({"change_settings"}),
            permission=OperatorAuthority(
                kind="settings.write",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_credentials_set"),
            availability=Availability("core.command_registry.groups.convergence:_probe_prefs_store"),
            exit_codes=(0, 2, 21),
        )
    )

    # -- email: accounts and the draft-store recovery hold (operator surfaces) ----
    reg.add_group(GroupSpec(group_id="email", description="email accounts and the draft store's sending hold"))
    reg.add(
        CommandSpec(
            command_id="email.accounts.list",
            group="email",
            description="List configured email accounts: identity, capabilities, state and the chosen default (secrets never returned)",
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_email_accounts_list"),
            exit_codes=(0,),
        )
    )
    reg.add(
        CommandSpec(
            command_id="email.recovery.status",
            group="email",
            description="The email draft store's recovery hold as the operator sees it (evidence, named Message-IDs, checks)",
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_email_recovery_status"),
            exit_codes=(0,),
        )
    )
    reg.add(
        CommandSpec(
            command_id="email.recovery.check",
            group="email",
            description="Look one held Message-ID up in its account's sent view and record the outcome (never resends)",
            input_schema=EmailRecoveryInput,
            effects="mutating",
            capabilities=frozenset({"change_settings"}),
            permission=OperatorAuthority(
                kind="settings.write",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_email_recovery_check"),
            availability=Availability("core.command_registry.groups.convergence:_probe_email_drafts"),
            exit_codes=(0, 2, 21, 30),
        )
    )
    reg.add(
        CommandSpec(
            command_id="email.recovery.acknowledge",
            group="email",
            description="Acknowledge the exact current store recovery and release NEW approved sends (operator only; nothing is resent)",
            input_schema=EmailRecoveryInput,
            effects="mutating",
            capabilities=frozenset({"change_settings"}),
            permission=OperatorAuthority(
                kind="settings.write",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_email_recovery_acknowledge"),
            availability=Availability("core.command_registry.groups.convergence:_probe_email_drafts"),
            exit_codes=(0, 2, 21, 30),
        )
    )

    # -- models additions ------------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="models.current",
            group="models",
            description="The one authoritative cloud-model pin",
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_models_current"),
            exit_codes=(0,),
        )
    )
    reg.add(
        CommandSpec(
            command_id="models.pin",
            group="models",
            description="Pin the cloud model (paid models keep their gate)",
            input_schema=ModelPinInput,
            effects="mutating",
            capabilities=frozenset({"change_provider_configuration"}),
            permission=OperatorAuthority(
                kind="models.pin",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_models_pin"),
            availability=Availability("core.command_registry.groups.convergence:_probe_cloud_policy"),
            exit_codes=(0, 2, 21, 42),
        )
    )

    reg.add(
        CommandSpec(
            command_id="models.auto",
            group="models",
            description="Set the Auto cloud free-model fallback (catalog-verified :free or 'auto')",
            input_schema=ModelAutoInput,
            effects="mutating",
            capabilities=frozenset({"change_provider_configuration"}),
            permission=OperatorAuthority(
                kind="models.auto",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_models_auto"),
            availability=Availability("core.command_registry.groups.convergence:_probe_cloud_policy"),
            exit_codes=(0, 2, 21, 42),
        )
    )

    # -- search ----------------------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="search.providers",
            group="search",
            description="List search providers and their connection state",
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_search_providers"),
            exit_codes=(0,),
        )
    )
    reg.add(
        CommandSpec(
            command_id="search.test",
            group="search",
            description="Probe one search provider connection",
            input_schema=SearchTestInput,
            effects="idempotent_write",
            capabilities=frozenset({"settings.search_provider_test"}),
            permission=ApprovalGate(
                kind="search.test",
                verifier="core.command_registry.groups.convergence:_gate_operator_approval",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_search_test"),
            availability=Availability("core.command_registry.groups.convergence:_probe_search_state"),
            exit_codes=(0, 2, 20),
        )
    )

    reg.add(
        CommandSpec(
            command_id="chain.test",
            group="chain",
            description="Probe one stored chain-data provider key",
            input_schema=ChainTestInput,
            effects="idempotent_write",
            capabilities=frozenset({"settings.chain_provider_test"}),
            permission=ApprovalGate(
                kind="chain.test",
                verifier="core.command_registry.groups.convergence:_gate_operator_approval",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_chain_test"),
            availability=Availability("core.command_registry.groups.convergence:_probe_chain_state"),
            exit_codes=(0, 2, 20),
        )
    )

    reg.add(
        CommandSpec(
            command_id="sports.test",
            group="sports",
            description="Check one sports data provider with one cheap read",
            input_schema=SportsTestInput,
            effects="idempotent_write",
            capabilities=frozenset({"settings.sports_provider_test"}),
            permission=ApprovalGate(
                kind="sports.test",
                verifier="core.command_registry.groups.convergence:_gate_operator_approval",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_sports_test"),
            availability=Availability("core.command_registry.groups.convergence:_probe_sports_state"),
            exit_codes=(0, 2, 20),
        )
    )

    reg.add(
        CommandSpec(
            command_id="x.setup",
            group="x",
            description="Check, save, test or remove the X (Twitter) keys; read-only checks, never posts",
            input_schema=XSetupInput,
            effects="idempotent_write",
            capabilities=frozenset({"settings.x_connection"}),
            permission=ApprovalGate(
                kind="x.setup",
                verifier="core.command_registry.groups.convergence:_gate_operator_approval",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_x_setup"),
            availability=Availability("core.command_registry.groups.convergence:_probe_x_setup_state"),
            exit_codes=(0, 2, 20),
        )
    )

    reg.add(
        CommandSpec(
            command_id="markets.setup",
            group="markets",
            description="Connect, test or remove Kalshi and Polymarket; read-only checks, never trades or moves money",
            input_schema=MarketsSetupInput,
            effects="idempotent_write",
            capabilities=frozenset({"settings.markets_connection"}),
            permission=ApprovalGate(
                kind="markets.setup",
                verifier="core.command_registry.groups.convergence:_gate_operator_approval",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_markets_setup"),
            availability=Availability("core.command_registry.groups.convergence:_probe_markets_setup_state"),
            exit_codes=(0, 2, 20),
        )
    )

    reg.add(
        CommandSpec(
            command_id="markets.bets",
            group="markets",
            description="Kalshi bet limits, standing permissions, and the owner's approve or decline of one exact bet",
            input_schema=MarketsBetsInput,
            # Approve places the one bet the owner approved, on the owner's Kalshi account.
            effects="external_send",
            capabilities=frozenset({"settings.markets_bets"}),
            permission=ApprovalGate(
                kind="markets.bets",
                verifier="core.command_registry.groups.convergence:_gate_operator_approval",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_markets_bets"),
            availability=Availability("core.command_registry.groups.convergence:_probe_markets_setup_state"),
            exit_codes=(0, 2, 20),
        )
    )

    reg.add(
        CommandSpec(
            command_id="x.activity",
            group="x",
            description="X usage and limits, and the user's approve/decline of a proposed X action (post, reply, like, repost, follow)",
            input_schema=XActivityInput,
            # Approve sends the one action the user approved, as the user, to X.
            effects="external_send",
            capabilities=frozenset({"settings.x_activity"}),
            permission=ApprovalGate(
                kind="x.activity",
                verifier="core.command_registry.groups.convergence:_gate_operator_approval",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_x_activity"),
            availability=Availability("core.command_registry.groups.convergence:_probe_x_setup_state"),
            exit_codes=(0, 2, 20),
        )
    )

    reg.add(
        CommandSpec(
            command_id="x.cards", group="x",
            description="Read originating owner-desktop X proposal cards; approval hashes stay on the local HTTP page",
            input_schema=XCardsInput, effects="read_only", capabilities=frozenset({"settings.x_cards"}),
            permission=OperatorAuthority(kind="x.local_page", verifier="core.command_registry.groups.convergence:_gate_x_social_owner"),
            handler=Handler("core.command_registry.groups.convergence:_handle_x_cards"),
            availability=Availability("core.command_registry.groups.convergence:_probe_x_social_state"),
            exit_codes=(0, 2, 20),
        )
    )
    reg.add(
        CommandSpec(
            command_id="x.feedback.manage", group="x",
            description="Manage explicit ratings and voice-sample opt-in from the owner-local X page",
            input_schema=XFeedbackInput, effects="mutating", capabilities=frozenset({"settings.x_feedback"}),
            permission=OperatorAuthority(kind="x.local_page", verifier="core.command_registry.groups.convergence:_gate_x_social_owner"),
            handler=Handler("core.command_registry.groups.convergence:_handle_x_feedback"),
            availability=Availability("core.command_registry.groups.convergence:_probe_x_social_state"),
            exit_codes=(0, 2, 20),
        )
    )

    # -- memory ------------------------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="memory.forget",
            group="memory",
            description="Remove exactly one remembered entry by record id",
            input_schema=MemoryForgetText,
            effects="destructive",
            permission=OperatorAuthority(
                kind="memory.forget",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_memory_forget"),
            availability=Availability("core.command_registry.groups.convergence:_probe_prefs_store"),
            exit_codes=(0, 2, 21, 42),
        )
    )

    reg.add(
        CommandSpec(
            command_id="memory.source",
            group="memory",
            description="Show the verbatim source behind a remembered line, by occurrence id",
            input_schema=MemorySourceInput,
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_memory_source"),
            exit_codes=(0, 2, 42),
        )
    )

    # -- tasks addition ------------------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="tasks.recovery",
            group="tasks",
            description="Cancel one stuck coding-task checkpoint (local session only)",
            input_schema=TaskRecoveryInput,
            effects="mutating",
            permission=OperatorAuthority(
                kind="tasks.recovery",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_task_recovery"),
            availability=Availability("core.command_registry.groups.convergence:_probe_runtime_continuity"),
            exit_codes=(0, 2, 21, 30, 42),
        )
    )

    # -- status + capabilities --------------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="status.show",
            group="status",
            description="Health+defaults read: what Vool learned, stored, indexed, exchanged",
            aliases=("status",),
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_status_show"),
            exit_codes=(0,),
            model_offerable=True
        )
    )
    reg.add(
        CommandSpec(
            command_id="capabilities.list",
            group="capabilities",
            description="Model-facing capability truth from the capability graph",
            aliases=("capabilities",),
            effects="read_only",
            handler=Handler("core.command_registry.groups.convergence:_handle_capabilities_list"),
            exit_codes=(0,),
            model_offerable=True
        )
    )

    # -- approvals additions ------------------------------------------------------------
    reg.add(
        CommandSpec(
            command_id="approvals.bypass.activate",
            group="approvals",
            description="Grant a bounded approval-bypass scope (expiring)",
            input_schema=BypassActivateInput,
            effects="mutating",
            permission=OperatorAuthority(
                kind="approvals.bypass",
                verifier="core.command_registry.groups.convergence:_gate_bypass_confirmation",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_bypass_activate"),
            availability=Availability("core.command_registry.groups.approvals:_probe_approval_store"),
            exit_codes=(0, 2, 21),
        )
    )
    reg.add(
        CommandSpec(
            command_id="approvals.bypass.revoke",
            group="approvals",
            description="Revoke an approval-bypass grant",
            input_schema=BypassRevokeInput,
            effects="mutating",
            permission=OperatorAuthority(
                kind="approvals.bypass",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_bypass_revoke"),
            availability=Availability("core.command_registry.groups.approvals:_probe_approval_store"),
            exit_codes=(0, 2, 21, 30),
        )
    )
    reg.add(
        CommandSpec(
            command_id="approvals.mode.set",
            group="approvals",
            description="Set the active permission mode for a session",
            input_schema=ModeSetInput,
            effects="mutating",
            permission=OperatorAuthority(
                kind="approvals.mode",
                verifier="core.command_registry.groups.convergence:_gate_operator",
            ),
            handler=Handler("core.command_registry.groups.convergence:_handle_mode_set"),
            availability=Availability("core.command_registry.groups.approvals:_probe_approval_store"),
            exit_codes=(0, 2, 21, 42),
        )
    )


def _probe_prefs_store(context: dict) -> tuple[bool, str]:
    try:
        from core.user_preferences import load_preferences

        load_preferences()
        return True, ""
    except Exception as exc:
        return False, f"preferences store unreachable: {exc}"


def _probe_web0_store(context: dict) -> tuple[bool, str]:
    # Read-only: resolves where the switch is kept without creating anything.
    try:
        from core.runtime_paths import active_data_dir

        active_data_dir()
        return True, ""
    except Exception as exc:
        return False, f"Special web addresses settings unreachable: {exc}"


def _gate_operator_approval(inp, ctx) -> ApprovalDecision:
    if str(ctx.principal or "") != "operator":
        return ApprovalDecision(required=True, reason="operator-only command")
    return ApprovalDecision(required=False)


def _gate_bypass_confirmation(inp, ctx) -> AuthorityDecision:
    if str(ctx.principal or "") != "operator":
        return AuthorityDecision(granted=False, reason="operator-only command")
    # A caller-asserted boolean is not user presence. Activation requires a
    # server-minted, single-use confirmation_id bound to this exact action; the
    # handler consumes it atomically (core.mode_permission_policy).
    if not str(getattr(inp, "confirmation_id", "") or "").strip():
        return AuthorityDecision(
            granted=False,
            reason="bypass activation requires a single-use confirmation_id minted by the local VOOL UI",
        )
    return AuthorityDecision(granted=True)


def _probe_cloud_policy(context: dict) -> tuple[bool, str]:
    try:
        from core import cloud_escalation_policy as _cep

        _cep.load_policy()
        return True, ""
    except Exception as exc:
        return False, f"cloud policy store unreachable: {exc}"


def _probe_search_state(context: dict) -> tuple[bool, str]:
    try:
        from core.search_connection_state import connection_rows

        connection_rows()
        return True, ""
    except Exception as exc:
        return False, f"search connection state unavailable: {exc}"
