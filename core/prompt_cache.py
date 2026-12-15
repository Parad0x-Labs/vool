"""
core/prompt_cache.py
====================
Explicit prompt-cache breakpoints for the routes that need them, and the money they move.

Why this exists
---------------
Providers bill a repeated request PREFIX at a discount. OpenAI, DeepSeek, Moonshot (Kimi), Grok
and Gemini 2.5 do it on their own once the prefix is stable (VOOL keeps the leading system
message stable since the per-turn segments moved behind the history, see
``core.prompt_normalizer._PER_TURN_SYSTEM_SEGMENTS``). Anthropic models do NOT: nothing is cached
unless the request marks a breakpoint with ``cache_control``, so every Claude turn VOOL sent was
billed as fresh input, the stable opening included.

A cache WRITE is not free. Anthropic bills the tokens it writes at 1.25x the input rate (5-minute
TTL) and the tokens it later reads at 0.1x. A breakpoint whose prefix changes every turn is
therefore a pure 25% surcharge, and the money law (nothing bypasses VOOL's wallet, caps, approval
or receipts) means the reservation has to hold that worst case before the call is sent. This
module owns both halves, so the wire and the wallet cannot disagree:

* :func:`cache_breakpoint_plan` decides, from the lane and the model alone, whether a request will
  carry breakpoints and at which write multiplier;
* :func:`apply_cache_breakpoints` marks the final OpenAI-shaped messages accordingly;
* :func:`cache_write_prompt_tokens` reads what the provider says it wrote, across dialects.

Scope
-----
Two routes carry explicit breakpoints:

* The first-party Claude API (a lane whose recorded protocol is the Messages dialect,
  ``core.anthropic_messages_protocol``) with a ``claude-`` model. ON by default, no flag: the
  Messages API takes ``cache_control`` on a ``system`` text block, and the encoder there carries the
  marker this module puts on the leading system message onto that block. Before this, the Claude
  key got no cache reads at all (measured: 2.90M input tokens over 250 tasks, all at full price).
* The OpenRouter lane with an ``anthropic/`` model: OpenRouter documents ``cache_control`` on
  content parts for those models and passes it through. Behind the ``prompt_cache_breakpoints``
  runtime flag, OFF by default (enable with ``VOOL_PROMPT_CACHE_BREAKPOINTS=1``).

Every other lane carries nothing: the automatic providers need nothing on the wire.

Why on by default for the Claude key (Anthropic's prompt-caching documentation, read 2026-12-09):

* a prefix shorter than the model's minimum is "processed without caching, and no error is
  returned": both cache usage counts are 0, so an ignored breakpoint writes nothing and costs
  nothing. Minimums: 512 tokens on Claude Haiku 5.5, Sonnet 5.5, Opus 5.5, Opus 5, Fable 5.x;
  1,024 on Opus 4.8, Sonnet 5, Sonnet 4.6; 2,048 on Opus 4.7; 4,096 on Opus 4.6, Opus 4.5,
  Haiku 4.5;
* a 5-minute write costs 1.25x the input price and a read 0.1x (0.05x on Opus 5.5 and Sonnet
  5.5, 0.025x on Fable 5.1/5.2), so one reuse inside five minutes pays the write back
  (1.25 + 0.1 < 2);
* the reservation holds the write price for every bare ``claude-`` model before the call
  (:func:`reservation_cache_plan`), and settlement prices the write from the
  ``cache_creation_input_tokens`` the response reports, or, for a call the adapter recorded as
  marked (:func:`record_cache_breakpoints`), the whole prompt when it reports none.

The breakpoint covers ``tools`` and the stable system text (render order is tools, system,
messages), at most one of the four breakpoints a request may carry. The Messages API folds every
system message into its one ``system`` field, so the encoder sends that field as two blocks: the
marked stable lead, then everything else (the per-turn segments, any instruction). A reported cache
read is still settled at the full input rate (an upper bound of the bill), as before this route
was marked.

Placement
---------
One breakpoint, at the end of the leading system message: tools and the stable system text are
cached, the history is not. (A history breakpoint was tried and removed: when a route folds every
system message into one top-level block, it writes every turn and never reads.)

On the Claude API the breakpoint is placed on the whole request prefix
(:func:`apply_prefix_breakpoint`): a request without a stable leading system message (the one-message
side calls: judges, the memory tool lane, recall) is marked on its last tool definition, a leading
system message that opens with per-turn text is never marked, and a prefix under the minimum is not
marked at all.

Billing facts
-------------
Settlement never asks today's flag what a past call did. It prices a cache write from what the
provider reported, and holds the worst case when a markable model's response reports no write
count (:func:`cache_write_surcharge_tokens`).
"""
from __future__ import annotations

