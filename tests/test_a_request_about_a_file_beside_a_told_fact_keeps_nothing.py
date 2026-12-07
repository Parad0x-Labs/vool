"""A request beside a told sentence keeps nothing in passing, also when the request is about a file.

Real app, 0.8.0 (qwen3:8b, Dec 7): "I don't want you to send anything. Just scan the attached PDF page by page for
names, phone numbers, account numbers and so on." saved the first sentence as a memory, with no card. The rule (Dec 1):
beside an ask, a statement is that ask's background, and only an explicit remember keeps it. The beside-an-ask check
read only the sentences `unlisted_statements` returns, and that reader drops a sentence about a file or an attachment,
so the request was never put to the judge.

The tests reach no model: the judgement is stood in for. Here it reads a sentence as a request when it starts with an
imperative the clause reader does not know ("just scan", "go through", "skim"), and everything else as telling.
All wording is invented for this contract.
"""
from __future__ import annotations

import pytest

from core import intent_arbiter
from core.memory import keep_receipt
from core.memory.entries import list_memory_entries
from core.persistent_memory import keep_stated_facts
from tests.test_memory_forget_resurrection_p0 import _policy, isolated_home

OWNER = {"_owner_local": True}
_ASKS = ("just scan", "go through", "skim", "comb through", "look over")


def _rows(chat: str = "c1") -> list[str]:
    return [str(row.get("fact") or row.get("text") or "") for row in list_memory_entries(access_policy=_policy(chat), limit=50)]


def _keep(text: str, chat: str = "c1") -> int:
    with keep_receipt.collecting():
        return keep_stated_facts(text, session_id=chat, access_policy=_policy(chat), source_context=dict(OWNER))


@pytest.fixture
def judge(monkeypatch):
    told_asked: list[str] = []

    def told(sentence, **_):
        told_asked.append(sentence)
        return "no" if sentence.strip().lower().startswith(_ASKS) else "yes"

    monkeypatch.setattr(intent_arbiter, "arbitrate_lasting_fact", lambda sentence, **_: "yes")
    monkeypatch.setattr(intent_arbiter, "arbitrate_standing_state", lambda sentence, **_: "yes")
    monkeypatch.setattr(intent_arbiter, "arbitrate_told_as_fact", told)
    monkeypatch.setattr(intent_arbiter, "arbitrate_worth_recalling", lambda sentence, **_: "yes")
    return told_asked


@pytest.mark.parametrize("text", [
    "I never want my statements emailed by you. Just scan the attached PDF page by page for names and numbers.",
    "My treasurer prefers plain text summaries. Go through the uploaded spreadsheet and flag the blank cells.",
    "Our club keeps its records on paper. Skim the scanned permit in my downloads for anything personal.",
    "Mi hermano vive en Sevilla. Comb through the attached invoice for account numbers.",
])
def test_a_request_about_a_file_beside_a_told_sentence_keeps_nothing(isolated_home, judge, text):
    assert _keep(text) == 0
    assert _rows() == []
    # The request itself was put to the judge: it is the judge, not a list of words, that read it as asking.
    assert any(sentence.lower().startswith(_ASKS) for sentence in judge), judge


def test_two_told_sentences_with_no_ask_are_still_kept(isolated_home, judge):
    assert _keep("My allotment shed is painted green. The water butt beside it leaks a little.") >= 1
    assert _rows() != []
