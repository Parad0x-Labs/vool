"""A long space run must not stall taking back the input normalizer's spacing.

_respaced_form removed whitespace beside set-apart characters with ``\\s*([^\\w\\s])\\s*``.
Retried from every space, the leading space run read to the end of the run each time no such
character followed, so 'a' + 32k spaces + 'b' took about 4 s per call; forgetting such words
ran it twice (CodeQL py/polynomial-redos). The check runs in a child process with a hard
timeout so a regression fails here instead of stalling the suite.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_REPO = Path(__file__).resolve().parents[1]

_CHILD = r"""
import sys, time
sys.path.insert(0, sys.argv[1])
from core.memory.carriers import _respaced_form

start = time.monotonic()
_respaced_form("a" + " " * 32000 + "b")
_respaced_form("a" + "\t" * 32000 + "b")
elapsed = time.monotonic() - start
assert elapsed < 1, elapsed
# The normalizer's spacing is still taken back: "R & D" and "pa $ $ word" read as typed.
assert _respaced_form("R & D") == _respaced_form("R&D")
assert _respaced_form("pa $ $ word") == _respaced_form("pa$$word")
assert _respaced_form("sea lark") != _respaced_form("sealark")
print("ok")
"""


def test_a_long_space_run_is_respaced_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
