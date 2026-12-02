"""The conductor's "Could not be answered" rows reach the reader whole, and a shown answer is not
called withheld.

Real app, 2026-12-01 (qwen3:8b, Web lookups off): "Give me a short rundown of the Antarctic Treaty.
And what's the weather like in Lisbon right now?" The publication gate read the runtime's own row
for the weather part as two unsupported "statements" (the person's question and its reason),
listed both under "Also set aside", left "Could not be answered:" as an empty header, and the
closure then said the treaty answer "was withheld" under the treaty paragraph the person was
reading. The wording below is written for this file.
"""
from __future__ import annotations

import json
import uuid

from core import policy_engine
from core.conductor.planner import plan_conductor_turn
from core.conductor.registry import NodeContext
from core.conductor.scheduler import run_conductor_plan
from core.finalization import _published_in_part
from core.grounding_lifecycle import GroundingLifecycle, TurnIdentity
from core.grounding_publication import publication_verdict
from core.memory_grounding import memory_record_rows
from tests.conductor_product import compose_product

RECORDS = ("<retrieved_context>\n- user said (stated 2022-05-01): The glacier walk starts at 9.\n"
           "</retrieved_context>")


def _composed(monkeypatch):
    monkeypatch.setattr(policy_engine, "allow_web_fallback", lambda: True)
    monkeypatch.setattr("tools.web.web_research.structured_weather_lookup", lambda *_a, **_k: None)
    tag = uuid.uuid4().hex[:5]
    ask = f"is it windy in Galway right now {tag}?"
    text = f"Explain what a moraine is. And {ask}"
    reply = json.dumps([
        {"request": "Explain what a moraine is", "operation": "factual_explanation", "depends_on": []},
        {"request": ask, "operation": "weather_lookup", "depends_on": []},
    ])
    plan = plan_conductor_turn(text, ask_model=lambda _s, _p: reply, plan_id="rows")
    outcomes = run_conductor_plan(
        plan, context=NodeContext(run_generation=lambda _s, _p: "A moraine is rock and soil a glacier left behind.")
    )
    return ask, compose_product(plan, outcomes).text


def test_the_conductors_unserved_block_follows_the_gated_answer_word_for_word(monkeypatch):
    ask, text = _composed(monkeypatch)
    block = text[text.index("Could not be answered:"):]
    assert ask in block
    lifecycle = GroundingLifecycle(lifecycle_id="rows-" + uuid.uuid4().hex[:6], identity=TurnIdentity(),
                                   request_text=ask, model_authored=True,
                                   memory_records=tuple(memory_record_rows(RECORDS)))
    verdict = publication_verdict(lifecycle, text)
    assert verdict.content.endswith(block), verdict.content
    assert not any(ask in claim for claim in verdict.withheld_claims), verdict.withheld_claims


def test_a_slot_shipped_on_stable_knowledge_alone_is_answered_in_part():
    withheld = ("The treaty has 54 parties.",)
    assert _published_in_part(withheld, {"supported_claim_count": 0, "exempted_claim_count": 3})
    assert _published_in_part(withheld, {"supported_claim_count": 2, "exempted_claim_count": 0})
    assert not _published_in_part(withheld, {"supported_claim_count": 0, "exempted_claim_count": 0})
    assert not _published_in_part((), {"supported_claim_count": 4, "exempted_claim_count": 1})
