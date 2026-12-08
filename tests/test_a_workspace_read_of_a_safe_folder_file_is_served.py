"""A workspace read of a file outside the workspace but inside a safe local folder is served by the safe-root reader.

Real app, 0.8.0 (qwen3:8b, Dec 7): an imported skill's turns called workspace.read_file on a CSV and a PDF in
~/Downloads and got "outside my current workspace", while machine.read_file, behind the same read switch and with no
approval either, reads that folder. The refusal stands for what the safe-root reader refuses too. Names and contents
here are built at random.
"""
from __future__ import annotations

import random
from pathlib import Path

import pytest

from core import runtime_paths
from core.runtime_execution_tools import execute_runtime_tool


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "vool"))
    runtime_paths.configure_runtime_home(tmp_path / "vool")
    yield
    runtime_paths.configure_runtime_home(None)


@pytest.fixture()
def home(tmp_path, monkeypatch):
    for folder in ("Desktop", "Documents", "Downloads", "Projects/greenhouse"):
        (tmp_path / folder).mkdir(parents=True)
    (tmp_path / ".keys").mkdir()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.setattr("core.runtime_execution_tools._safe_machine_roots",
                        lambda: [str(tmp_path / f) for f in ("Desktop", "Documents", "Downloads")])
    return tmp_path


def _ctx(home: Path) -> dict:
    return {"workspace": str(home / "Projects" / "greenhouse"), "_owner_local": True}


@pytest.mark.parametrize("seed", range(4))
def test_a_file_in_a_safe_folder_named_by_its_full_path_is_read(home, seed):
    rng = random.Random(f"outside-read-{seed}")
    name = rng.choice(("seed-tray-count", "rain-gauge-log", "compost-temps", "bulb-order")) + ".csv"
    says = f"{rng.choice(('tulip', 'crocus', 'allium'))},{rng.randint(3, 90)}"
    folder = rng.choice(("Downloads", "Documents"))
    (home / folder / name).write_text("item,count\n" + says + "\n", encoding="utf-8")
    for spelled in (str(home / folder / name), f"~/{folder}/{name}"):
        result = execute_runtime_tool("workspace.read_file", {"path": spelled}, source_context=_ctx(home))
        assert result.ok, result.response_text
        assert says in str(result.details.get("lines") or result.response_text)


def test_a_file_inside_the_workspace_is_still_the_workspace_readers(home):
    (home / "Projects" / "greenhouse" / "beds.txt").write_text("bed 4: leeks\n", encoding="utf-8")
    result = execute_runtime_tool("workspace.read_file", {"path": "beds.txt"}, source_context=_ctx(home))
    assert result.ok and result.details["observation"]["intent"] == "workspace.read_file"


def test_a_file_the_safe_root_reader_never_reads_is_still_refused(home):
    # A hidden home folder is never a read root (_readable_machine_roots).
    (home / ".keys" / "pins.txt").write_text("not for reading\n", encoding="utf-8")
    result = execute_runtime_tool("workspace.read_file", {"path": str(home / ".keys" / "pins.txt")},
                                  source_context=_ctx(home))
    assert not result.ok and "not for reading" not in result.response_text


def test_a_missing_file_in_a_safe_folder_is_not_reported_as_read(home):
    result = execute_runtime_tool("workspace.read_file", {"path": str(home / "Downloads" / "nothing-here.csv")},
                                  source_context=_ctx(home))
    assert not result.ok
