"""A receipt id or hash beside the pages is not a page stating a price.

CI on #345 (2026-12-04, tests (6)): test_web_on_advice_keeps_the_tripods_served_v08 kept the model's own
"(around $180)" once in many runs. The web step's observation, which the reply edge reads as the pages, carries
"receipt_id": "tool-receipt-<64 hex>", and that run's digest held the digit run 180 between two letters.
"""

import json

from core.agent_runtime.reply_edge import UNFETCHED_PRICES_LINE, unfetched_prices_reply

REPLY = "The Manfrotto Befree Advanced (around $180) balances portability and stability."
PAGE = "We tested the Manfrotto Befree Advanced and budget carbon fiber tripods, from $20 to $600."


def _pages(receipt_id: str) -> str:
    return json.dumps({"intent": "web.search", "ok": True, "results": [{"snippet": PAGE}], "receipt_id": receipt_id})


def test_a_digest_holding_the_figure_does_not_state_it():
    pages = _pages("tool-receipt-53bdb07577afc180e967e3d87c55073dc707aa72f4ada762a772a299dc76326b1")
    text = unfetched_prices_reply(REPLY, {"_tool_loop_web_text": pages}, "")
    assert "$180" not in text and "Manfrotto Befree Advanced" in text, text
    assert UNFETCHED_PRICES_LINE in text, text


def test_the_figure_a_page_states_still_stays():
    pages = _pages("tool-receipt-53bdb07577afc180e967e3d87c55073dc707aa72f4ada762a772a299dc76326b1").replace(
        "from $20", "around $180, from $20"
    )
    assert unfetched_prices_reply(REPLY, {"_tool_loop_web_text": pages}, "") == REPLY


def test_a_short_receipt_id_leaves_the_page_figures_alone():
    # only a long letter-and-digit run is an identifier; the page's own "$180" still backs the reply
    pages = _pages("r1").replace("budget carbon fiber tripods", "the $180 budget kit")
    assert unfetched_prices_reply(REPLY, {"_tool_loop_web_text": pages}, "") == REPLY
