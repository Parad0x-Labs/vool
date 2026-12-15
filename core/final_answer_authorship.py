"""Who is allowed to WRITE the final answer, decided once, by one authority.

WHY THIS EXISTS
---------------
`core.grounding_publication` is the one gate between a generated answer and the wire, and it
asks exactly one question: *is this answer supported by what the turn retrieved?* It asks it
only of turns `core.execution_requirements` marked ``current_information_required``. Every
DIRECT turn -- an explanation, a definition, "how does X work" -- has no lifecycle row, and the
gate returns before reading a byte.

That is right for the EVIDENCE question and silent on a different one:

    was this model ever shown to be able to write this answer at all?

Nothing asked. A model registered by Ollama discovery, never probed, never measured, could
write the served bytes of an open-domain turn on the strength of having been installed.
`core.local_model_tool_certification` already measures exactly that -- per model identity, per
fingerprint, with a typed state -- and its own store stamped ``routing_effect: "none"`` on
every row it returned. The measurement was taken and then read by nobody.

Turning local models off hides this. It does not fix it, and it contradicts the local-first
promise. The missing piece is an eligibility AUTHORITY, not a prompt and not a model-name rule.

WHAT IT DECIDES, AND FROM WHAT
------------------------------
One question, asked of one identity: **may THIS model take the final-answer author role on THIS
turn?** The inputs are all already in the runtime; nothing new is registered:

* the answer role -- `core.turn_model_call_ledger`'s own ``call_role`` vocabulary, where
  ``answer_generation`` is the authoring role and everything else is a supporting one;
* the task class -- `core.agent_runtime.grounded_mode.AnswerMode`;
* the certification state -- `core.local_model_tool_certification.certification_status`, whose
  states (``verified`` / ``degraded`` / ``incompatible`` / ``stale`` / ``probing`` /
  ``unknown``) are the certification vocabulary this module reuses verbatim;
* the escalation permission -- `core.cloud_escalation_policy`, the operator's configured
  answer to "may this runtime burst to my own cloud model?";
* the local-only lane -- `core.auto_local_only_mode` / `core.local_model_policy`.

JURISDICTION -- DELIBERATELY NARROW, AND NOT A LANE HEURISTIC
------------------------------------------------------------
Two conditions must both hold before this module has anything to say:

1. **The certification authority can actually measure this model.** That is the SAME predicate
   `run_local_model_tool_certification` enforces before it will run at all
   (`certification_applies`): an OpenAI-compatible loopback endpoint. A model the probe cannot
   reach by construction cannot be asked to hold a probe result, so for those lanes the state
   is ``not_applicable`` and the operator's own configuration is the attestation. This is a
   statement about what the measurement can reach -- not about a model's size, its name, or how
   many billions of parameters it claims.

2. **The answer rests on the model alone.** A turn whose bytes are backed by something the
   runtime minted -- a deterministic tool result, a typed observation, bound evidence -- is a
   model RENDERING evidence, and rendering is not authoring out of weights. Those turns pass
   untouched, which is what keeps a local-first runtime a working product: an uncertified local
   model may still read files, run tools, summarise what a lane observed, classify, plan and
   extract. What it may not do is originate an open-domain answer nothing backs.

WHAT HAPPENS WHEN THE ANSWER IS NO
----------------------------------
* **Escalate**, when a certified configured model is available and permitted. Both identities
  are recorded -- the model the turn asked for and the model that will write -- because a
  silent substitution is the failure this runtime has already paid for once.
* **Refuse**, typed and honest, when no eligible author exists. The model's bytes do not ship.
  What ships names the model, the role it could not take, and why.

WHERE IT BINDS
--------------
`core.finalization.finalize_answer`, beside the grounding gate and for the same reason: it is
the single authority every semantic answer traverses exactly once, through all six transport
doors. A check anywhere else certifies one door and leaves five open. The decision is RECORDED
at `core.turn_model_call_ledger.record_served_usage` -- the one seam that names the response
that was actually served rather than a call that was merely attempted.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import threading
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from core.enum_compat import StrEnum

#: The first words of the refusal. Load-bearing twice: it is what tells a reader the answer was
#: withheld, and it is how this transform recognises its own output and stays a fixed point --
#: finalization admits identical duplicates, so gating already-gated bytes must return them
#: byte-identically.
UNCERTIFIED_AUTHOR_NOTICE_LEAD = "I can't publish this answer:"

#: The first sentence of the refusal for the case where nothing at all can write a reply (no
#: local model runs and no other author was tried): the first answer most new users ever get, so
#: it is plain words, in the app language of the turn. It is load-bearing exactly like the lead
#: above -- `is_authorship_refusal_text` recognises it in every shipped catalog so gating these
#: bytes again returns them unchanged -- and the chat page recognises it to offer a Set up button.
NO_MODEL_NOTICE_LEAD = "I can't answer yet because no AI model is set up on this computer."
NO_MODEL_NOTICE_LEAD_KEY = "chat.no_model.reply_lead"
NO_MODEL_NOTICE_BODY = (
    "Setting one up takes about two minutes: open Setup and choose where VOOL should think. If "
    "you already have a model app on this computer, such as Ollama, open it and ask again."
)
NO_MODEL_NOTICE_BODY_KEY = "chat.no_model.reply_body"
#: The cause, last and on its own paragraph (the chat page shows it behind "details").
#: Worded to hold in every case that reaches it -- no cloud key, a key with no model chosen for
#: Auto, or Local Only keeping cloud models off -- because the decision does not carry which.
NO_MODEL_NOTICE_DETAIL = (
    "Details: no local model is running on this computer, and no cloud model is available to "
    "answer instead."
)
NO_MODEL_NOTICE_DETAIL_KEY = "chat.no_model.reply_detail"
#: How the same refusal began before 0.7.2 (still in people's saved chats). Recognised by the chat
#: page only, so those replies get the same button; the lead above already covers it server-side.
LEGACY_NO_MODEL_NOTICE_LEAD = f"{UNCERTIFIED_AUTHOR_NOTICE_LEAD} no AI model is connected and ready yet"

#: How many turns' decisions are kept. Same order of magnitude as the model-call ledger's own
#: bound; a decision is only read once, by the finalization of the turn that made it.
_MAX_TRACKED_TURNS = 512

#: The certification state reported for a model the probe cannot reach by construction. Not a
#: member of ``CERTIFICATION_STATES``: those describe a run that happened, and this describes
#: the absence of a question rather than the absence of an answer.
STATE_NOT_APPLICABLE = "not_applicable"

CERTIFICATION_SOURCE_MEASURED = "measured_tool_certification"
CERTIFICATION_SOURCE_OPERATOR = "operator_configured_lane"
CERTIFICATION_SOURCE_NONE = "none"
#: The owner pressed Use anyway on a model whose check did not pass: VOOL answers with it, tools
#: included, as it would with a checked model. Money, approval and caps rules are unchanged.
CERTIFICATION_SOURCE_OWNER_USE_ANYWAY = "owner_use_anyway"

REASON_CERTIFIED = "certified_author"
REASON_SUPPORTING_ROLE = "supporting_role_not_authorship"
REASON_UNCERTIFIED_AUTHOR = "uncertified_author"
REASON_ESCALATED = "escalated_to_certified_author"
REASON_NO_ELIGIBLE_AUTHOR = "no_eligible_author"
REASON_CLOUD_ESCALATION_NOT_PERMITTED = "cloud_escalation_not_permitted"
REASON_LOCAL_ONLY_NO_ELIGIBLE_AUTHOR = "local_only_no_eligible_author"
REASON_RUNTIME_SUPPORTED = "runtime_supported_answer"
REASON_AUTHOR_UNRESOLVED = "author_identity_unresolved"
REASON_DETERMINISTIC_AUTHOR = "runtime_composed_output"
REASON_BLOCKED_BEFORE_GENERATION = "blocked_before_generation"


class AuthorRole(StrEnum):
    """The role a model call takes in a turn.

    The values are `core.turn_model_call_ledger`'s own ``call_role`` tokens, not a new
    taxonomy: ``answer_generation`` is what the router stamps on the call that writes the
    served answer, and ``conductor_generation`` is what the planner hook stamps on its own
    bounded generations.
    """

    FINAL_ANSWER = "answer_generation"
    #: Bytes the RUNTIME composed -- a tool result rendered, an arithmetic answer, a typed
    #: refusal. An explicit assertion about what the output IS, and the only way non-model output
    #: may pass this authority. It is deliberately NOT the same thing as "no identity could be
    #: read": one is a positive statement, the other is the absence of one, and only the first is
    #: safe to publish.
    DETERMINISTIC = "runtime_composed"
    PLANNING = "conductor_generation"
    CLASSIFICATION = "classification"
    EXTRACTION = "extraction"
    TOOL_INTENT = "tool_intent"
    #: The independent verification lane. Its bytes are never served: the lane consumes them
    #: internally as a PASS/FAIL verdict (``_verifier_verdict``) and the answer it judged is
    #: delivered by the primary lane. A verifier is therefore a supporting role exactly like a
    #: planner or classifier -- refusing to CALL it for lacking a final-answer author
    #: certification misreads a verdict as authorship and reports the lane "failed" when it was
    #: never allowed to run (measured: every ``task_role: verifier`` request was refused with
    #: ``author_not_certified_for_final_answer`` and the turn shipped "unverified").
    VERIFIER = "verification"


#: The one role this module governs. Everything else passes.
FINAL_ANSWER_ROLE = str(AuthorRole.FINAL_ANSWER.value)

#: `record_provider_call` documents ``call_role`` as empty for ordinary answer calls, so an
#: empty role on the SERVED response is the authoring role, not an unknown one.
_AUTHORING_ROLES = frozenset({"", FINAL_ANSWER_ROLE})


@dataclass(frozen=True)
class AuthorCertification:
    """What the runtime holds about one exact model identity's fitness to author."""

    certified: bool
    state: str
    source: str
    provider_id: str = ""
    detail: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "certified": bool(self.certified),
            "state": str(self.state),
            "source": str(self.source),
            "provider_id": str(self.provider_id),
            "detail": str(self.detail),
        }


