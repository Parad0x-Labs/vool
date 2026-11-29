"""A decoder its CPU-time ceiling ends has run out of time, not been killed for something it did.

CI macOS on 02930eb61, tests/lend/test_browser.py: a one-second contact sheet over fifty large photos ended "failed"
instead of "timeout". The CPU-time ceiling a confined decoder gets is its time budget, and a CPU-bound decoder spends
CPU seconds as fast as wall seconds, so the CPU clock and the wall deadline race to end it; when the CPU clock won,
the signal read as a kill.
"""
from __future__ import annotations

import os
import sys
import sysconfig
import time
from pathlib import Path

import pytest

from core.artifact_readers import _sandbox
from core.artifact_readers._sandbox import Scratch, confinement_available, run_confined
from core.artifact_readers._types import ReaderFailed

pytestmark = pytest.mark.skipif(not confinement_available(), reason="needs the platform's decoder confinement")


def _interpreter_scope() -> list[str]:
    return [str(Path(path).resolve()) for path in (sys.base_prefix, sysconfig.get_paths().get("stdlib"),
                                                   sysconfig.get_paths().get("platstdlib"))
            if path and os.path.isdir(path)]


def _run(source: str, *, timeout: int) -> tuple[ReaderFailed | int, float]:
    with Scratch("vool-test-") as scratch:
        script = scratch.path / "decoder.py"
        script.write_text(source, encoding="utf-8")
        started = time.monotonic()
        try:
            result = run_confined([os.path.realpath(sys.executable), "-I", "-S", str(script)], scratch=scratch.path,
                                  fmt="test", timeout=timeout, extra_read=_interpreter_scope())
        except ReaderFailed as failure:
            return failure, time.monotonic() - started
    return result.returncode, time.monotonic() - started


def test_a_decoder_its_cpu_ceiling_ends_ran_out_of_time(monkeypatch):
    # The CPU ceiling is made the smaller of the two so it, not the wall deadline, ends the decoder every time.
    monkeypatch.setattr(_sandbox, "SUBPROCESS_CPU_SECONDS", 1)
    failure, took = _run("while True:\n    pass\n", timeout=20)
    assert took < 20, "the CPU ceiling did not end a spinning decoder"
    assert isinstance(failure, ReaderFailed) and failure.code == "decoder_timeout", failure


def test_a_decoder_killed_before_its_budget_was_spent_is_still_a_kill():
    # A kill (an exit by signal, or bwrap's 128 + 9 for one) and never a time-out.
    ended, took = _run("import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n", timeout=20)
    assert took < 20
    assert (isinstance(ended, ReaderFailed) and ended.code == "decoder_killed") or ended == 128 + 9, ended
