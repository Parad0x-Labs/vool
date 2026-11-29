"""A turn the judges read as about the owner's own things reads the document it means, chosen by meaning, not by words.

iMac gate69 on 9d3c1de06 (packaged, qwen3:8b, Web lookups off), every fact in a file under the fake home:
- "how much did the revenue office pay us back this summer?" was RED: "pay" after a noun subject was read as an order
  to pay, and the tax return was never searched;
- "and on which day did it land?" and "what wheel size should I order for the wagon?" were judged Find, and a Find was
  sent to the normal lane, which answered with the computer's specs and "I don't have access";
- "what was my D level in the last lab check?" and "what time does our boat to Estonia leave?" were admitted and shown
  where the documents are kept, but the small model searched its own words, found nothing and never opened the lab
  scan or the ferry booking;
- "how much was the tax refund?" came in on "tax" and the model answered without opening anything.

Here the facts and wordings are fresh, and none of the asks shares a word with the file that answers it.
"""
from __future__ import annotations

import json
import time

import pytest

from core import plugin_ask
from core.clean_loop import route, tools
from core.clean_loop.loop import carries_owner_evidence
from core.clean_loop.registry import ToolContext
from tests.test_invoice_folder_follow_ups_served import _pdf

ON = {route.FLAG_ENV: "1"}
OWNER = {"surface": "cli"}

FILES = {
    "Documents/House/chimney-sweep.txt": "Sootfree Sweeps visit report\nFlue swept on 2 October, next visit due April\n",
    "Documents/Garden/hedge-quote.md": "# Quote from Greenline\nTrimming the laurel along the lane: 145 EUR\n",
    "Documents/Bills/council-2026.txt": "Council levy statement 2026\nBand C, monthly 118.30 EUR\n",
}
SCAN = ("Desktop/img2231.pdf", ["ORCHARD VETERINARY", "Patient: Juniper (cat)", "Weight: 4.6 kg"])


@pytest.fixture(autouse=True)
def _clean():
    plugin_ask.forget()
    yield
    plugin_ask.forget()


@pytest.fixture
def home(tmp_path, monkeypatch):
    root = tmp_path / "house"
    for relative, text in FILES.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    scan = root / SCAN[0]
    scan.parent.mkdir(parents=True, exist_ok=True)
    scan.write_bytes(_pdf(SCAN[1], 10))
    monkeypatch.setenv("HOME", str(root))
    monkeypatch.setattr("core.runtime_execution_tools._readable_machine_roots",
                        lambda: tuple(sorted(p for p in root.iterdir() if p.is_dir())))
    monkeypatch.setattr("core.policy_engine.allow_web_fallback", lambda *_a, **_k: False)
    monkeypatch.setattr("core.policy_engine.local_only_mode", lambda *_a, **_k: False)
    return root


def _indexed(ctx: ToolContext) -> list[str]:
    """Every document of the fake home, once the bounded index slices have reached them all."""
    deadline = time.monotonic() + 30
    kept = tools.kept_documents(ctx)
    while len(kept) < len(FILES) + 1 and time.monotonic() < deadline:
        time.sleep(0.05)
        kept = tools.kept_documents(ctx)
    return kept


def _decide(text: str, home, *, session_id: str = "s-meaning") -> route.RouteDecision:
    ctx = ToolContext(home=home, source_context=dict(OWNER))
    return route.decide(
        text, source_context=OWNER, session_id=session_id, resolve_brain=lambda: object(), env=ON,
        file_words=lambda: set(tools.file_words(home)),
        document_match=lambda ask: tools.document_matches(ask, ctx),
        documents_kept=lambda: bool(tools.kept_documents(ctx)),
    )


@pytest.mark.parametrize("ask", [
    "how heavy is our moggy at the moment",               # Desktop/img2231.pdf: "Weight: 4.6 kg"
    "what will it cost to tidy the bushes by the road",   # Garden/hedge-quote.md: "Trimming the laurel ... 145 EUR"
])
def test_a_judged_find_is_this_loops_whatever_its_words(home, monkeypatch, ask):
    monkeypatch.setattr(plugin_ask, "judged_builtins", lambda asked: ("find",) if asked == ask else ())
    decision = _decide(ask, home)
    assert decision.admit and decision.by_judgement, decision


def test_a_judged_find_with_no_documents_kept_is_not_admitted_by_it(tmp_path, monkeypatch):
    empty = tmp_path / "empty"
    (empty / "Documents").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(empty))
    monkeypatch.setattr("core.runtime_execution_tools._readable_machine_roots", lambda: (empty / "Documents",))
    ask = "how heavy is our moggy at the moment"
    monkeypatch.setattr(plugin_ask, "judged_builtins", lambda asked: ("find",) if asked == ask else ())
    assert _decide(ask, empty).reason == "not_about_own_files"


