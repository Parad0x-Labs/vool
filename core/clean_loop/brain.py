"""Which local model answers a clean-loop turn, and how it is called.

No new client. The call goes through the router's own provider seam,
`MemoryFirstRouter._invoke_manifest` -- the one every provider call crosses (local-only backstop,
routing-plan fence, authorship fence, sealed invocation, call ledger, deadlines) -- with the
registered adapter for the model's manifest. Temperature 0 and reasoning disabled (`think: false`
on Ollama's thinking models).

The brain is local when:

* the owner pinned a model for this turn and that manifest runs on this machine, or
* the turn is Auto, no saved cloud default takes it, local models are enabled and running, and a
  registered local model has passed its final-answer check (the model the person made ready).

`VOOL_CLEAN_LOOP_MODEL` pins one registered local model by name, for measurement runs.

With `VOOL_CLEAN_LOOP_CLOUD` on (default ON; 0/false/no/off turns it off), a turn the owner's own cloud model would answer runs the
same loop on that model: the model the owner pinned for the turn, or the cloud model they saved for
Auto. Only the owner's own local turn gets this (the route checks that first), so a remote or phone
turn never spends the owner's key here.
"""
from __future__ import annotations

import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

MODEL_ENV = "VOOL_CLEAN_LOOP_MODEL"
CLOUD_ENV = "VOOL_CLEAN_LOOP_CLOUD"
_TRUTHY = {"1", "true", "yes", "on"}
_CALL_SECONDS = float(os.environ.get("VOOL_CLEAN_LOOP_CALL_SECONDS", "120") or 120)
_MAX_OUTPUT_TOKENS = max(
    700,
    int(os.environ.get("VOOL_CLEAN_LOOP_MAX_OUTPUT_TOKENS", "1536") or 1536),
)


def _is_local(manifest: Any) -> bool:
    """Runs on this machine AND is not billed. A paid provider reached on a loopback address (a paid
    service's local proxy, a paid test double) is the owner's paid cloud model: it is never the loop's
    free local brain, so Auto never spends on it and a pinned turn takes the paid path with its reservation
    (CI #681: after the paid pin was cleared, the loop still ran two billed steps on it as "local")."""
    try:
        from core.local_model_policy import manifest_is_local
        from core.model_selection_policy import provider_cost_class

        return bool(manifest_is_local(manifest)) and provider_cost_class(manifest) != "paid_cloud"
    except Exception:
        return False


def _ready(manifest: Any) -> bool:
    try:
        from core.final_answer_authorship import local_manifest_authorship_certified

        return bool(local_manifest_authorship_certified(manifest))
    except Exception:
        return False


def resolve_local_manifest(router: Any, source_context: dict[str, Any] | None) -> Any | None:
    """The local manifest that would answer this turn, or None when the brain is not local."""
    context = dict(source_context or {})
    try:
        manifests = list(router.registry.list_manifests(enabled_only=True))
    except Exception:
        return None
    local = [m for m in manifests if _is_local(m)]
    pinned = str(os.environ.get(MODEL_ENV) or "").strip()
    if pinned:
        return next((m for m in local if str(getattr(m, "model_name", "")) == pinned), None)
    requested = str(context.get("requested_model") or "").strip()
    if requested:
        try:
            from core.auto_local_only_mode import is_auto_selection

            auto = bool(is_auto_selection(requested))
        except Exception:
            auto = requested.lower() in {"auto", ""}
        if not auto:
            try:
                manifest = router._requested_model_manifest(context)
            except Exception:
                manifest = None
            return manifest if manifest is not None and _is_local(manifest) else None
    try:
        from core.cloud_only_default import default_for_auto_turn
        from core.local_model_policy import local_models_enabled
        from core.local_model_presence import local_model_running
        from core.request_trust import request_is_owner_local

        if not local_models_enabled() or default_for_auto_turn(owner_local=request_is_owner_local(context)):
            return None
        if not local_model_running():
            return None
    except Exception:
        return None
    return auto_local_manifest([m for m in local if _ready(m)])


