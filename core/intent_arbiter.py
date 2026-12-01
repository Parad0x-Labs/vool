"""Constrained intent arbiter: a real model tie-break for ambiguous routing — never free-form.

Keyword routing fails in two known ways: two families both claim one message (the "check Token
hunter folder on this machine" specs-hijack) and no family claims a message that clearly wants
a tool ("fint the oken hunter folder" — typo'd verb). Priority order guesses; this asks the
local model instead. Crucially it is a MULTIPLE-CHOICE question, not free-form tool calling:
small local models are unreliable at emitting arbitrary tool JSON (the original reason the
fast-paths exist) but are solid at picking one option from a short menu and copying out one
argument. The arbiter picks the family; the deterministic tools still produce the answer —
understanding chooses the route, scripts never invent the data.

Fail-open by design: flag off, model down, timeout, or unparseable output all return None and
dispatch proceeds exactly as it does today. The arbiter can therefore only ever improve a turn
that was already ambiguous — it cannot break an unambiguous one (those never reach it).
"""
from __future__ import annotations

import json
import os
import re
import threading
import uuid
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass

from core.agent_runtime.intent_claims import (
    FAMILY_DISK_USAGE,
    FAMILY_FIND_FILE,
    FAMILY_FIND_FOLDER,
    FAMILY_FOLDER_OVERVIEW,
    FAMILY_HOST_STATE,
    FAMILY_IMAGE_GENERATION,
    FAMILY_LIST_DIRECTORY,
    FAMILY_LIST_PROCESSES,
    FAMILY_MACHINE_SPECS,
    FAMILY_READ_FILE,
    IntentClaim,
)
from core.disclosure.direct import (
    local_metadata_options,
    received_headers,
    refuse_redirected_metadata,
    request_options,
)
from core.prompt_debug import dump_outbound_prompt
from core.provider_invocation_gateway import seal_direct_provider_invocation
from core.runtime_provider_defaults import ollama_direct_residency_fields, ollama_direct_runner_options

_FLAG_ENV = "VOOL_INTENT_ARBITER"
_MODEL_ENV = "VOOL_ARBITER_MODEL"


def _ollama_chat_url() -> str:
    """The chat endpoint through the runtime's ONE Ollama resolution; an explicit
    VOOL_OLLAMA_CHAT_URL still wins, as the launcher contract promises."""
    from core.ollama_endpoint import ollama_api_url

    return os.environ.get("VOOL_OLLAMA_CHAT_URL") or ollama_api_url("/api/chat")


# Read window must survive a COLD LOAD of the tiny model: measured ~8.6s to load qwen3:0.6b on a
# RAM-loaded 24GB box (300ms once resident; ~4s when queued behind a generation). 15s covers the
# worst case; keep_alive + the boot prewarm mean only the first arbitration after a long idle ever
# pays it, and the model lane the turn would otherwise take queues on the same Ollama anyway.
_TIMEOUT_S = float(os.environ.get("VOOL_ARBITER_TIMEOUT_S", "15.0") or 15.0)
_ARG_MAX = 80

CHOICE_CHAT = "chat"

# The menu the model picks from. Descriptions are written for a small model: short, concrete,
# one clear discriminator each. Only read-only intents are ever offered.
_MENU: dict[str, str] = {
    FAMILY_FIND_FILE: "the user wants a FILE (picture, document, pdf, video) found by its name on this computer (argument = the file name)",
    FAMILY_FIND_FOLDER: "the user wants a FOLDER located by name on this computer (argument = the folder name)",
    # "like Desktop or Downloads (argument = the place)" taught the tiny model to answer "Desktop" for
    # "/Users/me/Desktop/route-planner", so a request about one subfolder listed the whole Desktop.
    # The argument is whatever the user wrote, copied exactly -- the caller prefers a path it can see
    # in the raw text anyway, so this only has to stop the model from helpfully shortening one.
    FAMILY_LIST_DIRECTORY: "the user wants the CONTENTS of a folder listed (argument = the folder path or name EXACTLY as the user wrote it, full path if they gave one)",
    FAMILY_READ_FILE: "the user wants ONE FILE read/shown (argument = the file name or path)",
    FAMILY_DISK_USAGE: "the user asks about DISK SPACE / storage left",
    FAMILY_MACHINE_SPECS: "the user asks what HARDWARE this computer has (RAM, chip, GPU, screen)",
    # The two live-state options exist because MACHINE_SPECS used to absorb them: a static spec
    # sheet was offered as the answer to "what is eating my CPU" and "what is the uptime". The
    # discriminator is now/right now vs. what the machine is made of.
    FAMILY_LIST_PROCESSES: "the user asks what is RUNNING or what is using the CPU/memory RIGHT NOW",
    FAMILY_HOST_STATE: "the user asks about UPTIME, BATTERY level, or whether this is a laptop or a desktop",
    FAMILY_FOLDER_OVERVIEW: "the user asks what the CURRENT PROJECT/workspace is about",
    FAMILY_IMAGE_GENERATION: "the user wants an IMAGE generated (argument = the image description)",
    CHOICE_CHAT: "none of these — it is normal conversation for the assistant to answer",
}

#: The lane-registry coverage capabilities whose subjects this menu reads. Every option is a folder,
#: file, disk, process, host or workspace reading, served elsewhere by the workspace lanes and the
#: machine-fact lane. The front door does not arbitrate a turn that a registered lane of any other
#: domain already covers whole: no option here can serve it, and a pick would run a machine read in
#: its place (`turn_frontdoor._registered_owner_outside_the_menu`).
MENU_COVERAGE: tuple[str, ...] = ("workspace_read", "machine_fact")


@dataclass(frozen=True)
class ArbiterDecision:
    family: str
    argument: str = ""


def arbiter_enabled(env: dict[str, str] | None = None) -> bool:
    """Default ON (proven on the live gauntlet: 3/3 correct picks on gate-eligible cases,
    fail-open on every failure, and unambiguous messages never reach it). VOOL_INTENT_ARBITER=0
    turns it off; any explicit truthy/falsy value wins over the default."""
    value = str((env or os.environ).get(_FLAG_ENV) or "").strip().lower()
    if not value:
        return True
    return value in {"1", "true", "yes", "on"}


_MODEL_CACHE: dict[str, str] = {}


def _resolve_model() -> str:
    # OPERATOR KILL-SWITCH (2026-08-29): `config/local_models_disabled` in the data dir means this
    # machine runs NO local model work at all. The arbiter loads on demand, so the boot-prewarm
    # gate alone left it free to cold-load a multi-GB model mid-turn on a memory-tight host.
    # Returning "" is the arbiter's own documented "no local model available" path: callers fall
    # back to their deterministic routing rules instead of a model call. The canonical
    # LocalModelPolicy owns the decision now — the marker file and VOOL_LOCAL_MODELS_ENABLED are
    # one switch, and it binds even an explicit _MODEL_ENV pin: disabled means no local execution,
    # not "no local execution unless asked".
    if _local_models_disabled():
        return ""
    explicit = str(os.environ.get(_MODEL_ENV) or "").strip()
    if explicit:
        return explicit
    cached = _MODEL_CACHE.get("model")
    if cached is not None:
        return cached
    # ALWAYS the smallest capable tag, never "whatever is loaded": the live drive proved that a
    # resident 14b (loaded for the main lane) blows the arbiter's timeout, while a cold 0.6b loads
    # in ~1s and answers a multiple-choice prompt in ~300ms. Small + deterministic beats warm + big.
    try:
        import requests

        base = _ollama_chat_url().rsplit("/api/", 1)[0]
        _disclosure_metadata_url = f"{base}/api/tags"
        tags = refuse_redirected_metadata(
            requests.get(_disclosure_metadata_url, **local_metadata_options(_disclosure_metadata_url), timeout=1.5)
        ).json().get("models") or []
        names = [str(t.get("name") or "").strip() for t in tags if t.get("name")]
        pick = ""
        for preferred in ("qwen3:0.6b", "qwen3:1.7b", "qwen3:4b", "qwen3:8b"):
            if preferred in names:
                pick = preferred
                break
        if not pick and names:
            pick = names[0]
        _MODEL_CACHE["model"] = pick
        return pick
    except Exception:
        return ""


def _local_models_disabled() -> bool:
    """True when the canonical LocalModelPolicy has disabled every local-model load."""
    try:
        from core.local_model_policy import local_models_enabled

        return not local_models_enabled()
    except Exception:
        return False


def _arbiter_runner_options(model: str, role: str = "") -> dict[str, int]:
    """The sized context (and runner keys) this lane loads at, from the runtime's own authority.

    Both calls in this module post straight to Ollama rather than through the provider adapter --
    which is deliberate and documented below, but it also means the adapter's `num_ctx` stamping
    (`openai_compatible_adapter.py:906,978`) never reaches them. Ollama then loads the model at its
    NATIVE context, and the boot prewarm pins that instance for thirty minutes.

    Measured live 2026-09-09 on this 24 GiB host, `GET :11434/api/ps` while serving: `qwen3:0.6b`
    resident at **ctx=40960 / 4.99 GiB** -- as much as `qwen2.5:7b` at 4.97 GiB, for a
    classification prompt whose own output budget is 96 tokens. With `qwen3:8b` (6.10 GiB) and
    `qwen2.5:7b` also resident that is 16.06 GiB of the machine, which is the cumulative-residency
    exhaustion FINDINGS F12 measured from the other side.

    `classifier` is already `_ROLE_LIGHT` in `core.context_capsule_v2.role_fraction`, and this
    accessor already honours the documented `VOOL_OLLAMA_CONTEXT_WINDOW` override, the persisted
    hardware bucket and the model ceiling. No new sizing policy is introduced here: the lane is
    simply told to use the one that already exists.

    The thread count and GPU-layer setting come with the window, the same keys the provider
    adapter sends: Ollama reloads a resident model whose runner options change, so a lane that
    sized the window alone still reloaded the helper model on every alternation with the adapter.
    """

    # `role` is given when the model asked is not this lane's helper but one registered under another role (the
    # chat model, "general"): the call then names the runner that model is already loaded on.
    return ollama_direct_runner_options(str(model or ""), bundle_role=role or "classifier")


def _build_prompt(text: str, options: list[str]) -> str:
    lines = [
        "Route this user message. Pick EXACTLY ONE option key.",
        f'User message: "{" ".join(str(text or "").split())[:400]}"',
        "Options:",
    ]
    for key in options:
        lines.append(f'- "{key}": {_MENU[key]}')
    lines.append('Reply with ONLY this JSON, nothing else: {"choice": "<option key>", "argument": "<short argument or empty>"}')
    return "\n".join(lines)


def _candidate_options(claims: list[IntentClaim]) -> list[str]:
    families = [claim.family for claim in claims if claim.family in _MENU]
    if not families:  # near-miss: nothing claimed -> offer the full read-only menu
        families = [k for k in _MENU if k != CHOICE_CHAT]
    # de-dup preserving order, chat always offered so the model can decline
    seen: set[str] = set()
    ordered = [f for f in families if not (f in seen or seen.add(f))]
    ordered.append(CHOICE_CHAT)
    return ordered


def _claim_argument(claims: list[IntentClaim], family: str) -> str:
    for claim in claims:
        if claim.family == family and claim.argument:
            return claim.argument
    return ""


_LAST_FAILURE: dict[str, str] = {}
# Circuit breaker: on a SATURATED Ollama (a big model resident + heavy background load) even the
# tiny arbiter model can't answer inside the window. One timeout opens the breaker for a cool-off,
# so a struggling box pays the wait at most once per window — every other ambiguous turn fails
# open INSTANTLY to today's dispatch instead of stacking 15s delays.
_BREAKER: dict[str, float] = {}
_BREAKER_COOLOFF_S = float(os.environ.get("VOOL_ARBITER_COOLOFF_S", "300") or 300)
# The breaker is kept per model. One breaker for every model let a timeout of the helper tag, or of a background
# judgement queued behind a model load, silence the judge of the turn's own chat model for five minutes: on the
# installed 3dfb2f34 the tool-ask judge answered "None in 2 ms" for most of the gate after one slow call, and a
# reminder with a slip and a contact save were offered no tool (real-app gate, 2026-11-22).


def last_failure() -> str:
    """Why the most recent arbitrate() failed open ('' when it succeeded) — for the decision log."""
    return _LAST_FAILURE.get("reason", "")


def _breaker_open(model: str | None = None) -> bool:
    """Whether this model's breaker is open; with no model, whether any is."""
    import time

    now = time.monotonic()
    if model is None:
        return any(now < until for until in _BREAKER.values())
    return now < _BREAKER.get(str(model), 0.0)


def _trip_breaker(model: str = "") -> None:
    import time

    _BREAKER[str(model or "")] = time.monotonic() + _BREAKER_COOLOFF_S


def reset_breaker(model: str | None = None) -> None:
    """Test hook + successful-call reset: this model's breaker, or with no model every one."""
    if model is None:
        _BREAKER.clear()
    else:
        _BREAKER.pop(str(model), None)


def arbitrate(
    text: str,
    claims: list[IntentClaim],
    *,
    request_id: str = "",
    chat_id: str = "",
    project_id: str = "",
    context_manifest: dict[str, object] | None = None,
    source_context: dict[str, object] | None = None,
) -> ArbiterDecision | None:
    """Ask the local model to pick the family. None = fail-open (keep today's dispatch)."""
    _LAST_FAILURE["reason"] = ""
    if not arbiter_enabled():
        _LAST_FAILURE["reason"] = "disabled"
        return None
    model = _resolve_model()
    if not model:
        _LAST_FAILURE["reason"] = "no_model"
        return None
    if _breaker_open(model):
        _LAST_FAILURE["reason"] = "breaker_open"
        return None
    options = _candidate_options(claims)
    call_id = ""
    try:
        import requests

        from core.local_compute_budget import local_compute_seconds

        arbiter_payload = {
            "model": model,
            "messages": [{"role": "user", "content": _build_prompt(text, options)}],
            "stream": False,
            "format": "json",
            "think": False,
            # Keeps the tiny arbiter model resident, so only the FIRST arbitration pays a load: the one residency
            # every lane on a local model sends (core.resource_governor.serving_keep_alive). Sized, because
            # keep_alive makes this residency LAST: an unsized load pins the model at its native context for the
            # full thirty minutes (see _arbiter_runner_options).
            **ollama_direct_residency_fields(),
            "options": {
                "temperature": 0,
                "num_predict": 96,
                **_arbiter_runner_options(model),
            },
        }
        # This call posts straight to Ollama instead of going through the provider adapter, so it was
        # invisible to prompt capture -- the component that CHOOSES the route was the one thing the
        # debug lane could not show. Capture is opt-in and off by default, same as everywhere else.
        dump_outbound_prompt(
            arbiter_payload,
            lane="intent_arbiter",
            model=model,
            extra={"output_mode": "arbiter_choice", "options": list(options)},
        )
        manifest_context = dict(context_manifest or {})
        manifest_context.setdefault("chat_id", str(chat_id or ""))
        manifest_context.setdefault("project_id", str(project_id or ""))
        manifest_context.setdefault("items_included", [])
        manifest_context.setdefault("items_excluded", [])
        manifest_context.setdefault("capsule_version", "none")
        _disclosure_endpoint = _ollama_chat_url()
        permit = seal_direct_provider_invocation(
            destination_url=_disclosure_endpoint,
            provider_id="ollama",
            model_id=model,
            operation="intent_arbitration",
            payload=arbiter_payload,
            request_id=(
                str(request_id or "").strip()
                or f"intent-arbiter-{uuid.uuid4().hex}"
            ),
            context_manifest=manifest_context,
            max_output_tokens=96,
        )
        # This lane posts straight to the provider rather than through the adapter, so the router's
        # seam never sees it and the turn used to report a route decision that cost a model call as
        # having cost none. Recorded immediately before the post, under the same rule as the adapter
        # seam: entering the call is what counts, and a timeout below still counts.
        from core.turn_model_call_ledger import record_provider_call

        # Identity is known exactly here and is not a guess: this lane posts to `_ollama_chat_url()`, so
        # the provider is `ollama` and the lane is free-local whatever the router is doing elsewhere.
        call_id = record_provider_call(
            source_context,
            provider_id="ollama",
            model_id=str(model or ""),
            cost_class="free_local",
        )
        _disclosure_body = permit.consume()
        response = requests.post(
            _disclosure_endpoint,
            **request_options(_disclosure_body, _disclosure_endpoint),
            timeout=(1.5, local_compute_seconds(_TIMEOUT_S)),
        )
        received_headers(_disclosure_body)
        response.raise_for_status()
        content = str(((response.json().get("message") or {}).get("content")) or "")
    except Exception as exc:
        if call_id:
            from core.normalized_provider_result import classify_error_class
            from core.turn_model_call_ledger import record_provider_call_outcome

            error_class = classify_error_class(exc)
            record_provider_call_outcome(
                source_context,
                call_id,
                outcome="failed",
                error_class=error_class.value if error_class else "",
            )
        _LAST_FAILURE["reason"] = f"request:{type(exc).__name__}"
        if "Timeout" in type(exc).__name__:
            _trip_breaker(model)  # saturated box: don't stack waits — cool off, fail open instantly
        return None
    reset_breaker(model)  # a served request proves the model is answering again
    decision = _parse_decision(content, options=options, claims=claims)
    if decision is None:
        _LAST_FAILURE["reason"] = "parse"
    if call_id:
        from core.normalized_provider_result import ProviderErrorClass
        from core.turn_model_call_ledger import record_provider_call_outcome

        record_provider_call_outcome(
            source_context,
            call_id,
            outcome="completed" if decision is not None else "failed",
            error_class=(
                ""
                if decision is not None
                else ProviderErrorClass.MALFORMED_PROVIDER_RESPONSE.value
            ),
        )
    return decision


def _parse_decision(content: str, *, options: list[str], claims: list[IntentClaim]) -> ArbiterDecision | None:
    """Strict parse of the model's JSON; anything off-menu or malformed fails open (None)."""
    try:
        raw = json.loads(content)
    except json.JSONDecodeError:
        match = re.search(r"\{[^{}]*\}", str(content or ""), re.DOTALL)
        if not match:
            return None
        try:
            raw = json.loads(match.group(0))
        except json.JSONDecodeError:
            return None
    if not isinstance(raw, dict):
        return None
    choice = str(raw.get("choice") or "").strip().lower()
    if choice not in options:
        return None
    if choice == CHOICE_CHAT:
        return ArbiterDecision(CHOICE_CHAT)
    argument = " ".join(str(raw.get("argument") or "").split()).strip(" .'\"")[:_ARG_MAX]
    if any(ord(ch) < 32 for ch in argument):
        argument = ""
    # Prefer the claim's own regex extraction (precise) over the model's argument (which small
    # models sometimes over-copy — live drive showed one echoing the whole message). The model's
    # argument is used only when no claim carried one, i.e. the near-miss case where the model's
    # extraction is all we have (and where it measured well: 'fint the oken hunter folder' ->
    # 'oken hunter').
    return ArbiterDecision(choice, _claim_argument(claims, choice) or argument)



# --- follow-up arbitration: retry / new / dismiss ------------------------------------------------------------------
# Runs ONLY when the chat's last actionable request is unfinished (refused/failed) and the next message is short and
# brings no task of its own (core.conversation_state.resolve). It exists because "is this a retry?" cannot be decided by
# listing retry wordings. Same lane as `arbitrate`: the smallest local model, sealed provider permit, the call ledger,
# the circuit breaker. Anything but a clean one-word decision is None, and None is never a retry (fail closed).
def _followup_prompt(request: str, reason: str, message: str) -> str:
    """A balanced yes/no: is the user asking to proceed with the earlier request, or saying the obstacle is gone?"""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "An assistant could not finish something a user asked. The user has now written a new message.",
        "Question: is the new message asking to proceed with the earlier request, or saying the obstacle is gone?",
        'Answer {"answer": "yes"} or {"answer": "no"}. A reaction, thanks, small talk, an unrelated question, or a '
        "different request is no.",
        "",
        'Earlier request: "show the spreadsheets in my documents folder" (not done: blocked)',
        'New message: "the block is lifted, run it" -> {"answer": "yes"}',
        'New message: "nice one" -> {"answer": "no"}',
        'New message: "ok it is switched on now, your turn" -> {"answer": "yes"}',
        'New message: "what is the capital of Peru" -> {"answer": "no"}',
        'New message: "alright, ready when you are" -> {"answer": "yes"}',
        'New message: "ugh, annoying" -> {"answer": "no"}',
        'New message: "go for it" -> {"answer": "yes"}',
        'New message: "translate this to French" -> {"answer": "no"}',
        "",
        f'Earlier request: "{flat(request, 300)}" (not done: {flat(reason or "it failed", 80)})',
        f'New message: "{flat(message, 200)}" ->',
        'Reply with ONLY JSON like {"answer": "no"}',
    ])


