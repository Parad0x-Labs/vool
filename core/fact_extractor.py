from __future__ import annotations

import contextlib
import hashlib
import json
import re
import threading
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

import requests

from core.disclosure.direct import received_headers, request_options
from core.provider_invocation_gateway import (
    seal_direct_provider_invocation,
)
from core.typo_fold import near_miss
from core.vool_memory import VoolMemory, _learned_clauses, _learned_words

FactAction = Literal["ADD", "UPDATE", "DELETE", "NOOP"]

FACT_EXTRACT_SYSTEM = """You are a local memory extraction agent. Given a conversation excerpt,
extract stable facts about the user, projects, preferences, and constraints. Return JSON only.

Output format (the angle-bracket strings are placeholders describing what goes there --
never output the placeholders and never copy them literally):
{
  "facts": [
    {"action": "ADD", "block": "user_profile", "content": "<a fact the user explicitly stated about themselves>", "turns": [<the turn number it came from>]},
    {"action": "UPDATE", "block": "preferences", "old": "<the currently stored value>", "new": "<the corrected value>", "turns": [<the turn number it came from>]},
    {"action": "DELETE", "block": "project_context", "content": "<the outdated fact to remove>"},
    {"action": "NOOP"}
  ]
}

Rules:
- Extract ONLY facts explicitly present in the Conversation. Never copy the placeholder examples above.
- Never invent or assume a name. Add a "Name: <name>" fact only if the user actually stated their own
  name in the conversation; otherwise do not add any name fact.
- Only extract facts that should survive restart.
- Do not extract one-off tasks, transient emotions, raw logs, file paths, or private internal paths.
- Do not extract secrets, keys, tokens, passwords, seed phrases, cookies, or credentials.
- Prefer NOOP when uncertain.
- Give each fact the numbers of the conversation turns it came from in "turns".
- Max 5 facts per call."""

FACT_EXTRACT_USER = """Conversation:
{conversation}

Extract stable persistent facts. JSON only."""

ALLOWED_BLOCKS = {
    "user_profile",
    "project_context",
    "preferences",
    "constraints",
    "recent_context",
}
_SINGLETON_LABELS_BY_BLOCK = {
    "user_profile": ("Name",),
    "preferences": ("Answer style", "Response style", "Preferred answer style"),
    "project_context": ("Active project codename", "Project codename"),
}

_SECRET_PATTERNS = [
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"),
    re.compile(r"\b(?:api[_-]?key|token|secret|password|passwd|pwd)\b\s*[:=]\s*\S+", re.IGNORECASE),
    re.compile(r"\b(?:seed phrase|mnemonic|private key)\b", re.IGNORECASE),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"/Users/[^\\s]+"),
    re.compile(r"/home/\S+"),   # Linux user home — was unscrubbed while macOS /Users was
    re.compile(r"/root/\S+"),   # Linux root home
]
_NAME_PATTERNS = [
    re.compile(r"\bmy name is\s+([a-z0-9][a-z0-9 _'-]{1,48}?)(?=\.|,|\n|\s+and\b|\s+but\b|$)", re.IGNORECASE),
    re.compile(r"\bcall me\s+([a-z0-9][a-z0-9 _'-]{1,48}?)(?=\.|,|\n|\s+and\b|\s+but\b|$)", re.IGNORECASE),
    re.compile(r"\bi go by\s+([a-z0-9][a-z0-9 _'-]{1,48}?)(?=\.|,|\n|\s+and\b|\s+but\b|$)", re.IGNORECASE),
]
_ANSWER_STYLE_PATTERNS = [
    re.compile(r"\b(?:my )?(?:answer-style|answer style|response style)\s+preference\s+is\s+([^.\n]{3,120})", re.IGNORECASE),
    re.compile(r"\bi prefer\s+([^.\n]{3,120}?)\s+(?:answers|responses|replies)\b", re.IGNORECASE),
    re.compile(r"\b(?:keep|make)\s+(?:answers|responses|replies)\s+([^.\n]{3,120})", re.IGNORECASE),
]
_PROJECT_CODENAME_PATTERNS = [
    re.compile(r"\b(?:my )?(?:active )?project codename is\s+([A-Z0-9][A-Z0-9_-]{2,80})\b", re.IGNORECASE),
    re.compile(r"\b(?:my )?preferred project codename is\s+([A-Z0-9][A-Z0-9_-]{2,80})\b", re.IGNORECASE),
]

# Standing directions the user gives ("from now on ...", "always ...", "never ...", "avoid ...").
# High-precision on purpose: anchored to directive lead-ins + an action verb so an ordinary
# "I always struggle with regex" or a question never becomes a standing rule. These land in the
# preferences/constraints blocks, which are injected as DEFAULTS on every turn (see
# core.memory_prompt_builder), and a contrary current message overrides them.
_STANDING_ACTION = (
    "use|reply|respond|answer|write|keep|make|format|call|address|sign|end|start|"
    "include|add|give|speak|talk|structure|explain|show|list|summar|phrase|word|"
    "mention|apolog|disclose|repeat|capitali[sz]e"
)
# Prohibitions exclude the transient content-avoidance verb "mention": "do not mention <X>" is a
# per-conversation constraint (handled live per-turn by term avoidance in core.web0_project_grounding),
# NOT a durable global rule. Capturing it as a standing constraint let a fresh session recall
# "private keys" as a forbidden phrase carried over from an unrelated earlier test session.
_PROHIBITION_ACTION = (
    "use|reply|respond|answer|write|keep|make|format|call|address|sign|end|start|"
    "include|add|give|speak|talk|structure|explain|show|list|summar|phrase|word|"
    "apolog|disclose|repeat|capitali[sz]e"
)
# "avoid mentioning/referencing/discussing <X>" is the same transient content-avoidance class and
# must not become a durable constraint either.
_TRANSIENT_AVOIDANCE_LEAD = re.compile(
    r"^\s*(?:mention|mentioning|say|saying|reference|referencing|bring(?:ing)?\s+up|"
    r"talk(?:ing)?\s+about|discuss(?:ing)?)\b",
    re.IGNORECASE,
)
# A whole content-avoidance directive ("do not mention X", "avoid mentioning X", "never mention X").
# Used to reject such directives on the LLM-JSON extraction path too, since the tiny model otherwise
# turns a per-conversation "do not mention private keys" into a durable global constraint.
_CONTENT_AVOIDANCE_CONSTRAINT_RE = re.compile(
    r"\b(?:do not|don't|dont|never|avoid|not|please\s+(?:do\s+not|don't))\s+"
    r"(?:ever\s+)?(?:mention|mentioning|say|saying|reference|referencing|bring(?:ing)?\s+up|"
    r"talk(?:ing)?\s+about|discuss(?:ing)?)\b",
    re.IGNORECASE,
)


