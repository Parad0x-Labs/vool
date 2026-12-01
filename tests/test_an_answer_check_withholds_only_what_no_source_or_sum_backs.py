"""The answer check withholds only the statements nothing backs, not a whole answer (Mac check, 2026-12-01).

"Look up on the web when the Kew Gardens glasshouses close in winter. Then work out how many minutes there are in 3.5
hours." was answered "The Kew Gardens glasshouses close at 3:15 PM in winter. 3.5 hours is equal to 210 minutes." and
the whole answer was withheld: the page said "3.15pm closing", which was read as the decimal 3.15 against "3" and
"15", and "210 minutes" was held to web pages, which never state a sum. With no statement backed, everything went.

Now a clock time is one time however it is written, and a statement that only does arithmetic on the person's own
numbers is checked by computing it. A wrong time or a wrong sum is still withheld, and a statement that names
anything of the world still needs a source. Places, names and values are invented for this contract.
"""
from __future__ import annotations

import pytest

from core.claim_support import _extract_numerics, match_claims

REQUEST = (
    "Search online for when the Larchmere Botanic glasshouses shut on winter weekdays. "
    "Then work out how many minutes are in 2.5 hours."
)
PAGE = [{
    "title": "Larchmere Botanic in winter",
    "url": "https://gardens.example.org/winter",
    "content": "Larchmere Botanic winter hours: gates open 10am, glasshouses close 4.15pm on weekdays.",
}]


def _map(answer: str, request: str = REQUEST, notes=PAGE):
    return match_claims(answer=answer, notes=notes, request_text=request)


@pytest.mark.parametrize("written, page", [
    ("4:15 PM", "4.15pm"), ("4:15pm", "4.15 pm"), ("16:15", "4.15pm"), ("4 PM", "4pm"), ("12:30 a.m.", "00:30"),
])
def test_a_clock_time_is_one_time_however_it_is_written(written, page) -> None:
    assert _extract_numerics(written) == _extract_numerics(page) != set()


def test_a_decimal_without_am_or_pm_stays_a_number() -> None:
    assert _extract_numerics("version 4.15 is out") == {"4.15"}


def test_the_looked_up_time_and_the_sum_are_both_kept() -> None:
    found = _map("The Larchmere Botanic glasshouses close at 4:15 PM on weekdays. 2.5 hours is 150 minutes.")
    assert found.coverage == "full", [(c.text, c.status, c.reasons) for c in found.claims]
    assert [c.reasons for c in found.claims][1] == ("computed_from_request",)


def test_a_wrong_sum_is_still_withheld_and_the_time_kept() -> None:
    found = _map("The Larchmere Botanic glasshouses close at 4:15 PM on weekdays. 2.5 hours is 160 minutes.")
    assert found.coverage == "partial"
    assert [c.status for c in found.claims] == ["supported", "unsupported"]


def test_a_wrong_time_is_still_withheld() -> None:
    found = _map("The Larchmere Botanic glasshouses close at 5:15 PM on weekdays.")
    assert found.coverage == "none"


@pytest.mark.parametrize("request_text, answer", [
    ("What is 17 times 6? Also look up the Larchmere Botanic winter hours.", "17 times 6 is 102."),
    ("What is 15% of 80? Also look up the Larchmere Botanic winter hours.", "15% of 80 is 12."),
    ("Split 100 between 3 people. Also look up the Larchmere Botanic winter hours.", "Each person gets 33.33."),
    ("How many metres is 2.4 km? Also look up the Larchmere Botanic winter hours.", "2.4 km is 2400 metres."),
])
def test_arithmetic_on_the_persons_numbers_is_checked_by_computing(request_text, answer) -> None:
    found = _map(answer, request=request_text)
    assert [c.status for c in found.claims] == ["supported"], [(c.text, c.reasons) for c in found.claims]


def test_a_number_that_names_the_world_still_needs_a_source() -> None:
    # 102 is 17 x 6, but "Halden Bridge" is a fact about the world, not a sum.
    found = _map("The Halden Bridge is 102 metres long.", request="What is 17 times 6? And how long is Halden Bridge?")
    assert [c.status for c in found.claims] == ["unsupported"]