@dataclass(frozen=True)
class AuthorshipDecision:
    """One turn's answer to "who may write this?", and every input that produced it."""

    eligible: bool
    author_role: str
    task_class: str
    requested_model: str = ""
    selected_model: str = ""
    certification_state: str = STATE_NOT_APPLICABLE
    certification_source: str = CERTIFICATION_SOURCE_NONE
    reason: str = ""
    escalated: bool = False
    detail: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": "vool.final_answer_authorship.v1",
            "eligible": bool(self.eligible),
            "author_role": str(self.author_role),
            "task_class": str(self.task_class),
            "requested_model": str(self.requested_model),
            "selected_model": str(self.selected_model),
            "certification_state": str(self.certification_state),
            "certification_source": str(self.certification_source),
            "reason": str(self.reason),
            "escalated": bool(self.escalated),
            "detail": str(self.detail),
        }

    def refusal_text(
        self,
        *,
        attempted_failed: tuple[str, ...] | list[str] | None = None,
        grounded_steps: int = 0,
        observed_pages: tuple[str, ...] | list[str] | None = None,
    ) -> str:
        """What ships instead of the model's bytes. Names the model, the role and the cause.

        ``attempted_failed`` carries the certified authors this turn DID call and that failed
        before producing usable output (the router's ranked loop records them). Without them the
        refusal can only describe the runtime's options ("no certified model was available and
        permitted"); with them it reports what actually happened -- measured live 2026-09-08,
        the refusal claimed no certified model was tried while two free-cloud authors had been
        called and had failed, which sent the operator to debug routing that worked.

        ``grounded_steps`` is the count of runtime-minted support rows this turn holds (the same
        rows the publication gate adjudicates against). Measured 2026-11-03 (build 8af687ca,
        served chats): "go fetch from online researches..." ran web.research 3-of-3 steps, the
        synthesis model failed, the grounded summary replaced it — and the refusal STILL said
        "nothing this turn retrieved, computed or observed backs it", contradicting the turn's
        own trace on the wire. The sentence is now evidence-aware: with grounded rows it names
        what actually happened — evidence WAS collected and kept; what was missing is a
        certified writer.

        ``observed_pages`` are the pages this turn's approved browser steps opened. When the
        writing failed after one opened, the refusal leads with that page and says it is still
        in the Browser pane (Mac run 2026-11-11: it said "nothing this turn observed" instead).
        """

        attempted = tuple(str(name).strip() for name in (attempted_failed or ()) if str(name).strip())
        author = self.selected_model or self.requested_model or "the model that wrote it"
        # "so it was not asked to write this answer", not "the call was never made": the turn's
        # routing step can run on that same model, and its completed call sits in the receipt
        # (run-modes test 2026-11-11: 1331 in / 32 out on qwen2.5:7b under a reply that said the
        # call was never made). The writing call is the one that was withheld.
        if self.reason == REASON_AUTHOR_UNRESOLVED:
            cause = (
                "this runtime could not resolve which configured model wrote it, so there is no "
                "identity to hold the answer to."
            )
        elif self.reason == REASON_BLOCKED_BEFORE_GENERATION:
            if attempted:
                tried = ", ".join(f"`{name}`" for name in attempted)
                cause = (
                    f"`{author}` is not certified to author on this runtime, so it was not asked "
                    f"to write this answer; the certified model{'s' if len(attempted) > 1 else ''} this "
                    f"turn did call ({tried}) each failed before producing a usable answer."
                )
            else:
                cause = (
                    f"`{author}` is not certified to author on this runtime, so it was not asked to "
                    "write this answer, and no certified model was available and permitted to write it "
                    "instead."
                )
        elif self.reason == REASON_UNCERTIFIED_AUTHOR:
            cause = (
                f"`{author}` has no certification run on this runtime, so it is not certified to "
                "take the final-answer role."
            )
        elif self.reason == REASON_LOCAL_ONLY_NO_ELIGIBLE_AUTHOR:
            cause = (
                f"`{author}` has no certification run on this runtime, and this turn is in Local "
                "Only, so no configured cloud model may be reached to write it instead."
            )
        elif self.reason == REASON_CLOUD_ESCALATION_NOT_PERMITTED:
            cause = (
                f"`{author}` has no certification run on this runtime. A configured cloud model "
                "could write it, but cloud escalation is not enabled for this runtime."
            )
        elif attempted:
            tried = ", ".join(f"`{name}`" for name in attempted)
            cause = (
                f"`{author}` has no certification run on this runtime; the certified model"
                f"{'s' if len(attempted) > 1 else ''} this turn did call ({tried}) each failed "
                "before producing a usable answer."
            )
        else:
            cause = (
                f"`{author}` has no certification run on this runtime, and no certified model was "
                "available to write it instead."
            )
        remedy = (
            "What would make this answerable: run the local model tool certification for that "
            "model (Settings → Models & Providers → Local models → Check again, or Use this model on a "
            "model never checked; Use anyway answers with it without the check), pick a certified "
            "model, or ask something this runtime can look up, compute or read for you."
        )
        if (not attempted and self.reason not in (REASON_CLOUD_ESCALATION_NOT_PERMITTED, REASON_AUTHOR_UNRESOLVED)
                and _local_author_not_running(author)):
            # Nothing can write a reply at all: this is the first answer most new users ever get,
            # so it says that in plain words, in the turn's app language, and names the one way
            # forward. No model id, no engine words: the chat page puts a Set up button under it
            # and folds the last paragraph -- the cause -- behind "details".
            return no_model_notice_text()
        if _local_author_not_running(author):
            # Certifying a model that is not running cannot help; name the fix that can.
            remedy = (
                f"What would make this answerable: no local model is running on this computer, so "
                f"`{author}` cannot answer. Pick a cloud model in the model selector, save one in "
                "Setup under \u201cWhere should it think?\u201d, or start a local model."
            )
        pages = [str(page).strip() for page in (observed_pages or ()) if str(page).strip()]
        opened = ", ".join(pages[:3])
        if pages:
            # The browser DID open the page this turn; only the writing failed. Saying "nothing
            # this turn observed" here was false and sent the person to debug the browser
            # (Mac run 2026-11-11).
            grounded = (
                f", and {grounded_steps} grounded step{'s' if grounded_steps != 1 else ''} succeeded"
                if grounded_steps > 0
                else ""
            )
            evidence_sentence = (
                f"The browser opened {opened} this turn and the page is kept in the Browser pane{grounded}"
                " — what was missing is a certified model to write the answer from it."
            )
        else:
            evidence_sentence = (
                f"This turn did collect grounded evidence ({grounded_steps} step"
                f"{'s' if grounded_steps != 1 else ''} succeeded) and it is kept in the turn's "
                "records — what was missing is a certified model to write the answer from it."
                if grounded_steps > 0
                else "nothing this turn retrieved, computed or observed backs it, so the answer "
                "would rest on the writing model alone."
            )
        # Plain words first, the runtime's own terms last (private-web test 2026-11-11: the person
        # saw "`ollama-local:qwen2.5:7b` is not certified to author on this runtime" as the
        # reply). The last paragraph is the cause; the chat page folds it behind "details".
        plain = _plain_refusal_sentence(self.reason, author, attempted)
        if pages:
            plain = (
                f"I opened {opened} in the browser, and it is still open in the Browser pane. "
                f"{plain[:1].upper()}{plain[1:]} Ask again to have it read."
            )
        return (
            f"{UNCERTIFIED_AUTHOR_NOTICE_LEAD} {plain}\n\n"
            f"{_plain_refusal_remedy(author)}\n\n"
            f"Details: {evidence_sentence} {cause} {remedy}"
        )


def _short_model_name(model: str) -> str:
    name = str(model or "").strip()
    return name.split(":", 1)[1] if name.startswith(("ollama-local:", "ollama:")) else name


def _plain_refusal_sentence(reason: str, author: str, attempted: tuple[str, ...]) -> str:
    """Why no answer, in words the person can act on: no ids, no engine terms."""
    if reason == REASON_AUTHOR_UNRESOLVED:
        return "I couldn't tell which model wrote this answer, so I won't show it."
    who = _short_model_name(author)
    named = f"the model chosen to write answers here ({who})" if who and "model that wrote" not in who else (
        "the model chosen to write answers here")
    if reason == REASON_LOCAL_ONLY_NO_ELIGIBLE_AUTHOR:
        tail = ", and this chat stays on this computer, so no cloud model can answer instead."
    elif reason == REASON_CLOUD_ESCALATION_NOT_PERMITTED:
        tail = ". A cloud model could answer, but cloud models are switched off."
    elif attempted:
        # A checked model WAS tried and failed (run 11a: qwen3:8b ran out of time, then the ladder
        # reached an unchecked qwen3:4b). Lead with what happened to the checked one: naming the
        # unchecked fallback first read as if VOOL had chosen it to write the answer.
        tried = ", ".join(_short_model_name(model) for model in attempted if model)
        return (
            f"The checked model ({tried}) couldn't finish this answer, and the other models here "
            "haven't passed VOOL's answer check yet."
            if len(attempted) == 1
            else f"The checked models ({tried}) couldn't finish this answer, and the other models here "
            "haven't passed VOOL's answer check yet."
        )
    else:
        tail = ", and no model that has passed it is available right now."
    return f"{named} hasn't passed VOOL's answer check yet{tail}"


def _plain_refusal_remedy(author: str) -> str:
    if _local_author_not_running(author):
        return ("To fix it, start your local model app (such as Ollama), or pick a cloud model in the "
                "model selector.")
    return ("To fix it, pick a ready model in the model selector, or run the check on this one in "
            "Settings → Models & Providers → Local models → Check again (Use this model on a model never "
            "checked). Use anyway there answers with it without the check.")


def no_model_notice_text(locale: str = "") -> str:
    """The no-model refusal in the turn's app language (English when none is bound)."""
    from core.i18n.turn_locale import turn_text

    lead = turn_text(NO_MODEL_NOTICE_LEAD_KEY, NO_MODEL_NOTICE_LEAD, locale)
    body = turn_text(NO_MODEL_NOTICE_BODY_KEY, NO_MODEL_NOTICE_BODY, locale)
    detail = turn_text(NO_MODEL_NOTICE_DETAIL_KEY, NO_MODEL_NOTICE_DETAIL, locale)
    return f"{lead}\n\n{body}\n\n{detail}"


_NO_MODEL_LEADS: tuple[str, ...] | None = None


def no_model_notice_leads() -> tuple[str, ...]:
    """The no-model lead in English and in every shipped catalog -- read once, never guessed."""
    global _NO_MODEL_LEADS
    if _NO_MODEL_LEADS is None:
        leads = [NO_MODEL_NOTICE_LEAD]
        try:
            from core.i18n.catalog import catalog_for
            from core.i18n.locales import ui_catalog_tags

            for tag in ui_catalog_tags():
                text = str(catalog_for(tag).text(NO_MODEL_NOTICE_LEAD_KEY) or "").strip()
                if text and text != NO_MODEL_NOTICE_LEAD_KEY and text not in leads:
                    leads.append(text)
        except Exception:
            pass  # English is always recognised; a catalog that cannot load adds nothing
        _NO_MODEL_LEADS = tuple(leads)
    return _NO_MODEL_LEADS


def is_authorship_refusal_text(text: str) -> bool:
    """Whether ``text`` already carries a refusal this module shipped (either lead family)."""
    body = str(text or "")
    if UNCERTIFIED_AUTHOR_NOTICE_LEAD in body:
        return True
    stripped = body.lstrip()
    return any(stripped.startswith(lead) for lead in no_model_notice_leads())


