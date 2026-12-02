"""A reply that is only the runtime's record of what could not be answered is not a cut-off answer.

Mac run of 8182b99 (qwen3:8b, Dec 1): every part of "Wie warm ist es heute in Lissabon? Und wie viel
sind 18% von 350?" failed, so the reply opened on "Could not be answered:". The cut that keeps the
runtime's rows out of the completeness check only looked for the header after a blank line, so the
rows were read as the answer, and a reason ending "could work on" earned "(Incomplete: the last
sentence ends mid-clause.)" under a reply whose every sentence was whole.
"""
from __future__ import annotations

import pytest

from core.agent_runtime.response import _validate_final_chat_output
from core.finalization import RSS_PARTIAL_HEADER, RSS_UNAVAILABLE_HEADER, without_closure_section

ROW = "* Und wie viel sind 18% von 350? — nothing in it was something this step could work on"


@pytest.mark.parametrize("header", [RSS_UNAVAILABLE_HEADER, RSS_PARTIAL_HEADER])
def test_a_reply_that_opens_on_the_record_has_no_answer_body(header):
    assert without_closure_section(f"{header}\n{ROW}") == ""
    assert without_closure_section(f"  {header}\n{ROW}") == ""


def test_the_record_alone_is_served_whole_with_no_cut_off_note():
    served = f"{RSS_UNAVAILABLE_HEADER}\n* Wie warm ist es heute in Lissabon? — I tried this part and it failed\n{ROW}"
    ctx = {"conversation_history": [{"role": "user", "content": "Wie warm ist es heute in Lissabon? Und wie viel sind 18% von 350?"}]}
    out = _validate_final_chat_output(served, source_context=ctx)
    assert "Incomplete" not in out and "cut off" not in out.lower(), out
    assert RSS_UNAVAILABLE_HEADER in out and "18% von 350" in out, out


def test_an_answer_above_the_record_is_still_checked():
    body = "Lisbon is mild today and the"
    served = f"{body}\n\n{RSS_UNAVAILABLE_HEADER}\n{ROW}"
    assert without_closure_section(served) == body
    ctx = {"conversation_history": [{"role": "user", "content": "How warm is Lisbon today?"}]}
    assert "Incomplete" in _validate_final_chat_output(served, source_context=ctx)
