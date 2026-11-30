"""A long run of spaces and commas must not stall reading a message as a recall question.

as_question drops a trailing "pls"/"thanks" after a run of spaces and commas. The pattern was tried
from every position inside that run, and each try re-read the rest of it, so a 32k-character message
of ", , , ..." (inside the chat queue's 32,768 limit) took 25 s in that one line (CodeQL
py/polynomial-redos #454). The check runs in a child process with a hard timeout so a regression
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
from core.agent_runtime.cross_chat_recall import as_question

start = time.monotonic()
for text in (", " * 16000 + "x", "remind me the " + ", " * 16000 + "x", "get my " + ", " * 16000):
    as_question(text)
elapsed = time.monotonic() - start
assert elapsed < 5, elapsed
# The polite tail is still dropped as before.
assert as_question("whats my locker number, pls") == as_question("whats my locker number")
assert as_question("what's my locker number , thanks?") == as_question("what's my locker number?")
print("ok")
"""


def test_long_comma_run_is_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
