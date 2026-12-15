"""The one runtime entry: run an admitted turn through the clean loop and shape a normal result.

`maybe_answer` returns None for every turn the route does not admit (and whenever anything needed to
run the loop is missing), so the caller falls through to the existing pipeline unchanged. An
admitted turn returns the agent's own fast-path result envelope with reason `clean_local_loop`,
plus what actually happened: the model calls, the tools that ran (as `tool_receipts`, the shape the
honesty validator and the machine fast paths already use, and as `tool_executed`/`tool_failed`
runtime events, which the execution-truth ledger records), and any pending proposals.
"""
from __future__ import annotations

import logging
import os
import re
import threading
import time
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any

from core.clean_loop import route
from core.clean_loop.loop import NO_REPLY_TEXT, BoundaryStop, run_loop
from core.clean_loop.registry import ToolContext, default_registry
from core.clean_loop.tools import content_absence_claim

_LOG = logging.getLogger(__name__)
REASON = "clean_local_loop"
BRAIN_DOWN_TEXT = (
    "I couldn't run the local model just now (the computer may be short on free memory), so I didn't "
    "look at anything. Try again in a moment, or close a heavy app first."
)
_HISTORY_TURNS = 6
_HISTORY_CHARS = 800
_EVIDENCE_TTL_S = 900.0
_EVIDENCE_CHARS = 1500
_RECORD_EVIDENCE_CHARS = 6000
_EVIDENCE: dict[str, tuple[float, str]] = {}
_EVIDENCE_LOCK = threading.Lock()


def _prior_evidence(session_id: str, text: str, *, owner_local: bool, source_context: dict[str, Any] | None = None) -> str:
    if not session_id or not owner_local or not route._is_follow_up(text, session_id, source_context):
        return ""
    now = time.monotonic()
    with _EVIDENCE_LOCK:
        row = _EVIDENCE.get(session_id)
        if row is None:
            return ""
        if now - row[0] >= _EVIDENCE_TTL_S:
            _EVIDENCE.pop(session_id, None)
            return ""
        return row[1]


def _remember_evidence(session_id: str, evidence: str) -> None:
    if not session_id or not evidence.strip():
        return
    with _EVIDENCE_LOCK:
        _EVIDENCE[session_id] = (time.monotonic(), evidence[:_EVIDENCE_CHARS])
        while len(_EVIDENCE) > 256:
            _EVIDENCE.pop(next(iter(_EVIDENCE)))