def _is_transient_content_avoidance(content: str) -> bool:
    return bool(_CONTENT_AVOIDANCE_CONSTRAINT_RE.search(str(content or "")))
# Capture the directive clause but STOP at a sentence/list boundary (period, comma, semicolon,
# newline, or a following " and ") so chained directions become separate clean rules instead of
# one greedy blob that runs across sentences.
_CLAUSE = r"(?:(?!\s+and\b)[^.,;\n]){0,120}"
_FROM_NOW_ON_RE = re.compile(
    r"\b(?:from now on|going forward|in (?:the )?future|from here on(?: out)?|henceforth)\b[,:]?\s+(" + _CLAUSE + r")",
    re.IGNORECASE,
)
_ALWAYS_RE = re.compile(rf"\b(?:please\s+)?always\s+((?:{_STANDING_ACTION})\b{_CLAUSE})", re.IGNORECASE)
_NEVER_RE = re.compile(rf"\b(?:never|don't|do not|dont)\s+(?:ever\s+)?((?:{_PROHIBITION_ACTION})\b{_CLAUSE})", re.IGNORECASE)
_AVOID_RE = re.compile(r"\bavoid\s+(" + _CLAUSE + r")", re.IGNORECASE)
_PROHIBITION_LEAD = re.compile(r"^\s*(?:never|don't|do not|dont|no\b|avoid|stop)\b", re.IGNORECASE)


@dataclass(frozen=True)
class ExtractedFact:
    action: FactAction
    block: str = ""
    content: str = ""
    old: str = ""
    new: str = ""
    #: The conversation turns the model says the fact came from (numbered as in the conversation it read).
    turns: tuple[int, ...] = ()


_NAME_FACT_RE = re.compile(r"^\s*name\s*[:=]\s*(.+)$", re.IGNORECASE)


#: An angle-bracketed span: the shape of the extraction prompt's format placeholders ("<a fact the user explicitly
#: stated about themselves>", "<name>"). Measured on 58f60bbf3 (blind audit, local qwen3:8b, a Lithuanian chat): the
#: model copied them into user_profile and project_context, alone and in front of the assistant's own greeting.
_BRACKETED_SPAN_RE = re.compile(r"<([^<>\n]{1,160})>")


def _fact_value(fact: ExtractedFact) -> str:
    """The words a fact would write: an ADD's content, an UPDATE's new value."""
    return str(fact.new if fact.action == "UPDATE" else fact.content or "")


def _copies_a_placeholder(fact: ExtractedFact, user_text: str) -> bool:
    """Whether a fact holds a bracketed span the person never typed: a template placeholder, not something said."""
    said = " ".join(str(user_text or "").split()).casefold()
    return any(" ".join(span.split()).casefold() not in said
               for span in _BRACKETED_SPAN_RE.findall(_fact_value(fact)))


def _fact_grounded(fact: ExtractedFact, user_text: str) -> bool:
    """Reject an LLM-invented user name, and any name that contradicts the authoritative user_address.

    The extraction prompt's format example once used the literal "Name: Loop", and the tiny model
    copied it into essentially every user's profile. Keep an ADD user_profile name fact only when the
    name value actually appears in the user's own messages; every other fact passes through unchanged.

    Additionally, `user_address` ("call me X") is the single authoritative identity fact. When it is
    set, only a matching Name is admitted -- an explicit "call me LOOP" wins over any harvested or
    model-invented "Rick", so a contradiction can never be persisted as memory. Changing the name is
    done by updating user_address, not by letting a stray mention create a competing profile Name.
    """
    if fact.action not in {"ADD", "UPDATE"}:
        return True
    if _copies_a_placeholder(fact, user_text):
        return False
    # A name line is the profile's in EVERY block and for an UPDATE too: on 58f60bbf3 "Name: <name>" and "Name:
    # Įrašyk" (the Lithuanian verb "write down" from the person's own "Įrašyk ...") reached project_context, where
    # this check never looked.
    match = _NAME_FACT_RE.match(_fact_value(fact))
    if not match:
        return True
    name = match.group(1).strip().strip(".\"'` ")
    if not name:
        return False
    try:
        from core.user_preferences import user_address

        authoritative = user_address()
    except Exception:
        authoritative = ""
    # The Operator Profile is the ONE name authority. A harvested "Name:" line is admitted only
    # when it AGREES with the profile; with no profile name it is refused outright -- the name the
    # user states in chat becomes a profile candidate they confirm, never a memory block written
    # behind their back (that block leaked a chat-only name into every chat's recall).
    if authoritative:
        return name.lower() == authoritative.lower()
    return False


