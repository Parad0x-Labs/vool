"""A long space run must not stall finding which calendar event a request names.

_calendar_target cut the request at the first spaced "to", "on" or "at" with
``re.split(r"\\s+(?:to|on|at)\\s+", ...)``. Retried from every space, the space run read to its
end each time no such word followed, so 'a' + 32k spaces + 'b' took about 12 s (CodeQL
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
from core.operator.parser import _calendar_target_head as head

start = time.monotonic()
head("a" + " " * 32000 + "b")
head("move" + "\t" * 32000 + "x")
elapsed = time.monotonic() - start
assert elapsed < 1, elapsed
# The head is cut as before: at the first spaced to/on/at, any case; "tonight" does not cut.
assert head("move the dentist  to friday") == "move the dentist"
assert head("push standup ON monday at 9") == "push standup"
assert head("cancel tonight's dinner") == "cancel tonight's dinner"
assert head("move it to") == "move it to"
print("ok")
"""


def test_a_long_space_run_in_a_calendar_request_is_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
