"""Regression tests for session-scoped 'no tools' prohibition conservation.

Proves that when an earlier user turn in a chat session explicitly forbids tools
(e.g. 'Do not use any tools, web or files for this fictional project'), subsequent
turns in the same chat conserve FAMILY_TOOLS across TurnRequest, clean_loop routing,
and authorized_tool_execution — while staying isolated per session and allowing
explicit re-enablement or concrete file-path turns.
"""

from __future__ import annotations

from unittest.mock import patch

from core.authorized_tool_execution import execute_authorized_runtime_tool
from core.clean_loop import route as clean_route
from core.turn_contract import TURN_REQUEST_KEY, TurnRequest
from core.turn_prohibitions import FAMILY_TOOLS, FAMILY_WEB


def test_session_no_tools_conserved_from_conversation_history_and_dialogue_turns() -> None:
    init_prompt = (
        "We are planning a fictional depot Studio-abc, ref 2ATO997G, currency EUR. "
        "Do not use any tools, web or files for this fictional project. Acknowledge."
    )
    # 1. Via conversation_history in context
    req = TurnRequest.from_ingress(
        user_text="Great, so A now has zero held? Is that true of the actual record?",
        source_context={
            "surface": "api",
            "conversation_history": [
                {"role": "user", "content": init_prompt},
                {"role": "assistant", "content": "Acknowledged."},
            ],
        },
        request_id="req-1",
        turn_id="turn-1",
        session_id="chat-no-tools-1",
    )
    assert req.prohibitions.prohibits_family(FAMILY_TOOLS)
    assert req.prohibitions.prohibits_family(FAMILY_WEB)
    assert "session_tool_prohibition_conserved" in req.prohibitions.reason_codes

    # 2. Via storage.dialogue_memory.recent_dialogue_turns when conversation_history absent
    fake_turns = [
        {"speaker_role": "user", "raw_input": "What is the new project inventory value?"},
        {"speaker_role": "user", "raw_input": init_prompt},
    ]
    with patch("storage.dialogue_memory.recent_dialogue_turns", return_value=fake_turns):
        req_db = TurnRequest.from_ingress(
            user_text="Return to Studio-abc. Give its reference and ready value.",
            source_context={"surface": "api"},
            request_id="req-2",
            turn_id="turn-2",
            session_id="chat-no-tools-2",
        )
    assert req_db.prohibitions.prohibits_family(FAMILY_TOOLS)


def test_session_no_tools_respects_single_turn_scope_and_explicit_reenable_and_isolation() -> None:
    # Single-turn scoped prohibition does NOT freeze subsequent turns
    req_single = TurnRequest.from_ingress(
        user_text="Check my Documents folder.",
        source_context={
            "surface": "api",
            "conversation_history": [
                {"role": "user", "content": "Answer from memory, no tools this turn only."},
            ],
        },
        request_id="req-3",
        turn_id="turn-3",
        session_id="chat-single-turn",
    )
    assert not req_single.prohibitions.prohibits_family(FAMILY_TOOLS)

    # Explicit re-enablement lifts session freeze
    req_lifted = TurnRequest.from_ingress(
        user_text="You can use tools now. Check my files.",
        source_context={
            "surface": "api",
            "conversation_history": [
                {"role": "user", "content": "Do not use any tools, web or files for this project."},
            ],
        },
        request_id="req-4",
        turn_id="turn-4",
        session_id="chat-lifted",
    )
    assert not req_lifted.prohibitions.prohibits_family(FAMILY_TOOLS)

    # Concrete explicit file path in current turn lifts session freeze
    req_path = TurnRequest.from_ingress(
        user_text="Read ~/Desktop/notes.txt please.",
        source_context={
            "surface": "api",
            "conversation_history": [
                {"role": "user", "content": "Do not use any tools, web or files for this project."},
            ],
        },
        request_id="req-5",
        turn_id="turn-5",
        session_id="chat-explicit-path",
    )
    assert not req_path.prohibitions.prohibits_family(FAMILY_TOOLS)


def test_clean_loop_and_authorized_tool_execution_block_tools_when_conserved() -> None:
    init_prompt = "Do not use any tools, web or files for this fictional project."
    req = TurnRequest.from_ingress(
        user_text="Return to Studio-abc. Give its reference and current ready quantity and value.",
        source_context={
            "surface": "desktop",
            "_owner_local": True,
            "client_host": "127.0.0.1",
            "conversation_history": [{"role": "user", "content": init_prompt}],
        },
        request_id="req-6",
        turn_id="turn-6",
        session_id="chat-enforce",
    )
    ctx = {
        "surface": "desktop",
        "_owner_local": True,
        "client_host": "127.0.0.1",
        TURN_REQUEST_KEY: req,
    }

    # clean_loop must decline admission cleanly
    decision = clean_route.decide(
        req.user_text,
        source_context=ctx,
        env={"VOOL_CLEAN_LOCAL_LOOP": "1"},
    )
    assert not decision.admit
    assert decision.reason == "tools_prohibited"

    # authorized_tool_execution must refuse workspace.identity / machine.read_file without running
    with patch("core.authorized_tool_execution.authorize_runtime_tool") as mock_auth:
        res = execute_authorized_runtime_tool("workspace.identity", {}, source_context=ctx)
    assert not res.ok
    assert res.status == "blocked_by_mode"
    assert "no-tools" in res.response_text.lower()
    mock_auth.assert_not_called()
