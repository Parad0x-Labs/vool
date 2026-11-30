"""A long answer line must not stall splitting a count or list into its parts.

grounding_publication split an answer line into atoms with ``,\\s*(?![^()]*\\))|\\s+and\\s+``.
The lookahead scanned from every comma to the next parenthesis and the space run was retried from
every space, so ', ' * 16k took about 2 s (CodeQL py/polynomial-redos). The check runs in a child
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
from core.grounding_publication import _answer_atoms_split as split

start = time.monotonic()
split(", " * 16000 + "x")
split("a" + " " * 32000 + "b")
split("," * 32000)
elapsed = time.monotonic() - start
assert elapsed < 1, elapsed
# Atoms split as before: commas outside parentheses and a spaced "and"; commas inside stay.
assert split("Ana, Bo (age 3, cat) and Cy") == ["Ana", "Bo (age 3, cat)", "Cy"]
assert split("salt and pepper,  rice") == ["salt", "pepper", "rice"]
assert split("Brandy, Andes") == ["Brandy", "Andes"]
print("ok")
"""


def test_a_long_answer_line_is_split_into_atoms_in_linear_time():
    done = subprocess.run(
        [sys.executable, "-c", _CHILD, str(_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().endswith("ok")