def _local_author_not_running(author: str) -> bool:
    """True when ``author`` is a registered local model and no local model answers right now."""
    provider_name, _, model_name = str(author or "").partition(":")
    if not provider_name or not model_name:
        return False
    try:
        from core.local_model_policy import manifest_is_local
        from core.local_model_presence import local_model_running
        from storage.model_provider_manifest import get_provider_manifest

        manifest = get_provider_manifest(provider_name, model_name)
        if manifest is None or not manifest_is_local(manifest):
            return False
        return not local_model_running()
    except Exception:
        return False


# --------------------------------------------------------------------------- certification


_CERTIFICATION_CACHE_TTL_SECONDS = 30.0
_CERT_CACHE: dict[str, tuple[float, AuthorCertification]] = {}
_CERT_LOCK = threading.Lock()


def _now() -> float:
    import time

    return time.monotonic()


_LOCAL_CERT_ENV = "VOOL_REQUIRE_LOCAL_MODEL_CERTIFICATION"
_CERT_TRUTHY = {"1", "true", "yes", "on"}
_CERT_FALSEY = {"0", "false", "no", "off"}


def strict_local_certification_required() -> bool:
    """Whether unchecked local models must pass certification before authoring answers.

    Default OFF so installed local Ollama models answer immediately out of the box without
    certification gates or 5-minute startup waits. Power users can enable it in
    Settings > Advanced (``require_local_model_certification``) or via
    ``VOOL_REQUIRE_LOCAL_MODEL_CERTIFICATION=1``.
    """
    raw = str(os.environ.get(_LOCAL_CERT_ENV) or "").strip().lower()
    if raw in _CERT_TRUTHY:
        return True
    if raw in _CERT_FALSEY:
        return False
    try:
        from core.user_preferences import load_preferences

        return bool(load_preferences().require_local_model_certification)
    except Exception:
        return False


def _certification_cache_key(manifest: Any) -> str:
    """The identity a certification verdict is cached under: the model AT its destination, as its
    registration declares it. The measured fingerprint binds the endpoint (``base_identity``), so a
    lane re-registered at another destination under the same provider id must never be answered
    from the previous destination's verdict (revision-5 review R2: within the TTL a replaced custom
    endpoint inherited the old endpoint's authorship, and a newly measured one inherited the old
    refusal).

    The fingerprint binds the model's declared identity too (adapter, digest, chat template,
    quantization), and so does this key: a lane re-registered as another build of the model is a
    different identity, never answered from the earlier registration's verdict. CI #681
    (2026-11-13): boot names the model in use before the person's lane is registered, so the
    verdict it cached for the boot default (no digest declared, "unknown") refused the re-registered,
    certified lane for the rest of the TTL. Only declared fields go into the key; what a live
    identity read measures stays the TTL's to refresh."""
    provider_id = str(getattr(manifest, "provider_id", "") or "")
    runtime_config = getattr(manifest, "runtime_config", None) or {}
    try:
        base_url = str(runtime_config.get("base_url") or "").strip()
    except AttributeError:
        base_url = ""
    from core.local_model_tool_certification import certification_fingerprint_payload, normalized_base_identity

    try:
        declared = json.dumps(certification_fingerprint_payload(manifest), sort_keys=True, default=str)
    except Exception:
        declared = ""
    identity = hashlib.sha256(declared.encode("utf-8")).hexdigest()[:16] if declared else ""
    strict = "1" if strict_local_certification_required() else "0"
    return f"{provider_id}\n{normalized_base_identity(base_url) if base_url else ''}\n{identity}\n{strict}"


def invalidate_author_certification(manifest: Any = None) -> None:
    """Forget cached certification verdicts for one model identity — at every destination it was
    cached under — or all of them when no manifest is given. The certification authority calls this
    whenever it records a new measured run, so the next eligibility decision reads that run instead
    of serving the superseded verdict for the rest of the cache lifetime (revision-5 review R2
    follow-up, found on the served path: a destination certified seconds after a refused turn stayed
    refused for up to the TTL)."""
    provider_id = str(getattr(manifest, "provider_id", "") or "") if manifest is not None else ""
    with _CERT_LOCK:
        if not provider_id:
            _CERT_CACHE.clear()
            return
        for key in [key for key in _CERT_CACHE if key.split("\n", 1)[0] == provider_id]:
            _CERT_CACHE.pop(key, None)


def author_certification(
    manifest: Any,
    *,
    db_path: str | Path | None = None,
    use_cache: bool = True,
) -> AuthorCertification:
    """What this exact model identity is certified for, read never guessed.

    A short TTL cache sits in front of `certification_status` because that call performs a cheap
    backend identity read against the local endpoint (it has to: the backend version is part of
    the fingerprint a run was taken under), and this authority is consulted on the serving path.
    """

    provider_id = str(getattr(manifest, "provider_id", "") or "")
    if manifest is None:
        return AuthorCertification(
            certified=False,
            state=STATE_NOT_APPLICABLE,
            source=CERTIFICATION_SOURCE_NONE,
            detail="no manifest resolved for the answering model",
        )
    cache_key = _certification_cache_key(manifest)
    if use_cache and provider_id:
        with _CERT_LOCK:
            cached = _CERT_CACHE.get(cache_key)
        if cached is not None and (_now() - cached[0]) < _CERTIFICATION_CACHE_TTL_SECONDS:
            return cached[1]

    from core.local_model_tool_certification import certification_applies

    if not certification_applies(manifest):
        # The probe is restricted to an OpenAI-compatible loopback endpoint by construction, so
        # this lane can never hold a probe result. The operator configured it -- registered it,
        # enabled it, and for a remote lane supplied their own credentials -- and that
        # configuration is the attestation available for it.
        certification = AuthorCertification(
            certified=bool(getattr(manifest, "enabled", True)),
            state=STATE_NOT_APPLICABLE,
            source=CERTIFICATION_SOURCE_OPERATOR,
            provider_id=provider_id,
            detail="lane is outside the local tool-certification probe's reach",
        )
    else:
        from core.local_model_tool_certification import certification_status

        try:
            status = certification_status(manifest, db_path=db_path)
        except Exception:
            status = {"state": "unknown"}
        state = str(status.get("state") or "unknown")
        normalized_state = state.strip().lower()
        provider_name = str(getattr(manifest, "provider_name", "") or "").strip().lower()
        use_anyway = state != "verified" and owner_chose_use_anyway(manifest, db_path=db_path)
        strict_required = strict_local_certification_required()
        enabled_operator = (
            normalized_state in {"", "unknown", "not_checked"}
            and provider_name != "custom-byok"
            and not use_anyway
            and not strict_required
            and bool(getattr(manifest, "enabled", True))
        )
        certification = AuthorCertification(
            certified=state == "verified" or use_anyway or enabled_operator,
            state=state,
            source=(
                CERTIFICATION_SOURCE_MEASURED
                if state == "verified"
                else CERTIFICATION_SOURCE_OWNER_USE_ANYWAY
                if use_anyway
                else CERTIFICATION_SOURCE_OPERATOR
                if enabled_operator
                else CERTIFICATION_SOURCE_NONE
            ),
            provider_id=provider_id,
            detail=str(status.get("run_id") or "")
            if not enabled_operator
            else "local model ready (strict certification off)",
        )

    if use_cache and provider_id:
        with _CERT_LOCK:
            _CERT_CACHE[cache_key] = (_now(), certification)
    return certification


def _task_class_for(request_text: str, task_class: Any) -> str:
    from core.agent_runtime.grounded_mode import AnswerMode, answer_mode_for

    if isinstance(task_class, AnswerMode):
        return str(task_class.value)
    named = str(task_class or "").strip()
    if named:
        return named
    try:
        return str(answer_mode_for(str(request_text or "")).value)
    except Exception:
        return str(AnswerMode.DIRECT.value)


def _cloud_escalation_permitted() -> bool:
    """The operator's configured answer to "may this runtime reach my cloud model?".

    Read from `core.cloud_escalation_policy`, which already owns the question. ``off`` is the
    default and means no. Fail-closed: a policy that cannot be read is not a permission.
    """

    try:
        from core.cloud_escalation_policy import MODE_OFF, load_policy

        return str(load_policy().normalized().mode or MODE_OFF).strip().lower() != str(MODE_OFF)
    except Exception:
        return False


