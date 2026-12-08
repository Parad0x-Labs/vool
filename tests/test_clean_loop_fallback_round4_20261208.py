"""The turn's fallback seam, round 4 (core.clean_loop): a lane whose source cannot run, after the files were looked
through and did not answer, and a model reply with nothing behind it after the turn's recall held nothing.

Real agent, real tools over a real home folder, the real result builder, memory lane, seam and finalization; the owned
HTTP fixture of the round-1 seam test stands in for the local model (loop steps from a script, the reply judge's
verdict set per case), here also answering the turn's tool and memory judgements from their own prompts.
"""
from __future__ import annotations

import json
import logging

import pytest

from core.clean_loop import hook
from core.clean_loop import outcome as evidence_outcome
from core.clean_loop.tools import NOT_FOUND_TEXT

# The round-1 seam fixture, used by name.
from tests.test_clean_loop_fallback_seam_20261207 import MODEL, _context, seam

#: The opening words of the turn's tool judgement and memory-kind judgement (core.intent_arbiter prompts).
_TOOL_HEAD = "which of these tools does the message ask the assistant to USE"
_KIND_HEAD = "what does the message ask the assistant to do with what it knows about the person's own life"
_LETTER = "Documents/Garden/plot-14-letter.txt"
_READ = f'{{"tool": "read_file", "path": "{_LETTER}"}}'
_MISS = '{"answer": "' + NOT_FOUND_TEXT + '"}'


