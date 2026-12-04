from __future__ import annotations

import itertools
import json
import re
from pathlib import Path
from typing import Any

from core.execution.constants import machine_process_sort
from core.reasoning_engine import Plan

from .models import OperatorActionIntent, OperatorActionResult
from .when import format_due_time, has_passed


def _shown_place(path: Any) -> str:
    """A place as the person reads it: "your home folder" or "~/Downloads", never the absolute home path
    (the account name is in it). Skills A/B on the v0.8 head (2026-11-13) measured the largest-items reply
    opening with the absolute home path; the storage scan said it the same way."""
    try:
        resolved = Path(str(path)).expanduser().resolve()
        relative = resolved.relative_to(Path.home().resolve())
    except Exception:
        return str(path)
    return "your home folder" if str(relative) in {"", "."} else f"~/{relative.as_posix()}"

def _percent(value: Any) -> float:
    """A process row's percentage as a sortable float; unreadable values rank last, never crash."""
    try:
        return float(value)
    except (TypeError, ValueError):
        return -1.0


def handle_list_tools(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    operator_capability_ledger_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    """THE tool navigator: the real catalog by family, availability, reason and count.

    This report used to list only the eight operator-lane tools, which a model
    could only read as "the operator lane is the whole tool surface" (census
    a6c8e3c4, invariant 8). The operator lane's own ledger still feeds the
    operator family's availability truth; the table itself is the whole runtime.
    """
    del intent, session_id
    from core.tool_navigator import catalog_family_table, render_family_table, render_source_table, source_table

    ledger = operator_capability_ledger_fn()
    available = [entry for entry in ledger if entry.get("supported")]
    unavailable = [entry for entry in ledger if not entry.get("supported")]
    families = catalog_family_table()
    sources = source_table()
    audit_log_fn(
        "operator_action_list_tools",
        target_id=task_id,
        target_type="task",
        details={
            "available_tool_ids": [str(entry.get("capability_id") or "").strip() for entry in available],
            "families": [
                {
                    "family": row.get("family"),
                    "available_count": row.get("available_count"),
                    "unavailable_count": row.get("unavailable_count"),
                }
                for row in families
            ],
        },
    )
    return OperatorActionResult(
        ok=True,
        status="reported",
        response_text=render_family_table(families) + "\n" + render_source_table(sources),
        details={
            "families": families,
            "sources": sources,
            # Operator-lane detail preserved for callers that read the ledger
            # shape (Activity attribution, capability truth probes).
            "available_tools": available,
            "unavailable_tools": unavailable,
        },
    )


def handle_inspect_processes(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    evaluate_local_action_fn: Any,
    inspect_processes_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    del session_id
    gate = evaluate_local_action_fn(
        "inspect_processes",
        destructive=False,
        user_approved=True,
    )
    if gate.mode not in {"execute", "sandbox"}:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=f"I can't inspect running processes right now: {gate.reason}",
            details={"gate_mode": gate.mode},
        )
    rows = inspect_processes_fn()
    if not rows:
        return OperatorActionResult(
            ok=False,
            status="unavailable",
            response_text="I couldn't inspect running processes on this host.",
            details={},
        )
    # Rank by what was ASKED for. This lane used to emit one fixed "combined CPU and memory
    # pressure" order for every phrasing, so "give me the top processes by memory" was answered,
    # measured live 2026-07-31, with a list headed by a process using 0.6% of memory while the
    # 30.7% one sat fourth. `machine_process_sort` already reads the requested ranking correctly --
    # it was simply never consulted here, because the handler dropped `intent` on its first line.
    sort_key = machine_process_sort(getattr(intent, "raw_text", "") or "")
    field = "cpu_percent" if sort_key == "cpu" else "mem_percent"
    rows = sorted(rows, key=lambda row: _percent(row.get(field)), reverse=True)
    heading = "CPU" if sort_key == "cpu" else "memory"
    lines = [f"Top running processes by {heading}:"]
    for row in rows[:6]:
        # A row the platform could not measure is reported as unknown rather than formatted. This
        # line raised TypeError on a None percentage, which took down the entire process read over
        # one unreadable field.
        cpu = _percent(row.get("cpu_percent"))
        mem = _percent(row.get("mem_percent"))
        cpu_text = f"{cpu:.1f}%" if cpu >= 0 else "unknown"
        mem_text = f"{mem:.1f}%" if mem >= 0 else "unknown"
        lines.append(f"- PID {row['pid']} {row['name']}: CPU {cpu_text} | MEM {mem_text}")
    audit_log_fn(
        "operator_action_inspect_processes",
        target_id=task_id,
        target_type="task",
        details={"top_processes": rows[:6]},
    )
    return OperatorActionResult(
        ok=True,
        status="reported",
        response_text="\n".join(lines),
        details={"top_processes": rows[:6]},
    )


def handle_inspect_services(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    evaluate_local_action_fn: Any,
    inspect_services_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    del intent, session_id
    gate = evaluate_local_action_fn(
        "inspect_services",
        destructive=False,
        user_approved=True,
    )
    if gate.mode not in {"execute", "sandbox"}:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=f"I can't inspect services right now: {gate.reason}",
            details={"gate_mode": gate.mode},
        )
    rows = inspect_services_fn()
    if not rows:
        return OperatorActionResult(
            ok=False,
            status="unavailable",
            response_text="I couldn't inspect services or startup agents on this host.",
            details={},
        )
    lines = ["Visible services or startup agents:"]
    for row in rows[:8]:
        state = str(row.get("state") or "unknown")
        label = str(row.get("name") or "unknown")
        detail = str(row.get("detail") or "").strip()
        if detail:
            lines.append(f"- {label}: {state} | {detail}")
        else:
            lines.append(f"- {label}: {state}")
    audit_log_fn(
        "operator_action_inspect_services",
        target_id=task_id,
        target_type="task",
        details={"services": rows[:8]},
    )
    return OperatorActionResult(
        ok=True,
        status="reported",
        response_text="\n".join(lines),
        details={"services": rows[:8]},
    )


def handle_inspect_disk_usage(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    evaluate_local_action_fn: Any,
    resolve_target_path_fn: Any,
    inspect_storage_fn: Any,
    candidate_cleanup_roots_fn: Any,
    path_size_fn: Any,
    create_pending_action_fn: Any,
    fmt_bytes_fn: Any,
    monotonic_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    gate = evaluate_local_action_fn(
        "inspect_disk_usage",
        destructive=False,
        user_approved=True,
        reads_workspace=True,
    )
    if gate.mode not in {"execute", "sandbox"}:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=f"I can't inspect storage right now: {gate.reason}",
            details={"gate_mode": gate.mode},
        )

    target = resolve_target_path_fn(intent.target_path)
    if not target.exists():
        return OperatorActionResult(
            ok=False,
            status="missing_path",
            response_text=f"I couldn't inspect storage because this path does not exist: {target}",
            details={"target_path": str(target)},
        )

    summary = inspect_storage_fn(target)
    cleanup_roots = candidate_cleanup_roots_fn(intent.target_path)
    preview_total = int(sum(path_size_fn(path, deadline=monotonic_fn() + 0.8)["bytes"] for path in cleanup_roots))
    pending_action_id = None
    if cleanup_roots:
        pending_action_id = create_pending_action_fn(
            session_id=session_id,
            task_id=task_id,
            action_kind="cleanup_temp_files",
            scope={
                "paths": [str(path) for path in cleanup_roots],
                "target_path": str(target),
                "bytes_preview": preview_total,
            },
        )

    lines = [
        f"Storage scan for {_shown_place(target)}",
        f"Free space on volume: {fmt_bytes_fn(summary['disk_free_bytes'])} / {fmt_bytes_fn(summary['disk_total_bytes'])}",
    ]
    if summary["top_entries"]:
        lines.append("Largest entries:")
        for row in summary["top_entries"][:6]:
            marker = " (approx)" if row.get("approximate") else ""
            lines.append(f"- {row['name']}: {fmt_bytes_fn(int(row['bytes']))}{marker}")
    else:
        lines.append("No large entries were found in the requested scope.")

    if cleanup_roots:
        lines.append("")
        lines.append(f"Safe temp cleanup preview: {fmt_bytes_fn(preview_total)} across {len(cleanup_roots)} bounded temp root(s).")
        for path in cleanup_roots[:4]:
            lines.append(f"- {_shown_place(path)}")
        lines.append("")
        lines.append(
            f"If you want me to execute it, reply with: clean all temp files. Pending action id: {pending_action_id}"
        )

    audit_log_fn(
        "operator_action_inspect_disk_usage",
        target_id=task_id,
        target_type="task",
        details={
            "target_path": str(target),
            "cleanup_roots": [str(path) for path in cleanup_roots],
            "pending_action_id": pending_action_id,
        },
    )

    return OperatorActionResult(
        ok=True,
        status="reported",
        response_text="\n".join(lines),
        details={
            "target_path": str(target),
            "pending_action_id": pending_action_id,
            "cleanup_roots": [str(path) for path in cleanup_roots],
            "top_entries": summary["top_entries"],
        },
    )


def handle_cleanup_temp_files(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_pending_action_fn: Any,
    inspect_disk_usage_handler: Any,
    operator_intent_cls: Any,
    evaluate_local_action_fn: Any,
    path_size_fn: Any,
    delete_children_fn: Any,
    mark_action_executed_fn: Any,
    fmt_bytes_fn: Any,
    monotonic_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    pending = load_pending_action_fn(session_id=session_id, action_kind="cleanup_temp_files", action_id=intent.action_id)
    if pending is None:
        preview = inspect_disk_usage_handler(
            operator_intent_cls(kind="inspect_disk_usage", target_path=intent.target_path),
            task_id=task_id,
            session_id=session_id,
        )
        preview.response_text += "\nCleanup was not executed because there was no approved pending cleanup plan yet."
        preview.details["requires_user_approval"] = True
        return preview

    gate = evaluate_local_action_fn(
        "cleanup_temp_files",
        destructive=True,
        user_approved=bool(intent.approval_requested),
        writes_workspace=True,
    )
    if gate.requires_user_approval and not intent.approval_requested:
        return OperatorActionResult(
            ok=False,
            status="approval_required",
            response_text=(
                "Temp cleanup is ready but still needs explicit approval. "
                f"Reply with: approve cleanup {pending['action_id']} or just say clean all temp files."
            ),
            details={"action_id": pending["action_id"]},
        )
    if gate.mode not in {"execute", "sandbox"}:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=f"I can't run temp cleanup right now: {gate.reason}",
            details={"gate_mode": gate.mode},
        )

    scope = json.loads(str(pending.get("scope_json") or "{}"))
    cleanup_paths = [Path(str(value)).expanduser() for value in scope.get("paths") or []]
    before_total = 0
    after_total = 0
    deleted_files = 0
    deleted_dirs = 0
    errors: list[str] = []
    for root in cleanup_paths:
        if not root.exists():
            continue
        before_info = path_size_fn(root, deadline=monotonic_fn() + 1.2)
        before_total += int(before_info["bytes"])
        counts = delete_children_fn(root)
        deleted_files += int(counts["deleted_files"])
        deleted_dirs += int(counts["deleted_dirs"])
        errors.extend([str(item) for item in counts["errors"]])
        after_info = path_size_fn(root, deadline=monotonic_fn() + 1.2)
        after_total += int(after_info["bytes"])

    reclaimed = max(0, before_total - after_total)
    mark_action_executed_fn(
        pending["action_id"],
        result={
            "before_bytes": before_total,
            "after_bytes": after_total,
            "reclaimed_bytes": reclaimed,
            "deleted_files": deleted_files,
            "deleted_dirs": deleted_dirs,
            "errors": errors,
        },
    )

    learned_plan = Plan(
        summary="Verified user-space temp cleanup workflow with approval and before/after verification.",
        abstract_steps=[
            "inspect bounded temp roots",
            "prepare cleanup preview",
            "require explicit user approval",
            "delete child entries inside temp roots",
            "verify reclaimed space after cleanup",
        ],
        confidence=0.93 if reclaimed > 0 and not errors else 0.82,
        risk_flags=[],
        simulation_steps=[],
        safe_actions=[{"action": "cleanup_temp_files", "paths": [str(path) for path in cleanup_paths]}],
        reads_workspace=True,
        writes_workspace=True,
        requests_network=False,
        requests_subprocess=False,
        evidence_sources=["local_operator:cleanup_temp_files"],
    )

    response = (
        f"Temp cleanup finished. Reclaimed {fmt_bytes_fn(reclaimed)} "
        f"by deleting {deleted_files} files and {deleted_dirs} directories."
    )
    if errors:
        response += f" Some entries could not be removed ({len(errors)} issue(s))."

    audit_log_fn(
        "operator_action_cleanup_temp_files",
        target_id=task_id,
        target_type="task",
        details={
            "action_id": pending["action_id"],
            "paths": [str(path) for path in cleanup_paths],
            "reclaimed_bytes": reclaimed,
            "deleted_files": deleted_files,
            "deleted_dirs": deleted_dirs,
            "error_count": len(errors),
        },
    )

    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=response,
        details={
            "action_id": pending["action_id"],
            "reclaimed_bytes": reclaimed,
            "deleted_files": deleted_files,
            "deleted_dirs": deleted_dirs,
            "error_count": len(errors),
        },
        learned_plan=learned_plan,
    )


