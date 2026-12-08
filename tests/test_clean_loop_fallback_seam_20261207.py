"""The turn's one fallback seam (core.clean_loop.hook.TurnFallback / fallback_answer).

A lane's result that marks itself as holding nothing (core.clean_loop.outcome) meets the owner's files once: the loop's
answer replaces it only when a read ran, the reply judge says the answer gives what was asked, and the guards left it
as written. Every other ending leaves the lane's result exactly as it was, and a turn the seam may not serve (not the
owner's, red, private, a sub-turn) never reaches the loop's model.

Real agent, real tools over a real home folder, the real result builder; an owned HTTP fixture stands in for the
local model's /api/chat (loop steps from a script, the reply judge's prompt answered with the verdict the case sets).
"""
from __future__ import annotations

import copy
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from core import final_answer_authorship as authorship
from core.clean_loop import hook
from core.clean_loop import outcome as evidence_outcome
from core.persistent_memory import JUDGED_RECALL_NOTHING

MODEL = "qwen3:8b"
ASK = "when is the next plot fee for the allotment due and how much is it?"
#: The reply judge's own prompt (core.intent_arbiter._answered_prompt) opens with this line.
_JUDGE_HEAD = "An assistant searched a person's own files to answer their question"


class _Model:
    def __init__(self) -> None:
        self.loop_replies: list[str] = []
        self.verdict = "yes"
        self.loop_calls = 0
        self.judge_calls = 0
        self.loop_down = False  # the loop's model call fails (HTTP 500), as a model that cannot load does
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def _send(self, payload: dict) -> None:
                body = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.path.startswith("/api/tags"):
                    self._send({"models": [{"name": MODEL, "details": {"families": ["qwen3"]}}]})
                elif self.path.startswith("/api/ps"):
                    self._send({"models": []})
                else:
                    self._send({"data": [{"id": MODEL}]})

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                text = json.dumps(body.get("messages") or body.get("prompt") or "")
                if _JUDGE_HEAD in text:
                    owner.judge_calls += 1
                    content = json.dumps({"answer": owner.verdict}) if owner.verdict else " "
                elif self.path.startswith("/api/chat") and len(body.get("messages") or []) >= 2 and owner.loop_replies:
                    owner.loop_calls += 1
                    if owner.loop_down:
                        self.send_response(500)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    content = owner.loop_replies[min(owner.loop_calls, len(owner.loop_replies)) - 1]
                else:
                    content = " "
                self._send({"model": MODEL, "message": {"role": "assistant", "content": content}, "response": content,
                            "done": True, "done_reason": "stop", "prompt_eval_count": 50, "eval_count": 20})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()


@pytest.fixture
def seam(tmp_path, monkeypatch, make_agent):
    home = (tmp_path / "home").resolve()
    for name in ("Desktop", "Downloads", "Documents"):
        (home / name).mkdir(parents=True)
    (home / "Documents" / "Garden").mkdir()
    (home / "Documents" / "Garden" / "plot-14-letter.txt").write_text(
        "Greenway Allotment Society\nPlot 14 annual rent: 38.50 EUR, payable by 1 April 2027.\n", encoding="utf-8"
    )
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("VOOL_CLEAN_LOCAL_LOOP", "1")
    model = _Model()
    monkeypatch.setenv("VOOL_RAW_OLLAMA_API_URL", model.url)
    monkeypatch.setenv("VOOL_CLEAN_LOOP_MODEL", MODEL)
    monkeypatch.setenv("VOOL_KEEP_JUDGE_MODEL", MODEL)  # the reply judge asks the same local model

    def certified(manifest, **_kwargs):
        ready = str(getattr(manifest, "model_name", "")) == MODEL
        return authorship.AuthorCertification(
            certified=ready, state="verified" if ready else "unknown",
            source=authorship.CERTIFICATION_SOURCE_MEASURED, provider_id=getattr(manifest, "provider_id", ""),
        )

    monkeypatch.setattr(authorship, "author_certification", certified)
    from core import resource_governor

    monkeypatch.setattr(
        resource_governor, "plan_model_load", lambda *_a, **_k: resource_governor.GovernorDecision(ok=True)
    )
    agent = make_agent()
    from core.runtime_provider_defaults import register_installed_local_model

    assert register_installed_local_model(agent.memory_router.registry, model_tag=MODEL,
                                          env={"VOOL_RAW_OLLAMA_API_URL": model.url}) is not None
    hook._EVIDENCE.clear()
    hook.route._RECENT.clear()
    yield agent, model, home
    model.close()


