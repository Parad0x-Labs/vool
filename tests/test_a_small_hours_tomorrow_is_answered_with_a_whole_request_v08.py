"""After midnight, "tomorrow" is asked about, and each offered answer is the whole request with its day named.

iMac gate75 on a06575674: at 01:33 "remind me tomorrow at 7 in the morning to take the bins out" was asked which day,
the reply offered "the 30th" to send back, and that fragment reached the next turn with nothing of the order it
answered: it was kept as a memory fact and no reminder was set.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone

import pytest

from core.operator.when import parse_when_expression

SMALL_HOURS = datetime(2026, 11, 29, 0, 33, tzinfo=timezone.utc)


@pytest.mark.parametrize("order", [
    "remind me tomorrow at 7 in the morning to take the bins out",
    "tomorrow at 9:15 remind me to call the plumber",
])
def test_each_offered_answer_is_a_whole_request_that_reads_one_day(order):
    asked = parse_when_expression(order, now_fn=lambda: SMALL_HOURS)
    assert not asked.ok and asked.details["ambiguous_dates"] == ["2026-11-29", "2026-11-30"]
    offered = re.findall(r'"([^"]+)"', asked.problem)[1:]  # the first quoted word is "tomorrow" itself
    assert len(offered) == 2, asked.problem
    days = []
    for answer in offered:
        assert "tomorrow" not in answer.lower()
        read = parse_when_expression(answer, now_fn=lambda: SMALL_HOURS)
        assert read.ok, (answer, read.problem)
        days.append(read.due_wall[:10])
    assert days == ["2026-11-29", "2026-11-30"]
    assert all(("plumber" in a) or ("bins" in a) for a in offered)


def test_tomorrow_in_the_day_is_not_asked():
    read = parse_when_expression("remind me tomorrow at 7 to take the bins out",
                                 now_fn=lambda: datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc))
    assert read.ok and read.due_wall.startswith("2026-11-30T07:00")