def _preview_new_move(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_pending_action_fn: Any,
    parse_move_request_fn: Any,
    validate_move_scope_fn: Any,
    resolved_move_target_fn: Any,
    create_pending_action_fn: Any,
    resolve_everyday_move_fn: Any,
) -> OperatorActionResult:
    parsed = parse_move_request_fn(
        intent.raw_text,
        fallback_source=intent.target_path,
        fallback_destination=intent.destination_path,
    )
    if not parsed and resolve_everyday_move_fn is not None and not intent.target_path:
        # "move the cat photo from Pictures to my Desktop": find the one file it means.
        resolved = resolve_everyday_move_fn(intent.raw_text)
        if isinstance(resolved, str):
            return OperatorActionResult(ok=False, status="needs_choice", response_text=resolved, details={})
        parsed = resolved
    if not parsed:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=(
                "I can move or archive a bounded local path, but I need a quoted source path. "
                'Use a format like: move "/path/to/source" to "/path/to/archive" '
                'or archive "/path/to/source"'
            ),
            details={},
        )
    source = Path(str(parsed["source_path"])).expanduser()
    destination_dir = Path(str(parsed["destination_dir"])).expanduser()
    validation_error = validate_move_scope_fn(source, destination_dir)
    if validation_error:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=validation_error,
            details={
                "source_path": str(source),
                "destination_dir": str(destination_dir),
            },
        )
    final_path = resolved_move_target_fn(source, destination_dir)
    if final_path.exists():
        return OperatorActionResult(
            ok=False,
            status="conflict",
            response_text=f"I won't move {source} because the destination already exists: {final_path}",
            details={
                "source_path": str(source),
                "destination_path": str(final_path),
            },
        )
    # The same move asked again ("... tomorrow", "... Actually, don't move it") keeps its preview waiting
    # instead of replacing it, and never runs it: only an approval reaches a pending move.
    latest = load_pending_action_fn(session_id=session_id, action_kind="move_path", action_id=None)
    if latest:
        latest_scope = json.loads(str(latest.get("scope_json") or "{}"))
        if (latest_scope.get("source_path"), latest_scope.get("destination_path")) == (str(source), str(final_path)):
            return OperatorActionResult(
                ok=True,
                status="approval_required",
                response_text=(
                    f"Move preview ready.\n"
                    f"- Source: {source}\n"
                    f"- Destination: {final_path}\n\n"
                    f"Reply with: approve move {latest['action_id']}"
                ),
                details={
                    "action_id": latest["action_id"],
                    "source_path": str(source),
                    "destination_dir": str(destination_dir),
                    "destination_path": str(final_path),
                },
            )
    action_id = create_pending_action_fn(
        session_id=session_id,
        task_id=task_id,
        action_kind="move_path",
        scope={
            "source_path": str(source),
            "destination_dir": str(destination_dir),
            "destination_path": str(final_path),
        },
    )
    return OperatorActionResult(
        ok=True,
        status="approval_required",
        response_text=(
            f"Move preview ready.\n"
            f"- Source: {source}\n"
            f"- Destination: {final_path}\n\n"
            f"Reply with: approve move {action_id}"
        ),
        details={
            "action_id": action_id,
            "source_path": str(source),
            "destination_dir": str(destination_dir),
            "destination_path": str(final_path),
        },
    )


def handle_move_path(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_pending_action_fn: Any,
    parse_move_request_fn: Any,
    validate_move_scope_fn: Any,
    resolved_move_target_fn: Any,
    create_pending_action_fn: Any,
    mark_action_executed_fn: Any,
    evaluate_local_action_fn: Any,
    move_fn: Any,
    audit_log_fn: Any,
    resolve_everyday_move_fn: Any = None,
) -> OperatorActionResult:
    # Only an approval that names its id reaches a pending move. A request without one ("move the dog photo
    # to my desktop, go ahead") is a NEW move: picking the session's latest pending move instead ran the
    # earlier, different move (review 2026-10-28).
    pending = (
        load_pending_action_fn(session_id=session_id, action_kind="move_path", action_id=intent.action_id)
        if intent.action_id
        else None
    )
    if pending is None and intent.action_id:
        return OperatorActionResult(
            ok=False,
            status="missing_action",
            response_text="That move is no longer waiting for approval, so nothing was moved.",
            details={"action_id": intent.action_id},
        )
    if pending is None:
        result = _preview_new_move(
            intent,
            task_id=task_id,
            session_id=session_id,
            load_pending_action_fn=load_pending_action_fn,
            parse_move_request_fn=parse_move_request_fn,
            validate_move_scope_fn=validate_move_scope_fn,
            resolved_move_target_fn=resolved_move_target_fn,
            create_pending_action_fn=create_pending_action_fn,
            resolve_everyday_move_fn=resolve_everyday_move_fn,
        )
        if not result.ok:
            # A new move that could not be prepared leaves an earlier preview waiting: say so.
            waiting = load_pending_action_fn(session_id=session_id, action_kind="move_path", action_id=None)
            if waiting:
                result.response_text += (
                    "\n\nYour earlier move still needs explicit approval. "
                    f"Reply with: approve move {waiting['action_id']}"
                )
        return result

    gate = evaluate_local_action_fn(
        "move_path",
        destructive=True,
        user_approved=bool(intent.approval_requested),
        writes_workspace=True,
    )
    if gate.requires_user_approval and not intent.approval_requested:
        return OperatorActionResult(
            ok=False,
            status="approval_required",
            response_text=(
                "The move/archive action is ready but still needs explicit approval. "
                f"Reply with: approve move {pending['action_id']}"
            ),
            details={"action_id": pending["action_id"]},
        )
    if gate.mode not in {"execute", "sandbox"}:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=f"I can't move that path right now: {gate.reason}",
            details={"gate_mode": gate.mode},
        )

    scope = json.loads(str(pending.get("scope_json") or "{}"))
    source = Path(str(scope.get("source_path") or "")).expanduser()
    destination_dir = Path(str(scope.get("destination_dir") or "")).expanduser()
    final_path = Path(str(scope.get("destination_path") or "")).expanduser()
    validation_error = validate_move_scope_fn(source, destination_dir)
    if validation_error:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=validation_error,
            details={
                "action_id": pending["action_id"],
                "source_path": str(source),
                "destination_dir": str(destination_dir),
            },
        )
    if not source.exists():
        return OperatorActionResult(
            ok=False,
            status="missing_path",
            response_text=f"I can't move this path because it no longer exists: {source}",
            details={"action_id": pending["action_id"], "source_path": str(source)},
        )
    destination_dir.mkdir(parents=True, exist_ok=True)
    if final_path.exists():
        return OperatorActionResult(
            ok=False,
            status="conflict",
            response_text=f"I won't overwrite an existing destination: {final_path}",
            details={"action_id": pending["action_id"], "destination_path": str(final_path)},
        )
    try:
        move_fn(str(source), str(final_path))
    except Exception as exc:
        return OperatorActionResult(
            ok=False,
            status="execution_failed",
            response_text=f"I couldn't move {source} to {final_path}: {exc}",
            details={
                "action_id": pending["action_id"],
                "source_path": str(source),
                "destination_path": str(final_path),
                "error": str(exc),
            },
        )
    verified = final_path.exists() and not source.exists()
    mark_action_executed_fn(
        pending["action_id"],
        result={
            "source_path": str(source),
            "destination_path": str(final_path),
            "verified": verified,
        },
    )
    learned_plan = Plan(
        summary="Verified bounded file move/archive workflow with preview, approval, relocation, and post-move verification.",
        abstract_steps=[
            "validate the requested source and destination paths",
            "prepare a move preview",
            "require explicit user approval",
            "move the source into the approved destination",
            "verify the new path exists and the original path is gone",
        ],
        confidence=0.9 if verified else 0.72,
        risk_flags=[],
        simulation_steps=[],
        safe_actions=[{"action": "move_path", "source_path": str(source), "destination_path": str(final_path)}],
        reads_workspace=True,
        writes_workspace=True,
        requests_network=False,
        requests_subprocess=False,
        evidence_sources=["local_operator:move_path"],
    )
    audit_log_fn(
        "operator_action_move_path",
        target_id=task_id,
        target_type="task",
        details={
            "action_id": pending["action_id"],
            "source_path": str(source),
            "destination_path": str(final_path),
            "verified": verified,
        },
    )
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=f"Move finished. {source.name} is now at {final_path}",
        details={
            "action_id": pending["action_id"],
            "source_path": str(source),
            "destination_path": str(final_path),
            "verified": verified,
        },
        learned_plan=learned_plan,
    )


def handle_make_directory(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_pending_action_fn: Any,
    create_pending_action_fn: Any,
    mark_action_executed_fn: Any,
    evaluate_local_action_fn: Any,
    resolve_machine_directory_fn: Any,
    home_label_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    """One new folder on one of the owner's own home roots (Desktop/Downloads/Documents), previewed first.

    The exact path is resolved through the machine write authority (`resolve_machine_directory_fn`):
    the owner's home roots only, never VOOL's own runtime home or state, and no path on the deny
    list — the authority refuses, it is never widened here. Like the move: only an approval that
    names its id reaches a pending folder; a request without one is a NEW folder request; and the
    resolution runs again at execution time, so the guard decides, not the preview.
    """
    pending = (
        load_pending_action_fn(session_id=session_id, action_kind="make_directory", action_id=intent.action_id)
        if intent.action_id
        else None
    )
    if pending is None and intent.action_id:
        return OperatorActionResult(
            ok=False,
            status="missing_action",
            response_text="That folder request is no longer waiting for approval, so nothing was created.",
            details={"action_id": intent.action_id},
        )
    if pending is None:
        return _preview_new_folder(
            intent,
            task_id=task_id,
            session_id=session_id,
            load_pending_action_fn=load_pending_action_fn,
            create_pending_action_fn=create_pending_action_fn,
            resolve_machine_directory_fn=resolve_machine_directory_fn,
            home_label_fn=home_label_fn,
        )
    gate = evaluate_local_action_fn(
        "make_directory",
        destructive=False,
        user_approved=bool(intent.approval_requested),
    )
    # The gate never asks approval for a non-destructive folder, so the handler does: a pending folder is
    # created only by a request that approves it, whatever else carries its id.
    if not intent.approval_requested:
        return OperatorActionResult(
            ok=False,
            status="approval_required",
            response_text=(
                "The folder request is ready but still needs explicit approval. "
                f"Reply with: approve folder {pending['action_id']}"
            ),
            details={"action_id": pending["action_id"]},
        )
    if gate.mode not in {"execute", "sandbox"}:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=f"I can't create that folder right now: {gate.reason}",
            details={"gate_mode": gate.mode},
        )
    scope = json.loads(str(pending.get("scope_json") or "{}"))
    previewed = str(scope.get("target_path") or "")
    # Re-resolved from the place and name the preview asked about, the same words the preview resolved: the stored
    # path is the real (link-followed) place, whose own folder names need not be Desktop, Downloads or Documents.
    asked = (
        f"~/{scope['root']}/{scope['name']}"
        if isinstance(scope.get("root"), str) and isinstance(scope.get("name"), str) and scope["root"] and scope["name"]
        else previewed
    )
    try:
        resolved = resolve_machine_directory_fn(asked, write=True)
    except ValueError as exc:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=str(exc),
            details={"action_id": pending["action_id"], "target_path": previewed},
        )
    if resolved.exists() and not resolved.is_dir():
        return OperatorActionResult(
            ok=False,
            status="conflict",
            response_text=f"I won't replace the file at {home_label_fn(resolved)} with a folder.",
            details={"action_id": pending["action_id"], "target_path": str(resolved)},
        )
    already_present = resolved.is_dir()
    resolved.mkdir(parents=True, exist_ok=True)
    verified = resolved.is_dir()
    mark_action_executed_fn(
        pending["action_id"],
        result={"target_path": str(resolved), "verified": verified, "already_present": already_present},
    )
    audit_log_fn(
        "operator_action_make_directory",
        target_id=task_id,
        target_type="task",
        details={
            "action_id": pending["action_id"],
            "target_path": str(resolved),
            "verified": verified,
        },
    )
    learned_plan = Plan(
        summary="Verified bounded folder setup workflow with preview, approval, creation, and post-check.",
        abstract_steps=[
            "resolve the folder's name and the owner's own root it belongs in",
            "prepare a folder preview",
            "require explicit user approval",
            "create the folder inside the approved root",
            "verify the folder exists",
        ],
        confidence=0.9 if verified else 0.72,
        risk_flags=[],
        simulation_steps=[],
        safe_actions=[{"action": "make_directory", "target_path": str(resolved)}],
        reads_workspace=False,
        writes_workspace=True,
        requests_network=False,
        requests_subprocess=False,
        evidence_sources=["local_operator:make_directory"],
    )
    if already_present:
        outcome = "already existed, so nothing was changed"
    else:
        outcome = "is created" if verified else "could not be verified"
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=f"Folder ready. {home_label_fn(resolved)} {outcome}.",
        details={
            "action_id": pending["action_id"],
            "target_path": str(resolved),
            "verified": verified,
        },
        learned_plan=learned_plan,
    )


