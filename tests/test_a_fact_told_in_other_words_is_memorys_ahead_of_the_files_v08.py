"""A question a fact the owner told answers, in other words than its own, is memory's ahead of the files' search.

iMac gate73 on 9cd9f2095 (packaged, qwen3:8b): "our gardener Mr Novak charges 18 euros an hour" was kept in one chat;
"how much does the gardener cost?" in another was admitted to the files loop on the papers question, the files found
nothing and the saved fact was never asked. Wordings fresh.
"""
from __future__ import annotations

from core.agent_runtime.cross_chat_recall import short_question_the_owner_answered
from tests.test_a_saved_fact_answers_ahead_of_calendar_and_web_v08 import OWNER, _seed
from tests.test_memory_forget_resurrection_p0 import isolated_home


def test_a_fact_told_in_other_words_answers_a_short_question(isolated_home):
    _seed("our window cleaner Mrs Adeyemi charges 25 euros a visit")
    assert short_question_the_owner_answered("what does the window cleaner cost?", session_id="ask",
                                             source_context=OWNER)


def test_nothing_told_answers_nothing(isolated_home):
    _seed("our window cleaner Mrs Adeyemi charges 25 euros a visit")
    assert not short_question_the_owner_answered("what does the chimney sweep cost?", session_id="ask",
                                                 source_context=OWNER)