def _folded_words(text: str) -> set[str]:
    """Content words with accents taken off ("žalia" and "zalia" are one word as people type them)."""
    import unicodedata

    plain = "".join(ch for ch in unicodedata.normalize("NFKD", str(text or "")) if not unicodedata.combining(ch))
    return _learned_words(plain)


def _same_word(word: str, other: str) -> bool:
    """One word as people type it: the same, one typo apart, or two forms of one stem (a shared start that leaves at
    most two letters of the shorter word: "palapine" / "palapines", "remember" / "remembered")."""
    if word == other:
        return True
    if min(len(word), len(other)) >= 4 and near_miss(word, other):
        return True
    shorter = min(len(word), len(other))
    if shorter < 5 or abs(len(word) - len(other)) > 3:
        return False
    stem = 0
    for left, right in zip(word, other, strict=False):
        if left != right:
            break
        stem += 1
    return stem >= shorter - 2


def _fact_from_the_person(fact: ExtractedFact, user_text: str, assistant_text: str) -> bool:
    """Whether a fact the model extracted carries what the PERSON said, not what the assistant answered.

    The extractor reads both sides of the conversation (a "yes" means nothing without the question), and the model
    wrote the assistant's own words as the person's facts. Measured on 58f60bbf3 (blind audit, local qwen3:8b): the
    assistant's explanation of files and folders went to project_context and its greeting ("Sveikas! Galiu padėti
    ...") to user_profile, and both were then read back as things the person had said. A fact is refused when more
    of its content words come only from the assistant's turns than from the person's own; words from neither side (a
    fact written in another language than the chat) count for nothing either way. DELETE and NOOP write nothing new.
    """
    if fact.action not in {"ADD", "UPDATE"}:
        return True
    words = _folded_words(_fact_value(fact))
    if not words:
        return True
    said = _folded_words(user_text)
    answered = _folded_words(assistant_text)
    theirs = {word for word in words if any(_same_word(word, other) for other in said)}
    from_reply = {word for word in words - theirs if any(_same_word(word, other) for other in answered)}
    return not from_reply or len(theirs) > len(from_reply)


#: A number as people type it: digit runs joined by the marks they put between them ("+1 555 0163", "7:45", "1.500",
#: "12,5", "2026-11-27"). The runs are compared without the marks, so "555-0163" and "555 0163" are one number.
_NUMBER_SPAN_RE = re.compile(r"\d+(?:[ \t .,:/()+\-–]{1,3}\d+)*")


def _number_runs(text: str) -> list[list[str]]:
    return [re.findall(r"\d+", span) for span in _NUMBER_SPAN_RE.findall(str(text or ""))]


def _numbers_as_typed(fact: ExtractedFact, user_text: str) -> bool:
    """Whether every number a fact writes is one the person typed, digit for digit.

    Measured on 02ff11496 (fresh audit, local qwen3:8b): a contact saved as "+1 555 0163" was learned as "Tel. +1 553
    0163", and "+1 555 0185" was learned twice, once with 553; the recall then read both numbers back. A model that
    copies a number can change a digit in any language, and the person's own words are the only check that holds: a
    number in the fact must be the digits of whole runs, next to each other, of one number the person typed (leading
    zeros aside, so "07:45" is "7:45"). A fact with a number the person never typed (a date the model worked out, a
    digit it changed) is not written. DELETE and NOOP write nothing new."""
    if fact.action not in {"ADD", "UPDATE"}:
        return True
    typed: set[str] = set()
    for runs in _number_runs(user_text):
        for start in range(len(runs)):
            for end in range(start + 1, len(runs) + 1):
                typed.add("".join(runs[start:end]).lstrip("0") or "0")
    return all(("".join(runs).lstrip("0") or "0") in typed for runs in _number_runs(_fact_value(fact)))


def _said_as_a_tool_order(sources: list[str], turns: dict[int, str]) -> bool:
    """Whether every turn a fact came from was judged an order for one of VOOL's own tools (set a reminder, save a
    contact, write a note ...): that tool's own store holds what was asked, and a learned line beside it is a second
    copy that can disagree with it.

    Measured on 02ff11496 (fresh audit): "Erinnere mich jeden Montag um 18 Uhr ..." failed to set a reminder and was
    learned anyway as "Erinnerung: Mülltonne rausstellen jeden Montag um 18 Uhr", and a contact save was learned as a
    "Kontakt:" line; "Welche Erinnerungen habe ich?" was then answered from those lines with a reminder that did not
    exist. The turn's judge read those messages in their own language; with no judgement of a turn, its facts are
    learned as before."""
    from core.plugin_ask import judged_tool_ask

    if not sources:
        return False
    for source in sources:
        clause = " ".join(str(source or "").split()).casefold()
        holding = [text for text in turns.values() if clause and clause in " ".join(str(text).split()).casefold()]
        if not holding or not any(judged_tool_ask(text) for text in holding):
            return False
    return True


#: How many background extractions may be in flight at once. Each one owns a socket for its
#: `/api/chat` POST and a thread-local SQLite connection for the memory write, so this number IS
#: the descriptor ceiling this module can reach. It is deliberately small: extraction is background
#: enrichment, never on the answer path, and a saturated bound coalesces rather than queues.
_MAX_CONCURRENT_EXTRACTIONS = 2
_EXTRACTION_SLOTS = threading.BoundedSemaphore(_MAX_CONCURRENT_EXTRACTIONS)