def _preview_new_folder(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_pending_action_fn: Any,
    create_pending_action_fn: Any,
    resolve_machine_directory_fn: Any,
    home_label_fn: Any,
) -> OperatorActionResult:
    name = str(intent.target_label or "").strip(" '\"")
    place = str(intent.destination_path or "").strip()
    if not name or not place:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=(
                "Tell me the folder's name and where it belongs (Desktop, Downloads, or Documents), "
                "and I'll show you exactly what will be created before anything is."
            ),
            details={},
        )
    try:
        target = resolve_machine_directory_fn(f"~/{place}/{name}", write=True)
    except ValueError as exc:
        return OperatorActionResult(
            ok=False,
            status="not_allowed",
            response_text=str(exc),
            details={},
        )
    # The same folder asked again keeps its preview waiting instead of replacing it: only an
    # approval reaches a pending folder (the move's own law, review 2026-10-28).
    latest = load_pending_action_fn(session_id=session_id, action_kind="make_directory", action_id=None)
    if latest:
        latest_scope = json.loads(str(latest.get("scope_json") or "{}"))
        if latest_scope.get("target_path") == str(target):
            return OperatorActionResult(
                ok=True,
                status="approval_required",
                response_text=(
                    f"Folder preview ready.\n"
                    f"- Folder: {home_label_fn(target)}\n\n"
                    f"Reply with: approve folder {latest['action_id']}"
                ),
                details={
                    "action_id": latest["action_id"],
                    "target_path": str(target),
                },
            )
    action_id = create_pending_action_fn(
        session_id=session_id,
        task_id=task_id,
        action_kind="make_directory",
        scope={"target_path": str(target), "name": name, "root": place},
    )
    return OperatorActionResult(
        ok=True,
        status="approval_required",
        response_text=(
            f"Folder preview ready.\n"
            f"- Folder: {home_label_fn(target)}\n\n"
            f"Reply with: approve folder {action_id}"
        ),
        details={
            "action_id": action_id,
            "target_path": str(target),
        },
    )


def handle_schedule_calendar_event(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_pending_action_fn: Any,
    parse_calendar_request_fn: Any,
    create_pending_action_fn: Any,
    evaluate_local_action_fn: Any,
    operator_intent_cls: Any,
    render_ics_fn: Any,
    mark_action_executed_fn: Any,
    data_path_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    pending = load_pending_action_fn(
        session_id=session_id,
        action_kind="schedule_calendar_event",
        action_id=intent.action_id,
    )
    if pending is None:
        parsed = parse_calendar_request_fn(intent.raw_text)
        if not parsed:
            return OperatorActionResult(
                ok=False,
                status="invalid_request",
                response_text=(
                    "I can schedule a meeting, but I need a title and time. "
                    'Use a format like: schedule a meeting "Ops Sync" on 2026-03-08 15:30 for 45m'
                ),
                details={},
            )
        action_id = create_pending_action_fn(
            session_id=session_id,
            task_id=task_id,
            action_kind="schedule_calendar_event",
            scope=parsed,
        )
        gate = evaluate_local_action_fn(
            "schedule_calendar_event",
            destructive=True,
            user_approved=bool(intent.approval_requested),
            writes_workspace=True,
        )
        if gate.mode in {"execute", "sandbox"} and not gate.requires_user_approval:
            return handle_schedule_calendar_event(
                operator_intent_cls(
                    kind="schedule_calendar_event",
                    approval_requested=True,
                    action_id=action_id,
                    raw_text=intent.raw_text,
                ),
                task_id=task_id,
                session_id=session_id,
                load_pending_action_fn=load_pending_action_fn,
                parse_calendar_request_fn=parse_calendar_request_fn,
                create_pending_action_fn=create_pending_action_fn,
                evaluate_local_action_fn=evaluate_local_action_fn,
                operator_intent_cls=operator_intent_cls,
                render_ics_fn=render_ics_fn,
                mark_action_executed_fn=mark_action_executed_fn,
                data_path_fn=data_path_fn,
                audit_log_fn=audit_log_fn,
            )
        return OperatorActionResult(
            ok=True,
            status="approval_required",
            response_text=(
                f"Meeting preview ready.\n"
                f"- Title: {parsed['title']}\n"
                f"- Starts: {parsed['start_iso']}\n"
                f"- Ends: {parsed['end_iso']}\n"
                f"- Calendar outbox: {parsed['outbox_dir']}\n\n"
                f"Reply with: approve calendar {action_id}"
            ),
            details={"action_id": action_id, **parsed},
        )

    gate = evaluate_local_action_fn(
        "schedule_calendar_event",
        destructive=True,
        user_approved=bool(intent.approval_requested),
        writes_workspace=True,
    )
    if gate.requires_user_approval and not intent.approval_requested:
        return OperatorActionResult(
            ok=False,
            status="approval_required",
            response_text=(
                "Calendar event is ready but still needs explicit approval. "
                f"Reply with: approve calendar {pending['action_id']}"
            ),
            details={"action_id": pending["action_id"]},
        )
    if gate.mode not in {"execute", "sandbox"}:
        return OperatorActionResult(
            ok=False,
            status="blocked",
            response_text=f"I can't create that calendar event right now: {gate.reason}",
            details={"gate_mode": gate.mode},
        )

    scope = json.loads(str(pending.get("scope_json") or "{}"))
    title = str(scope.get("title") or "VOOL Meeting")
    start_iso = str(scope.get("start_iso") or "")
    end_iso = str(scope.get("end_iso") or "")
    outbox_dir = Path(str(scope.get("outbox_dir") or data_path_fn("calendar_outbox"))).expanduser()
    outbox_dir.mkdir(parents=True, exist_ok=True)
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", title).strip("-").lower() or "meeting"
    filename = f"{slug[:80]}-{pending['action_id']}.ics"
    ics_path = outbox_dir / filename
    try:
        with ics_path.open('x', encoding='utf-8') as handle:
            handle.write(render_ics_fn(title=title, start_iso=start_iso, end_iso=end_iso))
    except OSError as exc:
        return OperatorActionResult(ok=False, status='artifact_error',
                                    response_text=f'The calendar draft could not be created: {exc}. Existing files were not replaced.',
                                    details={'action_id': pending['action_id']})
    mark_action_executed_fn(
        pending["action_id"],
        result={
            "title": title,
            "start_iso": start_iso,
            "end_iso": end_iso,
            "ics_path": str(ics_path),
        },
    )
    learned_plan = Plan(
        summary="Verified calendar-event creation workflow with preview, policy-aware approval, .ics emission, and path verification.",
        abstract_steps=[
            "parse requested meeting title and time",
            "prepare calendar preview",
            "request approval only when the current autonomy mode requires it",
            "emit .ics file into calendar outbox",
            "verify event artifact path exists",
        ],
        confidence=0.91,
        risk_flags=[],
        simulation_steps=[],
        safe_actions=[{"action": "schedule_calendar_event", "title": title, "ics_path": str(ics_path)}],
        reads_workspace=False,
        writes_workspace=True,
        requests_network=False,
        requests_subprocess=False,
        evidence_sources=["local_operator:schedule_calendar_event"],
    )
    audit_log_fn(
        "operator_action_schedule_calendar_event",
        target_id=task_id,
        target_type="task",
        details={"action_id": pending["action_id"], "ics_path": str(ics_path), "title": title},
    )
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=f"Calendar event created. ICS written to {ics_path}",
        details={"action_id": pending["action_id"], "ics_path": str(ics_path), "title": title},
        learned_plan=learned_plan,
    )


# ---------------------------------------------------------------------------
# Durable reminders + calendar draft lifecycle (scheduling vertical)
# ---------------------------------------------------------------------------


def _learned_plan(summary: str, steps: list[str], *, confidence: float = 0.9) -> Plan:
    return Plan(
        summary=summary,
        abstract_steps=steps,
        confidence=confidence,
        risk_flags=[],
        simulation_steps=[],
        safe_actions=[],
        reads_workspace=False,
        writes_workspace=False,
        requests_network=False,
        requests_subprocess=False,
        evidence_sources=["local_operator:scheduling"],
    )


def _passed_due_time_result(when: Any, *, kind: str) -> OperatorActionResult:
    """A reminder can only be due in the future: a time already passed is refused, not fired at once."""
    wall = format_due_time(when.due_at_utc, when.tz_name, when.due_wall)
    action = "move that reminder" if kind == "move_reminder" else "set that reminder"
    problem = (
        f"{wall} has already passed, so I did not {action}. "
        "Give me a time in the future, for example 'tomorrow at 9:00' or 'in 20 minutes'."
    )
    return OperatorActionResult(
        ok=False,
        status="invalid_request",
        response_text=problem,
        details={"kind": kind, "problem": problem, "due_at_utc": when.due_at_utc, "reason": "due_time_passed"},
    )


_REMIND_ME_RE = re.compile(r"\bremind\s+me\b", re.IGNORECASE)


def _remind_me_clause(text: str) -> str:
    """The first "remind me ..." phrase of a request that does not start with it, else the request.

    A note such as "invoice ACME due 2026-11-10. remind me on 2026-11-08 at 09:00" holds two
    dates; the one after "remind me" is the reminder's. Only the first "remind me" phrase is
    read: one request makes one reminder, so the phrase ends where a second "remind me" starts.
    """
    raw = str(text or "")
    match = _REMIND_ME_RE.search(raw)
    if not match or match.start() == 0:
        return raw
    following = _REMIND_ME_RE.search(raw, match.end())
    return raw[match.start(): following.start() if following else len(raw)]


def _reminder_when(text: str, parse_when_fn: Any) -> tuple[Any, str]:
    """The due time and, when the words leave the day open, the question to ask instead.

    The "remind me ..." words set the due time when they name one (see _remind_me_clause);
    when they name no time ("tomorrow at 9, remind me to call mom"), the whole request is
    read as before. Either reading goes through the subject cut (_reminder_when_text), so the
    due time is the when-expression the stored subject leaves out.
    """
    raw = str(text or "")
    clause = _remind_me_clause(raw)
    if clause != raw:
        when_text, day_problem = _reminder_when_text(clause, _reminder_note_from_text(clause))
        if not day_problem:
            when = parse_when_fn(when_text)
            if when.ok:
                return _on_the_named_weekday(when, raw, parse_when_fn), ""
    when_text, day_problem = _reminder_when_text(raw, _reminder_note_from_text(raw))
    if day_problem:
        return None, day_problem
    return _on_the_named_weekday(parse_when_fn(when_text), raw, parse_when_fn), ""


