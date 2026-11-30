"""A message full of opening quotes and no closing one must not stall reading a note request.

parse_note_request took the note title from the first quoted run with
``["“]([^"”]+)["”]``. Retried from every opening quote, that read to the end of the text
each time no closing quote followed, so '"' + 16k x '“!' (inside the chat queue's 32,768 limit)
took about 4 s (CodeQL py/polynomial-redos #472). The check runs in a child process with a hard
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
from core.operator.notes import parse_note_request

start = time.monotonic()
parse_note_request('"' + "“!" * 16000)
parse_note_request("save a note titled “" + "x" * 32000)
elapsed = time.monotonic() - start
assert elapsed < 1, elapsed
# Titles read as before: straight quotes, curly quotes.
assert parse_note_request('save a note titled "Garden plan" with: buy seeds')["title"] == "Garden plan"
assert parse_note_request("save a note titled “Garden plan” with: buy seeds")["title"] == "Garden plan"
print("ok")
"""


def test_unclosed_quotes_in_a_note_request_are_read_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