def _direct_lane_runner_options(model_tag: str) -> dict[str, int]:
    """Sized context and runner keys for a lane that posts straight to Ollama.

    The same keys the provider adapter sends for the helper model, so this lane and the other
    helper calls in a turn share ONE Ollama runner (see
    `core.runtime_provider_defaults.ollama_direct_runner_options`).
    """

    from core.runtime_provider_defaults import ollama_direct_runner_options

    return ollama_direct_runner_options(str(model_tag or ""), bundle_role="lightweight_utility")


class FactExtractor:
    """Mem0-style post-turn extractor that updates local memory without blocking inference."""

    def __init__(
        self,
        memory: VoolMemory,
        ollama_url: str | None = None,
        model: str = "qwen3:0.6b",
        model_client: Callable[[str], str] | None = None,
        close_memory_on_finish: bool = False,
        session_id: str = "",
        project_id: str = "",
    ) -> None:
        self._memory = memory
        from core.ollama_endpoint import ollama_base_url

        # The runtime's ONE Ollama resolution: a literal default here reached the operator's real
        # Ollama from an isolated daemon whose environment pointed everywhere else (2026-09-07).
        self._ollama_url = str(ollama_url or ollama_base_url()).rstrip("/")
        self._model = str(model or "qwen3:0.6b").strip() or "qwen3:0.6b"
        self._model_client = model_client
        self._close_memory_on_finish = bool(close_memory_on_finish)
        self._session_id = str(session_id or "").strip()
        self._project_id = str(project_id or "").strip()

    def trigger_async(self, messages: list[dict]) -> threading.Thread | None:
        """Start one bounded background extraction, or coalesce into the ones already running.

        This used to spawn an unbounded thread per invocation. Each one holds a socket for the
        length of its `/api/chat` POST and a thread-local SQLite connection for the memory write,
        so the in-flight COUNT is what consumes descriptors -- not any failure to clean up. The
        30s request timeout bounds each thread's lifetime but says nothing about how many exist,
        and turns arrive far faster than 30s whenever the model endpoint is slow, unreachable, or
        absent (measured: 36 threads simultaneously blocked in `_read_status`, ~5 descriptors each,
        exhausting a 256-descriptor limit).

        Extraction is best-effort enrichment of a conversation that only grows, so when the bound
        is already saturated the honest behaviour is to coalesce: skip this round and let the next
        turn extract from the fuller transcript. That keeps the resource ceiling flat instead of
        trading it for a queue that grows without limit.
        """

        if not _EXTRACTION_SLOTS.acquire(blocking=False):
            return None
        try:
            thread = threading.Thread(
                target=self._run_bounded,
                args=(messages,),
                daemon=True,
                name="vool-fact-extractor",
            )
            thread.start()
        except BaseException:
            _EXTRACTION_SLOTS.release()
            raise
        return thread

    def _run_bounded(self, messages: list[dict]) -> None:
        """Own this thread's resources for exactly as long as this thread lives."""

        try:
            self._run_safely(messages)
        finally:
            # This thread opened its own thread-local SQLite connection for the memory write (see
            # `storage.db.get_connection`, which caches per thread). Nothing else can be holding
            # it, so releasing it here is safe and is the only boundary that exists -- the thread
            # is about to disappear and would otherwise strand the DB and its WAL descriptor.
            with contextlib.suppress(Exception):
                from storage.db import reset_default_connection

                reset_default_connection()
            _EXTRACTION_SLOTS.release()

    def run_sync(self, messages: list[dict]) -> list[ExtractedFact]:
        return self._run(messages)

    def _run_safely(self, messages: list[dict]) -> None:
        try:
            self._run(messages)
        except Exception:
            return
        finally:
            if self._close_memory_on_finish:
                with contextlib.suppress(Exception):
                    self._memory.close()

    def _run(self, messages: list[dict]) -> list[ExtractedFact]:
        conversation_text = self._format_conversation(messages)
        if not conversation_text:
            return []
        raw = self._call_model(conversation_text)
        # Deterministic self-disclosed facts must win the small write budget.
        # The tiny extractor is useful, but noisy output cannot be allowed to
        # crowd out explicit profile/preferences/project declarations. Its facts
        # are also grounded against the user's own text so a copied "Name: ..."
        # example (or any invented name) never reaches the profile.
        user_text = self._user_text(messages)
        assistant_text = self._user_text(messages, role="assistant")
        # The tiny LLM extractor otherwise turns a per-conversation "do not mention private keys" into
        # a durable global constraint that contaminates unrelated future sessions. The rule-based path
        # already excludes bare content-avoidance; drop it from the LLM path too (explicit "from now
        # on ..." directives still persist via _rule_based_facts).
        llm_facts = [
            fact
            for fact in self._parse_facts(raw)
            if _fact_grounded(fact, user_text)
            and _fact_from_the_person(fact, user_text, assistant_text)
            and _numbers_as_typed(fact, user_text)
            and not (fact.block == "constraints" and _is_transient_content_avoidance(fact.content))
        ]
        facts = _merge_facts([*_rule_based_facts(conversation_text), *llm_facts])
        applied: list[ExtractedFact] = []
        if not facts:
            return applied
        from core.memory import revocation
        from core.memory.carriers import carries

        # The extraction runs long after its turn (a quiet window, then a slow model call): measured on the
        # v0.8 package smoke, a forget completed while the model was still answering, and the model's
        # paraphrase ("Sister Ilona's favorite tree: silver birch") carried none of the forgotten words, so
        # the fenced block write let it through. Each fact's own source decides: a fact learned from words this
        # chat has since forgotten (a completed forget, or one still under way) is not written; facts learned
        # from other words are. The check and the writes hold the forget fence together, so a forget running
        # now finishes first and none can land between them.
        turns = _conversation_turns(messages)
        home = getattr(self._memory, "_authority_home", None)
        self._learned: list[tuple[str, str, str, str]] = []
        with revocation.fence_first(home):
            try:
                forgotten = revocation.revoked_tokens(self._session_id or None, home, owner_memory=self._memory)
            except Exception:
                return applied  # an unreadable forget record, or a forget not finished: learn nothing
            for fact in facts[:5]:
                sources = _fact_sources(fact, turns)
                if _said_as_a_tool_order(sources, turns):
                    continue
                if fact in llm_facts and _told_beside_an_ask(sources, turns):
                    continue
                if any(carries(source, token) or (len(_learned_words(source)) >= 2 and carries(token, source))
                       for source in sources for token in forgotten):
                    continue
                self._source = "\n".join(sources)
                try:
                    if self._apply(fact):
                        applied.append(fact)
                except RuntimeError:
                    continue  # the fenced write refused forgotten words in the fact itself
            # Where each learned line came from, so a later forget of its words removes it, reworded or not.
            record = getattr(self._memory, "learned_record", None)
            if self._learned and record is not None:
                record(session_id=self._session_id, items=self._learned)
        return applied

    def _format_conversation(self, messages: list[dict]) -> str:
        parts: list[str] = []
        for turn, role, raw in _numbered_messages(messages):
            content = _redact_sensitive_text(_message_content_text(raw))[:500].strip()
            if content:
                parts.append(f"turn {turn} {role}: {content}")
        return "\n".join(parts)

    def _user_text(self, messages: list[dict], *, role: str = "user") -> str:
        """Concatenated text of one side of the conversation the extractor reads (the person's by default), for
        grounding extracted facts against who said them."""
        parts: list[str] = []
        for msg in list(messages or [])[-20:]:
            if isinstance(msg, dict) and str(msg.get("role") or "").strip().lower() == role:
                parts.append(_message_content_text(msg.get("content", "")))
        return " ".join(part for part in parts if part).strip()

    def _call_model(self, conversation: str) -> str:
        if self._model_client is not None:
            return str(self._model_client(conversation) or "")
        if not self._local_endpoint_answers():
            # Nothing local runs here: posting would only reach a dead port on every turn. The
            # deterministic self-disclosed facts are extracted without the model.
            return ""
        from core.runtime_provider_defaults import ollama_direct_residency_fields

        payload = {
            "model": self._model,
            "messages": [
                {"role": "system", "content": FACT_EXTRACT_SYSTEM},
                {"role": "user", "content": FACT_EXTRACT_USER.format(conversation=conversation)},
            ],
            "stream": False,
            "think": False,
            # Sized: this lane posts straight to Ollama, so the adapter's num_ctx never reaches
            # it and the model loads at its NATIVE context. Its default model is qwen3:0.6b,
            # measured at 4.99 GiB unsized against 2.30 GiB at the adaptive default -- a 0.6B
            # model costing as much as a 7B. See core.intent_arbiter._arbiter_runner_options.
            # The runner keys come with the window: with `num_ctx` alone this lane named another
            # runner than the turn's other helper calls, and the helper reloaded twice a turn.
            "options": {
                "temperature": 0.1,
                "num_predict": 512,
                **_direct_lane_runner_options(self._model),
            },
            # The one residency every lane on a local model sends: with none, this call cut the model's 30-minute
            # residency to Ollama's 5-minute default.
            **ollama_direct_residency_fields(),
        }
        try:
            _disclosure_endpoint = f"{self._ollama_url}/api/chat"
            permit = seal_direct_provider_invocation(
                destination_url=_disclosure_endpoint,
                privacy_class='persistent-memory',
                provider_id="ollama:fact-extractor",
                model_id=self._model,
                operation="fact_extraction",
                payload=payload,
                request_id=(
                    "fact-extract-"
                    + hashlib.sha256(
                        conversation.encode("utf-8")
                    ).hexdigest()
                ),
                context_manifest={
                    "chat_id": self._session_id,
                    "project_id": self._project_id,
                    "capsule_version": "none",
                    "items_included": [],
                    "items_excluded": [],
                },
                max_output_tokens=512,
                header_names=("Content-Type",),
            )
            _disclosure_body = permit.consume()
            response = requests.post(
                _disclosure_endpoint,
                **request_options(_disclosure_body, _disclosure_endpoint),
                timeout=30.0,
            )
            received_headers(_disclosure_body)
            response.raise_for_status()
            data = response.json()
        except Exception:
            return ""
        return str(dict(data.get("message") or {}).get("content") or "")

    def _local_endpoint_answers(self) -> bool:
        """Whether this extractor's Ollama endpoint can run a model now. An explicitly different
        endpoint is the caller's choice and is tried as before."""
        try:
            from core.local_model_presence import _ollama_has_chat_model
            from core.ollama_endpoint import ollama_base_url

            if self._ollama_url != str(ollama_base_url()).rstrip("/"):
                return True
            # Probe this endpoint itself: another local lane answering (an LM Studio server, say)
            # does not make the runtime's Ollama answer.
            return _ollama_has_chat_model(self._ollama_url)
        except Exception:
            return False

    def _parse_facts(self, raw: str) -> list[ExtractedFact]:
        payload = _extract_json_object(raw)
        if not payload:
            return []
        facts: list[ExtractedFact] = []
        for item in list(payload.get("facts") or []):
            if not isinstance(item, dict):
                continue
            action = str(item.get("action") or "NOOP").strip().upper()
            if action not in {"ADD", "UPDATE", "DELETE", "NOOP"}:
                continue
            facts.append(
                ExtractedFact(
                    action=action,  # type: ignore[arg-type]
                    block=str(item.get("block") or "").strip().lower(),
                    content=str(item.get("content") or "").strip(),
                    old=str(item.get("old") or "").strip(),
                    new=str(item.get("new") or "").strip(),
                    turns=_cited_turns(item.get("turns", item.get("turn"))),
                )
            )
        return facts

    def _apply(self, fact: ExtractedFact) -> bool:
        if fact.action == "NOOP":
            return False
        if fact.block not in ALLOWED_BLOCKS:
            return False
        if fact.action in {"ADD", "UPDATE"} and _only_a_file_name(fact.new if fact.action == "UPDATE" else fact.content):
            # The rules say no file paths, and a file name alone tells nothing about the person: "plumber-notes.txt",
            # learned from "please create plumber-notes.txt saying ...", was the only held fact and was answered to
            # "which locker did I say I use at the gym?" as "You told me: plumber-notes.txt" (iMac gate on 174b25378).
            return False
        if fact.action == "ADD":
            content = _safe_memory_text(fact.content)
            if not content:
                return False
            existing = self._memory.block_read(fact.block) or ""
            if _memory_line_exists(existing, content):
                return False
            singleton_line = _existing_singleton_line(existing, block=fact.block, content=content)
            if singleton_line:
                changed = self._memory.block_replace(fact.block, singleton_line, content)
                if changed:
                    node = self._store_fact_node(content=f"{singleton_line} -> {content}", block=fact.block,
                                                 action="UPDATE")
                    self._learned_item(fact.block, content, node)
                return changed
            self._memory.block_append(fact.block, content)
            node = self._store_fact_node(content=content, block=fact.block, action=fact.action)
            self._learned_item(fact.block, content, node)
            return True
        if fact.action == "UPDATE":
            old = _safe_memory_text(fact.old)
            new = _safe_memory_text(fact.new)
            if not old or not new:
                return False
            changed = self._memory.block_replace(fact.block, old, new)
            if changed:
                node = self._store_fact_node(content=f"{old} -> {new}", block=fact.block, action=fact.action)
                self._learned_item(fact.block, new, node)
            return changed
        if fact.action == "DELETE":
            content = _safe_memory_text(fact.content)
            if not content:
                return False
            existing = self._memory.block_read(fact.block) or ""
            if content not in existing:
                return False
            updated = "\n".join(line for line in existing.replace(content, "").splitlines() if line.strip())
            self._memory.block_write(fact.block, updated)
            node = self._store_fact_node(content=f"Removed: {content}", block=fact.block, action=fact.action)
            self._learned_item(fact.block, "", node)
            return True
        return False

    def _learned_item(self, block: str, line: str, node_id: str) -> None:
        learned = getattr(self, "_learned", None)
        if learned is not None and (line or node_id):
            learned.append((block, line, node_id, getattr(self, "_source", "")))

    def _store_fact_node(self, *, content: str, block: str, action: str) -> str:
        if not self._session_id:
            # A node without an immutable chat namespace cannot safely
            # participate in semantic retrieval.
            return ""
        embedding = stable_text_embedding(content)
        related = [
            node.node_id
            for node, _ in self._memory.node_search(
                embedding,
                top_k=3,
                min_score=0.78,
                session_id=self._session_id,
            )
        ]
        session_scope = (
            "v2:"
            + hashlib.sha256(self._session_id.encode("utf-8")).hexdigest()
        )
        project_scope = (
            "v2:"
            + hashlib.sha256(self._project_id.encode("utf-8")).hexdigest()
            if self._project_id
            else ""
        )
        tags = [block, action.lower(), f"session:{session_scope}"]
        if project_scope:
            tags.append(f"project:{project_scope}")
        node = self._memory.node_store(
            content=content,
            keywords=_keywords_for_text(content),
            tags=tags,
            context_description=(
                f"{block}: {content}; session={session_scope}"
                + (
                    f"; project={project_scope}"
                    if project_scope
                    else ""
                )
            ),
            embedding=embedding,
            linked_node_ids=related,
            # A8 pass-002 lineage law: facts persisting conversation-derived
            # content stamp the governing A0 request truth when known, so
            # canonical erasure reaches them. Legacy shape ('') stays honest.
            lineage_request_id=self._current_lineage_request_id(),
        )
        return str(getattr(node, "node_id", "") or "")

    @staticmethod
    def _current_lineage_request_id() -> str:
        try:
            from core.semantic.semantic_admissions import current_request_id

            return str(current_request_id() or "").strip()
        except Exception:
            return ""


