"""Use anyway, served: a model whose check did not pass, used anyway by the owner, gets tools on
a real tool turn like a checked model (the owner's rule, 2026-11-30: chat AND tools, only a warning)."""
from __future__ import annotations

from tests._authorship_served_rig import seed_in_home
from tests.test_final_answer_authorship_served_p0 import CERTIFIED, UNCERTIFIED, _reply_text, _Served

_ANYWAY = '''
import sys
sys.path.insert(0, "{root}")
from storage.model_tool_certification_store import set_owner_use_anyway
set_owner_use_anyway(provider_name="ollama-local", model_name="{model}", enabled=True)
'''


def _tool_turn(pick: str, env=None):
    from tests._authorship_served_rig import REPO_ROOT

    tool_call = {
        "id": "call-1",
        "type": "function",
        "function": {"name": "workspace__read_file", "arguments": {"path": "settings.log"}},
    }
    with _Served(
        registered=(CERTIFIED, UNCERTIFIED),
        certified=(CERTIFIED,),
        table={CERTIFIED: tool_call, UNCERTIFIED: tool_call},
        after_tool_result={CERTIFIED: "unused", UNCERTIFIED: "unused"},
        env_extra=env if env is not None else {"VOOL_ALWAYS_ON_CATALOG": "1"},
        workspace_files={"settings.log": "retries = 5\ntimeout_seconds = 30\n"},
    ) as served:
        seed_in_home(served.home, _ANYWAY.format(root=REPO_ROOT, model=UNCERTIFIED))
        served.provider.reset()
        payload = served.daemon.chat(
            "What retry settings are written inside settings.log?", session_id="anyway-tools", model=pick
        )
        return _reply_text(payload), list(served.provider.calls)


def test_a_picked_use_anyway_model_is_offered_tools_on_a_tool_turn():
    text, calls = _tool_turn(f"ollama-local:{UNCERTIFIED}")
    offered = [c for c in calls if c.get("tools")]
    assert any(c["model"] == UNCERTIFIED for c in offered), [(c["model"], bool(c["tools"])) for c in calls]
    assert "retries = 5" in text, text[:400]


def test_a_use_anyway_model_gets_the_same_tools_as_a_checked_one_when_the_turn_decides():
    """No always-on catalogue: the turn's own judgement decides tools. The used-anyway pick is
    offered exactly what the checked pick is offered."""
    offered = {}
    for pick, model in ((f"ollama-local:{UNCERTIFIED}", UNCERTIFIED), (f"ollama-local:{CERTIFIED}", CERTIFIED)):
        text, calls = _tool_turn(pick, env={})
        offered[model] = sorted({len(c["tools"]) for c in calls if c["model"] == model and c["tools"]})
        assert "retries = 5" in text, (pick, text[:300])
    assert offered[UNCERTIFIED] and offered[UNCERTIFIED] == offered[CERTIFIED], offered