def test_a_word_admitted_recall_is_chosen_by_meaning_too(home, monkeypatch):
    ask = "how much is the council levy each month?"  # admitted on "council"/"levy"; judged a recall
    monkeypatch.setattr(plugin_ask, "judged_memory_ask", lambda asked: "recall" if asked == ask else "")
    decision = _decide(ask, home)
    assert decision.admit and decision.by_meaning and not decision.by_judgement, decision


def test_a_word_admitted_question_is_chosen_by_meaning(home):
    decision = _decide("how much is the council levy each month?", home)
    assert decision.admit and decision.by_meaning and not decision.by_judgement, decision


@pytest.mark.parametrize("ask", ["what files are in my Documents folder?", "how full is my disk?"])
def test_an_ask_that_names_a_place_on_the_computer_is_not_chosen_for(home, ask):
    decision = _decide(ask, home)
    assert decision.admit and not decision.by_meaning, decision


def _scripted_pick(answer_for):
    seen: list[list[dict[str, str]]] = []

    def brain(messages):
        seen.append(messages)
        listed = messages[-1]["content"]
        for line in listed.splitlines():
            number, _, rest = line.partition(". ")
            if number.isdigit() and answer_for in rest:
                return json.dumps({"documents": [int(number)]})
        return '{"documents": []}'

    return brain, seen


def test_the_model_chooses_the_document_from_how_each_begins(home):
    ctx = ToolContext(home=home, source_context=dict(OWNER))
    assert len(_indexed(ctx)) == len(FILES) + 1
    brain, seen = _scripted_pick("ORCHARD VETERINARY")
    assert tools.pick_documents("how heavy is our moggy at the moment", ctx, brain, openings=True) == [SCAN[0]]
    shown = seen[0][-1]["content"]
    for relative in [*FILES, SCAN[0]]:
        assert relative in shown, shown
    assert "ORCHARD VETERINARY" in shown and "Sootfree Sweeps" in shown, shown
    # The openings were read on the owner's computer: a cloud brain's disclosure boundary sees them as such.
    assert carries_owner_evidence(seen[0])


def test_a_cloud_model_is_shown_where_documents_are_kept_never_how_they_begin(home):
    ctx = ToolContext(home=home, source_context=dict(OWNER))
    assert len(_indexed(ctx)) == len(FILES) + 1
    brain, seen = _scripted_pick("Documents/Garden/hedge-quote.md")
    assert tools.pick_documents("what will it cost to tidy the bushes by the road", ctx, brain) == [
        "Documents/Garden/hedge-quote.md"]
    shown = seen[0][-1]["content"]
    assert "Documents/Garden/hedge-quote.md" in shown
    for opening in ("ORCHARD VETERINARY", "Sootfree", "Greenline", "Council levy"):
        assert opening not in shown, shown
    # Names are still read on the owner's computer: the step meets the disclosure boundary as a file read does.
    assert carries_owner_evidence(seen[0])


def test_the_pick_step_is_marked_as_carrying_the_owners_files(home, monkeypatch):
    """On the owner's cloud model the pick is a request carrying their files: the disclosure boundary's own key is set
    (core.disclosure.wire.CARRIES_FILES_KEY), so it previews or stops it like a read, and a stop reaches the turn."""
    from core.clean_loop import brain as brain_module
    from core.clean_loop.loop import BoundaryStop
    from core.disclosure.wire import CARRIES_FILES_KEY, STOP_NOTE_KEY

    sent = []

    class Router:
        def _invoke_manifest(self, *, manifest, request, output_mode, task, source_context):
            sent.append(request.metadata.get(CARRIES_FILES_KEY))
            request.metadata[STOP_NOTE_KEY].update(kind="DisclosurePreviewNeeded", message="Review what would be sent.")
            return None, None, "disclosure_preview_needed"

    monkeypatch.setattr(brain_module, "_reserve_step", lambda manifest, context, messages, **_k: (None, None, context))
    cloud = brain_module.make_brain(Router(), object(), dict(OWNER))
    ctx = ToolContext(home=home, source_context=dict(OWNER))
    assert len(_indexed(ctx)) == len(FILES) + 1
    with pytest.raises(BoundaryStop):
        tools.pick_documents("what will it cost to tidy the bushes by the road", ctx, cloud)
    assert sent == [True]


@pytest.mark.parametrize("reply", ['{"documents": []}', "I am not sure.", '{"documents": [0, 99]}', ""])
def test_no_choice_reads_nothing(home, reply):
    ctx = ToolContext(home=home, source_context=dict(OWNER))
    assert tools.pick_documents("how heavy is our moggy at the moment", ctx, lambda _m: reply) == []


