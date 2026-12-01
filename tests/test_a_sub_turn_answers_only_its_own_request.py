"""A planned sub-turn answers its own request, not the whole message again (Mac check, 2026-12-01).

"Look up who founded the company behind the old Mt. Gox bitcoin exchange, and also tell me what 9 times 13 is." ran
as two sub-turns. The lookup sub-turn's model saw the person's whole message as the last entry of the chat history,
an earlier ask that read as still unanswered beside its own one request, and answered the arithmetic too; the
arithmetic sub-turn answered it again, and the reply printed "9 * 13 = 117" twice. In a sub-turn that message now
stays in the history, so a request that points back into it still reads, but closed, the way a handled exchange is
closed, so it is not served again. Earlier turns of the chat stay as they were. Wordings are invented.
"""
from __future__ import annotations

from types import SimpleNamespace

from core.agent_runtime.turn_planner import PlannedTask
from core.agent_runtime.turn_planner_hook import build_planner_run_one
from core.context_history_authority import closed_exchange_marker
from core.turn_contract import TURN_REQUEST_KEY, TurnRequest

WHOLE = "Look up who founded the Harrowgate ferry line, and also tell me what 6 times 14 is."
EARLIER = [
    {"role": "user", "content": "I'm planning a trip to the coast."},
    {"role": "assistant", "content": "Sounds lovely. Where to?"},
]


class _Agent:
    def __init__(self) -> None:
        self.seen: list[dict] = []

    def _run_once_inner(self, text, *, session_id_override, source_context, turn_request):
        self.seen.append({"text": text, "context": source_context, "request": turn_request})
        return SimpleNamespace(final_text=f"answer to {text}", ok=True)


def _context(history_key: str = "conversation_history") -> dict:
    context: dict = {"runtime_session_id": "chat-sub"}
    context[TURN_REQUEST_KEY] = TurnRequest.from_ingress(
        user_text=WHOLE, source_context=context, request_id="req-sub", turn_id="turn-sub", session_id="chat-sub"
    )
    context[history_key] = [*EARLIER, {"role": "user", "content": WHOLE}]
    return context


def _run(context: dict) -> _Agent:
    agent = _Agent()
    run_one = build_planner_run_one(agent, session_id="chat-sub", source_context=context)
    try:
        run_one(PlannedTask(index=0, request="Look up who founded the Harrowgate ferry line"), {})
    except Exception:
        pass  # only what the sub-turn was handed matters here
    assert agent.seen, "the sub-turn never ran"
    return agent


CLOSED = [*EARLIER, {"role": "user", "content": WHOLE}, closed_exchange_marker()]


def test_the_whole_message_reaches_the_sub_turn_closed() -> None:
    agent = _run(_context())
    handed = agent.seen[0]["context"]["conversation_history"]
    assert handed == CLOSED
    assert agent.seen[0]["text"] == "Look up who founded the Harrowgate ferry line"


def test_the_client_copy_of_the_history_is_closed_too() -> None:
    agent = _run(_context("client_conversation_history"))
    assert agent.seen[0]["context"]["client_conversation_history"] == CLOSED


def test_the_parent_keeps_its_own_history_and_request() -> None:
    context = _context()
    agent = _run(context)
    assert context["conversation_history"][-1]["content"] == WHOLE
    assert agent.seen[0]["request"].user_text == WHOLE


def test_a_history_that_does_not_end_with_the_message_is_left_as_it_is() -> None:
    context = _context()
    context["conversation_history"] = list(EARLIER)
    agent = _run(context)
    assert agent.seen[0]["context"]["conversation_history"] == EARLIER