import copy
import json
import os
from dataclasses import dataclass
from typing import Any

#: Anthropic's 5-minute-TTL write price as a multiple of the input price.
ANTHROPIC_CACHE_WRITE_MULTIPLIER = 1.25

_EPHEMERAL = {"type": "ephemeral"}


@dataclass(frozen=True)
class CachePlan:
    """Whether a request carries explicit breakpoints, and what that may cost."""

    enabled: bool
    reason: str
    write_multiplier: float = 1.0
    #: The route carries ``cache_control`` on a tool definition too (the Messages API does), so the
    #: breakpoint is placed on the whole request prefix (:func:`apply_prefix_breakpoint`), not on the
    #: messages alone.
    marks_request_prefix: bool = False


def _is_anthropic_model(model_id: str) -> bool:
    model = str(model_id or "").strip().lower()
    return model.startswith("anthropic/") or model.startswith("~anthropic/")


def _is_native_claude_model(model_id: str) -> bool:
    """A model id as the first-party Claude API names it (``claude-...``), no route prefix."""
    return str(model_id or "").strip().lower().startswith("claude")


def cache_breakpoint_plan(
    *,
    openrouter_lane: bool,
    model_id: str,
    local_runtime: bool = False,
    messages_dialect: bool = False,
) -> CachePlan:
    """Decide whether this call gets explicit breakpoints. Pure: no network, no catalog read.

    ``messages_dialect`` is the lane's recorded protocol (the first-party Claude API). That route
    is marked for every ``claude-`` model whatever the flag says; every other route is decided
    exactly as before it existed.

    The same answer feeds the wire (:func:`apply_cache_breakpoints`) and the reservation
    (``core.paid_call_reservation``), so a call that may write the cache is always reserved at the
    write price.

    The flag is read when the call is made. Settlement does not read it again: it prices from what
    the provider reported (:func:`cache_write_surcharge_tokens`), so flipping the flag between
    reserve and settle cannot change what a past call is charged.
    """
    from core.runtime_flags import flag_enabled

    if messages_dialect and not local_runtime and _is_native_claude_model(model_id):
        return CachePlan(True, "claude_messages_api", ANTHROPIC_CACHE_WRITE_MULTIPLIER, marks_request_prefix=True)
    if not flag_enabled("prompt_cache_breakpoints"):
        return CachePlan(False, "flag_off")
    if local_runtime:
        return CachePlan(False, "local_runtime")
    if not openrouter_lane:
        return CachePlan(False, "route_without_cache_control")
    if not _is_anthropic_model(model_id):
        return CachePlan(False, "model_caches_automatically_or_not_at_all")
    return CachePlan(True, "anthropic_on_openrouter", ANTHROPIC_CACHE_WRITE_MULTIPLIER)


def reservation_cache_plan(model_id: str) -> CachePlan:
    """The plan a RESERVATION holds: any lane that could mark this model, so never less than the wire.

    The adapter decides the wire from the manifest (OpenRouter lane or an ``openrouter.ai`` base
    URL); the reservation only sees a provider string, which cannot always tell those routes
    apart. Holding the write price for every route of a markable model keeps the reservation at or
    above what the call can cost.

    A bare ``claude-`` id is the first-party Claude API's naming, whose lane is always marked, so
    it is held at the write price whatever the flag says and whichever provider string carries it.
    """
    native = cache_breakpoint_plan(openrouter_lane=False, model_id=model_id, messages_dialect=True)
    if native.enabled:
        return native
    return cache_breakpoint_plan(openrouter_lane=True, model_id=model_id)