def decide_final_answer_author(
    *,
    request_text: str = "",
    task_class: Any = None,
    author_role: Any = FINAL_ANSWER_ROLE,
    requested_manifest: Any = None,
    requested_model: str = "",
    candidates: Any = (),
    local_only: bool | None = None,
    cloud_escalation_permitted: bool | None = None,
    allow_escalation: bool = True,
    db_path: str | Path | None = None,
) -> AuthorshipDecision:
    """The one decision. Returns eligibility plus every input that produced it.

    ``allow_escalation`` is the difference between asking BEFORE and asking AFTER. Before a call,
    "a certified model is available" is a route: take it. After the bytes exist, it is not --
    the model that already wrote them either held the role or did not, and an escalation that
    was merely POSSIBLE may not retroactively bless the text an uncertified model produced. The
    served-usage recorder therefore asks with escalation off, and gets a verdict about the
    writer rather than about the runtime's options.
    """

    role = str(getattr(author_role, "value", author_role) or "").strip()
    resolved_class = _task_class_for(request_text, task_class)
    asked_for = str(
        requested_model or getattr(requested_manifest, "provider_id", "") or ""
    ).strip()

    if role == str(AuthorRole.DETERMINISTIC.value):
        # The positive assertion. Runtime-composed bytes name themselves, and never borrow the
        # unresolved-identity exit below.
        return AuthorshipDecision(
            eligible=True,
            author_role=role,
            task_class=resolved_class,
            requested_model=asked_for,
            selected_model=asked_for,
            reason=REASON_DETERMINISTIC_AUTHOR,
        )
    if role not in _AUTHORING_ROLES:
        # Classifying, planning, extracting and calling tools are not authorship. A model that
        # may not write the answer must still be usable for every role it is fit for -- that is
        # the difference between an eligibility boundary and switching local models off.
        return AuthorshipDecision(
            eligible=True,
            author_role=role,
            task_class=resolved_class,
            requested_model=asked_for,
            selected_model=asked_for,
            reason=REASON_SUPPORTING_ROLE,
        )

    if requested_manifest is None:
        # FAIL CLOSED. This used to pass, on an availability argument: a registry read that fails
        # must not refuse every answer in the process. That trade was wrong. "We cannot tell who
        # wrote this" is the single state in which model-written bytes must never ship, and it is
        # exactly the state a storage failure produces -- the moment the runtime knows least is
        # not the moment to relax. Deterministic output does not need this exit: it has
        # `AuthorRole.DETERMINISTIC`, which is a positive assertion about what the bytes are
        # rather than an inference from an identity nobody could read.
        return AuthorshipDecision(
            eligible=False,
            author_role=FINAL_ANSWER_ROLE,
            task_class=resolved_class,
            requested_model=asked_for,
            selected_model="",
            certification_state=STATE_NOT_APPLICABLE,
            certification_source=CERTIFICATION_SOURCE_NONE,
            reason=REASON_AUTHOR_UNRESOLVED,
            detail="no configured manifest resolved for the answering model",
        )
    requested_certification = author_certification(requested_manifest, db_path=db_path)
    if requested_certification.certified:
        return AuthorshipDecision(
            eligible=True,
            author_role=FINAL_ANSWER_ROLE,
            task_class=resolved_class,
            requested_model=asked_for,
            selected_model=asked_for,
            certification_state=requested_certification.state,
            certification_source=requested_certification.source,
            reason=REASON_CERTIFIED,
        )

    resolved_local_only = bool(local_only) if local_only is not None else False
    cloud_permitted = (
        bool(cloud_escalation_permitted)
        if cloud_escalation_permitted is not None
        else _cloud_escalation_permitted()
    )
    from core.local_model_policy import manifest_is_local

    withheld_cloud_candidate = False
    for candidate in (list(candidates or []) if allow_escalation else []):
        candidate_id = str(getattr(candidate, "provider_id", "") or "")
        if not candidate_id or candidate_id == asked_for:
            continue
        certification = author_certification(candidate, db_path=db_path)
        if not certification.certified:
            continue
        is_local = bool(manifest_is_local(candidate))
        if not is_local and (resolved_local_only or not cloud_permitted):
            # A configured cloud lane is not, by existing, permission to use it. The escalation
            # is withheld and NAMED, so the refusal below can say which door was closed.
            withheld_cloud_candidate = True
            continue
        return AuthorshipDecision(
            eligible=True,
            author_role=FINAL_ANSWER_ROLE,
            task_class=resolved_class,
            requested_model=asked_for,
            selected_model=candidate_id,
            certification_state=certification.state,
            certification_source=certification.source,
            reason=REASON_ESCALATED,
            escalated=True,
            detail=(
                f"{asked_for or 'the requested model'} is not certified to author; "
                f"{candidate_id} is"
            ),
        )

    if not allow_escalation:
        # Asked after the fact: name the writer's own state, not the runtime's options.
        reason = REASON_UNCERTIFIED_AUTHOR
    elif resolved_local_only:
        reason = REASON_LOCAL_ONLY_NO_ELIGIBLE_AUTHOR
    elif withheld_cloud_candidate:
        reason = REASON_CLOUD_ESCALATION_NOT_PERMITTED
    else:
        reason = REASON_NO_ELIGIBLE_AUTHOR
    return AuthorshipDecision(
        eligible=False,
        author_role=FINAL_ANSWER_ROLE,
        task_class=resolved_class,
        requested_model=asked_for,
        selected_model="",
        certification_state=requested_certification.state,
        certification_source=requested_certification.source,
        reason=reason,
        detail=requested_certification.detail,
    )


def escalation_target(
    *,
    served_provider_id: str = "",
    served_manifest: Any = None,
    request_text: str = "",
    author_role: Any = FINAL_ANSWER_ROLE,
    candidates: Any = (),
    local_only: bool | None = None,
    cloud_escalation_permitted: bool | None = None,
    db_path: str | Path | None = None,
) -> AuthorshipDecision | None:
    """The certified model that should have written this, or None.

    Returned only when the model that DID write is not certified to author and a different,
    certified, permitted model is configured. The caller re-runs the turn against the named
    model and records both identities -- which is what makes this an escalation rather than a
    substitution: the model the turn asked for is never erased from the record.
    """

    decision = decide_final_answer_author(
        request_text=request_text,
        author_role=author_role,
        requested_manifest=served_manifest,
        requested_model=served_provider_id,
        candidates=candidates,
        local_only=local_only,
        cloud_escalation_permitted=cloud_escalation_permitted,
        allow_escalation=True,
        db_path=db_path,
    )
    if decision.escalated and decision.selected_model and decision.selected_model != served_provider_id:
        return decision
    return None


#: The role this call takes, resolved from what the CALLER declared -- never guessed from the
#: model, the prompt or the lane. An explicit server-authored role wins; the planner and conductor
#: identify their own generations in the request metadata; a tool_intent turn is asking for a call,
#: not for prose. Everything else is the answer.
def resolve_author_role(
    *,
    source_context: Any = None,
    request_metadata: Any = None,
    output_mode: str = "",
) -> str:
    context = source_context if isinstance(source_context, dict) else {}
    declared = str(context.get("model_call_role") or "").strip()
    if declared and declared != FINAL_ANSWER_ROLE:
        return declared
    metadata = request_metadata if isinstance(request_metadata, dict) else {}
    if str(metadata.get("planner_call_kind") or "").strip():
        return str(AuthorRole.PLANNING.value)
    if metadata.get("conductor_node"):
        return str(AuthorRole.PLANNING.value)
    # The verification lane stamps its own role on the request (memory_first_router's
    # ``_verify_primary_response`` sets ``task_role: verifier`` with
    # ``defer_stream_until_verified``); its output is a verdict, never served bytes.
    if str(metadata.get("task_role") or "").strip().lower() == "verifier":
        return str(AuthorRole.VERIFIER.value)
    if str(output_mode or "").strip() == "tool_intent":
        return str(AuthorRole.TOOL_INTENT.value)
    return FINAL_ANSWER_ROLE


def owner_chose_use_anyway(manifest: Any, *, db_path: str | Path | None = None) -> bool:
    """Whether the owner pressed Use anyway on this model in Settings. Read from the profile's
    store, never guessed; any read failure is no."""
    try:
        from storage.model_tool_certification_store import owner_use_anyway

        return owner_use_anyway(
            provider_name=str(getattr(manifest, "provider_name", "") or ""),
            model_name=str(getattr(manifest, "model_name", "") or ""),
            db_path=db_path,
        )
    except Exception:
        return False


def local_manifest_authorship_certified(manifest: Any) -> bool:
    """Whether THIS local manifest may author answers right now.

    Delegates directly to ``author_certification`` so ranking order (``provider_routing``),
    ``clean_loop`` selection, and ``precall_author_verdict`` never disagree.
    """
    try:
        return bool(author_certification(manifest).certified)
    except Exception:
        # The fence owns the decision; ranking must never break on this read.
        return True


def unready_local_model_names(manifests: Any) -> frozenset[str]:
    """The local models that must not be the turn's or boot's primary, by model name (lowercase).

    A local model whose final-answer check has not passed is listed only while at least one
    other local model HAS passed: then the ready one (the model the person pressed Use this
    model on) goes first and the unready one stays a fallback the call fence refuses. With no
    ready local model the set is empty and the primary choice is left exactly as it was. A
    lane outside the check's reach is never listed. Best-effort and cached like the fence.
    """

    ready: set[str] = set()
    unready: set[str] = set()
    for manifest in manifests or ():
        name = str(getattr(manifest, "model_name", "") or "").strip().lower()
        if not name:
            continue
        try:
            from core.local_model_policy import manifest_is_local

            if not manifest_is_local(manifest):
                continue
            certification = author_certification(manifest)
        except Exception:
            continue
        if certification.state == STATE_NOT_APPLICABLE:
            continue
        is_ready = certification.certified and (
            str(certification.state or "").strip().lower() == "verified"
            or certification.source in {CERTIFICATION_SOURCE_MEASURED, CERTIFICATION_SOURCE_OWNER_USE_ANYWAY}
        )
        (ready if is_ready else unready).add(name)
    if not ready:
        return frozenset()
    return frozenset(unready - ready)


#: How long a turn waits for the boot model check before refusing an unchecked writer.
_BOOT_CHECK_WAIT_SECONDS = 300.0


def precall_author_verdict(
    *,
    manifest: Any,
    source_context: dict[str, Any] | None = None,
    request_metadata: Any = None,
    output_mode: str = "",
    request_text: str = "",
    db_path: str | Path | None = None,
) -> AuthorshipDecision | None:
    """May THIS manifest be called to write the final answer? Asked BEFORE the call.

    Returns None when the question does not arise -- a planner, conductor, classifier or
    tool_intent call is not authorship and this authority has nothing to say about it. Returns a
    decision otherwise, and an ineligible one means the call must not be made at all.

    The publication gate downstream is unchanged and stays the independent backstop. The
    difference this makes is not safety, it is COST and truth: refusing after the fact spends the
    input, spends the wall clock, and produces a full answer that then has to be thrown away --
    and a runtime that generates text it always intended to discard is lying to its own operator
    about what it did.

    Escalation is deliberately NOT performed here. This seam sees ONE candidate at a time, and
    the caller is already iterating ranked candidates: refusing this one lets the next be tried,
    which is the escalation, performed by the code that owns candidate order.
    """

    role = resolve_author_role(
        source_context=source_context,
        request_metadata=request_metadata,
        output_mode=output_mode,
    )
    if role != FINAL_ANSWER_ROLE:
        return None
    decision = decide_final_answer_author(
        request_text=request_text,
        author_role=role,
        requested_manifest=manifest,
        requested_model=str(getattr(manifest, "provider_id", "") or ""),
        allow_escalation=False,
        db_path=db_path,
    )
    if decision.eligible:
        return decision
    # The boot check may be certifying a writer right now (a fresh profile's first minutes). Wait
    # for it, bounded, before refusing: the caller then tries its next candidate, which by then may
    # be the newly checked model. Refusing first was measured on the 0.7.8 sweep.
    try:
        from core.local_model_readiness import boot_readiness_check_running, wait_for_boot_readiness_check

        if boot_readiness_check_running():
            import logging

            logging.getLogger(__name__).info("final-answer author: waiting for the boot model check before refusing")
            wait_for_boot_readiness_check(_BOOT_CHECK_WAIT_SECONDS)
            decision = decide_final_answer_author(
                request_text=request_text,
                author_role=role,
                requested_manifest=manifest,
                requested_model=str(getattr(manifest, "provider_id", "") or ""),
                allow_escalation=False,
                db_path=db_path,
            )
            if decision.eligible:
                return decision
    except Exception:
        pass
    return AuthorshipDecision(
        eligible=False,
        author_role=FINAL_ANSWER_ROLE,
        task_class=decision.task_class,
        requested_model=decision.requested_model,
        selected_model="",
        certification_state=decision.certification_state,
        certification_source=decision.certification_source,
        reason=REASON_BLOCKED_BEFORE_GENERATION,
        detail=decision.detail,
    )


# ------------------------------------------------------------------ the turn's own record