def auto_local_manifest(ready: list[Any]) -> Any | None:
    """Of the ready local models, the one an Auto turn is answered by: the ordinary answer's own pick.

    This was the first ready model in registry order. On sls's 24 GB iMac (installed 1e7b35e24,
    2026-11-27) that was qwen3.8:27b, an 18 GB model, while the ordinary answer was written by
    qwen3:8b: every judgement of a message (tool needed? follow-up?) is asked of this model
    (`core.agent_runtime.turn_judge`), so each message loaded the 27b, pushed qwen3:8b out, and
    reloaded qwen3:8b to answer: 90-116 s per check, free memory near 60 MB, 8 GB of swap. The pick
    is the one the answer's routing plan makes (`core.local_inference_autopilot`, daily lane): the
    size cap that keeps a model too big for everyday use off Auto, the free-memory fit next to what
    is already loaded, and the ready model first. A bigger model answers only when the person picks
    it. A pick that cannot be read keeps the registry order, as before."""
    if len(ready) < 2:
        return ready[0] if ready else None
    try:
        from core.final_answer_authorship import unready_local_model_names
        from core.local_inference_autopilot import prioritize_daily_residency_capabilities
        from core.local_inference_evidence import hydrate_capability_truth_with_benchmarks
        from core.memory_first_router import (
            _cached_default_model_tag,
            _local_model_free_memory_gb,
            _recent_resident_model_tags,
        )
        from core.provider_routing import provider_capability_truth_for_manifest

        truth = hydrate_capability_truth_with_benchmarks(
            tuple(provider_capability_truth_for_manifest(item) for item in ready)
        )
        ordered = prioritize_daily_residency_capabilities(
            truth,
            default_model_tag=_cached_default_model_tag(),
            unready_local_models=unready_local_model_names(ready),
            free_memory_gb=_local_model_free_memory_gb(),
            resident_model_tags=_recent_resident_model_tags(),
        )
    except Exception:
        return ready[0]
    if not ordered:
        return ready[0]
    first = (str(ordered[0].provider_id or ""), str(ordered[0].model_id or "").lower())
    return next(
        (m for m in ready
         if (str(getattr(m, "provider_id", "") or ""), str(getattr(m, "model_name", "") or "").lower()) == first),
        ready[0],
    )


def cloud_enabled(env: Any = None) -> bool:
    # Default ON (0.8): unset or empty lets the owner's own cloud model run the loop; 0/false/no/off
    # turns it off, and so does any other value that is not a known yes ("disabled", "never"): an
    # off switch the code cannot read keeps the owner's files away from the cloud (review 2026-11-02).
    value = str((env if env is not None else os.environ).get(CLOUD_ENV) or "").strip().lower()
    return not value or value in _TRUTHY


def _cloud_refused(context: dict[str, Any]) -> bool:
    """Whether this turn may not reach a cloud model at all, read exactly as the turn's routing plan reads it
    (`turn_is_local_only`). The loop's steps cross the router's provider seam without the turn's routing plan,
    so the plan's local-only fence does not see them (CI #697/#699: under the local-only install profile a model
    pinned at a paid cloud lane got two loop generations; the ordinary turn refused it). Unreadable: refused.
    """
    try:
        from core.auto_local_only_mode import turn_is_local_only

        return bool(turn_is_local_only(context))
    except Exception:
        return True


def resolve_cloud_manifest(router: Any, source_context: dict[str, Any] | None) -> Any | None:
    """The owner's own cloud manifest for this turn (pinned, or saved for Auto), or None."""
    if not cloud_enabled():
        return None
    context = dict(source_context or {})
    if _cloud_refused(context):
        return None
    requested = str(context.get("requested_model") or "").strip()
    try:
        from core.auto_local_only_mode import is_auto_selection

        auto = not requested or bool(is_auto_selection(requested))
    except Exception:
        auto = requested.lower() in {"auto", ""}
    if auto:
        try:
            from core.cloud_only_default import default_for_auto_turn
            from core.request_trust import request_is_owner_local

            saved = default_for_auto_turn(owner_local=request_is_owner_local(context))
        except Exception:
            saved = ""
        if not saved:
            return None
        context["requested_model"] = saved
    try:
        manifest = router._requested_model_manifest(context)
    except Exception:
        return None
    if manifest is None or _is_local(manifest):
        return None
    return manifest if _may_write_answers(manifest, str(context.get("user_text") or "")) else None