def _marked_parts(content: Any) -> list[dict[str, Any]] | None:
    """The content as text parts with a breakpoint on the last text part, or None if not markable."""
    if isinstance(content, str):
        if not content.strip():
            return None
        return [{"type": "text", "text": content, "cache_control": dict(_EPHEMERAL)}]
    if isinstance(content, list) and content:
        parts = [dict(part) if isinstance(part, dict) else part for part in content]
        for index in range(len(parts) - 1, -1, -1):
            part = parts[index]
            if isinstance(part, dict) and part.get("type") == "text" and str(part.get("text") or "").strip():
                part["cache_control"] = dict(_EPHEMERAL)
                return parts
    return None


#: The cheapest prefix a Claude model caches (Haiku 5.5). A breakpoint under it is ignored by the provider.
MIN_CACHEABLE_TOKENS = 512
#: Characters per token used to decide whether a prefix reaches the minimum. Measured on the logged
#: Haiku requests (prompt tokens against characters): 3.0 to 3.4, so 3.0 never over-counts.
_CHARS_PER_TOKEN_FLOOR = 3.0


def _message_text(message: Any) -> str:
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
    return ""


def _per_turn_system_text(text: str) -> bool:
    """Whether a system text opens with what changes every turn: the per-turn context header, or a
    retrieved-records capsule (the grounding preamble excepted, which is the same every turn)."""
    from core.internal_message_schema import TURN_DIRECTIVES_HEADER

    if text.startswith(TURN_DIRECTIVES_HEADER):
        return True
    return text.startswith("<retrieved_context>") and not text.startswith(
        "<retrieved_context>\nGrounding observations for this turn."
    )


def stable_lead_run_end(messages: list[dict[str, Any]]) -> int | None:
    """Index of the last message of the stable leading run, or None when the run is too short to cache.

    The run is the unbroken stretch of system messages at the front that say the same thing every turn:
    everything up to the first message that opens with the per-turn context header, a retrieved-records
    capsule, or any non-system message. A run under the provider's minimum (512 tokens, counted at
    3 characters per token so it is never over-counted) is not marked: the provider would ignore the
    marker, and marking a prefix too short to be cached buys nothing.
    """
    end = -1
    chars = 0
    for index, message in enumerate(messages):
        if not isinstance(message, dict) or str(message.get("role") or "").lower() != "system":
            break
        text = _message_text(message)
        if _per_turn_system_text(text):
            break
        end = index
        chars += len(text)
    if end < 0 or chars / _CHARS_PER_TOKEN_FLOOR < MIN_CACHEABLE_TOKENS:
        return None
    return end


def _mark_last_prior_user_if_static_system(messages: list[dict[str, Any]]) -> int:
    """Opt-in multi-step history breakpoint for pure-static-system requests
    (enabled only when ``VOOL_PROMPT_CACHE_STATIC_HISTORY=1``). Default OFF until measured live."""
    if str(os.environ.get("VOOL_PROMPT_CACHE_STATIC_HISTORY") or "").strip().lower() not in {"1", "true", "yes", "on"}:
        return 0
    if len(messages) < 3:
        return 0
    if any(
        isinstance(m, dict) and str(m.get("role") or "").strip().lower() in {"system", "developer"}
        for m in messages[1:]
    ):
        return 0
    for idx in range(len(messages) - 2, 0, -1):
        msg = messages[idx]
        if not isinstance(msg, dict) or str(msg.get("role") or "").strip().lower() != "user":
            continue
        parts = _marked_parts(msg.get("content"))
        if parts is not None:
            msg["content"] = parts
            return 1
    return 0