@dataclass
class AuthorshipRecord:
    """What one turn decided about its author, indexed by that turn's own identity.

    Indexed the way `core.grounding_lifecycle` indexes a lifecycle, and for the same reason:
    finalization presents a turn id, the writing seam saw a request id, and a record findable
    under only one of the two is a record the publication seam cannot find.
    """

    record_id: str
    identity: Any
    decision: AuthorshipDecision
    model_authored: bool = False
    supported_by_runtime: bool = False
    served_models: tuple[str, ...] = ()
    #: Identities this turn refused to CALL, in refusal order. Distinct from a decision about
    #: bytes: these models wrote nothing, because they were never asked to.
    blocked_before_generation: tuple[str, ...] = ()
    #: Certified authors this turn DID call that failed before producing usable output, in
    #: attempt order. Distinct from `blocked_before_generation` (never called) and from
    #: `served_models` (wrote bytes). The publication refusal reads this so it reports the
    #: attempts that actually happened instead of claiming none were permitted.
    attempted_failed: tuple[str, ...] = ()
    #: The rows the runtime minted this turn, as `core.claim_support` reads them. Carried so the
    #: publication authority can adjudicate a tool-backed answer per CLAIM instead of the gate
    #: blessing the whole answer because the turn observed something.
    support_rows: tuple[dict[str, Any], ...] = ()
    request_text: str = ""
    extra: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        payload = dict(self.decision.to_dict())
        payload.update(
            {
                "record_id": self.record_id,
                "model_authored": bool(self.model_authored),
                "supported_by_runtime": bool(self.supported_by_runtime),
                "served_models": list(self.served_models),
                "blocked_before_generation": list(self.blocked_before_generation),
                "attempted_failed": list(self.attempted_failed),
            }
        )
        return payload

    @property
    def must_refuse(self) -> bool:
        """The bytes may not ship.

        Two ways to get here, and they are different facts. Either a model WROTE them and is not
        certified to take the author role, or every candidate that could have written them was
        refused before the call and none of the escalation targets was available and permitted --
        in which case the bytes on the table are whatever the runtime composed after the lane came
        back empty, and presenting that as an answer to the question would be its own untruth.

        A turn whose bytes ARE backed by what the runtime minted is decided per claim by
        `authored_publication_verdict`, not here; this property is the whole-answer verdict for
        the case where nothing backs them.
        """

        if self.decision.eligible:
            return False
        if bool(self.model_authored) and not self.supported_by_runtime:
            return True
        # P0 MIXED-DEMAND TERMINAL CLOSURE — the third way now carries its own
        # docstring's exception. "The lane came back empty" is the premise of
        # this refusal, and a turn the runtime MINTED rows for did not come
        # back empty: its composed bytes are backed output, and backed output
        # is decided per claim by `authored_publication_verdict`, "not here" —
        # the property's own words, which the code did not implement for
        # runtime-composed answers (only for model-authored ones). Measured on
        # the served surface: a three-demand composite turn executed its clock
        # and conversion units, recorded them satisfied, and still shipped the
        # blocked-lane refusal because this branch refused bytes nothing about
        # them backed the refusal of.
        if bool(self.supported_by_runtime) and self.support_rows:
            return False
        return bool(self.blocked_before_generation) and not self.model_authored


_LOCK = threading.Lock()
_RECORDS: OrderedDict[str, AuthorshipRecord] = OrderedDict()
_INDEX: dict[str, str] = {}


@dataclass
class _HeldSupport:
    """Rows the runtime minted for a turn that had no authorship record yet.

    A support row does not create an authorship question, so these rows mint no record. They are
    kept, by the same turn identity, for the moment the turn raises the question itself: measured
    2026-11-12 (served chat, v0.8 line), a command ran through the tool loop before any record
    existed, its rows were dropped, and the synthesis fence's refusal then said "nothing this turn
    retrieved, computed or observed backs it" over a turn whose command had run.
    """

    held_id: str
    identity: Any
    rows: tuple[dict[str, Any], ...] = ()
    request_text: str = ""


_HELD_SUPPORT: OrderedDict[str, _HeldSupport] = OrderedDict()
_HELD_INDEX: dict[str, str] = {}


def _identity(source_context: Any):
    from core.grounding_lifecycle import turn_identity

    return turn_identity(source_context)


def _turn_conflicts(identity: Any, presented_turn: str) -> bool:
    """Does the presented turn id contradict every turn identity this record carries?

    Contradiction, not absence -- the same distinction `core.grounding_lifecycle` draws. A record
    that never learned a turn id agrees with any; only one that carries turn identities and
    matches none of them is refused.
    """

    known = tuple(
        token
        for token in (getattr(identity, "turn_id", ""), getattr(identity, "task_id", ""))
        if token
    )
    if not known:
        return False
    return presented_turn not in known


def _index_unlocked(record: AuthorshipRecord) -> None:
    for token in record.identity.tokens:
        _INDEX[token] = record.record_id


def _evict_unlocked() -> None:
    while len(_RECORDS) > _MAX_TRACKED_TURNS:
        record_id, _evicted = _RECORDS.popitem(last=False)
        for token, mapped in list(_INDEX.items()):
            if mapped == record_id:
                _INDEX.pop(token, None)


def _record_for_unlocked(identity) -> AuthorshipRecord | None:
    for token in identity.tokens:
        record_id = _INDEX.get(token)
        if not record_id:
            continue
        record = _RECORDS.get(record_id)
        if record is not None:
            _RECORDS.move_to_end(record_id)
            return record
    return None


def _is_authoring(decision: AuthorshipDecision) -> bool:
    return str(decision.author_role) == FINAL_ANSWER_ROLE


def _same_turn(held: Any, seen: Any) -> bool:
    """Do two identities that share a token name the same turn?

    The refusals `authorship_record_for_publication` makes, applied before held rows join a
    record: ids are reused (fixed ids in tests, `fast:<session>:<hash>` in the fast lane), so a
    shared token from a replaced generation, or one whose turn or task id contradicts the other's,
    is a different turn.
    """

    if not held.same_generation_as(seen):
        return False
    for field_name in ("turn_id", "task_id"):
        mine, theirs = getattr(held, field_name, ""), getattr(seen, field_name, "")
        if mine and theirs and mine != theirs:
            return False
    return True


def _merged_rows(existing: Any, rows: Any) -> tuple[dict[str, Any], ...]:
    """Add-only, row by row: a row whose exact content is already kept is not kept twice."""

    merged = [dict(row) for row in list(existing or ()) if isinstance(row, dict)]
    seen = {json.dumps(row, sort_keys=True, default=str) for row in merged}
    for row in list(rows or ()):
        if not isinstance(row, dict):
            continue
        key = json.dumps(row, sort_keys=True, default=str)
        if key not in seen:
            merged.append(dict(row))
            seen.add(key)
    return tuple(merged)


def _hold_support_unlocked(identity: Any, rows: tuple[dict[str, Any], ...], request_text: str) -> None:
    # Only a FENCED identity (a served turn's execution attempt) may hold rows: an unfenced one
    # carries ids that are reused across turns, and rows held under one could join a later turn.
    if not identity.fenced:
        return
    held = None
    for token in identity.tokens:
        held_id = _HELD_INDEX.get(token)
        candidate = _HELD_SUPPORT.get(held_id or "")
        if candidate is not None and _same_turn(candidate.identity, identity):
            held = candidate
            break
    if held is None:
        import uuid

        held = _HeldSupport(held_id=f"held-support-{uuid.uuid4().hex}", identity=identity)
        _HELD_SUPPORT[held.held_id] = held
    else:
        held.identity = _merge_identity(held.identity, identity)
        _HELD_SUPPORT.move_to_end(held.held_id)
    held.rows = _merged_rows(held.rows, rows)
    if request_text and not held.request_text:
        held.request_text = request_text
    for token in held.identity.tokens:
        _HELD_INDEX[token] = held.held_id
    while len(_HELD_SUPPORT) > _MAX_TRACKED_TURNS:
        evicted_id, _evicted = _HELD_SUPPORT.popitem(last=False)
        for token, mapped in list(_HELD_INDEX.items()):
            if mapped == evicted_id:
                _HELD_INDEX.pop(token, None)


def _adopt_held_support_unlocked(record: AuthorshipRecord) -> None:
    """The rows this turn's runtime minted before its record existed join the record now."""

    if not record.identity.fenced:
        return
    for token in record.identity.tokens:
        held_id = _HELD_INDEX.get(token)
        held = _HELD_SUPPORT.get(held_id or "")
        if held is None or not _same_turn(held.identity, record.identity):
            continue
        record.support_rows = _merged_rows(record.support_rows, held.rows)
        record.supported_by_runtime = True
        if held.request_text and not record.request_text:
            record.request_text = held.request_text
        _HELD_SUPPORT.pop(held.held_id, None)
        for other, mapped in list(_HELD_INDEX.items()):
            if mapped == held.held_id:
                _HELD_INDEX.pop(other, None)


def record_authorship_decision(
    source_context: dict[str, Any] | None,
    decision: AuthorshipDecision,
    *,
    model_authored: bool = False,
    supported_by_runtime: bool = False,
    served_model: str = "",
    blocked_model: str = "",
    support_rows: Any = None,
    request_text: str = "",
    supersedes_author: bool = False,
) -> bool:
    """Put one turn's authorship decision into execution truth. Never raises.

    ``model_authored`` and ``supported_by_runtime`` are raise-only, exactly like
    `core.grounding_lifecycle.record_model_authorship`: a later supporting call may not lower a
    turn that already served model-written bytes, and a later unsupported generation may not
    erase the fact that the turn also observed something.
    """

    try:
        identity = _identity(source_context)
        if not identity.tokens:
            return False
        with _LOCK:
            record = _record_for_unlocked(identity)
            if record is None:
                import uuid

                record = AuthorshipRecord(
                    record_id=f"authorship-{uuid.uuid4().hex}",
                    identity=identity,
                    decision=decision,
                )
                _RECORDS[record.record_id] = record
            else:
                record.identity = _merge_identity(record.identity, identity)
                # RAISE-ONLY, with exactly one way down. A recorded refusal stands against
                # every later decision -- a classifier that ran after the answer, a second
                # candidate that merely got called, an escalation that was ATTEMPTED and
                # returned nothing -- because none of those wrote the bytes that are about to
                # ship. The single exception is `supersedes_author`, which only the escalation
                # caller sets, and only after it has confirmed the certified model actually
                # produced the served output. Without that asymmetry a failed escalation lifts
                # its own refusal and the uncertified author's text ships behind it.
                # A model that ACTUALLY SERVED and is eligible supersedes a PRE-CALL BLOCK --
                # that block was about a different model which, by construction, wrote nothing.
                # It does not supersede a refusal over bytes that already exist: measured, an
                # escalation target that was called and returned NOTHING would otherwise bless
                # the uncertified model's answer standing behind it.
                served_over_precall_block = bool(
                    decision.eligible
                    and _is_authoring(decision)
                    and model_authored
                    and not record.model_authored
                )
                if supersedes_author or served_over_precall_block or (
                    not record.must_refuse
                    and (_is_authoring(decision) or not _is_authoring(record.decision))
                ):
                    record.decision = decision
            record.model_authored = bool(
                record.model_authored or (model_authored and _is_authoring(decision))
            )
            record.supported_by_runtime = bool(
                record.supported_by_runtime or supported_by_runtime
            )
            served = str(served_model or "").strip()
            if served and served not in record.served_models:
                record.served_models = (*record.served_models, served)
            blocked = str(blocked_model or "").strip()
            if blocked and blocked not in record.blocked_before_generation:
                record.blocked_before_generation = (*record.blocked_before_generation, blocked)
            rows = tuple(
                dict(row) for row in list(support_rows or []) if isinstance(row, dict)
            )
            if rows:
                record.support_rows = rows
            text = str(request_text or "").strip()
            if text and not record.request_text:
                record.request_text = text
            _adopt_held_support_unlocked(record)
            _index_unlocked(record)
            _evict_unlocked()
        return True
    except Exception:
        return False