def _turn_evidence(seen: list[str]) -> str:
    """What this turn's tools showed (paths and the lines read), latest first, bounded: the read
    that answered usually comes last, after the searches that found it."""
    parts: list[str] = []
    room = _EVIDENCE_CHARS
    for text in reversed([str(item).strip() for item in seen if str(item or "").strip()]):
        if room <= 0:
            break
        piece = text[: min(room, _EVIDENCE_CHARS // 2 if parts == [] and len(seen) > 1 else room)]
        parts.append(piece)
        room -= len(piece) + 1
    return "\n".join(parts)[:_EVIDENCE_CHARS]


def _clear_evidence(session_id: str) -> None:
    if session_id:
        with _EVIDENCE_LOCK:
            _EVIDENCE.pop(session_id, None)


def _history(source_context: dict[str, Any], current: str) -> list[dict[str, str]]:
    rows = [
        {"role": str(row.get("role")), "content": str(row.get("content") or "")[:_HISTORY_CHARS]}
        for row in list(source_context.get("conversation_history") or [])
        if isinstance(row, dict) and row.get("role") in {"user", "assistant"} and str(row.get("content") or "").strip()
    ]
    if rows and rows[-1]["role"] == "user" and rows[-1]["content"].strip() == current.strip():
        rows = rows[:-1]
    return rows[-_HISTORY_TURNS:]


_REPLY_LANGUAGE_KEY = "_clean_loop_reply_language"


def _reply_language(text: str, context: dict[str, Any]) -> str:
    """The language this turn's reply is to be in, by name ("Italian"), or "" when nothing tells it.

    The loop's system prompt said "Answer in plain, short English." on every call, and nothing else named a language:
    on main e7a7e77d (Mac, qwen3:8b) an Italian disk ask was answered in Spanish and a Polish one in English, every
    call of the turn passing the script-family check (Latin is Latin). The turn's own language policy names the
    language where the ask's letters prove it (core.response_language_policy); where they do not (an Italian ask in
    plain a-z, a language VOOL ships no catalog for), the turn's judge reads it once (arbitrate_own_language), as the
    main reply path does over a paste. The system prompt keeps its measured bytes (its "short English" is the default
    an English turn needs); a named language rides the turn's own message, the last thing the model reads before it
    answers. English, or no reading, names nothing. Read once per turn."""
    if _REPLY_LANGUAGE_KEY in context:
        return str(context.get(_REPLY_LANGUAGE_KEY) or "")
    named = ""
    try:
        from core.response_language_policy import LANGUAGE_NAMES

        policy = context.get("response_language_policy")
        policy = policy if isinstance(policy, dict) else {}
        expected = str(policy.get("expected_language") or "")
        if expected == "en" and str(policy.get("reason") or "") != "english_user_turn":
            named = "English"  # asked for outright ("odpowiedz po angielsku") or the owner's saved preference
        elif expected and expected not in {"none", "en"}:
            named = LANGUAGE_NAMES.get(expected, "")
        elif not expected or expected == "none":
            if str(policy.get("reason") or "insufficient_evidence") == "insufficient_evidence" and str(text or "").strip():
                from core.intent_arbiter import arbitrate_own_language

                judged = arbitrate_own_language(
                    str(text), chat_id=str(context.get("session_id") or ""), source_context=context
                )
                if judged and judged != "en":
                    named = LANGUAGE_NAMES.get(judged, "")
    except Exception:
        _LOG.exception("clean loop: reply language not read")
        named = ""
    context[_REPLY_LANGUAGE_KEY] = named
    return named


def _emit_tool_events(agent: Any, source_context: dict[str, Any], receipts: list[dict[str, Any]]) -> None:
    for receipt in receipts:
        name = str(receipt.get("tool_name") or "")
        if not name or name == "propose_change":
            continue
        execution = dict(receipt.get("execution") or {})
        ok = bool(execution.get("ok"))
        status = str(receipt.get("status") or execution.get("status") or ("executed" if ok else "failed"))
        observation = dict(receipt.get("observation") or {})
        target_path = str(receipt.get("path") or observation.get("path") or "").strip()
        extra: dict[str, Any] = {"ok": ok, "outcome_status": status}
        if target_path:
            extra["path"] = target_path
            extra["target_path"] = target_path
        try:
            agent._emit_runtime_event(
                source_context,
                event_type="tool_executed" if ok else "tool_failed",
                message=f"{name} {'ran' if ok else 'did not run'} (clean local loop)",
                tool_name=name,
                status=status,
                lane=REASON,
                **extra,
            )
        except Exception:
            continue


def _record_observations(context: dict[str, Any], receipts: list[dict[str, Any]]) -> None:
    """Each read that ran is this turn's own typed observation, the support a grounded answer is
    matched against. Without it the publication gate saw a model answer with nothing retrieved
    and withheld it whenever the ask sounded current ("any new photos from this week?")."""
    rows = [
        {
            "ok": True,
            "tool_name": str(receipt.get("tool_name") or ""),
            "summary": str(receipt.get("response_preview") or ""),
            "lane": REASON,
        }
        for receipt in receipts
        if (receipt.get("execution") or {}).get("executed") and str(receipt.get("response_preview") or "").strip()
    ]
    if not rows:
        return
    # Also on the turn's own observation channel: the lifecycle row is often opened later, at
    # publication, and a direct record before it exists is silently dropped (Mac clean-4: five
    # answers built from real reads were refused as "nothing retrieved"). The seal harvests it.
    channel = context.get("runtime_tool_observations")
    context["runtime_tool_observations"] = [*(channel if isinstance(channel, list) else []), *rows]
    try:
        from core.grounding_lifecycle import record_typed_observations

        record_typed_observations(context, entries=rows)
    except Exception:
        return


#: A pre-step's staged tool that opened a document (a names map or a listing opens none).
_STAGED_READ = re.compile(r"(?:^|[._])(?:read_file|extract_text)$")


def _record_on_ledger(context: dict[str, Any], receipts: list[dict[str, Any]]) -> None:
    """Each tool that ran, and what each read returned, on this turn's own ledger, as the runtime's tool executor
    records them. The transport finalizes with its own copy of the context, and the claim gates find the turn's tool
    runs only through the ledger stamp (core.web.api.runtime): iMac gate72 on 5a77c9176 read the owner's dentist
    note ("Check-up and clean booked: Wednesday 16 December 2026 at 08:40"), the answer said it back, and the
    action-claim gate, which saw no run at all, replaced it with "No calendar is configured"."""
    try:
        from core.turn_model_call_ledger import record_tool_execution, record_tool_result
    except Exception:
        return
    for receipt in receipts:
        execution = receipt.get("execution") or {}
        name = str(receipt.get("tool_name") or "").strip()
        if not name or not execution.get("executed"):
            continue
        record_tool_execution(context, name)
        preview = str(receipt.get("response_preview") or "")
        if execution.get("ok") and preview.strip():
            record_tool_result(context, name, preview)


def _recorded_folder_label(ctx: ToolContext) -> str:
    """The folder this turn's last listing printed, as `~/Downloads`, or "" (none, or the home folder itself)."""
    for listing in reversed(ctx.listings):
        try:
            from core.clean_loop.tools import scope_path

            folder = scope_path(listing.get("path"), ctx.home)
        except Exception:
            continue
        if folder == ctx.home or not folder.is_dir():
            continue
        return "~/" + folder.relative_to(ctx.home).as_posix()
    return ""


def _history_reply(context: dict[str, Any]) -> str:
    """The last reply the owner saw in this chat (what the chat printed for the previous turn)."""
    for row in reversed(list(context.get("conversation_history") or [])):
        if isinstance(row, dict) and row.get("role") == "assistant" and str(row.get("content") or "").strip():
            return str(row.get("content"))
    return ""


def _claim_evidence(loop_result: Any, ctx: ToolContext, context: dict[str, Any], prior_evidence: str, text: str) -> list[str]:
    """What a file name, size or date in the answer may come from: this turn's tool results, the evidence the chat's
    record and the previous turn hold, the previous reply the owner saw, and the owner's own words."""
    slots = context.get("_conversation_slots") if isinstance(context.get("_conversation_slots"), dict) else {}
    listed = [f"- {item.get('name') or item.get('path') or ''}" for item in (slots.get("listed") or []) if isinstance(item, dict)]
    return [
        *[str(x) for x in getattr(loop_result, "seen", None) or []],
        *[str(r.get("response_preview") or "") for r in ctx.receipts],
        prior_evidence,
        str(slots.get("evidence") or ""),
        "\n".join(listed),
        _history_reply(context),
        text,
    ]


def _merged(first: Any, listing_step: dict[str, Any], second: Any) -> Any:
    from core.clean_loop.loop import LoopResult

    return LoopResult(
        answer=second.answer,
        steps=[*first.steps, listing_step, *second.steps],
        proposals=second.proposals,
        model_calls=first.model_calls + second.model_calls,
        stopped=second.stopped,
        think_ms=first.think_ms + second.think_ms,
        seen=[*first.seen, *second.seen],
    )


def _guard_file_claims(
    loop_result: Any, *, text: str, brain: Any, ctx: ToolContext, context: dict[str, Any], prior_evidence: str,
) -> Any:
    """A file name, size or date in the answer that no tool result of this turn (nor the chat's recorded evidence)
    holds is never published. With the chat's recorded folder the folder is listed again and the model answers from
    that listing; if the answer still names something the evidence does not hold, or there is no folder to list,
    the reply says plainly that it could not check."""
    from core.clean_loop.tools import UNCHECKED_FILE_CLAIM_TEXT, list_dir, tool_listing_answer, unbacked_file_claims

    if loop_result.stopped != "answered" or loop_result.proposals:
        return loop_result
    bad = unbacked_file_claims(loop_result.answer, _claim_evidence(loop_result, ctx, context, prior_evidence, text))
    if not bad:
        return loop_result
    slots = context.get("_conversation_slots") if isinstance(context.get("_conversation_slots"), dict) else {}
    folder = str(slots.get("path") or "").strip()
    if folder:
        started = time.monotonic()
        outcome = list_dir({"path": folder}, ctx)
        if outcome.ok:
            step = {
                "step": len(loop_result.steps), "tool": "list_dir", "args": {"path": folder}, "ok": True, "status": outcome.status,
                "empty": False, "intents": list(outcome.intents), "result_chars": len(outcome.text), "think_ms": 0,
                "tool_ms": int((time.monotonic() - started) * 1000), "by": "claim_guard",
            }
            second = run_loop(
                text, brain=brain, registry=default_registry(), ctx=ctx, history=_history(context, text),
                prior_evidence=outcome.text, looked=True, reply_language=_reply_language(text, context),
            )
            second.seen.insert(0, outcome.text)
            merged = _merged(loop_result, step, second)
            if merged.stopped == "answered" and not merged.proposals and not unbacked_file_claims(
                merged.answer, _claim_evidence(merged, ctx, context, prior_evidence, text)
            ):
                return merged
            merged.answer = _composed(tool_listing_answer(merged.seen, ctx) or UNCHECKED_FILE_CLAIM_TEXT, context)
            return merged
    # A tool ran this turn: its own listing is the answer, never a refusal. Only when nothing was listed at all
    # does the reply say it could not check.
    loop_result.answer = _composed(tool_listing_answer(loop_result.seen, ctx) or UNCHECKED_FILE_CLAIM_TEXT, context)
    return loop_result


def _composed(answer: str, context: dict[str, Any]) -> str:
    """Record that VOOL wrote ``answer`` itself (a folder listing, or the plain "could not check"), so the checks that
    read a model's words, such as whether it claims work it did not do, do not take it for the model's."""
    from core.agent_runtime.response import record_deterministic_render

    record_deterministic_render(context, answer, route="clean_loop_claim_guard")
    return answer


def _force_ordered_answer(loop_result: Any, *, text: str, ctx: ToolContext, context: dict[str, Any]) -> Any:
    """An ordering or counting ask about the folder this chat listed (oldest, newest, largest, smallest, how many) is
    never answered by the model from the old listing text with no tool run: a model comparing dates or sizes it was
    shown picks the wrong file with full confidence. The folder's own listing tool sorts and counts, and that is the
    reply. Applies when the ask holds an ordering word and the answer is about the files in view (it names a file, or
    the ask names nothing but the entries); an ask about anything else ("the biggest country") is left alone."""
    from core.clean_loop.tools import _file_names_in, ordered_folder_answer
    from core.execution.constants import _is_implicit_entry_ask, ordering_reads_of

    if loop_result.stopped != "answered" or loop_result.proposals or loop_result.tools_used:
        return loop_result
    slots = context.get("_conversation_slots") if isinstance(context.get("_conversation_slots"), dict) else {}
    folder = str(slots.get("path") or "").strip()
    if not folder or not ordering_reads_of(text):
        return loop_result
    if not (_file_names_in(loop_result.answer) or _is_implicit_entry_ask(text, allow_kinds=True)):
        return loop_result
    answer = ordered_folder_answer(text, folder, ctx)
    if not answer:
        return loop_result
    loop_result.steps.append({
        "step": len(loop_result.steps), "tool": "list_dir", "args": {"path": folder}, "ok": True, "status": "executed",
        "empty": False, "intents": ["machine.list_directory"], "result_chars": len(answer), "think_ms": 0, "tool_ms": 0,
        "by": "ordering_guard",
    })
    loop_result.seen.append(answer)
    loop_result.answer = answer
    return loop_result


def front_door_needs_live_reading(text: str, context: dict[str, Any]) -> bool:
    """Whether the front door would class this ask as a live reading (a live value, the weather, the news): no
    document the owner keeps is one, so it meets the web switch, or its refusal, whatever the files hold."""
    try:
        from core.execution_requirements import requirements_for

        if str(requirements_for(text, source_context=context).answer_mode).rsplit(".", 1)[-1] == "LIVE_DATA":
            return True
    except Exception:
        pass
    try:
        from core.agent_runtime.fast_live_info_mode_classifier import live_info_mode

        return live_info_mode(None, text, interpretation=None) in ("weather", "news")
    except Exception:
        return False


def front_door_needs_web(text: str, context: dict[str, Any]) -> bool:
    """Whether the front door would class this ask as needing fresh or online information (weather, news,
    a lookup, a live value): the same three reads core.agent_runtime.turn_frontdoor makes before it sends an
    ask to the web switch. Used so such an ask meets the switch instead of this loop's file reads."""
    if front_door_needs_live_reading(text, context):
        return True
    try:
        from core.agent_runtime.fast_live_info_mode_classifier import live_info_mode

        if live_info_mode(None, text, interpretation=None) == "fresh_lookup":
            return True
    except Exception:
        pass
    try:
        from core.tool_demand_signals import resolve_demand_signals

        return "web" in tuple(getattr(resolve_demand_signals(text), "required_families", ()) or ())
    except Exception:
        return False


def _is_a_foreign_tool_call(answer: str) -> bool:
    """Whether the loop's answer is a tool-call envelope the loop does not speak, not prose."""
    try:
        from core.model_output_guard import foreign_markers

        return bool(foreign_markers(str(answer or "")))
    except Exception:
        return False


#: Step statuses that are a read which came back with nothing to show.
_EMPTY_STATUSES = frozenset({"repeated_failure", "error", "unsupported", "outside_home"})


def says_nothing_found(answer: str) -> bool:
    """Whether the loop's answer is that the files did not answer the ask: an absence claim, or one of the two
    replies the loop itself puts in its place ("I didn't find it in your files", "I have not completed a search
    inside your files").

    Measured on the real app (the v0.8 line base and the step commits): "what size is my trailer tent's gas
    bottle?" and "when is my roof tiler coming?", never told and in no file, were admitted because a word of them
    names a file, the loop read files for two minutes, and "I have not completed a search inside your files, so I
    can't say whether it is there." was published as the answer. That reply is not an absence claim by its words,
    so the decline below did not see it; the turn is the normal flow's, whose memory says it has nothing saved."""
    from core.clean_loop.tools import NOT_FOUND_TEXT, UNSEARCHED_TEXT

    text = str(answer or "").strip()
    return bool(text) and (text.startswith(NOT_FOUND_TEXT) or text == UNSEARCHED_TEXT or content_absence_claim(text))


def found_nothing(question: str, answer: str, judged: Any = None) -> bool:
    """Whether the loop's reply gives nothing of what was asked: one of the readings `says_nothing_found` knows, or,
    for any other wording, the judgement `judged(question, answer)` (True = the reply answers, False = it only
    reports a miss, None = nobody judged). With no judgement the reply counts as an answer, as before."""
    text = str(answer or "").strip()
    if content_absence_claim(text):
        return True  # the reading the hook has always had, for every ask
    if route.points_at_files(question):
        # The ask is about a file ("is there a file about lawnmowers in my workspace?"): what the loop says about
        # the files, a miss included, is its answer. Measured on the first cut of this change: judged a miss, that
        # turn was handed on and answered "I couldn't get a usable model response in this run".
        return False
    if says_nothing_found(text):
        return True
    if judged is None or not text:
        return False
    try:
        return judged(question, text) is False
    except Exception:
        return False


def _reply_answers(question: str, answer: str, *, context: dict[str, Any], session_id: str) -> bool | None:
    """The judgement behind `found_nothing` (core.intent_arbiter.arbitrate_answered)."""
    try:
        from core.intent_arbiter import arbitrate_answered

        verdict = arbitrate_answered(question, answer, chat_id=str(session_id or ""), source_context=context)
    except Exception:
        return None
    return None if verdict not in {"yes", "no"} else verdict == "yes"


def _states_unseen_numbers(answer: str, shown: list[str]) -> bool:
    """Whether the reply states numbers (an amount, a date, a clock) and none of them is in anything the model was
    shown: made up, not worked out from what it read ("50.00 a month (600.00 a year)" beside a yearly 600.00 stands)."""
    try:
        from core.action_claim_gate import _numbers
    except Exception:
        return False
    stated = _numbers(str(answer or "")) - {"0"}  # the cents of "150.00" are in every amount
    return bool(stated) and not stated & _numbers("\n".join(str(part or "") for part in shown))


def _last_owner_ask(context: dict[str, Any], current: str) -> str:
    """The owner's message before this one in this chat, or ""."""
    for row in reversed(_history(context, current)):
        if row.get("role") == "user" and row["content"].strip():
            return row["content"]
    return ""


def productive_steps(loop_result: Any) -> list[int]:
    """Indexes of the loop's tool steps that returned something: a read that ran, ok, and was not an empty search."""
    return [
        i for i, step in enumerate(getattr(loop_result, "steps", None) or [])
        if step.get("tool") and step.get("tool") != "propose_change" and step.get("ok")
        and not step.get("empty") and str(step.get("status") or "") not in _EMPTY_STATUSES and int(step.get("result_chars") or 0) > 0
    ]


def loop_should_decline(
    text: str, loop_result: Any, receipts: list[dict[str, Any]] | None = None, *, follow_up: bool = False,
    judged: Any = None, words_needed: bool = True,
) -> str:
    """A reason when the loop's tools did not produce evidence for this ask, "" when it may answer.

    Read from what the tools returned: no read ran at all, every search came back empty, or what was searched and
    read shares no word with the ask (names, paths, lines). A measurement that returned something (a folder's
    entries, the biggest files, how full the disk is: `ToolSpec.measures`) describes the place it ran on, not in the
    ask's words, so evidence that holds one is weighed by whether the reply answers the ask, as a judged turn's is.
    The model's own wording is only a secondary signal. Only for an ask that is not explicitly the owner's own: then
    "nothing found" is not an answer, the turn is not this loop's and the normal turn flow (web lookup, the web-off
    refusal, the model) gets it."""
    steps = list(getattr(loop_result, "steps", None) or [])
    good = productive_steps(loop_result)
    if not good and str(getattr(loop_result, "staged", "") or "").strip():
        good = [-1]  # a pre-step's staged read ran through the real tools: it is a read, like a model's own step
    if not good:
        # Nothing was read. A follow-up may still be answered from the chat's own earlier evidence (no tool ran).
        if follow_up and not steps:
            return ""
        return "found_nothing_fell_through"
    # A number of three digits or more that the ask names ("invoice 4471", "recipes-8586") is as distinctive as any word:
    # the word reader drops bare numbers, and the Lithuanian "Rask failą recipes-8586" was left with only its verb and
    # "file" ("rask", "fail"), which no file name holds, so the file the find returned was thrown away (CI on
    # 006e4a888, test_setup_first_tries_served: the try never ticked).
    words = route.own_content_words(text) | set(re.findall(r"(?<!\d)\d{3,}(?!\d)", str(text or "")))
    seen = [str(x) for x in getattr(loop_result, "seen", None) or []]
    observed = [str(r.get("response_preview") or "") for r in (receipts or []) if (r.get("execution") or {}).get("ok", True)]
    blob = " ".join([*seen, *observed]).lower()
    # A size or a listing never repeats the words of "how much room does the home folder take": measured on a cloud
    # model, find, list_dir and largest answered it and the answer was thrown away for sharing no word with it.
    measured = any(steps[i].get("measures") for i in good if 0 <= i < len(steps))
    if words_needed and not measured and words and not any(w in blob for w in words):
        # (A turn a judge's reading brought here is weighed by whether the reply answers it, below: the file it is
        # about may share no word with it, "how much did we get back from the taxman" and "Refund 980.20 EUR".)
        return "irrelevant_matches_fell_through"
    if not follow_up and found_nothing(text, loop_result.answer, judged):
        return "found_nothing_fell_through"
    return ""


def maybe_answer(
    agent: Any,
    *,
    text: str,
    effective_input: str,
    session_id: str,
    source_context: dict[str, Any] | None,
    browser_turn: bool = False,
) -> dict[str, Any] | None:
    if not route.flag_on():
        return None
    context = source_context if isinstance(source_context, dict) else {}
    context_block = route._owner_context_blocks(context, session_id)
    if browser_turn or context_block or not route._is_follow_up(text, session_id, context):
        _clear_evidence(session_id)
    prior_evidence = _prior_evidence(
        session_id, text, owner_local=not browser_turn and not context_block, source_context=context
    )
    settled = _settle_change(
        agent, text=text, effective_input=effective_input, session_id=session_id, context=context,
        browser_turn=browser_turn,
    )
    if settled is not None:
        return settled
    router = getattr(agent, "memory_router", None)
    brain_kind = {"local": True}
    _resolve = _brain_resolver(router, context, brain_kind)

    from core.clean_loop.tools import OutsideHome, home_dir
    try:
        route_ctx = ToolContext(
            home=home_dir(), source_context=context, task_id=str(context.get("turn_id") or ""), ask=text
        )
    except OutsideHome:
        context["clean_local_loop_route"] = "home_is_root"
        return None

    def _file_words() -> set[str]:
        from core.clean_loop.tools import file_words

        return set(file_words(route_ctx.home))

    def _document_match(ask: str) -> bool:
        from core.clean_loop.tools import document_matches, warm_index

        try:
            return document_matches(ask, route_ctx)
        finally:
            # Whatever the route could not index within its short slice is finished off the turn.
            warm_index(route_ctx)

    def _documents_kept() -> bool:
        from core.clean_loop.tools import kept_documents

        return bool(kept_documents(route_ctx))

    decision = route.decide(
        text, source_context=context, session_id=session_id, resolve_brain=_resolve, browser_turn=browser_turn,
        file_words=_file_words, document_match=_document_match, documents_kept=_documents_kept,
    )
    context["clean_local_loop_route"] = decision.reason
    _LOG.info("clean loop route: %s", decision.reason)
    if not decision.admit:
        return None
    # Admission alone is not a run: the turn counts as the loop's only once its model runs (`_run_admitted` marks it
    # there). A first search with no model call that found nothing chose no document by meaning, so the turn's
    # fallback seam may still run the loop for a lane's empty result.
    return _run_admitted(
        agent, decision=decision, text=text, effective_input=effective_input, session_id=session_id,
        context=context, ctx=route_ctx, router=router, brain_kind=brain_kind, prior_evidence=prior_evidence,
    )


def _brain_resolver(router: Any, context: dict[str, Any], brain_kind: dict[str, bool]) -> Any:
    """The loop's brain: the local model when one is ready, else the owner's cloud model (``brain_kind`` says which)."""

    def _resolve() -> Any:
        from core.clean_loop import brain

        if router is None:
            return None
        local = brain.resolve_local_manifest(router, context)
        if local is not None:
            return local
        brain_kind["local"] = False
        return brain.resolve_cloud_manifest(router, context)

    return _resolve


def _run_admitted(
    agent: Any,
    *,
    decision: Any,
    text: str,
    effective_input: str,
    session_id: str,
    context: dict[str, Any],
    ctx: ToolContext,
    router: Any,
    brain_kind: dict[str, bool],
    prior_evidence: str,
    fallback: bool = False,
) -> dict[str, Any] | None:
    """Run an admitted turn through the loop and shape its result; None hands the turn on.

    ``fallback``: the turn's fallback seam runs it after a lane's reply said it held nothing (core.clean_loop.outcome).
    Then only an answer this turn's reads back, that the reply judge says answers the ask, and that the claim guards
    left as the model wrote it is returned; every other ending returns None with nothing recorded on the turn, so the
    lane's own result stands as it was (an answer the judge alone declined is kept on the turn's look, for the seam)."""
    def _drop_evidence() -> None:
        # The chat's evidence from an earlier loop turn is the loop's own to drop; a fallback that stands down leaves
        # the session as the lane's turn left it.
        if not fallback:
            _clear_evidence(session_id)

    if context.get("unresolved_referent"):
        # The chat's record cannot supply what the message points at ("that folder", "the third one" of a list this
        # chat never printed). The loop would pick something from the folders it can see; the turn's model asks.
        context["clean_local_loop_route"] = "unresolved_referent"
        _LOG.info("clean loop fell through: %s", "unresolved_referent")
        return None
    # A short follow-up to a loop turn that left evidence stays with the loop: its answer may come from that
    # evidence alone, so "no new read" is not a reason to decline it.
    needs_web = front_door_needs_web(effective_input or text, context)
    # A follow-up only when the previous loop turn left evidence (a follow-up to a found-nothing turn has nothing
    # to follow up on) (the front door's fresh-ask reading does not override that: it misreads elliptical follow-ups).
    follow_up = bool(prior_evidence) or route._is_follow_up(text, session_id, context)
    # The owner moved the last ask to a folder of their own ("no thanks, try documents instead"): what the loop finds
    # there, or that it finds nothing there, is the answer. Handed on, the turn met a notes-only lane that cannot see
    # files and said "no notes mention ... documents" (Chat R8 C6 on f50e52eb).
    redirected = bool(
        context.get("_conversation_changed")
        and isinstance(context.get("_conversation_slots"), dict)
        and str(context["_conversation_slots"].get("path") or "").strip()
    )
    own_ask = route.asks_explicitly_about_own_things(text) or redirected
    explicit_own = own_ask or follow_up
    if not explicit_own and needs_web and (
        route._web_runs(context) or front_door_needs_live_reading(effective_input or text, context)
    ):
        # Order: an ask the front door classes as fresh/online meets the web switch before this loop; only an ask
        # that says it is the owner's own keeps the loop's first turn. A lookup that cannot run this turn is only a
        # refusal there, so the owner's files are searched first and a search that finds nothing falls through to
        # it (benchmark on d8da327bc, web off: "how much is the road tax on the car" with the bill in Documents/Car
        # was answered "Web lookups are off").
        context["clean_local_loop_route"] = "fresh_ask_to_front_door"
        _LOG.info("clean loop fell through: %s", "fresh_ask_to_front_door")
        return None
    # The fallback runs the loop itself, never another lane's exact read.
    exact = None if fallback else _exact_read_first(agent, effective_input or text, session_id=session_id, context=context)
    if exact is not None:
        context["clean_local_loop_route"] = "exact_read_lane"
        route.note_clean_turn(session_id, text)
        return exact
    from core.clean_loop.brain import make_brain, model_label
    from core.clean_loop.tools import DOCUMENT_MAP_FLAG, DOCUMENT_PICK_KEY, pick_documents

    verdicts: dict[tuple[str, str], bool | None] = {}

    def judged(question: str, answer: str) -> bool | None:
        # One judgement per reply: the choice below and the fall-through checks after it ask about the same one.
        if (question, answer) not in verdicts:
            verdicts[(question, answer)] = _reply_answers(question, answer, context=context, session_id=session_id)
        return verdicts[(question, answer)]

    judged.verdicts = verdicts  # type: ignore[attr-defined]  # read by `_judge_only_decline`, which asks nothing

    picked: list[str] = []
    if decision.by_judgement:
        ctx.source_context[DOCUMENT_MAP_FLAG] = True
    provider_id, model_id = model_label(decision.brain)
    loop_brain = make_brain(router, decision.brain, context)
    loop_ask = text
    changed_slots = context.get("_conversation_slots") if isinstance(context.get("_conversation_slots"), dict) else {}
    carried = ""
    if context.get("_conversation_changed") and str(changed_slots.get("path") or "").strip():
        # The owner moved the last ask to another folder ("try the documents folder instead"): the search keeps to it,
        # and looks for what the last ask asked for: the redirect's own words name only the place (Chat R8 C6, C7, M6).
        ctx.scope = str(changed_slots["path"]).strip()
        carried = re.sub(r"\s*\(change:.*\)\s*$", "", str(context.get("_conversation_request") or "")).strip()
        loop_ask = f"{text}\n[Look only in {ctx.scope}.]"
        if carried and carried != text:
            loop_ask = f"{text}\n[The earlier ask, now in {ctx.scope}: {carried}]\n[Look only in {ctx.scope}.]"
    # Admitted only because a word of the ask is in a file's name or a document's text, and not an ask about the
    # owner's own things, a follow-up, or a judge's reading: the files are searched here first, with no model call,
    # and only to settle that the turn is NOT this loop's. Finding nothing, it goes on to the normal answer with no
    # model call spent; before, the model was asked first, reminded to look, asked again, and the turn still fell
    # through: up to three paid calls for one question on a paid cloud model (measured 2026-12-04, served, three
    # billed requests for one turn). Finding something decides nothing: the turn goes the way it always did, where
    # the model has to choose the find, so a developer or chat-history ask that merely shares a word with a file
    # still goes to its own lane (PR 371 review: a hit taken as eligibility took skill, code-task and chat-search
    # turns away from their lanes whenever the home held a file with a matching word).
    if not (explicit_own or decision.by_judgement or prior_evidence or route.asks_about_own_files_or_computer(text)
            or route.is_privacy_ask(text)):
        from core.clean_loop.loop import _run_tool

        searched_from = len(ctx.receipts)
        try:
            outcome = _run_tool(default_registry(), {"tool": "find", "query": loop_ask}, ctx)
        except BoundaryStop:
            raise
        except Exception:
            _LOG.exception("clean loop: first search failed")
            outcome = None
        # Only a complete search that found nothing settles it (core.clean_loop.tools marks that result empty). A
        # search that could not run, or could not yet read every document, settles nothing: the turn goes the old way.
        if outcome is not None and outcome.empty:
            context["clean_local_loop_route"] = "searched_first_found_nothing"
            _LOG.info("clean loop fell through: %s", "searched_first_found_nothing")
            _drop_evidence()
            return None
        # The turn goes on exactly as before: this search is not one of its steps, and nothing it read is evidence.
        del ctx.receipts[searched_from:]
    # The loop's model runs this turn: whatever it does with it, the turn's fallback seam never runs it again.
    context[_GIVEN_KEY] = True
    try:
        loop_result = run_loop(
            loop_ask,
            brain=loop_brain,
            registry=default_registry(),
            ctx=ctx,
            history=_history(context, text),
            prior_evidence=prior_evidence,
            # Evidence the last turn read is a look already: a follow-up answered from it needs no reminder to look.
            looked=bool(prior_evidence.strip()),
            reply_language=_reply_language(text, context),
            cloud_quality_guidance=(
                not brain_kind.get("local", True)
                and str(os.environ.get("VOOL_CLEAN_LOOP_CLOUD_GUIDANCE") or "").strip().lower()
                in {"1", "true", "yes", "on"}
            ),
        )
        read_nothing = not productive_steps(loop_result)
        # A find's lines are where words matched, not a document read: an answer built on them alone stands on a
        # decoy as easily as on the document asked about (iMac gate73 on 9cd9f2095: "by when must the family car pass
        # its next roadworthy test?" found "Next hearing test: September 2027" in a hearing scan and answered with it;
        # the inspection certificate was never opened). Such a turn chooses by meaning too.
        opened_nothing = read_nothing or (
            not any(loop_result.steps[i].get("tool") == "read_file" for i in productive_steps(loop_result))
            and not any(_STAGED_READ.search(str(name)) for name in getattr(loop_result, "staged_tools", None) or [])
        )
        # A turn admitted by a file's name answers from that file's lines just the same when the model never opens
        # it (iMac gate75 on a06575674, on llama.cpp's server: "how much was our last gas bill?" found "Gas bill
        # October 2026", the head line of Documents/Home/gas-bill.txt, and answered that the file gives no amount; it
        # says 71.60 EUR two lines down). Found but not opened, it chooses by meaning too.
        found_unopened = not read_nothing and opened_nothing and any(
            loop_result.steps[i].get("tool") == "find" for i in productive_steps(loop_result)
        )
        eligible = (decision.by_meaning or found_unopened) and loop_result.stopped == "answered" and (
            not loop_result.proposals)
        fresh = not follow_up or route.stands_alone(text)
        # A reply that states a number nothing it was shown holds made it up (gate70 on 591cb3fde: "the yearly fee
        # for the growing patch is 150.00 EUR" beside a plot rent of 42 EUR), and a reply that gives nothing of what
        # was asked missed (judged only where it could start a choice: one judge call).
        missed = eligible and (bool(prior_evidence) or not read_nothing) and (
            _states_unseen_numbers(loop_result.answer, [*loop_result.seen, prior_evidence, loop_ask])
            or found_nothing(text, loop_result.answer, judged)
        )
        if eligible and (opened_nothing or missed) and (fresh or (bool(prior_evidence) and missed)):
            # A question about the owner's own things that names no file, and the loop read nothing for it or said
            # it was not there: the small model answered "I don't have access" without opening anything, searched its
            # own words and stopped (iMac gate69 on 9d3c1de06), or read only a decoy that shared a word and said "not
            # mentioned" while the earlier turn's evidence rode along (gate70 on 591cb3fde, the heating cover beside
            # a motor policy). Its model now chooses the document the question is about by what each is (and, on
            # this computer, how it begins); the chosen ones are read before the first step of a second run, whose
            # answer stands. Nothing chosen, the first stands. A follow-up that points back at the turn before is
            # left to that turn's evidence, unless that evidence did not answer it.
            started_pick = time.monotonic()
            try:
                # How each file begins stays on this computer: only a local model is shown it.
                picked = pick_documents(loop_ask, ctx, loop_brain, openings=bool(brain_kind["local"]),
                                        earlier="" if fresh else _last_owner_ask(context, text))
            except BoundaryStop:
                raise
            except Exception:
                _LOG.exception("clean loop: document pick failed")
                picked = []
            _LOG.info("clean loop document pick: %d chosen in %d ms", len(picked),
                      int((time.monotonic() - started_pick) * 1000))
            if picked:
                ctx.source_context[DOCUMENT_PICK_KEY] = picked
                ctx.source_context[DOCUMENT_MAP_FLAG] = True
                first_calls, first_ms = loop_result.model_calls, loop_result.think_ms
                loop_result = run_loop(
                    loop_ask,
                    brain=loop_brain,
                    registry=default_registry(),
                    ctx=ctx,
                    history=_history(context, text),
                    prior_evidence=prior_evidence,
                    looked=bool(prior_evidence.strip()),
                    reply_language=_reply_language(text, context),
                )
                loop_result.model_calls += first_calls + 1
                loop_result.think_ms += first_ms
    except BoundaryStop as stop:
        if fallback:
            # Nothing of the owner's was sent past the boundary; the lane's own result stands.
            _LOG.info("clean loop fallback: stopped at the disclosure boundary (%s)", stop.kind)
            return None
        return _boundary_stopped(
            agent, stop, context=context, session_id=session_id, effective_input=effective_input, ctx=ctx,
            provider_id=provider_id, model_id=model_id,
        )
    finally:
        ctx.source_context.pop(DOCUMENT_MAP_FLAG, None)  # this loop's own staging, never a later lane's
        ctx.source_context.pop(DOCUMENT_PICK_KEY, None)
    model_answer = loop_result.answer
    if loop_result.stopped == "answered" and not loop_result.proposals:
        loop_result = _guard_file_claims(
            loop_result, text=text, brain=loop_brain, ctx=ctx, context=context, prior_evidence=prior_evidence
        )
        loop_result = _force_ordered_answer(loop_result, text=text, ctx=ctx, context=context)
    _LOG.info(
        # A pre-step's reads ran before the first model call; they are named apart (staged=) so a one-call answer is
        # never read as an answer with no tool behind it (Chat R8 on f50e52eb: C1, C2, C11, M5 showed "tools=").
        "clean loop: stopped=%s model_calls=%d tools=%s staged=%s think_ms=%d tool_ms=%d",
        loop_result.stopped, loop_result.model_calls, ",".join(loop_result.tools_used),
        ",".join(getattr(loop_result, "staged_tools", None) or []),
        loop_result.think_ms,
        sum(int(step.get("tool_ms") or 0) for step in loop_result.steps),
    )
    if (
        loop_result.stopped == "brain_error"
        and not loop_result.tools_used
        and not loop_result.proposals
        and not brain_kind["local"]
    ):
        # The owner's cloud model did not answer: the normal pipeline owns its own provider errors
        # and wording, so nothing here claims a local-memory cause.
        context["clean_local_loop_route"] = "cloud_brain_error_fell_through"
        _LOG.info("clean loop fell through: %s", "cloud_brain_error_fell_through")
        return None
    if loop_result.stopped == "brain_error" and not loop_result.tools_used and not loop_result.proposals:
        # The local model never answered (VOOL refuses to load it on low memory). This ask is about
        # the owner's own things, and the old pipeline answered such asks on the Mac by listing
        # real-home and drive paths and by asking for account details (demo 2026-10-28, T3/T4), so
        # it is answered here, plainly, and nothing was looked at.
        context["clean_local_loop_route"] = "brain_error_answered"
        loop_result.answer = BRAIN_DOWN_TEXT
    if loop_result.answer == NO_REPLY_TEXT and not loop_result.proposals:
        # No answer came out of the loop (the audit's "mac or windows" and "what is a dmg" turns):
        # an apology is never better than the normal pipeline's own try. Only reads ran so far.
        context["clean_local_loop_route"] = "no_answer_fell_through"
        _LOG.info("clean loop fell through: %s", "no_answer_fell_through")
        return None
    if not loop_result.proposals and _is_a_foreign_tool_call(loop_result.answer):
        # The brain's last word was a tool call in its own format (`<tool_call>{"name": ...}`), not
        # an answer: shown, it is only replaced by "I asked to run a tool and the runtime did not
        # execute it", and nothing records which check set it aside (measured 2026-11-12 on the
        # v0.8 candidate, served, with the loop on). The normal pipeline gets the turn; a reply it
        # refuses carries a receipt naming the check. Only reads ran so far.
        context["clean_local_loop_route"] = "foreign_tool_call_fell_through"
        _LOG.info("clean loop fell through: %s", "foreign_tool_call_fell_through")
        return None
    def _looked_and_fell_through(reason: str, question: str) -> None:
        # The loop's model looked at the owner's things and found nothing: the later lane gets the turn, and the
        # turn's fallback seam holds what was looked at, the only reply backed by a look, for a lane that has none.
        # The seam's own run keeps it too: the seam answers with it in place of the lane's reply (`fallback_answer`).
        # An answer only the reply judge's verdict declined is kept with the look (`_judge_only_decline`): when the
        # lane then holds nothing either, it is that answer, not "not found", that goes out.
        # ``question``: the ask the reply was weighed against, "" when the decline was not a reading of the reply.
        withheld = _judge_only_decline(
            loop_result, question=question, model_answer=model_answer,
            shown=[*loop_result.seen, prior_evidence, loop_ask], judged=judged,
        ) if question else ""
        _remember_look(context, loop_result, ctx, picked=picked, reason=reason, provider_id=provider_id,
                       model_id=model_id, withheld=withheld)

    if decision.by_documents and not redirected and not loop_result.proposals and found_nothing(text, loop_result.answer, judged):
        # Only the owner's documents brought this turn here, and they did not answer it. It may be
        # something the owner told VOOL in chat, which lives in memory the loop cannot read: the
        # normal pipeline (and its memory lane) gets the turn. Only reads ran so far.
        context["clean_local_loop_route"] = "documents_found_nothing_fell_through"
        _LOG.info("clean loop fell through: %s", "documents_found_nothing_fell_through")
        _drop_evidence()
        _looked_and_fell_through("documents_found_nothing_fell_through", text)
        return None
    if (
        follow_up and not own_ask and not loop_result.proposals
        and route.stands_alone(text) and found_nothing(text, loop_result.answer, judged)
    ):
        # Here only because it came soon after a files turn. It is a question of its own and the files did not
        # answer it: measured on the real app, "how often does the wormery get fed?" asked after a files turn (the
        # fact just forgotten) was answered "I have not completed a search inside your files". The normal flow,
        # whose memory can say it has nothing saved, gets the turn. Only reads ran.
        context["clean_local_loop_route"] = "follow_up_found_nothing_fell_through"
        _LOG.info("clean loop fell through: %s", "follow_up_found_nothing_fell_through")
        _drop_evidence()
        if not fallback:
            route.forget_clean_turn(session_id)
        _looked_and_fell_through("follow_up_found_nothing_fell_through", text)
        return None
    if not explicit_own and not loop_result.proposals:
        declined = loop_should_decline(carried or text, loop_result, ctx.receipts, follow_up=follow_up, judged=judged,
                                       words_needed=not (decision.by_judgement or picked))
        if declined:
            # Admitted on a word, not on the owner's own things, and the reads found nothing for it: not this
            # loop's turn. Only reads ran; none of them is recorded as this turn's observation.
            context["clean_local_loop_route"] = declined
            _LOG.info("clean loop fell through: %s", declined)
            _drop_evidence()
            # Only the reply's own reading can have declined it here when it is a miss of the reply: a decline on
            # shared words or on no read keeps no answer (`_judge_only_decline` reads the reply, never the reason).
            _looked_and_fell_through(declined, (carried or text) if declined == "found_nothing_fell_through" else "")
            return None
    refused = fallback and _fallback_refuses(
        loop_result, model_answer=model_answer, text=text, loop_ask=loop_ask, judged=judged,
    )
    if refused:
        # Nothing of this run is recorded on the turn: the lane's own result stands as it was, unless the run looked
        # and its reply was judged a miss (`_FALLBACK_MISSES`): then what it looked at is kept for the seam's own
        # not-found answer.
        _LOG.info("clean loop fallback: answer not taken (%s)", refused)
        if refused in _FALLBACK_MISSES:
            _looked_and_fell_through(refused, text)
        return None
    # A listing a pre-step staged is a read that ran too (its receipts are this turn's): the model answered from it in
    # one call, and the chat's record must hold its folder and text like a listing the model asked for, or "and the
    # newest?" next has no folder (Chat R8 C1, C2, C11, M5 on the Mac: follow-ups went to the model on its own).
    productive = bool(productive_steps(loop_result)) or bool(str(getattr(loop_result, "staged", "") or "").strip())
    if productive:
        evidence = _turn_evidence(loop_result.seen) or prior_evidence
    else:
        evidence = "" if loop_result.steps else prior_evidence
    if evidence:
        _remember_evidence(session_id, evidence)
    else:
        _drop_evidence()
    if productive:
        # What this turn printed rides on the chat's record: the folder it listed (so "the largest one" next has a folder)
        # and the tool text a later file name, size or date must be backed by.
        recorded: dict[str, Any] = {"evidence": "\n".join(str(x) for x in loop_result.seen if str(x).strip())[:_RECORD_EVIDENCE_CHARS]}
        folder_label = _recorded_folder_label(ctx)
        if folder_label:
            recorded["path"] = folder_label
        context["_conversation_kind_listing"] = {**dict(context.get("_conversation_kind_listing") or {}), **recorded}
    _record_observations(context, ctx.receipts)
    _record_on_ledger(context, ctx.receipts)
    trace = {**loop_result.trace(), "provider_id": provider_id, "model_id": model_id}
    context["tool_receipts"] = list(context.get("tool_receipts") or []) + ctx.receipts
    context[REASON] = trace
    _emit_tool_events(agent, context, ctx.receipts)
    completed_meta = dict(getattr(loop_brain, "completed_response", None) or {})
    if (
        loop_result.model_calls > 0
        and str(loop_result.answer or "").strip()
        and completed_meta.get("model_call_id")
        and completed_meta.get("response_id")
    ):
        import hashlib

        agent._emit_runtime_event(
            context,
            event_type="answer_authorship_candidate",
            message="Recorded clean-loop answer candidate",
            author_kind="model",
            author_model=str(completed_meta.get("model_id") or model_id or ""),
            author_provider=str(completed_meta.get("provider_id") or provider_id or ""),
            model_call_id=str(completed_meta.get("model_call_id") or ""),
            response_id=str(completed_meta.get("response_id") or ""),
            answer_sha256="sha256:" + hashlib.sha256(str(loop_result.answer).encode("utf-8")).hexdigest(),
        )
    result = agent._fast_path_result(
        session_id=session_id,
        user_input=effective_input,
        response=loop_result.answer,
        confidence=0.8,
        source_context=context,
        reason=REASON,
    )
    result["model_execution"] = {
        "source": REASON,
        "used_model": loop_result.model_calls > 0,
        "provider_id": provider_id,
        "model_id": model_id,
        "model_calls": loop_result.model_calls,
    }
    result["model_selected"] = model_id
    result["route_skips"] = [skip for skip in list(result.get("route_skips") or []) if skip not in {"model", "tool_loop"}]
    result["fast_path_hit"] = False
    result["tool_receipts"] = list(ctx.receipts)
    result[REASON] = trace
    if loop_result.proposals:
        result["pending_proposals"] = list(loop_result.proposals)
    if ctx.plans and session_id:
        from core.clean_loop import changes

        changes.remember_pending(session_id, ctx.plans[-1])
    if productive or evidence or loop_result.proposals:
        route.note_clean_turn(session_id, text)
    else:
        route.forget_clean_turn(session_id)
    return result


#: Set on the turn's context once the loop's model ran for the turn: the fallback seam never runs it a second time.
_GIVEN_KEY = "_clean_loop_given_turn"
#: Set on the turn's context when the loop's model looked (a search or read completed) and found nothing (`LoopLook`).
_LOOKED_KEY = "_clean_loop_looked_found_nothing"
FALLBACK_ANSWERED = "fallback_answered"
FALLBACK_STOOD = "fallback_stood"
FALLBACK_NOT_FOUND = "fallback_not_found"
FALLBACK_WITHHELD = "fallback_withheld_answer"
#: The seam run's refusals that are a look which found nothing: its reply was read as giving nothing of what was asked.
#: Every other refusal (no read, a guard rewrote the answer, made-up numbers, no judgement) says nothing about the files.
_FALLBACK_MISSES = frozenset({"found_nothing", "judge_says_no"})
#: The tools whose completed step is a look at the owner's things (a change proposal is none).
_LOOK_TOOLS = frozenset({"find", "read_file", "extract_text", "list_dir"})
_LOOK_SHOWN = 4


@dataclass
class LoopLook:
    """What the loop's model looked at this turn before it fell through finding nothing."""

    reason: str
    searched: list[str]
    opened: list[str]
    listed: list[str]
    receipts: list[dict[str, Any]]
    trace: dict[str, Any]
    provider_id: str
    model_id: str
    model_calls: int
    #: The loop's own answer, when only the reply judge's verdict declined it (`_judge_only_decline`): withheld, not
    #: thrown away. "" when the loop answered that it found nothing, or a guard or a check other than the judge
    #: declined the answer.
    answer: str = ""
    #: What the reads behind ``answer`` showed, for the chat's record when the answer goes out.
    evidence: str = ""
    recorded: dict[str, Any] = field(default_factory=dict)


def _read_ran(loop_result: Any) -> bool:
    """Whether a read ran this turn: a model step that returned something, or a document a pre-step opened for it (a
    names map or a listing alone opens none)."""
    return bool(productive_steps(loop_result)) or any(
        _STAGED_READ.search(str(name)) for name in getattr(loop_result, "staged_tools", None) or []
    )


def _judge_only_decline(loop_result: Any, *, question: str, model_answer: str, shown: list[str], judged: Any) -> str:
    """The loop's answer when the reply judge's verdict, and nothing else, declined it; "" otherwise.

    The answer must have ended the loop answered with no change proposed, rest on a read that ran with its receipt, be
    as the model wrote it (the file-claim guard and the ordering guard left it alone), state no number nothing it was
    shown holds, and not say by its own words that nothing was found. Then the judge's recorded verdict on it is looked
    up, never asked anew: only an explicit "no" makes it a judge-only decline (no judgement keeps nothing). The judge
    is one yes/no model reading that varies from run to run; an answer the reads back is not thrown away on it alone."""
    answer = str(getattr(loop_result, "answer", "") or "").strip()
    if loop_result.stopped != "answered" or loop_result.proposals or not answer:
        return ""
    if answer == NO_REPLY_TEXT or _is_a_foreign_tool_call(answer) or loop_result.answer != model_answer:
        return ""
    if not _read_ran(loop_result) or _states_unseen_numbers(answer, shown):
        return ""
    if content_absence_claim(answer) or says_nothing_found(answer):
        return ""  # its own words say it is not there: the not-found answer is the loop's own
    given = getattr(judged, "verdicts", None)
    return answer if isinstance(given, dict) and given.get((question, answer)) is False else ""


def _shown_path(raw: Any, ctx: ToolContext) -> str:
    """A path a step was given, as the owner sees it under their home ("Documents/x.txt"), or "" outside it."""
    from core.clean_loop.tools import OutsideHome, scope_path

    try:
        path = scope_path(raw, ctx.home)
        return path.relative_to(ctx.home).as_posix() if path != ctx.home else "~"
    except (OutsideHome, ValueError):
        return ""


def _remember_look(
    context: dict[str, Any], loop_result: Any, ctx: ToolContext, *, picked: list[str], reason: str, provider_id: str,
    model_id: str, withheld: str = "",
) -> None:
    """Keep on the turn what the loop looked at, when at least one search or read completed (a step that ran, ok, or a
    read a pre-step staged), or a measurement backs the ``withheld`` answer; a run that looked at nothing keeps
    nothing. ``withheld`` is the loop's answer only the reply judge declined (`_judge_only_decline`)."""
    searched: list[str] = []
    opened: list[str] = []
    listed: list[str] = []
    for step in getattr(loop_result, "steps", None) or []:
        tool = str(step.get("tool") or "")
        if tool not in _LOOK_TOOLS or not step.get("ok"):
            continue
        args = step.get("args") if isinstance(step.get("args"), dict) else {}
        if tool == "find":
            query = " ".join(str(args.get("query") or "").split())
            if query:
                searched.append(query[:80])
        elif tool == "list_dir":
            listed.append(_shown_path(args.get("path"), ctx))
        else:
            opened.append(_shown_path(args.get("path"), ctx))
    staged = [str(name) for name in getattr(loop_result, "staged_tools", None) or []]
    if any(_STAGED_READ.search(name) for name in staged):
        opened.extend(_shown_path(path, ctx) for path in picked)
    receipts = list(ctx.receipts)
    if withheld and not any(
        (r.get("execution") or {}).get("executed") and (r.get("execution") or {}).get("ok") for r in receipts
    ):
        withheld = ""  # no read with its receipt behind it: nothing to answer from
    if not (searched or opened or listed or withheld):
        return
    recorded: dict[str, Any] = {}
    if withheld:
        recorded["evidence"] = "\n".join(str(x) for x in loop_result.seen if str(x).strip())[:_RECORD_EVIDENCE_CHARS]
        folder_label = _recorded_folder_label(ctx)
        if folder_label:
            recorded["path"] = folder_label
    context[_LOOKED_KEY] = LoopLook(
        reason=reason,
        searched=list(dict.fromkeys(searched)),
        opened=list(dict.fromkeys(p for p in opened if p)),
        listed=list(dict.fromkeys(p for p in listed if p)),
        receipts=receipts,
        trace=loop_result.trace(),
        provider_id=provider_id,
        model_id=model_id,
        model_calls=int(getattr(loop_result, "model_calls", 0) or 0),
        answer=withheld,
        evidence=_turn_evidence(loop_result.seen) if withheld else "",
        recorded=recorded,
    )


def _named(items: list[str]) -> str:
    shown = items[:_LOOK_SHOWN]
    more = len(items) - len(shown)
    text = shown[0] if len(shown) == 1 else ", ".join(shown[:-1]) + " and " + shown[-1]
    return text + (f" (and {more} more)" if more > 0 else "")


def not_found_reply(look: LoopLook) -> str:
    """The loop's own not-found answer, composed from what it looked at: what was looked at, that it is not there,
    one short question. Built from the steps' arguments, never from a model's words."""
    from core.clean_loop.tools import NOT_FOUND_TEXT

    parts: list[str] = []
    if look.searched:
        parts.append("searched for " + _named([f"“{q}”" for q in look.searched]))
    if look.opened:
        parts.append("opened " + _named(look.opened))
    if look.listed:
        parts.append("looked in " + _named(look.listed))
    looked = "I looked through your files: " + "; ".join(parts) + "."
    return f"{looked} {NOT_FOUND_TEXT} Is it kept somewhere else, or can you tell me?"


def _first_sentence(text: str) -> str:
    """The first sentence of ``text`` (all of it when it has no sentence end), with its spacing collapsed."""
    plain = " ".join(str(text or "").split())
    end = re.search(r"[.!?](?=\s|$)", plain)
    return plain[: end.end()] if end else plain


def _not_found_result(
    agent: Any, look: LoopLook, *, session_id: str, effective_input: str, context: dict[str, Any],
    lane_reason: str = "",
) -> dict[str, Any]:
    """The turn's result carrying the loop's not-found answer, with the reads behind it recorded as this turn's own.
    ``lane_reason``, the reason the lane's own source could not run, follows it, so the owner learns both."""
    answer = not_found_reply(look)
    if lane_reason.strip():
        answer = f"{answer} {lane_reason.strip()}"
    _record_observations(context, look.receipts)
    _record_on_ledger(context, look.receipts)
    context["tool_receipts"] = list(context.get("tool_receipts") or []) + list(look.receipts)
    trace = {**look.trace, "provider_id": look.provider_id, "model_id": look.model_id, "not_found": look.reason}
    context[REASON] = trace
    _emit_tool_events(agent, context, look.receipts)
    # VOOL wrote these bytes from the steps that ran: the checks that read a model's words never take them for one.
    from core.agent_runtime.response import record_deterministic_render

    record_deterministic_render(context, answer, route="clean_loop_not_found")
    result = agent._fast_path_result(
        session_id=session_id, user_input=effective_input, response=answer, confidence=0.8, source_context=context,
        reason=REASON,
    )
    result["model_execution"] = {
        "source": REASON, "used_model": look.model_calls > 0, "provider_id": look.provider_id,
        "model_id": look.model_id, "model_calls": look.model_calls,
    }
    result["model_selected"] = look.model_id
    result["fast_path_hit"] = False
    result["tool_receipts"] = list(look.receipts)
    result[REASON] = trace
    return result


def _withheld_result(
    agent: Any, look: LoopLook, *, text: str, session_id: str, effective_input: str, context: dict[str, Any],
    lane_reason: str = "",
) -> dict[str, Any]:
    """The turn's result carrying the loop's withheld answer (`LoopLook.answer`), built as a fallback answer is: the
    reads behind it recorded as this turn's observations, on its ledger and receipts, so the claim gates after the
    seam check the model's words against what was really read. ``lane_reason``, the reason the lane's own source could
    not run, follows it."""
    answer = look.answer
    if lane_reason.strip():
        answer = f"{answer} {lane_reason.strip()}"
    if look.evidence:
        _remember_evidence(session_id, look.evidence)
    if look.recorded:
        context["_conversation_kind_listing"] = {**dict(context.get("_conversation_kind_listing") or {}), **look.recorded}
    _record_observations(context, look.receipts)
    _record_on_ledger(context, look.receipts)
    context["tool_receipts"] = list(context.get("tool_receipts") or []) + list(look.receipts)
    trace = {**look.trace, "provider_id": look.provider_id, "model_id": look.model_id, "withheld": look.reason}
    context[REASON] = trace
    _emit_tool_events(agent, context, look.receipts)
    result = agent._fast_path_result(
        session_id=session_id, user_input=effective_input, response=answer, confidence=0.8, source_context=context,
        reason=REASON,
    )
    result["model_execution"] = {
        "source": REASON, "used_model": look.model_calls > 0, "provider_id": look.provider_id,
        "model_id": look.model_id, "model_calls": look.model_calls,
    }
    result["model_selected"] = look.model_id
    result["route_skips"] = [skip for skip in list(result.get("route_skips") or []) if skip not in {"model", "tool_loop"}]
    result["fast_path_hit"] = False
    result["tool_receipts"] = list(look.receipts)
    result[REASON] = trace
    route.note_clean_turn(session_id, text)
    return result


def _fallback_refuses(loop_result: Any, *, model_answer: str, text: str, loop_ask: str, judged: Any) -> str:
    """Why the fallback's loop answer may not replace a lane's reply that held nothing ("" when it may): it must end
    answered with no change proposed, at least one read this turn returned something, the claim guards left the
    model's answer as it was, it states no number nothing it was shown holds, and the reply judge says it answers the
    ask (no judgement is no answer)."""
    if loop_result.stopped != "answered":
        return f"stopped_{loop_result.stopped}"
    if loop_result.proposals:
        return "change_proposed"
    if not _read_ran(loop_result):
        return "read_nothing"
    answer = str(loop_result.answer or "").strip()
    if not answer or answer == NO_REPLY_TEXT or _is_a_foreign_tool_call(answer):
        return "no_answer"
    if loop_result.answer != model_answer:
        return "guard_changed_answer"
    if _states_unseen_numbers(answer, [*loop_result.seen, loop_ask]):
        return "unseen_numbers"
    if found_nothing(text, answer, judged):
        return "found_nothing"
    try:
        verdict = judged(text, answer)
    except Exception:
        verdict = None
    return "" if verdict is True else ("judge_unavailable" if verdict is None else "judge_says_no")


def _fallback_eligible(
    agent: Any, *, text: str, effective_input: str, session_id: str, context: dict[str, Any], browser_turn: bool,
) -> str:
    """Why the seam may not run the loop for this turn ("" when it may), from trust and scope alone: the same reads
    the route makes, never the reply's words."""
    if not route.flag_on():
        return "flag_off"
    if browser_turn:
        return "browser_turn"
    if context.get(_GIVEN_KEY) and not isinstance(context.get(_LOOKED_KEY), LoopLook):
        # The loop's model ran and is not run again; a run that looked and found nothing keeps the seam open for
        # its own not-found answer.
        return "loop_already_ran"
    if context.get("unresolved_referent"):
        return "unresolved_referent"
    if route.is_red(text):
        return "red_turn"
    blocked = route._owner_context_blocks(context, session_id)
    if blocked:
        return blocked
    if route._own_words_before_a_paste(text) is not None:
        return "pasted_material"
    if _names_forgotten_words(text, session_id, context):
        return "forgotten_subject"
    return ""


def _names_forgotten_words(text: str, session_id: str, context: dict[str, Any]) -> bool:
    """Whether the ask names what a completed forget revoked, in any chat (NO RECORD = REFUSE after a forget).

    The lane's refusal is then the turn's answer: the person's papers are not read for what they asked VOOL to
    forget, and the ask is not sent to a model. Read as the memory lanes read it: the ask carries the forgotten
    words, or shares with them a word no fact VOOL still holds has (core.persistent_memory._judged_forgotten_named).
    A forget list that cannot be read counts as naming them."""
    try:
        from core.memory import entries as memory_entries
        from core.memory.carriers import carries
        from core.memory.revocation import revoked_tokens
        from core.persistent_memory import _judged_forgotten_named

        forgotten = revoked_tokens(None, context.get("runtime_home"))
        if not forgotten:
            return False
        if any(carries(text, token) for token in forgotten):
            return True
        try:
            saved = memory_entries.list_memory_entries(chat_id=session_id, limit=100000)
        except ValueError:
            saved = []  # a chat that holds nothing yet: no held word excuses a forgotten one
        held = [str(row.get("text") or "") for row in saved]
        return bool(_judged_forgotten_named(text, held, session_id=session_id, source_context=context))
    except Exception:
        _LOG.exception("clean loop fallback: the forget list is unreadable; the seam stays closed")
        return True


def _fallback_order_reason(text: str, effective_input: str, session_id: str, context: dict[str, Any]) -> str:
    """Why the turn is an order or a live reading, not a question the owner's files may answer ("" when it is none):
    the judged tool picks for writing files or running something, the route's write and run orders, the memory lane's
    own commands, and a live reading the front door owns."""
    judged = route._judged_tools(text)
    if "files" in judged or route.is_write(text):
        return "write_turn"
    if "run" in judged or route.is_run_order(text):
        return "run_turn"
    if route._memory_lane_owns(text, session_id, context):
        return "memory_command"
    if front_door_needs_live_reading(effective_input or text, context):
        return "live_reading"
    return ""


#: The names the seam's log line may carry: fixed words written here, never a value taken from the turn.
_LOGGED_LANES = (
    "memory_command", "cross_chat_recall", "web_off_lookup_refusal", "wallet_money_question",
    "ordinary_plain_text_chat", "operator_action_calendar_not_connected", "operator_action_email_not_connected",
    "machine_read_fast_path", "lookup_unavailable", "judged_tool_turn",
)
_LOGGED_OUTCOMES = ("empty", "cannot_run")
_LOGGED_ENDINGS = ("answered", "not_found", "withheld_answer", "stood")


def _logged_name(value: Any, names: tuple[str, ...]) -> str:
    """The entry of ``names`` equal to ``value``, else "other": the log gets a word from the fixed list only."""
    for name in names:
        if name == value:
            return name
    return "other"


def fallback_answer(
    agent: Any,
    *,
    result: dict[str, Any],
    text: str,
    effective_input: str,
    session_id: str,
    source_context: dict[str, Any] | None,
    browser_turn: bool = False,
) -> dict[str, Any] | None:
    """The loop's answer in place of a lane's result that says it holds nothing (core.clean_loop.outcome), or None.

    Runs at most once per turn, only for a result that carries an evidence outcome, and only on a turn the owner's own
    files may answer (`_fallback_eligible`, `_fallback_order_reason`, a brain, a home with documents). The loop runs
    as an admitted turn on a judge's reading would: the document map shown, the documents chosen by meaning. None
    (the lane's result stands, untouched) on every other ending: not eligible, the loop's brain failed or stopped at
    the disclosure boundary, it proposed a change, it read nothing, the guards changed its answer, it stated numbers it
    was never shown, or no judgement was had. A loop that looked (a search or read completed) and found nothing, this
    run or earlier in the turn, gives its own not-found answer instead (`not_found_reply`), unless its answer was
    declined by the reply judge's verdict alone: then that withheld answer goes out (`_judge_only_decline`). A lane
    whose source cannot run adds the opening sentence of its own reply to either, so the owner learns both."""
    from core.clean_loop import outcome as _outcome

    context = source_context if isinstance(source_context, dict) else {}
    kind = _outcome.of(result)
    # A reply its lane did not mark, composed by the model with nothing behind it, on a turn whose recall held nothing:
    # covered as the recall's own "not saved" is. Its own words may still help, so a look that finds nothing leaves it.
    unbacked = not kind and _outcome.recall_of(context) == _outcome.EMPTY and _rests_on_nothing(result, context)
    if unbacked:
        kind = _outcome.EMPTY
        _LOG.info("clean loop fallback: the turn's recall held nothing and its reply rests on no evidence")
    if not kind:
        return None
    lane = str(result.get("route_reason") or result.get("route") or "unknown")
    why = _fallback_eligible(
        agent, text=text, effective_input=effective_input, session_id=session_id, context=context,
        browser_turn=browser_turn,
    )
    if why:
        _LOG.info("clean loop fallback: not eligible (%s)", why)
        return None
    look = context.pop(_LOOKED_KEY, None)
    context[_GIVEN_KEY] = True  # at most one run per turn, whatever happens below
    answered: dict[str, Any] | None = None
    ending = "stood"
    held = _TurnState.hold(context)
    try:
        why = _fallback_order_reason(text, effective_input, session_id, context)
        if why:
            _LOG.info("clean loop fallback: not eligible (%s)", why)
            return None
        if not isinstance(look, LoopLook):
            answered = _fallback_run(
                agent, text=text, effective_input=effective_input, session_id=session_id, context=context,
            )
            ending = "answered" if answered is not None else "stood"
            if answered is None and not unbacked:
                # The seam's own run looked and found nothing (`_remember_look`): the turn is put back as the lane
                # left it, and the look answers below.
                look = context.pop(_LOOKED_KEY, None)
                if isinstance(look, LoopLook):
                    held.restore(context)
        if isinstance(look, LoopLook) and not unbacked:
            # The loop looked this turn and its answer did not stand: the only reply backed by a look at the owner's
            # things leaves in place of a lane's reply that holds nothing. That is the loop's own answer when only the
            # reply judge declined it (withheld), else its not-found answer. A lane whose source cannot run adds its
            # own reason, from its own reply, so the owner learns both. The loop never runs twice.
            lane_reason = _first_sentence(result.get("response")) if kind == _outcome.CANNOT_RUN else ""
            if look.answer:
                answered = _withheld_result(
                    agent, look, text=text, session_id=session_id, effective_input=effective_input, context=context,
                    lane_reason=lane_reason,
                )
                ending = "withheld_answer"
            else:
                answered = _not_found_result(
                    agent, look, session_id=session_id, effective_input=effective_input, context=context,
                    lane_reason=lane_reason,
                )
                ending = "not_found"
    except Exception:
        _LOG.exception("clean loop fallback failed; the lane's result stands")
        answered, ending = None, "stood"
    finally:
        if answered is None:
            # The lane's result stands as if the fallback never ran: nothing it wrote on the turn (a render stamp,
            # observations, the tools it ran on the ledger) is read when that result is sealed and claim-gated.
            # The model calls it spent stay on the ledger.
            held.restore(context)
    context["clean_local_loop_route"] = {
        "answered": FALLBACK_ANSWERED, "not_found": FALLBACK_NOT_FOUND, "withheld_answer": FALLBACK_WITHHELD,
    }.get(ending, FALLBACK_STOOD)
    _LOG.info("clean loop fallback: lane=%s outcome=%s result=%s", _logged_name(lane, _LOGGED_LANES),
              _logged_name(kind, _LOGGED_OUTCOMES), _logged_name(ending, _LOGGED_ENDINGS))
    if answered is not None:
        answered["clean_loop_fallback"] = {"lane": lane, "outcome": kind}
    return answered


def _rests_on_nothing(result: dict[str, Any], context: dict[str, Any]) -> bool:
    """Whether ``result`` is a model's reply with no evidence behind it on this turn: the model wrote it, and no tool
    ran or returned anything, no recall item or other observation was recorded, and nothing grounds the turn. Read
    from the turn's receipts and ledger only."""
    execution = result.get("model_execution") if isinstance(result.get("model_execution"), dict) else {}
    if not execution.get("used_model"):
        return False
    if result.get("tool_receipts") or context.get("tool_receipts") or context.get("runtime_tool_observations"):
        return False
    if result.get("recall_found") or result.get("pending_proposals"):
        return False
    try:
        from core.turn_model_call_ledger import turn_has_runtime_support, turn_tool_results

        return not turn_has_runtime_support(context) and not turn_tool_results(context)
    except Exception:
        return False


class _TurnState:
    """The turn's own state the fallback may write before it stands down: the context's top-level entries and the
    tools and tool results this turn's ledger lists. Restored, the lane's result is sealed exactly as without the
    fallback; the ledger's model calls are never restored away (cost truth)."""

    #: Entries the fallback writes on purpose, kept whatever happens.
    _KEPT = frozenset({_GIVEN_KEY, "clean_local_loop_route"})

    def __init__(self, entries: dict[str, Any], ledger_marks: Any) -> None:
        self._entries = entries
        self._ledger_marks = ledger_marks

    @classmethod
    def hold(cls, context: dict[str, Any]) -> _TurnState:
        from core.turn_model_call_ledger import tool_marks

        return cls(dict(context), tool_marks(context))

    def restore(self, context: dict[str, Any]) -> None:
        from core.turn_model_call_ledger import LEDGER_ID_KEY, LEDGER_TURN_KEY, restore_tool_marks

        kept = self._KEPT | {LEDGER_ID_KEY, LEDGER_TURN_KEY}
        for key in [key for key in context if key not in self._entries and key not in kept]:
            del context[key]
        for key, value in self._entries.items():
            if key not in kept and context.get(key) is not value:
                context[key] = value
        restore_tool_marks(context, self._ledger_marks)


def _fallback_run(
    agent: Any, *, text: str, effective_input: str, session_id: str, context: dict[str, Any],
) -> dict[str, Any] | None:
    from core.clean_loop.tools import OutsideHome, home_dir, kept_documents

    router = getattr(agent, "memory_router", None)
    brain_kind = {"local": True}
    try:
        ctx = ToolContext(home=home_dir(), source_context=context, task_id=str(context.get("turn_id") or ""), ask=text)
    except OutsideHome:
        _LOG.info("clean loop fallback: not eligible (home_is_root)")
        return None
    if not kept_documents(ctx):
        _LOG.info("clean loop fallback: not eligible (no_documents)")
        return None
    brain_manifest = _brain_resolver(router, context, brain_kind)()
    if brain_manifest is None:
        _LOG.info("clean loop fallback: not eligible (no_brain)")
        return None
    prior_evidence = _prior_evidence(session_id, text, owner_local=True, source_context=context)
    decision = route.RouteDecision(
        True, "fallback", brain_manifest, by_documents=True, by_judgement=True, by_meaning=True,
    )
    return _run_admitted(
        agent, decision=decision, text=text, effective_input=effective_input, session_id=session_id,
        context=context, ctx=ctx, router=router, brain_kind=brain_kind, prior_evidence=prior_evidence, fallback=True,
    )


class TurnFallback:
    """The turn's one fallback seam: every result the turn returns after the clean loop declined it passes `settle`.

    While the seam is open, the conversation rows fast lanes write are held (core.agent_runtime.fast_command_surface),
    and so are the turn's checkpoint closes (core.agent_runtime.runtime_checkpoint_support): a lane's reply the loop's
    answer replaces is never this message's turn, in the chat or in its checkpoint, and a reply that stands is written
    and closed as it would have been. Open only inside `turn_scope` (the external turn), never for a planned sub-turn."""

    def __init__(
        self, agent: Any, *, text: str, effective_input: str, session_id: str, context: dict[str, Any],
        browser_turn: bool,
    ) -> None:
        self._agent = agent
        self._text = text
        self._effective_input = effective_input
        self._session_id = session_id
        self._context = context
        self._browser_turn = browser_turn
        self._stack: ExitStack | None = None
        self._rows: list[Any] = []
        self._closes: list[Any] = []
        self._settled = False

    @classmethod
    def open(
        cls, agent: Any, *, text: str, effective_input: str, session_id: str, source_context: dict[str, Any] | None,
        browser_turn: bool,
    ) -> TurnFallback | None:
        """The seam for this turn, holding its rows; None (nothing held, nothing changes) outside an external turn's
        scope or on a turn the seam could never serve."""
        scope = _TURN_SCOPE.get()
        if scope is None or not isinstance(source_context, dict):
            return None
        try:
            if _fallback_eligible(agent, text=text, effective_input=effective_input, session_id=session_id,
                                  context=source_context, browser_turn=browser_turn):
                return None
        except Exception:
            _LOG.exception("clean loop fallback: eligibility unreadable; the seam stays closed")
            return None
        from core.agent_runtime.fast_command_surface import deferred_turn_rows
        from core.agent_runtime.runtime_checkpoint_support import held_checkpoint_finalizations

        seam = cls(agent, text=text, effective_input=effective_input, session_id=session_id,
                   context=source_context, browser_turn=browser_turn)
        seam._stack = ExitStack()
        seam._rows = seam._stack.enter_context(deferred_turn_rows())
        seam._closes = seam._stack.enter_context(held_checkpoint_finalizations())
        scope.append(seam)
        return seam

    def _stop_holding(self) -> tuple[list[Any], list[Any]]:
        stack, rows, closes = self._stack, self._rows, self._closes
        self._stack, self._rows, self._closes = None, [], []
        if stack is not None:
            stack.close()
        return rows, closes

    @staticmethod
    def _release(rows: list[Any], closes: list[Any]) -> None:
        """Write the rows and make the checkpoint closes of the result that stands, as they would have been."""
        if rows:
            from core.agent_runtime.fast_command_surface import record_deferred_turn_rows

            record_deferred_turn_rows(rows)
        if closes:
            from core.agent_runtime.runtime_checkpoint_support import make_held_checkpoint_finalizations

            make_held_checkpoint_finalizations(closes)

    def settle(self, result: Any) -> Any:
        """``result``, or the loop's answer in its place (`fallback_answer`). Once per turn."""
        if self._settled:
            return result
        self._settled = True
        rows, closes = self._stop_holding()
        replacement = None
        try:
            if isinstance(result, dict):
                # A replacement is built by the result builder, which writes its own row and closes the checkpoint
                # with its own reply: the chat and the turn's checkpoint hold the same answer, the one delivered.
                replacement = fallback_answer(
                    self._agent, result=result, text=self._text, effective_input=self._effective_input,
                    session_id=self._session_id, source_context=self._context, browser_turn=self._browser_turn,
                )
        except Exception:
            _LOG.exception("clean loop fallback failed; the lane's result stands")
            replacement = None
        finally:
            if replacement is None:
                self._release(rows, closes)
        return result if replacement is None else replacement

    def close(self) -> None:
        """The turn ended without a result passing the seam (it raised): the held rows are written as before."""
        if self._settled:
            return
        self._settled = True
        self._release(*self._stop_holding())


_TURN_SCOPE: ContextVar[list[TurnFallback] | None] = ContextVar("vool_clean_loop_fallback_scope", default=None)


@contextmanager
def turn_scope() -> Iterator[list[TurnFallback]]:
    """The external turn's scope for its fallback seam. A seam still open when the turn leaves (the turn raised)
    writes the rows it held, as they would have been written."""
    seams: list[TurnFallback] = []
    token = _TURN_SCOPE.set(seams)
    try:
        yield seams
    finally:
        for seam in reversed(seams):
            try:
                seam.close()
            except Exception:
                _LOG.exception("clean loop fallback: could not release held rows")
        _TURN_SCOPE.reset(token)


def _exact_read_first(agent: Any, text: str, *, session_id: str, context: dict[str, Any]) -> dict[str, Any] | None:
    """An admitted ask that an exact read lane answers in full (a kind listing, a count or the biggest
    file of the folder just listed, a folder named by name, a typed path, the picked file) is that
    lane's: its answer is measured, the loop's model would be guessing it. The route has already
    kept private, RED, write and remote turns out (core.agent_runtime.fast_paths_machine)."""
    try:
        from core.agent_runtime.fast_paths_machine import maybe_answer_exact_read_first

        return maybe_answer_exact_read_first(
            agent, text, session_id=session_id,
            source_surface=str(context.get("surface", "cli")).lower(), source_context=context,
        )
    except Exception:
        _LOG.exception("exact read lane failed; the clean loop answers")
        return None


def _boundary_stopped(
    agent: Any, stop: BoundaryStop, *, context: dict[str, Any], session_id: str, effective_input: str,
    ctx: ToolContext, provider_id: str, model_id: str,
) -> dict[str, Any] | None:
    """A step stopped at the owner's cloud disclosure boundary, and nothing of theirs was sent.

    A preview this caller cannot show (only the chat page answers one while its turn waits) is the
    turn's answer: it says where the preview is, and the served door returns the preview as pending.
    Any other stop (the owner chose not to send, or a local model instead, or the chat's privacy
    could not be checked) is the normal pipeline's to word: its own request meets the same boundary,
    which stays closed for the rest of this turn, so it sends nothing either.
    """
    context["clean_local_loop_route"] = "disclosure_stopped"
    _clear_evidence(session_id)
    if stop.kind != "DisclosurePreviewNeeded" or not stop.message:
        return None
    _record_observations(context, ctx.receipts)
    _record_on_ledger(context, ctx.receipts)
    context["tool_receipts"] = list(context.get("tool_receipts") or []) + ctx.receipts
    _emit_tool_events(agent, context, ctx.receipts)
    result = agent._fast_path_result(
        session_id=session_id,
        user_input=effective_input,
        response=stop.message,
        confidence=0.8,
        source_context=context,
        reason=REASON,
    )
    result["model_execution"] = {
        "source": REASON,
        "used_model": stop.model_calls > 0,
        "provider_id": provider_id,
        "model_id": model_id,
        "model_calls": stop.model_calls,
        "stopped": "disclosure_preview_needed",
    }
    result["model_selected"] = model_id
    result["fast_path_hit"] = False
    result["tool_receipts"] = list(ctx.receipts)
    return result


def _settle_change(
    agent: Any, *, text: str, effective_input: str, session_id: str, context: dict[str, Any],
    browser_turn: bool = False,
) -> dict[str, Any] | None:
    """The owner's answer to a change card ("yes", "no"), or "undo" after one: no model, no new plan.

    Only with the changes flag on, only on the owner's own local turn (never a browser turn), and
    only a bare reply counts. A card answers the very next turn and nothing later: any other turn
    ends it, so a "yes" meant for something else never applies it. "undo" right after a change puts
    it back; after other turns it asks first, and only the next turn's "yes" puts it back."""
    if not session_id or not route.changes_enabled():
        return None
    from core.clean_loop import changes
    from core.clean_loop.tools import OutsideHome, home_dir

    verdict = route.change_reply(text)
    if browser_turn or route._owner_context_blocks(context, session_id) or route.is_red(text):
        changes.forget_session_turn(session_id)
        return None
    undo_asked = changes.take_undo_asked(session_id) if verdict in {"yes", "no"} else None
    fresh_done = changes.last_done(session_id)
    fresh = fresh_done is not None and fresh_done.fresh
    if verdict not in {"yes", "no"}:
        changes.forget_session_turn(session_id)

    def _ctx() -> ToolContext | None:
        try:
            return ToolContext(home=home_dir(), source_context=context, task_id=str(context.get("turn_id") or ""),
                               withdraw_pending_approvals=True)
        except OutsideHome:
            return None

    def _put_back(done: Any) -> dict[str, Any] | None:
        ctx = _ctx()
        if ctx is None:
            return None
        seen = len(done.direct)
        problems = changes.undo(done, _boundary_call(ctx))
        _note_direct(ctx, done.direct[seen:])
        answer = "Put back: everything is where it was before." if not problems else (
            "I put back what I could. " + " ".join(f"{p}." for p in problems[:5])
            + ' Say "undo" again once that is sorted, and I will try the rest.'
        )
        return _settled(agent, context, session_id, effective_input, answer, ctx.receipts, "change_undone")

    if undo_asked is not None:
        if verdict == "no":
            return _settled(agent, context, session_id, effective_input, "Okay, I left it as it is.", [], "undo_declined")
        return _put_back(undo_asked)
    if verdict in {"yes", "no"} and changes.has_pending(session_id):
        plan = changes.take_pending(session_id)
        if plan is None:
            return None
        if verdict == "no":
            return _settled(agent, context, session_id, effective_input, "Okay, I left everything as it was.", [], "change_declined")
        ctx = _ctx()
        if ctx is None:
            return None
        try:
            done = changes.apply(plan, _boundary_call(ctx))
        except changes.NeedsPermission as exc:
            _note_direct(ctx, getattr(exc, "direct", []))
            # Keep the card: after switching the setting, the owner's next yes applies it.
            changes.remember_pending(session_id, plan)
            return _settled(agent, context, session_id, effective_input, f"I didn't change anything: {exc}.", ctx.receipts, "change_needs_permission")
        except changes.ChangeRefused as exc:
            _note_direct(ctx, getattr(exc, "direct", []))
            left = list(getattr(exc, "left", []) or [])
            if left:
                # Part of it is still out: keep it as a change "undo" can finish.
                changes.remember_done(session_id, changes.Done(plan=plan, inverse=left, matches_preview=False,
                                                               direct=list(getattr(exc, "direct", []))))
                answer = f"Not all of it went back: {exc}. Say \"undo\" to try the rest again."
                return _settled(agent, context, session_id, effective_input, answer, ctx.receipts, "change_partly_back")
            return _settled(agent, context, session_id, effective_input, f"I didn't change anything: {exc}", ctx.receipts, "change_refused")
        changes.remember_done(session_id, done)
        count = len(plan.ops)
        if done.matches_preview:
            answer = f"Done: {count} change{'s' if count != 1 else ''}, exactly as shown. Say \"undo\" to put it all back."
        else:
            answer = (f"Done: {count} change{'s' if count != 1 else ''}. The result differs a little from what I showed "
                      "you, so please check the folder. Say \"undo\" to put it all back.")
        return _settled(agent, context, session_id, effective_input, answer, ctx.receipts, "change_applied")
    if verdict == "undo":
        done = fresh_done
        if done is None:
            return None
        if not fresh:
            changes.ask_undo(session_id, done)
            first = done.plan.lines[0] if done.plan.lines else "the last change"
            count = len(done.plan.ops)
            answer = (f"The last change I made was {count} step{'s' if count != 1 else ''}, starting with \"{first}\". "
                      "Put all of it back? Say yes to undo it.")
            return _settled(agent, context, session_id, effective_input, answer, [], "undo_confirm")
        return _put_back(done)
    return None


def _note_direct(ctx: ToolContext, direct: list[str]) -> None:
    """Removals the change made itself (an empty folder it created, a file it wrote, unedited) are
    receipts like any other step, so the turn's record says exactly what was taken away."""
    for line in direct or []:
        ctx.receipts.append(
            {
                "tool_name": "clean_loop.change_put_back",
                "mode": "tool_executed",
                "status": "executed",
                "execution": {"executed": True, "ok": True, "status": "executed"},
                "lane": REASON,
                "response_preview": str(line),
            }
        )


def _boundary_call(ctx: ToolContext):
    from core.clean_loop.tools import _call

    def call(intent: str, arguments: dict[str, Any]):
        return _call(ctx, intent, arguments)

    return call


def _settled(
    agent: Any, context: dict[str, Any], session_id: str, effective_input: str, answer: str,
    receipts: list[dict[str, Any]], how: str,
) -> dict[str, Any]:
    context["clean_local_loop_route"] = how
    _record_observations(context, receipts)
    context["tool_receipts"] = list(context.get("tool_receipts") or []) + list(receipts)
    _emit_tool_events(agent, context, receipts)
    result = agent._fast_path_result(
        session_id=session_id, user_input=effective_input, response=answer, confidence=0.95,
        source_context=context, reason=REASON,
    )
    result["tool_receipts"] = list(receipts)
    result[REASON] = {"lane": REASON, "settled": how, "model_calls": 0}
    route.note_clean_turn(session_id, effective_input)
    return result


__all__ = [
    "FALLBACK_ANSWERED", "FALLBACK_NOT_FOUND", "FALLBACK_STOOD", "FALLBACK_WITHHELD", "REASON", "LoopLook", "TurnFallback", "fallback_answer",
    "maybe_answer", "not_found_reply", "turn_scope",
]
