"""The turn's fallback seam, round 5 (core.clean_loop.hook): an admitted loop answer that rests on a read and passed
the loop's own guards, declined only by the reply judge's verdict, is withheld, not thrown away. When the lane after it
holds nothing (its result marked empty or cannot_run), that answer goes out; a lane with real evidence stands; a loop
that itself found nothing still gives its not-found answer. The turn's checkpoint closes with the reply delivered.

Real agent, real tools over a real home folder, the real result builder, memory lane result, seam, run_once and
checkpoint store; the owned HTTP fixture of the round-1 seam test stands in for the local model (loop steps from a
script, the reply judge's verdict set per case).
"""
from __future__ import annotations

import logging

import pytest

from core import runtime_continuity
from core.clean_loop import hook
from core.clean_loop import outcome as evidence_outcome
from core.clean_loop.tools import NOT_FOUND_TEXT

# The round-1 seam fixture and the round-2 admitted-run helper, used by name.
from tests.test_clean_loop_fallback_round2_20261208 import _admitted
from tests.test_clean_loop_fallback_seam_20261207 import _READ_AND_ANSWER, ASK, _context, _refusal, seam

_LETTER = "Documents/Garden/plot-14-letter.txt"
_LOOP_ANSWER = "The plot rent is 38.50 EUR, payable by 1 April 2027."
_READ = f'{{"tool": "read_file", "path": "{_LETTER}"}}'


def _checkpointed(context: dict) -> str:
    """A real checkpoint for the turn, as the agent opens one for every turn."""
    checkpoint = runtime_continuity.create_runtime_checkpoint(session_id="seam-chat", request_text=ASK,
                                                              source_context=dict(context))
    context["runtime_checkpoint_id"] = checkpoint["checkpoint_id"]
    return checkpoint["checkpoint_id"]


def _seam_turn(agent, context, lane):
    """The seam as the turn opens it after the loop declined: ``lane(context)`` builds the lane's result inside it (the
    real result builder writes its row and closes the checkpoint), then the result passes the seam."""
    written: list[dict] = []
    from core.agent_runtime import fast_command_surface

    with hook.turn_scope():
        turn = hook.TurnFallback.open(agent, text=ASK, effective_input=ASK, session_id="seam-chat",
                                      source_context=context, browser_turn=False)
        assert turn is not None
        result = lane(context)
        fast_command_surface._record_turn_row(lambda **event: written.append(event),
                                              {"assistant_output": result["response"]})
        settled = turn.settle(result)
    return settled, result, written


def _declined_by_the_judge_only(agent, model, context, replies=_READ_AND_ANSWER):
    """The measured turn: admitted on the owner's documents, the loop read the letter and answered from it, and the
    reply judge said the answer gives nothing of what was asked."""
    model.loop_replies[:] = replies
    model.verdict = "no"
    assert _admitted(agent, ASK, context, by_documents=True) is None
    assert context["clean_local_loop_route"] == "documents_found_nothing_fell_through"
    return model.loop_calls


def test_an_answer_only_the_judge_declined_goes_out_when_the_lane_holds_nothing(seam, caplog):
    agent, model, _home = seam
    caplog.set_level(logging.INFO)
    context = _context()
    checkpoint_id = _checkpointed(context)
    calls = _declined_by_the_judge_only(agent, model, context)
    settled, lane, written = _seam_turn(agent, context, lambda c: _refusal(agent, c))
    assert lane[evidence_outcome.KEY] == evidence_outcome.EMPTY
    assert settled is not lane
    assert settled["response"] == _LOOP_ANSWER
    assert settled["clean_loop_fallback"] == {"lane": "memory_command", "outcome": "empty"}
    assert {r["tool_name"] for r in settled["tool_receipts"]} == {"machine.read_file"}
    assert context["clean_local_loop_route"] == hook.FALLBACK_WITHHELD
    assert "clean loop fallback: lane=memory_command outcome=empty result=withheld_answer" in caplog.text
    assert model.loop_calls == calls  # the loop never runs a second time
    # The chat and the turn's checkpoint hold the reply delivered, never the lane's.
    assert all(row["assistant_output"] != lane["response"] for row in written)
    stored = runtime_continuity.get_runtime_checkpoint(checkpoint_id)
    assert stored["status"] == "completed" and stored["final_response"] == settled["response"]
    assert "a7 checkpoint finalization refused" not in caplog.text


