"""A long space run after the file list must not stall the action honesty check.

_location_render_names_completed_writes read the file list with
``Files created/updated there: (.+?)\\.?\\s*(?:\\(|$)``. The space run was retried from every
character of the lazily grown list, so a 32k space run took about 7 s (CodeQL
py/polynomial-redos). The check runs in a child process with a hard timeout so a regression
fails here instead of stalling the suite.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_REPO = Path(__file__).resolve().parents[1]

_CHILD = r"""
import sys, time
sys.path.insert(0, sys.argv[1])
from core.agent_runtime.action_honesty_validator import _location_render_file_list as files

lead = "Files created/updated there: "
start = time.monotonic()
files(lead + "a" + " " * 32000 + "b")
files(lead + "`x`" + "\n" * 32000 + "y")
elapsed = time.monotonic() - start
assert elapsed < 1, elapsed
# Read as before: up to an optional full stop, spaces, then "(" or the end.
assert files(lead + "`a.md`, `b.md`. (2 files)") == "`a.md`, `b.md`"
assert files(lead + "`a.md`.") == "`a.md`"
assert files(lead + "`v1.2.md` and more") == "`v1.2.md` and more"
assert files("nothing here") is None
assert files(lead) is None
print("ok")
"""


def test_a_long_space_run_after_the_file_list_is_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