def stable_text_embedding(text: str, *, dimensions: int = 64) -> list[float]:
    vector = [0.0] * max(8, int(dimensions))
    for token in _keywords_for_text(text, limit=80):
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        index = int.from_bytes(digest[:2], "big") % len(vector)
        sign = 1.0 if digest[2] % 2 == 0 else -1.0
        vector[index] += sign
    magnitude = sum(value * value for value in vector) ** 0.5
    if not magnitude:
        return vector
    return [value / magnitude for value in vector]


def _extract_json_object(raw: str) -> dict[str, object]:
    text = str(raw or "").strip()
    if not text:
        return {}
    if text.startswith("```"):
        text = "\n".join(line for line in text.splitlines() if not line.strip().startswith("```")).strip()
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else {}
    except json.JSONDecodeError:
        pass
    match = re.search(r'\{.*"facts".*\}', text, re.DOTALL)
    if not match:
        return {}
    try:
        data = json.loads(match.group(0))
    except json.JSONDecodeError:
        return {}
    return data if isinstance(data, dict) else {}


def _message_content_text(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict):
                parts.append(str(item.get("text") or item.get("content") or ""))
        return " ".join(part for part in parts if part.strip())
    return str(content or "")


def _safe_memory_text(text: str) -> str:
    clean = _redact_sensitive_text(str(text or "")).strip()
    if not clean or "[REDACTED]" in clean:
        return ""
    if len(clean) > 600:
        clean = clean[:600].rsplit(" ", 1)[0].strip()
    return clean