def test_the_chosen_document_is_read_before_the_first_answer_step(home):
    ctx = ToolContext(home=home, source_context={**OWNER, tools.DOCUMENT_MAP_FLAG: True,
                                                 tools.DOCUMENT_PICK_KEY: ["Documents/Garden/hedge-quote.md"]})
    assert len(_indexed(ctx)) == len(FILES) + 1
    staged = tools.document_map_pre_step("what will it cost to tidy the bushes by the road", ctx)
    assert "145 EUR" in staged and "Documents/Garden/hedge-quote.md (read now)" in staged, staged
    assert any(r.get("tool_name") == "machine.read_file" for r in ctx.receipts), ctx.receipts
    assert "- Documents/House/chimney-sweep.txt" in staged  # the map stays, to open another


def test_a_chosen_scan_is_read_as_a_pdf(home):
    ctx = ToolContext(home=home, source_context={**OWNER, tools.DOCUMENT_MAP_FLAG: True,
                                                 tools.DOCUMENT_PICK_KEY: [SCAN[0]]})
    staged = tools.document_map_pre_step("how heavy is our moggy at the moment", ctx)
    assert "4.6 kg" in staged, staged


def test_an_unflagged_turn_reads_no_choice(home):
    ctx = ToolContext(home=home, source_context={**OWNER, tools.DOCUMENT_PICK_KEY: ["Documents/Garden/hedge-quote.md"]})
    assert tools.document_map_pre_step("what will it cost to tidy the bushes by the road", ctx) is None


@pytest.mark.parametrize("ask", [
    "how much did the insurer pay out after the storm?",
    "when did the landlord's agent pay the deposit back?",
    "how much has the energy company refunded us so far?",
])
def test_a_question_about_what_someone_else_paid_is_not_an_order(ask):
    assert not route.is_red(ask)


@pytest.mark.parametrize("ask", [
    "pay the window fitter 200 euros",
    "can you pay the insurer now?",
    "is it ok to pay the agent today?",
    "send the hedge quote to my sister",
])
def test_an_order_to_pay_or_send_stays_red(ask):
    assert route.is_red(ask)


class _Agent:
    memory_router = object()

    def _emit_runtime_event(self, source_context, *, event_type, message, **details):
        return None

    def _fast_path_result(self, **kwargs):
        return {"response": kwargs["response"], "route_reason": kwargs["reason"], "route_skips": []}


def _hook_turn(monkeypatch, home, text: str, brain, *, judged=("find",), local=True, session="s-hook-meaning",
               answers=None):
    from core.clean_loop import brain as brain_module
    from core.clean_loop import hook

    monkeypatch.setenv(route.FLAG_ENV, "1")
    monkeypatch.setattr(brain_module, "resolve_local_manifest", lambda router, ctx: "manifest" if local else None)
    monkeypatch.setattr(brain_module, "resolve_cloud_manifest", lambda router, ctx: "cloud")
    monkeypatch.setattr(brain_module, "model_label", lambda manifest: ("ollama-local", "qwen3:8b"))
    monkeypatch.setattr(brain_module, "make_brain", lambda router, manifest, ctx: brain)
    monkeypatch.setattr(plugin_ask, "judged_builtins", lambda asked: judged if asked == text else ())
    monkeypatch.setattr(hook, "_reply_answers", answers or (lambda question, answer, **_k: "145" in answer))
    _indexed(ToolContext(home=home, source_context=dict(OWNER)))
    context = dict(OWNER)
    return hook.maybe_answer(_Agent(), text=text, effective_input=text, session_id=session,
                             source_context=context), context


def _small_model(seen: list):
    """Answers only from what it was shown; never opens a file of its own accord, as qwen3:8b did on the gate."""
    def brain(messages):
        seen.append(messages)
        if messages[0]["content"].startswith("You choose which of the owner's own documents"):
            for line in messages[-1]["content"].splitlines():
                number, _, rest = line.partition(". ")
                if number.isdigit() and "hedge-quote" in rest:
                    return json.dumps({"documents": [int(number)]})
            return '{"documents": []}'
        if "Trimming the laurel along the lane: 145 EUR" in messages[-1]["content"]:
            return '{"answer": "Greenline quoted 145 EUR to trim the laurel."}'
        return '{"answer": "I don\'t have access to that."}'

    return brain


def test_a_turn_that_read_nothing_reads_the_document_its_model_chose(home, monkeypatch):
    seen: list = []
    result, context = _hook_turn(monkeypatch, home, "what will it cost to tidy the bushes by the road?",
                                 _small_model(seen))
    assert result is not None and "145 EUR" in result["response"], (result, context.get("clean_local_loop_route"))
    assert any(r.get("tool_name") == "machine.read_file" for r in result["tool_receipts"])


