"""A long run of pointer tail words must not hang the turn.

everyday_remember reads whether a capture only points back ("it for me", "that somewhere safe").
"somewhere" once also took an optional "safe" after it, so "it safe somewhere safe somewhere ..." could
be split two ways at every step and the regex backtracked exponentially: 24 repeats took about 5.6 s
and every two more took four times longer, on text the person typed. The check runs in a child process
with a hard timeout so a regression fails here instead of hanging the suite.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_REPO = Path(__file__).resolve().parents[1]

_CHILD = r"""
import sys
sys.path.insert(0, sys.argv[1])
from core.memory.everyday_remember import points_back_only

# Matches: only pointer words, however many.
assert points_back_only("it" + " safe somewhere" * 60 + ".")
# Fails at the very end: the case that used to backtrack.
assert not points_back_only("it" + " safe somewhere" * 60 + " ?")
# Same answers as before for ordinary captures.
assert points_back_only("it for me.")
assert points_back_only("that somewhere safe")
assert not points_back_only("my bike lock code is at the shed")
print("ok")
"""


def test_long_pointer_tail_is_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
