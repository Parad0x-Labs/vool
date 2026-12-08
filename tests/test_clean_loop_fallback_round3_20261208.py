"""The turn's fallback seam, round 3 (core.clean_loop): what a loop step records as observed, an answer resting on a
measurement, and a read whose feature is switched off reaching the seam marked.

Real agent, real tools over a real home folder, the real result builder, seam and publication verdict; the owned HTTP
fixture of the round-1 seam test stands in for the local model's /api/chat (loop steps from a script, the reply
judge's verdict set per case).
"""
from __future__ import annotations

from core.clean_loop import hook
from core.clean_loop import outcome as evidence_outcome
from core.clean_loop.registry import SHOWN_CHARS, ToolContext, default_registry
from core.clean_loop.tools import home_dir

# The round-1 seam fixture and the round-2 admitted-run helper, used by name.
from tests.test_clean_loop_fallback_round2_20261208 import _admitted
from tests.test_clean_loop_fallback_seam_20261207 import _context, seam

_LEDGER = "Documents/Garden/supplies-2026.csv"
#: The row the answer comes from, written after enough rows that it sits past the old 1800-character receipt cut.
_ROW = "2026-03-14,queen excluder and frames,186.40"


def _long_ledger(home) -> str:
    rows = ["date,item,amount"] + [f"2026-01-{i % 28 + 1:02d},jar labels batch {i},{i}.00" for i in range(55)] + [_ROW]
    text = "\n".join(rows) + "\n"
    folder = home / "Documents" / "Garden"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "supplies-2026.csv").write_text(text, encoding="utf-8")
    assert 1800 < text.index(_ROW) < SHOWN_CHARS - len(_ROW)
    return text


# --- R3-a: a step's receipt holds what the step showed the model ------------------------------------------------------


def test_a_read_records_as_observed_all_it_showed_the_model(seam):
    _agent, _model, home = seam
    _long_ledger(home)
    ctx = ToolContext(home=home_dir(), source_context=_context(), ask="")
    shown = default_registry().tool("read_file").run({"path": _LEDGER}, ctx)
    assert shown.ok and _ROW in shown.text
    assert ctx.receipts[-1]["response_preview"] == shown.text[:SHOWN_CHARS]


def test_a_fallback_answer_from_a_long_file_is_published_as_the_loop_wrote_it(seam):
    agent, model, home = seam
    _long_ledger(home)
    answer = "The queen excluder and frames came to 186.40."
    read = f'{{"tool": "read_file", "path": "{_LEDGER}"}}'
    # The turn's own model calls before the seam's loop (its readings of the ask) take replies from the same script:
    # the read is offered twice so the loop reads the ledger whichever reply it starts on.
    model.loop_replies[:] = [read, read, '{"answer": "' + answer + '"}']
    context = _context()
    # A lookup turn with Web lookups off: its lane cannot run, the seam's loop reads the ledger and answers.
    replaced = agent.run_once("look up online what the queen excluder and frames cost", source_context=context)
    assert replaced["response"] == answer
    assert context["clean_local_loop_route"] == hook.FALLBACK_ANSWERED
    from core.grounding_lifecycle import lifecycle_for_context
    from core.grounding_publication import STAGE_PUBLISHED, publication_verdict

    lifecycle = lifecycle_for_context(context)
    assert lifecycle is not None  # the turn is held to current information: the publication gate judges it
    verdict = publication_verdict(lifecycle, replaced["response"])
    assert (verdict.state, verdict.content) == (STAGE_PUBLISHED, answer)


# --- R3-b: an answer resting on a measurement is weighed by the reply, not by shared words ----------------------------


#: Asks the size of the owner's things with words no listing or size line holds.
_SIZE_ASK = "how much storage is this account consuming?"
_MEASURE = ['{"tool": "list_dir", "path": ""}', '{"tool": "largest", "path": ""}',
            '{"answer": "The largest file is Documents/Garden/plot-14-letter.txt, 87 bytes."}']


def test_the_built_in_measuring_tools_say_so_and_the_readers_do_not():
    registry = default_registry()
    assert all(registry.tool(name).measures for name in ("list_dir", "largest", "disk_usage", "system_info"))
    assert not any(registry.tool(name).measures for name in ("find", "read_file", "propose_change"))


def test_an_answer_from_a_listing_and_a_size_measurement_is_kept(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _MEASURE
    context = _context()
    kept = _admitted(agent, _SIZE_ASK, context)
    assert kept is not None, context.get("clean_local_loop_route")
    assert {r["tool_name"] for r in kept["tool_receipts"]} >= {"machine.list_directory", "machine.find_largest"}


def test_the_reply_judge_still_decides_an_answer_from_a_measurement(seam):
    agent, model, _home = seam
    model.loop_replies[:] = _MEASURE
    model.verdict = "no"
    context = _context()
    assert _admitted(agent, _SIZE_ASK, context) is None
    assert context["clean_local_loop_route"] == "found_nothing_fell_through"
