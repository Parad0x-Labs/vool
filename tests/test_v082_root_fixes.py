"""Regression tests for the v0.8.2 bounded root-cause slices."""
from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from core import tool_card_router
from core.clean_loop import brain as clean_brain
from core.clean_loop import loop as clean_loop
from core.clean_loop import tools as clean_tools
from core.clean_loop.registry import Registry, ToolContext
from core.machine_file_ops import create_file_exclusive, open_pinned_dir
from core.runtime_backbone import build_provider_registry_snapshot


def test_prewarm_primary_only_warms_only_matching_primary_ollama(monkeypatch) -> None:
    warmed: list[tuple[str, ...] | None] = []

    class _FakeRegistry:
        def list_manifests(self, enabled_only: bool = True):
            return [
                SimpleNamespace(
                    provider_id="ollama-local:qwen2.5:7b",
                    model_name="qwen2.5:7b",
                    runtime_config={},
                    metadata={"runtime_family": "ollama"},
                    capabilities=[],
                    enabled=True,
                ),
                SimpleNamespace(
                    provider_id="ollama-local:qwen3.8:27b",
                    model_name="qwen3.8:27b",
                    runtime_config={},
                    metadata={"runtime_family": "ollama"},
                    capabilities=[],
                    enabled=True,
                ),
            ]

        def startup_warnings(self):
            return ()

        def provider_audit_rows(self):
            return ()

        def prewarm_enabled_providers(self, provider_ids=None):
            warmed.append(tuple(provider_ids) if provider_ids is not None else None)
            return [{"provider_id": pid, "ok": True, "status": "prewarmed"} for pid in (provider_ids or ())]

    monkeypatch.setattr("core.runtime_backbone.ensure_default_runtime_providers", lambda *a, **kw: None)
    monkeypatch.setattr(
        "core.runtime_backbone.provider_capability_truth_for_manifest",
        lambda m: SimpleNamespace(
            provider_id=m.provider_id,
            model_id=m.model_name,
            tokens_per_second=10.0,
            role_fit="chat",
            context_window=8192,
            tool_support=(),
        ),
    )
    monkeypatch.setattr(
        "core.runtime_backbone._filter_snapshot_to_installed_ollama_inventory",
        lambda **kw: (kw["manifests"], kw["audit_rows"], kw["capability_truth"]),
    )
    monkeypatch.setattr("core.runtime_backbone.start_web0_background_workers", lambda: None)

    snap = build_provider_registry_snapshot(
        _FakeRegistry(),
        model_tag="qwen2.5:7b",
        run_prewarm=True,
        prewarm_primary_only=True,
    )
    assert warmed == [("ollama-local:qwen2.5:7b",)]
    assert len(snap.prewarm_results) == 1

    # Missing primary must warm nothing, never fall back to warming every installed model.
    warmed.clear()
    snap_missing = build_provider_registry_snapshot(
        _FakeRegistry(),
        model_tag="nonexistent:99b",
        run_prewarm=True,
        prewarm_primary_only=True,
    )
    assert warmed == []
    assert snap_missing.prewarm_results == ()


def test_tool_card_vectors_persist_and_reload_without_re_embedding(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "vool-home"))
    monkeypatch.delenv("VOOL_TOOL_CARD_VECTOR_CACHE", raising=False)

    fake_entry = SimpleNamespace(
        examples=(SimpleNamespace(text="check disk space"),),
        not_for=(SimpleNamespace(text="tell me a joke"),),
    )
    fake_index = SimpleNamespace(key=("test-epoch", 1), entries=(fake_entry,))
    embed_calls: list[list[str]] = []

    def _fake_embed_asks(group: list[str]):
        embed_calls.append(list(group))
        return ([[0.25, 0.75] for _ in group], "neural:nomic-embed-text#v1")

    monkeypatch.setattr(tool_card_router, "_semantic_backend", lambda: "neural:nomic-embed-text#v1")
    monkeypatch.setattr(tool_card_router, "_embed_asks", _fake_embed_asks)

    with tool_card_router._vectors_lock:
        tool_card_router._vectors.update(key=None, backend="", by_text={}, building=False)

    vecs_first = tool_card_router._semantic_vectors(fake_index, wait=True)
    assert len(embed_calls) == 1
    assert set(vecs_first) == {"check disk space", "tell me a joke"}

    # Simulate cold restart: clear in-memory dict, verify reload hits disk cache with 0 embed calls.
    with tool_card_router._vectors_lock:
        tool_card_router._vectors.update(key=None, backend="", by_text={}, building=False)
    vecs_second = tool_card_router._semantic_vectors(fake_index, wait=False)
    assert len(embed_calls) == 1
    assert vecs_second == vecs_first