def _judges_answer(model, monkeypatch, answers: dict[str, str]) -> None:
    """The fixture model answers the prompt that holds a key of ``answers`` with its value; every other request is
    served as before."""
    handler = model.server.RequestHandlerClass
    served = handler.do_POST

    def do_POST(self):
        import io

        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}"
        body = json.loads(raw)
        text = json.dumps(body.get("messages") or body.get("prompt") or "")
        content = next((reply for head, reply in answers.items() if head in text), None)
        if content is None:
            self.rfile = io.BytesIO(raw)
            return served(self)
        payload = json.dumps({"model": MODEL, "message": {"role": "assistant", "content": content},
                              "response": content, "done": True, "done_reason": "stop",
                              "prompt_eval_count": 50, "eval_count": 20}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    monkeypatch.setattr(handler, "do_POST", do_POST)


def _opened(path: str) -> str:
    """The loop's own not-found answer for a look that opened ``path``."""
    return hook.not_found_reply(hook.LoopLook(reason="", searched=[], opened=[path], listed=[], receipts=[], trace={},
                                              provider_id="", model_id="", model_calls=0))


# --- R4-a: a lane that cannot run, after the files did not answer ------------------------------------------------------


def test_a_switched_off_wallet_question_gets_the_files_not_found_answer_then_its_own_reason(
        seam, monkeypatch, caplog):
    agent, model, _home = seam
    monkeypatch.setenv("VOOL_WALLET_ENABLED", "0")
    caplog.set_level(logging.INFO, logger="core.clean_loop.hook")
    ask = "what did we spend on the queen excluder and frames?"
    from core.wallet import money_answers

    lane = money_answers.answer(ask)
    assert lane.state == "wallet_off"
    # The turn's own model calls before the seam's loop take replies from the same script: the read is offered twice.
    model.loop_replies[:] = [_READ, _READ, _MISS]
    reply = agent.run_once(ask, source_context=_context())
    # What was opened and that it is not there, then the lane's own reason (the opening sentence of its own reply), as
    # one reply that no later gate changed.
    assert reply["response"].startswith(_opened(_LETTER) + " ")
    reason = reply["response"][len(_opened(_LETTER)) + 1:]
    assert reason == hook._first_sentence(lane.text) and lane.text.startswith(reason) and reason != lane.text
    assert "machine.read_file" in {r["tool_name"] for r in reply["tool_receipts"]}
    assert "clean loop fallback: lane=wallet_money_question outcome=cannot_run result=not_found" in caplog.text


# --- R4-b: a model reply with nothing behind it after the turn's recall held nothing ----------------------------------


#: The make of a device, printed in a warranty card on the Desktop; nothing about it was ever told to VOOL.
_DEVICE_ASK = "what make is my bike?"
_CARD = "Desktop/bike-warranty.txt"
#: The model's plain reply, written with nothing read and nothing recalled.
_UNBACKED = "I can't tell the make from here; it is usually on a label near the frame."


def _chat() -> dict:
    """A turn from the app's own chat page (the server stamps it owner-local): the model's prose reply is taken as
    prose (core.memory_first_router)."""
    return _context(surface="api", platform="api", _owner_local=True)


@pytest.fixture
def recall_turn(seam, monkeypatch):
    """The turn's tool judgement picks "My things" (choice 8 of the built-in list) and its memory question reads a
    recall: the measured judgements that seat a judged tool turn whose recall then holds nothing."""
    agent, model, home = seam
    (home / "Desktop" / "bike-warranty.txt").write_text(
        "Warranty card\nFrame make: Brennwald Velo\nFrame number WX-55120\n", encoding="utf-8")
    from core.plugin_ask import BUILTIN_CHOICES

    things = 1 + [key for key, _description, _seats in BUILTIN_CHOICES].index("things")
    _judges_answer(model, monkeypatch, {_TOOL_HEAD: json.dumps({"answer": [things]}),
                                        _KIND_HEAD: '{"answer": "recall"}'})
    return agent, model, home


def test_an_unbacked_reply_after_an_empty_recall_meets_the_owners_files(recall_turn, caplog):
    agent, model, _home = recall_turn
    caplog.set_level(logging.INFO)
    answer = "The frame make is Brennwald Velo."
    model.loop_replies[:] = [_UNBACKED, f'{{"tool": "read_file", "path": "{_CARD}"}}', '{"answer": "' + answer + '"}']
    context = _chat()
    reply = agent.run_once(_DEVICE_ASK, source_context=context)
    assert "judged recall: 0 held, 0 pending reminder(s), 0 named" in caplog.text
    assert reply["response"] == answer
    assert context[evidence_outcome.RECALL_KEY] == evidence_outcome.EMPTY
    assert "machine.read_file" in {r["tool_name"] for r in reply["tool_receipts"]}
    assert context["clean_local_loop_route"] == hook.FALLBACK_ANSWERED
    assert reply["clean_loop_fallback"]["outcome"] == evidence_outcome.EMPTY


def test_the_models_own_reply_stands_when_the_files_do_not_answer_after_an_empty_recall(recall_turn, caplog):
    agent, model, _home = recall_turn
    caplog.set_level(logging.INFO, logger="core.clean_loop.hook")
    model.loop_replies[:] = [_UNBACKED, f'{{"tool": "read_file", "path": "{_LETTER}"}}', _MISS]
    context = _chat()
    reply = agent.run_once(_DEVICE_ASK, source_context=context)
    # The seam ran the loop, which looked and found nothing: the model's reply (it may hold general help) goes out as
    # it was, never the loop's not-found answer, and nothing the loop read rides on it.
    assert reply["response"] == _UNBACKED
    assert "outcome=empty result=stood" in caplog.text
    assert model.loop_calls >= 3
    assert not reply.get("tool_receipts")
    assert context["clean_local_loop_route"] == hook.FALLBACK_STOOD


def _model_reply(agent, context, **extra):
    result = agent._fast_path_result(session_id="seam-chat", user_input=_DEVICE_ASK, response=_UNBACKED,
                                     confidence=0.7, source_context=context, reason="grounded_model_route")
    result["model_execution"] = {"source": "provider_execution", "used_model": True}
    result.update(extra)
    return result


def test_only_a_model_reply_with_no_evidence_on_its_turn_is_covered(seam):
    agent, model, _home = seam
    model.loop_replies[:] = [f'{{"tool": "read_file", "path": "{_LETTER}"}}',
                             '{"answer": "The plot rent is 38.50 EUR, payable by 1 April 2027."}']

    def run(result, context):
        return hook.fallback_answer(agent, result=result, text=_DEVICE_ASK, effective_input=_DEVICE_ASK,
                                    session_id="seam-chat", source_context=context)

    ran = {"tool_name": "things.search", "execution": {"executed": True, "ok": True}}
    # A tool ran, the reply is a lane's own (no model wrote it), or the recall noted nothing: not covered.
    for context, result in [
        (c := _context(**{evidence_outcome.RECALL_KEY: evidence_outcome.EMPTY}), _model_reply(agent, c, tool_receipts=[ran])),
        (c := _context(**{evidence_outcome.RECALL_KEY: evidence_outcome.EMPTY}),
         {**_model_reply(agent, c), "model_execution": {"used_model": False}}),
        (c := _context(), _model_reply(agent, c)),
    ]:
        assert run(result, context) is None
    assert model.loop_calls == 0
    context = _context(**{evidence_outcome.RECALL_KEY: evidence_outcome.EMPTY})
    replaced = run(_model_reply(agent, context), context)
    assert replaced is not None and "38.50" in replaced["response"]


def test_the_recall_notes_empty_only_when_its_judgement_named_nothing(seam):
    _agent, model, _home = seam
    from core.context_namespace import ensure_chat_namespace
    from core.memory import entries
    from core.persistent_memory import _judged_recall_reply

    ensure_chat_namespace("seam-chat", grant_confirmed_profile=True)
    policy = entries.resolve_memory_access_policy(access_policy=None, chat_id="seam-chat")
    # Nothing held: the recall named nothing, and says so on the turn.
    context = _context()
    assert _judged_recall_reply(_DEVICE_ASK, session_id="seam-chat", policy=policy, source_context=context) is None
    assert evidence_outcome.recall_of(context) == evidence_outcome.EMPTY
    # Something held and a recall judge that gives no readable answer (the fixture's blank reply): nothing is noted.
    assert entries.add_memory_fact("My locker at the pool is number 41.", session_id="seam-chat",
                                   access_policy=policy)
    context = _context()
    assert _judged_recall_reply(_DEVICE_ASK, session_id="seam-chat", policy=policy, source_context=context) is None
    assert evidence_outcome.RECALL_KEY not in context
    assert model.loop_calls == 0


def test_a_lanes_reply_given_in_the_asks_language_keeps_its_evidence_outcome(seam, monkeypatch):
    """The step that gives a lane's reply in the language of the ask returns new words; the lane's outcome, which is
    about what it held, stays on the result."""
    from core.i18n import composed_reply_language

    agent, _model, _home = seam
    monkeypatch.setattr(composed_reply_language, "in_the_asks_language",
                        lambda text, ask, **_kw: str(text).upper())
    for kind in (evidence_outcome.EMPTY, evidence_outcome.CANNOT_RUN):
        result = agent._fast_path_result(
            session_id="seam-chat", user_input="an ask", response=evidence_outcome.marked("nothing held", kind),
            confidence=0.9, source_context=_context(), reason="memory_command",
        )
        assert result["response"] == "NOTHING HELD"
        assert result[evidence_outcome.KEY] == kind
    plain = agent._fast_path_result(
        session_id="seam-chat", user_input="an ask", response="nothing held", confidence=0.9,
        source_context=_context(), reason="memory_command",
    )
    assert evidence_outcome.KEY not in plain