def _on_the_named_weekday(when: Any, text: str, parse_when_fn: Any, *, named: int | None = None) -> Any:
    """A due time read from the words, moved to the weekday the words name when the reader left that day out.

    The when-reader reads English day words only: "pirmadienį 18:30 ..." and "am Montag um 18:30" were read as the
    clock alone, the next 18:30 (iMac ace1c42cc, 2026-11-27, a Friday: a Monday parcel pickup was set for Saturday).
    The weekday is read in any of VOOL's languages (`weekday_named_in`) and the date worked out here, the same rule a
    typed call already gets (`align_to_weekday`). Only a reading that took no day of its own moves: one whose date is
    the date the clock alone reads to; a day the reader did read ("tomorrow", a date) stands."""
    try:
        from datetime import date

        from core.operator.when import align_to_weekday, weekday_named_in, when_text_from_iso

        if when is None or not getattr(when, "ok", False):
            return when
        weekday = named if named is not None else weekday_named_in(str(text or ""))
        wall = str(getattr(when, "due_wall", "") or "")
        match = re.match(r"(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})", wall)
        if weekday is None or not match:
            return when
        day, clock = match.group(1), match.group(2)
        if date.fromisoformat(day).weekday() == weekday:
            return when
        # Did the reader take a day of its own? Read the words and the clock alone at one moment where the two can
        # only agree if no day word was read: the start of the day before (the clock alone falls on that day then,
        # "tomorrow" or a weekday the reader knows never does).
        from datetime import datetime, timedelta, timezone

        from core.operator.when import parse_when_expression

        probe = datetime.fromisoformat(day).replace(tzinfo=timezone.utc) - timedelta(days=1) + timedelta(minutes=1)
        words_read = parse_when_expression(str(text or ""), now_fn=lambda: probe)
        clock_read = parse_when_expression(f"at {clock}", now_fn=lambda: probe)
        if not (getattr(words_read, "ok", False) and getattr(clock_read, "ok", False)):
            return when
        if str(words_read.due_wall)[:10] != str(clock_read.due_wall)[:10]:
            return when
        moved = align_to_weekday(f"{day}T{clock}", weekday, _owner_today())
        words = when_text_from_iso(moved)
        if not words:
            return when
        aligned = parse_when_fn(words)
        return aligned if getattr(aligned, "ok", False) else when
    except Exception:
        return when


def _owner_today() -> Any:
    """Today's date on the owner's own clock (their saved zone), as the when-reader reads it."""
    from core.time_authority import CLOCK
    from core.user_preferences import owner_timezone

    try:
        return CLOCK.now_for_timezone(owner_timezone()).date()
    except Exception:
        return CLOCK.now_utc().date()


def _typed_reminder_when(intent: OperatorActionIntent, parse_when_fn: Any) -> tuple[Any, str] | None:
    """The due time a tool call typed (`due_iso`), read through the same when-reader as words; None when none was
    typed. A typed time the reader cannot take is that reader's own question, never a fall back to the words."""
    typed = str(getattr(intent, "due_iso", "") or "").strip()
    if not typed:
        return None
    from core.operator.when import WhenResolution, align_to_weekday, typed_weekday, weekday_named_in, when_text_from_iso

    weekday = typed_weekday(str(getattr(intent, "due_weekday", "") or ""))
    if weekday is None:
        # A call that left the day out: the weekday the request itself names, in any of VOOL's languages.
        weekday = weekday_named_in(str(getattr(intent, "raw_text", "") or ""))
    if weekday is not None:
        typed = align_to_weekday(typed, weekday, _owner_today())
    words = when_text_from_iso(typed)
    if not words:
        return WhenResolution(
            ok=False,
            problem=f"The due time {typed!r} is not a date with a clock time. Give it as 2026-11-23T15:00.",
        ), ""
    return parse_when_fn(words), ""


def handle_schedule_reminder(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    parse_when_fn: Any,
    schedule_reminder_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    import dataclasses as _dc

    from core.operator.when import normalize_time_words

    if _dc.is_dataclass(intent):
        intent = _dc.replace(intent, raw_text=normalize_time_words(intent.raw_text))
    typed = _typed_reminder_when(intent, parse_when_fn)
    if typed is not None and str(intent.raw_text or "").strip():
        # The person's own words, when VOOL's reader takes a due time from them, outrank the time a model typed: iMac
        # gate41 on 9141095e4 (qwen3:8b), "give me a nudge three quarters of an hour from now to take the washing in"
        # was typed in_minutes 226 and "and another one in a quarter of an hour ..." 105. The typed time stays for words
        # the reader cannot take (other languages, a time it does not know).
        spoken, spoken_problem = _reminder_when(intent.raw_text, parse_when_fn)
        if spoken is not None and not spoken_problem and getattr(spoken, "ok", False):
            from core.operator.when import typed_weekday

            day_typed = typed_weekday(str(getattr(intent, "due_weekday", "") or ""))
            if day_typed is not None:
                spoken = _on_the_named_weekday(spoken, intent.raw_text, parse_when_fn, named=day_typed)
            typed = (spoken, "")
    note = " ".join(str(getattr(intent, "reminder_note", "") or "").split()) or _reminder_note_from_text(intent.raw_text)
    when, day_problem = typed if typed is not None else _reminder_when(intent.raw_text, parse_when_fn)
    if day_problem:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=day_problem,
            details={"kind": "schedule_reminder", "problem": day_problem, "reason": "two_days_named"},
        )
    if not when.ok:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=when.problem,
            details={"kind": "schedule_reminder", "problem": when.problem},
        )
    repeat_every, repeat_problem = _reminder_repeat(intent)
    if repeat_problem:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=repeat_problem,
            details={"kind": "schedule_reminder", "problem": repeat_problem, "reason": "unknown_repeat_rule"},
        )
    when = _first_allowed_occurrence(when, repeat_every)
    if has_passed(when):
        return _passed_due_time_result(when, kind="schedule_reminder")
    record = schedule_reminder_fn(
        session_id=session_id,
        task_id=task_id,
        note=note,
        due_at_utc=when.due_at_utc,
        tz_name=when.tz_name,
        due_wall=when.due_wall,
        **({"repeat_every": repeat_every} if repeat_every else {}),
    )
    audit_log_fn(
        "operator_action_schedule_reminder",
        target_id=task_id,
        target_type="task",
        details={"reminder_id": record["reminder_id"], "due_at_utc": when.due_at_utc, "note": note[:200]},
    )
    wall = format_due_time(when.due_at_utc, when.tz_name, when.due_wall)
    repeat_line = {
        "daily": " It repeats every day.",
        "weekdays": " It repeats every weekday, Monday to Friday.",
        "weekly": " It repeats every week.",
    }.get(repeat_every, "")
    # One plain line (sls, Telegram 2026-11-27): what, when, and how often. The id stays in the details and in
    # "list my reminders", which is where a cancel or move reads it; a confirmation is not where a person needs it.
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=f"Reminder set: {note}, {wall}." + repeat_line,
        details={
            "reminder_id": record["reminder_id"],
            "due_at_utc": when.due_at_utc,
            "due_wall": when.due_wall,
            "tz_name": when.tz_name,
            "note": note,
            "effect": "durable_local_reminder_delivered_in_session",
        },
        learned_plan=_learned_plan(
            "Verified reminder scheduling workflow: timezone-aware due-time parse, durable store row, cancellation path.",
            ["parse the requested due time with named-timezone support", "store the reminder durably", "report the exact due instant and the delivery effect"],
        ),
    )


def _asked_reminder_subject(text: str) -> str:
    match = re.search(r"\breminders?\s+(?:to|for|about|on)\s+(?P<subject>[^?.!]{2,80})", str(text or ""), re.IGNORECASE)
    return " ".join(match.group("subject").split()).strip(" ,") if match else ""


def handle_list_reminders(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    list_owner_reminders_fn: Any,
    chat_label_fn: Any,
    is_private_chat_fn: Any,
    now_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    """The owner's reminders, asked for and answered in ANY chat.

    A reminder set in one chat is the owner's, not that chat's: the listing reads every
    pending reminder of the runtime, soonest due first, and names the chat each one came
    from in plain words. Two rules hold: a chat marked private keeps its reminders to
    itself (they never appear in another chat's listing), and cancel/move pointers stay
    scoped to the chat that owns them -- this lane only reads.
    """
    rows = list_owner_reminders_fn(include_delivered=False)
    now = now_fn()
    visible: list[dict[str, Any]] = []
    for row in rows:
        owner_session = str(row.get("session_id") or "")
        if owner_session != session_id:
            # A private chat's reminders are that chat's alone; is_private_chat_fn fails
            # closed (an unreadable privacy store hides, never leaks).
            try:
                private = bool(is_private_chat_fn(owner_session))
            except Exception:
                private = True
            if private:
                continue
        visible.append(row)
    # "did i set a reminder to feed the iguana?" / "reminder for the dentist?": answer about THAT
    # reminder -- found or plainly not found -- never with tips or parser text.
    subject = _asked_reminder_subject(str(getattr(intent, "raw_text", "") or ""))
    if subject:
        words = [w for w in re.findall(r"[a-z0-9']{3,}", subject.lower()) if w not in {"the", "and", "for", "about"}]
        hits = [row for row in visible if words and all(w in str(row.get("note") or "").lower() for w in words)]
        if not hits:
            others = (
                f" You have {len(visible)} other pending reminder{'' if len(visible) == 1 else 's'}."
                if visible else ""
            )
            return OperatorActionResult(
                ok=True, status="reported",
                response_text=f"I don't have a reminder about “{subject}”.{others}",
                details={"count": 0, "asked_subject": subject, "scope": "owner"},
            )
        visible = hits
    lines: list[str] = []
    shown: list[dict[str, Any]] = []
    for row in visible:
        owner_session = str(row.get("session_id") or "")
        due = str(row.get("due_at_utc") or "")
        overdue = " (OVERDUE)" if due and due <= now else ""
        wall = format_due_time(due, str(row.get("tz_name") or ""), str(row.get("due_wall") or ""))
        status = str(row.get("status") or "")
        flag = " [delivery uncertain -- an attempt was interrupted]" if status == "delivery_uncertain" else overdue
        origin = ""
        if owner_session != session_id:
            try:
                label = str(chat_label_fn(owner_session) or "").strip()
            except Exception:
                label = ""
            origin = f' — set in "{label}"' if label else " — set in another chat"
        lines.append(f"- {row.get('note')} — due {wall}{flag}{origin} (id {str(row.get('reminder_id'))[:8]})")
        shown.append(row)
    if not shown:
        return OperatorActionResult(
            ok=True,
            status="reported",
            response_text="You have no pending reminders.",
            details={"count": 0, "scope": "owner"},
        )
    audit_log_fn(
        "operator_action_list_reminders",
        target_id=task_id,
        target_type="task",
        details={"count": len(shown)},
    )
    return OperatorActionResult(
        ok=True,
        status="reported",
        response_text="Pending reminders:\n" + "\n".join(lines),
        details={"count": len(shown), "reminders": shown, "scope": "owner"},
    )


def handle_cancel_reminder(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_reminder_fn: Any,
    list_reminders_fn: Any,
    cancel_reminder_fn: Any,
    audit_log_fn: Any,
    owner_rows_fn: Any = None,
) -> OperatorActionResult:
    target, refusal = reminder_target_or_refusal(
        intent,
        kind="cancel_reminder",
        session_id=session_id,
        load_reminder_fn=load_reminder_fn,
        list_reminders_fn=list_reminders_fn,
        owner_rows_fn=owner_rows_fn,
    )
    if refusal is not None:
        return refusal
    outcome = cancel_reminder_fn(str(target.get("reminder_id")))
    audit_log_fn(
        "operator_action_cancel_reminder",
        target_id=task_id,
        target_type="task",
        details={"reminder_id": str(target.get("reminder_id")), "outcome": outcome.get("status")},
    )
    if not outcome.get("ok"):
        if outcome.get("status") == "already_delivered":
            return OperatorActionResult(
                ok=False,
                status="invalid_request",
                response_text="That reminder was already delivered, so there is nothing left to cancel.",
                details=outcome,
            )
        return OperatorActionResult(
            ok=False,
            status="failed",
            response_text=f"I could not cancel that reminder: {outcome.get('reason') or outcome.get('status')}.",
            details=outcome,
        )
    wall = format_due_time(
        str(target.get("due_at_utc") or ""), str(target.get("tz_name") or ""), str(target.get("due_wall") or "")
    )
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=(
            f"Reminder cancelled: {target.get('note')}{_set_in_another_chat(target, session_id)} will not be "
            f"delivered. It was due {wall}."
        ),
        details={**outcome, "reminder_id": str(target.get("reminder_id")), "note": target.get("note")},
        learned_plan=_learned_plan(
            "Verified reminder cancellation workflow: resolve target by id or most recent, CAS the store row, verify the transition.",
            ["resolve which reminder the user means", "cancel it in the store (idempotent)", "report what will no longer happen"],
        ),
    )