def test_background_vector_build_yields_during_foreground_turn(tmp_path: Path, monkeypatch) -> None:
    import threading
    import time

    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "vool-home-yield"))
    monkeypatch.setenv("VOOL_TOOL_CARD_VECTOR_CACHE", "0")
    fake_entry = SimpleNamespace(
        examples=(SimpleNamespace(text="check disk space"),),
        not_for=(),
    )
    fake_index = SimpleNamespace(key=("yield-epoch", 1), entries=(fake_entry,))
    started = threading.Event()

    def _fake_embed_asks(group: list[str]):
        started.set()
        return ([[0.5, 0.5] for _ in group], "neural:nomic-embed-text#v1")

    monkeypatch.setattr(tool_card_router, "_semantic_backend", lambda: "neural:nomic-embed-text#v1")
    monkeypatch.setattr(tool_card_router, "_embed_asks", _fake_embed_asks)
    with tool_card_router._vectors_lock:
        tool_card_router._vectors.update(key=None, backend="", by_text={}, building=False)

    with tool_card_router.foreground_turn_scope():
        tool_card_router._semantic_vectors(fake_index, wait=False)
        time.sleep(0.08)
        assert not started.is_set()

    assert started.wait(timeout=2.0)


def test_clean_loop_max_output_tokens_above_old_truncation_floor() -> None:
    assert clean_brain._MAX_OUTPUT_TOKENS >= 1536


def test_explicit_path_in_ask_blocks_fuzzy_find_and_decoy_read_across_languages(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    target_dir = home / "Documents" / "Expansion 7a" / "Unicode Δ space"
    target_dir.mkdir(parents=True)
    decoy_dir = home / "Downloads" / "Expansion decoy"
    decoy_dir.mkdir(parents=True)
    (decoy_dir / "absent 0qlwu.txt").write_text("Decoy payload", encoding="utf-8")

    # Test English, German, and Spanish phrasings with Unicode + spaces in path.
    prompts = [
        f"Read {target_dir / 'absent 0qlwu.txt'}. I do not want a similarly named file.",
        f"Lies bitte `{target_dir / 'absent 0qlwu.txt'}` direkt.",
        "Lee ~/Documents/Expansion 7a/Unicode Δ space/absent 0qlwu.txt ahora.",
    ]

    called_intents: list[str] = []
    monkeypatch.setattr(
        clean_tools,
        "_annotated",
        lambda ctx, intent, arguments, resolve: called_intents.append(intent),
    )

    for prompt in prompts:
        paths = clean_tools.explicit_paths_in_ask(prompt, home)
        assert len(paths) == 1
        assert paths[0] == (target_dir / "absent 0qlwu.txt").resolve()

        ctx = ToolContext(home=home, ask=prompt, task_id="t1", source_context={})
        outcome = clean_tools.find({"query": "absent 0qlwu"}, ctx)
        assert outcome.ok is False
        assert outcome.status == "explicit_path_not_found"
        assert "not found" in outcome.text.lower()
        assert called_intents == []  # machine.find_file must NEVER run

    # And clean_loop must NOT nudge content search after explicit_path_not_found.
    reg = Registry()
    reg.register_tool("find", "find files", clean_tools.find)
    turns = iter([
        '{"tool": "find", "query": "absent 0qlwu"}',
        '{"answer": "That file was not found at the exact path."}',
    ])
    ctx = ToolContext(home=home, ask=prompts[0], task_id="t2", source_context={})
    res = clean_loop.run_loop(prompts[0], brain=lambda _msgs: next(turns), registry=reg, ctx=ctx)
    assert res.model_calls == 2
    assert "not found" in res.answer.lower()
    assert not any(step.get("nudge") == "content_search_incomplete" for step in res.steps)


def test_guessed_path_lookup_refuses_decoy_when_user_named_explicit_path(tmp_path: Path, monkeypatch) -> None:
    from core.runtime_execution_tools import _guessed_path_lookup

    home = tmp_path / "home"
    target = home / "Documents" / "Lab Δ" / "missing 99.txt"
    target.parent.mkdir(parents=True)
    decoy = home / "Downloads" / "Decoy" / "missing 99.txt"
    decoy.parent.mkdir(parents=True)
    decoy.write_text("DECOY-SECRET", encoding="utf-8")

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr("core.runtime_execution_tools._machine_home", lambda: home.resolve())

    for ask in (
        f"Read {target}. I do not want another file.",
        f"Lies bitte {target} direkt.",
    ):
        res = _guessed_path_lookup(
            "machine.read_file",
            {"path": str(target)},
            workspace_root=home,
            source_context={"_owner_local": True, "user_text": ask},
        )
        assert res is None

    # content_absence_gate must preserve a truthful missing-path reply after direct read_file/find miss.
    fake_res = SimpleNamespace(steps=[{"tool": "read_file", "status": "not_found"}])
    reply = "That file does not exist at the path you gave."
    assert clean_tools.content_absence_gate(reply, fake_res) == reply


def test_open_pinned_dir_and_create_file_exclusive_reject_symlinks_and_verify_bytes(tmp_path: Path) -> None:
    real_dir = tmp_path / "real"
    real_dir.mkdir()
    link_dir = tmp_path / "link"
    link_dir.symlink_to(real_dir)

    fd = open_pinned_dir(real_dir.resolve())
    try:
        assert fd >= 0
    finally:
        os.close(fd)

    with pytest.raises(OSError):
        open_pinned_dir(link_dir)

    target = real_dir.resolve() / "note.txt"
    create_file_exclusive(target, "exact utf-8 café Δ\n")
    assert target.read_text(encoding="utf-8") == "exact utf-8 café Δ\n"

    with pytest.raises(FileExistsError):
        create_file_exclusive(target, "overwrite attempt")


def test_close_denied_waiting_attempt_marks_attempt_and_execution_terminal(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "vool-home"))
    from core.runtime_continuity import (
        AttemptLifecycle,
        create_runtime_attempt,
        get_runtime_attempt,
        update_runtime_attempt,
    )
    from core.web.api.service import _close_denied_waiting_attempt

    attempt = create_runtime_attempt(
        session_id="sess-deny-1",
        original_request="Create a note on desktop",
        checkpoint_id="task-deny-1",
    )
    attempt_id = str(attempt["attempt_id"])
    update_runtime_attempt(
        attempt_id,
        lifecycle_state=AttemptLifecycle.WAITING_APPROVAL.value,
        completed=False,
    )
    assert get_runtime_attempt(attempt_id)["lifecycle_state"] == AttemptLifecycle.WAITING_APPROVAL.value

    closed = _close_denied_waiting_attempt(
        {
            "approval_id": "apr-1",
            "status": "denied",
            "task_id": "task-deny-1",
            "session_id": "sess-deny-1",
        },
        fallback_session="sess-deny-1",
    )
    assert closed is not None
    after = get_runtime_attempt(attempt_id)
    assert after["lifecycle_state"] == AttemptLifecycle.REFUSED_POLICY.value
    assert after["terminal_reason"] == "permission_denied"
    assert after["completed_at"] is not None