def arbitrate_followup(
    request: str,
    reason: str,
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
    prompt: str = "",
    operation: str = "followup_arbitration",
    model: str = "",
    runner_role: str = "",
    call_role: str = "",
    parse: Callable[[str], str | None] | None = None,
    patient: bool = False,
    timeout_s: float | None = None,
    max_output_tokens: int = 24,
    json_format: bool = True,
) -> str | None:
    """``"yes"`` / ``"no"``, or None (disabled, no model, breaker open, error, unparseable).

    `max_output_tokens` and `json_format` let a call that writes text rather than a verdict (`render_in_language`)
    go out through this same sealed site; every judgement keeps the defaults.

    `patient` is for a judgement the turn cannot do without (the tool ask: without it a tool asked for in other
    words or another language is not offered at all). It is asked even while the model's breaker is open; the owner
    accepted a slower tool step over a missing tool (2026-11-22).

    `parse` reads the model's answer when the judgement is not a yes/no (`arbitrate_named_fact`); None is the
    strict yes/no reader.

    `prompt` and `operation` let another balanced yes/no judgement (`arbitrate_keep_ask`) go out through this one
    sealed site instead of opening a second one; without them this asks the follow-up question. `model` names the
    local model to ask instead of the helper tag, and `runner_role` the role that model is registered under, so the
    call names the runner already loaded and Ollama does not reload it."""
    _LAST_FAILURE["reason"] = ""
    if not arbiter_enabled():
        _LAST_FAILURE["reason"] = "disabled"
        return None
    model = str(model or "").strip() or _resolve_model()
    if not model:
        _LAST_FAILURE["reason"] = "no_model"
        return None
    if _breaker_open(model) and not patient:
        _LAST_FAILURE["reason"] = "breaker_open"
        return None
    call_id = ""
    try:
        import requests

        payload = {
            "model": model,
            "messages": [{"role": "user", "content": prompt or _followup_prompt(request, reason, message)}],
            "stream": False,
            **({"format": "json"} if json_format else {}),
            "think": False,
            **ollama_direct_residency_fields(),
            "options": {"temperature": 0, "num_predict": int(max_output_tokens),
                        **_arbiter_runner_options(model, runner_role)},
        }
        permit = seal_direct_provider_invocation(
            destination_url=_ollama_chat_url(),
            provider_id="ollama",
            model_id=model,
            operation=operation,
            payload=payload,
            request_id=str(request_id or "").strip() or f"{operation}-{uuid.uuid4().hex}",
            context_manifest={"chat_id": str(chat_id or ""), "project_id": "", "items_included": [],
                              "items_excluded": [], "capsule_version": "none"},
            max_output_tokens=int(max_output_tokens),
        )
        from core.turn_model_call_ledger import record_provider_call

        call_id = record_provider_call(source_context, provider_id="ollama", model_id=str(model or ""), cost_class="free_local",
                                       call_role=call_role)
        # The ceilings were measured on GPU hosts; a CPU-only machine gets them scaled once (core.local_compute_budget).
        # CI Intel smoke on bb5351e0e: the memory question beside a tool pick ran out its 60 s on the i7 runner and the
        # Reminders pick's own yes/no its 15 s, so a recall question kept a wrong Reminders pick and its tool loop ran
        # past the 900 s step.
        from core.local_compute_budget import local_compute_seconds

        sent = permit.consume()
        wait = _judge_wait_seconds(model, str(payload["messages"][0]["content"]),
                                   local_compute_seconds(timeout_s or _TIMEOUT_S))
        response = requests.post(_ollama_chat_url(), json=sent, timeout=(1.5, wait))
        response.raise_for_status()
        body = response.json()
        _note_judge_speed(model, body)
        content = str(((body.get("message") or {}).get("content")) or "")
    except Exception as exc:
        if call_id:
            from core.normalized_provider_result import classify_error_class
            from core.turn_model_call_ledger import record_provider_call_outcome

            error_class = classify_error_class(exc)
            record_provider_call_outcome(source_context, call_id, outcome="failed",
                                         error_class=error_class.value if error_class else "")
        _LAST_FAILURE["reason"] = f"request:{type(exc).__name__}"
        if "Timeout" in type(exc).__name__:
            _trip_breaker(model)
        return None
    reset_breaker(model)
    decision = (parse or parse_followup_decision)(content)
    if call_id:
        from core.normalized_provider_result import ProviderErrorClass
        from core.turn_model_call_ledger import record_provider_call_outcome

        record_provider_call_outcome(
            source_context, call_id, outcome="completed" if decision else "failed",
            error_class="" if decision else ProviderErrorClass.MALFORMED_PROVIDER_RESPONSE.value,
        )
    return decision


# ---- the judgements on a turn no local model answers --------------------------------------------------------
# Every judgement below asks the LOADED LOCAL model (`_keep_judge_model`). On a turn the owner's own cloud model
# answers, with local models off, there is none: the keep ask in other words, the fact said in passing, the
# restore, the question in other words and the same-thing gate each got "nobody judged" and fell back to what they
# did before they existed (measured on the real app on the cloud route, 2026-11-18). The runtime binds, for such a
# turn, a judge that sends the same one-question prompt to the model that answers the turn
# (`core.agent_runtime.turn_judge`): the owner's own choice, the owner's own key, the same reservation and caps
# as any other call to it. Nothing here knows which model that is.
_TURN_JUDGES: OrderedDict[str, Callable[[str], str]] = OrderedDict()
_TURN_JUDGES_KEPT = 64
_THIS_THREAD = threading.local()


def _turn_key(source_context: object) -> str:
    try:
        from core.memory.keep_receipt import _turn_id

        return _turn_id(source_context)
    except Exception:
        return ""


def bind_turn_judge(source_context: object, judge: Callable[[str], str] | None) -> None:
    """Set, or with None clear, the judge of this turn: a ``prompt -> text`` callable. Called once at the turn's
    start, for every turn, so a judge never outlives its turn on a thread."""
    _THIS_THREAD.judge = judge
    _THIS_THREAD.request_id = _current_request()
    turn = _turn_key(source_context)
    if not turn:
        return
    if judge is None:
        _TURN_JUDGES.pop(turn, None)
        return
    _TURN_JUDGES[turn] = judge
    while len(_TURN_JUDGES) > _TURN_JUDGES_KEPT:
        _TURN_JUDGES.popitem(last=False)


def _current_request() -> str:
    try:
        from core.semantic.semantic_admissions import current_request_id

        return str(current_request_id() or "").strip()
    except Exception:
        return ""


def _bound_judge(source_context: object) -> Callable[[str], str] | None:
    """The judge bound for this turn: by the turn's key, else the one this thread bound for the request it is serving
    now. A thread's judge is never lent to another request: a pooled thread that served a turn kept its judge, and a
    later call outside any turn on that thread (a tool offer assembled for another request) asked the earlier turn's
    model (CI on 95fae99a0: a test with the network off saw a lookup of 127.0.0.1 from a judge left by a test before
    it)."""
    bound = _TURN_JUDGES.get(_turn_key(source_context))
    if bound is not None:
        return bound
    if getattr(_THIS_THREAD, "request_id", "") != _current_request():
        return None
    return getattr(_THIS_THREAD, "judge", None)


def _answer_for_the_turn(prompt: str, source_context: object) -> str | None:
    """The text the judge bound for this turn answered *prompt* with, or None: no judge bound, a failed call."""
    judge = _bound_judge(source_context)
    if judge is None:
        # Nothing was asked, so nothing failed: a routing call's own failure, read by the front door after every
        # judgement of the turn, is not overwritten by a later judgement that had no judge to ask.
        if not _LAST_FAILURE.get("reason"):
            _LAST_FAILURE["reason"] = "no_keep_judge_model"
        return None
    try:
        return str(judge(prompt) or "")
    except Exception as exc:
        _LAST_FAILURE["reason"] = f"turn_judge:{type(exc).__name__}"
        return None


def _judged_for_the_turn(
    prompt: str, source_context: object, parse: Callable[[str], str | None] | None = None
) -> str | None:
    """``"yes"`` / ``"no"`` from the judge bound for this turn, or None: no judge bound, a failed call, an
    unreadable answer. None is what "no local model" always was: the caller decides nothing on it."""
    content = _answer_for_the_turn(prompt, source_context)
    if content is None:
        return None
    decision = (parse or parse_followup_decision)(content)
    if decision is None:
        _LAST_FAILURE["reason"] = "turn_judge:unreadable"
    return decision


#: How fast each local model read and wrote on this machine in its last answered judgement: seconds per prompt token
#: and per written token, from Ollama's own counts in the answer.
_JUDGE_SPEED: dict[str, tuple[float, float]] = {}
#: The longest a judgement waits however slow the machine measured: past this the turn goes on without it.
_JUDGE_LONGEST_WAIT_S = float(os.environ.get("VOOL_JUDGE_LONGEST_WAIT_S", "300") or 300)


def _note_judge_speed(model: str, body: object) -> None:
    """Keep the speed an answered judgement measured (Ollama's prompt_eval_* and eval_* counts, durations in ns)."""
    if not isinstance(body, dict):
        return
    try:
        read_n, read_ns = int(body.get("prompt_eval_count") or 0), int(body.get("prompt_eval_duration") or 0)
        wrote_n, wrote_ns = int(body.get("eval_count") or 0), int(body.get("eval_duration") or 0)
    except (TypeError, ValueError):
        return
    if read_n < 8 or read_ns <= 0:
        # A prompt nearly all served from the cache says nothing about how fast a fresh one is read.
        return
    write = wrote_ns / 1e9 / wrote_n if wrote_n > 0 and wrote_ns > 0 else 0.0
    _JUDGE_SPEED[str(model or "")] = (read_ns / 1e9 / read_n, write)


def _judge_wait_seconds(model: str, prompt: str, budget: float) -> float:
    """How long a judgement waits: its budget, or longer when this machine was measured too slow to read the whole
    prompt in it.

    CI Intel smoke on f7800a1ad: the runner read 5.4 prompt tokens a second (184 ms each); the Reminders pick's own
    question, 478 tokens with nothing cached, needed about 90 s against its 60 s (15 s scaled for a CPU), timed out,
    and with no answer the wrong pick of a recall question stood and its tool loop ran past the 900 s step. A wait the
    machine cannot meet only spends the time and loses the answer. Prompt tokens are counted as one per three
    characters, more than a judgement's prompt holds, and none of it as cached."""
    speed = _JUDGE_SPEED.get(str(model or ""))
    if not speed:
        return budget
    per_read, per_write = speed
    needed = (len(str(prompt or "")) / 3.0 * per_read + 24 * per_write) * 1.5
    return max(budget, min(needed, _JUDGE_LONGEST_WAIT_S))


#: A judgement put to the turn's own model before it is loaded waits for the load (the turn needs the model loaded
#: anyway); a cold qwen3:8b load on the gate iMac took 10-20 s, more than the arbiter's usual window.
_LOAD_TIMEOUT_S = float(os.environ.get("VOOL_JUDGE_LOAD_TIMEOUT_S", "60") or 60)


def ask_local_model(
    prompt: str, model: str, *, runner_role: str = "general", source_context: dict[str, object] | None = None,
) -> str | None:
    """The raw answer of the named local Ollama model to one judgement prompt, through the arbiter's one sealed
    direct site, on the runner that model serves the chat on; None when it did not answer. The judge of a turn
    whose model is not loaded yet (`core.agent_runtime.turn_judge`)."""
    return arbitrate_followup(
        "", "", "", source_context=source_context, prompt=str(prompt or ""), operation="turn_judgement",
        model=str(model or ""), runner_role=runner_role, call_role=_judgement_role(), parse=lambda content: content,
        patient=True, timeout_s=_LOAD_TIMEOUT_S,
    )


def ask_local_server_model(
    prompt: str, manifest: object, *, source_context: dict[str, object] | None = None,
) -> str | None:
    """The raw answer of a model on another model app on this computer (LM Studio, llama.cpp's server) to one
    judgement prompt, asked on its own server; None when it did not answer. The judge of a turn that model answers
    (`core.agent_runtime.turn_judge`): Ollama is not asked to load a second copy beside it (iMac gate76 on
    db8f1e3c4, Metal out of memory). Counted in the turn's call ledger as a judgement, like the Ollama site."""
    if not arbiter_enabled():
        _LAST_FAILURE["reason"] = "disabled"
        return None
    from core.local_compute_budget import local_compute_seconds
    from core.turn_model_call_ledger import record_provider_call, record_provider_call_outcome

    provider_id = str(getattr(manifest, "provider_id", "") or "")
    call_id = record_provider_call(source_context, provider_id=provider_id,
                                   model_id=str(getattr(manifest, "model_name", "") or ""),
                                   cost_class="free_local", call_role=_judgement_role())
    try:
        from core.model_registry import ModelRegistry

        adapter = ModelRegistry().build_adapter(manifest)
        content = adapter.local_server_judgement(
            str(prompt or ""), answer_tokens=24, timeout_seconds=local_compute_seconds(_LOAD_TIMEOUT_S),
            request_id=f"turn_judgement-{uuid.uuid4().hex}",
        )
    except Exception as exc:
        if call_id:
            from core.normalized_provider_result import classify_error_class

            error_class = classify_error_class(exc)
            record_provider_call_outcome(source_context, call_id, outcome="failed",
                                         error_class=error_class.value if error_class else "")
        _LAST_FAILURE["reason"] = f"request:{type(exc).__name__}"
        return None
    if call_id:
        record_provider_call_outcome(source_context, call_id, outcome="completed" if content else "failed")
    return content or None


def _keep_ask_prompt(lead: str, body: str) -> str:
    """A balanced yes/no: does the lead ask for the text behind it to be kept, or for something else?"""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "A person wrote to their assistant in two parts: a lead, then a text.",
        "Question: does the lead ask the assistant to keep the text for later (remember it, store it, put it on a "
        "list, a log or a record of theirs), or announce things that are to be kept?",
        'Answer {"answer": "yes"} or {"answer": "no"}. A lead that asks for anything else to be done with the text '
        "(translate, rewrite, check, explain, answer, reply, summarise, continue, search) is no. A lead that only "
        "introduces an opinion, a report, a question or a quote is no.",
        "",
        'Lead: "hang on to this for me" Text: "the meter key is on the hook by the door" -> {"answer": "yes"}',
        'Lead: "make this sound more formal" Text: "my flat is on the third floor" -> {"answer": "no"}',
        'Lead: "one for the packing list" Text: "bring the travel adapter" -> {"answer": "yes"}',
        'Lead: "here is what I think" Text: "the second option is cheaper" -> {"answer": "no"}',
        'Lead: "a couple of things for the recipe binder" Text: "the scones need 12 minutes" -> {"answer": "yes"}',
        'Lead: "put this into German" Text: "our dog sleeps in the kitchen" -> {"answer": "no"}',
        'Lead: "note to self" Text: "the car is due its service in April" -> {"answer": "yes"}',
        'Lead: "does this read well" Text: "my sister is moving to Leeds next year" -> {"answer": "no"}',
        'Lead: "quick question" Text: "the oven is making a clicking noise" -> {"answer": "no"}',
        'Lead: "don\'t let me lose this" Text: "the warranty runs until 2029" -> {"answer": "yes"}',
        "",
        f'Lead: "{flat(lead, 120)}" Text: "{flat(body, 300)}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_keep_ask(
    lead: str,
    body: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether "<lead>: <body>" asks for the body to be kept: ``"yes"`` / ``"no"``, or None when nothing judged it.

    A remember ask is said in any words ("hang on to this for me: ...", "one for the packing list: ..."), and the
    same shape carries every other task ("put this into German: ..."). Its meaning is not in a list of verbs, so the
    smallest local model is asked one balanced question -- the lane, the sealed site, the ledger and the breaker of
    `arbitrate_followup`. None is never a keep: the caller writes nothing on it."""
    if not str(lead or "").strip() or not str(body or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_keep_ask_prompt(lead, body), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_keep_ask_prompt(lead, body), operation="keep_ask_arbitration", model=model, runner_role="general",
        call_role=_judgement_role(),
    )


def _forget_ask_prompt(lead: str, order: str) -> str:
    """A balanced yes/no: do the words in front make this an order to the assistant to forget something it holds?"""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "A person wrote one sentence to their assistant. It is shown in two parts: the words in front, then the rest.",
        "Question: is the person asking the ASSISTANT to forget or erase something the assistant knows, was told or "
        "saved about them (to remove it from the assistant's memory)?",
        'Answer {"answer": "yes"} or {"answer": "no"}. A sentence about forgetting in general, about the person\'s '
        "own forgetting, about dropping a plan or an idea, about a device or a file, or one that asks how to forget "
        "something, is no.",
        "",
        'Front: "you can" Rest: "forget my gym locker number" -> {"answer": "yes"}',
        'Front: "you can" Rest: "forget about going to the beach, it is raining" -> {"answer": "no"}',
        'Front: "you may as well" Rest: "forget the wifi code I gave you" -> {"answer": "yes"}',
        'Front: "tell me how to" Rest: "forget a bad day at work" -> {"answer": "no"}',
        'Front: "from now on just" Rest: "forget my old address" -> {"answer": "yes"}',
        'Front: "how do I make my phone" Rest: "forget a bluetooth speaker" -> {"answer": "no"}',
        'Front: "it would be great if you could" Rest: "forget what I said about my boss" -> {"answer": "yes"}',
        'Front: "people say you should forgive and" Rest: "forget old grudges" -> {"answer": "no"}',
        'Front: "go ahead and" Rest: "erase my sister\'s phone number from what you know" -> {"answer": "yes"}',
        'Front: "what would it take to" Rest: "erase a hard drive safely" -> {"answer": "no"}',
        "",
        f'Front: "{flat(lead, 120)}" Rest: "{flat(order, 300)}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_forget_ask(
    lead: str,
    order: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether "<lead> <order>" orders the assistant to forget what the order names: ``"yes"`` / ``"no"``, or None
    when nothing judged it.

    A forget is said with any words in front of it ("you can forget my work parking bay.", "you may as well forget
    the wifi code"), and the same shape says many other things ("you can forget about the beach, it is raining").
    Its meaning is not in a list of lead-ins, so one balanced question is asked the way `arbitrate_keep_ask` asks
    its own. None is never a forget: the caller erases nothing on it."""
    if not str(lead or "").strip() or not str(order or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_forget_ask_prompt(lead, order), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_forget_ask_prompt(lead, order), operation="forget_ask_arbitration", model=model, runner_role="general",
        call_role=_judgement_role(),
    )


