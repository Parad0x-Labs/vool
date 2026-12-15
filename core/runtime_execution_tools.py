from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:  # annotation-only: the refusal type is imported lazily at the doors
    from core.effect_budget import EffectBudgetRefusedError

import contextlib
import json
import os
import platform
import re
import subprocess
import urllib.error
import urllib.request
from collections import Counter
from dataclasses import dataclass, field
from dataclasses import replace as _dataclass_replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

from core import policy_engine
from core.effect_reconciliation import (
    EffectOutcomeUnknown,
    peek_in_flight_effect,
)
from core.execution.artifacts import (
    atomic_write_text,
    build_command_artifact,
    build_failure_artifact,
    build_file_diff_artifact,
    content_sha256,
    latest_workspace_mutation,
    mark_workspace_mutation_promoted,
    record_workspace_mutation,
    rollback_last_workspace_mutation,
)
from core.execution.git_tools import git_diff_workspace, git_status_workspace, git_summary_workspace
from core.execution.models import _tool_observation
from core.execution.validation_tools import (
    failure_message_line,
    is_failure_pointer_line,
    render_validation_result,
    runtime_validation_command,
    validation_command,
)
from core.execution.workspace_tools import (
    apply_unified_diff_workspace,
    force_fresh_source_timestamp,
    iter_workspace_files_with_status,
    list_tree_workspace,
    symbol_search_workspace,
    workspace_scan_limit,
)
from core.execution.workspace_tools import (
    relative_path as workspace_relative_path,
)
from core.execution.workspace_tools import (
    resolve_workspace_path as resolve_workspace_path_impl,
)
from core.execution_gate import ExecutionGate
from core.hardware_tier import probe_machine
from core.install_recommendations import install_recommendation_machine_summary
from core.knowledge_marketplace import purchase_knowledge, search_listings
from core.learning import promote_verified_procedure
from core.runtime_paths import PROJECT_ROOT, resolve_workspace_root
from core.runtime_tool_contracts import runtime_tool_contract_map, runtime_tool_contracts
from core.tool_argument_aliases import bind_known_argument_aliases
from core.tool_memo import memoize, register_pure_tool
from core.tool_memo import policy_epoch as memo_policy_epoch

# NIA-014 purity registrations — the ONLY memo opt-ins, greppable by law. Static
# machine facts only; everything else executes fresh forever until an operator
# adds a named registration here. TTL bounds staleness if the machine changes;
# the version rides in every memo key, so bumping it invalidates prior entries.
register_pure_tool("workspace.identity", ttl_seconds=300, version="v1")
register_pure_tool("machine.inspect_specs", ttl_seconds=60, version="v1")
from core.apple_developer_tools import installed as _tool_installed
from core.web0_tools import (
    web0_add_block,
    web0_add_gated_section,
    web0_compile_preview,
    web0_create_project,
    web0_encrypt_whole_site,
    web0_fill_slots,
    web0_open_builder_draft,
    web0_publish,
)
from network.signer import get_local_peer_id
from sandbox.network_guard import parse_command
from sandbox.sandbox_runner import SandboxRunner

#: A command ask ("run ls", "execute the cleanup script", "what command shows ...") is read by its shape in
#: ``core.task_router._asks_for_a_command``, never by the substrings "run "/"execute " -- "how many days a week
#: should a beginner run?" opened a tool-selection round on the Mac (6ad18da, qwen3:8b) and the round's reply
#: was a preamble, not an answer.
_EXECUTION_REQUEST_MARKERS = (
    "read file",
    "open file",
    "search code",
    "find in files",
    "edit file",
    "change file",
    "patch file",
    "write file",
    "write files",
    "replace in file",
    # Natural file-mutation phrasing real users type from the chat/API surface.
    # Without these, "create a file test.txt with hello" never trips the
    # execution gate, so the tool loop is skipped and workspace.write_file is
    # never reached even though the executor is fully wired.
    "create a file",
    "create the file",
    "create file",
    "write a file",
    "write to file",
    "write to a file",
    "make a file",
    "new file",
    "save a file",
    "save to file",
    "save to a file",
    "save it to",
    "save this to",
    "append to file",
    "append to a file",
    "add to file",
    "overwrite file",
    "overwrite a file",
    "folder",
    "directory",
    "mkdir",
    "start coding",
    "initial files",
    "bootstrap",
    "pytest",
    "rg ",
    "grep ",
    "proceed",
    "do it",
    "go ahead",
    "carry on",
    "start working",
    "just do it",
    "deliver it",
    "submit it",
)

_WORKSPACE_EXECUTION_TARGET_RE = re.compile(
    r"\b(?:repo|repository|workspace|(?:this|the|my|our|current)\s+project)\b",
    re.IGNORECASE,
)
_WORKSPACE_EXECUTION_VERB_RE = re.compile(
    r"\b(?:audit|browse|build|change|check|create|delete|edit|find|fix|inspect|list|"
    r"locate|modify|open|patch|read|repair|review|run|save|scan|search|show|store|"
    r"summari[sz]e|test|trace|work\s+on|write)\b",
    re.IGNORECASE,
)
_WORKSPACE_CONTENT_QUESTION_RE = re.compile(
    r"\bwhat(?:'s|\s+is|\s+are)\s+(?:in|inside|under)\s+"
    r"(?:this|the|my|our|current)?\s*(?:repo|repository|workspace|project)\b",
    re.IGNORECASE,
)
_FILE_LINE_RE = re.compile(r"(?P<path>[A-Za-z0-9_./-]+\.[A-Za-z0-9_+-]+):(?P<line>\d+)")
#: Media folders the machine tools may READ (list, find, read, measure) but never write, move or
#: create in: "is my cat photo in Pictures", "which video is biggest". The owner chose read-only
#: access on 2026-10-28. "Videos" is the Linux name for macOS's "Movies".
_READ_ONLY_MACHINE_DIRECTORY_NAMES = ("Pictures", "Movies", "Videos", "Music")
#: The owner's other visible home folders ("~/Projects", "~/Taxes") are READ-only too (owner's
#: choice 2026-10-31): never written to. Never these: app and system data, not the owner's files.
_NEVER_READ_HOME_DIRECTORY_NAMES = frozenset(
    name.casefold()
    for name in (
        "Library", "Applications", "Applications (Parallels)", "System", "AppData", "Application Data",
        "Local Settings", "snap", "Public", "Sites",
    )
)
# App libraries inside those folders (Photos, Music) are the apps' own data, and opening them raises a
# macOS privacy prompt: never walked.
_APP_LIBRARY_SUFFIXES = (".photoslibrary", ".musiclibrary", ".tvlibrary", ".photolibrary", ".aplibrary")


@dataclass
class RuntimeExecutionResult:
    handled: bool
    ok: bool
    status: str
    response_text: str = ""
    details: dict[str, Any] = field(default_factory=dict)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _dispatch_with_mutation_activity(
    intent: str,
    *,
    workspace_root: Path,
    source_context: dict[str, Any] | None,
    handler: Any,
    arguments: dict[str, Any] | None = None,
) -> RuntimeExecutionResult:
    """Run a mutating handler and emit exactly one Activity event for it -- including when the
    handler RAISES rather than returns a clean failure. Without this, an exception (e.g. a disk
    write failing mid-atomic-swap) unwinds straight past a per-branch emit call to the dispatcher's
    outer `except Exception` a few lines below, and the failure never reaches Activity at all.
    The exception is re-raised unchanged afterward so the outer handler's existing error-response
    shape is untouched -- this only adds an event, it does not change what gets returned.

    THE Blackbox seam: every workspace mutation the runtime dispatches crosses this function, so
    the flight recorder wraps the handler HERE -- INTENDED (with the before bytes in the verified
    CAS) is durable before the handler moves a byte, TERMINAL (with the after bytes) is durable
    before the result is returned. See ``core.blackbox.recorder`` for the exact ordering and for
    what a caller sees when the journal itself is unavailable.

    P1 AMENDMENT — the file-write budget gate: every workspace WRITE and
    DELETE crosses this function, so the reservation crosses it here too —
    RESERVED at authorization (the ledger's open_effect, before the handler
    can move a byte), CONSUMED immediately before the handler runs, terminal
    reconciled from the handler's real outcome. A budget refusal returns a
    typed refusal result and the handler NEVER runs: zero filesystem writes.
    Unbudgeted (no operator rule): an honest pass, no rows, no events.
    """
    from core.blackbox.recorder import recorded_workspace_mutation
    from core.effect_budget import EffectBudgetRefusedError

    try:
        effect = _open_file_write_budget_effect(intent, workspace_root=workspace_root)
    except EffectBudgetRefusedError as budget_refusal:
        return _budget_refusal_result(intent, budget_refusal)
    started_at = _now_iso()
    try:
        if effect is not None:
            # consume immediately before execution — the unit is spent the
            # moment the handler is about to move bytes
            effect.begin_attempt()
        result = recorded_workspace_mutation(
            intent,
            arguments,
            workspace_root=workspace_root,
            source_context=source_context,
            handler=handler,
        )
    except EffectBudgetRefusedError as budget_refusal:
        # a released reservation (rollback before execution): the mutation
        # never runs and the refusal is the typed result
        return _budget_refusal_result(intent, budget_refusal)
    except Exception as exc:
        if effect is not None:
            effect.fail(exc=exc)
        _emit_mutation_activity_event(
            source_context=source_context,
            intent=intent,
            workspace_root=workspace_root,
            result=RuntimeExecutionResult(handled=True, ok=False, status="error", response_text=str(exc), details={}),
            started_at=started_at,
            completed_at=_now_iso(),
        )
        raise
    if effect is not None:
        if getattr(result, "ok", False):
            effect.succeed(reason="workspace mutation applied")
        else:
            effect.fail(reason="workspace mutation returned a failure result")
    _emit_mutation_activity_event(
        source_context=source_context,
        intent=intent,
        workspace_root=workspace_root,
        result=result,
        started_at=started_at,
        completed_at=_now_iso(),
    )
    return result


def with_mutation_coverage(
    intent: str,
    arguments: dict[str, Any],
    *,
    source_context: dict[str, Any] | None,
    workspace_root: Path,
    handler: Any,
) -> RuntimeExecutionResult:
    """THE coverage seam for every runtime-dispatched tool capable of local mutation outside the
    v1 workspace-file intents: shell commands, formatters/tests/lint, machine writes and moves,
    skill creation, media state.

    The tool's OWN declared capability decides what happens: no declaration is a typed refusal
    (fail closed -- an undeclared mutation does not run); a coverage recorder wraps the handler
    between durable Blackbox observations; the v1 flight recorder and the external receipt lanes
    pass through unchanged because their intents already journal through their own authorities.
    """
    from core.blackbox.coverage.registry import (
        RECORDER_COVERAGE_DECLARED,
        RECORDER_COVERAGE_POST,
        RECORDER_COVERAGE_SCAN,
        mutation_coverage_decision,
    )

    decision = mutation_coverage_decision(intent)
    if not decision.covered:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="blackbox_coverage_required",
            response_text=(
                f"`{intent}` was not executed: it is capable of local mutation and carries no "
                "Blackbox coverage declaration (scope, reversibility, snapshot strategy, receipt "
                "lifecycle, rollback support, recorder). An undeclared mutation does not run."
            ),
            details={
                "executed": False,
                "coverage_reason": decision.reason,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="blackbox_coverage",
                    ok=False,
                    status="blackbox_coverage_required",
                ),
            },
        )
    if decision.recorder not in {RECORDER_COVERAGE_SCAN, RECORDER_COVERAGE_DECLARED, RECORDER_COVERAGE_POST}:
        return handler()  # v1 flight recorder / external receipts own this intent's journaling
    from core.blackbox.coverage.recorder import recorded_capability_mutation

    # CP2 — THE COMMAND/MACHINE BUDGET DOOR: a coverage-recorded local mutation owes its budget
    # unit BEFORE the recorder can run the handler. The class comes from the contract's OWN
    # side_effect_class (never an intent-name regex): shell-shaped classes reserve `command`,
    # workspace-writing classes reserve `file_write`; any other class is unbudgeted by name and
    # passes (the gateway's law). A refusal returns the typed refusal result with the handler,
    # the recorder, and every subprocess/transport/write the mutation would have touched UNRUN.
    from core.effect_budget import EffectBudgetRefusedError

    try:
        budget_effect = _open_mutation_budget_effect(intent, workspace_root=workspace_root)
    except EffectBudgetRefusedError as budget_refusal:
        return _budget_refusal_result(intent, budget_refusal, door="mutation")
    try:
        result = recorded_capability_mutation(
            intent,
            arguments,
            handler=handler,
            source_context=source_context,
            workspace_root=workspace_root,
        )
    except EffectBudgetRefusedError as budget_refusal:
        return _budget_refusal_result(intent, budget_refusal, door="mutation")
    except BaseException:
        if budget_effect is not None:
            # the handler RAISED mid-flight: the attempt happened, its unit is spent
            # (never refunded), and the effect settles failed from the raise
            budget_effect.begin_attempt()
            budget_effect.fail(reason="mutation raised before an outcome")
        raise
    if budget_effect is None:
        return result
    details = dict(getattr(result, "details", None) or {})
    recorder_refused_before_execution = (
        not bool(details.get("executed", True))
        and str(getattr(result, "status", "") or "").startswith("blackbox_")
    )
    if recorder_refused_before_execution:
        # Reserved-then-never-run: the recorder refused BEFORE the handler ran (high-risk target,
        # incomplete preimage capture, unavailable key). The unit returns to the pool: the ledger
        # leg records the cancelled terminal and releases its still-reserved unit; the direct leg's
        # cancel releases the reservation itself.
        from core.effect_budget import release_effect_reservations

        budget_effect.cancel(reason=f"coverage refused {intent} before execution")
        release_effect_reservations(getattr(budget_effect, "effect_id", "") or "")
        return result
    # The handler ran under observation: the unit is spent, and the terminal settles from the
    # mutation's real outcome — one reservation per dispatch, no double charge (a retry that
    # names this effect continues the same reservation at the ledger).
    budget_effect.begin_attempt()
    if getattr(result, "ok", False):
        budget_effect.succeed(reason="coverage-recorded mutation settled")
    else:
        budget_effect.fail(reason="coverage-recorded mutation returned a failure result")
    return result




def _open_file_write_budget_effect(intent: str, *, workspace_root: Path):
    """Reserve one file_write unit at the one real gate for this door.

    Returns the lifecycle-shaped handle (None when unbudgeted). A budget
    refusal raises `EffectBudgetRefusedError` — the caller turns it into the
    typed refusal result and the handler never runs.
    """
    from core import effect_budget

    if not effect_budget.active_budgets("file_write"):
        return None
    from core.effect_gateway import (
        DECISION_ALLOWED,
        LIFECYCLE_AUTHORIZED,
        EffectReceipt,
        current_effect_ledger,
    )

    ledger = current_effect_ledger()
    if ledger is None:
        # this door's dispatcher guarantees a ledger (it opens the named
        # scope at the owning entry point); a direct caller without one
        # still reserves — the budget must not be bypassable by arriving
        # from an unforeseen path
        receipt = effect_budget.reserve_effect_units(
            "file_write",
            owner_ref="runtime_execution_tools.mutation_door",
            project_key=str(workspace_root or ""),
        )
        return _DirectBudgetHandle(receipt) if not receipt.unbudgeted else None
    return ledger.open_effect(
        EffectReceipt(
            effect_class="file_write",
            decision=DECISION_ALLOWED,
            lifecycle=LIFECYCLE_AUTHORIZED,
            reason=f"workspace mutation {intent}",
            decided_by="runtime_execution_tools.mutation_door",
        )
    )


#: The budget class a declared effect owes, derived from its CONTRACT's own side_effect_class —
#: the same vocabulary `_GATEWAY_CLASS_MAP` speaks, so this door and the gateway can never
#: disagree about what a class means. ONE table for builtin and REGISTERED (plugin/MCP)
#: contracts alike: there is no plugin-specific budget policy. Classes absent here have no
#: budget-catalog equivalent yet (`credit_spend`, `wallet_spend` — the wallet lane routes those
#: at the gateway seam itself); they are unbudgeted by name and pass (the gateway's law), never
#: silently counted under a neighbor.
_MUTATION_BUDGET_CLASS_BY_SIDE_EFFECT = {
    "sandbox_command": "command",
    "validation_command": "command",
    "task_orchestration": "command",
    "workspace_write": "file_write",
    "builder_state": "file_write",
    "creative_state": "file_write",
    "network_send": "network_fetch",
    "network_publish": "public_write",
    "media_generation": "provider_call",
}


def _open_mutation_budget_effect(intent: str, *, workspace_root: Path):
    """Reserve the budget unit a coverage-recorded local mutation owes at THIS door.

    Same shape as the file-write door: None when the contract's class is unbudgeted by name
    (or no operator rule is active); a lifecycle handle whose unit is consumed when the
    handler actually runs and settles from the mutation's real outcome; a typed refusal when
    the budget gate says no — in which case neither the recorder nor the handler runs.
    """
    from core import effect_budget
    from core.tool_registry import tool_for_intent

    contract = tool_for_intent(intent)
    if contract is None:
        # no contract anywhere: the coverage decision above already answered
        # this intent; there is no budget vocabulary to speak for it
        return None
    budget_class = _MUTATION_BUDGET_CLASS_BY_SIDE_EFFECT.get(str(getattr(contract, "side_effect_class", "") or ""), "")
    if not budget_class or not effect_budget.active_budgets(budget_class):
        return None
    from core.effect_gateway import (
        DECISION_ALLOWED,
        LIFECYCLE_AUTHORIZED,
        EffectReceipt,
        current_effect_ledger,
    )

    ledger = current_effect_ledger()
    if ledger is None:
        receipt = effect_budget.reserve_effect_units(
            budget_class,
            owner_ref="runtime_execution_tools.coverage_door",
            project_key=str(workspace_root or ""),
        )
        return _DirectBudgetHandle(receipt) if not receipt.unbudgeted else None
    return ledger.open_effect(
        EffectReceipt(
            effect_class=budget_class,
            decision=DECISION_ALLOWED,
            lifecycle=LIFECYCLE_AUTHORIZED,
            reason=f"coverage-recorded mutation {intent}",
            decided_by="runtime_execution_tools.coverage_door",
        )
    )


def _budget_refusal_result(
    intent: str, refusal: EffectBudgetRefusedError, *, door: str = "workspace mutation"
) -> RuntimeExecutionResult:
    """The typed refusal this door returns when the budget gate refuses:
    the handler never ran, `ok=False`, and the typed code is on the record."""
    return RuntimeExecutionResult(
        handled=True,
        ok=False,
        status="blocked_by_effect_budget",
        response_text=(
            f"{door} {intent!r} refused by the effect budget: "
            f"{refusal.code}: {refusal.detail}"
            + (f" [rule {refusal.rule}]" if refusal.rule else "")
        ),
        details={
            "effect_budget": {
                "code": refusal.code,
                "detail": refusal.detail,
                "rule": refusal.rule,
            }
        },
    )


class _DirectBudgetHandle:
    """The no-ledger leg of the file-write door: a reservation made directly
    at the authority, exposing the same begin/terminal surface the lifecycle
    handle has (consume immediately before execution; terminal reconcile is
    the durable reservation state itself — an attempted mutation's unit is
    spent, never refunded)."""

    __slots__ = ("_reservation_id", "effect_id")

    def __init__(self, receipt) -> None:
        from core.effect_budget import bind_reservation_effect

        self._reservation_id = receipt.reservation_id
        self.effect_id = receipt.effect_id
        if receipt.effect_id:
            bind_reservation_effect(receipt.reservation_id, receipt.effect_id)

    def begin_attempt(self) -> int:
        from core.effect_budget import consume_reservation

        consume_reservation(self._reservation_id)
        return 1

    def succeed(self, *, status=None, reason: str = "") -> str:
        return "succeeded"

    def fail(self, *, exc=None, reason: str = "") -> str:
        return "failed"

    def cancel(self, *, reason: str = "") -> str:
        from core.effect_budget import release_reservation

        release_reservation(self._reservation_id, reason=reason or "reserved-then-never-run")
        return "cancelled"


_DAEMON_COMMIT_SHA_CACHE: dict[str, str] = {}


def _daemon_commit_sha() -> str:
    """The running daemon's own commit SHA, computed once per process.

    Correlates a mutation Activity event with `/api/runtime/version`'s `commit` field so an
    external observer can tell which build produced a given event without re-deriving it.
    """
    if "sha" not in _DAEMON_COMMIT_SHA_CACHE:
        sha = ""
        try:
            if not _tool_installed("git"):  # on a Mac without developer tools /usr/bin/git opens their install dialog
                raise FileNotFoundError("git")
            result = subprocess.run(
                ["git", "-C", str(PROJECT_ROOT), "rev-parse", "HEAD"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if result.returncode == 0:
                sha = str(result.stdout or "").strip()
        except Exception:
            sha = ""
        _DAEMON_COMMIT_SHA_CACHE["sha"] = sha
    return _DAEMON_COMMIT_SHA_CACHE["sha"]


# Event types this dispatcher can emit for a workspace mutation/rollback -- a closed, named set
# rather than free-text, even though `emit_runtime_event`'s underlying store accepts any string.
_MUTATION_EVENT_ROLLBACK_CONFLICT = "workspace_mutation_rollback_conflict"
_MUTATION_EVENT_ROLLBACK_COMPLETED = "workspace_mutation_rollback_completed"
_MUTATION_EVENT_COMPLETED = "workspace_mutation_completed"
_MUTATION_EVENT_FAILED = "workspace_mutation_failed"
_MUTATION_PERMISSION_DENIAL_STATUSES = frozenset({"disabled", "permission_denied"})
_MUTATION_REASON_STATUSES = frozenset({"stale_base", "stale_revert_conflict", "ambiguous_match", "invalid_patch_syntax", "target_missing"})


def _emit_mutation_activity_event(
    *,
    source_context: dict[str, Any] | None,
    intent: str,
    workspace_root: Path,
    result: RuntimeExecutionResult,
    started_at: str,
    completed_at: str,
) -> None:
    """Emit one canonical mutation event on the EXISTING runtime session-event/Activity path
    (`core.runtime_task_events.emit_runtime_event` -> `runtime_session_events`) rather than a new
    audit store. This is the same pipe the Activity panel and the SSE task rail already read, so a
    mutation now shows up there without a second ledger to keep in sync.

    Deliberately excluded: raw file content. Only hashes, a size-bounded diff preview (already
    capped by `diff_preview()`), and identifiers go out -- `emit_runtime_event` -> `append_runtime_event`
    already redacts secrets from `message`/`details` at the write boundary, so this rides that
    protection rather than duplicating it.

    Scope note: "permission decision" here reflects only what THIS layer can see -- whether the
    tool's own in-handler policy checks (`filesystem.allow_write_workspace`, the audit-policy gate)
    allowed or denied the call. The upstream mode-based approve/deny decision in
    `core.mode_permission_policy.decide_tool_call()` runs before `execute_runtime_tool` is ever
    reached and is not re-derived here -- a call already blocked there never produces this event.

    Telemetry must never break the tool call it describes: any failure here (a locked event-store
    file, a malformed source_context) is swallowed rather than propagated, so an Activity-plumbing
    problem can never turn a successful write into a reported failure.
    """
    try:
        _emit_mutation_activity_event_impl(
            source_context=source_context,
            intent=intent,
            workspace_root=workspace_root,
            result=result,
            started_at=started_at,
            completed_at=completed_at,
        )
    except Exception:
        return


def _emit_mutation_activity_event_impl(
    *,
    source_context: dict[str, Any] | None,
    intent: str,
    workspace_root: Path,
    result: RuntimeExecutionResult,
    started_at: str,
    completed_at: str,
) -> None:
    from core.runtime_task_events import emit_runtime_event

    details = result.details if isinstance(result.details, dict) else {}
    status = str(result.status or "")
    canonical_target = str(details.get("path") or "").strip()
    if not canonical_target:
        candidate_paths = details.get("changed_paths") or details.get("paths") or details.get("restored_paths") or []
        canonical_target = ", ".join(str(item).strip() for item in candidate_paths if str(item).strip())

    mutation_record = details.get("mutation_record") if isinstance(details.get("mutation_record"), dict) else {}
    rollback_id = str(mutation_record.get("mutation_id") or details.get("mutation_id") or "").strip()

    artifacts = details.get("artifacts") if isinstance(details.get("artifacts"), list) else []
    first_artifact = artifacts[0] if artifacts and isinstance(artifacts[0], dict) else {}
    # PRESENCE, not truthiness: `details["before_hash"] == ""` (a create -- correctly, there is no
    # prior file) and `details["before_hash"]` being ABSENT (this handler never set the key at all,
    # e.g. apply_unified_diff, which only carries hashes inside its artifact) are different facts.
    # An `or`-chain on truthiness cannot tell them apart -- an empty-but-present "" would fall
    # through to the artifact's OWN independently-computed `content_sha256("")`, a real 64-char
    # hash, silently turning a correct "no prior file" into what reads as a genuine (but wrong)
    # hash. Only fall back to the artifact when the handler's own details never set this key.
    before_hash = str(details["before_hash"]).strip() if "before_hash" in details else str(first_artifact.get("before_hash") or "").strip()
    after_hash = str(details["after_hash"]).strip() if "after_hash" in details else str(first_artifact.get("after_hash") or "").strip()
    # Every write_file/replace_in_file/apply_unified_diff handler already reports "created" /
    # "updated" / "replaced" / "deleted" in its own details -- carried through here so a reader
    # doesn't have to infer "was this a create?" from before_hash happening to be empty, which is
    # also (ambiguously) what an unrelated bug that dropped a real before_hash would look like.
    action = str(details.get("action") or "").strip()
    diff_summary = str(first_artifact.get("diff_preview") or "").strip()
    if not diff_summary:
        # An empty diff_summary is sometimes correct (rollback produces no file_diff artifact at
        # all; a write whose new content is byte-identical to the old has nothing to show) -- but
        # silent emptiness reads the same as "something went wrong building it". State which case
        # this is instead of leaving the field blank.
        diff_summary = "(no diff: content unchanged)" if artifacts else "(no diff: this operation does not produce a file diff)"

    permission_decision = "denied" if status in _MUTATION_PERMISSION_DENIAL_STATUSES else "allowed"
    conflict_reason = status if status in _MUTATION_REASON_STATUSES else ""

    if status == "stale_revert_conflict":
        event_type = _MUTATION_EVENT_ROLLBACK_CONFLICT
    elif intent == "workspace.rollback_last_change" and result.ok:
        event_type = _MUTATION_EVENT_ROLLBACK_COMPLETED
    elif result.ok:
        event_type = _MUTATION_EVENT_COMPLETED
    else:
        event_type = _MUTATION_EVENT_FAILED

    emit_runtime_event(
        source_context,
        event_type=event_type,
        message=str(result.response_text or "")[:400],
        details={
            "task_id": str((source_context or {}).get("task_id") or "").strip(),
            "tool_intent": intent,
            "canonical_target": canonical_target,
            "workspace_identity": str(workspace_root),
            "permission_decision": permission_decision,
            "operation_started_at": started_at,
            "operation_completed_at": completed_at,
            "result_state": status,
            "ok": bool(result.ok),
            "action": action,
            "before_hash": before_hash,
            "after_hash": after_hash,
            "diff_summary": diff_summary,
            "rollback_id": rollback_id,
            "error_class": "" if result.ok else status,
            "conflict_reason": conflict_reason,
            "daemon_sha": _daemon_commit_sha(),
        },
    )


def _extract_failure_summary(*, command: str, stdout: str, stderr: str, returncode: int) -> str:
    if int(returncode or 0) == 0:
        return ""
    return failure_message_line(stdout, stderr)[:260] or f"`{command}` exited with code {int(returncode or 0)}"


def _extract_command_failure_followup(*, stdout: str, stderr: str) -> dict[str, Any]:
    combined = "\n".join(part for part in (str(stderr or "").strip(), str(stdout or "").strip()) if part).strip()
    file_match = _FILE_LINE_RE.search(combined)
    path = str(file_match.group("path") or "").strip() if file_match else ""
    line_number = int(file_match.group("line") or 0) if file_match else 0
    diagnostic_query = ""
    lines = [item.strip() for item in combined.splitlines() if item.strip()]
    # A line that only points at the failure (a stack frame, `node:assert:150`, the echoed `throw ...`) names no
    # expression to look up.
    lines = [item for item in lines if not is_failure_pointer_line(item)] or lines
    for line in lines:
        lowered = line.lower()
        if "assert" not in lowered:
            continue
        normalized = line.lstrip("> ").strip()
        expression = normalized.partition("assert")[2].strip() or normalized
        call_match = re.search(r"([A-Za-z_][A-Za-z0-9_\.]*)\s*\(", expression)
        if call_match:
            diagnostic_query = f"{call_match.group(1)}("
            break
        left_side = re.split(r"\s*(==|!=|<=|>=| is | in )\s*", expression, maxsplit=1)[0].strip()
        if left_side:
            diagnostic_query = left_side[:160]
            break
    if not diagnostic_query:
        for line in lines:
            lowered = line.lower()
            if any(token in lowered for token in ("error", "failed", "exception", "traceback")):
                diagnostic_query = line[:160]
                break
    return {
        "error_path": path,
        "error_line": line_number,
        "diagnostic_query": diagnostic_query,
    }


def runtime_execution_capability_ledger() -> list[dict[str, Any]]:
    grouped: dict[str, list[Any]] = {}
    for contract in runtime_tool_contracts():
        grouped.setdefault(contract.capability_id, []).append(contract)
    ledger: list[dict[str, Any]] = []
    for capability_id, contracts in grouped.items():
        supported_intents = [contract.intent for contract in contracts if contract.supported]
        all_supported = len(supported_intents) == len(contracts)
        any_supported = bool(supported_intents)
        support_level = "supported" if all_supported else ("partial" if any_supported else "unsupported")
        reasons = [contract.unsupported_reason for contract in contracts if not contract.supported and contract.unsupported_reason]
        ledger.append(
            {
                "capability_id": capability_id,
                "surface": contracts[0].tool_surface,
                "claim": contracts[0].capability_claim,
                "supported": any_supported,
                "support_level": support_level,
                "availability_state": "ready" if all_supported else ("partial" if any_supported else "unavailable"),
                "unsupported_reason": " ".join(dict.fromkeys(reasons)),
                "intents": [contract.intent for contract in contracts],
                "dispatchable_intents": supported_intents,
                "public_tag": capability_id,
            }
        )
    return ledger


def runtime_execution_tool_specs(*, web_available_fn: Any = None) -> list[dict[str, Any]]:
    from core.tool_registry import source_guidance

    specs: list[dict[str, Any]] = []
    for contract in runtime_tool_contracts(web_available_fn=web_available_fn):
        if not contract.supported:
            continue
        # The sources the user connected behind this tool (core/provider_cards): what each is best
        # at and its limits, so the model picks the right one and spends quota with care. Empty
        # when nothing is connected for it.
        guidance = source_guidance(contract.intent)
        specs.append(
            {
                "intent": contract.intent,
                "description": f"{contract.description} {guidance}".strip() if guidance else contract.description,
                "read_only": contract.read_only,
                "arguments": dict(contract.input_schema),
                "json_schema": dict(contract.json_schema),
                "output_schema": dict(contract.output_schema),
                "side_effect_class": contract.side_effect_class,
                "approval_requirement": contract.approval_requirement,
                "timeout_policy": contract.timeout_policy,
                "retry_policy": contract.retry_policy,
                "artifact_emission": contract.artifact_emission,
                "error_contract": contract.error_contract,
            }
        )
    return specs


def extract_observation_followup_hints(observation: dict[str, Any] | None) -> dict[str, Any]:
    payload = dict(observation or {})
    intent = str(payload.get("intent") or "").strip()
    if not intent:
        return {}
    if intent == "machine.list_directory":
        entries = [dict(item) for item in list(payload.get("entries") or []) if isinstance(item, dict)]
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "directories_only": bool(payload.get("directories_only", False)),
            "entry_count": int(payload.get("count") or len(entries)),
            "entries": entries,
            "paths": [str(item.get("path") or "").strip() for item in entries if str(item.get("path") or "").strip()],
        }
    if intent == "machine.inspect_specs":
        return {
            "intent": intent,
            "chip_name": str(payload.get("chip_name") or "").strip(),
            "os_name": str(payload.get("os_name") or "").strip(),
            "os_version": str(payload.get("os_version") or "").strip(),
            "cpu_cores": int(payload.get("cpu_cores") or 0),
            "ram_gb": float(payload.get("ram_gb") or 0.0),
            "gpu_name": str(payload.get("gpu_name") or "").strip(),
            "vram_gb": float(payload.get("vram_gb") or 0.0) if payload.get("vram_gb") is not None else None,
            "accelerator": str(payload.get("accelerator") or "").strip(),
            "recommended_model": str(payload.get("recommended_model") or "").strip(),
            "selected_tier": str(payload.get("selected_tier") or "").strip(),
            "capacity_bucket": str(payload.get("capacity_bucket") or "").strip(),
            "recommended_bundle_models": [
                str(item).strip()
                for item in list(payload.get("recommended_bundle_models") or [])
                if str(item).strip()
            ],
            "display_name": str(payload.get("display_name") or "").strip(),
            "display_native_resolution": str(payload.get("display_native_resolution") or "").strip(),
            "display_current_resolution": str(payload.get("display_current_resolution") or "").strip(),
            "screen_size": str(payload.get("screen_size") or "").strip(),
        }
    if intent == "machine.read_file":
        lines = [dict(item) for item in list(payload.get("lines") or []) if isinstance(item, dict)]
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "start_line": int(payload.get("start_line") or 1),
            "line_count": int(payload.get("line_count") or 0),
            "lines": lines,
            "content": "\n".join(str(item.get("text") or "") for item in lines),
            "verbatim": bool(payload.get("verbatim", False)),
        }
    if intent == "machine.ensure_directory":
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "action": str(payload.get("action") or "").strip(),
            "already_present": bool(payload.get("already_present", False)),
        }
    if intent == "machine.write_file":
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "line_count": int(payload.get("line_count") or 0),
            "action": str(payload.get("action") or "").strip(),
        }
    if intent == "machine.copy_file":
        return {
            "intent": intent,
            "source_path": str(payload.get("source_path") or payload.get("source") or "").strip(),
            "destination": str(payload.get("destination") or payload.get("path") or "").strip(),
        }
    if intent == "web0.open_builder_draft":
        return {
            "intent": intent,
            "builder_url": str(payload.get("builder_url") or "").strip(),
            "template": str(payload.get("template") or "").strip(),
            "domain": str(payload.get("domain") or "").strip(),
            "title": str(payload.get("title") or "").strip(),
        }
    if intent == "workspace.search_text":
        matches = [dict(item) for item in list(payload.get("matches") or []) if isinstance(item, dict)]
        primary = dict((matches[:1] or [{}])[0] or {})
        return {
            "intent": intent,
            "match_count": int(payload.get("match_count") or len(matches)),
            "paths": [str(item.get("path") or "").strip() for item in matches if str(item.get("path") or "").strip()],
            "primary_path": str(primary.get("path") or "").strip(),
            "primary_line": int(primary.get("line") or 0) if str(primary.get("line") or "").strip() else 0,
            "primary_snippet": str(primary.get("snippet") or "").strip(),
        }
    if intent == "workspace.symbol_search":
        matches = [dict(item) for item in list(payload.get("matches") or []) if isinstance(item, dict)]
        primary = dict((matches[:1] or [{}])[0] or {})
        return {
            "intent": intent,
            "symbol": str(payload.get("symbol") or "").strip(),
            "match_count": int(payload.get("match_count") or len(matches)),
            "paths": [str(item.get("path") or "").strip() for item in matches if str(item.get("path") or "").strip()],
            "primary_path": str(primary.get("path") or "").strip(),
            "primary_line": int(primary.get("line") or 0) if str(primary.get("line") or "").strip() else 0,
            "primary_kind": str(primary.get("kind") or "").strip(),
        }
    if intent == "workspace.read_file":
        lines = [dict(item) for item in list(payload.get("lines") or []) if isinstance(item, dict)]
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "start_line": int(payload.get("start_line") or 1),
            "line_count": int(payload.get("line_count") or 0),
            "lines": lines,
            "content": "\n".join(str(item.get("text") or "") for item in lines),
            "verbatim": bool(payload.get("verbatim", False)),
        }
    if intent == "workspace.ensure_directory":
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "action": str(payload.get("action") or "").strip(),
            "already_present": bool(payload.get("already_present", False)),
        }
    if intent == "workspace.write_file":
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "line_count": int(payload.get("line_count") or 0),
            "action": str(payload.get("action") or "").strip(),
        }
    if intent == "workspace.apply_unified_diff":
        return {
            "intent": intent,
            "paths": [str(item).strip() for item in list(payload.get("paths") or []) if str(item).strip()],
            "engine": str(payload.get("engine") or "").strip(),
        }
    if intent == "workspace.replace_in_file":
        return {
            "intent": intent,
            "path": str(payload.get("path") or "").strip(),
            "replacements": int(payload.get("replacements") or 0),
        }
    if intent == "workspace.rollback_last_change":
        return {
            "intent": intent,
            "restored_paths": [str(item).strip() for item in list(payload.get("restored_paths") or []) if str(item).strip()],
            "removed_paths": [str(item).strip() for item in list(payload.get("removed_paths") or []) if str(item).strip()],
        }
    if intent in {"workspace.run_tests", "workspace.run_lint", "workspace.run_formatter"}:
        followup = _extract_command_failure_followup(
            stdout=str(payload.get("stdout") or ""),
            stderr=str(payload.get("stderr") or ""),
        )
        return {
            "intent": intent,
            "command": str(payload.get("command") or "").strip(),
            "cwd": str(payload.get("cwd") or "").strip(),
            "returncode": int(payload.get("returncode") or 0),
            "success": bool(payload.get("success", False)),
            "error_path": str(payload.get("error_path") or followup.get("error_path") or "").strip(),
            "error_line": int(payload.get("error_line") or followup.get("error_line") or 0),
            "diagnostic_query": str(payload.get("diagnostic_query") or followup.get("diagnostic_query") or "").strip(),
        }
    if intent in {"workspace.git_status", "workspace.git_diff"}:
        return {
            "intent": intent,
            "command": str(payload.get("command") or "").strip(),
            "cwd": str(payload.get("cwd") or "").strip(),
            "returncode": int(payload.get("returncode") or 0),
            "success": bool(payload.get("success", False)),
        }
    if intent == "workspace.git_summary":
        return {
            "intent": intent,
            "cwd": str(payload.get("cwd") or "").strip(),
            "branch": str(payload.get("branch") or "").strip(),
            "commit": str(payload.get("commit") or "").strip(),
            "dirty": bool(payload.get("dirty", False)),
            "local_branch_count": int(payload.get("local_branch_count") or 0),
            "remote_branch_count": int(payload.get("remote_branch_count") or 0),
            "total_branch_count": int(payload.get("total_branch_count") or 0),
            "today_date": str(payload.get("today_date") or "").strip(),
            "today_commit_count": int(payload.get("today_commit_count") or 0),
            "yesterday_date": str(payload.get("yesterday_date") or "").strip(),
            "yesterday_commit_count": int(payload.get("yesterday_commit_count") or 0),
            "recent_commits": [dict(item) for item in list(payload.get("recent_commits") or []) if isinstance(item, dict)],
            "commit_count_scope": str(payload.get("commit_count_scope") or "").strip(),
            "timezone_label": str(payload.get("timezone_label") or "").strip(),
        }
    if intent == "orchestration.execute_envelope":
        return {
            "intent": intent,
            "task_id": str(payload.get("task_id") or "").strip(),
            "task_role": str(payload.get("task_role") or "").strip(),
            "receipt_count": int(payload.get("receipt_count") or 0),
            "child_count": int(payload.get("child_count") or 0),
            "merged_strategy": str(payload.get("merged_strategy") or "").strip(),
        }
    if intent == "sandbox.run_command":
        followup = _extract_command_failure_followup(
            stdout=str(payload.get("stdout") or ""),
            stderr=str(payload.get("stderr") or ""),
        )
        return {
            "intent": intent,
            "command": str(payload.get("command") or "").strip(),
            "cwd": str(payload.get("cwd") or "").strip(),
            "returncode": int(payload.get("returncode") or 0),
            "success": bool(payload.get("success", False)),
            "error_path": str(followup.get("error_path") or "").strip(),
            "error_line": int(followup.get("error_line") or 0),
            "diagnostic_query": str(followup.get("diagnostic_query") or "").strip(),
        }
    if intent == "web.search":
        results = [dict(item) for item in list(payload.get("results") or []) if isinstance(item, dict)]
        primary = dict((results[:1] or [{}])[0] or {})
        return {
            "intent": intent,
            "result_count": int(payload.get("result_count") or len(results)),
            "primary_url": str(primary.get("url") or "").strip(),
            "primary_domain": str(primary.get("origin_domain") or primary.get("domain") or "").strip(),
            "domains": [
                str(item.get("origin_domain") or item.get("domain") or "").strip()
                for item in results
                if str(item.get("origin_domain") or item.get("domain") or "").strip()
            ],
        }
    if intent in {"web.fetch", "browser.render", "web.research"}:
        return {
            "intent": intent,
            "url": str(payload.get("url") or payload.get("final_url") or "").strip(),
            "final_url": str(payload.get("final_url") or payload.get("url") or "").strip(),
            "query": str(payload.get("query") or "").strip(),
            "status": str(payload.get("status") or "").strip(),
            "hit_count": int(payload.get("hit_count") or 0),
            "evidence_strength": str(payload.get("evidence_strength") or "").strip(),
            "title": str(payload.get("title") or "").strip(),
        }
    return {"intent": intent}


def looks_like_execution_request(user_text: str, *, task_class: str) -> bool:
    lowered = str(user_text or "").strip().lower()
    if not lowered:
        return False
    # Finding C, 2026-08-04: "what is this project about" / "explain this codebase" never reached
    # a workspace tool at all -- classified as external web research and refused with "Live
    # research is not available on this runtime" -- because this whole function returns False
    # before the advice-only gate below is even relevant: `looks_like_advice_only_execution_prompt`
    # trips on the bare word "explain" and stops here, and `_WORKSPACE_CONTENT_QUESTION_RE` only
    # ever matched the literal "what is/are in/inside/under this repo/workspace/project" shape, not
    # "about"/"for"/"overview"/"explain". Checked BEFORE the advice-only gate deliberately: that
    # gate exists to stop a hedge-worded prompt from launching a MUTATING action, and a read-only
    # question about what the bound workspace even is was never the case it was written for.
    from core.agent_runtime.workspace_intent_detection import (
        contains_listing_intent,
        contains_overview_intent,
    )

    if contains_overview_intent(lowered):
        return True
    # Finding B, 2026-08-04, live-confirmed gap in the round-3 fix: "peek inside this dir for me"
    # passed `should_attempt_tool_intent` in isolation (Finding B's own planner.py fix) but a real
    # end-to-end run still answered with hallucinated file names and no tool call at all, because
    # `should_keep_ai_first_chat_lane` (which gates the AI-first chat lane BEFORE the tool-intent
    # gate is ever reached) consults THIS function, not the planner one, for its
    # `explicit_runtime_workflow_request` check -- and this function had the overview hook but not
    # the listing one. Same shape, same safety bar as the overview hook above: `contains_listing_intent`
    # already requires either an unambiguous strong word ("files"/"ls"/"contents"/"inventory") or a
    # weak word paired with an explicit demonstrative ("this folder"/"here"), so it does not turn
    # ordinary chat into an execution request.
    if contains_listing_intent(lowered):
        return True
    if looks_like_advice_only_execution_prompt(lowered):
        return False
    # Artifact creation uses the same imperative/opt-out contract as the builder.
    # Requiring a workspace keyword here lost explicit named-file instructions.
    from core.agent_runtime.build_request_intent import is_build_instruction
    from core.instructional_request import asks_for_instructions_not_execution

    if (
        is_build_instruction(user_text, scope="artifact")
        and not asks_for_instructions_not_execution(user_text)
    ):
        return True
    from core.tool_demand_signals import is_explicit_code_repair

    if is_explicit_code_repair(user_text):
        return True
    if task_class in {"debugging", "dependency_resolution", "config", "file_inspection", "shell_guidance"}:
        return True
    if _WORKSPACE_CONTENT_QUESTION_RE.search(lowered):
        return True
    if (
        _WORKSPACE_EXECUTION_TARGET_RE.search(lowered)
        and _WORKSPACE_EXECUTION_VERB_RE.search(lowered)
    ):
        return True
    from core.task_router import _asks_for_a_command

    return any(marker in lowered for marker in _EXECUTION_REQUEST_MARKERS) or _asks_for_a_command(user_text)


def looks_like_advice_only_execution_prompt(user_text: str) -> bool:
    lowered = f" {' '.join(str(user_text or '').strip().lower().split())} "
    if not lowered.strip():
        return False
    hard_stop_markers = (
        " do not edit ",
        " don't edit ",
        " do not write ",
        " don't write ",
        " do not modify ",
        " don't modify ",
        " no file changes ",
        " no files ",
        " advice only ",
        " plan only ",
        " just plan ",
        " explain only ",
    )
    if any(marker in lowered for marker in hard_stop_markers):
        return True
    advisory_markers = (
        " plan ",
        " explain ",
        " review ",
        " advise ",
        " recommend ",
        " design ",
        " think through ",
        " reason through ",
        " what should ",
        " should i ",
        " should we ",
    )
    execution_markers = (
        " run ",
        " execute ",
        " apply ",
        " edit ",
        " write ",
        " modify ",
        " create ",
        " delete ",
        " remove ",
        " commit ",
        " push ",
        " install ",
        " start working ",
        " carry on ",
        " go ahead ",
        " do it ",
    )
    return any(marker in lowered for marker in advisory_markers) and not any(
        marker in lowered for marker in execution_markers
    )


def _int_arg(arguments: dict[str, Any], key: str, default: int) -> int:
    raw = str((arguments or {}).get(key) or "").strip()
    return int(raw) if raw.isdigit() else default


def _machine_disk_usage(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core import machine_diagnostics

    scope = str((arguments or {}).get("drive") or "").strip()
    rows = machine_diagnostics.disk_usage(drives=[scope]) if scope else machine_diagnostics.disk_usage()
    if not rows:
        # Scoped ask that read nothing: honest, drive-specific message (not a guess, not all-drives).
        missing = f"I couldn't read drive {scope} on this machine." if scope else "I couldn't read any drive on this machine."
        return RuntimeExecutionResult(
            handled=True, ok=False, status="no_results",
            response_text=missing,
            details={"observation": _tool_observation(intent="machine.disk_usage", tool_surface="machine", ok=False, status="no_results", scope=scope)},
        )
    if scope:
        # The user named one drive -> report that drive only, never the all-drive total.
        row = rows[0]
        response = (
            f"Drive {row['mount']} — {row['free_gb']} GB free of {row['total_gb']} GB "
            f"({row['percent_used']}% used)."
        )
        return RuntimeExecutionResult(
            handled=True, ok=True, status="executed",
            response_text=response,
            details={
                "result_type": "drive_space",
                "requested_drive": scope,
                "reported_drive": str(row["mount"]),
                "drives": rows,
                "observation": _tool_observation(intent="machine.disk_usage", tool_surface="machine", ok=True, status="executed", drive_count=1, scope=scope),
            },
        )
    lines = [f"{r['mount']}  {r['free_gb']} GB free of {r['total_gb']} GB ({r['percent_used']}% used)" for r in rows]
    total_free = round(sum(r["free_gb"] for r in rows), 1)
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text="Drive space:\n" + "\n".join(lines) + f"\nTotal free: {total_free} GB across {len(rows)} drive(s).",
        details={
            "result_type": "drive_space",
            "requested_drive": "",
            "drives": rows,
            "observation": _tool_observation(intent="machine.disk_usage", tool_surface="machine", ok=True, status="executed", drive_count=len(rows), total_free_gb=total_free),
        },
    )


# Directory names that are never a user's folder and make full-drive walks slow.
_FIND_FOLDER_SKIP_DIRS = frozenset(
    {
        "$recycle.bin",
        "$windows.~bt",
        "system volume information",
        "windows",
        "windows.old",
        "winsxs",
        "programdata",
        "recovery",
        "config.msi",
        "msocache",
        "node_modules",
        ".git",
        "__pycache__",
        "site-packages",
        "appdata",
    }
)
_FIND_FOLDER_MAX_DEPTH = 6
_FIND_FOLDER_MAX_MATCHES = 25
_FIND_FOLDER_TIME_BUDGET_S = 10.0



_FIND_FILE_MAX_MATCHES = 25


_UNSPLIT_LETTERS = str.maketrans({"ł": "l", "ø": "o", "đ": "d", "ð": "d", "þ": "th", "æ": "ae", "œ": "oe", "ı": "i"})


def _folded_name(text: str) -> str:
    """A file name as a person may type it in any language: lower case with its accents taken off ("Kelionių" is
    "kelioniu", "Ölwechsel" is "olwechsel", "Łódź" is "lodz"). "surask failą kelionių planas 417" found nothing while
    the project held kelioniu-planas-417.txt (iMac gate on 7ce02be05): the letters-and-digits comparison only knew
    a to z, so the "ų" was dropped from the ask and never matched the "u" on disk. Letters of other scripts stay
    letters, so a Cyrillic or Greek name matches by its words too."""
    import unicodedata

    decomposed = unicodedata.normalize("NFKD", str(text or "").casefold().translate(_UNSPLIT_LETTERS))
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _name_words(folded: str) -> list[str]:
    """The words of a folded name: a space, a dash, an underscore, a dot or any other mark separates them alike."""
    return [word for word in re.split(r"[\W_]+", folded) if word]


def _squeezed_word_match(squeezed_needle: str, lowered_name: str) -> bool:
    """``"day4"`` matches ``Day_4.png`` / ``day 4.jpg`` from a word start, never inside ``holiday4``."""
    words = _name_words(_folded_name(lowered_name))
    return any("".join(words[index:]).startswith(squeezed_needle) for index in range(len(words)))


def _all_words_in_name(needle_words: list[str], lowered_name: str) -> bool:
    """Every word of ``"garden notes"`` starts a word of ``notes-garden.txt``, in any order."""
    words = _name_words(_folded_name(lowered_name))
    return all(any(word.startswith(wanted) for word in words) for wanted in needle_words)


def _walk_safe_roots_for_files(
    name: str, *, workspace_root: Path | None = None, any_word_order: bool = False, first_root: Path | None = None,
    _only_roots: list[Any] | None = None,
) -> tuple[list[str], list[Any], int, bool] | None:
    """The `machine.find_file` walk: (matches, roots searched, folders scanned, timed out), or None
    when no safe root is readable. Shared with the read-only readers' guessed-path lookup, so a
    reader looks a file up by exactly the rules a find does. ``any_word_order`` also takes a name
    that carries every word of ``name`` in another order (a guessed "garden notes.txt" is the file
    on disk as "notes-garden.txt"); the readers' lookup asks for it, a typed find does not."""
    needle = name.lower()
    needle_words = _name_words(_folded_name(name))
    # "daily 4" is the file on disk as "Daily_4.png" or "daily-4.jpg": also compare letters and digits only, with
    # accents taken off both sides ("kelionių planas 417" is kelioniu-planas-417.txt).
    squeezed_needle = "".join(needle_words)
    if _only_roots is not None:
        roots = list(_only_roots)
    else:
        roots = [root for root in _readable_machine_roots() if os.path.isdir(root)]
        # The folder this chat is bound to is searched first, wherever it lives: a project on another disk
        # is no home folder, and a Lithuanian find of a file in it walked the whole home for 40 s and
        # reported "not found" (iMac gate on 122dfc5e9). What it holds answers the find: the home is walked
        # only when the project has no match (the same gate on 56d5fb4a0 found the file in the project,
        # then walked 142,523 home folders to its time limit and said the search was cut short).
        if first_root is not None and os.path.isdir(first_root):
            inside = _walk_safe_roots_for_files(name, workspace_root=workspace_root, any_word_order=any_word_order,
                                                _only_roots=[first_root])
            if inside is not None and inside[0]:
                return inside
            rest = [root for root in roots if Path(root) != Path(first_root)]
            outside = _walk_safe_roots_for_files(name, workspace_root=workspace_root, any_word_order=any_word_order,
                                                 _only_roots=rest) if rest else None
            scanned = inside[2] if inside is not None else 0
            if outside is None:
                return inside
            return outside[0], [first_root, *outside[1]], scanned + outside[2], outside[3] or bool(inside and inside[3])
    if not roots:
        return None

    import time as _time
    from collections import deque

    deadline = _time.monotonic() + _FIND_FOLDER_TIME_BUDGET_S
    matches: list[str] = []
    scanned_dirs = 0
    timed_out = False
    seen: set[tuple[int, int]] = set()

    def _first_visit(path: str) -> bool:
        try:
            info = os.stat(path, follow_symlinks=False)
        except OSError:
            return True
        key = (info.st_dev, info.st_ino)
        if key in seen:
            return False
        seen.add(key)
        return True

    queue: deque[tuple[str, int]] = deque((root, 0) for root in roots if _first_visit(root))
    while queue:
        if _time.monotonic() > deadline:
            timed_out = True
            break
        current, depth = queue.popleft()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    lowered_name = entry.name.lower()
                    if lowered_name in _FIND_FOLDER_SKIP_DIRS or lowered_name.endswith(_APP_LIBRARY_SUFFIXES):
                        continue
                    if lowered_name.startswith(".") and not needle.startswith("."):
                        continue  # hidden files and folders only when the person names one
                    try:
                        is_dir = entry.is_dir(follow_symlinks=False)
                    except OSError:
                        continue
                    if is_dir:
                        if _is_other_git_project(Path(entry.path), workspace_root=workspace_root):
                            continue
                        if depth + 1 <= _FIND_FOLDER_MAX_DEPTH and _first_visit(entry.path):
                            scanned_dirs += 1
                            queue.append((entry.path, depth + 1))
                        continue
                    if needle in lowered_name or (
                        len(squeezed_needle) >= 2 and _squeezed_word_match(squeezed_needle, lowered_name)
                    ) or (any_word_order and len(needle_words) > 1 and _all_words_in_name(needle_words, lowered_name)):
                        if not _first_visit(entry.path):
                            continue
                        matches.append(entry.path)
                        if len(matches) >= _FIND_FILE_MAX_MATCHES:
                            queue.clear()
                            break
        except OSError:
            continue

    return matches, roots, scanned_dirs, timed_out


#: Plain-text kinds a find shows the first lines of when it finds exactly one file.
_FOUND_TEXT_SUFFIXES = (".txt", ".md", ".markdown", ".csv", ".log", ".json")
_FOUND_PREVIEW_LINES = 12


def _with_the_one_text_file_found_read(
    found: RuntimeExecutionResult, *, project_root: Path | None = None
) -> RuntimeExecutionResult:
    """A find that found exactly one plain-text file carries its first lines, read by `machine.read_file`'s own rules.

    iMac gate37 on f31c60b65 (Offline, qwen3:8b): "and the water meter reading from August?" found the file, no read
    ran, and the reply gave "1,245 m3" as its content; the file says 0412. A model handed only a file's name writes
    its contents from nothing, in any language, so the one file found is read for it: the same policy, protected
    places and redaction as a read the model asks for. A read that fails or is refused leaves the find as it was."""
    try:
        matches = list((found.details or {}).get("matches") or ()) if found.ok else []
        if len(matches) != 1 or not str(matches[0]).lower().endswith(_FOUND_TEXT_SUFFIXES):
            return found
        read = _read_machine_file({"path": str(matches[0]), "start_line": 1, "max_lines": _FOUND_PREVIEW_LINES,
                                   "verbatim": True}, project_root=project_root)
        lines = [str(row.get("text") or "") for row in (read.details or {}).get("lines") or []] if read.ok else []
        if not lines:
            return found
        total = int((read.details or {}).get("total_lines") or 0)
        more = f"\n({total} lines in total; only these were read.)" if total > len(lines) else ""
        text = f"{found.response_text}\nWhat {Path(str(matches[0])).name} says:\n" + "\n".join(lines) + more
        details = {**dict(found.details or {}), "lines": (read.details or {}).get("lines"), "read_path": str(matches[0])}
        return _dataclass_replace(found, response_text=text, details=details)
    except Exception:
        return found


def _machine_find_file(
    arguments: dict[str, Any], *, workspace_root: Path | None = None, project_root: Path | None = None
) -> RuntimeExecutionResult:
    """Find a FILE by name under the safe machine roots.

    This capability did not exist. `machine.find_folder` matches directories only,
    `workspace.list_files` can match files but is confined to the bound project, and
    `workspace.read_file` stats a single path. So "find vool_agent.py on my Desktop" — a request
    `find(1)` answers in 44 milliseconds — had no lane that could answer it, and the runtime told an
    operator the file did not exist while three copies sat on their Desktop.

    Deliberately the same BFS as `_machine_find_folder`: same safe roots, same skip list, same
    depth/time/match ceilings, and the same `(st_dev, st_ino)` identity check that stops macOS
    firmlinks reporting one file twice. Matching is case-insensitive and substring, because the
    operator who typed `Vool_agent.PY` meant the file that is on disk as `vool_agent.py`.

    ANVIL F3, 2026-08-07: this walk never descends into another project's directory (checked via
    `_is_other_git_project`, the same policy `machine.list_directory` applies to what it NAMES) --
    a chat bound to project-a could otherwise `machine.find_file` its way to a file living inside
    project-b even though `list_directory` no longer names project-b at all. `machine.read_file`
    needs no change: it was never the leak, and an EXPLICIT path to project-b typed by the user
    still reads exactly as before -- only implicit, by-name discovery is scoped here.
    """
    name = str(arguments.get("name") or "").strip()
    if not name:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="invalid_arguments",
            response_text="Tell me the file name to look for.",
            details={},
        )
    walked = _walk_safe_roots_for_files(name, workspace_root=workspace_root, first_root=project_root)
    if walked is None:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="unavailable",
            response_text="None of the searchable local folders are readable right now.",
            details={},
        )
    matches, roots, scanned_dirs, timed_out = walked
    if not matches:
        # A name the model wrote from the ask ("lease.pdf" for "the lease pdf in my downloads") is the
        # file's words, not its whole name: the file on disk is "Flat_Lease_2026.pdf". Looked up again by
        # its words in any order, of the same kind, the way the readers' guessed-path lookup does. Skills
        # A/B on the v0.8 head (2026-11-13, loop off): "I couldn't find a file named 'lease.pdf'".
        # A name that is already plain words is looked up in any order too: "pension letter" is the file on disk as
        # letter-from-my-company-pension.txt (iMac gate36 on 42d3f4c44, Offline, qwen3:8b: "No file matching"); the
        # first walk matched only the words in the order they were said.
        stem, suffix = Path(name.replace("\\", "/")).stem, Path(name).suffix.lower()
        words = " ".join(_name_words(_folded_name(stem)))
        if words and (words.lower() != name.lower() or len(words.split()) > 1):
            again = _walk_safe_roots_for_files(words, workspace_root=workspace_root, any_word_order=True,
                                               first_root=project_root)
            if again is not None:
                kept = [m for m in again[0] if not suffix or Path(m).suffix.lower() == suffix]
                if kept:
                    matches, roots, scanned_dirs, timed_out = kept, again[1], scanned_dirs + again[2], again[3]
    looked_for = name
    if not matches:
        # A name the model wrote with the ask's next words still on it ("atostogos-892 around here" for "a file named
        # atostogos-892 around here", app from source on qwen3:8b, 2026-11-24): the file is the name's first words. Its
        # leading words are looked up, longest first, down to the one word that is a file name on its own (letters with
        # a digit, a dash, a dot or an underscore), so a plain word is never searched alone. What was found says the
        # name it was found by.
        words = name.split()
        for size in range(len(words) - 1, 0, -1):
            lead = " ".join(words[:size])
            if size == 1 and not re.search(r"[0-9._-]", lead):
                break
            again = _walk_safe_roots_for_files(lead, workspace_root=workspace_root, first_root=project_root)
            if again is not None and again[0]:
                matches, roots, timed_out = again[0], again[1], again[3]
                scanned_dirs += again[2]
                looked_for = lead
                break

    scope = ", ".join(_home_relative_label(Path(root)) for root in roots)
    observation = _tool_observation(
        intent="machine.find_file",
        tool_surface="machine",
        ok=True,
        status="executed",
        query=name,
        match_count=len(matches),
        scanned_dirs=scanned_dirs,
        searched_roots=roots,
        timed_out=timed_out,
        truncated=len(matches) >= _FIND_FILE_MAX_MATCHES,
    )
    if matches:
        lines = [f"Found {len(matches)} file{'s' if len(matches) != 1 else ''} matching '{looked_for}':"]
        if looked_for != name:
            lines.insert(0, f"No file is named '{name}'; looked up by its first words instead.")
        # The person sees their home as ~ (Chat R8 M6 printed the whole home path); details keep the real paths.
        lines.extend(f"- {_home_relative_label(Path(path))}" for path in matches)
        lines.append(f"Searched: {scope} (to depth {_FIND_FOLDER_MAX_DEPTH}; system folders skipped).")
        if len(matches) >= _FIND_FILE_MAX_MATCHES:
            lines.append("Showing the first matches only; refine the name to narrow the search.")
        if timed_out:
            lines.append("The search hit its time limit, so deeper folders were not fully scanned.")
        return RuntimeExecutionResult(
            handled=True, ok=True, status="executed",
            response_text="\n".join(lines),
            details={"matches": matches, "observation": observation},
        )
    # A miss is a completed search, and it says WHERE it looked. "does not exist" is a claim about
    # the machine that a bounded search is not entitled to make.
    lines = [
        f"No file matching '{name}' found in {scope} "
        f"(searched to depth {_FIND_FOLDER_MAX_DEPTH}; system folders skipped)."
    ]
    if timed_out:
        lines.append("The search hit its time limit before covering everything, so a deeper copy could exist.")
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text="\n".join(lines),
        details={"matches": [], "observation": observation},
    )

_STANDARD_HOME_FOLDERS = {
    "downloads": "Downloads", "desktop": "Desktop", "documents": "Documents", "pictures": "Pictures",
    "movies": "Movies", "music": "Music",
}


def _resolved_existing_directory(value: str) -> str | None:
    """The absolute path ``value`` names, if it is path-shaped and that directory exists.

    Returns None for a bare folder name, which is what the disk search is actually for. Only a
    string that already looks like a path is considered, so a folder legitimately named with a
    tilde or a dot is not misread as a location.
    """

    text = str(value or "").strip().strip("'\"")
    if not text:
        return None
    looks_like_path = text.startswith(("~", "/", ".")) or os.sep in text or "/" in text
    if not looks_like_path:
        return None
    try:
        candidate = os.path.abspath(os.path.expanduser(os.path.expandvars(text)))
        return candidate if os.path.isdir(candidate) else None
    except (OSError, ValueError):
        return None


# Words that describe WHERE or WHOSE, rather than naming the folder. A phrase built only from
# these carries no name to search for.
_FIND_FOLDER_STOPWORDS = frozenset(
    {
        "a", "all", "an", "and", "any", "at", "every", "files", "folder", "folders", "for",
        "from", "in", "inside", "into", "is", "it", "its", "me", "my", "of", "on", "our", "please",
        "s", "show", "that", "the", "their", "there", "this", "to", "under", "what", "whats",
        "where", "which", "with", "your",
        # Function words and generic ask-verbs. "what ARE the folders on my desktop" left "are"
        # as the only meaningful token, and a 3-letter substring probe then matched it inside an
        # unrelated directory name (NULL-ARE-NTED), hijacking a plain root listing to that folder.
        # A word that describes the ASKING can never name the folder being asked about.
        "am", "are", "be", "been", "being", "can", "could", "did", "do", "does", "give", "had",
        "has", "have", "he", "i", "kept", "lives", "look", "may", "might", "must", "name", "peek",
        "see", "she", "should", "sitting", "stashed", "stored", "stuff", "tell", "they", "things",
        "walk", "was", "we", "were", "will", "would", "you", "find", "locate",
        # Discourse fillers. "ok and where is the foldeR?!" (measured live 2026-09-18) reduced to
        # the folder name `ok` and the runtime answered a where-question with a whole-disk search
        # for folders named "ok". An acknowledgement can never name a folder either.
        "alright", "fine", "good", "great", "hello", "hey", "hi", "hmm", "lol", "nah", "nice",
        "no", "np", "okey", "ok", "okay", "oops", "right", "sure", "thanks", "thank", "thx",
        "yeah", "yes", "yep", "yo",
    }
)

# A location word does not name a folder, but it does say where to start looking.
_FIND_FOLDER_SCOPE_HINTS = {
    "desktop": "~/Desktop",
    "downloads": "~/Downloads",
    "documents": "~/Documents",
    "home": "~",
}


_FIND_FOLDER_PICTURE_WORDS = frozenset({"pics", "pictures", "photos", "pix"})


def _folder_name_matches(lowered_name: str, needle: str, needle_sep: str) -> bool:
    """Whether a folder name matches the reduced name: as one run of words, or word by word.

    Word by word because people say the words in their own order: "lisbon holiday" is the folder
    "Holiday Lisbon 2026". Each word of three or more letters must appear in the folder name, a
    plural matching its singular ("holidays" finds "Holiday").
    """
    compact = re.sub(r"[\s_\-]+", "", lowered_name)
    if needle in lowered_name or (needle_sep and needle_sep in compact):
        return True
    words = [w for w in re.split(r"[^\w]+", needle) if len(w) >= 3]
    if len(words) < 2:
        return False
    return all(w in compact or (len(w) > 4 and w.endswith("s") and w[:-1] in compact) for w in words)


def _find_folder_name_from_phrase(text: str) -> tuple[str, str]:
    """Reduce a descriptive phrase to a searchable name and a starting scope.

    Callers pass what the user said. "my notes folder on the desktop" arrived here verbatim as the
    folder *name*, so the search walked every drive to depth 6 looking for a directory literally
    called that, and answered "not found" for `~/Desktop/my-notes-folder` — measured against the
    deployed build on 2026-07-28, and the most natural way a person phrases the request.

    Returns ``(name, scope)``. An already-simple name is returned unchanged, so a real folder
    called "my documents" is not mangled: reduction only happens when the phrase contains
    stopwords, which a bare folder name does not.
    """

    raw = " ".join(str(text or "").split()).strip(" .'\"")
    # A path is never a phrase, even when it contains words from the list. macOS temp paths look
    # like /private/var/folders/xy/... — reducing that would strip "folders" out of a real
    # location and turn a resolvable path into a disk-wide search for nothing.
    if _resolved_existing_directory(raw) is not None or "/" in raw or os.sep in raw:
        return raw, ""
    words = [w for w in re.split(r"[^\w\-]+", raw.lower()) if w]
    if not words or not any(w in _FIND_FOLDER_STOPWORDS or w in _FIND_FOLDER_PICTURE_WORDS for w in words):
        return raw, ""

    scope = ""
    for word in words:
        if word in _FIND_FOLDER_SCOPE_HINTS:
            scope = _FIND_FOLDER_SCOPE_HINTS[word]
            break
    # "my lisbon holiday pics" names the Lisbon holiday folder and says it holds pictures: the
    # picture word is where to look first, not part of the name (measured 2026-10-28: the search
    # looked for a folder literally called "my lisbon holiday pics" and missed
    # ~/Pictures/Holiday Lisbon 2026). Alone ("find my photos folder") it stays the name.
    picture_words = [w for w in words if w in _FIND_FOLDER_PICTURE_WORDS]
    if picture_words and any(
        w not in _FIND_FOLDER_STOPWORDS and w not in _FIND_FOLDER_SCOPE_HINTS
        and w not in _FIND_FOLDER_PICTURE_WORDS for w in words
    ):
        words = [w for w in words if w not in _FIND_FOLDER_PICTURE_WORDS]
        scope = scope or "~/Pictures"
    # A scope word is also a location, so drop it from the name only when it is not the only
    # thing left — "what is on the desktop" genuinely means the Desktop itself.
    meaningful = [w for w in words if w not in _FIND_FOLDER_STOPWORDS and w not in _FIND_FOLDER_SCOPE_HINTS]
    if not meaningful:
        if scope:
            # "what is on the desktop" genuinely means the Desktop itself.
            return "", scope
        # The whole phrase was function words and fillers with no location hint ("folder",
        # "ok and where is the folder"). Returning the RAW phrase here made the runtime search
        # the whole disk for directories literally named "folder" (measured live 2026-09-18).
        # A residue of nothing is not a name; the caller falls open instead of searching.
        return "", ""
    # The stopword list is an ALLOWLIST of function words, so any word the author did not enumerate
    # survives as if it were a proper noun. Measured live: "its somewhwere on my desktop in one of
    # folders i think" reduced to the folder name `somewhwere one think` — a typo, a quantifier and
    # a verb — and the runtime then walked the whole disk looking for it. A residue that is only
    # vague words is not a name; returning nothing lets the caller ask instead of searching for
    # nonsense.
    if len(meaningful) > 2 and not any(
        _looks_like_a_name(word) for word in meaningful
    ):
        return "", scope
    return " ".join(meaningful), scope


def _looks_like_a_name(word: str) -> bool:
    """Whether one token could plausibly be part of a folder/file NAME rather than prose.

    Deliberately shape-based, not a vocabulary: a name-ish token carries a separator, a digit, an
    extension, or internal capitalisation — the things prose words do not have. A phrase made only
    of ordinary lowercase words has told us nothing to search for.
    """
    token = str(word or "")
    if not token:
        return False
    if any(ch.isdigit() for ch in token):
        return True
    if any(sep in token for sep in ("-", "_", ".", "/")):
        return True
    return token != token.lower()


# The system's own volumes. Measured on the owner's Mac 2026-10-28: rooted at "/", a folder search
# for "Desktop" printed /System/Library/Desktop Pictures, /Library/Caches/... and a /private/tmp path
# naming the real account. The person's own folders are their home and the drives they plugged in.
_SYSTEM_MOUNT_PREFIXES = ("/System/", "/private/", "/boot", "/snap/", "/dev", "/proc", "/sys", "/var/", "/usr/", "/efi")


def _find_folder_drives() -> list[str]:
    """Every mounted drive that is not the system's own ("/" never) and not the home folder."""
    from core import machine_diagnostics

    home = str(_machine_home())
    drives: list[str] = []
    for row in machine_diagnostics.disk_usage():
        mount = str(row.get("mount") or "")
        if not mount or mount == "/" or mount == home or mount.startswith(_SYSTEM_MOUNT_PREFIXES):
            continue
        if mount.startswith("/run/") and not mount.startswith("/run/media/"):
            continue
        if mount not in drives:
            drives.append(mount)
    return drives


def _find_folder_roots(include_drives: bool = False) -> list[str]:
    """The home folder, plus the plugged-in drives only when the person asked for them."""
    home = str(_machine_home())
    roots = [home] if os.path.isdir(home) else []
    if include_drives:
        roots.extend(drive for drive in _find_folder_drives() if drive not in roots)
    return roots


# Folders apps keep at the top of the home folder (~/Library, %USERPROFILE%\AppData): theirs, not
# the person's. A folder search does not walk them.
_FIND_FOLDER_HOME_APP_DIRS = frozenset({"library", "appdata", "snap"})


def _machine_find_folder(
    arguments: dict[str, Any], *, workspace_root: Path | None = None
) -> RuntimeExecutionResult:
    """Case-insensitive folder-name search in the home folder, and the plugged-in drives when asked.

    Read-only, bounded (depth/time/match caps), skips system/noise directories and
    never follows symlinks or junctions. Returns verified paths, the searched scope,
    and an honest not-found message.

    ANVIL F3, 2026-08-07: neither the scoped shortcut scan nor the full BFS below descends into,
    or matches, another project's directory (`_is_other_git_project`) -- a chat bound to
    project-a could otherwise `machine.find_folder` its way straight to project-b even though
    `list_directory` no longer names it. `_resolved_existing_directory`'s two direct-resolution
    shortcuts above (an already path-shaped query) are untouched: a user who types an explicit
    path is asking a different, allowed question, not doing implicit by-name discovery.
    """
    import time as _time
    from collections import deque


    name = " ".join(str((arguments or {}).get("name") or (arguments or {}).get("query") or "").split()).strip(" .'\"")
    wants_hidden = str((arguments or {}).get("name") or (arguments or {}).get("query") or "").strip(" '\"").startswith(".")
    from core.execution.constants import FOLDER_ON_DRIVE_RE

    include_drives = (arguments or {}).get("drives") is True or bool(FOLDER_ON_DRIVE_RE.search(name))
    name = " ".join(FOLDER_ON_DRIVE_RE.sub(" ", name).split()).strip(" .'\"")
    if not name:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="missing_argument",
            response_text="Tell me the folder name to look for (for example: find my Dropbox folder).",
            details={"observation": _tool_observation(intent="machine.find_folder", tool_surface="machine", ok=False, status="missing_argument")},
        )
    # A path is not a name. Callers routinely pass the whole thing a user typed
    # ("~/Desktop/vool-fresh-7z9"), and searching for a directory *named* that can never match:
    # the answer came back "No folder matching '~/Desktop/vool-fresh-7z9' found on /" after a
    # depth-6 walk of every drive, for a folder that was sitting right there. Two separate costs
    # — a wrong answer, and a full-disk scan on every such call.
    #
    # `~` is the specific trap: os.path.isdir("~/Desktop/x") is False while the expanded form is
    # True, so an unexpanded tilde looks exactly like a nonexistent path.
    # A description is not a name. Reduce it before anything decides to walk the disk.
    phrase_name, phrase_scope = _find_folder_name_from_phrase(name)
    if phrase_scope and not phrase_name:
        # The phrase named only a location ("what is on the desktop") — that place IS the answer.
        located = _resolved_existing_directory(phrase_scope)
        if located:
            return RuntimeExecutionResult(
                handled=True,
                ok=True,
                status="executed",
                response_text=f"Found 1 folder matching '{name}':\n- {_home_relative_label(Path(located))}",
                details={
                    "observation": _tool_observation(
                        intent="machine.find_folder", tool_surface="machine", ok=True,
                        status="executed", query=name, match_count=1, scanned_dirs=0,
                        searched_roots=[], timed_out=False, truncated=False, resolved_directly=True,
                    ),
                    "matches": [located],
                    "resolved_target": located,
                },
            )
    if phrase_name and phrase_name != name:
        # Try the reduced name inside the hinted scope first: cheap, exact, and it is where a
        # user who said "on the desktop" expects it to look.
        scope_root = _resolved_existing_directory(phrase_scope) if phrase_scope else None
        if scope_root:
            needle_sep_probe = re.sub(r"[\s_\-]+", "", phrase_name.lower())
            try:
                with os.scandir(scope_root) as entries:
                    for entry in entries:
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                        if _is_other_git_project(Path(entry.path), workspace_root=workspace_root):
                            continue
                        if needle_sep_probe and _folder_name_matches(
                            entry.name.lower(), phrase_name.lower(), needle_sep_probe
                        ):
                            return RuntimeExecutionResult(
                                handled=True, ok=True, status="executed",
                                response_text=f"Found 1 folder matching '{name}':\n- {_home_relative_label(Path(entry.path))}",
                                details={
                                    "observation": _tool_observation(
                                        intent="machine.find_folder", tool_surface="machine",
                                        ok=True, status="executed", query=name, match_count=1,
                                        scanned_dirs=1, searched_roots=[scope_root],
                                        timed_out=False, truncated=False, resolved_directly=True,
                                    ),
                                    "matches": [entry.path],
                                    "resolved_target": entry.path,
                                },
                            )
            except OSError:
                pass
        # Nothing in the hinted place: fall through to the full search with the REDUCED name,
        # never the sentence, so the walk at least has something findable to look for.
        name = phrase_name

    # The person's own standard folder ("check the Downloads folder") is that folder in their home,
    # not every directory of the same name that a test run or an old backup left deeper down: the
    # phone got seven "Downloads" back, five of them inside leftover test folders (2026-11-20).
    standard = _STANDARD_HOME_FOLDERS.get(name.strip().lower())
    if standard and not include_drives and os.path.isdir(os.path.join(os.path.expanduser("~"), standard)):
        name = "~/" + standard

    resolved = _resolved_existing_directory(name)
    if resolved is not None:
        return RuntimeExecutionResult(
            handled=True,
            ok=True,
            status="executed",
            response_text=f"Found 1 folder matching '{name}':\n- {_home_relative_label(Path(resolved))}",
            details={
                "observation": _tool_observation(
                    intent="machine.find_folder",
                    tool_surface="machine",
                    ok=True,
                    status="executed",
                    query=name,
                    match_count=1,
                    scanned_dirs=0,
                    searched_roots=[],
                    timed_out=False,
                    truncated=False,
                    resolved_directly=True,
                ),
                "matches": [resolved],
                "resolved_target": resolved,
            },
        )

    needle = name.lower()
    # Separator-insensitive needle: "token hunter" must also find "token-hunter" / "token_hunter" /
    # "tokenhunter". Folder names mix spaces, hyphens and underscores freely, so collapse them all away
    # on both sides before comparing. (Without this, a folder plainly visible in a listing reads as
    # "not found" the moment its name uses a different separator than the query — a real reported bug.)
    needle_sep = re.sub(r"[\s_\-]+", "", needle)
    roots = _find_folder_roots(include_drives)
    home_root = str(_machine_home())
    if not roots:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="no_results",
            response_text="I couldn't read any drive on this machine to search.",
            details={"observation": _tool_observation(intent="machine.find_folder", tool_surface="machine", ok=False, status="no_results")},
        )
    deadline = _time.monotonic() + _FIND_FOLDER_TIME_BUDGET_S
    matches: list[str] = []
    scanned_dirs = 0
    timed_out = False
    # macOS mounts the data volume at BOTH `/Users/...` and `/System/Volumes/Data/Users/...` via a
    # firmlink. They are not symlinks, so `realpath` does not collapse them: the walk descends the
    # whole home directory twice and reports each hit twice. Measured live 2026-07-31, "find the
    # folder called vool-lego-probe" answered "Found 2 folders" and listed one directory under both
    # names -- `ls -di` gives inode 102487738 for both. A count of 2 for one folder is a wrong
    # answer, and walking the tree twice is what makes these searches take the better part of a
    # minute. Identity is (st_dev, st_ino); anything already visited under another name is skipped.
    seen: set[tuple[int, int]] = set()

    def _first_visit(path: str) -> bool:
        try:
            info = os.stat(path, follow_symlinks=False)
        except OSError:
            return True  # unreadable: fall back to visiting it, never drop a branch silently
        key = (info.st_dev, info.st_ino)
        if key in seen:
            return False
        seen.add(key)
        return True

    # The home folder first: "find my pictures folder" means ~/Pictures, and walking the drive
    # breadth-first spent the budget on system and app folders before it reached the user's own.
    # One home for the whole search: the roots above were picked with _machine_home(), so the
    # home-first walk must start there too — resolving "~" again from the raw environment can
    # point at a different folder than the one the rest of this search calls home.
    home = str(_machine_home())
    if os.path.isdir(home):
        # The drive that holds the home folder is searched through the home folder only. Audit
        # 2026-10-27: "check my Invoices folder" walked / to depth 6 (system and app folders, every
        # other account) and each protected place it touched could raise a macOS "allow access"
        # prompt. Other drives (an external disk, D:\) are still searched whole.
        roots = [root for root in roots if not _path_holds(root, home)]
        first = [home]
    else:
        first = []
    home_library = os.path.join(home, "Library")  # macOS app data (Mail, Messages, Safari): not the user's folders
    queue: deque[tuple[str, int]] = deque((root, 0) for root in [*first, *roots] if _first_visit(root))
    while queue:
        if _time.monotonic() > deadline:
            timed_out = True
            break
        current, depth = queue.popleft()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                    except OSError:
                        continue
                    entry_name = entry.name
                    lowered_name = entry_name.lower()
                    if (
                        lowered_name in _FIND_FOLDER_SKIP_DIRS
                        or entry.path == home_library
                        or lowered_name.endswith(_APP_LIBRARY_SUFFIXES)
                    ):
                        continue
                    if current == home_root and lowered_name in _FIND_FOLDER_HOME_APP_DIRS:
                        continue
                    if lowered_name.startswith(".") and not wants_hidden:
                        # ~/.claude, ~/.gemini, ~/.ssh: app and credential folders are never listed
                        # or walked unless the person names a dot-folder themselves.
                        continue
                    if _is_other_git_project(Path(entry.path), workspace_root=workspace_root):
                        continue
                    if not _first_visit(entry.path):
                        continue
                    scanned_dirs += 1
                    if _folder_name_matches(lowered_name, needle, needle_sep):
                        matches.append(entry.path)
                        if len(matches) >= _FIND_FOLDER_MAX_MATCHES:
                            queue.clear()
                            break
                    if depth + 1 <= _FIND_FOLDER_MAX_DEPTH:
                        queue.append((entry.path, depth + 1))
        except OSError:
            continue
    scope = ", ".join(["your home folder"] * bool(first) + roots)
    observation = _tool_observation(
        intent="machine.find_folder",
        tool_surface="machine",
        ok=True,
        status="executed",
        query=name,
        match_count=len(matches),
        scanned_dirs=scanned_dirs,
        searched_roots=[*first, *roots],
        timed_out=timed_out,
        truncated=len(matches) >= _FIND_FOLDER_MAX_MATCHES,
    )
    if matches:
        lines = [f"Found {len(matches)} folder{'s' if len(matches) != 1 else ''} matching '{name}':"]
        lines.extend(f"- {_home_relative_label(Path(path))}" for path in matches)
        lines.append(f"Searched: {scope} (to depth {_FIND_FOLDER_MAX_DEPTH}, system folders skipped).")
        if len(matches) >= _FIND_FOLDER_MAX_MATCHES:
            lines.append("Showing the first matches only; refine the name to narrow the search.")
        if timed_out:
            lines.append("The search hit its time limit, so deeper folders were not fully scanned.")
        return RuntimeExecutionResult(
            handled=True, ok=True, status="executed",
            response_text="\n".join(lines),
            details={"matches": matches, "observation": observation},
        )
    not_found = [
        f"No folder matching '{name}' found in {scope} "
        f"(searched to depth {_FIND_FOLDER_MAX_DEPTH}; system folders skipped)."
    ]
    if timed_out:
        not_found.append("The search hit its time limit before covering everything, so a deeper folder could exist.")
    if not include_drives and _find_folder_drives():
        not_found.append('I looked in your home folder only. Say "on my external drive" to search your other drives too.')
    if (arguments or {}).get("any_kind") is True:
        # Nothing in the ask said "folder" ("can u find budget-8bb7 on my computer"): the name is all
        # there is, so the file half is half of the search, not a side note. When it could not run,
        # the answer says so and the search did not fully run. CI on 4b39b40d5 (2026-11-24): that
        # half's "none of the searchable folders are readable" was dropped and the try ticked done.
        file_search = _machine_find_file({"name": name}, workspace_root=workspace_root)
        file_matches = [str(path) for path in list((file_search.details or {}).get("matches") or [])] if file_search.ok else []
        if file_matches:
            return RuntimeExecutionResult(
                handled=True, ok=True, status="executed",
                response_text=" ".join(not_found) + "\n" + str(file_search.response_text or ""),
                details={"matches": [], "file_matches": file_matches, "observation": observation},
            )
        if not file_search.ok:
            reason = str(file_search.response_text or "").strip().rstrip(".")
            failed = _tool_observation(
                intent="machine.find_folder", tool_surface="machine", ok=False, status=str(file_search.status or "unavailable"),
                query=name, match_count=0, scanned_dirs=scanned_dirs, searched_roots=[*first, *roots], timed_out=timed_out,
            )
            return RuntimeExecutionResult(
                handled=True, ok=False, status=str(file_search.status or "unavailable"),
                response_text=" ".join(not_found) + f" I could not look for files named '{name}': {reason[:1].lower() + reason[1:]}.",
                details={"matches": [], "file_matches": [], "observation": failed},
            )
        not_found.append(str(file_search.response_text or ""))
        return RuntimeExecutionResult(
            handled=True, ok=True, status="executed",
            response_text=" ".join(not_found),
            details={"matches": [], "file_matches": [], "observation": observation},
        )
    # "check my Invoices folder" when the invoices are loose files: say where they are.
    files = _files_named_like(name, workspace_root=workspace_root)
    if files:
        not_found.append("These files match the name:\n" + "\n".join(f"- {path}" for path in files))
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text=" ".join(not_found),
        details={"matches": [], "file_matches": files, "observation": observation},
    )


def _path_holds(root: str, path: str) -> bool:
    try:
        return os.path.commonpath([os.path.realpath(root), os.path.realpath(path)]) == os.path.realpath(root)
    except ValueError:  # different drives on Windows
        return False


def _files_named_like(name: str, *, workspace_root: Path | None) -> list[str]:
    """Files in the safe folders whose name matches a folder name that was not found (plural or not)."""

    stem = str(name or "").strip().lower()
    stem = stem[:-3] + "y" if stem.endswith("ies") else stem[:-1] if stem.endswith("s") and not stem.endswith("ss") else stem
    if len(stem) < 3:
        return []
    try:
        result = _machine_find_file({"name": stem}, workspace_root=workspace_root)
    except Exception:
        return []
    if not getattr(result, "ok", False):
        return []
    home = str(_machine_home()).rstrip("/\\")
    matches = [str(path) for path in list((result.details or {}).get("matches") or [])[:5]]
    return ["~" + path[len(home):] if home and path.startswith(home + os.sep) else path for path in matches]


def _largest_size_text(entry: dict[str, Any]) -> str:
    """GB from 1 GB up; below that MB or KB ("0.0 GB" for a 6 MB zip read as nothing)."""
    size_gb = float(entry.get("size_gb") or 0)
    size_bytes = entry.get("size_bytes")
    if size_gb >= 1 or not isinstance(size_bytes, int):
        return f"{entry.get('size_gb')} GB"
    if size_bytes >= 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.1f} MB"
    return f"{max(1, round(size_bytes / 1024))} KB"


def _machine_find_largest(
    arguments: dict[str, Any], *, workspace_root: Path | None = None
) -> RuntimeExecutionResult:
    import time as _time

    from core import machine_diagnostics

    requested_drive = str((arguments or {}).get("drive") or (arguments or {}).get("path") or "").strip()
    if requested_drive:
        root, resolution_error = _resolve_find_largest_root(requested_drive)
        if root is None:
            allowed_roots = _readable_root_labels()
            return RuntimeExecutionResult(
                handled=True,
                ok=False,
                status="not_allowed",
                response_text=resolution_error
                or f"I can only inspect safe local directories in this lane: {', '.join(allowed_roots)}.",
                details={
                    "observation": _tool_observation(
                        intent="machine.find_largest",
                        tool_surface="machine",
                        ok=False,
                        status="not_allowed",
                        allowed_roots=allowed_roots,
                    ),
                },
            )
    else:
        if os.name == "nt":
            # Windows: the system drive (C:) holds the user profile, so scan it.
            rows = machine_diagnostics.disk_usage()
            root = next((str(r.get("mount") or "") for r in rows if str(r.get("mount") or "").upper().startswith("C")), "")
            if not root:
                root = rows[0]["mount"] if rows else "C:\\"
        else:
            # macOS/Linux: default to the user's home, not "/". Home is where the space the user
            # actually cares about lives, it stays inside the confined roots, and it scans fast —
            # scanning "/" times out on system dirs and returns a useless partial lower bound.
            root = str(_machine_home())
    try:
        top = int(str((arguments or {}).get("top") or "8"))
    except (TypeError, ValueError):
        top = 8
    top = max(1, min(top, 25))
    # "biggest FILE" wants the largest individual (often nested) file, not a top-level folder
    # aggregate; "biggest FOLDERS" wants folders only; an unqualified "biggest items" keeps the
    # mixed top-level ranking.
    kind = str((arguments or {}).get("kind") or "both").strip().lower()
    result_type = {"files": "largest_file", "folders": "largest_folders"}.get(kind, "largest_items")
    _scan_start = _time.monotonic()
    scan_top = _find_largest_scan_ceiling(top)
    if kind == "files":
        result = machine_diagnostics.largest_files(root, top=scan_top)
        noun = "files"
    else:
        result = machine_diagnostics.largest_entries(root, top=max(scan_top, top))
        noun = "folders" if kind == "folders" else "items"
    elapsed_ms = int((_time.monotonic() - _scan_start) * 1000)
    raw_entries = list(result.get("entries") or [])
    if kind == "folders":
        raw_entries = [e for e in raw_entries if str(e.get("kind") or "") == "folder"]
    hidden_count = 0
    entries: list[dict[str, Any]] = []
    for entry in raw_entries:
        measured_path = str(entry.get("path") or "").strip()
        # An absent path is not the current directory. Classify only the
        # measurement's own path, never invented host filesystem provenance.
        if measured_path and Path(measured_path).is_absolute() and _is_under_other_git_project(Path(measured_path), workspace_root=workspace_root):
            hidden_count += 1
            continue
        entries.append(entry)
        if len(entries) >= top:
            break
    hidden_note = (
        f" ({hidden_count} result(s) from other project(s) were left out.)" if hidden_count else ""
    )
    if result.get("error") == "unreadable" or not entries:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="no_results",
            response_text=f"I couldn't scan {root} for its largest {noun}, so I won't guess.{hidden_note}",
            details={
                "result_type": result_type,
                "requested_drive": requested_drive,
                "root": root,
                "searched_roots": [root],
                "elapsed_ms": elapsed_ms,
                "entries": [],
                "complete": bool(result.get("complete")),
                "hidden_other_project_results": hidden_count,
                "observation": _tool_observation(intent="machine.find_largest", tool_surface="machine", ok=False, status="no_results", root=root, hidden_other_project_results=hidden_count),
            },
        )
    # The delete-safety notes answer "what can I safely get rid of?"; a plain size question
    # ("what's the biggest file in my downloads?") is not that ask, and a delete warning on every
    # row answered a question nobody asked. The caller marks a cleanup ask (freeing space,
    # deleting, clearing up); the classes stay in the details either way.
    cleanup_context = bool(str((arguments or {}).get("cleanup_context") or "").lower() not in ("", "false", "0", "no"))
    # The reply names the place as the person knows it ("your home folder", "~/Downloads"); the details keep the
    # real path. Skills A/B on the v0.8 head (2026-11-13): the reply opened with the absolute home path.
    # A root outside home (a drive, "D:\\" on Windows) keeps its own name: it is not a path relative to
    # wherever VOOL runs from (CI #681 read "D:\\" as "~/work/.../D:\\").
    root_path = Path(str(root)) if root else None
    under_home = False
    if root_path is not None and root_path.is_absolute():
        try:
            root_path.resolve().relative_to(_machine_home().resolve())
            under_home = True
        except (ValueError, OSError):
            under_home = False
    if under_home:
        shown_root = _home_relative_label(root_path)
        place = "in your home folder" if shown_root == "~" else f"in {shown_root}"
    else:
        place = f"on {root}"
    lines = [f"Largest {noun} {place} (measured, largest first):"]
    for entry in entries:
        partial = "" if entry.get("complete") else " (partial — scan hit its time limit)"
        safety = f" · {entry['delete_safety']}" if cleanup_context else ""
        lines.append(
            f"- {entry['name']} — {_largest_size_text(entry)} [{entry['kind']}]{partial}{safety}"
        )
    if not result.get("complete"):
        lines.append("Some folders were not fully measured within the time budget; sizes marked (partial) are a lower bound.")
    if hidden_note:
        lines.append(hidden_note.strip(" ()"))
    if cleanup_context:
        lines.append("I won't delete anything without your explicit go-ahead on a specific path.")
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text="\n".join(lines),
        details={
            "result_type": result_type,
            "requested_drive": requested_drive,
            "root": root,
            "searched_roots": [root],
            "elapsed_ms": elapsed_ms,
            "entries": entries,
            "complete": bool(result.get("complete")),
            "hidden_other_project_results": hidden_count,
            "observation": _tool_observation(intent="machine.find_largest", tool_surface="machine", ok=True, status="executed", root=root, entry_count=len(entries), complete=bool(result.get("complete")), hidden_other_project_results=hidden_count),
        },
    )


def _machine_display_inspect(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core import machine_diagnostics

    info = machine_diagnostics.display_info()
    if not info.get("supported"):
        # `display_info` reads the Windows WMI tables and nothing else. But this runtime ALREADY
        # reads the display on macOS -- `_machine_display_details` shells out to system_profiler and
        # `machine.inspect_specs` prints its answer -- so refusing here told the user the runtime
        # could not see something it was reporting one tool over. Measured live 2026-07-31: all
        # eight of "whats my screen resolution", "what refresh rate is my monitor at", "how many
        # displays do i have" and the rest answered "Display inspection is only available on Windows
        # in this build", while the spec sheet on the same host said "Native display resolution:
        # 4480 x 2520 / Current display mode: 2240 x 1260 @ 60.00Hz" -- which `system_profiler
        # SPDisplaysDataType` confirms exactly.
        details = _machine_display_details()
        if details.get("native_resolution") or details.get("current_resolution"):
            lines = [f"- {details.get('name') or 'Display'}"]
            if details.get("native_resolution"):
                lines.append(f"- Native resolution: {details['native_resolution']}")
            if details.get("current_resolution"):
                lines.append(f"- Current mode: {details['current_resolution']}")
            if details.get("screen_size"):
                lines.append(f"- Screen size: {details['screen_size']}")
            else:
                lines.append("Physical screen size could not be verified, so I won't estimate it.")
            return RuntimeExecutionResult(
                handled=True, ok=True, status="executed",
                response_text="Display:\n" + "\n".join(lines),
                details={
                    "displays": [details],
                    "observation": _tool_observation(
                        intent="machine.display_inspect", tool_surface="machine", ok=True,
                        status="executed", display_count=1, source="system_profiler",
                    ),
                },
            )
        return RuntimeExecutionResult(
            handled=True, ok=False, status="unsupported_platform",
            response_text="I couldn't read the display configuration on this platform, so I won't guess it.",
            details={"observation": _tool_observation(intent="machine.display_inspect", tool_surface="machine", ok=False, status="unsupported_platform")},
        )
    displays = list(info.get("displays") or [])
    if not displays:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="no_results",
            response_text="I couldn't read the display configuration from Windows, so I won't guess it.",
            details={"observation": _tool_observation(intent="machine.display_inspect", tool_surface="machine", ok=False, status="no_results")},
        )
    lines = ["Display" + ("s" if len(displays) != 1 else "") + ":"]
    for entry in displays:
        refresh = f" @ {entry['refresh_hz']} Hz" if entry.get("refresh_hz") else ""
        lines.append(f"- {entry.get('name') or 'Display'}: {entry['width']} x {entry['height']}{refresh}")
    physical = dict(info.get("physical") or {})
    if physical.get("verified") and physical.get("diagonal_in"):
        lines.append(f"Physical size: about {physical['diagonal_in']}\" diagonal (from the monitor's EDID).")
    else:
        lines.append("Physical screen size could not be verified (no EDID data), so I won't estimate it.")
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text="\n".join(lines),
        details={
            "displays": displays,
            "physical": physical,
            "observation": _tool_observation(intent="machine.display_inspect", tool_surface="machine", ok=True, status="executed", display_count=len(displays)),
        },
    )


def _machine_event_log_errors(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core import machine_diagnostics

    report = machine_diagnostics.event_log_errors(limit=_int_arg(arguments, "limit", 25))
    if not report.get("supported"):
        return RuntimeExecutionResult(
            handled=True, ok=False, status="unsupported_platform",
            response_text="Windows Event Log checks are only available on Windows.",
            details={"report": report, "observation": _tool_observation(intent="machine.event_log_errors", tool_surface="machine", ok=False, status="unsupported_platform")},
        )
    parts: list[str] = []
    for entry in report.get("logs", []):
        if entry.get("text"):
            parts.append(f"[{entry['log']}]\n{entry['text']}")
        elif entry.get("error"):
            parts.append(f"[{entry['log']}] could not be read: {entry['error']}")
    body = "\n\n".join(parts) if parts else "No recent Critical/Error events found."
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text="Recent Windows errors (Critical/Error):\n\n" + body,
        details={"report": report, "observation": _tool_observation(intent="machine.event_log_errors", tool_surface="machine", ok=True, status="executed")},
    )


def _machine_list_processes(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core import machine_diagnostics

    sort = "cpu" if str((arguments or {}).get("sort") or "").strip().lower() == "cpu" else "memory"
    report = machine_diagnostics.top_processes(limit=_int_arg(arguments, "limit", 12), sort=sort)
    procs = report.get("processes") or []
    if not procs:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="no_results",
            response_text="I couldn't read the process list on this machine.",
            details={"report": report, "observation": _tool_observation(intent="machine.list_processes", tool_surface="machine", ok=False, status="no_results")},
        )
    if sort == "cpu":
        heading = "Top processes by CPU right now:"
        lines = [
            f"{p.get('name', '?')} (pid {p.get('pid', '?')})  {p.get('cpu_percent', 0)}% CPU  {p.get('rss_mb', 0)} MB"
            for p in procs
        ]
    else:
        heading = "Top processes by memory:"
        lines = [f"{p.get('name', '?')} (pid {p.get('pid', '?')})  {p.get('rss_mb', 0)} MB" for p in procs]
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text=heading + "\n" + "\n".join(lines),
        details={
            "processes": procs, "source": report.get("source"), "sort": sort,
            "observation": _tool_observation(intent="machine.list_processes", tool_surface="machine", ok=True, status="executed", process_count=len(procs), sort=sort),
        },
    )


def _format_uptime(seconds: float) -> str:
    total = int(max(0.0, float(seconds)))
    days, rest = divmod(total, 86400)
    hours, rest = divmod(rest, 3600)
    minutes = rest // 60
    if days:
        return f"{days}d {hours}h {minutes}m"
    if hours:
        return f"{hours}h {minutes}m"
    return f"{minutes}m"


def _machine_host_state(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    """Uptime, battery and chassis — the live host facts the static spec sheet does not carry."""
    del arguments
    from core import machine_diagnostics

    state = machine_diagnostics.host_state()
    lines: list[str] = []
    uptime_seconds = state.get("uptime_seconds")
    if uptime_seconds is not None:
        lines.append(f"- Uptime: {_format_uptime(uptime_seconds)}")
    chassis = str(state.get("chassis") or "").strip()
    model = str(state.get("hardware_model") or "").strip()
    if chassis:
        lines.append(f"- Chassis: {chassis}" + (f" ({model})" if model else ""))
    battery = dict(state.get("battery") or {})
    present = battery.get("present")
    if present is True and battery.get("percent") is not None:
        power = "plugged in" if battery.get("plugged_in") else "on battery"
        lines.append(f"- Battery: {battery['percent']}% ({power})")
    elif present is False:
        # Stated plainly rather than omitted: "this machine has no battery" IS the answer to
        # "what's the battery percentage" on a desktop, and silence would read as a failed read.
        lines.append("- Battery: none (this machine has no battery)")
    if not lines:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="no_results",
            response_text="I couldn't read this machine's uptime or power state.",
            details={"state": state, "observation": _tool_observation(intent="machine.host_state", tool_surface="machine", ok=False, status="no_results")},
        )
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed",
        response_text="Current state of this host:\n" + "\n".join(lines),
        details={
            "state": state,
            "observation": _tool_observation(
                intent="machine.host_state", tool_surface="machine", ok=True, status="executed",
                uptime_seconds=uptime_seconds, chassis=chassis, hardware_model=model,
                battery_present=present, battery_percent=battery.get("percent"),
                battery_plugged_in=battery.get("plugged_in"),
            ),
        },
    )


def _machine_move_path(
    arguments: dict[str, Any], *, workspace_root: Path | None = None
) -> RuntimeExecutionResult:
    from core.machine_file_ops import move_path

    # ANVIL F6, 2026-08-07: the real dispatcher always supplies the bound workspace plus the
    # safe machine roots as the containment boundary -- a positive allowlist, not another
    # denylist. `move_path` itself defaults `allowed_roots` to `None` (no containment beyond the
    # existing protected-path denylist) purely so its own unit tests, which move plain files
    # around an arbitrary tmp directory unrelated to any workspace, keep working unmodified.
    allowed_roots = list(_safe_machine_roots())
    if workspace_root is not None:
        allowed_roots.append(workspace_root)
    result = move_path(
        str((arguments or {}).get("source") or ""),
        str((arguments or {}).get("destination") or ""),
        allowed_roots=allowed_roots,
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            "source": result.source,
            "dest": result.dest,
            "observation": _tool_observation(
                intent="machine.move_path", tool_surface="machine", ok=result.ok, status=result.status,
                source=result.source, dest=result.dest,
            ),
        },
    )


def _copy_machine_file(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    """Copy one explicit regular file byte-for-byte to a new destination inside safe machine roots.

    Refuses symlinks/redirections, parent traversal, overwrite collisions, missing sources,
    same-path copies, and policy/ExecutionGate denials.
    """
    from core.machine_file_ops import copy_file_exclusive

    def _fail(status: str, message: str, **extra: Any) -> RuntimeExecutionResult:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=status,
            response_text=message,
            details={
                **extra,
                "observation": _tool_observation(
                    intent="machine.copy_file",
                    tool_surface="machine",
                    ok=False,
                    status=status,
                    **extra,
                ),
            },
        )

    if not policy_engine.get("filesystem.allow_read_workspace", True) or not policy_engine.get(
        "filesystem.allow_write_workspace", False
    ):
        return _fail("disabled", "Safe local machine file copying is disabled by policy.")

    raw_src = str((arguments or {}).get("source_path") or (arguments or {}).get("source") or "").strip()
    raw_dst = str((arguments or {}).get("destination") or (arguments or {}).get("path") or "").strip()
    if not raw_src or not raw_dst:
        return _fail("invalid_arguments", "Both source_path and destination are required.")

    def _resolve_strict(raw: str, *, write: bool) -> Path:
        if not raw.startswith(("/", "~/")) or ".." in Path(raw).parts:
            raise ValueError("An explicit absolute or home-relative path without '..' is required.")
        literal = Path(raw).expanduser()
        resolved = _resolve_machine_directory(raw, write=write)
        # Reject symlinks anywhere along the literal path (intermediate or leaf).
        # Compare parent against canonicalized home root so macOS /var -> /private/var doesn't false-positive,
        # while checking each component from the allowed root down via lstat/is_symlink.
        if literal.is_symlink():
            raise ValueError("Copy refuses symlink paths.")
        cur = Path(literal.anchor)
        for part in literal.parts[1:]:
            cur = cur / part
            if cur.is_symlink():
                # Allow OS-level /var -> /private/var or /tmp -> /private/tmp only when parent is root.
                if str(cur) not in {"/var", "/tmp", "/etc"}:
                    raise ValueError("Copy refuses paths traversing a symlink.")
        return resolved

    try:
        src = _resolve_strict(raw_src, write=False)
        dst = _resolve_strict(raw_dst, write=True)
    except ValueError as exc:
        return _fail(
            "not_allowed",
            str(exc),
            allowed_roots=[_home_relative_label(root) for root in _safe_machine_roots()],
        )

    if src == dst:
        return _fail("invalid_arguments", "Source and destination must be different paths.")
    if not os.path.lexists(src):
        return _fail("missing", f"Source file does not exist: {_home_relative_label(src)}", source=str(src))
    if src.is_dir():
        return _fail("not_a_file", f"Source is a directory, not a regular file: {_home_relative_label(src)}", source=str(src))
    if os.path.lexists(dst):
        return _fail(
            "already_exists",
            f"Destination already exists, so nothing was overwritten: {_home_relative_label(dst)}",
            source=str(src),
            path=str(dst),
        )
    if not dst.parent.exists():
        return _fail(
            "dest_parent_missing",
            f"Destination folder does not exist: {_home_relative_label(dst.parent)}",
            source=str(src),
            path=str(dst),
        )

    gate_decision = ExecutionGate.evaluate_machine_effect(
        effect_type="machine.copy_file",
        resolved_path=str(dst),
    )
    if gate_decision.get("decision") != "authorized":
        return _fail(
            "blocked",
            str(gate_decision.get("reason") or "ExecutionGate refused this copy."),
            source=str(src),
            path=str(dst),
        )

    try:
        byte_count, digest = copy_file_exclusive(src, dst)
    except FileExistsError:
        return _fail(
            "already_exists",
            f"Destination already exists, so nothing was overwritten: {_home_relative_label(dst)}",
            source=str(src),
            path=str(dst),
        )
    except OSError as exc:
        return _fail("error", f"Could not copy file: {exc}", source=str(src), path=str(dst))

    src_label = _home_relative_label(src)
    dst_label = _home_relative_label(dst)
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text=f"Copied {src_label} to {dst_label} ({byte_count} bytes, verified exact copy).",
        details={
            "source": str(src),
            "path": str(dst),
            "destination": str(dst),
            "bytes": byte_count,
            "sha256": digest,
            "action": "copied",
            "observation": _tool_observation(
                intent="machine.copy_file",
                tool_surface="machine",
                ok=True,
                status="executed",
                source=str(src),
                path=str(dst),
                bytes=byte_count,
                sha256=digest,
                action="copied",
            ),
        },
    )


def _operator_profile_tool(intent: str, arguments: dict[str, Any], source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    """The model lane into the Operator Profile: a structured tool call becomes the same typed
    proposal the deterministic front-door lane emits, applied by the ONE authority."""
    from core import operator_profile as profile
    from core.operator_profile_interpretation import proposals_from_tool_arguments
    from core.operator_profile_turn import current_turn_scope

    bound_principal, bound_session, _project = current_turn_scope()
    principal = bound_principal or profile.principal_for_request(source_context)
    session_id = bound_session or str((source_context or {}).get("runtime_session_id") or (source_context or {}).get("chat_id") or "")
    if intent == "profile.list":
        items = [item.as_dict() for item in profile.list_items(principal, session_id=session_id)] if principal else []
        return RuntimeExecutionResult(
            handled=True, ok=True, status="ok",
            response_text="\n".join(f"- {i['label']}: {i['value_text']} ({i['scope']})" for i in items) or "Nothing is saved in the profile yet.",
            details={"items": items, "observation": _tool_observation(intent=intent, tool_surface="profile", ok=True, status="ok")},
        )
    proposals = proposals_from_tool_arguments(intent, arguments)
    if not proposals or not principal:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="invalid_arguments",
            response_text="That is not a profile category I store." if principal else "No profile is available for this caller.",
            details={"observation": _tool_observation(intent=intent, tool_surface="profile", ok=False, status="invalid_arguments")},
        )
    proposal = proposals[0]
    if proposal.action == "forget":
        items = profile.list_items(principal, session_id=session_id)
        if proposal.category != "*":
            items = [i for i in items if i.category == proposal.category]
        reports = [profile.forget_item(i.item_id, actor="model_tool").report for i in items]
        text = "; ".join(reports) if reports else "Nothing to forget."
        return RuntimeExecutionResult(handled=True, ok=True, status="ok", response_text=text,
                                      details={"observation": _tool_observation(intent=intent, tool_surface="profile", ok=True, status="ok")})
    if proposal.strength == "explicit":
        # A name the user told the model to remember replaces the old one: a correction never raises a question.
        change = profile.remember(principal, proposal.category, proposal.value, scope=proposal.scope, session_id=session_id, origin="explicit", actor="model_tool",
                                  replace=proposal.category == "preferred_name")
    else:
        change = profile.propose_candidate(principal, proposal.category, proposal.value, session_id=session_id)
    ok = change.kind in {"saved", "updated", "unchanged", "candidate", "conflict"}
    return RuntimeExecutionResult(
        handled=True, ok=ok, status=change.kind, response_text=change.report,
        details={**change.as_dict(), "observation": _tool_observation(intent=intent, tool_surface="profile", ok=ok, status=change.kind)},
    )


def _email_send(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    args = arguments or {}
    to = args.get("to") or ""
    subject = str(args.get("subject") or "")
    body = str(args.get("body") or "")
    account = str(args.get("account") or "")  # "" = the operator's default account (profile binding)
    allow_send = bool(args.get("allow_send", False))
    approve = bool(args.get("approve", False))
    to_display = to if isinstance(to, str) else ", ".join(str(r) for r in (to or []))
    if not (allow_send and approve):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="user_action_required",
            response_text=(
                f"Ready to email {to_display or '(no recipient)'} - subject: {subject!r}. "
                "Re-call email.send with allow_send=true and approve=true to actually send."
            ),
            details={
                "action_required": {
                    "intent": "email.send",
                    "confirm_arguments": {
                        "to": to,
                        "subject": subject,
                        "body": body,
                        "account": account,
                        "allow_send": True,
                        "approve": True,
                    },
                },
                "observation": _tool_observation(
                    intent="email.send", tool_surface="email", ok=False,
                    status="user_action_required", to=str(to_display), subject=subject,
                ),
            },
        )
    from core.email_tools import send_email

    result = send_email(to=to, subject=subject, body=body, account=account)
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            **result.details,
            "observation": _tool_observation(
                intent="email.send", tool_surface="email", ok=result.ok, status=result.status,
                to=str(to_display), subject=subject,
            ),
        },
    )


# What a model needs to ACT on email tool results rides in the observation the tool loop hands
# back: identifiers, the headers a reply binds to, a snippet, the body when opened, the exact
# draft under review and the send receipt. Without it the loop told the model only
# "1 message(s) matched" (measured 2026-09-14 on a served turn), so no model could open the
# right thread or ground a reply. Bounded here, and the observation block shares the prompt
# window fairly and clips rather than drops; whatever is cut says so.
_EMAIL_EVIDENCE_MESSAGE_CAP = 20
_EMAIL_EVIDENCE_FIELDS = ("provider_id", "message_id", "thread_id", "conversation_id", "from", "to",
                          "reply_to", "subject", "date", "snippet", "in_reply_to", "references")
_EMAIL_RECEIPT_EVIDENCE_FIELDS = ("outcome", "message_id", "to", "subject", "account", "acceptance", "provider",
                                  "verified_principal", "representation", "parent_resolved", "thread_id",
                                  "reconciliation_evidence")
_EMAIL_RECOVERY_EVIDENCE_FIELDS = ("status", "reason", "quarantine", "send_hold", "unresolved_markers",
                                   "message_ids_in_damaged_store")


def _clipped_evidence(value: Any, limit: int) -> str:
    text = str(value or "")
    if len(text) <= limit:
        return text
    return text[:limit] + f" …[{len(text) - limit} more characters not shown]"


def _email_messages_evidence(messages: Any, *, body_limit: int = 0) -> tuple[list[dict[str, Any]], int]:
    rows = [message for message in list(messages or []) if isinstance(message, dict)]
    evidence: list[dict[str, Any]] = []
    for message in rows[:_EMAIL_EVIDENCE_MESSAGE_CAP]:
        entry = {key: _clipped_evidence(message.get(key), 300)
                 for key in _EMAIL_EVIDENCE_FIELDS if str(message.get(key) or "").strip()}
        if body_limit and str(message.get("body") or "").strip():
            entry["body"] = _clipped_evidence(message.get("body"), body_limit)
        evidence.append(entry)
    return evidence, max(0, len(rows) - _EMAIL_EVIDENCE_MESSAGE_CAP)


def _email_draft_evidence(draft: Any) -> dict[str, Any]:
    if not isinstance(draft, dict) or not draft.get("draft_id"):
        return {}
    return {
        "draft_id": str(draft.get("draft_id") or ""),
        "version": draft.get("version"),
        "status": str(draft.get("status") or ""),
        "account": str(draft.get("account_resolved") or "default"),
        "to": list(draft.get("to") or []),
        "subject": str(draft.get("subject") or ""),
        "body": _clipped_evidence(draft.get("body"), 4000),
        "in_reply_to": str(draft.get("in_reply_to") or ""),
        "references": list(draft.get("references") or []),
        "approved": bool(draft.get("approved")),
        "approval_stale": bool(draft.get("approval_stale")),
    }


def _email_fields_evidence(record: Any, fields: tuple[str, ...]) -> dict[str, Any]:
    if not isinstance(record, dict):
        return {}
    return {key: record[key] for key in fields if record.get(key) not in (None, "", [], {})}


def _email_read(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.email_tools import search_email

    args = arguments or {}
    try:
        limit = int(args.get("limit", 10))
    except Exception:
        limit = 10
    result = search_email(
        account=str(args.get("account") or ""),
        folder=str(args.get("folder") or "INBOX"),
        sender=str(args.get("sender") or args.get("from") or ""),
        subject=str(args.get("subject") or ""),
        since=str(args.get("since") or ""),
        before=str(args.get("before") or ""),
        unseen_only=bool(args.get("unseen_only", False)),
        seen_only=bool(args.get("seen_only", False)),
        limit=limit,
    )
    evidence, omitted = _email_messages_evidence(result.messages)
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            "messages": result.messages,
            "observation": _tool_observation(
                intent="email.read", tool_surface="email", ok=result.ok, status=result.status,
                count=len(result.messages), messages=evidence, messages_omitted=omitted or None,
            ),
        },
    )


def _email_open(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.email_tools import open_message, open_thread

    args = arguments or {}
    message_id = str(args.get("message_id") or "").strip()
    thread = bool(args.get("thread", False))
    if not message_id:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="missing_message_id",
            response_text="No message id to open; search or read first and name the message.",
            details={"observation": _tool_observation(
                intent="email.open", tool_surface="email", ok=False, status="missing_message_id")},
        )
    result = (
        open_thread(account=str(args.get("account") or ""), folder=str(args.get("folder") or "INBOX"),
                    message_id=message_id)
        if thread
        else open_message(account=str(args.get("account") or ""), folder=str(args.get("folder") or "INBOX"),
                          message_id=message_id)
    )
    evidence, omitted = _email_messages_evidence(result.messages, body_limit=1500 if thread else 4000)
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            "messages": result.messages,
            "thread": bool(thread),
            "observation": _tool_observation(
                intent="email.open", tool_surface="email", ok=result.ok, status=result.status,
                count=len(result.messages), thread=bool(thread), messages=evidence,
                messages_omitted=omitted or None,
            ),
        },
    )


def _draft_review_text(draft: dict[str, Any]) -> str:
    """The user-visible review card: everything an approval decision depends on.

    The body shown here IS the canonical final body (signature already folded,
    Re: prefix already applied) — what the wire will carry if approved."""
    to = ", ".join(draft.get("to") or [])
    lines = [
        f"Draft {draft.get('draft_id')} (version {draft.get('version')}) on account "
        f"'{draft.get('account_resolved') or 'default'}':",
        f"To: {to}",
        f"Subject: {draft.get('subject')}",
        "",
        str(draft.get("body") or ""),
    ]
    if draft.get("in_reply_to"):
        lines.append(f"(threaded reply to {draft['in_reply_to']})")
    return "\n".join(lines)


def _email_session_scope(source_context: dict[str, Any] | None) -> tuple[str, str]:
    """(principal, session) for draft ownership, mirroring the profile tool's binding."""
    from core.operator_profile import principal_for_request

    context = source_context if isinstance(source_context, dict) else {}
    principal = str(context.get("principal") or principal_for_request(context) or "")
    session = str(context.get("runtime_session_id") or context.get("chat_id") or context.get("session_id") or "")
    return principal, session


def _email_draft_tool(
    intent: str, arguments: dict[str, Any], source_context: dict[str, Any] | None
) -> RuntimeExecutionResult:
    from core import email_drafts

    args = arguments or {}
    principal, session = _email_session_scope(source_context)
    draft_id = str(args.get("draft_id") or "").strip()

    if intent == "email.draft.save":
        # The recipient first (the Contacts law the wallet consumer already follows): an
        # address given directly stays that address; a saved contact resolves to exactly one
        # saved email endpoint, or the request asks. A request that NAMED A CONTACT and could
        # not pick one address is a QUESTION for the user (which Alex? no address saved), not a
        # failed tool run; a genuinely invalid recipient stays a typed refusal. Nothing is
        # drafted for a guessed address, and the draft that IS saved carries exact addresses.
        _to_entries = args.get("to")
        _to_entries = [_to_entries] if isinstance(_to_entries, str) else list(_to_entries or [])
        if _to_entries:
            from core.contacts.consumers import resolve_email_recipients

            _outcome = resolve_email_recipients([str(entry) for entry in _to_entries])
            if not _outcome.ok:
                _resolution = _outcome.resolution or {}
                _question = _outcome.status in {
                    "recipient_ambiguous", "recipient_not_found", "recipient_has_no_address",
                }
                return RuntimeExecutionResult(
                    handled=True, ok=_question, status=_outcome.status,
                    response_text=f"{_outcome.message} Nothing was drafted or sent.",
                    details={"recipient": _resolution, "observation": _tool_observation(
                        intent=intent, tool_surface="email", ok=_question, status=_outcome.status,
                        choices=list(_resolution.get("choices") or []) or None,
                        suggestions=list(_resolution.get("suggestions") or []) or None)},
                )
            _to_entries = [
                # An address given directly STAYS as given: a ``Name <address>`` entry keeps
                # its display name -- the wire form the reply should carry -- while the
                # resolution below has already validated the address inside it.
                entry if ("<" in entry and snapshot.get("value") in entry) else str(snapshot.get("value") or snapshot.get("address") or "")
                for entry, snapshot in zip(
                    [str(e) for e in _to_entries], _outcome.snapshots, strict=True
                )
            ]
        result = email_drafts.save_draft(
            to=_to_entries or args.get("to"), subject=str(args.get("subject") or ""), body=str(args.get("body") or ""),
            account=str(args.get("account") or ""), in_reply_to=str(args.get("in_reply_to") or ""),
            references=args.get("references") if isinstance(args.get("references"), list) else None,
            kind=str(args.get("kind") or "compose"), draft_id=draft_id,
            session_id=session, principal=principal or None,
        )
        text = (
            _draft_review_text(result.draft)
            + "\nReview this draft; say what to change, or approve it to send."
            if result.ok else result.message
        )
    elif intent == "email.draft.get":
        result = email_drafts.get_draft(
            draft_id, session_id=session, principal=principal or None, latest=not draft_id,
        )
        text = _draft_review_text(result.draft) if result.ok else result.message
        if result.ok:
            state = "approved" if result.draft.get("approved") else (
                "approval is stale (content changed since approval)" if result.draft.get("approval_stale")
                else str(result.draft.get("status") or "draft")
            )
            text += f"\nState: {state}."
    elif intent == "email.draft.approve":
        expected = args.get("expected_version")
        result = email_drafts.approve_draft(
            draft_id, session_id=session, principal=principal or None,
            expected_version=int(expected) if isinstance(expected, (int, float, str)) and str(expected).strip().isdigit() else None,
            latest=not draft_id,
        )
        text = (
            f"Approved draft {result.draft.get('draft_id')} (version {result.draft.get('version')}) for "
            f"{', '.join(result.draft.get('to') or [])}. Sending still needs the send call; nothing has "
            "gone out yet."
            if result.ok else result.message
        )
    elif intent == "email.draft.send":
        result = email_drafts.send_draft(
            draft_id, session_id=session, principal=principal or None, latest=not draft_id,
        )
        if result.status in {"not_approved", "needs_reapproval"}:
            return RuntimeExecutionResult(
                handled=True, ok=False, status="user_action_required",
                response_text=(
                    result.message + "\n\n" + _draft_review_text(result.draft or {})
                    if result.draft else result.message
                ),
                details={
                    "action_required": {
                        "intent": "email.draft.approve",
                        "confirm_arguments": {"draft_id": (result.draft or {}).get("draft_id") or draft_id},
                        "then": {"intent": "email.draft.send", "arguments": {"draft_id": (result.draft or {}).get("draft_id") or draft_id}},
                    },
                    "observation": _tool_observation(
                        intent="email.draft.send", tool_surface="email", ok=False,
                        status="user_action_required", draft_id=(result.draft or {}).get("draft_id") or draft_id,
                        draft=_email_draft_evidence(result.draft) or None,
                    ),
                },
            )
        text = result.message
    elif intent == "email.draft.reconcile":
        result = email_drafts.reconcile_draft(draft_id, session_id=session, principal=principal or None)
        text = result.message
    else:  # pragma: no cover - dispatch guards the intent set
        return RuntimeExecutionResult(
            handled=False, ok=False, status="unsupported",
            response_text=f"Unknown email draft intent {intent}.",
        )
    observation = _tool_observation(
        intent=intent, tool_surface="email", ok=result.ok, status=result.status,
        draft_id=(result.draft or {}).get("draft_id") or draft_id,
        draft=_email_draft_evidence(result.draft) or None,
        receipt=_email_fields_evidence(result.details.get("receipt"), _EMAIL_RECEIPT_EVIDENCE_FIELDS) or None,
        store_recovery=_email_fields_evidence(result.details.get("store_recovery"),
                                              _EMAIL_RECOVERY_EVIDENCE_FIELDS) or None,
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=text if result.ok or intent == "email.draft.get" else result.message,
        details={
            "draft": result.draft,
            **({"receipt": result.details.get("receipt")} if result.details.get("receipt") else {}),
            # A store recovery record (quarantine, markers, named Message-IDs, hold) travels with
            # the result so the turn can show it as structured state, not only as prose.
            **({"store_recovery": result.details.get("store_recovery")}
               if result.details.get("store_recovery") else {}),
            "observation": observation,
        },
    )


def _email_reply(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    args = arguments or {}
    to = args.get("to") or ""
    subject = str(args.get("subject") or "")
    body = str(args.get("body") or "")
    account = str(args.get("account") or "")  # "" = the operator's default account (profile binding)
    in_reply_to = str(args.get("in_reply_to") or "")
    references = args.get("references") if isinstance(args.get("references"), list) else None
    allow_send = bool(args.get("allow_send", False))
    approve = bool(args.get("approve", False))
    to_display = to if isinstance(to, str) else ", ".join(str(r) for r in (to or []))
    if not (allow_send and approve):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="user_action_required",
            response_text=(
                f"Ready to reply to {to_display or '(no recipient)'} (subject: {subject!r}). "
                "Re-call email.reply with allow_send=true and approve=true to send."
            ),
            details={
                "action_required": {
                    "intent": "email.reply",
                    "confirm_arguments": {
                        "to": to,
                        "subject": subject,
                        "body": body,
                        "account": account,
                        "in_reply_to": in_reply_to,
                        "references": references or [],
                        "allow_send": True,
                        "approve": True,
                    },
                },
                "observation": _tool_observation(
                    intent="email.reply", tool_surface="email", ok=False,
                    status="user_action_required", to=str(to_display), subject=subject,
                ),
            },
        )
    from core.email_tools import reply_email

    result = reply_email(to=to, subject=subject, body=body, account=account, in_reply_to=in_reply_to,
                         references=references)
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            **result.details,
            "observation": _tool_observation(
                intent="email.reply", tool_surface="email", ok=result.ok, status=result.status,
                to=str(to_display), subject=subject,
            ),
        },
    )


def _image_generate(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.media_tools import generate_image

    args = arguments or {}
    result = generate_image(prompt=str(args.get("prompt") or ""), account=str(args.get("account") or "default"))
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            "image_ref": result.image_ref,
            "remote_ref": str(getattr(result, "remote_ref", "") or ""),
            "observation": _tool_observation(
                intent="image.generate", tool_surface="media", ok=result.ok, status=result.status,
                image_ref=result.image_ref,
            ),
        },
    )


def _video_generate(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.media_tools import generate_video

    args = arguments or {}
    result = generate_video(prompt=str(args.get("prompt") or ""), account=str(args.get("account") or "default"))
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            "video_ref": result.ref,
            "provider": result.provider,
            "observation": _tool_observation(
                intent="video.generate", tool_surface="media", ok=result.ok, status=result.status,
                video_ref=result.ref, provider=result.provider,
            ),
        },
    )


def _contacts_tool(intent: str, arguments: dict[str, Any], source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    """PA Contacts (core.contacts.tools): search, resolve, save, update, delete. Nothing here sends, messages or pays."""
    from core.contacts import tools as contacts_tools

    outcome = contacts_tools.run(intent, arguments, source_context)
    ok, status = bool(outcome["ok"]), str(outcome["status"])
    return RuntimeExecutionResult(
        handled=True, ok=ok, status=status, response_text=str(outcome["response_text"]),
        details={**outcome["details"], "observation": _tool_observation(intent=intent, tool_surface="contacts", ok=ok, status=status, **outcome["observation"])},
    )


def _wallet_balances(source_context: dict[str, Any] | None) -> dict[str, Any]:
    """Every account's balance in the active environment, read through the wallet's own balance authority (each row's
    endpoint after its identity proof). Chains holding something are listed with the amount; chains holding nothing are
    named once; a read that failed is said to be unknown, never zero. Reads run side by side so one slow chain does not
    hold the others."""
    from concurrent.futures import ThreadPoolExecutor

    from core.wallet import balances, chains, custody, environment

    active = environment.active_environment().environment
    accounts = []
    for entry in custody.list_wallets():
        try:
            spec = chains.resolve_network(entry.get("network") or "")
        except Exception:
            continue
        if spec.environment != active or str(entry.get("setup_state") or "") == "cancelled":
            continue
        accounts.append((entry, spec))
    where = "Mainnet" if active == chains.ENVIRONMENT_MAINNET else "Test networks"
    if not accounts:
        return {"lines": [f"Balances: no account on {where} yet."], "balances": [], "read": 0, "unavailable": 0}

    def read(item: tuple[dict[str, Any], Any]) -> list[dict[str, Any]]:
        entry, spec = item
        try:
            answer = balances.read_balance(str(entry["wallet_id"]), source_context=source_context)
        except Exception as exc:  # a refusal is a reason, never a number
            answer = {"state": balances.STATE_UNAVAILABLE, "reason": str(getattr(exc, "code", "") or type(exc).__name__), "balance_minor": None}
        tokens = chains.user_transfer_tokens(spec.network)
        try:
            token_answers = balances.read_token_balances(str(entry["wallet_id"]), source_context=source_context) if tokens else []
        except Exception as exc:
            token_answers = [{"asset": token.symbol, "state": balances.STATE_UNAVAILABLE, "reason": str(getattr(exc, "code", "") or type(exc).__name__), "balance_minor": None}
                             for token in tokens]
        where = {"wallet_id": entry["wallet_id"], "label": str(entry.get("label") or ""), "network": spec.network, "display_name": spec.display_name,
                 "chain_order": chains.CHAIN_KEY_ORDER.index(spec.chain_key) if spec.chain_key in chains.CHAIN_KEY_ORDER else 99}
        return [{**answer, **where, "token": False}] + [{**token_answer, **where, "token": True} for token_answer in token_answers]

    with ThreadPoolExecutor(max_workers=min(6, len(accounts))) as pool:
        rows = sorted((row for answer in pool.map(read, accounts) for row in answer), key=lambda r: (r["chain_order"], r["display_name"], r["label"], r["token"]))

    # a wallet's name tells wallets on the SAME network apart; with one wallet there it adds nothing (every person's
    # first wallet is named Main, core.wallet.wallet_roles)
    per_network = Counter(spec.network for _entry, spec in accounts)

    def name(row: dict[str, Any], *, with_token: bool = True) -> str:
        named = row["label"] and row["label"] != row["display_name"] and per_network[row["network"]] > 1
        label = row["display_name"] + (f" ({row['label']})" if named else "")
        return f"{label} {row.get('asset')}" if with_token and row["token"] else label

    held = [r for r in rows if r.get("state") == balances.STATE_READ and int(r.get("balance_minor") or 0) > 0]
    empty = [r for r in rows if r.get("state") == balances.STATE_READ and int(r.get("balance_minor") or 0) == 0]
    unknown = [r for r in rows if r.get("state") != balances.STATE_READ]
    token_symbols = sorted({str(r.get("asset") or "") for r in rows if r["token"]})
    lines = [f"Balances on {where} (each chain's own coin{' and ' + ', '.join(token_symbols) if token_symbols else ''}):"]
    lines += [f"- {name(r, with_token=False)}: {r.get('balance_display') or (str(r.get('balance_human')) + ' ' + str(r.get('asset') or ''))}" for r in held]
    if not held:
        lines.append("- Nothing held on any chain that could be read.")
    if empty:
        lines.append("Nothing held on: " + ", ".join(name(r) for r in empty) + ".")
    if unknown:
        # why each read failed stays in the data below, not in the owner's line
        lines.append("Could not be read just now (unknown, not zero): " + ", ".join(name(r) for r in unknown) + ".")
    public = [{k: r.get(k) for k in ("wallet_id", "label", "network", "display_name", "asset", "token", "state", "reason", "balance_minor", "balance_human", "ref")} for r in rows]
    return {"lines": lines, "balances": public, "read": len(held) + len(empty), "unavailable": len(unknown)}


def _plain_amount_of(proposal: Any) -> str:
    """A proposal's amount in its coin's own units ("0.01 SOL"), never atomic units."""
    from core.wallet import purpose

    return purpose._amount_text(proposal)


def _network_name_of(network: str) -> str:
    from core.wallet import chains

    try:
        return chains.resolve_network(str(network or "")).display_name
    except Exception:
        return str(network or "an unknown network")


def _plain_fee_of(network: str, fee_minor: Any) -> str:
    """A network fee in the network's own coin ("0.000005 SOL")."""
    from core.wallet import amounts, chains

    try:
        spec = chains.resolve_network(str(network or ""))
        native = chains.native_asset(spec.network)
        return f"{amounts.format_minor(int(fee_minor or 0), native.decimals)} {spec.native_display_symbol or native.symbol}"
    except Exception:
        return "unknown"


def _wallet_status_head(status: dict[str, Any]) -> str:
    """The default wallet in the owner's words: its name and network, what waits for approval, and its caps as coin
    amounts (never a custody code, a CAIP id or atomic units)."""
    from core.wallet import amounts, chains

    try:
        spec = chains.resolve_network(str(status.get("network") or ""))
        network = spec.display_name
    except Exception:
        spec, network = None, "no network yet"
    name = str(status.get("label") or "").strip()
    if not status.get("public_key"):
        return "No wallet is set up yet. Pending approvals: 0."
    keys = {"pocket_sealed": "its key is sealed on this computer", "external_signer": "it signs in your own external wallet",
            "watch_only": "it is watch-only, so it cannot pay"}.get(str(status.get("custody_mode") or ""), "how its key is kept is unknown")
    head = (f"Default wallet{': ' + name if name else ''} on {network}, address {status.get('public_key')}; {keys}. "
            f"Payments waiting for your approval: {int(status.get('pending_approvals') or 0)}.")
    if spec is not None and status.get("wallet_id"):
        # the caps row for the default wallet's OWN coin: status["limits"] is the SOL row in lamports, which on an
        # EVM default wallet would print as a cap a billion times too small
        from core.wallet import limits

        native = chains.native_asset(spec.network)
        symbol = spec.native_display_symbol or native.symbol
        with contextlib.suppress(Exception):
            caps = limits.load_limits(str(status["wallet_id"]), native.symbol).to_dict()
            head += (f" Its caps: {amounts.format_minor(int(caps['per_tx_minor']), native.decimals)} {symbol} a payment, "
                     f"{amounts.format_minor(int(caps['daily_minor']), native.decimals)} {symbol} a day.")
    return head


def _wallet_last_payment_line(last: dict[str, Any]) -> str:
    from core.wallet import amounts, chains, redaction

    state = {"confirmed": "done", "failed": "did not go through", "rejected": "declined"}.get(str(last.get("state") or ""), "on its way")
    try:
        spec = chains.resolve_network(str(last.get("network") or ""))
        asset = chains.asset_for(spec.network, str(last.get("asset") or ""))
        symbol = (spec.native_display_symbol or asset.symbol) if asset.native else asset.symbol
        amount = f"{amounts.format_minor(int(last.get('amount_minor') or 0), asset.decimals)} {symbol} on {spec.display_name}"
    except Exception:
        amount = "an amount that could not be read"
    line = f"Last payment: {amount} ({state})."
    # the wallet's own transaction hash is published (registered with redaction) so the owner can look it up
    tx_hash = redaction.publish_identifier(last.get("tx_signature"))
    return f"{line} Transaction: {tx_hash}." if tx_hash else line


def _wallet_model_tool(intent: str, arguments: dict[str, Any], source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    """The model-facing wallet surface: status, propose, simulate, payment_status.

    Read and propose only. There is deliberately no import here of anything that approves,
    signs, raises a limit or broadcasts; those live behind the owner-local API. Wording keeps
    "nothing was signed / sent" explicit so the final honesty seal does not read a truthful
    report as a false completion claim.
    """
    from core.wallet import config as wallet_config
    from core.wallet import custody, proposals, redaction
    from core.wallet.errors import WalletFault
    from core.wallet.status import wallet_status

    args = arguments if isinstance(arguments, dict) else {}
    context = source_context if isinstance(source_context, dict) else None

    def refusal(exc: WalletFault) -> RuntimeExecutionResult:
        said = exc.user_message or exc.code
        return RuntimeExecutionResult(
            handled=True, ok=False, status=exc.code,
            # a line that already says nothing was sent is not told twice
            response_text=said if "nothing was sent" in said.lower() else f"{said} Nothing was signed and nothing was sent.",
            details={"fault": exc.to_dict(), "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=False, status=exc.code, fault_code=exc.code)},
        )

    try:
        if not wallet_config.wallet_enabled():
            custody.require_enabled(source_context=context)
        if intent == "wallet.status":
            from core.wallet import money_answers

            # the owner's own question (the model's `question` argument, else the turn's ask the tool loop hands over):
            # answered from the wallet's records for exactly what was asked (balances of every wallet with its tokens,
            # what an agent spent and on what, allowance limits and what is left, waiting payments, history)
            question = str(args.get("question") or "").strip() or str((context or {}).get(money_answers.ASK_TEXT_KEY) or "").strip()
            if question:
                reply = money_answers.answer(question, source_context=context)
                return RuntimeExecutionResult(handled=True, ok=True, status="ok", response_text=reply.text,
                                              details={"money": reply.facts, "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status="ok", money_topics=list(reply.topics), money_state=reply.state)})
            status = wallet_status()
            lines = [_wallet_status_head(status)]
            last = status.get("last_receipt") or {}
            if last:
                lines.append(_wallet_last_payment_line(last))
            held = _wallet_balances(context)
            lines.extend(held["lines"])
            return RuntimeExecutionResult(handled=True, ok=True, status="ok", response_text="\n".join(lines), details={"status": status, "balances": held["balances"], "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status="ok", pending_approvals=int(status.get("pending_approvals") or 0), balances_read=held["read"], balances_unavailable=held["unavailable"])})
        if intent == "wallet.propose":
            from core.contacts.consumers import resolve_wallet_recipient
            from core.contacts.resolver import describe_snapshot
            from core.wallet import environment, transfers

            hints = {key: args.get(key) for key in ("amount", "chain", "network", "wallet_id") if args.get(key) not in (None, "")}
            pilot_path = bool(hints) or custody.default_wallet() is None or custody.seal_policy((custody.default_wallet() or custody.WalletProfile(wallet_id="", mode="", network="", public_key="", label="", created_at="")).wallet_id) == custody.PILOT_SEAL_POLICY
            legacy_profile = None if pilot_path else custody.default_wallet()
            # The recipient first (PA Contacts): an address given directly stays that address; a saved contact resolves to
            # exactly one wallet address saved for a fitting network of the active environment, or the request asks.
            # Nothing is proposed for a guessed payee, and a saved address is only ever used on the network it was saved for.
            requested_chain = str(args.get("chain") or "").strip().lower()
            recipient_outcome = resolve_wallet_recipient(
                str(args.get("destination") or ""),
                network=str(args.get("network") or "") or (legacy_profile.network if legacy_profile is not None else ""),
                chain=transfers._CHAIN_HINTS.get(requested_chain, requested_chain),
                asset=str(args.get("asset") or ("SOL" if legacy_profile is not None else "")),
                environment=environment.active_environment().environment,
            )
            if not recipient_outcome.ok:
                resolution = recipient_outcome.resolution or {}
                # A request that NAMED A CONTACT and could not pick one recipient is a QUESTION for the user
                # (which Alex? nothing saved for that name), not a failed tool run: it is served as a grounded
                # result so the turn's narration delivers it. A genuinely invalid request (an explicit address
                # that is not an address, a malformed payload) stays a typed refusal exactly as before.
                question = recipient_outcome.status in {
                    "recipient_ambiguous", "recipient_not_found", "recipient_has_no_address",
                }
                return RuntimeExecutionResult(
                    handled=True, ok=question, status=recipient_outcome.status,
                    response_text=f"{recipient_outcome.message} Nothing was proposed, signed or sent.",
                    details={"recipient": resolution, "observation": _tool_observation(
                        intent=intent, tool_surface="wallet", ok=question, status=recipient_outcome.status,
                        choices=list(resolution.get("choices") or []) or None, suggestions=list(resolution.get("suggestions") or []) or None)},
                )
            recipient = recipient_outcome.snapshots[0]
            pinned_network = str(recipient.get("chain_network") or "") if recipient.get("resolution") == "contact" else ""
            if pilot_path:
                # the caller path: one account on one row in the active environment, the amount parsed exactly
                resolved = transfers.resolve_request(
                    destination=str(recipient["value"]), asset=str(args.get("asset") or ""), amount=args.get("amount"), amount_minor=args.get("amount_minor"),
                    chain=str(args.get("chain") or ""), network=str(args.get("network") or "") or pinned_network, wallet_id=str(args.get("wallet_id") or ""), source_context=context,
                )
                proposal = proposals.propose_transaction(
                    wallet_id=resolved["wallet_id"], destination=resolved["destination"], amount_minor=int(resolved["amount_minor"]), asset=resolved["asset"],
                    origin=proposals.ORIGIN_MODEL, memo=str(args.get("memo") or ""), idempotency_key=str(args.get("idempotency_key") or ""), source_context=context, network=resolved["network"],
                    recipient=recipient,
                )
            else:
                profile = legacy_profile
                proposal = proposals.propose_transaction(
                    wallet_id=profile.wallet_id, destination=str(recipient["value"]), amount_minor=int(args.get("amount_minor") or 0),
                    asset=str(args.get("asset") or "SOL"), origin=proposals.ORIGIN_MODEL, memo=str(args.get("memo") or ""), idempotency_key=str(args.get("idempotency_key") or ""), source_context=context,
                    network=pinned_network, recipient=recipient,
                )
            from core.wallet import lifecycle

            prepared = lifecycle.default_lifecycle(source_context=context).prepare(proposal.proposal_id)
            who = describe_snapshot(recipient) or prepared.destination
            text = (
                f"Proposal {prepared.proposal_id}: {_plain_amount_of(prepared)} to {who} on {_network_name_of(prepared.network)}. State: {prepared.state}.\n"
                + (f"Check before approving: {recipient['warning']}\n" if recipient.get("warning") else "")
                + "Nothing has been signed. Approve it in your wallet with your PIN, biometric or external wallet; I cannot approve, sign or broadcast."
            )
            return RuntimeExecutionResult(handled=True, ok=True, status=prepared.state, response_text=text, details={"proposal": prepared.to_dict(), "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status=prepared.state, proposal_id=prepared.proposal_id, amount_minor=prepared.amount_minor, asset=prepared.asset)})
        if intent == "x402.propose":
            # proposal-only: park a capped x402 offer (v2 first, v1 compatibility where safe)
            # for the owner. This lane NEVER approves, signs, broadcasts or retries a paid
            # resource; those are owner-local lifecycle doors this handler cannot reach.
            from core.wallet import x402 as wallet_x402
            from core.wallet import x402_v2

            wallet_id = (custody.default_wallet() or custody.WalletProfile(wallet_id="", mode="", network="", public_key="", label="", created_at="")).wallet_id
            if not wallet_id:
                raise WalletFault("wallet_not_found", context={"reason": "no_wallet_registered"}, message="No wallet is set up yet, so nothing was proposed.")
            resource_url = str(args.get("resource_url") or "").strip()
            if resource_url:
                # the assistant's own wallet first, when the owner gave it one: it pays only what its allowance
                # permits (core.wallet.agent_pay). Everything else is parked for the owner exactly as before.
                from core.wallet import agent_pay

                ridden = agent_pay.fetch_for_turn(resource_url, source_context=context)
                if ridden is not None:
                    return _agent_fetch_result(intent, ridden)
                if agent_pay.is_team_turn(context):
                    # a team agent never parks a payment on the owner's own wallet: with no slice to pay from, nothing happens
                    text = "Nothing was paid and nothing was requested: helper agents can pay only from the assistant's own wallet, and it has none that fits this service."
                    return RuntimeExecutionResult(handled=True, ok=False, status="not_paid", response_text=text, details={"observation": _tool_observation(intent=intent, tool_surface="wallet", ok=False, status="not_paid")})
                outcome = wallet_x402.fetch_paid_resource(resource_url, wallet_id=wallet_id, source_context=context)
                if outcome.status == wallet_x402.OUTCOME_PAYMENT_REQUIRED and outcome.proposal_id:
                    text = f"x402 offer parked as proposal {outcome.proposal_id} (state pending_approval). Nothing has been signed; approve it in your wallet."
                    return RuntimeExecutionResult(handled=True, ok=True, status="pending_approval", response_text=text, details={"proposal_id": outcome.proposal_id, "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status="pending_approval", proposal_id=outcome.proposal_id)})
                return RuntimeExecutionResult(handled=True, ok=True, status=outcome.status, response_text=f"The resource answered {outcome.http_status} (no capped proposal was parked: status={outcome.status}).", details={"outcome": outcome.to_dict(), "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status=outcome.status)})
            status_code = int(args.get("status") or 0)
            headers_arg = args.get("headers") if isinstance(args.get("headers"), dict) else {}
            body_arg = args.get("body")
            v2_offer = x402_v2.parse_payment_required(headers_arg, body_arg, status=status_code)
            if v2_offer is not None:
                entry, reason = x402_v2.select_offer(v2_offer, wallet_id=wallet_id, source_context=context)
                if entry is None:
                    raise wallet_x402.selection_refusal(reason, source_context=context)
                proposal = x402_v2.propose_from_v2_offer(v2_offer, entry, wallet_id=wallet_id, source_context=context)
            else:
                request = wallet_x402.detect_x402(status_code, headers_arg, body_arg)
                if request is None:
                    raise WalletFault("wallet_not_found", context={"reason": "x402_not_detected"}, message="That response carried no x402 offer, so nothing was proposed.")
                proposal = wallet_x402.propose_from_x402(request, wallet_id=wallet_id, source_context=context)
            text = f"x402 offer parked as proposal {proposal.proposal_id} on {proposal.network}. Nothing has been signed; approve it in your wallet; I cannot approve, sign or broadcast."
            if not wallet_x402.names_a_request(proposal):
                # an x402 offer is paid only as the payment of a request the wallet fetched: this one waits for that fetch
                text = (f"x402 offer parked as proposal {proposal.proposal_id} on {proposal.network}. Nothing has been signed. It can be approved once the wallet "
                        "fetches the resource that asked for it (x402.propose with its resource_url); I cannot approve, sign or broadcast.")
            return RuntimeExecutionResult(handled=True, ok=True, status=proposal.state, response_text=text, details={"proposal": proposal.to_dict(), "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status=proposal.state, proposal_id=proposal.proposal_id)})
        proposal_id = str(args.get("proposal_id") or "").strip()
        proposal = proposals.get_proposal(proposal_id)
        if proposal is None:
            raise WalletFault("wallet_not_found", context={"proposal_id": proposal_id}, message="That proposal was not found.")
        if intent == "wallet.simulate":
            simulation = dict(proposal.simulation or {})
            if not simulation:
                from core.wallet import lifecycle

                prepared = lifecycle.default_lifecycle(source_context=context).prepare(proposal.proposal_id)
                simulation = dict(prepared.simulation or {})
            text = f"Simulation for {proposal.proposal_id} {'succeeded' if simulation.get('ok') else 'did not pass'} (fee {_plain_fee_of(proposal.network, simulation.get('fee_minor', 0))}). Nothing was signed and nothing was sent."
            return RuntimeExecutionResult(handled=True, ok=True, status="simulate_only", response_text=text, details={"simulation": simulation, "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status="simulate_only", proposal_id=proposal.proposal_id)})
        from core.wallet import transfers

        transfer = transfers.latest_receipt(proposal.proposal_id)
        if transfer is not None:
            # a Crypto Pilot transfer: the label and detail come from the transfer record, never from a bare proposal state
            tx_id = redaction.publish_identifier(transfer.get("tx_id")) or "-"
            text = (
                f"{proposal.proposal_id}: {transfer['state_label']} ({transfer['state']}). {transfer['detail']} "
                f"{transfer['amount_human']} {transfer['display_symbol']} to {transfer['to_address']} on {transfer['display_name']}; transaction {tx_id}."
            )
            if transfer.get("explorer_url"):
                text += f" {transfer['explorer_link_text']}: {transfer['explorer_url']}"
            return RuntimeExecutionResult(handled=True, ok=True, status="ok", response_text=text, details={"proposal": proposal.to_dict(), "transfer": transfer, "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status="ok", proposal_id=proposal.proposal_id, state=transfer["state"])})
        text = f"{proposal.proposal_id}: state={proposal.state}, tx_signature={redaction.publish_identifier(proposal.tx_signature) or '-'}, network={proposal.network}, amount={proposal.amount_minor} {proposal.asset} to {proposal.destination}."
        if proposal.state == proposals.STATE_PENDING_APPROVAL:
            text += " Awaiting the owner's approval; nothing has been signed."
        elif proposal.state == proposals.STATE_CONFIRMED:
            text += " Confirmed on the network."
        return RuntimeExecutionResult(handled=True, ok=True, status="ok", response_text=text, details={"proposal": proposal.to_dict(), "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status="ok", proposal_id=proposal.proposal_id, state=proposal.state)})
    except WalletFault as exc:
        return refusal(exc)


def _agent_fetch_result(intent: str, ridden: dict[str, Any]) -> RuntimeExecutionResult:
    """What the model is told after a paid fetch went through the assistant's own wallet: what was paid or why not,
    in the owner's words, and the delivered content when there is some. Amounts come from the wallet's records."""
    from core.wallet import agent_pay, proposals
    from core.wallet import allowances as agent_allowances

    payment = ridden.get("payment")
    proposal_id = str(ridden.get("proposal_id") or "")
    body = bytes(ridden.get("body") or b"").decode("utf-8", "replace")[: agent_pay.MAX_BODY_CHARS]
    if payment is None:
        status = str(ridden.get("status") or "")
        text = f"The resource answered {ridden.get('http_status')} and asked for no payment." + (f" It returned:\n{body}" if body else "")
        return RuntimeExecutionResult(handled=True, ok=True, status=status, response_text=text, details={"resource_body": body, "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status=status)})
    proposal = proposals.get_proposal(proposal_id)
    amount = "the amount"
    if proposal is not None:
        try:
            from core.wallet import amounts, chains

            amount = f"{amounts.format_minor(int(proposal.amount_minor), int(chains.asset_for(proposal.network, proposal.asset).decimals))} {proposal.asset}"
        except Exception:
            amount = "the amount"
    reason = agent_pay.explain(str(payment.get("reason") or ""))
    decision = str(payment.get("decision") or "")
    if decision == agent_allowances.DECISION_PAY and payment.get("paid"):
        status = "paid"
        text = f"Paid {amount} from the assistant's own wallet for this request. {reason}"
        text += f" It returned:\n{body}" if body else " The payment went through, but the service returned nothing; it will not be paid again for this without your approval."
    elif decision == agent_allowances.DECISION_PAY:
        status = "payment_outcome_unknown"
        text = f"A payment of {amount} was sent from the assistant's own wallet, but it is not confirmed yet. Nothing more will be paid for this request until it is known."
    elif decision == agent_allowances.DECISION_ASK_OWNER:
        status = "pending_approval"
        text = f"Nothing was paid. {reason} The payment of {amount} is waiting as proposal {proposal_id}; approve it in your wallet if you want it paid."
        hint = agent_pay.raise_hint(str(payment.get("reason") or ""))
        text += f" {hint}" if hint else ""
    else:
        status = "not_paid"
        text = f"Nothing was paid. {reason}"
    said = agent_pay.notice_text(payment.get("notices") or [])
    if said and status == "paid":
        # ahead of the delivered content, so the owner reads it even when the content is long
        text = text.replace(" It returned:\n", f" {said} It returned:\n", 1) if " It returned:\n" in text else f"{text} {said}"
    if payment.get("paused"):
        text += " The assistant's spending allowance has been paused after repeated problems; you can turn it back on in Settings."
    return RuntimeExecutionResult(handled=True, ok=True, status=status, response_text=text, details={
        "proposal_id": proposal_id, "agent_payment": {key: payment.get(key) for key in ("decision", "reason", "paid", "delivered", "notices", "paused")}, "resource_body": body,
        "observation": _tool_observation(intent=intent, tool_surface="wallet", ok=True, status=status, proposal_id=proposal_id)})


def _wallet_spend(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    """RETIRED `wallet.spend`: a typed, receipt-backed refusal that points at the canonical proposal door.

    The model may PROPOSE (wallet.propose); approval, signing and broadcast are operator-only and happen in
    the wallet, never in a tool argument. `allow_spend`/`approve` flags are ignored by construction.
    """
    from core.wallet.authority import refuse_legacy

    args = arguments or {}
    fault = refuse_legacy("tool.wallet.spend")
    return RuntimeExecutionResult(
        handled=True,
        ok=False,
        status=fault.code,
        response_text=f"{fault.user_message} Use wallet.propose to propose this payment; the owner approves it in the wallet.",
        details={
            "fault": fault.to_dict(),
            "observation": _tool_observation(intent="wallet.spend", tool_surface="wallet", ok=False, status=fault.code, fault_id=fault.fault_id, to=str(args.get("to") or ""), asset=str(args.get("asset") or "SOL")),
        },
    )


def _x_trending(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.x_tools import fetch_trending

    args = arguments or {}
    result = fetch_trending(
        account=str(args.get("account") or "default"),
        woeid=int(args.get("woeid") or 1),
        limit=int(args.get("limit") or 20),
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=result.ok,
        status=result.status,
        response_text=result.message,
        details={
            "trends": result.trends,
            "observation": _tool_observation(
                intent="x.trending", tool_surface="x", ok=result.ok, status=result.status,
                trend_count=len(result.trends),
            ),
        },
    )


def _demo_plan(arguments: dict[str, Any], *, source_context: dict[str, Any] | None = None) -> RuntimeExecutionResult:
    from core.demo_planner import plan_image_set, plan_video_demo
    from core.demo_source import brief_from_url

    args = arguments or {}
    url = str(args.get("url") or "").strip()
    presenter = str(args.get("presenter") or "person").strip() or "person"
    try:
        seconds = int(args.get("seconds") or 30)
    except (TypeError, ValueError):
        seconds = 30
    if not url:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="error",
            response_text="Give me a GitHub repo or docs URL to plan a demo from (e.g. github.com/owner/repo).",
            details={"observation": _tool_observation(
                intent="demo.plan", tool_surface="demo", ok=False, status="error")},
        )
    if not _remote_fetch_allowed(source_context):
        return RuntimeExecutionResult(
            handled=True, ok=False, status="disabled_by_policy",
            response_text="Remote fetch is disabled for this turn, so demo.plan cannot read the URL.",
            details={"observation": _tool_observation(
                intent="demo.plan", tool_surface="demo", ok=False, status="disabled_by_policy", url=url)},
        )
    fmt = str(args.get("format") or "slideshow").strip().lower()
    brief = brief_from_url(url, presenter=presenter, total_seconds=seconds)
    if brief is None:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="error",
            response_text=f"Couldn't read a product page from {url}. Check it is a public GitHub repo or docs URL.",
            details={"observation": _tool_observation(
                intent="demo.plan", tool_surface="demo", ok=False, status="error", url=url)},
        )
    if fmt in ("video_story", "video-story", "story", "video"):
        # Continuous VIDEO story (scene + on-camera dialogue), not a subtitled shot list + image set.
        # The tool returns the writing pack; the agent's model completes it into the finished script.
        # A saved creative set (``set``) locks the host + world across a series of product videos.
        from core.video_story import build_video_story_pack
        set_name = str(args.get("set") or "").strip()
        pack = build_video_story_pack(brief, presenter=presenter, total_seconds=seconds, set_name=set_name)
        return RuntimeExecutionResult(
            handled=True, ok=True, status="ok",
            response_text=pack.instruction,
            details={
                "video_story_pack": pack.to_dict(),
                "product": pack.product,
                "observation": _tool_observation(
                    intent="demo.plan", tool_surface="demo", ok=True, status="ok",
                    url=url, format="video_story", total_seconds=pack.total_seconds,
                    feature_count=len(pack.features)),
            },
        )
    plan = plan_video_demo(brief)
    unapplied: list[str] = []
    edits = args.get("edits")
    if isinstance(edits, list) and edits:
        from core.demo_plan_edit import apply_edits
        plan, unapplied = apply_edits(plan, edits)
    images = plan_image_set(plan.brief)
    return RuntimeExecutionResult(
        handled=True, ok=True, status="ok",
        response_text=plan.to_markdown(),
        details={
            "plan": plan.to_dict(),
            "images": [image.to_dict() for image in images],
            "product": plan.brief.product_name,
            "unapplied_edits": unapplied,
            "observation": _tool_observation(
                intent="demo.plan", tool_surface="demo", ok=True, status="ok",
                url=url, shot_count=len(plan.shots), total_seconds=plan.total_seconds),
        },
    )


def _file_deliver(arguments: dict[str, Any], *, source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    """Build, verify and store one downloadable file for this chat (core.deliverables)."""
    from core import deliverables

    args = arguments or {}
    context = source_context or {}
    session_id = str(context.get("runtime_session_id") or context.get("session_id") or "").strip()
    files = args.get("files")
    if files is not None and not isinstance(files, list):
        files = None
    try:
        # The turn's own named format(s) (`deliverables.requested_formats`, stamped on the tool
        # loop's context): a call building another format is refused BEFORE anything is stored,
        # so the correction round delivers what was asked instead of a file nobody asked for.
        deliverables.refuse_unrequested_format(
            filename=str(args.get("filename") or args.get("name") or ""),
            fmt=str(args.get("format") or ""),
            wanted=tuple(context.get(deliverables.REQUESTED_FORMATS_KEY) or ()),
        )
        record = deliverables.create_deliverable(
            session_id=session_id,
            filename=str(args.get("filename") or args.get("name") or ""),
            content=str(args.get("content") or ""),
            fmt=str(args.get("format") or ""),
            title=str(args.get("title") or ""),
            files=files,
        )
    except deliverables.DeliverableRefused as refusal:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=refusal.code,
            response_text=f"The file was not created: {refusal.message}",
            details={
                "error": refusal.code,
                "observation": _tool_observation(intent="file.deliver", tool_surface="file", ok=False, status=refusal.code),
            },
        )
    size = int(record["size_bytes"])
    shown = f"{size / 1024:.1f} KB" if size >= 1024 else f"{size} bytes"
    lines = [f"Here is **{record['filename']}** ({shown}): [Download {record['filename']}]({record['url']})"]
    lines.extend(str(note) for note in record.get("notes") or [])
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text="\n\n".join(lines),
        details={
            "deliverable": {key: record[key] for key in ("id", "filename", "format", "media_type", "size_bytes", "sha256", "url")},
            "observation": _tool_observation(
                intent="file.deliver",
                tool_surface="file",
                ok=True,
                status="executed",
                filename=record["filename"],
                format=record["format"],
                size_bytes=size,
                sha256=record["sha256"],
            ),
        },
    )


def _set_save(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.creative_set import Character, CreativeSet, save_set, set_from_description

    args = arguments or {}
    name = str(args.get("name") or "").strip()
    description = str(args.get("description") or "").strip()

    # A natural-language paragraph seeds a first draft; explicit structured args override it field-by-field.
    parsed = set_from_description(description, name=name) if description else None
    if parsed is not None and not name and parsed.name != "Untitled set":
        name = parsed.name
    if not name:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="error", response_text="A set needs a name.",
            details={"observation": _tool_observation(
                intent="set.save", tool_surface="set", ok=False, status="error")},
        )

    def field(key: str) -> str:
        explicit = str(args.get(key) or "").strip()
        if explicit:
            return explicit
        return getattr(parsed, key) if parsed is not None else ""

    characters: list = []
    raw = args.get("characters")
    if isinstance(raw, list) and raw:
        characters = [Character.from_dict(c) for c in raw if isinstance(c, dict)]
    else:
        base = parsed.characters[0] if (parsed is not None and parsed.characters) else None
        # Explicit character-level args override the parsed character field-by-field.
        if base is not None or any(
            args.get(k) for k in ("character", "appearance", "wardrobe", "voice", "personality")
        ):
            characters = [Character(
                name=str(args.get("character") or "").strip() or (base.name if base else "") or "Character",
                appearance=str(args.get("appearance") or "").strip() or (base.appearance if base else ""),
                wardrobe=str(args.get("wardrobe") or "").strip() or (base.wardrobe if base else ""),
                voice=str(args.get("voice") or "").strip() or (base.voice if base else ""),
                personality=str(args.get("personality") or "").strip() or (base.personality if base else ""),
            )]
    cset = CreativeSet(
        name=name, characters=tuple(characters),
        setting=field("setting"), background=field("background"),
        style=field("style"), palette=field("palette"),
        aspect=(str(args.get("aspect") or "").strip() or (parsed.aspect if parsed else "") or "16:9"),
        mood=field("mood"), story=field("story"), negative=field("negative"),
    )
    save_set(cset)
    return RuntimeExecutionResult(
        handled=True, ok=True, status="ok",
        response_text=f"Saved set '{name}' with {len(characters)} character(s). Use it with set.use.",
        details={"set": cset.to_dict(), "observation": _tool_observation(
            intent="set.save", tool_surface="set", ok=True, status="ok",
            set_name=name, characters=len(characters))},
    )


def _set_use(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.creative_set import compose_scene_prompt, get_set, list_set_names

    args = arguments or {}
    name = str(args.get("name") or args.get("set") or "").strip()
    script = str(args.get("script") or "").strip()
    medium = str(args.get("medium") or "video").strip() or "video"
    camera = str(args.get("camera") or "").strip()
    if not name:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="error",
            response_text=f"Which set? Saved sets: {', '.join(list_set_names()) or '(none yet)'}.",
            details={"observation": _tool_observation(
                intent="set.use", tool_surface="set", ok=False, status="error")},
        )
    cset = get_set(name)
    if cset is None:
        return RuntimeExecutionResult(
            handled=True, ok=False, status="error",
            response_text=f"No set named '{name}'. Saved sets: {', '.join(list_set_names()) or '(none yet)'}.",
            details={"observation": _tool_observation(
                intent="set.use", tool_surface="set", ok=False, status="error", set_name=name)},
        )
    prompt = compose_scene_prompt(cset, script, medium=medium, camera=camera)
    return RuntimeExecutionResult(
        handled=True, ok=True, status="ok", response_text=prompt,
        details={"prompt": prompt, "set": cset.name, "medium": medium,
                 "observation": _tool_observation(
                     intent="set.use", tool_surface="set", ok=True, status="ok",
                     set_name=cset.name, medium=medium)},
    )


# The alias table and binder used to be defined here a SECOND time, byte-for-byte identical to
# `core.tool_argument_aliases`. That module's docstring documents why the two must never drift:
# `core/mode_permission_policy.py`'s `decide_tool_call()` binds aliases with its own copy BEFORE
# deciding read/write/approval, and this dispatcher binds them AGAIN before executing — if the two
# tables disagree, the gate classifies a different call than the one that runs (confirmed live: a
# model calling `file_path=secrets.txt` was gated as `create_files` but executed as an overwrite).
# Importing the one table both call sites read closes that drift permanently instead of just
# re-syncing it once more.
def _memoized_runtime_result(
    intent: str,
    arguments: dict[str, Any],
    produce: Any,
    *,
    scope: tuple[str, ...] = (),
) -> RuntimeExecutionResult:
    """Run a read-only runtime tool through the purity-gated memo (NIA-014).

    The memo is JSON-strict by law; RuntimeExecutionResult is a flat dataclass, so
    it is stored as its true dict shape and reconstructed typed on hit — a hit is
    the same type as a miss, never a lying dict. Unregistered tools always run
    fresh (fail-closed gate); the registrations above are the whole opt-in surface.

    C10: the hit/miss verdict the memo returns is MEASURED here — the only
    component that mechanically knows it — and stamped into the result's
    details and observation before it reaches any caller or receipt. A hit
    without provenance is not a hit. The stamp is attached AFTER the memo
    answers (on a hit the stored observation is served back verbatim, so the
    truth can only be attached truthfully out here); it never claims anything
    about provider prompt caches, which nothing in this runtime measures.
    """
    from dataclasses import asdict

    def _produce_json() -> Any:
        result = produce()
        return asdict(result) if isinstance(result, RuntimeExecutionResult) else result

    payload, cache_hit = memoize(intent, arguments, _produce_json, scope=scope)
    if isinstance(payload, dict) and "handled" in payload and "status" in payload:
        result = RuntimeExecutionResult(**payload)
    else:
        return payload
    cache_truth = {
        "cache_hit": bool(cache_hit),
        "measured": True,
        "memo_tool": intent,
        "policy_epoch": memo_policy_epoch(),
    }
    details = dict(result.details or {})
    details["cache"] = cache_truth
    observation = details.get("observation")
    if isinstance(observation, dict):
        merged_observation = dict(observation)
        merged_observation["cache"] = dict(cache_truth)
        details["observation"] = merged_observation
    result.details = details
    return result


def _bind_known_argument_aliases(
    arguments: dict[str, Any],
    *,
    contract: Any,
) -> dict[str, Any]:
    """Rename a model's near-miss argument names onto the fields this contract actually declares."""
    return bind_known_argument_aliases(arguments, input_schema=getattr(contract, "input_schema", None))


def _file_boundary_fault(
    code: str,
    intent: str,
    source_context: dict[str, Any] | None,
    *,
    status: str,
    reason: str,
) -> None:
    """File the typed fault this tool boundary just decided. Best-effort, never raises.

    The boundary owns the mapping: a denial decided here becomes its catalog record here,
    so no wrapper downstream can re-classify it. A security-relevant code (permission
    denied) also opens its observation on the security-event plane, at the same instant.
    """
    try:
        from core.faults.recorder import identity_from_context, record_fault
        from core.faults.records import FaultRecord

        turn_key, session_id = identity_from_context(source_context)
        record_fault(
            FaultRecord.for_code(
                code,
                authority="core.runtime_execution_tools",
                turn_key=turn_key,
                session_id=session_id,
                dedupe=intent,
                context={
                    "tool_name": intent,
                    "status": status,
                    "reason": reason,
                    "decision": "boundary_refusal",
                },
            )
        )
    except Exception:
        # A fault-plane outage must never turn a handled refusal into an unhandled one.
        pass


#: The read-only readers that look a missing file up by name before saying it is not there.
_GUESSED_PATH_READERS = frozenset({"pdf.extract_text", "pdf.ocr", "machine.read_file", "workspace.read_file"})
_GUESSED_PATH_CHOICES = 5


def _reader_target_exists(intent: str, raw: str, *, workspace_root: Path) -> bool:
    """Whether the path names something on disk the way this reader resolves it (exists = read as before)."""

    try:
        if intent == "workspace.read_file":
            return _resolve_workspace_path(raw, workspace_root=workspace_root).exists()
        if intent == "machine.read_file":
            candidate = _expand_machine_user(raw)
            return (candidate if candidate.is_absolute() else _machine_home() / candidate).exists()
        return Path(raw).expanduser().exists()
    except Exception:
        return True  # a path the reader itself refuses (an escape, a protected place): its refusal stands


def _run_guessed_path_reader(intent: str, arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    if intent == "pdf.extract_text":
        return _pdf_extract_text(arguments)
    if intent == "pdf.ocr":
        return _pdf_ocr(arguments)
    if intent == "workspace.read_file":
        return _read_file(arguments, workspace_root=workspace_root)
    return _read_machine_file(arguments)


def _guessed_path_lookup(
    intent: str,
    arguments: dict[str, Any],
    *,
    workspace_root: Path,
    source_context: dict[str, Any] | None,
) -> RuntimeExecutionResult | None:
    """A read-only reader handed a path that is not there looks the file up first, by name.

    The model guesses paths: `pdf.extract_text` was called on `workspace/<name>.pdf` for a file that
    sat in ~/Downloads under a longer name, and the reply was "no file at ...". Now the guessed
    name's words go through the `machine.find_file` walk (the same safe roots, skip list, ceilings
    and other-project rule), under the same remote-turn fence. One match is read and named; several
    are listed (up to five) and the person is asked which; none says where it looked. A match whose
    real location is outside the roots (a symlink out) is never read. Returns None when the path
    exists or names no file, so the reader runs exactly as before.
    """

    raw = str(arguments.get("path") or "").strip()
    if not raw or _reader_target_exists(intent, raw, workspace_root=workspace_root):
        return None
    # Never substitute a similarly named file from another folder when the user themselves
    # supplied an explicit filesystem path in their request (language-agnostic shape check).
    if isinstance(source_context, dict):
        ask_text = str(
            source_context.get("user_text")
            or source_context.get("original_request")
            or source_context.get("user_input")
            or ""
        ).strip()
        if not ask_text:
            from core.turn_contract import TURN_REQUEST_KEY

            turn_req = source_context.get(TURN_REQUEST_KEY)
            ask_text = str(getattr(turn_req, "user_text", "") or "").strip()
        if ask_text:
            from core.clean_loop.tools import explicit_paths_in_ask

            if explicit_paths_in_ask(ask_text, _machine_home()):
                return None
    project_root = _bound_project_root(source_context)
    if intent == "machine.read_file":
        try:
            if _in_bound_folder(raw, project_root) is not None:
                return None  # the folder this chat is bound to holds it: the reader reads it there
        except ValueError:
            return None  # a protected place: the reader's own refusal stands
    from core.request_trust import REMOTE_TURN_REFUSAL_TEXT, remote_turn_tool_refusal

    refusal = remote_turn_tool_refusal("machine.find_file", source_context)
    if refusal:
        return RuntimeExecutionResult(
            handled=True, ok=False, status=refusal, response_text=REMOTE_TURN_REFUSAL_TEXT,
            details={"reason": refusal, "executed": False, "observation": _tool_observation(
                intent=intent, tool_surface="owner_local_gate", ok=False, status=refusal, reason=refusal)},
        )
    guessed = Path(raw.replace("\\", "/")).name
    stem, suffix = Path(guessed).stem, Path(guessed).suffix.lower()
    if intent.startswith("pdf.") and not suffix:
        suffix = ".pdf"
    words = " ".join(w for w in re.split(r"[^0-9A-Za-z]+", stem) if w)
    if not words:
        return None
    walked = _walk_safe_roots_for_files(words, workspace_root=workspace_root, any_word_order=True)
    roots = list(walked[1]) if walked else [root for root in _safe_machine_roots()]
    found: list[Path] = []
    for match in (walked[0] if walked else []):
        path = Path(match)
        if suffix and path.suffix.lower() != suffix:
            continue
        try:
            real = path.resolve(strict=True)
        except OSError:
            continue
        if not real.is_file() or not any(real == r or Path(r) in real.parents for r in _safe_machine_roots()):
            continue  # a link out of the roots is not a file in them
        if real not in found:
            found.append(real)
    where = ", ".join(_home_relative_label(Path(root)) for root in roots)
    observation = dict(intent=intent, tool_surface="machine", guessed_path=guessed, looked_in=where,
                       match_count=len(found))
    if not found:
        # The reader answers as it always did, and the reply adds where else it looked.
        result = _run_guessed_path_reader(intent, arguments, workspace_root=workspace_root)
        if result.ok:
            return result
        expanded = str(Path(raw).expanduser())
        result.response_text = (
            str(result.response_text or "").replace(expanded, raw)
            + f"\nI also looked for a file like `{guessed}` in {where} and found none."
        )
        result.details = {**dict(result.details or {}), "guessed_path": guessed, "looked_in": where}
        return result
    if len(found) > 1:
        shown = [_home_relative_label(path) for path in found[:_GUESSED_PATH_CHOICES]]
        lines = [f"There is no `{guessed}`, but I found {len(found)} files like it. Which one should I read?"]
        lines.extend(f"- {label}" for label in shown)
        if len(found) > len(shown):
            lines.append(f"…and {len(found) - len(shown)} more; tell me more of the name to narrow it.")
        return RuntimeExecutionResult(
            handled=True, ok=False, status="ambiguous_path", response_text="\n".join(lines),
            details={"guessed_path": guessed, "candidates": shown, "observation": _tool_observation(
                ok=False, status="ambiguous_path", candidates=shown, **observation)},
        )
    target = found[0]
    label = _home_relative_label(target)
    # The file was found in a safe root, so a text read goes to the safe-root reader (the workspace
    # reader is confined to the project and would refuse a file in ~/Downloads).
    reader = "machine.read_file" if intent == "workspace.read_file" else intent
    result = _run_guessed_path_reader(reader, {**arguments, "path": str(target)}, workspace_root=workspace_root)
    # Only a read that happened is called one: a found PDF the backend cannot open says so.
    found_line = f"I found `{label}` and read that." if result.ok else f"I found `{label}`, but could not read it."
    result.response_text = (
        f"There is no `{guessed}`; {found_line}\n\n" + str(result.response_text or "").replace(str(target), label)
    )
    details = dict(result.details or {})
    details.update(guessed_path=guessed, found_path=label)
    result.details = details
    return result


def _dispatch_runtime_tool(
    intent: str,
    arguments: dict[str, Any],
    *,
    source_context: dict[str, Any] | None = None,
    trusted_local_only: bool = False,
) -> RuntimeExecutionResult | None:
    contract = runtime_tool_contract_map().get(intent)
    if contract is None:
        return None
    if intent == "browser.render":
        # Typed unavailable — the contract is an external-lane stub (no browser automation
        # backend is wired on this runtime), and the door must SAY so instead of declining
        # with None, which a skill-guided turn would read as success.
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="browser_backend_unavailable",
            response_text=(
                "browser.render has no automation backend wired on this runtime — the "
                "result is typed unavailable, not a silent pass. Use web.fetch for "
                "content checks."
            ),
            details={"intent": intent, "unavailable_reason": "no_browser_backend"},
        )
    # A DIRECT runtime-tool call — no turn ledger active — is legitimate library use,
    # and this function is its owning entry point: it opens the R2b1 sanctioned named
    # scope itself so the effect doors below have a ledger to attribute to. A call
    # already inside a turn (or another scope) defers to it; one recursion deep.
    from core.effect_gateway import current_effect_ledger, named_background_effect_scope

    if current_effect_ledger() is None:
        with named_background_effect_scope(
            "runtime_tool.direct_call", source_context=dict(source_context or {})
        ):
            return _dispatch_runtime_tool(
                intent, arguments, source_context=source_context, trusted_local_only=trusted_local_only
            )
    # A contract DESCRIBES a tool; it does not claim the right to execute it. `operator.*`,
    # `hive.*`, `web.search/research`, `pay.x402`, `sell.quote` and `respond.direct` are dispatched
    # by their own lanes further down `tool_intent_executor.execute_tool_intent`, and returning a
    # result here would short-circuit that dispatch — which is exactly what broke the operator gate
    # the last time these intents were contracted. Declining lets the caller fall through to the
    # lane that owns the work, while the contract still supplies the side-effect class and approval
    # requirement the permission layer reads BEFORE any of this runs.
    if str(getattr(contract, "handler", "runtime")) != "runtime":
        return None
    # Strip any underscore-prefixed keys from the model/caller-supplied arguments before dispatch:
    # these are INTERNAL trust flags (e.g. _trusted_local_only, which self-selects the weaker
    # sandbox isolation for the test runner) that only trusted server code may set. Without this a
    # prompt-injected tool call could forge _trusted_local_only:true and disable network isolation.
    # `arguments` is a data channel the model can populate, so the flag may only arrive through the
    # `trusted_local_only` keyword, which is reachable from Python call sites in server code alone.
    if any(str(k).startswith("_") for k in arguments):
        arguments = {k: v for k, v in arguments.items() if not str(k).startswith("_")}
    arguments = _bind_known_argument_aliases(arguments, contract=contract)
    # The vool-browser lane (C06): one authority for isolated disposable-browser
    # journeys. Dispatched through its own api so receipts, budgets and the
    # per-origin permission store stay in ONE module.
    if intent.startswith("vool-browser."):
        from core.vool_browser import live as live_browser
        from core.vool_browser.api import handle_intent as _browser_handle
        from core.vool_browser.live_requests import confined as browser_confined

        if live_browser.configured() or browser_confined():
            try:
                result = live_browser.tool_intent(intent, arguments, dict(source_context or {}))
            except live_browser.BrowserFault as exc:
                result = {"ok": False, "status": str(exc)}
            _account_browser_opening(source_context, intent, arguments, result)
            from core.i18n import catalog_for

            label = catalog_for(str((source_context or {}).get("ui_locale") or "en")).text("live.browser")
            view_url = "/browser?chat=" + quote(str((source_context or {}).get("session_id") or (source_context or {}).get("runtime_session_id") or ""))
            return RuntimeExecutionResult(
                handled=True, ok=bool(result.get("ok")), status=str(result.get("status") or result.get("state") or "ready"),
                response_text=str(result.get("error") or "") if result.get("status") == "invalid_arguments" else f"[{label}]({view_url})",
                details={"intent": intent, "observation": {"intent_observation": True, **result}},
            )
        lane = _browser_handle(intent, arguments)
        return RuntimeExecutionResult(
            handled=True,
            ok=lane.ok,
            status=lane.status,
            response_text=lane.response_text,
            details={"intent": intent, "observation": lane.observation},
        )
    unknown_arguments = sorted(str(key) for key in arguments if str(key) not in contract.input_schema)
    if unknown_arguments:
        allowed_arguments = sorted(str(key) for key in contract.input_schema)
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_arguments",
            response_text=(
                f"`{intent}` received unsupported argument(s): {', '.join(unknown_arguments)}. "
                f"Allowed arguments: {', '.join(allowed_arguments) or 'none'}."
            ),
            details={
                "unknown_arguments": unknown_arguments,
                "allowed_arguments": allowed_arguments,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface=contract.tool_surface,
                    ok=False,
                    status="invalid_arguments",
                    unknown_arguments=unknown_arguments,
                    allowed_arguments=allowed_arguments,
                ),
            },
        )
    # Audit permissions are enforced at the tool boundary, not only by the stepped driver's happy
    # path. This makes an explicitly read-only audit unable to mutate state even if a future caller
    # forgets the orchestration-level check or a model emits a tool call directly.
    from core.agent_runtime.audit_policy import audit_tool_permission_denial

    audit_denial = audit_tool_permission_denial(
        intent,
        str(getattr(contract, "side_effect_class", "") or ""),
        source_context,
        arguments,
    )
    if audit_denial:
        _file_boundary_fault(
            "permission_denied",
            intent,
            source_context,
            status="permission_denied",
            reason=audit_denial,
        )
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="permission_denied",
            response_text=f"`{intent}` was not executed: {audit_denial}.",
            details={
                "reason": audit_denial,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface=contract.tool_surface,
                    ok=False,
                    status="permission_denied",
                    reason=audit_denial,
                ),
            },
        )
    if trusted_local_only:
        arguments = {**arguments, "_trusted_local_only": True}
    if not contract.supported:
        _file_boundary_fault(
            "tool_unavailable",
            intent,
            source_context,
            status="disabled",
            reason=contract.unsupported_reason,
        )
        unavailable_text = _unsupported_response_text(intent, contract, source_context)
        if intent.startswith("x."):
            from core.x_connect_hint import not_connected_text, x_connected

            if not x_connected():
                # Plain words and the real Settings place, not the contract's engineering reason.
                unavailable_text = not_connected_text()
        details: dict[str, Any] = {
            "observation": _tool_observation(
                intent=intent,
                tool_surface=contract.tool_surface,
                ok=False,
                status="disabled",
                reason=contract.unsupported_reason,
            ),
        }
        if getattr(contract, "read_only", False):
            # A read whose feature is switched off here (the wallet with Crypto off, ...) cannot run this turn
            # (core.clean_loop.outcome): the turn's fallback seam may read the owner's files before this goes out.
            # Read from the contract, never the words. An action that cannot run keeps its refusal as it is.
            from core.clean_loop.outcome import CANNOT_RUN, KEY

            details[KEY] = CANNOT_RUN
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text=unavailable_text,
            details=details,
        )
    workspace_root = _workspace_root(source_context)
    # Past every guard above, this IS the dispatch, so the turn can now say which tool it ran rather
    # than which lane claimed the message. A workspace read reports `workspace_runtime_fast_path` as
    # its route reason -- the name of the front-door family -- while the operation the user asked
    # for, and the one Activity already names, is `workspace.read_file`. Recorded before the call so
    # a tool that raises is still attributed; the outcome is carried by the result, not by presence.
    from core.turn_model_call_ledger import record_tool_execution

    record_tool_execution(source_context, intent)
    if intent in _GUESSED_PATH_READERS:
        looked_up = _guessed_path_lookup(
            intent, arguments, workspace_root=workspace_root, source_context=source_context
        )
        if looked_up is not None:
            return looked_up

    def _covered(fn):
        # Blackbox coverage for every LOCAL-mutating dispatch below that is not already wrapped
        # by the v1 flight recorder (workspace.* file intents). No-ops for read-only intents.
        return with_mutation_coverage(
            intent, arguments, source_context=source_context, workspace_root=workspace_root, handler=fn
        )

    if intent.startswith("code.task."):
        # The coding assistant's control plane: one runtime, composed from the authorities above
        # this line, that executes every proposed step back through THIS door.
        from core.code_assistant.task_runtime import dispatch_code_task_intent

        return dispatch_code_task_intent(intent, arguments, source_context=source_context, workspace_root=workspace_root)
    if intent.startswith("repo."):
        # RepoOps' control plane: one runtime, composed from the authorities above this line,
        # that executes every local step back through THIS door and every remote observation
        # through the KAS forge boundary.
        from core.repoops.plane import dispatch_repo_intent

        return dispatch_repo_intent(intent, arguments, source_context=source_context, workspace_root=workspace_root)
    try:
        if intent == "capability.expand_family":
            return _capability_expand_family(arguments, source_context=source_context)
        if intent == "workspace.identity":
            return _memoized_runtime_result(
                "workspace.identity",
                arguments,
                lambda: _workspace_identity(workspace_root),
                scope=(str(workspace_root),),
            )
        if intent == "workspace.list_files":
            return _list_files(arguments, workspace_root=workspace_root)
        if intent == "machine.list_directory":
            return _list_machine_directory(arguments, workspace_root=workspace_root,
                                           project_root=_bound_project_root(source_context))
        if intent == "machine.inspect_specs":
            return _memoized_runtime_result(
                "machine.inspect_specs",
                arguments,
                lambda: _inspect_machine_specs(),
            )
        if intent == "machine.disk_usage":
            return _machine_disk_usage(arguments)
        if intent == "machine.find_folder":
            return _machine_find_folder(arguments, workspace_root=workspace_root)
        if intent == "machine.find_file":
            return _with_the_one_text_file_found_read(
                _machine_find_file(arguments, workspace_root=workspace_root,
                                   project_root=_bound_project_root(source_context)),
                project_root=_bound_project_root(source_context),
            )
        if intent == "machine.display_inspect":
            return _machine_display_inspect(arguments)
        if intent == "machine.find_largest":
            return _machine_find_largest(arguments, workspace_root=workspace_root)
        if intent == "machine.event_log_errors":
            return _machine_event_log_errors(arguments)
        if intent == "machine.list_processes":
            return _machine_list_processes(arguments)
        if intent == "machine.host_state":
            return _machine_host_state(arguments)
        if intent == "machine.move_path":
            return _covered(lambda: _machine_move_path(arguments, workspace_root=workspace_root))
        if intent == "machine.read_file":
            return _read_machine_file(arguments, project_root=_bound_project_root(source_context))
        if intent == "machine.send_to_phone":
            return _machine_send_to_phone(arguments, source_context=source_context)
        if intent == "machine.send_with_drop":
            return _machine_send_with_drop(arguments, source_context=source_context)
        if intent == "machine.ensure_directory":
            return _covered(lambda: _ensure_machine_directory(arguments))
        if intent == "machine.write_file":
            return _covered(
                lambda: _write_machine_file(
                    arguments,
                    reviewed_destination=_approved_destination_for(source_context, intent, arguments.get("path")),
                )
            )
        if intent == "machine.copy_file":
            return _covered(lambda: _copy_machine_file(arguments))
        if intent == "pdf.extract_text":
            return _pdf_extract_text(arguments)
        if intent == "pdf.ocr":
            return _pdf_ocr(arguments)
        if intent == "skill.list":
            return _skill_list(arguments, source_context)
        if intent == "skill.create":
            return _covered(lambda: _skill_create(arguments, source_context))
        if intent == "skill.validate":
            return _skill_validate(arguments, source_context)
        if intent == "skill.install":
            return _skill_install(arguments, source_context)
        if intent == "skill.rollback":
            return _skill_rollback(arguments, source_context)
        if intent == "skill.inspect":
            return _skill_inspect(arguments)
        if intent in {"skill.export", "skill.import", "skill.remove", "skill.pack"}:
            return _covered(lambda: _skill_share_tool(intent, arguments, source_context))
        if intent in {"things.search", "things.match", "things.prepare"}:
            from core.my_things.tools import run as things_tool

            return things_tool(intent, arguments, source_context)
        if intent in {"contacts.search", "contacts.resolve", "contacts.save", "contacts.update", "contacts.delete"}:
            return _contacts_tool(intent, arguments, source_context)
        if intent in {"profile.remember", "profile.forget", "profile.list"}:
            return _operator_profile_tool(intent, arguments, source_context)
        if intent in {"wallet.status", "wallet.propose", "wallet.simulate", "wallet.payment_status", "x402.propose"}:
            return _wallet_model_tool(intent, arguments, source_context)
        if intent in {"zcash.invoice.create", "zcash.invoice.unpaid", "zcash.payment.history"}:
            from core.zcash.tools import run_tool as _zcash_tool

            return _zcash_tool(intent, arguments, source_context)
        if intent == "web.chain_lookup":
            from core.chain_data import run_tool as _chain_tool

            return _chain_tool(intent, arguments, source_context)
        if intent == "ai.paid_ask":
            from core.x402_ai import run_tool as _paid_ai_tool

            return _paid_ai_tool(intent, arguments, source_context)
        if intent == "token.performance":
            from core.token_performance import run_tool as _performance_tool

            return _performance_tool(intent, arguments, source_context)
        if intent in {"watch.add", "watch.list", "watch.remove", "watch.pause", "watch.resume"}:
            from core.market_watch import run_tool as _watch_tool

            return _watch_tool(intent, arguments, source_context)
        if intent in {"market.collect", "market.datasets", "market.dataset_delete", "market.analyze",
                      "market.thesis_check"}:
            from core.market_data import run_tool as _market_tool

            return _market_tool(intent, arguments, source_context)
        if intent == "token.flow":
            from core.token_flow import run_tool as _flow_tool

            return _flow_tool(intent, arguments, source_context)
        if intent in {"token.research", "token.launches"}:
            from core.token_research import run_tool as _research_tool

            return _research_tool(intent, arguments, source_context)
        if intent == "email.send":
            return _email_send(arguments)
        if intent in {"email.read", "email.open"}:
            _mail_result = _email_read(arguments) if intent == "email.read" else _email_open(arguments)
            if _mail_result.ok:
                # The operator's own mailbox shows the name people use for them.
                from core.operator_profile_turn import learn_name_from_mail

                learn_name_from_mail((_mail_result.details or {}).get("messages"), source_context=source_context)
            return _mail_result
        if intent == "email.reply":
            return _email_reply(arguments)
        if intent in {"email.draft.save", "email.draft.get", "email.draft.approve",
                      "email.draft.send", "email.draft.reconcile"}:
            return _email_draft_tool(intent, arguments, source_context)
        if intent == "image.generate":
            return _image_generate(arguments)
        if intent == "video.generate":
            return _video_generate(arguments)
        if intent == "media.open":
            from core.media_studio_chat_tools import media_open

            return _covered(lambda: media_open(arguments))
        if intent == "media.inspect":
            from core.media_studio_chat_tools import media_inspect

            return media_inspect(arguments)
        if intent == "media.edit":
            from core.media_studio_chat_tools import media_edit

            return _covered(lambda: media_edit(arguments))
        if intent == "media.undo":
            from core.media_studio_chat_tools import media_undo_redo

            return _covered(lambda: media_undo_redo(arguments, direction="undo"))
        if intent == "media.redo":
            from core.media_studio_chat_tools import media_undo_redo

            return _covered(lambda: media_undo_redo(arguments, direction="redo"))
        if intent == "media.export":
            from core.media_studio_chat_tools import media_export

            return _covered(lambda: media_export(arguments))
        if intent == "file.deliver":
            return _file_deliver(arguments, source_context=source_context)
        if intent == "x.trending":
            from core.x_chat_tools import run_x_tool

            return run_x_tool('x.api.request', {'operation_id': 'getTrendsByWoeid',
                              'path': {'woeid': int(arguments.get('woeid') or 1)},
                              'query': {'max_trends': max(1, min(50, int(arguments.get('limit') or 20)))}}, source_context)
        if intent.startswith("kalshi."):
            from core.prediction_chat_tools import KALSHI_INTENTS, run_kalshi_tool

            if intent in KALSHI_INTENTS:
                return run_kalshi_tool(intent, arguments, source_context)
        if intent.startswith("x."):
            from core.x_chat_tools import X_INTENTS, run_x_tool

            if intent in X_INTENTS:
                return run_x_tool(intent, arguments, source_context)
        if intent == "demo.plan":
            return _demo_plan(arguments, source_context=source_context)
        if intent == "set.save":
            return _set_save(arguments)
        if intent == "set.use":
            return _set_use(arguments)
        if intent == "wallet.spend":
            return _wallet_spend(arguments)
        if intent == "web0.open_builder_draft":
            return _web0_open_builder_draft(arguments)
        if intent == "web0.create_project":
            return _web0_create_project(arguments)
        if intent == "web0.fill_slots":
            return _web0_fill_slots(arguments)
        if intent == "web0.add_block":
            return _web0_add_block(arguments)
        if intent == "web0.add_gated_section":
            return _web0_add_gated_section(arguments)
        if intent == "web0.encrypt_whole_site":
            return _web0_encrypt_whole_site(arguments)
        if intent == "web0.compile_preview":
            return _web0_compile_preview(arguments)
        if intent == "web0.publish":
            return _web0_publish(arguments, source_context=source_context)
        if intent == "marketplace.search_listings":
            return _marketplace_search_listings(arguments)
        if intent == "marketplace.purchase_knowledge":
            return _marketplace_purchase_knowledge(arguments)
        if intent == "web.fetch":
            return _web_fetch(arguments, source_context=source_context)
        if intent == "workspace.list_tree":
            return _list_tree(arguments, workspace_root=workspace_root)
        if intent == "workspace.search_text":
            return _search_text(arguments, workspace_root=workspace_root)
        if intent == "workspace.symbol_search":
            return _symbol_search(arguments, workspace_root=workspace_root)
        if intent == "workspace.read_file":
            outside = _safe_root_read_outside_workspace(arguments, workspace_root=workspace_root, source_context=source_context)
            if outside is not None:
                return outside
            return _read_file(
                arguments, workspace_root=workspace_root,
                byte_budget=(source_context or {}).get("_workspace_context_read_byte_budget"),
            )
        if intent == "workspace.ensure_directory":
            return _dispatch_with_mutation_activity(
                intent, workspace_root=workspace_root, source_context=source_context, arguments=arguments,
                handler=lambda: _ensure_directory(
                    arguments,
                    workspace_root=workspace_root,
                    reviewed_destination=_approved_destination_for(source_context, intent, arguments.get("path")),
                ),
            )
        if intent == "workspace.write_file":
            return _dispatch_with_mutation_activity(
                intent, workspace_root=workspace_root, source_context=source_context, arguments=arguments,
                handler=lambda: _write_file(
                    arguments,
                    workspace_root=workspace_root,
                    session_id=_runtime_session_id(source_context),
                    reviewed_destination=_approved_destination_for(source_context, intent, arguments.get("path")),
                ),
            )
        if intent == "workspace.replace_in_file":
            return _dispatch_with_mutation_activity(
                intent, workspace_root=workspace_root, source_context=source_context, arguments=arguments,
                handler=lambda: _replace_in_file(
                    arguments,
                    workspace_root=workspace_root,
                    session_id=_runtime_session_id(source_context),
                    reviewed_destination=_approved_destination_for(source_context, intent, arguments.get("path")),
                ),
            )
        if intent == "workspace.apply_unified_diff":
            return _dispatch_with_mutation_activity(
                intent, workspace_root=workspace_root, source_context=source_context, arguments=arguments,
                handler=lambda: _apply_unified_diff(
                    arguments,
                    workspace_root=workspace_root,
                    session_id=_runtime_session_id(source_context),
                    reviewed_destinations=_approved_destinations_for(source_context, intent),
                ),
            )
        if intent == "workspace.git_status":
            return _git_status(arguments, workspace_root=workspace_root)
        if intent == "workspace.git_diff":
            return _git_diff(arguments, workspace_root=workspace_root)
        if intent == "workspace.git_summary":
            return _git_summary(arguments, workspace_root=workspace_root)
        if intent == "workspace.rollback_last_change":
            return _dispatch_with_mutation_activity(
                intent, workspace_root=workspace_root, source_context=source_context, arguments=arguments,
                handler=lambda: _rollback_last_change(
                    arguments, workspace_root=workspace_root, session_id=_runtime_session_id(source_context),
                    source_context=source_context,
                ),
            )
        if intent == "workspace.run_tests":
            result = _covered(lambda: _run_validation("workspace.run_tests", arguments, workspace_root=workspace_root, source_context=source_context))
            return _attach_procedure_learning(
                result,
                validation_intent="workspace.run_tests",
                workspace_root=workspace_root,
                source_context=source_context,
            )
        if intent == "workspace.run_lint":
            result = _covered(lambda: _run_validation("workspace.run_lint", arguments, workspace_root=workspace_root, source_context=source_context))
            return _attach_procedure_learning(
                result,
                validation_intent="workspace.run_lint",
                workspace_root=workspace_root,
                source_context=source_context,
            )
        if intent == "workspace.run_formatter":
            result = _covered(lambda: _run_validation("workspace.run_formatter", arguments, workspace_root=workspace_root, source_context=source_context))
            return _attach_procedure_learning(
                result,
                validation_intent="workspace.run_formatter",
                workspace_root=workspace_root,
                source_context=source_context,
            )
        if intent == "code.review_evidence":
            # The coding-assistant lane's read-only projection; owned by core/code_assistant.
            # This branch is the whole registration: the contract lives in
            # runtime_tool_contracts.py and the handler in core.code_assistant.review.
            from core.code_assistant.review import review_evidence_tool

            return review_evidence_tool(arguments, workspace_root=workspace_root, source_context=source_context)
        if intent == "orchestration.execute_envelope":
            return _execute_task_envelope_intent(
                arguments,
                workspace_root=workspace_root,
                session_id=_runtime_session_id(source_context),
                source_context=source_context,
            )
        if intent == "sandbox.run_command":
            return _covered(lambda: _run_command(arguments, workspace_root=workspace_root, source_context=source_context))
    except EffectOutcomeUnknown:
        # Already typed as reconciliation-required by an inner layer; never
        # collapse it into a plain failure result here.
        raise
    except Exception as exc:
        # ── A6 AB-1 boundary ────────────────────────────────────────────────
        # A mutating effect claimed PREPARED->DISPATCHED before this call has
        # crossed the dispatch boundary: whether its physical mutation landed
        # is UNPROVABLE, so re-raise typed and let the executor classify
        # UNKNOWN durably. Everything else keeps today's error-result shape.
        claim = peek_in_flight_effect()
        if claim is not None and str(claim.get("tool_name") or "") == intent:
            raise EffectOutcomeUnknown(
                reason="post_dispatch_exception",
                detail=f"{type(exc).__name__}: {exc}",
            ) from exc
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="error",
            response_text=f"Execution tool `{intent}` failed: {exc}",
            details={
                "error": str(exc),
                # The type, alongside the message. `str(exc)` on its own leaves a triage unable to
                # tell a PermissionError from a TimeoutError from a local TypeError -- three
                # different investigations that read identically once the class is dropped. This is
                # the class NAME only; the traceback is deliberately not carried into a result that
                # reaches the Activity panel.
                "exception_class": type(exc).__name__,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="runtime_execution",
                    ok=False,
                    status="error",
                    error=str(exc),
                ),
            },
        )
    return RuntimeExecutionResult(
        handled=True,
        ok=False,
        status="unsupported",
        response_text=f"I won't fake it: `{intent}` is not supported by the runtime execution layer.",
        details={
            "observation": _tool_observation(
                intent=intent,
                tool_surface="runtime_execution",
                ok=False,
                status="unsupported",
            ),
        },
    )


def _phone_path_target(kind: str, raw: Any, *, source_context: dict[str, Any] | None) -> Path:
    """Where the dispatch below will resolve ``raw``, by the same resolver it uses."""

    if kind == "workspace":
        return _resolve_workspace_path(raw, workspace_root=_workspace_root(source_context)).resolve()
    if kind == "machine":
        return _resolve_safe_machine_directory(raw).resolve()
    candidate = Path(str(raw or "").strip()).expanduser()
    if not candidate.is_absolute():
        raise ValueError("relative path")
    return candidate.resolve()


def _in_workspace(target: Path, source_context: dict[str, Any] | None) -> bool:
    root = _workspace_root(source_context).resolve()
    return target == root or root in target.parents


def phone_folder_refusal(intent: str, arguments: dict[str, Any], *, source_context: dict[str, Any] | None) -> str:
    """``""`` unless this turn is a phone and the tool's path reaches past what the phone may use.

    Every path the tool names (its ``path``, or the default it falls back to) is resolved the way
    its handler resolves it, symlinks followed. It must never be the system or the home Library, and
    for a phone held to chosen folders it must sit inside one of them. A path that cannot be resolved
    the same way is refused.
    """

    from core.mobile_companion.policy import system_area
    from core.request_trust import (
        PHONE_PATH_TOOLS,
        phone_folders_text,
        remote_turn_folders,
        system_area_text,
        turn_is_remote,
    )

    if not turn_is_remote(source_context):
        return ""
    kind = PHONE_PATH_TOOLS.get(str(intent or "").strip())
    if kind is None:
        # file.deliver builds a download from text; it reads nothing on this computer. Every other
        # tool a phone runs was already admitted by the remote-turn fence for its class.
        return ""
    args = arguments if isinstance(arguments, dict) else {}
    folders = remote_turn_folders(source_context)
    refused = system_area_text(source_context) if folders is None else phone_folders_text(folders, source_context)
    pattern = str(args.get("glob") or "")
    if ".." in Path(pattern).parts or pattern.startswith(("/", "~")):
        return refused
    try:
        target = _phone_path_target(kind, args.get("path"), source_context=source_context)
    except (ValueError, OSError, RuntimeError):
        # The workspace and machine handlers use this same resolver and refuse the path in their own
        # words; a PDF path the check cannot resolve is one its handler would resolve differently.
        return "" if folders is None and kind != "absolute" else refused
    from core.runtime_state_protection import refusal as _protected_refusal

    if _protected_refusal(target, write=False):
        return refused
    if system_area(target) and not (folders is None and _in_workspace(target, source_context)):
        return system_area_text(source_context)
    if folders is None:
        return ""
    for folder in folders:
        # Stored resolved when the owner chose it; compared as stored, so a folder later swapped
        # for a symlink cannot widen what the phone reaches.
        root = Path(folder)
        if target == root or root in target.parents:
            return ""
    return refused


def execute_runtime_tool(
    intent: str,
    arguments: dict[str, Any],
    *,
    source_context: dict[str, Any] | None = None,
    trusted_local_only: bool = False,
) -> RuntimeExecutionResult | None:
    """THE runtime tool door: every effect, then its action receipt (core.action_receipts).

    The receipt is read from the result this door returns and checked against the store or disk
    the tool wrote, so what the person sees under the answer is never the model's own words.
    """
    result = _execute_runtime_tool(
        intent, arguments, source_context=source_context, trusted_local_only=trusted_local_only
    )
    if result is not None and result.handled:
        from core.action_receipts import note_action

        note_action(
            source_context, intent, ok=bool(result.ok), status=str(result.status or ""),
            response_text=str(result.response_text or ""), details=dict(result.details or {}),
        )
    return result


def _execute_runtime_tool(
    intent: str,
    arguments: dict[str, Any],
    *,
    source_context: dict[str, Any] | None = None,
    trusted_local_only: bool = False,
) -> RuntimeExecutionResult | None:
    """THE runtime tool door, with the council seat fence in front of it.

    This function is where every real runtime effect actually happens, and — unlike
    `tool_intent_executor.execute_tool_intent`, which is only ONE of its callers — it is
    reachable directly from the sub-task envelope executor (`core/orchestration/executor.py`),
    the machine fast paths, the research tool loop and the turn front door. That is why the
    council fence lives here and not next to the mode matrix: a fence on a path a caller can
    walk around is a fence with a gate in it, and the 2026-09-02 seat that rewrote
    `core/agent_runtime/turn_planner_hook.py` walked around exactly that.

    For a context that is not a registered council seat, `evaluate` returns "no opinion" and
    this is a plain pass-through: ordinary tools keep the behaviour they had, byte for byte.

    For a seat, the verdict decides three things before the dispatch below ever runs — may
    this class be exercised at all, has the operator granted it for THIS run and THIS seat,
    and does every path it names land inside the seat's own disposable workspace — and the
    workspace root the dispatch resolves against is replaced by that workspace, so even an
    approved builder seat cannot reach the operator's checkout through a relative path.
    """
    # Remote-turn fence: a turn the server stamped as NOT the owner's own session (a request from
    # another device on the network, a paired phone, a channel) can chat and read public
    # information, never reach this computer's files, notes, mail, accounts or settings.
    from core.request_trust import remote_turn_refusal_text, remote_turn_tool_refusal

    remote_refusal = remote_turn_tool_refusal(intent, source_context)
    if remote_refusal:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=remote_refusal,
            response_text=remote_turn_refusal_text(intent, source_context),
            details={
                "reason": remote_refusal,
                "executed": False,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="owner_local_gate",
                    ok=False,
                    status=remote_refusal,
                    reason=remote_refusal,
                ),
            },
        )

    # Egress-lock fence (core.tool_offer_assembly): a turn a skill's private read was seated on
    # runs no tool that can reach a network or send, whichever caller reaches this door.
    from core.tool_offer_assembly import skill_egress_lock_refusal

    egress_refusal = skill_egress_lock_refusal(intent, source_context)
    if egress_refusal:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="egress_locked",
            response_text=egress_refusal,
            details={
                "reason": "skill_private_read_egress_lock",
                "executed": False,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="egress_lock_gate",
                    ok=False,
                    status="egress_locked",
                    reason="skill_private_read_egress_lock",
                ),
            },
        )

    folder_refusal = phone_folder_refusal(intent, arguments, source_context=source_context)
    if folder_refusal:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="phone_folders_only",
            response_text=folder_refusal,
            details={
                "reason": "phone_folders_only",
                "executed": False,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="owner_local_gate",
                    ok=False,
                    status="phone_folders_only",
                    reason="phone_folders_only",
                ),
            },
        )

    from core.vool_browser.live_requests import tool_allowed as browser_tool_allowed

    if not browser_tool_allowed(intent, arguments):
        from core.i18n import catalog_for

        return RuntimeExecutionResult(handled=True, ok=False, status="browser_scope_required",
                                      response_text=catalog_for("en").text("live.refused"),
                                      details={"intent": intent, "executed": False, "allowed_toolset": "vool-browser"})
    from core.agent_team import gate as agent_team_gate

    # Agent-team write gate: a call made for an agent's chat session may only read, or write
    # inside that agent's own claimed paths. Ordinary chats get "" and pass through untouched.
    agent_refusal = agent_team_gate.check_tool(intent, arguments, source_context)
    if agent_refusal:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=agent_team_gate.GATE_STATUS,
            response_text=f"`{intent}` was not executed: {agent_refusal}.",
            details={
                "agent_team_gate": True,
                "reason": agent_refusal,
                "executed": False,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="agent_team_gate",
                    ok=False,
                    status=agent_team_gate.GATE_STATUS,
                    reason=agent_refusal,
                ),
            },
        )

    from core.council import containment as council_containment

    verdict = council_containment.evaluate(intent, arguments, source_context)
    if not verdict.contained:
        return _dispatch_runtime_tool(
            intent, arguments, source_context=source_context, trusted_local_only=trusted_local_only
        )

    binding = verdict.binding
    target = verdict.target or str((arguments or {}).get("path") or "")
    if verdict.refusal:
        council_containment.record_effect(
            binding.run_id,
            binding.seat_id,
            intent=intent,
            side_effect_class=verdict.side_effect_class,
            outcome=(
                council_containment.OUTCOME_CANCELLED
                if not binding.live
                else council_containment.OUTCOME_REFUSED
            ),
            detail=verdict.refusal,
            target=target,
        )
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=council_containment.CONTAINED_STATUS,
            response_text=f"`{intent}` was not executed: {verdict.refusal}.",
            details={
                "council_run_id": binding.run_id,
                "council_seat_id": binding.seat_id,
                "council_contained": True,
                "side_effect_class": verdict.side_effect_class,
                "reason": verdict.refusal,
                "executed": False,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="council_seat_containment",
                    ok=False,
                    status=council_containment.CONTAINED_STATUS,
                    reason=verdict.refusal,
                ),
            },
        )

    if verdict.workspace is not None:
        # A granted mutating call is re-rooted onto the seat's disposable workspace. The
        # jail check above already proved every path argument lands inside it; this is what
        # makes a RELATIVE path land there too, instead of in whatever checkout the run was
        # convened against.
        source_context = {
            **dict(source_context or {}),
            "workspace": str(verdict.workspace),
            "workspace_root": str(verdict.workspace),
        }

    result = _dispatch_runtime_tool(
        intent, arguments, source_context=source_context, trusted_local_only=trusted_local_only
    )
    if verdict.mutating:
        council_containment.record_effect(
            binding.run_id,
            binding.seat_id,
            intent=intent,
            side_effect_class=verdict.side_effect_class,
            outcome=(
                council_containment.OUTCOME_EXECUTED
                if result is not None and getattr(result, "ok", False)
                else council_containment.OUTCOME_FAILED
            ),
            detail=str(getattr(result, "status", "") or "no_handler"),
            target=target,
        )
    return result


def _web0_open_builder_draft(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    result = web0_open_builder_draft(
        str(arguments.get("title") or "VOOL-built site draft"),
        str(arguments.get("code") or ""),
        domain=str(arguments.get("domain") or ""),
    )
    builder_url = str(result.get("builder_url") or "")
    response = (
        "Local site builder draft ready:\n"
        f"{builder_url}\n\n"
        "This is local preview/edit only. Publishing to Arweave/mainnet still requires an explicit publish command and wallet confirmation."
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text=response,
        details={
            **result,
            "observation": _tool_observation(
                intent="web0.open_builder_draft",
                tool_surface="web0",
                ok=True,
                status="executed",
                builder_url=builder_url,
                template=str(result.get("template") or ""),
                domain=str(result.get("domain") or ""),
                title=str(result.get("title") or ""),
            ),
        },
    )


def _web0_result(
    intent: str,
    result: dict[str, Any],
    *,
    ok_response: str,
    **observation_fields: Any,
) -> RuntimeExecutionResult:
    error = str(result.get("error") or "").strip()
    if error:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="rejected",
            response_text=f"`{intent}` could not complete: {error}",
            details={
                **result,
                "observation": _tool_observation(
                    intent=intent, tool_surface="web0", ok=False, status="rejected", error=error
                ),
            },
        )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text=ok_response,
        details={
            **result,
            "observation": _tool_observation(
                intent=intent,
                tool_surface="web0",
                ok=True,
                status="executed",
                project_id=str(result.get("project_id") or ""),
                result_status=str(result.get("status") or ""),
                **observation_fields,
            ),
        },
    )


def _web0_create_project(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    result = web0_create_project(
        str(arguments.get("template_id") or ""),
        str(arguments.get("domain") or ""),
        str(arguments.get("project_name") or ""),
    )
    return _web0_result(
        "web0.create_project",
        result,
        ok_response=(
            f"Site builder project `{result.get('project_id', '')}` created for "
            f"{result.get('domain', '')} ({result.get('source', 'local_draft')})."
        ),
        domain=str(result.get("domain") or ""),
    )


def _web0_fill_slots(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    slots = arguments.get("slots")
    result = web0_fill_slots(
        str(arguments.get("project_id") or ""),
        slots if isinstance(slots, dict) else {},
    )
    updated = result.get("updated_slots") or []
    return _web0_result(
        "web0.fill_slots",
        result,
        ok_response=f"Filled {len(updated)} slot(s): {', '.join(str(s) for s in updated)}.",
    )


def _web0_add_block(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    block = arguments.get("block")
    result = web0_add_block(
        str(arguments.get("project_id") or ""),
        str(arguments.get("page_id") or "home"),
        block if isinstance(block, dict) else {},
        int(arguments.get("position", -1) or -1),
    )
    return _web0_result(
        "web0.add_block",
        result,
        ok_response=(
            f"Block added to page `{result.get('page_id', 'home')}` "
            f"({result.get('block_count', 0)} block(s) on the page)."
        ),
    )


def _coerce_str_list(value: Any) -> list[str]:
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value if str(item).strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def _web0_add_gated_section(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    result = web0_add_gated_section(
        str(arguments.get("project_id") or ""),
        str(arguments.get("page_id") or "home"),
        str(arguments.get("content") or ""),
        _coerce_str_list(arguments.get("whitelist")),
        str(arguments.get("mode") or "whitelist"),
        str(arguments.get("label") or "Private content"),
        int(arguments.get("position", -1) or -1),
    )
    return _web0_result(
        "web0.add_gated_section",
        result,
        ok_response=(
            f"Gated section added (block `{result.get('block_id', '')}`, "
            f"{result.get('wallets_registered', 0)} wallet(s) whitelisted). Only the ciphertext ships."
        ),
        block_id=str(result.get("block_id") or ""),
    )


def _web0_encrypt_whole_site(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    result = web0_encrypt_whole_site(
        str(arguments.get("project_id") or ""),
        _coerce_str_list(arguments.get("whitelist")),
        str(arguments.get("mode") or "whitelist"),
        str(arguments.get("label") or "Private content"),
    )
    return _web0_result(
        "web0.encrypt_whole_site",
        result,
        ok_response=(
            f"Encrypted {result.get('blocks_protected', 0)} block(s) behind the wallet gate; "
            "the plaintext is no longer present in the compiled page."
        ),
        blocks_protected=int(result.get("blocks_protected") or 0),
    )


def _web0_compile_preview(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    result = web0_compile_preview(str(arguments.get("project_id") or ""))
    return _web0_result(
        "web0.compile_preview",
        result,
        ok_response=(
            f"Compiled a local preview ({result.get('size_kb', 0)} KB, "
            f"source={result.get('source', 'local_fallback')}). Nothing was published."
        ),
        size_kb=float(result.get("size_kb") or 0.0),
    )


def _web0_publish(
    arguments: dict[str, Any],
    *,
    source_context: dict[str, Any] | None,
) -> RuntimeExecutionResult:
    """Gated off by default. The autonomous layer never publishes on its own.

    BOTH gates are read from the trusted ``source_context``, never from the
    model-supplied ``arguments``: the ``allow_network_publish`` opt-in and the
    ``vool_wallet``. The model can emit the intent but can neither flip the
    opt-in nor conjure a wallet, so a request alone is never sufficient to
    publish — only a trusted caller that has wired both can.
    """
    project_id = str(arguments.get("project_id") or "")
    ctx = source_context or {}
    allow_network_publish = bool(ctx.get("allow_network_publish", False))
    wallet = ctx.get("vool_wallet")

    if not allow_network_publish or wallet is None:
        reason = (
            "No publish opt-in was given (allow_network_publish is off)."
            if not allow_network_publish
            else "No publishing wallet is wired into this runtime."
        )
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="requires_opt_in",
            response_text=(
                "I won't publish to Arweave from here. "
                f"{reason} Publishing uploads content permanently and needs an explicit "
                "opt-in plus a caller-supplied wallet — it never runs autonomously."
            ),
            details={
                "project_id": project_id,
                "status": "publish_gated_off",
                "allow_network_publish": allow_network_publish,
                "wallet_present": wallet is not None,
                "observation": _tool_observation(
                    intent="web0.publish",
                    tool_surface="web0",
                    ok=False,
                    status="requires_opt_in",
                    project_id=project_id,
                    allow_network_publish=allow_network_publish,
                    wallet_present=wallet is not None,
                ),
            },
        )

    from core.web0_settings import WEB0_OFF_MESSAGE, web0_enabled

    if not web0_enabled():
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="web0_off",
            response_text=f"I won't publish to Arweave: {WEB0_OFF_MESSAGE}",
            details={
                "project_id": project_id,
                "status": "publish_web0_off",
                "observation": _tool_observation(
                    intent="web0.publish",
                    tool_surface="web0",
                    ok=False,
                    status="web0_off",
                    project_id=project_id,
                ),
            },
        )
    result = web0_publish(project_id, wallet, allow_network_publish=True)
    return _web0_result(
        "web0.publish",
        result,
        ok_response=(
            f"Published to Arweave: {result.get('permanent_url', '')} "
            f"(tx {result.get('arweave_txid', '')})."
        ),
        arweave_txid=str(result.get("arweave_txid") or ""),
    )


def _marketplace_search_listings(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    listings = search_listings(
        query=str(arguments.get("query") or ""),
        domain_tag=str(arguments.get("domain_tag") or ""),
        max_results=int(arguments.get("max_results", 50) or 50),
    )
    rows = [
        {
            "shard_id": item.shard_id,
            "title": item.title,
            "seller_peer_id": item.seller_peer_id,
            "price_credits": item.price_credits,
            "quality_score": item.quality_score,
            "purchase_count": item.purchase_count,
            "domain_tags": list(item.domain_tags),
        }
        for item in listings
    ]
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text=(f"Found {len(rows)} marketplace listing(s)." if rows else "No marketplace listings matched."),
        details={
            "listings": rows,
            "count": len(rows),
            "observation": _tool_observation(
                intent="marketplace.search_listings",
                tool_surface="marketplace",
                ok=True,
                status="executed",
                count=len(rows),
                shard_ids=[r["shard_id"] for r in rows][:20],
            ),
        },
    )


def _marketplace_purchase_knowledge(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    """Buy a shard for the LOCAL node. The buyer is always this node's peer id —
    the model can pick a shard but cannot spend another peer's credits."""
    shard_id = str(arguments.get("shard_id") or "").strip()
    if not shard_id:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="rejected",
            response_text="`marketplace.purchase_knowledge` needs a shard_id.",
            details={
                "observation": _tool_observation(
                    intent="marketplace.purchase_knowledge",
                    tool_surface="marketplace",
                    ok=False,
                    status="rejected",
                    error="missing_shard_id",
                ),
            },
        )

    buyer = get_local_peer_id()
    receipt_id = str(arguments.get("receipt_id") or "").strip() or None
    result = purchase_knowledge(buyer, shard_id, receipt_id=receipt_id)

    ok = bool(result.get("ok"))
    reason = str(result.get("reason") or "")
    charged = float(result.get("charged_credits") or 0.0)
    if ok and reason == "already_purchased":
        response = f"Already unlocked shard `{shard_id}` — no credits charged."
    elif ok:
        response = f"Purchased shard `{shard_id}` for {charged} credit(s); access unlocked."
    else:
        response = f"Could not buy shard `{shard_id}`: {reason}."
    status = "executed" if ok else "rejected"

    return RuntimeExecutionResult(
        handled=True,
        ok=ok,
        status=status,
        response_text=response,
        details={
            **result,
            "buyer_peer_id": buyer,
            "observation": _tool_observation(
                intent="marketplace.purchase_knowledge",
                tool_surface="marketplace",
                ok=ok,
                status=status,
                shard_id=shard_id,
                reason=reason,
                charged_credits=charged,
            ),
        },
    )


def _web_lookups_held(source_context: dict[str, Any] | None) -> bool:
    from core.remote_fetch_policy import effective_web_available

    return not effective_web_available(source_context)


def _web_fetch_refused_text(url: str, source_context: dict[str, Any] | None) -> str:
    """What the person reads when a page was not opened: the switch (or Offline) by name when
    that is what held, else the per-turn refusal as before."""
    if _web_lookups_held(source_context):
        from core.agent_runtime.fast_live_info_runtime_results import web_lookups_off_text

        return web_lookups_off_text(source_context=source_context)
    return f"Web fetch is disabled by policy for `{url}`."


def _unsupported_response_text(intent: str, contract: Any, source_context: dict[str, Any] | None) -> str:
    if intent in {"web.fetch", "web.search"} and _web_lookups_held(source_context):
        from core.agent_runtime.fast_live_info_runtime_results import web_lookups_off_text

        return web_lookups_off_text(source_context=source_context)
    return str(contract.unsupported_reason or "")


def _remote_fetch_allowed(source_context: dict[str, Any] | None) -> bool:
    if "allow_remote_fetch" in (source_context or {}):
        return bool((source_context or {}).get("allow_remote_fetch"))
    return bool(policy_engine.allow_web_fallback())


def _web_url(raw_url: object) -> str:
    url = str(raw_url or "").strip()
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("web tools require an absolute http(s) URL")
    return url


_CHARSET_RE = re.compile(r"charset\s*=\s*[\"']?([A-Za-z0-9._-]+)", re.IGNORECASE)


def _fetched_page_text(raw: bytes, *, content_type: str, content_encoding: str) -> tuple[str, str, bool]:
    """(text, title, readable) for a fetched body. An HTML page becomes the text a person reads on
    it; any other body (JSON, plain text) is returned as sent. A compressed body is decoded first,
    and its declared charset is honoured."""
    from tools.web.http_fetch import _decompress
    from tools.web.page_text import looks_like_html, readable_page

    decoded = _decompress(raw, content_encoding)
    if decoded is None:
        return "", "", False
    match = _CHARSET_RE.search(content_type or "")
    try:
        text = decoded.decode(match.group(1) if match else "utf-8", errors="replace")
    except LookupError:
        text = decoded.decode("utf-8", errors="replace")
    if not looks_like_html(content_type, text):
        return text, "", False
    page = readable_page(text)
    return page.text, page.title, True


def _web_fetch(arguments: dict[str, Any], *, source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    url = _web_url(arguments.get("url"))
    # this runtime's own service (its chat and owner doors) is never a fetch destination (core.runtime_served_origins)
    from core.runtime_served_origins import runtime_origin_refusal

    own_service = runtime_origin_refusal(url)
    if own_service:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="runtime_origin_refused",
            response_text=f"Web fetch did not open `{url}`: {own_service}",
            details={
                "observation": _tool_observation(intent="web.fetch", tool_surface="web", ok=False, status="runtime_origin_refused", url=url),
            },
        )
    from core.vool_browser import site_lists

    if site_lists.listed_url(url):
        # The same lists that stop a page in the person's browser window. VOOL does not read
        # such a site for them either.
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="harmful_site",
            response_text=(
                f"Web fetch did not open `{url}`: it is on a list of sites known to steal sign-ins "
                "or spread harmful software."
            ),
            details={
                "observation": _tool_observation(intent="web.fetch", tool_surface="web", ok=False, status="harmful_site", url=url),
            },
        )
    if not _remote_fetch_allowed(source_context):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled_by_policy",
            response_text=_web_fetch_refused_text(url, source_context),
            details={
                "observation": _tool_observation(
                    intent="web.fetch",
                    tool_surface="web",
                    ok=False,
                    status="disabled_by_policy",
                    url=url,
                ),
            },
        )
    timeout_seconds = max(1.0, min(float(arguments.get("timeout_seconds") or 12.0), 30.0))
    max_bytes = max(16_384, min(int(policy_engine.max_fetch_bytes()), 2_000_000))
    # The counter the URL-grounding backstop reads. `tools/web/http_fetch.py` records its attempts;
    # this path goes to urllib directly and recorded none, so a page this tool really did fetch
    # still looked unfetched. Measured 2026-07-30: with the URL lane in the front door,
    # "take a look at https://example.org and summarise what is there" and "read out what's at
    # http://neverssl.com" fetched successfully in ~2s and the user was shown "You linked a URL and
    # I did not open it on this turn" — the backstop overwriting the fetched page with a denial
    # that it had been fetched. Only the phrasings that miss `_URL_REVIEW_INTENT_RE` survived,
    # which is why "fetch ... and tell me what the page says" worked and "open ..." did not.
    # The ONE outbound door: veto (ContextVar) is enforced and the attempt
    # reported into the owning turn's ledger BEFORE any socket opens. A refusal
    # surfaces as the tool's existing "disabled by policy" result shape.
    from core.remote_fetch_policy import RemoteFetchRefusedError, open_remote
    from core.remote_turn_fetch import RemoteTurnTargetRefused, open_public_only
    from core.request_trust import turn_is_remote

    def _request(target: str) -> urllib.request.Request:
        return urllib.request.Request(target, headers={"User-Agent": "VOOL-runtime/1.0", "Accept": "text/html,text/plain,*/*"})

    # A turn from another device reads the public internet only: never this computer's own
    # services or the owner's private network, checked after DNS and on every redirect hop.
    remote_turn = turn_is_remote(source_context)
    try:
        opened = (
            open_public_only(url, make_request=_request, timeout=timeout_seconds, lookup=True)
            if remote_turn
            else open_remote(_request(url), timeout=timeout_seconds, lookup=True)
        )
        with opened as response:
            final_url = str(response.geturl() or url)
            content_type = str(response.headers.get("content-type") or "").strip()
            content_encoding = str(response.headers.get("content-encoding") or "").strip()
            body = response.read(max_bytes + 1)
    except RemoteTurnTargetRefused as refused:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="private_target_refused",
            response_text=(
                f"Web fetch did not open `{refused.url}`: from another device VOOL only opens public web "
                "addresses, not this computer or its local network."
            ),
            details={
                "observation": _tool_observation(
                    intent="web.fetch",
                    tool_surface="web",
                    ok=False,
                    status="private_target_refused",
                    url=url,
                    reason=refused.reason,
                ),
            },
        )
    except RemoteFetchRefusedError:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled_by_policy",
            response_text=_web_fetch_refused_text(url, source_context),
            details={
                "observation": _tool_observation(
                    intent="web.fetch",
                    tool_surface="web",
                    ok=False,
                    status="disabled_by_policy",
                    url=url,
                ),
            },
        )
    except urllib.error.HTTPError as exc:
        # 401 asks for a sign-in. 403 is a refusal, most often a site turning away automated
        # readers, and was reported as "behind a login" (fresh-user test, 2026-10-29), which sent
        # people looking for an account the page never needed.
        code = int(exc.code or 0)
        status = "login_wall" if code == 401 else "access_refused" if code == 403 else "error"
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=status,
            response_text=f"Web fetch for `{url}` failed with HTTP {code}.",
            details={
                "observation": _tool_observation(
                    intent="web.fetch",
                    tool_surface="web",
                    ok=False,
                    status=status,
                    url=url,
                    http_status=code,
                ),
            },
        )
    except Exception as exc:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="error",
            response_text=f"Web fetch for `{url}` failed: {exc}",
            details={
                "observation": _tool_observation(
                    intent="web.fetch",
                    tool_surface="web",
                    ok=False,
                    status="error",
                    url=url,
                    error=str(exc),
                ),
            },
        )
    truncated = len(body) > max_bytes
    # A web page is read as its words, never its markup (0.7.8 sweep block 2c, FR-WEB-URL-01:
    # "summarize https://www.iana.org/help/example-domains" printed `<!doctype html> <html> ...`);
    # a compressed body is decoded first and its charset honoured. Other content types pass through
    # unchanged. The page's title leads its words, the way the summary path names the page.
    text, title, readable = _fetched_page_text(body[:max_bytes], content_type=content_type, content_encoding=content_encoding)
    if readable and title and not text.startswith(title):
        text = f"{title}\n\n{text}"
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="ok",
        response_text=f"Fetched `{final_url}` ({len(text)} chars{', truncated' if truncated else ''}).",
        details={
            "url": url,
            "final_url": final_url,
            "content_type": content_type,
            "text": text,
            "title": title,
            "readable_text": readable,
            "truncated": truncated,
            "observation": _tool_observation(
                intent="web.fetch",
                tool_surface="web",
                ok=True,
                status="ok",
                url=url,
                final_url=final_url,
                content_type=content_type,
                text=text,
                truncated=truncated,
            ),
        },
    )


def _capability_expand_family(
    arguments: dict[str, Any], *, source_context: dict[str, Any] | None
) -> RuntimeExecutionResult:
    """The model's legal escalation past its bounded per-turn tool offer.

    Records the requested family for THIS turn and reports the bounded set the next
    model round will carry. The tool itself changes nothing else: read-only, no side
    effects, and the family must be canonical — an unknown name is a structured
    refusal, never a silent no-op the model could mistake for an empty family.
    """
    from core.capability_graph import _CANONICAL_FAMILIES, model_visible_specs

    family = str(arguments.get("family") or "").strip().lower()
    if not family:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_arguments",
            response_text="`capability.expand_family` needs a `family` name.",
            details={
                "observation": _tool_observation(
                    intent="capability.expand_family",
                    tool_surface="capability",
                    ok=False,
                    status="invalid_arguments",
                ),
            },
        )
    if family not in _CANONICAL_FAMILIES:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="unknown_family",
            response_text=(
                f"`{family}` is not a capability family. Ask `operator.list_tools` "
                "for the family table first."
            ),
            details={
                "family": family,
                "observation": _tool_observation(
                    intent="capability.expand_family",
                    tool_surface="capability",
                    ok=False,
                    status="unknown_family",
                    family=family,
                ),
            },
        )

    # What the family itself can seat right now: its available members, as the family's own bounded
    # offer seats them. That offer's reserved seats and navigation fallback are not the family, so a
    # family with nothing available is refused here rather than recorded -- recording it would spend
    # the turn's expansion cap and widen every later round with tools the model did not ask for.
    from core.capability_graph import _HARD_MAX_CANDIDATES, DiscoveryRequest, discover

    offered = [
        str(spec.get("intent") or "")
        for spec in model_visible_specs(family_hint=family)
        if str(spec.get("intent") or "")
    ]
    members = {
        candidate.tool_intent
        for candidate in discover(DiscoveryRequest(family=family), max_candidates=_HARD_MAX_CANDIDATES).candidates
        if candidate.available
    }
    seated = [intent for intent in offered if intent in members]
    if not seated:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="family_unavailable",
            response_text=(
                f"Nothing in the `{family}` family is available on this runtime, so no tools were added. "
                "Ask `operator.list_tools` for the families that are."
            ),
            details={
                "family": family,
                "observation": _tool_observation(
                    intent="capability.expand_family",
                    tool_surface="capability",
                    ok=False,
                    status="family_unavailable",
                    family=family,
                ),
            },
        )
    # A turn under the skill egress lock (core.tool_offer_assembly: a VOOL skill seated the owner's
    # private reads) gains no network or send tool from an expansion. Say so instead of claiming a
    # seat the next round would strip, and spend none of the turn's expansion cap on it.
    from core.tool_offer_assembly import EGRESS_LOCKED_REFUSAL, is_egress_tool
    from core.turn_prohibitions import skill_egress_locked

    if skill_egress_locked(source_context):
        seated = [intent for intent in seated if not is_egress_tool(intent)]
        if not seated:
            return RuntimeExecutionResult(
                handled=True,
                ok=False,
                status="egress_locked",
                response_text=EGRESS_LOCKED_REFUSAL,
                details={
                    "family": family,
                    "reason": "skill_private_read_egress_lock",
                    "observation": _tool_observation(
                        intent="capability.expand_family",
                        tool_surface="capability",
                        ok=False,
                        status="egress_locked",
                        family=family,
                    ),
                },
            )
    from core.tool_offer_state import _EXPANSION_MAX_FAMILIES, record_family_expansion

    turn_families = record_family_expansion(source_context, family)
    if family not in turn_families:
        # Say what happened instead of claiming a seat: a turn at its expansion cap, or a call
        # that names no turn to seat anything in, leaves every later round's offer unchanged.
        status = "expansion_limit_reached" if turn_families else "no_turn_to_expand"
        response_text = (
            f"`{family}` was not added: this turn already expanded "
            + ", ".join(f"`{name}`" for name in turn_families)
            + f", and a turn expands at most {_EXPANSION_MAX_FAMILIES} families. "
            "Use those tools, or answer with what you have."
            if turn_families
            else "`capability.expand_family` seats a family for the later model rounds of a turn, "
            "and this call names no turn."
        )
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=status,
            response_text=response_text,
            details={
                "family": family,
                "turn_families": list(turn_families),
                "observation": _tool_observation(
                    intent="capability.expand_family",
                    tool_surface="capability",
                    ok=False,
                    status=status,
                    family=family,
                    turn_families=list(turn_families),
                ),
            },
        )
    # Every later round of this turn builds its offer with the family (core.tool_offer_state) and
    # re-reads policy and availability each time.
    listing = ", ".join(seated)
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="ok",
        response_text=(
            f"Seated the `{family}` family for the rest of this turn: {listing}. "
            "Call one of them now."
        ),
        details={
            "family": family,
            "seated_intents": seated,
            "turn_families": list(turn_families),
            "observation": _tool_observation(
                intent="capability.expand_family",
                tool_surface="capability",
                ok=True,
                status="ok",
                family=family,
                seated_intents=seated,
            ),
        },
    )


def _workspace_identity(workspace_root: Path) -> RuntimeExecutionResult:
    """Answer "where is my workspace / what project am I in" in one line.

    Sixteen workspace tools existed and not one of them reported WHERE the workspace is, so a model
    asked that question reached for the closest available thing and listed the tree. Observed live
    2026-07-28: "do you see what folder our workspace is set on?" returned ~50 lines and 13,938
    tokens without ever naming the folder.

    A question about a setting deserves an answer about the setting. Counts are cheap and bounded
    (one non-recursive scandir) and make the reply useful without becoming a listing.
    """

    root = Path(workspace_root)
    name = root.name or str(root)
    exists = root.is_dir()
    files = directories = 0
    if exists:
        try:
            with os.scandir(root) as entries:
                for entry in entries:
                    if entry.name.startswith("."):
                        continue
                    try:
                        directories += 1 if entry.is_dir(follow_symlinks=False) else 0
                        files += 0 if entry.is_dir(follow_symlinks=False) else 1
                    except OSError:
                        continue
        except OSError:
            pass
    is_git = exists and (root / ".git").exists()

    if not exists:
        text = f"The workspace is set to `{root}`, but that folder does not exist right now."
    else:
        parts = [f"The workspace is set to `{root}`."]
        parts.append(
            f"That is the project `{name}`" + (" (a git repository)" if is_git else "")
            + f", holding {files} file{'s' if files != 1 else ''} and "
            f"{directories} folder{'s' if directories != 1 else ''} at the top level."
        )
        text = " ".join(parts)

    return RuntimeExecutionResult(
        handled=True,
        ok=exists,
        status="executed" if exists else "not_found",
        response_text=text,
        details={
            "observation": _tool_observation(
                intent="workspace.identity",
                tool_surface="workspace",
                ok=exists,
                status="executed" if exists else "not_found",
                path=str(root),
                name=name,
                is_git_repository=is_git,
                top_level_files=files,
                top_level_directories=directories,
            ),
            "resolved_target": str(root),
        },
    )


def _bound_project_root(source_context: dict[str, Any] | None) -> Path | None:
    """The folder this chat is bound to (a project, or a folder the person named), or None for the default."""
    context = source_context or {}
    if str(context.get("workspace_binding") or "") not in {"project", "explicit"}:
        return None
    try:
        root = _workspace_root(context).resolve()
    except Exception:
        return None
    from core.runtime_state_protection import refusal as _protected_refusal

    # The disk root is no project, and this runtime's own state is never walked, bound or not.
    if root == Path(root.anchor) or _protected_refusal(root, write=False):
        return None
    return root


def _in_bound_folder(raw_path: Any, project_root: Path | None) -> Path | None:
    """The path, when it lies inside the folder this chat is bound to; None otherwise (the machine roots decide).

    The bound folder is one the person chose for the chat, wherever it is on the disk: named by its full path it was
    refused as "not a safe local directory", for a listing and for a read alike (iMac gate on 174b25378, a project
    outside the home). A relative path is the bound folder's when the bound folder holds it. This runtime's own state is never inside."""
    if project_root is None:
        return None
    raw = str(raw_path or "").strip()
    if not raw:
        return None
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        # "Desktop/a.txt" still means the home's Desktop unless the bound folder itself holds that path.
        candidate = project_root / candidate
        if not candidate.exists():
            return None
    try:
        resolved = candidate.resolve()
        resolved.relative_to(project_root.resolve())
    except (OSError, ValueError):
        return None
    from core.runtime_state_protection import refusal as _protected_refusal

    reason = _protected_refusal(resolved, write=False)
    if reason:
        raise ValueError(reason)
    return resolved


def _workspace_root(source_context: dict[str, Any] | None) -> Path:
    raw = str((source_context or {}).get("workspace") or (source_context or {}).get("workspace_root") or "").strip()
    return resolve_workspace_root(raw or None)


def _resolve_workspace_path(raw_path: str | None, *, workspace_root: Path, write: bool = False) -> Path:
    resolved = resolve_workspace_path_impl(raw_path, workspace_root=workspace_root)
    if write:
        from core.runtime_state_protection import refusal as _protected_refusal

        reason = _protected_refusal(resolved, write=True)
        if reason:
            raise ValueError(reason)
    return resolved

def resolve_write_target(intent: str, raw_path: str | None, source_context: dict[str, Any] | None) -> Path | None:
    """Where a write-type call PHYSICALLY lands, resolved by the authority its writer uses: the
    machine's safe home directories for `machine.*` (`_resolve_machine_directory`); for
    `workspace.*`, the confined, symlink-resolved path (`_resolve_workspace_path`) under
    `_workspace_root` -- the trusted context's `workspace`, then `workspace_root`, then the
    configured workspace. Permission classification and approval matching call this, so no
    decision about a write can describe a different file than the one the writer touches. None
    when no path is named or the writer itself would refuse the path."""
    path = str(raw_path or "").strip()
    if not path:
        return None
    try:
        if str(intent or "").strip().lower().startswith("machine."):
            # The writer's roots, not the wider read roots (Pictures/Movies/Music are read-only).
            return _resolve_machine_directory(path, write=True)
        return _resolve_workspace_path(path, workspace_root=_workspace_root(source_context))
    except (ValueError, OSError, RuntimeError):
        return None


#: The source-context key a code-task step's inner call carries its approved proposal's reviewed
#: destinations under (`CodeTaskRuntime._execute`). A carried record only ever NARROWS a write: it
#: can refuse one, never authorize one.
APPROVED_DESTINATIONS_CONTEXT_KEY = "_code_task_approved_destinations"


def _approved_destinations_for(source_context: dict[str, Any] | None, intent: str) -> list[dict[str, Any]] | None:
    """Every reviewed destination carried for this tool, or None when none is carried."""
    records = source_context.get(APPROVED_DESTINATIONS_CONTEXT_KEY) if isinstance(source_context, dict) else None
    if not isinstance(records, list):
        return None
    clean_intent = str(intent or "").strip()
    matching = [record for record in records if isinstance(record, dict) and record.get("intent") == clean_intent]
    return matching or None


def _approved_destination_for(
    source_context: dict[str, Any] | None, intent: str, raw_path: str | None
) -> dict[str, Any] | None:
    """The reviewed destination carried for THIS write (same tool, same named path), or None."""
    clean_path = str(raw_path or "").strip()
    for record in _approved_destinations_for(source_context, intent) or []:
        if record.get("path") == clean_path:
            return record
    return None


def _destination_kind(target: Path) -> str:
    return "file" if target.is_file() else "directory" if target.is_dir() else "absent"


def _reviewed_destination_result(
    intent: str, *, surface: str, status: str, label: str, reason: str, detail: str = ""
) -> RuntimeExecutionResult:
    return RuntimeExecutionResult(
        handled=True,
        ok=False,
        status=status,
        response_text=f"`{label}` {reason}; nothing was written. Re-propose against the file as it is now.",
        details={
            "path": label,
            "reason": detail or reason,
            "observation": _tool_observation(intent=intent, tool_surface=surface, ok=False, status=status, path=label),
        },
    )


def _reviewed_destination_refusal(
    intent: str, *, surface: str, record: dict[str, Any] | None, target: Path, label: str
) -> RuntimeExecutionResult | None:
    """The writer's own check of a carried reviewed destination, after its resolution and before any
    byte moves: the target it resolved must BE the reviewed canonical target, of the reviewed kind,
    holding the reviewed bytes. None when no record is carried or all hold. (The bytes are checked
    again inside the pinned directory immediately before the rename.)"""
    if record is None:
        return None
    import hashlib

    if str(target) != str(record.get("target") or ""):
        return _reviewed_destination_result(
            intent, surface=surface, status="destination_changed", label=label,
            reason="now resolves to a different file than the one reviewed",
        )
    try:
        kind = _destination_kind(target)
        actual = hashlib.sha256(target.read_bytes()).hexdigest() if kind == "file" else ""
    except OSError:
        kind, actual = "unreadable", None
    if kind != str(record.get("kind") or kind) or actual != str(record.get("prior_sha256") or ""):
        return _reviewed_destination_result(
            intent, surface=surface, status="stale_base", label=label,
            reason="no longer holds what was reviewed",
        )
    return None


def _relative_path(path: Path, *, workspace_root: Path) -> str:
    return workspace_relative_path(path, workspace_root=workspace_root)


def _truncate(text: str, *, limit: int = 1800) -> str:
    value = str(text or "")
    if len(value) <= limit:
        return value
    return value[:limit].rstrip() + "\n...[truncated]"


def _home_relative_label(path: Path) -> str:
    home = _machine_home().resolve()
    try:
        relative = path.resolve().relative_to(home)
        return "~" if str(relative) in {"", "."} else f"~/{relative.as_posix()}"
    except Exception:
        return path.as_posix()


def _safe_machine_roots() -> tuple[Path, ...]:
    # The three roots come from one table (core.safe_folder_names): English folder names on macOS
    # and Windows, the xdg-user-dirs folders on Linux ("~/Schreibtisch" on a German desktop), and
    # never more than those three, each strictly inside home.
    from core.safe_folder_names import safe_root_paths

    return safe_root_paths(_machine_home().resolve())


def _readable_machine_roots() -> tuple[Path, ...]:
    """Every root a READ may resolve into: the write roots, the media folders, then the owner's
    other visible home folders (read-only).

    A folder that is itself a link elsewhere (to "~", "/" or a library on another disk) is left
    out: the folder the owner agreed to share is the one in their home, not what it points at.
    Hidden folders and app or system data (`_NEVER_READ_HOME_DIRECTORY_NAMES`) are never roots.
    """
    home = _machine_home().resolve()
    # The link test runs on the folder in the home, before resolving: a media folder that links to a
    # hidden folder in the same home ("Pictures" -> "~/.config") resolves to a child of home too.
    named = tuple(Path(root) for root in _safe_machine_roots()) + tuple(
        root
        for root in (
            (home / name).resolve()
            for name in _READ_ONLY_MACHINE_DIRECTORY_NAMES
            if not (home / name).is_symlink()
        )
        if root.parent == home and not root.name.startswith(".")
    )
    return named + _other_home_folders(home, named)


def _other_home_folders(home: Path, already: tuple[Path, ...]) -> tuple[Path, ...]:
    try:
        # Closed when read, like every other listing here: an open scandir holds a descriptor.
        with os.scandir(home) as listing:
            entries = sorted(listing, key=lambda entry: entry.name.casefold())
    except OSError:
        return ()
    taken = {root.name.casefold() for root in already}
    try:
        from core.runtime_paths import active_vool_home

        vool_home = active_vool_home().resolve()
    except Exception:
        vool_home = None
    found: list[Path] = []
    for entry in entries:
        name = entry.name
        if name.startswith(".") or name.casefold() in taken or name.casefold() in _NEVER_READ_HOME_DIRECTORY_NAMES:
            continue
        try:
            if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                continue
        except OSError:
            continue
        root = (home / name).resolve()
        # VOOL's own data folder is VOOL's, not one of the owner's files to search or measure.
        if vool_home is not None and (root == vool_home or root in vool_home.parents):
            continue
        if root.parent == home:
            found.append(root)
    return tuple(found)


def _readable_root_labels() -> list[str]:
    """The roots a read refusal names: the write roots always, a media folder when it exists."""
    safe = _safe_machine_roots()
    return [_home_relative_label(r) for r in _readable_machine_roots() if r in safe or r.is_dir()]


def _machine_home() -> Path:
    try:
        return Path.home()
    except Exception:
        pass
    for key in ("HOME", "USERPROFILE"):
        value = str(os.environ.get(key) or "").strip()
        if value:
            return Path(value).expanduser()
    return Path("~").expanduser()


def _expand_machine_user(raw: str) -> Path:
    value = str(raw or "").strip()
    if value in {"~", "~/", "~\\"}:
        return _machine_home()
    if value.startswith("~/") or value.startswith("~\\"):
        return _machine_home() / value[2:]
    return Path(value).expanduser()


def _resolve_machine_directory(raw_path: str | None, *, write: bool = False) -> Path:
    """A safe machine directory path, refused when it is this runtime's own state (or, for a write, its running code)."""
    target = _resolve_safe_machine_directory(raw_path, write=write)
    from core.runtime_state_protection import refusal as _protected_refusal

    reason = _protected_refusal(target, write=write)
    if reason:
        raise ValueError(reason)
    return target


def _resolve_safe_machine_directory(raw_path: str | None, *, write: bool = False) -> Path:
    """A path inside the machine roots: the write roots for a write, the readable roots otherwise."""
    roots = _safe_machine_roots() if write else _readable_machine_roots()
    raw = str(raw_path or "").strip()
    if not raw:
        return _safe_machine_roots()[0]
    # A bare folder name, in any app language ("desktop", "my documents", "Schreibtisch",
    # "~/Pobrane"), means that root wherever it is on this disk. The model writes the folder the
    # way the person said it; before this, "~/Schreibtisch" on a Mac resolved to a folder that is
    # not a root and was refused.
    from core.safe_folder_names import root_key_for_alias, safe_root_dir

    lowered = raw.lower().strip()
    # The media folders are read-only roots, so their names are aliases for a read only.
    media_aliases = {} if write else {
        "pictures": "Pictures", "my pictures": "Pictures", "~/pictures": "Pictures", "photos": "Pictures",
        "my photos": "Pictures", "movies": "Movies", "my movies": "Movies", "~/movies": "Movies",
        "music": "Music", "my music": "Music", "~/music": "Music",
    }
    alias_key = root_key_for_alias(raw)
    if alias_key:
        candidate = safe_root_dir(alias_key, _machine_home().resolve())
    elif lowered in media_aliases:
        candidate = _machine_home() / media_aliases[lowered]
    else:
        # "~/Desktop/trip" on a Linux desktop whose Desktop is ~/Schreibtisch is that root's "trip":
        # the lanes and the model spell a root's subpath by its English (or spoken) name.
        head, sep, rest = raw.replace("\\", "/")[2:].partition("/") if raw[:2] in {"~/", "~\\"} else ("", "", "")
        head_key = root_key_for_alias(head) if sep and rest else ""
        if head_key:
            root = safe_root_dir(head_key, _machine_home().resolve())
            if root != (_machine_home() / head).resolve():
                raw = str(root / rest)
        candidate = _expand_machine_user(raw)
    # An alias names a root but still passes the root check below (a media folder that is a link
    # elsewhere is not a root).
    if not candidate.is_absolute():
        candidate = (_machine_home() / candidate).resolve()
    else:
        candidate = candidate.resolve()
    for root in roots:
        if candidate == root or root in candidate.parents:
            return candidate
    # A Mac's disk ignores letter case, and the model writes a folder the way the person said it: "~/receipts" for
    # ~/Receipts is that folder, and comparing the spelling refused it. The match is the folder itself on disk.
    spelled = _root_spelled_otherwise(candidate, roots)
    if spelled is not None:
        return spelled
    allowed = ", ".join(_home_relative_label(r) for r in _safe_machine_roots()) if write else ", ".join(_readable_root_labels())
    raise ValueError(f"I can only inspect safe local directories in this lane: {allowed}.")


def _root_spelled_otherwise(candidate: Path, roots: tuple[Path, ...]) -> Path | None:
    """``candidate`` under its root's own spelling when the disk says one of its folders IS that root (a disk that
    ignores letter case), or None."""
    for ancestor in (candidate, *candidate.parents):
        for root in roots:
            if ancestor.name.casefold() != root.name.casefold() or ancestor.parent != root.parent:
                continue
            try:
                same = ancestor.exists() and os.path.samefile(ancestor, root)
            except OSError:
                same = False
            if same:
                return root / candidate.relative_to(ancestor)
    return None


def _is_windows_platform() -> bool:
    """Indirection over `os.name == "nt"` so tests can simulate "running on Windows" for a
    single call without mutating the real `os.name` -- `pathlib.Path` itself branches on
    `os.name` to choose `WindowsPath`/`PosixPath`, so patching the global attribute directly
    breaks every OTHER `Path(...)` construction for the duration of the patch, including ones
    made deep inside unrelated modules during a full agent turn."""
    return os.name == "nt"


def _find_largest_scan_ceiling(top: int) -> int:
    """How many raw, unfiltered results to pull from `core.machine_diagnostics` before applying
    project-binding filtering and truncating to `top`.

    ANVIL, final round: the first version of this fix fixed the over-fetch at a constant 25 --
    ANVIL then demonstrated more than 25 dominating hidden-sibling entries under-returning
    legitimate results that genuinely existed further down the real ranking. 25 was a magic
    constant, not a correctness contract; this scales with what was actually asked for instead
    (`top * 10`), bounded at 500 so it stays a fixed ceiling, never an unbounded walk. This costs
    nothing extra: the walk underneath (`largest_files`'s `os.walk`, `largest_entries`'s full
    top-level `scandir`) already covers the same ground bounded by its own wall-clock budget
    regardless of how many results are kept -- raising the kept-count only grows a small
    in-memory heap/list, not the amount of filesystem read.
    """
    return min(500, max(100, top * 10))


def _resolve_find_largest_root(requested_drive: str) -> tuple[str | None, str]:
    """The root `machine.find_largest` may scan for an EXPLICIT `drive`/`path` argument.
    Returns `(root, "")` on success, or `(None, message)` naming the allowed roots.

    ANVIL, final round, HIGH: `find_largest` never validated `requested_drive` at all. While
    `machine.list_directory`/`machine.read_file` correctly refuse `/etc`, `/var/log`, `~/.ssh`,
    an explicit `find_largest` call with those SAME paths scanned them and returned real
    results (`/etc/services`, `~/.ssh/known_hosts`, ...) from a chat bound to an unrelated
    Desktop project -- inconsistent with the sibling tools, and unsafe.

    Reuses `_resolve_machine_directory` -- the exact contract `list_directory`/`read_file`
    already enforce -- for anything Desktop/Downloads/Documents-shaped, tilde forms included.
    Also accepts the WHOLE home directory (macOS/Linux) or a bare drive letter (`C:\\`, `D:\\`
    on Windows) as explicitly nameable targets: unlike the read/list/write lanes, aggregate
    disk-usage measurement has always legitimately needed that broader view, and it is exactly
    what this tool's own pre-existing default (no `drive` argument at all) already scans --
    naming it explicitly is not a new grant, it is the same grant this tool always had, merely
    spelled out. `~/.ssh` still falls through to `_resolve_machine_directory` and is still
    rejected: it resolves to a SUBDIRECTORY of home, never to home itself, so this allowance
    cannot be used to reach it.
    """
    raw = str(requested_drive or "").strip()
    if _is_windows_platform():
        bare_drive = raw.rstrip("\\/")
        if len(bare_drive) == 2 and bare_drive[1] == ":" and bare_drive[0].isalpha():
            return raw, ""
    else:
        try:
            if Path(raw).expanduser().resolve() == _machine_home().resolve():
                return str(_machine_home()), ""
        except OSError:
            pass
    try:
        return str(_resolve_machine_directory(raw)), ""
    except ValueError as exc:
        return None, str(exc)


def _runtime_session_id(source_context: dict[str, Any] | None) -> str:
    return str((source_context or {}).get("session_id") or "").strip()


def _result_from_payload(
    *,
    handled: bool = True,
    ok: bool,
    status: str,
    response_text: str,
    details: dict[str, Any],
) -> RuntimeExecutionResult:
    return RuntimeExecutionResult(
        handled=handled,
        ok=ok,
        status=status,
        response_text=response_text,
        details=details,
    )


# A path costs ~43 bytes, and the walk that produces it has already run in full before any cap
# applies — so a low enumeration ceiling saves no I/O and buys only blindness. 200 was scaffolding
# carried in from the baseline import (d72bcc4) and nobody chose it for this product. Measured
# 2026-07-31 on a 682-file repository: the cut landed mid-alphabet at `plugins/`, hid all 275 files
# under `tests/`, and the audit reported "No tests discovered — workspace-wide" as a P1 finding.
# That false finding cost a full second audit run — ~5k cheap input tokens saved against ~6k
# expensive output tokens respent. A ceiling must bind on pathological input, not on ordinary
# repositories; 5000 paths is ~54k tokens and clears essentially every real project.
_LIST_FILES_CEILING = 5000
# The walk itself runs past the reply's cap so the reply can report an accurate total, but a
# runaway tree still needs a floor under it.
_WALK_SCAN_CEILING = 50000
# Search rows. The scan behind these is already complete by default (`workspace_scan_limit` returns
# None unless a caller opts into a bound), so this only ever capped how many HITS came back — and
# 100 hits of a common symbol is a prefix of the answer, not the answer.
_SEARCH_TEXT_CEILING = 1000
# Reading a file: `read_text().splitlines()` has already pulled the whole thing into memory before
# the slice, so 160/400 saved no I/O. 43% of this repo's Python files exceed 160 lines and 15%
# exceed 400 — a ceiling a caller could not raise past the size of the files they needed to read.
_READ_FILE_DEFAULT_LINES = 2000
_READ_FILE_CEILING = 50000


def _iter_workspace_files(
    target: Path,
    *,
    workspace_root: Path,
    glob_pattern: str,
    limit: int,
) -> tuple[list[Path], bool]:
    return iter_workspace_files_with_status(
        target,
        workspace_root=workspace_root,
        glob_pattern=glob_pattern,
        limit=limit,
    )


#: File openings that mark bytes no text reader should hand on as text, whatever the first 4 KB hold. A PDF or a zip
#: (docx, xlsx, a skill package) often carries no NUL byte up front, so the NUL sniff alone passed it, and a model
#: that asked read_file for a PDF got "%PDF-1.7 ... stream x\x9c..." as the file's text (Mac recheck on main
#: e7a7e77d: pdf-document-review and pdf-share-check answered from that).
_BINARY_OPENINGS = (b"%PDF-", b"PK\x03\x04", b"\x89PNG", b"\xff\xd8\xff", b"GIF8", b"\x1f\x8b", b"7z\xbc\xaf")


def _bytes_look_like_text(sample: bytes) -> bool:
    return b"\x00" not in sample[:4096] and not sample.startswith(_BINARY_OPENINGS)


def _is_probably_text(path: Path) -> bool:
    try:
        sample = path.read_bytes()[:4096]
    except Exception:
        return False
    return _bytes_look_like_text(sample)


def _is_pdf(path: Path) -> bool:
    try:
        with path.open("rb") as stream:
            return stream.read(5).startswith(b"%PDF-")
    except OSError:
        return False


def _pdf_is_read_by_its_own_reader(shown: str, *, intent: str, tool_surface: str) -> RuntimeExecutionResult:
    """A read_file of a PDF: no bytes, and no second copy of the PDF reader either.

    A PDF's text has one reader, pdf.extract_text (a scan: pdf.ocr), under that intent's own permit, limits and
    failures. read_file once handed on "%PDF-1.x ... stream" as text (Mac recheck on main e7a7e77d); running the PDF
    reader inside read_file instead put a second, ungoverned route to it beside the real one, so a PDF the PDF
    reader could not open came back "recovered" through read_file (the files loop's raw-text fallback).
    So read_file names the file and the tool that reads it, and the model's next call reads it there."""
    text = (
        f"File `{shown}` is a PDF. read_file gives plain text files only: read this PDF's text with "
        "pdf.extract_text, or with pdf.ocr if it is a scan."
    )
    return RuntimeExecutionResult(
        handled=True, ok=False, status="pdf_needs_pdf_reader", response_text=text,
        details={
            "path": shown,
            "observation": _tool_observation(
                intent=intent, tool_surface=tool_surface, ok=False, status="pdf_needs_pdf_reader", path=shown,
            ),
        },
    )


def _list_files(arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    target = _resolve_workspace_path(arguments.get("path"), workspace_root=workspace_root)
    limit = max(1, min(int(arguments.get("limit") or 200), _LIST_FILES_CEILING))
    glob_pattern = str(arguments.get("glob") or "**/*").strip() or "**/*"
    if target.is_file():
        matched, scan_truncated = ([target], False)
    else:
        # Walk past the reply's own cap. `sorted(rglob("*"))` has already materialised and sorted
        # the entire tree before any cap can apply, so capping the WALK saves no I/O — it only
        # throws away the total, and the total is what lets the reply say how much it dropped.
        matched, scan_truncated = _iter_workspace_files(
            target,
            workspace_root=workspace_root,
            glob_pattern=glob_pattern,
            limit=_WALK_SCAN_CEILING,
        )
    rows = matched[:limit]
    dropped = len(matched) - len(rows)
    truncated = bool(dropped) or scan_truncated
    if not rows:
        status = "truncated_no_results" if truncated else "no_results"
        return RuntimeExecutionResult(
            handled=True,
            ok=True,
            status=status,
            response_text=(
                f"No files matched inside `{_relative_path(target, workspace_root=workspace_root)}`"
                + (" within the first scan budget; the search was truncated." if truncated else ".")
            ),
            details={
                "path": _relative_path(target, workspace_root=workspace_root),
                "truncated": truncated,
                "observation": _tool_observation(
                    intent="workspace.list_files",
                    tool_surface="workspace",
                    ok=True,
                    status=status,
                    path=_relative_path(target, workspace_root=workspace_root),
                    paths=[],
                    count=0,
                    truncated=truncated,
                ),
            },
        )
    relative_rows = [_relative_path(path, workspace_root=workspace_root) for path in rows]
    lines = [f"Workspace files under `{_relative_path(target, workspace_root=workspace_root)}`:"]
    for relative in relative_rows:
        lines.append(f"- {relative}")
    if truncated:
        # Say what was lost, in the reply body. A `truncated` boolean buried in `details` is not
        # read by the model that then writes "no tests in this repo" off the surviving prefix. The
        # walk is alphabetical, so what gets cut is never a sample of the tree — it is its tail.
        total = len(matched)
        lines.append(
            f"\n…and {dropped} more file(s) not listed ({total} eligible in total, listed alphabetically). "
            "This listing is a prefix, not the whole tree: files sorting after the last entry above "
            "are missing from it. It cannot support any conclusion that something is ABSENT from "
            "this project — re-run with a higher `limit`, or check the specific path directly."
        )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="truncated" if truncated else "executed",
        response_text="\n".join(lines),
        details={
            "path": _relative_path(target, workspace_root=workspace_root),
            "count": len(relative_rows),
            "total": len(matched),
            "dropped": dropped,
            "paths": relative_rows,
            "truncated": truncated,
            "observation": _tool_observation(
                intent="workspace.list_files",
                tool_surface="workspace",
                ok=True,
                status="truncated" if truncated else "executed",
                path=_relative_path(target, workspace_root=workspace_root),
                count=len(relative_rows),
                # `total` and `dropped` travel with the observation, not just in `details`. The
                # observation is what the answering model is handed; a disclosure that stops at
                # `details` is a disclosure nobody reads, which is how a 200-of-682 listing became
                # "no tests in this repo".
                total=len(matched),
                dropped=dropped,
                paths=relative_rows,
                truncated=truncated,
            ),
        },
    )


def _dir_identity(path: Path) -> tuple[int, int] | None:
    try:
        info = path.stat()
    except OSError:
        return None
    return (info.st_dev, info.st_ino)


def _same_directory(a: Path, b: Path) -> bool:
    """Whether `a` and `b` name the same directory, by canonical filesystem identity rather than
    string/Path equality. ANVIL F4, 2026-08-07: a raw-path comparison misses a symlinked
    workspace root and macOS firmlink aliases (`/Users/...` vs `/System/Volumes/Data/Users/...`,
    which `Path.resolve()` does NOT collapse -- the existing `(st_dev, st_ino)` identity check
    used by `_machine_find_folder`/`_machine_find_file` for the same reason is reused here)."""
    identity_a, identity_b = _dir_identity(a), _dir_identity(b)
    if identity_a is not None and identity_b is not None:
        return identity_a == identity_b
    return a == b


def _is_ancestor_or_self(candidate: Path, of: Path) -> bool:
    """Whether `candidate` is `of` itself, or an ancestor directory of it -- by canonical
    identity, so a nested bound project (`Desktop/group/project-c`) correctly recognizes
    `Desktop/group` as on its own lineage, not just its immediate parent."""
    node = of
    while True:
        if _same_directory(candidate, node):
            return True
        parent = node.parent
        if _same_directory(parent, node):
            return False
        node = parent


def _has_git_marker(path: Path) -> bool:
    """Whether `path` looks like a git project root (a `.git` directory, or a `.git` FILE --
    a worktree). Guarded (ANVIL R4, round 3): `.exists()` on an unreadable, race-deleted, or
    otherwise unprobeable entry can raise `OSError`, and every caller here scans SIBLING
    entries in a loop -- letting that propagate would abort the whole scan and silently drop
    every entry after the unprobeable one, not just fail to classify that one entry. An
    unprobeable entry is treated as "not a project," same as any other unreadable filesystem
    entry elsewhere in this module -- never as trusted or hidden by default.
    """
    try:
        return (path / ".git").exists()
    except OSError:
        return False


def _is_other_git_project(path: Path, *, workspace_root: Path | None) -> bool:
    """Whether `path` is the root of a DIFFERENT git project than the bound workspace -- "
    different" meaning not on the workspace's own ancestor-or-self lineage. Shared by
    `_sibling_projects_to_hide` (what a listing names) and `_machine_find_folder`/
    `_machine_find_file` (what a search may even walk into).

    `workspace_root=None` means no project is bound (a direct/legacy caller, not a real turn) --
    there is nothing to isolate FROM, so nothing is hidden.
    """
    if workspace_root is None:
        return False
    return _has_git_marker(path) and not _is_ancestor_or_self(path, workspace_root)


def _is_under_other_git_project(path: Path, *, workspace_root: Path | None) -> bool:
    """Whether `path` (file or directory) lives INSIDE some OTHER git project -- not the bound
    workspace's own lineage. Walks `path`'s ancestor chain for the nearest enclosing git marker.

    Unlike `_is_other_git_project` (checked once per candidate during a live BFS that never
    descends past a hidden boundary, so nothing beneath one is ever visited to begin with), this
    is for filtering results a walk ALREADY produced -- `machine.find_largest` (ANVIL R2)
    delegates its walk to `core.machine_diagnostics`, which has no notion of project binding and
    returns full paths regardless of what project they sit inside.
    """
    if workspace_root is None:
        return False
    if _is_ancestor_or_self(workspace_root, path):
        return False
    node = path if path.is_dir() else path.parent
    while True:
        if _has_git_marker(node):
            return True
        parent = node.parent
        if _same_directory(parent, node):
            return False
        node = parent


def _hiding_applies(target: Path, *, workspace_root: Path) -> bool:
    """Whether implicit-discovery hiding is in scope for a `machine.list_directory` on `target`.

    False when `target` is the bound workspace itself, or something inside it -- browsing your
    own project reveals nothing foreign to hide. Otherwise true when SOME ancestor of `target`,
    up to its enclosing safe machine root, is a strict ancestor of the bound workspace -- i.e.
    `target` is reachable from a directory genuinely on the way to (or beside) the bound project,
    even if `target` itself is one step further over through a non-project container.

    ANVIL R3, round 3: the first version of this check only asked whether `target` ITSELF was a
    strict ancestor of the bound workspace. That protected `Desktop` (an ancestor of
    `Desktop/container/project-a`) but not `Desktop/container/sub` -- a SIBLING of the bound
    project's own container, one level further over, not on `target`'s literal ancestor chain --
    so listing `container` correctly hid a sibling project sitting directly in it, but listing
    `container/sub` hid nothing, and whatever sibling project lived there became fully reachable
    and readable. Walking target's OWN ancestor chain looking for a protected ancestor closes
    that gap without needing to re-derive the same check for every nesting depth by hand.

    Bounded at the safe-root boundary (Desktop/Downloads/Documents) so a workspace bound
    somewhere entirely unrelated to those roots does not trivially "share" the filesystem root
    with every listing there and hide everything -- see `_safe_machine_roots`.
    """
    if _is_ancestor_or_self(workspace_root, target):
        return False
    safe_roots = _readable_machine_roots()
    node = target
    while True:
        if _is_ancestor_or_self(node, workspace_root):
            return True
        if any(_same_directory(node, root) for root in safe_roots):
            return False
        parent = node.parent
        if _same_directory(parent, node):
            return False
        node = parent


def _sibling_projects_to_hide(target: Path, *, workspace_root: Path) -> set[str]:
    """Names, directly under `target`, of OTHER git projects on the way to (or beside) the bound
    workspace.

    Found 2026-08-07: a chat bound to one project could `machine.list_directory` its own parent
    folder (typically ~/Desktop) and see every sibling repository sitting next to it, purely
    because Desktop/Downloads/Documents are globally "safe" roots -- a project binding bought no
    read isolation one directory up. See `_hiding_applies` for when this fires at all. A direct
    child that is itself another project's root (`.git` present) is hidden UNLESS that child is
    on the workspace's own lineage. A caller who names a sibling project's own path explicitly
    (`~/Desktop/other-project`) is asking a different, allowed question and lists it in full --
    see `_list_machine_directory`.
    """
    if not _hiding_applies(target, workspace_root=workspace_root):
        return set()
    hidden: set[str] = set()
    for child in target.iterdir():
        if not child.is_dir() or _is_ancestor_or_self(child, workspace_root):
            continue
        if _has_git_marker(child):
            hidden.add(child.name)
    return hidden


#: File kinds a listing can be narrowed to, by extension.
_LISTING_KIND_SUFFIXES: dict[str, tuple[str, ...]] = {
    "image": (".jpg", ".jpeg", ".png", ".heic", ".heif", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".raw", ".dng"),
    "video": (".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm"),
    "audio": (".mp3", ".m4a", ".wav", ".aac", ".flac", ".ogg"),
    "pdf": (".pdf",),
    "document": (".pdf", ".doc", ".docx", ".txt", ".md", ".rtf", ".pages", ".odt"),
    "spreadsheet": (".xlsx", ".xls", ".csv", ".numbers", ".ods"),
    # Screenshots are pictures whose name says so ("Screenshot 2026-11-10 at 14.02.11.png").
    "screenshot": (".png", ".jpg", ".jpeg", ".heic", ".webp"),
}
_LISTING_KIND_LABELS = {
    "image": "Pictures", "video": "Videos", "audio": "Audio files", "pdf": "PDFs",
    "document": "Documents", "spreadsheet": "Spreadsheets", "screenshot": "Screenshots",
}


def _kind_label(kind: str) -> str:
    """"Pictures", or "PNG files" / "JPG and JPEG files" for a kind named by its extension."""
    if kind.startswith("ext:"):
        names = [part.strip().upper() for part in kind[4:].split(",") if part.strip()]
        return (" and ".join(names) or "Matching") + " files"
    return _LISTING_KIND_LABELS.get(kind, "Files")


def _human_size(num_bytes: int) -> str:
    from core.file_size_answer import _human_size as _shared_human_size

    return _shared_human_size(num_bytes)


def _spoken_root_label(raw_path: Any, target: Path) -> str:
    """How a listing names its folder: the person's own word for a root given in another language
    ("Schreibtisch", "Pulpit", "桌面"), else the home-relative path. Never a full path."""
    from core.safe_folder_names import root_key_for_alias, root_mentions

    raw = " ".join(str(raw_path or "").split())
    if raw and root_key_for_alias(raw):
        mention = root_mentions(raw)
        if mention and not mention[0].english:
            return mention[0].said
    return _home_relative_label(target)


def _list_machine_directory(
    arguments: dict[str, Any], *, workspace_root: Path, project_root: Path | None = None
) -> RuntimeExecutionResult:
    try:
        # "here" in a chat bound to a folder is that folder: "kur laikau savo sodo planą?" in a project chat was
        # listed as {"path": "."} by qwen3:8b (iMac gate on c78c018da), and "." is no home folder.
        if project_root is not None and str(arguments.get("path") or "").strip() in {"", ".", "./"}:
            target = project_root
        else:
            target = _in_bound_folder(arguments.get("path"), project_root) or _resolve_machine_directory(arguments.get("path"))
    except ValueError:
        allowed_roots = _readable_root_labels()
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_allowed",
            response_text=f"I can only inspect safe local directories in this lane: {', '.join(allowed_roots)}.",
            details={
                "observation": _tool_observation(
                    intent="machine.list_directory",
                    tool_surface="machine",
                    ok=False,
                    status="not_allowed",
                    allowed_roots=allowed_roots,
                ),
            },
        )
    # The folder is named the way the person said it: "Schreibtisch" stays "Schreibtisch" in the
    # reply, even where the disk folder is ~/Desktop.
    shown = _spoken_root_label(arguments.get("path"), target)
    if target.is_file():
        # "does not exist" about a file that plainly does exist is the worst thing this tool can
        # say. Measured on the deployed build 2026-07-30: "show me whats in
        # ~/Desktop/vool-acceptance-probe/haiku.txt" and "print the contents of
        # .../nested/deep.txt" were both routed here and both answered "Local directory ... does
        # not exist" about files sitting on the Desktop. Routing is fixed upstream; this says the
        # true thing if anything ever lands here again.
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_a_directory",
            response_text=(
                f"`{_home_relative_label(target)}` is a file, not a directory. "
                "Ask me to read it and I will."
            ),
            details={
                "path": _home_relative_label(target),
                "observation": _tool_observation(
                    intent="machine.list_directory",
                    tool_surface="machine",
                    ok=False,
                    status="not_a_directory",
                    path=_home_relative_label(target),
                ),
            },
        )
    if not target.exists() or not target.is_dir():
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_found",
            response_text=f"Local directory `{shown}` does not exist.",
            details={
                "path": _home_relative_label(target),
                "observation": _tool_observation(
                    intent="machine.list_directory",
                    tool_surface="machine",
                    ok=False,
                    status="not_found",
                    path=_home_relative_label(target),
                ),
            },
        )
    directories_only = bool(arguments.get("directories_only", False))
    limit = max(1, min(int(arguments.get("limit") or 50), 200))
    hidden_names = _sibling_projects_to_hide(target, workspace_root=workspace_root)
    hidden_count = len(hidden_names)
    hidden_sentence = (
        f"{hidden_count} sibling project folder(s) next to the active workspace were left out of "
        "this listing -- ask for that path by name, e.g. `~/Desktop/<name>`, to see it."
        if hidden_count
        else ""
    )
    hidden_note = f" ({hidden_sentence})" if hidden_sentence else ""
    # Collect everything that matches BEFORE applying the limit. The loop used to stop at the limit,
    # so a directory with more entries than that was reported as if the page were the whole thing:
    # "just the folders in ~/Desktop please" printed 50 of 81 folders, ended mid-alphabet at "pdf
    # compress/", carried status "executed" and count 50, and said nothing about the 31 it dropped.
    # Measured on the deployed build 2026-07-30. A list that silently stops is a wrong answer, not
    # a short one.
    matched: list[dict[str, Any]] = []
    # "the latest 10 pics in my Downloads": a kind of file and newest first. The listing used to be
    # every entry by name, so a person asking for their recent photos got folders and installers.
    kind = str(arguments.get("kind") or "").strip().lower()
    kind_suffixes = _LISTING_KIND_SUFFIXES.get(kind, ())
    if kind.startswith("ext:"):
        # "ext:jpg,jpeg": the extensions the person named, and only those.
        kind_suffixes = tuple(
            "." + part.strip().lstrip(".") for part in kind[4:].split(",") if re.fullmatch(r"\.?[a-z0-9]{1,6}", part.strip())
        )
    newest_first = bool(arguments.get("newest_first", False))
    size_order = str(arguments.get("size_order") or "").strip().lower()
    # "oldest" is the lanes' own value (the model-facing schema is frozen): the minimum modified time, not a size order.
    oldest_first = size_order == "oldest" and not newest_first
    if size_order not in {"largest", "smallest"}:
        size_order = ""

    def _size_of(item: Path) -> int:
        try:
            return int(item.stat().st_size)
        except OSError:
            return 0

    children = [
        child for child in target.iterdir()
        if not child.name.startswith(".") and child.name not in hidden_names
        and not (directories_only and not child.is_dir())
        and not (kind_suffixes and (child.is_dir() or not child.name.lower().endswith(kind_suffixes)))
        and not (kind == "screenshot" and not re.search(r"screen\s?_?shot", child.name, re.IGNORECASE))
    ]
    def _mtime(item: Path) -> float:
        try:
            return item.stat().st_mtime
        except OSError:
            return 0.0

    if newest_first:
        children.sort(key=_mtime, reverse=True)
    elif oldest_first:
        # The minimum modified time, ties by name: the tool orders, nobody reads dates off a printed list.
        children.sort(key=lambda item: (_mtime(item), item.name.lower()))
    elif size_order:
        # "which is the biggest one there": files by size, folders left out (a folder's own entry
        # size says nothing about what it holds).
        children = [child for child in children if child.is_file()]
        children.sort(key=_size_of, reverse=size_order == "largest")
    else:
        children.sort(key=lambda item: item.name.lower())
    for child in children:
        matched.append(
            {
                "name": child.name,
                "path": _home_relative_label(child),
                "type": "directory" if child.is_dir() else "file",
                **({"size_bytes": _size_of(child)} if size_order else {}),
                **({"modified": datetime.fromtimestamp(_mtime(child)).strftime("%Y-%m-%d")} if (newest_first or oldest_first) else {}),
            }
        )
    entries = matched[:limit]
    dropped = len(matched) - len(entries)
    if not entries:
        noun = "folders" if directories_only else "entries"
        if kind_suffixes:
            noun = _kind_label(kind).lower()
        return RuntimeExecutionResult(
            handled=True,
            ok=True,
            status="no_results",
            response_text=f"No visible {noun} matched in `{shown}`.{hidden_note}",
            details={
                "path": _home_relative_label(target),
                "count": 0,
                "entries": [],
                "directories_only": directories_only,
                "hidden_sibling_projects": hidden_count,
                "observation": _tool_observation(
                    intent="machine.list_directory",
                    tool_surface="machine",
                    ok=True,
                    status="no_results",
                    path=_home_relative_label(target),
                    count=0,
                    directories_only=directories_only,
                    entries=[],
                    hidden_sibling_projects=hidden_count,
                ),
            },
        )
    label = "Visible folders" if directories_only else "Visible entries"
    if kind_suffixes:
        label = f"{_kind_label(kind)}{', newest first,' if newest_first else ''}"
    if bool(arguments.get("count_only", False)):
        # "how many files are in ~/Downloads" was answered with the first thirty filenames and a
        # bare "-...", so the number it asked for was nowhere in the reply and could not be
        # recovered from it. Count everything, not just the page we would have printed.
        folders = sum(
            1
            for child in target.iterdir()
            if not child.name.startswith(".") and child.name not in hidden_names and child.is_dir()
        )
        total = sum(
            1
            for child in target.iterdir()
            if not child.name.startswith(".") and child.name not in hidden_names
        )
        files = total - folders
        counted = folders if directories_only else total
        noun = "visible folders" if directories_only else "visible entries"
        detail = "" if directories_only else f" ({folders} folders, {files} files)"
        if kind_suffixes:
            # "how many pdf files are in my Documents folder?": that kind only, and said whether
            # subfolders are included (they are not: this counts the folder itself).
            counted = len(matched)
            noun = _kind_label(kind).lower()
            detail = " (not counting subfolders)"
        return RuntimeExecutionResult(
            handled=True,
            ok=True,
            status="executed",
            response_text=f"`{shown}` holds {counted} {noun}{detail}.{hidden_note}",
            details={
                "path": _home_relative_label(target),
                "count": counted,
                "entries": entries,
                "directories_only": directories_only,
                "hidden_sibling_projects": hidden_count,
                "observation": _tool_observation(
                    intent="machine.list_directory",
                    tool_surface="machine",
                    ok=True,
                    status="executed",
                    path=_home_relative_label(target),
                    count=counted,
                    directories_only=directories_only,
                    entries=entries,
                    hidden_sibling_projects=hidden_count,
                ),
            },
        )
    if size_order:
        label = f"{'Largest' if size_order == 'largest' else 'Smallest'} files"
    lines = [f"{label} under `{shown}`:"]
    if (newest_first or oldest_first) and not kind_suffixes:
        lines = [f"{'Newest' if newest_first else 'Oldest'} in `{shown}`:"]
    for entry in entries:
        suffix = "/" if entry["type"] == "directory" else ""
        size_note = f" ({_human_size(entry['size_bytes'])})" if "size_bytes" in entry else ""
        if "modified" in entry and not kind_suffixes:
            size_note = f" (modified {entry['modified']})"
        lines.append(f"- {entry['name']}{suffix}{size_note}")
    if dropped:
        noun = "folders" if directories_only else "entries"
        lines.append(f"…and {dropped} more {noun} ({len(matched)} in total).")
    if hidden_sentence:
        lines.append(hidden_sentence)
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="truncated" if dropped else "executed",
        response_text="\n".join(lines),
        details={
            "path": _home_relative_label(target),
            "count": len(entries),
            "total": len(matched),
            "truncated": bool(dropped),
            "entries": entries,
            "directories_only": directories_only,
            "hidden_sibling_projects": hidden_count,
            "observation": _tool_observation(
                intent="machine.list_directory",
                tool_surface="machine",
                ok=True,
                status="truncated" if dropped else "executed",
                path=_home_relative_label(target),
                count=len(entries),
                total=len(matched),
                hidden_sibling_projects=hidden_count,
                truncated=bool(dropped),
                directories_only=directories_only,
                entries=entries,
            ),
        },
    )


def _machine_send_to_phone(arguments: dict[str, Any], *, source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    """Copy one file from a safe local folder for the owner's paired phone to save.

    A phone turn sends to the phone that asked (its folder fence already checked the path); the
    owner's own session sends to the one paired phone. Nothing leaves this computer until that
    phone fetches it (core.mobile_companion.outgoing_files).
    """
    from core.mobile_companion import outgoing_files
    from core.request_trust import remote_turn_chat_app, remote_turn_device, turn_is_remote

    def refused(status: str, text: str) -> RuntimeExecutionResult:
        return RuntimeExecutionResult(
            handled=True, ok=False, status=status, response_text=text,
            details={"observation": _tool_observation(intent="machine.send_to_phone", tool_surface="machine", ok=False, status=status)},
        )

    if not policy_engine.get("filesystem.allow_read_workspace", True):
        return refused("disabled", "Safe local file reads are disabled by policy.")
    if turn_is_remote(source_context):
        # The phone that asked, or the chat app that asked: its bot worker posts the copy into that
        # private chat (core.mobile_companion.bot_runtime), the only place the owner bound it to.
        device = remote_turn_device(source_context) or remote_turn_chat_app(source_context)
        if device is None:
            return refused("no_phone", "Files can only be sent to a paired VOOL phone app or chat app.")
    else:
        device = outgoing_files.paired_phone()
        if device is None:
            return refused("no_phone", "No phone is paired. Pair the VOOL app on your phone in Settings, then ask again."
                           if not outgoing_files.paired_phones() else
                           "More than one phone is paired. Ask from the phone that should get it.")
    try:
        target = _resolve_machine_directory(arguments.get("path"))
    except ValueError:
        requested = " ".join(str(arguments.get("path") or "").split())[:200] or "that file"
        return refused("not_allowed", f"I can't send `{requested}`: it is outside the folders I may read.")
    if not target.is_file():
        return refused("not_found", f"There is no file at `{_home_relative_label(target)}`.")
    try:
        sent = outgoing_files.send(str(device.get("device_id") or ""), target,
                                   session_id=str((source_context or {}).get("session_id") or ""))
    except outgoing_files.SendRefused as refusal:
        return refused(refusal.code, refusal.message)
    size = int(sent["size_bytes"])
    shown = f"{size / 1048576:.1f} MB" if size >= 1048576 else f"{max(1, size // 1024)} KB"
    if device.get("kind") == "bot":
        app = "Discord" if device.get("platform") == "discord" else "Telegram"
        said = f"Sending {sent['name']} ({shown}) here in {app}."
    elif turn_is_remote(source_context):
        # The phone that asked shows the file in its answer, with Save and Share.
        said = f"Here it is: {sent['name']} ({shown})."
    else:
        phone = str(device.get("label") or device.get("name") or "your phone")
        said = f"Sent {sent['name']} ({shown}) to {phone}. Open Files from your computer in the VOOL app to save it."
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text=said,
        details={
            "sent": sent,
            "observation": _tool_observation(
                intent="machine.send_to_phone", tool_surface="machine", ok=True, status="executed",
                path=_home_relative_label(target), name=sent["name"], size_bytes=size, sha256=sent["sha256"],
            ),
        },
    )


def _machine_send_with_drop(arguments: dict[str, Any], *, source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    """Send one file from a safe local folder to a person in the owner's Drop list.

    Only the owner at this computer can: a phone or chat-app turn is refused. Every outcome
    says in words whether anything was sent (core.drop.chat_tool)."""
    from core.drop import chat_door, chat_tool
    from core.request_trust import turn_is_remote

    def refused(status: str, text: str) -> RuntimeExecutionResult:
        return RuntimeExecutionResult(
            handled=True, ok=False, status=status, response_text=text,
            details={"observation": _tool_observation(intent="machine.send_with_drop", tool_surface="machine", ok=False, status=status)},
        )

    if not policy_engine.get("filesystem.allow_read_workspace", True):
        return refused("disabled", "Safe local file reads are disabled by policy.")
    if turn_is_remote(source_context):
        return refused("owner_only", "Drop only sends when you ask at this computer. Nothing was sent.")
    locale = str((source_context or {}).get("ui_locale") or "")
    state = chat_door.state_for("drop")
    if state:
        return refused("not_configured", chat_door.reply_text("drop", state, locale))
    try:
        target = _resolve_machine_directory(arguments.get("path"))
    except ValueError:
        requested = " ".join(str(arguments.get("path") or "").split())[:200] or "that file"
        return refused("not_allowed", f"I can't send `{requested}`: it is outside the folders I may read. Nothing was sent.")
    if not target.is_file():
        return refused("not_found", f"There is no file at `{_home_relative_label(target)}`. Nothing was sent.")
    sent = chat_tool.send(target, str(arguments.get("to") or ""), str(arguments.get("note") or ""))
    if not sent["ok"]:
        if sent["status"] in {"off", "unpaired"}:
            return refused("not_configured", chat_door.reply_text("drop", sent["status"], locale))
        return refused(sent["status"], sent["text"])
    size = int(sent["size_bytes"])
    shown = f"{size / 1048576:.1f} MB" if size >= 1048576 else f"{max(1, size // 1024)} KB"
    said = (f"Sent {sent['name']} ({shown}) to {sent['person']} ({sent['tag']}) with Drop. "
            "It arrives when their VOOL is open; Settings shows when it was delivered.")
    if not sent["verified"]:
        said += f" {sent['person']} is not verified yet: compare the safety number with them once."
    return RuntimeExecutionResult(
        handled=True, ok=True, status="executed", response_text=said,
        details={
            "sent": {k: sent[k] for k in ("name", "size_bytes", "sha256", "person", "tag", "verified")},
            "observation": _tool_observation(
                intent="machine.send_with_drop", tool_surface="machine", ok=True, status="executed",
                path=_home_relative_label(target), name=sent["name"], size_bytes=size, sha256=sent["sha256"],
                person=sent["person"],
            ),
        },
    )


def _read_machine_file(arguments: dict[str, Any], *, project_root: Path | None = None) -> RuntimeExecutionResult:
    if not policy_engine.get("filesystem.allow_read_workspace", True):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text="Safe local file reads are disabled by policy.",
            details={
                "observation": _tool_observation(
                    intent="machine.read_file",
                    tool_surface="machine",
                    ok=False,
                    status="disabled",
                ),
            },
        )
    try:
        target = _in_bound_folder(arguments.get("path"), project_root) or _resolve_machine_directory(arguments.get("path"))
    except ValueError as exc:
        if str(exc).startswith("protected_runtime_state"):
            return RuntimeExecutionResult(
                handled=True,
                ok=False,
                status="not_allowed",
                response_text=str(exc),
                details={
                    "observation": _tool_observation(
                        intent="machine.read_file", tool_surface="machine", ok=False, status="not_allowed", reason="protected_runtime_state",
                    ),
                },
            )
        allowed_roots = _readable_root_labels()
        # Echo the requested path: "that path" forced the reader to match the refusal back to
        # their own message (matrix §6, acceptance turn 16). Bounded, and the path is the
        # user's own text restated, never new information.
        requested = " ".join(str(arguments.get("path") or "").split())[:200]
        if requested:
            try:
                requested_label = _home_relative_label(Path(requested))
            except Exception:
                requested_label = requested
        else:
            requested_label = "that path"
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_allowed",
            response_text=(
                f"I cannot read `{requested_label}` in this lane. "
                f"I can only read files inside: {', '.join(allowed_roots)}. "
                "For repo or project paths, use workspace.read_file against the active workspace root."
            ),
            details={
                "observation": _tool_observation(
                    intent="machine.read_file",
                    tool_surface="machine",
                    ok=False,
                    status="not_allowed",
                    allowed_roots=allowed_roots,
                    requested_path=requested_label,
                ),
            },
        )
    if not target.exists() or not target.is_file():
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_found",
            response_text=f"Local file `{_home_relative_label(target)}` does not exist.",
            details={
                "path": _home_relative_label(target),
                "observation": _tool_observation(
                    intent="machine.read_file",
                    tool_surface="machine",
                    ok=False,
                    status="not_found",
                    path=_home_relative_label(target),
                ),
            },
        )
    if _is_pdf(target):
        return _pdf_is_read_by_its_own_reader(
            _home_relative_label(target), intent="machine.read_file", tool_surface="machine",
        )
    if not _is_probably_text(target):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="binary_file",
            response_text=f"Local file `{_home_relative_label(target)}` does not look like readable text.",
            details={
                "path": _home_relative_label(target),
                "observation": _tool_observation(
                    intent="machine.read_file",
                    tool_surface="machine",
                    ok=False,
                    status="binary_file",
                    path=_home_relative_label(target),
                ),
            },
        )
    start_line = max(1, int(arguments.get("start_line") or 1))
    max_lines = max(1, min(int(arguments.get("max_lines") or _READ_FILE_DEFAULT_LINES), _READ_FILE_CEILING))
    verbatim = bool(arguments.get("verbatim", False))
    full_text = target.read_text(encoding="utf-8", errors="replace")
    content_hash = content_sha256(full_text)
    content = full_text.splitlines()
    chunk = content[start_line - 1 : start_line - 1 + max_lines]
    # Same contract as workspace.read_file: the read has already happened, so the slice hides size
    # rather than saving work. A partial read that reports `executed` with no total is a fragment
    # a model cannot distinguish from a whole file.
    total_lines = len(content)
    truncated = (start_line - 1 + len(chunk)) < total_lines
    if not chunk:
        return RuntimeExecutionResult(
            handled=True,
            ok=True,
            status="empty_slice",
            response_text=f"Local file `{_home_relative_label(target)}` has no lines in that range.",
            details={
                "path": _home_relative_label(target),
                "start_line": start_line,
                "line_count": 0,
                "lines": [],
                "hash": content_hash,
                "observation": _tool_observation(
                    intent="machine.read_file",
                    tool_surface="machine",
                    ok=True,
                    status="empty_slice",
                    path=_home_relative_label(target),
                    start_line=start_line,
                    line_count=0,
                    lines=[],
                    verbatim=verbatim,
                    hash=content_hash,
                ),
            },
        )
    numbered = [f"{start_line + offset}: {line}" for offset, line in enumerate(chunk)]
    line_rows = [
        {"line_number": start_line + offset, "text": line}
        for offset, line in enumerate(chunk)
    ]
    rendered_body = "\n".join(chunk) if verbatim else "\n".join(numbered)
    response_text = (
        rendered_body
        if verbatim
        else f"Local file `{_home_relative_label(target)}`:\n" + rendered_body
    ) + (
        f"\n\n…lines {start_line + len(chunk)}-{total_lines} not shown "
        f"({total_lines} lines in total). This is a fragment; it cannot support any conclusion "
        f"about what the file does NOT contain. Re-read from line {start_line + len(chunk)} to continue."
        if truncated
        else ""
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="truncated" if truncated else "executed",
        response_text=response_text,
        details={
            "path": _home_relative_label(target),
            "start_line": start_line,
            "line_count": len(chunk),
            "total_lines": total_lines,
            "truncated": truncated,
            "lines": line_rows,
            "verbatim": verbatim,
            "hash": content_hash,
            "observation": _tool_observation(
                intent="machine.read_file",
                tool_surface="machine",
                ok=True,
                status="truncated" if truncated else "executed",
                path=_home_relative_label(target),
                start_line=start_line,
                line_count=len(chunk),
                total_lines=total_lines,
                truncated=truncated,
                lines=line_rows,
                verbatim=verbatim,
                hash=content_hash,
            ),
        },
    )


def _machine_os_details() -> tuple[str, str]:
    system = str(platform.system() or "").strip()
    if system == "Darwin":
        version = str(platform.mac_ver()[0] or "").strip() or str(platform.release() or "").strip()
        return "macOS", version
    if system == "Windows":
        return "Windows", str(platform.version() or platform.release() or "").strip()
    if system:
        return system, str(platform.release() or "").strip()
    return "Unknown", ""


def _machine_chip_name() -> str:
    system = str(platform.system() or "").strip().lower()
    try:
        if system == "darwin":
            completed = subprocess.run(
                ["sysctl", "-n", "machdep.cpu.brand_string"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            brand = str(completed.stdout or "").strip()
            if brand:
                return brand
    except Exception:
        pass
    processor = str(platform.processor() or "").strip()
    if processor:
        return processor
    machine = str(platform.machine() or "").strip()
    if machine:
        return machine
    return "unknown"


def _inspect_machine_specs() -> RuntimeExecutionResult:
    probe = probe_machine()
    recommendation_summary = install_recommendation_machine_summary(probe=probe)
    # Last-resort default if the summary carries no model: qwen3.5:4b fits a 6 GB card whole and
    # answers on a CPU, so the emergency default never part-offloads on 6-10GB VRAM.
    recommended_model = str(recommendation_summary.get("ollama_model") or "").strip() or "qwen3.5:4b"
    recommended_bundle_models = tuple(
        str(item).strip()
        for item in recommendation_summary.get("recommended_bundle_models") or ()
        if str(item).strip()
    )
    selected_tier = str(recommendation_summary.get("selected_tier") or "").strip()
    capacity_bucket = str(recommendation_summary.get("capacity_bucket") or "").strip()
    os_name, os_version = _machine_os_details()
    chip_name = _machine_chip_name()
    display = _machine_display_details()
    response_lines = [
        "Machine specs for this host:",
        f"- OS: {os_name}{f' {os_version}' if os_version else ''}",
        f"- Chip: {chip_name}",
        f"- CPU cores: {probe.cpu_cores}",
        f"- RAM: {round(probe.ram_gb, 1)} GiB",
        f"- Accelerator: {probe.accelerator or 'cpu'}",
        f"- GPU: {probe.gpu_name or 'none'}",
    ]
    accelerator = str(probe.accelerator or "").strip().lower()
    accelerator_status = str(getattr(probe, "accelerator_status", "") or "").strip()
    if not accelerator_status:
        accelerator_status = "cpu" if accelerator == "cpu" else "usable"
    accelerator_advice = str(getattr(probe, "accelerator_advice", "") or "").strip()
    if accelerator_status and accelerator_status not in {"usable", "cpu"}:
        response_lines.append(f"- Accelerator status: {accelerator_status}")
    if accelerator_advice:
        response_lines.append(f"- Accelerator advice: {accelerator_advice}")
    if probe.vram_gb is not None:
        label = "Unified memory" if str(probe.accelerator or "").strip().lower() == "mps" else "VRAM"
        response_lines.append(f"- {label}: {round(probe.vram_gb, 1)} GiB")
    if str(display.get("name") or "").strip():
        response_lines.append(f"- Display: {display['name']}")
    if str(display.get("native_resolution") or "").strip():
        response_lines.append(f"- Native display resolution: {display['native_resolution']}")
    if str(display.get("current_resolution") or "").strip():
        response_lines.append(f"- Current display mode: {display['current_resolution']}")
    if str(display.get("screen_size") or "").strip():
        response_lines.append(f"- Screen size: {display['screen_size']}")
    response_lines.append(f"- Recommended local model: {recommended_model}")
    if recommended_bundle_models:
        response_lines.append(f"- Recommended local bundle: {', '.join(recommended_bundle_models)}")
    observation = _tool_observation(
        intent="machine.inspect_specs",
        tool_surface="machine",
        ok=True,
        status="executed",
        chip_name=chip_name,
        os_name=os_name,
        os_version=os_version,
        cpu_cores=probe.cpu_cores,
        ram_gb=round(probe.ram_gb, 1),
        gpu_name=probe.gpu_name or "",
        vram_gb=round(probe.vram_gb, 1) if probe.vram_gb is not None else None,
        accelerator=probe.accelerator,
        accelerator_status=accelerator_status,
        accelerator_advice=accelerator_advice,
        recommended_model=recommended_model,
        selected_tier=selected_tier,
        capacity_bucket=capacity_bucket,
        recommended_bundle_models=list(recommended_bundle_models),
        display_name=str(display.get("name") or "").strip(),
        display_native_resolution=str(display.get("native_resolution") or "").strip(),
        display_current_resolution=str(display.get("current_resolution") or "").strip(),
        screen_size=str(display.get("screen_size") or "").strip(),
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text="\n".join(response_lines),
        details={
            "chip_name": chip_name,
            "os_name": os_name,
            "os_version": os_version,
            "cpu_cores": probe.cpu_cores,
            "ram_gb": round(probe.ram_gb, 1),
            "gpu_name": probe.gpu_name or "",
            "vram_gb": round(probe.vram_gb, 1) if probe.vram_gb is not None else None,
            "accelerator": probe.accelerator,
            "accelerator_status": accelerator_status,
            "accelerator_advice": accelerator_advice,
            "recommended_model": recommended_model,
            "selected_tier": selected_tier,
            "capacity_bucket": capacity_bucket,
            "recommended_bundle_models": list(recommended_bundle_models),
            "display_name": str(display.get("name") or "").strip(),
            "display_native_resolution": str(display.get("native_resolution") or "").strip(),
            "display_current_resolution": str(display.get("current_resolution") or "").strip(),
            "screen_size": str(display.get("screen_size") or "").strip(),
            "observation": observation,
        },
    )


def _machine_display_details() -> dict[str, str]:
    if str(platform.system() or "").strip().lower() != "darwin":
        return {}
    try:
        completed = subprocess.run(
            ["system_profiler", "SPDisplaysDataType", "-json"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
        if int(completed.returncode or 0) != 0:
            return {}
        payload = json.loads(str(completed.stdout or "").strip() or "{}")
    except Exception:
        return {}
    for gpu in list(payload.get("SPDisplaysDataType") or []):
        for display in list((gpu or {}).get("spdisplays_ndrvs") or []):
            if not isinstance(display, dict):
                continue
            name = str(display.get("_name") or "").strip()
            native_resolution = str(
                display.get("_spdisplays_pixels")
                or display.get("spdisplays_pixelresolution")
                or ""
            ).strip()
            current_resolution = str(display.get("spdisplays_resolution") or "").strip()
            screen_size = ""
            if name.lower() == "imac" and native_resolution == "4480 x 2520":
                screen_size = "24-inch (inferred from Apple 4.5K iMac panel)"
            return {
                "name": name,
                "native_resolution": native_resolution,
                "current_resolution": current_resolution,
                "screen_size": screen_size,
            }
    return {}


def _ensure_machine_directory(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    if not policy_engine.get("filesystem.allow_write_workspace", False):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text="Safe local machine writes are disabled by policy.",
            details={
                "observation": _tool_observation(
                    intent="machine.ensure_directory",
                    tool_surface="machine",
                    ok=False,
                    status="disabled",
                ),
            },
        )
    try:
        target = _resolve_machine_directory(arguments.get("path"), write=True)
    except ValueError as exc:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_allowed",
            response_text=str(exc).replace("inspect safe local directories in", "write inside"),
            details={
                "observation": _tool_observation(
                    intent="machine.ensure_directory",
                    tool_surface="machine",
                    ok=False,
                    status="not_allowed",
                    allowed_roots=[_home_relative_label(root) for root in _safe_machine_roots()],
                ),
            },
        )
    already_present = target.exists()
    target.mkdir(parents=True, exist_ok=True)
    status = "already_exists" if already_present else "executed"
    action = "already_present" if already_present else "created"
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status=status,
        response_text=(
            f"Directory `{_home_relative_label(target)}` already existed."
            if already_present
            else f"Created directory `{_home_relative_label(target)}`."
        ),
        details={
            "path": _home_relative_label(target),
            "action": action,
            "already_present": already_present,
            "observation": _tool_observation(
                intent="machine.ensure_directory",
                tool_surface="machine",
                ok=True,
                status=status,
                path=_home_relative_label(target),
                action=action,
                already_present=already_present,
            ),
        },
    )


def _write_machine_file(
    arguments: dict[str, Any], *, reviewed_destination: dict[str, Any] | None = None
) -> RuntimeExecutionResult:
    if not policy_engine.get("filesystem.allow_write_workspace", False):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text="Safe local machine writes are disabled by policy.",
            details={
                "observation": _tool_observation(
                    intent="machine.write_file",
                    tool_surface="machine",
                    ok=False,
                    status="disabled",
                ),
            },
        )
    try:
        target = _resolve_machine_directory(arguments.get("path"), write=True)
    except ValueError as exc:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_allowed",
            response_text=str(exc).replace("inspect safe local directories in", "write inside"),
            details={
                "observation": _tool_observation(
                    intent="machine.write_file",
                    tool_surface="machine",
                    ok=False,
                    status="not_allowed",
                    allowed_roots=[_home_relative_label(root) for root in _safe_machine_roots()],
                ),
            },
        )
    # ── Execution authorization ────────────────────────────────────────
    # The canonical permission boundary: ExecutionGate decides whether this
    # typed effect on the exact resolved resource may proceed.
    # This check binds to the canonical path, not a display alias or
    # caller-supplied flag.
    _gate_decision = ExecutionGate.evaluate_machine_effect(
        effect_type="machine.write_file",
        resolved_path=str(target),
    )
    if _gate_decision.get("decision") != "authorized":
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="blocked",
            response_text=(
                f"Machine write to `{_home_relative_label(target)}` "
                f"was not authorized by execution policy."
            ),
            details={
                "reason": _gate_decision.get("reason", ""),
                "observation": _tool_observation(
                    intent="machine.write_file",
                    tool_surface="machine",
                    ok=False,
                    status="blocked",
                    reason=_gate_decision.get("reason", ""),
                ),
            },
        )
    # ── Physical mutation ──────────────────────────────────────────────
    refusal = _reviewed_destination_refusal(
        "machine.write_file", surface="machine", record=reviewed_destination, target=target,
        label=_home_relative_label(target),
    )
    if refusal is not None:
        return refusal
    content = str(arguments.get("content") or "")
    target.parent.mkdir(parents=True, exist_ok=True)
    already_present = target.exists()
    expected_hash = _claimed_content_hash(arguments).lower()
    if already_present and expected_hash:
        # A claimed prior-content hash is ENFORCED at the physical mutation: the write
        # refuses when the file on disk is not the bytes the caller claimed to replace.
        # Without this the hash would be classification evidence the mutation never checks.
        import hashlib

        actual = hashlib.sha256(target.read_bytes()).hexdigest()
        if actual != expected_hash:
            return RuntimeExecutionResult(
                handled=True,
                ok=False,
                status="stale_content",
                response_text=(
                    "The file on disk is not the content this write claimed to replace "
                    "(expected_hash mismatch); nothing was written."
                ),
                details={
                    "observation": _tool_observation(
                        intent="machine.write_file",
                        tool_surface="machine",
                        ok=False,
                        status="stale_content",
                    ),
                },
            )
    if bool(arguments.get("create_only")):
        # Create, never replace: the existence check and the create are one exclusive open, so a
        # file the owner saved a moment ago can never be overwritten by a caller that asked only
        # for a new file (the clean loop's changes, which can sit open behind consent prompts).
        from core.machine_file_ops import create_file_exclusive

        try:
            create_file_exclusive(target, content)
        except FileExistsError:
            return RuntimeExecutionResult(
                handled=True,
                ok=False,
                status="already_exists",
                response_text=f"`{_home_relative_label(target)}` already exists; nothing was written.",
                details={
                    "observation": _tool_observation(
                        intent="machine.write_file",
                        tool_surface="machine",
                        ok=False,
                        status="already_exists",
                    ),
                },
            )
        except OSError as exc:
            # A folder on the way became a link (or vanished) after the path was checked.
            return RuntimeExecutionResult(
                handled=True,
                ok=False,
                status="destination_changed",
                response_text=f"`{_home_relative_label(target)}` changed while it was being written; nothing was written.",
                details={
                    "detail": type(exc).__name__,
                    "observation": _tool_observation(
                        intent="machine.write_file",
                        tool_surface="machine",
                        ok=False,
                        status="destination_changed",
                    ),
                },
            )
    elif reviewed_destination is not None:
        # A reviewed destination is written inside its pinned parent directory, with its reviewed bytes
        # re-read there just before the rename (`pinned_atomic_write_text`).
        from core.execution.artifacts import DestinationChangedError, ReviewedBaseChangedError, pinned_atomic_write_text

        try:
            pinned_atomic_write_text(target, content, expected_prior_sha256=str(reviewed_destination.get("prior_sha256") or ""))
        except ReviewedBaseChangedError as exc:
            return _reviewed_destination_result(
                "machine.write_file", surface="machine", status="stale_base", label=_home_relative_label(target),
                reason="changed while it was being written", detail=str(exc),
            )
        except DestinationChangedError as exc:
            return _reviewed_destination_result(
                "machine.write_file", surface="machine", status="destination_changed", label=_home_relative_label(target),
                reason="changed while it was being written", detail=str(exc),
            )
    else:
        target.write_text(content, encoding="utf-8")
    action = "updated" if already_present else "created"
    status = "updated" if already_present else "executed"
    line_count = len(content.splitlines()) if content else 0
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status=status,
        response_text=(
            f"Updated file `{_home_relative_label(target)}`."
            if already_present
            else f"Created file `{_home_relative_label(target)}`."
        ),
        details={
            "path": _home_relative_label(target),
            "line_count": line_count,
            "action": action,
            "observation": _tool_observation(
                intent="machine.write_file",
                tool_surface="machine",
                ok=True,
                status=status,
                path=_home_relative_label(target),
                line_count=line_count,
                action=action,
            ),
        },
    )


def _list_tree(arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    payload = list_tree_workspace(arguments, workspace_root=workspace_root)
    details = dict(payload.get("details") or {})
    details["observation"] = _tool_observation(
        intent="workspace.list_tree",
        tool_surface="workspace",
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        path=str(details.get("path") or "").strip(),
        entries=list(details.get("entries") or []),
        truncated=bool(details.get("truncated", False)),
    )
    return _result_from_payload(
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        response_text=str(payload.get("response_text") or ""),
        details=details,
    )


def _search_text(arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    query = str(arguments.get("query") or "").strip()
    if not query:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_arguments",
            response_text="workspace.search_text needs a non-empty `query`.",
            details={
                "observation": _tool_observation(
                    intent="workspace.search_text",
                    tool_surface="workspace",
                    ok=False,
                    status="invalid_arguments",
                ),
            },
        )
    try:
        target = _resolve_workspace_path(arguments.get("path"), workspace_root=workspace_root)
    except ValueError as exc:
        raw_path = str(arguments.get("path") or "").strip()
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="scope_violation",
            response_text=str(exc),
            details={
                "path": raw_path,
                "observation": _tool_observation(
                    intent="workspace.search_text",
                    tool_surface="workspace",
                    ok=False,
                    status="scope_violation",
                    path=raw_path,
                ),
            },
        )
    limit = max(1, min(int(arguments.get("limit") or 50), _SEARCH_TEXT_CEILING))
    glob_pattern = str(arguments.get("glob") or "**/*").strip() or "**/*"
    matches: list[str] = []
    match_rows: list[dict[str, Any]] = []
    read_errors: list[str] = []
    lowered = query.lower()
    scan_limit = workspace_scan_limit(arguments)
    scan, scan_truncated = _iter_workspace_files(target, workspace_root=workspace_root, glob_pattern=glob_pattern, limit=scan_limit)
    # Two independent ways this answer can be partial, and only one of them used to be reported.
    # `scan_truncated` is the file-scan budget, which is None by default and therefore almost never
    # fires. Hitting the MATCH limit set nothing at all: status stayed "executed", truncated stayed
    # False, and the reply read as a complete answer. Because the walk is ordered, the first files
    # consume the whole budget, so the rows are an alphabetical prefix rather than a sample — a
    # search for a common symbol returned every hit from `AGENTS.md` and none from the 733 files
    # under `core/`. The conclusion that silently authorises is "this symbol has no other callers".
    match_limit_reached = False
    for path in scan:
        # A single read, not `_is_probably_text()` followed by a separate `path.read_text()`:
        # `_is_probably_text` does its OWN read internally and swallows any exception into a bare
        # `False` ("not text"), so a permission-denied file used to be silently folded into "binary,
        # skip it" before this function's own read attempt -- and its error -- was ever reached. A
        # file that could not be read at all is NOT the same fact as "this file has no match":
        # silently skipping it used to make a scan where every file failed to open indistinguishable
        # from one that read every file cleanly and found nothing, both reporting a confident
        # `no_results` with ok=True.
        try:
            raw_bytes = path.read_bytes()
        except Exception:
            read_errors.append(_relative_path(path, workspace_root=workspace_root))
            continue
        if b"\x00" in raw_bytes[:4096]:
            continue  # genuinely binary, not a read failure -- same sniff `is_probably_text` uses
        try:
            lines = raw_bytes.decode("utf-8", errors="replace").splitlines()
        except Exception:
            read_errors.append(_relative_path(path, workspace_root=workspace_root))
            continue
        for index, line in enumerate(lines, start=1):
            if lowered not in line.lower():
                continue
            relative = _relative_path(path, workspace_root=workspace_root)
            snippet = line.strip()[:220]
            matches.append(f"- {relative}:{index} {snippet}")
            match_rows.append({"path": relative, "line": index, "snippet": snippet})
            if len(matches) >= limit:
                match_limit_reached = True
                break
        if len(matches) >= limit:
            match_limit_reached = True
            break
    truncated = bool(scan_truncated or match_limit_reached)
    if not matches:
        if read_errors:
            # Cannot claim a complete negative when part of the scan never actually happened.
            return RuntimeExecutionResult(
                handled=True,
                ok=False,
                status="search_incomplete",
                response_text=(
                    f'Could not confirm "{query}" has no matches: {len(read_errors)} file(s) could '
                    "not be read during the scan, so this is not a complete search. Unreadable: "
                    + ", ".join(read_errors[:10])
                    + ("…" if len(read_errors) > 10 else "")
                ),
                details={
                    "query": query,
                    "matches": [],
                    "read_errors": read_errors,
                    "truncated": truncated,
                    "scan_limit": scan_limit,
                    "observation": _tool_observation(
                        intent="workspace.search_text",
                        tool_surface="workspace",
                        ok=False,
                        status="search_incomplete",
                        query=query,
                        matches=[],
                        match_count=0,
                        read_errors=read_errors,
                        truncated=truncated,
                    ),
                },
            )
        status = "truncated_no_results" if truncated else "no_results"
        return RuntimeExecutionResult(
            handled=True,
            ok=True,
            status=status,
            response_text=(
                f'No text matches for "{query}" were found in the workspace.'
                + (f" The eligible-file scan was truncated at {scan_limit} files, so this is not a complete negative result." if truncated else "")
            ),
            details={
                "query": query,
                "matches": [],
                "truncated": truncated,
                "scan_limit": scan_limit,
                "observation": _tool_observation(
                    intent="workspace.search_text",
                    tool_surface="workspace",
                    ok=True,
                    status=status,
                    query=query,
                    matches=[],
                    match_count=0,
                    truncated=truncated,
                ),
            },
        )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="truncated" if truncated else "executed",
        response_text=(
            f'Search matches for "{query}":\n' + "\n".join(matches)
            + (
                f"\n\nTRUNCATED at the {limit}-match limit. The walk is ordered, so these are the "
                "FIRST matches found, not a sample of all of them — files later in the walk were "
                "never reached. This cannot support any conclusion that something has no other "
                "occurrences (for example that a symbol has no other callers). Re-run with a "
                "higher `limit` or a narrower `path` before concluding anything is absent."
                if match_limit_reached
                else ""
            )
            + (
                f"\n\nThe eligible-file scan was truncated at {scan_limit} files."
                if scan_truncated
                else ""
            )
        ),
        details={
            "query": query,
            "match_count": len(match_rows),
            "matches": match_rows,
            "truncated": truncated,
            "match_limit_reached": match_limit_reached,
            "scan_truncated": bool(scan_truncated),
            "match_limit": limit,
            "scan_limit": scan_limit,
            "observation": _tool_observation(
                intent="workspace.search_text",
                tool_surface="workspace",
                ok=True,
                status="truncated" if truncated else "executed",
                query=query,
                match_count=len(match_rows),
                matches=match_rows,
                truncated=truncated,
            ),
        },
    )


def _symbol_search(arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    payload = symbol_search_workspace(arguments, workspace_root=workspace_root)
    details = dict(payload.get("details") or {})
    details["observation"] = _tool_observation(
        intent="workspace.symbol_search",
        tool_surface="workspace",
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        symbol=str(details.get("symbol") or "").strip(),
        match_count=int(details.get("match_count") or len(list(details.get("matches") or []))),
        matches=list(details.get("matches") or []),
        truncated=bool(details.get("truncated", False)),
    )
    return _result_from_payload(
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        response_text=str(payload.get("response_text") or ""),
        details=details,
    )


def _nearby_workspace_matches(name: str, *, workspace_root: Path, limit: int = 5) -> list[str]:
    """Where else in the workspace a file of this NAME lives.

    `_read_file` stats exactly one path. Reporting that single miss as "does not exist" is a claim
    about the whole tree the tool never looked at — measured live, the runtime said
    "File vool_agent.py does not exist" while the file sat at `apps/vool_agent.py`, one directory
    down. A bounded rglob turns a false denial into a useful answer.
    """
    stem = str(name or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
    if not stem:
        return []
    found: list[str] = []
    try:
        for candidate in workspace_root.rglob(stem):
            if not candidate.is_file():
                continue
            parts = {part.lower() for part in candidate.parts}
            if parts & {".git", "node_modules", "__pycache__", "generated", "site-packages"}:
                continue
            found.append(_relative_path(candidate, workspace_root=workspace_root))
            if len(found) >= limit:
                break
    except Exception:
        return []
    return found


def _safe_root_read_outside_workspace(
    arguments: dict[str, Any], *, workspace_root: Path, source_context: dict[str, Any] | None,
) -> RuntimeExecutionResult | None:
    """A workspace read of a file that lies outside the workspace but inside a safe local folder is the safe-root reader's.

    Both readers are read-only with no approval, behind the same read switch. The workspace reader is confined to the
    project, so a file in ~/Downloads named by its full path was refused as "outside my current workspace" while
    machine.read_file reads it. Real app, 0.8.0 (qwen3:8b, Dec 7): an imported skill's turns picked workspace.read_file
    for ~/Downloads/... and stopped there, and the same file read fine on the turns no skill took.

    Returns None, so the workspace reader runs as before, when the path is inside the workspace, when it names no
    existing regular file, when the safe-root reader would refuse it (outside the safe roots, protected state), or when
    this turn may not use the safe-root reader (a remote turn without that right)."""

    raw = str(arguments.get("path") or "").strip()
    if not raw:
        return None
    try:
        _resolve_workspace_path(raw, workspace_root=workspace_root)
        return None  # inside the workspace: its own reader
    except ValueError:
        pass
    except Exception:
        return None
    project_root = _bound_project_root(source_context)
    try:
        target = _in_bound_folder(raw, project_root) or _resolve_machine_directory(raw)
    except Exception:
        return None  # the safe-root reader would refuse it too: the workspace reader's refusal stands
    try:
        if not target.is_file():
            return None
    except OSError:
        return None
    from core.request_trust import remote_turn_tool_refusal

    if remote_turn_tool_refusal("machine.read_file", source_context):
        return None
    return _read_machine_file(arguments, project_root=project_root)


def _read_file(
    arguments: dict[str, Any], *, workspace_root: Path, byte_budget: int | None = None,
) -> RuntimeExecutionResult:
    try:
        target = _resolve_workspace_path(arguments.get("path"), workspace_root=workspace_root)
    except ValueError as exc:
        # A workspace-escape (traversal, absolute path outside the project, a symlink that now
        # points outside it) used to propagate past this function entirely and get caught by the
        # dispatcher's generic `except Exception`, which reports status="error" -- indistinguishable
        # from any other unexpected failure. A scope violation is not an unexpected failure, it is a
        # specific, expected refusal, and callers need a status they can branch on for it.
        raw_path = str(arguments.get("path") or "").strip()
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="scope_violation",
            response_text=str(exc),
            details={
                "path": raw_path,
                "observation": _tool_observation(
                    intent="workspace.read_file",
                    tool_surface="workspace",
                    ok=False,
                    status="scope_violation",
                    path=raw_path,
                ),
            },
        )
    if target.exists() and not target.is_file():
        # A directory (or another non-regular type: fifo, device, socket) is not "no file here" --
        # something IS there, it is just not a file this tool can read. Folding this into
        # not_found told a caller who passed a directory by mistake that nothing existed at all.
        shown = _relative_path(target, workspace_root=workspace_root)
        kind = "directory" if target.is_dir() else "non-regular file"
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_target_type",
            response_text=f"`{shown}` is a {kind}, not a file I can read.",
            details={
                "path": shown,
                "target_type": kind,
                "observation": _tool_observation(
                    intent="workspace.read_file",
                    tool_surface="workspace",
                    ok=False,
                    status="invalid_target_type",
                    path=shown,
                    target_type=kind,
                ),
            },
        )
    if not target.exists():
        shown = _relative_path(target, workspace_root=workspace_root)
        elsewhere = _nearby_workspace_matches(
            str(arguments.get("path") or ""), workspace_root=workspace_root
        )
        if elsewhere:
            miss_text = (
                f"There is no file at `{shown}`, but that name exists elsewhere in this project:\n"
                + "\n".join(f"- {path}" for path in elsewhere)
            )
        else:
            miss_text = (
                f"There is no file at `{shown}`, and no file of that name elsewhere in this "
                "project. If it may be outside the project folder, ask me to search your Desktop, "
                "Downloads and Documents for it."
            )
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_found",
            response_text=miss_text,
            details={
                "path": _relative_path(target, workspace_root=workspace_root),
                "observation": _tool_observation(
                    intent="workspace.read_file",
                    tool_surface="workspace",
                    ok=False,
                    status="not_found",
                    path=_relative_path(target, workspace_root=workspace_root),
                ),
            },
        )
    # Automatic context reads supply a byte budget. Enforce it on the actual
    # read, before the text probe, which otherwise reads the entire file.
    raw_bytes = None
    if byte_budget is not None:
        byte_budget = max(1, int(byte_budget))
        with target.open("rb") as stream:
            raw_bytes = stream.read(byte_budget + 1)
        if len(raw_bytes) > byte_budget:
            from core.i18n.turn_locale import turn_text

            shown = _relative_path(target, workspace_root=workspace_root)
            return RuntimeExecutionResult(
                handled=True, ok=False, status="too_large",
                response_text=turn_text("chatimport.problem.too_large", "This is too large to read safely."),
                details={
                    "path": shown, "max_bytes": byte_budget,
                    "observation": _tool_observation(
                        intent="workspace.read_file", tool_surface="workspace", ok=False,
                        status="too_large", path=shown, max_bytes=byte_budget,
                    ),
                },
            )
    if _is_pdf(target):
        return _pdf_is_read_by_its_own_reader(
            _relative_path(target, workspace_root=workspace_root), intent="workspace.read_file", tool_surface="workspace",
        )
    readable = _bytes_look_like_text(raw_bytes) if raw_bytes is not None else _is_probably_text(target)
    if not readable:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="binary_file",
            response_text=f"File `{_relative_path(target, workspace_root=workspace_root)}` does not look like readable text.",
            details={
                "path": _relative_path(target, workspace_root=workspace_root),
                "observation": _tool_observation(
                    intent="workspace.read_file",
                    tool_surface="workspace",
                    ok=False,
                    status="binary_file",
                    path=_relative_path(target, workspace_root=workspace_root),
                ),
            },
        )
    start_line = max(1, int(arguments.get("start_line") or 1))
    max_lines = max(1, min(int(arguments.get("max_lines") or _READ_FILE_DEFAULT_LINES), _READ_FILE_CEILING))
    verbatim = bool(arguments.get("verbatim", False))
    if raw_bytes is None:
        raw_bytes = target.read_bytes()
    try:
        full_text = raw_bytes.decode("utf-8")
        decode_lossy = False
    except UnicodeDecodeError:
        # Not valid UTF-8 (Latin-1, another 8-bit encoding, or genuinely corrupt bytes). The old
        # unconditional `errors="replace"` silently swapped every undecodable byte for U+FFFD with
        # no signal anything was lost -- a caller reading `caf<FFFD> r<FFFD>sum<FFFD>` had no way to
        # tell that from a file that actually contains the replacement character. Declaring the
        # fallback is the fix asked for here, not building real encoding detection: this file's
        # actual encoding is still unknown, only that UTF-8 wasn't it.
        full_text = raw_bytes.decode("utf-8", errors="replace")
        decode_lossy = True
    # Hashed over the WHOLE file, not the shown slice: this is what a caller diffs its own belief
    # against, and what write_file/replace_in_file's `expected_hash` precondition compares to. A
    # slice-scoped hash would change every time the caller paged to a different `start_line` for the
    # exact same on-disk file, which is not "current content identity", it's "current view identity".
    content_hash = content_sha256(full_text)
    content = full_text.splitlines()
    chunk = content[start_line - 1 : start_line - 1 + max_lines]
    # The whole file is already in `content`; the slice only decides what to SHOW, so a low ceiling
    # saves no I/O. Without `total_lines` a 160-line file and a 4,620-line file produced identical
    # envelopes, and a model that had seen 3.5% of a module could not tell — which is how a reader
    # concludes "this file has no error handling". A stated total turns an invisible amputation
    # into a paginate-and-continue.
    total_lines = len(content)
    truncated = (start_line - 1 + len(chunk)) < total_lines
    decode_lossy_note = (
        "Note: this file is not valid UTF-8. Undecodable byte(s) were replaced with the U+FFFD "
        "placeholder character below, so the exact original bytes are not shown.\n\n"
        if decode_lossy
        else ""
    )
    if not chunk:
        return RuntimeExecutionResult(
            handled=True,
            ok=True,
            status="empty_slice",
            response_text=decode_lossy_note + f"File `{_relative_path(target, workspace_root=workspace_root)}` has no lines in that range.",
            details={
                "path": _relative_path(target, workspace_root=workspace_root),
                "start_line": start_line,
                "line_count": 0,
                "lines": [],
                "hash": content_hash,
                "decode_lossy": decode_lossy,
                "observation": _tool_observation(
                    intent="workspace.read_file",
                    tool_surface="workspace",
                    ok=True,
                    status="empty_slice",
                    path=_relative_path(target, workspace_root=workspace_root),
                    start_line=start_line,
                    line_count=0,
                    lines=[],
                    hash=content_hash,
                    decode_lossy=decode_lossy,
                ),
            },
        )
    numbered = [f"{start_line + offset}: {line}" for offset, line in enumerate(chunk)]
    line_rows = [
        {"line_number": start_line + offset, "text": line}
        for offset, line in enumerate(chunk)
    ]
    rendered_body = "\n".join(chunk) if verbatim else "\n".join(numbered)
    # Even a verbatim read says so, because verbatim is what the audit uses and a silent
    # partial read is exactly what makes an audit confident about code it never saw.
    tail_note = (
        f"\n\n…lines {start_line + len(chunk)}-{total_lines} not shown "
        f"({total_lines} lines in total). This is a fragment; it cannot support any conclusion "
        f"about what the file does NOT contain. Re-read from line {start_line + len(chunk)} to continue."
        if truncated
        else ""
    )
    response_text = decode_lossy_note + (
        rendered_body
        if verbatim
        else f"File `{_relative_path(target, workspace_root=workspace_root)}`:\n" + rendered_body
    ) + tail_note
    from core.disclosure.sources import register as register_disclosure_source

    register_disclosure_source(response_text, kind="folder", source=str(target.resolve()))
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="truncated" if truncated else "executed",
        response_text=response_text,
        details={
            "path": _relative_path(target, workspace_root=workspace_root),
            "start_line": start_line,
            "line_count": len(chunk),
            "total_lines": total_lines,
            "truncated": truncated,
            "lines": line_rows,
            "verbatim": verbatim,
            "hash": content_hash,
            "decode_lossy": decode_lossy,
            "observation": _tool_observation(
                intent="workspace.read_file",
                tool_surface="workspace",
                ok=True,
                status="truncated" if truncated else "executed",
                path=_relative_path(target, workspace_root=workspace_root),
                start_line=start_line,
                line_count=len(chunk),
                total_lines=total_lines,
                truncated=truncated,
                lines=line_rows,
                verbatim=verbatim,
                hash=content_hash,
                decode_lossy=decode_lossy,
            ),
        },
    )


def _ensure_directory(
    arguments: dict[str, Any], *, workspace_root: Path, reviewed_destination: dict[str, Any] | None = None
) -> RuntimeExecutionResult:
    if not policy_engine.get("filesystem.allow_write_workspace", False):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text="Workspace writes are disabled by policy.",
            details={
                "observation": _tool_observation(
                    intent="workspace.ensure_directory",
                    tool_surface="workspace",
                    ok=False,
                    status="disabled",
                ),
            },
        )
    target = _resolve_workspace_path(arguments.get("path"), workspace_root=workspace_root, write=True)
    relative_path = _relative_path(target, workspace_root=workspace_root)
    refusal = _reviewed_destination_refusal(
        "workspace.ensure_directory", surface="workspace", record=reviewed_destination, target=target, label=relative_path,
    )
    if refusal is not None:
        return refusal
    already_present = target.exists()
    target.mkdir(parents=True, exist_ok=True)
    status = "already_exists" if already_present else "executed"
    action = "confirmed" if already_present else "created"
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status=status,
        response_text=(
            f"Directory `{relative_path}` already existed."
            if already_present
            else f"Created directory `{relative_path}`."
        ),
        details={
            "path": relative_path,
            "action": action,
            "already_present": already_present,
            "observation": _tool_observation(
                intent="workspace.ensure_directory",
                tool_surface="workspace",
                ok=True,
                status=status,
                path=relative_path,
                action=action,
                already_present=already_present,
            ),
        },
    )


def _write_file(
    arguments: dict[str, Any],
    *,
    workspace_root: Path,
    session_id: str,
    reviewed_destination: dict[str, Any] | None = None,
) -> RuntimeExecutionResult:
    if not policy_engine.get("filesystem.allow_write_workspace", False):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text="Workspace writes are disabled by policy.",
            details={
                "observation": _tool_observation(
                    intent="workspace.write_file",
                    tool_surface="workspace",
                    ok=False,
                    status="disabled",
                ),
            },
        )
    target = _resolve_workspace_path(arguments.get("path"), workspace_root=workspace_root, write=True)
    content = str(arguments.get("content") or "")
    existed = target.exists()
    previous_mtime_ns = int(target.stat().st_mtime_ns) if existed and target.is_file() else 0
    previous = target.read_bytes().decode("utf-8", errors="replace") if existed else ""
    previous_hash = content_sha256(previous) if existed else ""
    # Captured BEFORE the write specifically so a rollback can restore the exact pre-mutation mode
    # later, even if something else re-chmods the file (without touching its content) in between
    # the mutation and the rollback -- see rollback_last_workspace_mutation's explicit re-apply.
    previous_mode = (target.stat().st_mode & 0o7777) if existed and target.is_file() else None
    relative_path = _relative_path(target, workspace_root=workspace_root)
    # Optimistic-concurrency precondition: a caller that read the file (or created its plan) before
    # some OTHER writer touched it is working from a stale belief about what's on disk. Without this,
    # `write_file` always wins the race silently, overwriting whatever changed in between with no
    # sign anything was lost. `expected_hash` is optional and omitted entirely by callers that never
    # read the file first (e.g. a brand-new file), so this changes nothing for the common case.
    expected_hash = _claimed_content_hash(arguments)
    if expected_hash and expected_hash != previous_hash:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="stale_base",
            response_text=(
                f"`{relative_path}` has changed since you last read it "
                f"(expected hash `{expected_hash[:12]}…`, found `{(previous_hash or '(no file)')[:12]}…`). "
                "Re-read the file before writing it again, or omit `expected_hash` to overwrite anyway."
            ),
            details={
                "path": relative_path,
                "expected_hash": expected_hash,
                "current_hash": previous_hash,
                "observation": _tool_observation(
                    intent="workspace.write_file",
                    tool_surface="workspace",
                    ok=False,
                    status="stale_base",
                    path=relative_path,
                    expected_hash=expected_hash,
                    current_hash=previous_hash,
                ),
            },
        )
    refusal = _reviewed_destination_refusal(
        "workspace.write_file", surface="workspace", record=reviewed_destination,
        target=target, label=relative_path,
    )
    if refusal is not None:
        return refusal
    if reviewed_destination is not None:
        # A reviewed destination is written inside its pinned parent directory, with its reviewed bytes
        # re-read there just before the rename (`pinned_atomic_write_text`).
        from core.execution.artifacts import DestinationChangedError, ReviewedBaseChangedError, pinned_atomic_write_text

        try:
            pinned_atomic_write_text(target, content, expected_prior_sha256=str(reviewed_destination.get("prior_sha256") or ""))
        except ReviewedBaseChangedError as exc:
            return _reviewed_destination_result(
                "workspace.write_file", surface="workspace", status="stale_base", label=relative_path,
                reason="changed while it was being written", detail=str(exc),
            )
        except DestinationChangedError as exc:
            return _reviewed_destination_result(
                "workspace.write_file", surface="workspace", status="destination_changed", label=relative_path,
                reason="changed while it was being written", detail=str(exc),
            )
    else:
        atomic_write_text(target, content)
    force_fresh_source_timestamp(target, minimum_mtime_ns=previous_mtime_ns)
    after_hash = content_sha256(content)
    # `atomic_write_text` guarantees the target exists with the right mode once it returns without
    # raising -- this stat is defensive against nothing more than a test double that mocks the
    # write itself without honoring that contract; never fatal on its own account.
    try:
        after_mode = target.stat().st_mode & 0o7777
    except OSError:
        after_mode = None
    line_count = len(content.splitlines()) or (1 if content else 0)
    diff_artifact = build_file_diff_artifact(
        path=relative_path,
        action="updated" if existed else "created",
        before=previous,
        after=content,
        extra={"line_count": line_count},
    )
    mutation_record = record_workspace_mutation(
        session_id=session_id,
        workspace_root=workspace_root,
        intent="workspace.write_file",
        changes=[
            {
                "path": relative_path,
                "action": "updated" if existed else "created",
                "existed_before": existed,
                "existed_after": True,
                "before_text": previous,
                "after_text": content,
                "before_mode": previous_mode,
            }
        ],
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text=(
            f"{'Updated' if existed else 'Created'} file `{relative_path}` "
            f"with {line_count} lines."
        ),
        details={
            "path": relative_path,
            "line_count": line_count,
            "action": "updated" if existed else "created",
            "before_hash": previous_hash,
            "after_hash": after_hash,
            "before_mode": previous_mode,
            "after_mode": after_mode,
            "artifacts": [diff_artifact],
            "mutation_record": {
                "mutation_id": str(mutation_record.get("mutation_id") or "").strip(),
                "session_key": str(mutation_record.get("session_key") or "").strip(),
            },
            "observation": _tool_observation(
                intent="workspace.write_file",
                tool_surface="workspace",
                ok=True,
                status="executed",
                path=relative_path,
                line_count=line_count,
                action="updated" if existed else "created",
                before_hash=previous_hash,
                after_hash=after_hash,
                before_mode=previous_mode,
                after_mode=after_mode,
                diff_preview=str(diff_artifact.get("diff_preview") or ""),
            ),
        },
    )


_CONTENT_HASH_RE = re.compile(r"[0-9a-fA-F]{64}")


def _claimed_content_hash(arguments: dict[str, Any]) -> str:
    """The prior-content hash a write claims to replace, or "" when the argument is not a hash at all.

    `expected_hash` is the sha256 a read returned (core.execution.artifacts.content_sha256: 64 hex characters).
    A local model fills an optional argument from its description: on the app from source (qwen3:8b,
    2026-11-22) "Sukurk failą kelione.txt ir įrašyk į jį ..." proposed write_file with `expected_hash: "sha256"`,
    the person allowed it, and the write was refused as `stale_base` against a file that did not exist. A value no
    read can return holds no belief about the file, so it is what it says it is not: no hash. An overwrite of an
    existing file still asks for approval at the gate, as without the argument."""
    value = str(arguments.get("expected_hash") or "").strip()
    return value if _CONTENT_HASH_RE.fullmatch(value) else ""


def _replace_in_file(
    arguments: dict[str, Any],
    *,
    workspace_root: Path,
    session_id: str,
    reviewed_destination: dict[str, Any] | None = None,
) -> RuntimeExecutionResult:
    if not policy_engine.get("filesystem.allow_write_workspace", False):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text="Workspace writes are disabled by policy.",
            details={
                "observation": _tool_observation(
                    intent="workspace.replace_in_file",
                    tool_surface="workspace",
                    ok=False,
                    status="disabled",
                ),
            },
        )
    target = _resolve_workspace_path(arguments.get("path"), workspace_root=workspace_root, write=True)
    if not target.exists() or not target.is_file():
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="not_found",
            response_text=f"File `{_relative_path(target, workspace_root=workspace_root)}` does not exist.",
            details={
                "path": _relative_path(target, workspace_root=workspace_root),
                "observation": _tool_observation(
                    intent="workspace.replace_in_file",
                    tool_surface="workspace",
                    ok=False,
                    status="not_found",
                    path=_relative_path(target, workspace_root=workspace_root),
                ),
            },
        )
    old_text = str(arguments.get("old_text") or "")
    new_text = str(arguments.get("new_text") or "")
    replace_all = bool(arguments.get("replace_all", False))
    if not old_text:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_arguments",
            response_text="workspace.replace_in_file needs non-empty `old_text`.",
            details={
                "path": _relative_path(target, workspace_root=workspace_root),
                "observation": _tool_observation(
                    intent="workspace.replace_in_file",
                    tool_surface="workspace",
                    ok=False,
                    status="invalid_arguments",
                    path=_relative_path(target, workspace_root=workspace_root),
                ),
            },
        )
    content = target.read_bytes().decode("utf-8", errors="replace")
    previous_mtime_ns = int(target.stat().st_mtime_ns)
    previous_mode = target.stat().st_mode & 0o7777
    relative_path = _relative_path(target, workspace_root=workspace_root)
    previous_hash = content_sha256(content)
    expected_hash = _claimed_content_hash(arguments)
    if expected_hash and expected_hash != previous_hash:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="stale_base",
            response_text=(
                f"`{relative_path}` has changed since you last read it "
                f"(expected hash `{expected_hash[:12]}…`, found `{previous_hash[:12]}…`). "
                "Re-read the file before editing it again."
            ),
            details={
                "path": relative_path,
                "expected_hash": expected_hash,
                "current_hash": previous_hash,
                "observation": _tool_observation(
                    intent="workspace.replace_in_file",
                    tool_surface="workspace",
                    ok=False,
                    status="stale_base",
                    path=relative_path,
                    expected_hash=expected_hash,
                    current_hash=previous_hash,
                ),
            },
        )
    occurrences = content.count(old_text)
    if occurrences <= 0:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="no_match",
            response_text=f"`old_text` was not found in `{relative_path}`.",
            details={
                "path": relative_path,
                "replacements": 0,
                "observation": _tool_observation(
                    intent="workspace.replace_in_file",
                    tool_surface="workspace",
                    ok=False,
                    status="no_match",
                    path=relative_path,
                    replacements=0,
                ),
            },
        )
    # `old_text` matching more than once is ambiguous, not a green light to guess: silently taking
    # "the first occurrence" (the previous behavior) can edit the WRONG one of several identical
    # blocks with no signal to the caller that anything was ambiguous. `replace_all=true` is the
    # explicit opt-in for "yes, all of them" — anything else with more than one match must refuse
    # and ask for more disambiguating context, the same distinction CORE INVARIANT 5 requires of
    # `apply_unified_diff`'s patch engines.
    if occurrences > 1 and not replace_all:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="ambiguous_match",
            response_text=(
                f"`old_text` matches {occurrences} locations in `{relative_path}`. Include more "
                "surrounding context to select exactly one, or pass `replace_all: true` to replace "
                "every occurrence."
            ),
            details={
                "path": relative_path,
                "replacements": 0,
                "match_count": occurrences,
                "observation": _tool_observation(
                    intent="workspace.replace_in_file",
                    tool_surface="workspace",
                    ok=False,
                    status="ambiguous_match",
                    path=relative_path,
                    replacements=0,
                    match_count=occurrences,
                ),
            },
        )
    if replace_all:
        updated = content.replace(old_text, new_text)
        replaced = occurrences
    else:
        updated = content.replace(old_text, new_text, 1)
        replaced = 1
    refusal = _reviewed_destination_refusal(
        "workspace.replace_in_file", surface="workspace", record=reviewed_destination,
        target=target, label=relative_path,
    )
    if refusal is not None:
        return refusal
    if reviewed_destination is not None:
        # A reviewed destination is written inside its pinned parent directory, with its reviewed bytes
        # re-read there just before the rename (`pinned_atomic_write_text`).
        from core.execution.artifacts import DestinationChangedError, ReviewedBaseChangedError, pinned_atomic_write_text

        try:
            pinned_atomic_write_text(target, updated, expected_prior_sha256=str(reviewed_destination.get("prior_sha256") or ""))
        except ReviewedBaseChangedError as exc:
            return _reviewed_destination_result(
                "workspace.replace_in_file", surface="workspace", status="stale_base", label=relative_path,
                reason="changed while it was being written", detail=str(exc),
            )
        except DestinationChangedError as exc:
            return _reviewed_destination_result(
                "workspace.replace_in_file", surface="workspace", status="destination_changed", label=relative_path,
                reason="changed while it was being written", detail=str(exc),
            )
    else:
        atomic_write_text(target, updated)
    force_fresh_source_timestamp(target, minimum_mtime_ns=previous_mtime_ns)
    after_hash = content_sha256(updated)
    try:
        after_mode = target.stat().st_mode & 0o7777
    except OSError:
        after_mode = None
    diff_artifact = build_file_diff_artifact(
        path=relative_path,
        action="replaced",
        before=content,
        after=updated,
        extra={
            "replacements": replaced,
            "old_text_preview": _truncate(old_text, limit=180),
            "new_text_preview": _truncate(new_text, limit=180),
        },
    )
    mutation_record = record_workspace_mutation(
        session_id=session_id,
        workspace_root=workspace_root,
        intent="workspace.replace_in_file",
        changes=[
            {
                "path": relative_path,
                "action": "replaced",
                "existed_before": True,
                "existed_after": True,
                "before_text": content,
                "after_text": updated,
                "before_mode": previous_mode,
            }
        ],
    )
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text=(
            f"Applied {replaced} replacement{'s' if replaced != 1 else ''} in "
            f"`{relative_path}`."
        ),
        details={
            "path": relative_path,
            "replacements": replaced,
            "before_hash": previous_hash,
            "after_hash": after_hash,
            "before_mode": previous_mode,
            "after_mode": after_mode,
            "artifacts": [diff_artifact],
            "mutation_record": {
                "mutation_id": str(mutation_record.get("mutation_id") or "").strip(),
                "session_key": str(mutation_record.get("session_key") or "").strip(),
            },
            "observation": _tool_observation(
                intent="workspace.replace_in_file",
                tool_surface="workspace",
                ok=True,
                status="executed",
                path=relative_path,
                replacements=replaced,
                before_hash=previous_hash,
                after_hash=after_hash,
                before_mode=previous_mode,
                after_mode=after_mode,
                diff_preview=str(diff_artifact.get("diff_preview") or ""),
            ),
        },
    )


def _apply_unified_diff(
    arguments: dict[str, Any],
    *,
    workspace_root: Path,
    session_id: str,
    reviewed_destinations: list[dict[str, Any]] | None = None,
) -> RuntimeExecutionResult:
    if not policy_engine.get("filesystem.allow_write_workspace", False):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="disabled",
            response_text="Workspace writes are disabled by policy.",
            details={
                "observation": _tool_observation(
                    intent="workspace.apply_unified_diff",
                    tool_surface="workspace",
                    ok=False,
                    status="disabled",
                ),
            },
        )
    payload = apply_unified_diff_workspace(
        arguments, workspace_root=workspace_root, session_id=session_id, reviewed_destinations=reviewed_destinations
    )
    details = dict(payload.get("details") or {})
    details["observation"] = _tool_observation(
        intent="workspace.apply_unified_diff",
        tool_surface="workspace",
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        paths=list(details.get("paths") or []),
        engine=str(details.get("engine") or ""),
    )
    return _result_from_payload(
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        response_text=str(payload.get("response_text") or ""),
        details=details,
    )


def _git_status(arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    payload = git_status_workspace(arguments, workspace_root=workspace_root)
    details = dict(payload.get("details") or {})
    details["observation"] = _tool_observation(
        intent="workspace.git_status",
        tool_surface="workspace",
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        cwd=str(details.get("cwd") or ""),
        stdout=str(details.get("stdout") or ""),
        stderr=str(details.get("stderr") or ""),
        returncode=int(details.get("returncode") or 0),
    )
    return _result_from_payload(
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        response_text=str(payload.get("response_text") or ""),
        details=details,
    )


def _git_diff(arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    payload = git_diff_workspace(arguments, workspace_root=workspace_root)
    details = dict(payload.get("details") or {})
    details["observation"] = _tool_observation(
        intent="workspace.git_diff",
        tool_surface="workspace",
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        cwd=str(details.get("cwd") or ""),
        stdout=str(details.get("stdout") or ""),
        stderr=str(details.get("stderr") or ""),
        returncode=int(details.get("returncode") or 0),
    )
    return _result_from_payload(
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        response_text=str(payload.get("response_text") or ""),
        details=details,
    )


def _git_summary(arguments: dict[str, Any], *, workspace_root: Path) -> RuntimeExecutionResult:
    payload = git_summary_workspace(arguments, workspace_root=workspace_root)
    details = dict(payload.get("details") or {})
    details["observation"] = _tool_observation(
        intent="workspace.git_summary",
        tool_surface="workspace",
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        cwd=str(details.get("cwd") or ""),
        branch=str(details.get("branch") or ""),
        commit=str(details.get("commit") or ""),
        dirty=bool(details.get("dirty", False)),
        local_branch_count=int(details.get("local_branch_count") or 0),
        remote_branch_count=int(details.get("remote_branch_count") or 0),
        total_branch_count=int(details.get("total_branch_count") or 0),
        today_date=str(details.get("today_date") or ""),
        today_commit_count=int(details.get("today_commit_count") or 0),
        yesterday_date=str(details.get("yesterday_date") or ""),
        yesterday_commit_count=int(details.get("yesterday_commit_count") or 0),
        recent_commits=[dict(item) for item in list(details.get("recent_commits") or []) if isinstance(item, dict)],
        commit_count_scope=str(details.get("commit_count_scope") or ""),
        timezone_label=str(details.get("timezone_label") or ""),
    )
    return _result_from_payload(
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        response_text=str(payload.get("response_text") or ""),
        details=details,
    )


def _rollback_last_change(
    arguments: dict[str, Any],
    *,
    workspace_root: Path,
    session_id: str,
    source_context: dict[str, Any] | None = None,
) -> RuntimeExecutionResult:
    del arguments
    # Blackbox turn rollback. The directive lives in the SERVER-BUILT source context, never in the
    # model's arguments (this intent's schema is empty, so any argument is rejected upstream as
    # invalid_arguments). Without a directive this stays the legacy last-mutation rollback.
    from core.blackbox.authority import directive_from_context

    directive = directive_from_context(source_context)
    if directive is not None:
        from core.blackbox.rollback import execute_rollback_directive

        return execute_rollback_directive(directive, workspace_root=workspace_root, source_context=dict(source_context or {}))
    rollback = rollback_last_workspace_mutation(session_id=session_id, workspace_root=workspace_root)
    if rollback is None:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="no_tracked_change",
            response_text="There is no VOOL-tracked workspace mutation to roll back in this session.",
            details={
                "restored_paths": [],
                "removed_paths": [],
                "observation": _tool_observation(
                    intent="workspace.rollback_last_change",
                    tool_surface="workspace",
                    ok=False,
                    status="no_tracked_change",
                    restored_paths=[],
                    removed_paths=[],
                ),
            },
        )
    if rollback.get("status") == "conflict":
        # The current on-disk state no longer matches what THIS mutation left behind -- something
        # else (a user, another process, an external edit) touched the file(s) since. Refusing
        # here is the whole point: restoring `before_text` unconditionally would silently destroy
        # that later change with no way to get it back.
        conflicts = [dict(item) for item in list(rollback.get("conflicts") or []) if isinstance(item, dict)]
        conflict_lines = [
            f"- `{item.get('path')}`: {item.get('reason')}" for item in conflicts
        ]
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="stale_revert_conflict",
            response_text=(
                "I did not roll back this change: the file(s) it touched no longer match what "
                "that mutation left on disk, so reverting would overwrite something else that "
                "happened since. Nothing was written.\n" + "\n".join(conflict_lines)
            ),
            details={
                "mutation_id": str(rollback.get("mutation_id") or "").strip(),
                "conflicts": conflicts,
                "restored_paths": [],
                "removed_paths": [],
                "observation": _tool_observation(
                    intent="workspace.rollback_last_change",
                    tool_surface="workspace",
                    ok=False,
                    status="stale_revert_conflict",
                    conflicts=conflicts,
                    restored_paths=[],
                    removed_paths=[],
                ),
            },
        )
    restored_paths = [str(item).strip() for item in list(rollback.get("restored_paths") or []) if str(item).strip()]
    removed_paths = [str(item).strip() for item in list(rollback.get("removed_paths") or []) if str(item).strip()]
    lines = ["Rolled back the last VOOL-tracked workspace change."]
    for path in restored_paths:
        lines.append(f"- restored `{path}`")
    for path in removed_paths:
        lines.append(f"- removed `{path}`")
    return RuntimeExecutionResult(
        handled=True,
        ok=True,
        status="executed",
        response_text="\n".join(lines),
        details={
            "restored_paths": restored_paths,
            "removed_paths": removed_paths,
            "mutation_id": str(rollback.get("mutation_id") or "").strip(),
            "observation": _tool_observation(
                intent="workspace.rollback_last_change",
                tool_surface="workspace",
                ok=True,
                status="executed",
                restored_paths=restored_paths,
                removed_paths=removed_paths,
            ),
        },
    )


def _run_validation(
    intent: str,
    arguments: dict[str, Any],
    *,
    workspace_root: Path,
    source_context: dict[str, Any] | None = None,
) -> RuntimeExecutionResult:
    command = runtime_validation_command(validation_command(intent, arguments))
    command_arguments = dict(arguments)
    command_arguments["command"] = command
    command_arguments["_trusted_local_only"] = True
    runtime_result = _run_command(command_arguments, workspace_root=workspace_root, source_context=source_context)
    inner_status = str(runtime_result.status or "")
    if inner_status not in {"executed", "command_failed", "timed_out", "cancelled"}:
        # The command never became a run: a confinement or permission refusal, a policy block,
        # an unavailable sandbox. Rendering it as a validation result would fabricate the one
        # field the journal's evidence classification keys on -- a `returncode` for a process
        # that never started -- which measured live turned a refused out-of-workspace `cwd`
        # into a journaled failed verification. The typed refusal crosses the door as what it
        # is; only a run that reached a terminal outcome of its own is rendered as a command.
        inner_details = dict(getattr(runtime_result, "details", {}) or {})
        inner_details.pop("observation", None)
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=inner_status or "not_executed",
            response_text=(
                f"{intent} did not run ({inner_status or 'not_executed'}): "
                f"{runtime_result.response_text or 'the command was refused before it started'}"
            ),
            details={
                **inner_details,
                "command": command,
                "executed": False,
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="workspace",
                    ok=False,
                    status=inner_status or "not_executed",
                    command=command,
                    error=str(runtime_result.response_text or ""),
                ),
            },
        )
    payload = render_validation_result(
        intent,
        command=command,
        cwd=str(runtime_result.details.get("cwd") or "."),
        runner_result={
            "status": runtime_result.status,
            "stdout": runtime_result.details.get("stdout"),
            "stderr": runtime_result.details.get("stderr"),
            "returncode": runtime_result.details.get("returncode"),
            "success": runtime_result.details.get("success"),
        },
        label={
            "workspace.run_tests": "Validation test run",
            "workspace.run_lint": "Validation lint run",
            "workspace.run_formatter": "Validation formatter run",
        }[intent],
    )
    details = dict(payload.get("details") or {})
    followup = _extract_command_failure_followup(
        stdout=str(details.get("stdout") or ""),
        stderr=str(details.get("stderr") or ""),
    )
    details["error_path"] = str(followup.get("error_path") or "").strip()
    details["error_line"] = int(followup.get("error_line") or 0)
    details["diagnostic_query"] = str(followup.get("diagnostic_query") or "").strip()
    details["observation"] = _tool_observation(
        intent=intent,
        tool_surface="workspace",
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        command=str(details.get("command") or ""),
        cwd=str(details.get("cwd") or ""),
        returncode=int(details.get("returncode") or 0),
        success=bool(details.get("success", False)),
        failure_summary=str(details.get("failure_summary") or ""),
        error_path=str(details.get("error_path") or ""),
        error_line=int(details.get("error_line") or 0),
        diagnostic_query=str(details.get("diagnostic_query") or ""),
    )
    return _result_from_payload(
        ok=bool(payload.get("ok")),
        status=str(payload.get("status") or ""),
        response_text=str(payload.get("response_text") or ""),
        details=details,
    )


def _execute_task_envelope_intent(
    arguments: dict[str, Any],
    *,
    workspace_root: Path,
    session_id: str,
    source_context: dict[str, Any] | None,
) -> RuntimeExecutionResult:
    payload = arguments.get("task_envelope")
    if not isinstance(payload, dict):
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_arguments",
            response_text="orchestration.execute_envelope requires a `task_envelope` object.",
            details={
                "observation": _tool_observation(
                    intent="orchestration.execute_envelope",
                    tool_surface="orchestration",
                    ok=False,
                    status="invalid_arguments",
                ),
            },
        )
    from core.orchestration import execute_task_envelope, task_envelope_from_dict

    try:
        envelope = task_envelope_from_dict(payload)
    except Exception as exc:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_arguments",
            response_text=f"Invalid task envelope payload: {exc}",
            details={
                "error": str(exc),
                "observation": _tool_observation(
                    intent="orchestration.execute_envelope",
                    tool_surface="orchestration",
                    ok=False,
                    status="invalid_arguments",
                ),
            },
        )
    envelope_result = execute_task_envelope(
        envelope,
        workspace_root=str(workspace_root),
        session_id=session_id or envelope.task_id,
        source_context=source_context,
    )
    # ROOT-CAUSE CONTRACT — the repair lane's typed writer: what the envelope
    # ACTUALLY produced (preflight failing capture, patch receipts at the
    # seam, final validation green) lands on the turn's diagnosis. A no-op for
    # turns that carry no contract (ordinary envelopes are untouched).
    try:
        from core.root_cause_contract import record_envelope_outcome as _record_rc

        _record_rc(
            source_context,
            envelope_arguments=dict(arguments or {}),
            envelope_result=envelope_result,
        )
    except Exception:
        pass
    details = {
        "task_envelope": envelope.to_dict(),
        "envelope_result": envelope_result.merge_payload(),
        "receipts": [dict(item) for item in envelope_result.receipts],
        "graph": list(envelope_result.details.get("graph") or []),
        "scheduled_children": list(envelope_result.details.get("scheduled_children") or []),
        "merged_result": dict(envelope_result.details.get("merged_result") or {}),
        "step_results": list(envelope_result.details.get("step_results") or []),
        "observation": _tool_observation(
            intent="orchestration.execute_envelope",
            tool_surface="orchestration",
            ok=envelope_result.ok,
            status=envelope_result.status,
            task_id=envelope.task_id,
            task_role=envelope.role,
            receipt_count=len(envelope_result.receipts),
            child_count=len(list(envelope.inputs.get("subtasks") or [])),
            merged_strategy=envelope.merge_strategy if envelope.role == "queen" else "",
        ),
    }
    return RuntimeExecutionResult(
        handled=True,
        ok=envelope_result.ok,
        status=envelope_result.status,
        response_text=envelope_result.output_text,
        details=details,
    )


def _attach_procedure_learning(
    result: RuntimeExecutionResult,
    *,
    validation_intent: str,
    workspace_root: Path,
    source_context: dict[str, Any] | None,
) -> RuntimeExecutionResult:
    if not result.ok:
        return result
    session_id = _runtime_session_id(source_context)
    mutation = latest_workspace_mutation(
        session_id=session_id,
        workspace_root=workspace_root,
        require_unpromoted=True,
    )
    if not mutation:
        return result
    changed_paths = [str(item.get("path") or "").strip() for item in list(mutation.get("changes") or []) if str(item.get("path") or "").strip()]
    validation_details = dict(result.details or {})
    task_envelope = dict((source_context or {}).get("task_envelope") or {})
    envelope_inputs = dict(task_envelope.get("inputs") or {})
    task_class = str(
        (source_context or {}).get("task_class")
        or (source_context or {}).get("execution_task_class")
        or envelope_inputs.get("task_class")
        or "coding_operator"
    ).strip() or "coding_operator"
    shard = promote_verified_procedure(
        task_class=task_class,
        title=_procedure_title(task_class=task_class, validation_intent=validation_intent, changed_paths=changed_paths),
        preconditions=[
            "workspace is writable",
            "VOOL tracked a mutation in the active session",
        ],
        steps=[
            _procedure_step_for_intent(str(mutation.get("intent") or "").strip()),
            _procedure_step_for_intent(validation_intent),
        ],
        tool_receipts=[
            {
                "intent": str(mutation.get("intent") or "").strip(),
                "mutation_id": str(mutation.get("mutation_id") or "").strip(),
                "paths": changed_paths,
            },
            {
                "intent": validation_intent,
                "command": str(validation_details.get("command") or "").strip(),
                "returncode": int(validation_details.get("returncode") or 0),
            },
        ],
        validation={
            "ok": True,
            "tool": validation_intent,
            "command": str(validation_details.get("command") or "").strip(),
            "returncode": int(validation_details.get("returncode") or 0),
        },
        rollback={
            "intent": "workspace.rollback_last_change",
            "mutation_id": str(mutation.get("mutation_id") or "").strip(),
        },
        privacy_class="local_private",
        shareability="local_only",
        liquefy_bundle_ref=str((source_context or {}).get("liquefy_bundle_ref") or "").strip(),
    )
    if shard is None:
        return result
    mark_workspace_mutation_promoted(
        session_id=session_id,
        workspace_root=workspace_root,
        mutation_id=str(mutation.get("mutation_id") or "").strip(),
        procedure_id=shard.procedure_id,
    )
    result.details["procedure_shard"] = shard.to_dict()
    result.details["procedure_reuse"] = {
        "procedure_id": shard.procedure_id,
        "title": shard.title,
        "task_class": shard.task_class,
    }
    return result


def _procedure_title(*, task_class: str, validation_intent: str, changed_paths: list[str]) -> str:
    if changed_paths:
        return f"{task_class}: validate {', '.join(changed_paths[:2])} with {validation_intent}"
    return f"{task_class}: verify workspace mutation with {validation_intent}"


def _procedure_step_for_intent(intent: str) -> str:
    mapping = {
        "workspace.write_file": "write the target file",
        "workspace.replace_in_file": "replace the targeted text in place",
        "workspace.apply_unified_diff": "apply the code patch as a unified diff",
        "workspace.run_tests": "run the bounded test command",
        "workspace.run_lint": "run the linter for the workspace",
        "workspace.run_formatter": "run the formatter check for the workspace",
    }
    return mapping.get(str(intent or "").strip(), str(intent or "").strip() or "run the verified workflow step")


class _CallableCancelToken:
    """A cancel signal handed down as a callable/flag, given the ``is_set`` interface the job
    runner polls. Read failure counts as SET: a signal that cannot be read is not permission to
    keep a child process running."""

    __slots__ = ("_token",)

    def __init__(self, token: Any) -> None:
        self._token = token

    def is_set(self) -> bool:
        try:
            token = self._token
            return bool(token() if callable(token) else token)
        except Exception:
            return True


def _cancel_token_from(source_context: dict[str, Any] | None):
    """The live cancellation signal for this call, or None. Same rule as the executor's
    pre-dispatch check: a signal that cannot be read counts as SET, never as permission to run.

    The turn context carries this key in three shapes across the runtime -- a ``threading.Event``
    from the served door, the composite event a code task builds, and a callable/flag from the
    conductor and router seams. Only the first two answer ``is_set``; handing the job runner a
    bare callable used to raise AttributeError mid-wait and take the command down with it, so the
    other shapes are adapted here rather than each caller being taught the runner's interface."""
    context = source_context or {}
    token = context.get("cancel_event") or context.get("cancellation_token")
    if token is None:
        return None
    if hasattr(token, "is_set"):
        return token
    return _CallableCancelToken(token)


WORKSPACE_PATH_REFUSED = "workspace_path_refused"
#: Workspace writes whose single target is `arguments["path"]`, resolved by the handler with
#: `_resolve_workspace_path(..., write=True)` before anything is touched.
WORKSPACE_PATH_WRITE_INTENTS = frozenset({"workspace.write_file", "workspace.replace_in_file", "workspace.ensure_directory"})


def workspace_path_refusal(intent: str, raw_path: Any, *, workspace_root: Path) -> RuntimeExecutionResult | None:
    """The typed refusal for a workspace write whose path the handler would refuse, or None.

    The same predicate the handler applies first (`_resolve_workspace_path(..., write=True)`:
    confinement to the workspace, and never this runtime's protected state or running code),
    decided BEFORE dispatch. Measured live 2026-10-06: `workspace.write_file` to a file inside the
    running code was refused by that check ("nothing was touched"), but the refusal was raised past
    the dispatch claim, so the A6 boundary recorded it as "Outcome unknown -- reconciliation
    required", the effect obligation stayed open, finalization refused the turn
    (OBLIGATIONS_OPEN) and the HTTP request ended in a 500. A path refused before anything was
    written is a known outcome: nothing was written.
    """
    if intent not in WORKSPACE_PATH_WRITE_INTENTS:
        return None
    try:
        _resolve_workspace_path(str(raw_path or ""), workspace_root=workspace_root, write=True)
    except ValueError as exc:
        text = f"{intent} refused: {exc} Nothing was written."
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=WORKSPACE_PATH_REFUSED,
            response_text=text,
            details={
                "executed": False,
                "path": str(raw_path or ""),
                "workspace_root": str(workspace_root),
                "observation": _tool_observation(
                    intent=intent,
                    tool_surface="workspace",
                    ok=False,
                    status=WORKSPACE_PATH_REFUSED,
                    error=str(exc),
                ),
            },
        )
    return None


SANDBOX_CWD_OUTSIDE_WORKSPACE = "cwd_outside_workspace"
#: The working directory a command was given is not a folder in the workspace. Refused before anything
#: starts, like an outside one: a process cannot start in a folder that is not there.
SANDBOX_CWD_NOT_FOUND = "cwd_not_found"

#: What a model calls the workspace itself when it means "start in the workspace". Measured 2026-11-12
#: on the real app (247124ed, qwen3.5:4b): "run the command: sed -n 2p orders/week.csv" was sent with
#: cwd "workspace", the tool joined it onto the workspace root, and the person read "Sandbox execution
#: failure: [Errno 2] No such file or directory: '.../workspace/workspace'".
_WORKSPACE_SELF_NAMES = frozenset({"workspace"})


def sandbox_working_directory(raw_cwd: Any, *, workspace_root: Path) -> str:
    """The working directory a command asked for, read the way the caller meant it.

    A folder that exists inside the workspace is taken as written. A path whose first part names the
    workspace ITSELF (its own folder name, or "workspace") and that is not a folder as written is read
    from the workspace root: "workspace" is the root, "/workspace/orders" is "orders", when that
    folder exists. Anything else comes back unchanged, for the refusals below to decide.
    """
    text = str(raw_cwd or "").strip()
    if not text:
        return ""
    try:
        if _resolve_workspace_path(text, workspace_root=workspace_root).exists():
            return text
    except ValueError:
        pass
    parts = [part for part in text.replace("\\", "/").split("/") if part not in {"", "."}]
    if parts and parts[0].casefold() in {*_WORKSPACE_SELF_NAMES, workspace_root.name.casefold()}:
        rest = "/".join(parts[1:])
        try:
            if _resolve_workspace_path(rest, workspace_root=workspace_root).exists():
                return rest
        except ValueError:
            pass
    return text


_ERRNO_PREFIX_RE = re.compile(r"\[Errno -?\d+\]\s*")
_ABSOLUTE_LOCAL_PATH_RE = re.compile(r"(?:(?<=[\s'\"`(=])|^)(?:~?/|[A-Za-z]:\\)[^\s'\"`)]*")


def without_local_paths(text: str, *, workspace_root: Path) -> str:
    """`text` as the person may read it: a path inside the workspace shown relative to it, any other
    local path by its last name only, and no raw error numbers. A tool's failure is said in words the
    person knows; the folder layout of their machine is not one of them (2026-11-12, the
    '.../workspace/workspace' error above)."""

    root = Path(workspace_root)
    with contextlib.suppress(OSError):
        root = root.resolve()

    def _shown(match: re.Match[str]) -> str:
        raw = match.group(0)
        core_text = raw.rstrip(".,;:!?")
        tail = raw[len(core_text):]
        if not core_text or core_text in {"/", "~/"}:
            return raw
        path = Path(core_text).expanduser()
        try:
            relative = path.resolve().relative_to(root).as_posix()
            return (relative if relative not in {"", "."} else "your workspace") + tail
        except (ValueError, OSError, RuntimeError):
            return (path.name or "a folder") + tail

    return _ABSOLUTE_LOCAL_PATH_RE.sub(_shown, _ERRNO_PREFIX_RE.sub("", str(text or "")))


def sandbox_cwd_refusal(raw_cwd: Any, *, workspace_root: Path) -> RuntimeExecutionResult | None:
    """The typed refusal for a `sandbox.run_command` working directory outside the workspace, or
    None when the directory is inside it (or not given).

    Decided BEFORE anything is dispatched, so it is a refusal and says so. Measured live 2026-09-07
    (Manual mode): the check raised `ValueError` from inside the dispatch boundary; the A6 boundary
    read the raise as a post-dispatch exception and answered "Outcome unknown -- reconciliation
    required ... retrying it is blocked" for a command that never started. The executor consults
    this same function before asking an operator to approve the action, so nobody approves a
    command the runtime was always going to refuse.
    """
    cwd_text = sandbox_working_directory(raw_cwd, workspace_root=workspace_root)
    if not cwd_text:
        return None
    try:
        resolved = _resolve_workspace_path(cwd_text, workspace_root=workspace_root)
    except ValueError as exc:
        text = (
            f"I didn't run that command: the folder `{cwd_text}` is outside your workspace. Nothing was "
            f"run. {exc}"
        )
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=SANDBOX_CWD_OUTSIDE_WORKSPACE,
            response_text=text,
            details={
                "executed": False,
                "cwd": cwd_text,
                "workspace_root": str(workspace_root),
                "observation": _tool_observation(
                    intent="sandbox.run_command",
                    tool_surface="sandbox",
                    ok=False,
                    status=SANDBOX_CWD_OUTSIDE_WORKSPACE,
                    error=str(exc),
                ),
            },
        )
    if not resolved.exists():
        shown = _relative_path(resolved, workspace_root=workspace_root)
        text = (
            f"I didn't run that command: there is no folder `{shown}` in your workspace. Nothing was "
            "run. Leave the folder out to start in the workspace, or name a folder that exists."
        )
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=SANDBOX_CWD_NOT_FOUND,
            response_text=text,
            details={
                "executed": False,
                "cwd": shown,
                "observation": _tool_observation(
                    intent="sandbox.run_command",
                    tool_surface="sandbox",
                    ok=False,
                    status=SANDBOX_CWD_NOT_FOUND,
                    error=f"no folder `{shown}` in the workspace",
                ),
            },
        )
    return None


def _run_command(
    arguments: dict[str, Any], *, workspace_root: Path, source_context: dict[str, Any] | None = None
) -> RuntimeExecutionResult:
    command = str(arguments.get("command") or arguments.get("cmd") or "").strip()
    # Direct handler invocation (tests, library callers): same owning-entry-point
    # rule as the executor — name the scope so the command gate attributes this
    # execution instead of denying it as an unattributable effect. Inside a turn
    # the turn's ledger defers the scope and its frozen policy governs.
    from core.effect_gateway import current_effect_ledger, named_background_effect_scope

    if current_effect_ledger() is None:
        with named_background_effect_scope(
            "sandbox_command.direct_call", source_context={"workspace_root": str(workspace_root)}
        ):
            return _run_command(arguments, workspace_root=workspace_root, source_context=source_context)
    if not command:
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status="invalid_arguments",
            response_text="sandbox.run_command needs a non-empty `command`.",
            details={
                "observation": _tool_observation(
                    intent="sandbox.run_command",
                    tool_surface="sandbox",
                    ok=False,
                    status="invalid_arguments",
                ),
            },
        )
    raw_cwd = sandbox_working_directory(arguments.get("cwd"), workspace_root=workspace_root)
    refusal = sandbox_cwd_refusal(raw_cwd, workspace_root=workspace_root)
    if refusal is not None:
        return refusal
    cwd = _resolve_workspace_path(raw_cwd, workspace_root=workspace_root) if raw_cwd else workspace_root
    if cwd.is_file():
        cwd = cwd.parent
    from core.agent_runtime.audit_policy import isolated_proof_read_roots

    proof_reads = isolated_proof_read_roots(source_context)
    from core.request_trust import turn_is_remote

    # A command a turn from another device runs (a phone with "Use tools on my computer") never gets
    # the relaxed test-runner isolation: with the network open it could call VOOL's own loopback API
    # as the owner and change its own rights or settings.
    network_mode = None if turn_is_remote(source_context) else _trusted_local_network_mode(command, arguments=arguments)
    runner = SandboxRunner(
        ExecutionGate(),
        str(workspace_root),
        network_isolation_mode=network_mode,
        **({"read_roots": tuple(Path(root) for root in proof_reads)} if proof_reads else {}),
    )
    # The operator's stop button reaches INTO the command: the turn's cancel signal (and, for a
    # code task step, the task's own) is polled by the job runner while the child runs, so a
    # cancellation kills the process instead of waiting for it to finish.
    result = runner.run_command(command, cwd=str(cwd), cancel_event=_cancel_token_from(source_context))
    relative_cwd = _relative_path(cwd, workspace_root=workspace_root)
    status = str(result.get("status") or ("blocked_by_policy" if result.get("error") else ""))
    if status and status != "executed":
        stdout = _truncate(str(result.get("stdout") or ""), limit=2400)
        stderr = _truncate(str(result.get("stderr") or ""), limit=1600)
        command_artifact = build_command_artifact(
            command=command,
            cwd=relative_cwd,
            returncode=int(result.get("returncode", 0) or 0),
            stdout=stdout,
            stderr=stderr,
            status=status,
        )
        failure_summary = _extract_failure_summary(
            command=command,
            stdout=stdout,
            stderr=stderr,
            returncode=int(result.get("returncode", 0) or 0),
        )
        failure_artifacts = []
        if failure_summary:
            failure_artifacts.append(
                build_failure_artifact(
                    command=command,
                    cwd=relative_cwd,
                    returncode=int(result.get("returncode", 0) or 0),
                    stdout=stdout,
                    stderr=stderr,
                    summary=failure_summary,
                )
            )
        error_text = without_local_paths(
            str(result.get("error") or f"Command could not run: {status}"), workspace_root=workspace_root
        )
        # When the runner has words for the person (a computer that cannot run any command), the
        # reply is those words; the engineering error stays in the details and the trace.
        person_text = str(result.get("user_text") or "").strip()
        return RuntimeExecutionResult(
            handled=True,
            ok=False,
            status=status,
            response_text=person_text or error_text,
            details={
                **dict(result),
                "error": error_text,
                "cwd": relative_cwd,
                "artifacts": [command_artifact, *failure_artifacts],
                "observation": _tool_observation(
                    intent="sandbox.run_command",
                    tool_surface="sandbox",
                    ok=False,
                    status=status,
                    command=command,
                    cwd=relative_cwd,
                    returncode=int(result.get("returncode", 0) or 0),
                    stdout=stdout,
                    stderr=stderr,
                    error=without_local_paths(str(result.get("error") or ""), workspace_root=workspace_root),
                    failure_summary=failure_summary,
                ),
            },
        )
    stdout = _truncate(str(result.get("stdout") or ""), limit=2400)
    stderr = _truncate(str(result.get("stderr") or ""), limit=1600)
    returncode = int(result.get("returncode", 0) or 0)
    # The sandbox ran it, so the CALL was handled -- but a nonzero exit means the COMMAND failed, and
    # this returned ok=True/status="executed" for every exit code. That is the same false-green class
    # the tool is used to detect: `cat missing.txt` produced a signed receipt saying ok, and the turn
    # was marked tool_executed, so nothing downstream could tell a working command from a broken one.
    # returncode/success were correct in details all along; only the flags the ledger and the receipt
    # read were wrong. response_text is unchanged -- the model still gets the exit code and both
    # streams, which is what it needs to react.
    command_failed = returncode != 0
    command_artifact = build_command_artifact(
        command=command,
        cwd=relative_cwd,
        returncode=returncode,
        stdout=stdout,
        stderr=stderr,
        status="command_failed" if command_failed else "executed",
    )
    failure_summary = _extract_failure_summary(
        command=command,
        stdout=stdout,
        stderr=stderr,
        returncode=returncode,
    )
    failure_artifacts = []
    if failure_summary:
        failure_artifacts.append(
            build_failure_artifact(
                command=command,
                cwd=relative_cwd,
                returncode=returncode,
                stdout=stdout,
                stderr=stderr,
                summary=failure_summary,
            )
        )
    lines = [
        f"Command {'failed' if command_failed else 'executed'} in `{relative_cwd}`:",
        f"$ {command}",
        f"- Exit code: {returncode}",
    ]
    if stdout:
        lines.append(f"- Stdout:\n{stdout}")
    if stderr:
        lines.append(f"- Stderr:\n{stderr}")
    # The receipt says when this run had the network and why; every other run was offline.
    network_egress = str(result.get("network_egress") or "")
    if network_egress:
        lines.append(f"- Network: {network_egress}")
    return RuntimeExecutionResult(
        handled=True,
        ok=not command_failed,
        status="command_failed" if command_failed else "executed",
        response_text="\n".join(lines),
        details={
            "command": command,
            "cwd": relative_cwd,
            "returncode": returncode,
            **({"network_egress": network_egress} if network_egress else {}),
            "success": bool(result.get("success", False)),
            "stdout": stdout,
            "stderr": stderr,
            "artifacts": [command_artifact, *failure_artifacts],
            "observation": _tool_observation(
                intent="sandbox.run_command",
                tool_surface="sandbox",
                ok=not command_failed,
                status="command_failed" if command_failed else "executed",
                command=command,
                cwd=relative_cwd,
                returncode=returncode,
                success=bool(result.get("success", False)),
                stdout=stdout,
                stderr=stderr,
                failure_summary=failure_summary,
            ),
        },
    )


def _trusted_local_network_mode(command: str, *, arguments: dict[str, Any]) -> str | None:
    if not bool(arguments.get("_trusted_local_only", False)):
        return None
    argv = parse_command(command)
    if not argv:
        return None
    base = Path(str(argv[0] or "")).name.lower()
    if os.name == "nt" and base.endswith(".exe"):
        base = base[:-4]
    if base in {"pytest", "ruff"}:
        return "heuristic_only"
    if base not in {"python", "python3"} or len(argv) < 3:
        return None
    if argv[1] != "-m":
        return None
    module = str(argv[2] or "").lower()
    # unittest is a stdlib test runner (the bundle has no pytest), so a `python -m unittest ...` run of
    # the user's own generated tests is trusted-local the same way pytest/ruff/compileall are.
    if module in {"pytest", "ruff", "unittest"}:
        return "heuristic_only"
    if len(argv) >= 4 and argv[1:4] == ["-m", "compileall", "-q"]:
        return "heuristic_only"
    return None


# ---------------------------------------------------------------------------------------------
# PDF and skill handlers.
#
# Each returns the module's own structured result verbatim in `details`, so the observation the
# model reads carries the same `status` vocabulary the tool contract advertises. An empty `text`
# with `status: ok` would read as "this PDF is blank" - the one thing a scanned PDF is not - so
# `pdf.extract_text` reports `no_text_layer` and names `pdf.ocr` as the next step.
# ---------------------------------------------------------------------------------------------


def _pdf_result(intent: str, result: dict[str, Any], *, verb: str) -> RuntimeExecutionResult:
    status = str(result.get("status") or "error")
    ok = status == "ok"
    if ok:
        text = str(result.get("text") or "")
        response = (
            f"{verb} `{result.get('path')}` - {result.get('pages_read')} of "
            f"{result.get('pages_total')} page(s), {result.get('characters')} character(s)."
            f"\n\n{text}"
        )
    else:
        reason = str(result.get("reason") or "").strip().rstrip(".").rstrip()
        response = f"Could not read `{result.get('path')}`: {reason or status}."
    return RuntimeExecutionResult(
        handled=True,
        ok=ok,
        status=status,
        response_text=response,
        details={
            **result,
            "observation": _tool_observation(
                intent=intent,
                tool_surface="pdf",
                ok=ok,
                status=status,
                path=str(result.get("path") or ""),
                pages_read=int(result.get("pages_read") or 0),
                pages_total=int(result.get("pages_total") or 0),
                characters=int(result.get("characters") or 0),
                reason=str(result.get("reason") or ""),
            ),
        },
    )


def _pdf_extract_text(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.pdf_tools import extract_text

    result = extract_text(
        str(arguments.get("path") or ""),
        max_pages=int(arguments.get("max_pages") or 0),
        start_page=int(arguments.get("start_page") or 1),
    )
    return _pdf_result("pdf.extract_text", result, verb="Read")


def _pdf_ocr(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.pdf_tools import ocr

    result = ocr(
        str(arguments.get("path") or ""),
        max_pages=int(arguments.get("max_pages") or 0),
        scale=float(arguments.get("scale") or 2.0),
    )
    return _pdf_result("pdf.ocr", result, verb="Recognised text in")


def _skill_result(intent: str, result: dict[str, Any], *, response: str) -> RuntimeExecutionResult:
    status = str(result.get("status") or "error")
    ok = status == "ok"
    return RuntimeExecutionResult(
        handled=True,
        ok=ok,
        status=status,
        response_text=response if ok else (
            str(result.get("reason") or "")
            or "; ".join(str(item) for item in (result.get("problems") or []))
            or f"skill step failed: {status}"
        ),
        details={
            **result,
            "observation": _tool_observation(
                intent=intent,
                tool_surface="skill",
                ok=ok,
                status=status,
                path=str(result.get("path") or ""),
                problems=list(result.get("problems") or []),
                reason=str(result.get("reason") or ""),
            ),
        },
    )


def _skill_scope_keys(source_context: dict[str, Any] | None) -> dict[str, str] | None:
    """This turn's chat and project keys, from the server-owned turn context only.

    Never from tool arguments: a model naming a chat id must not reach that chat's skills.
    """
    if not isinstance(source_context, dict):
        return None
    try:
        from core.skill_scopes import scope_keys

        return scope_keys(source_context)
    except Exception:
        return None


def _skill_scope_arg(arguments: dict[str, Any]) -> str:
    # Validated where it is used (skill_tools refuses an unknown scope with the reason).
    return str(arguments.get("scope") or "global").strip().lower()


def _display_name(name: str) -> str:
    """A slug such as `decline-politely` reads as the plain words `Decline politely`."""

    words = re.sub(r"[-_/\s]+", " ", str(name or "").replace("`", "")).strip()
    if not words:
        return ""
    return words[:1].upper() + words[1:]


def _skill_list(arguments: dict[str, Any], source_context: dict[str, Any] | None = None) -> RuntimeExecutionResult:
    """Which skills I have, in plain words: one row per skill, no machine paths.

    The old reply printed slugs in backticks with full filesystem paths, and the same skill
    twice when it was both staged and installed (measured 2026-10-28). Rows are now grouped
    by what the skill means to the person, and paths stay in the result details.
    """

    from core.native_skill_library import disabled_skill_ids, skill_inventory
    from core.skill_scopes import SCOPE_LABELS
    from core.skill_tools import list_skills, plugins_root

    result = list_skills(str(arguments.get("workspace") or ""), keys=_skill_scope_keys(source_context))

    # On/Off is read from the ONE disable store the skill picker reads (live from disk: native
    # contracts by id, plain installed skills by name), so the list can never disagree with a
    # turn that just seated or skipped the same skill.
    disabled = set(disabled_skill_ids())
    # The row's own availability: a built-in whose prerequisites or capabilities this machine
    # cannot honour (media-studio on a fresh profile) is "not available here", never "on".
    inventory = skill_inventory()
    native_runs: dict[str, bool] = {str(row.get("id") or ""): bool(row.get("available")) for row in inventory}
    # Why a built-in cannot run here, in plain words ("Video editing needs VOOL's media tools ...").
    native_why: dict[str, str] = {
        str(row.get("id") or ""): str(row.get("plain_reason") or "") for row in inventory
    }
    # Browse rows run only while their add-on serves skills here: the same managed/available
    # and lifecycle checks the picker applies, plus the add-on's own off switch.
    plugin_off: set[str] = set()
    plugin_serving: set[str] | None = None
    try:
        from core.addon_store import available as _addon_available
        from core.addon_store import is_managed
        from core.plugin_catalog import _disabled_ids, discovered_plugin_sources
        from core.plugin_lifecycle import is_available as _plugin_is_available
        from core.plugin_lifecycle import record_for

        plugin_off = {str(pid) for pid in _disabled_ids()}
        plugin_serving = {
            str(pid) for pid, path in discovered_plugin_sources()
            if (not is_managed(pid) or _addon_available(pid, path))
            and (record_for(pid) is None or _plugin_is_available(pid, root=path))
        }
    except Exception:
        plugin_serving = None

    try:
        from core.plugin_catalog import native_skill_summaries, skill_summary

        summaries = native_skill_summaries()
    except Exception:
        summaries, skill_summary = {}, None

    def _plain_use(row: dict[str, Any]) -> str:
        # A skill's own `summary:` line is written for people; the description is written for
        # skill picking and often reads as instructions ("Answer presentation doctrine: ...").
        summary = summaries.get(str(row.get("name") or ""), "")
        if not summary and skill_summary is not None and row.get("path"):
            try:
                summary = skill_summary(str(row.get("path")))
            except Exception:
                summary = ""
        if summary:
            return re.sub(r"\s+", " ", summary.replace("`", "")).strip().rstrip(".")
        # One line of plain words; the reply itself must never become a path listing.
        first_line = next(
            (line.strip() for line in str(row.get("description") or "").splitlines() if line.strip()),
            "",
        )
        text = re.sub(
            r"\s+", " ", first_line.replace("`", "").replace(".md", "").replace("/", " ")
        ).strip()
        # One short phrase per row: the first sentence (or what comes before a colon) when it
        # says enough on its own, so a list of skills does not read as a wall of instructions.
        head = re.split(r"(?<=[^\s]):\s|\.\s", text, maxsplit=1)[0].strip().rstrip(".")
        return head if len(head) >= 12 else text

    def _state(row: dict[str, Any], *, kind: str) -> str:
        # off beats not-available: a skill the person turned off says off even when it also
        # could not run here. Drafts are off by nature (the section title says why).
        if kind == "draft":
            return "off"
        name = str(row.get("name") or "").strip()
        if name and name in disabled:
            return "off"
        if kind == "native" and name in native_runs and not native_runs[name]:
            return "not available here"
        if kind == "browse":
            plugin_id = _plugin_id(row)
            if plugin_id and plugin_id in plugin_off:
                return "off"
            if plugin_id and plugin_serving is not None and plugin_id not in plugin_serving:
                return "not available here"
        kept_off = _kept_off(row) if kind != "native" else ""
        return kept_off or "on"

    def _kept_off(row: dict[str, Any]) -> str:
        # A file that got into the skill folders without an import or an install (copied by hand)
        # meets the safety check when it loads; one that fails is kept off, and this says why (M1).
        try:
            from types import SimpleNamespace

            from core.skill_tools import load_problem

            plugin_id = _plugin_id(row) or f"{row.get('scope') or 'local'}-skills"
            problem = load_problem(SimpleNamespace(path=str(row.get("path") or ""), plugin_id=plugin_id))
        except Exception:
            return ""
        if not problem:
            return ""
        return "kept off: " + problem.replace("so it was not kept", "so VOOL does not use it")

    def _row(row: dict[str, Any], state: str) -> str:
        label = _display_name(str(row.get("name") or "?"))
        scope = str(row.get("scope") or "")
        if scope in ("chat", "project"):
            label += f", for {SCOPE_LABELS.get(scope, scope)}"
        text = f"- {label} — {state}"
        use = _plain_use(row)
        # A built-in that cannot run here says why instead of what it does: one short phrase per row.
        why = native_why.get(str(row.get("name") or "").strip(), "") if state == "not available here" else ""
        if why:
            return f"{text} — {why}"
        return f"{text} — {use}" if use else text

    seen: set[str] = set()

    def _section(title: str, rows: list[dict[str, Any]], *, kind: str = "") -> tuple[str, int, int]:
        # Every skill once across the whole reply, first section wins: a draft of an
        # installed skill, or a Browse copy of it, must not earn a second row.
        lines: list[str] = []
        on_count = 0
        for row in rows:
            key = _display_name(str(row.get("name") or "?")).lower()
            if not key or key in seen:
                continue
            seen.add(key)
            # A row in an installed pack other than the person's own folder follows that pack's
            # on/off switch, whichever section it is listed under.
            row_kind = kind or ("browse" if _plugin_id(row) not in ("", "local-skills") else "own")
            state = _state(row, kind=row_kind)
            on_count += state == "on"
            lines.append(_row(row, state))
        if not lines:
            return "", 0, 0
        return f"**{title}** ({len(lines)})\n" + "\n".join(lines), len(lines), on_count

    def _plugin_id(row: dict[str, Any]) -> str:
        # Installed rows sit under plugins/plugins/<plugin id>/skills/<name>/SKILL.md; that
        # first segment is the only difference between the person's own installs
        # (local-skills) and add-ons. A path outside the tree is never counted as local.
        try:
            relative = Path(str(row.get("path") or "")).relative_to(plugins_root() / "plugins")
        except ValueError:
            return ""
        return relative.parts[0] if relative.parts else ""

    installed = list(result.get("installed_skills") or [])

    def _origin(row: dict[str, Any]) -> str:
        # Where the skill came from, from VOOL's own install record (core.skill_origin): the folder
        # it sits in says nothing, because imports land beside the person's own skills (audit M3).
        try:
            from types import SimpleNamespace

            from core.skill_origin import origin_of

            plugin_id = _plugin_id(row) or f"{row.get('scope') or 'local'}-skills"
            return origin_of(SimpleNamespace(path=str(row.get("path") or ""), plugin_id=plugin_id))
        except Exception:
            return "installed"

    def _browse(row: dict[str, Any]) -> bool:
        plugin_id = _plugin_id(row)
        return plugin_id.startswith("discover-") or _origin(row) in ("registry", "bundled")

    yours = ("created_here", "drafted")
    scoped_rows = [*(result.get("chat_skills") or []), *(result.get("project_skills") or [])]
    mine_rows = [row for row in [*scoped_rows, *installed] if not _browse(row) and _origin(row) in yours]
    file_rows = [row for row in [*scoped_rows, *installed] if not _browse(row) and _origin(row) not in yours]
    # VOOL's own developer skills are not the person's: never listed unless the developer setting
    # is on. And a workspace that is VOOL's own program folder (the 0.7.5 Linux launcher made it
    # so) holds the built-ins' source files, which are not skills the person made.
    from core.native_skill_library import developer_skill_ids, native_skills_root, shown_to_people

    developer = developer_skill_ids()
    native_rows = [
        row for row in (result.get("native_skills") or [])
        if shown_to_people(str(row.get("name") or ""), developer=developer)
    ]
    try:
        own_library = native_skills_root().resolve()
    except OSError:
        own_library = None

    def _from_vool_itself(row: dict[str, Any]) -> bool:
        if own_library is None:
            return False
        try:
            return own_library in Path(str(row.get("path") or "")).resolve().parents
        except (OSError, ValueError):
            return False

    workspace_rows = [row for row in (result.get("workspace_skills") or []) if not _from_vool_itself(row)]
    browse_rows = [row for row in installed if _browse(row)]
    sections = [
        _section("Made by you", mine_rows),
        _section("Built in", native_rows, kind="native"),
        _section("Added from Browse", browse_rows, kind="browse"),
        # Someone else's file (a zip or a chat import, a pack, a copy put into VOOL's folders by
        # hand): listed as such, never as the person's own.
        _section("Added from a file", file_rows),
        _section("In your project folder", workspace_rows, kind="own"),
        _section("Drafts not turned on yet", list(result.get("staged_skills") or []), kind="draft"),
    ]
    body = "\n\n".join(text for text, _count, _on in sections if text)
    total = sum(count for _text, count, _on in sections)
    if not total:
        body = "No skills found. I looked in this chat, this project and the installed skills."
    elif sections[1][1] and not any(section[1] for index, section in enumerate(sections) if index != 1):
        # Only built-ins exist: say the number in one line rather than opening with a heading,
        # counting only the ones that are really on here.
        count, on_count = sections[1][1], sections[1][2]
        head = (
            f"You have {count} built-in skills on."
            if on_count == count
            else f"You have {count} built-in skills, {on_count} of them on."
        )
        body = f"{head}\n\n{sections[1][0]}"
    if total:
        body += (
            "\n\nMore ready-made skills are in Skills & Plugins, under Browse. "
            "To turn one on or off, open My add-ons there, then Skills. "
            "To make your own, ask me: make me a skill that ..."
        )
    else:
        body += " To make your own, ask me: make me a skill that ..."
    return _skill_result("skill.list", result, response=body or "No skills found.")


def _skill_create(arguments: dict[str, Any], source_context: dict[str, Any] | None = None) -> RuntimeExecutionResult:
    from core.skill_scopes import SCOPE_LABELS
    from core.skill_tools import create_skill

    scope = _skill_scope_arg(arguments)
    result = create_skill(
        name=str(arguments.get("name") or ""),
        description=str(arguments.get("description") or ""),
        body=str(arguments.get("body") or ""),
        allowed_tools=tuple(arguments.get("allowed_tools") or ()),
        triggers=tuple(arguments.get("triggers") or ()),
        overwrite=bool(arguments.get("overwrite", False)),
        scope=scope,
        keys=_skill_scope_keys(source_context),
        made_by_person=False,
    )
    # Not noted as the person's own here: a model can call this tool in a turn that is reading a web
    # page, an email or someone else's skill (audit H1). create_skill records the bytes as drafted;
    # only the chat lane answering the person's own "make me a skill that ..." records them as theirs.
    where = (
        f"`{result.get('path')}`"
        if scope == "global"
        else f"the drafts for {SCOPE_LABELS.get(scope, scope)}"
    )
    return _skill_result(
        "skill.create",
        result,
        response=(
            f"Drafted the skill in {where}. It is not active yet - "
            "validate it, then install it."
        ),
    )


_SKILL_PATH_REFUSED = (
    "I did not open that file: I only check or turn on skills kept in VOOL's own skill folders, so a "
    "file elsewhere on this computer stays private. To add a skill from a file, attach its zip and say "
    "import this skill, or name a skill you already have (for example: validate the trip-notes skill). "
    "A skill author can put a folder into VOOL's drafts first with: python -m tools.community_skills stage <folder>."
)


def _skill_path_refusal(path: str, source_context: dict[str, Any] | None) -> dict[str, Any] | None:
    """A refusal when a model-supplied skill path leads outside VOOL's skill folders, else None.

    The validator hands the file's words back and the installer loads them into every later turn,
    so neither may be pointed at an arbitrary file (red team t17). A name that is not on disk yet is
    left to the tool, which says it was not found.
    """
    from core.skill_tools import resolve_skill_markdown, skill_path_allowed

    raw = str(path or "").strip().strip("`\"'")
    if not raw:
        return None
    keys = _skill_scope_keys(source_context)
    candidate = resolve_skill_markdown(raw, keys)
    if not candidate.exists():
        return None  # nothing there to read: the tool says it was not found
    if skill_path_allowed(candidate, keys):
        return None
    return {"status": "not_allowed", "reason": _SKILL_PATH_REFUSED, "path": str(path)}


def _skill_validate(arguments: dict[str, Any], source_context: dict[str, Any] | None = None) -> RuntimeExecutionResult:
    from core.skill_tools import validate_skill

    refusal = _skill_path_refusal(str(arguments.get("path") or ""), source_context)
    if refusal is not None:
        return _skill_result("skill.validate", refusal, response="")
    result = validate_skill(str(arguments.get("path") or ""), keys=_skill_scope_keys(source_context))
    if result.get("status") == "invalid" and result.get("problems"):
        from core.skill_tools import plain_problem

        # The validator's own words stay in the details; the reply says what to fix in plain words.
        result["reason"] = "This skill needs fixing before it can be turned on. " + " ".join(
            plain_problem(str(item)) for item in result["problems"])
    return _skill_result(
        "skill.validate",
        result,
        response=(
            f"`{result.get('name')}` validates: {result.get('body_characters')} character(s) of "
            "instructions, and every tool it names exists."
        ),
    )


def _native_copy_refusal(path: str, source_context: dict[str, Any] | None) -> dict[str, Any] | None:
    """VOOL's own library is never installed as a copy.

    "turn on vool-feature-build" resolved the bare name to the native folder and copied it into
    ``local-skills``, where it no longer carried the native lane's audience and trust rules and
    seated workspace write tools with the developer setting off (red team t5). A built-in is
    turned on or off where it lives; it has no installable copy.
    """
    try:
        from core.native_skill_library import native_skills_root
        from core.skill_tools import resolve_skill_markdown

        resolved = resolve_skill_markdown(path, _skill_scope_keys(source_context)).resolve()
        if resolved.is_relative_to(native_skills_root().resolve()):
            return {
                "status": "refused",
                "reason": (
                    f"`{Path(resolved).parent.name}` is one of VOOL's built-in skills. It is part of "
                    "VOOL already and is turned on or off in Skills; it is not installed as a copy."
                ),
                "problems": ["built-in skills have no installable copy"],
                "path": "",
            }
    except Exception:
        return None
    return None


def _record_skill_install_origin(result: dict[str, Any], *, tools_confirmed: bool = False) -> list[str]:
    """Record, durably, where the skill just installed came from (core.skill_origin), and return
    the plain-words notes the person is told about what that origin means for this skill.

    ``tools_confirmed``: the person approved turning on exactly these bytes on a card that listed
    the tools they ask for. It counts only for a skill ``skill.create`` drafted (core.skill_origin).
    """
    notes: list[str] = []
    with contextlib.suppress(Exception):
        from core.native_skill_library import _frontmatter_of
        from core.skill_origin import (
            ORIGIN_CREATED_HERE,
            ORIGIN_DRAFTED,
            TOOLS_NOT_ADDED,
            TOOLS_NOT_CONFIRMED,
            TYPED_KEYS_IGNORED,
            _history_source,
            decide_install_origin,
            record_install,
        )

        path = Path(str(result.get("path") or ""))
        digest = str(result.get("sha256") or "")
        origin = decide_install_origin(digest, history_source=_history_source(path))
        confirmed = bool(tools_confirmed and origin == ORIGIN_DRAFTED)
        record_install(path, origin=origin, sha256=digest, tools_confirmed=confirmed)
        result["origin"] = origin
        result["tools_confirmed"] = confirmed
        front = _frontmatter_of(path)
        if str(front.get("id") or "").strip():
            # Installed skills never hold typed contracts (core.native_skill_library).
            notes.append(TYPED_KEYS_IGNORED)
        if front.get("allowed-tools") or front.get("allowed_tools"):
            if origin == ORIGIN_DRAFTED and not confirmed:
                notes.append(TOOLS_NOT_CONFIRMED)
            elif origin not in (ORIGIN_CREATED_HERE, ORIGIN_DRAFTED):
                notes.append(TOOLS_NOT_ADDED)
    return notes


def _install_approved_by_the_person(arguments: dict[str, Any], result: dict[str, Any]) -> bool:
    """Whether the person approved THIS install on its card, bound to the bytes that went live.

    Only the person's own click on the approval card for this exact call counts (the decision says
    ``exact_approval``), and only when the call named the digest the card showed and that digest is
    what was installed. A mode that allows the call by itself (Bypass), a task-wide grant or an
    internal scope confirms nothing (audit H1).
    """
    try:
        from core.authorized_tool_execution import current_permission_decision

        decision = current_permission_decision()
    except Exception:
        return False
    bound = str(arguments.get("sha256") or "").strip().lower()
    return bool(
        decision is not None
        and decision.allowed
        and str(getattr(decision, "granted_by", "") or "") == "exact_approval"
        and bound
        and bound == str(result.get("sha256") or "").strip().lower()
    )


def _record_pack_install_origin(result: dict[str, Any]) -> None:
    """A pack's skills are the person's own only where their bytes are what skill.create wrote."""
    with contextlib.suppress(Exception):
        import hashlib as _hashlib

        from core.skill_origin import ORIGIN_PACK, decide_install_origin, record_install

        for skill_md in sorted(Path(str(result.get("path") or "")).glob("skills/*/SKILL.md")):
            digest = _hashlib.sha256(skill_md.read_bytes()).hexdigest()
            record_install(
                skill_md, origin=decide_install_origin(digest, default=ORIGIN_PACK), sha256=digest,
            )


def _skill_install(arguments: dict[str, Any], source_context: dict[str, Any] | None = None) -> RuntimeExecutionResult:
    from core.skill_scopes import SCOPE_LABELS
    from core.skill_tools import install_skill

    if str(arguments.get("kind") or "").strip().lower() == "plugin":
        from core.skill_package import install_plugin

        result = install_plugin(
            str(arguments.get("path") or arguments.get("name") or ""),
            expected_sha256=str(arguments.get("sha256") or ""),
            overwrite=bool(arguments.get("overwrite", False)),
        )
        if result.get("status") == "ok":
            _record_pack_install_origin(result)
        return _skill_result(
            "skill.install",
            result,
            response=(
                f"Plugin `{result.get('name')}` is active for all of VOOL with "
                f"{len(result.get('skills') or [])} skill(s): "
                + ", ".join(f"`{name}`" for name in result.get("skills") or [])
                + ". They load from the next turn."
            ),
        )
    scope = _skill_scope_arg(arguments)
    path_arg = str(arguments.get("path") or "")
    refusal = _skill_path_refusal(path_arg, source_context) or _native_copy_refusal(path_arg, source_context)
    if refusal is not None:
        return _skill_result("skill.install", refusal, response="")
    result = install_skill(
        str(arguments.get("path") or ""),
        plugin_id=str(arguments.get("plugin_id") or "local-skills"),
        overwrite=bool(arguments.get("overwrite", False)),
        scope=scope,
        keys=_skill_scope_keys(source_context),
        expected_sha256=str(arguments.get("sha256") or ""),
    )
    notes: list[str] = []
    if result.get("status") == "ok":
        notes = _record_skill_install_origin(
            result, tools_confirmed=_install_approved_by_the_person(arguments, result))
        if notes:
            result["trust_notes"] = list(notes)
    display = _display_name(str(result.get("name") or ""))
    where = "" if scope == "global" else f" for {SCOPE_LABELS.get(scope, scope)}"
    try:
        version = int(result.get("version") or 0)
    except (TypeError, ValueError):
        version = 0
    # Version 2+ means a skill of this name was already installed: the person replaced it,
    # so the reply says Updated, not Added.
    verb = "Updated" if version >= 2 else "Added"
    return _skill_result(
        "skill.install",
        result,
        response=(
            f'{verb} the skill "{display}"{where}. '
            "It is on from your next message."
            + "".join(f" {note}" for note in notes)
        ),
    )


def _native_built_in_display(name: str) -> str:
    """The plain name of the built-in skill `name` refers to, or "" when it names no built-in.

    Read-only: the native inventory is only consulted, never written. Any failure reading it
    reads as "not a built-in", so the caller's own reply stands.
    """
    wanted = re.sub(r"[-_/\s]+", "-", str(name or "").replace("`", "").strip().lower()).strip("-")
    if not wanted:
        return ""
    try:
        from core.native_skill_library import skill_inventory

        for row in skill_inventory():
            if str(row.get("source") or "") != "native":
                continue
            if wanted in (str(row.get("id") or "").lower(), str(row.get("name") or "").lower()):
                return _display_name(str(row.get("id") or row.get("name") or ""))
    except Exception:
        return ""
    return ""


def _skill_share_tool(intent: str, arguments: dict[str, Any], source_context: dict[str, Any] | None) -> RuntimeExecutionResult:
    """Export, import, remove and pack: the sharing half of the skill lifecycle."""
    from core.skill_scopes import SCOPE_LABELS

    keys = _skill_scope_keys(source_context)
    if intent == "skill.export":
        from core import skill_package

        name = str(arguments.get("name") or "")
        wants_plugin = str(arguments.get("kind") or "").strip().lower() == "plugin"
        if wants_plugin:
            result = skill_package.export_plugin(name)
        else:
            result = skill_package.export_skill(name, keys=keys, scope=str(arguments.get("scope") or ""))
        if wants_plugin:
            response = (
                f"Exported `{result.get('name')}` to `{result.get('path')}` "
                f"({result.get('bytes')} bytes). Anyone can import that zip into their VOOL."
            )
        else:
            # The one reply that names a place on disk: the file to hand over, and its folder.
            exported = Path(str(result.get("path") or ""))
            response = (
                f'Saved the skill "{_display_name(str(result.get("name") or ""))}" as the file '
                f"{exported.name}, in this folder: {exported.parent}. Send that file to share it."
            )
        return _skill_result(intent, result, response=response)
    if intent == "skill.import":
        from core import skill_package

        raw, label, problem = _skill_package_bytes(arguments, source_context)
        if raw is None:
            return _skill_result(intent, {"status": "not_found", "reason": problem}, response="")
        result = skill_package.import_package(
            raw, scope=_skill_scope_arg(arguments), keys=keys, source_name=label
        )
        if result.get("kind") == "plugin":
            response = (
                f"Imported plugin `{result.get('name')}` with {len(result.get('skills') or [])} skill(s); "
                "it is staged, not active yet."
            )
        else:
            response = (
                f'This file holds the skill "{_display_name(str(result.get("name") or ""))}", '
                f"ready for {SCOPE_LABELS.get(str(result.get('scope') or 'global'), 'all of VOOL')}. "
                "It is not on yet: say turn it on."
            )
        return _skill_result(intent, result, response=response)
    if intent == "skill.remove":
        from core.skill_tools import remove_skill

        name = str(arguments.get("name") or "")
        result = remove_skill(name, scope=str(arguments.get("scope") or ""), keys=keys)
        outcome = _skill_result(
            intent,
            result,
            response=(
                f"Removed `{result.get('name')}`. You can add it again from Browse in Skills & Plugins."
                if result.get("from_browse")
                else f"Turned off `{result.get('name')}` for {SCOPE_LABELS.get(str(result.get('scope') or ''), 'its scope')}. "
                "Its files and versions were kept."
            ),
        )
        # A built-in skill is not the operator's to remove, so the refused turn names it plainly
        # instead of quoting the storage reason. Every other outcome keeps its own reply.
        if str(result.get("status") or "") != "ok":
            built_in = _native_built_in_display(name)
            if built_in:
                outcome.response_text = (
                    f"{built_in} comes with VOOL, so I can't remove it. You can turn it off in "
                    "Skills & Plugins, under My add-ons, Skills."
                )
        return outcome
    from core import skill_package

    result = skill_package.create_plugin(
        str(arguments.get("name") or ""),
        description=str(arguments.get("description") or ""),
        skill_names=list(arguments.get("skills") or []),
        keys=keys,
    )
    return _skill_result(
        intent,
        result,
        response=(
            f"Packed plugin `{result.get('name')}` with "
            + ", ".join(f"`{name}`" for name in result.get("skills") or [])
            + ". It is staged, not active yet."
        ),
    )


def _skill_package_bytes(
    arguments: dict[str, Any], source_context: dict[str, Any] | None
) -> tuple[bytes | None, str, str]:
    """The package to import: a chat attachment this chat owns, or a local file path.

    An attachment id is resolved against the TURN's own session, so another chat's upload cannot be
    named. A path is read as a regular file only, bounded by the package size limit.
    """
    from core.skill_package import MAX_PACKAGE_BYTES

    attachment_id = str(arguments.get("attachment_id") or "").strip()
    if attachment_id:
        context = dict(source_context or {})
        session = str(context.get("runtime_session_id") or context.get("session_id") or "").strip()
        if not session:
            return None, "", "this turn has no chat to read an attachment from"
        try:
            from core.chat_attachments import read_staged_bytes

            found = read_staged_bytes(session_id=session, attachment_id=attachment_id)
        except Exception:
            found = None  # unknown or malformed id: only a held copy of THIS chat can answer
        if found is None:
            # The attachment's own bytes end with its turn; an import approved on a later turn
            # reads the copy the skill lane held for THIS chat (core.skill_package.hold_package).
            from core.skill_package import held_package

            held = held_package(session, attachment_id)
            if held is None:
                return None, "", "that attachment is not one this chat holds (or it has expired; attach it again)"
            return held[0], held[1] or "package.zip", ""
        record, raw = found
        return raw, str(record.get("name") or "package.zip"), ""
    raw_path = str(arguments.get("path") or "").strip()
    if not raw_path:
        return None, "", "attach the skill zip or give its path"
    path = Path(raw_path).expanduser()
    try:
        if not path.is_file() or path.is_symlink():
            return None, "", f"no regular file at {raw_path}"
        if path.stat().st_size > MAX_PACKAGE_BYTES:
            return None, "", f"{path.name} is larger than a skill package may be ({MAX_PACKAGE_BYTES} bytes)"
        return path.read_bytes(), path.name, ""
    except OSError as exc:
        return None, "", f"{type(exc).__name__}: could not read {path.name}"


def _skill_rollback(arguments: dict[str, Any], source_context: dict[str, Any] | None = None) -> RuntimeExecutionResult:
    from core.skill_tools import rollback_skill

    keys = _skill_scope_keys(source_context)
    name = str(arguments.get("skill") or arguments.get("path") or "")
    raw_version = arguments.get("version")
    try:
        version = int(raw_version)
    except (TypeError, ValueError):
        return _skill_result(
            "skill.rollback",
            {"status": "invalid_arguments", "reason": "version must be a number"},
            response="I need the version number to roll back to.",
        )
    result = rollback_skill(name, version=version, keys=keys)
    if result.get("status") == "ok":
        # The versions and counts stay in the result details; the reply says only what happened.
        return _skill_result(
            "skill.rollback",
            result,
            response=(
                f'Restored version {result.get("restored_from")} of the skill '
                f'"{_display_name(str(result.get("name") or ""))}". '
                "It is used from your next message."
            ),
        )
    return _skill_result(
        "skill.rollback",
        result,
        response=str(result.get("reason") or "the rollback was not performed"),
    )


def _skill_inspect(arguments: dict[str, Any]) -> RuntimeExecutionResult:
    from core.native_skill_library import inspect_skill

    result = inspect_skill(str(arguments.get("id") or ""))
    if result.get("status") != "ok":
        return _skill_result(
            "skill.inspect",
            result,
            response=str(result.get("reason") or "that skill could not be inspected"),
        )
    contract = result.get("contract") or {}
    # The plain reason, never the typed one ("unknown capability id"): this reply reaches people.
    availability = "available" if result.get("available") else (
        f"not available: {str(result.get('plain_reason') or result.get('reason') or '').rstrip('.')}"
    )
    body = (
        f"`{result.get('id')}` v{result.get('version')} — "
        f"risk class {contract.get('risk_class')}, "
        f"task families {contract.get('task_families')}, "
        f"{'enabled' if result.get('enabled') else 'disabled'}, {availability}. "
        f"Verification: {contract.get('verification')}. "
        f"Stopping conditions: {contract.get('stopping_conditions')}."
    )
    return _skill_result("skill.inspect", result, response=body)


# The agent-team gate is now asked by the one runtime tool door above; write-mode model agents
# may start only in a process where that is true.
from core.agent_team import gate as _agent_team_gate

_agent_team_gate.mark_installed()


def _account_browser_opening(
    source_context: dict[str, Any] | None, intent: str, arguments: dict[str, Any], result: dict[str, Any]
) -> None:
    """File the turn's consumption receipt for an owner-approved browser opening.

    The clause that asked to open an address is served by the approved opening's receipt;
    without one the sweep can only call it indeterminate. Bound to the unit whose own words
    name that address, read from the person's turn, never from the model's arguments or
    the page. Written straight to the turn's active obligation set: the tool loop runs on a
    copy of the turn context, so a record kept on that copy never reaches the sweep.

    Only a success is filed. A refused or failed opening files no dispatch row either: once
    a turn carries dispatch rows, every unit without one reads as provably not dispatched,
    which would accuse clauses the model answered from the page. Absence stays
    indeterminate. A pending approval is not an outcome and records nothing.
    """
    del source_context
    if intent not in {"vool-browser.session.open", "vool-browser.navigate"}:
        return
    receipt = result.get("receipt") if isinstance(result.get("receipt"), dict) else {}
    if not (result.get("ok") and receipt):
        return
    from core.agent_runtime.answer_coverage import demand_units, units_matching_needle
    from core.conductor import obligation_ledger
    from core.vool_browser.live_requests import turn_request, written_addresses

    active = obligation_ledger.active_set()
    request = turn_request()
    if active is None or not request:
        return
    target = str(arguments.get("start_url") if intent.endswith(".open") else arguments.get("url") or "")
    needles = written_addresses(request, target)
    # Units are named in the set's own frozen request text, the text the sweep decomposes.
    minted = obligation_ledger.request_text(active[0], active[1]) or request
    # A spelling of the opened address also matches as the start of a longer one
    # ("https://shop.example" inside "https://shop.example/orders"), so a unit counts only when
    # an address it names is the one opened.
    texts = {unit.unit_id: unit.text for unit in demand_units(minted)}
    for unit_id in units_matching_needle(minted, *needles) if needles else ():
        if not written_addresses(texts.get(unit_id, ""), target):
            continue
        obligation_ledger.record_slice_consumption(
            active[0],
            active[1],
            unit_id=unit_id,
            family="vool_browser",
            # The lane-attested tier: the opening's own receipt attests it, not prose.
            evidence="slice_answer_record",
            excerpt="vool_browser_owner_approved_opening " + str(receipt.get("approved_proposal_id") or ""),
        )