def test_a_cloud_turn_never_shows_how_the_files_begin(home, monkeypatch):
    seen: list = []
    _result, context = _hook_turn(monkeypatch, home, "what will it cost to tidy the bushes by the road?",
                                  _small_model(seen), local=False, session="s-hook-cloud")
    picks = [m for m in seen if m[0]["content"].startswith("You choose which of the owner's own documents")]
    assert picks, context.get("clean_local_loop_route")
    for opening in ("ORCHARD VETERINARY", "Sootfree", "Greenline", "Council levy", "145 EUR"):
        assert opening not in picks[0][-1]["content"]
    assert carries_owner_evidence(picks[0])


def test_a_follow_up_pointing_back_chooses_nothing(home, monkeypatch):
    seen: list = []
    route.note_clean_turn("s-hook-back")  # right after a files turn
    _hook_turn(monkeypatch, home, "and how much is that one?", _small_model(seen), session="s-hook-back")
    assert not [m for m in seen if m[0]["content"].startswith("You choose which of the owner's own documents")]


def test_a_decoy_read_said_not_there_after_an_earlier_turn_chooses_by_meaning(home, monkeypatch):
    """Gate70 on 591cb3fde: the earlier turn's evidence rode along, the search found only a file sharing a word, and
    the reply said "not mentioned"; the document it was about was never opened."""
    from core.clean_loop import hook
    from core.clean_loop.loop import TOOL_RESULT_HEADING

    seen: list = []

    def brain(messages):
        seen.append(messages)
        last = messages[-1]["content"]
        if messages[0]["content"].startswith("You choose which of the owner's own documents"):
            number = next(line.split(". ")[0] for line in last.splitlines() if "hedge-quote" in line)
            return json.dumps({"documents": [int(number)]})
        if "Trimming the laurel along the lane: 145 EUR" in last:
            return '{"answer": "Greenline quoted 145 EUR to trim the laurel."}'
        if not last.startswith(TOOL_RESULT_HEADING):
            return '{"tool": "read_file", "path": "Documents/Bills/council-2026.txt"}'
        return '{"answer": "That cost is not mentioned in the provided files."}'

    hook._remember_evidence("s-hook-decoy", "Documents/House/chimney-sweep.txt\nFlue swept on 2 October")
    route.note_clean_turn("s-hook-decoy")  # right after a files turn, as on the gate
    result, context = _hook_turn(monkeypatch, home, "what will it cost to tidy the bushes by the road?", brain,
                                 judged=(), session="s-hook-decoy")
    assert result is not None and "145 EUR" in result["response"], (result, context.get("clean_local_loop_route"))


def test_a_made_up_amount_after_an_earlier_turn_chooses_by_meaning(home, monkeypatch):
    """Gate70 on 591cb3fde: with the earlier turn's evidence riding along, the model listed a folder and stated an
    amount no file holds ("the yearly fee ... is 150.00 EUR"); nothing it was shown had that number."""
    from core.clean_loop import hook
    from core.clean_loop.loop import TOOL_RESULT_HEADING

    def brain(messages):
        last = messages[-1]["content"]
        if messages[0]["content"].startswith("You choose which of the owner's own documents"):
            number = next(line.split(". ")[0] for line in last.splitlines() if "hedge-quote" in line)
            return json.dumps({"documents": [int(number)]})
        if "Trimming the laurel along the lane: 145 EUR" in last:
            return '{"answer": "Greenline quoted 145 EUR to trim the laurel."}'
        if not last.startswith(TOOL_RESULT_HEADING):
            return '{"tool": "list_dir", "path": "Documents/House"}'
        return '{"answer": "Tidying the bushes costs 260.00 EUR."}'

    monkeypatch.setattr(hook, "_reply_answers", lambda *_a, **_k: True)  # a confident amount reads as an answer
    hook._remember_evidence("s-hook-made-up", "Documents/House/chimney-sweep.txt\nFlue swept on 2 October")
    route.note_clean_turn("s-hook-made-up")  # right after a files turn, as on the gate
    result, context = _hook_turn(monkeypatch, home, "what will it cost to tidy the bushes by the road?", brain,
                                 judged=(), session="s-hook-made-up")
    assert result is not None and "145 EUR" in result["response"], (result, context.get("clean_local_loop_route"))


def test_a_follow_up_whose_evidence_did_not_answer_is_chosen_for_with_the_ask_before_it(home, monkeypatch):
    from core.clean_loop import hook

    shown: list[str] = []

    def brain(messages):
        last = messages[-1]["content"]
        if messages[0]["content"].startswith("You choose which of the owner's own documents"):
            shown.append(last)
            number = next(line.split(". ")[0] for line in last.splitlines() if "hedge-quote" in line)
            return json.dumps({"documents": [int(number)]})
        if "Trimming the laurel along the lane: 145 EUR" in last:
            return '{"answer": "Greenline quoted 145 EUR to trim the laurel."}'
        return '{"answer": "That is not in the files I have looked at."}'

    hook._remember_evidence("s-hook-lean", "Documents/House/chimney-sweep.txt\nFlue swept on 2 October")
    route.note_clean_turn("s-hook-lean")
    monkeypatch.setattr(hook, "_history", lambda _c, _t: [
        {"role": "user", "content": "what will it cost to tidy the bushes by the road?"},
        {"role": "assistant", "content": "I could not find that."}])
    result, _context = _hook_turn(monkeypatch, home, "and how much is that one?", brain, judged=(),
                                  session="s-hook-lean")
    assert shown and "what will it cost to tidy the bushes by the road?" in shown[0], shown
    assert result is not None and "145 EUR" in result["response"], result


