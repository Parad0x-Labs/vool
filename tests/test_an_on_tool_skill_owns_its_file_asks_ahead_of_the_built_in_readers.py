"""A tool skill that is on and that the words really match owns the turn's file work, ahead of the built-in readers.

Real app (main d2007c948, qwen3:8b): with csv-insights, pdf-share-check and downloads-tidy on, the skill took 2 of
6 asks meant for it; the named-PDF reader and the folder fast paths answered the other 4 with a raw text dump or a
listing, and the skill's workflow never ran. Which skill matches is decided by the one matcher the tool gate and the
offer share (`core.execution.planner._matched_tool_skill_releases_the_lane`, tested on its own); here it is stood in
for, and what is checked is that the built-in file fast paths stand down on its yes and still answer on its no.
"""
from __future__ import annotations

from types import SimpleNamespace
from unittest import mock

import pytest

from apps.vool_agent import VoolAgent

_ASKS = (
    "Before I email ~/Downloads/club-statement.pdf to the treasurer, check it for anything personal",
    "go through ~/Documents/lease-2027.pdf and list the dates, the money and the way out",
    "what's in ~/Downloads/odd-folder, and how would you sort it",
    "read ~/Downloads/stall-sales.csv and tell me which line moved most units",
)


def _run(text: str, *, skill_matches: bool):
    agent = VoolAgent(backend_name="test-backend", device="channel-test", persona_id="default")
    pdf = mock.Mock(return_value={"response": "raw pdf text", "reason": "pdf_read"})
    machine = mock.Mock(return_value={"response": "a listing", "reason": "machine_read"})
    overview = mock.Mock(return_value={"response": "an overview", "reason": "folder_overview"})
    with mock.patch.object(agent, "_startup_sequence_fast_path", return_value=None), mock.patch(
        "core.execution.planner._matched_tool_skill_releases_the_lane", return_value=skill_matches,
    ), mock.patch("core.agent_runtime.fast_paths_pdf.maybe_handle_pdf_read", pdf), mock.patch.object(
        agent, "_maybe_handle_direct_machine_read_request", machine,
    ), mock.patch.object(agent, "_maybe_handle_folder_overview_request", overview), mock.patch(
        "core.agent_runtime.turn_frontdoor._maybe_arbitrate_intent", return_value=None,
    ):
        result = agent._handle_turn_frontdoor(
            raw_user_input=text, effective_input=text, normalized_input=text, source_surface="openclaw",
            session_id="on-skill-owns-files", source_context={"surface": "openclaw", "_owner_local": True},
            persona=mock.sentinel.persona, interpreted=SimpleNamespace(understanding_confidence=0.8),
        )
    return result, pdf, machine, overview


@pytest.mark.parametrize("text", _ASKS)
def test_a_matched_on_tool_skill_keeps_the_built_in_file_readers_out(text):
    result, pdf, machine, overview = _run(text, skill_matches=True)
    pdf.assert_not_called()
    machine.assert_not_called()
    overview.assert_not_called()
    answered = (result or {}).get("result") if isinstance(result, dict) else None
    assert not (isinstance(answered, dict) and answered.get("reason") in {"pdf_read", "machine_read", "folder_overview"})


def test_with_no_matched_skill_a_named_pdf_still_reaches_the_pdf_reader():
    result, pdf, _machine, _overview = _run(_ASKS[0], skill_matches=False)
    pdf.assert_called_once()
    assert result == {"result": {"response": "raw pdf text", "reason": "pdf_read"}}