def handle_move_reminder(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    parse_when_fn: Any,
    load_reminder_fn: Any,
    list_reminders_fn: Any,
    move_reminder_fn: Any,
    audit_log_fn: Any,
    owner_rows_fn: Any = None,
) -> OperatorActionResult:
    typed = _typed_reminder_when(intent, parse_when_fn)
    when = typed[0] if typed is not None else parse_when_fn(intent.raw_text)
    if not when.ok:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=when.problem,
            details={"kind": "move_reminder", "problem": when.problem},
        )
    if has_passed(when):
        return _passed_due_time_result(when, kind="move_reminder")
    target, refusal = reminder_target_or_refusal(
        intent,
        kind="move_reminder",
        session_id=session_id,
        load_reminder_fn=load_reminder_fn,
        list_reminders_fn=list_reminders_fn,
        owner_rows_fn=owner_rows_fn,
    )
    if refusal is not None:
        return refusal
    outcome = move_reminder_fn(
        str(target.get("reminder_id")),
        due_at_utc=when.due_at_utc,
        tz_name=when.tz_name,
        due_wall=when.due_wall,
    )
    if not outcome.get("ok"):
        return OperatorActionResult(
            ok=False,
            status="failed",
            response_text=f"I could not move that reminder: {outcome.get('reason') or outcome.get('status')}.",
            details=outcome,
        )
    audit_log_fn(
        "operator_action_move_reminder",
        target_id=task_id,
        target_type="task",
        details={"reminder_id": str(target.get("reminder_id")), "new_due_at_utc": when.due_at_utc},
    )
    wall = format_due_time(when.due_at_utc, when.tz_name, when.due_wall)
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=f"Reminder moved: {target.get('note')}{_set_in_another_chat(target, session_id)} is now due {wall}.",
        details={**outcome, "reminder_id": str(target.get("reminder_id")), "note": target.get("note")},
        learned_plan=_learned_plan(
            "Verified reminder move workflow: parse the new due time, CAS the store row back to scheduled.",
            ["parse the new due time with named-timezone support", "move the reminder (only while it is still cancellable)", "report the new exact due instant"],
        ),
    )


_REMINDER_NOTE_RE = re.compile(
    r"\bremind\s+me\s+(?:(?:here|in\s+this\s+chat)\s+(?=(?:to|about|that)\s+))?"
    r"(?:to\s+|about\s+|that\s+|on\s+|at\s+)?(?P<note>.+)$", re.IGNORECASE | re.DOTALL
)
# Month words, so a date written in words ("5 November", "Nov 5th") is part of the when-clause.
_MONTH_WORDS = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?"
    r"|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?"
)
#: A calendar date as the when-reader reads one (core.operator.when): an ISO date with an optional
#: clock, "5 March", "the 5th of March", "March 5th", each with an optional year ("5 March 2027",
#: "March 5th, 2027"), or a bare ordinal ("the 5th"). The subject cut must take the WHOLE date: a
#: year or an "of" it did not know stranded the date in the subject, and the due time was then
#: read from the clock alone, i.e. tomorrow ("remind me to call the bank on 5 March 2027 at 9am"
#: was due the next morning).
_DATE_YEAR = r"(?:,?\s+20\d{2}\b(?!:))?"
_DATE_PHRASE = (
    r"(?:20\d{2}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2})?"
    r"|(?:the\s+)?\d{1,2}(?:st|nd|rd|th)?\s*(?:of\s+)?" + _MONTH_WORDS + _DATE_YEAR
    + r"|" + _MONTH_WORDS + r"\s+(?:the\s+)?\d{1,2}(?:st|nd|rd|th)?\b" + _DATE_YEAR
    + r"|(?:the\s+)?\d{1,2}(?:st|nd|rd|th)\b)"
)
#: Job 6d (Fix 2): the head of a when-tail -- a preposition followed by a when-word. The DUE time is the LAST when-expression of
#: the ask, so the subject cut lands on the RIGHT-MOST head and everything from it to the end
#: leaves; an earlier when-expression inside the subject ("the Friday at 10 workshop") is a
#: thing the note names and stays. The old first-match cut landed on the first clock and ate
#: the subject after it ("book the Friday at 10 workshop tomorrow at 9" stored "book the
#: Friday").
_WHEN_TAIL_HEAD_RE = re.compile(
    r"\s+(?:at|on|in|by)\s+("
    + _DATE_PHRASE
    + r"|(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b"
    r"|\d+(?:\.\d+)?\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|h|days?|d|weeks?|w)\b"
    r"|(?:half\s+)?an?\s+hours?\b(?:\s+and\s+(?:a\s+)?(?:half|quarter))?"
    r"|\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)?\b"
    r"|(?:at\s+)?(?:noon|midday|midnight)\b"
    r")",
    re.IGNORECASE | re.DOTALL,
)

#: A when-tail head that names a day, not a clock or a delay.
_DAY_HEAD_RE = re.compile(
    r"(?:" + _DATE_PHRASE + r"|(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b)\s*$",
    re.IGNORECASE,
)
#: A clock left at the END of the subject when the day after it was cut ("... at 9am" from
#: "... at 9am on 5 March"): the due time's own clock, never the thing to do.
_CLOCK_BEFORE_DAY_RE = re.compile(
    r"[\s,]+at\s+(?:\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)?|noon|midday|midnight)[\s,]*$",
    re.IGNORECASE,
)

#: Job 6d (Fix 2): a day phrase left at the END of the subject by the when-tail cut directly
#: BEFORE the clock that just left ("... workshop tomorrow" after "tomorrow at 9" was cut).
#: A weekday or an ordinal is schedule-marked (the _DAY_CLOCK_TAIL_RE law cuts weekday+clock
#: wholly; "on the 3rd" carries its own preposition), so it always goes. A today-word keeps
#: Job 6b's reading -- alone it may name the thing ("the show tickets tomorrow") -- unless an
#: earlier when-expression stays inside the subject, which marks the pair as the due time.
_CARRIED_DAY_TAIL_RE = re.compile(
    r"[\s,]+(?:on\s+)?(?:"
    r"yesterday|today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday"
    r"|" + _DATE_PHRASE
    + r")"
    r"(?:[\s,]+(?:yesterday|today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday"
    r"|saturday|sunday|" + _DATE_PHRASE
    + r"))*"
    r"[\s,]*$",
    re.IGNORECASE,
)
_EARLIER_WHEN_HINT_RE = re.compile(
    r"\b(?:today|tomorrow|tonight|yesterday|monday|tuesday|wednesday|thursday|friday|saturday"
    r"|sunday|noon|midday|midnight|morning|afternoon|evening)\b"
    r"|\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)\b"
    r"|\b(?:at|on|in|by)\s+\d{1,2}\b",
    re.IGNORECASE,
)


_LEADING_WHEN_RE = re.compile(
    r"^(?:"
    r"(?:on|at|in|by|every|next|this)\s+"
    # "in the morning" after a day or a date ("on 5 March in the morning to ...").
    r"|the\s+(?=(?:morning|afternoon|evening|night)\b)"
    r"|(?:yesterday|today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday"
    r"|morning|afternoon|evening|noon|midday|midnight|daily|weekly|day|week)\b[\s,]*"
    r"|20\d{2}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2})?[\s,]*"
    r"|" + _MONTH_WORDS + r"[\s,]*"
    r"|(?:the\s+)?\d{1,2}(?:st|nd|rd|th)\b(?:\s+of\b)?[\s,]*"
    r"|20\d{2}\b[\s,]*"
    r"|\d+(?:\.\d+)?\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|h|days?|d|weeks?|w)\b[\s,]*"
    r"|(?:half\s+)?an?\s+hours?\b(?:\s+and\s+(?:a\s+)?(?:half|quarter))?[\s,]*"
    r"|\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b[\s,]*"
    r"|[A-Za-z_]+/[A-Za-z_\-]+[\s,]*"
    r"|(?:utc|gmt)(?:[+-]\d{1,2}(?::?\d{2})?)?\b[\s,]*"
    r"|time\b[\s,]*"
    r")+(?:to|about|that)\s+(?P<note>.+)$",
    re.IGNORECASE | re.DOTALL,
)


#: Job 6b (Fix 1): the leads the reminder seat accepts, at the START of the request, leave the
#: subject together with their joiner (to, for, about, that, a colon or dash). Without this the
#: stored note kept the ask's own frame ("i need a reminder to pay the rent" was the subject,
#: and the person read those words back when it fired). The polite frame and each lead are
#: optional in combination ("could you set me a reminder for 6pm, gym"); "remind me ..." stays
#: with _REMINDER_NOTE_RE below, which also reads it mid-sentence ("tomorrow at 9 remind me to
#: call mom"), so this anchored lead never touches that path.
_REMINDER_LEAD_RE = re.compile(
    r"^(?:please[,\s]+|pls[,\s]+)?(?:can\s+you\s+|could\s+you\s+|would\s+you\s+|will\s+you\s+)?"
    r"(?:"
    r"(?:(?:i|we)\s+)?(?:need|want)\s+(?:a|an|the)?\s*reminders?\s*(?:to\s+|for\s+|about\s+|that\s+)?"
    r"|(?:set|add|create|schedule|make|put|set\s+up)\s+(?:me\s+)?(?:up\s+)?(?:a|an|the)?\s*(?:new\s+|quick\s+)?reminders?\s*(?:in\s+)?"
    r"(?:to\s+|for\s+|about\s+|that\s+|[:\-\u2013]\s*)?"
    r"|(?:nudge|ping)\s+me\s*(?:to\s+|about\s+|on\s+|for\s+)?"
    r"|don'?t\s+let\s+me\s+forget\s+(?:to\s+)?"
    r"|make\s+sure\s+i\s+(?:don'?t\s+)?(?:remember|forget)\s+(?:to\s+)?"
    r")",
    re.IGNORECASE,
)

#: The same frame after a preamble ("right, i need a reminder to ...", "oh and set me a reminder
#: for ..."). The frame's position decides, not a list of the words people put before it: gate v3
#: on d2dacb04a (2026-11-22) stored "right, i need a reminder to renew my library books tomorrow
#: evening" whole as the reminder's title, because the lead was only looked for at the very start.
_TRAILING_COURTESY_RE = re.compile(
    r"[\s,]+(?:pls|plz|thx|ty|tysm)\s*[.!]*\s*$", re.IGNORECASE
)

_REMINDER_LEAD_ANYWHERE_RE = re.compile(
    _REMINDER_LEAD_RE.pattern.replace("^", r"(?<![\w'])", 1), re.IGNORECASE
)