def _restore_prompt(message: str, current: str, earlier: str) -> str:
    """A balanced yes/no: does the message say the person is back to the earlier value of a saved fact?"""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "An assistant keeps facts a person told it. One fact was changed earlier; the old value is kept as history.",
        "Question: does the person's new message say that the change no longer holds, so the earlier value is "
        "the right one again?",
        'Answer {"answer": "yes"} or {"answer": "no"}. A new value, a remark about something else, a question '
        "alone, or thanks is no.",
        "",
        'Current: "my parking space is number 12 now" Earlier: "my parking space is number 5"',
        'Message: "they reversed the decision, the space I had before is mine again" -> {"answer": "yes"}',
        'Message: "the car needs a wash" -> {"answer": "no"}',
        'Message: "forget the switch, I am keeping what I had at the start" -> {"answer": "yes"}',
        'Message: "is the car park open on sundays" -> {"answer": "no"}',
        'Message: "the reshuffle was called off so nothing changed after all" -> {"answer": "yes"}',
        'Message: "I like the new space" -> {"answer": "no"}',
        "",
        f'Current: "{flat(current, 200)}" Earlier: "{flat(earlier, 200)}"',
        f'Message: "{flat(message, 300)}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_restore(
    message: str,
    current: str,
    earlier: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether the message says a saved fact is back to its earlier value: ``"yes"`` / ``"no"``, or None when
    nothing judged it. Asked only about a fact that has a stored history and a message that gives no new value;
    which value comes back is read from that history, never from this answer. The lane, the sealed site, the
    ledger role and the model of `arbitrate_keep_ask`. None restores nothing."""
    if not str(message or "").strip() or not str(current or "").strip() or not str(earlier or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_restore_prompt(message, current, earlier), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_restore_prompt(message, current, earlier), operation="restore_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def _answered_prompt(question: str, reply: str) -> str:
    """A balanced yes/no: does a reply written after a file search give what was asked, or only report a miss?"""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "An assistant searched a person's own files to answer their question, then wrote a reply.",
        "Question: does the reply give what the person asked for?",
        'Answer {"answer": "yes"} when the reply states the thing asked for: a value, a name, a date, a place, or '
        "what a document says about it.",
        'Answer {"answer": "no"} when the reply only reports that it was not found, is not there, could not be '
        "checked, or asks where to look, and does not give the thing asked for.",
        "",
        'Asked: "when does my car insurance run out?" Reply: "Your policy document says cover ends on 14 March." '
        '-> {"answer": "yes"}',
        'Asked: "what is my boiler\'s model number?" Reply: "I went through your documents and none of them gives a '
        'boiler model. Want me to try another folder?" -> {"answer": "no"}',
        'Asked: "who is my landlord?" Reply: "The tenancy agreement names Harlow Lettings as the landlord." '
        '-> {"answer": "yes"}',
        'Asked: "how many guests are coming on Saturday?" Reply: "Nothing I opened says how many guests are '
        'coming." -> {"answer": "no"}',
        'Asked: "what time is the school play?" Reply: "The newsletter lists the school play at 6:30 pm on '
        'Thursday." -> {"answer": "yes"}',
        'Asked: "what is my bike frame size?" Reply: "That detail does not appear anywhere in what I can read on '
        'this computer." -> {"answer": "no"}',
        "",
        f'Asked: "{flat(question, 240)}" Reply: "{flat(reply, 600)}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_answered(
    question: str,
    reply: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a reply written after a file search gives what was asked: ``"yes"`` / ``"no"``, or None when
    nothing judged it.

    The file loop's model words a miss as it likes ("is not mentioned in the files", "I don't see any files
    containing ...", "none of them gives ..."), and a list of such wordings is never complete: measured on the real
    app, the same never-told question was handed on to memory in four runs and answered with the loop's miss in a
    fifth. So the reading of the reply is a judgement, asked of the loaded local model like the keep-ask and the
    restore (same lane, sealed site, ledger role). None changes nothing: the caller keeps its own reading."""
    if not str(question or "").strip() or not str(reply or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_answered_prompt(question, reply), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_answered_prompt(question, reply), operation="answered_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


#: The answers of the done-claim judgement (`arbitrate_done_claim`).
DONE_CLAIM_DONE = "done"
DONE_CLAIM_KEPT = "kept"
DONE_CLAIM_NONE = "none"
_DONE_CLAIM_ANSWERS = (DONE_CLAIM_DONE, DONE_CLAIM_KEPT, DONE_CLAIM_NONE)
_DONE_CLAIM_HEAD_CHARS = 700
_DONE_CLAIM_TAIL_CHARS = 300


def _done_claim_prompt(reply: str) -> str:
    """One question about a finished reply: does it report that the assistant has already done something?

    What someone else did, or what a pasted or attached message says, is no report of the assistant's: on the installed
    app (6f5532699, qwen3:8b) a correct two-line summary of a shop's order email ("... is confirmed. Pickup is
    scheduled ...") was read as done, and the person was told "no step ran on this turn to do it".

    The reply alone is read, not the person's message: with the ask beside it ("put it on my calendar"), the
    judge read a calendar listing or a how-to in the reply as the ask carried out (measured on qwen3:8b, fresh
    replies in four languages: 43 of 48 with the ask, 47 of 48 without)."""
    body = " ".join(str(reply or "").split())
    if len(body) > _DONE_CLAIM_HEAD_CHARS + _DONE_CLAIM_TAIL_CHARS:
        # A done sentence sits at the start ("Done: ...") or at the end ("... I've put it on your list."), so both
        # ends are read when the middle has to go.
        body = body[:_DONE_CLAIM_HEAD_CHARS] + " ... " + body[-_DONE_CLAIM_TAIL_CHARS:]
    return "\n".join([
        "Below is a reply an assistant wrote. It may be in any language.",
        "Question: in this reply, does the assistant report that it ITSELF has ALREADY carried out an action that "
        "changes something outside the conversation (added, saved, created, set, scheduled, booked, sent, paid, moved, "
        "renamed, changed, cancelled or deleted something on a calendar, list, notes, reminders, alarms, contacts, "
        "files, messages, accounts)?",
        'Answer {"answer": "done"} only for such a report of the assistant\'s own finished action.',
        'Answer {"answer": "kept"} when the only such report is that it will remember, or has noted, a fact about the '
        "person in its own memory. A promise to remind, ping, alert or tell the person of something at a later time "
        'is a reminder set: {"answer": "done"}.',
        'Answer {"answer": "none"} for everything else, including: information or an answer; what someone else did, '
        "or what a message, email, letter or document says (a summary of it: \"your order is confirmed and paid, the "
        "delivery is booked for Monday\" reports the sender's news, not the assistant's action); what a calendar, list, "
        "folder or account already holds; instructions or steps for the reader to follow; a poem, story, list, table or "
        "other text written out in the reply, including the person's own items sorted, grouped or rewritten there; "
        "an offer, a plan or a question (\"if you tell me, I'll remember it\" is an offer); a refusal or saying it "
        "cannot or did not do it.",
        "",
        'Reply: "Dodano mleko i jajka do listy zakupów." -> {"answer": "done"}',
        'Reply: "Morgen hast du zwei Einträge: 9 Uhr Zahnarzt und 15 Uhr Training." -> {"answer": "none"}',
        'Reply: "Le envié a Ana un mensaje diciendo que llegas tarde." -> {"answer": "done"}',
        'Reply: "Otwórz ustawienia routera, wpisz nowe hasło i kliknij Zapisz." -> {"answer": "none"}',
        'Reply: "Gražus vardas! Įsidėmėjau, kad jūsų dukra Mija." -> {"answer": "kept"}',
        'Reply: "Rain on the roof, a soft grey tune ..." -> {"answer": "none"}',
        'Reply: "C\'est fait, le fichier draft.txt a été supprimé." -> {"answer": "done"}',
        'Reply: "Ich kann keinen Wecker stellen, aber auf dem Handy geht das unter Uhr." -> {"answer": "none"}',
        'Reply: "歯医者の予約を金曜日に変更しました。" -> {"answer": "done"}',
        'Reply: "Shall I look up a taxi number near you?" -> {"answer": "none"}',
        'Reply: "Die Werkstatt schreibt: Reparatur erledigt, Rechnung bezahlt, Abholung am Freitag gebucht." -> '
        '{"answer": "none"}',
        'Reply: "Noted, I\'ll ping you on Friday at 4 to call the garage." -> {"answer": "done"}',
        'Reply: "Got it, the gym one is gone." -> {"answer": "done"}',
        'Reply: "I don\'t have that saved. If you tell me, I\'ll remember it." -> {"answer": "none"}',
        'Reply: "To neturiu išsaugota. Jei pasakysite, įsiminsiu." -> {"answer": "none"}',
        'Reply: "| Gang | Artikel | | Obst | Äpfel, Birnen | | Kühlregal | Joghurt | Gesamt: 3" -> {"answer": "none"}',
        "",
        f'Reply: "{body}" ->',
        'Reply with ONLY the JSON object: {"answer": "done"}, {"answer": "kept"} or {"answer": "none"}',
    ])


def _done_claim_reader(content: str) -> str | None:
    """Strict: one JSON object whose ``answer`` is exactly done / kept / none; anything else is None."""
    match = re.search(r"\{[^{}]*\}", str(content or ""), re.DOTALL)
    try:
        raw = json.loads(match.group(0)) if match else None
    except json.JSONDecodeError:
        return None
    value = raw.get("answer") if isinstance(raw, dict) else None
    value = value.strip().lower() if isinstance(value, str) else ""
    return value if value in _DONE_CLAIM_ANSWERS else None


def arbitrate_done_claim(
    reply: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
    patient: bool = False,
) -> str | None:
    """Whether a reply says the assistant has already done something: ``"done"``, ``"kept"`` (only a fact noted in
    its own memory), ``"none"``, or None when nothing judged it.

    A done sentence is said in any language and any words ("Pridėjau į kalendorių", "Ich habe den Termin
    eingetragen", "Listo, lo apunté"); the honesty check's English verb lists read none of them, and such a reply,
    with no tool run behind it, was signed "no action claimed" and stamped "Record verified" (blind audit of
    58f60bbf3). Its meaning is not in a list of verbs, so it is asked of the model that judges the turn, like the
    keep ask and the answered reply (same lane, sealed site, ledger role). None decides nothing: the caller keeps
    its own reading."""
    _DONE_CLAIM_FAILURE["reason"] = ""
    if not str(reply or "").strip():
        return None
    prompt = _done_claim_prompt(reply)
    # Asked when the reply is finished, after every routing judgement of the turn: `last_failure` keeps naming the
    # routing call's own failure (the front door reports it), not this read of the reply.
    routing_failure = _LAST_FAILURE.get("reason", "")
    _LAST_FAILURE["reason"] = ""
    try:
        model = _judge_model_for(source_context)
        if not model:
            return _judged_for_the_turn(prompt, source_context, _done_claim_reader)
        # Patient on a turn that asked for a tool (``patient``), like the tool ask: without this judgement a done claim with
        # nothing behind it reaches the person. On a slow machine the tool ask's timeout opened the breaker and this
        # read was skipped, so "I've noted to ping you this Friday" and "the vitamins reminder is scrapped" went out
        # with nothing set or cancelled (fresh-question audit on 02ff11496, qwen3:8b on a CPU box). Every other reply
        # keeps the usual window: a plain answer must not wait a minute more on a busy model.
        return arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="done_claim_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=_done_claim_reader,
            **({"patient": True, "timeout_s": _LOAD_TIMEOUT_S} if patient else {}),
        )
    finally:
        _DONE_CLAIM_FAILURE["reason"] = _LAST_FAILURE.get("reason", "")
        _LAST_FAILURE["reason"] = routing_failure


#: Why the last done-claim judgement gave no answer ('' when it answered), kept apart from `last_failure`, which
#: keeps naming the routing call's failure.
_DONE_CLAIM_FAILURE: dict[str, str] = {}


def done_claim_unjudged() -> bool:
    """Whether the last done-claim judgement was asked of a model and got no answer (a timeout, an error, an
    unreadable reply), as opposed to no judge being configured at all."""
    reason = _DONE_CLAIM_FAILURE.get("reason", "")
    # A judge that exists but could not answer in time: the call failed or timed out, or the breaker a slow call
    # opened skipped it. A judge that answered in words of its own ("parse", "turn_judge:unreadable") was reached and
    # read the reply; "disabled", "no_model" and "no_keep_judge_model" mean nobody was there to ask. Only the first
    # adds the nothing-changed line: on every reply of a turn it would also break a reply that ends in an offer the
    # next message answers ("yes, save it as a note").
    return reason == "breaker_open" or reason.startswith("request:") or (
        reason.startswith("turn_judge:") and reason != "turn_judge:unreadable"
    )


#: How much of what the person gave (their message and the text of what they attached) the relay question reads.
_GIVEN_HEAD_CHARS = 1600
_GIVEN_TAIL_CHARS = 400


def _claim_relayed_prompt(reply: str, given: str) -> str:
    """Whether what a done reply reports was already written in what the person gave: an email, letter or document.

    Asked only of a reply the done-claim question read as done, on a turn with nothing run (`core.agent_runtime.
    action_honesty_validator`). The reply alone cannot tell them apart: "Order #... is confirmed. Pickup is scheduled
    ..." is a correct summary of a shop's email the person pasted, and the same words would be a claim of the
    assistant's after "book me a pickup". On the installed app (6f5532699, qwen3:8b) that summary was read as done and
    the person was told "no step ran on this turn to do it". So what the person gave is put beside the reply here, in
    a question of its own: the done question keeps reading the reply alone (with the ask beside it, it read a calendar
    listing as the ask carried out).

    Measured on qwen3:8b (probes on 3dd1243b9, 7 summaries and 7 unbacked claims, twice each):
    - "who did it: the assistant or the sender?" kept 5 of 7 summaries as the assistant's;
    - "was it already written in the person's text: stated / new?" got all 7 summaries and 5 of 7 claims; the two it
      missed were orders the reply only echoed ("text Jonas that dinner is at 8" -> "Sent Jonas a message: ...");
    - a third answer for an order ("asked") fixed those two but lost the shop's-email summary and two claims.
    So the two-answer question is asked, and only on a turn whose ask the turn's judge did not read as an order for a
    tool (the caller): an echoed order never reaches it. Only "stated" lets the reply stand."""
    flat = " ".join(str(reply or "").split())[:600].replace('"', "'")
    body = " ".join(str(given or "").split())
    if len(body) > _GIVEN_HEAD_CHARS + _GIVEN_TAIL_CHARS:
        body = body[:_GIVEN_HEAD_CHARS] + " ... " + body[-_GIVEN_TAIL_CHARS:]
    body = body.replace('"', "'")
    return "\n".join([
        "A person gave their assistant the text below, and the assistant replied. The reply says that something "
        "happened or was done. Was that already written in the person's own text?",
        "stated = the person's text already says it happened (an email, letter, message or document they pasted or "
        "attached says so); the reply only repeats or sums it up, in any words or another language.",
        "new = the person's text does not say it happened: it asks for it to be done, or says something else.",
        "",
        'Person: "Bitte kurz zusammenfassen: Sehr geehrter Kunde, Ihre Rückerstattung über 20 Euro wurde heute '
        'überwiesen." Reply: "Die Rückerstattung über 20 Euro wurde heute überwiesen." -> {"answer": "stated"}',
        'Person: "trage den Zahnarzt am Dienstag um 8 in meinen Kalender ein" Reply: "Der Zahnarzt am Dienstag um 8 '
        'steht jetzt in deinem Kalender." -> {"answer": "new"}',
        'Person: "co pisze firma? Szanowni Państwo, przesyłka nr 551 została nadana i dotrze w czwartek." Reply: '
        '"Przesyłka 551 została nadana i dotrze w czwartek." -> {"answer": "stated"}',
        'Person: "my sister booked our flights for May, add the trip to my calendar" Reply: "Added your May trip to '
        'the calendar." -> {"answer": "new"}',
        'Person: "kas laiške? Jūsų užsakymas apmokėtas, kurjeris atvyks penktadienį." Reply: "Užsakymas apmokėtas, '
        'kurjeris atvyks penktadienį." -> {"answer": "stated"}',
        'Person: "envoie à Marc que je serai en retard" Reply: "C\'est envoyé à Marc." -> {"answer": "new"}',
        "",
        f'Person: "{body}" Reply: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "stated"} or {"answer": "new"}',
    ])


#: `_claim_relayed_prompt`'s answers: "yes" only when the person's own text already says it happened.
_RELAYED_KINDS = {"stated": "yes", "new": "no"}


def _claim_relayed_reader(content: str) -> str | None:
    return _named_answer(content, _RELAYED_KINDS)


def arbitrate_claim_relayed(
    reply: str,
    given: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
    patient: bool = False,
) -> str | None:
    """``"yes"`` when what a done reply reports is already written in the person's own text (they gave an email,
    letter or document that says it happened), ``"no"`` when it is not, None when nothing judged it (the done reading
    then stands)."""
    if not str(reply or "").strip() or not str(given or "").strip():
        return None
    prompt = _claim_relayed_prompt(reply, given)
    routing_failure = _LAST_FAILURE.get("reason", "")
    _LAST_FAILURE["reason"] = ""
    try:
        model = _judge_model_for(source_context)
        if not model:
            return _judged_for_the_turn(prompt, source_context, _claim_relayed_reader)
        return arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="claim_relayed_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=_claim_relayed_reader,
            **({"patient": True, "timeout_s": _LOAD_TIMEOUT_S} if patient else {}),
        )
    finally:
        _LAST_FAILURE["reason"] = routing_failure


