"""A figure stated by a file attached to the turn is not an unfetched price.

Measured 2026-12-03 on 0.8.0-beta (qwen3:8b, Web lookups on): a question about an attached fact sheet ran a web
lookup, and `unfetched_prices_reply` cut the correct "$2.61 today" because no fetched page stated it, adding "The
lookup I ran didn't confirm current prices". The attached file is the person's own material for this turn.
"""
from __future__ import annotations

from core.agent_runtime.reply_edge import UNFETCHED_PRICES_LINE, unfetched_prices_reply

PAGES = "Compare real-time sports betting odds across the biggest sites."
SHEET = "day 2026-12-03 (today): P/L $2.61, win rate 90% (9 of 10 settled bets won), staked $23.02"


def _context(*, attached: bool, bound: bool = True) -> dict:
    context = {"_tool_loop_web_text": PAGES}
    if attached:
        row = {"kind": "text", "name": "sheet.md", "origin": "chat_attachment", "text": SHEET}
        if bound:
            row["attachment_id"] = "att_1"
        context["external_evidence"] = [row]
    return context


def test_a_figure_the_attached_file_states_is_kept() -> None:
    reply = "Today you are up $2.61 after staking $23.02."
    assert unfetched_prices_reply(reply, _context(attached=True), "how much am I up today?") == reply


def test_a_figure_neither_the_file_nor_a_page_states_is_still_cut() -> None:
    reply = "Today you are up $2.61. Tomorrow you will make $40.00."
    out = unfetched_prices_reply(reply, _context(attached=True), "how much am I up today?")
    assert "$2.61" in out and "$40.00" not in out and UNFETCHED_PRICES_LINE in out


def test_without_the_attachment_the_old_rule_holds() -> None:
    reply = "Today you are up $2.61."
    assert "$2.61" not in unfetched_prices_reply(reply, _context(attached=False), "how much am I up today?")


def test_a_row_ingress_did_not_bind_is_not_an_attachment() -> None:
    reply = "Today you are up $2.61."
    assert "$2.61" not in unfetched_prices_reply(reply, _context(attached=True, bound=False), "how much am I up today?")
