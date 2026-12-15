from __future__ import annotations

import contextlib
import contextvars
import hashlib
import json
import logging
import re
import uuid
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path as _Path
from typing import Any

from core.adaptation_autopilot import get_adaptation_autopilot_status, schedule_adaptation_autopilot_tick
from core.agent_runtime.action_honesty_validator import enforce_final_action_honesty, sealed_turn_context
from core.control_plane_workspace import collect_control_plane_status
from core.error_surface import safe_error_text
from core.mode_permission_policy import (
    OperatingMode,
    normalize_mode,
    resolve_effective_mode,
    revoke_bypass_grant,
    set_active_mode,
    supported_mode_values,
)
from core.persistent_memory import augment_history_from_session_log
from core.request_trust import OWNER_LOCAL_KEY, is_loopback_host, strip_reserved_trust_keys
from core.response_provenance import strip_provenance_footer as strip_provenance_footer_str
from core.runtime_capabilities import runtime_capability_snapshot
from core.runtime_operator_snapshot import (
    build_runtime_operator_snapshot,
    redact_runtime_operator_snapshot,
)
from core.runtime_task_events import (
    emit_runtime_event,
    list_recent_runtime_session_events,
    list_runtime_sessions,
)
from core.runtime_task_rail import render_runtime_task_rail_html
from core.self_update_offer import maybe_handle_update_offer
from core.ui_palette import page_appearance
from core.vool_agent_brake import maybe_handle_agent_brake
from core.vool_workstation_ui import VOOL_WORKSTATION_DEPLOYMENT_VERSION
from core.web.api import diagnostics
from core.web.api.response_control import apply_exact_response_control
from storage.adaptation_store import (
    list_adaptation_eval_runs,
    list_adaptation_job_events,
    list_adaptation_jobs,
)

from .runtime import (
    RuntimeServices,
    extract_user_message,
    no_answer_chat_response,
    normalize_chat_history,
    ollama_chat_response,
    ollama_stream_chunks,
    openai_chat_response,
    openai_sse_stream_from_ollama_chunks,
    parameter_count_for_model,
    parameter_size_for_model,
    run_agent,
    runtime_headers,
    stable_openclaw_session_id,
    stream_agent_with_events,
)


@dataclass
class ApiResponse:
    status: int
    content_type: str
    body: bytes | None = None
    stream: Iterable[bytes] | None = None
    headers: dict[str, str] = field(default_factory=dict)


def json_response(status: int, payload: Any, *, headers: dict[str, str] | None = None) -> ApiResponse:
    return ApiResponse(
        status=status,
        content_type="application/json",
        body=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        headers=dict(headers or {}),
    )



# ---- Owner-local doors: fail closed, checked once at the top of dispatch_get / dispatch_post ----
# Every /api/ and /v1/ door answers only the owner's own session (a loopback socket peer,
# core.request_trust.is_loopback_host on the REAL peer the servers pass), except the short list of
# public doors below. A daemon started with --bind on a LAN address for the mobile companion accepts
# Host: 127.0.0.1 from any device that sends it, so the Host guard is no owner check; this is. A new
# route is owner-only until someone adds it here on purpose. Doors that check the peer inline further
# down keep doing so.
#
# Public, and why:
#   /api/tags, /v1/models, /api/show       the Ollama/OpenAI-compatible model list and card (no data)
#   /api/runtime/version, /v1/...version   the build stamp a client checks compatibility against
#   /v1/healthz                            liveness (/healthz is outside /api/ and stays open too)
#   /api/chat, /v1/chat/completions        a chat turn; from another device it runs as a non-owner turn
#                                          (no history resume, no profile, no tools on this computer)
#   /api/chat/attachments/limits           fixed upload limits
#   /api/web0/resolve, /api/null, /v1/null public name resolution
#   /api/mobile/*                          the phone's pairing and companion doors; each one does its
#                                          own owner-local or device-signature check
_PUBLIC_GET_PATHS = frozenset({
    "/api/tags",
    "/v1/models",
    "/api/runtime/version",
    "/v1/runtime/version",
    "/v1/healthz",
    "/api/chat/attachments/limits",
    "/api/web0/resolve",
})
_PUBLIC_POST_PATHS = frozenset({
    "/api/chat",
    "/v1/chat/completions",
    "/api/show",
    "/api/null",
    "/v1/null",
})
_PUBLIC_PREFIXES = ("/api/mobile/",)
_OWNER_LOCAL_ROOTS = ("/api/", "/v1/")


def owner_local_door(normalized_path: str, method: str) -> bool:
    """Whether ``normalized_path`` is an owner-local door for ``method`` ("GET" or "POST")."""
    path = str(normalized_path or "")
    if not (path.startswith(_OWNER_LOCAL_ROOTS) or path in {"/api", "/v1"}):
        return False
    public = _PUBLIC_GET_PATHS if method == "GET" else _PUBLIC_POST_PATHS
    return not (path in public or path.startswith(_PUBLIC_PREFIXES))


def _owner_local_door_refusal(normalized_path: str, method: str, client_host: str) -> ApiResponse | None:
    if owner_local_door(normalized_path, method) and not is_loopback_host(client_host):
        return json_response(403, {"ok": False, "error": "owner_local_required"})
    return None


def _bypass_setup_options(session_id: str) -> dict[str, Any]:
    from core.context_namespace import authoritative_chat_workspace
    from core.mode_permission_policy import _workspace_root_confined, current_chat_bypass_grant

    root, reason = authoritative_chat_workspace(session_id)
    if reason == "project" and _workspace_root_confined(root):
        reason = "protected_workspace"
    messages = {
        "project": "This chat is linked to a folder. Bypass can stay on until you turn it off.",
        "unbound": "Link this chat to a project folder to use Until I turn it off. Timed bypass is available without one.",
        "protected_workspace": "Choose a project folder outside your home folder and VOOL profile to use Until I turn it off.",
        "project_missing": "This chat's project folder is unavailable. Link an available folder to use Until I turn it off.",
        "unreadable": "Could not check this chat's folder. Retry before enabling persistent bypass.",
        "deleted_chat": "This chat was deleted. Open an active chat instead.",
        "missing_chat": "Open an active chat before setting permissions.",
    }
    return {"until_off_available": reason == "project", "workspace_reason": reason,
            "workspace_root": root if reason == "project" else "",
            "message": messages.get(reason, "This chat's folder is unavailable."),
            "grant": current_chat_bypass_grant(session_id)}


def text_response(status: int, text: str, *, headers: dict[str, str] | None = None) -> ApiResponse:
    return ApiResponse(
        status=status,
        content_type="text/plain; charset=utf-8",
        body=str(text).encode("utf-8"),
        headers=dict(headers or {}),
    )


#: The pages that host wallet controls (chat approval cards, Settings) may be framed only by this origin.
WALLET_PAGE_FRAMING_HEADERS: dict[str, str] = {"Content-Security-Policy": "frame-ancestors 'self'", "X-Frame-Options": "SAMEORIGIN"}
#: What ``/api/files/raw`` sends with a picture or a video: never read as another type, never a document
#: that runs or loads anything, and not readable by any other origin.
RAW_FILE_HEADERS: dict[str, str] = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
}
#: The chat page also loads images only from VOOL itself (``img-src``). An answer is model text, and
#: the model may have read a web page, a pasted article or a file someone else wrote: any image
#: address in it that the page fetched on its own would carry what the model put in that address
#: off this computer with no click (security review 2026-11-13). VOOL's own pictures are inline
#: data, blobs, or files VOOL saved and serves at ``/api/files/raw``; a cloud image VOOL made is
#: saved first (``core.media_tools``). A frame drawn from ``srcdoc`` keeps this policy as well.
CHAT_PAGE_HEADERS: dict[str, str] = {
    **WALLET_PAGE_FRAMING_HEADERS,
    "Content-Security-Policy": "frame-ancestors 'self'; img-src 'self' data: blob:",
}


def html_response(status: int, html: str, *, headers: dict[str, str] | None = None) -> ApiResponse:
    # Every page VOOL draws carries the "Hide my name on screen" mask (core/screen_privacy.py),
    # running before the page's own markup so nothing is painted unmasked.
    from core.screen_privacy import inject

    return ApiResponse(
        status=status,
        content_type="text/html; charset=utf-8",
        body=inject(str(html)).encode("utf-8"),
        headers=dict(headers or {}),
    )


def stream_response(
    status: int,
    stream: Iterable[bytes],
    *,
    content_type: str,
    headers: dict[str, str] | None = None,
) -> ApiResponse:
    return ApiResponse(
        status=status,
        content_type=content_type,
        stream=stream,
        headers=dict(headers or {}),
    )


# Task-completion self-credit: minted only against an internally-consistent work
# receipt, paid only to the LOCAL peer (no cross-peer transfer is possible here), and
# capped per rolling window so a flood of requests cannot inflate the balance.
_TASK_AWARD_WINDOW_SEC = 60
_TASK_AWARD_MAX_PER_WINDOW = 30
_task_award_window: dict[int, int] = {}

# Public values backed by the controller-owned permission matrix. Legacy ask/build aliases remain
# accepted at the API boundary for installed clients, but are normalized to Manual/Auto and are no
# longer exposed by the VOOL interface.
_SUPPORTED_OPERATING_MODES = supported_mode_values() | frozenset({"ask", "build"})


def _award_task_completion_credit(receipt: Any) -> dict[str, Any]:
    """Award the local node's task-completion credit — gated + rate-limited.

    Returns ``{"awarded": bool, "reason": str}``. The receipt's proof must recompute
    and bind the same result (no minting on a malformed/forged receipt); the recipient
    is always the local peer; and awards are bounded per window against spam-inflation.
    """
    import time as _time

    from core.proof_of_execution import verify_proof_receipt

    try:
        if not verify_proof_receipt(receipt.proof):
            return {"awarded": False, "reason": "invalid_proof"}
        if receipt.result_hash != receipt.proof.result_hash:
            return {"awarded": False, "reason": "result_binding_mismatch"}
    except Exception:
        return {"awarded": False, "reason": "proof_check_error"}

    window = int(_time.time()) // _TASK_AWARD_WINDOW_SEC
    for w in [w for w in _task_award_window if w < window]:
        _task_award_window.pop(w, None)
    if _task_award_window.get(window, 0) >= _TASK_AWARD_MAX_PER_WINDOW:
        return {"awarded": False, "reason": "rate_limited"}

    try:
        from core.credit_ledger import award_credits
        from network.signer import get_local_peer_id
        ok = award_credits(get_local_peer_id(), amount=1.0, reason="task_completion",
                           receipt_id=receipt.receipt_id)
    except Exception:
        return {"awarded": False, "reason": "ledger_error"}
    if ok:
        _task_award_window[window] = _task_award_window.get(window, 0) + 1
    return {"awarded": bool(ok), "reason": "awarded" if ok else "ledger_declined"}


def _profile_candidate_text(item) -> str:
    from core.operator_profile import _candidate_phrase

    if item.conflict_with:
        return f"Replace {item.label} with {item.value_text!r}?"
    return f"Remember: {_candidate_phrase(item.category, item.value_text)}"


def _attach_profile_frame(payload: dict, *, result: dict) -> dict:
    """Operator Profile (P1): the chip / confirmation / used-preferences frame on the buffered
    door. Absent entirely when the turn touched nothing -- an ordinary payload is unchanged."""
    try:
        from core.operator_profile_turn import profile_frame_for_result

        frame = profile_frame_for_result(result)
    except Exception:
        frame = None
    if not frame:
        return payload
    payload = dict(payload)
    payload["vool_profile"] = frame
    return payload


def _disclosure_pending(source_context: dict[str, Any]) -> list[dict[str, Any]]:
    """Previews this turn stopped at because its caller cannot show them (see core.disclosure.wire)."""
    from core.disclosure.wire import PENDING_HOLDER_KEY

    holder = (source_context or {}).get(PENDING_HOLDER_KEY)
    return [dict(item) for item in holder if isinstance(item, dict)] if isinstance(holder, list) else []


def _with_disclosure_pending(payload: dict[str, Any], pending: list[dict[str, Any]]) -> dict[str, Any]:
    """The typed "preview needed" result: what is waiting, and where the owner approves it."""
    if not pending:
        return payload
    from core.disclosure.wire import PREVIEW_NEEDED_DETAIL

    return {**payload, "vool_pending": {"type": "disclosure_preview", "detail": PREVIEW_NEEDED_DETAIL,
                                        "approve_at": "chat_page", "previews": pending}}


def _stream_disclosure_pending(chunks: Iterator[Any], source_context: dict[str, Any]) -> Iterator[Any]:
    """Close a streamed turn that stopped at a preview with the same typed pending frame
    (a ``{"vool_pending": ...}`` line, which the SSE lane passes through as an extension event)."""
    yield from chunks
    pending = _disclosure_pending(source_context)
    if pending:
        line = json.dumps(_with_disclosure_pending({}, pending), ensure_ascii=False) + "\n"
        yield line.encode("utf-8")


def _attach_work_receipt(
    payload: dict[str, Any],
    *,
    result: dict[str, Any],
    session_id: str,
) -> dict[str, Any]:
    """Issue a Web0WorkReceipt for the completed turn; return payload unchanged on failure."""
    # Expose the turn's session id so a completed turn can actually be traced afterwards.
    # `collect_turn_trace()` needs one and the session id is derived from message content by
    # `stable_openclaw_session_id_provider`, so from outside the daemon it could not be known --
    # calling the collector without it silently returns whichever session was most recent, which
    # on 2026-08-05 returned another lane's file reads and looked like real evidence. Combined with
    # `include_runtime_events` returning nothing on the non-streaming path, that blocked three
    # separate root-cause investigations in one session: the ordinary-question fallback, the
    # provider-status misroute, and the decorator sentence loss. Set before the receipt work and
    # outside its try, so a receipt failure cannot also cost the turn its traceability.
    payload = dict(payload)
    payload["vool_session_id"] = str(session_id or "")
    try:
        import os

        from core.web0_work_receipt import issue_work_receipt
        response_text = str(result.get("response") or "").strip()
        if not response_text:
            return payload
        worker_id = str(os.environ.get("VOOL_WORKER_ID") or "vool")
        # Wire live wallet pubkey as payment recipient when available
        recipient_wallet = "stub-wallet"
        try:
            # read-only: the canonical wallet's public key if one exists; never a key minted as a side effect
            from core.wallet import config as _wallet_config
            from core.wallet import custody as _wallet_custody

            _profile = _wallet_custody.default_wallet() if _wallet_config.wallet_enabled() else None
            if _profile is not None:
                recipient_wallet = _profile.public_key
        except Exception:
            pass
        # A-9 ride-along (R-8): hash the COMMITTED content identity, never raw
        # footer-bearing display text.
        _wr_commit = (
            result.get("vool_response_commit")
            if isinstance(result.get("vool_response_commit"), dict)
            else {}
        )
        receipt = issue_work_receipt(
            task_id=session_id,
            result=str(_wr_commit.get("content_hash") or response_text),
            worker_id=worker_id,
            recipient_wallet=recipient_wallet,
        )
        payload = dict(payload)
        payload["web0_receipt"] = receipt.to_dict()
        # Award the local node a bounded, proof-gated task-completion credit.
        with contextlib.suppress(Exception):
            _award_task_completion_credit(receipt)
        # Anchor receipt hash on Solana when anchoring is opted in (shared gate)
        # The inline anchor broadcast is retired: a signed, broadcast effect only happens through the
        # canonical wallet lifecycle with the operator's approval (core.wallet).
    except Exception:
        pass
    return payload


def apply_runtime_headers(response: ApiResponse, runtime: RuntimeServices) -> ApiResponse:
    headers = runtime_headers(runtime)
    headers.update(response.headers)
    response.headers = headers
    return response


def _routing_telemetry_delete_warning(session_id: str) -> str:
    """Verify a deleted chat's routing telemetry is gone from both sinks; "" when it is.

    The deletion owner already purged the JSONL + shadow rows; this idempotent re-run is
    the route's verification (and a retry when the first pass hit a transient fault). A
    non-empty string means the delete response must NOT claim complete erasure: sink
    faults, corrupted shadow rows whose session could not be identified (preserved, not
    discarded with the whole log), or corrupted JSONL lines naming this chat that could
    not be parsed (preserved byte-identical — they may still carry this chat's old
    message text).
    """
    try:
        from core.routing_decision_log import purge_session_routing_telemetry

        result = purge_session_routing_telemetry(session_id)
    except Exception as exc:
        return (
            "chat deleted, but its routing telemetry could not be verified "
            f"({exc}); retry the delete once storage is fixed"
        )
    if not result.ok:
        return (
            "chat deleted, but its routing telemetry could not be fully removed "
            f"({'; '.join(result.errors) or 'unknown fault'}); "
            "retry the delete once storage is fixed"
        )
    if result.shadow_rows_unattributable:
        return (
            "chat deleted, but complete removal of its routing telemetry could not be verified: the shadow store holds "
            f"{result.shadow_rows_unattributable} corrupted or integrity-failing record(s) "
            "whose session could not be verified; they were preserved, not deleted"
        )
    if result.jsonl_rows_unattributable:
        return (
            "chat deleted, but the routing log still holds "
            f"{result.jsonl_rows_unattributable} corrupted line(s) naming this chat that "
            "could not be parsed; they were preserved byte-identical, not deleted — they "
            "may still contain this chat's old message text"
        )
    return ""


def _qint(query: dict[str, list[str]], key: str, default: int) -> int:
    """A query int parsed fail-soft: a non-numeric ?limit=abc yields the default instead of an
    unhandled 500. Callers that need to reject bad input can validate the result separately."""
    raw = str((query.get(key) or [str(default)])[0] or str(default)).strip()
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def _normalize_web0_name(raw: str) -> str:
    """A user-typed address -> the bare .null name the resolver expects.

    Accepts 'web0.null', 'web0', 'null://web0.null/path', 'web0://web0', with any
    trailing path/query stripped, lowercased.
    """
    name = str(raw or "").strip().lower()
    for prefix in ("null://", "web0://", "https://", "http://"):
        if name.startswith(prefix):
            name = name[len(prefix):]
            break
    name = name.split("/", 1)[0].split("?", 1)[0].strip()
    if name.endswith(".null"):
        name = name[: -len(".null")]
    return name.strip()


def _web0_gateway_urls(txid: str) -> list[str]:
    # Try more than one Arweave gateway: right after a publish a given gateway can
    # 404 for ~30-60s while another already serves it (AGENTS.md pitfall #5).
    tx = str(txid or "").strip()
    if not tx:
        return []
    return [f"https://arweave.net/{tx}", f"https://gateway.irys.xyz/{tx}", f"https://{tx}.ar-io.net"]


def _web0_resolve_response(query: dict[str, list[str]]) -> ApiResponse:
    """Read-only: resolve a .null NAME to its Arweave content URL for the /web0 browser.

    Public on-chain read + a public gateway URL. No key, no signing, no payment.
    Honors local_only_mode (a hard no-remote switch). The route that serves this
    refuses first while the Web0 switch is off; if the helper is reached anyway,
    the resolver's own door refuses and this answers the same 403 web0_off.
    """
    from core import policy_engine

    values = query.get("name") or query.get("q") or []
    name = _normalize_web0_name(str(values[0]) if values else "")
    if not name:
        return json_response(400, {"ok": False, "error": "missing 'name' query parameter"})
    if policy_engine.local_only_mode():
        return json_response(
            403,
            {"ok": False, "name": name, "error": "local_only_mode is on; remote .null resolution is disabled"},
        )
    from core.web0_settings import Web0OffError

    try:
        from core.null_resolver import resolve_null_domain

        record = resolve_null_domain(name)
    except Web0OffError as exc:
        return json_response(403, {"ok": False, "name": name, "code": "web0_off", "error": str(exc)})
    except Exception as exc:
        return json_response(502, {"ok": False, "name": name, "error": f"resolver error: {exc}"})
    if record is None:
        return json_response(404, {"ok": False, "name": name, "error": "That name is not registered, or the lookup service could not be reached. Check the name and try again."})
    txid = getattr(record, "arweave_txid", None) or ""
    gateways = _web0_gateway_urls(txid)
    return json_response(
        200,
        {
            "ok": True,
            "name": name,
            "owner": record.owner,
            "arweave_txid": txid,
            "gateway_url": gateways[0] if gateways else "",
            "gateways": gateways,
            "x402_endpoint": getattr(record, "x402_endpoint", "") or "",
            "has_content": bool(txid),
        },
    )


# A runtime-status question is a short direct question. Generous: the longest genuine phrasing
# measured is "what model are you running right now" (7 words), and the prompts that were
# wrongly hijacked were 150+ words of research instructions.
_MAX_STATUS_QUESTION_WORDS = 25


def _looks_like_runtime_model_status_question(text: str) -> bool:
    clean = " ".join(str(text or "").lower().split())
    if not clean:
        return False
    if any(term in clean for term in ("recommend", "should i download", "which model should")):
        return False
    has_model_term = any(term in clean for term in ("llm", "model", "model lane"))
    has_status_term = any(
        term in clean
        for term in (
            "active",
            "current",
            "standard",
            "using now",
            "what are you using",
            "what model",
            "which model",
        )
    )
    # Follow-up phrasings that clearly mean "which model is serving me" even without the word
    # "model" ("ok so which one is active?"). Without this they fall through to the model, which
    # invents an identity ("qwen2.5:7b") that contradicts the footer showing the model that ran.
    identity_followup = any(
        term in clean
        for term in (
            "which one is active",
            "which one active",
            "which is active",
            "what are you running",
            "which are you running",
            "what are you running on",
            "what are you on now",
            "which are you on",
            "which lane",
        )
    )
    # The question must be about THIS runtime, not merely contain the words. `_looks_like_runtime_
    # version_question` directly below already requires exactly this (`has_version_term and
    # has_subject`); this function never did, and the omission is the whole defect.
    #
    # Measured 2026-08-06, session openclaw:c83c83bd7836b6dd968b: a question about the best-selling
    # mobile PHONE returned the model-pin acknowledgement in 0.0s with zero events, because
    # "mobile phone model" supplied `model` and "Use current, authoritative sources" supplied
    # `current`. Two ordinary English words, neither about the runtime. Same shape as a GPU pricing
    # question answered with this machine's hardware specs, and "the requirements I gave you" read
    # as a filename.
    #
    # `identity_followup` keeps its own path: those phrasings ("which one is active", "what are you
    # running") already name the assistant as the subject, which is why they work without the word
    # "model" at all.
    has_runtime_subject = any(
        term in clean
        for term in (
            "you", "your", "yours", "vool", "vool", "this build", "this runtime",
            "this chat", "this turn", "am i using", "are we using",
        )
    )
    # `this turn` STAYS, and the length test is why. Both hijacked briefs said "evidence
    # retrieved during this turn", but so does a genuine question -- "Which model did I select for
    # this turn?" -- and removing the phrase broke that. The word is ambiguous; the LENGTH is not.
    # `right now` came out of the list: BOTH
    # measured failures said "evidence retrieved during this turn", which is an ordinary instruction
    # about the work, not a question about the runtime. `this chat` STAYS -- it appeared in neither
    # brief and removing it broke a real phrasing, "what llm is active for this chat". That is
    # twice a word list has been wrong
    # here, so the length test below carries the weight instead of a third revision of the words.
    #
    # A runtime-status question is SHORT and direct -- "which model are you using?" is five words,
    # "what llm is active for this chat" is seven. The prompts that were hijacked are 150-word
    # research briefs that happen to contain "model" and "current". No amount of vocabulary tuning
    # separates those; length does, and it cannot be defeated by a phrase nobody anticipated.
    word_count = len(clean.split())
    looks_like_a_short_question = word_count <= _MAX_STATUS_QUESTION_WORDS
    return (
        has_model_term and has_status_term and has_runtime_subject and looks_like_a_short_question
    ) or (identity_followup and looks_like_a_short_question)


def _runtime_text_model_lanes(runtime: RuntimeServices) -> list[str]:
    lanes: list[str] = []
    for item in tuple(runtime.provider_capability_truth or ()):
        if not isinstance(item, dict):
            continue
        provider_id = str(item.get("provider_id") or "").strip()
        if not provider_id.lower().startswith("ollama-local:"):
            continue
        model_id = str(item.get("model_id") or "").strip()
        if model_id and model_id not in lanes:
            lanes.append(model_id)
    default_model = str(runtime.runtime_model_tag or "").strip()
    if default_model and default_model not in lanes:
        lanes.insert(0, default_model)
    return lanes


def runtime_model_status_response(
    text: str,
    runtime: RuntimeServices,
    *,
    requested_model: str = "",
) -> dict[str, Any] | None:
    if not _looks_like_runtime_model_status_question(text):
        return None
    from core.auto_local_only_mode import is_auto_selection

    selected = str(requested_model or "").strip()
    # Plain words for the person, in the app and in chat apps alike: no internal names (pins,
    # lanes, footers) and no code marks, which a chat app shows raw. The line under each answer
    # (the app's model line, a chat app's where-it-ran line) stays what says which model gave it.
    if selected and not is_auto_selection(selected):
        return {
            "response": (
                f"You picked {selected} for this chat, so answers go to that model.\n"
                "Tools on this computer and safety checks still run here.\n"
                "The line under each answer says which model gave it."
            ),
            "confidence": 1.0,
            "source": "selected_model_status",
            "deterministic": True,
            "requested_model": selected,
        }
    from core.local_model_readiness import model_in_use

    default_model = model_in_use(str(runtime.runtime_model_tag or "").strip()) or "unknown"
    lanes = _runtime_text_model_lanes(runtime)
    largest = max(lanes, key=parameter_count_for_model) if lanes else default_model
    others = [item for item in lanes if item != default_model]
    size = parameter_size_for_model(default_model)
    lines = [f"Answers on this computer come from the local model {default_model}" + (f" ({size})." if size else ".")]
    if others:
        lines.append("Also installed: " + ", ".join(others) + ".")
    if largest and largest != default_model:
        lines.append(
            f"There is no single fixed model: VOOL picks one per message, the smallest for small talk, "
            f"{default_model} for most questions and {largest} for heavy ones."
        )
    else:
        lines.append("No larger local model is installed, so this one answers the heavy questions too.")
    lines.append("The line under each answer says which model gave it.")
    return {
        "response": "\n".join(lines),
        "confidence": 1.0,
        "source": "runtime_model_status",
        "deterministic": True,
        "runtime_model_tag": default_model,
        "local_text_lanes": lanes,
    }


# An operating system named in the sentence. "What macOS version is this machine running?" carries
# both "version" and "running", so it was answered with the VOOL release and build id -- a correct
# fact about the wrong subject. The OS version is a machine spec and belongs to machine.inspect_specs,
# which already reads and prints it.
_OS_VERSION_SUBJECT_RE = re.compile(
    r"\b(?:mac\s?os|macos|osx|os\s?x|windows|linux|ubuntu|debian|fedora|operating\s+system"
    r"|os\s+version|kernel|sonoma|sequoia|ventura|monterey)\b",
    re.IGNORECASE,
)


def _looks_like_runtime_version_question(text: str) -> bool:
    clean = " ".join(str(text or "").lower().split())
    if not clean:
        return False
    if clean in {"version", "/version", "about", "/about", "build", "/build"}:
        return True
    if _OS_VERSION_SUBJECT_RE.search(clean) and "vool" not in clean and "vool" not in clean:
        # The user named an OS, so they are asking about the OS -- unless they named this product
        # too ("which VOOL build am I running on Windows?"), where the build really is the subject.
        return False
    words = set(re.findall(r"[a-z']+", clean))
    has_version_term = any(term in clean for term in ("version", "which build", "what build", "release version", "build number")) or (
        "vool" in words and "build" in words
    )
    # Chat shorthand for "you" ("what version r u", "ur version?") is the same subject.
    has_subject = any(term in clean for term in ("vool", "you", "your", "running", "installed", "this build", "this version")) or bool(
        words & {"u", "ur"}
    )
    # Live incident, 2026-08-06, session openclaw:2fd81093adaf0eb4d1d1: a 150-word correctness-audit
    # brief was answered with the build stamp instead of ever reaching the agent, because "historical
    # Git versions" supplied `version` and "you may run safe read-only commands" supplied `you` -- two
    # ordinary English words, neither one an actual question about this runtime's version. The sibling
    # detector directly above, `_looks_like_runtime_model_status_question`, was already hardened
    # against this exact shape (see its own comment, same date) with a length gate; this function
    # never got the matching fix. A genuine version question is short -- "what version are you
    # running?" is five words -- so the same gate applies here for the same reason.
    looks_like_a_short_question = len(clean.split()) <= _MAX_STATUS_QUESTION_WORDS
    return has_version_term and has_subject and looks_like_a_short_question


_UPDATE_QUESTION_RE = re.compile(
    r"\b(?:(?:am\s{1,32}i|are\s{1,32}(?:you|we)|is\s{1,32}(?:this|vool|it))\s{1,32}(?:on|running|using)?\s{0,32}(?:the\s{1,32})?(?:latest|newest|most\s{1,32}recent)"
    r"|up\s{0,32}to\s{0,32}date|is\s{1,32}there\s{1,32}(?:an?\s{1,32})?(?:new\s{1,32})?(?:update|upgrade|newer\s{1,32}version)|any\s{1,32}updates?\b"
    r"|(?:new|newer)\s{1,32}(?:version|release|build)(?:\s{1,32}of\s{1,32}(?:vool|you|u|this\s{1,32}app))?\s{1,32}(?:out|available|released))",
    re.IGNORECASE,
)


def _update_status_sentence(release: str) -> str:
    """What the updater itself knows, in plain words; never a guess (0.7.8 sweep block 3: "is there an
    update?" was answered "No" by a model while update checks were off)."""
    try:
        from core.updater.runtime import get_update_subsystem

        subsystem = get_update_subsystem()
        status = dict(subsystem.status_payload() or {}) if subsystem is not None else {}
    except Exception:
        status = {}
    if not status or not status.get("configured") or not status.get("online_access"):
        return ("Update checks are off on this computer, so I can't tell whether a newer version exists. "
                "You can turn them on in Settings under Updates.")
    target = str(status.get("target_version") or "").strip()
    if target and target != release:
        return f"Version {target} is available. You can install it from Settings under Updates."
    return "No newer version has been found. Settings under Updates can check again now."


_UPDATE_SUBJECT_RE = re.compile(r"\b(?:vool|you|u|ur|app|version|software|build|release)\b", re.IGNORECASE)


def _asks_about_vool_updates(text: str) -> bool:
    """An update question about VOOL itself. "any updates on my order?" or "is my passport up to
    date?" are someone else's updates: they need VOOL as the subject, or a bare short ask
    ("is there an update?")."""
    compact = " ".join(str(text or "").split())
    if not _UPDATE_QUESTION_RE.search(compact):
        return False
    return bool(_UPDATE_SUBJECT_RE.search(compact)) or len(re.findall(r"[\w']+", compact)) <= 4


def runtime_version_response(text: str, runtime: RuntimeServices) -> dict[str, Any] | None:
    """Deterministic answer to 'what version are you running' -- reports the exact VOOL build
    the API headers report, so version-correlated issues can be debugged from what the user sees."""
    asks_update = _asks_about_vool_updates(text)
    if not asks_update and not _looks_like_runtime_version_question(text):
        return None
    stamp = dict(runtime.runtime_version_stamp or {})
    release = str(stamp.get("release_version") or "unknown")
    build = str(stamp.get("build_id") or "unknown")
    channel = str(stamp.get("channel_name") or "")
    # Plain words for the person: the version and channel. The build id and commit stay in the
    # response headers and diagnostics (0.7.8 sweep block 3: the hash read as noise).
    lines = [f"You're on VOOL {release}" + (f" ({channel} channel)." if channel else ".")]
    if asks_update:
        lines.append(_update_status_sentence(release))
    from core.local_model_readiness import model_in_use

    model = model_in_use(str(runtime.runtime_model_tag or "").strip())
    if model and not asks_update:
        lines.append(f"Answers on this computer come from the local model {model}.")
    return {
        "response": "\n".join(lines),
        "confidence": 1.0,
        "source": "runtime_version",
        "deterministic": True,
        "runtime_release_version": release,
        "runtime_build_id": build,
    }


def capability_snapshot_with_runtime(
    runtime: RuntimeServices,
    capability_snapshot_provider: Callable[[], dict[str, Any]],
) -> dict[str, Any]:
    payload = dict(capability_snapshot_provider() or {})
    public_hive_auth = dict(runtime.public_hive_auth or {})
    runtime_provider_truth = tuple(
        dict(item)
        for item in tuple(runtime.provider_capability_truth or ())
        if isinstance(item, dict)
    )
    if runtime_provider_truth:
        payload["provider_capability_truth"] = list(runtime_provider_truth)
        model_lane_defaults = dict(payload.get("model_lane_defaults") or {})
        fast_model = "vool-qwen3-30b-a3b:nothink"
        if any(str(item.get("model_id") or "").strip() == fast_model for item in runtime_provider_truth):
            model_lane_defaults["default_model"] = fast_model
            model_lane_defaults["fast_local_preferred_model"] = fast_model
            model_lane_defaults["fast_local_installed"] = True
            model_lane_defaults["no_think_default"] = True
            payload["model_lane_defaults"] = model_lane_defaults
    capabilities = [dict(item) for item in list(payload.get("capabilities") or []) if isinstance(item, dict)]
    feature_flags = dict(payload.get("feature_flags") or {})

    if feature_flags.get("helper_mesh_enabled"):
        for item in capabilities:
            if str(item.get("name") or "").strip() == "helper_mesh":
                item["state"] = "implemented"
                item["reason"] = "Helper coordination lanes are enabled for this runtime."
                break

    if public_hive_auth:
        payload["public_hive_auth"] = public_hive_auth
        status = str(public_hive_auth.get("status") or "").strip()
        ok = bool(public_hive_auth.get("ok"))
        for item in capabilities:
            if str(item.get("name") or "").strip() != "public_hive_surface":
                continue
            if ok or status in {"already_configured", "hydrated_from_bundle", "hydrated_from_local_cluster", "synced_from_ssh", "no_auth_required", "disabled"}:
                item["state"] = "implemented"
                item["reason"] = f"Public Hive surface is live for this runtime ({status or 'ready'})."
            else:
                item["state"] = "blocked_by_configuration"
                item["reason"] = f"Public Hive surface is enabled but not ready for writes ({status or 'unknown'})."
            break
    if capabilities:
        payload["capabilities"] = capabilities
    return payload


def _plugin_storage_health_summary() -> dict[str, Any]:
    """The plugin-storage state for /healthz: the recorded state only, no filesystem access."""
    try:
        from core.plugin_catalog import storage_state

        state = storage_state()
        return {
            "state": str(state.get("state") or ""),
            "plugins_dir": str(state.get("plugins_dir") or ""),
            "detail": str(state.get("detail") or ""),
            "loaded": list(state.get("loaded") or []),
            "bundled_loaded": list(state.get("bundled_loaded") or []),
            "attempts": int(state.get("attempts") or 0),
            "last_attempt_at": str(state.get("last_attempt_at") or ""),
            "in_flight": bool(state.get("in_flight")),
        }
    except Exception as exc:  # health must answer even if the plugin layer is broken
        return {"state": "unknown", "detail": f"{type(exc).__name__}: {exc}"[:200]}


def _health_capability_snapshot(
    runtime: RuntimeServices,
    capability_snapshot_provider: Callable[[], dict[str, Any]],
) -> dict[str, Any]:
    if capability_snapshot_provider is runtime_capability_snapshot:
        return capability_snapshot_with_runtime(runtime, lambda: {})
    return capability_snapshot_with_runtime(runtime, capability_snapshot_provider)


def _augment_history_from_session_log(
    history: list[dict[str, str]],
    *,
    session_id: str,
    user_text: str,
    limit: int = 6,
) -> list[dict[str, str]]:
    return augment_history_from_session_log(
        history,
        session_id=session_id,
        user_text=user_text,
        limit=limit,
    )


def _inbound_source_context(body: dict[str, Any]) -> dict[str, Any]:
    payload = body.get("source_context")
    return dict(payload) if isinstance(payload, dict) else {}


def _commit_goal_reply(session_id: str, user_text: str, meta: dict[str, Any]) -> None:
    """Persist the /goal control exchange in the chat transcript.

    The control reply is a local answer (no model call, no A7 seal), so it commits itself
    through the same dialogue store every turn uses, labeled `goal_control`. The goal RECORD
    stays the authoritative state; this row only keeps the conversation coherent on reload.
    """
    try:
        from core.persistent_memory import append_conversation_event

        append_conversation_event(
            session_id=session_id,
            user_input=str(user_text),
            assistant_output=str(meta.get("reply") or ""),
            source_context={"surface": "goal", "response_class": "goal_control"},
            response_class="goal_control",
            persist_now=True,
        )
    except Exception:
        pass  # best-effort transcript row; the durable goal record is authoritative


def _runtime_model_catalog(
    *,
    capability_snapshot: dict[str, Any],
    default_model_name: str,
) -> list[dict[str, str]]:
    catalog: list[dict[str, str]] = []
    seen: set[str] = set()

    def _add(model_id: str, *, owned_by: str) -> None:
        normalized = str(model_id or "").strip()
        if not normalized or normalized in seen:
            return
        seen.add(normalized)
        catalog.append({"id": normalized, "owned_by": str(owned_by or "vool-runtime").strip() or "vool-runtime"})

    _add(default_model_name, owned_by="vool-runtime")
    for item in list(capability_snapshot.get("provider_capability_truth") or []):
        if not isinstance(item, dict):
            continue
        provider_id = str(item.get("provider_id") or "").strip()
        model_id = str(item.get("model_id") or "").strip()
        owned_by = provider_id or "vool-runtime"
        if model_id:
            _add(model_id, owned_by=owned_by)
        if provider_id:
            _add(provider_id, owned_by=owned_by)
    return catalog


def _ollama_tag_parameter_size(model_id: str, *, model_name: str, runtime: RuntimeServices) -> str:
    normalized_model_id = str(model_id or "").strip()
    normalized_default = str(model_name or "").strip()
    if normalized_model_id in {normalized_default, f"{normalized_default}:latest"}:
        return str(runtime.runtime_parameter_size or "").strip() or parameter_size_for_model(runtime.runtime_model_tag)
    return parameter_size_for_model(normalized_model_id)


def _ollama_tag_payload(*, capability_snapshot: dict[str, Any], model_name: str, runtime: RuntimeServices) -> dict[str, Any]:
    models = []
    for entry in _runtime_model_catalog(capability_snapshot=capability_snapshot, default_model_name=model_name):
        parameter_size = _ollama_tag_parameter_size(entry["id"], model_name=model_name, runtime=runtime)
        models.append(
            {
                "name": entry["id"],
                "model": entry["id"],
                "modified_at": datetime.now(timezone.utc).isoformat(),
                "size": 0,
                "digest": "vool-runtime",
                "details": {
                    "parent_model": "",
                    "format": "vool",
                    "family": "qwen",
                    "parameter_size": parameter_size,
                    "quantization_level": "runtime",
                },
            }
        )
    return {"models": models}


def _registered_local_server_models() -> list[dict[str, Any]]:
    """Models added from other model apps on this computer; an unreadable store lists none."""
    try:
        from core.local_model_servers import registered_server_models

        return registered_server_models()
    except Exception:
        logging.getLogger("vool.api").exception("local server models could not be read")
        return []


def _openai_models_payload(*, capability_snapshot: dict[str, Any], model_name: str) -> dict[str, Any]:
    data = []
    for entry in _runtime_model_catalog(capability_snapshot=capability_snapshot, default_model_name=model_name):
        data.append(
            {
                "id": entry["id"],
                "object": "model",
                "created": 0,
                "owned_by": entry["owned_by"],
            }
        )
    return {"object": "list", "data": data}



def _update_turn_guard(source_context: dict[str, Any] | None, session_id: str) -> contextlib.AbstractContextManager[str]:
    """Register a running chat turn with the updater's work coordinator so a restart
    press can honestly refuse while turns that may change things are in flight (the
    2026-09-01 amendment's pause-new-work law, wired at the real chat seam).
    Fail-safe: no subsystem, no registration, the turn runs regardless."""
    import contextlib

    from core.updater.work import UpdateInProgressError

    @contextlib.contextmanager
    def _noop():
        yield ""

    try:
        from core.updater.runtime import get_update_subsystem

        subsystem = get_update_subsystem()
        if subsystem is None:
            return _noop()
        context = source_context or {}
        mode = str(context.get("operating_mode") or "").strip().lower()
        autonomy = str(context.get("autonomy_override") or "").strip().lower()
        destructive = mode in {"auto", "bypass_permissions", "full_local", "workspace_write"} or bool(autonomy)
        work_id = f"chat:{session_id}:{id(context) & 0xFFFFFFFF:x}"
        subsystem.register_turn(
            work_id,
            "an active chat turn that may still change files" if destructive else "an active chat turn",
            destructive=destructive,
        )

        @contextlib.contextmanager
        def _guard():
            try:
                yield work_id
            finally:
                subsystem.complete_turn(work_id)

        return _guard()
    except UpdateInProgressError:
        raise  # never turn the update's pause-new-work refusal into an unguarded turn
    except Exception:
        return _noop()



def _stream_under_update_work(stream: Iterable[bytes], _work_id: str) -> Iterable[bytes]:
    """Keep the updater's turn-registration alive for the whole streamed body."""
    yield from stream


def dispatch_get(
    *,
    path: str,
    query: dict[str, list[str]],
    runtime: RuntimeServices,
    model_name: str,
    capability_snapshot_provider: Callable[[], dict[str, Any]] = runtime_capability_snapshot,
    client_host: str = "",
    headers: dict[str, str] | None = None,
) -> ApiResponse:
    # The "Hide my name on screen" rules carry this machine's names: a page gets them only when
    # it is served to this computer (core/screen_privacy.py page_peer).
    from core.screen_privacy import page_peer

    with page_peer(is_loopback_host(client_host)):
        return _dispatch_get(
            path=path, query=query, runtime=runtime, model_name=model_name,
            capability_snapshot_provider=capability_snapshot_provider, client_host=client_host, headers=headers,
        )


def _dispatch_get(
    *,
    path: str,
    query: dict[str, list[str]],
    runtime: RuntimeServices,
    model_name: str,
    capability_snapshot_provider: Callable[[], dict[str, Any]] = runtime_capability_snapshot,
    client_host: str = "",
    headers: dict[str, str] | None = None,
) -> ApiResponse:
    normalized_path = path.rstrip("/") or "/"

    def resolve_page_locale(page_query: dict[str, list[str]], page_headers: dict[str, str] | None) -> str:
        """The UI locale for one page render: ?ui_locale= > the saved choice > the vool_ui_locale cookie > en.

        The ONE deterministic precedence of core.i18n.catalog.resolve_render_locale; the
        cookie is what the page's own locale picker persists, so a selected language survives
        reloads and restarts without a second store. The app UI locale is DELIBERATELY
        separate from the model answer language (its own Settings widget) and from dictation
        recognition (its own composer control).
        """
        return request_ui_locale(page_headers, (page_query.get("ui_locale") or [""])[0])

    owner_refusal = _owner_local_door_refusal(normalized_path, "GET", client_host)
    if owner_refusal is not None:
        return apply_runtime_headers(owner_refusal, runtime)

    if normalized_path == "/api/appearance":
        # The saved theme and text size (core/ui_palette.py): every open VOOL page asks for it when
        # it opens or gets focus, so a window that missed the live switch still shows the choice.
        from core.ui_palette import saved_appearance

        saved = saved_appearance()
        theme, text = saved or ("dark", 100)
        return apply_runtime_headers(json_response(200, {"ok": True, "saved": saved is not None, "theme": theme, "text": text},
                                                   headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path == "/api/private-web":
        from core.web.api import private_web_api

        if not is_loopback_host(client_host) or str((headers or {}).get("Sec-Fetch-Site", (headers or {}).get("sec-fetch-site", ""))) not in {"", "same-origin", "none"}:
            return json_response(403, {"ok": False, "error": "owner_local_required"})
        return private_web_api.get(normalized_path, query)


    if normalized_path == "/browser" or normalized_path.startswith("/api/browser/"):
        from core.vool_browser.live import BrowserFault
        from core.web.api import browser_api

        if not is_loopback_host(client_host) or str((headers or {}).get("Sec-Fetch-Site", (headers or {}).get("sec-fetch-site", ""))) not in {"", "same-origin", "none"}:
            return json_response(403, {"ok": False, "error": "owner_local_required"})
        try:
            return browser_api.get(
                normalized_path,
                query,
                locale=resolve_page_locale(query, headers),
                appearance=page_appearance(_header_value(headers, "cookie")),
            )
        except BrowserFault as exc:
            return json_response(409, {"ok": False, "error": str(exc)})

    if normalized_path == "/media":
        from core.media_library_fragment import render_media_page

        return apply_runtime_headers(html_response(200, render_media_page(resolve_page_locale(query, headers)), headers={"Cache-Control": "no-store"}), runtime)
    if normalized_path == "/api/media/item":
        from core.media_library.api import item as media_item

        _mi_status, _mi_type, _mi_body, _mi_headers = media_item(query, headers=headers or {}, client_host=client_host)
        if isinstance(_mi_body, (bytes, bytearray)):
            return apply_runtime_headers(ApiResponse(status=_mi_status, content_type=_mi_type, body=bytes(_mi_body), headers=_mi_headers), runtime)
        return apply_runtime_headers(ApiResponse(status=_mi_status, content_type=_mi_type, stream=_mi_body, headers=_mi_headers), runtime)
    if normalized_path == "/my-things":
        from core.my_things_fragment import render_my_things_page

        return apply_runtime_headers(html_response(200, render_my_things_page(resolve_page_locale(query, headers)), headers={"Cache-Control": "no-store"}), runtime)
    if normalized_path == "/api/my-things" or normalized_path.startswith("/api/my-things/"):
        from core.my_things.api import get as things_get

        return apply_runtime_headers(things_get(normalized_path, client_host, headers), runtime)
    if normalized_path == "/routines":
        from core.routines_fragment import render_routines_page

        return apply_runtime_headers(html_response(200, render_routines_page(resolve_page_locale(query, headers)), headers={"Cache-Control": "no-store"}), runtime)
    if normalized_path == "/api/routines" or normalized_path.startswith("/api/routines/"):
        from core.routines.api import get as routines_get

        return apply_runtime_headers(routines_get(normalized_path, query, client_host, headers), runtime)

    if normalized_path.startswith("/api/disclosure/"):
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "owner_local_required"}), runtime)
        from core.disclosure.api import handle_get

        status, payload = handle_get(normalized_path, query)
        return apply_runtime_headers(json_response(status, payload, headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path.startswith("/chat-assets/"):
        from core.web.api.chat_assets_api import handle_chat_asset_get

        return handle_chat_asset_get(normalized_path)

    if normalized_path == "/media-editor" or normalized_path.startswith("/media-editor/"):
        # Media Studio reads and writes the owner's projects and serves their media files: owner-local
        # only, like the other private doors. A daemon started with --bind on a LAN address must not
        # hand a peer the editor, its projects or a file proxy.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.media_editor_api import handle_media_editor_get

        return handle_media_editor_get(normalized_path, query)

    # ---- Command registry projection (owner command centre): GET surfaces ----
    if normalized_path == "/api/commands" or normalized_path.startswith("/api/commands/"):
        from core.command_registry.api import handle_commands_get

        status, payload = handle_commands_get(normalized_path, query)
        return apply_runtime_headers(json_response(status, payload), runtime)
    # Calendar and notifications lane: the persistent notification centre the bell reads, and the calendar
    # alert view (accounts, chosen calendars, pending alerts, upcoming events, preferences). Owner-local reads.
    if normalized_path == "/api/notifications":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.operator import notification_center

        include_dismissed = str((query.get("include_dismissed") or ["0"])[0]).strip().lower() in {"1", "true", "yes"}
        try:
            from core.operator.notification_hub import sync_model_news

            sync_model_news()
            notification_id = str((query.get("notification_id") or [""])[0])
            if notification_id:
                item = notification_center.load_item(notification_id)
                return apply_runtime_headers(json_response(200 if item else 404, {"ok": bool(item), "items": [item] if item else []}), runtime)
            listing = notification_center.list_items(
                after_seq=_qint(query, "after", 0), limit=_qint(query, "limit", 50), include_dismissed=include_dismissed,
            )
        except Exception as exc:
            return apply_runtime_headers(
                json_response(500, {"ok": False, "error": "notification_store_unavailable", "reason": type(exc).__name__}), runtime
            )
        return apply_runtime_headers(json_response(200, {"ok": True, **listing}), runtime)
    if normalized_path in {"/api/calendar/accounts", "/api/notifications/preferences"}:
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        try:
            if normalized_path == "/api/calendar/accounts":
                from core.operator import calendar_accounts
                from core.operator.calendar_alerts import refresh_on_this_computer

                # A calendar on this computer is read before its card is shown when its state is not a fresh good
                # read, so access granted a moment ago shows as Connected now. The panel still opens if it fails.
                try:
                    refresh_on_this_computer()
                except Exception as exc:
                    logging.getLogger(__name__).warning("calendar refresh before Settings failed (%s)", type(exc).__name__)
                view = calendar_accounts.settings_view()
            else:
                from core.operator import notification_center

                view = {"ok": True, "preferences": notification_center.load_preferences()}
        except Exception as exc:
            return apply_runtime_headers(
                json_response(500, {"ok": False, "error": "calendar_store_unavailable", "reason": type(exc).__name__}), runtime
            )
        return apply_runtime_headers(json_response(200, view), runtime)
    if normalized_path == "/api/notifications/native/status":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.operator import native_notifications

        try:
            view = native_notifications.bridge_status()
        except Exception as exc:
            return apply_runtime_headers(
                json_response(500, {"ok": False, "error": "notification_store_unavailable", "reason": type(exc).__name__}), runtime
            )
        return apply_runtime_headers(json_response(200, view), runtime)
    # Market watches (Settings > Notifications > Watching): the wallet and price watch list.
    # Owner-local read, exactly like the notification preference reads above it.
    if normalized_path == "/api/market/watches":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import market_watch

        try:
            view = market_watch.settings_view()
        except Exception as exc:
            return apply_runtime_headers(
                json_response(500, {"ok": False, "error": "market_watch_unavailable", "reason": type(exc).__name__}), runtime
            )
        return apply_runtime_headers(json_response(200, view), runtime)
    # New-mail alerts (core/mail_watch.py): the top mail icon's count and the Settings line. Stored state only:
    # this read never contacts a mail server. Owner-local, like the bell's own read.
    if normalized_path == "/api/mail/alerts":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import mail_watch

        try:
            view = mail_watch.status_view()
        except Exception as exc:
            return apply_runtime_headers(
                json_response(500, {"ok": False, "error": "mail_watch_unavailable", "reason": type(exc).__name__}), runtime
            )
        return apply_runtime_headers(json_response(200, view), runtime)
    if normalized_path == "/api/calendar/alerts":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.operator import calendar_alerts

        try:
            view = calendar_alerts.alerts_view()
        except Exception as exc:
            return apply_runtime_headers(
                json_response(500, {"ok": False, "error": "calendar_store_unavailable", "reason": type(exc).__name__}), runtime
            )
        return apply_runtime_headers(json_response(200, {"ok": True, **view}), runtime)
    # Scheduling vertical: read-only projection of the durable reminder store. Scoped to the
    # session the caller names (chat isolation: one session never reads another's reminders).
    if normalized_path == "/api/reminders":
        session_ids = query.get("session_id") or query.get("session") or []
        session_id = str(session_ids[0]).strip() if session_ids else ""
        include_delivered = not (query.get("pending_only") and str(query.get("pending_only")[0]).strip().lower() in {"1", "true", "yes"})
        if not session_id:
            return apply_runtime_headers(
                json_response(400, {"error": "bad_request", "reason": "session_id is required"}), runtime
            )
        # The same fold the chat ingress applies, so a caller's raw handle maps to the
        # canonical namespace its turns actually wrote under.
        from core.chat_session_identity import canonical_chat_session_id

        session_id = canonical_chat_session_id(session_id)
        try:
            from core.operator.reminder_dispatcher import reminder_store_snapshot, reminders_for_session

            payload = {
                "session_id": session_id,
                "reminders": reminders_for_session(session_id, include_delivered=include_delivered),
                "store": reminder_store_snapshot(),
            }
            return apply_runtime_headers(json_response(200, payload), runtime)
        except Exception as exc:
            return apply_runtime_headers(
                json_response(500, {"error": "reminder_store_unavailable", "reason": str(exc)[:200]}), runtime
            )
    if normalized_path in {"/school", "/school/student"}:
        from core.school.api import handle_school_get

        return handle_school_get(normalized_path, query, headers or {})
    if normalized_path == "/school/api/state":
        from core.school.api import handle_school_api_get

        return handle_school_api_get(normalized_path, query, headers)
    if normalized_path.startswith("/api/money/"):
        # the monetary law's owner-local seam: reads only on GET (money_authority_api)
        from core.web.api.money_authority_api import handle_money_get

        return apply_runtime_headers(handle_money_get(normalized_path, query, client_host=client_host), runtime)
    if normalized_path.startswith("/api/wallet/") or normalized_path == "/v1/wallet/info":
        from core.product_edition import edition_allows

        wallet_ok, wallet_reason = edition_allows("wallet")
        if not wallet_ok:
            return apply_runtime_headers(
                json_response(404, {"error": "not_found", "reason": wallet_reason}), runtime
            )
        from core.web.api.wallet_api import handle_wallet_get

        return apply_runtime_headers(handle_wallet_get(normalized_path, query, client_host=client_host, headers=headers), runtime)
    if normalized_path.startswith("/api/mobile/"):
        from core.web.api.mobile_companion_api import handle_mobile_companion_get

        return handle_mobile_companion_get(normalized_path, query, runtime=runtime, model_name=model_name, client_host=client_host, headers=headers)
    if normalized_path.startswith("/api/zcash/"):
        from core.zcash.page import handle_zcash_get

        return apply_runtime_headers(handle_zcash_get(normalized_path, query, client_host=client_host), runtime)

    if normalized_path in {"/task-rail", "/trace"}:
        return apply_runtime_headers(
            html_response(
                200,
                render_runtime_task_rail_html(),
                headers={
                    "X-Vool-Workstation-Version": VOOL_WORKSTATION_DEPLOYMENT_VERSION,
                    "X-Vool-Workstation-Surface": "trace-rail",
                },
            ),
            runtime,
        )

    if normalized_path == "/api/session/bundle/download":
        # Download an exported bundle file. Owner-local, and ONLY files under the home's
        # session_bundles directory are reachable (real-path containment check).
        from pathlib import Path
        from urllib.parse import unquote

        from core import runtime_paths

        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        requested = unquote((query.get("path") or [""])[0])
        bundles_root = runtime_paths.data_path("session_bundles").resolve()
        try:
            resolved = Path(requested).resolve()
            resolved.relative_to(bundles_root)
        except (ValueError, OSError):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "path_not_allowed"}), runtime)
        if not resolved.is_file():
            return apply_runtime_headers(json_response(404, {"ok": False, "error": "not_found"}), runtime)
        data = resolved.read_bytes()
        return apply_runtime_headers(
            ApiResponse(
                status=200,
                content_type="application/octet-stream",
                body=data,
                headers={
                    "Content-Disposition": f'attachment; filename="{resolved.name}"',
                },
            ),
            runtime,
        )

    if normalized_path == "/chat":
        # VOOL's own chat surface (Phase B option b): the product serves its main UI itself, so
        # the desktop bundle does not depend on the external OpenClaw Node app.
        from core.vool_chat_page import render_vool_chat_html

        return apply_runtime_headers(
            html_response(
                200,
                render_vool_chat_html(
                    build_commit=str((runtime.runtime_version_stamp or {}).get("commit") or ""),
                    ui_locale=resolve_page_locale(query, headers),
                    appearance=page_appearance(_header_value(headers, "cookie")),
                ),
                headers={
                    "X-Vool-Workstation-Version": VOOL_WORKSTATION_DEPLOYMENT_VERSION,
                    "X-Vool-Workstation-Surface": "chat",
                    **CHAT_PAGE_HEADERS,
                },
            ),
            runtime,
        )

    if normalized_path == "/settings":
        # VOOL Settings: one organised surface for values that used to be spread across a long
        # chat modal, the composer popover and a plugins dialog. Served from THIS runtime on THIS
        # origin, so the native Settings window and a browser tab are the same page against the
        # same backend - a second window, never a second runtime. Every control it renders writes
        # through an endpoint that already exists and already carries that value's authority,
        # gate and receipt; the page itself owns no state.
        from core.vool_settings_page import render_vool_settings_html

        return apply_runtime_headers(
            html_response(
                200,
                render_vool_settings_html(
                    build_commit=str((runtime.runtime_version_stamp or {}).get("commit") or ""),
                    ui_locale=resolve_page_locale(query, headers),
                    appearance=page_appearance(_header_value(headers, "cookie")),
                ),
                headers={
                    "X-Vool-Workstation-Version": VOOL_WORKSTATION_DEPLOYMENT_VERSION,
                    "X-Vool-Workstation-Surface": "settings",
                    **WALLET_PAGE_FRAMING_HEADERS,
                },
            ),
            runtime,
        )

    if normalized_path == "/setup":
        # VOOL guided setup: one step per screen, served from THIS runtime on THIS origin exactly
        # like /settings (a native window, a tab or the chat's frame overlay all load the same
        # page against the same backend). The page owns no state: done-ness is derived by
        # core/setup_progress.py and every control writes through a door that already exists.
        from core.vool_setup_page import render_vool_setup_html

        return apply_runtime_headers(
            html_response(
                200,
                render_vool_setup_html(
                    build_commit=str((runtime.runtime_version_stamp or {}).get("commit") or ""),
                    ui_locale=resolve_page_locale(query, headers),
                    appearance=page_appearance(_header_value(headers, "cookie")),
                ),
                headers={
                    "X-Vool-Workstation-Version": VOOL_WORKSTATION_DEPLOYMENT_VERSION,
                    "X-Vool-Workstation-Surface": "setup",
                    **WALLET_PAGE_FRAMING_HEADERS,
                },
            ),
            runtime,
        )

    if normalized_path == "/api/screen-privacy":
        # "Hide my name on screen": what an open page needs to follow the switch live. Off carries
        # no names. Owner-local like every projection of this machine's identity.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import screen_privacy

        return apply_runtime_headers(json_response(200, screen_privacy.config()), runtime)

    if normalized_path == "/api/today":
        # Today in VOOL (core/today_view.py): reminders, today's calendar, open to-dos and unfinished
        # goals, read fresh from the stores that own them. Owner-local: it names the person's plans.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import today_view

        return apply_runtime_headers(json_response(200, today_view.today()), runtime)

    if normalized_path == "/api/spend":
        # AI spending (core/ai_spend.py): paid model spend from the ledger the caps are enforced on,
        # against the limits that ledger enforces, for today, this month and one chat.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import ai_spend

        session_q = str((query.get("session_id") or [""])[0] or "").strip()[:200]
        return apply_runtime_headers(json_response(200, ai_spend.overview(session_id=session_q)), runtime)

    if normalized_path == "/api/doctor":
        # VOOL Doctor (core/vool_doctor.py): each part VOOL depends on, read fresh from its owner, with
        # its repair. Nothing goes online. Owner-local: it names this computer's folders and devices.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import vool_doctor

        return apply_runtime_headers(json_response(200, vool_doctor.run_checks(runtime)), runtime)

    if normalized_path == "/api/setup/state":
        # The derived first-run setup state (core/setup_progress.py): which steps are really done,
        # read fresh from the authorities that own each value. A plain local read -- no provider,
        # no model, no Keychain -- so Settings may read it at boot. Owner-local like every other
        # projection of the operator's configuration.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import setup_progress

        # The checklist presentation resolves through the requester's own UI locale
        # (picker cookie > query), the same precedence every page render uses.
        return apply_runtime_headers(
            json_response(200, setup_progress.snapshot(locale=resolve_page_locale(query, headers))),
            runtime,
        )

    if normalized_path in {"/web0", "/null-browser"}:
        # The .null browser: a normal browser can't open a .null site (Arweave, behind
        # the resolver), so VOOL serves this entry page. Served here on the always-on
        # API server (11435) - the Meet server (8766) is not guaranteed to be running -
        # and the page's own JS talks back to this same origin.
        from core.null_browser_page import render_null_browser_html

        return apply_runtime_headers(
            html_response(
                200,
                # The page speaks the person's UI language: same precedence as every page
                # render (?ui_locale= > the picker's cookie > en). Display only.
                render_null_browser_html(locale=resolve_page_locale(query, headers)),
                headers={
                    "X-Vool-Workstation-Version": VOOL_WORKSTATION_DEPLOYMENT_VERSION,
                    "X-Vool-Workstation-Surface": "web0-browser",
                },
            ),
            runtime,
        )

    if normalized_path == "/api/web0/settings":
        # The Web0 switch's read side (Settings > Advanced reads this). The state
        # file lives in the daemon-owned data area; the write side is the POST
        # below. Same Host-header guard as every other settings route.
        # settings.web0.show owns the read.
        from core.command_registry.legacy import forward as _cr_forward

        _w0_status, _w0_payload = _cr_forward("settings.web0.show", {})
        return apply_runtime_headers(json_response(_w0_status, _w0_payload), runtime)

    if normalized_path == "/api/web0/resolve":
        # Read-only: a .null NAME -> its Arweave content URL, so the /web0 browser can
        # load the live site. This is a public on-chain read + a public Arweave gateway
        # URL; no key, no signing, no payment (distinct from the /api/null dial path).
        # The product's Web0 switch lives HERE, at the boundary: while it is off the
        # lookup refuses before any resolver or RPC work (core.web0_settings).
        from core.web0_settings import WEB0_OFF_MESSAGE, web0_enabled

        if not web0_enabled():
            values = query.get("name") or query.get("q") or []
            name = _normalize_web0_name(str(values[0]) if values else "")
            return apply_runtime_headers(
                json_response(
                    403,
                    {"ok": False, "name": name, "code": "web0_off", "error": WEB0_OFF_MESSAGE},
                ),
                runtime,
            )
        return apply_runtime_headers(_web0_resolve_response(query), runtime)

    if normalized_path == "/":
        return apply_runtime_headers(text_response(200, "Ollama is running"), runtime)

    if normalized_path == "/api/tags":
        capability_snapshot = capability_snapshot_with_runtime(runtime, capability_snapshot_provider)
        payload = _ollama_tag_payload(capability_snapshot=capability_snapshot, model_name=model_name, runtime=runtime)
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/v1/models":
        capability_snapshot = capability_snapshot_with_runtime(runtime, capability_snapshot_provider)
        payload = _openai_models_payload(capability_snapshot=capability_snapshot, model_name=model_name)
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path in {"/healthz", "/v1/healthz"}:
        capability_snapshot = _health_capability_snapshot(runtime, capability_snapshot_provider)
        payload = {
            "ok": True,
            "agent": runtime.display_name,
            "daemon": runtime.daemon is not None,
            "runtime": dict(runtime.runtime_version_stamp or {}),
            "capabilities": capability_snapshot,
            # Plugin STORAGE state, read from the record the boot probe left -- never a directory
            # open on the health path (the native host gates the window on this endpoint, and a
            # plugin folder that stalls is exactly the condition it must keep answering through).
            "plugins": _plugin_storage_health_summary(),
        }
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path in {"/api/runtime/version", "/v1/runtime/version"}:
        return apply_runtime_headers(json_response(200, dict(runtime.runtime_version_stamp or {})), runtime)

    if normalized_path in {"/api/runtime/capabilities", "/v1/runtime/capabilities"}:
        capability_snapshot = capability_snapshot_with_runtime(runtime, capability_snapshot_provider)
        return apply_runtime_headers(json_response(200, capability_snapshot), runtime)

    if normalized_path == "/api/runtime/sessions":
        summary_only = str((query.get("summary") or [""])[0]).lower() in {"1", "true"}
        sessions = list_runtime_sessions(limit=100, include_execution_history=False) if summary_only else list_runtime_sessions(limit=100)
        return apply_runtime_headers(json_response(200, {"sessions": sessions}), runtime)

    if normalized_path == "/api/runtime/unresolved-effects":
        # A6 surface (NIA-006): every active unresolved effect with its immutable
        # resolution history, so an UNKNOWN in a send-message/payment intent is a
        # visible row the owner can act on — not a forever-block buried in receipts.
        # Read-only; the state-changing twin lives in dispatch_post (loopback-only).
        from core.runtime_continuity import (
            list_active_unresolved_effects,
            list_unresolved_effect_resolutions,
        )

        try:
            rows = list_active_unresolved_effects(limit=100)
            for row in rows:
                try:
                    row["resolutions"] = list_unresolved_effect_resolutions(
                        row.get("logical_effect_id") or ""
                    )
                except Exception:
                    row["resolutions"] = []
            payload = {"ok": True, "unresolved_effects": rows}
        except Exception as exc:
            # A read that failed is a server failure, reported as HTTP 500 with a
            # stable diagnostic -- never an error body riding a success status.
            from core.web.request_ids import resolve_request_id

            return apply_runtime_headers(
                json_response(
                    500,
                    diagnostics.with_diagnostic(
                        {"ok": False, "error": safe_error_text(exc)},
                        diagnostics.diagnostic_envelope(
                            f"{diagnostics.NAMESPACE}.unknown",
                            detail=safe_error_text(exc),
                            correlation_id=resolve_request_id(headers),
                            http_status=500,
                        ),
                    ),
                ),
                runtime,
            )
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/chat/sessions":
        # Sidebar list: distinct chat threads from the conversation log (verbatim user/assistant
        # turns), distinct from /api/runtime/sessions which is the task-rail/event view.
        from core.persistent_memory import list_conversation_sessions

        # The page is capped, so the sidebar cannot count from it. It used to: the group headers
        # rendered `general.length` over the 100 rows this endpoint returned, against 2,005 real
        # chats. Deleting a chat freed a slot, the next chat by recency slid into the window, and
        # since most chats are unbound that arrival was almost always a General one -- so deleting
        # a chat OUT of a project made General appear to grow, and deleting one IN General left the
        # number unchanged because one left as another arrived. Neither number was ever wrong about
        # the page; both were wrong about the chats. Counts are computed over every chat and sent
        # alongside, keyed by project id with "" for unbound, and archived rows are excluded to
        # match what the sidebar groups.
        # While a restart's store read can still fail, the answer is "starting" and the page
        # retries -- an empty "no chats" list is only ever sent over a read that happened.
        try:
            every_session = list_conversation_sessions(limit=1_000_000)
            counts: dict[str, int] = {}
            for row in every_session:
                if row.get("archived"):
                    continue
                counts[str(row.get("project_id") or "")] = (
                    counts.get(str(row.get("project_id") or ""), 0) + 1
                )
            # Pinned chats ride along whatever their recency: a chat pinned months ago is exactly the
            # one that would otherwise fall outside the 100-row page.
            from core.chat_housekeeping import pinned_chat_ids_from

            pinned_at = pinned_chat_ids_from({str(r.get("session_id") or ""): r for r in every_session})
            for row in every_session:
                sid = str(row.get("session_id") or "")
                row["pinned"] = sid in pinned_at
                row["pinned_at"] = pinned_at.get(sid, "")
            page = [r for r in every_session if r["pinned"]] + [r for r in every_session if not r["pinned"]][:100]
        except Exception:
            # Fail closed with plain words: no traceback, no error text riding the body.
            return apply_runtime_headers(json_response(503, {"ok": False, "state": "starting"}), runtime)
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "state": "ready",
                    "sessions": page,
                    "counts": counts,
                    "total": sum(counts.values()),
                    "page_size": 100,
                },
            ),
            runtime,
        )

    if normalized_path in ("/api/chat/import/sources", "/api/chat/import/status", "/api/chat/import/batches"):
        # Bring chats from other AI apps (Settings): which local apps are present (existence
        # checks only) and how a running import is going. Owner-only, same guards as X setup.
        from core.web.api.chat_import_api import handle_get as _chat_import_get

        _ci_status, _ci_payload = _chat_import_get(normalized_path, headers=headers, client_host=client_host)
        return apply_runtime_headers(json_response(_ci_status, _ci_payload), runtime)

    if normalized_path == "/api/chat/attachments/limits":
        # The rules the composer states up front, from the same tables the door enforces.
        from core.chat_attachments import limits_payload

        return apply_runtime_headers(json_response(200, limits_payload()), runtime)

    if normalized_path == "/api/chat/attachments":
        # A chat's staged-but-unsent attachments, so a reload can paint its draft chips again.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import chat_attachments

        att_session = str((query.get("session") or [""])[0] or "").strip()
        try:
            items = chat_attachments.list_staged(att_session) if att_session else []
        except chat_attachments.AttachmentRefused as exc:
            return apply_runtime_headers(json_response(exc.http_status, exc.to_dict()), runtime)
        return apply_runtime_headers(json_response(200, {"session_id": att_session, "attachments": items}), runtime)

    if normalized_path == "/api/chat/attachments/documents":
        # The chat's documents that still hold bytes (sent, retained), for retrieval and export.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import chat_attachments

        doc_session = str((query.get("session") or [""])[0] or "").strip()
        try:
            documents = chat_attachments.list_documents(doc_session) if doc_session else []
        except chat_attachments.AttachmentRefused as exc:
            return apply_runtime_headers(json_response(exc.http_status, exc.to_dict()), runtime)
        return apply_runtime_headers(json_response(200, {"session_id": doc_session, "documents": documents}), runtime)

    if normalized_path == "/api/chat/attachments/preview":
        # The stored bytes of an item the SAME chat staged: an image (metadata-stripped) for its
        # thumbnail, or a document's exact text for its expandable preview -- before the turn,
        # after it (documents are retained), and 410 once the document was erased.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import chat_attachments
        from core.chat_session_identity import canonical_chat_session_id

        att_session = str((query.get("session") or [""])[0] or "").strip()
        att_id = str((query.get("id") or [""])[0] or "").strip()
        try:
            found = chat_attachments.read_staged_bytes(session_id=att_session, attachment_id=att_id) if att_session and att_id else None
        except chat_attachments.AttachmentRefused:
            found = None
        if found is None:
            erased = chat_attachments.get_record(att_id) if att_session and att_id else None
            # Records are keyed by the chat's identity, not by the raw handle a client happened
            # to send, so this comparison resolves through the same authority the doors use.
            erased_owner = canonical_chat_session_id(att_session)
            if erased and erased.get("session_id") == erased_owner and erased.get("state") == "erased":
                return apply_runtime_headers(json_response(410, {"error": "erased", "message": "This document was erased from the chat."}), runtime)
            return apply_runtime_headers(json_response(404, {"error": "not found"}), runtime)
        record, data = found
        if record.get("document"):
            content_type = f"{record['media_type']}; charset=utf-8"
        elif record.get("kind") == "image":
            content_type = str(record["media_type"])
        else:
            return apply_runtime_headers(json_response(404, {"error": "not found"}), runtime)
        return apply_runtime_headers(
            ApiResponse(
                status=200,
                content_type=content_type,
                body=data,
                headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
            ),
            runtime,
        )

    if normalized_path == "/api/chat/export":
        # PB05 chat export (additive delegation): the ENTIRE selected conversation as
        # TXT or Markdown, collected from the persisted transcript under a stable
        # server-side snapshot with paginated reads — not the rendered DOM and not a
        # last-N window. This is the ONLY arm: the route's guards, collection and
        # formatting live in core.web.api.chat_export_api; nothing existing is rewritten.
        from core.web.api.chat_export_api import handle_chat_export_get

        return handle_chat_export_get(query=query, runtime=runtime, client_host=client_host)

    if normalized_path == "/api/chat/deliverable":
        # A file the assistant built in this chat (core.deliverables), downloaded by its owner.
        # Guards, lookup and headers live in core.web.api.deliverables_api.
        from core.web.api.deliverables_api import handle_deliverable_get

        return handle_deliverable_get(query=query, runtime=runtime, client_host=client_host)

    if normalized_path == "/api/context/pages":
        # C09/C13 turn-context inspect (additive delegation): scoped, provenance-
        # carrying inspection of the context pages real turns admit; bytes are
        # opt-in and the read is principal-bounded. The route's guards and
        # records live in core.web.api.context_pages_api; nothing existing is
        # rewritten.
        from core.web.api.context_pages_api import handle_context_pages_get

        return handle_context_pages_get(query=query, runtime=runtime, client_host=client_host)

    if normalized_path == "/api/chat/history":
        # Reload a past thread's transcript so the sidebar can reopen it as [{role, content}].
        from core.persistent_memory import recent_conversation_events

        session_id = str((query.get("session") or [""])[0] or "").strip()
        try:
            limit = int(str((query.get("limit") or ["200"])[0] or "200").strip())
        except ValueError:
            limit = 200
        messages: list[dict[str, str]] = []
        if session_id:
            from core.context_namespace import load_chat_namespace

            namespace = load_chat_namespace(session_id)
            if (
                namespace is not None
                and namespace.lifecycle_state == "deleted"
            ):
                return apply_runtime_headers(
                    json_response(404, {"error": "session not found"}),
                    runtime,
                )
            # A chat brought in from another app: its messages come first, as history. They
            # are marked `imported` so the page shows them and never sends them to a model.
            if not str((query.get("event_kind") or [""])[0]):
                from core.chat_import.store import imported_history_messages

                messages.extend(imported_history_messages(session_id))
            # `include_artifacts=True` is what makes this the TRANSCRIPT reader rather than
            # a recall reader: assistant-authored artifacts (a council verdict card) are
            # part of what the chat log shows and part of nothing the model is fed.
            # One group of messages per transcript row, so a mid-task exchange can be placed inside
            # the turn it happened in (interleave_followup_messages below).
            _row_spans: list[tuple[dict[str, Any], int]] = []
            _rows_base = len(messages)
            for event in recent_conversation_events(
                session_id, limit=max(1, min(limit, 500)), include_artifacts=True
            ):
                _row_spans.append((event, len(messages)))
                # Background refresh uses the same governed transcript projection,
                # with only reminder artifacts crossing the wire.
                # one kind, or several comma-separated (reminders and paid AI answers share the idle refresh)
                event_kinds = {k for k in str((query.get("event_kind") or [""])[0]).split(",") if k}
                if event_kinds and str(event.get("artifact_kind") or "") not in event_kinds:
                    continue
                user_text = str(event.get("user") or "").strip()
                assistant_text = str(event.get("assistant") or "").strip()
                # `ts` is written once per turn, right after the assistant's answer completes (see
                # append_conversation_event) -- a genuine persisted completion time for the
                # assistant side. It is deliberately NOT attached to the user message: this store
                # has no separately-recorded moment the user actually sent their message, and
                # reusing the completion timestamp for that would mislabel it as something it
                # isn't. The live session already shows the real send instant (captured client-side
                # at the moment of sending); only the reload path is missing it, and that gap is a
                # real backend contract gap, not something to paper over here.
                turn_ts = event.get("ts")
                if user_text:
                    user_row: dict[str, Any] = {"role": "user", "content": user_text}
                    # The attachment receipt the runtime wrote with this turn: names, kinds, sizes
                    # and outcomes, so a reload paints the chips the turn actually carried.
                    attachment_receipt = event.get("attachments")
                    if isinstance(attachment_receipt, list) and attachment_receipt:
                        user_row["attachments"] = [
                            {
                                key: entry.get(key)
                                for key in ("id", "name", "kind", "media_type", "size_bytes", "outcome", "document", "sha256", "chars", "lines", "state")
                                if key in entry
                            }
                            for entry in attachment_receipt
                            if isinstance(entry, dict)
                        ]
                    messages.append(user_row)
                if not assistant_text and str(event.get("commit_state") or "") == "stopped":
                    # The person stopped this turn: no reply was kept, and the page's stopped
                    # marker is painted here, in the reader's app language. `stopped` types it so
                    # a client never has to recognise the words.
                    from core.persistent_memory import _stopped_marker_text

                    stopped_message: dict[str, Any] = {
                        "role": "assistant",
                        "content": _stopped_marker_text(resolve_page_locale(query, headers)),
                        "ts": turn_ts,
                        "stopped": True,
                    }
                    if str(event.get("request_id") or "").strip():
                        stopped_message["request_id"] = str(event.get("request_id") or "").strip()
                    messages.append(stopped_message)
                    continue
                if assistant_text:
                    # A7 W5 (S13) + A8 availability gate: the CONTENT is gated,
                    # not the label. Verified bytes require an AVAILABLE
                    # governing finalization; WITHHELD/ERASED payloads are
                    # never served — typed marker, no bytes, never regenerated.
                    # Lineage (the event's request_id) is authoritative; the
                    # content-hash verdict covers legacy pre-lineage turns
                    # (erasure digest tombstones make post-erase lookups
                    # deterministic even though the a7 hash is salted).
                    from core.finalization import (
                        AVAILABILITY_AVAILABLE,
                        AVAILABILITY_ERASED,
                        AVAILABILITY_WITHHELD,
                        get_finalization_by_content,
                        get_finalization_by_request_id,
                        owner_view_principal,
                        payload_availability_for_text,
                    )

                    event_request_id = str(event.get("request_id") or "").strip()
                    binding = None
                    if event_request_id:
                        try:
                            # A turn sent from the owner's paired phone or chat app is read as that
                            # device's own: its answer is judged by its own record, never by every
                            # answer that shares its words (core.finalization.owner_view_principal).
                            binding = get_finalization_by_request_id(
                                event_request_id, principal=owner_view_principal(event_request_id)
                            )
                        except Exception:
                            binding = None
                    if binding is not None:
                        availability = str(binding.get("availability") or "")
                    else:
                        availability = payload_availability_for_text(assistant_text)
                        if availability == AVAILABILITY_AVAILABLE:
                            binding = get_finalization_by_content(assistant_text)
                    if availability in (AVAILABILITY_WITHHELD, AVAILABILITY_ERASED):
                        messages.append(
                            {
                                "role": "assistant",
                                "content": "",
                                "ts": turn_ts,
                                "a7": {
                                    "status": "unavailable_by_policy",
                                    "availability": availability,
                                },
                            }
                        )
                        continue
                    if binding is not None and availability == AVAILABILITY_AVAILABLE:
                        a7_marker = {
                            "status": "verified",
                            "finalization_id": str(binding.get("finalization_id") or ""),
                            "semantic_result_id": str(binding.get("semantic_result_id") or ""),
                            "content_hash": str(binding.get("content_hash") or ""),
                        }
                    else:
                        # No governing AVAILABLE truth: honest legacy label
                        # (LEGACY_UNKNOWN or no governance record at all).
                        a7_marker = {"status": "legacy_unverified"}
                    assistant_message = {
                        "role": "assistant",
                        "content": assistant_text,
                        "ts": turn_ts,
                        "a7": a7_marker,
                    }
                    # The canonical turn identity rides with the message, so the Proof Chip
                    # addresses its read by (session, request) instead of guessing by position
                    # or content. Additive: clients that ignore it are unchanged. Empty on
                    # legacy rows means no chip — an absent identity is never invented.
                    if event_request_id:
                        assistant_message["request_id"] = event_request_id
                    # A typed artifact row keeps its identity across the wire, so a client
                    # can rebuild the card it stands for without parsing prose. The prose
                    # marker inside `content` remains the contract for clients that
                    # predate this field — they render a readable summary either way.
                    artifact_kind = str(event.get("artifact_kind") or "").strip()
                    if artifact_kind:
                        artifact_meta = event.get("artifact")
                        assistant_message["artifact"] = {
                            "kind": artifact_kind,
                            **(artifact_meta if isinstance(artifact_meta, dict) else {}),
                        }
                    messages.append(assistant_message)
            if any(str(_ev.get("followup_of_request_id") or "").strip() for _ev, _ in _row_spans):
                from core.web.api.runtime import interleave_followup_messages

                _bounds = [start for _, start in _row_spans] + [len(messages)]
                messages[_rows_base:] = interleave_followup_messages(
                    [(_ev, messages[_bounds[k] : _bounds[k + 1]]) for k, (_ev, _) in enumerate(_row_spans)]
                )
        # A turn cut off by VOOL stopping (a restart mid-reply) left nothing in the transcript: the
        # exchange is written only when its reply finalizes, so the chat reopened empty and the
        # question was lost (0.7.8 sweep block 3, INTERRUPT-01). The runtime's interrupted-turn
        # record supplies the question, marked `interrupted` so the page shows it with Ask again
        # and never sends it to a model as context. Only when the cut-off turn is the chat's last:
        # a turn finished after it means the person already moved on.
        if session_id and not str((query.get("event_kind") or [""])[0]):
            interrupted_row = _interrupted_question_row(session_id, messages)
            if interrupted_row is not None:
                messages.append(interrupted_row)
        # Private chat (core.private_chat): the page shows the ghost while the chat is private.
        # Present only when it is, so an ordinary chat's history is byte-identical.
        history_payload: dict[str, Any] = {"session_id": session_id, "messages": messages}
        if session_id:
            from core.private_chat import is_private

            if is_private(session_id):
                history_payload["private_chat"] = True
        return apply_runtime_headers(
            json_response(200, history_payload),
            runtime,
        )

    if normalized_path == "/api/chat/proof":
        # The Proof Chip's read door: ONE served turn's evidence, projected read-only by
        # core.proof_projection from the stores that own it. The route owns no evidence logic —
        # binding (session+request) and the honest state vocabulary live in the projection, so
        # the API can never show a friendlier truth than the module derives. A pair that does
        # not bind to a served turn is a typed 404, never "the latest record".
        from core.proof_projection import ProofNotBound, build_turn_proof

        proof_session = str((query.get("session") or [""])[0] or "").strip()
        proof_request = str((query.get("request_id") or [""])[0] or "").strip()
        if not proof_session or not proof_request:
            return apply_runtime_headers(
                json_response(400, {"error": "session and request_id are required"}),
                runtime,
            )
        try:
            from core.finalization import owner_view_principal

            proof_payload = build_turn_proof(
                session_id=proof_session,
                request_id=proof_request,
                principal=owner_view_principal(proof_request),
            )
        except ProofNotBound as exc:
            return apply_runtime_headers(
                json_response(404, {"error": "proof_not_bound", "detail": str(exc)}),
                runtime,
            )
        return apply_runtime_headers(json_response(200, proof_payload), runtime)

    if normalized_path == "/api/chat/pins":
        # Pinned messages for one chat (owner-local snapshots). Backs the header pin panel.
        # A8 gate: pins whose governing payload is WITHHELD/ERASED are not served.
        from core import message_pins

        session_id = str((query.get("session") or [""])[0] or "").strip()
        return apply_runtime_headers(
            json_response(200, {"session_id": session_id, "pins": message_pins.list_servable_pins(session_id)}),
            runtime,
        )

    # ---- First-Run Pact + provider choice: owner GET projections (thin adapters) ----
    if normalized_path in {"/api/onboarding/pact", "/api/onboarding/state", "/api/intake/quarantine/list"}:
        from core.web.api import onboarding_endpoints as _first_run_api

        response = _first_run_api.handle_pact_get(normalized_path, query, runtime, client_host=client_host)
        if response is None:
            response = _first_run_api.handle_provider_get(normalized_path, query, runtime, client_host=client_host)
        return response

    if normalized_path in {"/api/profile", "/api/profile/export"}:
        # Operator Profile (P1): what VOOL remembers about the operator. Owner-local, A8-gated at
        # the source (a WITHHELD/ERASED item is not in the listing), chat-scoped items only for
        # the chat named in ?session=. Values only -- an account preference is an opaque
        # credential reference; no secret can be in this store by construction.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import operator_profile
        from core.request_trust import OWNER_LOCAL_KEY

        principal = operator_profile.principal_for_request({OWNER_LOCAL_KEY: True, "surface": "web"})
        if normalized_path == "/api/profile/export":
            return apply_runtime_headers(json_response(200, {"ok": True, **operator_profile.export_profile(principal)}), runtime)
        session_id = str((query.get("session") or [""])[0] or "").strip()
        if session_id:
            # The same canonicalization the chat door applies to a client session handle, so a
            # chat-scoped item is listed for the chat that owns it. (Module-level name: a
            # function-local import here shadowed it for the whole function and raised
            # UnboundLocalError on the earlier /api/runtime/operator-snapshot use.)
            session_id = stable_openclaw_session_id(body={"session_id": session_id}, history=[], headers={})
        items = [i.as_dict() for i in operator_profile.list_items(principal, session_id=session_id)]
        candidates = [
            {**i.as_dict(), "candidate_id": i.item_id, "text": _profile_candidate_text(i),
             "actions": ["replace", "scope", "keep"] if i.conflict_with else ["save", "edit", "only_this_chat"]}
            for i in operator_profile.list_items(principal, include_candidates=True, session_id=session_id)
            if i.status == "candidate"
        ]
        return apply_runtime_headers(json_response(200, {
            "ok": True,
            "principal_known": bool(principal),
            "paused": operator_profile.is_paused(principal),
            "items": items,
            "candidates": candidates,
            "scopes": list(operator_profile.SCOPES),
            "categories": {k: v["label"] for k, v in operator_profile.CATEGORIES.items()},
        }), runtime)

    if normalized_path == "/api/settings/prefs":
        # Read the user-facing preferences the Settings panel controls (behaviour + limits). The
        # user's name is an Operator Profile item now; it is echoed here read-only for older
        # clients and resolved through the profile authority (A8-gated), never the JSON field.
        from core.command_registry.legacy import forward as _cr_forward

        _sp_status, _sp_payload = _cr_forward("settings.prefs.list", {}, client_host=client_host)
        return apply_runtime_headers(json_response(_sp_status, _sp_payload), runtime)

    if normalized_path == "/api/settings/credentials":
        # Settings surface: list stored credential NAMES + non-secret labels so the UI can show which
        # cloud keys are connected. Never returns the secret value (list_credentials is name+label
        # only). Loopback-only, like every route (Host-header guard applies upstream).
        from core.command_registry.legacy import forward as _cr_forward

        _sc_status, _sc_payload = _cr_forward("settings.credentials.list", {}, client_host=client_host)
        return apply_runtime_headers(json_response(_sc_status, _sc_payload), runtime)

    if normalized_path == "/api/settings/connections":
        # Settings → Connections: where each provider card stands (off, working, needs attention,
        # not checked yet, built in). Presence in the credential index plus the last Test verdict
        # only: no key is read and nothing goes online.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.provider_cards import connection_states

        return apply_runtime_headers(json_response(200, {"ok": True, "states": connection_states()}), runtime)

    if normalized_path == "/api/settings/skill-keys":
        # Settings → Connections → Skill keys: the Keychain entries installed skills ask for and
        # whether each is there. Names and states only; no value is ever read (core/skill_keys.py).
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.skill_keys import listing as _skill_key_listing

        return apply_runtime_headers(json_response(200, {"ok": True, "keys": _skill_key_listing()}), runtime)

    if normalized_path == "/api/contacts":
        # Owner-local, read-only: the saved contacts, or a search by name, alias or part of an address (core.contacts).
        # The model's contacts.* tools read the same owner; the owner's edits live in dispatch_post.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _cl_status, _cl_payload = _cr_forward("contacts.book.list", {"payload": {"query": (query.get("q") or [""])[0]}}, client_host=client_host)
        return apply_runtime_headers(json_response(_cl_status, _cl_payload), runtime)

    if normalized_path == "/api/contacts/detail":
        # Owner-local, read-only: one contact with every entry, where each came from, and its change journal.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _cd_status, _cd_payload = _cr_forward("contacts.book.detail", {"payload": {"contact_id": (query.get("id") or [""])[0]}}, client_host=client_host)
        return apply_runtime_headers(json_response(_cd_status, _cd_payload), runtime)

    if normalized_path == "/api/contacts/resolve":
        # Owner-local, read-only: the quick chooser's check that a name maps back to exactly one saved entry.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _cz_payload_in = {key: (query.get(key) or [""])[0] for key in ("name", "kind", "label", "network", "chain", "channel", "account")}
        _cz_status, _cz_payload = _cr_forward("contacts.book.resolve", {"payload": _cz_payload_in}, client_host=client_host)
        return apply_runtime_headers(json_response(_cz_status, _cz_payload), runtime)

    if normalized_path == "/api/contacts/options":
        # Owner-local, read-only: the entry kinds, messaging channels and wallet networks the Contacts form offers.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _co_status, _co_payload = _cr_forward("contacts.book.options", {"payload": {}}, client_host=client_host)
        return apply_runtime_headers(json_response(_co_status, _co_payload), runtime)


    if normalized_path == "/api/email/accounts":
        # Owner-local: the configured email accounts as identities and capabilities (never a secret),
        # the operator's chosen default, and what a read and a send would select right now
        # (core.email_accounts). Read lazily by Settings > Email: it lists credential NAMES.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _ea_status, _ea_payload = _cr_forward("email.accounts.list", {}, client_host=client_host)
        return apply_runtime_headers(json_response(_ea_status, _ea_payload), runtime)
    if normalized_path == "/api/email/recovery":
        # Owner-local, read-only: the draft store's recovery hold in plain terms -- what was preserved,
        # the Message-IDs and accounts the damaged bytes named, the checks recorded, the current
        # generation and the exact effect an acknowledgement would have. The state-changing twins
        # (acknowledge, check) live in dispatch_post.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _er_status, _er_payload = _cr_forward("email.recovery.status", {}, client_host=client_host)
        return apply_runtime_headers(json_response(_er_status, _er_payload), runtime)

    if normalized_path == "/api/contacts/suggestions":
        # Owner-local, read-only: destinations read from untrusted content that wait for the owner's confirmation.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _cs_status, _cs_payload = _cr_forward("contacts.book.suggestions", {"payload": {}}, client_host=client_host)
        return apply_runtime_headers(json_response(_cs_status, _cs_payload), runtime)

    if normalized_path == "/api/contacts/import/sources":
        # Owner-local, read-only: import sources (Apple Contacts, Google, Microsoft), their state and recovery, and the
        # verified credential bindings an import may name (names and accounts only, never a secret).
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _ci_status, _ci_payload = _cr_forward("contacts.import.sources", {"payload": {}}, client_host=client_host)
        return apply_runtime_headers(json_response(_ci_status, _ci_payload), runtime)

    if normalized_path == "/api/contacts/operations":
        # Owner-local, read-only: changes to saved contacts that wait for the owner's PIN or password, each with its review.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _cop_status, _cop_payload = _cr_forward("contacts.operations.list", {"payload": {}}, client_host=client_host)
        return apply_runtime_headers(json_response(_cop_status, _cop_payload), runtime)

    if normalized_path == "/api/contacts/operations/detail":
        # Owner-local, read-only: one change with the saved contact as it is, the exact change and every lookalike name.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _cod_status, _cod_payload = _cr_forward("contacts.operations.detail", {"payload": {"operation_id": (query.get("id") or [""])[0]}}, client_host=client_host)
        return apply_runtime_headers(json_response(_cod_status, _cod_payload), runtime)

    if normalized_path == "/api/contacts/credential":
        # Owner-local, read-only: whether the PIN or password that protects contact changes is set, and any lock (never a secret).
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _ccs_status, _ccs_payload = _cr_forward("contacts.credential.status", {"payload": {}}, client_host=client_host)
        return apply_runtime_headers(json_response(_ccs_status, _ccs_payload), runtime)

    if normalized_path == "/api/cloud/providers":
        # The provider catalog for the Settings selector: id + label + key-id style, so the UI can
        # offer "Auto-detect / OpenAI / Anthropic / …" without hardcoding the list. No secrets.
        # `key_from_environment` says, by presence only, that the provider's key comes from the
        # environment (the lane routes on it although no Settings slot holds it), so the picker can
        # count it as connected. A custom endpoint needs its base URL there too.
        from core.cloud_providers import PROVIDERS, env_key_present

        def _env_keyed(cfg) -> bool:
            if not env_key_present(cfg.provider_id):
                return False
            if cfg.base_url_env_names:
                import os as _os

                return any(str(_os.environ.get(name) or "").strip() for name in cfg.base_url_env_names)
            return True

        provider_rows = [
            {"id": cfg.provider_id, "label": cfg.label, "model_id_style": cfg.model_id_style,
             "user_base_url": cfg.user_base_url, "auth_placement": cfg.auth_placement,
             "key_from_environment": _env_keyed(cfg)}
            for cfg in PROVIDERS.values()
        ]
        from core.plugin_providers import provider_rows as plugin_provider_rows

        provider_rows.extend(plugin_provider_rows())
        return apply_runtime_headers(json_response(200, {"providers": provider_rows}), runtime)

    if normalized_path == "/api/search/providers":
        # The web-search BYOK catalog for Settings: which providers exist, whether each currently
        # holds a key, and where to get one. Presence only — never a key, and no live calls (the
        # Test button is the only path that spends a provider request).
        from core.command_registry.legacy import forward as _cr_forward

        _sr_status, _sr_payload = _cr_forward("search.providers", {}, client_host=client_host)
        return apply_runtime_headers(json_response(_sr_status, _sr_payload), runtime)

    if normalized_path == "/api/discovery":
        # Provider capability discovery truth for the Settings surface: per provider, the
        # model rows with provenance (observed/documented/unknown), freshness and expiry, the
        # last refresh's own outcome word, and missing (disappeared) models kept and labelled.
        # Read-only, cache-only — no network here; the refresh door is the only one that calls
        # out. Never any key material: the store holds digests and endpoint origins only.
        from core.credential_intelligence.discovery import discovery_snapshot

        return apply_runtime_headers(json_response(200, {"providers": discovery_snapshot()}), runtime)

    if normalized_path == "/api/addons":
        from core.addon_store import catalog
        return apply_runtime_headers(json_response(200, catalog()), runtime)

    if normalized_path == "/api/plugins/lifecycle":
        # The nine lifecycle acts as state, not as presence on disk. Read-only: what is installed,
        # what is verified, what is enabled, what is REVOKED, and which packs are actually
        # available to the model right now.
        from core.plugin_lifecycle import lifecycle_snapshot

        return apply_runtime_headers(json_response(200, lifecycle_snapshot()), runtime)

    if normalized_path == "/api/learning/procedures":
        # PB01 hook 4 — the operator's INSPECTION surface for learned procedures. Read-only and
        # secret-free: the records projection carries identity, status, counters, provenance and
        # bounded guidance — never raw step/receipt payloads.
        from core.learning import list_procedure_records

        return apply_runtime_headers(json_response(200, {"procedures": list_procedure_records()}), runtime)

    if normalized_path == "/api/repoops/sessions":
        from core.web.api.repoops_api import repo_sessions_payload

        return apply_runtime_headers(json_response(200, repo_sessions_payload()), runtime)

    if normalized_path == "/api/repoops/session":
        from core.web.api.repoops_api import repo_session_payload

        session_id = (query.get("id") or [""])[0]
        payload = repo_session_payload(str(session_id))
        return apply_runtime_headers(json_response(200 if payload.get("found") else 404, payload), runtime)

    if normalized_path == "/api/plugins":
        # The installed Plugins & Skills catalog for the console panel. Read-only, no secrets: reads
        # the local plugin monorepo (marketplace + manifests + SKILL.md frontmatter). Plugins give
        # VOOL powers; skills teach it how to use them.
        from core.plugin_catalog import read_plugin_catalog
        from core.registry.client import is_open

        return apply_runtime_headers(json_response(200, {**read_plugin_catalog(), "skill_codex_open": is_open()}), runtime)

    if normalized_path == "/api/skills":
        # The NATIVE skill library's inventory: every shipped skill with its version, enabled
        # state, and the typed reason when it is not available (prerequisite missing,
        # capability unavailable, contract invalid). Read-only and fail-soft; the catalog the
        # toolbelt console already reads carries the same rows under the native-library entry.
        # Skills the person added from Browse have no typed contract; they are listed too, with the
        # same On/Off that POST /api/skills/enable changes.
        from core.native_skill_library import added_skill_rows, skill_inventory

        rows = skill_inventory()
        rows += added_skill_rows({str(row.get("id") or "") for row in rows})
        return apply_runtime_headers(json_response(200, {"skills": rows}), runtime)

    if normalized_path == "/api/projects":
        # Codex-style projects: the folders a chat can be bound to for an isolated workspace + context.
        # Read-only; each entry is {id, name, root, created_at, exists}.
        from core import project_store

        return apply_runtime_headers(json_response(200, {"projects": project_store.list_projects()}), runtime)

    if normalized_path == "/api/files":
        # Everything VOOL has generated (renders, docs), newest first, for the console's Files panel.
        # Read-only; reads real folders (never invents entries).
        from core import generated_files

        return apply_runtime_headers(json_response(200, generated_files.list_generated_files()), runtime)

    if normalized_path == "/api/cloud/keys":
        # Every stored provider key (for the Settings keys panel): {kind, provider, label}. No secret,
        # no last-4 here — just which providers are keyed, so each can be tested individually.
        from core import credential_store, media_tools
        from core.cloud_providers import PROVIDERS, provider_for_slot

        keys: list[dict[str, Any]] = []
        with contextlib.suppress(Exception):
            for cred in credential_store.list_credentials():
                slot = str(cred.get("name") or "")
                prov = provider_for_slot(slot)
                if prov and prov in PROVIDERS:
                    keys.append({"kind": "cloud", "provider": prov,
                                 "label": str(getattr(PROVIDERS[prov], "label", "") or prov)})
        with contextlib.suppress(Exception):
            if media_tools.has_image_service():
                keys.append({"kind": "fal", "provider": "fal", "label": "fal.ai (images)"})
        return apply_runtime_headers(json_response(200, {"keys": keys}), runtime)

    if normalized_path == "/api/cloud/diagnostics":
        # Redacted support snapshot: names, labels, backend, masked last-4 — never a full secret
        # (credential_store.export_diagnostics is redacted by construction). Loopback-bound like the
        # rest of this API. Satisfies VOOL_MIGRATION.md §4 "export-diagnostics-with-secrets-redacted".
        from core import credential_store

        diag: dict[str, Any] = {"backend": "vault", "count": 0, "credentials": []}
        with contextlib.suppress(Exception):
            diag = credential_store.export_diagnostics()
        return apply_runtime_headers(json_response(200, diag), runtime)

    if normalized_path == "/api/model-tool-certification":
        # Read-only history. It is still not merged into provider capability truth -- ranking is
        # unchanged -- but it is no longer without effect: `core.final_answer_authorship` reads a
        # verified run to decide whether a model may take the final-answer author role, and the
        # surface names that effect rather than reporting "none" over a row that now decides
        # something.
        from core.local_model_tool_certification import (
            CERTIFICATION_ROUTING_EFFECT,
            certification_history,
            certification_status,
        )
        from core.model_registry import ModelRegistry

        provider_name = str((query.get("provider_name") or [""])[0] or "").strip()
        requested_model = str((query.get("model_name") or [""])[0] or "").strip()
        if not provider_name and not requested_model:
            return apply_runtime_headers(
                json_response(
                    200,
                    {
                        "runs": certification_history(limit=100),
                        "routing_effect": CERTIFICATION_ROUTING_EFFECT,
                    },
                ),
                runtime,
            )
        if not provider_name or not requested_model:
            return apply_runtime_headers(
                json_response(400, {"error": "provider_name and model_name are required together"}),
                runtime,
            )
        manifest = ModelRegistry().get_manifest(provider_name, requested_model)
        if manifest is None:
            return apply_runtime_headers(json_response(404, {"error": "model provider not found"}), runtime)
        return apply_runtime_headers(json_response(200, certification_status(manifest)), runtime)

    if normalized_path == "/api/models/local":
        # The read side of the local-model door: what Ollama actually has installed on this
        # machine, which of those lanes are registered here, and each lane's tool-certification
        # state. Registration is curated by default (boot registers the bundle's models, not
        # everything a user happens to have in Ollama), so an installed-but-unregistered model is
        # invisible to every other surface -- this listing is what makes it addressable at all.
        from core.local_compute_budget import apple_silicon_build_notice
        from core.local_model_policy import resolve_local_model_policy
        from core.local_model_readiness import plain_readiness, recommended_local_model
        from core.local_model_tool_certification import certification_status
        from core.model_registry import ModelRegistry
        from core.web.api.runtime import installed_ollama_model_inventory, is_text_generation_ollama_model

        policy = resolve_local_model_policy()
        models: list[dict[str, Any]] = []
        if not policy.local_models_disabled:
            registry = ModelRegistry()
            try:
                inventory = installed_ollama_model_inventory(timeout_seconds=5.0)
            except Exception:
                inventory = []
            # Which of them the local server holds in memory right now (`ollama ps`): the model
            # that is running, and the one using this computer's memory. A read only; nothing is
            # loaded or unloaded by asking. An unreadable answer marks none as loaded.
            try:
                from core.local_ollama_inventory import loaded_ollama_model_names

                loaded_now = set(loaded_ollama_model_names(timeout_seconds=2.0))
            except Exception:
                loaded_now = set()
            for item in inventory:
                if not is_text_generation_ollama_model(item.name):
                    continue
                manifest = registry.get_manifest("ollama-local", item.name)
                entry: dict[str, Any] = {
                    "model_name": item.name,
                    "loaded": item.name in loaded_now,
                    # Decimal GB, as Ollama and the Download button count it, so the model the
                    # button fetched shows the size it said (3.3 GB, not 3.1 "GB" of GiB).
                    "size_gb": round(float(item.size_bytes or 0) / 1e9, 1),
                    "registered": manifest is not None,
                    "enabled": bool(getattr(manifest, "enabled", False)),
                }
                entry["readiness"] = plain_readiness(None)
                if manifest is not None:
                    entry["provider_name"] = manifest.provider_name
                    with contextlib.suppress(Exception):
                        from core.final_answer_authorship import owner_chose_use_anyway

                        entry["use_anyway"] = owner_chose_use_anyway(manifest)
                    with contextlib.suppress(Exception):
                        _status = certification_status(manifest)
                        entry["certification_state"] = str(_status.get("state") or "unknown")
                        entry["readiness"] = plain_readiness(_status)
                models.append(entry)
            # A model picked by hand may be bigger than this computer runs smoothly: each row says
            # so (core/local_model_fit.py, the router's own fit gate), and the chat's model menu
            # warns before it is used. Nothing is loaded or downloaded by asking.
            with contextlib.suppress(Exception):
                from core.local_model_fit import lag_for_listed_models

                sizes = {m["model_name"]: float(m.get("size_gb") or 0.0) for m in models}
                lag = lag_for_listed_models(
                    models, loaded={name: sizes.get(name, 0.0) for name in loaded_now}
                )
                for m in models:
                    m["lag"] = lag.get(m["model_name"], "")
        recommended = None if policy.local_models_disabled else recommended_local_model()
        if isinstance(recommended, dict) and isinstance(recommended.get("bigger"), dict):
            with contextlib.suppress(Exception):
                from core.local_model_fit import local_model_lag

                big = recommended["bigger"]
                big["lag"] = local_model_lag(str(big.get("model_name") or ""), size_gb=float(big.get("download_gb") or 0.0))
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "models": models,
                    # Models added from other model apps on this computer (LM Studio, llama.cpp, ...):
                    # read from the stored lanes only. Nothing is probed by reading this page.
                    "servers": [] if policy.local_models_disabled else _registered_local_server_models(),
                    "local_models_disabled": bool(policy.local_models_disabled),
                    "apple_silicon_notice": apple_silicon_build_notice(),
                    "recommended": recommended,
                },
            ),
            runtime,
        )

    if normalized_path == "/api/models/local/auto":
        # The local model an Auto turn answers with right now, for the chat's model pill before this
        # chat has a reply: the same choice the turn makes (core.clean_loop.brain.resolve_local_manifest,
        # auto branch, over the ready local manifests). A read only: nothing is loaded. "" when no local
        # model is ready, local models are off, or Auto would not answer locally.
        model = ""
        with contextlib.suppress(Exception):
            from types import SimpleNamespace

            from core.clean_loop.brain import resolve_local_manifest
            from core.model_registry import ModelRegistry

            manifest = resolve_local_manifest(SimpleNamespace(registry=ModelRegistry()), {})
            model = str(getattr(manifest, "model_name", "") or "") if manifest is not None else ""
        return apply_runtime_headers(json_response(200, {"model": model}), runtime)

    if normalized_path == "/api/models/local/choices":
        # The first-run picker's list: the free local models that fit this computer, the one VOOL
        # would pick ticked, bigger ones with their lag reason. A read only: nothing is downloaded
        # until the person presses Download (POST /api/models/local/pull, one model at a time).
        from core.local_model_policy import resolve_local_model_policy

        if resolve_local_model_policy().local_models_disabled:
            return apply_runtime_headers(json_response(200, {"options": [], "local_models_disabled": True}), runtime)
        from core.local_model_fit import first_run_choices

        try:
            choices = first_run_choices()
        except Exception:
            choices = {"options": [], "unavailable": True}
        return apply_runtime_headers(json_response(200, {**choices, "local_models_disabled": False}), runtime)

    if normalized_path == "/api/models/local/pull":
        # Live progress of a recommended-model download Settings started; reads memory only.
        from core.local_model_readiness import pull_status

        return apply_runtime_headers(
            json_response(200, pull_status(str((query.get("model_name") or [""])[0] or ""))), runtime
        )

    if normalized_path == "/api/x/oauth/callback":
        from core import x_oauth2

        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False}), runtime)
        try:
            if len(query.get("state", [])) != 1 or (not query.get("error") and len(query.get("code", [])) != 1):
                raise x_oauth2.OAuthFailure("invalid_callback")
            x_oauth2.finish(state=query["state"][0], code=(query.get("code") or [""])[0], denied=bool(query.get("error")))
        except x_oauth2.OAuthFailure:
            pass
        return apply_runtime_headers(ApiResponse(status=303, content_type="text/plain", body=b"",
            headers={"Location": "/settings#keys/x", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}), runtime)

    if normalized_path == "/api/oauth/status":
        # Redacted view of a pending vool:// OAuth callback (provider, state, has_code, age) — never
        # the authorization code. Used to verify the scheme delivery end-to-end.
        from core import oauth_callback

        status: dict[str, Any] = {"pending": False}
        with contextlib.suppress(Exception):
            status = oauth_callback.callback_status()
        return apply_runtime_headers(json_response(200, status), runtime)

    if normalized_path == "/api/connections":
        # Every REAL external connection for the header dots: the active cloud provider (if a key is
        # stored) and fal.ai (if an image key is stored). No key -> empty list -> "Local only".
        from core import cloud_connection_state, media_tools

        probe = str((query.get("probe") or [""])[0] or "") in ("1", "true", "yes")
        conns: list[dict[str, Any]] = []
        try:
            provider_q = str((query.get("provider") or [""])[0] or "").strip().lower() or None
            cloud = cloud_connection_state.connection_status(provider=provider_q, probe=probe)
            if str(cloud.get("state") or "") != "no_key":
                conns.append({"id": "cloud", "label": str(cloud.get("label") or "Cloud"),
                              "provider": cloud.get("provider"), "state": str(cloud.get("state") or "untested")})
        except Exception:
            pass
        try:
            if media_tools.has_image_service():
                conns.append({"id": "fal", "label": "fal.ai", "state": "ok"})
        except Exception:
            pass
        return apply_runtime_headers(json_response(200, {"connections": conns}), runtime)

    if normalized_path == "/api/files/raw":
        # Serve a generated file's bytes so it renders inline in chat (a browser can't load file:// from
        # an http page). Read-only + hard-confined to the known Files roots via path_is_allowed.
        from core import generated_files

        # Only VOOL's own page asks this door, and only for a picture or a video to draw: a page from
        # another site may not use it to learn which files the person has, and nothing it serves is
        # ever a document that runs (security review 2026-11-13: a planted .html in a Files root ran
        # on VOOL's origin and read owner doors).
        if _header_value(headers, "sec-fetch-site") not in {"", "same-origin", "none"}:
            return apply_runtime_headers(json_response(403, {"error": "not a known file"}), runtime)
        raw_path = str((query.get("path") or [""])[0] or "")
        if not raw_path or not generated_files.path_is_allowed(raw_path):
            return apply_runtime_headers(json_response(403, {"error": "not a known file"}), runtime)
        content_type = generated_files.content_type_for(raw_path)
        if not content_type.startswith(("image/", "video/")):
            return apply_runtime_headers(json_response(415, {"error": "not a picture or a video"}), runtime)
        data = generated_files.read_file_bytes(raw_path)
        if data is None:
            return apply_runtime_headers(json_response(404, {"error": "file not found"}), runtime)
        return apply_runtime_headers(
            ApiResponse(status=200, content_type=content_type, body=data, headers=dict(RAW_FILE_HEADERS)), runtime
        )

    if normalized_path == "/api/cloud/status":
        # Connection indicator: the cached, evidence-based state (no_key/untested/ok/failed) for the
        # active provider (or ?provider=<id>) plus the active cloud model+mode for the pill tooltip.
        # Cache-only so the UI can poll freely; ?probe=1 re-probes only when stale. Never returns
        # any key material. Loopback-only (Host-header guard upstream).
        from core import cloud_escalation_policy as _cep
        from core.cloud_connection_state import connection_status

        probe_flag = str((query.get("probe") or [""])[0] or "").strip() in {"1", "true", "yes"}
        provider_q = str((query.get("provider") or [""])[0] or "").strip().lower() or None
        payload = connection_status(provider=provider_q, probe=probe_flag)
        try:
            policy = _cep.load_policy()
            payload["model"] = policy.model or ""
            payload["mode"] = policy.mode
            # The free cloud lane is its own switch, separate from `mode`: report it so the pill and
            # Settings never say "off" while free cloud models can still answer.
            payload["free_cloud_enabled"] = bool(policy.free_cloud_enabled)
            payload["auto_free_model"] = str(policy.auto_free_model or "auto")
        except Exception:
            payload["model"] = ""
            payload["mode"] = ""
            payload["free_cloud_enabled"] = False
            payload["auto_free_model"] = ""
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/update/status":
        # The signed-updater status surface the chat chip renders (2026-09-01 amendment).
        # Owner-local: it names versions, channels and configuration posture.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        # The chip's poll is also the cue to start the scheduled update check when it became allowed
        # after boot (the outbound switch turned on); idempotent, and a refused gate starts nothing.
        with contextlib.suppress(Exception):
            from core.updater.runtime import get_update_subsystem

            _subsystem = get_update_subsystem()
            if _subsystem is not None:
                _subsystem.ensure_background_checks()
        _us_status, payload = _cr_forward("update.status", {}, client_host=client_host)
        return apply_runtime_headers(json_response(_us_status, payload), runtime)

    if normalized_path == "/api/memory/entries":
        # What the runtime remembers, as data the operator can inspect and prune. Owner-local:
        # memory is the operator's accumulated context. Values only — never secrets (the store's
        # own write path refuses secret-bearing facts; this read adds a redaction-free listing of
        # rows that were already admitted under that law).
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        try:
            limit = int(str((query.get("limit") or ["50"])[0] or "50"))
        except (TypeError, ValueError):
            limit = 50
        limit = max(1, min(limit, 200))
        mem_session = str((query.get("session") or [""])[0] or "").strip()
        rows = _released_memory_rows(mem_session, limit)[-limit:]
        return apply_runtime_headers(json_response(200, {"ok": True, "entries": [_memory_entry_view(r) for r in rows]}), runtime)

    if normalized_path == "/api/memory/external-access":
        # The one tick in Settings > Memory: is the read-only door for coding agents open?
        # Owner-local, same-origin; never returns the token (the MCP server reads it from disk).
        if not is_loopback_host(client_host) or _header_value(headers, "sec-fetch-site") not in {"", "same-origin", "none"}:
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.memory.external_access import is_enabled

        return apply_runtime_headers(json_response(200, {"ok": True, "enabled": is_enabled()}), runtime)

    if normalized_path == "/api/memory/recall":
        # Read-only memory search for a coding agent on this computer (apps/vool_memory_mcp.py).
        # Three gates, all fail closed: loopback peer, the owner's tick (off by default), and the
        # per-install token. Rows are exactly what /api/memory/entries releases (each chat's own
        # policy plus the forget/revocation authority); nothing is written.
        if not is_loopback_host(client_host) or _header_value(headers, "sec-fetch-site") not in {"", "none"}:
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.memory.external_access import MAX_RESULTS, is_enabled, search_rows, token_accepted

        if not is_enabled():
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "memory_access_off", "message": "Reading VOOL memory from other apps is off. Turn it on in VOOL Settings > Memory."}), runtime)
        if not token_accepted(headers):
            return apply_runtime_headers(json_response(401, {"ok": False, "error": "token_required"}), runtime)
        try:
            limit = int(str((query.get("limit") or ["10"])[0] or "10"))
        except (TypeError, ValueError):
            limit = 10
        limit = max(1, min(limit, MAX_RESULTS))
        question = str((query.get("q") or [""])[0] or "")[:500]
        rows = search_rows(_released_memory_rows("", 200), question, limit)
        return apply_runtime_headers(json_response(200, {"ok": True, "entries": [_memory_entry_view(r) for r in rows]}), runtime)

    if normalized_path == "/api/cloud/market-events":
        # The model-market feed (typed catalog-diff events). Owner-local like every other
        # spend-posture read; `?after=<seq>` continues from the client's cursor.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.model_market_feed import read_events

        try:
            after = int(str((query.get("after") or ["0"])[0] or "0"))
        except (TypeError, ValueError):
            after = 0
        try:
            events = read_events(after=max(0, after))
        except Exception:
            events = []
        return apply_runtime_headers(json_response(200, {"ok": True, "events": events}), runtime)

    if normalized_path == "/api/cloud/price-history":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.model_market_feed import price_history

        model_q = str((query.get("model") or [""])[0] or "").strip()
        try:
            rows = price_history(model_q) if model_q else []
        except Exception:
            rows = []
        return apply_runtime_headers(
            json_response(200, {"ok": True, "model": model_q, "history": rows}), runtime
        )

    if normalized_path == "/api/model-radar/feed":
        # The Model Radar read surface: qualified free/price-drop findings with their
        # evidence, plus the operator's notification preferences. Owner-local like the
        # other spend-posture reads (the feed names what the operator's credits buy).
        # Fail-soft to an EMPTY feed on storage trouble -- never invented findings.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import model_radar_service

        # The first owner-local poll is also the radar's cue to start listening
        # hourly on its own (idempotent; VOOL_MODEL_RADAR_POLLER=0 disables).
        with contextlib.suppress(Exception):
            model_radar_service.ensure_background_observer()
        try:
            # The popover lists RECENT findings (read ones stay cards until dismissed);
            # ?include_read=0 hides them. The unread count drives the chip either way.
            include_read = str((query.get("include_read") or ["1"])[0] or "1").strip() not in {"0", "false", "no"}
            findings = model_radar_service.list_findings(include_read=include_read, include_dismissed=False)
            unread = model_radar_service.unread_findings()
            preferences = model_radar_service.get_preferences()
            conflicts = model_radar_service.list_conflicts(limit=5)
            payload = {
                "ok": True,
                "unread": len(unread),
                "findings": [finding.to_dict() for finding in findings],
                "preferences": preferences.to_dict(),
                "open_conflicts": len(conflicts),
            }
        except Exception:
            payload = {"ok": True, "unread": 0, "findings": [], "preferences": {}, "open_conflicts": 0, "degraded": True}
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/model-radar/preferences":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import model_radar_service

        try:
            preferences = model_radar_service.get_preferences().to_dict()
        except Exception:
            preferences = {}
        return apply_runtime_headers(json_response(200, {"ok": True, "preferences": preferences}), runtime)

    if normalized_path in {"/api/coordinator/watches", "/api/coordinator/status", "/api/coordinator/decisions"}:
        # Standing coordinator reads: the watched teams, one team's agents/spend/questions, and
        # the decisions it remembers. Owner-local: they name agents, spend and the owner's answers.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        if normalized_path == "/api/coordinator/status":
            _co_team = str((query.get("team") or [""])[0] or "").strip()
            if not _co_team:
                return apply_runtime_headers(json_response(400, {"ok": False, "error": "missing team parameter"}), runtime)
            _co_status, _co_payload = _cr_forward("coordinator.status", {"team_id": _co_team})
        elif normalized_path == "/api/coordinator/decisions":
            _co_all = str((query.get("all") or ["0"])[0] or "0").strip() == "1"
            _co_status, _co_payload = _cr_forward("coordinator.decisions", {"include_superseded": _co_all})
        else:
            _co_status, _co_payload = _cr_forward("coordinator.watches", {})
        return apply_runtime_headers(json_response(_co_status, _co_payload), runtime)

    if normalized_path in {
        "/api/council/runs", "/api/council/status", "/api/council/events",
        "/api/council/lock", "/api/council/scorecard",
    }:
        # Council adjudication surfaces: run listing, the polled run state, and the
        # append-only evidence ledger. Owner-local — a council run names workspace paths,
        # seat models, and spend posture.
        #
        # `/api/council/events` is the ledger READER. Until it existed the store wrote
        # every retry, attempt outcome and round transition to a file with no consumer:
        # the work happened and no surface could show it. The snapshot stays the view;
        # this is the record, served in allocation order behind an `after` cursor.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)

        if normalized_path == "/api/council/scorecard":
            # Recomputed from the run's ledger on every read, never served from a stored
            # copy: the persisted `scorecard` row is durable evidence of what the run
            # concluded, and this is what guarantees it can never become the only copy of
            # that truth — or quietly drift from it.
            scorecard_run = str((query.get("run") or [""])[0] or "").strip()
            if not scorecard_run:
                return apply_runtime_headers(
                    json_response(400, {"ok": False, "error": "missing run parameter"}), runtime)
            try:
                from core.command_registry.legacy import forward as _cr_forward

                council_status, council_payload = _cr_forward("council.scorecard", {"run_id": scorecard_run}, client_host=client_host)
            except ValueError:
                council_status, council_payload = 400, {"ok": False, "error": "invalid run id"}
        elif normalized_path == "/api/council/lock":
            # The ONE authority for "may this machine run an ordinary turn right now".
            # Every composer reads it, so a second tab is fenced by the same fact the
            # server enforces rather than by its own DOM. It carries the run id, the
            # state and the reason to show — and never the dispatch capability.

            from core.command_registry.legacy import forward as _cr_forward

            council_status, council_payload = _cr_forward("council.lock", {}, client_host=client_host)
        elif normalized_path == "/api/council/runs":
            from core.command_registry.legacy import forward as _cr_forward

            council_status, council_payload = _cr_forward("council.runs", {"limit": 20}, client_host=client_host)
        elif normalized_path == "/api/council/events":
            # `seq` resolves ONE event — what a snapshot's `text_ref` points at, so the
            # full report text is fetched from the record on demand instead of being
            # re-shipped inside every poll of the view.
            from core.command_registry.legacy import forward as _cr_forward

            _cr_seq = (query.get("seq") or [None])[0]
            council_status, council_payload = _cr_forward(
                "council.events",
                {"run_id": str((query.get("run") or [""])[0] or ""), "after": (query.get("after") or ["0"])[0], "seq": _cr_seq if _cr_seq is not None else ""},
                client_host=client_host,
            )
        else:
            run_param = str((query.get("run") or [""])[0] or "").strip()
            if not run_param:
                return apply_runtime_headers(json_response(400, {"ok": False, "error": "missing run parameter"}), runtime)
            from core.command_registry.legacy import forward as _cr_forward

            council_status, council_payload = _cr_forward("council.status", {"run_id": run_param}, client_host=client_host)
        return apply_runtime_headers(json_response(council_status, council_payload), runtime)

    if normalized_path == "/media-editor" or normalized_path.startswith("/media-editor/"):
        # The Media Studio child editor. Recovered from feature/media-studio-m1 (2026-08-25),
        # whose worker docstring names VOOL as the host process. Additive: a new route only.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.media_editor_api import handle_media_editor_get

        return handle_media_editor_get(normalized_path, query)

    if normalized_path == "/api/cloud/acceptances":
        # The recorded spend ceilings (accepted prices), owner-local for the same reason the
        # selection read is: what the owner authorized paying names their spending posture.
        # Read-only; the only writer is the confirmed-pin path in POST /api/cloud/model.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.model_price_acceptance import list_acceptances

        try:
            rows = list_acceptances()
        except Exception:
            rows = []
        return apply_runtime_headers(json_response(200, {"ok": True, "acceptances": rows}), runtime)

    if normalized_path == "/api/cloud/model":
        # A11 server-authority read: the ONE authoritative cloud-model selection state.
        # The page hydrates its composer FROM this on boot instead of trusting its own
        # localStorage, so two machines can never disagree about what is pinned.
        #
        # A11 owner-local symmetry: the state-changing POST /api/cloud/model is owner-local, so
        # this read is too (same TCP-peer-derived gate, same `owner_local_required` shape). The
        # persisted selection names what the owner's credits will be spent on — a remote GET on
        # an exposed API must not enumerate it. The legitimate consumer (the local browser page
        # hydrating its composer) always reaches this endpoint loopback, so symmetry costs
        # nothing there.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        try:
            _cr_status, payload = _cr_forward("models.current", {}, client_host=client_host)
            if not isinstance(payload, dict) or _cr_status != 200:
                raise RuntimeError("unavailable")
            if "session_id" in query:
                from core.cloud_escalation_policy import chat_model_selection

                session_id = str((query.get("session_id") or [""])[0])
                if not re.fullmatch(r"openclaw:[0-9a-f]{20}", session_id):
                    return apply_runtime_headers(json_response(400, {"ok": False, "error": "invalid session_id"}), runtime)
                payload = dict(payload, **chat_model_selection(session_id), session_id=session_id)
            # Server-derived cost classification for the CURRENT pin, from the same classifier
            # that gates every switch. The page's send-time paid acknowledgment consumes THIS
            # verdict instead of trusting a client-side guess or a possibly-unhydrated catalog
            # map, so the guard can no longer fail open when the catalog never loaded.
            _pinned = str(payload["model"] or "").strip()
            if _pinned:
                try:
                    from core.cloud_model_control import classify_cloud_model_cost

                    payload["cost_state"] = classify_cloud_model_cost(
                        provider_id=str(payload["provider"] or "") or "openrouter",
                        model_id=_pinned,
                    )["cost_state"]
                except Exception:
                    payload["cost_state"] = "unknown"
        except Exception:
            # Fail closed to "unknown", never to an invented selection.
            payload = {"ok": False, "model": "", "provider": "", "source": "server", "error": "unavailable"}
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/cloud/spend-limits":
        # D4 (read-only): the four VOOL-wide paid-call ceilings the reservation enforces for
        # paid picks (per call/task/day/month USD). Distinct from provider credits; surfaced so
        # the Models & Providers overview can show the limits
        # that actually bind, instead of them existing only inside the ledger.
        from core.paid_call_reservation import spend_limits

        limits = spend_limits()
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "limits": {
                        "per_call_usd": float(getattr(limits, "per_call_usd", 0.0) or 0.0),
                        "per_task_usd": float(getattr(limits, "per_task_usd", 0.0) or 0.0),
                        "daily_usd": float(getattr(limits, "daily_usd", 0.0) or 0.0),
                        "monthly_usd": float(getattr(limits, "monthly_usd", 0.0) or 0.0),
                    },
                    "scope": "VOOL-wide paid calls",
                    "enforced_by": "core.model_spend_ledger at reservation",
                },
            ),
            runtime,
        )

    if normalized_path == "/api/cloud/models":
        # Model list for the dropdown, per provider (?provider=<id>, default: the active provider).
        # OpenRouter uses its live public catalog (free models first, ?order=name|context|featured,
        # ?refresh=1 for a live fetch); direct providers use a curated static list. Prices are per
        # 1M tokens. Cache-only by default; fail-soft (no data -> empty list, never invented).
        from core.cloud_providers import active_provider, config_for

        provider_q = str((query.get("provider") or [""])[0] or "").strip().lower()
        prov = provider_q or active_provider()
        if not prov:
            prov = "openrouter"
        order = str((query.get("order") or ["featured"])[0] or "featured").strip().lower()
        if order not in {"name", "context", "featured"}:
            order = "featured"

        if prov == "openrouter":
            from core.cloud_model_control import force_catalog_refresh
            from core.openrouter_catalog import (
                _KNOWN_FAMILY_RE,
                model_is_coding,
                model_is_free,
                safe_all_models,
                safe_free_models,
            )

            refresh_flag = str((query.get("refresh") or [""])[0] or "").strip() in {"1", "true", "yes"}
            refresh_result: dict[str, Any] | None = force_catalog_refresh() if refresh_flag else None
            free_models, age = safe_free_models(allow_network=False)
            all_models, _age2 = safe_all_models(allow_network=False)
            free_ids = {m.model_id for m in free_models}
            paid = [m for m in all_models if m.model_id not in free_ids]
            if order == "name":
                paid.sort(key=lambda m: m.model_id.lower())
            elif order == "context":
                paid.sort(key=lambda m: m.context_length, reverse=True)
            else:
                paid.sort(key=lambda m: (1 if _KNOWN_FAMILY_RE.search(m.model_id) else 0, m.context_length), reverse=True)

            def _row(m) -> dict[str, Any]:
                # Pricing can be None/partial (a model with an unpublished per-token fee still lists);
                # coerce to 0.0 so the row renders instead of crashing the whole catalog.
                return {
                    "id": m.model_id,
                    "name": m.name,
                    "context_length": m.context_length,
                    "free": model_is_free(m),
                    "coding": model_is_coding(m),
                    "prompt_usd_per_m": round((m.prompt_usd_per_token or 0.0) * 1_000_000, 4),
                    "completion_usd_per_m": round((m.completion_usd_per_token or 0.0) * 1_000_000, 4),
                    "provider": "openrouter",
                    # The catalog's own word on image input, so the composer can say up front
                    # whether a photo will be read by this model or withheld from it.
                    "supports_images": "image" in {str(x).lower() for x in (m.input_modalities or ())},
                }

            payload = {
                "provider": "openrouter",
                "models": [_row(m) for m in free_models] + [_row(m) for m in paid],
                "free_count": len(free_models),
                "age_seconds": age,
                "order": order,
            }
            try:
                from core import cloud_escalation_policy as _auto_policy

                saved = _auto_policy.load_policy()
                payload["auto_free_model"] = saved.auto_free_model
                payload["free_cloud_enabled"] = bool(saved.free_cloud_enabled)
            except Exception:
                payload["auto_free_model"] = "auto"
                payload["free_cloud_enabled"] = False
            if refresh_result is not None:
                payload["refresh"] = refresh_result
            return apply_runtime_headers(json_response(200, payload), runtime)

        if prov.startswith("plugin-"):
            from core.plugin_providers import cached_models, usable_provider

            if not usable_provider(prov):
                return apply_runtime_headers(json_response(409, {"error": "Enable this provider plugin and refresh its model list in Add-ons."}), runtime)
            rows = cached_models(prov.removeprefix("plugin-"))
            return apply_runtime_headers(json_response(200, {"provider": prov, "models": [
                {**row, "provider": prov, "free": False, "supports_images": False,
                 "prompt_usd_per_m": None, "completion_usd_per_m": None} for row in rows], "free_count": 0}), runtime)

        if prov == "custom":
            # The operator's own endpoint has no curated list: its catalogue is what capability
            # discovery OBSERVED at the endpoint now configured (?refresh=1 observes it again). Only
            # rows seen available under the live key/endpoint generations are offered; a list from a
            # previous endpoint, or one degraded to unknown, never is. Prices are not published by
            # an operator endpoint, so none are invented.
            from core.credential_intelligence.discovery import discovery_snapshot, refresh_discovery

            _cu_refresh: dict[str, Any] | None = None
            _cu_wants_refresh = str((query.get("refresh") or [""])[0] or "").strip() in {"1", "true", "yes"}
            if not _cu_wants_refresh:
                # Never observed under the key and endpoint saved now (a key just saved in Keys, say):
                # look once, so the picker lists what the endpoint serves instead of "No matching
                # models" until someone knows to refresh. Once observed, generations match and the
                # list is read from the snapshot again with no network.
                try:
                    from core.credential_intelligence.discovery import never_looked_under_current_settings

                    _cu_wants_refresh = never_looked_under_current_settings("custom")
                except Exception:
                    _cu_wants_refresh = False
            if _cu_wants_refresh:
                try:
                    _cu_assertion = refresh_discovery("custom")
                    _cu_status = str(getattr(_cu_assertion, "last_refresh_status", "") or "")
                    _cu_refresh = {"ok": _cu_status in {"verified", "public_endpoint", "empty_catalogue"},
                                   "status": _cu_status}
                    if not _cu_refresh["ok"]:
                        _cu_refresh["error"] = _cu_status or "no catalogue observed"
                except Exception as exc:
                    _cu_refresh = {"ok": False, "error": f"catalogue fetch failed ({type(exc).__name__})"}
            _cu_entry = discovery_snapshot(["custom"]).get("custom") or {}
            _cu_rows: list[dict[str, Any]] = []
            if _cu_entry.get("generations_match"):
                for _cu_model in _cu_entry.get("models") or []:
                    if _cu_model.get("status") != "available" or _cu_model.get("evidence") != "observed":
                        continue
                    _cu_id = str(_cu_model.get("model_id") or "")
                    if not _cu_id:
                        continue
                    _cu_rows.append({
                        "id": _cu_id,
                        "name": str(_cu_model.get("display_name") or _cu_id),
                        "context_length": int(_cu_model.get("context_window") or 0),
                        "free": False,
                        "coding": False,
                        "provider": "custom",
                        "supports_images": "image" in {str(x).lower() for x in (_cu_model.get("input_modalities") or ())},
                    })
            if order == "name" or order == "featured":
                _cu_rows.sort(key=lambda r: str(r["id"]).lower())
            elif order == "context":
                _cu_rows.sort(key=lambda r: int(r.get("context_length") or 0), reverse=True)
            _cu_cfg = config_for("custom")
            _cu_payload: dict[str, Any] = {
                "provider": "custom",
                "label": _cu_cfg.label if _cu_cfg else "Custom",
                "models": _cu_rows,
                "free_count": 0,
                "age_seconds": None,
                "order": order,
                "catalogue_status": str(_cu_entry.get("last_refresh_status") or ""),
                # The picker offers a typed model id for this provider: an endpoint may serve models
                # it does not list, or list none at all.
                "accepts_typed_model": True,
            }
            if _cu_refresh is not None:
                _cu_payload["refresh"] = _cu_refresh
            return apply_runtime_headers(json_response(200, _cu_payload), runtime)

        # Direct provider: curated static list (no live free catalog).
        from core.cloud_model_catalog import curated_models

        cfg = config_for(prov)
        rows = curated_models(prov)
        for r in rows:
            r["provider"] = prov
        if order == "name":
            rows.sort(key=lambda r: str(r["id"]).lower())
        elif order == "context":
            rows.sort(key=lambda r: int(r.get("context_length") or 0), reverse=True)
        payload = {
            "provider": prov,
            "label": cfg.label if cfg else prov,
            "models": rows,
            "free_count": 0,
            "age_seconds": None,
            "order": order,
        }
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path in {"/api/runtime/usage", "/v1/runtime/usage"}:
        # Token usage meter: free-local vs paid-cloud token totals (+ a paid-side dollar
        # estimate). Windows (most specific wins): ?range=today|week|month (local calendar),
        # or ?since=&?until= (epoch or YYYY-MM-DD), or the legacy ?window=<seconds> trailing
        # window. ?per_model=1 adds a per-(provider,model) breakdown for the same window.
        from core import usage_meter

        range_raw = str((query.get("range") or [""])[0] or "").strip()
        since_raw = str((query.get("since") or [""])[0] or "").strip()
        until_raw = str((query.get("until") or [""])[0] or "").strip()
        window_raw = str((query.get("window") or [""])[0] or "").strip()
        per_model = str((query.get("per_model") or [""])[0] or "").strip() in {"1", "true", "yes"}

        window_seconds: float | None = None
        since_ts: float | None = None
        until_ts: float | None = None
        window_meta: dict[str, Any] | None = None
        if range_raw or since_raw or until_raw:
            resolved = usage_meter.resolve_window(range_=range_raw, since=since_raw, until=until_raw)
            since_ts = resolved["since_ts"]
            until_ts = resolved["until_ts"]
            window_meta = {"range": resolved["range"], "since": resolved["since"], "until": resolved["until"]}
        elif window_raw:
            try:
                window_seconds = float(window_raw)
            except ValueError:
                window_seconds = None

        usage_payload = usage_meter.usage_summary(
            window_seconds=window_seconds, since_ts=since_ts, until_ts=until_ts
        )
        usage_payload["notices"] = usage_meter.usage_notices(summary=usage_payload, window_seconds=window_seconds)
        if window_meta is not None:
            usage_payload["window"] = window_meta
        if per_model:
            usage_payload["by_model"] = usage_meter.usage_by_model(since_ts=since_ts, until_ts=until_ts)
        return apply_runtime_headers(json_response(200, usage_payload), runtime)

    if normalized_path == "/api/runtime/events":
        # The authoritative answer to "did this turn execute anything" is served alongside the raw
        # events instead of left for the panel to infer: Activity used to decide by scanning the
        # ledger for `tool_executed`/`tool_selected`, a fifth independent reconstruction of
        # execution truth that got it wrong on 80 turns whose retrieval was recorded under a
        # different event type. Derived from the same facts the signed receipts use, keyed by the
        # stamped `turn_key`, all under one governance read scope (core.execution_truth).
        from core.execution_truth import served_events_page

        session_id = str((query.get("session") or [""])[0] or "").strip()
        return apply_runtime_headers(
            json_response(
                200,
                served_events_page(
                    session_id,
                    after_seq=_qint(query, "after", 0),
                    limit=_qint(query, "limit", 120),
                ),
            ),
            runtime,
        )

    if normalized_path == "/api/goal/state":
        # The goal card's bounded hydration snapshot: the canonical durable goal record for
        # this chat, or {"goal": null}. Read-only; an orphaned mid-dispatch goal reads
        # as interrupted (never resurrected as running by hydration).
        goal_session = str((query.get("session") or [""])[0] or "").strip()
        if not goal_session:
            return apply_runtime_headers(json_response(400, {"error": "missing session"}), runtime)
        from core.web.api.goal_api import goal_state_payload

        return apply_runtime_headers(
            json_response(200, goal_state_payload(goal_session)),
            runtime,
        )

    if normalized_path in {"/api/runtime/changes", "/v1/runtime/changes"}:
        from core.workspace_change_projection import (
            InvalidWorkspaceChangeSessionIdError,
            build_workspace_change_v1,
            invalid_workspace_change_v1,
            validate_workspace_change_session_id,
        )

        raw_session_id = (query.get("session") or [""])[0]
        try:
            session_id = validate_workspace_change_session_id(raw_session_id)
        except InvalidWorkspaceChangeSessionIdError as exc:
            return apply_runtime_headers(
                json_response(400, invalid_workspace_change_v1(str(exc))),
                runtime,
            )
        limit = _qint(query, "limit", 120)
        # Activity contributes optional correlation metadata only.  Read the newest bounded
        # window because the durable mutation ledger remains the source of which changes exist.
        events = list_recent_runtime_session_events(session_id, limit=200)
        payload = build_workspace_change_v1(session_id=session_id, events=events, limit=limit)
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/chat/queue":
        # Pending/in-flight queued messages for a session -- restores the queue after a
        # UI refresh, app restart, or daemon reconnect (persisted server-side).
        # Queued user messages are the operator's own content; the read is
        # owner-local like the queue's write path. `turn_active` is the chat's slot
        # truth (a turn worker is executing now), so a page that sees its own state as
        # idle can still decide run-now vs enqueue correctly when ANOTHER tab holds
        # the slot.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.runtime_continuity import chat_slot_held_by_other, chat_turn_active, list_queued_messages

        session_id = str((query.get("session") or [""])[0] or "").strip()
        items = list_queued_messages(session_id) if session_id else []
        payload: dict[str, Any] = {"session_id": session_id, "queue": items}
        if session_id:
            payload["turn_active"] = chat_turn_active(session_id)
            # `mine`: the asking page's own turn ids / claimed item ids. `turn_active_other` says
            # whether something ELSE holds the slot, so a page never queues behind its own turn.
            mine = frozenset(
                token.strip()[:200]
                for token in str((query.get("mine") or [""])[0] or "").split(",")[:32]
                if token.strip()
            )
            payload["turn_active_other"] = chat_slot_held_by_other(session_id, mine)
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/chat/approvals":
        # This chat's open approval prompts, so the page can offer Allow / Deny after a reload or
        # for a turn it did not send itself. Owner-local, like the prompt it rebuilds: answering
        # one still goes through /api/mode resolve_approval and its exact-action check.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.mode_permission_policy import pending_approvals_for_session

        session_id = str((query.get("session") or [""])[0] or "").strip()
        approvals = pending_approvals_for_session(session_id) if session_id else []
        return apply_runtime_headers(
            json_response(200, {"session_id": session_id, "approvals": approvals}), runtime
        )

    if normalized_path == "/api/bug-report/status":
        # Bug-report draft status (owner-local read of the local store).
        from core.bug_report import get_service as _br_service
        from core.bug_report.store import is_valid_report_id as _br_valid_id

        report_id = str((query.get("report_id") or [""])[0] or "").strip()
        if not _br_valid_id(report_id):
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid report_id"}), runtime)
        try:
            status = _br_service().status(report_id)
        except Exception:
            return apply_runtime_headers(json_response(404, {"error": f"no local draft for {report_id}"}), runtime)
        return apply_runtime_headers(json_response(200, status), runtime)

    if normalized_path == "/api/bug-report/candidates":
        # Server-side turn candidates for the chat UI's Report-a-problem flow. The
        # browser only ever receives SANITIZED material derived from the runtime's own
        # event records; conversation content is never consulted.
        from core.bug_report.candidates import session_candidates as _br_session_candidates

        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        session_id = str((query.get("session") or [""])[0] or "").strip()
        if not session_id or len(session_id) > 80 or not re.fullmatch(r"[A-Za-z0-9:_-]+", session_id):
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid session"}), runtime)
        try:
            found = _br_session_candidates(session_id)
        except Exception:
            found = []
        return apply_runtime_headers(
            json_response(200, {"ok": True, "session_id": session_id, "candidates": found}), runtime
        )

    if normalized_path == "/api/bug-report/destination":
        # The configured default destination (owner-local read), so the report form can
        # prefill it and the user always sees WHERE a report would go before approving.
        from core.bug_report.destination import BUILTIN_DESTINATION, default_destination

        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        try:
            configured = default_destination()
            configured_error = ""
        except ValueError as _dest_exc:
            configured = BUILTIN_DESTINATION
            configured_error = str(_dest_exc)
        # Whether a GitHub credential is present: a yes/no only, never which one or its value.
        # It decides whether the dialog offers "send with my GitHub token" beside the
        # browser hand-off that needs no token at all.
        try:
            from core.bug_report.github_adapter import default_credential_lookup as _br_cred

            token_available = _br_cred()[0] is not None
        except Exception:
            token_available = False
        return apply_runtime_headers(json_response(200, {
            "ok": True,
            "destination": configured,
            "builtin": BUILTIN_DESTINATION,
            "configuration_error": configured_error,
            "token_available": bool(token_available),
        }), runtime)

    if normalized_path == "/api/bug-report/list":
        # My reports: local drafts and how each one left (metadata only, never content).
        from core.bug_report import get_service as _br_service

        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        return apply_runtime_headers(json_response(200, {"ok": True, "reports": _br_service().list_reports()}), runtime)

    if normalized_path == "/api/bug-report/receipts":
        # What left the machine, as durable metadata rows (never report content).
        from core.bug_report import get_service as _br_service

        rows = _br_service().receipts()
        return apply_runtime_headers(json_response(200, rows), runtime)

    if normalized_path == "/api/runtime/receipts":
        # Per-turn signed honesty receipts for the execution panel's Receipts tab.
        session_id = str((query.get("session") or [""])[0] or "").strip()
        limit = _qint(query, "limit", 20)
        receipts_out: list[dict] = []
        chain_verified: bool | None = None
        chain_detail = ""
        if session_id:
            try:
                from core.honesty_receipt import list_honesty_receipts, verify_honesty_chain

                raw_receipts = list_honesty_receipts(session_id)
                for item in raw_receipts[-max(1, limit):]:
                    # A8 free-text gate (adjudicated dispute 1): verdict_detail
                    # and claimed_actions are payload-derived free text — they
                    # are blanked when the underlying payload is WITHHELD or
                    # ERASED. Hash/signature fields remain (rebuildable
                    # evidence); the signed chain is never rewritten.
                    from core.finalization import (
                        AVAILABILITY_ERASED,
                        AVAILABILITY_WITHHELD,
                        availability_for_receipt_digest,
                    )

                    response_hash = str(item.get("response_hash") or "")
                    # PASS003 (CE08): at-rest receipt digests are KEYED; the
                    # gate reconciles against rows/erasure tombstones through
                    # one digest-aware helper (legacy unsalted values still
                    # resolve, keyed tombstoned values resolve to ERASED).
                    payload_state = (
                        availability_for_receipt_digest(response_hash)
                        if response_hash
                        else None
                    )
                    payload_unavailable = payload_state in (
                        AVAILABILITY_WITHHELD,
                        AVAILABILITY_ERASED,
                    )
                    receipts_out.append(
                        {
                            "receipt_id": item.get("receipt_id"),
                            "turn_index": item.get("turn_index"),
                            "issued_at": item.get("issued_at"),
                            "verdict": item.get("verdict"),
                            "verdict_detail": ""
                            if payload_unavailable
                            else item.get("verdict_detail"),
                            "content_hash": item.get("content_hash"),
                            "signed": bool(item.get("signature")),
                            "signer_peer_id": item.get("signer_peer_id"),
                            "executed_tools": item.get("executed_tools") or [],
                            "claimed_actions": []
                            if payload_unavailable
                            else (item.get("claimed_actions") or []),
                            "payload_availability": payload_state,
                        }
                    )
                if raw_receipts:
                    chain_verified, chain_detail = verify_honesty_chain(raw_receipts)
            except Exception as exc:  # fail-soft: the panel degrades, never 500s
                receipts_out = []
                chain_verified = None
                chain_detail = f"unavailable:{type(exc).__name__}"
        # Imported HERE, not inside the `if session_id:` branch above: the payload
        # always carries these, and binding them on one branch only made a
        # session-less request raise UnboundLocalError -- which the handler turned
        # into a dropped connection, not a 500, so it read as a served-surface
        # failure rather than a NameError.
        from core.honesty_receipt import CHAIN_PROVEN_CLAIM, CHAIN_UNPROVEN_CLAIM

        return apply_runtime_headers(
            json_response(
                200,
                {
                    "session_id": session_id,
                    "receipts": receipts_out,
                    "chain_verified": chain_verified,
                    # What a True here does and does not establish, carried with the
                    # value so no client has to infer it.
                    "chain_completeness_proven": False,
                    "chain_proven": CHAIN_PROVEN_CLAIM,
                    "chain_not_proven": CHAIN_UNPROVEN_CLAIM,
                    "chain_detail": chain_detail,
                },
            ),
            runtime,
        )

    if normalized_path == "/api/runtime/control-plane/status":
        return apply_runtime_headers(json_response(200, collect_control_plane_status()), runtime)

    if normalized_path == "/api/runtime/operator-snapshot":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"error": "owner_local_required"}),
                runtime,
            )
        client_session_id = str((query.get("session") or [""])[0] or "").strip()
        if not client_session_id:
            return apply_runtime_headers(
                json_response(400, {"error": "session is required"}),
                runtime,
            )
        session_id = stable_openclaw_session_id(
            body={"session_id": client_session_id},
            history=[],
            headers={},
            allow_canonical_resume=True,
        )
        query_text = str((query.get("query") or [""])[0] or "").strip()
        topic_hints = [str(item).strip() for item in list(query.get("topic_hint") or []) if str(item).strip()]
        try:
            from core.memory.entries import resolve_memory_access_policy

            access_policy = resolve_memory_access_policy(
                chat_id=session_id,
            )
        except ValueError:
            return apply_runtime_headers(
                json_response(404, {"error": "chat namespace not found"}),
                runtime,
            )
        return apply_runtime_headers(
            json_response(
                200,
                redact_runtime_operator_snapshot(
                    build_runtime_operator_snapshot(
                        session_id=session_id,
                        query_text=query_text,
                        topic_hints=topic_hints,
                        access_policy=access_policy,
                    )
                ),
            ),
            runtime,
        )

    if normalized_path in {"/api/adaptation/status", "/api/adaptation/loop"}:
        return apply_runtime_headers(json_response(200, get_adaptation_autopilot_status()), runtime)

    if normalized_path == "/api/adaptation/jobs":
        limit = _qint(query, "limit", 24)
        return apply_runtime_headers(json_response(200, {"jobs": list_adaptation_jobs(limit=max(1, min(limit, 200)))}), runtime)

    if normalized_path == "/api/adaptation/job-events":
        job_id = str((query.get("job") or [""])[0] or "").strip()
        limit = _qint(query, "limit", 120)
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "job_id": job_id,
                    "events": list_adaptation_job_events(job_id, limit=max(1, min(limit, 500))),
                },
            ),
            runtime,
        )

    if normalized_path == "/api/adaptation/evals":
        job_id = str((query.get("job") or [""])[0] or "").strip()
        limit = _qint(query, "limit", 120)
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "job_id": job_id,
                    "evals": list_adaptation_eval_runs(job_id=job_id or None, limit=max(1, min(limit, 500))),
                },
            ),
            runtime,
        )

    if normalized_path in {"/v1/credits/balance", "/api/credits/balance"}:
        try:
            from core.credit_ledger import get_credit_balance, list_credit_ledger_entries
            from network.signer import get_local_peer_id
            raw_limit = str((query.get("limit") or ["20"])[0] or "20")
            limit = int(raw_limit) if raw_limit.isdigit() else 20
            peer_id = str((query.get("peer_id") or [""])[0] or get_local_peer_id())
            payload = {
                "peer_id": peer_id,
                "balance": get_credit_balance(peer_id),
                "entries": list_credit_ledger_entries(peer_id, limit=limit),
            }
        except Exception as exc:
            payload = {"error": str(exc)}
        return apply_runtime_headers(json_response(200, payload), runtime)

    return apply_runtime_headers(json_response(404, {"error": "not found"}), runtime)


#: Body fields that carry a credential on the Settings routes that write one. They are withheld from the
#: accept-once digest (invocation_requests.raw_digest): an unkeyed hash of a body holding a password is
#: an offline guessing target. The digest still binds every other field of the request.
_DIGEST_WITHHELD_FIELDS: dict[str, tuple[str, ...]] = {
    "/api/email/accounts/add": ("password",),
    "/api/x/setup": ("bearer_token", "credentials"),
    "/api/markets/setup": ("key_id", "private_key"),
    "/api/markets/bets": ("hash",),
}


def _body_for_digest(normalized_path: str, body: dict[str, Any]) -> dict[str, Any]:
    withheld = _DIGEST_WITHHELD_FIELDS.get(normalized_path)
    if not withheld:
        return body
    return {key: ("<withheld>" if key in withheld else value) for key, value in body.items()}


def _credential_page_refusal(headers: dict[str, Any] | None, client_host: str) -> str:
    """Why a Settings POST that writes a credential is refused, or '' when it may proceed.

    'owner': not this machine's loopback peer, or the browser says another site (any port) sent it.
    'content_type': not exactly application/json. An empty type is refused too: a page on another
    local port can send a typeless body without a CORS preflight.
    'origin': an Origin that is not this app's own scheme, host AND port (the Host header). A request
    with no Origin (a local non-browser client) passes the other checks unchanged."""
    from urllib.parse import urlsplit

    from core.web.api.runtime import host_header_allowed

    lowered = {str(key).lower(): str(value or "") for key, value in (headers or {}).items()}
    if not is_loopback_host(client_host):
        return "owner"
    site = lowered.get("sec-fetch-site", "").strip().lower()
    if site and site not in ("same-origin", "none"):
        return "owner"
    if lowered.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        return "content_type"
    origin = lowered.get("origin", "").strip()
    if origin:
        host = lowered.get("host", "").strip().lower()
        try:
            parts = urlsplit(origin)
            netloc = parts.netloc.lower()
        except ValueError:
            return "origin"
        if parts.scheme not in ("http", "https") or not host or netloc != host or not host_header_allowed(host):
            return "origin"
    return ""


# The chat's one-turn slot a /api/chat request holds and has not yet handed to a turn worker,
# as (session_id, token). Set by the chat door when it takes the slot; cleared when the slot is
# handed to a worker (whose end releases it) or released by the door itself. Whatever is still
# set when the request leaves the door -- an exception between the two, or a return path that
# forgot -- is released there, so a failed request can never hold a chat until its lease runs out.
_CHAT_SLOT_HELD: contextvars.ContextVar[tuple[str, str] | None] = contextvars.ContextVar(
    "vool_chat_slot_held", default=None
)
# The queued message a /api/chat request's dispatch consumed the claim of, as the mutable record
# core.runtime_continuity.finish_consumed_queue_item finishes once BOTH the turn and the request
# have ended. Set by the chat door; read by dispatch_post at the request's end.
_CONSUMED_QUEUE_ITEM: contextvars.ContextVar[dict[str, Any] | None] = contextvars.ContextVar(
    "vool_consumed_queue_item", default=None
)
# The one-line, plain-words folder notice a turn's dispatch produced by binding (or failing to
# bind) the chat to a project folder the person named in words. Set by the chat dispatch once it
# knows the binding; read and cleared by dispatch_post at the request's end so the streamed reply
# says which folder VOOL is working in before the model's own answer starts.
_WORKSPACE_WORDS_NOTICE: contextvars.ContextVar[str] = contextvars.ContextVar(
    "vool_workspace_words_notice", default=""
)


def _verify_buffered_seal(
    result: dict[str, Any] | None,
    *,
    user_text: str,
    session_id: str,
    source_context: dict[str, Any],
) -> dict[str, Any]:
    """K-08 at the buffered door, with the same ONE legal completion the streamed door has.

    ORDERING-FROZEN verify-only assert (R-0/A-11): transforms ran inside the sealing context BEFORE
    admission; the boundary re-derives them against the UNFOOTERED canonical bytes --
    `_finalize_turn_usage` appends the provenance footer after the seal, so comparing raw
    `result["response"]` here crashes every exact-contract turn. Exact-response-control must
    re-derive byte for byte for every result, or the turn is refused loudly.

    The honesty verify follows the streamed lane's `_k08_verify_immutable`: a result that carries
    `vool_response_commit` keeps the strict verify, and a result that arrived without one is
    COMPLETED here -- the door's application stands. The buffered door used to raise for both,
    so the same turn served streamed was answered and served buffered died as a bare HTTP 500
    (skills A/B on 11eef8dc, 2026-11-13: "Turn this into an X article" with every tool failing).
    """
    from core.response_provenance import strip_provenance_footer as _r0_strip

    commit = (result or {}).get("vool_response_commit")
    arrived_unsealed = not isinstance(commit, dict)
    _canonical_served = _r0_strip(str((result or {}).get("response") or ""))
    if not arrived_unsealed and commit.get("canonical_content"):
        _canonical_served = str(commit["canonical_content"])
    _controlled = apply_exact_response_control(
        {**dict(result or {}), "response": _canonical_served}, user_text
    )
    if str(_controlled.get("response") or "") != _canonical_served:
        raise RuntimeError(
            "K-08 violation: exact-response-control would mutate post-admission bytes"
        )
    # Honesty against the same unfootered canonical bytes, judged under the turn key the in-turn
    # seal used: this door's context never saw the turn id minted inside the run, and under the
    # request id a command that really ran looks unbacked.
    _guarded = enforce_final_action_honesty(
        {**dict(result or {}), "response": _canonical_served},
        user_input=user_text,
        effective_input=user_text,
        session_id=session_id,
        source_context=sealed_turn_context(result, source_context),
    )
    if str(_guarded.get("response") or "") == _canonical_served:
        return dict(result or {})
    if not arrived_unsealed:
        raise RuntimeError(
            "K-08 violation: final-action-honesty would mutate post-admission bytes"
        )
    # Operator-side only: the door completed an uncommitted reply. For an admitted model reply this
    # means the in-turn seal and the door judged differently; say why, so the next run names the
    # cause instead of a bare status code.
    logging.getLogger("vool.api").warning(
        "buffered door completed an uncommitted reply (session=%s, admitted=%s): %s",
        session_id,
        "_semantic_admission" in (result or {}),
        dict(_guarded.get("action_honesty_validator") or {}).get("reason") or "unknown",
    )
    return _guarded


def _close_denied_waiting_attempt(approval: dict[str, Any], *, fallback_session: str = "") -> dict[str, Any] | None:
    """Durably close the paused WAITING_APPROVAL runtime attempt when an operator denies approval."""
    from core.invocation.ledger import set_execution_terminal
    from core.runtime_continuity import (
        AttemptLifecycle,
        recent_runtime_attempts,
        update_runtime_attempt,
    )

    approval_session = str(approval.get("session_id") or fallback_session or "").strip()
    if not approval_session:
        return None
    approval_task_id = str(approval.get("task_id") or "").strip()
    waiting_rows = [
        row
        for row in recent_runtime_attempts(approval_session, limit=16)
        if str(row.get("lifecycle_state") or "") == AttemptLifecycle.WAITING_APPROVAL.value
    ]
    if not waiting_rows:
        return None
    target_row = next(
        (
            row
            for row in waiting_rows
            if approval_task_id
            and approval_task_id
            in {
                str(row.get("checkpoint_id") or "").strip(),
                str(row.get("origin_user_turn_id") or "").strip(),
                str(row.get("trigger_user_turn_id") or "").strip(),
                str(row.get("plan_id") or "").strip(),
            }
        ),
        waiting_rows[0],
    )
    updated = update_runtime_attempt(
        str(target_row.get("attempt_id") or ""),
        lifecycle_state=AttemptLifecycle.REFUSED_POLICY.value,
        terminal_reason="permission_denied",
        retryable=False,
        completed=True,
    )
    exec_id = str(target_row.get("execution_id") or "").strip()
    if exec_id:
        set_execution_terminal(exec_id, "FAILED")
    return updated


def dispatch_post(
    *,
    path: str,
    body: dict[str, Any],
    headers: dict[str, Any],
    runtime: RuntimeServices,
    model_name: str,
    workspace_root_provider,
    normalize_chat_history_provider: Callable[[list[dict[str, Any]]], list[dict[str, str]]] = normalize_chat_history,
    extract_user_message_provider: Callable[[list[dict[str, Any]]], str] = extract_user_message,
    stable_openclaw_session_id_provider: Callable[..., str] = stable_openclaw_session_id,
    run_agent_provider: Callable[..., dict[str, Any]] = run_agent,
    stream_agent_with_events_provider: Callable[..., Iterable[bytes]] = stream_agent_with_events,
    resolve_null_domain_provider: Callable[[str], Any] | None = None,
    try_dial_provider: Callable[..., Any] | None = None,
    client_host: str = "",
    request_id: str = "",
) -> ApiResponse:
    normalized_path = path.rstrip("/") or "/"

    if normalized_path.startswith("/api/private-web/"):
        from core.web.api import private_web_api

        if _credential_page_refusal(headers, client_host):
            return json_response(403, {"ok": False, "error": "owner_local_required"})
        return private_web_api.post(normalized_path, body, headers=headers, client_host=client_host)

    if normalized_path.startswith("/api/browser/"):
        from core.web.api import browser_api

        if _credential_page_refusal(headers, client_host):
            return json_response(403, {"ok": False, "error": "owner_local_required"})
        return browser_api.post(normalized_path, body, headers=headers, client_host=client_host)

    if not isinstance(body, dict):
        # Every POST handler below reads body.get(...); a non-object JSON body (e.g. [], "x", 5)
        # would otherwise raise AttributeError -> 500. Fail cleanly instead.
        return apply_runtime_headers(json_response(400, {"error": "body must be a JSON object"}), runtime)

    owner_refusal = _owner_local_door_refusal(normalized_path, "POST", client_host)
    if owner_refusal is not None:
        return apply_runtime_headers(owner_refusal, runtime)


    if normalized_path == "/api/appearance":
        # Settings > Appearance: kept for every window and every restart. Only this app's own page,
        # as JSON, from this computer, like the other Settings writes.
        if _credential_page_refusal(headers, client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.ui_palette import save_appearance

        try:
            theme, text = save_appearance(body.get("theme"), body.get("text"))
        except ValueError as exc:
            return apply_runtime_headers(json_response(400, {"ok": False, "saved": False, "error": str(exc)}), runtime)
        except OSError:
            return apply_runtime_headers(json_response(500, {"ok": False, "saved": False, "error": "not_saved"}), runtime)
        return apply_runtime_headers(json_response(200, {"ok": True, "saved": True, "theme": theme, "text": text},
                                                   headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path == "/api/ui-locale":
        # The language picker: kept for every window and every restart (the Mac app's windows lose
        # their cookie on quit). Only this app's own page, as JSON, from this computer.
        if _credential_page_refusal(headers, client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.i18n.ui_locale_store import save_ui_locale

        try:
            locale = save_ui_locale(body.get("locale"))
        except ValueError as exc:
            return apply_runtime_headers(json_response(400, {"ok": False, "saved": False, "error": str(exc)}), runtime)
        except OSError:
            return apply_runtime_headers(json_response(500, {"ok": False, "saved": False, "error": "not_saved"}), runtime)
        return apply_runtime_headers(json_response(200, {"ok": True, "saved": True, "locale": locale},
                                                   headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path == "/api/spend/limits":
        # The person's limits for paid models. Raising one lets more money be spent, so the write is
        # held to the same door as a credential: this app's own page, as JSON, from this computer.
        if _credential_page_refusal(headers, client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import ai_spend

        saved, payload = ai_spend.set_limits(body.get("limits") if isinstance(body.get("limits"), dict) else {})
        if not saved:
            return apply_runtime_headers(json_response(400, {"ok": False, **payload}), runtime)
        return apply_runtime_headers(json_response(200, ai_spend.overview()), runtime)

    if normalized_path == "/api/spend/keep-defaults":
        # The new chat screen's "keep these" on the spending limits card: only this computer's own page.
        if _credential_page_refusal(headers, client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import ai_spend

        ai_spend.keep_default_limits()
        return apply_runtime_headers(json_response(200, ai_spend.overview()), runtime)

    if normalized_path == "/api/lend":
        from core.lend.api import handle

        status, payload = handle(body, headers=headers, client_host=client_host)
        return apply_runtime_headers(json_response(status, payload), runtime)

    if normalized_path == "/api/media":
        from core.media_library.api import handle as media_handle

        status, payload = media_handle(body, headers=headers, client_host=client_host)
        return apply_runtime_headers(json_response(status, payload), runtime)

    if normalized_path == "/api/drop":
        from core.web.api.drop_api import handle

        status, payload = handle(body, headers=headers, client_host=client_host)
        return apply_runtime_headers(json_response(status, payload), runtime)

    if normalized_path.startswith("/api/my-things/"):
        from core.my_things.api import post as things_post

        return apply_runtime_headers(things_post(normalized_path, body, headers, client_host), runtime)

    if normalized_path.startswith("/api/routines/"):
        from core.routines.api import post as routines_post

        return apply_runtime_headers(routines_post(normalized_path, body, headers, client_host), runtime)

    if normalized_path.startswith("/api/disclosure/"):
        from core.web.api.runtime import host_header_allowed as _disclosure_host_allowed

        _disclosure_headers = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        _disclosure_origin = _disclosure_headers.get("origin", "")
        if (_disclosure_origin and not _disclosure_host_allowed(_disclosure_origin.split("://", 1)[-1])) or _disclosure_headers.get("sec-fetch-site") == "cross-site":
            return apply_runtime_headers(json_response(403, {"error": "cross_origin_refused"}), runtime)
        if "application/json" not in _disclosure_headers.get("content-type", "").lower():
            return apply_runtime_headers(json_response(415, {"error": "json_required"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "owner_local_required"}), runtime)
        from core.disclosure.api import handle_post

        status, payload = handle_post(normalized_path, body)
        return apply_runtime_headers(json_response(status, payload, headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path == "/api/addons":
        from core.web.api.addon_api import handle_addon_post
        status, payload = handle_addon_post(body, headers, client_host)
        return apply_runtime_headers(json_response(status, payload), runtime)

    # ---- Command registry projection (owner command centre): the one dispatch ----
    if normalized_path == "/api/commands/dispatch":
        from core.command_registry.api import handle_commands_dispatch
        from core.mobile_companion.runtime_context import runtime_scope

        with runtime_scope(runtime):
            status, payload = handle_commands_dispatch(body, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(status, payload), runtime)
    # ---- Signed-updater operations (2026-09-01 amendment): one authority, two presses.
    if normalized_path == "/api/update/check":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _uc_status, payload = _cr_forward(
            "update.check", {}, approval_context={"gesture": "web-ui-press", "origin": "web-ui"}
        , client_host=client_host)
        if isinstance(payload, dict):
            payload = dict(payload)
            payload.setdefault("ok", bool(payload.get("check_ok", _uc_status == 200)))
        return apply_runtime_headers(json_response(_uc_status, payload), runtime)

    # The Mac's own System Settings, opened on one allowlisted privacy pane for a permission step.
    if normalized_path == "/api/system/open-mac-settings":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.mac_settings import open_pane

        result = open_pane(str(body.get("pane") or ""))
        status_code = 200 if result.get("ok") else 400 if result.get("error") == "unknown_pane" else 409
        return apply_runtime_headers(json_response(status_code, result), runtime)

    # Calendar and notifications lane: owner-local actions on the notification centre, its preferences and the
    # calendar alert policy. Each changes this runtime's own schedule and history only; the one route that reaches
    # a provider is the explicit sync, which runs the same bounded account sync the background worker runs.
    if normalized_path in {
        "/api/notifications/read", "/api/notifications/migrate", "/api/notifications/action", "/api/notifications/preferences", "/api/calendar/alerts/policy", "/api/calendar/sync",
        "/api/notifications/audio", "/api/notifications/native/outbox", "/api/notifications/native/report", "/api/notifications/native/test",
        "/api/notifications/native/authorize", "/api/calendar/accounts/add", "/api/calendar/accounts/discover",
        "/api/calendar/accounts/select", "/api/calendar/accounts/opt-in", "/api/calendar/accounts/disconnect",
        "/api/calendar/accounts/reconnect", "/api/calendar/accounts/remove",
        "/api/market/watches/pause", "/api/market/watches/resume", "/api/market/watches/remove",
        "/api/notifications/local",
    }:
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.operator import calendar_accounts, calendar_alerts, native_notifications, notification_center

        if normalized_path == "/api/notifications/local":
            # A local app notifies the owner through the bell, macOS and the phone (core.operator.local_app_notify).
            from core.operator.local_app_notify import NotifyRefused, notify
            from core.web.api.addon_api import same_origin_json_refusal

            if refusal := same_origin_json_refusal(headers):
                return apply_runtime_headers(json_response(refusal[0], {"ok": False, **refusal[1]}), runtime)
            try:
                return apply_runtime_headers(json_response(200, notify(body)), runtime)
            except NotifyRefused as exc:
                return apply_runtime_headers(json_response(exc.status, {"ok": False, "error": str(exc)}), runtime)

        if normalized_path == "/api/notifications/audio":
            from core.operator.notification_audio import claim_browser
            result = claim_browser(body.get("after"))
            return apply_runtime_headers(json_response(200 if result.get("ok") else 400, result), runtime)
        # The macOS notification bridge (installer/bundle/native_notifications.py) and the Settings controls for it.
        if normalized_path == "/api/notifications/native/outbox":
            result = native_notifications.outbox(bridge_id=str(body.get("bridge_id") or ""), helper_version=str(body.get("helper_version") or ""))
            return apply_runtime_headers(json_response(200, result), runtime)
        if normalized_path == "/api/notifications/native/report":
            result = native_notifications.ingest_report(bridge_id=str(body.get("bridge_id") or ""), events=body.get("events"))
            return apply_runtime_headers(json_response(200 if result.get("ok") else 400, result), runtime)
        if normalized_path == "/api/notifications/native/test":
            result = native_notifications.send_test_notification()
            status_code = int(result.pop("status", 200 if result.get("ok") else 400))
            return apply_runtime_headers(json_response(status_code, result), runtime)
        if normalized_path == "/api/notifications/native/authorize":
            return apply_runtime_headers(json_response(200, native_notifications.request_authorization()), runtime)
        # Settings > Calendars: the account setup steps, each through the one account authority.
        account_id = str(body.get("account_id") or "")
        if normalized_path == "/api/calendar/accounts/add":
            result = calendar_accounts.add_account(provider=str(body.get("provider") or ""), base_url=str(body.get("base_url") or ""),
                                                   label=str(body.get("label") or ""), auth_binding=str(body.get("auth_binding") or ""))
            if not result.get("ok"):
                return apply_runtime_headers(json_response(400, result), runtime)
            view = {**calendar_accounts.presented(result), "ok": True, "created": bool(result.get("created"))}
            return apply_runtime_headers(json_response(200, view), runtime)
        if normalized_path == "/api/calendar/accounts/discover":
            result = calendar_accounts.discover_calendars(account_id)
            return apply_runtime_headers(json_response(404 if result.get("status") == "unknown_account" else 200, result), runtime)
        if normalized_path == "/api/calendar/accounts/select":
            default_write = body.get("default_write")
            result = calendar_accounts.select_calendar(account_id, str(body.get("calendar_id") or ""), selected=bool(body.get("selected")),
                                                       default_write=default_write if isinstance(default_write, bool) else None)
            status_code = 200 if result.get("ok") else 404 if result.get("reason") == "unknown_calendar" else 409
            return apply_runtime_headers(json_response(status_code, result), runtime)
        if normalized_path == "/api/calendar/accounts/opt-in":
            sync_enabled, alerts_enabled = body.get("sync_enabled"), body.get("alerts_enabled")
            result = calendar_accounts.set_opt_in(account_id, sync_enabled=sync_enabled if isinstance(sync_enabled, bool) else None,
                                                  alerts_enabled=alerts_enabled if isinstance(alerts_enabled, bool) else None)
            status_code = 200 if result.get("ok") else 404 if result.get("reason") == "unknown_account" else 409
            return apply_runtime_headers(json_response(status_code, result), runtime)
        if normalized_path == "/api/calendar/accounts/disconnect":
            result = calendar_accounts.disconnect_account(account_id)
            return apply_runtime_headers(json_response(200 if result.get("ok") else 404, result), runtime)
        if normalized_path == "/api/calendar/accounts/reconnect":
            result = calendar_accounts.reconnect_account(account_id)
            if not result.get("ok"):
                return apply_runtime_headers(json_response(409, result), runtime)
            view = {**calendar_accounts.presented(result), "ok": True}
            return apply_runtime_headers(json_response(200, view), runtime)
        if normalized_path == "/api/calendar/accounts/remove":
            # VOOL forgets its own copy of the account; the provider and the credential binding are never touched.
            result = calendar_accounts.remove_account(account_id)
            status_code = 200 if result.get("ok") else 404 if result.get("reason") == "unknown_account" else 409
            return apply_runtime_headers(json_response(status_code, result), runtime)
        if normalized_path == "/api/notifications/read":
            result = notification_center.mark_read(body.get("notification_ids"))
            return apply_runtime_headers(json_response(200 if result.get("ok") else 400, result), runtime)
        if normalized_path == "/api/notifications/migrate":
            from core.operator.notification_hub import migrate_market_state

            result = migrate_market_state(body.get("read_seq", 0), body.get("dismissed", []))
            return apply_runtime_headers(json_response(200 if result.get("ok") else 400, result), runtime)
        if normalized_path == "/api/notifications/action":
            result = notification_center.apply_action(
                str(body.get("notification_id") or ""), action=str(body.get("action") or ""), minutes=body.get("minutes"),
            )
            status_code = int(result.pop("status", 200 if result.get("ok") else 400))
            return apply_runtime_headers(json_response(status_code, result), runtime)
        if normalized_path == "/api/notifications/preferences":
            patch = body.get("preferences")
            result = notification_center.save_preferences(patch if isinstance(patch, dict) else {})
            return apply_runtime_headers(json_response(200 if result.get("ok") else 400, result), runtime)
        # Market watches: owner-local actions on the watch list (pause, resume, remove), the
        # same lane shape as the notification preference writes above them.
        if normalized_path in {"/api/market/watches/pause", "/api/market/watches/resume", "/api/market/watches/remove"}:
            from core import market_watch

            # Same-origin only, like the X setup routes: a page on another site cannot pause or
            # remove a watch through the owner's browser.
            fetch_site = next((str(value or "") for key, value in (headers or {}).items()
                               if str(key).lower() == "sec-fetch-site"), "")
            if fetch_site.lower() == "cross-site":
                return apply_runtime_headers(json_response(403, {"ok": False, "error": "cross_site_refused"}), runtime)

            selector = {"id": str(body.get("id") or ""), "subject": str(body.get("subject") or "")}
            try:
                if normalized_path.endswith("/pause"):
                    result = market_watch.set_state(selector, "paused")
                elif normalized_path.endswith("/resume"):
                    result = {"ok": True, "watch": market_watch.resume_watch(selector)}
                else:
                    result = market_watch.remove_watch(selector)
            except market_watch.WatchError as exc:
                status_code = 404 if exc.code == "unknown_watch" else 400 if exc.code == "requirement_missing" else 409
                return apply_runtime_headers(json_response(status_code, {"ok": False, "reason": exc.code, "detail": exc.message}), runtime)
            return apply_runtime_headers(json_response(200, result), runtime)
        if normalized_path == "/api/calendar/alerts/policy":
            result = calendar_alerts.set_lead_minutes(
                account_id=str(body.get("account_id") or ""), calendar_id=str(body.get("calendar_id") or ""),
                event_key=str(body.get("event_key") or ""), minutes=body.get("lead_minutes"), apply_now=bool(body.get("apply_now")),
            )
            status_code = 200 if result.get("ok") else 404 if result.get("reason") == "unknown_target" else 400
            return apply_runtime_headers(json_response(status_code, result), runtime)
        result = calendar_alerts.sync_now(str(body.get("account_id") or ""))
        return apply_runtime_headers(json_response(200, result), runtime)

    if normalized_path in {"/api/update/install", "/api/update/restart", "/api/update/rollback"}:
        # The REAL UI click arrives here: owner-local (the app's own webview) + the
        # transport CSRF guard already ran. The typed UserGesture is created on the
        # server from THIS request — a truthy body flag is never a press.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _ur_command = {'/api/update/install': 'update.apply', '/api/update/restart': 'update.restart',
                       '/api/update/rollback': 'update.rollback'}[normalized_path]
        status_code, payload = _cr_forward(
            _ur_command,
            {key: str(body.get(key) or '') for key in ('expected_app_path', 'expected_data_dir')}
            if _ur_command == 'update.rollback' else {"resolve_destructive": str(body.get("resolve_destructive") or "").strip()},
            approval_context={"gesture": "web-ui-press", "origin": "web-ui"},
            client_host=client_host,
        )
        if isinstance(payload, dict):
            payload = dict(payload)
            payload.setdefault("ok", status_code == 200)
        return apply_runtime_headers(json_response(status_code, payload), runtime)


    # R-2 (H-3) A0 ACCEPT-ONCE DOOR — the ONE ingress for BOTH HTTP shells
    # (starlette app._dispatch and the legacy BaseHTTPRequestHandler converge
    # here). Accept-once on the transport-proved request id; principal from
    # loopback fact only; raw body digest frozen at accept; A0 context bound
    # for the whole dispatch and ALWAYS reset in finally.
    # A2/R-6 hygiene at the ONE ingress: the active obligation binding is a
    # per-turn ContextVar. A binding left by an EARLIER turn on this serving
    # context must never shadow the turn's own seal-time verdict when the
    # post-turn commit frame finalizes under the ingress context (F-01) — it
    # made every such commit re-derive against a foreign set and refuse.
    from core.conductor.obligation_ledger import clear_active_set
    from core.invocation.ledger import accept_invocation
    from core.semantic.semantic_admissions import _CURRENT_REQUEST_ID
    from core.semantic.semantic_admissions import set_request_context as _bind_req

    clear_active_set()

    # C3b COUNCIL MODEL-PIN FENCE — the earliest point in the ONE chat ingress.
    # A council owns the machine's global composer pin for the length of a run, so an
    # ordinary turn resolving its model in that window is answered by whichever seat is
    # pinned at that instant. Refused HERE, before accept-once mints an invocation
    # identity (so the caller can simply retry once the run ends) and long before any
    # routing runs. The council's own seat dispatch presents a server-minted capability
    # on a header and passes; nothing derivable from public material does.
    _council_admission = None
    if normalized_path in {"/api/chat", "/v1/chat/completions"}:
        from core.council import pin_lock

        _council_admission = pin_lock.admit_chat_turn(
            capability=_header_value(headers, "x-vool-council-dispatch"),
            owner_local=is_loopback_host(client_host),
        )
        if _council_admission.refusal is not None:
            return apply_runtime_headers(
                json_response(409, _council_admission.refusal), runtime
            )

    _req_token = None
    _transcript_request_id = ""
    _transcript_flush_deferred = False
    _consumed_queue_record: dict[str, Any] | None = None
    # The app language the page chose (its vool_ui_locale cookie) for this one request: chat
    # commands VOOL answers itself (core.i18n.turn_locale) speak it. Bound before the turn's
    # ingress context is captured, so the streaming worker sees it too.
    from core.i18n.turn_locale import bind_turn_locale, reset_turn_locale

    _turn_locale_token = bind_turn_locale(_ui_locale_choice(headers))
    try:
        import hashlib as _hashlib

        _r2_request_id = str(request_id or "").strip() or (
            # No client id: mint a UNIQUE one per request — a path-derived id
            # would falsely CONFLICT distinct turns against each other.
            f"auto-{uuid.uuid4().hex}"
        )
        _principal = (
            "owner_local"
            if is_loopback_host(client_host)
            else f"channel:http:{client_host or 'unknown'}"
        )
        _raw_digest = "sha256:" + _hashlib.sha256(
            json.dumps(_body_for_digest(normalized_path, body), sort_keys=True, ensure_ascii=True, default=str).encode("utf-8")
        ).hexdigest()
        _accepted = accept_invocation(
            external_kind="http",
            external_value=_r2_request_id,
            principal=_principal,
            session_binding="",
            privacy_local_only=True,
            raw_digest=_raw_digest,
        )
        # REPLAY-MINTS-NOTHING: an identical redelivery of an already-finalized
        # request is a pure read of committed truth — no new attempt, no new
        # admission, no model/tool work.
        if _accepted["outcome"] == "ACCEPTED_IDENTICAL":
            from core.finalization import get_finalization_by_request_id

            prior = get_finalization_by_request_id(
                _accepted["request_id"], principal=_principal
            )
            if prior is None:
                # F-02 (independent-proof repair): accept-once already decided
                # the ONE canonical execution owner via the SQL UNIQUE accept
                # (this copy is ACCEPTED_IDENTICAL). The old code fell through
                # into dispatch when the owner had not finalized YET -- a
                # check-then-act window that let a raced duplicate execute the
                # turn a second time. The loser of the durable accept never
                # executes: it waits a bounded time for the owner's committed
                # outcome and replays it byte-for-byte, or reports typed
                # in-progress truth.
                import os as _os
                import time as _time

                _wait_s = float(_os.environ.get("VOOL_ACCEPT_ONCE_REPLAY_WAIT") or 30.0)
                _deadline = _time.monotonic() + max(0.0, min(_wait_s, 300.0))
                while prior is None and _time.monotonic() < _deadline:
                    _time.sleep(min(0.05, max(0.001, _deadline - _time.monotonic())))
                    prior = get_finalization_by_request_id(
                        _accepted["request_id"], principal=_principal
                    )
            if prior is not None:
                # A8: the typed replay outcome reaches the wire — an
                # UNAVAILABLE_BY_POLICY replay is never misrepresented as a
                # successful empty answer.
                return apply_runtime_headers(
                    json_response(
                        200,
                        {
                            "message": {
                                "role": "assistant",
                                "content": str(prior.get("canonical_content") or ""),
                            },
                            "done": True,
                            "done_reason": "stop",
                            "replay_outcome": str(
                                prior.get("replay_outcome") or "AVAILABLE"
                            ),
                            "vool_response_commit": {
                                "type": "response.replay",
                                "finalization_id": prior.get("finalization_id"),
                                "content_hash": prior.get("content_hash"),
                                "request_id": _accepted["request_id"],
                            },
                        },
                    ),
                    runtime,
                )
            # Owner still executing (or died mid-turn): honest in-progress
            # state, never a second execution under the same request identity.
            return apply_runtime_headers(
                json_response(
                    200,
                    {
                        "message": {"role": "assistant", "content": ""},
                        "done": False,
                        "done_reason": "request_in_progress",
                        "vool_response_commit": {
                            "type": "response.in_progress",
                            "request_id": _accepted["request_id"],
                        },
                    },
                ),
                runtime,
            )
        _req_token = _bind_req(_accepted["request_id"])
        _transcript_request_id = str(_accepted["request_id"] or "")
        try:
            from core.persistent_memory import open_transcript_commit_boundary

            open_transcript_commit_boundary(_transcript_request_id)
        except Exception:
            _transcript_request_id = ""

        _chat_slot_scope = _CHAT_SLOT_HELD.set(None)
        _consumed_queue_scope = _CONSUMED_QUEUE_ITEM.set(None)
        try:
            _response = _dispatch_post_inner(
                path=path,
                body=body,
                headers=headers,
                runtime=runtime,
                model_name=model_name,
                normalized_path=normalized_path,
                workspace_root_provider=workspace_root_provider,
                normalize_chat_history_provider=normalize_chat_history_provider,
                extract_user_message_provider=extract_user_message_provider,
                stable_openclaw_session_id_provider=stable_openclaw_session_id_provider,
                run_agent_provider=run_agent_provider,
                stream_agent_with_events_provider=stream_agent_with_events_provider,
                resolve_null_domain_provider=resolve_null_domain_provider,
                try_dial_provider=try_dial_provider,
                client_host=client_host,
                request_id=_r2_request_id,
            )
        finally:
            _consumed_queue_record = _CONSUMED_QUEUE_ITEM.get()
            _CONSUMED_QUEUE_ITEM.reset(_consumed_queue_scope)
            _held_slot = _CHAT_SLOT_HELD.get()
            _CHAT_SLOT_HELD.reset(_chat_slot_scope)
            if _held_slot is not None:
                from core.runtime_continuity import release_chat_turn_admission as _release_held_slot

                _release_held_slot(*_held_slot)
        # A streamed turn is not over when this function returns: the model is still
        # being read. The admission has to live as long as the turn actually does, or a
        # council could take the pin mid-stream — which is the same defect one layer
        # down. Ownership of the release passes to the generator.
        if _council_admission is not None and _response.stream is not None:
            _response.stream = _release_admission_after(
                _council_admission, _response.stream
            )
            _council_admission = None
        if _transcript_request_id and _response.stream is not None:
            # A streamed turn seals inside the generator (its response.commit frame), so its
            # staged transcript row is written there; the request-end flush below would run
            # before the turn even started. It rides the stream's own exit instead.
            _response.stream = _flush_staged_transcript_after(
                _transcript_request_id, _response.stream
            )
            _transcript_flush_deferred = True
        if _consumed_queue_record is not None and _response.stream is not None:
            # A streamed turn's request ends with its stream: report it there, outside the
            # transcript flush, so the queue row finishes only after the answer is recorded.
            _response.stream = _finish_consumed_queue_item_after(_consumed_queue_record, _response.stream)
            _consumed_queue_record = None
        # The folder-naming notice the dispatch produced, if any, rides the stream's own head so
        # the reply says once, in plain words, which folder VOOL is working in (or why none was
        # bound) before the model's answer starts. Read-and-clear here: the contextvar is this
        # request's, and a buffered reply has no stream to carry it.
        _words_notice = _WORKSPACE_WORDS_NOTICE.get("")
        _WORKSPACE_WORDS_NOTICE.set("")
        if _words_notice and getattr(_response, "stream", None) is not None:
            _response.stream = _prepend_workspace_notice_after(_words_notice, str(model_name or "").strip(), _response.stream)
        return _response
    finally:
        reset_turn_locale(_turn_locale_token)
        if _req_token is not None:
            if _transcript_request_id and not _transcript_flush_deferred:
                _flush_staged_transcript_rows(_transcript_request_id)
            _CURRENT_REQUEST_ID.reset(_req_token)
        if _consumed_queue_record is not None:
            # The buffered (or refused) request ended here, after its transcript flush.
            _finish_consumed_queue_item(_consumed_queue_record, party="request")
        if _council_admission is not None:
            _council_admission.release()


def _cloud_model_write(
    *,
    model: str,
    model_provider: str | None,
    confirm_paid: bool,
    cost: dict[str, Any],
    resolved_provider: str,
    probe_model: str,
    council_capability: str,
    runtime: RuntimeServices,
) -> ApiResponse:
    """The composer-pin mutation itself, lifted out so the endpoint can hold the council
    fence's admission across it in a `finally`. Behaviour is byte-for-byte what it was
    inline; the only new argument is the capability, which `set_cloud_model` needs to tell
    a council's own write apart from anyone else's."""
    from core.cloud_model_control import set_cloud_model

    ok, message, chosen = set_cloud_model(
        model, provider=model_provider, owner_local=True, confirm_paid=confirm_paid,
        council_capability=council_capability,
    )
    if (
        ok
        and confirm_paid
        and model.lower() not in {"auto", "default", "reset"}
        and cost["cost_state"] != "free"
    ):
        # The confirmation IS the authorization: record (or rewrite) the ceiling at the
        # rates the operator just accepted. Best-effort — a store failure must not undo a
        # pin the classifier already allowed; the safe direction is merely asking again.
        try:
            from core.model_price_acceptance import record_acceptance

            record_acceptance(resolved_provider, probe_model, cost_state=cost["cost_state"])
        except Exception:
            pass
    # The status is chosen from STRUCTURED facts, never by sniffing refusal prose:
    # `set_cloud_model` embeds a stable machine reason (PAID_MODEL_CONFIRM_REQUIRED,
    # MODEL_COST_UNKNOWN, PAID_STATUS_UNKNOWN) at the start of its paid-gate refusals,
    # and that documented prefix is the mapping key. The old "local session" substring
    # → 403 branch was unreachable from this seam (every caller passes owner_local=True
    # and the loopback guard already ran), so it is not replicated.
    pin_payload: dict[str, Any] = {"ok": ok, "message": message, "model": chosen, "selection_source": "server"}
    if ok:
        status_code = 200
    else:
        refusal = diagnostics.model_pin_refusal(message)
        if refusal is not None:
            status_code, condition_code = refusal
        else:
            status_code, condition_code = 400, f"{diagnostics.NAMESPACE}.request.invalid"
        pin_payload = diagnostics.with_diagnostic(
            pin_payload,
            diagnostics.diagnostic_envelope(
                condition_code,
                message=message,
                correlation_id=str(probe_model or "")[:64],
                http_status=status_code,
            ),
        )
    return apply_runtime_headers(json_response(status_code, pin_payload), runtime)


def _released_memory_rows(session: str, limit: int) -> list[dict[str, Any]]:
    """Memory rows the store releases, oldest first: one chat when ``session`` names it, else every
    ACTIVE chat namespace read under its own policy (core/memory/entries.py
    resolve_memory_access_policy) and merged, de-duplicated by record id. A chat whose read is
    refused contributes nothing."""
    from core.context_namespace import list_chat_namespaces
    from core.memory.entries import list_memory_entries

    if session:
        chat_ids = [stable_openclaw_session_id(body={"session_id": session}, history=[], headers={})]
    else:
        try:
            chat_ids = [ns.chat_id for ns in list_chat_namespaces(limit=None) if ns.lifecycle_state == "active"]
        except Exception:
            chat_ids = []
    merged: dict[str, dict[str, Any]] = {}
    for chat_id in chat_ids:
        try:
            chat_rows = list_memory_entries(chat_id=chat_id, limit=limit)
        except Exception:
            continue
        for row in chat_rows:
            record_id = str(row.get("record_id") or "")
            if record_id and record_id not in merged:
                merged[record_id] = row
    rows = list(merged.values())
    if len(chat_ids) > 1:
        rows = sorted(rows, key=lambda r: (str(r.get("created_at") or ""), str(r.get("record_id") or "")))
    return rows


def _memory_entry_view(row: dict[str, Any]) -> dict[str, str]:
    return {
        "record_id": str(row.get("record_id") or ""),
        "fact": str(row.get("fact") or row.get("text") or ""),
        "category": str(row.get("category") or ""),
        "scope": str(row.get("scope") or ""),
        "source": str(row.get("source") or ""),
        "authority": str(row.get("authority") or ""),
        "created_at": str(row.get("created_at") or ""),
        "project_id": str(row.get("project_id") or ""),
        "session_id": str(row.get("session_id") or ""),
    }



def _header_value(headers: dict[str, Any] | None, name: str) -> str:
    """One header, matched case-insensitively. Absent reads as empty, never as a match."""
    for key, value in (headers or {}).items():
        if str(key).lower() == name:
            return str(value or "")
    return ""


def _ui_locale_cookie(headers: dict[str, Any] | None) -> str:
    """The raw ``vool_ui_locale`` cookie value (the page's own locale picker), or ``""``."""
    from http.cookies import SimpleCookie

    raw = _header_value(headers, "cookie")
    if not raw:
        return ""
    jar = SimpleCookie()
    try:
        jar.load(raw)
    except Exception:
        return ""
    morsel = jar.get("vool_ui_locale")
    return morsel.value if morsel else ""


def _ui_locale_choice(headers: dict[str, Any] | None) -> str:
    """The app language the person picked: the choice VOOL saved, else the page's cookie, else "".

    The picker saves its choice on the server (core.i18n.ui_locale_store) because the Mac app's windows
    share a WebKit store that is thrown away on quit: a reopened window or a restart has no cookie. The
    cookie still serves a plain browser tab from before a choice was saved. Page renders, the turn's
    bound locale and the wallet all read this one function, so they never disagree."""
    from core.i18n.ui_locale_store import saved_ui_locale

    return saved_ui_locale() or _ui_locale_cookie(headers)


def request_ui_locale(headers: dict[str, Any] | None, query_locale: str = "") -> str:
    """The app's UI language for one request: ?ui_locale= > the saved choice > the cookie > en.

    The picker (core.i18n.page_bundle) saves its choice on the server and in the vool_ui_locale cookie,
    which every same-origin request the page makes carries, a chat turn included. Unknown values are
    skipped, never guessed (core.i18n.catalog.resolve_render_locale). The choice is read by the same
    _ui_locale_choice the turn's bound locale uses (core.i18n.turn_locale), so the two never disagree.
    """
    from core.i18n.catalog import resolve_render_locale

    return resolve_render_locale(query_locale, _ui_locale_choice(headers), "en")


# ---- Chat attachments: the ONE raw-body door, and the receipts every step leaves --------------
#
# Bytes never arrive as JSON. Both HTTP shells (starlette `_dispatch` and the legacy handler)
# recognise this path BEFORE json-decoding a body and hand the raw bytes here; everything else
# about an attachment -- validation, staging, binding, release -- is `core.chat_attachments`.

RAW_UPLOAD_PATH = "/api/chat/attachments/upload"
BUNDLE_UPLOAD_PATH = "/api/session/bundle/upload"
#: The bundle door may carry embedded attachment bytes; the pack bounds keep it sane.
BUNDLE_UPLOAD_CEILING = 256 * 1024 * 1024


#: An export zip of chats from another AI app (core.web.api.chat_import_api).
CHAT_IMPORT_UPLOAD_PATH = "/api/chat/import/upload"

#: One slice of a file going into the protected media library (core.media_library.api).
MEDIA_UPLOAD_PATH = "/api/media/upload"


def is_raw_upload_path(path: str) -> bool:
    return (str(path or "").rstrip("/") or "/") in (RAW_UPLOAD_PATH, BUNDLE_UPLOAD_PATH, CHAT_IMPORT_UPLOAD_PATH, "/api/drop/send", "/api/lend/send", MEDIA_UPLOAD_PATH)


def raw_upload_body_ceiling(path: str = "") -> int:
    """The largest body the raw door will hold whole: the per-file limit plus header slack,
    or the bundle ceiling for the session-bundle door, or the export-zip ceiling for the chat
    import door."""
    if (str(path or "").rstrip("/") or "/") in {"/api/drop/send", "/api/lend/send"}:
        from core.drop.service import MAX_FILE

        return MAX_FILE
    if (str(path or "").rstrip("/") or "/") == MEDIA_UPLOAD_PATH:
        from core.media_library.api import SLICE_BYTES

        return SLICE_BYTES + 64 * 1024
    if (str(path or "").rstrip("/") or "/") == BUNDLE_UPLOAD_PATH:
        return BUNDLE_UPLOAD_CEILING
    if (str(path or "").rstrip("/") or "/") == CHAT_IMPORT_UPLOAD_PATH:
        from core.web.api.chat_import_api import upload_ceiling

        return upload_ceiling()
    from core.chat_attachments import MAX_BYTES_PER_FILE

    return MAX_BYTES_PER_FILE + 64 * 1024


def _human_size(size: int) -> str:
    value = int(size or 0)
    if value >= 1024 * 1024:
        return f"{value / (1024 * 1024):.1f} MB"
    if value >= 1024:
        return f"{value / 1024:.0f} KB"
    return f"{value} B"


def _attachment_event(
    session_id: str,
    *,
    event_type: str,
    message: str,
    details: dict[str, Any],
    turn_id: str = "",
) -> None:
    """One Activity row about an attachment. Names, kinds, sizes, ids and outcomes -- never bytes,
    never a path. Recording must never be able to fail the door."""
    clean = str(session_id or "").strip()
    if not clean:
        return
    context: dict[str, Any] = {"session_id": clean, "runtime_session_id": clean}
    if turn_id:
        context["cancel_turn_id"] = str(turn_id)
    with contextlib.suppress(Exception):
        emit_runtime_event(context, event_type=event_type, message=message, details=dict(details))


def dispatch_upload(
    *,
    path: str,
    raw_body: bytes,
    headers: dict[str, Any],
    runtime: RuntimeServices | None,
    client_host: str = "",
) -> ApiResponse:
    """Stage one uploaded file for the chat named in the headers. Owner-local, same-origin only."""
    from urllib.parse import unquote

    from core import chat_attachments
    from core.web.api.runtime import host_header_allowed

    def _out(response: ApiResponse) -> ApiResponse:
        return apply_runtime_headers(response, runtime) if runtime is not None else response

    # Every raw door (chat attachments, session bundles, chat-export imports) stores bytes in the
    # owner's data: owner-local first, whatever each door checks after.
    if not is_loopback_host(client_host):
        return _out(json_response(403, {"ok": False, "error": "owner_local_required"}))

    if path == "/api/lend/send":
        from core.lend.api import upload

        status, payload = upload(raw_body, headers=headers, client_host=client_host)
        return _out(json_response(status, payload))

    if path == MEDIA_UPLOAD_PATH:
        from core.media_library.api import upload as media_upload

        status, payload = media_upload(raw_body, headers=headers, client_host=client_host)
        return _out(json_response(status, payload))

    if path == "/api/drop/send":
        from core.web.api.drop_api import upload

        status, payload = upload(raw_body, headers=headers, client_host=client_host)
        return _out(json_response(status, payload))

    if path == "/api/chat/import/upload":
        # An export zip of chats from another AI app, picked in Settings: kept owner-only under
        # the data folder and answered with an opaque id. Nothing is read until the preview.
        from core.web.api.chat_import_api import handle_upload as _chat_import_upload

        _ciu_status, _ciu_payload = _chat_import_upload(raw_body, headers=headers, client_host=client_host)
        return _out(json_response(_ciu_status, _ciu_payload))

    if path == "/api/session/bundle/upload":
        # A session-bundle file the operator picked for import: staged under the home's
        # session_bundles/incoming directory, returned by server path. Owner-local, same
        # origin, generous ceiling (a bundle may carry embedded attachment bytes). Nothing
        # is parsed or imported here — staging only; preview/import are separate doors.
        from core import runtime_paths as _sp_paths

        if not is_loopback_host(client_host):
            return _out(json_response(403, {"ok": False, "error": "owner_local_required"}))
        origin = _header_value(headers, "origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return _out(json_response(403, {"error": "cross-origin request not allowed"}))
        import uuid as _uuid

        data = bytes(raw_body or b"")
        if not data:
            return _out(json_response(400, {"ok": False, "error": "empty file"}))
        if len(data) > BUNDLE_UPLOAD_CEILING:
            return _out(json_response(413, {"ok": False, "error": "bundle over the 256 MB bound"}))
        incoming = _sp_paths.data_path("session_bundles") / "incoming"
        incoming.mkdir(parents=True, exist_ok=True)
        declared = _header_value(headers, "x-vool-bundle-name").strip() or "bundle.voolsession"
        staged_path = incoming / f"import-{_uuid.uuid4().hex}.voolsession"
        staged_path.write_bytes(data)
        with contextlib.suppress(OSError):
            staged_path.chmod(0o600)
        return _out(
            json_response(
                201,
                {
                    "ok": True,
                    "path": str(staged_path),
                    "declared_name": declared[:128],
                    "size_bytes": len(data),
                },
            )
        )

    if not is_raw_upload_path(path):
        return _out(json_response(404, {"error": "not found"}))
    if not is_loopback_host(client_host):
        return _out(json_response(403, {"ok": False, "error": "owner_local_required"}))
    origin = _header_value(headers, "origin").strip()
    if origin and not host_header_allowed(origin.split("://", 1)[-1]):
        return _out(json_response(403, {"error": "cross-origin request not allowed"}))
    session_id = _header_value(headers, "x-vool-session-id").strip()
    declared_name = unquote(_header_value(headers, "x-vool-attachment-name"))
    declared_type = _header_value(headers, "x-vool-attachment-type").strip()[:128]
    # The same door, one header apart: `paste` means the bytes are composed text the operator
    # pasted, kept as a DOCUMENT of the chat (named by the authority, retained after the turn).
    source = _header_value(headers, "x-vool-attachment-source").strip().lower()[:32]
    # `paste` (composed text) and `drop` (a text file dropped on the composer) are the two
    # composer sources that make a DOCUMENT; both go through the same interceptor on the page and
    # the same `stage_document` here. A picker upload carries no source header.
    is_document = source in {"paste", "drop"}
    data = bytes(raw_body or b"")
    try:
        if is_document:
            record = chat_attachments.stage_document(
                session_id=session_id, data=data, declared_name=declared_name, source=f"composer_{source}"
            )
        else:
            record = chat_attachments.stage_attachment(
                session_id=session_id,
                declared_name=declared_name,
                declared_type=declared_type,
                data=data,
            )
    except chat_attachments.AttachmentRefused as exc:
        if exc.code != "missing_session":
            try:
                label = chat_attachments.sanitize_name(declared_name)
            except chat_attachments.AttachmentRefused:
                label = "pasted text" if is_document else "an attachment"
            _attachment_event(
                session_id,
                event_type="attachment_refused",
                message=f"{'Document' if is_document else 'Attachment'} refused: {label} — {exc.message}",
                details={"code": exc.code, "declared_type": declared_type, "size_bytes": len(data), "source": source},
            )
        return _out(json_response(exc.http_status, exc.to_dict()))
    _attachment_event(
        session_id,
        event_type="attachment_staged",
        message=(
            f"Kept pasted text as the document {record['name']} ({_human_size(record['size_bytes'])}, {record['lines']} lines)"
            if record.get("document")
            else f"Attached {record['name']} ({record['kind']}, {_human_size(record['size_bytes'])})"
        ),
        details={
            "attachment_id": record["id"],
            "kind": record["kind"],
            "media_type": record["media_type"],
            "size_bytes": record["size_bytes"],
            "sha256": record["sha256"],
            **({"document": True, "chars": record["chars"], "lines": record["lines"], "source": record["source"]} if record.get("document") else {}),
        },
    )
    return _out(json_response(201, {"ok": True, "attachment": record, "limits": chat_attachments.limits_payload()}))


# --- dictation: speech-to-text for the composer ----------------------------------------------------
#
# The one raw door for the microphone. A dictation recording arrives as BYTES (never JSON, the
# same law as an attachment), is transcribed ON DEVICE by the bounded recogniser behind
# `core.dictation`, and comes back as DRAFT TEXT the page puts in the composer's input — where
# the operator can edit or discard it before anything is sent. The endpoint never dispatches a
# turn, never touches an attachment slot, and on a machine without the speech dependency it
# answers with the typed reason instead of pretending to listen.

RAW_DICTATION_PATH = "/api/chat/dictation"


def _dictation_locale(value: str) -> str:
    """Normalise one caller-declared recognition locale, or return the recogniser default.

    Accepts 2-3 letters, optionally one dash/underscore subtag (en-US, lt-LT, en_US) and
    normalises to the dash form the recogniser names. Anything else is refused typed, never
    silently coerced — the recogniser's refusal for an unsupported language stays the
    recogniser's to give.
    """
    import re as _re

    text = str(value or "").strip()
    if not text:
        return ""
    if len(text) > 16 or not _re.fullmatch(r"[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?", text):
        raise ValueError(text)
    return text.replace("_", "-")


def is_raw_dictation_path(path: str) -> bool:
    return (str(path or "").rstrip("/") or "/") == RAW_DICTATION_PATH


def dictation_body_ceiling() -> int:
    from core.artifact_readers._limits import MAX_DICTATION_BYTES

    return MAX_DICTATION_BYTES + 64 * 1024


def dispatch_dictation(
    *,
    method: str,
    raw_body: bytes,
    headers: dict[str, Any],
    runtime: RuntimeServices | None,
    client_host: str = "",
    query: str = "",
) -> ApiResponse:
    """POST transcribes one recording; GET reports whether this machine can."""
    from core import dictation as dictation_authority
    from core.web.api.runtime import host_header_allowed

    def _out(response: ApiResponse) -> ApiResponse:
        return apply_runtime_headers(response, runtime) if runtime is not None else response

    if not is_loopback_host(client_host):
        return _out(json_response(403, {"ok": False, "error": "owner_local_required"}))
    origin = _header_value(headers, "origin").strip()
    if origin and not host_header_allowed(origin.split("://", 1)[-1]):
        return _out(json_response(403, {"error": "cross-origin request not allowed"}))

    # Recognition language: explicit, bounded, and DISTINCT from the app UI locale and the
    # model answer language. An absent declaration keeps the recogniser's own default.
    from urllib.parse import parse_qs as _parse_qs

    query_locale = (_parse_qs(str(query or ""), keep_blank_values=True).get("locale") or [""])[0]
    try:
        locale = _dictation_locale(_header_value(headers, "x-vool-dictation-locale") or query_locale)
    except ValueError:
        return _out(json_response(400, {
            "ok": False,
            "error": "invalid_dictation_locale",
            "message": "The dictation language must be a locale tag like en-US or lt-LT.",
        }))
    recognised_locale = locale or dictation_authority.speech_tool.DEFAULT_LOCALE

    if str(method or "POST").upper() == "GET":
        return _out(json_response(200, dict(dictation_authority.availability(locale=recognised_locale))))

    from urllib.parse import unquote

    session_id = _header_value(headers, "x-vool-session-id").strip()
    if not session_id:
        return _out(json_response(400, {"ok": False, "error": "missing_session", "message": "Dictation must name the chat it is composing into."}))
    declared_type = _header_value(headers, "x-vool-audio-type").strip()[:128]
    data = bytes(raw_body or b"")
    try:
        result = dictation_authority.transcribe(
            data, media_type=unquote(declared_type), locale=recognised_locale
        )
    except dictation_authority.DictationUnavailable as exc:
        return _out(json_response(exc.http_status, exc.to_dict()))
    _attachment_event(
        session_id,
        event_type="dictation_transcribed",
        message=f"Dictated {len(result.get('text') or '')} characters locally, on device",
        details={"engine": result.get("engine"), "duration_s": result.get("duration_s"), "complete": result.get("complete")},
    )
    return _out(json_response(200, result))


def _release_turn_attachments(session_id: str, turn_id: str) -> None:
    """The turn is over, however it ended: bytes go, receipts stay, Activity says what became of each."""
    from core import chat_attachments

    try:
        released = chat_attachments.release_turn(session_id=session_id, turn_id=turn_id, outcomes=None)
        receipt = chat_attachments.receipt_for_turn(session_id=session_id, turn_id=turn_id) if released else []
    except Exception:
        return
    for entry in receipt:
        _attachment_event(
            session_id,
            event_type="attachment_released",
            message=f"Finished with {entry['name']}: {entry['outcome']}",
            details={
                "attachment_id": entry["id"],
                "kind": entry["kind"],
                "size_bytes": entry["size_bytes"],
                "outcome": entry["outcome"],
            },
            turn_id=turn_id,
        )


def _erase_session_attachments(session_id: str) -> int:
    """The chat is gone: so is everything it staged -- its retained documents included. The
    transcript that held their receipts is deleted in the same request, so no identity dangles."""
    from core import chat_attachments

    try:
        return chat_attachments.erase_session_documents(session_id)
    except Exception:
        return 0


def _release_attachments_after(stream: Iterable[bytes], *, session_id: str, turn_id: str) -> Iterator[bytes]:
    """Release the turn's attachments once the streamed answer has fully left -- or the client has."""
    try:
        yield from stream
    finally:
        _release_turn_attachments(session_id, turn_id)


def _flush_staged_transcript_rows(request_id: str) -> None:
    """Request-end fallback for the transcript's commit-boundary staging (core.persistent_memory).

    A turn that sealed has already written its row (with the committed bytes) and this finds
    nothing. A turn that never reached the seal -- an exception, an empty reply -- keeps the
    user's message and the lane's own text, marked ``unsealed``; nothing is lost and nothing is
    recorded as a committed answer that was not one.
    """
    try:
        from core.persistent_memory import flush_staged_conversation_events

        flush_staged_conversation_events(str(request_id or ""), request_end=True)
    except Exception:
        logging.getLogger(__name__).exception("staged transcript rows were not flushed at request end")
    # Private chat (core.private_chat): at request end, drop the words the turn's working ledgers
    # had to hold while it ran.
    try:
        from core.private_chat import end_private_request

        end_private_request(str(request_id or ""))
    except Exception:
        logging.getLogger(__name__).exception("private chat request-end scrub failed")


def _flush_staged_transcript_after(request_id: str, stream: Iterable[bytes]) -> Iterator[bytes]:
    """Yield ``stream`` through, then run the request-end transcript flush.

    Same shape as ``_release_admission_after``: the ``finally`` runs on exhaustion, on a client
    disconnect (GeneratorExit) and on collection of an unfinished generator.
    """
    try:
        yield from stream
    finally:
        # A stream that ends while its turn is still running (the page aborted its fetch: a Stop
        # whose cancel has not landed yet, a reload, a closed tab) is not the end of the turn.
        # Flushing now wrote the worker's unseen draft as `unsealed` and closed the turn before the
        # stop could be recorded; the flush runs when the turn's worker is done instead.
        from core.web.api.runtime import run_when_turn_ends

        if not run_when_turn_ends(request_id, lambda: _flush_staged_transcript_rows(request_id)):
            _flush_staged_transcript_rows(request_id)


def _finish_consumed_queue_item(record: Any, *, party: str, status: str = "", cancel_event: Any = None) -> None:
    """Report one party's end (``turn`` or ``request``) for the queued message whose claim this
    request's dispatch consumed. The row is finished only once both have ended -- the request's
    end comes after the transcript's request-end flush and the private-chat scrub -- so a drained
    queue always means a recorded answer, and the row never stays in flight when the page that
    sent it is gone (the streaming worker reports its end from core/web/api/runtime.py)."""
    if not isinstance(record, dict):
        return
    if status and cancel_event is not None and cancel_event.is_set():
        status = "cancelled"
    try:
        from core.runtime_continuity import finish_consumed_queue_item

        finish_consumed_queue_item(record, party=party, status=status)
    except Exception:
        logging.getLogger("vool.api").exception("could not finish queued message %s", record.get("queue_item_id"))


def _finish_consumed_queue_item_after(record: dict[str, Any], stream: Iterable[bytes]) -> Iterator[bytes]:
    """Yield ``stream`` through, then report the request's end for its consumed queue item.
    Wrapped OUTSIDE the transcript flush, so its ``finally`` runs after that flush (on
    exhaustion, on a client disconnect, and on collection of an unfinished generator)."""
    try:
        yield from stream
    finally:
        _finish_consumed_queue_item(record, party="request")


def _release_admission_after(admission: Any, stream: Iterable[bytes]) -> Iterator[bytes]:
    """Yield `stream` through, then hand the council-fence admission back.

    The `finally` runs on normal exhaustion, on a client disconnect (GeneratorExit) and
    on collection of a generator nobody finished, so a turn that dies mid-stream cannot
    hold the fence open. `Admission.release` is idempotent for exactly that reason.
    """
    try:
        yield from stream
    finally:
        admission.release()


def _prepend_workspace_notice_after(notice: str, model: str, stream: Iterable[bytes]) -> Iterator[bytes]:
    """Yield the folder-naming notice ahead of ``stream``, then the stream unchanged.

    The notice is one plain-words line ("I'm working in your garden planner folder." or why
    no folder was bound). It rides the same NDJSON chat-frame shape the streamed answer uses
    (a non-terminal assistant chunk), plus one typed activity record, so a client that
    concatenates content sees it once at the head of the reply and the live activity lane can
    show it without parsing the answer. The stream itself -- including its sealed commit
    frames -- passes through byte for byte.
    """
    import datetime as _dt

    from core.web.api.runtime import ollama_stream_chunk, task_event_line

    now = _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    text = " ".join(str(notice or "").split())
    if text:
        text = text + " "
        yield ollama_stream_chunk(model=str(model or ""), content=text, created_at=now, done=False)
        yield task_event_line(
            {
                "event_type": "workspace_binding_notice",
                "message": text.strip(),
            },
            created_at=now,
        )
    yield from stream


def _iterate_under_ingress_context(context: Any, iterator: Iterable[bytes]) -> Iterator[bytes]:
    """F-01: pull `iterator` one item at a time under the captured ingress
    context so generator-frame finalization sees the A0/A2 binding."""
    nxt = iter(iterator)
    while True:
        try:
            yield context.run(next, nxt)
        except StopIteration:
            return


_FINAL_FRAME_KEYS = (b"vool_response_commit", b'"done":true')


def _inject_task_finalizing_event(stream_iter: Iterable[bytes], emit_task_events: bool) -> Iterator[bytes]:
    """Producer S1 (companion/voolling-status lane): the ONE ``task.finalizing`` typed event.

    Emitted at most once per streaming turn, immediately before the response-commit final NDJSON
    frame — the only window in which the server is genuinely handing the committed answer and its
    receipt to the transport. Downstream FINISH-style status copy is unreachable without this
    event, so "assembling the answer" can never be a timer guess. Guarded by the same
    ``emit_task_events`` flag as every other ``vool_event`` line — already off on the OpenAI
    /v1/ path, where this wrapper is a passthrough — so OpenAI-compat consumers never see it.
    Failure paths never yield a commit frame, so a failed turn never claims finalization.
    """
    if not emit_task_events:
        yield from stream_iter
        return
    from core.web.api.runtime import task_event_line

    pending: bytes | None = None
    try:
        for chunk in stream_iter:
            if pending is not None:
                yield pending
            pending = chunk
            if not any(needle in pending for needle in _FINAL_FRAME_KEYS):
                continue
            # The substring alone is not proof: an answer that quotes the key name must not fire
            # the event a frame early. Parse and require the real terminal-commit shape.
            try:
                frame = json.loads(pending.decode("utf-8"))
            except Exception:
                continue
            if (
                isinstance(frame, dict)
                and frame.get("done") is True
                and isinstance(frame.get("vool_response_commit"), dict)
            ):
                yield task_event_line(
                    {
                        "type": "task.finalizing",
                        "raw_type": "task_finalizing",
                        "stage": None,
                        "summary": "Assembling the answer",
                        "tool": None,
                        "status": "running",
                    }
                )
    finally:
        if pending is not None:
            yield pending


def _hashlast_serve_gate(commit: dict[str, Any]) -> str:
    """R-8/A-13.4: per-serve HASH-LAST gate for /api/generate (mirrors
    core.web.api.runtime._hashlast_gate)."""
    import hashlib as _hl

    if not isinstance(commit, dict):
        return "commit missing"
    body = str(commit.get("canonical_content") or "")
    expected = str(commit.get("content_hash") or "")
    if not expected or "sha256:" not in expected:
        return ""
    actual = "sha256:" + _hl.sha256(body.encode("utf-8")).hexdigest()
    if actual != expected:
        return f"canonical_content hashes {actual} != committed {expected}"
    return ""


def _submit_http_status(result) -> int:
    """The STANDARD HTTP status for one bug-report submission outcome, from the typed
    failure facts -- never a blanket "409" for every failure.

    200 the submit call completed (issue created, or duplicate returned); 401 no
    credential for the destination; 403 the destination refused access (a private
    repository the token cannot see); 404 the destination or draft is absent; 409 the
    consent conflicts with the current bytes; 429 the destination throttled us;
    502/504 the upstream failed or timed out; 400 the payload itself was refused
    (outbound scan) or the request was invalid.
    """
    if result.status in ("submitted", "duplicate"):
        return 200
    code = str(result.failure_code or "")
    if code == "credential_unavailable":
        return 401
    if code == "upstream_status" and result.upstream_status is not None:
        upstream = int(result.upstream_status)
        if upstream in (401,):
            return 401
        if upstream in (403,):
            return 403
        if upstream in (404,):
            return 404
        if upstream == 429:
            return 429
        return 502
    if code == "upstream_timeout":
        return 504
    if code in ("upstream_unreachable", "upstream_response_unparseable"):
        return 502
    if code in ("approval_required", "consent_mismatch"):
        return 409
    if code == "draft_not_found":
        return 404
    if code == "outbound_scan_refused":
        return 400
    return 400


def _submit_condition(result) -> str:
    """The stable diagnostic condition for a failed submission outcome."""
    code = str(result.failure_code or "")
    mapping = {
        "credential_unavailable": f"{diagnostics.NAMESPACE}.request.unauthenticated",
        "approval_required": f"{diagnostics.NAMESPACE}.request.conflict",
        "consent_mismatch": f"{diagnostics.NAMESPACE}.request.conflict",
        "draft_not_found": f"{diagnostics.NAMESPACE}.request.not_found",
        "outbound_scan_refused": f"{diagnostics.NAMESPACE}.request.invalid",
        "upstream_timeout": f"{diagnostics.NAMESPACE}.upstream.timeout",
        "upstream_unreachable": f"{diagnostics.NAMESPACE}.upstream.unreachable",
        "upstream_response_unparseable": f"{diagnostics.NAMESPACE}.upstream.failed",
    }
    if code in mapping:
        return mapping[code]
    if code == "upstream_status" and result.upstream_status is not None:
        upstream = int(result.upstream_status)
        if upstream == 402:
            return f"{diagnostics.NAMESPACE}.upstream.payment_challenge"
        if upstream == 429:
            return f"{diagnostics.NAMESPACE}.upstream.throttled"
        if 400 <= upstream <= 499:
            return f"{diagnostics.NAMESPACE}.upstream.refused"
        return f"{diagnostics.NAMESPACE}.upstream.failed"
    return f"{diagnostics.NAMESPACE}.request.invalid"


def _dispatch_post_inner(
    *,
    path: str,
    body: dict[str, Any],
    headers: dict[str, Any],
    runtime: RuntimeServices,
    model_name: str,
    normalized_path: str,
    workspace_root_provider,
    normalize_chat_history_provider: Callable[[list[dict[str, Any]]], list[dict[str, str]]] = normalize_chat_history,
    extract_user_message_provider: Callable[[list[dict[str, Any]]], str] = extract_user_message,
    stable_openclaw_session_id_provider: Callable[..., str] = stable_openclaw_session_id,
    run_agent_provider: Callable[..., dict[str, Any]] = run_agent,
    stream_agent_with_events_provider: Callable[..., Iterable[bytes]] = stream_agent_with_events,
    resolve_null_domain_provider: Callable[[str], Any] | None = None,
    try_dial_provider: Callable[..., Any] | None = None,
    client_host: str = "",
    request_id: str = "",
) -> ApiResponse:
    if normalized_path == "/media-editor" or normalized_path.startswith("/media-editor/"):
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.media_editor_api import handle_media_editor_post

        return handle_media_editor_post(normalized_path, body)

    if normalized_path.startswith("/school/api/"):
        from core.school.api import handle_school_api_post

        return handle_school_api_post(normalized_path, body, headers, client_host=client_host)
    if normalized_path.startswith("/api/money/"):
        # revocation and reconciliation only: minting or widening money authority is never served
        from core.web.api.money_authority_api import handle_money_post

        return apply_runtime_headers(handle_money_post(normalized_path, body, headers, client_host=client_host), runtime)
    if normalized_path.startswith("/api/wallet/"):
        from core.product_edition import edition_allows

        wallet_ok, wallet_reason = edition_allows("wallet")
        if not wallet_ok:
            return apply_runtime_headers(
                json_response(404, {"error": "not_found", "reason": wallet_reason}), runtime
            )
        from core.web.api.wallet_api import handle_wallet_post

        return apply_runtime_headers(handle_wallet_post(normalized_path, body, client_host=client_host, headers=headers), runtime)
    if normalized_path.startswith("/api/mobile/"):
        from core.web.api.mobile_companion_api import handle_mobile_companion_post

        if not is_loopback_host(client_host):
            return json_response(403, {"ok": False, "code": "companion_listener_required",
                                       "error": "Use the paired phone connection."})
        return handle_mobile_companion_post(
            normalized_path,
            body,
            headers,
            runtime=runtime,
            model_name=model_name,
            client_host=client_host,
            workspace_root_provider=workspace_root_provider,
        )

    if normalized_path == "/api/model-tool-certification/run":
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"error": "model tool certification is local-session only"}),
                runtime,
            )
        unknown = set(body) - {"provider_name", "model_name", "timeout_seconds"}
        if unknown:
            return apply_runtime_headers(
                json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime
            )
        provider_name = str(body.get("provider_name") or "").strip()
        requested_model = str(body.get("model_name") or "").strip()
        if not provider_name or not requested_model:
            return apply_runtime_headers(
                json_response(400, {"error": "provider_name and model_name are required"}), runtime
            )
        try:
            timeout_seconds = float(body.get("timeout_seconds") or 90.0)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "timeout_seconds is invalid"}), runtime)
        from core.local_model_tool_certification import (
            CertificationBoundaryError,
            run_local_model_tool_certification,
        )
        from core.model_registry import ModelRegistry

        # The manifest read is this door's first store touch and used to sit BEFORE the
        # try below: an exception opening or reading the store escaped the route handler
        # entirely, and uvicorn answered its BARE-text 500 (body 'Internal Server Error')
        # with the traceback trapped in the ephemeral home's log -- the exact shape of the
        # two 2026-09-26 CI certification failures (runs 36249845158 and 36259697477).
        # Reading the manifest inside the same redacted-500 contract names the failure in
        # the response body and the daemon log; the verdict stays an error.
        try:
            manifest = ModelRegistry().get_manifest(provider_name, requested_model)
            if manifest is None:
                return apply_runtime_headers(json_response(404, {"error": "model provider not found"}), runtime)
            result = run_local_model_tool_certification(
                manifest,
                timeout_seconds=max(1.0, min(timeout_seconds, 300.0)),
            )
        except CertificationBoundaryError as exc:
            return apply_runtime_headers(json_response(400, {"error": str(exc)}), runtime)
        except Exception as exc:
            from core.local_model_tool_certification import CERTIFICATION_ROUTING_EFFECT

            # The response carries only the redacted one-liner; the daemon log is where the
            # full chain lives. The probe's own failures are recorded as measured `degraded`
            # runs -- an exception reaching HERE escaped the probe's handling entirely, and
            # without this line the 500's traceback exists nowhere, not even server-side
            # (measured: the 2026-09-26 tests(5) 500 answered with no daemon-log trace).
            logging.getLogger("vool.api").exception(
                "model tool certification run failed (provider=%s model=%s)", provider_name, requested_model
            )
            return apply_runtime_headers(
                json_response(
                    500,
                    {
                        "error": safe_error_text(exc),
                        "routing_effect": CERTIFICATION_ROUTING_EFFECT,
                    },
                ),
                runtime,
            )
        from core.local_model_readiness import plain_readiness, plain_reason

        result = {**result, "readiness": plain_readiness(result), "reason": plain_reason(result)}
        return apply_runtime_headers(json_response(200, result), runtime)

    if normalized_path == "/api/models/local/pull":
        # One-click download of a model VOOL recommends, started by the person's own button.
        # Same guard suite as registration; limited to the recommended tags and to an Ollama on
        # this machine. The model still has to pass its check before it may answer.
        from core.web.api.runtime import host_header_allowed

        def _pull_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _pull_header("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _pull_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"error": "local models can only be downloaded from your own local session"}),
                runtime,
            )
        unknown = set(body.keys()) - {"model_name"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        from urllib.parse import urlparse

        from core.local_model_policy import resolve_local_model_policy
        from core.local_model_readiness import is_recommended_tag, start_recommended_pull
        from core.web.api.runtime import ollama_base_url

        model_name = str(body.get("model_name") or "").strip()
        if not is_recommended_tag(model_name):
            return apply_runtime_headers(
                json_response(400, {"error": "only a recommended model can be downloaded here"}), runtime
            )
        if resolve_local_model_policy().local_models_disabled:
            return apply_runtime_headers(
                json_response(409, {"error": "local models are disabled by policy on this runtime"}), runtime
            )
        if not is_loopback_host(str(urlparse(ollama_base_url()).hostname or "")):
            return apply_runtime_headers(
                json_response(409, {"error": "downloads go only to an Ollama on this computer"}), runtime
            )
        return apply_runtime_headers(json_response(202, start_recommended_pull(model_name)), runtime)

    if normalized_path in {"/api/models/local/servers/find", "/api/models/local/servers/add"}:
        # Other model apps on this computer (LM Studio, llama.cpp's server, vLLM, Jan, KoboldCpp,
        # text-generation-webui, or any OpenAI-compatible server). `find` probes the usual ports on
        # 127.0.0.1, or one typed address, only because the person pressed the button; `add`
        # re-reads that server's own list and registers one model through
        # `register_local_server_model`. The model still has to pass the tool check
        # (`/api/model-tool-certification/run`) before it may write an answer. Same guard suite as
        # the Ollama door: JSON only, same origin, this computer's own session.
        from core.web.api.runtime import host_header_allowed

        def _srv_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _srv_header("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _srv_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"error": "local servers can only be added from your own local session"}),
                runtime,
            )
        from core.local_model_policy import resolve_local_model_policy

        if resolve_local_model_policy().local_models_disabled:
            return apply_runtime_headers(
                json_response(409, {"error": "local models are disabled by policy on this runtime"}), runtime
            )
        from core import local_model_servers as _servers

        own_port: int | None = None
        with contextlib.suppress(ValueError, IndexError):
            _host_value = _srv_header("host").strip()
            if _host_value and not _host_value.endswith("]") and ":" in _host_value:
                own_port = int(_host_value.rsplit(":", 1)[1])
        if normalized_path == "/api/models/local/servers/find":
            unknown = set(body.keys()) - {"address", "api_key"}
            if unknown:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
            address = str(body.get("address") or "").strip()
            typed_key = body.get("api_key")
            if typed_key is not None and not isinstance(typed_key, str):
                return apply_runtime_headers(json_response(400, {"error": "api_key must be text"}), runtime)
            typed_key = str(typed_key or "").strip()
            if typed_key and (not address or len(typed_key) > 4096 or any(ord(ch) < 33 or ord(ch) == 127 for ch in typed_key)):
                # A key belongs to one typed address, and travels as one header value.
                return apply_runtime_headers(json_response(400, {"error": "api_key needs one address and must be one line"}), runtime)
            if not address:
                found = _servers.find_local_servers(own_port=own_port)
                return apply_runtime_headers(
                    json_response(200, {"ok": True, "servers": [probe.to_dict() for probe in found]}), runtime
                )
            try:
                probe = _servers.check_address(address, own_port=own_port, api_key=typed_key)
            except _servers.AddressRefused as refused:
                return apply_runtime_headers(json_response(200, {"ok": True, "refused": refused.code, "servers": []}), runtime)
            return apply_runtime_headers(json_response(200, {"ok": True, "servers": [probe.to_dict()]}), runtime)
        unknown = set(body.keys()) - {"base_url", "model_name", "api_key"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        typed_key = body.get("api_key")
        if typed_key is not None and not isinstance(typed_key, str):
            return apply_runtime_headers(json_response(400, {"error": "api_key must be text"}), runtime)
        typed_key = str(typed_key or "").strip()
        if len(typed_key) > 4096 or any(ord(ch) < 33 or ord(ch) == 127 for ch in typed_key):
            return apply_runtime_headers(json_response(400, {"error": "api_key must be one line"}), runtime)
        model_name = str(body.get("model_name") or "").strip()
        try:
            base_url = _servers.normalize_address(str(body.get("base_url") or ""))
        except _servers.AddressRefused as refused:
            return apply_runtime_headers(json_response(400, {"error": "address refused", "refused": refused.code}), runtime)
        if not model_name:
            return apply_runtime_headers(json_response(400, {"error": "model_name is required"}), runtime)
        # The server's own list right now, not the page's memory of it: a model must be served to be added.
        # A model app that asks for a key is read with the key the person typed, else the one saved for it.
        api_key = typed_key or _servers.saved_key_for(base_url)
        probe = _servers.probe_server(base_url, api_key=api_key)
        if probe.status in {"needs_key", "key_refused"}:
            return apply_runtime_headers(
                json_response(
                    401,
                    {
                        "error": "the model app refused that key" if probe.status == "key_refused" else "the model app asks for a key",
                        "status": probe.status,
                        "model_name": model_name,
                    },
                ),
                runtime,
            )
        if probe.status != "found" or model_name not in probe.models:
            return apply_runtime_headers(
                json_response(404, {"error": "model is not served there", "status": probe.status, "model_name": model_name}),
                runtime,
            )
        from core.model_registry import ModelRegistry
        from core.runtime_provider_defaults import register_local_server_model

        credential_key = ""
        if api_key:
            # Only a key the server just accepted is sealed; the lane names its slot.
            try:
                credential_key = _servers.save_key_for(base_url, api_key)
            except Exception as exc:
                logging.getLogger("vool.api").warning("local model app key not saved: %s", type(exc).__name__)
                return apply_runtime_headers(
                    json_response(500, {"error": "the key could not be saved on this computer", "model_name": model_name}),
                    runtime,
                )
        manifest = register_local_server_model(
            ModelRegistry(),
            base_url=base_url,
            model_name=model_name,
            kind=probe.kind,
            context_window=probe.context_windows.get(model_name, 0),
            credential_key=credential_key,
        )
        if manifest is None:
            return apply_runtime_headers(
                json_response(500, {"error": "registration did not persist", "model_name": model_name}), runtime
            )
        with contextlib.suppress(Exception):
            from core.local_model_presence import reset_cache

            reset_cache()
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "ok": True,
                    "provider_name": manifest.provider_name,
                    "provider_id": manifest.provider_id,
                    "model_name": manifest.model_name,
                    "certification_url": "/api/model-tool-certification/run",
                },
            ),
            runtime,
        )

    if normalized_path == "/api/models/local/use-anyway":
        # The owner's override for a model whose check did not pass: VOOL answers with it anyway,
        # tools included, with a warning on its row. The check verdict is not rewritten, and money,
        # approval, caps and receipt rules apply to it as to any model. Off again with
        # enabled=false. Local session only.
        from core.web.api.runtime import host_header_allowed

        def _anyway_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _anyway_header("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _anyway_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"error": "this can only be changed from your own local session"}), runtime
            )
        unknown = set(body.keys()) - {"provider_name", "model_name", "enabled"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        provider_name = str(body.get("provider_name") or "").strip()
        model_name = str(body.get("model_name") or "").strip()
        enabled = body.get("enabled")
        if not provider_name or not model_name or not isinstance(enabled, bool):
            return apply_runtime_headers(
                json_response(400, {"error": "provider_name, model_name and enabled (true or false) are required"}),
                runtime,
            )
        from core.final_answer_authorship import invalidate_author_certification
        from core.local_model_tool_certification import certification_applies
        from core.model_registry import ModelRegistry
        from storage.model_tool_certification_store import set_owner_use_anyway

        manifest = ModelRegistry().get_manifest(provider_name, model_name)
        if manifest is None:
            return apply_runtime_headers(json_response(404, {"error": "model provider not found"}), runtime)
        if not certification_applies(manifest):
            return apply_runtime_headers(
                json_response(409, {"error": "this model is not checked on this computer, so there is nothing to override"}),
                runtime,
            )
        set_owner_use_anyway(provider_name=provider_name, model_name=model_name, enabled=enabled)
        invalidate_author_certification(manifest)
        return apply_runtime_headers(
            json_response(200, {"ok": True, "provider_name": provider_name, "model_name": model_name, "use_anyway": enabled}),
            runtime,
        )

    if normalized_path == "/api/models/local/register":
        # The write side of the local-model door: register ONE installed Ollama model as a lane
        # on this runtime, through the same manifest factory boot uses (`_ensure_local_ollama_provider`
        # owns license metadata, context sizing and the think flag). Registration alone certifies
        # nothing: the certification endpoint above decides authorship, and a model that never
        # passes it still cannot write a final answer. Local-session only, like every state door.
        from core.web.api.runtime import host_header_allowed

        def _localreg_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _localreg_header("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _localreg_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"error": "local models can only be registered from your own local session"}),
                runtime,
            )
        unknown = set(body.keys()) - {"model_name"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        model_name = str(body.get("model_name") or "").strip()
        if not model_name:
            return apply_runtime_headers(json_response(400, {"error": "model_name is required"}), runtime)
        from core.local_model_policy import resolve_local_model_policy
        from core.web.api.runtime import (
            installed_ollama_model_names,
            is_text_generation_ollama_model,
            ollama_base_url,
        )

        policy = resolve_local_model_policy()
        if policy.local_models_disabled:
            return apply_runtime_headers(
                json_response(409, {"error": "local models are disabled by policy on this runtime"}),
                runtime,
            )
        installed = set(
            installed_ollama_model_names(base_url=ollama_base_url(), timeout_seconds=5.0)
        )
        # Exact-tag membership, never a substring: `qwen3:4b` must not match `qwen3:4b-instruct`.
        if model_name not in installed:
            return apply_runtime_headers(
                json_response(404, {"error": "model is not installed in Ollama", "model_name": model_name}),
                runtime,
            )
        if not is_text_generation_ollama_model(model_name):
            return apply_runtime_headers(
                json_response(422, {"error": "model cannot generate text", "model_name": model_name}),
                runtime,
            )
        from core.model_registry import ModelRegistry
        from core.runtime_provider_defaults import register_installed_local_model

        registry = ModelRegistry()
        manifest = register_installed_local_model(registry, model_tag=model_name)
        if manifest is None:
            return apply_runtime_headers(
                json_response(500, {"error": "registration did not persist", "model_name": model_name}),
                runtime,
            )
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "ok": True,
                    "provider_id": manifest.provider_id,
                    "model_name": model_name,
                    "bundle_role": str(
                        (manifest.metadata or {}).get("bundle_role") or "general"
                    ),
                    "certification_url": "/api/model-tool-certification/run",
                },
            ),
            runtime,
        )

    if normalized_path == "/api/task/recovery":
        # GENERATED_ADAPTER: tasks.recovery owns the action; the verbatim legacy
        # implementation lives in core.web.api.registry_authorities.
        from core.command_registry.legacy import forward as _cr_forward

        _tr_status, _tr_payload = _cr_forward(
            "tasks.recovery",
            {
                "session_id": str(body.get("session_id") or ""),
                "checkpoint_id": str(body.get("checkpoint_id") or ""),
                "action": str(body.get("action") or ""),
            },
            client_host=client_host,
        )
        return apply_runtime_headers(json_response(_tr_status, _tr_payload), runtime)

    if normalized_path == "/api/mode":
        # Trusted application-state endpoint. It is loopback-only; prompt text, retrieved content,
        # tool arguments, and model output have no route to it. Every change is also a runtime
        # receipt event so an active task and the permanent Activity ledger can show what happened.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "mode changes are local-session only"}), runtime)
        op = str(body.get("op") or "set").strip().lower()
        mode_session = str(body.get("session_id") or "").strip()
        project_id = str(body.get("project_id") or "").strip()
        client_turn_id = str(body.get("turn_id") or "").strip()[:80]
        if not mode_session:
            return apply_runtime_headers(json_response(400, {"error": "session_id is required"}), runtime)
        event_context = {
            "runtime_session_id": mode_session,
            "session_id": mode_session,
            "cancel_turn_id": client_turn_id,
        }
        if op == "bypass_options":
            return apply_runtime_headers(json_response(200, _bypass_setup_options(mode_session)), runtime)
        if op == "request_bypass_confirmation":
            # Step 1 of the two-step activation: mint a single-use, 60-second
            # confirmation bound to THIS exact activation. Minting grants nothing;
            # only the matching activate consumes it. The old caller-asserted
            # `explicit_confirmation` boolean let any local process (or a model
            # driving the shell lane) confirm on the user's behalf.
            from core.mode_permission_policy import request_bypass_confirmation as _mint_confirmation

            body_until_off_mint = body.get("until_off") is True
            _mint_root = ""
            if body_until_off_mint:
                options = _bypass_setup_options(mode_session)
                if not options["until_off_available"]:
                    return apply_runtime_headers(json_response(409, {
                        "error": options["message"], "reason": "bypass_workspace_required",
                        "workspace_reason": options["workspace_reason"],
                    }), runtime)
                from core.context_namespace import authoritative_chat_workspace as _acw

                _mint_root, _mint_root_reason = _acw(mode_session)
                if _mint_root_reason == "deleted_chat":
                    return apply_runtime_headers(
                        json_response(409, {"error": "this chat was deleted, so no bypass can be granted in it"}), runtime
                    )
            try:
                _cid = _mint_confirmation(
                    session_id=mode_session,
                    project_id=project_id,
                    task_id=client_turn_id,
                    scope=str(body.get("scope") or "task"),
                    duration_seconds=int(body.get("duration_seconds") or 900),
                    until_off=body_until_off_mint,
                    workspace_root=_mint_root,
                )
            except ValueError as exc:
                return apply_runtime_headers(json_response(400, {"error": str(exc)}), runtime)
            return apply_runtime_headers(
                json_response(200, {"ok": True, "confirmation_id": _cid, "expires_in_seconds": 60}),
                runtime,
            )
        if op == "activate_bypass":
            # WORKSPACE AUTHORITY IS SERVER-OWNED. A client body may carry a workspace string,
            # but it is a CONSISTENCY ASSERTION at most: the root a bypass grant binds to is
            # resolved from the chat's server-side namespace/project state, so a client, plugin
            # or model cannot widen the grant by naming another workspace, the home directory,
            # the filesystem root, or another chat's folder.
            from core.context_namespace import authoritative_chat_workspace

            authoritative_root, root_reason = authoritative_chat_workspace(mode_session)
            if root_reason == "deleted_chat":
                return apply_runtime_headers(
                    json_response(409, {"error": "this chat was deleted, so no bypass can be granted in it"}), runtime
                )
            if root_reason == "missing_chat":
                return apply_runtime_headers(
                    json_response(
                        409,
                        {
                            "error": (
                                "this chat has no server-side session yet; send one message in it "
                                "before granting bypass permissions"
                            )
                        },
                    ),
                    runtime,
                )
            body_until_off = body.get("until_off") is True
            if body_until_off:
                if root_reason != "project":
                    actionable = {
                        "unbound": "bind this chat to a project folder first (Projects → New project or an existing project), then approve until-off bypass",
                        "project_missing": "the project folder this chat was bound to no longer exists; re-bind a workspace first",
                        "unreadable": "the chat workspace could not be read from server state; retry, then re-bind the project if it persists",
                    }.get(root_reason, f"the chat workspace is unavailable ({root_reason})")
                    return apply_runtime_headers(
                        json_response(
                            409,
                            {
                                "error": (
                                    "an until-off bypass needs the chat's trusted workspace, and this "
                                    f"chat has none: {actionable}"
                                )
                            },
                        ),
                        runtime,
                    )
                claimed_root = str(body.get("workspace_root") or "").strip()
                if claimed_root:
                    try:
                        matches = _Path(claimed_root).expanduser().resolve() == _Path(authoritative_root).resolve()
                    except (OSError, RuntimeError):
                        matches = False
                    if not matches:
                        return apply_runtime_headers(
                            json_response(
                                409,
                                {
                                    "error": (
                                        "the workspace in the request does not match this chat's "
                                        "actual workspace; reload the page and approve again"
                                    ),
                                    # Typed, so the page shows its own keyed sentence for it
                                    # (bypass.readiness.workspace_changed), never these words.
                                    "reason": "bypass_workspace_required",
                                    "workspace_reason": "workspace_changed",
                                },
                            ),
                            runtime,
                        )
            try:
                from core.command_registry.legacy import forward as _cr_forward

                _ab_status, _ab_payload = _cr_forward(
                    "approvals.bypass.activate",
                    {
                        "session_id": mode_session,
                        "project_id": project_id,
                        "task_id": client_turn_id,
                        "scope": str(body.get("scope") or "task"),
                        "duration_seconds": int(body.get("duration_seconds") or 900),
                        "confirmation_id": str(body.get("confirmation_id") or "").strip(),
                        "until_off": body_until_off,
                        # Server-resolved root only: timed scopes are not workspace-bound, and
                        # the client-supplied string never becomes grant authority.
                        "workspace_root": authoritative_root if body_until_off else "",
                    },
                    client_host=client_host,
                )
                if _ab_status != 200:
                    detail = _ab_payload.get("detail") if isinstance(_ab_payload, dict) else None
                    raise ValueError(str((detail or {}).get("reason") or _ab_payload))
                grant = _ab_payload.get("grant") if isinstance(_ab_payload, dict) else None
            except (PermissionError, ValueError, TypeError) as exc:
                return apply_runtime_headers(json_response(400, {"error": str(exc)}), runtime)
            until_off = bool(grant.get("until_off"))
            emit_runtime_event(
                event_context,
                event_type="bypass_activated",
                message=(
                    f"Bypass permissions activated for {grant['scope']} until you turn it off (this chat only)."
                    if until_off
                    else f"Bypass permissions activated for {grant['scope']} until it expires."
                ),
                details={
                    "active_mode": OperatingMode.BYPASS_PERMISSIONS.value,
                    "bypass_scope": grant["scope"],
                    "expires_at": grant["expires_at"],
                    "until_off": until_off,
                    "project_id": project_id,
                },
            )
            return apply_runtime_headers(json_response(200, {"ok": True, "grant": grant}), runtime)
        if op == "revoke_bypass":
            from core.mode_permission_policy import BypassStoreError

            try:
                revoked = revoke_bypass_grant(str(body.get("token") or ""))
            except BypassStoreError as exc:
                # Revoked for this process, but the durable mirror still holds the grant: after a
                # restart it CAN come back. Never reported as a clean success.
                return apply_runtime_headers(
                    json_response(
                        500,
                        {
                            "ok": False,
                            "error": (
                                "revoked now, but the revocation could not be recorded, so this "
                                f"grant may return after an app restart: {exc}"
                            ),
                        },
                    ),
                    runtime,
                )
            emit_runtime_event(
                event_context,
                event_type="bypass_revoked",
                message="Bypass permissions revoked; Manual mode is active.",
                details={"active_mode": OperatingMode.MANUAL.value, "project_id": project_id},
            )
            return apply_runtime_headers(json_response(200, {"ok": revoked, "mode": OperatingMode.MANUAL.value}), runtime)
        if op in {"grant_chat_workspace", "revoke_chat_workspace"}:
            # The Manual-mode standing approval: "Allow workspace reads and edits in this chat."
            # Server-minted through the internal-authority law (bounded duration, session- and
            # workspace-bound, ordinary reads/writes only); never stored in the browser.
            from core.mode_permission_policy import (
                grant_chat_workspace_authority,
                revoke_chat_workspace_authority,
                session_has_pending_workspace_approval,
            )

            if op == "grant_chat_workspace":
                # The same two laws as bypass above, plus the OPERATOR-ANSWER guard: the standing
                # scope may only be minted while THIS chat shows a pending permission ask in the
                # workspace class -- the button lives on that ask. A bare POST naming a session
                # and any root (plugin, model tool, scripted client) has no ask to answer.
                if not session_has_pending_workspace_approval(mode_session):
                    return apply_runtime_headers(
                        json_response(
                            409,
                            {
                                "error": (
                                    "a chat workspace approval can only be given while this chat is "
                                    "asking about a workspace read or edit"
                                )
                            },
                        ),
                        runtime,
                    )
                from core.context_namespace import authoritative_chat_workspace

                workspace_root, root_reason = authoritative_chat_workspace(mode_session)
                if root_reason != "project":
                    actionable = {
                        "deleted_chat": "this chat was deleted",
                        "missing_chat": "send one message in this chat first",
                        "unbound": "bind this chat to a project folder first (Projects → New project or an existing project)",
                        "project_missing": "the bound project folder no longer exists; re-bind a workspace",
                        "unreadable": "the chat workspace could not be read from server state; retry",
                    }.get(root_reason, f"workspace unavailable ({root_reason})")
                    # `reason` is the stable code the chat UI keys its unbound-chat flow on
                    # (offer the existing folder selection, keep the pending ask). The human
                    # sentence stays the message; the client never parses it.
                    return apply_runtime_headers(
                        json_response(
                            409,
                            {
                                "error": f"the chat workspace is unavailable: {actionable}",
                                "reason": str(root_reason),
                            },
                        ),
                        runtime,
                    )
                claimed_root = str(body.get("workspace_root") or "").strip()
                if claimed_root:
                    try:
                        matches = _Path(claimed_root).expanduser().resolve() == _Path(workspace_root).resolve()
                    except (OSError, RuntimeError):
                        matches = False
                    if not matches:
                        return apply_runtime_headers(
                            json_response(
                                409,
                                {
                                    "error": (
                                        "the workspace in the request does not match this chat's "
                                        "actual workspace; reload the page and approve again"
                                    ),
                                    # Typed, so the page shows its own keyed sentence for it
                                    # (bypass.readiness.workspace_changed), never these words.
                                    "reason": "bypass_workspace_required",
                                    "workspace_reason": "workspace_changed",
                                },
                            ),
                            runtime,
                        )
                try:
                    scope_info = grant_chat_workspace_authority(
                        session_id=mode_session,
                        workspace_root=workspace_root,
                        duration_seconds=int(body.get("duration_seconds") or 28800),
                    )
                except (PermissionError, ValueError) as exc:
                    return apply_runtime_headers(json_response(400, {"error": str(exc)}), runtime)
                emit_runtime_event(
                    event_context,
                    event_type="chat_workspace_grant",
                    message="Workspace reads and edits approved for this chat.",
                    details={
                        "workspace_root": scope_info["workspace_root"],
                        "actions": scope_info["actions"],
                        "duration_seconds": scope_info["duration_seconds"],
                        "project_id": project_id,
                    },
                )
                return apply_runtime_headers(json_response(200, {"ok": True, "scope": scope_info}), runtime)
            removed = revoke_chat_workspace_authority(mode_session)
            emit_runtime_event(
                event_context,
                event_type="chat_workspace_grant_revoked",
                message="Chat workspace approval removed; ordinary prompts apply again.",
                details={"active_mode": OperatingMode.MANUAL.value, "project_id": project_id},
            )
            return apply_runtime_headers(json_response(200, {"ok": removed}), runtime)
        if op == "resolve_approval":
            from core.command_registry.legacy import forward as _cr_forward

            _ra_status, approval = _cr_forward(
                "approvals.resolve",
                {
                    "approval_id": str(body.get("approval_id") or ""),
                    "decision": str(body.get("decision") or ""),
                    # The operator's chosen scope is the grant's width; dropping it here minted a
                    # once grant for every "Allow all planned changes for this request" click.
                    # `resolve_approval` stays the authority on whether a scope may mint at all.
                    "scope": str(body.get("scope") or "once"),
                },
                client_host=client_host,
            )
            if not isinstance(approval, dict) or _ra_status != 200:
                return apply_runtime_headers(json_response(409, {"error": "approval is missing, stale, or already resolved"}), runtime)
            if approval is None:
                return apply_runtime_headers(json_response(409, {"error": "approval is missing, stale, or already resolved"}), runtime)
            allowed = str(approval.get("status") or "") == "approved"
            if not allowed:
                with contextlib.suppress(Exception):
                    _close_denied_waiting_attempt(approval, fallback_session=mode_session)
            emit_runtime_event(
                event_context,
                event_type="permission_approved" if allowed else "permission_denied",
                message=("Approved" if allowed else "Denied") + f" {approval.get('intent') or 'action'}.",
                details={
                    "approval_id": str(approval.get("approval_id") or ""),
                    "task_id": str(approval.get("task_id") or ""),
                    "tool_name": str(approval.get("intent") or ""),
                    "approval_scope": str(approval.get("scope") or "once"),
                    "project_id": project_id,
                },
            )
            return apply_runtime_headers(json_response(200, {"ok": True, "approval": approval}), runtime)
        requested_mode = normalize_mode(body.get("mode"))
        if requested_mode is None:
            return apply_runtime_headers(json_response(400, {"error": "unsupported operating mode"}), runtime)
        # Same law as the grant ops: the workspace a bypass token is validated against is the
        # chat's SERVER-OWNED root, never the body's string. The chat-delete revocation path and
        # the mode store itself are unchanged.
        from core.context_namespace import authoritative_chat_workspace

        _set_root, _set_root_reason = authoritative_chat_workspace(mode_session)
        try:
            state = set_active_mode(
                mode_session,
                requested_mode,
                project_id=project_id,
                client_turn_id=client_turn_id,
                bypass_token=str(body.get("bypass_token") or ""),
                workspace_root=(_set_root if _set_root_reason == "project" else ""),
            )
        except (PermissionError, ValueError) as exc:
            return apply_runtime_headers(json_response(409, {"error": str(exc)}), runtime)
        not_durable = str(state.get("bypass_revocation_not_durable") or "").strip()
        if not_durable:
            emit_runtime_event(
                event_context,
                event_type="bypass_revocation_not_durable",
                message=(
                    "Bypass was revoked for this session, but the revocation could not be recorded — "
                    "it may return after an app restart until storage is fixed and it is revoked again."
                ),
                details={"project_id": project_id, "reason": not_durable},
            )
        emit_runtime_event(
            event_context,
            event_type="mode_changed",
            message=f"Mode changed to {state['label']}.",
            details={
                "active_mode": state["mode"],
                "mode_revision": state["revision"],
                "project_id": state["project_id"],
            },
        )
        return apply_runtime_headers(json_response(200, {"ok": True, "state": state}), runtime)

    if normalized_path.startswith("/api/auth/") and normalized_path.endswith("/callback"):
        # OAuth authorization callback delivered by the macOS vool:// scheme handler (the window
        # catches vool://auth/<provider>/callback?code=&state= and POSTs {code, state} here). The
        # desktop owns state-verification + the code->key exchange; the code is held in memory only
        # and never logged. Loopback + same-origin only.
        from core.web.api.runtime import host_header_allowed

        hdr = {str(k).lower(): str(v or "") for k, v in (headers or {}).items()}
        if hdr.get("content-type") and "json" not in hdr["content-type"].lower():
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = hdr.get("origin", "").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "auth callback is local-session only"}), runtime)
        provider = normalized_path[len("/api/auth/"):-len("/callback")].strip("/").lower()
        code = str(body.get("code") or "").strip()
        state = str(body.get("state") or "").strip()
        if not provider or not code or not state:
            return apply_runtime_headers(json_response(400, {"error": "provider, code and state are required"}), runtime)
        from core import oauth_callback

        ack = oauth_callback.record_callback(provider, code, state)
        return apply_runtime_headers(json_response(200, {"ok": True, **ack}), runtime)

    if normalized_path == "/api/runtime/unresolved-effects/resolve":
        # A6 USER/PROVIDER resolution channel (NIA-006): the owner resolves an
        # unresolved effect with typed evidence. This answers "DID it happen?",
        # never "MAY it execute?" — A1 stays the sole widening authority, and a
        # released retry re-enters the full reserve/claim + gate path. The model
        # is refused as a source (never-model-source law). Loopback-only with the
        # same guard suite as the other state-changing POSTs.
        import json as _json

        from core.runtime_continuity import resolve_unresolved_effect
        from core.web.api.runtime import host_header_allowed
        from network.signer import get_local_peer_id

        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)

        def _rhdr(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _rhdr("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _rhdr("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)

        effect_id = str(body.get("logical_effect_id") or "").strip()
        resolution = str(body.get("resolution") or "").strip().upper()
        source = str(body.get("source") or "").strip().lower()
        evidence = str(body.get("evidence") or "").strip()
        if not effect_id:
            return apply_runtime_headers(json_response(400, {"ok": False, "error": "missing logical_effect_id"}), runtime)
        if source not in ("user", "provider"):
            # mechanical resolutions are registered provers, not an HTTP surface;
            # "model" is refused by name in the store and here by whitelist.
            return apply_runtime_headers(json_response(400, {"ok": False, "error": "source must be user or provider"}), runtime)
        if not evidence:
            return apply_runtime_headers(json_response(400, {"ok": False, "error": "a resolution without evidence is unfalsifiable; evidence is required"}), runtime)
        try:
            result = resolve_unresolved_effect(
                logical_effect_id=effect_id,
                resolution=resolution,
                source=source,
                evidence=evidence[:2000],
                resolved_by=f"owner:{get_local_peer_id()}",
            )
        except ValueError as exc:
            return apply_runtime_headers(json_response(400, {"ok": False, "error": str(exc)}), runtime)
        if isinstance(result, dict) and result.get("outcome") == "no_active_effect":
            return apply_runtime_headers(json_response(404, {"ok": False, "error": "no such unresolved effect"}), runtime)
        return apply_runtime_headers(json_response(200, {"ok": True, "resolution": result}), runtime)

    if normalized_path == "/api/chat/queue":
        # Persistent per-session message queue for the composer. One state-changing POST with an
        # "op": enqueue (idempotent), claim (atomic dequeue), complete, cancel. Loopback-only
        # (Host-header guard) with the same content-type/Origin/size guards as /api/chat/session.
        # The TCP-peer gate is the loopback half of that contract: the
        # Host/Origin headers alone do not stop a remote peer from
        # enqueueing, claiming, or completing queue items.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        import json as _json

        from core.runtime_continuity import (
            cancel_queue_item,
            chat_turn_active,
            claim_next_message,
            complete_queue_item,
            enqueue_message,
            list_queued_messages,
        )
        from core.web.api.runtime import host_header_allowed

        def _qhdr(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _qhdr("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        q_origin = _qhdr("origin").strip()
        if q_origin and not host_header_allowed(q_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not isinstance(body, dict):
            return apply_runtime_headers(json_response(400, {"error": "body must be a JSON object"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        q_session = str(body.get("session_id") or "").strip()
        if not q_session or len(q_session) > 200 or any(ord(ch) < 32 for ch in q_session):
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid session_id"}), runtime)
        op = str(body.get("op") or "").strip()

        if op == "enqueue":
            text = str(body.get("text") or "").strip()
            if not text:
                return apply_runtime_headers(json_response(400, {"error": "enqueue requires non-empty text"}), runtime)
            if len(text) > 32768:
                return apply_runtime_headers(json_response(413, {"error": "message too long"}), runtime)
            idem = str(body.get("idempotency_key") or "").strip()[:200]
            # A queued message may carry ONLY ids this chat staged and has not spent. A path, an
            # object, or another chat's id is refused here, before anything is stored.
            raw_queue_attachments = body.get("attachments")
            queued_attachments: list[str] = []
            if raw_queue_attachments:
                from core import chat_attachments as _queue_attachments

                try:
                    queued_attachments = _queue_attachments.validate_owned_staged(
                        session_id=q_session,
                        attachment_ids=raw_queue_attachments if isinstance(raw_queue_attachments, list) else [raw_queue_attachments],
                    )
                except _queue_attachments.AttachmentRefused as exc:
                    return apply_runtime_headers(
                        json_response(
                            exc.http_status if exc.http_status not in {400, 422} else 422,
                            {"error": "attachment_rejected", "code": exc.code, "message": exc.message},
                        ),
                        runtime,
                    )
            payload = {"text": text, "attachments": queued_attachments}
            item = enqueue_message(session_id=q_session, payload=payload, idempotency_key=idem)
            position = len(list_queued_messages(q_session, statuses=("pending",)))
            return apply_runtime_headers(json_response(200, {"item": item, "position": position}), runtime)
        if op == "claim":
            pending = list_queued_messages(q_session, statuses=("pending",))
            expected = str(pending[0]["queue_item_id"]) if pending else ""
            item = claim_next_message(q_session, expected_queue_item_id=expected, lease_owner=str(body.get("lease_owner") or "").strip()[:80], turn_id=str(body.get("turn_id") or "").strip()[:80])
            if item is None and chat_turn_active(q_session):
                # An empty claim because the chat's slot is taken, not because the queue is:
                # the claiming page must not treat this as "nothing will ever arrive". The
                # running turn's completion is the wakeup that claims the item next.
                return apply_runtime_headers(json_response(200, {"item": None, "turn_active": True}), runtime)
            return apply_runtime_headers(json_response(200, {"item": item}), runtime)
        if op == "complete":
            qid = str(body.get("queue_item_id") or "").strip()
            if not qid:
                return apply_runtime_headers(json_response(400, {"error": "complete requires queue_item_id"}), runtime)
            status = str(body.get("status") or "completed").strip()
            item = complete_queue_item(qid, status=status)
            return apply_runtime_headers(json_response(200, {"item": item}), runtime)
        if op == "cancel":
            qid = str(body.get("queue_item_id") or "").strip()
            if not qid:
                return apply_runtime_headers(json_response(400, {"error": "cancel requires queue_item_id"}), runtime)
            cancelled = cancel_queue_item(qid, session_id=q_session)
            return apply_runtime_headers(json_response(200, {"cancelled": cancelled}), runtime)
        if op == "release":
            # Return a CLAIMED, still-unstarted message to its pending FIFO position. The
            # owning operation for a claimed dispatch refused before execution (the typed
            # chat_turn_active 409): the ORIGINAL row keeps its identity, payload and queue
            # position -- answered None when this caller does not own the claim.
            from core.runtime_continuity import release_claimed_queue_item

            qid = str(body.get("queue_item_id") or "").strip()
            if not qid:
                return apply_runtime_headers(json_response(400, {"error": "release requires queue_item_id"}), runtime)
            released = release_claimed_queue_item(qid, session_id=q_session)
            return apply_runtime_headers(
                json_response(200, {"released": released is not None, "item": released}), runtime
            )
        return apply_runtime_headers(json_response(400, {"error": "op must be one of enqueue|claim|complete|cancel|release"}), runtime)

    if normalized_path == "/api/settings/credentials":
        # GENERATED_ADAPTER: settings.credentials.set owns the action; the verbatim
        # legacy implementation lives in core.web.api.registry_authorities.
        from core.command_registry.legacy import forward as _cr_forward

        content_type = ""
        for key, value in (headers or {}).items():
            if str(key).lower() == "content-type":
                content_type = str(value or "").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        _cr_status, _cr_payload = _cr_forward("settings.credentials.set", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cr_status, _cr_payload), runtime)

    if normalized_path == "/api/settings/skill-keys":
        # Write-only: the owner's pasted value goes straight to the Keychain entry an installed skill
        # declared; the reply carries the new state only, never the value (core/skill_keys.py).
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        content_type = ""
        for key, value in (headers or {}).items():
            if str(key).lower() == "content-type":
                content_type = str(value or "").lower()
        if "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        from core.skill_keys import SkillKeyError
        from core.skill_keys import remove as _skill_key_remove
        from core.skill_keys import save as _skill_key_save

        action = str(body.get("action") or "").strip()
        try:
            if action == "save":
                result = _skill_key_save(body.get("service"), body.get("account"), body.get("value"))
            elif action == "remove":
                result = _skill_key_remove(body.get("service"), body.get("account"))
            else:
                return apply_runtime_headers(json_response(400, {"ok": False, "error": "action must be save or remove"}), runtime)
        except SkillKeyError as refused:
            return apply_runtime_headers(json_response(400, {"ok": False, "error": refused.code, "message": refused.message}), runtime)
        return apply_runtime_headers(json_response(200, {"ok": True, **result}), runtime)

    if normalized_path == "/api/cloud/test":
        # Live auth test of the cloud key against the provider ("Test connection" button and the
        # in-chat connection check). Same guard suite as the other state-changing POSTs; the
        # probe itself is rate-limited in cloud_connection_state so this cannot hammer the API.
        # Response carries state/detail only — never any key material.
        import json as _json

        from core.cloud_connection_state import run_auth_probe
        from core.web.api.runtime import host_header_allowed

        def _test_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _test_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _test_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"provider"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        _tp = body.get("provider")
        test_provider = str(_tp).strip().lower() if isinstance(_tp, str) and _tp.strip() else None
        return apply_runtime_headers(json_response(200, run_auth_probe(provider=test_provider)), runtime)

    if normalized_path == "/api/discovery/refresh":
        # Refresh one provider's capability discovery: re-verify the stored key through the ONE
        # verification policy, then observe the models list under it. Same guard suite as the
        # other keyed POSTs; the refresh itself refuses without a stored key (nothing is sent),
        # keeps the previous catalogue on an outage and never adopts a public catalogue as key
        # evidence. Response is the resulting assertion — no key material anywhere.
        import json as _json

        from core.credential_intelligence.discovery import discovery_snapshot, refresh_discovery
        from core.web.api.runtime import host_header_allowed

        def _disc_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _disc_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _disc_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"provider"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        _dp = body.get("provider")
        if not isinstance(_dp, str) or not _dp.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing provider"}), runtime)
        provider_id = _dp.strip().lower()
        assertion = refresh_discovery(provider_id)
        if assertion is None:
            return apply_runtime_headers(json_response(404, {"error": "unknown provider", "provider": provider_id}), runtime)
        entry = discovery_snapshot([provider_id]).get(provider_id, {})
        return apply_runtime_headers(json_response(200, {"ok": True, "provider": provider_id, **entry}), runtime)

    if normalized_path == "/api/search/test":
        # "Test" for a web-search key. Runs one real minimal search through the same client the
        # search chain uses, so a green result proves the path that actually answers questions —
        # not a cheaper health endpoint that can pass while real searches fail. Rate-limited per
        # provider in search_connection_state so repeated clicks cannot burn a free-tier quota.
        # Response carries state/detail only — never any key material.
        import json as _json

        from core.web.api.runtime import host_header_allowed

        def _search_test_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _search_test_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _search_test_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"provider"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        _sp = body.get("provider")
        if not isinstance(_sp, str) or not _sp.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing provider"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _st_status, _st_payload = _cr_forward("search.test", {"provider": _sp.strip().lower()}, client_host=client_host)
        return apply_runtime_headers(json_response(_st_status, _st_payload), runtime)

    if normalized_path == "/api/chain/test":
        # "Test" for a stored chain-data key (Helius/Alchemy/Solscan/Etherscan): the same one
        # verification read Save used, through the same verifier. Same guard suite as /api/search/test.
        # Response carries state/detail only — never any key material.
        import json as _json

        from core.web.api.runtime import host_header_allowed

        def _chain_test_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _chain_test_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _chain_test_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"provider"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        _cp = body.get("provider")
        if not isinstance(_cp, str) or not _cp.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing provider"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _ct_status, _ct_payload = _cr_forward("chain.test", {"provider": _cp.strip().lower()}, client_host=client_host)
        return apply_runtime_headers(json_response(_ct_status, _ct_payload), runtime)

    if normalized_path == "/api/sports/test":
        # "Test" for a sports data service (core/sports_providers.py): one cheap read, with the stored
        # key for a keyed service (the same verification read Save used) and with no key for an open one.
        # Same guard suite as /api/search/test. Response carries state/detail only: never any key material.
        import json as _json

        from core.web.api.runtime import host_header_allowed

        def _sports_test_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _sports_test_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _sports_test_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"provider"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        _spp = body.get("provider")
        if not isinstance(_spp, str) or not _spp.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing provider"}), runtime)
        # The request only SELECTS a row of the closed sports table; what goes on is the table's own id, so no
        # request text reaches the command, the credential store or anything below it.
        from core.sports_providers import config_for as _sports_config_for

        _sports_row = _sports_config_for(_spp)
        if _sports_row is None:
            return apply_runtime_headers(json_response(400, {"error": "unknown provider"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _spt_status, _spt_payload = _cr_forward("sports.test", {"provider": _sports_row.provider_id}, client_host=client_host)
        return apply_runtime_headers(json_response(_spt_status, _spt_payload), runtime)

    if normalized_path in ("/api/chat/import/preview", "/api/chat/import/start", "/api/chat/import/discard", "/api/chat/import/undo", "/api/chat/import/context"):
        # Bring chats from other AI apps (Settings): preview a source the user picked, import the
        # chats they ticked, or drop the preview. Owner-only, same guards as /api/x/setup below.
        from core.web.api.chat_import_api import handle_post as _chat_import_post

        _ci_status, _ci_payload = _chat_import_post(normalized_path, body, headers=headers, client_host=client_host)
        return apply_runtime_headers(json_response(_ci_status, _ci_payload), runtime)

    if normalized_path == "/api/x/capabilities":
        import json as _json

        _xc_refusal = _credential_page_refusal(headers, client_host)
        if _xc_refusal:
            return apply_runtime_headers(json_response(
                415 if _xc_refusal == "content_type" else 403,
                {"ok": False, "error": "owner_local_json_required"}), runtime)
        try:
            if len(_json.dumps(body, allow_nan=False).encode()) > 131072:
                return apply_runtime_headers(json_response(413, {"ok": False, "error": "request_too_large"}), runtime)
        except (ValueError, TypeError):
            return apply_runtime_headers(json_response(400, {"ok": False, "error": "invalid_json"}), runtime)
        from core import x_capabilities

        _xc_status, _xc_payload = x_capabilities.handle(body)
        return apply_runtime_headers(json_response(_xc_status, _xc_payload), runtime)
    if normalized_path == "/api/x/oauth":
        from urllib.parse import urlsplit

        from core import x_oauth2

        refusal = _credential_page_refusal(headers, client_host)
        if refusal:
            return apply_runtime_headers(json_response(403 if refusal != "content_type" else 415,
                {"ok": False, "state": "refused"}), runtime)
        if set(body) - {"action", "client_id"} or len(json.dumps(body)) > 4096:
            return apply_runtime_headers(json_response(400, {"ok": False, "state": "invalid_request"}), runtime)
        hdr = {str(key).lower(): str(value or "") for key, value in headers.items()}
        origin = hdr.get("origin") or ("http://" + hdr.get("host", ""))
        if hdr.get("origin") and hdr.get("host") and urlsplit(origin).netloc.lower() != hdr["host"].lower():
            return apply_runtime_headers(json_response(403, {"ok": False, "state": "refused"}), runtime)
        status, payload = x_oauth2.handle(body, origin)
        return apply_runtime_headers(json_response(status, payload, headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path == "/api/x/setup":
        # Guided X (Twitter) connection from Settings: check, save, test or remove the user's own X
        # keys. Every check is a read (core/x_setup.py); nothing here posts to X. Owner-local and
        # same-origin only; the response never carries key material.
        import json as _json

        _xs_refusal = _credential_page_refusal(headers, client_host)
        if _xs_refusal == "owner":
            return apply_runtime_headers(json_response(403, {"error": "X setup is only available inside this VOOL app"}), runtime)
        if _xs_refusal == "content_type":
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        if _xs_refusal:
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"action", "bearer_token", "credentials", "session_id"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        if not isinstance(body.get("action"), str):
            return apply_runtime_headers(json_response(400, {"error": "missing action"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _xs_status, _xs_payload = _cr_forward("x.setup", dict(body), client_host=client_host)
        return apply_runtime_headers(json_response(_xs_status, _xs_payload), runtime)

    if normalized_path == "/api/markets/setup":
        # Kalshi and Polymarket from Settings: connect, test or remove. Every check is one read
        # (core/prediction_markets_setup.py); nothing here trades or moves money. Owner-local and
        # same-origin only, like /api/x/setup; the response never carries key material.
        import json as _json

        from core.prediction_markets_setup import FIELDS as _PM_FIELDS

        _pm_refusal = _credential_page_refusal(headers, client_host)
        if _pm_refusal == "owner":
            return apply_runtime_headers(json_response(403, {"error": "market setup is only available inside this VOOL app"}), runtime)
        if _pm_refusal == "content_type":
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        if _pm_refusal:
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 32768:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - _PM_FIELDS
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        if not isinstance(body.get("action"), str):
            return apply_runtime_headers(json_response(400, {"error": "missing action"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _pm_status, _pm_payload = _cr_forward("markets.setup", dict(body), client_host=client_host)
        return apply_runtime_headers(json_response(_pm_status, _pm_payload, headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path == "/api/markets/bets":
        # Kalshi bets: the owner's limits, standing permissions and the approve/decline of one exact
        # bet (core/prediction_bets.py). Owner-local and same-origin only; no action here proposes
        # a bet, and only this page is shown a pending bet's approval hash.
        import json as _json

        from core.prediction_bets import FIELDS as _BET_FIELDS

        _pb_refusal = _credential_page_refusal(headers, client_host)
        if _pb_refusal == "owner":
            return apply_runtime_headers(json_response(403, {"error": "bets are only decided inside this VOOL app"}), runtime)
        if _pb_refusal == "content_type":
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        if _pb_refusal:
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 4096:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        if set(body.keys()) - _BET_FIELDS or not isinstance(body.get("action"), str):
            return apply_runtime_headers(json_response(400, {"ok": False, "state": "invalid"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _pb_status, _pb_payload = _cr_forward("markets.bets", dict(body), client_host=client_host)
        return apply_runtime_headers(json_response(_pb_status, _pb_payload, headers={"Cache-Control": "no-store"}), runtime)

    if normalized_path == "/api/x/cards":
        refusal = _credential_page_refusal(headers, client_host)
        if refusal:
            return apply_runtime_headers(json_response(403, {"ok": False, "cards": []}), runtime)
        from core.x_actions import valid_card_origin

        if not valid_card_origin(body):
            return apply_runtime_headers(json_response(400, {"ok": False, "cards": []}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        code, payload = _cr_forward("x.cards", dict(body), client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(code, payload), runtime)

    if normalized_path == "/api/x/feedback":
        refusal = _credential_page_refusal(headers, client_host)
        if refusal:
            return apply_runtime_headers(json_response(403, {"ok": False, "status": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        code, payload = _cr_forward("x.feedback.manage", dict(body), client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(code, payload), runtime)

    if normalized_path == "/api/x/activity":
        # X usage, limits and approvals from Settings. "approve" is the user's own approval of one
        # proposed X action (core/x_actions.py) and the ONLY path that sends it; the model can never
        # reach this route. Owner-local and same-origin only, like /api/x/setup.
        import json as _json

        from core.web.api.runtime import host_header_allowed

        def _x_act_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        if not is_loopback_host(client_host) or _x_act_header("sec-fetch-site").lower() == "cross-site":
            return apply_runtime_headers(json_response(403, {"error": "X approvals are only available inside this VOOL app"}), runtime)
        if "json" not in _x_act_header("content-type").lower():
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _x_act_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 4096:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"action", "action_id", "hash", "monthly_reads", "monthly_actions", "ui_locale"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        if body.get("action") not in {"overview", "set_limits", "reset_usage", "approve", "decline", "cleanup_request"}:
            return apply_runtime_headers(json_response(400, {"error": "unknown action"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _xa_status, _xa_payload = _cr_forward("x.activity", dict(body), client_host=client_host)
        return apply_runtime_headers(json_response(_xa_status, _xa_payload), runtime)

    if normalized_path in ("/api/email/accounts/add", "/api/email/accounts/remove"):
        # Add or remove a password (IMAP/SMTP) email account from Settings (core/email_setup.py). Adding
        # signs in to the mail servers once, with certificates verified, and stores the account only after
        # they accept the login. The guards are the ones /api/x/setup uses (_credential_page_refusal):
        # owner-local, same origin including the port, application/json only, bounded body. The response
        # never carries the password, and the accept-once digest withholds it (_body_for_digest).
        import json as _json

        from core import email_setup

        _es_refusal = _credential_page_refusal(headers, client_host)
        if _es_refusal == "owner":
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        if _es_refusal == "content_type":
            return apply_runtime_headers(json_response(415, {"ok": False, "error": "content-type must be application/json"}), runtime)
        if _es_refusal:
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"ok": False, "error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"ok": False, "error": "unserializable body"}), runtime)
        _es_action = "add" if normalized_path.endswith("/add") else "remove"
        _es_status, _es_payload = email_setup.handle(_es_action, dict(body))
        return apply_runtime_headers(json_response(_es_status, _es_payload), runtime)

    if normalized_path == "/api/search/detect":
        # Which provider does this pasted key belong to? Prefix-only, entirely local: nothing is
        # stored and no network call is made, so the UI can label the key the moment it is pasted.
        # The key is never echoed back — only the verdict.
        import json as _json

        from core.search_providers import detect_provider
        from core.web.api.runtime import host_header_allowed

        def _detect_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _detect_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _detect_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"value"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        _dv = body.get("value")
        if not isinstance(_dv, str) or not _dv.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid value"}), runtime)
        if len(_dv) > 8192:
            return apply_runtime_headers(json_response(413, {"error": "value too long"}), runtime)
        guess = detect_provider(_dv)
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "provider": guess.provider_id,
                    "confidence": guess.confidence,
                    "candidates": list(guess.candidates),
                },
            ),
            runtime,
        )

    if normalized_path in ("/api/projects", "/api/projects/delete", "/api/projects/reveal", "/api/projects/emoji"):
        # Codex-style projects: create (register a local folder), delete (forget it + purge its memory,
        # never touching the folder), or reveal (open the folder in Finder). Owner-local only; the same
        # guard suite as the other state-changing POSTs. A body field can never grant trust.
        import json as _json

        from core import project_store
        from core.web.api.runtime import host_header_allowed

        def _proj_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _proj_header("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _proj_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "projects can only be changed from your own local session"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)

        if normalized_path == "/api/projects/reveal":
            unknown = set(body.keys()) - {"id"}
            if unknown:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
            pid = body.get("id")
            if not isinstance(pid, str) or not pid.strip():
                return apply_runtime_headers(json_response(400, {"error": "missing or invalid id"}), runtime)
            root = project_store.project_root(pid.strip())  # only the project's own registered, existing folder
            if not root:
                return apply_runtime_headers(json_response(404, {"error": "project folder not found"}), runtime)
            import subprocess as _subprocess

            opened = False
            with contextlib.suppress(Exception):
                _subprocess.Popen(["open", root])  # macOS Finder; path is a validated project root, not user input
                opened = True
            return apply_runtime_headers(json_response(200, {"ok": opened, "id": pid.strip()}), runtime)

        if normalized_path == "/api/projects/emoji":
            # Appearance for a project: emoji marker and/or accent colour (either optional, one required).
            _missing = object()
            unknown = set(body.keys()) - {"id", "emoji", "color"}
            if unknown:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
            pid = body.get("id")
            if not isinstance(pid, str) or not pid.strip():
                return apply_runtime_headers(json_response(400, {"error": "missing or invalid id"}), runtime)
            pid = pid.strip()
            emoji = body.get("emoji", _missing)
            color = body.get("color", _missing)
            if emoji is _missing and color is _missing:
                return apply_runtime_headers(json_response(400, {"error": "emoji or color required"}), runtime)
            ok = True
            applied = {}
            if emoji is not _missing:
                if not isinstance(emoji, str) or len(emoji) > 16:
                    return apply_runtime_headers(json_response(400, {"error": "emoji must be a short string"}), runtime)
                ok = project_store.set_project_emoji(pid, emoji) and ok
                applied["emoji"] = emoji
            if color is not _missing:
                if not isinstance(color, str) or len(color) > 16:
                    return apply_runtime_headers(json_response(400, {"error": "color must be a short string"}), runtime)
                ok = project_store.set_project_color(pid, color) and ok
                applied["color"] = project_store.normalize_color(color)
            return apply_runtime_headers(json_response(200 if ok else 404, {"ok": ok, "id": pid, **applied}), runtime)

        if normalized_path == "/api/projects/delete":
            unknown = set(body.keys()) - {"id"}
            if unknown:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
            pid = body.get("id")
            if not isinstance(pid, str) or not pid.strip():
                return apply_runtime_headers(json_response(400, {"error": "missing or invalid id"}), runtime)
            pid = pid.strip()
            # "Forget its context": unbind the project's chats (they move to General) and purge everything
            # VOOL learned inside them, then drop the project. The chats' transcripts are kept.
            from core.context_namespace import list_chat_namespaces
            from core.persistent_memory import (
                forget_sessions_memory,
                load_session_meta,
                set_session_meta,
            )

            # A chat can be bound to a project in the session meta, in its namespace, or both, so
            # enumerating one store finds only some of the project's chats. Scanning meta alone
            # found 1 of 61 on the reporting runtime -- the other 60 were namespace-bound, so they
            # were neither unbound nor forgotten, and they reappeared the moment a project was
            # recreated on the same folder (the id is derived from the path, so it comes back the
            # same). set_session_meta clears both bindings; this decides who to clear.
            project_sessions = sorted(
                {
                    sid
                    for sid, meta in load_session_meta().items()
                    if str((meta or {}).get("project_id") or "").strip() == pid
                }
                | {
                    namespace.chat_id
                    for namespace in list_chat_namespaces(limit=1_000_000)
                    if str(namespace.project_id or "").strip() == pid
                }
            )
            for sid in project_sessions:
                set_session_meta(sid, project_id="")
            # A8 rebind: the project's chats' governed payloads transition
            # through the ONE availability authority (transcripts themselves
            # stay, per project-delete semantics; the payload bytes are gated
            # everywhere they are served).
            try:
                from core.memory.entries import erase_finalizations_for_session

                for sid in project_sessions:
                    erase_finalizations_for_session(sid)
            except Exception:
                pass
            forgotten = forget_sessions_memory(project_sessions)
            ok = project_store.delete_project(pid)
            return apply_runtime_headers(json_response(200 if ok else 404, {"ok": ok, "id": pid, "forgot": forgotten, "chats": len(project_sessions)}), runtime)

        unknown = set(body.keys()) - {"name", "root"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        name = body.get("name", "")
        root = body.get("root")
        if not isinstance(root, str) or not root.strip():
            return apply_runtime_headers(json_response(400, {"error": "a project folder (root) is required"}), runtime)
        if not isinstance(name, str):
            return apply_runtime_headers(json_response(400, {"error": "name must be a string"}), runtime)
        if len(root) > 4096 or any(ord(ch) < 32 for ch in root):
            return apply_runtime_headers(json_response(400, {"error": "invalid project folder"}), runtime)
        ok, result = project_store.create_project(name, root)
        if not ok:
            return apply_runtime_headers(json_response(400, {"error": str(result)}), runtime)
        return apply_runtime_headers(json_response(200, {"project": result}), runtime)

    if normalized_path == "/api/files/open":
        # Reveal a generated file in Finder. Owner-local; the path MUST resolve under a known Files root
        # (generated_files.path_is_allowed), so this can never be used to reach an arbitrary file.
        import json as _json

        from core import generated_files
        from core.web.api.runtime import host_header_allowed

        def _files_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _files_header("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _files_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "files can only be opened from your own local session"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"path", "reveal"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        path = body.get("path")
        if not isinstance(path, str) or not path.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid path"}), runtime)
        reveal = body.get("reveal", True)
        if not isinstance(reveal, bool):
            return apply_runtime_headers(json_response(400, {"error": "reveal must be a boolean"}), runtime)
        if not generated_files.path_is_allowed(path):
            return apply_runtime_headers(json_response(403, {"error": "that file is not under a known Files folder"}), runtime)
        opened = generated_files.open_file(path, reveal=reveal)
        return apply_runtime_headers(json_response(200 if opened else 500, {"ok": opened}), runtime)

    if normalized_path == "/api/repoops/authorize-push":
        # THE Authorize Push gesture. It exists here and nowhere else: the authorization is minted
        # SERVER-SIDE from an owner-local request, and `repo_push_authorization` is a reserved trust
        # key, so a request body carrying one is stripped before any runtime sees it. A model cannot
        # write its own consent to move a remote ref.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"ok": False, "error": "owner_local_required"}), runtime
            )
        from core.web.api.repoops_api import authorize_push

        payload = authorize_push(
            repo_session_id=str(body.get("repo_session_id") or ""),
            plan_hash=str(body.get("plan_hash") or ""),
            force=bool(body.get("force") or False),
            branch_delete=bool(body.get("branch_delete") or False),
            workspace_root=str(workspace_root_provider() or ""),
        )
        return apply_runtime_headers(json_response(200 if payload.get("ok") else 400, payload), runtime)

    if normalized_path == "/api/repoops/authorize-forge-action":
        # THE forge-action gesture (draft PR create, PR text update, comment), owner-local and
        # server-stamped exactly like Authorize Push: `repo_forge_action_authorization` is a
        # reserved trust key, so a turn cannot write its own consent to put content on a forge.
        # The same route carries the operator's RESOLUTION of an unproven outcome
        # (`resolve: failed_safe_to_retry`), which is the only direction an operator may assert.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"ok": False, "error": "owner_local_required"}), runtime
            )
        from core.web.api.repoops_api import authorize_forge_action

        payload = authorize_forge_action(
            repo_session_id=str(body.get("repo_session_id") or ""),
            action_hash=str(body.get("action_hash") or ""),
            resolve=str(body.get("resolve") or ""),
            workspace_root=str(workspace_root_provider() or ""),
        )
        return apply_runtime_headers(json_response(200 if payload.get("ok") else 400, payload), runtime)

    if normalized_path.startswith("/api/learning/procedures/") and normalized_path.endswith("/invalidate"):
        # PB01 hook 4 — the operator's CORRECTION gesture: a lesson the operator says is wrong
        # stops being reused immediately (demoted; later verified evidence appends but cannot
        # resurrect it). Owner-local only, and the procedure id is validated against the store's
        # own signature-hash shape BEFORE any filesystem access — ids are never raw paths.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.learning import invalidate_procedure
        from core.learning_integration import valid_procedure_id

        procedure_id = normalized_path[len("/api/learning/procedures/"):-len("/invalidate")].strip("/")
        if not valid_procedure_id(procedure_id):
            return apply_runtime_headers(json_response(400, {"ok": False, "error": "invalid_procedure_id"}), runtime)
        reason = str(body.get("reason") or "operator_correction").strip()[:500]
        shard = invalidate_procedure(procedure_id, reason=reason)
        if shard is None:
            return apply_runtime_headers(json_response(404, {"ok": False, "error": "unknown_procedure"}), runtime)
        return apply_runtime_headers(json_response(200, {"ok": True, "procedure_id": procedure_id, "status": shard.status}), runtime)

    if normalized_path.startswith("/api/learning/procedures/") and "/invalidate" not in normalized_path and normalized_path != "/api/learning/procedures":
        # PB01 hook 4 — the operator's FORGET gesture: remove one lesson entirely. Same
        # owner-local law, same id gate before any filesystem access.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.learning import delete_procedure
        from core.learning_integration import valid_procedure_id

        procedure_id = normalized_path[len("/api/learning/procedures/"):].strip("/")
        if not valid_procedure_id(procedure_id):
            return apply_runtime_headers(json_response(400, {"ok": False, "error": "invalid_procedure_id"}), runtime)
        removed = delete_procedure(procedure_id)
        if not removed:
            return apply_runtime_headers(json_response(404, {"ok": False, "error": "unknown_procedure"}), runtime)
        return apply_runtime_headers(json_response(200, {"ok": True, "procedure_id": procedure_id, "deleted": True}), runtime)

    if normalized_path == "/api/plugins/lifecycle":
        # Install / verify / enable / disable / update / revoke / uninstall, owner-local only.
        # Each is a separate act, and the response says what the pack's state IS afterwards --
        # never "installed" as a synonym for "available".
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"ok": False, "error": "owner_local_required"}), runtime
            )
        from core.web.api.addon_api import same_origin_json_refusal

        if refusal := same_origin_json_refusal(headers):
            return apply_runtime_headers(json_response(refusal[0], {"ok": False, **refusal[1]}), runtime)
        from core.web.api.repoops_api import plugin_lifecycle_action

        payload = plugin_lifecycle_action(
            action=str(body.get("action") or ""), plugin_id=str(body.get("plugin_id") or "")
        )
        return apply_runtime_headers(json_response(200 if payload.get("ok") else 400, payload), runtime)

    if normalized_path == "/api/plugins/rescan":
        # Owner-local RECOVERY for plugin storage: repeat the bounded folder probe and load the
        # packs it names. This is the one door for "the folder answers now" (a consent dialog
        # answered, a volume back, a permission granted) without a relaunch. It changes no
        # configuration and disables nothing; the response is the storage state as it IS.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(403, {"ok": False, "error": "plugins can only be rescanned from your own local session"}),
                runtime,
            )
        from core.plugin_catalog import RESCAN_PROBE_BUDGET_S, STORAGE_ACCESSIBLE, discover_and_register

        state = discover_and_register(budget_s=RESCAN_PROBE_BUDGET_S, reason="rescan")
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "ok": True,
                    "recovered": str(state.get("state") or "") == STORAGE_ACCESSIBLE,
                    "storage": state,
                },
            ),
            runtime,
        )

    if normalized_path == "/api/plugins/enable":
        # Owner-local toggle of a plugin's enabled state, persisted for the console. Same guard suite
        # as the other state-changing POSTs; a body field can never grant owner-local.
        import json as _json

        from core.plugin_catalog import set_plugin_enabled
        from core.web.api.addon_api import same_origin_json_refusal

        # The same exact-origin JSON rule as /api/addons: a page on another local port is another site.
        if refusal := same_origin_json_refusal(headers):
            return apply_runtime_headers(json_response(refusal[0], refusal[1]), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "plugins can only be changed from your own local session"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"id", "enabled"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        pid, enabled = body.get("id"), body.get("enabled")
        if not isinstance(pid, str) or not pid.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid id"}), runtime)
        if not isinstance(enabled, bool):
            return apply_runtime_headers(json_response(400, {"error": "enabled must be true/false"}), runtime)
        ok = set_plugin_enabled(pid.strip(), enabled)
        return apply_runtime_headers(json_response(200 if ok else 500, {"ok": ok, "id": pid.strip(), "enabled": enabled}), runtime)

    if normalized_path == "/api/skills/enable":
        # Owner-local toggle of one NATIVE skill's enabled state, same guard suite as
        # /api/plugins/enable: a skill the operator turned off cannot be selected into any
        # turn's context, and the refusal is typed, not silent. An unknown skill id is a 404
        # with the reason, never a fake ok.
        import json as _json

        from core.native_skill_library import set_skill_enabled
        from core.web.api.runtime import host_header_allowed

        def _skill_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ctype = _skill_header("content-type").lower()
        if ctype and "json" not in ctype:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _skill_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"error": "skills can only be changed from your own local session"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"id", "enabled"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        sid, enabled = body.get("id"), body.get("enabled")
        if not isinstance(sid, str) or not sid.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid id"}), runtime)
        if not isinstance(enabled, bool):
            return apply_runtime_headers(json_response(400, {"error": "enabled must be true/false"}), runtime)
        result = set_skill_enabled(sid.strip(), enabled)
        if result.get("status") == "unknown_skill":
            return apply_runtime_headers(json_response(404, {"error": result.get("reason"), "id": sid.strip()}), runtime)
        ok = result.get("status") == "ok"
        return apply_runtime_headers(json_response(200 if ok else 500, {"ok": ok, "id": sid.strip(), "enabled": enabled}), runtime)

    if normalized_path == "/api/cloud/auto-model":
        # VOOL Auto's cloud fallback is independent from the explicit composer pin. It accepts
        # only `auto` or a catalog-verified OpenRouter :free model and is owner-local only.
        import json as _json

        from core.web.api.runtime import host_header_allowed

        def _auto_model_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _auto_model_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _auto_model_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"model"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        model = body.get("model")
        if not isinstance(model, str) or not model.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid model"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _am_status, _am_payload = _cr_forward("models.auto", {"model": model.strip()}, client_host=client_host)
        return apply_runtime_headers(json_response(_am_status, _am_payload), runtime)

    if normalized_path == "/api/cloud/model":
        # GENERATED_ADAPTER: models.pin owns the action; the verbatim legacy
        # implementation (council fence, accepted-ceiling law, paid gate) lives in
        # core.web.api.registry_authorities and is called by the registry handler.
        from core.command_registry.legacy import forward as _cr_forward

        _cm_status, _cm_payload = _cr_forward("models.pin", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cm_status, _cm_payload), runtime)

    if normalized_path in {
        "/api/coordinator/watch", "/api/coordinator/unwatch",
        "/api/coordinator/decide", "/api/coordinator/forget",
    }:
        # Standing coordinator controls: watch or unwatch a team, answer a waiting agent (optionally
        # remembered for later agents), forget a remembered decision. Owner-local plus the POST guards;
        # the authority refuses unknown fields itself.
        from core.web.api.runtime import host_header_allowed as _co_host_allowed

        _co_headers = {str(k).lower(): str(v or "") for k, v in (headers or {}).items()}
        _co_ct = _co_headers.get("content-type", "").lower()
        if _co_ct and "json" not in _co_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        _co_origin = _co_headers.get("origin", "").strip()
        if _co_origin and not _co_host_allowed(_co_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _co_command = "coordinator." + normalized_path.rsplit("/", 1)[-1]
        _co_status, _co_payload = _cr_forward(_co_command, {"payload": dict(body)})
        return apply_runtime_headers(json_response(_co_status, _co_payload), runtime)

    if normalized_path in {
        "/api/council/convene", "/api/council/stop",
        "/api/council/seat", "/api/council/resume",
    }:
        # Convene or stop a council run. Owner-local plus the standard POST guard suite.
        # The council NEVER self-authorizes spend: seat models the operator has not price-
        # accepted fail typed inside dispatch, and the operator's composer pin is restored
        # when the run ends however it ends.
        from core.web.api.runtime import host_header_allowed as _cc_host_allowed

        def _cc_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        _cc_ct = _cc_header("content-type").lower()
        if _cc_ct and "json" not in _cc_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        _cc_origin = _cc_header("origin").strip()
        if _cc_origin and not _cc_host_allowed(_cc_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        if normalized_path == "/api/council/stop":
            unknown_cc = set(body.keys()) - {"run_id"}
            if unknown_cc:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown_cc)}"}), runtime)
            council_status, council_payload = _cr_forward("council.stop", {"run_id": str(body.get("run_id") or "")}, client_host=client_host)
            return apply_runtime_headers(json_response(council_status, council_payload), runtime)
        if normalized_path == "/api/council/seat":
            # One operator decision about one failed seat: retry it, point it at another
            # model, or take it out of the bench. Owner-local like every council surface,
            # typed, idempotent, and ledgered by the orchestrator itself.
            _seat_unknown = set(body.keys()) - {"run_id", "seat_id", "action", "model"}
            if _seat_unknown:
                # Silently dropping a field the caller sent would turn a mistyped request
                # into an action on defaults — the same law convene/stop/resume enforce.
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(_seat_unknown)}"}), runtime)
            _seat_in = {"run_id": str(body.get("run_id") or ""), "seat_id": str(body.get("seat_id") or ""), "action": str(body.get("action") or "")}
            if body.get("model"):
                _seat_in["model"] = str(body.get("model"))
            council_status, council_payload = _cr_forward("council.seat", _seat_in, client_host=client_host)
            return apply_runtime_headers(json_response(council_status, council_payload), runtime)
        if normalized_path == "/api/council/resume":
            unknown_rs = set(body.keys()) - {"run_id"}
            if unknown_rs:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown_rs)}"}), runtime)
            _rs_host = _cc_header("host").strip() or "127.0.0.1:11435"
            council_status, council_payload = _cr_forward(
                "council.resume", {"run_id": str(body.get("run_id") or ""), "base_url": f"http://{_rs_host}"}
            , client_host=client_host)
            return apply_runtime_headers(json_response(council_status, council_payload), runtime)
        _cc_host = _cc_header("host").strip() or "127.0.0.1:11435"
        council_status, council_payload = _cr_forward(
            "council.convene",
            {"payload": dict(body), "base_url": f"http://{_cc_host}", "workspace_root": str(workspace_root_provider() or "")},
            client_host=client_host,
        )
        return apply_runtime_headers(json_response(council_status, council_payload), runtime)

    if normalized_path == "/media-editor" or normalized_path.startswith("/media-editor/"):
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.media_editor_api import handle_media_editor_post

        return handle_media_editor_post(normalized_path, body)

    if normalized_path == "/api/context/pages":
        # C09/C13 turn-context controls (additive delegation): withhold /
        # erase (forget) / supersede (edit) / pin / archive / recall /
        # bump_generation over the pages real turns admit. Owner-local,
        # typed refusals; the guards and actions live in
        # core.web.api.context_pages_api; nothing existing is rewritten.
        from core.web.api.context_pages_api import handle_context_pages_post

        return handle_context_pages_post(body=body, runtime=runtime, client_host=client_host)

    if normalized_path == "/api/memory/external-access":
        # The one tick: open (fresh token) or close (token file removed) the read-only memory door
        # for coding agents on this computer. Owner-local, JSON, same-origin (the app-wide Origin
        # guard already refused a foreign page).
        _ea_ct = _header_value(headers, "content-type").lower()
        if _ea_ct and "json" not in _ea_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        if not is_loopback_host(client_host) or _header_value(headers, "sec-fetch-site") not in {"", "same-origin", "none"}:
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        if set(body.keys()) - {"enabled"} or not isinstance(body.get("enabled"), bool):
            return apply_runtime_headers(json_response(400, {"error": "send {\"enabled\": true|false}"}), runtime)
        from core.memory.external_access import set_enabled

        return apply_runtime_headers(json_response(200, {"ok": True, "enabled": set_enabled(body["enabled"])}), runtime)

    if normalized_path == "/api/memory/forget":
        # Remove exactly one remembered entry by record id. Owner-local + the standard POST
        # guard suite; the precise id-scoped remover exists so this button can never delete
        # more than the row the operator pointed at.
        from core.web.api.runtime import host_header_allowed as _mf_host_allowed

        def _mf_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        _mf_ct = _mf_header("content-type").lower()
        if _mf_ct and "json" not in _mf_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        _mf_origin = _mf_header("origin").strip()
        if _mf_origin and not _mf_host_allowed(_mf_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        unknown_mf = set(body.keys()) - {"record_id"}
        if unknown_mf:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown_mf)}"}), runtime)
        record_id = body.get("record_id")
        if not isinstance(record_id, str) or not record_id.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid record_id"}), runtime)
        from core.command_registry.legacy import forward as _cr_forward

        _mf_status, _mf_payload = _cr_forward("memory.forget", {"record_id": record_id.strip()}, client_host=client_host)
        return apply_runtime_headers(json_response(_mf_status, _mf_payload), runtime)

    if normalized_path.startswith("/api/bug-report/"):
        # Opt-in privacy-safe bug reporting. Every handler is owner-local + the standard
        # POST guard suite; nothing here can publish anything without the consent-bound
        # approval flow inside core/bug_report (guards re-verified there, not just here).
        from core.web.api.runtime import host_header_allowed as _br_host_allowed

        def _br_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        _br_ct = _br_header("content-type").lower()
        if _br_ct and "json" not in _br_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        _br_origin = _br_header("origin").strip()
        if _br_origin and not _br_host_allowed(_br_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)

        from core.bug_report import get_service as _br_service
        from core.bug_report.store import is_valid_report_id as _br_valid_id

        def _br_string_list(value, field: str):
            if value is None:
                return []
            if not isinstance(value, list) or any(not isinstance(x, str) for x in value):
                raise ValueError(f"{field} must be a list of strings")
            return value

        def _br_report_id() -> str:
            report_id = body.get("report_id")
            if not isinstance(report_id, str) or not _br_valid_id(report_id):
                raise ValueError("missing or invalid report_id")
            return report_id

        def _br_correlation_id() -> str:
            from core.web.request_ids import resolve_request_id

            return resolve_request_id(headers)

        try:
            if normalized_path == "/api/bug-report/draft":
                unknown_br = set(body.keys()) - {
                    "expected", "actual", "repro_steps", "error_text", "category",
                    "lanes", "tools", "models", "log_sources", "destination_repo", "title",
                }
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                log_sources = body.get("log_sources") or []
                if not isinstance(log_sources, list):
                    raise ValueError("log_sources must be a list")
                draft = _br_service().create_draft(
                    expected=str(body.get("expected", "")),
                    actual=str(body.get("actual", "")),
                    repro_steps=_br_string_list(body.get("repro_steps"), "repro_steps"),
                    error_text=str(body.get("error_text", "")),
                    category=str(body.get("category", "")),
                    lanes=_br_string_list(body.get("lanes"), "lanes"),
                    tools=_br_string_list(body.get("tools"), "tools"),
                    models=_br_string_list(body.get("models"), "models"),
                    log_sources=[s if isinstance(s, dict) else {} for s in log_sources],
                    destination_repo=str(body.get("destination_repo", "")),
                    title=str(body.get("title", "")),
                )
                return apply_runtime_headers(json_response(200, {
                    "ok": True,
                    "report_id": draft.report_id,
                    "fingerprint": draft.fingerprint,
                    "draft": draft.to_dict(),
                }), runtime)

            if normalized_path == "/api/bug-report/answer-draft":
                # A wrong-answer report on ONE served answer. The page sends only the turn's
                # ids, the reason, the user's own words and the selected text; the answer and
                # (opt-in) question are read server-side from the persisted transcript.
                unknown_br = set(body.keys()) - {
                    "session_id", "request_id", "reason", "excerpt", "what_was_wrong", "should_have_said",
                    "include_question", "include_receipt", "title", "destination_repo",
                }
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                for flag_name in ("include_question", "include_receipt"):
                    if flag_name in body and not isinstance(body[flag_name], bool):
                        raise ValueError(f"{flag_name} must be true or false")
                answer_draft = _br_service().create_answer_draft(
                    session_id=str(body.get("session_id", "")),
                    request_id=str(body.get("request_id", "")),
                    reason=str(body.get("reason", "")),
                    excerpt=str(body.get("excerpt", "")),
                    what_was_wrong=str(body.get("what_was_wrong", "")),
                    should_have_said=str(body.get("should_have_said", "")),
                    include_question=body.get("include_question") is True,
                    include_receipt=body.get("include_receipt", True) is not False,
                    title=str(body.get("title", "")),
                    destination_repo=str(body.get("destination_repo", "")),
                )
                return apply_runtime_headers(json_response(200, {
                    "ok": True,
                    "report_id": answer_draft.report_id,
                    "fingerprint": answer_draft.fingerprint,
                    "draft": answer_draft.to_dict(),
                }), runtime)

            if normalized_path == "/api/bug-report/handoff":
                unknown_br = set(body.keys()) - {"report_id", "method", "remove_fields", "remove_attachments"}
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                handed = _br_service().handoff(
                    report_id,
                    method=str(body.get("method", "")),
                    remove_fields=_br_string_list(body.get("remove_fields"), "remove_fields"),
                    remove_attachments=_br_string_list(body.get("remove_attachments"), "remove_attachments"),
                )
                return apply_runtime_headers(json_response(200, {"ok": True, **handed}), runtime)

            if normalized_path == "/api/bug-report/delete":
                unknown_br = set(body.keys()) - {"report_id"}
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                removed = _br_service().delete_draft(report_id)
                return apply_runtime_headers(json_response(200 if removed else 404, {
                    "ok": removed, "report_id": report_id,
                }), runtime)

            if normalized_path == "/api/bug-report/update":
                # Edit draft fields after creation. The service CLEARS the consent
                # manifest: an approval binds the exact bytes of a payload that an
                # edit just destroyed, so submission demands fresh approval.
                unknown_br = set(body.keys()) - {"report_id", "expected", "actual", "repro_steps", "title"}
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                updated_draft = _br_service().update_draft(
                    report_id,
                    expected=body.get("expected"),
                    actual=body.get("actual"),
                    repro_steps=_br_string_list(body.get("repro_steps"), "repro_steps") or None,
                    title=body.get("title"),
                )
                return apply_runtime_headers(json_response(200, {
                    "ok": True,
                    "report_id": updated_draft.report_id,
                    "fingerprint": updated_draft.fingerprint,
                    "consent_cleared": updated_draft.consent is None,
                    "draft": updated_draft.to_dict(),
                }), runtime)

            if normalized_path == "/api/bug-report/preview":
                unknown_br = set(body.keys()) - {"report_id", "remove_fields", "remove_attachments"}
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                preview = _br_service().preview(
                    report_id,
                    remove_fields=_br_string_list(body.get("remove_fields"), "remove_fields"),
                    remove_attachments=_br_string_list(body.get("remove_attachments"), "remove_attachments"),
                )
                return apply_runtime_headers(json_response(200, {
                    "ok": True,
                    "report_id": preview.report_id,
                    "payload_sha256": preview.payload_sha256,
                    "total_bytes": preview.total_bytes,
                    "issue": preview.issue,
                    "attachments": [p.to_dict() for p in preview.attachments],
                    "fields_included": list(preview.fields_included),
                }), runtime)

            if normalized_path == "/api/bug-report/approve":
                unknown_br = set(body.keys()) - {
                    "report_id", "payload_sha256", "remove_fields", "remove_attachments", "confirm",
                }
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                payload_sha = body.get("payload_sha256")
                if not isinstance(payload_sha, str) or not payload_sha.strip():
                    raise ValueError("missing payload_sha256")
                confirm = body.get("confirm")
                if confirm is not True:
                    return apply_runtime_headers(
                        json_response(400, {"error": "approval requires confirm: true"}), runtime
                    )
                consent = _br_service().approve(
                    report_id,
                    payload_sha256=payload_sha.strip(),
                    remove_fields=_br_string_list(body.get("remove_fields"), "remove_fields"),
                    remove_attachments=_br_string_list(body.get("remove_attachments"), "remove_attachments"),
                    confirm=True,
                )
                return apply_runtime_headers(json_response(200, {"ok": True, "consent": consent.to_dict()}), runtime)

            if normalized_path == "/api/bug-report/submit":
                unknown_br = set(body.keys()) - {"report_id"}
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                result = _br_service().submit(report_id)
                payload = {
                    "status": result.status,
                    "issue_url": result.issue_url,
                    "issue_number": result.issue_number,
                    "duplicate_of": result.duplicate_of,
                    "detail": result.detail,
                    # A local sanitized copy is ALWAYS an alternative when the network
                    # path is the blocker -- the UI offers it from this fact, so a user
                    # without GitHub access never loses their report.
                    "local_export_available": result.status == "failed",
                }
                status = _submit_http_status(result)
                if status != 200:
                    submit_message = ""
                    if result.failure_code == "credential_unavailable":
                        submit_message = (
                            "There is no GitHub credential available on this machine, so the report was not sent. "
                            "Your sanitized draft is safe locally; you can save a local copy or add a credential and retry."
                        )
                    elif result.failure_code == "upstream_status" and result.upstream_status == 403:
                        submit_message = (
                            "GitHub refused access to that repository, so the report was not sent. A private repository "
                            "needs a credential with access to it; your sanitized draft is safe locally and can be saved as a local copy."
                        )
                    payload = diagnostics.with_diagnostic(
                        payload,
                        diagnostics.diagnostic_envelope(
                            _submit_condition(result),
                            message=submit_message,
                            detail=result.detail,
                            correlation_id=_br_correlation_id(),
                            http_status=status,
                            upstream_status=result.upstream_status,
                        ),
                    )
                return apply_runtime_headers(json_response(status, payload), runtime)

            if normalized_path == "/api/bug-report/export":
                unknown_br = set(body.keys()) - {"report_id", "remove_fields", "remove_attachments"}
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                exported = _br_service().export(
                    report_id,
                    remove_fields=_br_string_list(body.get("remove_fields"), "remove_fields"),
                    remove_attachments=_br_string_list(body.get("remove_attachments"), "remove_attachments"),
                )
                return apply_runtime_headers(json_response(200, {
                    "ok": True,
                    "report_id": exported["report_id"],
                    "path": exported["path"],
                    "payload_sha256": exported["payload_sha256"],
                    "total_bytes": exported["total_bytes"],
                }), runtime)

            if normalized_path == "/api/bug-report/revoke":
                unknown_br = set(body.keys()) - {"report_id"}
                if unknown_br:
                    return apply_runtime_headers(
                        json_response(400, {"error": f"unknown fields: {sorted(unknown_br)}"}), runtime
                    )
                report_id = _br_report_id()
                cleared = _br_service().revoke(report_id)
                return apply_runtime_headers(json_response(200, {
                    "ok": True,
                    "report_id": cleared.report_id,
                    "consent": cleared.consent.to_dict() if cleared.consent is not None else None,
                }), runtime)

            return apply_runtime_headers(json_response(404, {"error": "unknown bug-report endpoint"}), runtime)
        except ValueError as _br_exc:
            return apply_runtime_headers(json_response(400, {"error": str(_br_exc)}), runtime)
        except Exception as _br_exc:
            from core.bug_report.answer import AnswerNotFoundError
            from core.bug_report.schema import ApprovalMismatchError, ApprovalRequiredError, DraftNotFoundError

            if isinstance(_br_exc, (DraftNotFoundError,)):
                return apply_runtime_headers(json_response(404, {"error": str(_br_exc)}), runtime)
            if isinstance(_br_exc, AnswerNotFoundError):
                # Plain words: the person reads this in the dialog.
                return apply_runtime_headers(json_response(404, {"error": str(_br_exc)}), runtime)
            if isinstance(_br_exc, (ApprovalMismatchError, ApprovalRequiredError)):
                return apply_runtime_headers(json_response(409, {"error": str(_br_exc)}), runtime)
            return apply_runtime_headers(json_response(400, {"error": f"{type(_br_exc).__name__}: {_br_exc}"}), runtime)

    # ---- First-Run Pact + provider choice: one POST = one registered command (S-P6) ----
    if normalized_path.startswith("/api/onboarding/") or normalized_path.startswith("/api/intake/"):
        from core.web.api import onboarding_endpoints as _first_run_api

        return _first_run_api.handle_pact_post(normalized_path, body, headers, client_host, runtime)

    if normalized_path.startswith("/api/profile/"):
        # Operator Profile (P1) write surface. Owner-local + the standard POST guard suite. Every
        # action goes through the ONE authority (core.operator_profile): explicit, auditable,
        # reversible, CAS-guarded (409 on a stale revision). Nothing here grants permission.
        from core.web.api.runtime import host_header_allowed as _pf_host_allowed

        def _pf_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        _pf_ct = _pf_header("content-type").lower()
        if _pf_ct and "json" not in _pf_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        _pf_origin = _pf_header("origin").strip()
        if _pf_origin and not _pf_host_allowed(_pf_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import operator_profile as _op

        _principal = _op.principal_for_request({"_owner_local": True, "surface": "web"})
        action = normalized_path[len("/api/profile/"):]

        def _reply(change, status: int = 200):
            ok = change.kind not in {"refused_secret", "refused_sensitive", "refused_privacy", "refused_binding", "refused_invalid", "no_principal", "paused"}
            if not ok and status == 200:
                status = 400
            return apply_runtime_headers(json_response(status, {
                "ok": ok,
                "change": change.as_dict(),
                "item": change.item.as_dict() if change.item else None,
            }), runtime)

        def _str(key: str, default: str = "") -> str:
            value = body.get(key, default)
            return str(value if value is not None else "").strip()

        def _rev():
            value = body.get("expected_revision")
            if value is None:
                return None
            if isinstance(value, bool) or not isinstance(value, int):
                raise ValueError("expected_revision must be an integer")
            return int(value)

        try:
            if action == "remember":
                # This door serves the owner's own Settings and setup pages (owner-local, same-origin, above):
                # what is saved here is a setting the owner typed, not something VOOL learned.
                return _reply(_op.remember(_principal, _str("category"), body.get("value"), scope=_str("scope", "global") or "global",
                                           scope_key=_str("scope_key"), session_id=_str("session_id"), origin="settings",
                                           actor="operator", replace=bool(body.get("replace", False))))
            if action == "item":
                expected = _rev()
                if expected is None:
                    return apply_runtime_headers(json_response(400, {"ok": False, "error": "expected_revision is required for an edit"}), runtime)
                return _reply(_op.edit_item(_str("item_id"), body.get("value"), expected_revision=expected, actor="operator"))
            if action == "forget":
                return _reply(_op.forget_item(_str("item_id"), expected_revision=_rev(), actor="operator"))
            if action == "scope":
                return _reply(_op.move_scope(_str("item_id"), _str("scope"), scope_key=_str("scope_key"), expected_revision=_rev(), actor="operator"))
            if action == "candidate":
                return _reply(_op.decide_candidate(_str("candidate_id"), _str("action"), value=body.get("value"),
                                                   scope=_str("scope", "global") or "global", scope_key=_str("scope_key"), actor="operator"))
            if action == "resolve":
                return _reply(_op.resolve_conflict(_str("candidate_id"), _str("action"), scope=_str("scope"), scope_key=_str("scope_key"), actor="operator"))
            if action == "restore":
                return _reply(_op.restore_previous(_str("item_id"), actor="operator"))
            if action == "pause":
                paused = body.get("paused")
                if not isinstance(paused, bool):
                    return apply_runtime_headers(json_response(400, {"error": "paused must be a boolean"}), runtime)
                _op.set_paused(_principal, paused)
                return apply_runtime_headers(json_response(200, {"ok": True, "paused": _op.is_paused(_principal)}), runtime)
        except _op.RevisionConflict as exc:
            return apply_runtime_headers(json_response(409, {"ok": False, "error": "revision_conflict", "detail": str(exc)}), runtime)
        except ValueError as exc:
            return apply_runtime_headers(json_response(400, {"ok": False, "error": str(exc)}), runtime)
        return apply_runtime_headers(json_response(404, {"ok": False, "error": "unknown profile action"}), runtime)

    if normalized_path == "/api/settings/prefs":
        # GENERATED_ADAPTER: the command registry owns this action (settings.prefs.set);
        # the verbatim legacy implementation lives in core.web.api.registry_authorities.
        from core.command_registry.legacy import forward as _cr_forward

        _pr_status, _pr_payload = _cr_forward("settings.prefs.set", {"prefs": dict(body)}, client_host=client_host, headers=headers)
        if _pr_status == 415 or _pr_status == 413:
            return apply_runtime_headers(json_response(_pr_status, {"error": "request rejected by transport guards"}), runtime)
        return apply_runtime_headers(json_response(_pr_status, _pr_payload), runtime)

    if normalized_path == "/api/web0/settings":
        # The Web0 switch's write side (Settings > Advanced). A strict {"enabled": bool}
        # body only; turning it on starts the background work now, turning it off stops
        # the poller at its next tick (core.runtime_backbone honors the same flag).
        # settings.web0.set owns the write.
        from core.command_registry.legacy import forward as _cr_forward

        if not isinstance(body, dict) or not isinstance(body.get("enabled"), bool):
            return apply_runtime_headers(
                json_response(400, {"ok": False, "error": "body must be {\"enabled\": true|false}"}), runtime)
        _w0_status, _w0_payload = _cr_forward(
            "settings.web0.set", {"enabled": body["enabled"]}, client_host=client_host, headers=headers
        )
        return apply_runtime_headers(json_response(_w0_status, _w0_payload), runtime)

    if normalized_path == "/api/contacts/create":
        # OPERATOR: save a contact the owner typed in Contacts. contacts.book.create owns the action (owner-local, JSON,
        # same origin, bounded body); the model's contacts.save tool is a separate path bounded by request provenance.
        from core.command_registry.legacy import forward as _cr_forward

        _cc_status, _cc_payload = _cr_forward("contacts.book.create", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cc_status, _cc_payload), runtime)

    if normalized_path == "/api/contacts/update":
        # OPERATOR: the owner's edit of one contact, bound to the revision the owner was shown.
        from core.command_registry.legacy import forward as _cr_forward

        _cu_status, _cu_payload = _cr_forward("contacts.book.update", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cu_status, _cu_payload), runtime)

    if normalized_path == "/api/contacts/delete":
        # OPERATOR: delete one contact after the owner confirmed; leaves a tombstone, never rewrites other owners' receipts.
        from core.command_registry.legacy import forward as _cr_forward

        _cx_status, _cx_payload = _cr_forward("contacts.book.delete", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cx_status, _cx_payload), runtime)


    if normalized_path == "/api/email/recovery/acknowledge":
        # OPERATOR: release the draft store's send hold for the exact current recovery generation.
        # email.recovery.acknowledge owns the action (owner-local, JSON, same-origin, confirmed,
        # generation-bound; the model has no tool that reaches it). The answer is the store re-read.
        from core.command_registry.legacy import forward as _cr_forward

        _ea_status, _ea_payload = _cr_forward("email.recovery.acknowledge", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ea_status, _ea_payload), runtime)
    if normalized_path == "/api/email/recovery/check":
        # OPERATOR: reconcile one held Message-ID against its account's sent view and record the outcome.
        # email.recovery.check owns the action; nothing is resent and the hold is never released here.
        from core.command_registry.legacy import forward as _cr_forward

        _ec_status, _ec_payload = _cr_forward("email.recovery.check", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ec_status, _ec_payload), runtime)

    if normalized_path == "/api/contacts/suggestions/accept":
        # OPERATOR: the owner confirms a destination that came from untrusted content; only this door applies it.
        from core.command_registry.legacy import forward as _cr_forward

        _ca_status, _ca_payload = _cr_forward("contacts.book.suggestion.accept", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ca_status, _ca_payload), runtime)

    if normalized_path == "/api/contacts/suggestions/dismiss":
        # OPERATOR: the owner dismisses a suggested destination.
        from core.command_registry.legacy import forward as _cr_forward

        _cn_status, _cn_payload = _cr_forward("contacts.book.suggestion.dismiss", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cn_status, _cn_payload), runtime)

    if normalized_path == "/api/contacts/import/connect":
        # OPERATOR: connect one import source after the owner ticked consent; reads nothing yet and never writes the source.
        from core.command_registry.legacy import forward as _cr_forward

        _ic_status, _ic_payload = _cr_forward("contacts.import.connect", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ic_status, _ic_payload), runtime)

    if normalized_path == "/api/contacts/import/preview":
        # OPERATOR: read the source once into a preview run; saves no contact. A failed read returns its recovery step.
        from core.command_registry.legacy import forward as _cr_forward

        _ip_status, _ip_payload = _cr_forward("contacts.import.preview", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ip_status, _ip_payload), runtime)

    if normalized_path == "/api/contacts/import/apply":
        # OPERATOR: import only the preview items the owner selected; entries arrive as imported and not verified.
        from core.command_registry.legacy import forward as _cr_forward

        _ia_status, _ia_payload = _cr_forward("contacts.import.apply", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ia_status, _ia_payload), runtime)

    if normalized_path == "/api/contacts/import/remove":
        # OPERATOR: remove an import source; entries the owner edited or confirmed are kept either way.
        from core.command_registry.legacy import forward as _cr_forward

        _ir_status, _ir_payload = _cr_forward("contacts.import.remove", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ir_status, _ir_payload), runtime)

    if normalized_path == "/api/contacts/operations/confirm":
        # OPERATOR: the owner confirms one reviewed change with the PIN or password; the secret never leaves the door.
        from core.command_registry.legacy import forward as _cr_forward

        _cfc_status, _cfc_payload = _cr_forward("contacts.operations.confirm", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cfc_status, _cfc_payload), runtime)

    if normalized_path == "/api/contacts/operations/commit":
        # OPERATOR: save a change whose confirmation was accepted but not yet saved.
        from core.command_registry.legacy import forward as _cr_forward

        _cfm_status, _cfm_payload = _cr_forward("contacts.operations.commit", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cfm_status, _cfm_payload), runtime)

    if normalized_path == "/api/contacts/operations/cancel":
        # OPERATOR: cancel a pending change; saved contacts stay as they are.
        from core.command_registry.legacy import forward as _cr_forward

        _cfx_status, _cfx_payload = _cr_forward("contacts.operations.cancel", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cfx_status, _cfx_payload), runtime)

    if normalized_path == "/api/contacts/credential/enroll":
        # OPERATOR: set the PIN or password after the operating system's own confirmation.
        from core.command_registry.legacy import forward as _cr_forward

        _cce_status, _cce_payload = _cr_forward("contacts.credential.enroll", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_cce_status, _cce_payload), runtime)

    if normalized_path == "/api/contacts/credential/change":
        # OPERATOR: change the PIN or password with the current one and the system confirmation.
        from core.command_registry.legacy import forward as _cr_forward

        _ccc_status, _ccc_payload = _cr_forward("contacts.credential.change", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ccc_status, _ccc_payload), runtime)

    if normalized_path == "/api/contacts/credential/reset":
        # OPERATOR: reset a forgotten PIN or password with the recovery code and the system confirmation.
        from core.command_registry.legacy import forward as _cr_forward

        _ccr_status, _ccr_payload = _cr_forward("contacts.credential.reset", {"payload": dict(body)}, client_host=client_host, headers=headers)
        return apply_runtime_headers(json_response(_ccr_status, _ccr_payload), runtime)

    if normalized_path == "/api/chat/attachments/remove":
        # Drop one staged-but-unsent attachment of THIS chat. Owner-local, same POST guards as cancel.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core import chat_attachments
        from core.web.api.runtime import host_header_allowed

        rm_ct = _header_value(headers, "content-type").lower()
        if rm_ct and "json" not in rm_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        rm_origin = _header_value(headers, "origin").strip()
        if rm_origin and not host_header_allowed(rm_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        unknown_rm = set(body.keys()) - {"session_id", "attachment_id"}
        if unknown_rm:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown_rm)}"}), runtime)
        rm_session = str(body.get("session_id") or "").strip()
        rm_id = str(body.get("attachment_id") or "").strip()
        try:
            removed = chat_attachments.remove_staged(session_id=rm_session, attachment_id=rm_id)
            # Not a draft: a SENT document is erased by its owner -- bytes gone, identity kept.
            erased = False if removed else chat_attachments.erase_document(session_id=rm_session, attachment_id=rm_id)
        except chat_attachments.AttachmentRefused as exc:
            return apply_runtime_headers(json_response(exc.http_status, exc.to_dict()), runtime)
        if removed:
            _attachment_event(rm_session, event_type="attachment_removed", message="Removed an attachment before sending", details={"attachment_id": rm_id})
        elif erased:
            _attachment_event(rm_session, event_type="attachment_erased", message="Erased a pasted document from this chat", details={"attachment_id": rm_id})
        return apply_runtime_headers(json_response(200, {"ok": True, "removed": bool(removed or erased)}), runtime)

    if normalized_path in ("/api/session/bundle/preview", "/api/session/bundle/export", "/api/session/bundle/import", "/api/session/bundle/inspect-import"):
        # Session portability (P1): preview / export / import ONE conversation as a typed,
        # integrity-checked bundle. Owner-local + the standard POST guard suite. Every action
        # goes through the ONE seam (core.session_portability.api); a passphrase is accepted
        # for optional authenticated encryption and is NEVER echoed back.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.runtime import host_header_allowed as _sp_host_allowed

        sp_ct = _header_value(headers, "content-type").lower()
        if sp_ct and "json" not in sp_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        sp_origin = _header_value(headers, "origin").strip()
        if sp_origin and not _sp_host_allowed(sp_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        sp_unknown = set(body.keys()) - {"session_id", "path", "passphrase", "confirm_untrusted"}
        if sp_unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(sp_unknown)}"}), runtime)
        from core import runtime_paths
        from core.session_portability import api as session_portability

        sp_passphrase = str(body.get("passphrase") or "")
        try:
            if normalized_path == "/api/session/bundle/preview":
                result = session_portability.preview_export(str(body.get("session_id") or "").strip())
            elif normalized_path == "/api/session/bundle/inspect-import":
                result = session_portability.preview_import(
                    str(body.get("path") or "").strip(), passphrase=sp_passphrase
                )
            elif normalized_path == "/api/session/bundle/export":
                sp_session = str(body.get("session_id") or "").strip()
                sp_stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
                sp_dir = runtime_paths.data_path("session_bundles")
                # The FILE name is DERIVED data, never the identity. A session id is a logical
                # identity under the native namespace law — native kinds carry colons, and a
                # long-lived home can hold legacy ids with separators or Unicode — so the
                # derived name is a bounded ASCII fragment plus a digest of the full id:
                # distinct sessions never share a file, no id shape can exceed filename
                # limits, and no id can steer the path outside session_bundles. The identity
                # itself rides unchanged inside the bundle and its receipt.
                sp_fragment = re.sub(r"[^A-Za-z0-9._-]+", "_", sp_session).strip("._")[:48] or "session"
                sp_digest = hashlib.sha256(sp_session.encode("utf-8")).hexdigest()[:16]
                sp_out = sp_dir / f"{sp_fragment}-{sp_digest}-{sp_stamp}.voolsession"
                result = session_portability.export_session(sp_session, sp_out, passphrase=sp_passphrase)
            else:
                result = session_portability.import_bundle(
                    str(body.get("path") or "").strip(),
                    passphrase=sp_passphrase,
                    confirm_untrusted=bool(body.get("confirm_untrusted")),
                )
            return apply_runtime_headers(json_response(200, result), runtime)
        except session_portability.PortabilityRefused as exc:
            return apply_runtime_headers(
                json_response(200, {"ok": False, "code": exc.code, "error": exc.message}),
                runtime,
            )

    if normalized_path == "/api/chat/cancel":
        # Cancel one IN-FLIGHT turn (owner-local, loopback). Keyed by (session_id, turn_id) so it
        # never touches a queued or overlapping turn. Idempotent: cancelled | not_found.
        # The comment above is a gate, not a wish: under the documented
        # non-loopback threat model (core/request_trust) a remote peer could
        # otherwise cancel any in-flight turn.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.runtime import host_header_allowed
        from core.web.api.turn_cancel import request_cancel

        def _ph_cancel(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ct = _ph_cancel("content-type").lower()
        if ct and "json" not in ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _ph_cancel("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        unknown = set(body.keys()) - {"session_id", "turn_id"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        cancel_session = str(body.get("session_id") or "").strip()
        cancel_turn = str(body.get("turn_id") or "").strip()
        if not cancel_session or not cancel_turn:
            return apply_runtime_headers(json_response(400, {"error": "missing session_id or turn_id"}), runtime)
        # The stopped turn is recorded FIRST, then cancelled: once the cancel Event is set the
        # worker may seal its cancel notice at once, and the record must already say "stopped".
        # Whatever follows the stop (a reload, the next message, deleting the chat) finds it, and
        # the turn's late finish cannot add or replace it. A turn that is not running records
        # nothing here.
        from core.web.api.runtime import record_stopped_turn

        if record_stopped_turn(cancel_session, cancel_turn) == "already_recorded":
            # The turn's answer was committed before the stop counted (its seal won): it is the
            # turn's record and the page keeps it, so nothing is cancelled.
            return apply_runtime_headers(json_response(200, {"ok": True, "state": "committed"}), runtime)
        state = request_cancel(cancel_session, cancel_turn)
        return apply_runtime_headers(json_response(200, {"ok": True, "state": state}), runtime)

    if normalized_path in {"/api/goal/pause", "/api/goal/resume", "/api/goal/stop", "/api/goal/retry"}:
        # Explicit goal lifecycle controls from the goal card (owner-local, loopback), under
        # the same guards as /api/chat/cancel. The control reaches the in-flight step turn
        # through the existing live-turn cancel owner; no new authority is minted here.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.runtime import host_header_allowed

        def _ph_goal(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        _goal_ct = _ph_goal("content-type").lower()
        if _goal_ct and "json" not in _goal_ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        _goal_origin = _ph_goal("origin").strip()
        if _goal_origin and not host_header_allowed(_goal_origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        _allowed_fields = {"session_id", "goal_id"}
        if normalized_path == "/api/goal/retry":
            _allowed_fields.add("approval_token")
        _unknown = set(body.keys()) - _allowed_fields
        if _unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(_unknown)}"}), runtime)
        _goal_session = str(body.get("session_id") or "").strip()
        if not _goal_session:
            return apply_runtime_headers(json_response(400, {"error": "missing session_id"}), runtime)
        from core.web.api.goal_api import goal_control

        _action = normalized_path.rsplit("/", 1)[-1]
        _status, _payload = goal_control(_action, body, _goal_session, runtime=runtime, owner_local=True)
        return apply_runtime_headers(json_response(_status, _payload), runtime)

    if normalized_path == "/api/chat/followup":
        # A message sent while this chat's task is still working. It never waits behind the task:
        # a stop stops it, a note is attached to it, a plan change is held for a yes/no, and a
        # question comes back as route `answer` for the page to run as a side answer. With no live
        # task the route is `run_now`. Owner-local with the same transport guards as cancel.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        from core.web.api.runtime import host_header_allowed, serve_followup

        def _ph_followup(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ct = _ph_followup("content-type").lower()
        if ct and "json" not in ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _ph_followup("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        unknown = set(body.keys()) - {"session_id", "text", "idempotency_key"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        outcome = serve_followup(
            str(body.get("session_id") or ""),
            str(body.get("text") or ""),
            idempotency_key=str(body.get("idempotency_key") or ""),
        )
        return apply_runtime_headers(json_response(200 if outcome.get("ok") else 400, outcome), runtime)

    if normalized_path == "/api/chat/pin":
        # Pin or unpin one message to a chat (owner-local snapshot). Loopback + the same POST guards.
        # Enforced, not assumed: pin/unpin into any session must not be
        # reachable by a remote peer on a non-loopback bind.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        import json as _json

        from core import message_pins
        from core.web.api.runtime import host_header_allowed

        def _ph(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ct = _ph("content-type").lower()
        if ct and "json" not in ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _ph("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        unknown = set(body.keys()) - {"session_id", "role", "text", "ts", "pin_id", "delete"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        session_id = body.get("session_id")
        if not isinstance(session_id, str) or not session_id.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid session_id"}), runtime)
        session_id = session_id.strip()
        if body.get("delete") is True:
            pin_id = body.get("pin_id")
            if not isinstance(pin_id, str) or not pin_id.strip():
                return apply_runtime_headers(json_response(400, {"error": "pin_id required to unpin"}), runtime)
            removed = message_pins.unpin_message(session_id, pin_id.strip())
            # A8: every pin echo through the product boundary is the gated
            # representation — WITHHELD/ERASED pins never round-trip.
            return apply_runtime_headers(json_response(200, {"ok": removed, "pins": message_pins.list_servable_pins(session_id)}), runtime)
        role = body.get("role", "assistant")
        text = body.get("text", "")
        if role not in ("assistant", "user"):
            return apply_runtime_headers(json_response(400, {"error": "role must be 'assistant' or 'user'"}), runtime)
        if not isinstance(text, str) or not text.strip():
            return apply_runtime_headers(json_response(400, {"error": "text required"}), runtime)
        if len(text) > 40000:
            return apply_runtime_headers(json_response(400, {"error": "text too long"}), runtime)
        ts = body.get("ts", "")
        ok, pin = message_pins.pin_message(session_id, role, text, ts=ts if isinstance(ts, str) else "")
        # A8 pass-002 (T01): the POST echo carries the privacy-gated listing —
        # a WITHHELD/ERASED payload must not bounce straight back out.
        servable_ids = {p.get("id") for p in message_pins.list_servable_pins(session_id)}
        echoed_pin = pin if ok and pin.get("id") in servable_ids else {}
        return apply_runtime_headers(json_response(200 if ok else 400, {"ok": ok, "pin": echoed_pin, "pins": message_pins.list_servable_pins(session_id)}), runtime)

    if normalized_path == "/api/chat/pin-chat":
        # Pin or unpin a whole chat to the top of the sidebar. Same owner-local guards as
        # /api/chat/pin; the write is read back by core.chat_housekeeping before it reports ok.
        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)
        import json as _json

        from core import chat_housekeeping
        from core.web.api.runtime import host_header_allowed

        def _pch(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ct = _pch("content-type").lower()
        if ct and "json" not in ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _pch("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 4096:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        if not isinstance(body, dict):
            return apply_runtime_headers(json_response(400, {"error": "invalid body"}), runtime)
        unknown = set(body.keys()) - {"session_id", "pinned"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        session_id = body.get("session_id")
        if not isinstance(session_id, str) or not session_id.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid session_id"}), runtime)
        if not isinstance(body.get("pinned"), bool):
            return apply_runtime_headers(json_response(400, {"error": "pinned must be true or false"}), runtime)
        result = chat_housekeeping.set_chat_pinned(session_id.strip(), body["pinned"])
        status = 200 if result.ok else (404 if result.error in ("chat_not_found", "chat_deleted") else 400)
        return apply_runtime_headers(json_response(status, {"ok": result.ok, "error": result.error or None, "pinned": bool(result.after.get("pinned")), "changed": result.changed}), runtime)

    if normalized_path in {"/api/model-radar/dismiss", "/api/model-radar/viewed", "/api/model-radar/preferences", "/api/model-radar/try-once"}:
        # One family with the same guard suite as the other owner-local
        # state-changing POSTs. Owner decision FIRST — derived from the real TCP
        # peer (never a body field) and placed ahead of shape work so a non-owner
        # learns nothing about pricing posture before being refused: loopback peer,
        # JSON content-type, same-origin (or no) Origin, bounded body, exact shape.
        # None of these switch models: dismiss/viewed touch notification state,
        # preferences shape future notifications, try-once validates + receipts a
        # ONE-TURN trial whose actual turn still runs the ordinary /api/chat gates.
        import json as _json

        from core import model_radar_service
        from core.model_radar import RadarPreferences
        from core.web.api.runtime import host_header_allowed

        if not is_loopback_host(client_host):
            return apply_runtime_headers(json_response(403, {"ok": False, "error": "owner_local_required"}), runtime)

        def _rh(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        ct = _rh("content-type").lower()
        if ct and "json" not in ct:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _rh("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)
        if not isinstance(body, dict):
            return apply_runtime_headers(json_response(400, {"error": "invalid body"}), runtime)

        if normalized_path == "/api/model-radar/dismiss":
            unknown = set(body.keys()) - {"fingerprint"}
            if unknown:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
            fingerprint = body.get("fingerprint")
            if not isinstance(fingerprint, str) or not fingerprint.strip():
                return apply_runtime_headers(json_response(400, {"error": "missing or invalid fingerprint"}), runtime)
            result = model_radar_service.dismiss(fingerprint.strip(), origin="chat-shell")
            return apply_runtime_headers(
                json_response(200 if result.ok else 404, {"ok": result.ok, "error": result.error or None}), runtime
            )

        if normalized_path == "/api/model-radar/viewed":
            unknown = set(body.keys()) - {"fingerprints"}
            if unknown:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
            fingerprints = body.get("fingerprints")
            if not isinstance(fingerprints, list) or not all(isinstance(f, str) for f in fingerprints):
                return apply_runtime_headers(json_response(400, {"error": "fingerprints must be a list of strings"}), runtime)
            marked = model_radar_service.mark_viewed(fingerprints[:100])
            return apply_runtime_headers(json_response(200, {"ok": True, "marked": marked}), runtime)

        if normalized_path == "/api/model-radar/preferences":
            unknown = set(body.keys()) - {"enabled", "providers", "lane", "required_capabilities", "min_interval_hours"}
            if unknown:
                return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
            try:
                desired = RadarPreferences.from_dict(body)
            except (TypeError, ValueError) as exc:
                return apply_runtime_headers(json_response(400, {"error": f"invalid preferences: {exc}"}), runtime)
            stored = model_radar_service.save_preferences(desired)
            return apply_runtime_headers(json_response(200, {"ok": True, "preferences": stored.to_dict()}), runtime)

        # /api/model-radar/try-once
        unknown = set(body.keys()) - {"fingerprint", "session_id"}
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        fingerprint = body.get("fingerprint")
        session_id = body.get("session_id")
        if not isinstance(fingerprint, str) or not fingerprint.strip() or not isinstance(session_id, str) or not session_id.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid fingerprint/session_id"}), runtime)
        result = model_radar_service.try_once(fingerprint.strip(), session_id=session_id.strip()[:80])
        payload = {"ok": result.ok, "error": result.error or None}
        if result.ok:
            payload.update(
                token=result.token,
                provider_id=result.provider_id,
                model_id=result.model_id,
                display_name=result.display_name,
                expires_at=result.expires_at,
            )
        return apply_runtime_headers(json_response(200 if result.ok else 409, payload), runtime)

    if normalized_path == "/api/chat/session":
        # Sidebar management: set a custom title and/or archive flag for one chat thread. Metadata
        # only — never touches the transcript. Every mutation is bound to the real loopback peer;
        # an allowed Host header alone is not proof of local ownership when the API is exposed.
        # This state-changing POST additionally validates content-type, Origin, body size, and the
        # exact request shape.
        import json as _json

        from core import project_store
        from core.persistent_memory import (
            delete_conversation_session,
            load_session_meta,
            recent_conversation_events,
            set_session_meta,
        )
        from core.web.api.runtime import host_header_allowed

        if not is_loopback_host(client_host):
            return apply_runtime_headers(
                json_response(
                    403,
                    {
                        "error": (
                            "chat lifecycle changes require a local session"
                        )
                    },
                ),
                runtime,
            )

        def _req_header(name: str) -> str:
            for key, value in (headers or {}).items():
                if str(key).lower() == name:
                    return str(value or "")
            return ""

        content_type = _req_header("content-type").lower()
        if content_type and "json" not in content_type:
            return apply_runtime_headers(json_response(415, {"error": "content-type must be application/json"}), runtime)
        origin = _req_header("origin").strip()
        if origin and not host_header_allowed(origin.split("://", 1)[-1]):
            return apply_runtime_headers(json_response(403, {"error": "cross-origin request not allowed"}), runtime)
        try:
            if len(_json.dumps(body)) > 65536:
                return apply_runtime_headers(json_response(413, {"error": "request body too large"}), runtime)
        except (TypeError, ValueError):
            return apply_runtime_headers(json_response(400, {"error": "unserializable body"}), runtime)

        unknown = set(body.keys()) - {
            "session_id",
            "title",
            "archived",
            "emoji",
            "color",
            "delete",
            "operation",
            "new_session_id",
            "through_turn",
            "project_id",
        }
        if unknown:
            return apply_runtime_headers(json_response(400, {"error": f"unknown fields: {sorted(unknown)}"}), runtime)
        session_id = body.get("session_id")
        if not isinstance(session_id, str) or not session_id.strip():
            return apply_runtime_headers(json_response(400, {"error": "missing or invalid session_id"}), runtime)
        session_id = session_id.strip()
        if len(session_id) > 200 or any(ord(ch) < 32 for ch in session_id):
            return apply_runtime_headers(json_response(400, {"error": "invalid session_id"}), runtime)

        if body.get("delete") is True and body.get("operation"):
            return apply_runtime_headers(
                json_response(400, {"error": "delete cannot be combined with operation"}),
                runtime,
            )

        from core.context_namespace import (
            clone_chat_namespace,
            ensure_chat_namespace,
            grant_context_import,
            load_chat_namespace,
            set_chat_namespace_project,
            set_chat_namespace_state,
        )

        session_meta = load_session_meta()
        existing_meta = dict(session_meta.get(session_id) or {})
        has_existing_session = bool(
            session_id in session_meta
            or recent_conversation_events(session_id, limit=1)
        )
        operation = str(body.get("operation") or "").strip().lower()
        if operation:
            allowed_operation_fields = {
                "create": {"session_id", "operation", "project_id"},
                "assign_project": {"session_id", "operation", "project_id"},
                "archive": {"session_id", "operation"},
                "restore": {"session_id", "operation"},
                "delete": {"session_id", "operation"},
                "duplicate": {"session_id", "operation", "new_session_id"},
                "branch": {
                    "session_id",
                    "operation",
                    "new_session_id",
                    "through_turn",
                },
            }
            if operation not in allowed_operation_fields:
                return apply_runtime_headers(
                    json_response(400, {"error": "unsupported operation"}),
                    runtime,
                )
            incompatible = set(body) - allowed_operation_fields[operation]
            if incompatible:
                return apply_runtime_headers(
                    json_response(
                        400,
                        {
                            "error": (
                                f"fields not allowed for {operation}: "
                                f"{sorted(incompatible)}"
                            )
                        },
                    ),
                    runtime,
                )

            if operation == "create":
                if load_chat_namespace(session_id) is not None or has_existing_session:
                    return apply_runtime_headers(
                        json_response(409, {"error": "session already exists"}),
                        runtime,
                    )
                project_id = str(body.get("project_id") or "").strip()
                if (
                    len(project_id) > 200
                    or any(ord(char) < 32 for char in project_id)
                ):
                    return apply_runtime_headers(
                        json_response(400, {"error": "invalid project_id"}),
                        runtime,
                    )
                if project_id and project_store.get_project(project_id) is None:
                    return apply_runtime_headers(
                        json_response(404, {"error": "unknown project_id"}),
                        runtime,
                    )
                namespace = ensure_chat_namespace(
                    session_id,
                    project_id=project_id,
                    grant_confirmed_profile=True,
                )
                if project_id:
                    grant_context_import(
                        session_id,
                        scope="project",
                        source_id=f"project:{project_id}",
                        source_project_id=project_id,
                    )
                    set_session_meta(session_id, project_id=project_id)
                return apply_runtime_headers(
                    json_response(
                        201,
                        {
                            "session_id": namespace.chat_id,
                            "lifecycle_state": namespace.lifecycle_state,
                            "project_id": namespace.project_id,
                        },
                    ),
                    runtime,
                )

            namespace = load_chat_namespace(session_id)
            if namespace is None:
                if not has_existing_session:
                    return apply_runtime_headers(
                        json_response(404, {"error": "session not found"}),
                        runtime,
                    )
                namespace = ensure_chat_namespace(
                    session_id,
                    project_id=str(existing_meta.get("project_id") or "").strip(),
                    grant_confirmed_profile=True,
                )

            if operation == "assign_project":
                project_id = str(body.get("project_id") or "").strip()
                if (
                    len(project_id) > 200
                    or any(ord(char) < 32 for char in project_id)
                ):
                    return apply_runtime_headers(
                        json_response(
                            400,
                            {"error": "invalid project_id"},
                        ),
                        runtime,
                    )
                if project_id and project_store.get_project(project_id) is None:
                    return apply_runtime_headers(
                        json_response(404, {"error": "unknown project_id"}),
                        runtime,
                    )
                try:
                    updated_namespace = set_chat_namespace_project(
                        session_id,
                        project_id,
                    )
                except ValueError as exc:
                    return apply_runtime_headers(
                        json_response(409, {"error": str(exc)}),
                        runtime,
                    )
                if project_id:
                    grant_context_import(
                        session_id,
                        scope="project",
                        source_id=f"project:{project_id}",
                        source_project_id=project_id,
                    )
                set_session_meta(session_id, project_id=project_id)
                return apply_runtime_headers(
                    json_response(
                        200,
                        {
                            "session_id": session_id,
                            "project_id": updated_namespace.project_id,
                        },
                    ),
                    runtime,
                )

            if operation in {"archive", "restore", "delete"}:
                if operation != "restore":
                    from core.web.api.browser_api import before_chat_end

                    refusal = before_chat_end(session_id, locale=request_ui_locale(headers))
                    if refusal is not None:
                        return apply_runtime_headers(refusal, runtime)
                state = {
                    "archive": "archived",
                    "restore": "active",
                    "delete": "deleted",
                }[operation]
                try:
                    updated_namespace = set_chat_namespace_state(
                        session_id,
                        state,
                    )
                except ValueError as exc:
                    return apply_runtime_headers(
                        json_response(409, {"error": str(exc)}),
                        runtime,
                    )
                if operation in {"archive", "restore"}:
                    set_session_meta(
                        session_id,
                        archived=operation == "archive",
                    )
                else:
                    deleted = delete_conversation_session(session_id)
                    from core.disclosure.wire import close_chat as close_disclosure_chat

                    close_disclosure_chat(session_id)
                    _erase_session_attachments(session_id)
                    from core import message_pins

                    message_pins.drop_session_pins(session_id)
                    # A deleted chat takes its standing authority with it (same law as the
                    # chat-delete route): grants bound to this session are revoked server-side,
                    # with the durable-mirror failure surfaced as a warning instead of a crash.
                    authority_warning = ""
                    try:
                        from core.mode_permission_policy import (
                            revoke_chat_workspace_authority,
                            revoke_session_bypass_grants,
                        )

                        revoke_session_bypass_grants(session_id)
                        revoke_chat_workspace_authority(session_id)
                    except Exception as exc:
                        authority_warning = (
                            "chat deleted, but its bypass revocation could not be recorded durably "
                            f"({exc}); if the app restarts before storage is fixed, revoke bypass again"
                        )
                    # Routing telemetry is part of erasure now: verify it actually went
                    # (idempotent retry of the purge the deletion owner already ran) and say
                    # so when it did not — the response must not claim complete erasure with
                    # routing rows still on disk.
                    telemetry_warning = _routing_telemetry_delete_warning(session_id)
                    warnings = [w for w in (authority_warning, telemetry_warning) if w]
                    return apply_runtime_headers(
                        json_response(
                            200,
                            {
                                "session_id": session_id,
                                "deleted": bool(deleted),
                                "lifecycle_state": (
                                    updated_namespace.lifecycle_state
                                ),
                                **({"warning": "; ".join(warnings)} if warnings else {}),
                            },
                        ),
                        runtime,
                    )
                return apply_runtime_headers(
                    json_response(
                        200,
                        {
                            "session_id": session_id,
                            "lifecycle_state": (
                                updated_namespace.lifecycle_state
                            ),
                        },
                    ),
                    runtime,
                )

            new_session_id = body.get("new_session_id")
            if (
                not isinstance(new_session_id, str)
                or not new_session_id.strip()
            ):
                return apply_runtime_headers(
                    json_response(
                        400,
                        {"error": "missing or invalid new_session_id"},
                    ),
                    runtime,
                )
            new_session_id = new_session_id.strip()
            if (
                len(new_session_id) > 200
                or any(ord(char) < 32 for char in new_session_id)
            ):
                return apply_runtime_headers(
                    json_response(400, {"error": "invalid new_session_id"}),
                    runtime,
                )
            through_turn = None
            if operation == "branch":
                candidate_turn = body.get("through_turn")
                if (
                    isinstance(candidate_turn, bool)
                    or not isinstance(candidate_turn, int)
                    or candidate_turn < 0
                ):
                    return apply_runtime_headers(
                        json_response(
                            400,
                            {"error": "branch requires through_turn >= 0"},
                        ),
                        runtime,
                    )
                through_turn = candidate_turn
            try:
                cloned = clone_chat_namespace(
                    session_id,
                    new_session_id,
                    through_turn=through_turn,
                )
            except ValueError as exc:
                # A deleted chat, a private chat nothing was saved of, or a taken target id.
                return apply_runtime_headers(
                    json_response(409, {"error": str(exc)}),
                    runtime,
                )
            if cloned.project_id:
                set_session_meta(
                    cloned.chat_id,
                    project_id=cloned.project_id,
                )
            from core.active_context_capsule import rebuild_shadow_capsule

            capsule = rebuild_shadow_capsule(cloned.chat_id)
            return apply_runtime_headers(
                json_response(
                    201,
                    {
                        "session_id": cloned.chat_id,
                        "lifecycle_state": cloned.lifecycle_state,
                        "project_id": cloned.project_id,
                        "parent_chat_id": cloned.parent_chat_id,
                        "through_turn": cloned.branch_turn,
                        "capsule_version": (
                            capsule.version_id if capsule is not None else "none"
                        ),
                    },
                ),
                runtime,
            )

        # Permanent delete preserves a namespace tombstone while dropping transcript, learned
        # memory, summaries, metadata, and pins. Missing sessions retain the historical idempotent
        # response rather than creating a namespace solely to delete it.
        if body.get("delete") is True:
            from core.web.api.browser_api import before_chat_end

            refusal = before_chat_end(session_id, locale=request_ui_locale(headers))
            if refusal is not None:
                return apply_runtime_headers(refusal, runtime)
            namespace = load_chat_namespace(session_id)
            if namespace is None and has_existing_session:
                namespace = ensure_chat_namespace(
                    session_id,
                    project_id=str(existing_meta.get("project_id") or "").strip(),
                    grant_confirmed_profile=True,
                )
            if namespace is not None and namespace.lifecycle_state != "deleted":
                set_chat_namespace_state(session_id, "deleted")
            deleted = delete_conversation_session(session_id)
            from core.disclosure.wire import close_chat as close_disclosure_chat

            close_disclosure_chat(session_id)
            _erase_session_attachments(session_id)
            from core import message_pins

            message_pins.drop_session_pins(session_id)
            # A deleted chat takes its standing authority with it: every bypass grant bound to
            # this session (including an until-off chat grant) and the chat's workspace approval
            # are revoked server-side, so no stale page or restored token can act for a chat that
            # no longer exists.
            authority_warning = ""
            try:
                from core.mode_permission_policy import (
                    revoke_chat_workspace_authority,
                    revoke_session_bypass_grants,
                )

                revoke_session_bypass_grants(session_id)
                revoke_chat_workspace_authority(session_id)
            except Exception as exc:
                # The in-memory revocation happened; the durable mirror write failed, so an
                # until-off grant CAN return with the profile after a restart. Deleting the chat
                # still succeeds -- the answer says what did not.
                authority_warning = (
                    "chat deleted, but its bypass revocation could not be recorded durably "
                    f"({exc}); if the app restarts before storage is fixed, revoke bypass again"
                )
            # Same law as the lifecycle route: the deletion response must not claim complete
            # erasure while the chat's routing telemetry is still on disk.
            telemetry_warning = _routing_telemetry_delete_warning(session_id)
            warnings = [w for w in (authority_warning, telemetry_warning) if w]
            return apply_runtime_headers(
                json_response(
                    200,
                    {
                        "session_id": session_id,
                        "deleted": bool(deleted),
                        "lifecycle_state": (
                            "deleted" if namespace is not None else "missing"
                        ),
                        **({"warning": "; ".join(warnings)} if warnings else {}),
                    },
                ),
                runtime,
            )

        _missing = object()
        title = body.get("title", _missing)
        archived = body.get("archived", _missing)
        project = body.get("project_id", _missing)
        emoji = body.get("emoji", _missing)
        color = body.get("color", _missing)
        if title is _missing and archived is _missing and project is _missing and emoji is _missing and color is _missing:
            return apply_runtime_headers(json_response(400, {"error": "no supported change (title, archived, project_id, emoji, or color required)"}), runtime)
        title_arg = None
        if title is not _missing:
            if not isinstance(title, str):
                return apply_runtime_headers(json_response(400, {"error": "title must be a string"}), runtime)
            if any(ord(ch) < 32 for ch in title):  # control chars incl. newlines/tabs
                return apply_runtime_headers(json_response(400, {"error": "title contains control characters"}), runtime)
            if len(title) > 200:
                return apply_runtime_headers(json_response(400, {"error": "title too long"}), runtime)
            title_arg = title  # blank/whitespace clears the override in set_session_meta
        archived_arg = None
        if archived is not _missing:
            if not isinstance(archived, bool):
                return apply_runtime_headers(json_response(400, {"error": "archived must be a boolean"}), runtime)
            archived_arg = archived
        project_arg = None
        if project is not _missing:
            if not isinstance(project, str):
                return apply_runtime_headers(json_response(400, {"error": "project_id must be a string"}), runtime)
            project_arg = project.strip()  # blank -> unbind
            if project_arg and project_store.get_project(project_arg) is None:
                return apply_runtime_headers(json_response(404, {"error": "unknown project_id"}), runtime)
        emoji_arg = None
        if emoji is not _missing:
            if not isinstance(emoji, str):
                return apply_runtime_headers(json_response(400, {"error": "emoji must be a string"}), runtime)
            if any(ord(ch) < 32 for ch in emoji):  # control chars incl. newlines/tabs
                return apply_runtime_headers(json_response(400, {"error": "emoji contains control characters"}), runtime)
            if len(emoji) > 32:  # generous ceiling; set_session_meta trims to a couple of code points
                return apply_runtime_headers(json_response(400, {"error": "emoji too long"}), runtime)
            emoji_arg = emoji  # blank clears the marker in set_session_meta
        color_arg = None
        if color is not _missing:
            if not isinstance(color, str):
                return apply_runtime_headers(json_response(400, {"error": "color must be a string"}), runtime)
            if len(color) > 16:
                return apply_runtime_headers(json_response(400, {"error": "color too long"}), runtime)
            color_arg = color  # blank/invalid clears the accent in set_session_meta (strict #rrggbb)

        # Title/archive/emoji act on an existing chat; a project may be bound to a brand-new chat (picked
        # at New-Chat time, before its first message), so binding does not require a prior transcript.
        binding_project = project is not _missing
        if not binding_project and not has_existing_session:
            return apply_runtime_headers(json_response(404, {"error": "session not found"}), runtime)
        namespace = load_chat_namespace(session_id)
        if namespace is None:
            namespace = ensure_chat_namespace(
                session_id,
                project_id=(
                    project_arg
                    if binding_project
                    else str(existing_meta.get("project_id") or "").strip()
                ),
                grant_confirmed_profile=True,
            )
        if namespace.lifecycle_state == "deleted":
            return apply_runtime_headers(
                json_response(409, {"error": "deleted chat namespaces cannot be changed"}),
                runtime,
            )
        if archived_arg is True:
            from core.web.api.browser_api import before_chat_end

            refusal = before_chat_end(session_id, locale=request_ui_locale(headers))
            if refusal is not None:
                return apply_runtime_headers(refusal, runtime)
        try:
            # Restore before assigning a project; archive after assignment. This keeps project
            # mutation restricted to active namespaces while supporting one atomic metadata POST.
            if archived_arg is False and namespace.lifecycle_state == "archived":
                namespace = set_chat_namespace_state(session_id, "active")
            if binding_project:
                namespace = set_chat_namespace_project(session_id, project_arg)
                if project_arg:
                    grant_context_import(
                        session_id,
                        scope="project",
                        source_id=f"project:{project_arg}",
                        source_project_id=project_arg,
                    )
            if archived_arg is True and namespace.lifecycle_state == "active":
                namespace = set_chat_namespace_state(session_id, "archived")
        except ValueError as exc:
            return apply_runtime_headers(
                json_response(409, {"error": str(exc)}),
                runtime,
            )
        updated = set_session_meta(session_id, title=title_arg, archived=archived_arg, project_id=project_arg, emoji=emoji_arg, color=color_arg)
        return apply_runtime_headers(json_response(200, {"session_id": session_id, "meta": updated}), runtime)

    if normalized_path in {"/api/null", "/v1/null"}:
        uri_str = str(body.get("uri") or "").strip()
        prompt = str(body.get("prompt") or body.get("task") or "").strip()
        if not uri_str:
            return apply_runtime_headers(json_response(400, {"error": "missing 'uri' field"}), runtime)
        try:
            from core.null_protocol import NullResponse, parse_null_uri
        except Exception as exc:
            return apply_runtime_headers(json_response(400, {"error": str(exc)}), runtime)

        # When remote dial is opted in, resolve the .null name carried by the URI
        # (the service segment) so the quote shows the REAL recipient wallet (the
        # on-chain owner) instead of the default. A resolution miss or any error
        # leaves recipient + record unset and the path behaves as before.
        from core import policy_engine

        null_record = None
        recipient_wallet = "stub-wallet"
        # Owner resolution does a live on-chain read, so it ONLY runs when remote
        # dial is opted in — with the flag off this route stays fully local (no
        # network), byte-identical to before this feature.
        if policy_engine.null_dial_enabled():
            resolve_domain = resolve_null_domain_provider
            if resolve_domain is None:
                from core.null_resolver import resolve_null_domain as resolve_domain
            try:
                parsed_uri = parse_null_uri(uri_str)
                null_record = resolve_domain(parsed_uri.service)
                if null_record is not None and getattr(null_record, "owner", ""):
                    recipient_wallet = null_record.owner
            except Exception:
                null_record = None

        try:
            from core.null_protocol import resolve_null_request
            null_req = resolve_null_request(uri_str, recipient_wallet=recipient_wallet)
        except Exception as exc:
            return apply_runtime_headers(json_response(400, {"error": str(exc)}), runtime)
        task_text = prompt or null_req.uri.path or null_req.uri.service

        # Remote dial is opt-in and off by default. When enabled and the resolved
        # record carries a safe x402 endpoint, reach the named agent; otherwise
        # fall through to the unchanged local run.
        dial_result = None
        try:
            if policy_engine.null_dial_enabled() and null_record is not None:
                dial_fn = try_dial_provider
                if dial_fn is None:
                    from core.null_dial import try_dial as dial_fn
                dial_result = dial_fn(
                    uri_str,
                    task_text,
                    record=null_record,
                    wallet=None,
                    allow_spend=False,
                )
        except Exception:
            dial_result = None

        if dial_result is not None:
            null_resp = NullResponse(
                session_id=null_req.session_id,
                service=null_req.uri.service,
                path=null_req.uri.path,
                result=dial_result,
            )
            dial_payload: dict[str, Any] = {
                "session_id": null_resp.session_id,
                "service":    null_resp.service,
                "path":       null_resp.path,
                "result":     null_resp.result,
                "receipt_id": None,
                "zk_proof":   null_resp.zk_proof,
                "dialed":     True,
                "quote": {
                    "amount_usdc":      null_req.quote.amount_usdc,
                    "recipient_wallet": null_req.quote.recipient_wallet,
                } if null_req.quote else None,
            }
            return apply_runtime_headers(json_response(200, dial_payload), runtime)

        try:
            null_result = run_agent_provider(
                runtime,
                task_text,
                session_id=null_req.session_id,
                source_context={
                    "surface": "null_protocol",
                    "null_uri": uri_str,
                    "service": null_req.uri.service,
                    OWNER_LOCAL_KEY: is_loopback_host(client_host),
                },
                workspace_root_provider=workspace_root_provider,
            )
        except Exception as exc:
            return apply_runtime_headers(json_response(500, {"error": safe_error_text(exc)}), runtime)
        # A7 W5 (S12 family): the local fallback serves the FINALIZED answer
        # bytes — the same committed truth every other surface consumes — and
        # the work receipt references the finalized content identity, never raw
        # unfinalized text (M18-class at transport scale).
        null_commit = (
            null_result.get("vool_response_commit")
            if isinstance(null_result.get("vool_response_commit"), dict)
            else None
        )
        if null_commit is None:
            # A-1/R-5: admit BEFORE finalize — the null fallback previously
            # finalized with sr='', evading NO_ADMISSION_ROW enforcement.
            from core.semantic.semantic_result_seam import (
                admit_semantic_result,
                reset_admission,
            )

            reset_admission()
            admit_semantic_result(dict(null_result or {}))
            from core.finalization import finalize_answer

            # Imported under its own name here: the late import of the same alias further down
            # this function made the name local to the whole function, so this earlier use raised
            # UnboundLocalError on every NULL-protocol local fallback.
            from core.response_provenance import strip_provenance_footer as _strip_null_footer

            null_commit = finalize_answer(
                turn_id=str(null_req.session_id or ""),
                canonical_content=_strip_null_footer(str(null_result.get("response") or "")),
                source_context={"surface": "null_protocol"},
                display_metadata={"route": "null_protocol_local"},
            )
        response_text = str(null_commit.get("canonical_content") or "")
        null_receipt = None
        try:
            import os

            from core.web0_work_receipt import issue_work_receipt
            null_receipt = issue_work_receipt(
                task_id=null_req.session_id,
                result=null_commit.get("content_hash") or response_text or task_text,
                worker_id=str(os.environ.get("VOOL_WORKER_ID") or "vool"),
            )
        except Exception:
            pass
        null_resp = NullResponse(
            session_id=null_req.session_id,
            service=null_req.uri.service,
            path=null_req.uri.path,
            result=response_text,
            receipt_id=null_receipt.receipt_id if null_receipt else None,
        )
        null_payload: dict[str, Any] = {
            "session_id": null_resp.session_id,
            "service":    null_resp.service,
            "path":       null_resp.path,
            "result":     null_resp.result,
            "receipt_id": null_resp.receipt_id,
            "zk_proof":   null_resp.zk_proof,
            "vool_response_commit": null_commit,
            "quote": {
                "amount_usdc":      null_req.quote.amount_usdc,
                "recipient_wallet": null_req.quote.recipient_wallet,
            } if null_req.quote else None,
        }
        return apply_runtime_headers(json_response(200, null_payload), runtime)

    if normalized_path == "/gate/unlock":
        from core.product_edition import edition_allows

        web0_ok, web0_reason = edition_allows("web0")
        if not web0_ok:
            return apply_runtime_headers(
                json_response(404, {"error": "not_found", "reason": web0_reason}), runtime
            )
        from core.web0_gated_html import VoolGateHandler, gate_cors_headers
        from core.web0_tools import web0_gate_key_store

        result = VoolGateHandler(web0_gate_key_store()).handle(body)
        status = 200 if "aes_key" in result else 403
        if result.get("error") in {"missing_fields", "invalid_wallet_pubkey", "invalid_nonce"}:
            status = 400
        return apply_runtime_headers(json_response(status, result, headers=gate_cors_headers()), runtime)

    if normalized_path in {"/api/chat", "/v1/chat/completions"}:
        messages = list(body.get("messages", []) or [])
        client_history = normalize_chat_history_provider(messages)
        user_text = extract_user_message_provider(messages)
        if not user_text:
            return apply_runtime_headers(json_response(400, {"error": "no user message found"}), runtime)
        # Keep a long ordinary message's exact document bytes. Transport scaffolding still
        # uses the existing normalized request, and empty messages retain their existing refusal.
        from core.chat_attachments import DOCUMENT_THRESHOLD_CHARS

        for _message in reversed(messages):
            if not isinstance(_message, dict) or str(_message.get("role") or "").strip().lower() != "user":
                continue
            _raw_text = _message.get("content")
            if (isinstance(_raw_text, str) and len(_raw_text) >= DOCUMENT_THRESHOLD_CHARS
                    and _raw_text.strip() == user_text):
                user_text = _raw_text
            break

        model = body.get("model", model_name)
        stream = body.get("stream", False)
        # Served on the typed `vool_event` channel (A7 W4 leaves no other lawful carrier), so it
        # shares the /v1 guard below: extra lines would corrupt the OpenAI SSE transcript.
        include_runtime_events = bool(
            body.get("stream_runtime_events") or body.get("include_runtime_events")
        ) and not normalized_path.startswith("/v1/")
        # Typed live-status channel for the /chat UI (dedicated `vool_event` NDJSON lines).
        # Never on the OpenAI /v1 path, where extra lines would corrupt the SSE transcript.
        emit_task_events = bool(body.get("stream_task_events")) and not normalized_path.startswith("/v1/")
        # Strip caller-forgeable policy fields before deriving any request trust. Surface labels are
        # retained for routing/compatibility, but never grant owner or context privileges.
        inbound_source_context = strip_reserved_trust_keys(
            _inbound_source_context(body)
        )
        resolved_surface = (
            str(
                inbound_source_context.get("surface")
                or body.get("surface")
                or "api"
            ).strip()
            or "api"
        )
        owner_local = (
            is_loopback_host(client_host)
            and resolved_surface != "channel"
        )
        # Desktop is UI provenance, not a worker/model execution surface.
        # Overwrite the inbound marker here: it grants nothing without the actual
        # owner-local peer and must never be inherited from a relayed request.
        desktop_ui_request = resolved_surface == "desktop" and owner_local
        if resolved_surface == "desktop":
            resolved_surface = "api"
        session_id = stable_openclaw_session_id_provider(
            body=body,
            history=client_history,
            headers=headers,
            # Canonical chat ids are local resume handles. A remotely reachable
            # API may create/reuse its own hashed id, but cannot select an
            # existing desktop namespace by presenting a guessed canonical id.
            allow_canonical_resume=owner_local,
        )
        from core.chat_import.store import context_pending

        if context_pending(session_id):
            from core.i18n import catalog_for

            return apply_runtime_headers(json_response(409, {
                "error": "import_context_incomplete",
                "detail": catalog_for(request_ui_locale(headers)).text("chatimport.error.incomplete"),
            }), runtime)
        # Private chat (core.private_chat), decided at the door before anything below can record the
        # turn: a chat already private, or a message turning it on, makes this whole request private.
        from core.private_chat import observe_private_door

        observe_private_door(
            user_text,
            session_id=session_id,
            source_context=inbound_source_context,
            page_believes_private=body.get("private_chat") is True,
        )
        # ---- One slot per chat, server-enforced -------------------------------------------
        # The queue's "busy decides run-now vs enqueue" law used to live only in the page's own
        # buckets, so a second tab with the same chat open could start a SECOND concurrent turn
        # on the same session -- the durable queue was bypassed entirely and "exactly once, in
        # order" had no meaning across tabs. The live-turn registry is the slot's truth; a
        # turn POST that loses the race is refused with a typed 409 the page reroutes into the
        # queue. Two exemptions are the contract, not accidents: the agent brake stays usable
        # at every moment (stopping work must never wait for an idle chat), and non-owner-local
        # callers keep their existing remote API semantics -- the queue door they would need is
        # loopback-only anyway. Checked before anything is spent (attachments, modes, gates).
        # The precheck is claim-aware: a queued dispatch presenting its OWN claim's
        # queue_item_id passes (the atomic gate below consumes the claim) -- a session's
        # reservation must never reject the very dispatch it was taken for. It stands AFTER the
        # private-door observation above on purpose: a message that turns privacy on must make
        # the chat private even when this slot refusal reroutes it into the queue, so the
        # queued item keeps its unsaved contract.
        from core.vool_agent_brake import is_brake_command

        # A question the SERVER confirms is asked beside a live task (0.7.2's side-answer lane,
        # core.followup_continuity) is answered beside it: it is not an ordinary turn, takes no
        # slot and never competes with the task. Confirmed exactly as the lane below confirms it
        # -- a caller-forged side_answer marker with no live task is NOT exempt (it is refused or
        # runs as the ordinary turn it is, per test_a_forged_side_answer_marker_is_dropped).
        _side_answer = False
        if owner_local and str(body.get("followup_mode") or "").strip() == "side_answer":
            from core import followup_continuity as _fc_precheck

            _side_answer = _fc_precheck.task_snapshot(session_id) is not None

        # Who is refused, and who waits. The typed refusal is for a caller that can act on it:
        # the chat page declares it (``on_busy: "refuse"``) because it reroutes a refused send
        # into the durable queue, and a queued dispatch (it presents a ``queue_item_id``) is the
        # queue's own law. Every other caller -- a script on this machine, the school page, an
        # agent team's runner, a remote client -- keeps the session gate's contract: its turn
        # waits behind the running one and then runs once. It never overtakes, so the slot law
        # holds for it too; it only never sees a refusal it was not written to handle.
        _refuse_when_busy = owner_local and (
            str(body.get("on_busy") or "").strip() == "refuse" or bool(str(body.get("queue_item_id") or "").strip())
        )
        # The brake never waits for an idle chat and never takes the slot: it is answered by the
        # grounded lane below, beside whatever turn is running.
        _brake = owner_local and is_brake_command(user_text)

        if _refuse_when_busy and not _side_answer and not _brake:
            from core.runtime_continuity import chat_admission_free_for

            if not chat_admission_free_for(
                session_id, queue_item_id=str(body.get("queue_item_id") or "").strip()[:200]
            ):
                return apply_runtime_headers(
                    json_response(
                        409,
                        {
                            "error": "chat_turn_active",
                            "detail": "This chat is already running a turn. The message was not started.",
                        },
                    ),
                    runtime,
                )
        # "continue" after a typed "pause": the task the user set aside is what they mean, so its
        # own request runs again (and resumes from its checkpoint where one was kept). In-process
        # and owner-local, like the pause that recorded it; with nothing paused this is a no-op.
        if owner_local and not _side_answer and not _brake:
            from core import followup_continuity as _fc_parked

            _parked_request = _fc_parked.take_parked_request(session_id, user_text)
            if _parked_request:
                user_text = _parked_request
        history = _augment_history_from_session_log(
            client_history,
            session_id=session_id,
            user_text=user_text,
        )
        # The browser re-sends every earlier message as typed. A PIN, card number or password in
        # one is masked here, after the chat id is derived, so no later lane, prompt or record of
        # this turn carries it; the current message still reaches secret intake as typed.
        from core.secret_redaction import redacted_copy

        client_history = redacted_copy(client_history)
        history = redacted_copy(history)
        # The page re-sends the messages that carried a word this chat has since forgotten: they are
        # dropped here, as the prompt drops them, so no record of this turn writes the words back.
        from core.web.api.runtime import history_without_forgotten_words

        client_history = history_without_forgotten_words(
            client_history, chat_id=session_id, current_user_text=user_text
        )
        history = history_without_forgotten_words(history, chat_id=session_id, current_user_text=user_text)
        # The client sends a per-turn id it also uses to cancel; stamp it so stream_agent_with_events
        # registers a cancel Event under (session_id, turn_id) for this turn.
        # A caller that sends no turn id (a script, a bridge, a phone plug) still sends ONE turn, and
        # its execution record, its approval prompts and this door's final honesty check must all name
        # it the same way, so the request id this door already minted stands in. Measured on 1cbf433:
        # with no turn id an Auto write recorded itself under the runtime's own turn id, the final
        # check read the turn by request id, found no write, and the person got a bare HTTP 500 after
        # the file was written; a Manual prompt stored with no task could never be allowed.
        _client_turn = str(body.get("turn_id") or "").strip()[:80]
        _request_turn = str(request_id or "").strip()
        if not _client_turn and len(_request_turn) > 80:
            # A request id may be longer than a turn id holds. Cut short, two ids sharing their
            # first 80 characters would become ONE task: one's grants, cancel and follow-ups
            # landing on the other. A digest keeps every distinct id distinct.
            _request_turn = "rq-" + hashlib.sha256(_request_turn.encode("utf-8")).hexdigest()[:40]
        # An approved resume that sends no turn id is still the turn that asked: the approval names
        # it. With the request id standing in, the resume (a new request) was a different task, so
        # the allowed approval could never be spent and the same write was asked again (CI #681:
        # the code-task and builder served journeys).
        # Only the approval's own identity moves: the turn's record and final check stay on this
        # request's id, which is what they read.
        inbound_source_context.pop("approval_turn_id", None)
        _approval_turn = "" if _client_turn else _turn_named_by_approval(session_id, body.get("approval_token"))
        if _approval_turn:
            inbound_source_context["approval_turn_id"] = _approval_turn
        inbound_source_context["cancel_turn_id"] = _client_turn or _request_turn
        # A question asked while a task runs in this chat is answered beside it, not after it. The
        # side-answer marker is server-owned: a caller-sent copy is always dropped, and the page's
        # request for one is honoured only while this chat really has a live task (owner-local).
        from core import followup_continuity as _followups

        inbound_source_context.pop(_followups.SIDE_ANSWER_CONTEXT_KEY, None)
        inbound_source_context.pop(_followups.SIDE_ANSWER_SNAPSHOT_KEY, None)
        inbound_source_context.pop(_followups.FOLLOWUP_NOTES_CONTEXT_KEY, None)
        inbound_source_context.pop(_followups.FOLLOWUP_OF_REQUEST_KEY, None)
        if owner_local and str(body.get("followup_mode") or "").strip() == "side_answer":
            _active_snapshot = _followups.task_snapshot(session_id)
            if _active_snapshot is not None:
                inbound_source_context[_followups.SIDE_ANSWER_CONTEXT_KEY] = True
                inbound_source_context[_followups.SIDE_ANSWER_SNAPSHOT_KEY] = _active_snapshot
                # The side answer's transcript row says which turn it was asked inside.
                inbound_source_context[_followups.FOLLOWUP_OF_REQUEST_KEY] = str(
                    _active_snapshot.get("request_id") or ""
                )
        requested_workspace = str(
            body.get("workspace")
            or body.get("workspace_root")
            or body.get("cwd")
            or body.get("projectRoot")
            or inbound_source_context.get("workspace")
            or inbound_source_context.get("workspace_root")
            or inbound_source_context.get("cwd")
            or inbound_source_context.get("projectRoot")
            or ""
        ).strip()
        default_workspace = workspace_root_provider()
        # A chat bound to a project operates in that project's folder — this is what isolates one
        # project's files from another's. The server owns this binding (session meta), so it can't be
        # forged from the body; an explicit caller-sent workspace still wins for programmatic callers.
        from core import project_store
        from core.context_namespace import (
            ensure_chat_namespace,
            load_chat_namespace,
        )
        from core.persistent_memory import load_session_meta

        existing_namespace = load_chat_namespace(session_id)
        persisted_project_id = str(
            (load_session_meta().get(session_id) or {}).get("project_id") or ""
        ).strip()
        namespace_project_id = (
            existing_namespace.project_id
            if existing_namespace is not None
            else persisted_project_id
        )
        council_disclosure_scope = None
        if _header_value(headers, "x-vool-council-dispatch"):
            from core.council.api import disclosure_scope
            council_disclosure_scope = disclosure_scope(
                _header_value(headers, "x-vool-council-dispatch"),
                owner_local=is_loopback_host(client_host),
            )
            if council_disclosure_scope is None:
                return apply_runtime_headers(json_response(409, {"error": "The Council run closed. Nothing was sent."}), runtime)
            try:
                council_disclosure_scope.verify()
            except (RuntimeError, ValueError) as exc:
                return apply_runtime_headers(json_response(409, {"error": str(exc)}), runtime)
            namespace_project_id = council_disclosure_scope.project_id
            requested_workspace = council_disclosure_scope.workspace
        context_namespace = ensure_chat_namespace(
            session_id,
            project_id=namespace_project_id,
            grant_confirmed_profile=owner_local,
        )
        if context_namespace.lifecycle_state != "active":
            return apply_runtime_headers(
                json_response(
                    409,
                    {
                        "error": (
                            "chat is not active; restore it before sending messages"
                        ),
                        "lifecycle_state": (
                            context_namespace.lifecycle_state
                        ),
                    },
                ),
                runtime,
            )
        bound_project_id = context_namespace.project_id
        words_status = ""
        # A chat that names the person's own project folder in words gets bound to it here, so
        # this turn and every later one work in that folder instead of the empty default
        # workspace. Owner-local turns only; a remote channel turn never binds. Binding follows
        # the project endpoints' own path and authority (core.workspace_from_words), gives the
        # workspace only -- writes keep their approval cards -- and says once, in plain words,
        # which folder VOOL is working in (the notice rides this request's stream).
        if owner_local and not requested_workspace and not bound_project_id:
            try:
                from core.workspace_from_words import apply_workspace_words_binding

                words_binding = apply_workspace_words_binding(
                    session_id,
                    user_text,
                    home=str(_Path.home()),
                    owner_local=True,
                )
            except Exception:
                words_binding = None
            if isinstance(words_binding, dict):
                words_status = str(words_binding.get("status") or "")
                if words_binding.get("bound"):
                    bound_project_id = str(words_binding.get("project_id") or "").strip()
                notice = str(words_binding.get("notice") or "").strip()
                if notice:
                    _WORKSPACE_WORDS_NOTICE.set(notice)
        project_workspace = (
            project_store.project_root(bound_project_id) or ""
            if bound_project_id and not requested_workspace
            else ""
        )
        if (
            not requested_workspace
            and not bound_project_id
            and owner_local
            # The words resolver above decides first. When it refused a folder or found several,
            # its plain notice stands and nothing is bound; only when it saw no work ask, or found
            # no folder, may a registered project or an exactly-named project folder bind here.
            and words_status in {"", "no_ask", "none"}
        ):
            # A chat bound to no project that NAMES one ("plan.py in the garden planner project")
            # is bound to it here, so this turn and every follow-up work in that folder. Measured
            # on 1cbf433: the turn ran in the default workspace and answered "There is no file at
            # plan.py". A bound chat is never moved: project folders isolate chats from each other.
            from core.named_project_binding import bind_chat_to_named_project

            try:
                named = bind_chat_to_named_project(session_id, user_text)
            except Exception:
                logging.getLogger("vool.api").exception("named project binding failed (session=%s)", session_id)
                named = None
            if named:
                bound_project_id = str(named["project_id"])
                project_workspace = str(named["root"])
                if words_status == "none":
                    # The resolver's "couldn't find a folder" line would now be wrong.
                    _WORKSPACE_WORDS_NOTICE.set(f"I'm working in your {named['name']} folder now.")
        effective_workspace = requested_workspace or project_workspace or default_workspace
        workspace_binding = (
            "explicit"
            if requested_workspace
            else ("project" if project_workspace else "default")
        )
        # Owner-local trust is derived from the real TCP peer (loopback == the owner's own
        # session), never from the caller-supplied surface. A channel surface is remote by
        # definition, so it is never owner-local even over loopback. Privileged gates (cloud
        # spend policy, brake) read this stamped flag, not `surface`.
        # DECLARED INGRESS GUARANTEE — this dispatch is one of the two lanes named by the
        # canonical KAS→VOOL channel ingress contract
        # (core/channel_gateway.process_channel_request). For surface="channel" callers it
        # enforces the same deny-only remote stamp the gateway applies at ingress; external
        # bridges using this lane (telegram_chat_bridge) are declared shims to THIS contract,
        # not independent execution authorities. A7 alone mints finalization identity.
        source_context = {
            # The transcript row of this turn is written at the response-commit boundary (the
            # seal, or the request-end flush) -- see core.persistent_memory.append_conversation_event.
            "transcript_commit_boundary": True,
            **inbound_source_context,
            "surface": resolved_surface,
            "_desktop_ui_request": desktop_ui_request,
            "platform": str(inbound_source_context.get("platform") or body.get("platform") or "api").strip() or "api",
            OWNER_LOCAL_KEY: owner_local,
            "client_conversation_history": client_history,
            "client_history_message_count": len(client_history),
            "conversation_history": history,
            "history_message_count": len(history),
            "workspace": effective_workspace,
            "workspace_root": effective_workspace,
            "project_id": bound_project_id,
            "workspace_binding": workspace_binding,
            "request_id": str(request_id or "").strip(),
        }
        # Who wrote this message: an agent team's agent session declares "agent", and its brief must
        # never become the owner's memory (core.request_trust.turn_is_owner_authored).
        from core.request_trust import TURN_AUTHOR_KEY, turn_author_from_request

        source_context[TURN_AUTHOR_KEY] = turn_author_from_request(body, inbound_source_context)
        # A paired phone's turn names its device (server-stamped, never from the body) so the phone's
        # rights on the computer decide what its tools may do (core.request_trust.remote_turn_has_grant).
        from core.request_trust import stamp_remote_device

        stamp_remote_device(source_context)
        source_context["chat_id"] = context_namespace.chat_id
        from core.disclosure.sources import SourceCatalog

        source_context["_disclosure_sources"] = SourceCatalog()
        if council_disclosure_scope is not None:
            source_context["_council_disclosure_scope"] = council_disclosure_scope
            source_context["_disclosure_sources"] = council_disclosure_scope.catalog
            source_context[TURN_AUTHOR_KEY] = "agent"
        else:
            source_context["_disclosure_sources"].add(user_text, "conversation", context_namespace.chat_id)
        # Who answers a cloud preview while this turn waits. Only the chat page declares it (the
        # same way it declares ``on_busy``): it shows the preview and the owner answers there.
        # Every other caller -- a script, the CLI, a phone, a channel bridge -- is answered at once
        # with a typed "preview needed" result and the preview stays open on the chat page.
        # Stamped unconditionally, so a caller-sent copy never survives.
        from core.disclosure.wire import PENDING_HOLDER_KEY, REVIEW_WAITS_KEY

        source_context[REVIEW_WAITS_KEY] = (
            "wait" if owner_local and str(body.get(REVIEW_WAITS_KEY) or "").strip() == "wait" else ""
        )
        source_context[PENDING_HOLDER_KEY] = []
        # The page's app language, server-read from its cookie (never a body field): a reply VOOL
        # writes itself, such as a private chat switch, answers in it (core.private_chat_languages).
        from core.private_chat_languages import UI_LOCALE_KEY

        source_context[UI_LOCALE_KEY] = request_ui_locale(headers)
        if context_namespace.project_id:
            source_context["_trusted_project_id"] = context_namespace.project_id
        # The folder-naming notice for this turn, in plain words the reply carries once.
        workspace_words_notice = _WORKSPACE_WORDS_NOTICE.get("")
        if workspace_words_notice:
            source_context["workspace_binding_notice"] = workspace_words_notice
        local_retry = str(body.get("disclosure_local_retry") or "")
        if local_retry:
            from core.disclosure.local_choice import consume_retry
            try:
                if not owner_local:
                    raise ValueError("Local retry needs this computer's owner session.")
                consume_retry(local_retry, session_id=session_id, project_id=bound_project_id,
                              model=str(model or ""), question=user_text, workspace=effective_workspace,
                              attachments=body.get("attachments"))
            except (KeyError, ValueError, RuntimeError) as exc:
                return apply_runtime_headers(json_response(409, {"error": str(exc)}), runtime)
            from core.auto_local_only_mode import CONTEXT_KEY
            source_context[CONTEXT_KEY] = True
        requested_model = str(model or "").strip()
        # Cloud-only machines: an owner-local Auto turn takes the cloud model the owner saved in
        # setup, but only while no local model is reachable (core.cloud_only_default).
        from core.cloud_only_default import resolve_auto_turn_model

        requested_model, cloud_only_default_applied = resolve_auto_turn_model(
            requested_model,
            auto_aliases={"", str(model_name or "").strip(), f"{str(model_name or '').strip()}:latest"},
            owner_local=owner_local,
        )
        if requested_model and requested_model not in {str(model_name or "").strip(), f"{str(model_name or '').strip()}:latest"}:
            source_context["requested_model"] = requested_model
            if not cloud_only_default_applied:
                # A model the person picked that Ollama has but VOOL never registered is registered now, as
                # Settings -> Models -> Use this model would, instead of every turn refusing it as unavailable.
                from core.runtime_provider_defaults import adopt_installed_local_pick

                adopt_installed_local_pick(requested_model)
            # Advisory only, and only ever loosening: "sticky" tells the router this concrete id
            # came from Auto's per-chat stickiness, not an operator pin, so an unresolvable name
            # degrades to auto routing instead of the pinned refusal (MF-22). A forged value can
            # never grant anything -- "pin" is already the default reading.
            model_selection = str(body.get("model_selection") or "").strip().lower()
            if model_selection in {"sticky", "pin", "auto"}:
                source_context["model_selection"] = model_selection
            if cloud_only_default_applied:
                # The owner named this model in setup: it is a pin, not Auto's guess.
                source_context["model_selection"] = "pin"
                source_context["cloud_only_default_applied"] = True
        # The local model this computer answers with now (the one made ready, else the one being made ready, else the
        # boot pick): a chat's first message is judged by it before any final-answer check has passed
        # (core.agent_runtime.turn_judge).
        try:
            from core.local_model_readiness import model_in_use

            source_context["runtime_model_in_use"] = model_in_use(str(getattr(runtime, "runtime_model_tag", "") or ""))
        except Exception:
            pass
        # Bind the Auto lane for this turn BEFORE any routing runs. The flag is stamped into
        # `source_context`, which is what survives the shallow copies and the thread-pool hops the
        # provider calls take — see `core.auto_local_only_mode`. Stamped server-side from the
        # composer selection, so a caller cannot set the provenance key itself.
        from core.auto_local_only_mode import bind_turn as bind_local_only_turn

        source_context.pop("_auto_local_only_selected", None)
        bind_local_only_turn(source_context, requested_model)
        # ---- VOOL School ingress gate -------------------------------------
        # A SCHOOL-edition chat turn requires a verified school session; the
        # resolved lesson/class/assignment policy is stamped server-side under
        # the reserved `school_policy` key (a caller copy was stripped at
        # intake). Students are forced onto the buffered lane so the
        # assistance publication gate sees the whole response.
        from core.school.ingress import SCHOOL_POLICY_KEY, force_buffered, ingress_gate

        _school_error, _school_ctx = ingress_gate(
            headers=headers,
            source_context=source_context,
            client_host=client_host,
        )
        if _school_error is not None:
            return apply_runtime_headers(
                json_response(int(_school_error.pop("status", 403)), _school_error), runtime
            )
        if _school_ctx:
            source_context[SCHOOL_POLICY_KEY] = _school_ctx
            if force_buffered(_school_ctx):
                stream = False
        # Composer state is normalized and registered with the controller before the task begins.
        # Every tool call then resolves the live session state again, so a mode change during a task
        # takes effect before its next action rather than remaining frozen in prompt text.
        raw_operating_mode = str(body.get("mode") or "").strip().lower()
        operating_mode = normalize_mode(raw_operating_mode) if raw_operating_mode in _SUPPORTED_OPERATING_MODES else None
        # EVERY chat turn is stamped with the controller-owned effective mode, not just the turns
        # that named one. A turn used to leave `operating_mode` unset whenever the field was
        # missing or unrecognised, and unset was the permission bypass downstream. The authority
        # resolves an unnamed mode to the session's existing selection, and to MANUAL when there is
        # none — so an omitted field costs an approval prompt, never a silent grant.
        # An UNRECOGNISED value is not dropped to "omitted" either: the raw value is handed to the
        # one authority, which fails the turn closed to MANUAL and names the refusal, answered
        # here with a typed 400 before the turn runs. (A legacy alias such as "bypass" still
        # normalizes inside the authority, so the explicit-bypass 409 path below is unchanged.)
        mode_state = resolve_effective_mode(
            session_id=session_id,
            requested_mode=(operating_mode if operating_mode is not None else (str(body.get("mode") or "").strip() or None)),
            project_id=bound_project_id,
            client_turn_id=str(body.get("turn_id") or "").strip()[:80],
            bypass_token=str(body.get("bypass_token") or ""),
        )
        refused_mode = str(mode_state.get("invalid_mode_refused") or "").strip()
        if refused_mode:
            return apply_runtime_headers(
                json_response(
                    400,
                    {"error": f"Unknown operating mode '{refused_mode}'. The turn did not run; nothing was executed."},
                ),
                runtime,
            )
        if operating_mode is OperatingMode.BYPASS_PERMISSIONS and mode_state.get("downgraded_from"):
            # An EXPLICIT bypass request that cannot be honoured is refused out loud, exactly as
            # before. Silently serving Manual would leave the operator believing bypass is live.
            return apply_runtime_headers(
                json_response(
                    409,
                    {
                        "error": "Bypass permissions needs a current, explicitly confirmed grant.",
                        # Typed, so the page can tell this refusal from the others by its field:
                        # it drops the stale grant and sends the message again under its own mode.
                        "reason": "bypass_grant_not_current",
                    },
                ),
                runtime,
            )
        source_context["operating_mode"] = mode_state["mode"]
        source_context["operating_mode_revision"] = mode_state["revision"]
        if operating_mode is not None:
            source_context["bypass_token"] = str(body.get("bypass_token") or "").strip()
        source_context["runtime_session_id"] = session_id
        # ---- Explicit /goal ingress ------------------------------------------------
        # A message that IS a goal command is answered here, before any lane claims the turn:
        # the goal controller owns goal creation, planning dispatch and controls, all under
        # THIS request's fully-derived context (same session, workspace, mode authority — the
        # context this ladder built, never a second ingress derivation). Owner-local only: a
        # remote peer's "/goal ..." text is an ordinary message and reaches the model as such.
        if owner_local:
            from core.goal_workflow import parse_goal_command, parse_goal_reference

            _goal_parsed = parse_goal_command(user_text)
            if _goal_parsed is None:
                # Unambiguous conversational goal corrections: the explicit ``goal:``
                # prefix reaches the ACTIVE goal as a revision (durable provenance);
                # ambiguous references ask ONE concise question and mutate nothing;
                # ordinary chat leaves the goal intact.
                from core.goal_workflow import load_active_goal_for_session as _load_active

                _active_goal = _load_active(session_id)
                if _active_goal is not None:
                    _goal_ref = parse_goal_reference(user_text)
                    if _goal_ref is not None and _goal_ref.get("kind") == "instruction":
                        from core.web.api.goal_api import serve_goal_ingress

                        _goal_parsed = {"sub": "revise", "arg": str(_goal_ref.get("arg") or "")}
                        if not _goal_parsed["arg"]:
                            _goal_parsed = None
                    elif _goal_ref is not None and _goal_ref.get("kind") == "ambiguous":
                        from core.web.api.goal_api import serve_goal_ambiguous_note

                        _status, _goal_iter, _goal_meta = serve_goal_ambiguous_note(
                            runtime,
                            session_id=session_id,
                            source_context=source_context,
                            model=model,
                        )
                        _commit_goal_reply(session_id, user_text, _goal_meta)
                        return apply_runtime_headers(
                            stream_response(_status, _goal_iter, content_type="application/x-ndjson"),
                            runtime,
                        )
            if _goal_parsed is not None:
                from core.web.api.goal_api import serve_goal_ingress

                _status, _goal_iter, _goal_meta = serve_goal_ingress(
                    runtime,
                    parsed=_goal_parsed,
                    user_text=user_text,
                    session_id=session_id,
                    source_context=source_context,
                    model=model,
                )
                _commit_goal_reply(session_id, user_text, _goal_meta)
                return apply_runtime_headers(
                    stream_response(_status, _goal_iter, content_type="application/x-ndjson"),
                    runtime,
                )
        # ---- Atomic admission: the session's one ordinary-turn slot, taken here -----------
        # The earlier read-only 409 is a fast fail; THIS is the law. It closes the two windows
        # the live-turn registry cannot see (a claim not yet dispatched, an accepted POST not
        # yet pulled): admit_chat_turn atomically refuses a session whose slot is taken and
        # lets a queued dispatch consume its OWN claim by presenting the claim's queue_item_id
        # (any other presenter is refused). Placement matters: after the typed mode gates,
        # before attachments are spent -- the two refusal paths below this line each release
        # the admission they took, and the dispatch lanes hand it to the worker's lifetime
        # (released at its unregister) or, when the client never pulls the stream, by the
        # reservation's bounded lease.
        from core.runtime_continuity import admit_chat_turn

        _admit_turn_id = str(body.get("turn_id") or "").strip()[:80]
        if _side_answer or _brake:
            # A confirmed side answer runs beside the live task, and the brake is answered beside
            # any turn: neither reserves (or waits for) the chat's ordinary-turn slot, and the
            # release paths below must not free a slot this request never held.
            _admission = {"admitted": True, "reason": "side_answer" if _side_answer else "brake"}
            _admit_turn_id = ""
        else:
            _admission = admit_chat_turn(
                session_id,
                _admit_turn_id,
                queue_item_id=str(body.get("queue_item_id") or "").strip()[:200] if _refuse_when_busy else "",
            )
        if not _admission.get("admitted") and not _refuse_when_busy:
            # A caller that did not ask for the typed refusal waits at the session gate behind
            # the running turn, as it always has. It holds no reservation, so nothing below may
            # release one in its name.
            _admission = {"admitted": True, "reason": "waits_at_session_gate"}
            _admit_turn_id = ""
        # The streaming lane's worker releases the admission at its end by THIS token, never by
        # the caller's turn id: a request that holds no reservation (or names another turn's id)
        # must not free one. Stamped unconditionally, so a caller-sent copy never survives.
        source_context["chat_admission_token"] = _admit_turn_id if _admission.get("admitted") else ""
        # A queued dispatch that consumed its item's claim: the server finishes that queue row once
        # both the turn (the streaming worker in core/web/api/runtime.py, the buffered lane below)
        # and the request (dispatch_post, after the transcript flush) have ended, so it never
        # depends on the page that sent it still being open. Stamped unconditionally, like the token.
        _consumed_qid = (
            str(body.get("queue_item_id") or "").strip()[:200]
            if _admission.get("admitted") and str(_admission.get("reason") or "").startswith("claim_consumed")
            else ""
        )
        source_context["consumed_queue_item"] = {"queue_item_id": _consumed_qid, "status": "failed"} if _consumed_qid else None
        _CONSUMED_QUEUE_ITEM.set(source_context["consumed_queue_item"])
        if not _admission.get("admitted"):
            return apply_runtime_headers(
                json_response(
                    409,
                    {
                        "error": "chat_turn_active",
                        "detail": "This chat is already running a turn. The message was not started.",
                    },
                ),
                runtime,
            )
        # ---- Attachments: spend what THIS chat staged, on THIS turn, and hand it over as bounded
        # evidence. The ids are the only thing a client may name; the bytes, the kinds and the
        # text all come from the authority. A client-stamped turn id or delivery record is a forgery
        # and is dropped before anything is read.
        from core import chat_attachments as _chat_attachments
        from core.runtime_continuity import release_chat_turn_admission as _release_admission

        def _release_turn_admission() -> None:
            _CHAT_SLOT_HELD.set(None)
            _release_admission(session_id, _admit_turn_id)

        if _admission.get("admitted") and _admit_turn_id:
            _CHAT_SLOT_HELD.set((session_id, _admit_turn_id))

        source_context.pop("attachment_turn_id", None)
        source_context.pop("attachment_delivery", None)
        _attachment_turn = ""
        _raw_attachment_ids = body.get("attachments")
        if (_raw_attachment_ids not in (None, [], ())
                or len(user_text) >= _chat_attachments.DOCUMENT_THRESHOLD_CHARS):
            # Inline documents bind inside the agent, after its admission gates. Give them
            # this door's existing attachment identity before the runtime copies its context,
            # so both response lanes release that same turn on completion or disconnect.
            _attachment_turn = (
                str(body.get("turn_id") or "").strip()[:80]
                or ("req:" + str(request_id or uuid.uuid4().hex).strip())[:80]
            )
            source_context["attachment_turn_id"] = _attachment_turn
        if _raw_attachment_ids not in (None, [], ()):
            try:
                if not isinstance(_raw_attachment_ids, list):
                    raise _chat_attachments.AttachmentRefused("invalid_id", "attachments must be a list of attachment ids.", http_status=400)
                _bound_attachments = _chat_attachments.bind_to_turn(
                    session_id=session_id, turn_id=_attachment_turn, attachment_ids=_raw_attachment_ids
                )
                source_context["external_evidence"] = _chat_attachments.evidence_items_for_turn(
                    session_id=session_id, turn_id=_attachment_turn, question=str(user_text or "")
                )
            except _chat_attachments.AttachmentRefused as exc:
                _attachment_event(
                    session_id,
                    event_type="attachment_refused",
                    message=f"Attachments refused for this message — {exc.message}",
                    details={"code": exc.code},
                    turn_id=_attachment_turn,
                )
                _release_turn_admission()  # refused before dispatch: the slot was never used
                return apply_runtime_headers(
                    json_response(422, {"error": "attachment_rejected", "code": exc.code, "message": exc.message}),
                    runtime,
                )
            source_context["attachment_turn_id"] = _attachment_turn
            for _bound in _bound_attachments:
                _attachment_event(
                    session_id,
                    event_type="attachment_bound",
                    message=f"Sending {_bound['name']} ({_bound['kind']}, {_human_size(_bound['size_bytes'])}) with this message",
                    details={
                        "attachment_id": _bound["id"],
                        "kind": _bound["kind"],
                        "media_type": _bound["media_type"],
                        "size_bytes": _bound["size_bytes"],
                    },
                    turn_id=_attachment_turn,
                )
        elif isinstance(source_context.get("external_evidence"), list):
            # A client cannot name a staged attachment by hand: evidence items that claim the
            # attachment origin, id or reference are stripped, never honoured.
            source_context["external_evidence"] = [
                item
                for item in source_context["external_evidence"]
                if not (
                    isinstance(item, dict)
                    and (
                        item.get("attachment_id")
                        or item.get("origin") == "chat_attachment"
                        or str(item.get("reference") or "").startswith("attachment:")
                    )
                )
            ]
        # Server-owned: the supervised browser waits for the owner while this
        # very turn is alive, so approval resumes its existing model/tool loop.
        from core.vool_browser.live import available as _live_browser_available

        source_context["live_browser_wait_for_owner"] = bool(owner_local and _live_browser_available())
        approval_token = str(body.get("approval_token") or "").strip()
        if approval_token and len(approval_token) <= 128:
            source_context["mode_approval_token"] = approval_token
        # Per-turn autonomy override (see core.execution_gate). Auto raises the legacy execution
        # gate only for actions the central permission controller has already allowed; exact
        # approval tokens remain fingerprinted and are consumed separately above.
        requested_autonomy = str(body.get("autonomy") or "").strip().lower()
        if requested_autonomy in {"auto", "balanced", "strict", "hands_off"}:
            source_context["autonomy_override"] = requested_autonomy
        elif operating_mode is OperatingMode.AUTO:
            source_context["autonomy_override"] = "auto"
        # `effort` is accepted only for the one step that reaches real machinery: "smarter" sets the
        # autopilot hook local_inference_autopilot._explicit_heavy_requested reads. The level itself
        # is not recorded -- nothing consumes it, and a stored key nobody reads is not a setting.
        effort = str(body.get("effort") or "").strip().lower()
        if effort == "smarter":
            source_context["autopilot_allow_heavy_model"] = True

        model_status_result = runtime_version_response(user_text, runtime) or runtime_model_status_response(
            user_text,
            runtime,
            requested_model=requested_model,
        )
        if model_status_result is not None:
            # Answered here, by the door itself (the build/model status answer): no worker ever
            # runs for it, so the admission this request took must be free the moment it answers,
            # not when its lease runs out.
            _release_turn_admission()
            result = apply_exact_response_control(dict(model_status_result), user_text)
            if stream:
                stream_iter = ollama_stream_chunks(result, str(model))
                if normalized_path.startswith("/v1/"):
                    return apply_runtime_headers(
                        stream_response(
                            200,
                            openai_sse_stream_from_ollama_chunks(stream_iter, str(model)),
                            content_type="text/event-stream; charset=utf-8",
                            headers={"Cache-Control": "no-cache"},
                        ),
                        runtime,
                    )
                return apply_runtime_headers(
                    stream_response(200, stream_iter, content_type="application/x-ndjson"),
                    runtime,
                )
            payload = openai_chat_response(result, model, source_context) if normalized_path.startswith("/v1/") else ollama_chat_response(result, model, runtime, source_context)
            payload = _attach_work_receipt(payload, result=result, session_id=session_id)
            payload = _attach_profile_frame(payload, result=result)
            # R-7 (A-6): buffered lanes mark ATTEMPTED_UNKNOWN before the bytes
            # leave - the handoff row asserts what actually happened.
            try:
                from core.finalization import (
                    DELIVERY_ATTEMPTED_UNKNOWN as _DELIVERY_ATTEMPTED_UNKNOWN,
                )
                from core.finalization import (
                    set_delivery_status as _buf_sds,
                )

                _buf_fid = str(
                    (result.get("vool_response_commit") or {}).get("finalization_id") or ""
                )
                if _buf_fid:
                    _buf_sds(_buf_fid, _DELIVERY_ATTEMPTED_UNKNOWN)
            except Exception:
                pass
            return apply_runtime_headers(json_response(200, payload), runtime)

        # In-chat self-update offer / apply (proactive on greetings, or "update now").
        # A no-op unless a verified update is cached; applying launches the detached,
        # auto-rollback updater — it never runs unverified code or touches user data.
        # Emergency brake first: /stopx402 freezes the wallet (blocks every x402 spend)
        # and /startx402 unfreezes it. Checked before anything else so a stop is never
        # intercepted by another handler.
        brake_result = maybe_handle_agent_brake(user_text, session_id, owner_local=owner_local)
        update_result = brake_result if brake_result is not None else maybe_handle_update_offer(user_text, session_id)
        # The scripted web0/.null topic-answer interception that lived here is REMOVED by the
        # owner's instruction (2026-09-16): `maybe_handle_null_registration` and
        # `web0_null_project_response` preempted real questions on keyword evidence far weaker
        # than their authority -- a provider-health checker asking to "capture the returned
        # model CLAIM" and "calculate the request COST" was answered, wholesale, with the
        # `.null` registration fee boilerplate ("claim" is on the registration-verb list,
        # "cost" on the fee list). The brake and update controls above are exact commands,
        # not topic matchers, and stay; every other message now reaches the ordinary lanes.
        grounded_result = update_result
        if grounded_result is not None:
            # The grounded lane (brake/update exact commands and their instant answers) is not
            # an ordinary turn and never registers a worker: release the admission this request
            # took so the chat's slot is free the moment it answers.
            _release_turn_admission()
            result = apply_exact_response_control(dict(grounded_result), user_text)
            # A7 product decision (X-FAST closure): a route that emits semantic
            # assistant answer bytes to the user MUST converge through A2
            # admission + A7 finality — no permanent fast-path exception. The
            # deterministic answer is admitted through the seam and finalized
            # by the canonical authority, so its truth is durably bound under
            # the same law as ordinary answer-present turns.
            from core.finalization import finalize_answer
            from core.semantic.semantic_result_seam import (
                admit_semantic_result,
                reset_admission,
            )

            reset_admission()
            fast_turn_id = f"fast:{session_id}:{abs(hash(user_text)) % 10**16}"

            # K-08: ALL semantic transforms BEFORE A2 admission — the admitted
            # bytes ARE the committed bytes.
            result["response"] = strip_provenance_footer_str(str(result.get("response") or ""))
            admit_semantic_result(dict(result))
            result["vool_response_commit"] = finalize_answer(
                turn_id=fast_turn_id,
                canonical_content=str(result.get("response") or ""),
                source_context=None,
                display_metadata={"route": "fast_grounding"},
            )
            # K-10 DELIVERED=EVIDENCE: the handoff row already exists
            # (NOT_ATTEMPTED, created at finalization — before any transport
            # byte). A synchronous HTTP return is NOT proven recipient-class
            # evidence: the honest pre-wire mark is ATTEMPTED_UNKNOWN. The
            # startup sweep converts unknowns into DELIVERY_RETRY (resend of
            # committed bytes); nothing may claim DELIVERED pre-socket.
            from core.finalization import DELIVERY_ATTEMPTED_UNKNOWN as _DELIV_TRY
            from core.finalization import set_delivery_status as _sds

            _sds(result["vool_response_commit"]["finalization_id"], _DELIV_TRY)
            if stream:
                stream_iter = ollama_stream_chunks(result, str(model))
                if normalized_path.startswith("/v1/"):
                    return apply_runtime_headers(
                        stream_response(
                            200,
                            openai_sse_stream_from_ollama_chunks(stream_iter, str(model)),
                            content_type="text/event-stream; charset=utf-8",
                            headers={"Cache-Control": "no-cache"},
                        ),
                        runtime,
                    )
                return apply_runtime_headers(
                    stream_response(200, stream_iter, content_type="application/x-ndjson"),
                    runtime,
                )
            payload = openai_chat_response(result, model, source_context) if normalized_path.startswith("/v1/") else ollama_chat_response(result, model, runtime, source_context)
            payload = _attach_work_receipt(payload, result=result, session_id=session_id)
            payload = _attach_profile_frame(payload, result=result)
            # R-7 (A-6): buffered lanes mark ATTEMPTED_UNKNOWN before the bytes
            # leave - the handoff row asserts what actually happened.
            try:
                from core.finalization import (
                    DELIVERY_ATTEMPTED_UNKNOWN as _DELIVERY_ATTEMPTED_UNKNOWN,
                )
                from core.finalization import (
                    set_delivery_status as _buf_sds,
                )

                _buf_fid = str(
                    (result.get("vool_response_commit") or {}).get("finalization_id") or ""
                )
                if _buf_fid:
                    _buf_sds(_buf_fid, _DELIVERY_ATTEMPTED_UNKNOWN)
            except Exception:
                pass
            return apply_runtime_headers(json_response(200, payload), runtime)

        if stream:
            # F-01 (independent-proof repair): the A0/A2 ContextVar binding set
            # by the accept door is RESET when dispatch_post returns -- long
            # before this StreamingResponse body is pulled -- and the worker
            # thread inside stream_agent_with_events starts a fresh context
            # besides. Capture the ingress context HERE, while the binding is
            # live, and hand it to the streaming lane so the turn executes
            # under the canonical request/turn/execution identity established
            # at ingress. No downstream identity fabrication.
            import contextvars as _ctxvars

            _ingress_context = _ctxvars.copy_context()
            stream_iter = stream_agent_with_events_provider(
                runtime,
                user_text,
                session_id=session_id,
                source_context=source_context,
                model=model,
                include_runtime_events=include_runtime_events,
                emit_task_events=emit_task_events,
                ingress_context=_ingress_context,
            )
            with _update_turn_guard(source_context, session_id) as _update_work_id:
                stream_iter = _stream_under_update_work(stream_iter, _update_work_id)
            # The StreamingResponse body is pulled AFTER dispatch_post's finally
            # reset the accept-door token, and finalization runs in the
            # generator frame (_response_commit). Every pull of the wrapped
            # iterator therefore executes under the ingress context, keeping
            # A0/A2 binding live through commit and delivery marking.
            stream_iter = _iterate_under_ingress_context(_ingress_context, stream_iter)
            # S1: the single task.finalizing event, emitted only in front of the real
            # response-commit frame, only when the typed channel is on for this turn.
            stream_iter = _inject_task_finalizing_event(stream_iter, emit_task_events)
            stream_iter = _stream_disclosure_pending(stream_iter, source_context)
            if _attachment_turn:
                # Outermost on purpose: the turn's attachments are released only once every
                # byte has left (or the client has), never while a frame is still being built.
                stream_iter = _release_attachments_after(stream_iter, session_id=session_id, turn_id=_attachment_turn)
            # Handed over: the streaming worker's end releases the slot from here on.
            _CHAT_SLOT_HELD.set(None)
            if normalized_path.startswith("/v1/"):
                return apply_runtime_headers(
                    stream_response(
                        200,
                        openai_sse_stream_from_ollama_chunks(stream_iter, str(model)),
                        content_type="text/event-stream; charset=utf-8",
                        headers={"Cache-Control": "no-cache"},
                    ),
                    runtime,
                )
            return apply_runtime_headers(
                stream_response(200, stream_iter, content_type="application/x-ndjson"),
                runtime,
            )

        # The buffered lane registers its turn for cancellation exactly like the streaming
        # worker does: an API client that asked for a non-streamed answer can still press stop,
        # and the per-turn cancel signal must reach the in-flight tool (a long command in a code
        # task) rather than only the visible reply. Registered before the call, released in the
        # finally, on every exit path.
        from core import followup_continuity as _buf_followups
        from core.live_turns import register_turn as _buf_register_turn
        from core.live_turns import unregister_turn as _buf_unregister_turn

        _buf_cancel_turn = str(source_context.get("cancel_turn_id") or "").strip()
        # Handed over: the buffered lane's own finally below releases the slot from here on.
        _CHAT_SLOT_HELD.set(None)
        _buf_task_turn = bool(_buf_cancel_turn) and not source_context.get(_buf_followups.SIDE_ANSWER_CONTEXT_KEY)
        if _buf_cancel_turn:
            source_context["cancel_event"] = _buf_register_turn(session_id, _buf_cancel_turn)
        if _buf_task_turn:
            from core.semantic.semantic_admissions import current_request_id as _buf_request_id

            _buf_followups.begin_task(
                session_id, _buf_cancel_turn, user_text, request_id=str(_buf_request_id() or "")
            )
        _buf_queue_status = "failed"
        try:
            with _update_turn_guard(source_context, session_id):
                result = run_agent_provider(
                    runtime,
                    user_text,
                    session_id=session_id,
                    source_context=source_context,
                    workspace_root_provider=workspace_root_provider,
                )
            _buf_queue_status = "completed"
        except Exception as exc:
            # A served turn that dies as a bare 500 leaves no trace anywhere -- measured
            # 2026-09-03: a concurrent-edit journey lost one turn to a FileNotFoundError and
            # the daemon log recorded nothing, so the flake looked environmental for a day.
            # The traceback is operator-side only; the client still gets the safe text.
            pending = _disclosure_pending(source_context)
            if pending:
                # Nothing was sent: the turn stopped at a preview this caller cannot show.
                _release_turn_admission()
                return apply_runtime_headers(json_response(200, _with_disclosure_pending(
                    no_answer_chat_response(exc, str(model), openai_shape=normalized_path.startswith("/v1/")),
                    pending)), runtime)
            logging.getLogger("vool.api").exception("served chat turn failed (session=%s)", session_id)
            _release_turn_admission()  # the turn is over, however it ended: free the slot
            return apply_runtime_headers(json_response(500, {"error": safe_error_text(exc)}), runtime)
        finally:
            if _buf_cancel_turn:
                _buf_unregister_turn(session_id, _buf_cancel_turn)
                _release_turn_admission()  # the buffered lane's admission ends with its registration
            if _buf_task_turn:
                _buf_followups.end_task(session_id, _buf_cancel_turn)
            _finish_consumed_queue_item(
                source_context.get("consumed_queue_item"),
                party="turn",
                status=_buf_queue_status,
                cancel_event=source_context.get("cancel_event"),
            )
            # The buffered lane's turn is over here, answered or failed: release its attachments.
            if _attachment_turn:
                _release_turn_attachments(session_id, _attachment_turn)
        result = _verify_buffered_seal(result, user_text=user_text, session_id=session_id,
                                       source_context=source_context)
        # ---- VOOL School post-turn gate (buffered student lane) ------------
        # Assistance publication gate + quota settle + ledger events, BEFORE
        # the response is shaped for the wire. May replace the response text
        # with the fixed guidance refusal (recorded as a violation event).
        if SCHOOL_POLICY_KEY in source_context:
            try:
                from core.school.ingress import post_turn as _school_post_turn

                _school_post_turn(
                    school_ctx=source_context[SCHOOL_POLICY_KEY],
                    result=result,
                    user_text=user_text,
                )
            except Exception:
                logging.getLogger("vool.api").exception(
                    "school post-turn gate failed (session=%s)", session_id
                )
        from core.final_response_store import FinalizationRejected

        try:
            payload = openai_chat_response(result, model, source_context) if normalized_path.startswith("/v1/") else ollama_chat_response(result, model, runtime, source_context)
        except FinalizationRejected as exc:
            # The answer could not be committed (an action whose outcome is unknown keeps the
            # turn's obligations open). Same truth the streamed lane ends with: typed no-answer,
            # zero answer bytes -- not a bare 500, and never a success claim.
            logging.getLogger("vool.api").warning(
                "buffered chat turn ended with no committed answer (session=%s): %s", session_id, exc
            )
            return apply_runtime_headers(
                json_response(
                    200,
                    _with_disclosure_pending(
                        no_answer_chat_response(exc, str(model), openai_shape=normalized_path.startswith("/v1/")),
                        _disclosure_pending(source_context),
                    ),
                ),
                runtime,
            )
        payload = _attach_work_receipt(payload, result=result, session_id=session_id)
        payload = _attach_profile_frame(payload, result=result)
        payload = _with_disclosure_pending(payload, _disclosure_pending(source_context))
        # R-7 (A-6): buffered lanes mark ATTEMPTED_UNKNOWN before the bytes
        # leave - the handoff row asserts what actually happened.
        try:
            from core.finalization import (
                DELIVERY_ATTEMPTED_UNKNOWN as _DELIVERY_ATTEMPTED_UNKNOWN,
            )
            from core.finalization import (
                set_delivery_status as _buf_sds,
            )

            _buf_commit_obj = (
                result.get("vool_response_commit")
                if isinstance(result.get("vool_response_commit"), dict)
                else (payload.get("vool_response_commit") if isinstance(payload, dict) else {})
            )
            _buf_fid = str((_buf_commit_obj or {}).get("finalization_id") or "")
            if _buf_fid:
                _buf_sds(
                    _buf_fid,
                    _DELIVERY_ATTEMPTED_UNKNOWN,
                    execution_identity=(
                        result.get("_execution_identity")
                        if isinstance(result.get("_execution_identity"), dict)
                        else None
                    ),
                )
        except Exception:
            pass
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/generate":
        prompt = str(body.get("prompt", "")).strip()
        if not prompt:
            return apply_runtime_headers(json_response(400, {"error": "no prompt"}), runtime)
        model = body.get("model", model_name)
        try:
            result = run_agent_provider(
                runtime,
                prompt,
                source_context={OWNER_LOCAL_KEY: is_loopback_host(client_host)},
                workspace_root_provider=workspace_root_provider,
            )
        except Exception as exc:
            return apply_runtime_headers(json_response(500, {"error": safe_error_text(exc)}), runtime)
        # R-8 (H-6/K-11, S12): /api/generate serves COMMIT bytes via the same
        # authority as every other surface — admit -> finalize -> serve sealed
        # canonical content. No raw .strip() serving.
        from core.semantic.semantic_result_seam import (
            admit_semantic_result,
            reset_admission,
        )

        reset_admission()
        result = apply_exact_response_control(dict(result or {}), prompt)
        result = enforce_final_action_honesty(
            dict(result or {}),
            user_input=prompt,
            effective_input=prompt,
            session_id=None,
            source_context=None,
        )
        admit_semantic_result(dict(result or {}))
        from core.finalization import finalize_answer
        from core.response_provenance import strip_provenance_footer as _gen_strip

        _gen_commit = result.get("vool_response_commit")
        if not isinstance(_gen_commit, dict) or not _gen_commit:
            _gen_commit = finalize_answer(
                turn_id=str(body.get("turn_id") or "")[:80],
                canonical_content=_gen_strip(str(result.get("response") or "")),
            )
        _gen_gate = _hashlast_serve_gate(_gen_commit)
        if _gen_gate:
            raise RuntimeError(f"HASH-LAST per-serve gate: {_gen_gate}")
        response_text = str(_gen_commit.get("canonical_content") or "")
        return apply_runtime_headers(
            json_response(
                200,
                {
                    "model": model,
                    "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
                    "response": response_text,
                    "done": True,
                    "vool_response_commit": _gen_commit,
                },
            ),
            runtime,
        )

    if normalized_path == "/api/show":
        name = str(body.get("name") or body.get("model") or "").strip()
        if name and name not in {model_name, f"{model_name}:latest"}:
            return apply_runtime_headers(json_response(404, {"error": f"model '{name}' not found"}), runtime)
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        payload = {
            "modelfile": f"# VOOL runtime model\nFROM {model_name}",
            "parameters": "stop <|im_end|>",
            "template": "{{ .Prompt }}",
            "details": {
                "parent_model": "",
                "format": "vool",
                "family": "qwen",
                "families": ["qwen"],
                "parameter_size": runtime.runtime_parameter_size,
                "quantization_level": "runtime",
            },
            "model_info": {
                "general.architecture": "qwen2",
                "general.parameter_count": parameter_count_for_model(runtime.runtime_model_tag),
                "general.file_type": 0,
            },
            "modified_at": now,
        }
        return apply_runtime_headers(json_response(200, payload), runtime)

    if normalized_path == "/api/adaptation/loop/tick":
        return apply_runtime_headers(json_response(200, schedule_adaptation_autopilot_tick(force=True, wait=True)), runtime)

    if normalized_path in {"/v1/credits/settle", "/api/credits/settle"}:
        try:
            from core.credit_ledger import reconcile_ledger
            from network.signer import get_local_peer_id
            peer_id = str(body.get("peer_id") or get_local_peer_id())
            result = reconcile_ledger(peer_id)
            resp_payload: dict[str, Any] = {
                "peer_id": result.peer_id,
                "balance": result.balance,
                "entries": result.entries,
                "mode": result.mode,
            }
        except Exception as exc:
            resp_payload = {"error": str(exc)}
        return apply_runtime_headers(json_response(200, resp_payload), runtime)

    return apply_runtime_headers(json_response(404, {"error": "not found"}), runtime)


def _interrupted_question_row(session_id: str, messages: list[dict[str, Any]]) -> dict[str, Any] | None:
    try:
        from core.memory.revocation import authorize_payload
        from core.runtime_continuity import interrupted_chat_requests

        info = interrupted_chat_requests().get(session_id) or {}
    except Exception:
        return None
    asked = " ".join(str(info.get("request_preview") or "").split())
    if not asked:
        return None
    cut_at = _parse_iso(str(info.get("updated_at") or ""))
    last_ts = next((m.get("ts") for m in reversed(messages) if m.get("ts")), None)
    finished_at = _parse_iso(str(last_ts or ""))
    if finished_at is not None and (cut_at is None or finished_at >= cut_at):
        return None
    last_user = next((m.get("content") for m in reversed(messages) if m.get("role") == "user"), "")
    if " ".join(str(last_user or "").split()) == asked:
        return None
    try:
        if not authorize_payload(asked, chat_id=session_id):
            return None
    except Exception:
        return None
    return {"role": "user", "content": asked, "interrupted": True}


def _parse_iso(value: str):
    from datetime import datetime, timezone

    text = value.strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _turn_named_by_approval(session_id: Any, approval_token: Any) -> str:
    """The turn an allowed approval was asked under, for a resume that names no turn of its own."""
    token = str(approval_token or "").strip()
    session = str(session_id or "").strip()
    if not token or len(token) > 128 or not session:
        return ""
    try:
        from core.chat_session_identity import canonical_chat_session_id
        from core.mode_permission_policy import pending_approval_record

        for candidate in dict.fromkeys((session, canonical_chat_session_id(session))):
            record = pending_approval_record(candidate, token, include_approved=True)
            if record and str(record.get("task_id") or "").strip():
                return str(record["task_id"]).strip()[:80]
    except Exception:
        return ""
    return ""
