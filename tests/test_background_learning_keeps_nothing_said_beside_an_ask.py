"""The background learner keeps nothing that was said beside a question or a request: the one keep law.

Mac recheck on main e7a7e77d (qwen3:8b): a French ask comparing two offers was answered with nothing kept; about 90 s
later the background fact extractor wrote both offer lines into memory as learned context, with no card, and another
chat read them back as "You told me". Beside an ask a statement is the ask's background, and only an explicit
remember keeps it (decided Dec 1); the turn's own keep step already obeys that. The model's facts come from a stub;
wording, languages and numbers are fresh.
"""
from __future__ import annotations

import json

import pytest

from core import plugin_ask
from core.fact_extractor import FactExtractor
from core.vool_memory import VoolMemory

BLOCKS = ("user_profile", "project_context", "preferences")


@pytest.fixture(autouse=True)
def _no_judgements():
    plugin_ask.forget()
    yield
    plugin_ask.forget()


def _run(tmp_path, said: str, facts: list[dict]):
    memory = VoolMemory(runtime_home=tmp_path)
    try:
        extractor = FactExtractor(
            memory=memory, model_client=lambda _c: json.dumps({"facts": facts}, ensure_ascii=False)
        )
        applied = extractor.run_sync([{"role": "user", "content": said}])
        written = "\n".join(str(memory.block_read(block) or "") for block in BLOCKS)
    finally:
        memory.close()
    return applied, written


@pytest.mark.parametrize(
    ("said", "fact"),
    [
        (
            "Il negozio A chiede 18,40 con spedizione 4,90, il negozio B 21,00 con spedizione gratuita. Quale conviene?",
            "Negozio A: 18,40 con spedizione 4,90",
        ),
        (
            "Mi casero sube el alquiler a 760 en marzo. ¿Puede hacerlo sin avisar con dos meses?",
            "Alquiler sube a 760 en marzo",
        ),
        (
            "The allotment committee meets on the first Tuesday. Draft me a short apology for missing it.",
            "Allotment committee meets on the first Tuesday",
        ),
    ],
)
def test_a_statement_beside_an_ask_is_not_learned(tmp_path, said, fact):
    applied, written = _run(tmp_path, said, [{"action": "ADD", "block": "project_context", "content": fact}])
    assert applied == []
    assert fact not in written


def test_a_plain_statement_is_still_learned(tmp_path):
    fact = "Allotment plot number: 14"
    applied, written = _run(
        tmp_path, "Our allotment plot is number 14, by the north gate.",
        [{"action": "ADD", "block": "project_context", "content": fact}],
    )
    assert applied and fact in written


def test_an_explicit_remember_beside_a_question_is_still_learned(tmp_path):
    fact = "Allotment gate code: 5521"
    applied, written = _run(
        tmp_path, "Remember that the allotment gate code is 5521. What time does the site shut today?",
        [{"action": "ADD", "block": "project_context", "content": fact}],
    )
    assert applied and fact in written