def _refusal(agent, context, outcome=evidence_outcome.EMPTY):
    """The memory lane's own "not saved" result, built by the real result builder from the marked reply."""
    return agent._fast_path_result(
        session_id="seam-chat", user_input=ASK, response=evidence_outcome.marked(JUDGED_RECALL_NOTHING, outcome),
        confidence=0.9, source_context=context, reason="memory_command",
    )


def _context(**extra):
    return {"surface": "cli", "platform": "cli", **extra}


def _run(agent, result, context):
    return hook.fallback_answer(agent, result=result, text=ASK, effective_input=ASK, session_id="seam-chat",
                                source_context=context)


_READ_AND_ANSWER = [
    '{"tool": "read_file", "path": "Documents/Garden/plot-14-letter.txt"}',
    '{"answer": "The plot rent is 38.50 EUR, payable by 1 April 2027."}',
]


def test_the_lane_marks_its_result_from_the_reply_it_built(seam):
    agent, _model, _home = seam
    result = _refusal(agent, _context())
    assert result[evidence_outcome.KEY] == evidence_outcome.EMPTY
    plain = agent._fast_path_result(session_id="seam-chat", user_input=ASK, response=JUDGED_RECALL_NOTHING,
                                    confidence=0.9, source_context=_context(), reason="memory_command")
    assert evidence_outcome.KEY not in plain  # the same words, unmarked: not covered


