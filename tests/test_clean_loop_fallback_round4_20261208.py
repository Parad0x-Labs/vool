"""The turn's fallback seam, round 4 (core.clean_loop): a lane whose source cannot run, after the files were looked
through and did not answer.

Real agent, real tools over a real home folder, the real result builder, memory lane, seam and finalization; the owned
HTTP fixture of the round-1 seam test stands in for the local model (loop steps from a script, the reply judge's
verdict set per case), here also answering the turn's tool and memory judgements from their own prompts.
"""
from __future__ import annotations

import json
import logging

from core.clean_loop import hook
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