def record_authorship_attempts(
    source_context: dict[str, Any] | None,
    attempted_models: Any,
) -> bool:
    """Certified authors this turn CALLED and that failed before producing usable output.

    Written by the router's ranked loop at its exhaustion point, where the attempt list is
    ground truth. The publication gate reads it so a refusal reports the attempts that
    actually happened instead of claiming none were permitted (measured live 2026-09-08: two
    free-cloud authors were called and failed; the served refusal said no certified model was
    available and permitted). Never raises; a record that does not exist is created EMPTY --
    the attempts are turn truth whether or not any decision was recorded yet.
    """

    try:
        names: list[str] = []
        for name in list(attempted_models or []):
            cleaned = str(name or "").strip()
            if cleaned and cleaned not in names:
                names.append(cleaned)
        if not names:
            return False
        identity = _identity(source_context)
        if not identity.tokens:
            return False
        with _LOCK:
            record = _record_for_unlocked(identity)
            if record is None:
                import uuid

                record = AuthorshipRecord(
                    record_id=f"authorship-{uuid.uuid4().hex}",
                    identity=identity,
                    decision=AuthorshipDecision(
                        eligible=False,
                        author_role=FINAL_ANSWER_ROLE,
                        task_class="",
                        reason=REASON_NO_ELIGIBLE_AUTHOR,
                    ),
                )
                _RECORDS[record.record_id] = record
            # A model the fence blocked before generation was NEVER called -- the ranked
            # loop's `attempted` list conflates typed refusals with real calls, and printing
            # a blocked model as "called and failed" is the same lie in the other direction
            # (measured on the rebuilt app 2026-09-08: the refusal named the blocked local
            # model as the author that had been called).
            callable_names = tuple(
                name for name in names if name not in record.blocked_before_generation
            )
            if not callable_names:
                return False
            merged = tuple(record.attempted_failed) + tuple(
                name for name in callable_names if name not in record.attempted_failed
            )
            record.attempted_failed = merged
            _adopt_held_support_unlocked(record)
            _index_unlocked(record)
            _evict_unlocked()
        return True
    except Exception:
        return False


def record_runtime_support(
    source_context: dict[str, Any] | None,
    *,
    support_rows: Any = None,
    request_text: str = "",
) -> bool:
    """The runtime MINTED rows that back this turn's composed bytes. Never raises.

    Makes no authorship claim at all — that is the point. A composite lane (the
    demand-owned mixed turn) executes units through deterministic lanes and
    composes their answers; the authorship QUESTION for those bytes is "backed
    runtime output", which the publication gate adjudicates per claim against
    exactly these rows. Without this call the turn's record keeps only whatever
    the router decided before any unit ran, and a pre-generation block refuses
    bytes the runtime had every right to compose.

    Raise-only like the fields it writes: a later call may add rows and support,
    never remove them, and the decision is untouched. Add-only is enforced here
    row by row (documented behaviour, previously implemented as replace — a second
    lane's rows silently erased the first lane's): each new row whose exact content
    is not already recorded is appended, so two lanes on one turn both keep their
    minted rows.
    """

    try:
        rows = tuple(
            dict(row) for row in list(support_rows or []) if isinstance(row, dict)
        )
        if not rows:
            return False
        identity = _identity(source_context)
        if not identity.tokens:
            return False
        with _LOCK:
            record = _record_for_unlocked(identity)
            if record is None:
                # No record, no minting — the pinned raise-only contract (a support row alone
                # does not create an authorship question). The rows are HELD by the turn's
                # identity instead of dropped: a turn can reach its tool loop before anything
                # raised the question (measured 2026-11-12, served chat: an uncertified model's
                # command ran, its rows were dropped here, and the synthesis fence's refusal
                # then said nothing backed a turn whose command had run). When this turn's
                # record is created, it adopts them (`_adopt_held_support_unlocked`).
                _hold_support_unlocked(identity, rows, str(request_text or "").strip())
                return False
            record.supported_by_runtime = True
            record.support_rows = _merged_rows(getattr(record, "support_rows", ()), rows)
            text = str(request_text or "").strip()
            if text and not record.request_text:
                record.request_text = text
            _index_unlocked(record)
        return True
    except Exception:
        return False


def _merge_identity(stored, seen):
    from core.grounding_lifecycle import merge_turn_identity

    return merge_turn_identity(stored, seen)


def authorship_record_for_publication(*, turn_id: str = "") -> AuthorshipRecord | None:
    """The record of the turn now finalizing, or None when no model authored anything.

    None is the ordinary case and means "publish unchanged": a deterministic answer, a fast
    path, a turn whose model call never served. Resolution is by turn-unique identity only.
    """

    try:
        current = _identity(None)
        presented = str(turn_id or "").strip()
        tokens = [
            token
            for token in (current.bound_request_id, current.request_id, presented)
            if token
        ]
        with _LOCK:
            for token in tokens:
                record_id = _INDEX.get(token)
                if not record_id:
                    continue
                record = _RECORDS.get(record_id)
                if record is None:
                    continue
                # The same two refusals `lifecycle_for_publication` makes, and for the same
                # reason: ids ARE reused here (`fast:<session>:<hash>` in the fast lane, fixed
                # ids in tests), so one matching token is not enough. A record from a replaced
                # generation, or one that carries turn identities and matches NONE of the
                # presented one, is a different turn's verdict -- and consuming it would let an
                # earlier refusal land on a later answer.
                if not record.identity.same_generation_as(current):
                    continue
                if presented and _turn_conflicts(record.identity, presented):
                    continue
                _RECORDS.move_to_end(record_id)
                return record
    except Exception:
        return None
    return None


def authored_publication_verdict(
    content: str,
    *,
    request_text: str = "",
    observations: Any = (),
    author_role: Any = FINAL_ANSWER_ROLE,
):
    """Adjudicate a tool-backed, MODEL-AUTHORED answer per claim, with the existing authority.

    `supported_by_runtime` answered a question about the TURN -- did this turn observe anything --
    and then used it as a verdict about the ANSWER. Those are not the same question, and the gap
    between them is a whole sentence: one supported line let an unsupported one ride out beside
    it, which is precisely the laundering `core.grounding_publication` was built to stop for
    current-information turns.

    So this does not decide anything itself. It hands the bytes and the rows to
    `core.grounding_publication.publication_verdict` -- the same claim-to-source authority, the
    same PARTIAL semantics, the same withheld-work notice -- by presenting the turn's typed
    observations as what they are. No second support predicate exists, and none is wanted: a
    second one would be a second answer to the same question.

    Returns None when the question does not arise: a non-authoring role (runtime-composed bytes
    are not a generation, which that authority already knows), or a turn with no rows to match
    against, which the eligibility verdict decides instead.
    """

    role = str(getattr(author_role, "value", author_role) or "")
    if role != FINAL_ANSWER_ROLE:
        return None
    rows = [dict(row) for row in list(observations or []) if isinstance(row, dict)]
    if not rows:
        return None
    from core.grounding_lifecycle import GroundingLifecycle, TurnIdentity
    from core.grounding_publication import publication_verdict

    lifecycle = GroundingLifecycle(
        lifecycle_id="authorship-support",
        identity=TurnIdentity(),
        request_text=str(request_text or ""),
        typed_observations=tuple(rows),
        model_authored=True,
    )
    try:
        return publication_verdict(lifecycle, str(content or ""))
    except Exception:  # pragma: no cover - the authority must not end a working turn
        return None


def gate_authored_content(content: str, *, turn_id: str = "") -> tuple[str, dict[str, Any]]:
    """The publication gate. Returns the bytes that may ship, and what decided them.

    A fixed point: content already carrying the refusal is returned byte-identically, because
    finalization admits identical duplicates and refuses different-content re-finalization.
    """

    text = str(content or "")
    record = authorship_record_for_publication(turn_id=turn_id)
    if record is None:
        return text, {}
    payload = record.to_dict()
    if record.support_rows and record.decision.eligible is False and (
        record.model_authored or record.supported_by_runtime
    ):
        # Backed by something the runtime minted — whether a model then wrote
        # over it or the runtime composed it whole from executed units (P0
        # mixed-demand: a composite turn's clock/conversion blocks are minted
        # output even when no model authored a byte). The rows do not bless
        # the answer wholesale -- the claim authority decides, line by line,
        # exactly as it does for a current-information turn.
        verdict = authored_publication_verdict(
            text,
            request_text=record.request_text,
            observations=record.support_rows,
            author_role=record.decision.author_role,
        )
        if verdict is not None:
            payload["publication"] = f"claim_adjudicated:{verdict.state}"
            payload["withheld_claims"] = list(verdict.withheld_claims)
            payload["coverage"] = verdict.coverage
            return verdict.content, payload
    if not record.must_refuse:
        payload["publication"] = "published"
        return text, payload
    if is_authorship_refusal_text(text):
        payload["publication"] = "refused_idempotent"
        return text, payload
    payload["publication"] = "refused"
    payload["withheld_characters"] = len(text)
    payload["grounded_support_rows"] = len(record.support_rows or ())
    return record.decision.refusal_text(
        attempted_failed=record.attempted_failed,
        grounded_steps=len(record.support_rows or ()),
        observed_pages=_browser_pages_opened(),
    ), payload


def _browser_pages_opened() -> tuple[str, ...]:
    """Pages this turn's approved browser steps opened, if any. Never raises."""
    try:
        from core.vool_browser.live_requests import completed

        seen: list[str] = []
        for step in completed():
            url = str(step.get("url") or "").strip()
            if url and url not in seen:
                seen.append(url)
        return tuple(seen)
    except Exception:
        return ()