# iMac gate71 on b8194f74d (packaged, qwen3:8b, Web lookups off, no calendar chosen): the cost of new windows for the
# house was picked Find, Find's own yes/no read it as something to be told and dropped the pick, and it was answered
# from nothing; a question about a booked appointment was picked Calendar and answered "No calendars are chosen".


def _world(monkeypatch, verdict: str, asked: list):
    def judge(question, earlier, **_k):
        asked.append(question)
        return verdict
    monkeypatch.setattr("core.intent_arbiter.arbitrate_world_follow_up", judge)


def _papers(monkeypatch, verdict: str, asked: list):
    def judge(question, **_k):
        asked.append(question)
        return verdict
    monkeypatch.setattr("core.intent_arbiter.arbitrate_own_papers_ask", judge)


@pytest.mark.parametrize("ask", [
    "when should the fireplace guy return?",                   # House/chimney-sweep.txt: "next visit due April"
    "what are we paying to have the shrubs by the road cut?",  # Garden/hedge-quote.md: "laurel ... 145 EUR"
])
def test_a_question_no_judge_claimed_that_the_owners_papers_answer_is_this_loops(home, monkeypatch, ask):
    asked: list = []
    _papers(monkeypatch, "yes", asked)
    decision = _decide(ask, home)
    assert decision.admit and decision.by_judgement and decision.by_meaning, decision
    assert asked == [ask]


def test_a_find_dropped_as_something_to_be_told_is_asked_the_same(home, monkeypatch):
    ask = "when should the fireplace guy return?"
    asked: list = []
    _papers(monkeypatch, "yes", asked)
    monkeypatch.setattr(plugin_ask, "first_picks", lambda text: ("find",) if text == ask else ())
    assert _decide(ask, home).by_judgement
    assert asked == [ask]


@pytest.mark.parametrize("ask", ["when should the moon be full again?", "hey, how is your week going?"])
def test_a_question_about_the_world_or_small_talk_stays_out(home, monkeypatch, ask):
    _papers(monkeypatch, "no", [])
    assert _decide(ask, home).reason == "not_about_own_files"


def test_no_judgement_leaves_the_turn_as_it_was(home, monkeypatch):
    _papers(monkeypatch, None, [])
    assert _decide("when should the fireplace guy return?", home).reason == "not_about_own_files"


def test_what_is_no_question_asks_no_further_judge(home, monkeypatch):
    asked: list = []
    _papers(monkeypatch, "yes", asked)
    assert not _decide("the fireplace guy is lovely", home).admit
    assert asked == []


def test_a_keep_asks_no_further_judge(home, monkeypatch):
    ask = "when should the fireplace guy return?"
    asked: list = []
    _papers(monkeypatch, "yes", asked)
    monkeypatch.setattr(plugin_ask, "judged_memory_ask", lambda text: "keep" if text == ask else "")
    _decide(ask, home)
    assert asked == []


def test_a_question_with_no_documents_kept_asks_no_further_judge(tmp_path, monkeypatch):
    empty = tmp_path / "empty"
    (empty / "Documents").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(empty))
    monkeypatch.setattr("core.runtime_execution_tools._readable_machine_roots", lambda: (empty / "Documents",))
    asked: list = []
    _papers(monkeypatch, "yes", asked)
    assert _decide("when should the fireplace guy return?", empty).reason == "not_about_own_files"
    assert asked == []


def _calendar(monkeypatch, ask: str, readable: bool):
    monkeypatch.setattr(plugin_ask, "judged_builtins", lambda text: ("calendar",) if text == ask else ())
    monkeypatch.setattr("core.operator.calendar_agenda.calendar_readable", lambda **_k: readable)


def test_a_calendar_question_with_no_calendar_to_read_is_the_documents(home, monkeypatch):
    ask = "when is the cat seeing the animal doctor next?"  # Desktop/img2231.pdf, a vet's scan
    _world(monkeypatch, "no", [])
    _calendar(monkeypatch, ask, readable=False)
    decision = _decide(ask, home)
    assert decision.admit and decision.by_judgement, decision