#: Job 6c (Fix 2): the part-of-day clock words the when-reader reads as absolute times
#: ("at noon" is 12:00, "at midnight" 00:00). A LEAD pair of these words leaves the subject
#: without its joiner: "could you ping me at noon about lunch with Kai" stores "about lunch
#: with Kai" -- only the time words go, "about ..." is the thing to be reminded about. A
#: following "to" goes with them ("remind me at noon to stretch" stores "stretch"), because
#: that "to" only ever joins the when-lead to the thing to do.
_PART_CLOCK_LEAD_RE = re.compile(
    r"(?:at\s+)?(?:noon|midday|midnight)\b[\s,]*(?:to\s+)?",
    re.IGNORECASE,
)

#: Job 6c (Fix 2): a weekday that carries the due time's clock leaves the subject TOGETHER
#: with that clock, wherever the pair sits at the end of the ask: a bare "friday at 10" tail
#: or a ", tuesday 9am" tail after a comma. The pair is the shape the when-reader reads as
#: day-plus-time, so the strip is by shape, not by sentence. A bare weekday, with or without
#: a part-of-day word, stays ("bins out thursday night" keeps its day), and the today-words
#: keep Job 6b's reading ("the show tickets tomorrow at 10" stores "the show tickets
#: tomorrow"); a "friday" that did not pair with a clock is a title word, not the schedule.
#: The clock half needs its own time mark (am/pm, a colon, a decimal, o'clock, "at", or a
#: part-clock word): a bare number after a weekday is not a clock the reader reads.
_DAY_CLOCK_TAIL_RE = re.compile(
    r"[\s,]+(?:on\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b\.?\s*,?\s*"
    r"(?:"
    r"\d{1,2}:\d{2}\s*(?:am|pm|a\.m\.|p\.m\.)?"
    r"|\d{1,2}\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)"
    r"|\d{1,2}\.\d{2}\s*(?:am|pm)?"
    r"|at\s+\d{1,2}(?::\d{2})?(?:\s*(?:am|pm|o'?clock))?"
    r"|(?:at\s+)?(?:noon|midday|midnight)"
    r")\s*$",
    re.IGNORECASE,
)


_WHEN_JOINERS_RE = re.compile(
    r"^(?:[\s,]|\b(?:on|at|in|for|the|this|next|morning|afternoon|evening|night)\b)*$", re.IGNORECASE
)
_REMINDER_FRAME_RE = re.compile(r"\b(?:remind\s+me|reminders?|nudge\s+me|ping\s+me)\b", re.IGNORECASE)
_SUBJECT_AFTER_WHEN_RE = re.compile(
    r"[\s,]*(?:(?:to|about|that)\s+|[:\u2013\u2014]\s*|-\s+)(?P<subject>\S.*)$", re.IGNORECASE | re.DOTALL
)
#: A typed emoticon at the end of the ask (":)", ":-D", ";p", "xD", "<3") is not part of the subject.
_TRAILING_EMOTICON_RE = re.compile(r"(?:\s+(?:[:;=8][-']?[()dDpPoO3\]\[/\\|*]+|[xX][dD]+|<3))+\s*$")


def _subject_after_leading_when(text: str) -> str:
    """The thing to do when the ask says WHEN first and WHAT after it ("remind me the day after
    tomorrow at 7pm to renew my library books", "set a reminder tomorrow evening at 8 to
    stretch"), else "".

    Read by position against the time authority's own spans (core.operator.when), not by a list
    of when-phrases: the reminder's frame, then nothing but the time and its joiners, then
    "to/about/that" and the subject. Gate v3 on 07803d62d: both of those asks were stored with the
    time words as their title ("the day after tomorrow"), so the reminder could not be found
    again by what it is about."""
    from core.operator.when import time_expression_spans

    raw = str(text or "")
    spans = time_expression_spans(raw)
    if not spans:
        return ""
    frames = list(_REMINDER_FRAME_RE.finditer(raw[: spans[0][0]]))
    frame = frames[-1] if frames else None
    if frame is None or not _WHEN_JOINERS_RE.match(raw[frame.end(): spans[0][0]]):
        return ""
    for (_start, end), (following, _stop) in itertools.pairwise(spans):
        if not _WHEN_JOINERS_RE.match(raw[end:following]):
            return ""
    after = _SUBJECT_AFTER_WHEN_RE.match(raw[spans[-1][1]:])
    return after.group("subject").strip().rstrip(".,;:!?").strip() if after else ""


#: The ask gives the reminder its name ("... in 5 minutes, named it test 123", "a reminder called rent", "with the
#: title: dentist"): the name IS the note, and the words around it are the when-clause and the order's own frame.
#: Read by shape: a naming verb bound to the reminder or to "it", never "to call it a day" or "the dog named Rex".
_REMINDER_NAMED_RE = re.compile(
    r"\breminders?\s+(?:named|called|titled)\s+"
    r"|(?<!\bto )\b(?:named|called|titled|name|call|title)\s+it\s+(?:as\s+)?"
    r"|\bwith\s+(?:the\s+|a\s+)?(?:name|title)\s*:?\s+(?:of\s+)?"
    r"|(?:^|[,;]\s*|\band\s+)(?:the\s+)?(?:name|title)\s*:\s*",
    re.IGNORECASE,
)


def _reminder_named(raw: str) -> str:
    """The name the ask gave the reminder, with any when-clause after it read off; "" when it names none."""
    match = _REMINDER_NAMED_RE.search(raw)
    if not match or not re.search(r"\bremind", raw[: match.start()] + " " + match.group(0), re.IGNORECASE):
        return ""
    name = raw[match.end():].strip().strip("\"'\u201c\u201d\u2018\u2019")
    if not name:
        return ""
    # "named test 123 in 5 min": the name is read like any subject, so a trailing when leaves it.
    read = _reminder_note_from_text("remind me to " + name)
    return read.strip().strip("\"'\u201c\u201d\u2018\u2019") or name


def _reminder_note_from_text(text: str) -> str:
    """The reminder's SUBJECT: the thing to do, with every lead the seat accepts and the
    when-clause stripped -- whether the when trails the subject ('to call mom at 5pm'),
    leads it ('tomorrow at 9am to call mom'), rides a weekday at the end ('send the
    invoice friday at 10' stores 'send the invoice') or is said in words ('in an hour to
    stand up' stores 'stand up') -- so the note never reads as the schedule or as the
    ask's own frame ('i need a reminder to pay the rent' stores 'pay the rent')."""
    # "make a remidner to ...": the order's own word, mistyped, is still the order's (core.operator.parser reads it so).
    from core.operator.parser import _REMINDER_VOCABULARY
    from core.typo_fold import fold_near_miss_tokens

    raw = fold_near_miss_tokens(_TRAILING_EMOTICON_RE.sub("", str(text or "").strip()).strip(), _REMINDER_VOCABULARY)
    # A thanks at the end ("... tomorrow at 3pm ty") is said to VOOL, not part of the thing to do; left on, it kept the
    # when-clause in the note ("book a haircut tomorrow"; real-app check v3 on fe98e849, 2026-11-22).
    raw = _TRAILING_COURTESY_RE.sub("", raw).strip() or raw
    named = _reminder_named(raw)
    if named:
        return named
    leading_when_subject = _subject_after_leading_when(raw)
    if leading_when_subject:
        return leading_when_subject
    lead = _REMINDER_LEAD_RE.match(raw) or _REMINDER_LEAD_ANYWHERE_RE.search(raw)
    if lead:
        note = raw[lead.end():].strip()
    else:
        match = _REMINDER_NOTE_RE.search(raw)
        note = (match.group("note") if match else raw).strip()
    decimal_clock = re.match(r"(?:at\s+)?\d{1,2}\.\d{2}\s*(?:am|pm)?[\s,]*", note, re.IGNORECASE)
    if decimal_clock:
        # A decimal clock that leads the note ("9.30 tomorrow to leave") is the when-clause's
        # own form, so it leaves with the rest of the when-words below.
        note = note[decimal_clock.end():].strip()
    leading_clock = re.match(
        r"(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)\s*[,:]\s*"
        r"|(?:at\s+)?\d{1,2}(?::\d{2})?\s*,\s*",
        note, re.IGNORECASE,
    )
    if leading_clock:
        # A clock time that leads the subject ("6pm, gym" after "set me a reminder for 6pm,
        # gym") is the when-clause the reader already read; what follows it is the thing to
        # do. The am/pm or comma is required: "10 press ups every morning" is the subject.
        rest = note[leading_clock.end():].strip()
        if rest:
            note = rest
    part_clock = _PART_CLOCK_LEAD_RE.match(note)
    if part_clock:
        # A part-of-day clock that leads the subject ("at noon about lunch with Kai") is a
        # time the reader already read; it leaves WITHOUT its joiner, so "about ..." stays.
        rest = note[part_clock.end():].strip()
        if rest:
            note = rest
    leading = _LEADING_WHEN_RE.match(note)
    if leading:
        note = leading.group("note").strip()
    day_clock = _DAY_CLOCK_TAIL_RE.search(note)
    day_clock_cut = False
    if day_clock:
        # A weekday that carries the due time's clock ("send the invoice friday at 10",
        # "renew parking permit, tuesday 9am") leaves WITH that clock, before the plain
        # when-tail below could strand the day word in the subject.
        stripped = note[: day_clock.start()].strip()
        if stripped:
            note = stripped
            day_clock_cut = True
    # Job 6d (Fix 2): the due time is the LAST when-expression of the ask. The cut lands on
    # the right-most when-head (everything from it to the end leaves -- the old first-match
    # cut landed on the FIRST clock and ate the subject after it), and a day phrase the cut
    # clock was riding leaves with it under the _CARRIED_DAY_TAIL_RE rule.
    # Job 6e (Fix 1): when that weekday+clock cut already took the LAST when-expression
    # ("... workshop on monday at 9"), the due time has left the subject, and what remains
    # is the thing to do; a second cut would land on a when-expression INSIDE the subject
    # ("book the Friday at 10 workshop" lost "Friday at 10 workshop").
    heads = [] if day_clock_cut else list(_WHEN_TAIL_HEAD_RE.finditer(note))
    if heads:
        cut = note[: heads[-1].start()].strip()
        if cut:
            note = cut
            stranded = _CLOCK_BEFORE_DAY_RE.search(note) if _DAY_HEAD_RE.match(heads[-1].group(1)) else None
            if stranded and note[: stranded.start()].strip():
                # "call the bank at 9am on 5 March 2027": the cut took the day, and the clock it
                # pairs with sits straight before it. Both are the due time, so both leave.
                note = note[: stranded.start()].strip()
            carried = _CARRIED_DAY_TAIL_RE.search(note)
            if carried:
                rest = note[: carried.start()].strip()
                carried_day = carried.group(0).strip().lower()
                today_word = re.search(r"\b(?:today|tomorrow|tonight|yesterday)\b", carried_day)
                if rest and (not today_word or _EARLIER_WHEN_HINT_RE.search(rest)):
                    # "send the invoice friday"/"pay the rent on the 3rd" drop the schedule-marked
                    # day; a today-word only when an earlier when-expression stays inside the
                    # subject ("book the Friday at 10 workshop tomorrow" -> "... workshop"),
                    # else it keeps Job 6b's reading ("the show tickets tomorrow").
                    note = rest
    note = note.rstrip(".,;:")
    return (note or raw)[:400]


def reminder_names_a_subject(text: str) -> bool:
    """Whether the "remind me ..." words say what to be reminded of, not only when."""
    if not _REMIND_ME_RE.search(str(text or "")):
        return False
    words = re.findall(r"[^\W\d_]+", _reminder_note_from_text(text).lower())
    return any(word not in _WHEN_ONLY_WORDS for word in words)


_WHEN_ONLY_WORDS = frozenset(
    ["on", "at", "in", "by", "am", "pm", "utc", "gmt", "today", "tonight", "tomorrow", "morning", "afternoon", "evening", "noon", "midnight", "next", "this", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "minutes", "minute", "hours", "hour", "days", "day", "weeks", "week", "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "st", "nd", "rd", "th", "of", "the"]
)


#: Job 6e (Fix 2): a clock time inside a subject, also one that labels a noun ("the Monday at
#: 3 caller", "the 9am standup"), which the due-time reader's own clock pattern skips.
_SUBJECT_CLOCK_RE = re.compile(
    r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)(?!\w)|\bat\s+\d{1,2}(?::\d{2})?\b",
    re.IGNORECASE,
)
_TODAY_WORDS = frozenset({"yesterday", "today", "tonight", "tomorrow"})