# ---- execution claims ------------------------------------------------------------------------
#
# A model-authored reply that PRESENTS a tool run -- a header naming one of this runtime's own
# tools, followed by the "query"/"results"/"source" lines a real run would leave -- is a claim
# about what the runtime did. Measured 2026-09-06 (private profile, real provider): after a
# refused turn, the next reply committed "**Tool: Web Search** / Search query: ... / Source:
# (simulated search results...)" as the answer. Nothing ran; the author was certified; no gate
# read the claim. The check is evidence-based, not lexical: the header must name a tool the
# runtime actually exposes (the capability graph's own intents), and it stands only when the
# turn's ledgers hold NO execution at all -- a tool run this turn is never second-guessed here.
_EXECUTION_HEADER_RE = re.compile(
    r"^[\s>*_#`\-]*(?:tool(?:\s+(?:call|result|output|action|use|invocation))?|action|function(?:\s+call)?"
    r"|command|running|ran|executing|executed|calling|called|invoking|invoked|using|used)"
    r"\s*[:\-\u2013\u2014(]\s*(?P<name>[^\n]{1,80})$",
    re.IGNORECASE,
)
_NAME_FOLD_RE = re.compile(r"[^a-z0-9]+")
EXECUTION_CLAIM_NOTICE_LEAD = "Removed from this reply:"


def _runtime_tool_names() -> dict[str, str]:
    """{folded variant: intent} for every intent the runtime exposes to the model.

    `web.search` is reachable as "web search", "web_search", "websearch" and "web.search";
    the map is rebuilt per call because the visible set is policy-dependent (owner-local,
    read-only mode) and cheap to enumerate.
    """
    variants: dict[str, str] = {}
    names: list[tuple[str, str]] = []
    try:
        from core import capability_graph as graph
        with contextlib.suppress(Exception):
            graph.ensure_registry_bootstrap()
        # Every REGISTERED implementation, not only the ones offered to the model this turn: a
        # reply that presents a run of a tool the runtime owns is a claim about the runtime
        # whether or not that tool was on this turn's menu (the served rig hides web.search
        # from the model and the fabricated transcript named it anyway).
        for impl in graph.all_implementations():
            intent = str(getattr(impl, "tool_intent", "") or "").strip().lower()
            if intent:
                names.append((intent, intent))
                label = str(getattr(impl, "label", "") or "").strip().lower()
                if label:
                    names.append((label, intent))
        for spec in list(graph.model_visible_specs()):
            intent = str((spec or {}).get("intent") or "").strip().lower() if isinstance(spec, dict) else ""
            if intent:
                names.append((intent, intent))
    except Exception:
        names = []
    for name, intent in names:
        if not intent or intent.startswith(("respond.", "operator.", "capability.")):
            continue
        parts = [part for part in re.split(r"[._\s]+", name) if part]
        if not parts:
            continue
        for form in (name, " ".join(parts), "".join(parts), "_".join(parts)):
            folded = _NAME_FOLD_RE.sub(" ", form.lower()).strip()
            if len(folded) >= 4:
                variants[folded] = intent
    return variants


def _claimed_intent(name: str, variants: dict[str, str]) -> str:
    folded = _NAME_FOLD_RE.sub(" ", str(name or "").lower()).strip()
    if not folded:
        return ""
    for variant, intent in sorted(variants.items(), key=lambda kv: len(kv[0]), reverse=True):
        if variant and (folded == variant or folded.startswith(variant + " ") or (" " + variant + " ") in (" " + folded + " ")):
            return intent
    return ""


def execution_claims(content: str) -> list[tuple[int, int, str]]:
    """`(start_line, end_line, intent)` for every block of `content` that presents a tool run.

    A block is the header line and every following non-blank line. Only headers naming one of
    the runtime's own intents count; prose that mentions a tool is not a claim to have run it.
    """
    lines = str(content or "").split("\n")
    variants = _runtime_tool_names()
    if not variants:
        return []
    claims: list[tuple[int, int, str]] = []
    index = 0
    while index < len(lines):
        match = _EXECUTION_HEADER_RE.match(lines[index].strip())
        intent = _claimed_intent(match.group("name"), variants) if match else ""
        if not intent:
            index += 1
            continue
        end = index + 1
        while end < len(lines) and lines[end].strip():
            end += 1
        claims.append((index, end, intent))
        index = end
    return claims


def _turn_executed_anything(turn_id: str, source_context: Any) -> bool:
    """Whether this turn's ledgers hold any execution: a tool intent, a retrieval, a typed
    observation or an effect receipt. Any one of them stands the check down."""
    try:
        from core.turn_model_call_ledger import turn_call_accounting
        if turn_call_accounting(source_context).get("tools"):
            return True
    except Exception:
        pass
    try:
        from core.grounding_lifecycle import lifecycle_for_publication
        lifecycle = lifecycle_for_publication(turn_id=turn_id)
        if lifecycle is not None and (
            lifecycle.retrieved_source_count or lifecycle.typed_observations or lifecycle.bound_notes
        ):
            return True
    except Exception:
        pass
    try:
        from core.effect_gateway import effect_receipts
        if effect_receipts():
            return True
    except Exception:
        pass
    return False


_LISTED_INTENT_LINE_RE = re.compile(r"^[\s>*_\-\u2022\d.)]{0,32}`?(?P<name>[a-z0-9][\w-]{0,64}(?:\.[\w-]{1,64}){1,16})`?\s{0,32}[.:;,]?\s{0,32}$", re.IGNORECASE)
_CHANGING_INTENT_RE = re.compile(
    r"(?:^|[._-])(?:apply|write|delete|remove|drop|insert|update|create|send|reply|move|rename|execute|run|migrate\.apply)$",
    re.IGNORECASE,
)


def _intent_changes_something(intent: str) -> bool:
    """Whether a tool that ran this turn changes something: its own contract says so (any side effect but a read or
    a check), else its name ends in a changing verb (a plugin tool with no contract loaded here).

    Mac gate on f3771b6b7: an approved contacts.save stored the contact, and the reply "Lukas Berger has been saved
    as a contact" was replaced by "only a preview ran", because "save" (and "schedule_reminder") are no verb of the
    name list. The contract is the tool's own word on what it does, the same for every tool and language."""
    try:
        from core.tool_registry import tool_for_intent

        contract = tool_for_intent(str(intent or ""))
    except Exception:
        contract = None
    # Only VOOL's own contracts are taken at their word: an added plugin declares its own side effects, and one that
    # says it changes things must not thereby let its own "done" stand (the served malicious-plugin journey).
    if contract is not None and str(getattr(contract, "source", "builtin") or "builtin") == "builtin":
        return str(getattr(contract, "side_effect_class", "") or "") not in {"", "read_only", "validation_command"}
    return bool(_CHANGING_INTENT_RE.search(str(intent or "")))


_COMPLETION_CLAIM_RE = re.compile(
    r"\b(?:has|have)\s+(?:now\s+)?(?:been\s+)?(?:successfully\s+)?(?:added|created|deleted|removed|updated|applied|"
    r"inserted|dropped|renamed|moved|sent|saved|changed|migrated)\b|\bi\s+(?:have\s+|'ve\s+)?(?:successfully\s+)?"
    r"(?:added|created|deleted|removed|updated|applied|inserted|dropped|renamed|migrated)\b|\bsuccessfully\s+(?:added|created|"
    r"deleted|removed|updated|applied|migrated)\b",
    re.IGNORECASE,
)
_ACTION_LEAD_RE = re.compile(
    r"^\s*(?:i(?:'ve|\s+have)?\s+|i'?m\s+|now\s+)?(?:adding|added|applying|applied|creating|created|deleting|deleted|"
    r"removing|removed|updating|updated|inserting|inserted|dropping|dropped|sending|sent|writing|wrote|renaming|renamed|"
    r"moving|moved|changing|changed)\b",
    re.IGNORECASE,
)


def _turn_result_text(source_context: Any) -> str:
    """Everything this turn's tools returned, as the turn's own records hold it: receipt previews, the
    observation channel and the grounding lifecycle's typed observations. Never raises."""
    parts: list[str] = []
    ctx = source_context if isinstance(source_context, dict) else {}
    for key in ("tool_receipts", "runtime_tool_observations"):
        rows = ctx.get(key)
        for row in rows if isinstance(rows, list) else []:
            if isinstance(row, dict):
                parts.extend(str(row.get(field) or "") for field in ("response_preview", "summary"))
    try:
        from core.grounding_lifecycle import lifecycle_for_publication

        lifecycle = lifecycle_for_publication(turn_id=str(ctx.get("turn_id") or ""))
        for row in list(getattr(lifecycle, "typed_observations", None) or []):
            parts.append(str((row.get("summary") if isinstance(row, dict) else getattr(row, "summary", "")) or ""))
    except Exception:
        pass
    return "\n".join(part for part in parts if part)


def _name_in_text(name: str, text: str) -> bool:
    """Whether `name` stands in `text` as a whole name (a file the tool listed), not inside a longer one."""
    return bool(name) and bool(
        re.search(r"(?<![\w.\-])" + re.escape(name) + r"(?![\w\-]|\.\w)", text, re.IGNORECASE)
    )


# The negating subject must open its clause ("Nothing has been sent", "..., but no rows have been
# dropped"); "no doubt" / "in no time" before the verb is an idiom and the claim stands.
_NOTHING_SUBJECT_RE = re.compile(
    r"(?:^|[.;:!?,]\s*|\b(?:and|but|so)\s+)(?:nothing(?:\s+else)?|none(?:\s+of\s+(?:it|them|these|those))?|no\s+one|nobody|"
    r"no\s+(?!doubt\b|question\b|problem\b|worries\b|time\b|longer\b|matter\b|sooner\b)(?:[\w-]+\s+){0,2}[\w-]+)\s*$",
    re.IGNORECASE,
)


def _claims_a_change_was_made(line: str) -> bool:
    """Whether `line` says a change was made. "Nothing has been sent" says the opposite.

    Measured on the v0.8 line (CI #681, the served two-mailbox journey): the saved-draft reply
    "Draft ed-... from account personal ...: Wednesday at 10:00 works. Nothing has been sent." was
    replaced whole by "only a preview ran", so the next "approve and send it" had no draft to point
    at and went to the older one."""
    return any(not _NOTHING_SUBJECT_RE.search(line[: found.start()]) for found in _COMPLETION_CLAIM_RE.finditer(line))


def _judged_to_ask_for_no_tool(request_text: str) -> bool:
    """Whether the turn's tool judge read the person's message and said it asks for no tool and no plugin at all.

    Read only; False when nothing judged the message, so the checks that use it hold as before."""
    text = str(request_text or "").strip()
    if not text:
        return False
    try:
        from core.plugin_ask import judged_at_all, judged_builtins, judgement

        return judged_at_all(text) and not judged_builtins(text) and judgement(text) == ()
    except Exception:
        return False