def test_a_calendar_question_with_a_calendar_to_read_is_the_calendars(home, monkeypatch):
    ask = "when is the cat seeing the animal doctor next?"
    _world(monkeypatch, "no", [])
    _calendar(monkeypatch, ask, readable=True)
    assert _decide(ask, home).reason == "judged_tool_turn"


def test_an_order_for_the_calendar_stays_the_calendars_with_none_chosen(home, monkeypatch):
    ask = "put the cat's checkup on Friday at 10"
    _world(monkeypatch, "no", [])
    _calendar(monkeypatch, ask, readable=False)
    assert not _decide(ask, home).admit


def test_a_calendar_question_about_the_world_keeps_its_reason(home, monkeypatch):
    ask = "when is the next total eclipse over Europe?"
    _world(monkeypatch, "yes", [])
    _calendar(monkeypatch, ask, readable=False)
    assert not _decide(ask, home).admit


def test_no_calendar_chosen_reads_as_nothing_to_read(monkeypatch):
    import sqlite3

    from core.operator import calendar_agenda

    monkeypatch.delenv("VOOL_CALENDAR_PROVIDER", raising=False)
    monkeypatch.setattr("core.operator.calendar_provider.load_read_provider_config", lambda: None)
    assert calendar_agenda.calendar_readable(get_connection_fn=lambda: sqlite3.connect(":memory:")) is False


# iMac gate74 on 5a4a0546a: "when is my next appointment about my vision?" was seated Show agenda by its words alone (no
# judge picked anything) and answered "No calendar is connected yet" beside the eye-clinic booking in Documents.


def _agenda_words(monkeypatch, readable: bool):
    monkeypatch.setattr(plugin_ask, "judged_builtins", lambda text: ())
    monkeypatch.setattr("core.operator.calendar_agenda.calendar_readable", lambda **_k: readable)


def test_an_agenda_question_by_its_words_with_no_calendar_is_the_owners_papers(home, monkeypatch):
    ask = "when is my next appointment about the cat?"  # Desktop/img2231.pdf, a vet's scan
    _papers(monkeypatch, "yes", [])
    _agenda_words(monkeypatch, readable=False)
    decision = _decide(ask, home)
    assert decision.admit, decision


def test_an_agenda_question_by_its_words_with_a_calendar_is_the_calendars(home, monkeypatch):
    _papers(monkeypatch, "yes", [])
    _agenda_words(monkeypatch, readable=True)
    assert _decide("when is my next appointment about the cat?", home).reason == "operator_turn"


def test_an_agenda_question_the_papers_do_not_hold_is_left_to_the_calendar_lane(home, monkeypatch):
    _papers(monkeypatch, "no", [])
    _agenda_words(monkeypatch, readable=False)
    assert not _decide("what's on my schedule next week?", home).admit


# iMac gate75 on a06575674: "do I have anything booked for my eyes coming up?" is no wh- question; it kept its Check
# availability seat and got "No calendar is connected yet" beside the eye-clinic booking.


@pytest.mark.parametrize("ask", [
    "do I have anything booked for the cat coming up?",
    "can you check whether the cat has a visit soon?",
])
def test_a_yes_no_agenda_question_with_no_calendar_is_the_owners_papers(home, monkeypatch, ask):
    _papers(monkeypatch, "yes", [])
    _agenda_words(monkeypatch, readable=False)
    assert _decide(ask, home).admit


def test_a_yes_no_agenda_question_with_a_calendar_is_the_calendars(home, monkeypatch):
    _papers(monkeypatch, "yes", [])
    _agenda_words(monkeypatch, readable=True)
    assert not _decide("do I have anything booked for the cat coming up?", home).admit


def test_an_order_for_the_calendar_by_its_words_stays_the_calendars_with_none_chosen(home, monkeypatch):
    _papers(monkeypatch, "yes", [])
    _agenda_words(monkeypatch, readable=False)
    assert not _decide("put the cat's checkup on my calendar for Friday at 10", home).admit


def test_a_reminder_order_beside_a_calendar_that_cannot_run_stays_the_reminders(home, monkeypatch):
    ask = "remind me tomorrow at 8 to ring the vet, ok?"
    _world(monkeypatch, "no", [])
    _calendar(monkeypatch, ask, readable=False)
    assert not _decide(ask, home).admit


# iMac gate72 on 5a77c9176: a short message soon after a files turn was its follow-up by time and length alone, so
# "how short-sighted is my left eye?" was answered from the dentist note before it and "hey, how's your day going?"
# with the heating bill the turn before had read.


def _continues(monkeypatch, verdict, asked: list):
    def judge(message, earlier, **_k):
        asked.append((earlier, message))
        return verdict
    monkeypatch.setattr("core.intent_arbiter.arbitrate_continues_ask", judge)