def _rule_based_facts(conversation: str) -> list[ExtractedFact]:
    text = "\n".join(_declarative_user_lines(conversation))
    facts: list[ExtractedFact] = []
    # Names are Operator Profile business (core.operator_profile): the front door turns a stated
    # name into a candidate the user confirms. The heuristic extractor no longer writes one.
    for pattern in _ANSWER_STYLE_PATTERNS:
        match = pattern.search(text)
        if match:
            style = _clean_fact_value(match.group(1))
            if style:
                facts.append(ExtractedFact(action="ADD", block="preferences", content=f"Answer style: {style}"))
            break
    for pattern in _PROJECT_CODENAME_PATTERNS:
        match = pattern.search(text)
        if match:
            codename = _clean_fact_value(match.group(1)).upper()
            if codename:
                facts.append(
                    ExtractedFact(
                        action="ADD",
                        block="project_context",
                        content=f"Active project codename: {codename}",
                    )
                )
            break
    facts.extend(_standing_direction_facts(text))
    return facts


def _standing_direction_facts(declarative_text: str) -> list[ExtractedFact]:
    """Capture explicit standing directions into the preferences/constraints blocks so they become
    defaults applied to every future turn. Anchored to directive lead-ins + action verbs for
    precision; prohibitions go to constraints, positive style directions to preferences."""
    facts: list[ExtractedFact] = []
    seen: set[str] = set()

    def _add(block: str, content: str) -> None:
        value = _clean_fact_value(content)
        if len(value) < 3:
            return
        key = f"{block}:{value.lower()}"
        if key in seen:
            return
        seen.add(key)
        facts.append(ExtractedFact(action="ADD", block=block, content=value))

    def _capitalize(clause: str) -> str:
        clause = clause.strip()
        return clause[:1].upper() + clause[1:] if clause else clause

    for match in _FROM_NOW_ON_RE.finditer(declarative_text):
        clause = match.group(1).strip()
        block = "constraints" if _PROHIBITION_LEAD.match(clause) else "preferences"
        _add(block, _capitalize(clause))
    for match in _ALWAYS_RE.finditer(declarative_text):
        _add("preferences", "Always " + match.group(1).strip())
    for match in _NEVER_RE.finditer(declarative_text):
        _add("constraints", "Never " + match.group(1).strip())
    for match in _AVOID_RE.finditer(declarative_text):
        clause = match.group(1).strip()
        if _TRANSIENT_AVOIDANCE_LEAD.match(clause):
            continue
        _add("constraints", "Avoid " + clause)
    return facts