def test_an_answer_a_read_backs_and_the_judge_accepts_replaces_the_refusal(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    context = _context()
    replaced = _run(agent, _refusal(agent, context), context)
    assert replaced is not None
    assert "38.50" in replaced["response"] and "1 April 2027" in replaced["response"]
    assert replaced["clean_loop_fallback"] == {"lane": "memory_command", "outcome": "empty"}
    assert {r["tool_name"] for r in replaced["tool_receipts"]} >= {"machine.read_file"}
    assert context["clean_local_loop_route"] == hook.FALLBACK_ANSWERED
    assert model.judge_calls >= 1


@pytest.mark.parametrize(
    ("case", "replies", "verdict"),
    [
        ("judge_unavailable", _READ_AND_ANSWER, ""),
        ("no_read", ['{"answer": "The plot rent is 38.50 EUR, payable by 1 April 2027."}'], "yes"),
        ("change_proposed", ['{"tool": "propose_change", "ops": [{"op": "mkdir", "path": "Documents/Plot"}],'
                             ' "summary": "make a folder"}', '{"answer": "Proposed."}'], "yes"),
        ("unseen_number", ['{"tool": "read_file", "path": "Documents/Garden/plot-14-letter.txt"}',
                           '{"answer": "The plot rent is 52.00 EUR, payable by 9 May 2031."}'], "yes"),
        ("brain_error", _READ_AND_ANSWER, "yes"),
    ],
)
def test_every_other_ending_leaves_the_lanes_result_byte_identical(seam, monkeypatch, case, replies, verdict):
    agent, model, _home = seam
    model.loop_replies[:] = replies
    model.verdict = verdict
    model.loop_down = case == "brain_error"
    if case == "change_proposed":
        monkeypatch.setenv("VOOL_CLEAN_LOOP_CHANGES", "1")
    context = _context()
    original = _refusal(agent, context)
    before = copy.deepcopy(original)
    assert _run(agent, original, context) is None, case
    assert original == before
    assert original["response"] == before["response"] and original.get("tool_receipts") == before.get("tool_receipts")
    assert context["clean_local_loop_route"] == hook.FALLBACK_STOOD


def test_a_read_answer_only_the_judge_says_missed_is_withheld_and_replaces_the_refusal(seam):
    # Round 5 contract (was round 4's not-found answer): the loop read a file, answered from it, its answer passed the
    # loop's guards, and only the reply judge's verdict said it gives nothing of what was asked. That answer is
    # withheld, not thrown away: the lane holds nothing either, so it replaces the lane's "not saved" reply.
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    model.verdict = "no"
    context = _context()
    original = _refusal(agent, context)
    before = copy.deepcopy(original)
    answer = _run(agent, original, context)
    assert original == before
    assert answer is not None
    assert answer["response"] == "The plot rent is 38.50 EUR, payable by 1 April 2027."  # an empty lane adds no reason
    assert answer["clean_loop_fallback"] == {"lane": "memory_command", "outcome": "empty"}
    assert {r["tool_name"] for r in answer["tool_receipts"]} == {"machine.read_file"}
    assert context["clean_local_loop_route"] == hook.FALLBACK_WITHHELD


def test_a_disclosure_stop_leaves_the_lanes_result(seam, monkeypatch):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    from core.clean_loop import loop

    def stopped(*args, **kwargs):
        raise loop.BoundaryStop("DisclosurePreviewNeeded", "Review what would be sent first.")

    monkeypatch.setattr(hook, "run_loop", stopped)
    context = _context()
    original = _refusal(agent, context)
    before = copy.deepcopy(original)
    assert _run(agent, original, context) is None
    assert original == before and model.loop_calls == 0


def test_a_home_with_no_documents_or_at_the_root_never_calls_the_model(seam, monkeypatch, tmp_path):
    agent, model, home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    empty = (tmp_path / "empty-home").resolve()
    for name in ("Desktop", "Downloads", "Documents"):
        (empty / name).mkdir(parents=True)
    monkeypatch.setenv("HOME", str(empty))
    context = _context()
    assert _run(agent, _refusal(agent, context), context) is None
    monkeypatch.setenv("HOME", "/")
    context = _context()
    assert _run(agent, _refusal(agent, context), context) is None
    assert model.loop_calls == 0 and model.judge_calls == 0


@pytest.mark.parametrize(
    "context",
    [
        _context(_owner_local=False),
        _context(surface="mobile_companion"),
        _context(planned_subturn=True),
        _context(attachment_turn_id="att-1"),
    ],
    ids=["not_owner_local", "phone", "sub_turn", "bound_attachment"],
)
def test_a_turn_the_seam_may_not_serve_never_reaches_the_loop(seam, context):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    original = _refusal(agent, dict(context))
    before = copy.deepcopy(original)
    assert _run(agent, original, dict(context)) is None
    assert original == before and model.loop_calls == 0 and model.judge_calls == 0


def test_an_unmarked_result_or_a_turn_the_loop_already_had_is_left_alone(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    context = _context()
    plain = agent._fast_path_result(session_id="seam-chat", user_input=ASK, response=JUDGED_RECALL_NOTHING,
                                    confidence=0.9, source_context=context, reason="memory_command")
    assert _run(agent, plain, context) is None
    context = _context(**{hook._GIVEN_KEY: True})
    assert _run(agent, _refusal(agent, context), context) is None
    assert model.loop_calls == 0


def test_the_seam_runs_once_and_writes_the_rows_of_a_result_that_stands(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    model.verdict = ""  # no judgement: the lane's result stands
    from core.agent_runtime import fast_command_surface

    written: list[dict] = []
    with hook.turn_scope():
        context = _context()
        turn = hook.TurnFallback.open(agent, text=ASK, effective_input=ASK, session_id="seam-chat",
                                      source_context=context, browser_turn=False)
        assert turn is not None
        fast_command_surface._record_turn_row(lambda **event: written.append(event), {"assistant_output": "held"})
        assert written == []  # held while the seam is open
        original = {"response": "x", evidence_outcome.KEY: evidence_outcome.EMPTY, "reason": "memory_command"}
        assert turn.settle(original) is original
        assert [row["assistant_output"] for row in written] == ["held"]
        calls = model.loop_calls
        assert turn.settle(dict(original)) is not None and model.loop_calls == calls  # once per turn
    assert fast_command_surface._DEFERRED_TURN_ROWS.get() is None


def test_a_replaced_result_never_writes_the_refusals_row(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _READ_AND_ANSWER
    from core.agent_runtime import fast_command_surface

    written: list[dict] = []
    with hook.turn_scope():
        context = _context()
        turn = hook.TurnFallback.open(agent, text=ASK, effective_input=ASK, session_id="seam-chat",
                                      source_context=context, browser_turn=False)
        fast_command_surface._record_turn_row(lambda **event: written.append(event), {"assistant_output": "refusal"})
        replaced = turn.settle({"response": JUDGED_RECALL_NOTHING, evidence_outcome.KEY: evidence_outcome.EMPTY,
                                "reason": "memory_command"})
    assert "38.50" in replaced["response"]
    assert all(row.get("assistant_output") != "refusal" for row in written)


def test_a_turn_that_raises_still_writes_what_its_lanes_held(seam):
    agent, _model, _home = seam
    from core.agent_runtime import fast_command_surface

    written: list[dict] = []
    with pytest.raises(RuntimeError), hook.turn_scope():
        hook.TurnFallback.open(agent, text=ASK, effective_input=ASK, session_id="seam-chat",
                               source_context=_context(), browser_turn=False)
        fast_command_surface._record_turn_row(lambda **event: written.append(event), {"assistant_output": "held"})
        raise RuntimeError("lane fault")
    assert [row["assistant_output"] for row in written] == ["held"]
    assert fast_command_surface._DEFERRED_TURN_ROWS.get() is None


def test_outside_an_external_turn_the_seam_never_opens(seam):
    agent, _model, _home = seam
    assert hook.TurnFallback.open(agent, text=ASK, effective_input=ASK, session_id="seam-chat",
                                  source_context=_context(), browser_turn=False) is None