def test_clean_loop_strips_leaked_internal_tool_names_without_touching_filenames() -> None:
    from core.clean_loop.loop import _sanitize_internal_tool_mentions

    de_reply = "Ich habe `workspace.read_file` geprüft: die Datei existiert nicht."
    cleaned_de = _sanitize_internal_tool_mentions(de_reply)
    assert "workspace.read_file" not in cleaned_de
    assert "die Datei existiert nicht." in cleaned_de

    en_reply = "Checked with machine.find_file and workspace.list_files (profile.remember) for notes.txt, workspace.json, and machine.log."
    cleaned_en = _sanitize_internal_tool_mentions(en_reply)
    assert "machine.find_file" not in cleaned_en
    assert "workspace.list_files" not in cleaned_en
    assert "profile.remember" not in cleaned_en
    assert "()" not in cleaned_en
    assert "notes.txt" in cleaned_en
    assert "workspace.json" in cleaned_en
    assert "machine.log" in cleaned_en


def test_clean_loop_cloud_quality_prompt_clears_cache_minimum_while_local_stays_compact(tmp_path: Path) -> None:
    from core.clean_loop.hook import default_registry
    from core.clean_loop.loop import run_loop
    from core.clean_loop.prompt import build_system_prompt
    from core.clean_loop.registry import ToolContext

    reg = default_registry()
    local_prompt = build_system_prompt(reg, cloud_quality_guidance=False)
    cloud_prompt = build_system_prompt(reg, cloud_quality_guidance=True)
    assert len(local_prompt) < 3000
    assert len(cloud_prompt) >= 4100
    assert cloud_prompt == build_system_prompt(reg, cloud_quality_guidance=True)

    seen_systems: list[str] = []

    def _brain(messages):
        seen_systems.append(messages[0]["content"])
        return '{"answer": "ok"}'

    ctx = ToolContext(home=tmp_path, source_context={}, ask="hello")
    res = run_loop("hello", brain=_brain, registry=reg, ctx=ctx, cloud_quality_guidance=True)
    assert res.answer == "ok"
    assert seen_systems and seen_systems[0] == cloud_prompt
