"""The turn's fallback seam, round 2 (core.clean_loop.hook): what counts as the loop having run, the lane results that
must reach the seam marked, the loop's own not-found answer, and a failed fallback leaving no trace on the original.

Real agent, real tools over a real home folder, the real result builder and seal; the owned HTTP fixture of the
round-1 seam test stands in for the local model's /api/chat (loop steps from a script, the reply judge's verdict set
per case).
"""
from __future__ import annotations

import copy
import logging

from core.agent_runtime.response import DETERMINISTIC_RENDER_KEY, record_deterministic_render
from core.clean_loop import hook, route
from core.clean_loop import outcome as evidence_outcome
from core.clean_loop.registry import ToolContext
from core.clean_loop.tools import NOT_FOUND_TEXT, home_dir
from core.persistent_memory import JUDGED_RECALL_NOTHING
from core.turn_model_call_ledger import begin_turn, turn_model_calls

# The round-1 seam fixture, used by name.
from tests.test_clean_loop_fallback_seam_20261207 import (
    _READ_AND_ANSWER,
    _context,
    _refusal,
    seam,
)

#: Shares no word with the plot letter's name or text: a search for its words finds nothing.
NO_SHARED_WORD = "what does the vegetable patch cost per year?"
#: Nothing in the home answers it.
NOWHERE = "when is the compost collection day?"
_LETTER = "Documents/Garden/plot-14-letter.txt"
_READ_AND_MISS = [f'{{"tool": "read_file", "path": "{_LETTER}"}}', '{"answer": "' + NOT_FOUND_TEXT + '"}']


def _admitted(agent, ask, context, **flags):
    """Run `_run_admitted` as maybe_answer does for a route decision with ``flags``."""
    kind = {"local": True}
    brain = hook._brain_resolver(agent.memory_router, context, kind)()
    assert brain is not None
    ctx = ToolContext(home=home_dir(), source_context=context, task_id="", ask=ask)
    decision = route.RouteDecision(True, "admitted", brain, **flags)
    return hook._run_admitted(agent, decision=decision, text=ask, effective_input=ask, session_id="seam-chat",
                              context=context, ctx=ctx, router=agent.memory_router, brain_kind=kind, prior_evidence="")


def _lane_result(agent, context, ask, outcome=evidence_outcome.CANNOT_RUN):
    result = agent._fast_path_result(session_id="seam-chat", user_input=ask, response="That source is switched off.",
                                     confidence=0.95, source_context=context, reason="wallet_money_question")
    return evidence_outcome.stamp(result, outcome)


def _fallback(agent, result, context, ask):
    return hook.fallback_answer(agent, result=result, text=ask, effective_input=ask, session_id="seam-chat",
                                source_context=context)


# --- R2-a: a search with no model call is not a run --------------------------------------------------------------


def test_a_first_search_that_found_nothing_leaves_the_turn_to_the_seam(seam, monkeypatch):
    agent, model, _home = seam
    context = _context()
    # The route admitted the turn on a document's word (its own reading is what this seam contract starts from).
    monkeypatch.setattr(hook.route, "decide", lambda text, *, resolve_brain, **_kw: route.RouteDecision(
        True, "admitted", resolve_brain(), by_documents=True))
    assert hook.maybe_answer(agent, text=NO_SHARED_WORD, effective_input=NO_SHARED_WORD, session_id="seam-chat",
                             source_context=context) is None
    assert context["clean_local_loop_route"] == "searched_first_found_nothing"
    assert model.loop_calls == 0 and hook._GIVEN_KEY not in context
    with hook.turn_scope():
        assert hook.TurnFallback.open(agent, text=NO_SHARED_WORD, effective_input=NO_SHARED_WORD,
                                      session_id="seam-chat", source_context=context, browser_turn=False) is not None
    # The seam's run chooses by meaning, and the letter that shares no word with the ask answers it.
    model.loop_replies[:] = _READ_AND_ANSWER
    replaced = _fallback(agent, _refusal(agent, context), context, NO_SHARED_WORD)
    assert replaced is not None and "38.50" in replaced["response"]
    assert context["clean_local_loop_route"] == hook.FALLBACK_ANSWERED


