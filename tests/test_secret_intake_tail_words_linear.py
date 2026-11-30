"""A long run of "keep it" tail words must not hang the turn.

The back-reference pattern in secret_intake reads the tail after "keep it" ("for me", "safe", "somewhere").
"somewhere" once also took an optional "safe" after it, so "safe somewhere safe somewhere ..." could be
split two ways at every step and the regex backtracked exponentially: 22 repeats took about 3 s on a
laptop and every two more repeats took four times longer, on text the person typed. The check runs in a
child process with a hard timeout so a regression fails here instead of hanging the suite.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_REPO = Path(__file__).resolve().parents[1]

_CHILD = r"""
import sys
sys.path.insert(0, sys.argv[1])
from core.agent_runtime.secret_intake import _without_personal_secret_clauses as drop

# Matches: a back-reference ask with a long tail is dropped next to the masked secret.
assert drop("My PIN is [redacted]. Keep it somewhere" + " safe somewhere" * 60 + ".") == ""
# Fails at the very end (a question mark): the case that used to backtrack.
long_question = "My PIN is [redacted]. Keep it somewhere" + " safe somewhere" * 60 + "?"
assert drop(long_question).startswith("Keep it somewhere safe")
# Same answers as before for the ordinary wordings.
assert drop("My PIN is [redacted]. Keep it somewhere safe for me.") == ""
assert drop("My PIN is [redacted]. Hold on to it for me.") == ""
assert drop("My PIN is [redacted]. Keep it somewhere safe for me. Is it safe?") == "Is it safe?"
print("ok")
"""


def test_long_tail_after_keep_it_is_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