def _reminder_when_text(text: str, note: str) -> tuple[str, str]:
    """Job 6e (Fix 2): the words the due-time reader reads, so the due time agrees with the
    stored subject. Returns ``(when_text, problem)``.

    The subject keeps a when-expression that names the thing to do ("the Friday at 10
    workshop", "the 9am standup") and the cut takes the LAST when-expression of the ask as
    the due time. The reader reads the first clock and the first day word it meets, so on
    those asks it read the subject's own time ("call the Monday at 3 caller back tomorrow
    at 10" was due Monday). When the stored subject holds a clock time, the reader now
    reads the ask WITHOUT the subject: exactly the when-words the cut removed. A subject
    with no clock of its own changes nothing ("the show tickets tomorrow at 10" keeps the
    whole-ask reading, its "tomorrow" is the due day too).

    When the subject names a day and the words left over give a clock with no day of their
    own ("call the Monday at 3 caller back at 10"), the two readings disagree on the day and
    neither can be settled from the words, so the ask is answered with a question instead
    of a guess.
    """
    from .when import (
        _DAY_OF_MONTH_RE,
        _DAY_RE,
        _IN_RELATIVE_RE,
        _IN_WORDY_RELATIVE_RE,
        _ISO_DATETIME_RE,
        _PART_OF_DAY_RE,
        _TIME_RE,
        _WORD_DATE_RE,
    )

    raw = str(text or "")
    subject = str(note or "")
    # What in the subject the whole-ask reader could take for the due time: a clock (also a
    # clock that labels a noun, "the Friday at 10 workshop", which the reader skips there but
    # whose day word it still reads) or a schedule-marked day (a weekday, a date). A
    # today-word alone keeps the whole-ask reading (Job 6b: "the show tickets tomorrow").
    subject_clock = _TIME_RE.search(subject) is not None or _SUBJECT_CLOCK_RE.search(subject) is not None
    subject_days = [m.group(1).lower() for m in _DAY_RE.finditer(subject)]
    subject_marked_day = any(day not in _TODAY_WORDS for day in subject_days) or any(
        pattern.search(subject) is not None for pattern in (_WORD_DATE_RE, _DAY_OF_MONTH_RE, _ISO_DATETIME_RE)
    )
    if not subject or not (subject_clock or subject_marked_day):
        return raw, ""
    # A "subject" made of when-words only ("remind me on 2026-11-08 at 09:00" leaves "2026-11-08")
    # names no thing to do: it is the due time itself, so the whole ask is read.
    if not any(word not in _WHEN_ONLY_WORDS for word in re.findall(r"[^\W\d_]+", subject.lower())):
        return raw, ""
    at = raw.find(subject)
    if at < 0:
        return raw, ""
    rest = f"{raw[:at]} {raw[at + len(subject):]}".strip()
    has_clock = _TIME_RE.search(rest) is not None or _PART_OF_DAY_RE.search(rest) is not None
    has_delay = _IN_RELATIVE_RE.search(rest) is not None or _IN_WORDY_RELATIVE_RE.search(rest) is not None
    has_day = any(
        pattern.search(rest) is not None
        for pattern in (_DAY_RE, _WORD_DATE_RE, _DAY_OF_MONTH_RE, _ISO_DATETIME_RE)
    )
    if not (has_clock or has_delay or has_day):
        return raw, ""
    if subject_days and has_clock and not has_day and not has_delay:
        day_word = subject_days[0]
        return rest, (
            f"Which day should I remind you: {day_word}, or another day? \"{subject}\" names "
            f"{day_word}, and the time you gave has no day of its own. Say the day with the time, "
            "for example 'tomorrow at 10' or 'on monday at 9'."
        )
    return rest, ""


_NO_REPEAT_WORDS = frozenset({"", "none", "once", "no", "never", "false", "off"})


def _reminder_repeat(intent: OperatorActionIntent) -> tuple[str, str]:
    """The repeat rule of a reminder order and the problem that keeps it from being set, if any.

    A typed rule (the tool call's ``repeat``) wins: it is the same in every language. A rule VOOL cannot keep is
    refused rather than stored as a one-off the reply would call repeating. Without a typed rule the request's own
    words are read (English only)."""
    from core.operator.reminders import REPEAT_EVERY_CHOICES

    typed = " ".join(str(getattr(intent, "repeat_every", "") or "").casefold().split())
    if typed and typed not in _NO_REPEAT_WORDS:
        if typed in REPEAT_EVERY_CHOICES:
            return typed, ""
        return "", (
            f"A reminder can repeat daily, on weekdays (Monday to Friday) or weekly, not {typed!r}. "
            "Nothing was set; ask again with one of those, or set it once."
        )
    if typed:
        return "", ""
    return _reminder_repeat_from_text(intent.raw_text), ""