@pytest.mark.parametrize(("message", "verdict", "follows"), [
    ("and until when does that price hold?", "yes", True),
    ("hey, how is your week going?", "no", False),
    ("how far is the moon from here?", "no", False),
    ("and until when does that price hold?", None, True),  # nothing judged it: by time and length, as before
])
def test_a_message_after_a_files_turn_follows_it_only_if_it_continues_it(monkeypatch, message, verdict, follows):
    session = f"s-continues-{abs(hash((message, verdict))) % 10**8}"
    asked: list = []
    _continues(monkeypatch, verdict, asked)
    route.note_clean_turn(session, "what will it cost to tidy the bushes by the road")
    assert route._is_follow_up(message, session, OWNER) is follows
    assert asked == [("what will it cost to tidy the bushes by the road", message)]
    assert route._is_follow_up(message, session) is follows  # read back without the context, no second judgement
    assert len(asked) == 1


def test_a_message_of_its_own_carries_no_evidence_from_the_turn_before(monkeypatch):
    from core.clean_loop import hook

    session = "s-continues-evidence"
    _continues(monkeypatch, "no", [])
    route.note_clean_turn(session, "when do I have to get my teeth looked at?")
    hook._remember_evidence(session, "Documents/Health/dentist.md: Check-up booked: Wednesday 16 December")
    assert hook._prior_evidence(session, "how short-sighted is my left eye?", owner_local=True,
                                source_context=dict(OWNER)) == ""
    _continues(monkeypatch, "yes", [])
    assert hook._prior_evidence(session, "and who is the dentist?", owner_local=True, source_context=dict(OWNER))


def test_a_turn_noted_with_no_ask_asks_no_judge(monkeypatch):
    asked: list = []
    _continues(monkeypatch, "no", asked)
    route.note_clean_turn("s-continues-bare")
    assert route._is_follow_up("and the other one?", "s-continues-bare", OWNER)
    assert asked == []


def test_the_own_papers_question_is_asked_while_the_breaker_is_open(monkeypatch):
    # iMac gate73 on 9cd9f2095: the turn's first judgement took 8.8 s while qwen3:8b loaded; this one, unasked, came
    # back within 130 ms and the fence quote was never read.
    from core import intent_arbiter

    seen: dict = {}

    def followup(*_a, **kwargs):
        seen.update(kwargs)
        return "yes"

    monkeypatch.setattr(intent_arbiter, "_judge_model_for", lambda _c: "qwen3:8b")
    monkeypatch.setattr(intent_arbiter, "arbitrate_followup", followup)
    assert intent_arbiter.arbitrate_own_papers_ask("what will the fence cost us?") == "yes"
    assert seen.get("patient") is True and seen.get("operation") == "own_papers_ask_arbitration"


# iMac gate73 on 9cd9f2095: "when do we leave the dog with the sitters and when do we collect her?" was picked Calendar
# and Contacts with no calendar chosen and no contact saved, and was a contacts turn: the kennel booking in Documents
# was never searched and the reply was "I have not done that".


def _contacts_and_calendar(monkeypatch, ask: str, *, contacts_saved: bool):
    monkeypatch.setattr(plugin_ask, "judged_builtins", lambda text: ("calendar", "contacts") if text == ask else ())
    monkeypatch.setattr("core.operator.calendar_agenda.calendar_readable", lambda **_k: False)
    monkeypatch.setattr(route, "_contacts_saved", lambda: contacts_saved)


def test_a_contacts_question_with_no_contact_saved_is_the_documents(home, monkeypatch):
    ask = "when does the cat go to the cattery and when do we fetch him?"
    _contacts_and_calendar(monkeypatch, ask, contacts_saved=False)
    _world(monkeypatch, None, [])
    _papers(monkeypatch, "yes", [])
    decision = _decide(ask, home)
    assert decision.admit and decision.by_judgement, decision


def test_a_contacts_question_with_contacts_saved_is_the_contacts_lanes(home, monkeypatch):
    ask = "when does the cat go to the cattery and when do we fetch him?"
    _contacts_and_calendar(monkeypatch, ask, contacts_saved=True)
    _papers(monkeypatch, "yes", [])
    assert _decide(ask, home).reason == "contacts_turn"


def test_a_contacts_question_the_papers_do_not_answer_keeps_its_lane(home, monkeypatch):
    ask = "what is Ruta's phone number?"
    _contacts_and_calendar(monkeypatch, ask, contacts_saved=False)
    _world(monkeypatch, None, [])
    _papers(monkeypatch, "no", [])
    assert not _decide(ask, home).admit


