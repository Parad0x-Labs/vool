"""A price stated by a file attached to the running turn is not an unfetched price.

Measured 2026-12-03 on 0.8.0-beta (qwen3:8b, Web lookups on): a question about an attached fact sheet ran a web
lookup, and `unfetched_prices_reply` cut the correct "$2.61 today" because no fetched page stated it, adding "The
lookup I ran didn't confirm current prices". The attached file is the person's own material for this turn.

The audit of the first repair found two ways it loosened the edge, both pinned here: any number in the file
backed a price (its "90%" backed an invented "$90.00"), and a row carried in from an earlier turn counted.
The rows below come from the real door: staged, bound to a turn, read by `evidence_items_for_turn`.
"""
from __future__ import annotations

import secrets

import pytest

from core import chat_attachments
from core.agent_runtime.reply_edge import UNFETCHED_PRICES_LINE, unfetched_prices_reply

PAGES = "Compare real-time sports betting odds across the biggest sites."
SHEET = (b"day 2026-12-03 (today): P/L $2.61, win rate 90% (9 of 10 settled bets won), staked $23.02\n"
         b"sale: $20 \xe2\x80\x93 90% off, fee 15 USD\n")
ASK = "how much am I up today?"


@pytest.fixture
def bound_turn(request):
    name, media_type, data = getattr(request, "param", ("sheet.md", "text/markdown", SHEET))
    session = "openclaw:" + secrets.token_hex(10)
    turn = "turn-" + secrets.token_hex(6)
    staged = chat_attachments.stage_attachment(session_id=session, declared_name=name, declared_type=media_type, data=data)
    chat_attachments.bind_to_turn(session_id=session, turn_id=turn, attachment_ids=[staged["id"]])
    rows = chat_attachments.evidence_items_for_turn(session_id=session, turn_id=turn, question=ASK)
    yield session, turn, rows
    chat_attachments.release_turn(session_id=session, turn_id=turn, outcomes=None)


def _context(session: str, turn: str, rows: list) -> dict:
    return {"_tool_loop_web_text": PAGES, "session_id": session, "attachment_turn_id": turn, "external_evidence": rows}


def test_a_price_the_attached_file_states_is_kept(bound_turn) -> None:
    session, turn, rows = bound_turn
    reply = "Today you are up $2.61 after staking $23.02."
    assert unfetched_prices_reply(reply, _context(session, turn, rows), ASK) == reply


def test_a_percentage_in_the_file_never_backs_a_price(bound_turn) -> None:
    session, turn, rows = bound_turn
    out = unfetched_prices_reply("Today you are up $90.00.", _context(session, turn, rows), ASK)
    assert "$90" not in out and UNFETCHED_PRICES_LINE in out


def test_the_bare_far_end_of_a_range_never_backs_a_price(bound_turn) -> None:
    session, turn, rows = bound_turn
    for invented in ("It costs $90.", "It costs $90.00 now."):
        assert "$90" not in unfetched_prices_reply(invented, _context(session, turn, rows), ASK)


def test_a_currency_word_amount_in_the_file_is_kept(bound_turn) -> None:
    session, turn, rows = bound_turn
    reply = "The fee is $15 and the sale starts at $20."
    assert unfetched_prices_reply(reply, _context(session, turn, rows), ASK) == reply


@pytest.mark.parametrize(
    "bound_turn, supported, invented",
    [
        (("sheet.csv", "text/csv", b"price,units\n$20,15\n"), "$20", "$2015"),
        (("sheet.csv", "text/csv", b"price,units\n$20,150\n"), "$20", "$20150"),
        (("sheet.csv", "text/csv", b'price,units\n"$1,250.00",7\n'), "$1250", "$7"),
        (("sheet.csv", "text/csv", b"units,fee\n30,15 USD\n"), "$15", "$3015"),
        (("sheet.tsv", "text/tab-separated-values", b"price\tunits\n$1,250\t15\n"), "$1250", "$15"),
        (("sheet.md", "text/markdown", b"Price $1,250.00, discount $90  %"), "$1250", "$90"),
        (("sheet.md", "text/markdown", b"Fee 15 USD, discount $90.25\t  %"), "$15", "$90.25"),
        (("sheet.csv", "text/csv", b"price,discount\n$20,90%\n"), "$20", "$90"),
    ],
    indirect=["bound_turn"],
)
def test_only_money_inside_one_field_counts(bound_turn, supported, invented) -> None:
    session, turn, rows = bound_turn
    context = _context(session, turn, rows)
    valid = f"The fee is {supported}."
    assert unfetched_prices_reply(valid, context, ASK) == valid
    out = unfetched_prices_reply(f"The fee is {invented}.", context, ASK)
    assert invented not in out and UNFETCHED_PRICES_LINE in out


def test_a_price_neither_the_file_nor_a_page_states_is_still_cut(bound_turn) -> None:
    session, turn, rows = bound_turn
    out = unfetched_prices_reply("Today you are up $2.61. Tomorrow you will make $40.00.", _context(session, turn, rows), ASK)
    assert "$2.61" in out and "$40.00" not in out and UNFETCHED_PRICES_LINE in out


def test_a_row_carried_into_another_turn_does_not_count(bound_turn) -> None:
    session, _turn, rows = bound_turn
    out = unfetched_prices_reply("Today you are up $2.61.", _context(session, "turn-resumed-later", rows), ASK)
    assert "$2.61" not in out


def test_a_finished_turns_file_does_not_count(bound_turn) -> None:
    session, turn, rows = bound_turn
    chat_attachments.release_turn(session_id=session, turn_id=turn, outcomes=None)
    assert "$2.61" not in unfetched_prices_reply("Today you are up $2.61.", _context(session, turn, rows), ASK)


def test_a_row_naming_another_chats_file_does_not_count(bound_turn) -> None:
    _session, turn, rows = bound_turn
    other = "openclaw:" + secrets.token_hex(10)
    assert "$2.61" not in unfetched_prices_reply("Today you are up $2.61.", _context(other, turn, rows), ASK)


def test_without_an_attachment_the_old_rule_holds() -> None:
    out = unfetched_prices_reply("Today you are up $2.61.", {"_tool_loop_web_text": PAGES}, ASK)
    assert "$2.61" not in out
