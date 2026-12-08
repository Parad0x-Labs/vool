"""A turn answered as plain text tells the model that the tools its seated skills name did not run.

Mac recheck on main e7a7e77d (qwen3:8b, research-brief on, web off): "Write me a cited brief on this year's rules for
selling homemade jam at farmers' markets." was answered on the plain-text lane with "(source: USDA guidelines)" marks
and a Sources list; the turn ran no tool and no retrieval, and nothing said so. The skill's own words say to tell the
person when its tools are off, but nothing told the model they were. The provider prompt is built here exactly as the
plain-text and action-plan lanes build it, with a skill installed in the chat as the person installs one.
"""
from __future__ import annotations

from types import SimpleNamespace as N

import pytest

from core import runtime_paths, skill_tools
from core.context_namespace import ensure_chat_namespace
from core.prompt_normalizer import normalize_prompt
from core.skill_scopes import scope_keys

ASK = "write me a cited research brief on the rules for selling homemade jam at farmers markets"
CHAT = "openclaw:plaintoolsoff0001"
PLAIN = ("api", "plain_text")
#: An action plan names steps its runner carries out with tools, so its prompt says nothing of the kind.
ACTION_PLAN = ("cli", "action_plan")


def _skill(name: str, tools: str) -> str:
    allowed = f"allowed-tools: [{tools}]\n" if tools else ""
    return (
        f"---\nname: {name}\ndescription: Use when a cited research brief on rules is needed\n{allowed}"
        f"triggers: [research brief, cited, rules]\n---\nWrite a cited research brief. Every claim carries the URL a "
        f"tool returned.\n"
    )


@pytest.fixture
def home(tmp_path, monkeypatch):
    from core.plugin_catalog import invalidate_storage_listing

    monkeypatch.setenv("VOOL_HOME", str(tmp_path))
    runtime_paths.configure_runtime_home(tmp_path)
    monkeypatch.setenv("VOOL_PLUGINS_DIR", str(tmp_path / "plugins"))
    (tmp_path / "plugins" / "plugins").mkdir(parents=True)
    invalidate_storage_listing()
    yield tmp_path
    invalidate_storage_listing()
    runtime_paths.configure_runtime_home(None)


def _install(name: str, tools: str) -> None:
    ensure_chat_namespace(CHAT)
    keys = scope_keys({"session_id": CHAT})
    draft = skill_tools._scoped_dirs("chat", keys)[0] / name
    draft.mkdir(parents=True)
    (draft / "SKILL.md").write_text(_skill(name, tools), encoding="utf-8")
    assert skill_tools.install_skill(name, scope="chat", keys=keys)["status"] == "ok"


def _instructions(surface: str, mode: str) -> str:
    request = normalize_prompt(
        task=N(task_id="t", task_summary=ASK),
        classification={"task_class": "unknown"},
        interpretation=N(normalized_text=ASK, raw_text=ASK, understanding_confidence=0.9),
        context_result=N(
            local_candidates=[], swarm_metadata=[], retrieval_confidence_score=0.0, assembled_context=lambda: "",
            report=N(retrieval_confidence=0.0, to_dict=lambda: {}),
        ),
        persona=N(name="VOOL", tone="clear"),
        output_mode=mode,
        task_kind=mode,
        trace_id="plain-tools-off",
        surface=surface,
        source_context={"session_id": CHAT},
    )
    return request.instructions()


def test_the_tools_a_seated_skill_names_are_said_not_to_have_run(home):
    _install("research-brief", "web.search, web.fetch")
    prompt = _instructions(*PLAIN)
    assert "Every claim carries the URL" in prompt, "the premise: the skill is seated"
    assert "none of the tools these skills name ran (web.search, web.fetch)" in prompt
    assert "Do not cite a source, link, page or lookup that the person did not give you" in prompt


def test_a_skill_that_names_no_tool_adds_no_line(home):
    _install("research-brief", "")
    prompt = _instructions(*PLAIN)
    assert "Every claim carries the URL" in prompt
    assert "none of the tools these skills name ran" not in prompt


def test_an_action_plan_whose_steps_run_tools_is_not_told_they_did_not_run(home):
    _install("research-brief", "web.search, web.fetch")
    prompt = _instructions(*ACTION_PLAN)
    assert "Every claim carries the URL" in prompt
    assert "none of the tools these skills name ran" not in prompt