def test_an_answer_built_on_a_finds_lines_alone_chooses_by_meaning(home, monkeypatch):
    # iMac gate73 on 9cd9f2095: a find matched a decoy's line ("Next hearing test: September 2027") and the loop answered
    # with it, never opening the inspection certificate; the reply judge read that as an answer.
    seen: list = []

    def brain(messages):
        seen.append(messages)
        last = messages[-1]["content"]
        if messages[0]["content"].startswith("You choose which of the owner's own documents"):
            for line in last.splitlines():
                number, _, rest = line.partition(". ")
                if number.isdigit() and "hedge-quote" in rest:
                    return json.dumps({"documents": [int(number)]})
            return '{"documents": []}'
        if "Trimming the laurel along the lane: 145 EUR" in last:
            return '{"answer": "Greenline quoted 145 EUR to trim the laurel."}'
        if not any("monthly" in m["content"] for m in messages[1:]):
            return '{"tool": "find", "query": "monthly"}'
        return '{"answer": "It will cost 118.30 EUR."}'

    result, context = _hook_turn(monkeypatch, home, "what will it cost to tidy the bushes by the road?", brain,
                                 session="s-hook-find-only", answers=lambda *_a, **_k: True)
    assert result is not None and "145 EUR" in result["response"], (result, context.get("clean_local_loop_route"))


def test_a_question_the_owners_chats_answer_is_memorys_not_the_papers(home, monkeypatch):
    # iMac gate73 on 9cd9f2095: "how much does the gardener cost?" with "our gardener Mr Novak charges 18 euros an
    # hour" kept was admitted on the papers question, the files found nothing and the saved fact was never asked.
    ask = "what does the window cleaner charge?"
    asked: list = []
    _papers(monkeypatch, "yes", asked)
    monkeypatch.setattr("core.agent_runtime.cross_chat_recall.short_question_the_owner_answered",
                        lambda text, **_k: text == ask)
    assert _decide(ask, home).reason == "not_about_own_files"
    assert asked == []


def test_a_turn_admitted_by_a_files_name_that_only_found_it_reads_it(home, monkeypatch):
    # iMac gate75 on a06575674 (llama.cpp's server): "how much was our last gas bill?" found the bill's head line and
    # answered that the file gives no amount; the amount sat two lines down, never opened.
    import dataclasses

    ask = "how much is the council levy each month?"
    real_decide = route.decide
    # Admitted by the file's own name, as the gas bill was, not by the judges' reading of its meaning.
    monkeypatch.setattr(route, "decide", lambda *a, **k: dataclasses.replace(
        real_decide(*a, **k), by_documents=True, by_meaning=False, by_judgement=False))
    seen: list = []

    def brain(messages):
        seen.append(messages)
        last = messages[-1]["content"]
        if messages[0]["content"].startswith("You choose which of the owner's own documents"):
            for line in last.splitlines():
                number, _, rest = line.partition(". ")
                if number.isdigit() and "council-2026" in rest:
                    return json.dumps({"documents": [int(number)]})
            return '{"documents": []}'
        if "monthly 118.30 EUR" in last:
            return '{"answer": "The council levy is 118.30 EUR a month."}'
        if not any("Council levy statement" in m["content"] for m in messages[1:]):
            return '{"tool": "find", "query": "council levy"}'
        return '{"answer": "The file Council levy statement 2026 does not include the amount."}'

    result, context = _hook_turn(monkeypatch, home, ask, brain, judged=(), session="s-hook-named-found",
                                 answers=lambda *_a, **_k: True)
    assert result is not None and "118.30" in result["response"], (result, context.get("clean_local_loop_route"))
    assert any(r.get("tool_name") == "machine.read_file" for r in result["tool_receipts"])


# iMac gate79 on 503bdeee5: "can you tell me the number on our zone permit" has no question mark and opens with "can
# you", so it was no question; the judge's Contacts pick held it with no contact saved, the permit in Documents/Car was
# never searched and the reply was "I don't have that saved". A request to be told something is a question.


@pytest.mark.parametrize("ask", [
    "can you tell me the levy band on the council statement",   # Bills/council-2026.txt: "Band C"
    "give me the price on the hedge quote",                     # Garden/hedge-quote.md: "145 EUR"
    "could you remind us when the chimney sweep comes back",    # House/chimney-sweep.txt: "next visit due April"
])
def test_a_request_to_be_told_with_no_contact_saved_is_the_documents(home, monkeypatch, ask):
    monkeypatch.setattr(plugin_ask, "judged_builtins", lambda text: ("contacts",) if text == ask else ())
    monkeypatch.setattr(route, "_contacts_saved", lambda: False)
    _world(monkeypatch, None, [])
    _papers(monkeypatch, "yes", [])
    decision = _decide(ask, home)
    assert decision.admit, decision


@pytest.mark.parametrize("order", [
    "remind me to ring the chimney sweep tomorrow at nine",
    "make me a list of the hedge quotes",
    "um add Ines Halloran to my contacts, number +1 555 0154 thx",
])
def test_an_order_is_not_a_request_to_be_told(order):
    assert not route.asks(order), order
