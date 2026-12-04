"""The file loop's own first search, with no model call, settles only that a word-admitted turn is NOT its own.

A general question admitted because one of its words is in a document's name or text is searched first. Finding
nothing, the turn goes on to the normal answer with no model call spent. Finding something decides nothing: the
turn goes the way it did before the search, where the model has to choose the find, and the search leaves no step
or receipt behind (PR 371 review: a hit taken as eligibility took developer and chat-search turns from their lanes).
"""
from __future__ import annotations

import pytest

from core.clean_loop import brain, hook, route


class _Agent:
    memory_router = object()

    @staticmethod
    def _fast_path_result(**kwargs):
        return {"response": kwargs["response"], "reason": kwargs["reason"]}


@pytest.fixture
def home(tmp_path, monkeypatch):
    home = (tmp_path / "home").resolve()
    for name in ("Desktop", "Documents", "Downloads"):
        (home / name).mkdir(parents=True)
    (home / "Documents" / "Word templates.txt").write_text("Letter templates for Word. Happy holidays card.\n", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv(route.FLAG_ENV, "1")
    monkeypatch.setattr(brain, "resolve_local_manifest", lambda _router, _context: object())
    monkeypatch.setattr(brain, "resolve_cloud_manifest", lambda _router, _context: None)
    monkeypatch.setattr(brain, "model_label", lambda _manifest: ("local", "dev-model"))
    return home


def _ask(monkeypatch, text: str, replies: list[str]):
    asked: list[list[dict]] = []
    queue = iter(replies)

    def make(*_args):
        def reply(messages):
            asked.append(messages)
            return next(queue)
        return reply

    monkeypatch.setattr(brain, "make_brain", make)
    context = {"surface": "cli"}
    hook._clear_evidence("first-search")
    answered = hook.maybe_answer(_Agent(), text=text, effective_input=text, session_id="first-search", source_context=context)
    return answered, context, asked


def test_a_general_question_whose_search_finds_nothing_spends_no_model_call(home, monkeypatch):
    answered, context, asked = _ask(monkeypatch, "Define photosynthesis in simple words.", [])
    assert answered is None
    assert context["clean_local_loop_route"] == "searched_first_found_nothing"
    assert asked == []
    assert not context.get("tool_receipts")


def test_a_hit_decides_nothing_and_leaves_no_step_behind(home, monkeypatch):
    # The search finds the template file, but the model answers without choosing to look: as before the search,
    # that is not the loop's turn, and nothing the search read reached the model or the turn's receipts.
    answered, context, asked = _ask(monkeypatch, "one word for happy", ['{"answer": "Joyful."}'] * 4)
    assert answered is None
    assert context["clean_local_loop_route"] != "searched_first_found_nothing"
    assert asked and all("Letter templates" not in "\n".join(m["content"] for m in messages) for messages in asked)
    assert not context.get("tool_receipts")