def test_a_run_of_the_loops_model_is_a_run_and_never_runs_twice(seam):
    agent, model, _home = seam
    model.loop_replies[:] = ['{"answer": "' + NOT_FOUND_TEXT + '"}']
    context = _context()
    assert _admitted(agent, NOWHERE, context, by_documents=True, by_judgement=True) is None
    calls = model.loop_calls
    assert context[hook._GIVEN_KEY] is True and calls >= 1
    # It looked at nothing (no search or read completed): no not-found answer is held, the seam stays closed.
    assert hook._LOOKED_KEY not in context
    original = _refusal(agent, context)
    before = copy.deepcopy(original)
    assert _fallback(agent, original, context, NOWHERE) is None
    assert original == before and model.loop_calls == calls


# --- R2-b: the lookup refusal reaches the seam marked -------------------------------------------------------------


def test_the_web_off_lookup_refusal_reaches_the_seam_and_meets_the_files(seam, caplog):
    agent, model, _home = seam
    caplog.set_level(logging.INFO, logger="core.clean_loop.hook")
    model.loop_replies[:] = _READ_AND_ANSWER
    ask = "look up online when the vegetable patch rent is due"
    replaced = agent.run_once(ask, source_context=_context())
    assert "38.50" in replaced["response"] and "1 April 2027" in replaced["response"]
    assert "clean loop fallback: lane=web_off_lookup_refusal outcome=cannot_run result=answered" in caplog.text


def test_the_web_off_lookup_refusal_follows_the_files_not_found_answer_when_they_do_not_answer(seam, caplog):
    # Round 4 contract: the files were read and did not answer, so the reply says what was opened and that it is not
    # there, then the lookup refusal's own first sentence: the owner learns both. Through run_once, so no claim or
    # finalization gate after the seam withdraws it or adds to it. (Round 5: the loop's answer here says it found
    # nothing; an answer from the read that only the reply judge declined is withheld and goes out instead, round 5's
    # own tests.)
    agent, model, _home = seam
    caplog.set_level(logging.INFO, logger="core.clean_loop.hook")
    model.loop_replies[:] = _READ_AND_MISS
    model.verdict = "no"
    from core.remote_fetch_policy import lookup_unavailable_reason

    context = _context()
    reply = agent.run_once("look up online when the vegetable patch rent is due", source_context=context)
    refusal = lookup_unavailable_reason(context)
    look = hook.LoopLook(reason="", searched=[], opened=[_LETTER], listed=[], receipts=[], trace={}, provider_id="",
                         model_id="", model_calls=0)
    assert reply["response"].startswith(hook.not_found_reply(look) + " ")
    reason = reply["response"][len(hook.not_found_reply(look)) + 1:]
    assert reason and refusal.startswith(reason) and reason != refusal  # the refusal's opening sentence
    assert "machine.read_file" in {r["tool_name"] for r in reply["tool_receipts"]}
    assert "clean loop fallback: lane=web_off_lookup_refusal outcome=cannot_run result=not_found" in caplog.text


# --- R2-c: the loop looked and found nothing ----------------------------------------------------------------------



