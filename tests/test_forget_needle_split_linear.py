"""A forget phrase with a long space run must not stall splitting it into parts.

_forget_salvage_content split the forgotten words into parts on ``\\s*[,;]\\s*``. Retried from
every space, the leading space run read to the end of the run each time no separator followed,
so 'a' + 32k spaces + 'b' took about 5 s (CodeQL py/polynomial-redos). The check runs in a child
process with a hard timeout so a regression fails here instead of stalling the suite.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_REPO = Path(__file__).resolve().parents[1]

_CHILD = r"""
import sys, time
sys.path.insert(0, sys.argv[1])
from core.vool_memory import _forget_needle_parts, _forget_salvage_content

start = time.monotonic()
_forget_needle_parts("a" + " " * 32000 + "b")
elapsed = time.monotonic() - start
assert elapsed < 1, elapsed
assert _forget_needle_parts(" drawer 14 ,index B/7 ; x ") == ["drawer 14", "index B/7"]
# A needle spanning a separator still drops the clause carrying any part of it.
assert "drawer 14" not in _forget_salvage_content(
    "The key lives in drawer 14. My bike is blue.", "drawer 14 , index B/7"
)
print("ok")
"""


def test_a_long_space_run_in_a_forget_phrase_is_split_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