#: A user line of the conversation the extractor reads ("turn 3 user: ..."; unnumbered "user: ..." also reads).
_USER_LINE_RE = re.compile(r"^(?:turn\s+\d+\s+)?user:(.*)$", re.IGNORECASE | re.DOTALL)


def _declarative_user_lines(conversation: str) -> list[str]:
    lines: list[str] = []
    for raw_line in str(conversation or "").splitlines():
        match = _USER_LINE_RE.match(raw_line.strip())
        if not match:
            continue
        text = match.group(1).strip()
        lowered = text.lower().lstrip()
        if "?" in text or lowered.startswith(("what ", "who ", "which ", "where ", "when ", "why ", "how ")):
            continue
        lines.append(text)
    return lines


def _numbered_messages(messages: list[dict]):
    """(turn number, role, content) of the conversation the extractor reads: the last 20 user and assistant
    messages, a turn per user message (from 1) with the replies that follow it."""
    turn = 0
    for msg in list(messages or [])[-20:]:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "unknown").strip().lower()
        if role not in {"user", "assistant"}:
            continue
        if role == "user" or turn == 0:
            turn += 1
        yield turn, role, msg.get("content", "")


def _conversation_turns(messages: list[dict]) -> dict[int, str]:
    """The person's own words of each numbered turn."""
    turns: dict[int, str] = {}
    for turn, role, raw in _numbered_messages(messages):
        if role == "user":
            turns[turn] = " ".join(part for part in (turns.get(turn, ""), _message_content_text(raw)) if part)
    return turns


def _cited_turns(value) -> tuple[int, ...]:
    items = value if isinstance(value, list) else [value]
    cited = []
    for item in items:
        with contextlib.suppress(TypeError, ValueError):
            cited.append(int(item))
    return tuple(number for number in cited if number > 0)


def _fact_sources(fact: ExtractedFact, turns: dict[int, str]) -> list[str]:
    """The words one learned fact came from: the clauses of the person's turns that share the most content words
    with it. When its words match no clause, the turns the model cited; when it cited none it can use, every
    turn it read (a fact nobody can place goes with any of them)."""
    words = _learned_words(fact.content or fact.new)
    scored = [(len(words & _learned_words(clause)), clause)
              for _number, text in sorted(turns.items()) for clause in _learned_clauses(text)]
    best = max((score for score, _clause in scored), default=0)
    if best:
        return list(dict.fromkeys(clause for score, clause in scored if score == best))
    cited = [turns[number] for number in fact.turns if str(turns.get(number) or "").strip()]
    if cited:
        return cited
    return [text for _number, text in sorted(turns.items()) if text.strip()]