def test_a_lane_that_cannot_run_follows_the_withheld_answer_with_its_reason(seam, caplog):
    # Through run_once: no claim or finalization gate after the seam withdraws the answer or adds to it.
    agent, model, _home = seam
    caplog.set_level(logging.INFO)
    model.loop_replies[:] = _READ_AND_ANSWER
    model.verdict = "no"
    from core.remote_fetch_policy import lookup_unavailable_reason

    context = _context()
    reply = agent.run_once("look up online when the vegetable patch rent is due", source_context=context)
    refusal = lookup_unavailable_reason(context)
    assert reply["response"].startswith(_LOOP_ANSWER + " ")
    reason = reply["response"][len(_LOOP_ANSWER) + 1:]
    assert reason and refusal.startswith(reason)
    assert "machine.read_file" in {r["tool_name"] for r in reply["tool_receipts"]}
    assert "outcome=cannot_run result=withheld_answer" in caplog.text
    assert "a7 checkpoint finalization refused" not in caplog.text
    rows = runtime_continuity._conn().execute(
        "SELECT final_response FROM runtime_checkpoints WHERE request_text = ?",
        ("look up online when the vegetable patch rent is due",),
    ).fetchall()
    assert [row[0] for row in rows] == [reply["response"]]


def test_a_lane_with_real_evidence_stands_and_closes_the_checkpoint(seam, caplog):
    agent, model, _home = seam
    caplog.set_level(logging.INFO)
    context = _context()
    checkpoint_id = _checkpointed(context)
    _declined_by_the_judge_only(agent, model, context)
    assert isinstance(context[hook._LOOKED_KEY], hook.LoopLook)

    def lane(c):
        return agent._fast_path_result(session_id="seam-chat", user_input=ASK, response="Your note says 40 EUR, due in May.",
                                       confidence=0.9, source_context=c, reason="memory_command")

    settled, result, written = _seam_turn(agent, context, lane)
    assert settled is result and settled["response"] == "Your note says 40 EUR, due in May."
    assert [row["assistant_output"] for row in written] == [settled["response"]]
    assert runtime_continuity.get_runtime_checkpoint(checkpoint_id)["final_response"] == settled["response"]


def test_a_loop_that_found_nothing_still_gives_the_not_found_reply_and_the_checkpoint_holds_it(seam, caplog):
    agent, model, _home = seam
    caplog.set_level(logging.INFO)
    context = _context()
    checkpoint_id = _checkpointed(context)
    _declined_by_the_judge_only(agent, model, context, replies=[_READ, '{"answer": "' + NOT_FOUND_TEXT + '"}'])
    settled, lane, written = _seam_turn(agent, context, lambda c: _refusal(agent, c))
    assert settled["response"].startswith(f"I looked through your files: opened {_LETTER}.")
    assert NOT_FOUND_TEXT in settled["response"]
    assert context["clean_local_loop_route"] == hook.FALLBACK_NOT_FOUND
    # The replaced lane's reply is in neither the chat nor the checkpoint: both hold the reply delivered.
    assert all(row["assistant_output"] != lane["response"] for row in written)
    stored = runtime_continuity.get_runtime_checkpoint(checkpoint_id)
    assert stored["final_response"] == settled["response"]
    assert "a7 checkpoint finalization refused" not in caplog.text


@pytest.mark.parametrize(
    ("case", "answer"),
    [
        # The file-claim guard rewrites an answer that names a file nothing read holds.
        ("file_claim_guard", "It is in Documents/Garden/receipt-2026.pdf: 38.50 EUR, by 1 April 2027."),
        # The made-up-numbers check: no number of the answer is in anything the loop was shown.
        ("unseen_numbers", "The plot rent is 52.00 EUR, payable by 9 May 2031."),
    ],
)
def test_an_answer_a_guard_declined_is_never_delivered(seam, case, answer):
    agent, model, _home = seam
    context = _context()
    model.loop_replies[:] = [_READ, '{"answer": "' + answer + '"}']
    model.verdict = "no"
    assert _admitted(agent, ASK, context, by_documents=True) is None, case
    look = context.get(hook._LOOKED_KEY)
    assert isinstance(look, hook.LoopLook), case
    settled, _lane, _written = _seam_turn(agent, context, lambda c: _refusal(agent, c))
    assert answer not in settled["response"]
    assert settled["response"].startswith("I looked through your files:"), case
    assert context["clean_local_loop_route"] == hook.FALLBACK_NOT_FOUND