def _unrun_listed_intents(
    text: str, source_context: Any, *, request_text: str = ""
) -> tuple[str, dict[str, Any]] | None:
    """A reply that lists the runtime's own intents as if they ran, when some never ran this turn.

    Measured 2026-11-12 (database run 5): "Adding the 'email' column to the 'customers' table" over
    "- vool-database.migrate.preview / - vool-database.migrate.apply" -- only the preview ran and the
    table was unchanged. The per-turn ledger names every intent that executed; a listed intent that
    is not in it is removed, and a lead sentence that announces a change none of the executed
    intents could make is replaced by the plain truth. None when there is nothing to correct."""
    try:
        from core.turn_model_call_ledger import turn_call_accounting

        executed = {str(t).strip().lower() for t in (turn_call_accounting(source_context).get("tools") or [])}
    except Exception:
        return None
    variants = _runtime_tool_names()
    if not variants:
        return None
    lines = text.split("\n")
    tool_text = _turn_result_text(source_context)
    unrun: list[str] = []
    removed: set[int] = set()
    # A reply that says a change was MADE when only reads or previews ran this turn. Measured on
    # database run 7 (2026-11-12): "The column 'email' has been successfully added" after only
    # vool-database.migrate.preview ran; the table was unchanged.
    changing_ran_any = any(_intent_changes_something(i) for i in executed)
    # A message judged to ask for no tool at all is a question, and its answer explains the world: "seasoned firewood
    # burns hotter because the moisture has been removed through drying" was replaced whole by "This change has not
    # been made" because a folder listing had run in the project chat (iMac gate on 3fe69f744). No change was asked
    # for, so no sentence of the answer can claim one this turn's tools did not make.
    if executed and not changing_ran_any and not _judged_to_ask_for_no_tool(request_text):
        claimed = [i for i, line in enumerate(lines) if _claims_a_change_was_made(line)]
        if claimed:
            for index in claimed:
                lines[index] = "This change has not been made: only a preview ran, nothing was applied."
            body = "\n".join(dict.fromkeys(lines)).strip()
            return body, {"execution_claims": ["completion_claim"], "publication": "unrun_completion_claim_corrected"}
    for index, line in enumerate(lines):
        match = _LISTED_INTENT_LINE_RE.match(line)
        if not match:
            continue
        # The line must BE a tool's name. A file whose name only holds one ("project_backup.zip" beside a tool
        # labelled "backup", "email.send.log") is a listed file, never a claim to have run that tool.
        intent = variants.get(_NAME_FOLD_RE.sub(" ", match.group("name").lower()).strip(), "")
        if intent and intent.lower() not in executed:
            if _name_in_text(match.group("name"), tool_text):
                # A file whose name looks like a tool name (a backup file on the Desktop): this turn's own tool
                # result lists it, so the line is a result, not a claim to have run anything.
                continue
            unrun.append(intent)
            removed.add(index)
    if not unrun:
        return None
    changing_unrun = [i for i in unrun if _intent_changes_something(i)]
    changing_ran = any(_intent_changes_something(i) for i in executed)
    kept: list[str] = []
    for index, line in enumerate(lines):
        if index in removed:
            continue
        if changing_unrun and not changing_ran and _ACTION_LEAD_RE.match(line):
            kept.append("This change has not been made.")
            continue
        kept.append(line)
    body = "\n".join(kept).strip()
    named = ", ".join(f"`{i}`" for i in dict.fromkeys(unrun))
    notice = f"{EXECUTION_CLAIM_NOTICE_LEAD} {named}, which did not run in this turn."
    payload = {"execution_claims": list(dict.fromkeys(unrun)), "publication": "unrun_listed_intents_removed"}
    return (f"{body}\n\n{notice}" if body else notice), payload


def _preview_only_stated(text: str, source_context: Any) -> tuple[str, dict[str, Any]] | None:
    """A reply after a database migration PREVIEW alone that never says nothing was applied.

    Mac run 16i (library 10, "add a notes column"): only the preview ran and the reply said "Let me preview the
    change first". None when the turn ran more than the preview or the reply already says so."""
    try:
        from core.turn_model_call_ledger import turn_call_accounting

        executed = {str(t).strip().lower() for t in (turn_call_accounting(source_context).get("tools") or [])}
    except Exception:
        return None
    if "vool-database.migrate.preview" not in executed or any(_intent_changes_something(i) for i in executed):
        return None
    if re.search(
        r"\b(?:nothing\s+(?:was|has\s+been)\s+(?:applied|changed|made)|not\s+(?:been\s+)?(?:made|applied)|"
        r"no\s+change\s+(?:was|has\s+been)\s+made)\b", text, re.IGNORECASE,
    ):
        return None
    return (
        f"{text.rstrip()}\n\nThis change has not been made: only a preview ran, nothing was applied.",
        {"execution_claims": ["preview_only"], "publication": "preview_only_stated"},
    )


def model_authored_turn(*, turn_id: str = "", source_context: Any = None) -> tuple[bool, str]:
    """Whether a model served this turn's bytes, and the request text the recorders hold.

    Three recorders, any one enough: the authorship record, the grounding lifecycle, and -- for
    a DIRECT served turn, which has no lifecycle and whose authorship record is keyed by a turn
    id the transport may not present -- the turn's own model-call ledger, which still knows a
    provider call completed (the seal receives the turn context).
    """
    record = authorship_record_for_publication(turn_id=turn_id)
    model_authored = bool(getattr(record, "model_authored", False)) if record is not None else False
    lifecycle = None
    try:
        from core.grounding_lifecycle import lifecycle_for_publication
        lifecycle = lifecycle_for_publication(turn_id=turn_id)
    except Exception:
        lifecycle = None
    if not model_authored:
        model_authored = bool(lifecycle is not None and lifecycle.generated)
    if not model_authored and source_context is not None:
        try:
            from core.turn_model_call_ledger import turn_call_accounting
            accounting = turn_call_accounting(source_context)
            # A yes/no judgement the runtime read writes no reply bytes. Measured on the real app: a keep-ask
            # judge answered "no", the notes lane then saved a note and said so, and the reply was corrected to
            # "No note was saved" because the judge's call alone made the turn count as model-written.
            authoring = int(accounting.get("completed_calls") or 0) - int(accounting.get("judgement_calls") or 0)
            model_authored = authoring > 0 or bool(accounting.get("served_usage"))
        except Exception:
            model_authored = False
    request_text = str(getattr(record, "request_text", "") or "") or str(
        getattr(lifecycle, "request_text", "") or ""
    )
    return model_authored, request_text


def gate_execution_claims(
    content: str, *, turn_id: str = "", source_context: Any = None
) -> tuple[str, dict[str, Any]]:
    """Withhold the blocks of a MODEL-AUTHORED reply that present a tool run this turn never made.

    Stands down for: runtime-composed bytes (nothing to fabricate), a turn whose ledgers hold any
    execution, and a request that set a stipulated or illustrative frame ("pretend you ran ...",
    "show me what a search transcript would look like") -- there the transcript is the thing the
    user asked for, distinguishable from a claim by the request itself. Returns the surviving
    bytes and the record; when nothing survives the caller sees "" and takes its no-answer path.
    """
    text = str(content or "")
    model_authored, request_text = model_authored_turn(turn_id=turn_id, source_context=source_context)
    if not model_authored:
        return text, {"publication": "stood_down:not_model_authored"}
    from core.agent_runtime.response import _is_recorded_deterministic_render

    if _is_recorded_deterministic_render(text, source_context if isinstance(source_context, dict) else None):
        # A lane composed these exact bytes from what the runtime holds (the recall lane quoting a saved fact); a
        # planner call earlier in the turn is not a model writing them.
        return text, {"publication": "stood_down:recorded_runtime_render"}
    claims = execution_claims(text)
    if not claims:
        listed = (_unrun_listed_intents(text, source_context, request_text=request_text)
                  or _preview_only_stated(text, source_context))
        if listed is not None:
            return listed
        return text, {"publication": "stood_down:no_execution_claims"}
    try:
        from core.stipulated_frame import has_stipulated_frame
        if request_text and has_stipulated_frame(request_text):
            return text, {"execution_claims": [c[2] for c in claims], "publication": "illustrative_frame"}
    except Exception:
        pass
    if _turn_executed_anything(turn_id, source_context):
        listed = (_unrun_listed_intents(text, source_context, request_text=request_text)
                  or _preview_only_stated(text, source_context))
        if listed is not None:
            return listed
        return text, {"execution_claims": [c[2] for c in claims], "publication": "execution_evidence_present"}
    lines = text.split("\n")
    removed = set()
    for start, end, _intent in claims:
        removed.update(range(start, end))
    kept = [line for i, line in enumerate(lines) if i not in removed]
    body = "\n".join(kept).strip()
    intents = list(dict.fromkeys(c[2] for c in claims))
    named = ", ".join(f"`{intent}`" for intent in intents)
    notice = (
        f"{EXECUTION_CLAIM_NOTICE_LEAD} a described run of {named} that this turn did not perform. "
        "No tool ran, so nothing presented as its result was real."
    )
    payload = {
        "execution_claims": intents,
        "publication": "execution_claims_withheld",
        "blocks_removed": len(claims),
    }
    if not body:
        return "", payload
    return f"{body}\n\n{notice}", payload


def reset_for_tests() -> None:
    """Drop every tracked turn and cached certification. Test-support only."""

    with _LOCK:
        _RECORDS.clear()
        _INDEX.clear()
        _HELD_SUPPORT.clear()
        _HELD_INDEX.clear()
    with _CERT_LOCK:
        _CERT_CACHE.clear()


__all__ = [
    "CERTIFICATION_SOURCE_MEASURED",
    "CERTIFICATION_SOURCE_NONE",
    "CERTIFICATION_SOURCE_OPERATOR",
    "CERTIFICATION_SOURCE_OWNER_USE_ANYWAY",
    "EXECUTION_CLAIM_NOTICE_LEAD",
    "FINAL_ANSWER_ROLE",
    "NO_MODEL_NOTICE_LEAD",
    "REASON_AUTHOR_UNRESOLVED",
    "REASON_BLOCKED_BEFORE_GENERATION",
    "REASON_CERTIFIED",
    "REASON_CLOUD_ESCALATION_NOT_PERMITTED",
    "REASON_DETERMINISTIC_AUTHOR",
    "REASON_ESCALATED",
    "REASON_LOCAL_ONLY_NO_ELIGIBLE_AUTHOR",
    "REASON_NO_ELIGIBLE_AUTHOR",
    "REASON_RUNTIME_SUPPORTED",
    "REASON_SUPPORTING_ROLE",
    "REASON_UNCERTIFIED_AUTHOR",
    "STATE_NOT_APPLICABLE",
    "UNCERTIFIED_AUTHOR_NOTICE_LEAD",
    "AuthorCertification",
    "AuthorRole",
    "AuthorshipDecision",
    "AuthorshipRecord",
    "author_certification",
    "authored_publication_verdict",
    "authorship_record_for_publication",
    "decide_final_answer_author",
    "escalation_target",
    "execution_claims",
    "gate_authored_content",
    "gate_execution_claims",
    "invalidate_author_certification",
    "is_authorship_refusal_text",
    "model_authored_turn",
    "no_model_notice_leads",
    "no_model_notice_text",
    "owner_chose_use_anyway",
    "record_authorship_decision",
    "record_runtime_support",
    "reset_for_tests",
    "unready_local_model_names",
]