def _told_beside_an_ask(sources: list[str], turns: dict[int, str]) -> bool:
    """Whether a learned fact comes from a turn that also asks something and holds no explicit keep ask.

    The keep law is one law (decided Dec 1, `core.persistent_memory._asks_something_too`): beside a question or a
    request a statement is that ask's background, and only an explicit remember keeps it. The turn's own keep step
    obeys it; this extractor runs after the turn, on a small model, and did not. Mac recheck on main e7a7e77d: a French
    ask comparing two offers ("Boutique X 42,00 avec livraison 3,50 ... Laquelle est la meilleure ?") was answered with
    nothing kept, and about 90 s later both offer lines were in memory as learned context, with no card, and were
    read back in another chat as "You told me"."""
    from core.persistent_memory import _asks_something_too, _is_a_keep_ask

    for text in turns.values():
        if not any(source and source in text for source in sources):
            continue
        if not _asks_something_too(text):
            continue
        if any(_is_a_keep_ask(clause) for clause in _learned_clauses(text)):
            continue
        return True
    return False


def _merge_facts(facts: list[ExtractedFact]) -> list[ExtractedFact]:
    merged: list[ExtractedFact] = []
    seen: set[tuple[str, str, str, str, str]] = set()
    seen_singleton_labels: set[tuple[str, str]] = set()
    for fact in facts:
        singleton_label = _singleton_fact_label(fact)
        if singleton_label:
            if singleton_label in seen_singleton_labels:
                continue
            seen_singleton_labels.add(singleton_label)
        key = (
            fact.action,
            fact.block,
            " ".join(fact.content.lower().split()),
            " ".join(fact.old.lower().split()),
            " ".join(fact.new.lower().split()),
        )
        if key in seen:
            continue
        seen.add(key)
        merged.append(fact)
    return merged


def _singleton_fact_label(fact: ExtractedFact) -> tuple[str, str] | None:
    if fact.action != "ADD":
        return None
    label = _content_singleton_label(block=fact.block, content=fact.content)
    if not label:
        return None
    return (fact.block, label.lower())


def _content_singleton_label(*, block: str, content: str) -> str:
    text = str(content or "").strip()
    for label in _SINGLETON_LABELS_BY_BLOCK.get(str(block or "").strip().lower(), ()):
        prefix = f"{label}:"
        if text.lower().startswith(prefix.lower()):
            return label
    return ""


def _existing_singleton_line(existing: str, *, block: str, content: str) -> str:
    label = _content_singleton_label(block=block, content=content)
    if not label:
        return ""
    prefix = f"{label}:"
    for raw_line in str(existing or "").splitlines():
        line = raw_line.strip()
        if line.lower().startswith(prefix.lower()):
            return line
    return ""


def _memory_line_exists(existing: str, addition: str) -> bool:
    normalized_addition = " ".join(str(addition or "").split()).lower()
    return any(" ".join(line.split()).lower() == normalized_addition for line in str(existing or "").splitlines())


_FILE_EXTENSIONS = frozenset((
    "txt", "md", "pdf", "doc", "docx", "odt", "rtf", "pages", "xls", "xlsx", "ods", "csv", "tsv", "numbers", "ppt",
    "pptx", "odp", "key", "json", "yaml", "yml", "toml", "ini", "cfg", "log", "py", "js", "ts", "tsx", "jsx",
    "html", "htm", "css", "sh", "zip", "tar", "gz", "png", "jpg", "jpeg", "gif", "heic", "webp", "svg", "mp3",
    "wav", "m4a", "mp4", "mov", "avi", "mkv",
))
_LABELLED_RE = re.compile(r"^[^\s:]{1,40}:\s*(\S+)$")


def _only_a_file_name(value: str) -> bool:
    """Whether a learned line is nothing but a file name or path (with at most a one-word label before it).

    A path ("~/Desktop/a.md", "/srv/x/notes") or a single word ending in a file type ("plumber-notes.txt"). An email
    address or a web address is not one."""
    text = " ".join(str(value or "").split()).strip(" .,;\"'`")
    labelled = _LABELLED_RE.match(text)
    token = labelled.group(1) if labelled else text
    if not token or " " in token or "@" in token or "://" in token:
        return False
    if re.match(r"^(?:/|~|\.{1,2}/|[A-Za-z]:\\)", token):
        return True
    stem, dot, extension = token.rpartition(".")
    return bool(stem and dot and extension.lower() in _FILE_EXTENSIONS)


def _clean_fact_value(value: str, *, title_case: bool = False) -> str:
    text = _safe_memory_text(str(value or ""))
    text = text.strip(" .,:;\"'`")
    if title_case and text:
        return " ".join(part[:1].upper() + part[1:] for part in text.split())
    return text


def _redact_sensitive_text(text: str) -> str:
    # The persistence authority first: it masks the PINs, card numbers and passwords this lane's
    # own patterns do not know, so the extraction model never reads a value the user typed.
    from core.secret_redaction import redact_secrets

    clean = redact_secrets(str(text or ""))
    for pattern in _SECRET_PATTERNS:
        clean = pattern.sub("[REDACTED]", clean)
    return clean


def _keywords_for_text(text: str, *, limit: int = 12) -> list[str]:
    tokens = re.findall(r"[a-z0-9][a-z0-9_-]{2,}", str(text or "").lower())
    stop = {"about", "that", "this", "with", "from", "have", "into", "user", "prefers"}
    unique: list[str] = []
    seen: set[str] = set()
    for token in tokens:
        if token in stop or token in seen:
            continue
        seen.add(token)
        unique.append(token)
        if len(unique) >= limit:
            break
    return unique


__all__ = ["ALLOWED_BLOCKS", "ExtractedFact", "FactExtractor", "stable_text_embedding"]
