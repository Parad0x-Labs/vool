"""A long run of spaces inside an event question must not hold the request parser.

_clean_event_label strips time fillers and generic tail nouns with patterns that open on a run of
spaces and end at the end of the text. Tried from every position inside a long run, each try re-read
the rest of it: "when is the school" + 32k spaces + "play?" (inside the chat queue's 32,768 limit)
held parse_operator_action_intent for about 140 s (8k spaces: 8.6 s; CodeQL py/polynomial-redos
#499, #501, #503). The check runs in a child process with a hard timeout so a regression fails here
instead of stalling the suite.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_REPO = Path(__file__).resolve().parents[1]

_CHILD = r"""
import sys, time
sys.path.insert(0, sys.argv[1])
from core.operator.parser import parse_operator_action_intent

start = time.monotonic()
intent = parse_operator_action_intent("when is the school" + " " * 32000 + "play?")
elapsed = time.monotonic() - start
assert elapsed < 5, elapsed
# The spaces read as one: the same event is searched as with ordinary spacing.
plain = parse_operator_action_intent("when is the school play?")
assert intent is not None and plain is not None
assert (intent.kind, intent.target_label) == (plain.kind, plain.target_label), (intent, plain)
print("ok")
"""


def test_space_run_in_event_question_is_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