def _first_allowed_occurrence(when: Any, repeat_every: str) -> Any:
    """The due time of a repeating reminder moved to its first occurrence that is still to come, on a day its rule
    allows: a first slot that already passed today starts at the next one (every Monday at 18:00, asked on a Monday
    at 20:43, starts next Monday), and a weekday rule's first due time on a weekend moves to Monday, all at the same
    wall time. A one-off is unchanged (a passed one-off is refused by the caller).

    Measured on 02ff11496 (fresh audit): "Erinnere mich jeden Montag um 18 Uhr ..." asked on a Monday evening was
    refused because today's 18:00 had passed, and the model was told to ask for "next Monday" instead."""
    import dataclasses as _dc
    from datetime import datetime as _datetime
    from datetime import timedelta as _timedelta
    from datetime import timezone as _timezone
    from zoneinfo import ZoneInfo

    from core.operator.reminders import REPEAT_EVERY_CHOICES, first_repeat_day

    if repeat_every not in REPEAT_EVERY_CHOICES or not getattr(when, "ok", False):
        return when
    try:
        zone = ZoneInfo(str(when.tz_name or "UTC"))
        local = _datetime.fromisoformat(str(when.due_at_utc).replace("Z", "+00:00")).astimezone(zone)
        read_at = _datetime.fromisoformat(str((when.details or {}).get("read_at_utc") or ""))
    except Exception:
        return when
    step = 7 if repeat_every == "weekly" else 1
    wall = local.replace(tzinfo=None)
    moved = local
    if read_at.tzinfo is not None and local < read_at:
        behind = (read_at - local).days
        wall = wall + _timedelta(days=(behind // step) * step)
        while wall.replace(tzinfo=zone) < read_at:
            wall = wall + _timedelta(days=step)
        moved = wall.replace(tzinfo=zone)
    moved = first_repeat_day(moved, repeat_every)
    if moved == local:
        return when
    return _dc.replace(
        when,
        due_at_utc=moved.astimezone(_timezone.utc).isoformat(),
        due_wall=moved.strftime("%Y-%m-%d %H:%M"),
    )


def _reminder_repeat_from_text(text: str) -> str:
    """The basic repeat rule a request names in English, or ''. Only the supported shapes claim a word."""
    import re as _re

    lowered = str(text or "").lower()
    if _re.search(r"\bevery day\b|\bdaily\b|\beach day\b", lowered):
        return "daily"
    if _re.search(r"\bevery (?:week|work) ?days?\b|\bon weekdays\b|\bweekdays\b|\bmonday to friday\b", lowered):
        return "weekdays"
    if _re.search(r"\bevery week\b|\bweekly\b|\beach week\b", lowered):
        return "weekly"
    return ""


_NOT_FOUND_TEXT = {
    "cancel_reminder": "I could not find a pending reminder for that unambiguously. Say 'list my reminders', then specify the reminder id.",
    "move_reminder": "I could not find a pending reminder to move unambiguously. Say 'list my reminders', then specify the reminder id.",
}


def reminder_target_or_refusal(
    intent: OperatorActionIntent,
    *,
    kind: str,
    session_id: str,
    load_reminder_fn: Any,
    list_reminders_fn: Any,
    owner_rows_fn: Any = None,
) -> tuple[dict[str, Any] | None, OperatorActionResult | None]:
    """The one reminder a cancel or move means, or the refusal that says why there is none.

    One reading for the handler and for the approval card before it: the card names the reminder it found and the
    approved call runs by that id, and a reminder that cannot be found is refused before anything is asked.

    The reminders a cancel or move may reach are the ones a listing in this chat shows (`owner_rows_fn`): this chat's
    and every other chat's that is not private. Mac gate on 608294d38 (2026-11-24): "never mind, remove the
    electricity reminder", asked in another chat than the one that set it, was told to open that chat, while "list my
    reminders" in the same chat listed it with its id. Words that name two or more reminders equally are answered
    with those reminders, so the person says which one."""
    verb = "cancel" if kind == "cancel_reminder" else "move"
    visible = _visible_pending(owner_rows_fn, session_id)
    target = _select_reminder_target(
        intent,
        session_id=session_id,
        load_reminder_fn=load_reminder_fn,
        list_reminders_fn=list_reminders_fn,
        visible_rows=visible,
    )
    if target is None:
        # An id (or pointer) WAS named and matched nothing this chat may see: refuse it plainly,
        # never list-and-redirect -- a private chat's reminder's existence must not be confirmed
        # either way (reminders-everywhere law).
        if getattr(intent, "action_id", ""):
            return None, OperatorActionResult(
                ok=False,
                status="invalid_request",
                response_text=_NOT_FOUND_TEXT[kind],
                details={"kind": kind},
            )
        rows = list_reminders_fn(session_id=session_id, include_delivered=False)
        pending = [row for row in rows if str(row.get("status")) in _PENDING_REMINDER_STATES]
        tied = _reminders_named_by(_reminder_order_text(intent), visible if visible is not None else pending)
        candidates = tied if len(tied) > 1 else pending
        if candidates:
            # More than one candidate and no id: name them instead of sending the user elsewhere.
            lines = []
            for row in candidates[:5]:
                wall = format_due_time(
                    str(row.get("due_at_utc") or ""), str(row.get("tz_name") or ""), str(row.get("due_wall") or "")
                )
                label = str(row.get("_chat_label") or "").strip()
                where = f' (chat "{label}")' if label else ""
                lines.append(f"- {row.get('note')} — due {wall}{where} (id {str(row.get('reminder_id'))[:8]})")
            more = f"\n(and {len(candidates) - 5} more)" if len(candidates) > 5 else ""
            if candidates is tied:
                head = f"{len(candidates)} pending reminders match that:"
            elif len(candidates) == 1:
                head = "No reminder matches that. This chat has one pending reminder:"
            else:
                head = f"This chat has {len(candidates)} pending reminders:"
            return None, OperatorActionResult(
                ok=False,
                status="invalid_request",
                response_text=(
                    head + "\n" + "\n".join(lines) + more
                    + f"\nWhich one should I {verb}? Say it with the reminder id."
                ),
                details={"kind": kind, "pending_count": len(candidates),
                         "choices": [str(row.get("reminder_id") or "") for row in candidates[:5]]},
            )
        return None, OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=_NOT_FOUND_TEXT[kind],
            details={"kind": kind},
        )
    return target, None


def _set_in_another_chat(row: dict[str, Any], session_id: str) -> str:
    """" (set in the chat ...)" for a reminder another chat set, so the person knows which one was changed; else ""."""
    if str(row.get("session_id") or "") in {"", session_id}:
        return ""
    label = str(row.get("_chat_label") or "").strip()
    return f' (set in the chat "{label}")' if label else " (set in another chat)"


_PENDING_REMINDER_STATES = frozenset({"scheduled", "delivery_uncertain"})


def _visible_pending(owner_rows_fn: Any, session_id: str) -> list[dict[str, Any]] | None:
    """The pending reminders a listing in this chat shows (this chat's and every chat's that is not private), or None
    when no owner view was given (the caller then stays with this chat's own)."""
    if owner_rows_fn is None:
        return None
    try:
        return [row for row in owner_rows_fn(session_id) if str(row.get("status")) in _PENDING_REMINDER_STATES]
    except Exception:
        return None


def _reminder_order_text(intent: OperatorActionIntent) -> str:
    """The words that say which reminder: the call's own note when it carries one, else the request as written."""
    typed = str(getattr(intent, "reminder_note", "") or "")
    if typed and _reminder_words(typed):
        return typed
    return str(getattr(intent, "raw_text", "") or "")


def _select_reminder_target(
    intent: OperatorActionIntent,
    *,
    session_id: str,
    load_reminder_fn: Any,
    list_reminders_fn: Any,
    visible_rows: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """The one reminder a cancel, move or edit means: by id, by the words that name it, or the chat's only pending one.

    `visible_rows` are the pending reminders a listing in this chat shows (see `reminder_target_or_refusal`); an id or
    words may name any of them. Without them only this chat's reminders are reachable. A request that names no
    reminder at all still means only this chat's one pending reminder, never another chat's."""
    rows = list_reminders_fn(session_id=session_id, include_delivered=False)
    pending = [row for row in rows if str(row.get("status")) in _PENDING_REMINDER_STATES]
    reachable = list(pending)
    if visible_rows is not None:
        own = {str(row.get("reminder_id") or "") for row in pending}
        reachable += [row for row in visible_rows if str(row.get("reminder_id") or "") not in own]
    if intent.action_id:
        row = load_reminder_fn(intent.action_id)
        if row is not None and str(row.get("session_id")) == session_id:
            return row
        # The UI displays short ids. Resolve only a unique prefix among the reminders this chat may see;
        # a missing/foreign explicit target must never fall back to another reminder.
        wanted = str(intent.action_id).strip().lower()
        matches = [row for row in reachable if str(row.get("reminder_id", "")).lower().startswith(wanted)]
        return matches[0] if len(matches) == 1 else None
    typed_words = str(getattr(intent, "reminder_note", "") or "")
    if typed_words and _reminder_words(typed_words):
        # The reminder a tool call named in its own words: that one, or none when they name none it can reach.
        return _reminder_named_by(typed_words, reachable)
    raw_text = str(getattr(intent, "raw_text", "") or "")
    named = _reminder_named_by(raw_text, reachable)
    if named is not None:
        return named
    if len(pending) == 1 and _means_the_one_reminder(raw_text, pending[0]):
        return pending[0]
    return None


def _means_the_one_reminder(raw_text: str, only: dict[str, Any]) -> bool:
    """Whether an order whose words named no reminder means the chat's one pending reminder.

    "delete my reminder about the dentist appointment" named one that does not exist, and the chat's only reminder
    ("renew the car insurance") was cancelled in its place (iMac gate on 0d419ddb5). The time a move gives is no name:
    read as one, "move the reminder to 2027-09-20 14:00" was refused (CI on 0c3d44046). An order with words left that
    name nothing there is judged by the chat's model, in any language ("lösche meine Erinnerung"); with no judgement it
    is answered with the reminders there are, and nothing changes."""
    words = _reminder_words(_without_time_words(raw_text))
    if not words:
        return True
    try:
        from core import intent_arbiter

        verdict = intent_arbiter.arbitrate_means_the_one_reminder(raw_text, str(only.get("note") or ""))
    except Exception:
        verdict = None
    return verdict == "yes"


def _without_time_words(text: str) -> str:
    """The order with every span the time reader would read as a time taken out (core.operator.when)."""
    from core.operator.when import time_expression_spans

    raw = str(text or "")
    kept, last = [], 0
    for start, end in time_expression_spans(raw):
        if start >= last:
            kept.append(raw[last:start])
            last = end
        elif end > last:
            last = end
    kept.append(raw[last:])
    return " ".join("".join(kept).split())


#: The order's own words, which name no reminder ("scrap the reminder ... thanks").
_REMINDER_ORDER_WORDS = (
    "cancel delete remove scrap drop call off kill nix get rid of move push shift delay postpone reschedule complete "
    "mark done finish reminder reminders remind please pls thanks thank thx ty"
)


def _reminder_words(text: str) -> list[str]:
    """The words of an order that could name a reminder: its terms besides the order's own words."""
    try:
        from core.chat_housekeeping import _doc_stems, query_terms
    except Exception:
        return []
    # Every order word, not the first twelve query_terms keeps: "reminder" and "thanks" sit past that cap, so "cancel my
    # reminder" seemed to name a reminder called "reminder".
    order_words = _doc_stems(_REMINDER_ORDER_WORDS)
    return [term for term in query_terms(text) if term not in order_words and len(term) >= 3]


def _reminder_named_by(text: str, rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The one reminder whose note shares the most words with the order, or None when no note shares one or two tie."""
    winners = _reminders_named_by(text, rows)
    return winners[0] if len(winners) == 1 else None


def _reminders_named_by(text: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The reminders whose notes share the most words with the order (more than one when they tie), or [] when no
    note shares a word with it."""
    try:
        from core.chat_housekeeping import _doc_stems
    except Exception:
        return []
    asked = _reminder_words(text)
    if not asked or not rows:
        return []
    scored = [(sum(1 for term in asked if term in _doc_stems(str(row.get("note") or ""))), row) for row in rows]
    best = max(score for score, _ in scored)
    return [row for score, row in scored if score == best] if best > 0 else []


def handle_complete_reminder(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_reminder_fn: Any,
    list_reminders_fn: Any,
    complete_reminder_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    """Complete a reminder: pending or already delivered, by id or the one live reminder."""
    rows = list_reminders_fn(session_id=session_id, include_delivered=True)
    completable = [row for row in rows if str(row.get("status")) in
                   {"scheduled", "delivery_uncertain", "delivered", "dispatching"}]
    target = None
    if intent.action_id:
        target = next((row for row in completable if str(row.get("reminder_id")) == intent.action_id
                       or str(row.get("reminder_id", "")).startswith(intent.action_id)), None)
    elif len(completable) == 1:
        target = completable[0]
    elif completable:
        delivered_only = [row for row in completable if str(row.get("status")) == "delivered"]
        if len(delivered_only) == 1:
            target = delivered_only[0]
    if target is None:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text="I could not find a reminder to complete unambiguously. Say 'list my reminders', then specify the reminder id.",
            details={"kind": "complete_reminder"},
        )
    outcome = complete_reminder_fn(str(target.get("reminder_id")))
    audit_log_fn(
        "operator_action_complete_reminder",
        target_id=task_id,
        target_type="task",
        details={"reminder_id": str(target.get("reminder_id")), "outcome": outcome.get("status")},
    )
    if not outcome.get("ok"):
        return OperatorActionResult(
            ok=False,
            status="failed",
            response_text=f"I could not complete that reminder: {outcome.get('reason') or outcome.get('status')}.",
            details=outcome,
        )
    note = outcome.get("note") or target.get("note")
    follow_up = ""
    payload_repeat = False
    try:
        import json as _json

        payload_repeat = bool(_json.loads(str(target.get("payload_json") or "{}")).get("repeat_every"))
    except Exception:
        payload_repeat = False
    if payload_repeat:
        follow_up = " The next occurrence of this repeating reminder is untouched; cancel that one to stop the series."
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=f"Reminder completed: {note}. It stays in history as done, not deleted.{follow_up}",
        details={**outcome, "reminder_id": str(target.get("reminder_id")), "note": note},
    )


def handle_edit_reminder(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_reminder_fn: Any,
    list_reminders_fn: Any,
    edit_reminder_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    new_text = str(intent.target_label or "").strip()
    if not new_text:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text="What should the reminder say instead? For example: edit my reminder to say \"stretch break\".",
            details={"kind": "edit_reminder"},
        )
    target = _select_reminder_target(
        intent,
        session_id=session_id,
        load_reminder_fn=load_reminder_fn,
        list_reminders_fn=list_reminders_fn,
    )
    if target is None:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text="I could not find a pending reminder for that unambiguously. Say 'list my reminders', then specify the reminder id.",
            details={"kind": "edit_reminder"},
        )
    outcome = edit_reminder_fn(str(target.get("reminder_id")), note=new_text)
    audit_log_fn(
        "operator_action_edit_reminder",
        target_id=task_id,
        target_type="task",
        details={"reminder_id": str(target.get("reminder_id")), "outcome": outcome.get("status")},
    )
    if not outcome.get("ok"):
        return OperatorActionResult(
            ok=False,
            status="failed",
            response_text=f"I could not edit that reminder: {outcome.get('reason') or outcome.get('status')}.",
            details=outcome,
        )
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=f"Reminder updated. It now says: {new_text} (time unchanged; ask to move it for that).",
        details={**outcome, "reminder_id": str(target.get("reminder_id")), "note": new_text},
    )


def handle_cancel_calendar_event(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    load_executed_calendar_fn: Any,
    cancel_calendar_artifact_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    """Cancel a CALENDAR DRAFT (the .ics artifact this runtime writes). The honest effect
    is local: the artifact is removed from the outbox and the action row is closed as
    cancelled. No external calendar service is contacted -- there is none wired."""
    record = load_executed_calendar_fn(session_id=session_id, action_id=intent.action_id, target_label=intent.target_label)
    if record is None or record.get("selection_error"):
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=(record or {}).get("selection_error") or "I don't have a calendar draft matching that target in this chat to cancel. Give the exact draft title or ID; only local drafts can be changed here.",
            details={"kind": "cancel_calendar_event"},
        )
    outcome = cancel_calendar_artifact_fn(record)
    audit_log_fn(
        "operator_action_cancel_calendar_event",
        target_id=task_id,
        target_type="task",
        details={"action_id": str(record.get("action_id")), "outcome": str(outcome.get("status"))},
    )
    if not outcome.get("ok"):
        return OperatorActionResult(
            ok=False,
            status="failed",
            response_text=f"I could not cancel that calendar draft: {outcome.get('reason') or outcome.get('status')}.",
            details=outcome,
        )
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=(
            f"Calendar draft cancelled ({record.get('title')}). The .ics file was removed from the local outbox; "
            "nothing was ever sent to an external calendar service."
        ),
        details={**outcome, "title": record.get("title")},
        learned_plan=_learned_plan(
            "Verified calendar-draft cancellation workflow: locate the executed draft, remove the local artifact, close the action row.",
            ["resolve one explicitly identified or unambiguous calendar draft in this chat", "remove the local .ics artifact", "report the exact local effect"],
        ),
    )


def handle_move_calendar_event(
    intent: OperatorActionIntent,
    *,
    task_id: str,
    session_id: str,
    parse_when_fn: Any,
    load_executed_calendar_fn: Any,
    move_calendar_artifact_fn: Any,
    audit_log_fn: Any,
) -> OperatorActionResult:
    when = parse_when_fn(intent.raw_text)
    if not when.ok:
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=when.problem,
            details={"kind": "move_calendar_event", "problem": when.problem},
        )
    record = load_executed_calendar_fn(session_id=session_id, action_id=intent.action_id, target_label=intent.target_label)
    if record is None or record.get("selection_error"):
        return OperatorActionResult(
            ok=False,
            status="invalid_request",
            response_text=(record or {}).get("selection_error") or "I don't have a calendar draft matching that target in this chat to move. Give the exact draft title or ID; only local drafts can be changed here.",
            details={"kind": "move_calendar_event"},
        )
    outcome = move_calendar_artifact_fn(record, when)
    audit_log_fn(
        "operator_action_move_calendar_event",
        target_id=task_id,
        target_type="task",
        details={"action_id": str(record.get("action_id")), "new_start": when.due_at_utc},
    )
    if not outcome.get("ok"):
        return OperatorActionResult(
            ok=False,
            status="failed",
            response_text=f"I could not move that calendar draft: {outcome.get('reason') or outcome.get('status')}.",
            details=outcome,
        )
    wall = when.due_wall or when.due_at_utc
    zone_label = f" ({when.tz_name})" if when.tz_name else ""
    return OperatorActionResult(
        ok=True,
        status="executed",
        response_text=(
            f"Calendar draft moved: {record.get('title')} now starts {wall}{zone_label}. "
            f"Updated .ics at {outcome.get('ics_path')}"
        ),
        details={**outcome, "title": record.get("title")},
        learned_plan=_learned_plan(
            "Verified calendar-draft move workflow: parse the new time with zone support, rewrite the local artifact, keep one draft.",
            ["parse the new start time with named-timezone support", "rewrite the local .ics draft in place", "report the new exact start"],
        ),
    )