def apply_cache_breakpoints(messages: list[dict[str, Any]], plan: CachePlan) -> tuple[list[dict[str, Any]], int]:
    """Return (messages with breakpoints, breakpoints placed). The input list is never mutated.

    Only ``cache_control`` is added and string content becomes one text part: the text the model
    reads is byte-identical. A plan that is not enabled returns the messages untouched.

    Default placement is the end of the leading system message. With ``prompt_cache_lead_run_marker``
    on, it is the end of the stable leading run (:func:`stable_lead_run_end`) instead, and nothing is
    marked when that run is under the provider's minimum.
    """
    if not plan.enabled or not messages:
        return messages, 0
    from core.experiment_switches import switch_enabled

    if switch_enabled("prompt_cache_lead_run_marker"):
        target = stable_lead_run_end(messages)
        if target is None:
            return messages, 0
        marked = copy.deepcopy(messages)
        parts = _marked_parts(marked[target].get("content"))
        if parts is None:
            return messages, 0
        marked[target]["content"] = parts
        return marked, 1
    marked = copy.deepcopy(messages)
    placed = 0
    first = marked[0]
    if isinstance(first, dict) and first.get("role") == "system":
        first_text = _message_text(first)
        if first_text.strip() and not _per_turn_system_text(first_text):
            parts = _marked_parts(first.get("content"))
            if parts is not None:
                first["content"] = parts
                placed += 1
                placed += _mark_last_prior_user_if_static_system(marked)
    return (marked, placed) if placed else (messages, 0)


def _tool_definition_chars(tools: Any) -> int:
    """Characters of the tool definitions as the model reads them: name, description, parameters."""
    total = 0
    for tool in tools if isinstance(tools, list) else ():
        definition = tool.get("function", tool) if isinstance(tool, dict) else None
        if isinstance(definition, dict):
            total += len(str(definition.get("name") or "")) + len(str(definition.get("description") or ""))
            total += len(json.dumps(definition.get("parameters") or {}, ensure_ascii=False, separators=(",", ":")))
    return total


def apply_prefix_breakpoint(
    messages: list[dict[str, Any]], tools: Any, plan: CachePlan
) -> tuple[list[dict[str, Any]], Any, int]:
    """(messages, tools, breakpoints placed) for a route that marks the whole request prefix.

    The provider renders ``tools``, then ``system``, then the messages, and caches everything up to a
    breakpoint. The stable prefix is the tool definitions plus the leading system message, unless
    that message opens with per-turn text (then the tools alone). One breakpoint goes at its end:

    * on the leading system message when it is stable (the encoder sends it as the marked lead
      block, everything after it outside the cached block), as this route always did;
    * otherwise on the last tool definition, when the definitions reach :data:`MIN_CACHEABLE_TOKENS`
      (counted at 3 characters per token, so never over-counted; the tool-use preamble the provider
      adds is not counted either). Under it the provider would ignore the marker;
    * nowhere else: a leading system message that opens with per-turn text is never marked (a
      prefix that changes every call writes every call and is never read).

    How many messages follow does not matter: a one-message side call with the same tools on every
    call reads them back like a long chat does. Nothing is kept between calls; a prefix written once
    and never read again costs the 0.25x write premium on that prefix, which one read within the
    cache lifetime pays back, and the reservation holds that write either way.

    Only ``cache_control`` is added: the inputs are never mutated, and an unmarked result returns
    the same objects.
    """
    if not plan.enabled or not plan.marks_request_prefix or not messages:
        return messages, tools, 0
    first = messages[0]
    lead_text = ""
    if isinstance(first, dict) and str(first.get("role") or "").lower() == "system":
        text = _message_text(first)
        if text.strip() and not _per_turn_system_text(text):
            lead_text = text
    tool_list = tools if isinstance(tools, list) and tools else []
    if lead_text:
        parts = _marked_parts(first.get("content"))
        if parts is not None:
            marked = copy.deepcopy(messages)
            marked[0]["content"] = parts
            placed = 1 + _mark_last_prior_user_if_static_system(marked)
            return marked, tools, placed
    if not tool_list or not isinstance(tool_list[-1], dict):
        return messages, tools, 0
    if _tool_definition_chars(tool_list) / _CHARS_PER_TOKEN_FLOOR < MIN_CACHEABLE_TOKENS:
        return messages, tools, 0
    marked_tools = [dict(tool) if isinstance(tool, dict) else tool for tool in tool_list]
    marked_tools[-1]["cache_control"] = dict(_EPHEMERAL)
    return messages, marked_tools, 1