def _may_write_answers(manifest: Any, request_text: str = "") -> bool:
    """Whether this cloud model may write a final answer: the loop's brain writes the reply the owner reads.

    The turn's own answer call meets this authority before it is sent (`precall_author_verdict` at the router's
    provider seam); the loop's steps reach that seam under the step role, which the authority does not judge. On
    CI #697/#699 a model pinned at a paid lane that had not passed the answer check was refused by the turn
    ("hasn't passed VOOL's answer check yet") after the loop had already sent it two generations. Unreadable: no.
    """
    try:
        from core.final_answer_authorship import FINAL_ANSWER_ROLE, decide_final_answer_author

        decision = decide_final_answer_author(
            request_text=request_text,
            author_role=FINAL_ANSWER_ROLE,
            requested_manifest=manifest,
            requested_model=str(getattr(manifest, "provider_id", "") or ""),
            allow_escalation=False,
        )
        return bool(decision.eligible)
    except Exception:
        return False


@dataclass(frozen=True)
class _StepTask:
    """The identity and size one paid loop step's reservation binds to (the turn's own task id)."""

    task_id: str
    task_summary: str
    prompt_tokens: int
    max_output_tokens: int


def _prompt_token_ceiling(text: str) -> int:
    ascii_chars = sum(1 for ch in text if ord(ch) < 128)
    return max(1, (ascii_chars + 3) // 4 + (len(text) - ascii_chars))


def _reserve_step(
    manifest: Any, context: dict[str, Any], messages: list[dict[str, str]], *, fallback_task_id: str = ""
) -> tuple[Any, Any, dict[str, Any]]:
    """A paid cloud model's step reserves its own hold first, exactly as the router's paid gate needs.

    Each loop step is one call and gets one reservation sized for that call, under the owner's own
    caps; a free or local model needs none. Returns (authorization, task, call context); raises when
    the reservation is refused, so the step fails like any provider error and nothing is sent.
    """
    from core.agent_runtime.builder.pinned_generation import _manifest_needs_paid_reservation

    # One id for the whole loop, so the per-task cap adds every step of this turn together.
    turn_task_id = (
        str(context.get("task_id") or context.get("turn_id") or "").strip()
        or fallback_task_id
        or f"clean-loop-{uuid.uuid4().hex[:12]}"
    )
    task = _StepTask(
        task_id=turn_task_id,
        task_summary="clean loop step on the owner's own cloud model",
        prompt_tokens=_prompt_token_ceiling("".join(str(m.get("content") or "") for m in messages)),
        max_output_tokens=_MAX_OUTPUT_TOKENS,
    )
    if not _manifest_needs_paid_reservation(manifest):
        return None, task, context
    from core.paid_call_reservation import reserve_owner_pick_paid_call

    subtask = f"clean_loop_step_{uuid.uuid4().hex[:12]}"
    call_context = {**context, "task_id": turn_task_id, "subtask_id": subtask}
    denial: dict[str, str] = {}
    authorization = reserve_owner_pick_paid_call(
        manifest=manifest,
        task=task,
        source_context=call_context,
        task_kind="clean_local_loop",
        call_role="clean_loop_step",
        denial=denial,
    )
    if authorization is None:
        raise RuntimeError(f"paid_call_refused:{denial.get('reason') or 'not_authorized_or_reserved'}")
    return authorization, task, {**call_context, "authorized_paid_call": authorization, "model_call_role": "clean_loop_step"}


def make_brain(router: Any, manifest: Any, source_context: dict[str, Any] | None) -> Callable[[list[dict[str, str]]], str]:
    """A `messages -> text` callable over the router's provider seam for one manifest."""
    from adapters.base_adapter import ModelRequest

    loop_task_id = f"clean-loop-{uuid.uuid4().hex[:12]}"

    def call(messages: list[dict[str, str]]) -> str:
        call.completed_response = {}
        from core import runtime_active_clock
        from core.clean_loop.loop import BoundaryStop, carries_owner_evidence
        from core.disclosure.wire import STOP_NOTE_KEY
        from core.memory_first_router import _release_undispatched_pin_reservation
        from core.paid_call_reservation import release_owner_pick_paid_call
        from core.provider_call_deadline import bind_provider_deadline

        stop_note: dict[str, str] = {}
        system = next((m["content"] for m in messages if m.get("role") == "system"), "")
        last_user = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
        request = ModelRequest(
            task_kind="clean_local_loop",
            prompt=last_user,
            system_prompt=system,
            messages=[dict(m) for m in messages],
            temperature=0.0,
            max_output_tokens=_MAX_OUTPUT_TOKENS,
            output_mode="plain_text",
            reasoning_mode="disabled",
            # What the loop read on the owner's computer rides in these messages: on a cloud brain the
            # disclosure boundary previews it like any other request that carries the owner's files,
            # and says in `stop_note` when the owner's answer (or a preview this caller cannot show)
            # stopped the step. The router copies metadata per call, so the shared dict carries it back.
            metadata={"clean_local_loop": True, "_disclosure_carries_files": carries_owner_evidence(messages),
                      STOP_NOTE_KEY: stop_note},
            allow_response_control_retry=False,
            allow_provider_retry=False,
        )
        context = bind_provider_deadline(
            {k: v for k, v in dict(source_context or {}).items() if k != "runtime_event_stream_id"},
            turn_deadline_monotonic=runtime_active_clock.monotonic() + _CALL_SECONDS,
            cleanup_margin_seconds=0.0,
            reason="clean local loop step",
        )
        authorization, task, context = _reserve_step(manifest, context, messages, fallback_task_id=loop_task_id)
        try:
            _adapter, response, error = router._invoke_manifest(
                manifest=manifest,
                request=request,
                output_mode="plain_text",
                task=task if authorization is not None else None,
                source_context=context,
            )
        except BaseException:
            # The invoke loop settles or releases what it handled; one that escaped it has an unknown
            # dispatch state, so it is held as possibly billed rather than handed back.
            if authorization is not None:
                release_owner_pick_paid_call(
                    authorization, reason="call_failed", source_context=context, call_role="clean_loop_step"
                )
            if stop_note:
                raise BoundaryStop(stop_note.get("kind", ""), stop_note.get("message", "")) from None
            raise
        if response is None or error:
            if authorization is not None:
                # A refusal before any request was built leaves the hold standing: hand it back
                # (a no-op on one the invoke loop already settled or released).
                _release_undispatched_pin_reservation(authorization, source_context=context)
            if stop_note:
                # The owner's cloud boundary stopped this step before anything was sent.
                raise BoundaryStop(stop_note.get("kind", ""), stop_note.get("message", ""))
            raise RuntimeError(str(error or "no_response"))
        call.completed_response = {
            "model_call_id": str(getattr(response, "model_call_id", "") or ""),
            "response_id": str(getattr(response, "response_id", "") or ""),
            "model_id": str(getattr(manifest, "model_name", "") or ""),
            "provider_id": str(getattr(manifest, "provider_id", "") or ""),
        }
        return str(getattr(response, "output_text", "") or "")

    return call


def model_label(manifest: Any) -> tuple[str, str]:
    return str(getattr(manifest, "provider_id", "") or ""), str(getattr(manifest, "model_name", "") or "")


__all__ = [
    "CLOUD_ENV",
    "MODEL_ENV",
    "auto_local_manifest",
    "cloud_enabled",
    "make_brain",
    "model_label",
    "resolve_cloud_manifest",
    "resolve_local_manifest",
]
