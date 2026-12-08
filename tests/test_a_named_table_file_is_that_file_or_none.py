"""A totals question that names its csv is answered from that file, or says the file is not there.

Mac recheck on main e7a7e77d (qwen3:8b, from source): "What were the total units in
~/Downloads/vool-skill-test/allotment-shop-sales-2024.csv?" (no such file) was answered from
allotment-shop-sales.csv, the newest csv the search found, with no word that the file asked for is missing. The
lane picked by words ("the newest csv whose name carries an ask word"), and a total from a guessed file reads as
right. A named file is now that file and no other; an ask that names the table only in words keeps the newest-match
rule. File names, folders and wording here are fresh.
"""
from __future__ import annotations

import os
import time

from tests.test_spreadsheet_questions import _ask, _FakeAgent, pc_home

_ROWS = "Date,Description,Amount\n2026-03-02,PLANT STALL,-12.50\n2026-03-09,SEED SWAP,-7.25\n"
_OTHER = "Date,Description,Amount\n2026-03-02,WRONG FILE,-999.00\n"


def _put(home, rel: str, body: str, *, age: float = 0.0):
    path = home / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    if age:
        now = time.time()
        os.utime(path, (now - age, now - age))
    return path


def test_a_typed_path_that_is_missing_totals_nothing_and_says_so(pc_home):
    _put(pc_home, "Downloads/market-stall/kiosk-takings.csv", _OTHER)
    result = _ask(_FakeAgent(), "how much did i spend in total in ~/Downloads/market-stall/kiosk-takings-2023.csv?")
    assert result is not None
    reply = result["response"]
    assert "kiosk-takings-2023.csv" in reply and "no file called" in reply, reply
    assert "999" not in reply, "a total from another file is never the answer"
    assert "kiosk-takings.csv" in reply, "the near file is shown so the person can pick it"


def test_a_bare_file_name_that_is_missing_totals_nothing(pc_home):
    _put(pc_home, "Documents/budget-may.csv", _OTHER)
    result = _ask(_FakeAgent(), "what's the total spend in budget-june.csv")
    assert result is not None
    reply = result["response"]
    assert "budget-june.csv" in reply and "999" not in reply, reply


def test_the_named_file_is_used_even_when_another_csv_is_newer(pc_home):
    _put(pc_home, "Downloads/fair/stall-sales-q1.csv", _ROWS, age=50000)
    _put(pc_home, "Downloads/fair/stall-sales-q2.csv", _OTHER)
    result = _ask(_FakeAgent(), "how much did i spend in my shop csv ~/Downloads/fair/stall-sales-q1.csv?")
    assert result is not None
    reply = result["response"]
    assert "stall-sales-q1.csv" in reply and "19.75" in reply, reply
    assert "999" not in reply, reply


def test_a_table_named_only_in_words_keeps_the_newest_match(pc_home):
    _put(pc_home, "Downloads/bank_spring.csv", _OTHER, age=50000)
    _put(pc_home, "Downloads/bank_summer.csv", _ROWS)
    result = _ask(_FakeAgent(), "what did i spend in total in my bank csv?")
    assert result is not None
    reply = result["response"]
    assert "bank_summer.csv" in reply and "19.75" in reply, reply


def test_a_named_file_outside_the_table_folders_is_left_to_the_readers_that_reach_it(pc_home):
    _put(pc_home, "Projects/allotment/totals.csv", _ROWS)
    _put(pc_home, "Downloads/totals-old.csv", _OTHER)
    result = _ask(_FakeAgent(), "how much did i spend in total in ~/Projects/allotment/totals.csv")
    reply = (result or {}).get("response", "")
    assert "999" not in reply, reply