def test_a_lane_that_cannot_run_gives_way_to_the_loops_own_not_found_answer(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_MISS
    context = _context()
    assert _admitted(agent, NOWHERE, context, by_documents=True, by_judgement=True) is None
    assert context["clean_local_loop_route"] == "documents_found_nothing_fell_through"
    calls = model.loop_calls
    with hook.turn_scope():
        assert hook.TurnFallback.open(agent, text=NOWHERE, effective_input=NOWHERE, session_id="seam-chat",
                                      source_context=context, browser_turn=False) is not None
    answer = _fallback(agent, _lane_result(agent, context, NOWHERE), context, NOWHERE)
    assert answer is not None
    assert answer["response"].startswith("I looked through your files: opened " + _LETTER + ".")
    # Round 4 contract: the lane's source could not run, so its own reason follows the not-found answer.
    assert NOT_FOUND_TEXT in answer["response"]
    assert answer["response"].endswith("? That source is switched off.")
    assert answer["clean_loop_fallback"] == {"lane": "wallet_money_question", "outcome": "cannot_run"}
    assert {r["tool_name"] for r in answer["tool_receipts"]} == {"machine.read_file"}
    assert context["clean_local_loop_route"] == hook.FALLBACK_NOT_FOUND
    assert context[DETERMINISTIC_RENDER_KEY]["render"] == answer["response"]
    assert model.loop_calls == calls  # the loop never runs a second time
    assert _fallback(agent, _lane_result(agent, context, NOWHERE), context, NOWHERE) is None  # once per turn


def test_an_unmarked_lane_answer_stands_after_the_loop_found_nothing(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_MISS
    context = _context()
    assert _admitted(agent, NOWHERE, context, by_documents=True, by_judgement=True) is None
    answered = agent._fast_path_result(session_id="seam-chat", user_input=NOWHERE, response="Tuesdays, every week.",
                                       confidence=0.9, source_context=context, reason="memory_command")
    before = copy.deepcopy(answered)
    assert _fallback(agent, answered, context, NOWHERE) is None
    assert answered == before


def test_the_not_found_answer_needs_a_turn_the_seam_may_serve(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_MISS
    context = _context()
    assert _admitted(agent, NOWHERE, context, by_documents=True, by_judgement=True) is None
    context["_owner_local"] = False
    lane = _lane_result(agent, context, NOWHERE)
    before = copy.deepcopy(lane)
    assert _fallback(agent, lane, context, NOWHERE) is None and lane == before


# --- R2-d: a fallback that stands down leaves nothing on the original ---------------------------------------------


def _sealed(agent, ask, *, fail_a_fallback, model):
    from core.agent_runtime.agent import _seal_semantic_result

    context = _context(request_id=f"req-{fail_a_fallback}")
    begin_turn(context)
    # The lane's reply is VOOL's own render, as the memory lane records its replies.
    record_deterministic_render(context, JUDGED_RECALL_NOTHING, route="memory_command")
    original = _refusal(agent, context)
    calls = turn_model_calls(context)
    if fail_a_fallback:
        # The model names a file nothing it read holds: the claim guard rewrites the answer (stamping its own render),
        # and the fallback stands down.
        model.loop_replies[:] = [
            f'{{"tool": "read_file", "path": "{_LETTER}"}}',
            '{"answer": "It is in Documents/Garden/receipt-2026.pdf: 38.50 EUR, by 1 April 2027."}',
        ]
        assert _fallback(agent, original, context, ask) is None
        assert context["clean_local_loop_route"] == hook.FALLBACK_STOOD
        assert turn_model_calls(context) > calls  # what the fallback spent stays counted
    from core.turn_model_call_ledger import tool_marks, turn_tool_results

    sealed = _seal_semantic_result(original, session_id="seam-chat", user_input=ask, effective_input=ask,
                                   source_context=context)
    return sealed, context, tool_marks(context), turn_tool_results(context)


def test_a_failed_fallback_never_changes_how_the_original_is_sealed(seam):
    agent, model, _home = seam
    ask = "when is the next plot fee for the allotment due and how much is it?"
    plain, plain_context, plain_marks, plain_results = _sealed(agent, ask, fail_a_fallback=False, model=model)
    after, after_context, after_marks, after_results = _sealed(agent, ask, fail_a_fallback=True, model=model)
    assert model.loop_calls >= 2
    assert after["response"] == plain["response"] == JUDGED_RECALL_NOTHING
    assert after.get("tool_receipts") == plain.get("tool_receipts")
    assert {key: after.get(key) for key in ("reason", "route", evidence_outcome.KEY, "success")} == {
        key: plain.get(key) for key in ("reason", "route", evidence_outcome.KEY, "success")}
    assert after_context[DETERMINISTIC_RENDER_KEY] == plain_context[DETERMINISTIC_RENDER_KEY]
    assert after_context.get("runtime_tool_observations") == plain_context.get("runtime_tool_observations")
    assert after_context.get("tool_receipts") == plain_context.get("tool_receipts")
    assert (after_marks, after_results) == (plain_marks, plain_results)
