"""A long run of spaces with no separator must not stall reading restricted terms.

parse_restricted_terms split on ``\\s*(?:,|;|\\band\\b)\\s*``. Retried from every space, the leading
space run read to the end of the run each time no separator followed, so 'a' + 32k spaces + 'b'
took about 9 s (CodeQL py/polynomial-redos). The check runs in a child process with a hard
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
from core.privacy_guard import parse_restricted_terms

start = time.monotonic()
parse_restricted_terms("a" + " " * 32000 + "b")
parse_restricted_terms("a" + "\t" * 32000 + "b")
elapsed = time.monotonic() - start
assert elapsed < 1, elapsed
# Terms read as before: commas, semicolons and "and" split; spaces inside a term collapse.
assert parse_restricted_terms("my  sister, bank;  Alice and Bob") == parse_restricted_terms(
    "my sister , bank ; Alice and Bob"
)
assert parse_restricted_terms("") == []
print("ok")
"""


def test_a_long_space_run_in_restricted_terms_is_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
