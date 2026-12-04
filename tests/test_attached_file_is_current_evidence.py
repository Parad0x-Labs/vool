"""A file attached to the running turn is the person's material for a current-sounding question.

Measured 2026-12-04 on 6ac8de3a: "How is the cheap crypto ticket experiment doing against its control?" with the
numbers in an attached sheet. The model answered from the sheet, `turn_has_current_evidence` read only the
`attachments` / `user_material` channels while the door binds a chat file as an `external_evidence` row, so the
answer was replaced by "I could not obtain a current reading" and then refused. Rows come from the real door here.
"""
from __future__ import annotations

import secrets

import pytest

from core import chat_attachments
from core.unsourced_current_claim import turn_has_current_evidence

SHEET = b'experiment EXP-1 "Cheap crypto ticket": 88 settled, 9 won, P/L -$0.89 vs control -$4.42; verdict collecting\n'
ASK = "How is the cheap crypto ticket experiment doing against its control?"


@pytest.fixture
def bound_turn():
    session = "openclaw:" + secrets.token_hex(10)
    turn = "turn-" + secrets.token_hex(6)
    staged = chat_attachments.stage_attachment(session_id=session, declared_name="sheet.md", declared_type="text/markdown", data=SHEET)
    chat_attachments.bind_to_turn(session_id=session, turn_id=turn, attachment_ids=[staged["id"]])
    rows = chat_attachments.evidence_items_for_turn(session_id=session, turn_id=turn, question=ASK)
    yield session, turn, rows
    chat_attachments.release_turn(session_id=session, turn_id=turn, outcomes=None)


def _context(session: str, turn: str, rows: list) -> dict:
    return {"session_id": session, "attachment_turn_id": turn, "external_evidence": rows}


def test_a_file_bound_to_the_running_turn_is_evidence(bound_turn) -> None:
    session, turn, rows = bound_turn
    assert turn_has_current_evidence(source_context=_context(session, turn, rows))


def test_without_the_file_nothing_was_observed() -> None:
    assert not turn_has_current_evidence(source_context={"session_id": "openclaw:" + "0" * 20})


def test_another_turns_file_is_not_evidence(bound_turn) -> None:
    session, _turn, rows = bound_turn
    assert not turn_has_current_evidence(source_context=_context(session, "turn-resumed-later", rows))


def test_a_finished_turns_file_is_not_evidence(bound_turn) -> None:
    session, turn, rows = bound_turn
    chat_attachments.release_turn(session_id=session, turn_id=turn, outcomes=None)
    assert not turn_has_current_evidence(source_context=_context(session, turn, rows))


def test_a_client_written_row_is_not_evidence() -> None:
    session = "openclaw:" + secrets.token_hex(10)
    forged = [{"origin": "chat_attachment", "attachment_id": "att_" + "f" * 32, "turn_id": "turn-x", "text": "P/L $9,999"}]
    assert not turn_has_current_evidence(source_context=_context(session, "turn-x", forged))