#: A text part as a breakpoint leaves it: Anthropic/OpenRouter ``cache_control``, or OpenAI's own
#: ``prompt_cache_breakpoint`` (:func:`apply_openai_cache_breakpoints`).
_MARKED_TEXT_PART_KEYS = ({"type", "text", "cache_control"}, {"type", "text", "prompt_cache_breakpoint"})


def unmarked_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The messages as they were before :func:`apply_cache_breakpoints` marked them.

    A message whose content is one text part carrying ``cache_control`` goes back to a plain string.
    Every other message is returned as it is, so a request without markers comes back unchanged (the
    same list object). The evidence seal digests the request as the model reads it, and a marker
    changes how the content is written, not what it says.
    """
    changed = False
    out: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None
        if (
            isinstance(content, list)
            and len(content) == 1
            and isinstance(content[0], dict)
            and content[0].get("type") == "text"
            and set(content[0]) in _MARKED_TEXT_PART_KEYS
        ):
            restored = dict(message)
            restored["content"] = content[0]["text"]
            out.append(restored)
            changed = True
        else:
            out.append(message)
    return out if changed else messages


# --- OpenAI models that cache only at breakpoints (GPT-5.6 and later) -----------------------------
#
# On the direct OpenAI lane and the OpenRouter lane.
#
# OpenAI's prompt caching (developers.openai.com/api/docs/guides/prompt-caching, read 2026-12-09)
# works two ways:
#
# * Models before GPT-5.6 reuse any identical request prefix of 1,024 tokens or more, in 128-token
#   steps. VOOL's layout already keeps the tools and the leading system text identical, so those
#   models need nothing on the wire.
# * GPT-5.6 and later reuse a prefix only where a cache entry was WRITTEN, and an entry is written
#   only at a breakpoint. With no marker the request has one implicit breakpoint, at the end of its
#   latest eligible message (in VOOL's requests, the final user message, i.e. the whole prompt).
#   A later request reads only if one of its own eligible message endings (or explicit breakpoints)
#   is exactly an earlier write. Every write is billed at 1.25x the input rate.
#
# VOOL rebuilds every request: the per-turn context sits after the history and is replaced on the
# next turn, and a tool round's observations are re-rendered into a message that sits before the
# current request. So no request's end is ever a prefix of the next one: every call wrote its whole
# prompt at 1.25x and none read anything back.
#
# It marks (at most three; OpenAI writes the latest three explicit breakpoints beside the implicit
# one) text that stays the same on later calls, so the next call finds a written entry there:
#
# 1. the end of the leading system message (the same opening on every call of every turn, with the
#    tools in front of it);
# 2. the last two user messages before the final message: in a chat, the last history question
#    (reused by the next turn, whose history extends this one's) and the turn's evidence message
#    (reused by every later call of the same turn: the tool rounds, the answer, a repair).
#
# Only ``cache_control``/``prompt_cache_breakpoint`` is added and a string content becomes one text
# part: the text the model reads is byte-identical, and the evidence seal reads the request without
# the markers (:func:`unmarked_messages`). A message whose content is not a plain
# string is never marked.
#
# Cost: a GPT-5.6+ request already writes its whole prompt at the write rate through the implicit
# breakpoint, and a token is billed at one rate (uncached, cached or written), so a marker adds no
# write cost; what it adds is reads.
#
# Only an OpenAI model whose price row publishes a cache-write price above its input rate
# (``core.model_pricing.explicit_cache_breakpoints_supported``):
#
# * the direct OpenAI lane (``api.openai.com``): ``prompt_cache_breakpoint`` on the text part, as the
#   Chat Completions reference documents it;
# * the OpenRouter lane with an ``openai/`` model: ``cache_control`` on the text part, which OpenRouter
#   documents translating to a ``prompt_cache_breakpoint`` for OpenAI models that support it.
#
# Every other lane and model (local runtimes, a custom endpoint, GLM, DeepSeek, Groq, Gemini, Claude,
# an OpenAI model before GPT-5.6, a model whose price is not known) is sent exactly what it was sent
# before.

#: OpenAI writes the latest three explicit breakpoints beside its implicit one.
OPENAI_MAX_BREAKPOINTS = 3

OPENAI_ROUTE_DIRECT = "openai_direct"
OPENAI_ROUTE_OPENROUTER = "openrouter"

_OPENAI_MARKERS: dict[str, tuple[str, dict[str, str]]] = {
    OPENAI_ROUTE_DIRECT: ("prompt_cache_breakpoint", {"mode": "explicit"}),
    OPENAI_ROUTE_OPENROUTER: ("cache_control", {"type": "ephemeral"}),
}


@dataclass(frozen=True)
class OpenAICachePlan:
    enabled: bool
    reason: str
    route: str = ""


def openai_cache_plan(
    *, provider_slot: str, model_id: str, openrouter_lane: bool, local_runtime: bool = False
) -> OpenAICachePlan:
    """Whether this call carries breakpoints and which marker it uses. Pure apart from a cache-only
    price lookup: no network."""
    if local_runtime:
        return OpenAICachePlan(False, "local_runtime")
    if openrouter_lane:
        route, provider = OPENAI_ROUTE_OPENROUTER, "openrouter"
    elif str(provider_slot or "") == "openai":
        route, provider = OPENAI_ROUTE_DIRECT, "openai"
    else:
        return OpenAICachePlan(False, "route_without_openai_breakpoints")
    from core.model_pricing import explicit_cache_breakpoints_supported

    if not explicit_cache_breakpoints_supported(provider, model_id):
        return OpenAICachePlan(False, "model_caches_prefixes_or_price_unknown")
    return OpenAICachePlan(True, "openai_breakpoint_caching", route)


def _openai_role(message: Any) -> str:
    return str(message.get("role") or "").strip().lower() if isinstance(message, dict) else ""


def _openai_markable(message: Any) -> bool:
    return isinstance(message, dict) and isinstance(message.get("content"), str) and bool(message["content"].strip())


def openai_breakpoint_targets(messages: list[dict[str, Any]]) -> list[int]:
    """Indexes to mark, in request order, at most :data:`OPENAI_MAX_BREAKPOINTS`.

    The leading system message (the same on every call; with the tools in front of it), then the
    last user messages before the final message. Under the provider's minimum prefix nothing is
    written, and that costs nothing.
    """
    if len(messages) < 2:
        return []
    targets: list[int] = []
    if _openai_role(messages[0]) == "system" and _openai_markable(messages[0]):
        targets.append(0)
    users = [
        index
        for index in range(1, len(messages) - 1)
        if _openai_role(messages[index]) == "user" and _openai_markable(messages[index])
    ]
    room = OPENAI_MAX_BREAKPOINTS - len(targets)
    targets.extend(users[-room:] if room > 0 and users else [])
    return targets


def apply_openai_cache_breakpoints(
    messages: list[dict[str, Any]], plan: OpenAICachePlan
) -> tuple[list[dict[str, Any]], int]:
    """(messages with breakpoints, breakpoints placed). The input list is never mutated; a plan
    that is not enabled returns the same list object."""
    if not plan.enabled or not messages:
        return messages, 0
    key, value = _OPENAI_MARKERS[plan.route]
    targets = openai_breakpoint_targets(messages)
    if not targets:
        return messages, 0
    marked = copy.deepcopy(messages)
    for index in targets:
        marked[index]["content"] = [{"type": "text", "text": marked[index]["content"], key: dict(value)}]
    return marked, len(targets)


def _nonnegative_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return None
    return int(value)


def cache_write_prompt_tokens(usage: Any) -> int | None:
    """Prompt tokens the provider says it WROTE to its cache, or None when it reported none.

    OpenRouter says ``prompt_tokens_details.cache_write_tokens``; Anthropic's native usage says
    ``cache_creation_input_tokens``. A reported 0 is a real zero; an absent field stays unknown,
    never an assumed zero.
    """
    try:
        block = dict(usage or {})
    except Exception:
        return None
    details = block.get("prompt_tokens_details")
    candidates = (
        details.get("cache_write_tokens") if isinstance(details, dict) else None,
        block.get("cache_creation_input_tokens"),
    )
    for value in candidates:
        parsed = _nonnegative_int(value)
        if parsed is not None:
            return parsed
    return None


def bills_cache_writes_at_premium(model_id: str) -> bool:
    """Anthropic bills the prompt tokens it writes to its cache above the input rate, on every route."""
    model = str(model_id or "").strip().lower().lstrip("~")
    return model.startswith("anthropic/") or model.startswith("claude")


#: The usage key on which the adapter records how many breakpoints the request carried. It is a
#: fact of the call, made when the call is sent, so settlement can tell a marked call whose
#: response left out its write count (charged the worst case) from a call that never carried one.
CACHE_BREAKPOINTS_SENT_KEY = "vool_cache_breakpoints_sent"


def count_cache_breakpoints(messages: Any) -> int:
    """How many ``cache_control`` markers the OpenAI-shaped messages carry."""
    count = 0
    for message in messages if isinstance(messages, list) else ():
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, list):
            count += sum(1 for part in content if isinstance(part, dict) and "cache_control" in part)
    return count


def count_tool_cache_breakpoints(tools: Any) -> int:
    """How many tool definitions carry ``cache_control``."""
    return sum(1 for tool in tools if isinstance(tool, dict) and "cache_control" in tool) if isinstance(tools, list) else 0


def record_cache_breakpoints(usage: Any, messages: Any, tools: Any = None) -> dict[str, Any]:
    """``usage`` with the breakpoints the request carried recorded on it, when it carried any.

    Called by the adapter on the Claude API route, where the payload it sent is at hand. A request
    without a marker, or a response that reported no usage at all, gets its usage back unchanged:
    an empty usage stays empty, so a missing report is still read as missing."""
    block = dict(usage or {})
    sent = count_cache_breakpoints(messages) + count_tool_cache_breakpoints(tools)
    if sent and block:
        block[CACHE_BREAKPOINTS_SENT_KEY] = sent
    return block


def _breakpoints_recorded(usage: Any) -> bool:
    try:
        value = dict(usage or {}).get(CACHE_BREAKPOINTS_SENT_KEY)
    except Exception:
        return False
    return _nonnegative_int(value) not in (None, 0)


def cache_write_surcharge_tokens(usage: Any, *, model_id: str, prompt_tokens: int) -> int:
    """Prompt tokens a settlement must price at the cache-write rate, from facts that cannot change.

    Never from the flag as it stands at settlement: a past call is charged for what happened.

    * The provider reported what it wrote: those tokens, for a model billed a write premium. A
      reported write is billed whatever VOOL's flag says now, and a reported 0 is a real zero.
    * Nothing reported, for a model VOOL can mark on OpenRouter (``anthropic/``): every prompt
      token, the worst case. Whether that call carried a breakpoint is not known here, and an
      unknown write is a liability.
    * Nothing reported, for a call the adapter recorded as carrying a breakpoint
      (:data:`CACHE_BREAKPOINTS_SENT_KEY`, set on the Claude API route): every prompt token too.
    * Anything else: no surcharge.
    """
    tokens = max(0, int(prompt_tokens))
    if tokens <= 0 or not bills_cache_writes_at_premium(model_id):
        return 0
    written = cache_write_prompt_tokens(usage)
    if written is not None:
        return min(written, tokens)
    if _is_anthropic_model(model_id) or _breakpoints_recorded(usage):
        return tokens
    return 0


__all__ = [
    "ANTHROPIC_CACHE_WRITE_MULTIPLIER",
    "CACHE_BREAKPOINTS_SENT_KEY",
    "MIN_CACHEABLE_TOKENS",
    "CachePlan",
    "apply_cache_breakpoints",
    "apply_prefix_breakpoint",
    "bills_cache_writes_at_premium",
    "cache_breakpoint_plan",
    "cache_write_prompt_tokens",
    "cache_write_surcharge_tokens",
    "count_cache_breakpoints",
    "count_tool_cache_breakpoints",
    "record_cache_breakpoints",
    "reservation_cache_plan",
    "stable_lead_run_end",
    "unmarked_messages",
]
