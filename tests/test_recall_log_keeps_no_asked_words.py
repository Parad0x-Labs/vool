"""The runtime log never carries the words of a recall question.

The runtime log is a plain rotating file under the VOOL home that "forget" does not reach. The
cross-chat recall step logged the first 80 characters of every question it considered (CodeQL
py/clear-text-logging-sensitive-data #427), so a question about a saved PIN, a person or a diagnosis
stayed on disk after the owner forgot it. The step still logs that it ran, by length only.

All names and things here are invented for this contract.
"""
from __future__ import annotations

import logging

from core.agent_runtime.cross_chat_recall import cross_chat_recall
from tests.test_everyday_remember_v08 import _say
from tests.test_memory_forget_resurrection_p0 import _policy, isolated_home  # isolated_home is a fixture

OWNER = {"_owner_local": True}


def test_a_considered_recall_question_is_logged_without_its_words(isolated_home, caplog):
    assert _say("remember that my rowing coach is called Wendelin Quarry", "told")[1].startswith("Locked in")
    _policy("ask")
    asked = "what was my rowing coach called again"
    with caplog.at_level(logging.DEBUG, logger="vool.cross_chat_recall"):
        found = cross_chat_recall(asked, session_id="ask", source_context=OWNER)
    assert found is not None and found.found and "Wendelin Quarry" in found.response, found
    recall_lines = [r.getMessage() for r in caplog.records if r.name == "vool.cross_chat_recall"]
    assert any("considered" in line for line in recall_lines), recall_lines
    for line in recall_lines:
        assert "rowing" not in line and "coach" not in line and "Wendelin" not in line, line