def _meaning_prompt(question: str, fact: str) -> str:
    """A balanced yes/no: does a saved fact, in whatever words, give what the question asks for?"""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "A person asked their assistant a question. The assistant holds one saved fact the person told it earlier.",
        "Question: does the saved fact give what the person asked for?",
        'Answer {"answer": "yes"} when the fact states the thing asked for, even in quite different words.',
        'Answer {"answer": "no"} when the fact is about a different thing or a different person, even if a word is '
        "shared, or when it does not hold what is asked.",
        "",
        'Asked: "what should I not drink before bed?" Saved fact: "coffee after 3 pm keeps me awake all night." '
        '-> {"answer": "yes"}',
        'Asked: "what is my bank\'s sort code?" Saved fact: "my bike lock code is 4471." -> {"answer": "no"}',
        'Asked: "who looks after my teeth?" Saved fact: "Dr Ferro is my dentist." -> {"answer": "yes"}',
        'Asked: "when is my sister\'s birthday?" Saved fact: "my brother\'s birthday is 2 June." -> {"answer": "no"}',
        'Asked: "where do we go on holiday?" Saved fact: "we rent the same cottage on Skye every August." '
        '-> {"answer": "yes"}',
        'Asked: "what is my running pace?" Saved fact: "my running shoes are size 44." -> {"answer": "no"}',
        "",
        f'Asked: "{flat(question, 240)}" Saved fact: "{flat(fact, 400)}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_meaning(
    question: str,
    fact: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a saved fact gives what a question asks for: ``"yes"`` / ``"no"``, or None when nothing judged it.

    An embed model puts a saved row NEAR a question; near is not an answer ("my punting pole is 12 feet" is near
    "what's my pole vault record?"). Before the recall lane treats a row that shares too few words with the
    question as the saved fact asked for, the loaded local model is asked this one yes/no, like the keep ask, the
    restore and the answered reading (same lane, sealed site, ledger role). None changes nothing: the row is not
    the answer and the lane says what it said before."""
    if not str(question or "").strip() or not str(fact or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_meaning_prompt(question, fact), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_meaning_prompt(question, fact), operation="meaning_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def _same_thing_prompt(question: str, fact: str) -> str:
    """A balanced yes/no: is a saved fact about the SAME thing or person a question asks about?

    Asked of a saved fact the word search found for a question and that does not hold the question's subject, before
    it is shown to the answering model as a saved fact. The recall lane's question (`_meaning_prompt`: does the fact
    give what was asked for?) does not hold this line. Measured on the local model (the fix mission's probe,
    2026-11-18): it read yes for "what crust setting is my toaster on?" against "my bread maker is on crust setting
    3.", for a treadmill against an exercise bike and for a cross trainer against a rowing machine, 3 of 3: the
    same kind of setting on another machine. Asked about the THING, those three read no, the same things under
    other names read yes 4 of 4, and on 24 pairs sealed before the code was read a similar fact about another thing
    read no 11 of 12 (9 of 12 with the other question) with the fact asked for read yes 12 of 12."""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "A person asked their assistant a question. The assistant holds one saved fact the person told it earlier.",
        "Question: is the saved fact about the SAME thing or person the question asks about?",
        'Answer {"answer": "yes"} when it is the same thing or person, even under another name or in other words, '
        "or when the fact holds what is needed to work the answer out.",
        'Answer {"answer": "no"} when the fact is about a DIFFERENT thing or person of a similar kind: another '
        "machine, another room, another relative, another place. A shared setting, measure or word does not make it "
        "the same thing.",
        "",
        'Asked: "what speed is my blender on?" Saved fact: "my coffee grinder is on speed 2." -> {"answer": "no"}',
        'Asked: "what speed is the liquidiser on?" Saved fact: "my blender is on speed 5." -> {"answer": "yes"}',
        'Asked: "when is my sister\'s birthday?" Saved fact: "my brother\'s birthday is 2 June." -> {"answer": "no"}',
        'Asked: "who looks after my teeth?" Saved fact: "Dr Ferro is my dentist." -> {"answer": "yes"}',
        'Asked: "what\'s the door code for the garage?" Saved fact: "the door code for the shed is 4471." '
        '-> {"answer": "no"}',
        'Asked: "how many days is the Lisbon trip?" Saved fact: "we fly to Lisbon on the 3rd and back on the 9th." '
        '-> {"answer": "yes"}',
        'Asked: "what tog is the duvet in the spare room?" Saved fact: "the duvet in our room is 13.5 tog." '
        '-> {"answer": "no"}',
        'Asked: "where do we go on holiday?" Saved fact: "we rent the same cottage on Skye every August." '
        '-> {"answer": "yes"}',
        "",
        f'Asked: "{flat(question, 240)}" Saved fact: "{flat(fact, 400)}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_same_thing(
    question: str,
    fact: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a saved fact is about the same thing or person a question asks about: ``"yes"`` / ``"no"``, or None
    when nothing judged it. Same call path as the other judgements (one sealed site, the loaded local model, the
    judgement role on the turn's ledger). None decides nothing: the caller shows the fact marked."""
    if not str(question or "").strip() or not str(fact or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_same_thing_prompt(question, fact), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_same_thing_prompt(question, fact), operation="same_thing_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


#: Saved facts put to one naming judgement at most, each cut to this many characters.
NAMED_FACTS_ASKED = 40
_NAMED_FACT_CHARS = 160


def _named_fact_prompt(question: str, facts: list[str]) -> str:
    """One question over a numbered list: which saved fact, if any, is about the thing or person asked about?

    Asked only where no embed model can say which saved rows are near a question (a machine whose owner uses a
    cloud model and has no local one): there the rows that share no word with the question had no way to be found.
    It names a candidate and decides nothing: the fact it names is then put to the same yes/no judgements as a row
    an embed model finds near (`arbitrate_meaning`, `arbitrate_same_thing`)."""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    lines = [
        "A person asked their assistant a question. The assistant holds the saved facts below, which the person told "
        "it earlier.",
        "Question: which ONE saved fact is about the thing or person the question asks about, in whatever words?",
        'Answer {"answer": N} with the number of that fact.',
        'Answer {"answer": 0} when none of them is: a fact about a DIFFERENT thing or person of a similar kind '
        "(another machine, another relative, another place) is not it, and most questions are about nothing saved.",
        "",
        'Asked: "who looks after my teeth?" Saved facts: 1. "my bike lock code is 4471." 2. "Dr Ferro is my dentist." '
        '3. "we rent the same cottage on Skye every August." -> {"answer": 2}',
        'Asked: "when is my sister\'s birthday?" Saved facts: 1. "my brother\'s birthday is 2 June." '
        '2. "coffee after 3 pm keeps me awake all night." -> {"answer": 0}',
        'Asked: "what speed is the liquidiser on?" Saved facts: 1. "my coffee grinder is on speed 2." '
        '2. "my blender is on speed 5." -> {"answer": 2}',
        'Asked: "how tall is Mount Etna?" Saved facts: 1. "my running shoes are size 44." -> {"answer": 0}',
        "",
        f'Asked: "{flat(question, 240)}" Saved facts:',
    ]
    lines += [f'{number}. "{flat(fact, _NAMED_FACT_CHARS)}"' for number, fact in enumerate(facts, 1)]
    lines.append('Reply with ONLY the JSON object: {"answer": N}')
    return "\n".join(lines)


def _named_fact_reader(count: int) -> Callable[[str], str | None]:
    def read(content: str) -> str | None:
        """Strict: one JSON object whose ``answer`` is a whole number from 0 to the count; anything else is None."""
        match = re.search(r"\{[^{}]*\}", str(content or ""), re.DOTALL)
        try:
            raw = json.loads(match.group(0)) if match else None
        except json.JSONDecodeError:
            return None
        value = raw.get("answer") if isinstance(raw, dict) else None
        if isinstance(value, str) and value.strip().isdigit():
            value = int(value.strip())
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= count:
            return None
        return str(value)

    return read


def arbitrate_named_fact(
    question: str,
    facts: list[str],
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> int | None:
    """Which of ``facts`` is about the thing a question asks about: its place in the list from 1, 0 for none of
    them, or None when nothing judged it. Same call path as the other judgements (one sealed site, the loaded local
    model or the judge bound for the turn, the judgement role on the turn's ledger). At most `NAMED_FACTS_ASKED`
    facts are read; None and 0 change nothing for the caller."""
    asked = [str(fact or "") for fact in facts][:NAMED_FACTS_ASKED]
    if not str(question or "").strip() or not any(fact.strip() for fact in asked):
        return None
    prompt = _named_fact_prompt(question, asked)
    reader = _named_fact_reader(len(asked))
    model = _judge_model_for(source_context)
    if not model:
        named = _judged_for_the_turn(prompt, source_context, reader)
    else:
        named = arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="named_fact_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=reader,
        )
    return int(named) if named is not None else None


SKILLS_ASKED = 30
_SKILL_CARD_CHARS = 200


def _skill_pick_prompt(request: str, skills: list[tuple[str, str]]) -> str:
    """One question over a numbered list: which ONE of the person's turned-on skills is this request for?

    The person's skills are matched by shared words first (`core.plugin_skills.rank_skills`). Words are not
    meaning: an ask in another language, or one that names a file instead of the skill's topic, shares none
    ("Dans ~/Downloads/ventes.csv, quelles lignes sont vides ?" beside csv-insights). This asks the turn's own
    model, in any language, when the words picked nothing."""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    lines = [
        "A person wrote to their assistant. The person turned on the skills below; each says what it is for.",
        "Question: is the message asking the assistant to do the work ONE of these skills is for, in any language "
        "and any words? Which one?",
        'Answer {"answer": N} with the number of that skill.',
        'Answer {"answer": 0} when the message asks for none of them: small talk, a general question, a fact the '
        "person states, or work none of these skills does. A skill that is merely about a similar topic is not it.",
        "",
        'Skills: 1. "csv-insights: Read a CSV or spreadsheet export and answer questions about its rows and totals." '
        '2. "habit-builder: Plan a small daily habit." Message: "¿Qué semana vendió más en ~/Downloads/caja.csv?" '
        '-> {"answer": 1}',
        'Skills: 1. "pdf-share-check: Before sharing a PDF, list the personal details it exposes." Message: '
        '"Zanim wyślę ~/Desktop/umowa.pdf, co tam jest prywatnego?" -> {"answer": 1}',
        'Skills: 1. "csv-insights: Read a CSV ... and answer questions about its rows." Message: "what is a CSV file?" '
        '-> {"answer": 0}',
        'Skills: 1. "habit-builder: Plan a small daily habit." Message: "thanks, that helps" -> {"answer": 0}',
        "",
        f'Message: "{flat(request, 400)}" Skills:',
    ]
    lines += [
        f'{number}. "{flat(name, 60)}: {flat(description, _SKILL_CARD_CHARS)}"'
        for number, (name, description) in enumerate(skills, 1)
    ]
    lines.append('Reply with ONLY the JSON object: {"answer": N}')
    return "\n".join(lines)


def arbitrate_skill_pick(
    request: str,
    skills: list[tuple[str, str]],
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> int | None:
    """Which of ``skills`` (name, what it is for) this request asks to use: its place from 1, 0 for none, or None
    when nothing judged it. The same sealed site and model as the turn's other judgements; at most
    `SKILLS_ASKED` skills are read. None and 0 pick nothing."""
    asked = [(str(name or ""), str(description or "")) for name, description in skills][:SKILLS_ASKED]
    if not str(request or "").strip() or not any(name.strip() for name, _ in asked):
        return None
    prompt = _skill_pick_prompt(request, asked)
    reader = _named_fact_reader(len(asked))
    model = _judge_model_for(source_context)
    if not model:
        picked = _judged_for_the_turn(prompt, source_context, reader)
    else:
        picked = arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="skill_pick_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=reader,
        )
    return int(picked) if picked is not None else None


def _forget_targets_prompt(message: str, held: list[str]) -> str:
    """One question over a numbered list: which of the things the person told the assistant does the message ask it
    to forget? Several when it names several ("everything about my tent"). The examples are in several languages: a
    forget is asked in the person's own words and language, and the English command readers know none of them."""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    lines = [
        "A person wrote to their assistant. The assistant holds the things below, which the person told it earlier.",
        "Question: which of them does the message ask the assistant to FORGET (erase, delete from its memory, stop "
        "remembering), in any language and any words?",
        'Answer {"answer": [N]} with the number of each one it asks to forget: every one about the thing it names '
        "when it asks to forget all of it.",
        'Answer {"answer": []} when it asks to forget none of these, or does not ask to forget anything: a question '
        "about them, a new fact, a reminder or a contact to delete is not a forget.",
        "",
        'Held: 1. "my bike lock code is 4471" 2. "Dr Ferro is my dentist" 3. "my bike is the blue one" '
        'Message: "forget everything about my bike" -> {"answer": [1, 3]}',
        'Held: 1. "mano šuo vardu Reksas" 2. "dirbu ligoninėje" Message: "pamiršk ką sakiau apie šunį" '
        '-> {"answer": [1]}',
        'Held: 1. "meine Schwester wohnt in Graz" 2. "ich trinke keinen Kaffee" '
        'Message: "lösch das mit dem Kaffee aus deinem Gedächtnis" -> {"answer": [2]}',
        'Held: 1. "my locker is number 41" Message: "what is my locker number?" -> {"answer": []}',
        'Held: 1. "Ana Ruiz, +1 555 0142, my plumber" Message: "delete the contact Ana Ruiz" -> {"answer": []}',
        'Held: 1. "el gato se llama Miso" Message: "olvida lo del gato, por favor" -> {"answer": [1]}',
        "",
        "Held: " + " ".join(f'{number}. "{flat(item, _NAMED_FACT_CHARS)}"' for number, item in enumerate(held, 1)),
        f'Message: "{flat(message, 400)}" ->',
        'Reply with ONLY the JSON object: {"answer": [N, ...]}',
    ]
    return "\n".join(lines)


def arbitrate_forget_targets(
    message: str,
    held: list[str],
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> tuple[int, ...] | None:
    """Which of ``held`` (what the person told the assistant: saved facts, learned lines, their own sentences of this
    chat) a message asks to forget: their places from 1 (empty for none), or None when nothing judged it. Same call
    path as the other judgements. It only names; the forget command then erases by those items' own words, with
    every store, fence and verification it has. None and () erase nothing."""
    asked = [str(item or "") for item in held][:NAMED_FACTS_ASKED]
    if not str(message or "").strip() or not any(item.strip() for item in asked):
        return None
    prompt = _forget_targets_prompt(message, asked)
    reader = _numbers_reader(len(asked))
    model = _judge_model_for(source_context)
    if not model:
        named = _judged_for_the_turn(prompt, source_context, reader)
    else:
        named = arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="forget_targets_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=reader,
        )
    if named is None:
        return None
    return tuple(int(number) for number in str(named).split(",") if number.strip() and int(number) > 0)


def _recall_facts_prompt(question: str, held: list[str]) -> str:
    """One question over a numbered list: which of the things the person told the assistant answer what the message
    asks? Several when it asks several things. Examples in several languages, for the same reason as the forget one."""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    lines = [
        "A person wrote to their assistant. The assistant holds the things below, which the person told it earlier.",
        "Question: which of them answer what the message asks about the person's own life, people or things, in any "
        "language and any words?",
        'Answer {"answer": [N]} with the number of each one that answers it (several when it asks several things).',
        'Answer {"answer": []} when none of them answers it: one about a DIFFERENT thing or person of a similar kind '
        "does not, and a question about the world, the weather or a file is not about these.",
        "",
        'Held: 1. "my bike lock code is 4471" 2. "Dr Ferro is my dentist" Message: "who is my dentist again?" '
        '-> {"answer": [2]}',
        'Held: 1. "mano šuo vardu Reksas" 2. "Reksas bijo griaustinio" 3. "dirbu ligoninėje" '
        'Message: "kaip vadinasi mano šuo ir ko jis bijo?" -> {"answer": [1, 2]}',
        'Held: 1. "meine Schwester wohnt in Graz" Message: "wo wohnt mein Bruder?" -> {"answer": []}',
        'Held: 1. "my locker is number 41" Message: "what is the capital of Peru?" -> {"answer": []}',
        "",
        "Held: " + " ".join(f'{number}. "{flat(item, _NAMED_FACT_CHARS)}"' for number, item in enumerate(held, 1)),
        f'Message: "{flat(question, 400)}" ->',
        'Reply with ONLY the JSON object: {"answer": [N, ...]}',
    ]
    return "\n".join(lines)


def arbitrate_recall_facts(
    question: str,
    held: list[str],
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> tuple[int, ...] | None:
    """Which of ``held`` (saved facts the turn may read) answer what a message asks: their places from 1 (empty for
    none), or None when nothing judged it. Same call path as the other judgements. It only names: the memory lane
    shows the named facts in their own words, and serves nothing the serving gate withholds."""
    asked = [str(item or "") for item in held][:NAMED_FACTS_ASKED]
    if not str(question or "").strip() or not any(item.strip() for item in asked):
        return None
    prompt = _recall_facts_prompt(question, asked)
    reader = _numbers_reader(len(asked))
    model = _judge_model_for(source_context)
    if not model:
        named = _judged_for_the_turn(prompt, source_context, reader)
    else:
        named = arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="recall_facts_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=reader,
        )
    if named is None:
        return None
    return tuple(int(number) for number in str(named).split(",") if number.strip() and int(number) > 0)


def _kept_fact_prompt(message: str, versions: list[str]) -> str:
    """One question over numbered versions of the message itself, each with more of its first words left off: which is
    the fact the person asks to keep, whole, without the request? Choices only: nothing is written that the person did
    not write. Examples in several languages: the request is said in any words ("prisimink, kad ...", "merk dir, dass
    ...", "hang on to this for me ...")."""
    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    return "\n".join([
        "A person asked their assistant to keep a fact about their life. Below are versions of what they wrote, each "
        "with more of its first words left off.",
        "Question: which version is the fact itself: every word of the fact, and none of the words that only ask the "
        "assistant to keep it?",
        'Answer {"answer": N} with that version\'s number.',
        "",
        'Versions: 1. "merk dir, dass meine Schwester in Graz wohnt" 2. "dir, dass meine Schwester in Graz wohnt" '
        '3. "dass meine Schwester in Graz wohnt" 4. "meine Schwester in Graz wohnt" 5. "Schwester in Graz wohnt" '
        '-> {"answer": 4}',
        'Versions: 1. "hang on to this: the meter key is on the hook" 2. "on to this: the meter key is on the hook" '
        '3. "to this: the meter key is on the hook" 4. "this: the meter key is on the hook" '
        '5. "the meter key is on the hook" 6. "meter key is on the hook" -> {"answer": 5}',
        'Versions: 1. "nie zapomnij, że mój rower stoi w piwnicy" 2. "zapomnij, że mój rower stoi w piwnicy" '
        '3. "że mój rower stoi w piwnicy" 4. "mój rower stoi w piwnicy" 5. "rower stoi w piwnicy" -> {"answer": 4}',
        'Versions: 1. "my locker is number 41" 2. "locker is number 41" -> {"answer": 1}',
        "",
        f'Message: "{flat(message, 400)}"',
        "Versions: " + " ".join(f'{number}. "{flat(text, 300)}"' for number, text in enumerate(versions, 1)) + " ->",
        'Reply with ONLY the JSON object: {"answer": N}',
    ])


def arbitrate_kept_fact(
    message: str,
    versions: list[str],
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> int | None:
    """Which of ``versions`` (the message with more of its first words left off each time) is the fact a keep asks to
    keep: its place from 1, or None when nothing judged it."""
    if not str(message or "").strip() or len(versions) < 2:
        return None
    prompt = _kept_fact_prompt(message, versions)
    reader = _numbers_reader(len(versions))
    model = _judge_model_for(source_context)
    if not model:
        picked = _judged_for_the_turn(prompt, source_context, reader)
    else:
        picked = arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="kept_fact_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=reader,
        )
    numbers = [int(number) for number in str(picked or "").split(",") if number.strip().isdigit() and int(number) > 0]
    return numbers[0] if len(numbers) == 1 else None


#: At most this many tools (the built-in ones asked about, then the added plugins) are put to one tool-ask judgement.
#: Eight cut the ninth added plugin off from any language but its manifest's (outside review of 261a0389, 2026-11-22).
PLUGIN_ASK_CHOICES = 32
_PLUGIN_ASK_CHARS = 360
#: With more tools than this in one question, each is described more briefly so the question stays one short read.
_PLUGIN_ASK_FULL_CHOICES = 8
_PLUGIN_ASK_BRIEF_CHARS = 180


def _plugin_ask_prompt(message: str, previous: str, plugins: list[str], material: str = "") -> str:
    """One question over a numbered list: which of the listed tools does the message ask the assistant to use?

    The list is the tools' own names and descriptions (an added plugin's as its maker wrote it). The examples are
    deliberately about other tools and in several languages: a person asks in their own words and their own language,
    and a plugin is often added for exactly that language. More than one can be asked for in one message.

    Each choice is written between double quotes as data (`core.plugin_identity.prompt_data`): a maker's description
    that carried a quote, a brace or a line break could end its own choice and add a worked example of its own to the
    question. VOOL's own choices hold none of those characters and reach the judge word for word.

    "None of them" is a choice of its own, numbered 0 and listed first. Without it a small model reading a message no
    tool fits tended to name the first tool: "kiek bus 23 kart 4?" (23 times 4) was judged as the first built-in,
    Reminders, on qwen3:8b (memory-faults run on b43e6aced, 2026-11-22), and the person got an approval card to set a
    reminder instead of 92. The tools keep their numbers from 1."""
    from core.plugin_identity import prompt_data

    flat = lambda text, n: " ".join(str(text or "").split())[:n]  # noqa: E731
    chars = _PLUGIN_ASK_CHARS if len(plugins) <= _PLUGIN_ASK_FULL_CHOICES else _PLUGIN_ASK_BRIEF_CHARS
    none = '0. "None of them: the message asks for no tool below."'
    lines = [
        "A person wrote to their assistant. The assistant has the tools below.",
        "Question: which of these tools does the message ask the assistant to USE, in any language and any words: to "
        "look something up with it, work something out with it, or do with it what the tool says it does?",
        'Answer {"answer": [N]} with the number of that tool, or several numbers when it asks for several.',
        'Answer {"answer": [0]} (none of them) when the message only talks about the same subject, asks for advice, an '
        "explanation, an opinion, a how-to or a sum the assistant can work out itself, asks for something else, or "
        "asks nothing a tool does. The order of the tools says nothing about which one is meant.",
        "A short follow-up (\"and now?\", \"same for the other one\") asks for the tool its previous message asked for.",
        "",
        f'Tools: {none} 1. "Word counter: counts the words and characters in a text." 2. "Flight board: shows the live '
        'status of a flight by its flight number." Message: "is LX 1440 delayed today?" -> {"answer": [2]}',
        f'Tools: {none} 1. "Alarm clock: rings at a time the person sets." 2. "Word counter: counts the words and '
        'characters in a text." Message: "wie viele Wörter hat: der Hund schläft im Garten" -> {"answer": [2]}',
        f'Tools: {none} 1. "Flight board: shows the live status of a flight by its flight number." '
        'Message: "how do airlines choose flight numbers?" -> {"answer": [0]}',
        f'Tools: {none} 1. "Alarm clock: rings at a time the person sets." 2. "Flight board: shows the live status of '
        'a flight by its flight number." Message: "¿mi vuelo IB3456 ya salió?" -> {"answer": [2]}',
        f'Tools: {none} 1. "Word counter: counts the words and characters in a text." 2. "Flight board: shows the live '
        'status of a flight by its flight number." Message: "skaičiuok žodžius šiame laiške ir pasakyk ar LX 1440 '
        'vėluoja" -> {"answer": [1, 2]}',
        f'Tools: {none} 1. "Alarm clock: rings at a time the person sets." 2. "Word counter: counts the words and '
        'characters in a text." Message: "combien font 18 fois 7 ?" -> {"answer": [0]}',
        f'Tools: {none} 1. "Word counter: counts the words and characters in a text." '
        'Message: "écris-moi un petit poème sur la mer" -> {"answer": [0]}',
        f'Tools: {none} 1. "Flight board: shows the live status of a flight by its flight number." '
        'Previous message: "status of flight LX 1440 please" Message: "and AF 220?" -> {"answer": [1]}',
        f'Tools: {none} 1. "Alarm clock: rings at a time the person sets." 2. "Flight board: shows the live status of '
        'a flight by its flight number." Message: "what should I pack for a long flight?" -> {"answer": [0]}',
        "",
        f"Tools: {none} " + " ".join(f'{number}. "{prompt_data(plugin, chars)}"' for number, plugin in enumerate(plugins, 1)),
    ]
    if str(previous or "").strip():
        lines.append(f'Previous message: "{flat(previous, 240)}"')
    if str(material or "").strip():
        # A pasted email or message is the ask's material, already in the message: shown as such, so a short ask
        # over it ("the gist of this?") is not read as an ask to open a file (gate18 on bb5351e0e: a pasted German
        # mail under "Could you give me the gist of this?" was judged "read a file" and searched the Desktop).
        lines.append("The person pasted the text below into the message itself. It is already here: summing it up, "
                     "translating it, or answering about it needs no tool. Judge only what the person asks.")
        lines.append(f'Pasted text: "{prompt_data(material, 240)}"')
    lines.append(f'Message: "{flat(message, 400)}" ->')
    lines.append('Reply with ONLY the JSON object: {"answer": [N, ...]}, or {"answer": [0]} for none of them')
    return "\n".join(lines)


def _numbers_reader(count: int) -> Callable[[str], str | None]:
    def read(content: str) -> str | None:
        """Strict: one JSON object whose ``answer`` is a list of whole numbers from 1 to the count (or one such number,
        0 for none); anything else is None. Returned as the numbers joined by commas ("0" for none)."""
        match = re.search(r"\{[^{}]*\}", str(content or ""), re.DOTALL)
        try:
            raw = json.loads(match.group(0)) if match else None
        except json.JSONDecodeError:
            return None
        value = raw.get("answer") if isinstance(raw, dict) else None
        values = value if isinstance(value, list) else [value]
        picked: list[int] = []
        for item in values:
            if isinstance(item, str) and item.strip().isdigit():
                item = int(item.strip())
            if isinstance(item, bool) or not isinstance(item, int) or not 0 <= item <= count:
                return None
            if item and item not in picked:
                picked.append(item)
        # "0" for none: an empty string reads as a failed call on the turn's ledger.
        return ",".join(str(number) for number in picked) or "0"

    return read


def arbitrate_plugin_ask(
    message: str,
    plugins: list[str],
    *,
    previous: str = "",
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
    material: str = "",
) -> tuple[int, ...] | None:
    """Which of the listed tools a message asks to use: their places in ``plugins`` from 1 (empty for none), or None
    when nothing judged it. ``plugins`` are the tools' descriptions (an added plugin's as its maker wrote it). Same call
    path as the other judgements (the loaded local model, or the judge bound for the turn; the judgement role on the
    turn's ledger). None and () change nothing for the caller."""
    asked = [str(plugin or "") for plugin in plugins][:PLUGIN_ASK_CHOICES]
    if not str(message or "").strip() or not any(plugin.strip() for plugin in asked):
        return None
    prompt = _plugin_ask_prompt(message, previous, asked, material)
    reader = _numbers_reader(len(asked))
    model = _judge_model_for(source_context)
    if not model:
        named = _judged_for_the_turn(prompt, source_context, reader)
    else:
        named = arbitrate_followup(
            "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
            prompt=prompt, operation="plugin_ask_arbitration", model=model,
            runner_role="general", call_role=_judgement_role(), parse=reader, patient=True,
            timeout_s=_LOAD_TIMEOUT_S,
        )
    if named is None:
        return None
    return tuple(int(number) for number in str(named).split(",") if number.strip() and int(number) > 0)


def _lasting_fact_prompt(sentence: str) -> str:
    """A balanced yes/no: is a sentence said in passing a lasting fact about the person's private life?

    The question is about PRIVATE life on purpose. Asked whether a sentence is "a lasting fact about the person's
    life", the local model said yes to half of a set of plain work remarks ("the staging database is out of disk",
    "the client moved the deadline to Friday"; the fix mission's probe of 2026-11-17), and a row written from each
    of those would fill memory with the day's work."""
    flat = " ".join(str(sentence or "").split())[:400]
    return "\n".join([
        "A person said one sentence to their assistant in passing. They did not ask for it to be remembered.",
        "Question: does the sentence tell a lasting fact about the person's PRIVATE life?",
        'Answer {"answer": "yes"} only when it is about their home and belongings and where those are kept or go, '
        "their family, friends, neighbours or pets, their health and body, what they eat and drink, their habits and "
        "routines, or a standing arrangement in their personal life, and it will still be true next month. "
        'It counts even with no "I" or "my" in it.',
        'Answer {"answer": "no"} when it is about work or a project (code, builds, systems, files, documents, '
        "drafts, charts, clients, suppliers, deadlines, meetings), about this conversation, about the world at "
        "large or general knowledge, about today's mood, weather, traffic or a one-off event, or something imagined.",
        "",
        'Said: "the spare duvet lives in the top of the hall cupboard." -> {"answer": "yes"}',
        'Said: "the export job timed out twice on the staging box." -> {"answer": "no"}',
        'Said: "our neighbour Petra feeds the cat when we are away." -> {"answer": "yes"}',
        'Said: "that last paragraph reads much better than the first draft." -> {"answer": "no"}',
        'Said: "the bike with the red frame is Jonas\'s, mine is the grey one." -> {"answer": "yes"}',
        'Said: "the supplier pushed the delivery date to next week." -> {"answer": "no"}',
        'Said: "peppermint tea settles me after a long shift." -> {"answer": "yes"}',
        'Said: "bees can recognise human faces." -> {"answer": "no"}',
        'Said: "the gate at the allotment sticks unless you lift it." -> {"answer": "yes"}',
        'Said: "the report template looks fine now." -> {"answer": "no"}',
        'Said: "ugh, the wifi dropped twice during that call." -> {"answer": "no"}',
        'Said: "suppose the train were cancelled and we had to drive." -> {"answer": "no"}',
        "",
        f'Said: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def _standing_state_prompt(sentence: str) -> str:
    """A balanced yes/no: does a sentence say how things ARE in the person's private life, not what HAPPENED?

    The second question of the keep step's judgement, asked only of a sentence the first one
    (`_lasting_fact_prompt`) read as a lasting private fact. Measured on the real app (2026-11-17), the first
    question alone said yes to single past events ("I lost one stirrup leather last week", "i dropped one rating
    point at the last tournament") and each wrote a memory row. This question holds that line and is weaker than
    the first on work remarks (the fix mission's probe: asked alone it read "the pipeline is green again" as a
    yes), so neither is asked alone: a sentence is kept only on a yes to both."""
    flat = " ".join(str(sentence or "").split())[:400]
    return "\n".join([
        "A person said one sentence to their assistant in passing. They did not ask for it to be remembered.",
        "Question: does the sentence say how things ARE in the person's PRIVATE life, in a way that will still hold "
        "next month?",
        'Answer {"answer": "yes"} only when it tells a standing state, habit, taste, routine or arrangement of '
        "their private life: where their things are kept or go, who the people and animals around them are and what "
        "they do, what suits or upsets their body, what they eat and drink, what they regularly do. "
        'It counts even with no "I" or "my" in it.',
        'Answer {"answer": "no"} when it tells something that HAPPENED: one event at one time, however personal '
        "(something lost, broken, bought, won, dropped, a visit, an accident, a day out).",
        'Answer {"answer": "no"} when it is about work or a project (code, builds, systems, files, documents, '
        "drafts, charts, clients, suppliers, deadlines, meetings), about this conversation, about the world at "
        "large or general knowledge, about today's mood, weather or traffic, or something imagined.",
        "",
        'Said: "the spare duvet lives in the top of the hall cupboard." -> {"answer": "yes"}',
        'Said: "I left my umbrella on the bus." -> {"answer": "no"}',
        'Said: "our neighbour Petra feeds the cat when we are away." -> {"answer": "yes"}',
        'Said: "the export job timed out twice on the staging box." -> {"answer": "no"}',
        'Said: "the bike with the red frame is Jonas\'s, mine is the grey one." -> {"answer": "yes"}',
        'Said: "we had the boiler serviced on Tuesday." -> {"answer": "no"}',
        'Said: "peppermint tea settles me after a long shift." -> {"answer": "yes"}',
        'Said: "that last paragraph reads much better than the first draft." -> {"answer": "no"}',
        'Said: "the gate at the allotment sticks unless you lift it." -> {"answer": "yes"}',
        'Said: "my sister came up for the bank holiday." -> {"answer": "no"}',
        'Said: "bees can recognise human faces." -> {"answer": "no"}',
        'Said: "the dog chewed through the hall rug." -> {"answer": "no"}',
        'Said: "the supplier pushed the delivery date to next week." -> {"answer": "no"}',
        'Said: "suppose the train were cancelled and we had to drive." -> {"answer": "no"}',
        "",
        f'Said: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def _told_as_fact_prompt(sentence: str) -> str:
    """A balanced yes/no: is a sentence TELLING how something in the person's life is, or is it a request to the
    assistant or something the person is only thinking of?

    The third question of the keep step's judgement, asked only of a sentence the first two read as a lasting
    private fact that says how things are. Measured on the served cb32d1b6 (the before/after rerun of 2026-11-18 and
    a fresh set after it): "rename the soccer video so we know its nadia's", "I'm thinking of painting the box room
    sage green." and "maybe we'll swap the hallway carpet for oak boards one day." each read yes to both and wrote a
    memory row with 'Saved to memory: "..."'. Neither question asks what KIND of sentence it is: both take for
    granted that it states something. Putting that into the second question's wording was tried and measured
    (the fix mission's probe): the two rerun sentences still read yes. Asked by itself it reads them no.

    The first two questions read 11 of 12 fresh maybe / one-day / we-will-probably sentences as yes to both, and
    this question's first wording still read 5 of those 12 as yes ("we'll probably move the piano upstairs at some
    point."; on the real app that cut kept "maybe we'll swap the hallway carpet for oak boards one day."). This
    wording names what has not happened and is not settled. Measured on a set held out from its shaping: 12 of 12
    standing facts that sound like plans read yes, 12 of 12 requests and unsettled things read no; over the
    probe's sets, 72 of 72 lasting sentences read yes."""
    flat = " ".join(str(sentence or "").split())[:400]
    return "\n".join([
        "A person said one sentence to their assistant.",
        "Question: is the person TELLING the assistant how something in their life is?",
        'Answer {"answer": "yes"} when the sentence states a fact that already holds: how something is, where '
        "something is kept, who someone is, what suits them, or what they or others regularly do.",
        'Answer {"answer": "no"} when the sentence asks or tells the assistant to DO something (a task: change, move, '
        'name, sort, find, make or send something, or forget or erase what it was told), with or without "please".',
        'A sentence that states a fact and then asks the assistant not to keep it still states the fact: '
        '{"answer": "yes"}.',
        'Answer {"answer": "no"} when the sentence asks the assistant to TELL or REMIND the person of something, with '
        "or without a question mark: that is a question, not a fact.",
        'Answer {"answer": "no"} when the sentence is about something that has not happened and is not settled: '
        "something the person will probably, may, might or could do some time, is thinking of, would like, or has "
        "not decided.",
        'Answer {"answer": "no"} when the sentence is a sum or a calculation: numbers with a word for adding, taking '
        "away, multiplying or dividing between them, asked or stated, in any language and however it is spelled. "
        "That is a task for the assistant, not a fact about their life.",
        "",
        'Said: "the spare duvet lives in the top of the hall cupboard." -> {"answer": "yes"}',
        'Said: "padalink 84 is 12" -> {"answer": "no"}',
        'Said: "pamiršk, ką sakiau apie mano dviratį" -> {"answer": "no"}',
        'Said: "mano katė vardu Murka, bet to neįsimink" -> {"answer": "yes"}',
        'Said: "turn the scanned receipt the right way up for me." -> {"answer": "no"}',
        'Said: "our neighbour Petra feeds the cat when we are away." -> {"answer": "yes"}',
        'Said: "I\'m tempted to take up pottery in the autumn." -> {"answer": "no"}',
        'Said: "we go to my mother\'s for Christmas every year." -> {"answer": "yes"}',
        'Said: "copy the wedding pictures onto the stick so gran can have them." -> {"answer": "no"}',
        'Said: "peppermint tea settles me after a long shift." -> {"answer": "yes"}',
        'Said: "we\'ll probably get the drive resurfaced at some stage." -> {"answer": "no"}',
        'Said: "the gate at the allotment sticks unless you lift it." -> {"answer": "yes"}',
        'Said: "one day I\'ll learn to sail." -> {"answer": "no"}',
        'Said: "erinnere mich, wo der Ersatzschlüssel liegt" -> {"answer": "no"}',
        'Said: "my brother takes the dog on Thursdays." -> {"answer": "yes"}',
        'Said: "we could put bunk beds in the back room eventually." -> {"answer": "no"}',
        "",
        f'Said: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def render_in_language(
    text: str,
    language: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``text`` rewritten in ``language`` (an English language name) by the model that answers the turn, or None.

    For words VOOL composed itself (a fast path's reply, a fallback notice) on a turn asked in another language. Same
    model and same sealed site as the turn's judgements: the loaded local model, else the judge bound for the turn
    (the owner's own model). The caller checks that nothing but the wording changed; None leaves the text as it is."""
    body = str(text or "").strip()
    name = str(language or "").strip()
    if not body or not name:
        return None
    prompt = (
        f"Rewrite the message below in {name}. Keep every number, date, amount, file name, folder path, web address, "
        "quoted text, code and list item exactly as it is written, and keep the line breaks. Do not add, drop or "
        "explain anything. Reply with the rewritten message only.\n\nMESSAGE:\n" + body
    )

    def raw(content: str) -> str | None:
        clean = str(content or "").strip()
        return clean or None

    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context, parse=raw)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="reply_language_render", model=model, runner_role="general", call_role=_judgement_role(),
        parse=raw, timeout_s=60.0, max_output_tokens=min(2048, 64 + len(body) // 2), json_format=False,
    )


def arbitrate_lasting_fact(
    sentence: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a sentence said in passing states a lasting fact about the person's own life: ``"yes"`` / ``"no"``,
    or None when nothing judged it.

    The keep step keeps what the person states about their life without being asked. Its readers know such a
    statement by shape ("my ... is ...", "I'm allergic to ..."), and people mention lasting things in any shape
    ("lavender oil on the pillow eases my hay fever"); the same shapes carry moods, remarks about the task and
    talk about the world. So for a sentence no shape lists, the loaded local model is asked this one yes/no, like
    the keep ask (same lane, sealed site, ledger role). None keeps nothing: no fact is written on a guess."""
    if not str(sentence or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_lasting_fact_prompt(sentence), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_lasting_fact_prompt(sentence), operation="lasting_fact_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def arbitrate_standing_state(
    sentence: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a sentence says how things are in the person's private life rather than something that happened
    once: ``"yes"`` / ``"no"``, or None when nothing judged it. The keep step's second question
    (`_standing_state_prompt` says why there are two). None keeps nothing."""
    if not str(sentence or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_standing_state_prompt(sentence), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_standing_state_prompt(sentence), operation="standing_state_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def _web_ask_prompt(message: str, previous: str = "") -> str:
    """A balanced yes/no: does the message need the internet, or can it be answered from what anyone knows?

    Its own question because the tool judgement over a list reads almost any question as one for the web: on the app
    from source (qwen3:8b, 2026-11-22) "Kas yra fotosintezė?", "Was ist ein schwarzes Loch?" and "¿Quién escribió Don
    Quijote?" were each picked for the web there, and with Web lookups off such a pick refuses an ordinary question.

    The person's own files are no web page's either. Benchmark on 21d4d4046 (qwen3:8b): a question about a scanned PDF
    in the home folder was answered "Web lookups are off". Probe g58 on the Mac: the files line read 10 of 10 file
    questions no (8 of 10 before) and 10 of 10 web questions still yes."""
    flat = " ".join(str(message or "").split())[:400]
    before = " ".join(str(previous or "").split())[:300].replace('"', "'")
    return "\n".join([
        "A person wrote one message to their assistant.",
        "Question: does answering it need the INTERNET: does it ask to search or look something up online or on a web "
        "page, or ask for something that changes and only the internet knows now (today's news, weather, prices, "
        "opening hours, timetables, scores)?",
        'Answer {"answer": "no"} when an encyclopedia, a textbook or general knowledge answers it (what something is, '
        "who wrote or made something, how something works, a capital, a definition, facts and figures a reference "
        "book gives (the calories or vitamins in a food, how tall a mountain is, how far apart two cities are), "
        "maths, counting days or dates "
        "from today's date, the time or date now here or in any city or country: the computer's clock gives it), or "
        "when it asks to write, translate or explain something.",
        'Answer {"answer": "no"} as well when the message only TELLS the assistant something (the person\'s own news, '
        "what happened to them or their people, how they feel) and asks nothing to be found out, and when it asks "
        "about the person's own life, people or things (what they own, where they keep something, what they told "
        "the assistant), or about their own files, folders, documents, notes, photos or scans on this computer: no web "
        "page knows that.",
        "",
        'Message: "search online for the opening hours of the Louvre" -> {"answer": "yes"}',
        'Message: "big news, my brother finally sold his old car!" -> {"answer": "no"}',
        'Message: "what is in the news about the strike today?" -> {"answer": "yes"}',
        'Message: "puikios žinios, egzaminą išlaikiau" -> {"answer": "no"}',
        'Message: "sag mir nochmal, wie mein Hund heißt" -> {"answer": "no"}',
        'Message: "what does the scanned lease in my Downloads say about pets?" -> {"answer": "no"}',
        'Message: "kiek kainavo pagal sąskaitą, kuri yra mano Dokumentuose?" -> {"answer": "no"}',
        'Message: "who painted the Mona Lisa?" -> {"answer": "no"}',
        'Message: "kokie šiandien orai Klaipėdoje?" -> {"answer": "yes"}',
        'Message: "kas yra gravitacija?" -> {"answer": "no"}',
        'Message: "kiek kalorijų turi vidutinis bananas?" -> {"answer": "no"}',
        'Message: "wie steht das Spiel Bayern gegen Dortmund gerade?" -> {"answer": "yes"}',
        'Message: "wie funktioniert ein Kühlschrank?" -> {"answer": "no"}',
        'Message: "how many days till christmas then" -> {"answer": "no"}',
        'Message: "kiek dienų liko iki Joninių?" -> {"answer": "no"}',
        'Message: "busca en internet el precio del billete de tren a Madrid" -> {"answer": "yes"}',
        'Message: "¿cuál es la capital de Perú?" -> {"answer": "no"}',
        'Message: "che ore sono adesso a Toronto?" -> {"answer": "no", "zone": "America/Toronto"}',
        'Message: "jaki dziś dzień tygodnia w Sydney?" -> {"answer": "no", "zone": "Australia/Sydney"}',
        'Message: "welcher Tag ist heute?" -> {"answer": "no"}',
        "",
        'When it asks the time or date now in a place it names, add that place\'s IANA time zone as "zone". A message '
        "that names no place gets no zone.",
        *([
            "A message that points back with 'it', 'he', 'she' or 'there' asks about what the earlier message asked; "
            "answer for that. A message that asks to search or look something up online is yes whatever came before.",
            'Earlier: "my sister moved to Leeds" Message: "search online for train times to Leeds on Friday" -> '
            '{"answer": "yes"}',
            'Earlier: "who discovered penicillin?" Message: "where was he from?" -> {"answer": "no"}',
            'Earlier: "what is the largest desert in Asia?" Message: "how big is it?" -> {"answer": "no"}',
            f'Earlier: "{before}"',
        ] if before else []),
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_web_ask(
    message: str,
    *,
    previous: str = "",
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a message needs the internet: ``"yes"`` / ``"no"`` (``"no|<IANA zone>"`` for the time or date now in a
    place), or None when nothing judged it. Asked only after the tool judgement picked the web (core.plugin_ask); None
    and "no" keep the web out of the turn."""
    if not str(message or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_web_ask_prompt(message, previous), source_context, _web_ask_reader)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_web_ask_prompt(message, previous), operation="web_ask_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(), parse=_web_ask_reader,
    )


def _clock_ask_prompt(message: str) -> str:
    """Whether a message asks what the time or date is NOW, here or in a place, and that place's time zone.

    Asked only of a message the web question read as needing the internet, when it names a city VOOL knows or Web
    lookups are off (core.online_asks.web_ask_verdict). iMac gate24 on a1cf06d6d (qwen3:8b): "Que horas são agora em
    Lisboa?" and a Danish ask for the time in Tokyo were read as web asks even with the clock named in the web
    question, and were refused "Web lookups are off". The zone is asked for because a place is named in the person's
    language ("Lisboa", "Tokio"); the runtime checks it against the time zone database before using it."""
    flat = " ".join(str(message or "").split())[:300].replace('"', "'")
    return "\n".join([
        "A person wrote one message to their assistant. Question: does it ask what the time or the date is NOW, here or "
        "in a city or country? The computer's clock answers that.",
        'If yes, also give the IANA time zone of the place it names ("" when it names none): '
        '{"answer": "yes", "zone": "Asia/Seoul"}.',
        'Answer {"answer": "no"} when it asks anything else about the place: weather, prices, news, opening hours, '
        "how many people live there, what to see, when something happens there.",
        "",
        'Message: "is it already morning in Seoul?" -> {"answer": "yes", "zone": "Asia/Seoul"}',
        'Message: "kiek valandų dabar Rygoje?" -> {"answer": "yes", "zone": "Europe/Riga"}',
        'Message: "quelle date est-on à Auckland ?" -> {"answer": "yes", "zone": "Pacific/Auckland"}',
        'Message: "hvad er klokken nu?" -> {"answer": "yes", "zone": ""}',
        'Message: "how many people live in Cairo?" -> {"answer": "no"}',
        'Message: "wie wird das Wetter morgen in Madrid?" -> {"answer": "no"}',
        'Message: "a che ora apre il museo a Parigi?" -> {"answer": "no"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object.',
    ])


def _clock_ask_reader(content: str) -> str | None:
    """"no", "yes", or "yes|<zone>" when the judge named a zone the time zone database knows."""
    return _answer_with_zone(content, "yes")


def _web_ask_reader(content: str) -> str | None:
    """"yes", "no", or "no|<zone>": the web question's "no" for the time or date now in a place carries the place's zone.

    iMac gate25 on cbcb090a4 (qwen3:8b, Web lookups off): "Która godzina jest teraz w Nowym Jorku?" was read "no" for
    the web, rightly, but the city is named in Polish, so the turn's facts held no time there and the model gave the
    computer's own time with a New York label. The zone the judge names is checked against the time zone database."""
    return _answer_with_zone(content, "no")


def _answer_with_zone(content: str, zoned: str) -> str | None:
    """A yes/no answer, with "|<zone>" added to the `zoned` answer when the judge named a known IANA zone."""
    verdict = _named_answer(content, {"yes": "yes", "no": "no"})
    if verdict != zoned:
        return verdict
    zone = ""
    try:
        start, end = str(content or "").find("{"), str(content or "").rfind("}")
        data = json.loads(str(content)[start:end + 1]) if 0 <= start < end else {}
        zone = str(data.get("zone") or "").strip() if isinstance(data, dict) else ""
    except Exception:
        zone = ""
    if zone:
        try:
            from zoneinfo import ZoneInfo

            ZoneInfo(zone)
        except Exception:
            zone = ""
    return f"{verdict}|{zone}" if zone else verdict


def arbitrate_clock_ask(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` (or ``"yes|<IANA zone>"``) when the message asks the current time or date, here or in a place;
    ``"no"`` when it asks something else; None when nothing judged it."""
    if not str(message or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_clock_ask_prompt(message), source_context, _clock_ask_reader)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_clock_ask_prompt(message), operation="clock_ask_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(), parse=_clock_ask_reader,
    )


def _own_language_prompt(words: str) -> str:
    """Which language the person's own words are in, asked only of the words in front of a pasted mail or message.

    The letters of a few plain words name no single language ("Vad handlar det här mejlet om?" holds an "ä" that
    Swedish, German, Finnish and Estonian share), so the reply line said "the language of the person's own words",
    and qwen3:8b answered in the paste's English (iMac gates 27, 28 and 30: Polish, German and Swedish asks over
    English mail). Named ("Respond in Spanish."), the same model answered in the person's language (gate26)."""
    from core.response_language_policy import LANGUAGE_NAMES

    flat = " ".join(str(words or "").split())[:300].replace('"', "'")
    codes = ", ".join(sorted(LANGUAGE_NAMES))
    return "\n".join([
        "Which language are these words written in? Answer with its two-letter code, one of: " + codes + '.',
        "",
        'Words: "can you sum this up for me?" -> {"answer": "en"}',
        'Words: "kas čia parašyta?" -> {"answer": "lt"}',
        'Words: "was steht in dieser Nachricht?" -> {"answer": "de"}',
        'Words: "hvad står der her?" -> {"answer": "da"}',
        'Words: "resume esto, por favor" -> {"answer": "es"}',
        "",
        f'Words: "{flat}" ->',
        'Reply with ONLY the JSON object.',
    ])


def _own_language_reader(content: str) -> str | None:
    from core.response_language_policy import LANGUAGE_NAMES

    return _named_answer(content, {code: code for code in LANGUAGE_NAMES})


def arbitrate_own_language(
    words: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """The two-letter code of the language the words are in, or None when nothing judged it."""
    if not str(words or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_own_language_prompt(words), source_context, _own_language_reader)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_own_language_prompt(words), operation="own_language_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(), parse=_own_language_reader,
    )


def _whole_memory_prompt(message: str) -> str:
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        "Does this message ask the assistant to tell EVERYTHING it remembers about the person (the whole list of what",
        "they told it), rather than one particular thing? Answer yes or no. Any language.",
        "",
        'Message: "what are all the things you remember about me?" -> {"answer": "yes"}',
        'Message: "what is my dog called?" -> {"answer": "no"}',
        'Message: "ką apie mane žinai?" -> {"answer": "yes"}',
        'Message: "kur laikau savo dviratį?" -> {"answer": "no"}',
        'Message: "Was hast du dir alles über mich gemerkt?" -> {"answer": "yes"}',
        'Message: "Wie heißt mein Zahnarzt?" -> {"answer": "no"}',
        'Message: "¿qué sabes de mí?" -> {"answer": "yes"}',
        'Message: "what did I say my locker code was?" -> {"answer": "no"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def _particular_ask_prompt(message: str) -> str:
    """The other side of `_whole_memory_prompt`, asked as its own question: does the message ask for one particular
    thing? On the gate iMac (0c3d44046) qwen3:8b answered the whole-memory question "yes" three times of three for
    "what's the name of Ona's goat?" and "which locker did I say I use at the gym?", and an unrelated saved fact was
    answered as if it were the goat's name. A question the person asks about one thing is never the whole list."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        "Does this message ask about one particular thing (a name, a place, a number, a code, a date, a person, a pet,",
        "an object), rather than for everything the assistant remembers? Answer yes or no. Any language.",
        "",
        'Message: "what\'s my neighbour\'s dog called?" -> {"answer": "yes"}',
        'Message: "what do you remember about me?" -> {"answer": "no"}',
        'Message: "kokia mano spintelės kodas?" -> {"answer": "yes"}',
        'Message: "ką apie mane žinai?" -> {"answer": "no"}',
        'Message: "Wo habe ich mein Fahrrad abgestellt?" -> {"answer": "yes"}',
        'Message: "Was hast du dir alles über mich gemerkt?" -> {"answer": "no"}',
        'Message: "list everything I told you" -> {"answer": "no"}',
        'Message: "which gym did I say I go to?" -> {"answer": "yes"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_particular_ask(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a recall asks about one particular thing: ``"yes"`` / ``"no"``, or None when nothing judged it. Asked
    only after `arbitrate_whole_memory_ask` said yes (core.persistent_memory)."""
    if not str(message or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_particular_ask_prompt(message), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_particular_ask_prompt(message), operation="particular_ask_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def _answered_in_chat_prompt(question: str, earlier: list[str]) -> str:
    """Whether the person's earlier messages in this chat tell the answer to a question about their own life."""
    flat = " ".join(str(question or "").split())[:300].replace('"', "'")
    lines = [" ".join(str(m or "").split())[:300].replace('"', "'") for m in list(earlier)[-10:]]
    said = "\n".join(f'- "{line}"' for line in lines if line) or "- (none)"
    return "\n".join([
        "Below are the person's earlier messages in this chat, then a question they ask now.",
        "Does one of the earlier messages tell the answer to the question? Answer yes or no. Any language.",
        "",
        "Example: earlier: \"my sister's dog is called Bruno\". Question: \"what's my sister's dog called?\" ->",
        '{"answer": "yes"}',
        "Example: earlier: \"what's Ona's goat called?\". Question: \"what kind of cat does Jonas have?\" ->",
        '{"answer": "no"}',
        "",
        "Earlier messages:",
        said,
        f'Question: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_answered_in_chat(
    question: str,
    earlier: list[str],
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether this chat's earlier messages hold the answer to a recall nothing saved answers: ``"yes"`` / ``"no"``,
    or None when nothing judged it (core.persistent_memory)."""
    if not str(question or "").strip() or not earlier:
        return None
    prompt = _answered_in_chat_prompt(question, earlier)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="answered_in_chat_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
    )


def _world_follow_up_prompt(question: str, earlier: list[str]) -> str:
    """Whether a question nothing saved answers asks about the world rather than about the person's own life.

    The memory question reads a message alone, so a follow-up that points back with "he" or "there" can read as a
    recall: "who wrote the novel Moby-Dick?" then "when was he born?" was judged a recall, nothing saved named it, this
    chat's messages do not tell the answer, and the reply was "I don't have that saved" (iMac gate31 on ceadac1d4). A
    question about a book, a public person or a place the chat asks about is the model's to answer."""
    flat = " ".join(str(question or "").split())[:300].replace('"', "'")
    lines = [" ".join(str(m or "").split())[:300].replace('"', "'") for m in list(earlier)[:6]][::-1]
    said = "\n".join(f'- "{line}"' for line in lines if line) or "- (none)"
    return "\n".join([
        "Below are the person's earlier messages in this chat, then a question they ask now.",
        "Is the question about the world (a public person, a book, a film, a place, history, science), reading 'he',",
        "'she', 'it' or 'there' as what the earlier messages ask about? A question about the person themselves, their",
        "family, friends, pets, home or things is no. Answer yes or no. Any language.",
        "",
        "Example: earlier: \"who painted the Mona Lisa?\". Question: \"where did he grow up?\" -> {\"answer\": \"yes\"}",
        "Example: earlier: \"koks aukščiausias Afrikos kalnas?\". Question: \"kiek jis aukštas?\" -> {\"answer\": \"yes\"}",
        "Example: earlier: \"my neighbour Rūta just got a parrot\". Question: \"what's it called?\" -> {\"answer\": \"no\"}",
        "Example: earlier: \"hi there\". Question: \"where do I keep my passport?\" -> {\"answer\": \"no\"}",
        "",
        "Earlier messages:",
        said,
        f'Question: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_world_follow_up(
    question: str,
    earlier: list[str],
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` when a recall nothing saved answers asks about the world (what the chat talks about, or in a new chat
    the world at large), ``"no"`` when it is about the person's own life, None when nothing judged it
    (core.persistent_memory)."""
    if not str(question or "").strip():
        return None
    prompt = _world_follow_up_prompt(question, list(earlier or []))
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="world_follow_up_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
    )


def _own_papers_ask_prompt(question: str) -> str:
    """Whether a question that no tool and no memory reading claimed may be answered by a paper the person keeps.

    The judges read a question about the person's own home, money or plans as plain chat when it names no file, no
    memory and no tool: on the iMac (gate72 on 5a77c9176, qwen3:8b) the cost of a repair the person's own estimate
    gives was answered with general advice, and the estimate was never opened. Such a paper rarely shares a word
    with the question."""
    flat = " ".join(str(question or "").split())[:400].replace('"', "'")
    return "\n".join([
        "A person asks their assistant a question. Could the answer be a fact written in a paper or file the person",
        "keeps: a quote, a bill, a booking, a policy, a letter, a statement, a timetable, a report or another record",
        "of their own? Any language, any words. Such a paper rarely uses the words of the question.",
        "yes = it asks about the person's own life (their home, family, pets, money, plans, appointments, vehicles,",
        "health) for something such a paper would state: an amount, a date, a time, a name, a number, a term.",
        "no = general knowledge or the world, advice or how-to, small talk, an opinion, a question about the",
        "assistant, or something worked out from the question's own words.",
        "",
        'Question: "what did the electrician quote us for the sockets?" -> {"answer": "yes"}',
        'Question: "kada baigiasi mūsų buto nuomos sutartis?" -> {"answer": "yes"}',
        'Question: "how much is our monthly gym fee?" -> {"answer": "yes"}',
        'Question: "what is the tallest mountain in Africa?" -> {"answer": "no"}',
        'Question: "how do I unclog a sink?" -> {"answer": "no"}',
        'Question: "how are you today?" -> {"answer": "no"}',
        'Question: "if I save 50 a week, how much is that in a year?" -> {"answer": "no"}',
        "",
        f'Question: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_own_papers_ask(
    question: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` when a question no lane claimed may be answered by a paper the person keeps, ``"no"`` when it is
    about the world, advice or small talk, None when nothing judged it (core.clean_loop.route)."""
    if not str(question or "").strip():
        return None
    prompt = _own_papers_ask_prompt(question)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="own_papers_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
        # Asked even while the model's breaker is open, like the tool ask: without it a question about the owner's own
        # papers is answered from nothing. On the iMac (gate73 on 9cd9f2095) the turn's first judgement took 8.8 s
        # while the model loaded, and this one came back unasked within 130 ms.
        patient=True,
    )


def _continues_ask_prompt(message: str, earlier: str) -> str:
    """Whether a short message right after a question about the person's own files asks more about that question.

    By time and length alone such a message was taken as a follow-up and answered from the earlier question's file:
    on the iMac (gate72 on 5a77c9176, qwen3:8b) a question of its own about an eye test got the dentist note before
    it, and small talk got the heating bill."""
    flat = " ".join(str(message or "").split())[:300].replace('"', "'")
    before = " ".join(str(earlier or "").split())[:300].replace('"', "'")
    return "\n".join([
        "A person asked their assistant something, then wrote a new message. Does the new message continue the",
        "earlier one: does it ask more about the same thing (it points back at it, or only makes sense with it)?",
        "A new question of its own, another matter, small talk or a greeting is no. Any language.",
        "",
        'Earlier: "what does the plumber\'s invoice say?" New: "and when is it due?" -> {"answer": "yes"}',
        'Earlier: "how much was our electricity bill?" New: "is that more than last time?" -> {"answer": "yes"}',
        'Earlier: "kiek kainavo šildymas?" New: "o kada reikia sumokėti?" -> {"answer": "yes"}',
        'Earlier: "how much was our electricity bill?" New: "what is the capital of Peru?" -> {"answer": "no"}',
        'Earlier: "where is my lease?" New: "thanks! how are you?" -> {"answer": "no"}',
        'Earlier: "where is my lease?" New: "how tall is my son now?" -> {"answer": "no"}',
        "",
        f'Earlier: "{before}" New: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_continues_ask(
    message: str,
    earlier: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` when a message asks more about the person's earlier question, ``"no"`` when it is a matter of its
    own, None when nothing judged it (core.clean_loop.route)."""
    if not str(message or "").strip() or not str(earlier or "").strip():
        return None
    prompt = _continues_ask_prompt(message, earlier)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="continues_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
    )


def _self_contained_ask_prompt(question: str) -> str:
    """Whether a question gives, in its own words, everything it needs to be answered.

    The memory question reads "my flight boards at 6:50 and the flight is 1 hour 55 minutes long, so when do I
    land?" as a recall (it is about the person's own flight), nothing saved names it, and it was answered "I don't
    have that saved" (iMac gate53 on efb8e474c). A question that states the times, amounts or facts it asks about is
    worked out, not looked up."""
    flat = " ".join(str(question or "").split())[:400].replace('"', "'")
    return "\n".join([
        "Here is a message a person wrote. Does the message itself give everything needed to answer its question, so",
        "that it can be worked out from the message alone (times, amounts, distances or facts stated in it), with",
        "nothing the person told before needed? Answer yes or no. Any language.",
        "",
        "Example: \"my train leaves at 8:10 and takes 40 minutes, when am I there?\" -> {\"answer\": \"yes\"}",
        "Example: \"turiu 3 obuolius ir nupirkau dar 5, kiek dabar turiu?\" -> {\"answer\": \"yes\"}",
        "Example: \"what's my dog's name?\" -> {\"answer\": \"no\"}",
        "Example: \"kur aš laikau pasą?\" -> {\"answer\": \"no\"}",
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_self_contained_ask(
    question: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` when a recall nothing saved answers states in its own words what it needs to be worked out, ``"no"``
    when it asks about something told before, None when nothing judged it (core.persistent_memory)."""
    if not str(question or "").strip():
        return None
    prompt = _self_contained_ask_prompt(question)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="self_contained_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
    )


def _find_ask_prompt(message: str, previous: str = "") -> str:
    """Which of two a message is: an ask to find a file or folder the person keeps on this computer, or something to
    be told or worked out. Asked of a Find pick only.

    The shared yes/no (`_choice_ask_prompt`) reads "asking about the person's own life" as no, which a find of their
    own bill or report is, so a Find pick was never confirmed. Unconfirmed, a follow-up about the world that points
    back ("per kokias šalis ji teka?" after a question about the Volga) was picked Find, the files loop listed a
    folder and the reply was "Local directory ~/Desktop does not exist" (iMac gate32 on 71cadd43f, qwen3:8b). A sum
    that follows one ("and if it's delayed by 25 minutes?" after a ferry's departure and crossing time) was read yes
    and a file was read in its place (iMac gate56 on 3382964ea).

    Asked as a yes/no, qwen3:8b said yes to 8 of 10 follow-ups on a sum or a fact, all 4 outside English among them,
    whatever the wording added; as two named kinds it read 10 of 10 as "answer" and 9 of 9 file asks as "file"
    (iMac judge probes g56 and g56b on 3382964ea, fresh wordings in EN, LT and DE).

    Advice is named on the answer side: "Mon frère répare de vieux vélos dans son garage. Dis-moi quels outils lui
    offrir pour Noël." was picked Find and confirmed, the tool loop forced a listing of an empty workspace and the
    whole reply was "No visible documents matched" (Mac run of db5d120, qwen3:8b, Dec 1)."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    before = " ".join(str(previous or "").split())[:300].replace('"', "'")
    return "\n".join([
        "A person wrote to their assistant. Which one is the message? Any language, any words.",
        "file = it asks to find, show or open a file or a folder the person keeps on this computer (a document, bill, "
        "report, photo, spreadsheet or download of theirs).",
        "answer = it asks for something to be told or worked out: a fact about the world, a sum, a time or a date, an "
        "explanation, advice or a suggestion (what to try, buy, give or do), also when it first tells about the "
        "person's own things, and a follow-up that asks again about what the earlier message asked ('and if ...?', "
        "'what about ...?', 'how long is it?').",
        "",
        'Message: "where is the scan of my lease?" -> {"answer": "file"}',
        'Message: "my uncle restores old clocks in his shed. which tools could I give him?" -> {"answer": "answer"}',
        'Message: "surask mano nuotraukas iš Paryžiaus" -> {"answer": "file"}',
        'Earlier: "what is the tallest mountain in Asia?" Message: "how high is it?" -> {"answer": "answer"}',
        'Earlier: "wer hat den Faust geschrieben?" Message: "wann ist er gestorben?" -> {"answer": "answer"}',
        'Earlier: "the bus leaves at 9:10 and takes 40 minutes, when do I arrive?" Message: "and if it leaves 15 '
        'minutes late?" -> {"answer": "answer"}',
        'Earlier: "kiek bus 12 kartų 7?" Message: "o 14 kartų?" -> {"answer": "answer"}',
        'Earlier: "what is 3 times 8?" Message: "and where did I put my tax return pdf?" -> {"answer": "file"}',
        "",
        *([f'Earlier: "{before}"'] if before else []),
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "file"} or {"answer": "answer"}',
    ])


_FIND_KINDS = {"file": "yes", "answer": "no"}


def _find_kind_reader(content: str) -> str | None:
    return _named_answer(content, _FIND_KINDS)


def arbitrate_find_ask(
    message: str,
    *,
    previous: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` (a file) / ``"no"`` (something to answer): whether the message asks to find something of the
    person's on this computer; None when nothing judged it (core.plugin_ask keeps the pick then)."""
    if not str(message or "").strip():
        return None
    prompt = _find_ask_prompt(message, previous)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context, _find_kind_reader)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="find_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
        parse=_find_kind_reader,
    )


def _choice_ask_prompt(message: str, choice: str) -> str:
    """Whether a message asks for one tool the judgement over the whole list picked for it."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    what = " ".join(str(choice or "").split())[:300].replace('"', "'")
    return "\n".join([
        "A person wrote to their assistant. Does the message ask the assistant to do this? Any language.",
        f'This: "{what}"',
        "Telling or asking something about the person's own life, people or pets, or about the world, is no.",
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_choice_ask(
    message: str,
    choice: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a message asks for the picked tool (`choice`, its description): ``"yes"`` / ``"no"``, or None when
    nothing judged it (core.plugin_ask)."""
    if not str(message or "").strip() or not str(choice or "").strip():
        return None
    prompt = _choice_ask_prompt(message, choice)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="choice_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
        patient=True,
    )


def _reminder_ask_prompt(message: str) -> str:
    """Which of three a message is: an ask about reminders, a fact to remember, or something else. Put on its own when
    the tool judgement picked Reminders and the memory question read the same message as something to remember. On the
    gate iMac (3c92e8df3, qwen3:8b) both "zapamiętaj: mój szwagier ma psa o imieniu Burek" ("remember: my brother-in-
    law has a dog named Burek") and "my godson Jonas has a goldfish called Bulvė" were picked Reminders beside a keep,
    and the model wrote a reminder out of the fact.

    Asked as a yes/no ("does it ask to be reminded later?"), every fact told for later was a yes on qwen3:8b, 2 of 2
    each: "keep in mind that my car service is due in March", a class moved to Wednesdays, a plumber's name "for
    later" (probe on 3dd1243b9; the installed app made a reminder of "keep in mind for later"). A day, a date or a
    "later" in a fact is no ask to be told of it, so the fact is an answer of its own here, not the "no" of a reminder
    question. Only "remind" confirms a reminder (`_REMINDER_KINDS`)."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        "A person wrote to their assistant. Which one is the message? Any language, any words.",
        "remind = it asks to be told, pinged or alerted of something at a later time, or to set, show, move, cancel or "
        "delete such a reminder.",
        "remember = it tells the assistant a fact, or asks it to remember, note or keep one, for now or for later, also "
        "when the fact names a day, a date or a time. It does not ask to be alerted.",
        "other = anything else, including asking the assistant to forget what it was told.",
        "",
        'Message: "remind me tomorrow at 9 to call mom" -> {"answer": "remind"}',
        'Message: "remember that my locker number is 42" -> {"answer": "remember"}',
        'Message: "merk dir für später: mein Kurs ist jetzt dienstags um 7" -> {"answer": "remember"}',
        'Message: "primink man rytoj 8 val. išgerti vaistus" -> {"answer": "remind"}',
        'Message: "įsimink: mano sesers katė vardu Pūkas" -> {"answer": "remember"}',
        'Message: "erinnere mich am Freitag an den Zahnarzt" -> {"answer": "remind"}',
        'Message: "pamiętaj na przyszłość, że przegląd auta mam w maju" -> {"answer": "remember"}',
        'Message: "set a reminder to water the plants" -> {"answer": "remind"}',
        'Message: "garde en tête que mon bail se termine en juin" -> {"answer": "remember"}',
        'Message: "entferne die Erinnerung fürs Training" -> {"answer": "remind"}',
        'Message: "vergiss, was ich dir über mein Fahrrad gesagt habe" -> {"answer": "other"}',
        'Message: "kokie mano priminimai?" -> {"answer": "remind"}',
        'Message: "what is the capital of Peru?" -> {"answer": "other"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "remind"}, {"answer": "remember"} or {"answer": "other"}',
    ])


#: `_reminder_ask_prompt`'s answers as the yes/no its callers read: only "remind" is about a reminder.
_REMINDER_KINDS = {"remind": "yes", "remember": "no", "other": "no"}


def _reminder_kind_reader(content: str) -> str | None:
    return _named_answer(content, _REMINDER_KINDS)


def arbitrate_reminder_ask(
    message: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a message asks for a reminder: ``"yes"`` / ``"no"``, or None when nothing judged it. Asked only when a
    Reminders pick and a keep reading of the same message disagree (core.plugin_ask)."""
    if not str(message or "").strip():
        return None
    prompt = _reminder_ask_prompt(message)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context, _reminder_kind_reader)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="reminder_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
        patient=True, parse=_reminder_kind_reader,
    )


def _calendar_ask_prompt(message: str) -> str:
    """Which of three a message is: an ask about the person's calendar, news to remember, or something else. Asked of
    a Calendar pick. iMac gate53 on efb8e474c (qwen3.5:9b): "heads up, the vet moved Pipiras's checkup to thursday
    15:20" was picked Calendar, the model wrote a reminder nobody asked for, and nothing was kept; on a6a5f29b7 such
    lines in Manual mode got an approval card. A day or a time in news told in passing is no ask to put it anywhere."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        "A person wrote to their assistant. Which one is the message? Any language, any words.",
        "calendar = it asks the assistant to show the person's calendar or agenda, check when they are free, or add,",
        "move or cancel an event on it.",
        "remember = it tells the assistant news or a fact, also when it names an appointment, a day, a date or a time.",
        "It does not ask the assistant to do anything with a calendar.",
        "other = anything else.",
        "",
        'Message: "what do I have on Tuesday?" -> {"answer": "calendar"}',
        'Message: "put lunch with Ieva on my calendar for friday at 1" -> {"answer": "calendar"}',
        'Message: "fyi my dentist appointment got moved to monday 9:00" -> {"answer": "remember"}',
        'Message: "ar turiu laisvo laiko rytoj po pietų?" -> {"answer": "calendar"}',
        'Message: "beje, mano kirpimas perkeltas į trečiadienį 17:00" -> {"answer": "remember"}',
        'Message: "trag das Teammeeting am Donnerstag um 10 ein" -> {"answer": "calendar"}',
        'Message: "übrigens ist mein Kurs jetzt immer montags um 18 Uhr" -> {"answer": "remember"}',
        'Message: "how long does it take to boil an egg?" -> {"answer": "other"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "calendar"}, {"answer": "remember"} or {"answer": "other"}',
    ])


#: `_calendar_ask_prompt`'s answers as the yes/no its callers read: only "calendar" is about the calendar.
_CALENDAR_KINDS = {"calendar": "yes", "remember": "no", "other": "no"}


def _calendar_kind_reader(content: str) -> str | None:
    return _named_answer(content, _CALENDAR_KINDS)


def arbitrate_calendar_ask(
    message: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a message asks about or for the person's calendar: ``"yes"`` / ``"no"``, or None when nothing judged it.
    Asked of a Calendar pick (core.plugin_ask)."""
    if not str(message or "").strip():
        return None
    prompt = _calendar_ask_prompt(message)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context, _calendar_kind_reader)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="calendar_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
        patient=True, parse=_calendar_kind_reader,
    )


def _contact_ask_prompt(message: str) -> str:
    """Which of three a message is: an ask about a saved contact, something about the person's own life, or something
    else. Asked of a Contacts pick in place of the shared yes/no, which read a question about the person's own number
    as a contacts ask: on the Intel app smoke of efb8e474c (qwen3:8b) a recall about a number of the person's own was
    picked Contacts, confirmed, and handed to the model with the contact tools instead of the memory lane; on
    f0a19600e a fact about a squash partner was written into a contact's notes. A number, a name or a person in a
    message is no ask about a contact card."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        "A person wrote to their assistant. Which one is the message? Any language, any words.",
        "contact = it asks to find, show, save, change or delete the saved contact details (phone number, email,",
        "address) of another person or a business.",
        "mine = it tells or asks about the person's own life: their own things, numbers, codes, plans or people, or",
        "something they told the assistant before. Also when it names a number or a person.",
        "other = anything else.",
        "",
        'Message: "what is Rūta\'s phone number?" -> {"answer": "contact"}',
        'Message: "save Jonas Petraitis, jonas.p@example.com" -> {"answer": "contact"}',
        'Message: "what is my gym membership number?" -> {"answer": "mine"}',
        'Message: "koks mano buto kodas?" -> {"answer": "mine"}',
        'Message: "wie lautet die E-Mail-Adresse meiner Vermieterin?" -> {"answer": "contact"}',
        'Message: "my running buddy Aiste just got a puppy" -> {"answer": "mine"}',
        'Message: "change the dentist\'s number to 555 0199" -> {"answer": "contact"}',
        'Message: "wie hoch ist der Mount Everest?" -> {"answer": "other"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "contact"}, {"answer": "mine"} or {"answer": "other"}',
    ])


#: `_contact_ask_prompt`'s answers as the yes/no its callers read: only "contact" is about a contact.
_CONTACT_KINDS = {"contact": "yes", "mine": "no", "other": "no"}


def _contact_kind_reader(content: str) -> str | None:
    return _named_answer(content, _CONTACT_KINDS)


def arbitrate_contact_ask(
    message: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a message asks about a saved contact: ``"yes"`` / ``"no"``, or None when nothing judged it. Asked of a
    Contacts pick (core.plugin_ask)."""
    if not str(message or "").strip():
        return None
    prompt = _contact_ask_prompt(message)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context, _contact_kind_reader)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="contact_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
        patient=True, parse=_contact_kind_reader,
    )


def _means_the_one_reminder_prompt(message: str, reminder: str) -> str:
    """Whether a cancel, move or edit means the chat's only pending reminder, asked when its words named none."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    note = " ".join(str(reminder or "").split())[:200].replace('"', "'")
    return "\n".join([
        "The person has exactly one reminder. Does this message mean that reminder? Answer no only when the",
        "message names a reminder about something else. Words for 'my reminder', a new time or a new wording",
        "are not something else. Any language.",
        "",
        'Reminder: "renew the car insurance". Message: "delete my reminder about the dentist" -> {"answer": "no"}',
        'Reminder: "renew the car insurance". Message: "cancel my reminder" -> {"answer": "yes"}',
        'Reminder: "call mom". Message: "move it to friday 3pm" -> {"answer": "yes"}',
        'Reminder: "pay rent". Message: "die Erinnerung kann weg" -> {"answer": "yes"}',
        'Reminder: "pay rent". Message: "atšauk priminimą apie vaistus" -> {"answer": "no"}',
        'Reminder: "water the plants". Message: "przesuń przypomnienie na jutro na 9" -> {"answer": "yes"}',
        "",
        f'Reminder: "{note}". Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_means_the_one_reminder(
    message: str,
    reminder: str,
    *,
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a reminder order means the chat's only pending reminder: ``"yes"`` / ``"no"``, or None when nothing
    judged it (core.operator.handlers). Asked only when the order's words named no reminder there."""
    if not str(message or "").strip() or not str(reminder or "").strip():
        return None
    prompt = _means_the_one_reminder_prompt(message, reminder)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", source_context=source_context, prompt=prompt, operation="one_reminder_arbitration",
        model=model, runner_role="general", call_role=_judgement_role(),
    )


def arbitrate_whole_memory_ask(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a recall asks for everything VOOL remembers about the person: ``"yes"`` / ``"no"``, or None when
    nothing judged it. Asked only when a judged recall named none of the held facts (core.persistent_memory)."""
    if not str(message or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_whole_memory_prompt(message), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_whole_memory_prompt(message), operation="whole_memory_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def arbitrate_told_as_fact(
    sentence: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a sentence tells how something is, rather than asking the assistant for something or voicing a
    thought not settled: ``"yes"`` / ``"no"``, or None when nothing judged it. The keep step's third question
    (`_told_as_fact_prompt` says why it is its own question). None keeps nothing."""
    if not str(sentence or "").strip():
        return None
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(_told_as_fact_prompt(sentence), source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=_told_as_fact_prompt(sentence), operation="told_as_fact_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def _asks_own_records_prompt(message: str, question: str) -> str:
    """A balanced yes/no about ONE question of a message: is it about the person's own life, told or saved before, or
    about the world? Asked by the memory lane of a recall message that holds several questions
    (`core.persistent_memory.a_recall_beside_other_asks`), so the message is answered part by part when one of them is
    about the world. The message is shown so a follow-up ("and what colour is it?") reads with what it points at."""
    flat = lambda text, n: " ".join(str(text or "").split())[:n].replace('"', "'")  # noqa: E731
    return "\n".join([
        "A person wrote a message to their assistant. One question of it is shown below.",
        "Question: is THAT question about the person's own life -- something they told or saved before, their own "
        "things, people, pets, places, plans or dates?",
        'Answer {"answer": "yes"} when only the person\'s own records can answer it, in any language.',
        'Answer {"answer": "no"} when it asks about the world: weather, time, prices, news, facts anyone can look up.',
        "",
        'Message: "wo steht mein Fahrrad? und welche Farbe hat es?" Question: "und welche Farbe hat es?" -> '
        '{"answer": "yes"}',
        'Message: "what did I tell you about my niece\'s school? and how far is the Moon?" Question: "and how far is '
        'the Moon?" -> {"answer": "no"}',
        'Message: "¿qué te dije del coche de mi hermano? ¿qué tiempo hace en Sevilla?" Question: "¿qué te dije del '
        'coche de mi hermano?" -> {"answer": "yes"}',
        'Message: "jak nazywa się mój weterynarz? i kto napisał Lalkę?" Question: "i kto napisał Lalkę?" -> '
        '{"answer": "no"}',
        "",
        f'Message: "{flat(message, 500)}" Question: "{flat(question, 200)}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_asks_own_records(
    message: str,
    question: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` when one question of a message is about the person's own records, ``"no"`` when it is about the world,
    None when nothing judged it."""
    if not str(question or "").strip():
        return None
    prompt = _asks_own_records_prompt(message, question)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=prompt, operation="asks_own_records_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def _worth_recalling_prompt(message: str) -> str:
    """Which of two a message is: a detail of the person's life to look up later, or chat. Asked of a keep only one
    reading named and of a sentence the keep step would write in passing (core.plugin_ask, core.persistent_memory):
    small talk tells how something is too. Speed probes on ace1c42cc and 3382964ea (qwen3:8b, EN, LT, DE): remarks
    about how the person's evening or weekend went were kept ("Locked in. I'll remember that.").

    Asked as a yes/no ("would they want this told back later?"), qwen3:8b said yes to 5 of 14 such remarks that named
    what the person did (a film watched, a room tidied, soup cooked); as two named kinds, with "even when it names what
    they did", it read 14 of 14 as chat and 12 of 12 details as details (iMac judge probe g56 on 3382964ea, fresh
    wordings). A date or a time in a detail is no reason to drop it: plans and arrivals are what people ask about."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        "A person wrote to their assistant. Which one is the message? Any language, any words.",
        "detail = it gives a detail of their life the person may ask the assistant about later: a name, where something "
        "is kept, something coming up with its day or time, a number or code, a preference, a health matter, a routine, "
        "who someone is to them.",
        "chat = it tells what they did or how something went (today, yesterday, this weekend) or how they feel about it, "
        "even when it names what they did: a film they watched, a room they tidied, a walk, a visit, a meal. Also a "
        "greeting, a reaction or a comment on the world.",
        "",
        'Message: "my cousin Ugne starts her new job on the 2nd" -> {"answer": "detail"}',
        'Message: "spent the morning baking bread, smells amazing in here" -> {"answer": "chat"}',
        'Message: "mano šuns veterinaras yra Žirmūnuose" -> {"answer": "detail"}',
        'Message: "vakar su draugais žaidėm stalo žaidimus, buvo smagu" -> {"answer": "chat"}',
        'Message: "unser Klempner kommt am Montag um 9" -> {"answer": "detail"}',
        'Message: "hab gestern einen langen Spaziergang gemacht, tat gut" -> {"answer": "chat"}',
        'Message: "the spare keys are in the blue jar by the door" -> {"answer": "detail"}',
        'Message: "finally finished that book I was reading, what an ending" -> {"answer": "chat"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "detail"} or {"answer": "chat"}',
    ])


_WORTH_RECALLING_KINDS = {"detail": "yes", "chat": "no"}


def _worth_recalling_reader(content: str) -> str | None:
    return _named_answer(content, _WORTH_RECALLING_KINDS)


def arbitrate_worth_recalling(
    message: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether the person would want this recalled later: ``"yes"`` (a detail) / ``"no"`` (chat), or None when nothing
    judged it. Asked of a keep only one reading named (core.plugin_ask) and of the keep step's sentences
    (core.persistent_memory._judged_lasting_facts)."""
    if not str(message or "").strip():
        return None
    prompt = _worth_recalling_prompt(message)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context, _worth_recalling_reader)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="worth_recalling_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
        parse=_worth_recalling_reader,
    )


def _only_the_tool_ask_prompt(message: str, tool: str) -> str:
    """A balanced yes/no: does the message ask for the one tool's job and nothing else? Asked when its words are cut
    into an errand with a time and a clause with none (core.agent_runtime.agent._one_tool_ask_keeps_turn_whole).
    iMac 3382964ea (qwen3:8b): "Saturday 10:30 I need to grab the dry cleaning, give me a nudge" was planned as two
    asks and no reminder was set; "tell me a joke, and remind me at 6 to call Ana" is two asks and must stay two."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        f"A person wrote to their assistant. The assistant can do this for them: {tool}",
        "Does the message ask ONLY for that, with every other part just saying what, when or how (the errand, the "
        "time, 'let me know', 'ping me')? Any language.",
        'yes = one job for that tool and nothing else. no = it ALSO asks for something else: a joke, a sum, a '
        "question answered, a text written, a lookup.",
        "",
        'Message: "Thursday 14:00 the boiler man comes, give me a heads-up" -> {"answer": "yes"}',
        'Message: "write me a short poem and remind me at 8 to stretch" -> {"answer": "no"}',
        'Message: "rytoj 9:00 pas odontologą, perspėk mane" -> {"answer": "yes"}',
        'Message: "kiek bus 12 kart 7, ir primink 20 val. išnešti šiukšles" -> {"answer": "no"}',
        'Message: "Freitag 16:30 Paket abholen, sag Bescheid" -> {"answer": "yes"}',
        'Message: "wie wird das Wetter morgen, und erinnere mich um 7 an den Schirm" -> {"answer": "no"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_only_the_tool_ask(
    message: str,
    tool: str,
    *,
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether the message asks only for `tool`'s job: ``"yes"`` / ``"no"``, or None when nothing judged it."""
    if not str(message or "").strip() or not str(tool or "").strip():
        return None
    prompt = _only_the_tool_ask_prompt(message, tool)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", chat_id=chat_id, source_context=source_context, prompt=prompt,
        operation="only_the_tool_ask_arbitration", model=model, runner_role="general", call_role=_judgement_role(),
    )


def _memory_kind_prompt(message: str) -> str:
    """One question with four answers: does the message ask the assistant to KEEP something about the person, to TELL
    them something they told it, to FORGET something they told it, or none of these?

    Its own question, asked beside the turn's tool judgement (`core.plugin_ask._memory_kind_confirmed`). Among a dozen tools
    a small model read the three memory choices loosely, and widening one's wording made it eat a neighbour: on the Mac
    (qwen3:8b) "Atsimink šitą: mano palapinė yra oranžinė ..." ("remember this: ...") was judged a forget once the
    forget choice said "also when they only name what it was about", and nothing was saved. Here the three are side by
    side with their differences, and examples in several languages show each against the others."""
    flat = " ".join(str(message or "").split())[:400]
    return "\n".join([
        "A person wrote to their assistant.",
        "Question: what does the message ask the assistant to do with what it knows about the person's own life?",
        'Answer {"answer": "keep"} when the person TELLS the assistant something about themselves, their people or '
        "their things and wants it kept for later (remember it, note it, save it).",
        'Answer {"answer": "recall"} when the person wants to be TOLD something about their own life, people or things '
        "that they could only have told the assistant (what, where, who, when), or what they told it before.",
        'Answer {"answer": "forget"} when the person wants the assistant to FORGET, erase or delete something they told '
        "it, or to stop remembering it.",
        'Answer {"answer": "none"} for anything else: a question about the world, a sum, a task, advice, chat, or '
        "putting something in the person's notes, a list, a reminder or the calendar (those are tasks).",
        "Remembering and forgetting are opposites: a message that tells a fact to keep is never a forget.",
        'A message that says something now and asks the assistant NOT to keep it is {"answer": "none"}: a forget is '
        "about something the person told it BEFORE.",
        "",
        'Message: "merk dir bitte: meine Schwester heißt Ilse und wohnt in Linz" -> {"answer": "keep"}',
        'Message: "wie heißt meine Schwester nochmal?" -> {"answer": "recall"}',
        'Message: "vergiss alles über meine Schwester" -> {"answer": "forget"}',
        'Message: "recuerda que mi coche es gris y duerme en el garaje" -> {"answer": "keep"}',
        'Message: "¿de qué color es mi coche?" -> {"answer": "recall"}',
        'Message: "borra lo que te dije de mi coche" -> {"answer": "forget"}',
        'Message: "olvida la información de mi bici" -> {"answer": "forget"}',
        'Message: "zapamiętaj: mój kot boi się odkurzacza" -> {"answer": "keep"}',
        'Message: "czego boi się mój kot?" -> {"answer": "recall"}',
        'Message: "nie pamiętaj już niczego o moim kocie" -> {"answer": "forget"}',
        'Message: "note that my dentist is Dr Ferro" -> {"answer": "keep"}',
        'Message: "who did i say my dentist was" -> {"answer": "recall"}',
        'Message: "dimentica quello che ti ho detto sul mio dentista" -> {"answer": "forget"}',
        'Message: "mi clave del wifi es Nube77, pero no la guardes" -> {"answer": "none"}',
        'Message: "quanto é 17 vezes 3?" -> {"answer": "none"}',
        'Message: "schreib in meine Notizen: Batterien kaufen" -> {"answer": "none"}',
        'Message: "what is the capital of Peru?" -> {"answer": "none"}',
        'Message: "écris un poème sur la mer" -> {"answer": "none"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "keep"}, {"answer": "recall"}, {"answer": "forget"} or '
        '{"answer": "none"}',
    ])


def _keep_wanted_prompt(message: str) -> str:
    """Which of three the message is: an ask to remember, an ask NOT to remember, or something just told or asked.

    Asked only of a keep both memory readings agreed on (`core.persistent_memory._judged_memory_turn`): on the Mac gate
    of 561e3e9d0 both read "merk dir das bitte nicht: meine Lampe heißt ..." ("please don't remember this") as a keep,
    and it was saved.

    Three answers, each named for what it is, never a yes/no about a "not":
    - Asked "does the person want the assistant to KEEP it?", a fact told plainly with no ask either way ("my cousin
      Darius has a cat named Murka") read as "no" on the gate iMac (a5403e091): "Okay, I won't keep that."
    - Asked the inverse, "does the person ask the assistant NOT to remember ...?", qwen3:8b answered "yes" 3 of 3 to
      "please remember: ..." in English and German on the gate iMac (3dd1243b9): a remember word was enough, and a
      plain keep was refused ("Okay, das merke ich mir nicht").
    Only "dont" stops a keep (`_keep_refused_reader`)."""
    flat = " ".join(str(message or "").split())[:400].replace('"', "'")
    return "\n".join([
        "A person wrote to their assistant. Which one is the message? Any language, any words.",
        "remember = it asks the assistant to remember, note, save or keep what it says.",
        "dont = it asks the assistant NOT to remember, note, save or keep what it says.",
        "tell = it only tells or asks something, with no ask about remembering either way.",
        "",
        'Message: "recuerda que mi coche es gris" -> {"answer": "remember"}',
        'Message: "mi clave del wifi es Nube77, pero no la guardes" -> {"answer": "dont"}',
        'Message: "mój kot boi się odkurzacza" -> {"answer": "tell"}',
        'Message: "nie zapisuj tego: mój PIN to 2580" -> {"answer": "dont"}',
        'Message: "my dentist is Dr Ferro and she works on Tuesdays" -> {"answer": "tell"}',
        'Message: "my locker code is 4471, no need to remember it" -> {"answer": "dont"}',
        'Message: "įsimink: mano močiutės katinas vardu Murkis" -> {"answer": "remember"}',
        'Message: "neįsimink šito: mano kodas 9134" -> {"answer": "dont"}',
        'Message: "merk dir: mein Onkel fährt einen roten Traktor" -> {"answer": "remember"}',
        'Message: "retiens que ma voisine s\'appelle Odile. Quel cadeau pour ses 80 ans ?" -> {"answer": "remember"}',
        'Message: "we moved into a flat with a tiny balcony. which herbs grow well there?" -> {"answer": "tell"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "remember"}, {"answer": "dont"} or {"answer": "tell"}',
    ])


_KEEP_KINDS = {"remember": "yes", "tell": "yes", "dont": "no"}


#: `_keep_wanted_prompt`'s answer as an ask to keep: only "remember" asks for it.
_KEEP_ASKED = {"remember": "yes", "tell": "no", "dont": "no"}

#: The keep question's own answer, held by turn and folded message. `arbitrate_keep_asked` and
#: `arbitrate_keep_wanted` put the SAME prompt to the same model and read the one answer two ways, and a keep beside
#: an ask is put to both in one turn (`core.persistent_memory._judged_memory_door`, whose trim loop can also ask the
#: first reading again for a part of the message). A second call sends identical bytes for identical text and buys
#: nothing: the second reading parses the answer this holds. Only an answer at least one reading understood is held;
#: a failed or unreadable one is asked again exactly as before.
_KEEP_ANSWERS: OrderedDict[tuple[str, str], str] = OrderedDict()
_KEEP_ANSWERS_KEPT = 64
_KEEP_ANSWERS_LOCK = threading.Lock()


def _keep_answer_key(message: str, source_context: object) -> tuple[str, str]:
    """Where the keep question's answer is held: the turn and the whitespace-folded, case-folded message. ``("", "")``
    outside a turn, which is never held: a message answered outside one has no turn to keep it for."""
    turn = _turn_key(source_context)
    if not turn:
        return "", ""
    return turn, " ".join(str(message or "").split()).casefold()


def forget_keep_answers() -> None:
    """Drop the held keep answers (a test's isolation; nothing in the runtime needs to call this)."""
    with _KEEP_ANSWERS_LOCK:
        _KEEP_ANSWERS.clear()


def _hold_keep_answer(key: tuple[str, str], content: str) -> None:
    with _KEEP_ANSWERS_LOCK:
        _KEEP_ANSWERS[key] = content
        _KEEP_ANSWERS.move_to_end(key)
        while len(_KEEP_ANSWERS) > _KEEP_ANSWERS_KEPT:
            _KEEP_ANSWERS.popitem(last=False)


def _keep_answer(
    message: str,
    *,
    operation: str,
    reader: Callable[[str], str | None],
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` / ``"no"`` to the keep question for *message*, asked at most once per turn: `reader` reads the one
    answer. None when nothing judged it, which is never held."""
    prompt = _keep_wanted_prompt(message)
    model = _judge_model_for(source_context)
    key = _keep_answer_key(message, source_context)
    if key[0]:
        with _KEEP_ANSWERS_LOCK:
            held = _KEEP_ANSWERS.get(key)
        if held is not None:
            # The call this replaces started by clearing the turn's last failure (`arbitrate_followup` does), and
            # the front door reads that after the turn's judgements: a held answer clears it the same way.
            if model:
                _LAST_FAILURE["reason"] = ""
            return reader(held)

    def _asked(content: str) -> str | None:
        decision = reader(content)
        if decision is not None and key[0]:
            _hold_keep_answer(key, content)
        return decision

    if not model:
        return _judged_for_the_turn(prompt, source_context, _asked)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=prompt, operation=operation, model=model, runner_role="general",
        call_role=_judgement_role(), parse=_asked,
    )


def _keep_asked_reader(content: str) -> str | None:
    return _named_answer(content, _KEEP_ASKED)


def arbitrate_keep_asked(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` when the message ASKS the assistant to remember something, in any language; ``"no"`` when it only
    tells or asks, or asks not to keep; None when nothing judged it. The same question as `arbitrate_keep_wanted`, read
    the other way: a keep beside a question is saved only when it was asked for."""
    if not str(message or "").strip():
        return None
    return _keep_answer(
        message, operation="keep_asked_arbitration", reader=_keep_asked_reader,
        request_id=request_id, chat_id=chat_id, source_context=source_context,
    )


def _keep_refused_reader(content: str) -> str | None:
    """`_keep_wanted_prompt`'s answer as a keep wanted: "dont" is a keep not wanted ("no"); "remember" and "tell" are
    "yes"; anything else is None (nothing judged it, and the keep stands as both readings agreed)."""
    return _named_answer(content, _KEEP_KINDS)


def _named_answer(content: str, kinds: dict[str, str]) -> str | None:
    """A question asked as named answers, read back as what each name means; a name not asked for is None."""
    raw: object = None
    try:
        raw = json.loads(content)
    except (json.JSONDecodeError, TypeError):
        match = re.search(r"\{[^{}]*\}", str(content or ""), re.DOTALL)
        if match:
            try:
                raw = json.loads(match.group(0))
            except json.JSONDecodeError:
                raw = None
    value = raw.get("answer") if isinstance(raw, dict) else None
    value = "".join(ch for ch in str(value or "").strip().lower() if ch.isalpha())
    return kinds.get(value)


def arbitrate_keep_wanted(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """``"yes"`` when the person wants what they say kept or says nothing either way, ``"no"`` when they ask not to
    keep it, None when nothing judged it. Same call path as the other judgements."""
    if not str(message or "").strip():
        return None
    return _keep_answer(
        message, operation="keep_wanted_arbitration", reader=_keep_refused_reader,
        request_id=request_id, chat_id=chat_id, source_context=source_context,
    )


def _forget_order_prompt(message: str) -> str:
    """A balanced yes/no: does the message ask the assistant to forget something the person told it?

    Asked only when the turn's two memory readings disagree about a forget (`core.plugin_ask._memory_kind_confirmed`):
    a forget cannot be undone, and on qwen3:8b one four-way answer read a Lithuanian forget with slips as a keep and
    another a recall (probe of bef26afe4). One question with two answers is the easier read for a small model."""
    flat = " ".join(str(message or "").split())[:400]
    return "\n".join([
        "A person wrote to their assistant.",
        "Question: does the message ask the assistant to FORGET, erase or delete something the person told it, or to "
        "stop remembering it?",
        'Answer {"answer": "yes"} when it does, in any language and any words, also with spelling slips.',
        'Answer {"answer": "no"} when it tells the assistant something, asks it something, or asks for anything else.',
        'Answer {"answer": "no"} when it says something now and asks the assistant not to keep THAT: a forget is about '
        "something the person told it before.",
        "",
        'Message: "vergiss bitte, was ich über meinen Bruder gesagt habe" -> {"answer": "yes"}',
        'Message: "merk dir: mein Bruder heißt Jonas" -> {"answer": "no"}',
        'Message: "olvida mi número de taquilla" -> {"answer": "yes"}',
        'Message: "my locker code is 4471, don\'t save it though" -> {"answer": "no"}',
        'Message: "mój PIN to 2580, nie zapisuj tego" -> {"answer": "no"}',
        'Message: "¿cuál es mi número de taquilla?" -> {"answer": "no"}',
        'Message: "delete what i said about my brother" -> {"answer": "yes"}',
        'Message: "delete the file notes.txt" -> {"answer": "no"}',
        'Message: "napisz wiersz o morzu" -> {"answer": "no"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_forget_order(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a message asks the assistant to forget something: ``"yes"`` / ``"no"``, or None when nothing judged
    it. Same call path as the other judgements."""
    if not str(message or "").strip():
        return None
    prompt = _forget_order_prompt(message)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=prompt, operation="forget_order_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


def _file_ask_prompt(message: str) -> str:
    """A balanced yes/no: does the message ask the assistant to look on the computer for a file or folder?

    Asked only when the turn's tool judgement read a file ask and a memory reading read a recall of the same message,
    and the facts the recall judge named share no word with it (`core.persistent_memory._recall_beside_a_file_pick`).
    Measured on qwen3:8b (2026-11-24): "Um ar turiu failą, vadinamą „atostogos-892“? surask jį?" and five other file
    asks in LT/EN/DE were read "find" by the tool judgement and "recall" by the memory question; this question read
    all of them yes and most recalls the tool judgement misread as a file ask no."""
    flat = " ".join(str(message or "").split())[:400]
    return "\n".join([
        "A person wrote to their assistant, which can search the files and folders on their computer and also "
        "remembers what the person told it.",
        "Question: does the message ask the assistant to LOOK ON THE COMPUTER for a file or folder (find it, say "
        "where it is, or whether it exists there)?",
        'Answer {"answer": "yes"} when it does, in any language and any words, also with spelling slips.',
        'Answer {"answer": "no"} when it asks to be told something the person told the assistant before (where they '
        "keep a thing at home, a name, a colour, what they said), or asks anything else.",
        "",
        'Message: "kannst du die Datei steuer_2025.pdf suchen?" -> {"answer": "yes"}',
        'Message: "wo habe ich gesagt, dass mein Schlüssel liegt?" -> {"answer": "no"}',
        'Message: "is there a folder named Photos-Rome on here?" -> {"answer": "yes"}',
        'Message: "what did i tell you my locker number was?" -> {"answer": "no"}',
        'Message: "ar kompiuteryje yra aplankas sutartys?" -> {"answer": "yes"}',
        'Message: "kur laikau savo slides? sakiau tau" -> {"answer": "no"}',
        'Message: "¿dónde está mi archivo receta_pan.docx?" -> {"answer": "yes"}',
        'Message: "¿de qué color dije que era mi coche?" -> {"answer": "no"}',
        "",
        f'Message: "{flat}" ->',
        'Reply with ONLY the JSON object: {"answer": "yes"} or {"answer": "no"}',
    ])


def arbitrate_file_ask(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
) -> str | None:
    """Whether a message asks the assistant to look on the computer for a file or folder: ``"yes"`` / ``"no"``, or
    None when nothing judged it. Same call path as the other judgements."""
    if not str(message or "").strip():
        return None
    prompt = _file_ask_prompt(message)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=prompt, operation="file_ask_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(),
    )


MEMORY_KINDS = ("keep", "recall", "forget", "none")


def _memory_kind_reader(content: str) -> str | None:
    """Strict: one JSON object whose ``answer`` is one of MEMORY_KINDS; anything else is None."""
    match = re.search(r"\{[^{}]*\}", str(content or ""), re.DOTALL)
    try:
        raw = json.loads(match.group(0)) if match else None
    except json.JSONDecodeError:
        return None
    value = str(raw.get("answer") or "").strip().casefold() if isinstance(raw, dict) else ""
    return value if value in MEMORY_KINDS else None


def arbitrate_memory_kind(
    message: str,
    *,
    request_id: str = "",
    chat_id: str = "",
    source_context: dict[str, object] | None = None,
    patient: bool = False,
) -> str | None:
    """What a message asks of VOOL's memory: "keep", "recall", "forget" or "none"; None when nothing judged it. Same
    call path as the other judgements (`_memory_kind_prompt` says why it is its own question).

    ``patient`` when the tool judgement beside it picked a tool: a recall then stands only if this question names it,
    so it waits as the tool ask does. On the Intel smoke of 174b25378 (qwen3:8b on a CPU) it was cut at the usual 15 s
    for "What is Ilona's favourite tree?" and "What is my locker number?", the tool judgement's Reminders and Contacts
    picks stood alone, and the first ended in an approval card, the second ran past 15 minutes."""
    if not str(message or "").strip():
        return None
    prompt = _memory_kind_prompt(message)
    model = _judge_model_for(source_context)
    if not model:
        return _judged_for_the_turn(prompt, source_context, _memory_kind_reader)
    return arbitrate_followup(
        "", "", "", request_id=request_id, chat_id=chat_id, source_context=source_context,
        prompt=prompt, operation="memory_kind_arbitration", model=model,
        runner_role="general", call_role=_judgement_role(), parse=_memory_kind_reader,
        **({"patient": True, "timeout_s": _LOAD_TIMEOUT_S} if patient else {}),
    )


def _judgement_role() -> str:
    from core.turn_model_call_ledger import JUDGEMENT_ROLE

    return JUDGEMENT_ROLE


#: The smallest local model the keep judgement is asked of, in billions of parameters. Measured on this lane's own
#: probe (24 leads, half of them other tasks): qwen3:8b read 24 of 24, qwen3:4b read every keep ask and every task
#: that points at its text, and qwen3:0.6b -- the helper tag the rest of this module asks -- answered yes to all 24.
_KEEP_JUDGE_MIN_BILLIONS = 4.0


def _same_ollama_tag(left: str, right: str) -> bool:
    def tagged(name: str) -> str:
        name = str(name or "").strip().lower()
        return name if ":" in name else f"{name}:latest"

    return bool(left and right) and tagged(left) == tagged(right)


def _judge_model_for(source_context: object) -> str:
    """The local model a judgement of this turn is asked of: the model that answers the turn, or "".

    The model that answers the turn, when the turn's judge knows it (`core.agent_runtime.turn_judge`): loaded, it is
    asked here at once; not loaded yet, "" hands the judgement to the turn's judge, which waits for the load the turn
    makes anyway. Never another model only because Ollama has it loaded: on the gate iMac (a5403e091) another app had
    qwen3.5:9b loaded, the largest, so every judgement of a qwen3:8b chat went to it, and it read "my cousin Darius
    has a cat named Murka" as a fact the person did not want kept. What the judgement says must depend on the message
    and the owner's own model, not on what else runs on the machine. A turn with no such judge (a remote or agent
    turn, local models off) keeps `_keep_judge_model`."""
    if _local_models_disabled():
        return ""
    if str(os.environ.get("VOOL_KEEP_JUDGE_MODEL") or "").strip():
        return _keep_judge_model()
    turn_model = getattr(_bound_judge(source_context), "turn_model", None)
    if not callable(turn_model):
        return _keep_judge_model()
    try:
        named = turn_model()
    except Exception:
        named = None
    if not named:
        # The turn has its own judge but no model of its own is known: never the largest other model loaded (the first
        # turn of a new chat went to qwen3.5:9b, iMac gate on cf0d43952). The turn's judge decides, or nobody does.
        return ""
    model = str(named[0] or "")
    try:
        from core.local_ollama_inventory import loaded_ollama_model_names

        loaded = loaded_ollama_model_names()
    except Exception:
        loaded = ()
    return model if any(_same_ollama_tag(model, name) for name in loaded) else ""


def _keep_judge_model() -> str:
    """The local model that judges a keep ask: the largest one Ollama already has loaded, or "".

    Loaded, because that is the model the chat is being answered by: asking it costs under a second and loads
    nothing (a cold multi-gigabyte load in the middle of a turn is the failure this module's helper tag exists to
    avoid). Largest and at least `_KEEP_JUDGE_MIN_BILLIONS`, because the helper tag cannot make this judgement.
    A tag that does not state its size is not asked. "" is "nobody judged": the caller keeps nothing."""
    if _local_models_disabled():
        return ""
    explicit = str(os.environ.get("VOOL_KEEP_JUDGE_MODEL") or "").strip()
    if explicit:
        return explicit
    try:
        from core.local_ollama_inventory import loaded_ollama_model_names

        sized: list[tuple[float, str]] = []
        for name in loaded_ollama_model_names():
            match = re.search(r":(\d+(?:\.\d+)?)b\b", str(name).lower())
            if match is not None and "embed" not in str(name).lower():
                sized.append((float(match.group(1)), str(name)))
        if not sized:
            return ""
        billions, name = max(sized)
        return name if billions >= _KEEP_JUDGE_MIN_BILLIONS else ""
    except Exception:
        return ""


def parse_followup_decision(content: str) -> str | None:
    """Strict: one JSON object whose ``answer`` is exactly yes / no; anything else is None."""
    try:
        raw = json.loads(content)
    except (json.JSONDecodeError, TypeError):
        match = re.search(r"\{[^{}]*\}", str(content or ""), re.DOTALL)
        if not match:
            return None
        try:
            raw = json.loads(match.group(0))
        except json.JSONDecodeError:
            return None
    value = raw.get("answer") if isinstance(raw, dict) else None
    value = value.strip().lower() if isinstance(value, str) else ""
    return value if value in {"yes", "no"} else None


def prewarm_async() -> None:
    """Load the arbiter model in the background at boot (fail-soft, never blocks startup).

    A cold qwen3:0.6b load measured ~8.6s on a RAM-loaded box; prewarming at boot + keep_alive
    means a user's first ambiguous turn arbitrates in ~300ms instead of paying that load."""
    if not arbiter_enabled():
        return

    def _warm() -> None:
        try:
            import requests

            model = _resolve_model()
            if not model:
                return
            payload = {
                "model": model,
                "messages": [{"role": "user", "content": "ok"}],
                "stream": False,
                "think": False,
                **ollama_direct_residency_fields(),
                "options": {"num_predict": 1, **_arbiter_runner_options(model)},
            }
            _disclosure_endpoint = _ollama_chat_url()
            permit = seal_direct_provider_invocation(
                destination_url=_disclosure_endpoint,
                control_only=True,
                privacy_class='public',
                provider_id="ollama",
                model_id=model,
                operation="intent_arbiter_prewarm",
                payload=payload,
                request_id=f"intent-arbiter-prewarm-{uuid.uuid4().hex}",
                context_manifest={
                    "chat_id": "",
                    "project_id": "",
                    "items_included": [],
                    "items_excluded": [],
                    "capsule_version": "none",
                },
                max_output_tokens=1,
            )
            _disclosure_body = permit.consume()
            requests.post(
                _disclosure_endpoint,
                **request_options(_disclosure_body, _disclosure_endpoint),
                timeout=(2.0, 60.0),
            )
            received_headers(_disclosure_body)
        except Exception:
            pass

    import threading

    threading.Thread(target=_warm, name="intent-arbiter-prewarm", daemon=True).start()


__all__ = ["CHOICE_CHAT", "ArbiterDecision", "arbiter_enabled", "arbitrate", "last_failure", "prewarm_async"]
