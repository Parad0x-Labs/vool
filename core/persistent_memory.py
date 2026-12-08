from __future__ import annotations

import contextlib
import json
import logging
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from core.context_scope import ContextAccessPolicy
from core.memory.revocation import RevokedContentWrite, fenced_writer
from core.memory.sentences import SentenceSplitter

# Serializes the per-turn memory write sequence (conversation-log append + trim, and every
# downstream load-modify-rewrite: facts, heuristics, session summary, dialogue). The daemon
# serves turns on a threadpool, so two concurrent turns would otherwise interleave a
# read-all-then-rewrite on the same process-global files and silently drop facts or truncate the
# log. Reentrant so a nested writer that also takes it does not deadlock.
_MEMORY_WRITE_LOCK = threading.RLock()

from core.memory import entries as memory_entries
from core.memory import learning as memory_learning
from core.memory.admission import _APOSTROPHES
from core.memory.command_result import _ForgetOutcomeRegistry
from core.memory.copies import forget_copies, kept_note
from core.memory.files import (
    MAX_CONVERSATION_LOG_BYTES as _MAX_CONVERSATION_LOG_BYTES,
)
from core.memory.files import (
    append_sequenced_jsonl,
    conversation_log_path,
    memory_entries_path,
    memory_path,
    operator_dense_profile_path,
    session_summaries_path,
    user_heuristics_path,
)
from core.memory.files import (
    ensure_memory_files as _ensure_memory_files,
)
from core.memory.files import (
    trim_jsonl_file as _trim_jsonl_file,
)
from core.memory.files import (
    utcnow as _utcnow,
)
from core.memory.policies import (
    describe_session_memory_policy,
    session_memory_policy,
    set_session_memory_policy,
)
from core.memory.policies import (
    ensure_session_policy_table as _ensure_session_policy_table,
)
from core.memory.policies import (
    parse_session_scope_command as _parse_session_scope_command,
)
from core.privacy_guard import share_scope_label
from storage.dialogue_memory import (
    archive_dialogue_topic,
    get_dialogue_session,
    update_dialogue_session,
)

LOGGER = logging.getLogger(__name__)
_forget_outcomes = _ForgetOutcomeRegistry()

add_memory_fact = memory_entries.add_memory_fact
forget_memory = memory_entries.forget_memory
list_memory_entries = memory_entries.list_memory_entries
load_memory_excerpt = memory_entries.load_memory_excerpt
recent_conversation_events = memory_entries.recent_conversation_events
list_conversation_sessions = memory_entries.list_conversation_sessions
load_session_meta = memory_entries.load_session_meta
set_session_meta = memory_entries.set_session_meta
delete_conversation_session = memory_entries.delete_conversation_session
forget_sessions_memory = memory_entries.forget_sessions_memory
search_relevant_memory = memory_entries.search_relevant_memory
search_session_summaries = memory_entries.search_session_summaries
search_user_heuristics = memory_entries.search_user_heuristics
summarize_memory = memory_entries.summarize_memory
load_operator_dense_profile = memory_learning.load_operator_dense_profile
refresh_operator_dense_profile = memory_learning.refresh_operator_dense_profile

_keyword_tokens = memory_entries.keyword_tokens_filtered
_sanitize_fact = memory_entries.sanitize_fact
_trim_text = memory_entries.trim_text
_normalized_history = memory_learning.normalized_history
_record_assistant_dialogue_turn = memory_learning.record_assistant_dialogue_turn
_auto_capture_memory = memory_learning.auto_capture_memory
_update_user_heuristics = memory_learning.update_user_heuristics
_detect_implicit_feedback = memory_learning.detect_implicit_feedback
_update_session_summary = memory_learning.update_session_summary


def has_relevant_memory_candidate(
    query_text: str,
    *,
    session_id: str,
    access_policy: ContextAccessPolicy | None = None,
    limit: int = 1,
) -> bool:
    """Return whether scoped durable memory can answer part of this query.

    This is intentionally only a routing hint.  It does not return memory text or
    answer the user; the normal provider path still performs context assembly and
    generates the response.  The front door uses it to prevent a generic utility
    fast path from claiming a question whose answer is present in this chat's
    scoped memory.
    """
    try:
        policy = memory_entries.resolve_memory_access_policy(
            access_policy=access_policy,
            chat_id=session_id,
        )
        return bool(
            search_relevant_memory(
                query_text,
                access_policy=policy,
                limit=max(1, int(limit)),
            )
        )
    except (TypeError, ValueError):
        return False

__all__ = [
    "ARTIFACT_KIND_COUNCIL_SUMMARY",
    "TRANSCRIPT_COMMIT_BOUNDARY_KEY",
    "add_memory_fact",
    "append_assistant_artifact_event",
    "append_conversation_event",
    "augment_history_from_session_log",
    "conversation_log_path",
    "describe_session_memory_policy",
    "ensure_memory_files",
    "everyday_memory_turn",
    "flush_staged_conversation_events",
    "forget_memory",
    "has_relevant_memory_candidate",
    "has_staged_conversation_event",
    "keep_stated_facts",
    "list_memory_entries",
    "load_memory_excerpt",
    "load_operator_dense_profile",
    "maybe_handle_memory_command",
    "memory_command_owns_turn",
    "memory_entries_path",
    "memory_lifecycle_snapshot",
    "memory_path",
    "open_transcript_commit_boundary",
    "operator_dense_profile_path",
    "persist_staged_conversation_event",
    "recent_conversation_events",
    "refresh_operator_dense_profile",
    "search_relevant_memory",
    "search_session_summaries",
    "search_user_heuristics",
    "session_memory_policy",
    "session_summaries_path",
    "set_session_memory_policy",
    "summarize_memory",
    "transcript_commit_boundary_open",
    "user_heuristics_path",
    "whole_memory_erase_request",
]

# A "please" may stand after the verb as well as before it: "remember please my barber's name is ..." was kept as
# "please my barber's name is ..." (iMac gate on f0a19600e).
_REMEMBER_RE = re.compile(r"^(?:remember(?: that)?|note(?: that)?|store(?: this)?)\s+(?:(?:please|pls)[\s,:]+)?(.+)$",
                          re.IGNORECASE)
_MEMORY_CAPTURE_RE = re.compile(
    # The lead-in's words ("This is important," / "In this chat,") stay on one line: crossing a line break they took
    # a comma inside quoted material for their end and read the material's verb as the command's.
    # The space runs are read whole (`\s++`, `[\s,:]++`): split between them and the fact in every way, a long run
    # with a second line after it ("keep" + 32k tabs + a line break) was re-read from each split, for minutes.
    # Read whole, a fact is never only the end of that run: "keep" + spaces alone is no capture.
    r"^(?:(?:this is|in this)\b[^.!?\n]*(?:[.!?]\s*+|,\s*+))?"
    r"(?:please\s+)?(?P<verb>remember(?: that)?|note(?: that)?|store(?: this)?|keep|retain|save)\s++"
    r"(?:(?:please|pls)[\s,:]++(?:that\s+)?)?(?P<fact>.+)$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class _MaterialCapture:
    """A capture command on its first line with the material under it: the verb and the fact's opening are read from
    that line alone, so nothing inside the material can be taken for the command; the material follows the fact."""

    verb: str
    fact: str

    def group(self, name: str) -> str:
        return {"verb": self.verb, "fact": self.fact}[name]


def _memory_capture_match(text: str) -> re.Match[str] | _MaterialCapture | None:
    """The capture command, on one line -- or on its first line followed only by the material it names.

    "Remember this template:" with a fenced or quoted block under it is one command: the block is what to remember
    (and admission keeps it source material, never the owner's profile). Any other later line is a separate turn
    for the model, so a multi-line message is only a capture when everything after its first line is material.
    """
    match = _MEMORY_CAPTURE_RE.match(text)
    if match is None and "\n" not in text:
        # A capture said as the next thing in a conversation ("and remember my gym bag is the black one"): the joining
        # word in front is no part of the order. Mac gate on 91e898675: the turn's judge read it as a reminder, raised
        # a reminder card, and the fact was not kept.
        from core.memory.everyday_remember import strip_continuation

        rest = strip_continuation(text)
        if rest != text.strip():
            match = _MEMORY_CAPTURE_RE.match(rest)
    if match is not None or "\n" not in text:
        return match
    first, rest = text.split("\n", 1)
    head = _MEMORY_CAPTURE_RE.match(first.strip())
    if head is None or not rest.strip():
        return None
    from core.memory.admission import classify_user_text

    origin = classify_user_text(rest)
    if not origin.has_source_material or origin.authored_text.strip():
        return None
    return _MaterialCapture(verb=head.group("verb"), fact=head.group("fact") + "\n" + rest)


_MEMORY_CAPTURE_TRAILER_RE = re.compile(
    r"\s+reply\s+with\s+(?:only\s+)?stored\.?$",
    re.IGNORECASE,
)
_CORRECTION_RE = re.compile(
    r"^(?:correction|update|replace)\b(?P<body>.+)$",
    re.IGNORECASE,
)
_CORRECTION_VALUE_RE = re.compile(
    r"\b(?:"
    r"\d{4}-\d{2}-\d{2}"
    r"|\d+(?:\.\d+)?\s+[A-Z]{2,}"
    r"|[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+(?:\s+[A-Z0-9]+)*"
    r"|[A-Z]{2,}(?:\s+[A-Z0-9]+){1,}"
    r")\b"
)
_NON_MEMORY_CAPTURE_RE = re.compile(
    r"^(?:your|my)\s+(?:next\s+)?(?:answer|answers|reply|replies|response|responses)\b"
    r"|^(?:this|the)\s+(?:chat|conversation)\s+(?:stay|remain|be)\b",
    re.IGNORECASE,
)
_WORKSPACE_SAVE_RE = re.compile(
    r"^(?:save|store|keep|retain)\b.*\b(?:workspace|file|folder|directory|path|disk)\b",
    re.IGNORECASE,
)
#: Capture verbs that take an OBJECT. "remember that ..." and "note that ..." carry a statement --
#: which may itself mention a note or a meeting and is still the thing to remember -- while
#: "save/store/keep/retain X" puts X somewhere, and X can be an effect another lane owns
#: (`_WORKSPACE_SAVE_RE` above is that rule for files).
_OBJECT_CAPTURE_VERBS = frozenset({"save", "store", "store this", "keep", "retain"})
_PROFILE_MEMORY_MARKERS = (
    "my name is",
    "call me",
    "i go by",
    "my preferred",
    "my preference",
    "i prefer",
    "my timezone",
    "my time zone",
    "my language",
    "my pronouns",
    "my role is",
    "my job is",
    "my location is",
    "i live in",
)
# A "remember X ... <question>" message also asks for an answer; do not stop at "Locked in" —
# defer so the turn answers it (mission/values are tracked separately by active-mission slots).
_ANSWER_REQUEST_RE = re.compile(
    r"\b(what(?:'s| is| are)?|which|how many|summari[sz]e|\blist\b|tell me|show me|"
    r"write (?:the|out|down)|give me|recall)\b",
    re.IGNORECASE,
)
# "Remember when we said we would never use jQuery again?" is a reminiscence -- an invitation to
# recall something together -- and it was stored as a fact and answered "Locked in. I'll remember
# that." in 0.2s on the deployed build 2026-07-30.
#
# The verb is the same in both readings; the MOOD is not. "Remember X" is an imperative that names
# a proposition to store. A reminiscence is a question: it either opens with an interrogative after
# the verb ("remember WHEN we said", "remember HOW hard that was") or is simply asked as one.
# Neither shape hands over anything storable, so neither can be a storage instruction.
_REMINISCENCE_OPENER_RE = re.compile(
    r"^(?:when|how|why|where|who|whom|whether|if|what|which|time\s+(?:we|you|i|they|it)\b)\b",
    re.IGNORECASE,
)
# "forget it" / "forget about it" is the idiom for "never mind", not an erase command: "forget
# about it, tell me a joke instead" used to run a memory erase and answer "Forget applied".
_FORGET_HEAD_RE = re.compile(r"(?:forget|erase)(\s+)", re.IGNORECASE)
_FORGET_ABOUT_IT_RE = re.compile(r"(?:about\s+)?it\b", re.IGNORECASE)


class _ForgetMatch:
    """`group(1)` is the forget's target, as `^(?:forget|erase)\\s+(?!(?:about\\s+)?it\\b)(.+)$` read it."""

    __slots__ = ("_target",)

    def __init__(self, target: str):
        self._target = target

    def group(self, index: int = 0) -> str:
        if index != 1:
            raise IndexError("only the target is kept")
        return self._target


class _ForgetPattern:
    """The forget command and its target, read in one pass.

    As one pattern, the space run after the verb could be split between its `\\s+` and the target's `.+` in every
    way, and each split re-read the rest of the line ("erase" + 32k spaces + two more lines took minutes). The
    target starts where the pattern's backtracking would have started it: after the whole run, unless "it" or
    "about it" follows; then one space earlier (the target keeps that space, as it always has).
    """

    @staticmethod
    def match(text: str) -> _ForgetMatch | None:
        head = _FORGET_HEAD_RE.match(text)
        if head is None:
            return None
        start, end = head.span(1)
        # `.+$` reads to the end, or to a line break that ends the text; no other line break may follow the start.
        floor = max(start, text.rfind("\n", 0, len(text) - 1))
        first = end if _FORGET_ABOUT_IT_RE.match(text, end) is None else end - 1
        for position in range(first, floor, -1):
            if position < len(text) and text[position] != "\n":
                return _ForgetMatch(text[position:len(text) - 1] if text.endswith("\n") else text[position:])
        return None


_FORGET_RE = _ForgetPattern
# "Forget A. Forget B." and "Forget A and forget B" name two targets. Only an explicit forget verb after a
# sentence end or an "and"/"then" starts the next one; "Forget salt and pepper" stays one target.
_FORGET_NEXT_TARGET_RE = re.compile(
    r"(?:[.!?;]+\s+|,?\s+(?:and|then)\s+)(?:(?:and|also|then|please)\s+)*(?=(?:forget|erase)\s+\S)",
    re.IGNORECASE,
)
# What a forget may report as removed memory entries when no entry or semantic record matched: copies VOOL
# derived from what it held, and carriers the assistant reads back (context pages, chat titles, local tasks).
# The chat's own transcript and run history are scrubbed of the words as well, but those rows only record that
# the words were said -- an earlier turn, or the previous forget command itself -- and are no memory the user
# stored (see _FORGET_CHAT_HISTORY_STORES).
_FORGET_MEMORY_DERIVATIVE_STORES = (
    "structured_summaries", "session_summaries", "memory_receipts", "memory_fts", "source_fts",
    "dialogue_topic_archives", "learning_shards", "user_heuristics", "operator_dense_profile", "context_pages",
    "chat_session_metadata", "chat_documents",
)
_FORGET_CHAT_HISTORY_STORES = ("conversation_log", "dialogue_derivatives")
_FORGET_TARGET_RE = re.compile(
    r"^(?:the\s+)?(?:old\s+|previous\s+|exact\s+)?"
    r"(?:identifier|code|marker|private\s+marker|label|port|number|phrase|value|fact|token)\s+"
    r"(?P<value>.+?)"
    r"(?:\s+from\s+(?:this|the\s+current)\s+chat)?$",
    re.IGNORECASE,
)
# "Forget storage label MINT-84" / "forget my locker code 5906": a described identifier. Only a single value of
# four or more characters carrying a digit is a candidate: a sentence ("forget that the code changed", "forget the
# gate code is QX-4471") is never one, and a short number ("forget Bob's code 42") keeps its description. The
# value alone becomes the target only where nothing else this chat remembers holds it (`_described_forget_value`).
_FORGET_DESCRIBED_VALUE_RE = re.compile(
    r"^(?:the\s+|my\s+)?(?:old\s+|previous\s+|exact\s+)?(?:[a-z][a-z'-]*\s+){0,2}"
    r"(?:identifier|code|marker|label|port|number|phrase|value|token)\s+"
    r"(?P<value>(?=\S{4})[^\s\d]*\d\S*)"
    r"(?:\s+from\s+(?:this|the\s+current)\s+chat)?$",
    re.IGNORECASE,
)
#: An apostrophe as any keyboard types it: "I’ve" and "it’s" from a phone are "I've" and "it's" (review of 1033851).
_FORGET_APOSTROPHE = "['" + "".join(_APOSTROPHES) + "]"
_FORGET_TOLD_YOU_ABOUT_RE = re.compile(
    r"^(?:what|everything|anything|all)\s+(?:that\s+)?i(?:" + _FORGET_APOSTROPHE + r"ve|\s+have)?\s+"
    r"(?:told\s+you|said(?:\s+to\s+you)?|shared(?:\s+with\s+you)?|gave\s+you)\s+about\s+(?=\S)",
    re.IGNORECASE,
)
#: A request to erase everything VOOL keeps about the person, as the whole message: "forget everything (you know about
#: me)", "erase everything", "forget everything I told you", "erase my memory", "delete all my data", "wipe your
#: memory". Never a one-item forget: taken as one (measured 2026-11-12, to-do thread), "forget everything you know about
#: me" erased whichever saved entry carried those words, or none, and recorded the words in the forget list. "delete"
#: and "clear" name memory only with a memory word ("everything you know", "my memory", "my data"): a bare "delete
#: everything" can be about files. "Forget my profile" stays the profile's own forget; "everything I told you about
#: <topic>" stays a topic forget.
_WHOLE_ERASE_KNOWN = (
    r"(?:\s+(?:that\s+)?(?:you\s+(?:know|remember|keep|saved|stored|remembered|learned|learnt)|you(?:"
    + _FORGET_APOSTROPHE + r"ve|\s+have)(?:\s+(?:saved|stored|remembered|learned|learnt|on\s+me))?|i(?:" + _FORGET_APOSTROPHE + r"ve|\s+have)?\s+(?:told\s+you|said(?:\s+to\s+you)?|"
    r"shared(?:\s+with\s+you)?|gave\s+you)))"
)
_WHOLE_ERASE_RE = re.compile(
    r"^(?:(?:please|ok(?:ay)?|so|now|just)[\s,]+)*"
    r"(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need)\s+you\s+to\s+|you\s+can\s+)?"
    r"(?:"
    r"(?:forget|erase|wipe)\s+(?:absolutely\s+)?(?:everything|all|it\s+all|all\s+of\s+it)" + _WHOLE_ERASE_KNOWN + r"?"
    r"(?:\s+about\s+me)?"
    r"|(?:delete|clear|remove|reset)\s+(?:absolutely\s+)?(?:everything|all)"
    r"(?:" + _WHOLE_ERASE_KNOWN + r"(?:\s+about\s+me)?|\s+about\s+me)"
    r"|(?:forget|erase|wipe|delete|clear|remove|reset)\s+(?:all\s+(?:of\s+)?)?(?:my|your|the)\s+(?:whole\s+|entire\s+)?"
    r"(?:memory|memories|saved\s+memories|data|personal\s+data)(?:\s+(?:about|of|on)\s+me)?"
    r")"
    r"(?:[\s,]+(?:please|now|completely|for\s+good))*[\s.!?]*$",
    re.IGNORECASE,
)


def whole_memory_erase_request(user_text: str) -> bool:
    """Whether the whole message asks VOOL to erase everything it keeps about the person (pure)."""
    text = " ".join(str(user_text or "").replace("\u2019", "'").split())
    return bool(text) and _WHOLE_ERASE_RE.match(text) is not None


_REFERENTIAL_FORGET_RE = re.compile(
    r"^(?:the\s+)?(?:old\s+|previous\s+|exact\s+)?"
    r"(?:(?:[a-z0-9][a-z0-9_-]*\s+){0,4})?"
    r"(?P<subject>identifier|code|marker|route|label|port|budget|phrase|note|date)\s+"
    r"(?:i\s+asked\s+you\s+to\s+(?:remember|retain|store|save)|i\s+(?:gave|told)\s+you)"
    r"(?:\s+in\s+this\s+chat)?$",
    re.IGNORECASE,
)
_MEMORY_CONTINUATION_RE = re.compile(
    r"\s*[.!?;]\s+(?=(?:also\s+)?(?:remember(?:\s+that)?|note(?:\s+that)?|"
    r"store(?:\s+this)?|keep|retain|save)\s+)",
    re.IGNORECASE,
)
_MEMORY_CONTINUATION_PREFIX_RE = re.compile(
    r"^(?:also\s+)?(?:remember(?:\s+that)?|note(?:\s+that)?|"
    r"store(?:\s+this)?|keep|retain|save)\s+",
    re.IGNORECASE,
)
_SNAPSHOT_GENERIC_OPERATION_TOKENS = {
    "append",
    "back",
    "create",
    "desktop",
    "directory",
    "download",
    "exact",
    "exactly",
    "file",
    "files",
    "folder",
    "inside",
    "make",
    "path",
    "paths",
    "read",
    "readback",
    "save",
    "text",
    "whole",
    "workspace",
    "write",
}
_SNAPSHOT_UTILITY_MARKERS = (
    "what time",
    "date and time",
    "what date",
    "what day",
    "weather",
)
_MEMORY_RECALL_QUESTION_STARTS = (
    "what ",
    "which ",
    "where ",
    "who ",
    "do you ",
    "have i ",
    "is ",
    "repeat ",
    "can you ",
    "could you ",
    "summarize ",
    "summarise ",
)
_MEMORY_RECALL_MARKERS = (
    "remember",
    "retain",
    "stored",
    "memory",
    "save",
    "saved",
    "note",
    "active",
    "superseded",
    "obsolete",
    "this chat",
    "this conversation",
    "from this chat",
    "current marker",
    "current code",
    "current date",
    "current budget",
    "exact route",
    "exact identifier",
    "exact code",
    "budget note",
    "keep in mind",
    "asked you",
    "different chat",
    "another chat",
    "previous chat",
    "other chat",
    "past chat",
    "outside this chat",
)
_OTHER_CHAT_MEMORY_MARKERS = (
    "different chat",
    "another chat",
    "previous chat",
    "other chat",
    "past chat",
    "outside this chat",
)


#: The two answers this lane gives when its own lookup found nothing. Named rather than written
#: inline twice, because `maybe_handle_memory_command` has to RECOGNISE them in order to decide
#: whether reporting an absence is this lane's business at all.
_NO_ACTIVE_MEMORY_RECORDED = "No matching active memory is recorded in this chat."
_NO_ACTIVE_REMEMBERED_VALUE = (
    "I don't have an active remembered value matching that request in this chat."
)
_EMPTY_RECALL_ANSWERS = frozenset({_NO_ACTIVE_MEMORY_RECORDED, _NO_ACTIVE_REMEMBERED_VALUE})

# A question about WHERE in the conversation something was said -- "the very FIRST thing I asked you
# to remember", "what did I tell you EARLIEST" -- is a property of the transcript, not of a row in
# this store. This lane's lookup is relevance-ranked and carries no ordering, so it cannot answer an
# ordinal question even when the store is full: it returns whichever row matched best and labels it
# "Active remembered value", which is a different fact wearing the answer's clothes.
#
# Measured 2026-08-17, turn 49 of a 50-turn chat: "What was the very first thing I asked you to
# remember?" was claimed by this lane with model_ran=False and answered "I don't have an active
# remembered value matching that request in this chat" -- while turn 48, which reached the model,
# recited the same facts correctly out of the transcript.
_TRANSCRIPT_ORDINAL_RE = re.compile(
    r"\b(?:"
    r"(?:very\s+)?first|earliest|initial(?:ly)?|original(?:ly)?|second|third"
    r"|at\s+the\s+(?:start|beginning|outset)|to\s+begin\s+with|in\s+order|chronological(?:ly)?"
    r")\b",
    re.IGNORECASE,
)


def _asks_about_transcript_order(text: str) -> bool:
    """True when the question is about WHEN in this chat something was said."""
    return bool(_TRANSCRIPT_ORDINAL_RE.search(" ".join(str(text or "").casefold().split())))


def _memory_recall_empty_result_is_explicit(text: str) -> bool:
    """Only claim an empty memory result when the user asked for an inventory."""
    lowered = " ".join(str(text or "").casefold().split())
    if re.search(
        r"\bcurrent\s+(?:exact\s+)?"
        r"(?:(?:[a-z0-9][a-z0-9_-]*\s+){0,4})?"
        r"(?:identifier|code|marker|route|label|port|budget|phrase|note)\b",
        lowered,
    ):
        # These are typed memory-slot queries.  If the active store has no
        # matching row, falling through to chat history can resurrect a value
        # the user explicitly forgot.
        return True
    return any(
        marker in lowered
        for marker in (
            "fresh chat",
            "fresh conversation",
            "different chat",
            "another chat",
            "previous chat",
            "other chat",
            "past chat",
            "outside this chat",
            "from this chat",
            "in this chat",
            "still active",
            "remains stored",
            "what facts",
            "which exact facts",
            "all the facts",
        )
    )


def _is_a_reminiscence(remainder: str, whole_message: str) -> bool:
    """True when "remember ..." is recalling something, not handing over a fact to store.

    Two tests, and both ask what the sentence IS rather than what it is about: what FOLLOWS the
    verb is an interrogative clause, or the message is a question outright. A storage instruction
    is an imperative in both readings of English, so neither shape can be one.

    The cost of the second test is a "remember that the meeting is at 3?" typed with a trailing
    question mark falling to the model instead of the store -- a slower turn, not a wrong answer.
    The cost of not having it is a question silently entered into the user's memory as a fact.
    """
    if _REMINISCENCE_OPENER_RE.match(" ".join(str(remainder or "").split())):
        return True
    return str(whole_message or "").strip().endswith("?")


def _split_explicit_memory_facts(raw_fact: str) -> list[str]:
    """Split only repeated, explicit memory imperatives into independent facts."""
    parts = _MEMORY_CONTINUATION_RE.split(str(raw_fact or "").strip())
    facts: list[str] = []
    for index, part in enumerate(parts[:4]):
        # Spaces are normalized within each line; line breaks stay, because a fence or a quote block is only
        # recognisable by its lines and admission must still see it as source material, not the owner's words.
        clean = "\n".join(" ".join(line.split()) for line in str(part or "").splitlines() if line.strip()).strip()
        if index:
            clean = _MEMORY_CONTINUATION_PREFIX_RE.sub("", clean).strip()
        if clean:
            facts.append(clean)
    return facts


#: A reason the user appends to a forget ("..., it is wrong", "... it was a typo", "...? its wrong", "... lol") is not
#: part of the named target: left on, it made the whole sentence the keyword, nothing matched, and the reply still
#: said "Forget applied" (served check 2026-10-07).
#: A reason or courtesy the user appends to a forget is not part of the named target (review 2026-10-07, twice):
#: a courtesy word counts only at the very end of the text; a clause word counts only after punctuation or a dash,
#: or after a head of two or more content words; and a head that keeps no content word is no target at all
#: (measured: "Forget my Thanks Giving plans" stripped to "my" and the keyword path removed every entry with "my").
#: "would you" / "can you" / "for me" at the end are how people ask, not words they stored (measured 2026-10-28 on
#: qwen3:8b, PC and phone alike: "forget the coffee thing would you" searched for "the coffee thing would you").
_FORGET_COURTESY_TAIL_RE = re.compile(
    r"^(?P<head>.+?)[\s,;:!?.]*\b(?:thanks|thank\s+you|please|pls|plz|lol|ok(?:ay)?"
    r"|(?:would|could|will|can)\s+you(?:\s+please)?|for\s+me)[\s.!?]*$",
    re.IGNORECASE,
)
_FORGET_CLAUSE_WORDS = (r"(?:it(?:" + _FORGET_APOSTROPHE + r"s|\s+is|\s+was)|that(?:" + _FORGET_APOSTROPHE + r"s|\s+is|\s+was)|this\s+(?:is|was)|which\s+(?:is|was)|its|because|since"
                        r"|as\s+it)")
_FORGET_CLAUSE_AFTER_PUNCT_RE = re.compile(r"^(?P<head>.+?)(?:\s*[,;:?!]+\s*|\s+[-\u2013\u2014]\s*)" + _FORGET_CLAUSE_WORDS + r"\b.*$",
                                           re.IGNORECASE)
_FORGET_CLAUSE_AFTER_WORDS_RE = re.compile(r"^(?P<head>.+?)\s+" + _FORGET_CLAUSE_WORDS + r"\b.*$", re.IGNORECASE)
_FORGET_TARGET_STOPWORDS = frozenset({
    "my", "our", "your", "his", "her", "their", "its", "the", "a", "an", "this", "that", "these", "those", "old",
    "new", "previous", "exact", "current", "of", "for", "to", "in", "on", "at", "and", "or", "about", "from", "with",
    "i", "you", "we", "it", "is", "was", "be", "gave", "told",
})


def _forget_content_words(text: str) -> list[str]:
    return [w for w in re.findall(r"[A-Za-z0-9][\w'\-]*", str(text or "")) if w.lower() not in _FORGET_TARGET_STOPWORDS]


def _without_forget_reason_tail(target: str) -> str:
    """The target before an appended courtesy or reason clause; the target itself when the strip would leave no
    content word or would shorten the target's own first content word."""
    original_words = _forget_content_words(target)
    candidate = target
    courtesy = _FORGET_COURTESY_TAIL_RE.match(candidate)
    if courtesy is not None:
        candidate = courtesy.group("head")
    clause = _FORGET_CLAUSE_AFTER_PUNCT_RE.match(candidate)
    if clause is None:
        clause = _FORGET_CLAUSE_AFTER_WORDS_RE.match(candidate)
        if clause is not None and len(_forget_content_words(clause.group("head"))) < 2:
            clause = None
    if clause is not None:
        candidate = clause.group("head")
    head = candidate.strip(" .,!?;:-")
    head_words = _forget_content_words(head)
    if not head_words or (original_words and head_words[0].lower() != original_words[0].lower()):
        return target
    return head


def _forget_target_without_preservation_clause(raw_target: str) -> str:
    """Remove a trailing keep-clause or reason clause without changing the named forget target."""
    target = " ".join(str(raw_target or "").strip().strip(".!?").split())
    target = re.sub(
        r",?\s+but\s+keep\b.*$",
        "",
        target,
        flags=re.IGNORECASE,
    ).strip()
    return _without_forget_reason_tail(target).strip(" .,!?;:")


def _forget_command_arguments(text: str) -> list[str]:
    """The targets one forget command names, in order; [] when the text is no forget command."""
    parsed = _FORGET_RE.match(text)
    if parsed is None:
        return []
    arguments: list[str] = []
    seen: set[str] = set()
    clauses = _FORGET_NEXT_TARGET_RE.split(text)
    if len(clauses) > 1 and _split_inside_quotes(text):
        # The "forget" sits inside a quoted phrase ("Forget the phrase 'stop and forget me'"): one target.
        return [parsed.group(1)]
    for clause in clauses:
        match = _FORGET_RE.match(clause.strip())
        if match is None:
            return [parsed.group(1)]
        key = " ".join(_normalize_forget_target(match.group(1)).casefold().split())
        if key not in seen:
            seen.add(key)
            arguments.append(match.group(1))
    return arguments


_FORGET_QUOTED_SPAN_RE = re.compile(r"""(?<!\w)["\u201c'\u2018].+?["\u201d'\u2019](?!\w)""")


def _split_inside_quotes(text: str) -> bool:
    """True when a target boundary falls inside a quoted phrase. A quote opens only before a word and closes only
    after one, so "the kids' toys" and 5'11" quote nothing."""
    spans = [match.span() for match in _FORGET_QUOTED_SPAN_RE.finditer(text)]
    return any(start < boundary.start() < end for boundary in _FORGET_NEXT_TARGET_RE.finditer(text)
               for start, end in spans)


def _combined_forget_result(results: list[tuple[str, str, dict[str, Any]]]) -> tuple[str, str, dict[str, Any]]:
    """One reply for a forget that named several targets; each target's own outcome is kept.

    A target that matched nothing because another target of the same order already erased it is the same thing
    named twice (the saved row and the person's own sentence that holds it), not a second outcome: it is left out
    of the reply. Mac gate 15 on 06a3f89fc: one forget answered "Forget applied. Removed 1 memory entry." and then
    "Nothing was removed ..." for the sentence that row was kept from."""
    from core.memory.carriers import carries

    erased_words = [str(erasures.get(_FORGOTTEN_WORDS) or "") for _, status, erasures in results if status == "applied"]

    def named_twice(status: str, erasures: dict[str, Any]) -> bool:
        words = str(erasures.get(_FORGOTTEN_WORDS) or "")
        return status == "no_match" and bool(words) and any(
            done and (carries(words, done) or carries(done, words)) for done in erased_words)

    once = [result for result in results if not named_twice(result[1], result[2])]
    results = once or results
    statuses = [status for _, status, _ in results]
    stores: dict[str, Any] = {}
    for _, _, erasures in results:
        for name, result in erasures.get("stores", {}).items():
            # A store is verified for the turn only when it was verified for every target.
            if stores.get(name, {}).get("status") != "incomplete":
                stores[name] = result
    unfinished = [status for status in statuses if status in {"failed", "partial", "not_started", "needs_target"}]
    if unfinished:
        # Something was erased but not everything named: partial, never a bare refusal or failure.
        combined = "partial" if {"applied", "partial"} & set(statuses) else unfinished[0]
    else:
        combined = next((status for status in ("applied", "already_erased", "no_match") if status in statuses),
                        statuses[-1])
    applied = [reply for reply, status, _ in results if status == "applied"]
    if len(applied) == len(results):
        removed = sum(int(re.search(r"Removed (\d+)", reply).group(1)) for reply in applied)
        reply = f"Forget applied. Removed {removed} memory entr{'y' if removed == 1 else 'ies'}."
        note = kept_note({"stores": stores})
        reply = f"{reply} {note}" if note else reply
    else:
        reply = "\n".join(reply for reply, _, _ in results)
    return reply, combined, {"stores": stores}


def _normalize_forget_target(raw_target: str) -> str:
    """Extract the value from natural forget wording without broad deletion."""
    target = _forget_target_without_preservation_clause(raw_target)
    # "Forget what I told you about Ilona's favourite tree" names "Ilona's favourite tree"; the
    # lead-in is how people say it, not part of anything they stored.
    target = _FORGET_TOLD_YOU_ABOUT_RE.sub("", target, count=1)
    match = _FORGET_TARGET_RE.fullmatch(target)
    if match:
        target = match.group("value")
    # "the coffee thing" / "that gym stuff" names a topic, and the stored words hold the topic, never "thing":
    # "I take my coffee with no sugar" was not found by "the coffee thing" (measured 2026-10-28).
    topic = _FORGET_TOPIC_THING_RE.fullmatch(target)
    if topic and _forget_content_words(topic.group("topic")):
        target = topic.group("topic")
    target = re.sub(
        r"\s+from\s+(?:this|the\s+current)\s+chat$",
        "",
        target,
        flags=re.IGNORECASE,
    )
    return target.strip(" .,!?")


_FORGET_TOPIC_THING_RE = re.compile(
    r"(?:about\s+)?(?:the|that|this|my)\s+(?:(?:old|previous|whole)\s+)?(?P<topic>[\w'\-]+(?:\s+[\w'\-]+){0,2}?)\s+(?:thing|stuff|business)",
    re.IGNORECASE,
)

_FORGET_DESCRIPTION_FILLER = frozenset({"the", "my", "old", "previous", "exact"})


def _described_forget_value(
    token: str,
    *,
    access_policy: ContextAccessPolicy,
    chat_id: str,
    runtime_home: str | None,
) -> tuple[str, str]:
    """Whether a described value ("storage label MINT-84") names one memory stored in other words.

    Returns ("value", value) when exactly one active memory holds the value, it also holds every description
    word, and nothing else this chat remembers or said holds the value: forgetting the value then forgets that
    memory and nothing else. Returns ("ambiguous", "") when the value is held elsewhere as well, so forgetting it
    would also erase another memory (review of 9efc9e8: "Forget Bob's locker code 5906." erased Alice's 5906).
    Returns ("", "") when the target is not a described value or the words as typed already match.
    """
    from core.memory.carriers import _QUOTE_MARKS, forget_needle_in

    # A phone keyboard types "Bob’s": the description reads the same as "Bob's" (review of 7e45341).
    typed = token.translate(_QUOTE_MARKS)
    match = _FORGET_DESCRIBED_VALUE_RE.fullmatch(typed)
    if match is None:
        return "", ""
    value = match.group("value").strip(" .,!?")
    described = typed[: match.start("value")].split()
    words = [word for word in described if word.casefold() not in _FORGET_DESCRIPTION_FILLER]
    rows = [
        str(row.get("text") or "")
        for row in memory_entries._load_erasure_rows(memory_entries_path())
        if memory_entries._memory_command_row_allowed(row, access_policy=access_policy)
    ]
    if any(forget_needle_in(text, token) for text in rows):
        return "", ""
    holders = [text for text in rows if forget_needle_in(text, value)]
    if not holders:
        return "", ""
    described_holders = [text for text in holders if all(forget_needle_in(text, word) for word in words)]
    if len(holders) != 1 or len(described_holders) != 1:
        return ("ambiguous", "") if described_holders else ("", "")
    from core.context_retrieval import _open_memory_for_runtime

    memory = _open_memory_for_runtime(runtime_home)
    if memory is None:
        return "ambiguous", ""
    try:
        with memory._lock:
            bodies = [str(row[0]) for row in memory._conn.execute(
                "SELECT body FROM source_occurrences WHERE chat_scope = ? AND status = 'active'", (chat_id,),
            ).fetchall()]
    finally:
        memory.close()
    # What the chat said with the value but without its description is another memory of that value.
    if any(forget_needle_in(body, value) and not all(forget_needle_in(body, word) for word in words)
           for body in bodies):
        return "ambiguous", ""
    return "value", value


def _referential_forget_token(
    raw_target: str,
    *,
    access_policy: ContextAccessPolicy,
) -> tuple[bool, str]:
    """Resolve one explicitly named current-chat memory without broad deletion."""
    target = _forget_target_without_preservation_clause(raw_target)
    match = _REFERENTIAL_FORGET_RE.fullmatch(target)
    if match is None:
        return False, ""
    subject = str(match.group("subject") or "").casefold()
    rows = [
        row
        for row in memory_entries._load_erasure_rows(memory_entries_path())
        if memory_entries._memory_command_row_allowed(row, access_policy=access_policy)
        if subject in str(row.get("fact_key") or "").casefold()
        or subject in str(row.get("text") or "").casefold()
        or subject
        in {
            str(token).casefold()
            for token in row.get("keywords") or []
        }
    ]
    if not rows:
        # Nothing stored under that name: the referential reading resolves nothing, so the keyword
        # path decides (and says so when it removes nothing). "More than one" was never true here.
        return False, ""
    if len(rows) != 1:
        return True, ""
    return True, _memory_recall_value(str(rows[0].get("text") or ""))


def _is_memory_recall_question(text: str) -> bool:
    """Recognize explicit memory questions without routing ordinary chat to a fast path."""
    lowered = " ".join(str(text or "").casefold().split())
    for prefix in (
        "this is a fresh chat. ",
        "this is a completely fresh conversation. ",
    ):
        if lowered.startswith(prefix):
            lowered = lowered.removeprefix(prefix)
            break
    if not lowered.startswith(_MEMORY_RECALL_QUESTION_STARTS):
        return False
    if any(marker in lowered for marker in _MEMORY_RECALL_MARKERS):
        return True
    return bool(
        re.search(
            r"\b(?:my|our|the)\s+current\b.*\b"
            r"(?:identifier|code|marker|route|label|port|budget|phrase|note|date)\b",
            lowered,
        )
    )


#: Words that may stand before a forget order in a sentence: "please forget ...", "ok, forget ...", "can you forget ...".
_FORGET_ORDER_LEAD_IN_RE = re.compile(
    r"^(?:(?:please|pls|ok(?:ay)?|and|also|now|then|so|just)[\s,]+"
    r"|(?:can|could|would|will)\s+you\s+(?:please\s+)?"
    r"|(?:i\s+want|i'?d\s+like)\s+you\s+to\s+)*",
    re.IGNORECASE,
)
_SENTENCE_SPLIT_RE = SentenceSplitter()


def memory_command_owns_turn(user_text: str) -> bool:
    """Whether this message carries one of the memory lane's own commands: a forget order in any of its
    sentences, a "remember that" / "note that" capture, the memory list, or a memory-scope command.

    Pure: it reads and writes nothing. It is for the lanes that run ahead of the memory lane and must leave
    these turns to it. Measured 2026-11-12 on the v0.8 candidate (clean loop on by default): "Forget my name.
    Forget storage label MINT-84." right after a question about the owner's files was taken by the clean loop as
    a follow-up and answered by its model; nothing was forgotten, and the reply said the forget could not be
    verified. Save/store/keep/retain captures are left out (their object can be a file another lane writes),
    and so are recall questions, whose words ("saved", "note") are also ordinary questions about files."""
    text = str(user_text or "").strip()
    if not text:
        return False
    if whole_memory_erase_request(text):
        return True
    if _judged_not_a_forget(text):
        # The memory lane already left this message to the other lanes (`_forget_dismisses_and_asks_else`); a lane
        # ahead of it must not wait for a forget that will not run. Read from the turn's judgement, never asked here.
        return False
    for sentence in _SENTENCE_SPLIT_RE.split(text):
        clause = _FORGET_ORDER_LEAD_IN_RE.sub("", sentence.strip(), count=1)
        if clause and _FORGET_RE.match(clause):
            return True
    lowered = " ".join(text.lower().split())
    if lowered in {"/memory", "what do you remember", "show memory"} or _MEMORY_INVENTORY_RE.fullmatch(lowered.strip(" ?.!")):
        return True
    if _parse_session_scope_command(text) is not None:
        return True
    capture = _memory_capture_match(text)
    if capture is None:
        return False
    verb = " ".join(str(capture.group("verb") or "").lower().split())
    fact = str(capture.group("fact") or "")
    return (verb not in _OBJECT_CAPTURE_VERBS and not _ANSWER_REQUEST_RE.search(fact)
            and not _is_a_reminiscence(fact, text))


def _memory_recall_value(text: str) -> str:
    """Render a stored fact's value while retaining the source text when it has no delimiter."""
    clean = " ".join(str(text or "").strip().strip(".!?").split())
    if ":" in clean:
        value = clean.rsplit(":", 1)[1].strip()
        if value:
            return value
    return clean


#: Words that frame a recall question rather than name the fact asked for.
_RECALL_FRAME_TERMS = frozenset(
    __import__("core.chat_housekeeping", fromlist=["query_terms"]).query_terms(
        "tell told say said mention mentioned remember remembered recall know chat chats another "
        "other earlier before previous conversation ask asked saved save me"
    )
)


def _memory_recall_response(
    query: str,
    *,
    access_policy: ContextAccessPolicy,
) -> str:
    lowered = " ".join(str(query or "").casefold().split())
    if any(marker in lowered for marker in _OTHER_CHAT_MEMORY_MARKERS) and not access_policy.allow_user_profile_context:
        # Only where cross-chat reading is not allowed. In the owner's own chat their saved memory
        # is readable from every chat and is searched below like any recall; mentions that were
        # never saved are the cross-chat recall lane's (core.agent_runtime.cross_chat_recall).
        return (
            "I can only access active memory from this chat; I don't have access to memory from another chat."
        )
    list_request = any(
        marker in lowered
        for marker in (
            "which exact facts",
            "what facts",
            "summarize only the facts",
            "summarise only the facts",
            "all the facts",
        )
    )
    stored_rows = list_memory_entries(access_policy=access_policy, limit=20)
    stale_request = False
    subject = ""
    if list_request:
        rows = stored_rows[:8]
    else:
        stale_request = any(
            marker in lowered
            for marker in (
                "old ",
                "previous ",
                "superseded",
                "obsolete",
                "without repeating",
                "do not repeat",
            )
        ) and not bool(
            re.search(
                r"\b(?:"
                r"(?:not|never|without)\s+(?:the\s+)?(?:old|previous|superseded|obsolete)"
                r"|(?:do\s+not|don't|never)\s+(?:include|mention|repeat|return|show|use)\s+"
                r"(?:the\s+)?(?:old|previous|superseded|obsolete)"
                r"|(?:exclude|omit)\s+(?:the\s+)?(?:old|previous|superseded|obsolete)"
                r")\b",
                lowered,
            )
        )
        subject_markers = (
            "identifier",
            "code",
            "marker",
            "route",
            "label",
            "port",
            "budget",
            "phrase",
            "note",
            "date",
        )
        subject = next(
            (
                marker
                for marker in subject_markers
                if re.search(rf"\b{re.escape(marker)}\b", lowered)
            ),
            "",
        )
        if stale_request:
            rows = []
        elif subject:
            rows = [
                row
                for row in stored_rows
                if subject in str(row.get("fact_key") or "").casefold()
                or subject in str(row.get("text") or "").casefold()
                or subject in {
                    str(token).casefold()
                    for token in row.get("keywords") or []
                }
            ][:4]
        else:
            rows = search_relevant_memory(
                query,
                access_policy=access_policy,
                limit=4,
            )
            # The best-matching rows only: measured 2026-11-11 on the installed build, "do you
            # remember my test hotel booking code?" answered the bike lock code beside the hotel
            # code, because both share "test" and "code". A row that matches fewer of the
            # question's words than the best one answers a different question.
            if len(rows) > 1:
                from core.chat_housekeeping import query_terms as _terms

                wanted = set(_terms(query))
                overlaps = [len(wanted & set(_terms(str(row.get("text") or "")))) for row in rows]
                best_overlap = max(overlaps)
                rows = [row for row, overlap in zip(rows, overlaps, strict=True) if overlap == best_overlap]
    if not list_request and len(rows) > 1:
        # The best-matching rows only, whichever branch selected them: "do you remember my test
        # hotel booking code?" listed the bike lock code beside it (both share "test", "code").
        from core.chat_housekeeping import query_terms as _terms

        wanted = set(_terms(query))
        overlaps = [len(wanted & set(_terms(str(row.get("text") or "")))) for row in rows]
        rows = [row for row, overlap in zip(rows, overlaps, strict=True) if overlap == max(overlaps)]
    if not list_request and not stale_request and not subject and rows:
        # A saved row answers only when it holds most of what was asked. "What did I tell you in
        # another chat about my test parking spot?" listed the hotel and bike-lock codes, which
        # share nothing with it but "test" (battery v8, 2026-11-11). Typed slot questions ("the
        # current exact identifier") are matched by their slot above, not here. With no such row
        # this lane has nothing to say, and the turn goes on to the cross-chat lane and the conversation.
        from core.chat_housekeeping import _doc_stems, _term_in
        from core.chat_housekeeping import query_terms as _terms

        asked = [term for term in _terms(query) if term not in _RECALL_FRAME_TERMS]
        if asked:
            rows = [
                row
                for row in rows
                if 2 * sum(1 for term in asked if _term_in(term, _doc_stems(str(row.get("text") or "")))) > len(asked)
            ]
    values: list[str] = []
    for row in rows:
        value = _memory_recall_value(str(row.get("text") or ""))
        if value and value.casefold() not in {item.casefold() for item in values}:
            values.append(value)

    if not values:
        if any(marker in lowered for marker in ("still active", "do you know", "from this chat")):
            return _NO_ACTIVE_MEMORY_RECORDED
        return _NO_ACTIVE_REMEMBERED_VALUE

    if list_request:
        if "two short sentences" in lowered:
            joined = "; ".join(values[:8])
            return (
                f"Active remembered facts in this chat: {joined}. "
                "No other active remembered facts were found."
            )
        return "Active remembered facts in this chat:\n" + "\n".join(
            f"- {value}" for value in values[:8]
        )
    if len(values) == 1:
        return f"From what you asked me to remember: {values[0]}."
    return "From what you asked me to remember: " + "; ".join(values[:4]) + "."


def _correction_values(body: str) -> list[str]:
    values: list[str] = []
    for match in _CORRECTION_VALUE_RE.finditer(str(body or "")):
        value = " ".join(match.group(0).split()).strip(" .,!?")
        if value and value.casefold() not in {item.casefold() for item in values}:
            values.append(value)
    return values


def ensure_memory_files() -> None:
    _ensure_memory_files(ensure_policy_table=_ensure_session_policy_table)


def _memory_persistence_suppressed(source_context: dict[str, Any] | None, session_id: str | None = None) -> bool:
    """True when this turn must execute but persist NOTHING to the shared memory store.

    Test/audit/eval drivers set source_context['memory_scope']='ephemeral' (or export
    VOOL_EPHEMERAL_MEMORY=1). A capability probe such as "append HELLO2 to vool_audit_probe.txt"
    then runs its real tool but never lands in conversation_log / session_summaries / memory_entries /
    user_heuristics — the stores whose cross-session/global recall would otherwise replay it inside an
    unrelated LIVE turn's prompt. Deliberately NOT keyed on PYTEST_CURRENT_TEST: the memory-pipeline
    unit tests assert that persistence happens.
    """
    import os

    ctx = source_context or {}
    if _forget_outcomes.turn_not_started(ctx):
        return True
    scope = str(ctx.get("memory_scope") or "").strip().lower()
    if scope in {"ephemeral", "audit", "test", "probe", "none"}:
        return True
    if ctx.get("persist_memory") is False or bool(ctx.get("ephemeral_memory")):
        return True
    # Private chat (core.private_chat): the turn was stamped private at the front door, or its chat
    # is private now. A chat whose switch cannot be read counts as private (fail closed).
    from core.private_chat import turn_is_private

    if turn_is_private(ctx, session_id):
        return True
    return str(os.environ.get("VOOL_EPHEMERAL_MEMORY") or "").strip().lower() in {"1", "true", "yes", "on"}


def _current_request_lineage() -> str:
    """A8 payload lineage: the A0 request id bound to the current dispatch, if
    any ('' on legacy/off-HTTP lanes — never fabricated)."""
    try:
        from core.semantic.semantic_admissions import current_request_id

        return str(current_request_id() or "")
    except Exception:
        return ""


def _attachment_receipt_fields(session_id: str, source_context: dict[str, Any] | None) -> dict[str, Any]:
    """`{"attachments": [...]}` for a turn that carried staged attachments; `{}` otherwise.

    Read from the ONE attachment authority by the turn id the ingress stamped, never from anything
    the client sent. An attachment nothing consumed by the time the answer is written is recorded
    as ignored -- there is no later reader.
    """
    turn_id = str((source_context or {}).get("attachment_turn_id") or "").strip()
    if not turn_id:
        return {}
    try:
        from core.chat_attachments import receipt_for_turn

        receipt = receipt_for_turn(session_id=session_id, turn_id=turn_id)
    except Exception:
        return {}
    if not receipt:
        return {}
    return {
        "attachments": [
            {**entry, "outcome": ("ignored" if entry.get("outcome") == "pending" else entry.get("outcome"))}
            for entry in receipt
        ]
    }


# ---- Transcript rows and the response-commit boundary ------------------------------------------
#
# The lane writers (chat surface, fast-command surface, turn reasoning) call
# ``append_conversation_event`` the moment they have text, which is BEFORE ``core.finalization``
# runs the publication and authorship gates and seals the answer. Measured on the served daemon
# (2026-09-06): the transcript held the model's pre-gate draft while the wire served the typed
# refusal, and every downstream memory writer had already mined that draft. A served turn whose
# ingress DECLARES its commit boundary (``source_context["transcript_commit_boundary"]``, stamped by
# the /api/chat door, which always frames the answer through ``finalize_answer``) is therefore STAGED
# here and written once, by the seal, with the committed bytes -- the response.commit boundary is the
# transcript's write boundary. Every other caller (channels, CLI, tests writing rows directly, lanes
# with no request lineage) keeps writing immediately, exactly as before.
_TRANSCRIPT_STAGE_LOCK = threading.Lock()
_STAGED_TRANSCRIPT_EVENTS: dict[str, list[dict[str, Any]]] = {}
#: Request ids whose ingress has declared a commit boundary and has not yet flushed it. A row is
#: staged only while its request's boundary is OPEN: a background writer that reuses a served
#: turn's context after the request ended (a worker thread carrying the copied contextvars) writes
#: at once instead of staging a row nobody would seal or flush. Guarded by
#: tests/test_transcript_persists_at_commit.py (writer outliving its request).
_OPEN_TRANSCRIPT_BOUNDARIES: set[str] = set()
#: A staged row nobody sealed or flushed within this window is written on the next staging call
#: with ``commit_state="unsealed"`` -- a turn that died between staging and commit must not lose
#: the user's message, and must not be recorded as a committed answer either.
_STAGED_TRANSCRIPT_MAX_AGE_S = 900.0
TRANSCRIPT_COMMIT_STATE_FIELD = "commit_state"
#: Stamped on the turn's source_context by an ingress that will seal the answer through
#: ``finalize_answer`` (and flush at request end). Only such turns stage their transcript row.
TRANSCRIPT_COMMIT_BOUNDARY_KEY = "transcript_commit_boundary"
TRANSCRIPT_COMMIT_STATE_COMMITTED = "committed"
TRANSCRIPT_COMMIT_STATE_UNSEALED = "unsealed"
TRANSCRIPT_COMMIT_STATE_NO_ANSWER = "no_answer_terminal"
#: The person stopped the turn before its answer was sealed. The row holds their message and an
#: EMPTY assistant side: no answer was published, so nothing of the turn's own text is kept (not
#: even a partly streamed answer). The page's stopped marker is painted from this state where the
#: transcript is shown (``/api/chat/history``, the export) and a later prompt sees the exchange as
#: closed, never as a reply. Written once, at the stop (``append_conversation_event`` with
#: ``stopped_request_id``).
TRANSCRIPT_COMMIT_STATE_STOPPED = "stopped"
#: The catalog key and English source of the words the page shows for a stopped answer.
_STOPPED_MARKER_KEY = "run.stopped_showing"
_STOPPED_MARKER_EN = "(stopped showing this answer)"
#: Request ids whose turn the person stopped while that request was still open. A stopped turn
#: keeps running until its worker notices the stop; whatever it writes under its request id
#: afterwards is a draft the person never saw and is dropped. Never evicted: an id leaves only at
#: its request-end flush (``flush_staged_conversation_events(..., request_end=True)``), which runs
#: once the turn's worker is done, and moves to ``_TRANSCRIPT_OUTCOMES``.
_LIVE_STOPPED_REQUESTS: set[str] = set()
#: How each ended request's transcript turn ended: through the seal or a flush
#: (``_OUTCOME_RECORDED``) or through a stop (``_OUTCOME_STOPPED``). Request ids are unique per
#: request (a Try again is a new request), so an entry never touches another turn. Bounded: the
#: oldest entries go first. In memory only.
_TRANSCRIPT_OUTCOMES: dict[str, str] = {}
_TRANSCRIPT_OUTCOMES_MAX = 512
_OUTCOME_RECORDED = "recorded"
_OUTCOME_STOPPED = "stopped"
#: The turn ended with the typed no-answer terminal: its row holds the person's message and no
#: answer. Final like a recorded answer (a later stop adds nothing).
_OUTCOME_NO_ANSWER = "no_answer"
# The seals that hold a claim (``_claim_transcript_seal`` .. ``_end_transcript_seal``), each with
# the Event a stop that lands meanwhile waits on, that stop's own record and when the claim was
# taken. An entry lives as long as its seal, and no longer than its request: the request-end flush
# and the stale sweep end a claim its seal never ended (see ``_end_abandoned_seal``).
_SEALS_IN_FLIGHT: dict[str, threading.Event] = {}
_STOPS_PENDING_SEAL: dict[str, dict[str, Any]] = {}
_SEAL_CLAIMED_AT: dict[str, float] = {}
# What a served turn learns from its exchange (memory extraction, the turn-context page), held
# until the transcript says how the turn ended (``_after_transcript_records``). The rule, the same
# for a streamed turn and a buffered one: learning reads only what the transcript recorded. An
# answer that was recorded is learned from; a turn that ended with no answer (the provider failed)
# is learned from with an empty answer, so the person's own message still counts and no draft
# nobody was shown does; a turn the person stopped teaches nothing. An entry lives no longer than
# its request's boundary. Private like the seal pair: it schedules work and reads or serves no
# memory, so it is not part of the module's reader-classified serving API.
_WORK_AFTER_RECORD: dict[str, list[Any]] = {}


def _after_transcript_records(request_id: str, work: Any) -> str:
    """Run ``work(answer)`` once ``request_id``'s turn is recorded; never for a stopped turn.

    The turn's worker reaches what it learns from the exchange before the seal may have run (the
    stream seals after the worker returns), so the decision is the transcript's, made once: a
    recorded turn runs the work (``"ran"``, now or when it is recorded: ``"held"``), a stop drops
    it (``"dropped"``). ``answer`` is ``""`` for a turn that ended with no answer (learn from the
    person's message alone) and None otherwise (the caller's own answer is the recorded one). A
    request without an open commit boundary runs it at once.
    """
    key = str(request_id or "")
    answer: str | None = None
    if key:
        with _TRANSCRIPT_STAGE_LOCK:
            if _stopped_locked(key):
                return "dropped"
            if not _recorded_locked(key) and (key in _OPEN_TRANSCRIPT_BOUNDARIES or key in _SEALS_IN_FLIGHT):
                # It runs later, on whichever thread records the answer: under this caller's own
                # context (its request binding and trust), never under the recorder's.
                import contextvars

                caller = contextvars.copy_context()
                _WORK_AFTER_RECORD.setdefault(key, []).append(lambda recorded: caller.run(work, recorded))
                return "held"
            if _TRANSCRIPT_OUTCOMES.get(key) == _OUTCOME_NO_ANSWER:
                answer = ""
    _run_held_work([work], answer)
    return "ran"


def _take_held_work_locked(key: str) -> list[Any]:
    """The work held for ``key``: what to run now, or nothing when the turn was stopped."""
    work = _WORK_AFTER_RECORD.pop(key, [])
    return [] if _stopped_locked(key) else work


def _run_held_work(work: list[Any], answer: str | None = None) -> None:
    for item in work:
        try:
            item(answer)
        except Exception:
            logging.getLogger(__name__).exception("work held for the transcript record failed")


def append_conversation_event(
    *,
    session_id: str,
    user_input: str,
    assistant_output: str,
    source_context: dict[str, Any] | None = None,
    response_class: str | None = None,
    access_policy: ContextAccessPolicy | None = None,
    persist_now: bool = False,
    stopped_request_id: str = "",
) -> str | None:
    """Record one user/assistant exchange in the conversation log and the derived memory stores.

    Under a served turn whose ingress declared its commit boundary (an A0 request id is bound and
    ``source_context["transcript_commit_boundary"]`` is set) the row is staged and written by
    ``core.finalization.finalize_answer`` with the committed bytes -- see the staging note above.
    ``persist_now`` is the explicit opt-out for a caller that owns its own commit semantics.
    ``stopped_request_id`` records that request's turn as stopped by the person: their message
    with an empty assistant side (``assistant_output`` is not stored; see ``_record_stopped_turn``)
    and returns what that stop decided; every other path returns None.
    """
    if _memory_persistence_suppressed(source_context, session_id):
        return
    # A follow-up rewritten for routing ("retry pls" run as the earlier request) is stored as what
    # the person typed. The rewrite never becomes their words in the chat.
    # The key is set only when the turn was rewritten for routing (core/agent_runtime/agent.py).
    if isinstance(source_context, dict) and str(source_context.get("_typed_user_text") or "").strip():
        user_input = str(source_context["_typed_user_text"])
    if stopped_request_id:
        return _record_stopped_turn(
            stopped_request_id, session_id=session_id, user_input=user_input, source_context=source_context
        )
    declared = bool((source_context or {}).get(TRANSCRIPT_COMMIT_BOUNDARY_KEY)) if isinstance(source_context, dict) else False
    request_id = "" if (persist_now or not declared) else _current_request_lineage()
    if request_id:
        staged = _stage_conversation_event(
            request_id,
            {
                "session_id": session_id,
                "user_input": user_input,
                "assistant_output": assistant_output,
                "source_context": source_context,
                "response_class": response_class,
                "access_policy": access_policy,
                "request_id": request_id,
            },
        )
        if staged != "closed":
            # "staged" waits for the seal; "dropped" is a stopped turn's late draft: it neither
            # adds a turn nor replaces the stopped one.
            return
    _write_conversation_event(
        session_id=session_id,
        user_input=user_input,
        assistant_output=assistant_output,
        source_context=source_context,
        response_class=response_class,
        access_policy=access_policy,
    )


def open_transcript_commit_boundary(request_id: str) -> None:
    """The served ingress declares that ``request_id``'s turn will be sealed by ``finalize_answer``
    or flushed at request end. Rows written under the id stage only while this is open."""
    key = str(request_id or "")
    if not key:
        return
    with _TRANSCRIPT_STAGE_LOCK:
        _OPEN_TRANSCRIPT_BOUNDARIES.add(key)


def transcript_commit_boundary_open(request_id: str) -> bool:
    key = str(request_id or "")
    if not key:
        return False
    with _TRANSCRIPT_STAGE_LOCK:
        return key in _OPEN_TRANSCRIPT_BOUNDARIES


def _stopped_locked(key: str) -> bool:
    return key in _LIVE_STOPPED_REQUESTS or _TRANSCRIPT_OUTCOMES.get(key) == _OUTCOME_STOPPED


def _recorded_locked(key: str) -> bool:
    """The turn's row is written and final: its answer, or its typed no-answer terminal."""
    return _TRANSCRIPT_OUTCOMES.get(key) in (_OUTCOME_RECORDED, _OUTCOME_NO_ANSWER)


def _note_transcript_outcome_locked(request_id: str, outcome: str) -> None:
    if outcome != _OUTCOME_STOPPED and _stopped_locked(request_id):
        return  # a stop is final: nothing written later turns it into a recorded answer
    _TRANSCRIPT_OUTCOMES.pop(request_id, None)
    _TRANSCRIPT_OUTCOMES[request_id] = outcome
    while len(_TRANSCRIPT_OUTCOMES) > _TRANSCRIPT_OUTCOMES_MAX:
        del _TRANSCRIPT_OUTCOMES[next(iter(_TRANSCRIPT_OUTCOMES))]


def _claim_transcript_seal(request_id: str) -> bool:
    """The seal's claim on ``request_id``, taken before the commit is built: one linearization point.

    False when the person's stop was recorded first: the turn is stopped and its answer must not be
    committed. True otherwise: from here a stop waits for the seal (see ``_end_transcript_seal``).
    """
    key = str(request_id or "")
    if not key:
        return True
    with _TRANSCRIPT_STAGE_LOCK:
        if _stopped_locked(key):
            return False
        if not _recorded_locked(key) and key not in _SEALS_IN_FLIGHT:
            _SEALS_IN_FLIGHT[key] = threading.Event()
            _SEAL_CLAIMED_AT[key] = time.monotonic()
        return True


def _end_transcript_seal(request_id: str, *, committed: bool) -> str:
    """Close the seal's claim. ``committed``: the answer was durably bound (it is the turn's record).

    A stop that arrived during the seal is recorded now when the seal failed (``"stopped"``), and
    is otherwise moot: the answer it raced was committed first (``"committed"``).
    """
    key = str(request_id or "")
    if not key:
        return "unknown"
    with _TRANSCRIPT_STAGE_LOCK:
        pending = _STOPS_PENDING_SEAL.pop(key, None)
        sealed = _SEALS_IN_FLIGHT.pop(key, None)
        _SEAL_CLAIMED_AT.pop(key, None)
        if sealed is not None and committed:
            _note_transcript_outcome_locked(key, _OUTCOME_RECORDED)
        held = _take_held_work_locked(key) if committed else []
    try:
        if committed:
            verdict = "committed"
        elif pending is not None:
            verdict = _record_stopped_turn(key, **pending)
        else:
            verdict = "released"
    finally:
        if sealed is not None:
            sealed.set()  # a stop waiting on this seal reads the verdict now
    _run_held_work(held)
    return verdict


def _end_abandoned_seal(request_id: str, why: str) -> bool:
    """End a seal claim on ``request_id`` that its seal never ended. True when one was ended.

    The seal ends its own claim in a ``finally``; this is for a claim that outlived its request (a
    seal that never reached that ``finally``), so a stop waiting on it is never left waiting. It
    ends as a failed seal does: a stop that arrived meanwhile is recorded, once, and nothing the
    turn held is learned (``_end_transcript_seal`` runs held work only for a committed answer).
    """
    key = str(request_id or "")
    with _TRANSCRIPT_STAGE_LOCK:
        if key not in _SEALS_IN_FLIGHT:
            return False
    LOGGER.warning("transcript seal for %s was still claimed at %s; ending it as not committed", key, why)
    _end_transcript_seal(key, committed=False)
    return True


def _transcript_request_stopped(request_id: str) -> bool:
    """True when the person stopped ``request_id``'s turn and its stopped row was recorded."""
    key = str(request_id or "")
    if not key:
        return False
    with _TRANSCRIPT_STAGE_LOCK:
        return _stopped_locked(key)


def _record_stopped_turn(
    request_id: str,
    *,
    session_id: str,
    user_input: str,
    source_context: dict[str, Any] | None = None,
) -> str:
    """Record a turn the person stopped, once: their message, an empty assistant side, ``stopped``.

    Called when the stop is acknowledged, while the turn's worker may still be running. Drafts the
    turn already staged are discarded (the person never saw them) and every later row under this
    request id is dropped. Returns ``"stopped"`` when this call recorded the turn,
    ``"already_stopped"`` when an earlier call did, ``"already_recorded"`` when the turn had
    already been written through its seal or a flush (that row is the record; nothing is added),
    and ``"unknown"`` without a request id (nothing can be keyed, so nothing is written).

    A stop that lands while the seal holds its claim waits for that seal (bounded by the seal
    itself: its ``finally`` always ends the claim) and then returns the seal's verdict: the answer
    was committed (``"already_recorded"``) or the bind failed and the stop was recorded
    (``"stopped"``).
    """
    key = str(request_id or "")
    if not key:
        return "unknown"
    with _TRANSCRIPT_STAGE_LOCK:
        if _stopped_locked(key):
            return "already_stopped"
        if _recorded_locked(key):
            return "already_recorded"
        if key in _SEALS_IN_FLIGHT:
            # The seal claimed this turn first and is binding its answer now. The stop waits for
            # that outcome: recorded as stopped if the seal fails, nothing more if it commits.
            _STOPS_PENDING_SEAL[key] = {"session_id": session_id, "user_input": user_input, "source_context": source_context}
            sealed = _SEALS_IN_FLIGHT[key]
        else:
            sealed = None
            if key in _OPEN_TRANSCRIPT_BOUNDARIES:
                # The request is still open: its request-end flush will retire the id.
                _LIVE_STOPPED_REQUESTS.add(key)
            else:
                _note_transcript_outcome_locked(key, _OUTCOME_STOPPED)
            _STAGED_TRANSCRIPT_EVENTS.pop(key, None)
            _OPEN_TRANSCRIPT_BOUNDARIES.discard(key)
            _WORK_AFTER_RECORD.pop(key, None)  # nothing is learned from a turn the person stopped
    if sealed is not None:
        sealed.wait()
        with _TRANSCRIPT_STAGE_LOCK:
            return "stopped" if _stopped_locked(key) else "already_recorded"
    _write_staged_row(
        {
            "session_id": session_id,
            "user_input": user_input,
            "assistant_output": "",
            "source_context": source_context,
            "response_class": None,
            "access_policy": None,
            "request_id": key,
        },
        assistant_text="",
        commit_state=TRANSCRIPT_COMMIT_STATE_STOPPED,
    )
    return "stopped"


def _stopped_marker_texts() -> frozenset[str]:
    """The stopped marker in every app language the page can show it in (exact, stripped)."""
    global _STOPPED_MARKER_CACHE
    if _STOPPED_MARKER_CACHE is None:
        texts = {_STOPPED_MARKER_EN}
        try:
            from core.i18n.catalog import catalog_for
            from core.i18n.locales import ui_catalog_tags

            for tag in ui_catalog_tags():
                text = catalog_for(tag).text(_STOPPED_MARKER_KEY)
                if text and text != _STOPPED_MARKER_KEY:
                    texts.add(text.strip())
        except Exception:
            LOGGER.warning("stopped marker catalog unavailable; English only")
        _STOPPED_MARKER_CACHE = frozenset(texts)
    return _STOPPED_MARKER_CACHE


_STOPPED_MARKER_CACHE: frozenset[str] | None = None


def _is_stopped_marker(text: Any) -> bool:
    """Whether an assistant message is the page's stopped marker (runtime status, not a reply)."""
    return str(text or "").strip() in _stopped_marker_texts()


def _stopped_marker_text(locale: str = "") -> str:
    """The stopped marker in ``locale`` (or the bound turn locale), painted for a stopped row."""
    try:
        from core.i18n.turn_locale import turn_text

        return turn_text(_STOPPED_MARKER_KEY, _STOPPED_MARKER_EN, locale)
    except Exception:
        return _STOPPED_MARKER_EN


def _stage_conversation_event(request_id: str, event: dict[str, Any]) -> str:
    """Stage ``event`` under ``request_id``: ``"staged"``, ``"dropped"`` or ``"closed"``.

    The stop check and the stage happen under one lock acquisition, so a writer racing the stop
    can never stage a draft after the stopped row was written. ``"closed"``: the request's
    boundary is not open (the caller writes the row at once, as a writer outliving its request).
    """
    stale: list[tuple[str, dict[str, Any]]] = []
    held: list[Any] = []
    now = time.monotonic()
    with _TRANSCRIPT_STAGE_LOCK:
        if _stopped_locked(request_id):
            outcome = "dropped"
        elif request_id in _OPEN_TRANSCRIPT_BOUNDARIES:
            _STAGED_TRANSCRIPT_EVENTS.setdefault(request_id, []).append({**event, "staged_at": now})
            outcome = "staged"
        else:
            outcome = "closed"
        for key in list(_STAGED_TRANSCRIPT_EVENTS):
            if key == request_id:
                continue
            rows = _STAGED_TRANSCRIPT_EVENTS[key]
            if rows and now - float(rows[0].get("staged_at") or now) > _STAGED_TRANSCRIPT_MAX_AGE_S:
                if not _stopped_locked(key):
                    stale.extend((key, row) for row in rows)
                del _STAGED_TRANSCRIPT_EVENTS[key]
                _OPEN_TRANSCRIPT_BOUNDARIES.discard(key)
                held.extend(_take_held_work_locked(key))
        # A seal claimed that long ago never ended (its request is gone): its turn is unknown, so it
        # fails closed -- it teaches nothing, and a stop waiting on it is recorded.
        stale_seals = [
            key for key, claimed_at in _SEAL_CLAIMED_AT.items()
            if key != request_id and now - claimed_at > _STAGED_TRANSCRIPT_MAX_AGE_S
        ]
        for key in stale_seals:
            _OPEN_TRANSCRIPT_BOUNDARIES.discard(key)
            _WORK_AFTER_RECORD.pop(key, None)
    for _key, row in stale:
        _write_staged_row(row, assistant_text=None, commit_state=TRANSCRIPT_COMMIT_STATE_UNSEALED)
    for key in stale_seals:
        _end_abandoned_seal(key, "the stale sweep")
    _run_held_work(held)
    return outcome


def has_staged_conversation_event(request_id: str) -> bool:
    key = str(request_id or "")
    if not key:
        return False
    with _TRANSCRIPT_STAGE_LOCK:
        return bool(_STAGED_TRANSCRIPT_EVENTS.get(key))


def persist_staged_conversation_event(
    *,
    request_id: str,
    committed_text: str,
    commit_state: str = TRANSCRIPT_COMMIT_STATE_COMMITTED,
    extra_fields: dict[str, Any] | None = None,
) -> bool:
    """Write the oldest row staged under ``request_id`` with the COMMITTED assistant bytes.

    Called by the seal. Returns False when nothing was staged (a lane that wrote immediately, a
    request that produced no transcript row) or when the person stopped the turn (its stopped
    row is the record) -- never an error, so a seal can never fail on it.
    """
    key = str(request_id or "")
    if not key:
        return False
    with _TRANSCRIPT_STAGE_LOCK:
        if _stopped_locked(key):
            _STAGED_TRANSCRIPT_EVENTS.pop(key, None)
            _WORK_AFTER_RECORD.pop(key, None)
            return False
        rows = _STAGED_TRANSCRIPT_EVENTS.get(key)
        if not rows:
            return False
        row = rows.pop(0)
        if not rows:
            del _STAGED_TRANSCRIPT_EVENTS[key]
        _note_transcript_outcome_locked(key, _OUTCOME_RECORDED)
        held = _take_held_work_locked(key)
    _write_staged_row(row, assistant_text=str(committed_text or ""), commit_state=commit_state, extra_fields=extra_fields)
    _run_held_work(held)
    return True


def flush_staged_conversation_events(
    request_id: str,
    *,
    commit_state: str = TRANSCRIPT_COMMIT_STATE_UNSEALED,
    assistant_text: str | None = None,
    request_end: bool = False,
) -> int:
    """Write every row still staged under ``request_id``.

    The request-end fallback: a turn that never reached the seal keeps the user's message and
    the lane's own text, marked ``unsealed`` (no gate rewrote it, so it is exactly what the
    transport had). A typed no-answer terminal passes ``assistant_text=""`` -- no answer was
    committed, and the row says so instead of carrying a draft nobody saw. A turn the person
    stopped writes nothing here (its stopped row is the record). ``request_end`` marks the served
    door's own end-of-request flush, which runs once the turn is done and retires a stopped id;
    a seal claim still open then is ended first (``_end_abandoned_seal``).
    """
    key = str(request_id or "")
    if not key:
        return 0
    if request_end:
        _end_abandoned_seal(key, "request end")
    no_answer = commit_state == TRANSCRIPT_COMMIT_STATE_NO_ANSWER
    with _TRANSCRIPT_STAGE_LOCK:
        rows = _STAGED_TRANSCRIPT_EVENTS.pop(key, [])
        _OPEN_TRANSCRIPT_BOUNDARIES.discard(key)
        if _stopped_locked(key):
            rows = []
            if request_end and key in _LIVE_STOPPED_REQUESTS:
                _LIVE_STOPPED_REQUESTS.discard(key)
                _note_transcript_outcome_locked(key, _OUTCOME_STOPPED)
        elif no_answer:
            _note_transcript_outcome_locked(key, _OUTCOME_NO_ANSWER)
        elif rows:
            _note_transcript_outcome_locked(key, _OUTCOME_RECORDED)
        # The boundary is closed: what the turn held runs now, unless the person stopped it. A turn
        # that ended with no answer learns from the person's message alone: the draft its worker
        # holds was never shown, so the work gets the recorded (empty) answer instead.
        held = _take_held_work_locked(key)
    for row in rows:
        _write_staged_row(row, assistant_text=assistant_text, commit_state=commit_state)
    _run_held_work(held, "" if no_answer else None)
    return len(rows)


def _write_staged_row(
    row: dict[str, Any],
    *,
    assistant_text: str | None,
    commit_state: str,
    extra_fields: dict[str, Any] | None = None,
) -> None:
    fields = {TRANSCRIPT_COMMIT_STATE_FIELD: str(commit_state or "")}
    if extra_fields:
        fields.update(extra_fields)
    try:
        _write_conversation_event(
            session_id=str(row.get("session_id") or ""),
            user_input=str(row.get("user_input") or ""),
            assistant_output=(
                str(row.get("assistant_output") or "") if assistant_text is None else assistant_text
            ),
            source_context=row.get("source_context"),
            response_class=row.get("response_class"),
            access_policy=row.get("access_policy"),
            request_id_override=str(row.get("request_id") or ""),
            extra_fields=fields,
        )
    except Exception:
        logging.getLogger(__name__).exception("staged transcript row could not be written")


def _write_conversation_event(
    *,
    session_id: str,
    user_input: str,
    assistant_output: str,
    source_context: dict[str, Any] | None = None,
    response_class: str | None = None,
    access_policy: ContextAccessPolicy | None = None,
    request_id_override: str | None = None,
    extra_fields: dict[str, Any] | None = None,
) -> None:
    # Audit/test/eval turns execute fully but must never enter the shared live memory store, or
    # cross-session/global recall will replay them into a real user's later prompt (this is how the
    # "vool_audit_probe.txt / HELLO2" audit strings leaked into a live chat turn).
    if _memory_persistence_suppressed(source_context, session_id):
        return
    ensure_memory_files()
    from core.reply_control_sanitizer import strip_reply_control_tokens
    from core.secret_redaction import redact_secrets
    history = _normalized_history((source_context or {}).get("conversation_history"))
    if access_policy is None:
        resolved_policy = ContextAccessPolicy.for_request(
            session_id=session_id,
            source_context=source_context,
        )
    else:
        resolved_policy = memory_entries.resolve_memory_access_policy(
            access_policy=access_policy,
            chat_id=session_id,
        )
    memory_policy = session_memory_policy(session_id)
    project_id = resolved_policy.project_id
    # Drop any leaked OpenClaw `NO_REPLY` control token so it never re-enters later turns as history
    # noise (a logged bare token was seen mutating a subsequent turn's context).
    assistant_text = strip_reply_control_tokens(str(assistant_output or ""))
    # Redact secrets ONCE and use the masked copies for the log AND every downstream memory writer
    # (facts, heuristics, session summary, dialogue), so a pasted password never persists anywhere.
    redacted_user = redact_secrets(str(user_input or ""))
    redacted_assistant = redact_secrets(assistant_text)
    # Source retention belongs to the selected runtime owner. A refused
    # profile log or summary must not discard the turn's retraction control.
    is_image_turn = False
    try:
        from core.execution.constants import image_generation_intent

        is_image_turn = bool(image_generation_intent(redacted_user))
    except Exception:
        is_image_turn = False
    # A team agent's turn (a session a team holds, or a request that says an agent wrote it) carries the
    # orchestrator's brief as its "user" side, not the owner speaking. The row is logged and marked
    # agent_session below; nothing that learns about the owner reads it: no statement index, no captured
    # fact or shorthand, no heuristic, no feedback signal, no session summary, no dense-profile refresh
    # (agent-team rows, 2026-11-12).
    from core.request_trust import turn_speaks_for_owner

    agent_turn = not turn_speaks_for_owner(source_context, session_id)
    # Every finalized turn retains its attributed source, including an
    # image brief. A fictional render subject remains evidence of an ask;
    # it is neither mined above nor indexed as a standing user assertion.
    try:
        from core.context_retrieval import store_turn

        semantic_result = store_turn(
            session_id,
            redacted_user,
            redacted_assistant,
            access_policy=resolved_policy,
            source_context=source_context,
            index_user_statements=not is_image_turn and not agent_turn,
        )
        if semantic_result.get("status") == "failed":
            LOGGER.warning(
                "semantic memory write rejected for chat %s: %s",
                session_id,
                semantic_result.get("reason", "unknown"),
            )
    except Exception as exc:
        LOGGER.warning(
            "semantic memory write unavailable for chat %s: %s",
            session_id,
            type(exc).__name__,
        )
    payload = {
        "ts": _utcnow(),
        "session_id": session_id,
        # A8 pass-001 payload lineage: the governing A0 request id at write
        # time ('' on legacy lanes — never fabricated). Serve-time gates and
        # erasure traversal bind derivatives back to finalizations via it.
        "request_id": (
            request_id_override if request_id_override is not None else _current_request_lineage()
        ),
        "project_id": project_id,
        "surface": str((source_context or {}).get("surface", "")),
        "platform": str((source_context or {}).get("platform", "")),
        "user": redacted_user[:4000],
        "assistant": redacted_assistant[:8000],
        "history_message_count": len(history),
        "share_scope": memory_policy["share_scope"],
        "realm_label": (
            memory_policy.get("realm_label")
            or share_scope_label(memory_policy["share_scope"])
        ),
        "restricted_terms": list(
            memory_policy.get("restricted_terms") or []
        ),
    }
    # The turn's attachment receipt rides the persisted user turn: names, kinds, sizes and what
    # became of each -- never contents, never a path. The transcript reader hands it back so the
    # chips a reload paints are the ones the runtime actually saw.
    payload.update(_attachment_receipt_fields(session_id, source_context))
    # A side answer given while a task ran names that task's turn (server-owned key, set by the
    # chat door only for a confirmed side answer): the transcript reader shows it inside that turn.
    _asked_inside = str((source_context or {}).get("followup_of_request_id") or "").strip()
    if _asked_inside:
        payload["followup_of_request_id"] = _asked_inside[:200]
    if extra_fields:
        payload.update(extra_fields)
    # A turn in a session a team bound to one of its agents is the agent's, not the owner's: its
    # "user" side is the orchestrator's task prompt. The row says so, so search and recall never
    # quote it back as something the owner said (agent-spending test, 2026-11-12). A turn whose request says an
    # agent wrote it is marked the same way, bound or not.
    if agent_turn:
        payload["agent_session"] = True
    # Serialize the whole write sequence: the append+trim and every downstream load-modify-rewrite
    # touch process-global shared files, so concurrent turns must not interleave.
    from contextlib import ExitStack

    from core.memory.revocation import writing

    fence = ExitStack()
    try:
        # The serialized writer row defines the carriers. Live routing objects
        # in source_context are not transcript fields and cannot veto a write.
        fence.enter_context(writing(payload, session_id))
    except Exception as exc:
        fence.close()
        LOGGER.warning("conversation persistence refused: %s", type(exc).__name__)
        return
    # A stopped turn has no reply: nothing assistant-side is mined from it (no dialogue reply, no
    # topic closure, no implicit feedback, no answered exchange in the session summary).
    stopped_turn = str((extra_fields or {}).get(TRANSCRIPT_COMMIT_STATE_FIELD) or "") == TRANSCRIPT_COMMIT_STATE_STOPPED
    with fence, _MEMORY_WRITE_LOCK:
        path = conversation_log_path()
        append_sequenced_jsonl(path, payload)
        _trim_jsonl_file(path, max_bytes=_MAX_CONVERSATION_LOG_BYTES)
        if stopped_turn:
            if not agent_turn:
                _auto_capture_memory(session_id=session_id, user_input=redacted_user, project_id=project_id)
                _update_user_heuristics(session_id=session_id, user_input=redacted_user, project_id=project_id)
                refresh_operator_dense_profile(session_id=session_id)
            return
        _record_assistant_dialogue_turn(
            session_id=session_id,
            assistant_output=redacted_assistant,
        )
        _close_failed_dialogue_topic_if_needed(
            session_id=session_id,
            user_input=redacted_user,
            assistant_output=redacted_assistant,
            response_class=response_class,
        )
        # An image-generation turn's text describes the RENDER SUBJECT, not the user. Harvesting it
        # as a fact/preference/"recent ask" is what let an image prompt ("Rick and Morty ... 4K")
        # bleed into the operator profile and make the model confabulate the user's name. Log the
        # turn (above) but never mine a render prompt for standing user facts. An agent's brief is not mined
        # either: the dialogue record and topic closure above are the agent's own session's, nothing below is.
        if not is_image_turn and not agent_turn:
            _auto_capture_memory(
                session_id=session_id,
                user_input=redacted_user,
                project_id=project_id,
            )
            _update_user_heuristics(
                session_id=session_id,
                user_input=redacted_user,
                project_id=project_id,
            )
            _detect_implicit_feedback(
                session_id=session_id,
                user_input=redacted_user,
                assistant_output=redacted_assistant,
            )
            _update_session_summary(
                session_id=session_id,
                user_input=redacted_user,
                assistant_output=redacted_assistant,
                project_id=project_id,
                access_policy=resolved_policy,
            )
        if not agent_turn:
            refresh_operator_dense_profile(session_id=session_id)
        try:
            from core.active_context_capsule import create_shadow_capsule

            create_shadow_capsule(
                chat_id=session_id,
                project_id=project_id,
                user_text=redacted_user,
                request_id=_current_request_lineage(),
            )
        except Exception as exc:
            LOGGER.warning(
                "context capsule shadow update failed for chat %s: %s",
                session_id,
                type(exc).__name__,
            )



#: Assistant-authored artifacts that belong in a chat's TRANSCRIPT but in none of the
#: memory derived from it. The kind is typed so a reader can tell an artifact from a
#: turn without parsing prose.
ARTIFACT_KIND_COUNCIL_SUMMARY = "council_summary"


@fenced_writer
def append_assistant_artifact_event(
    *,
    session_id: str,
    text: str,
    artifact_kind: str,
    artifact: dict[str, Any] | None = None,
) -> bool:
    """Persist ONE assistant-authored artifact into a chat's transcript — and nothing else.

    A council verdict, unlike a turn, has no user side. Routing it through
    :func:`append_conversation_event` would have manufactured one: that function's whole
    downstream — dialogue turns, fact capture, heuristics, implicit feedback, the session
    summary, the dense operator profile and the semantic store — reads the pair as
    something the operator said and the assistant answered. A council summary naming a
    root cause is not the operator's preference, and mining it as one is how an artifact
    becomes a fabricated memory of a conversation that never happened.

    So this is the smallest seam that does the one needed thing: append the row the
    transcript reader serves, with ``user`` empty and a typed ``artifact_kind``, and call
    none of the mining paths. ``recent_conversation_events`` — the reader every recall
    path uses — skips artifact rows unless a caller explicitly asks for them, so the
    non-pollution holds at the READ side too and does not depend on every future writer
    remembering this rule.

    Returns True when a row was written; False when there is no chat to write it to.
    """
    chat_id = str(session_id or "").strip()
    body = str(text or "").strip()
    kind = str(artifact_kind or "").strip()
    if not chat_id or not body or not kind:
        return False
    ensure_memory_files()
    from core.secret_redaction import redact_secrets

    memory_policy = session_memory_policy(chat_id)
    payload = {
        "ts": _utcnow(),
        "session_id": chat_id,
        "request_id": _current_request_lineage(),
        "project_id": ContextAccessPolicy.for_request(session_id=chat_id).project_id,
        "surface": "artifact",
        "platform": "",
        # No user side, ever. An empty string is the truth here; a synthesized prompt
        # ("summarize the council") would be a message the operator never sent.
        "user": "",
        "assistant": redact_secrets(body)[:8000],
        "artifact_kind": kind,
        "artifact": dict(artifact or {}),
        "history_message_count": 0,
        "share_scope": memory_policy["share_scope"],
        "realm_label": (
            memory_policy.get("realm_label")
            or share_scope_label(memory_policy["share_scope"])
        ),
        "restricted_terms": list(memory_policy.get("restricted_terms") or []),
    }
    with _MEMORY_WRITE_LOCK:
        path = conversation_log_path()
        append_sequenced_jsonl(path, payload)
        _trim_jsonl_file(path, max_bytes=_MAX_CONVERSATION_LOG_BYTES)
    return True


def _close_failed_dialogue_topic_if_needed(
    *,
    session_id: str,
    user_input: str,
    assistant_output: str,
    response_class: str | None,
) -> None:
    normalized_session = str(session_id or "").strip()
    normalized_output = " ".join(str(assistant_output or "").split()).strip()
    normalized_class = str(response_class or "").strip().lower()
    if not normalized_session or not normalized_output:
        return
    if not _assistant_failure_closes_topic(normalized_output, response_class=normalized_class):
        return
    state = get_dialogue_session(normalized_session)
    last_subject = str(state.get("last_subject") or "").strip() or None
    topic_hints = [str(item).strip() for item in list(state.get("topic_hints") or []) if str(item).strip()]
    current_user_goal = str(state.get("current_user_goal") or "").strip() or None
    assistant_commitments = [str(item).strip() for item in list(state.get("assistant_commitments") or []) if str(item).strip()]
    unresolved_followups = [str(item).strip() for item in list(state.get("unresolved_followups") or []) if str(item).strip()]
    if not any([last_subject, topic_hints, current_user_goal, assistant_commitments, unresolved_followups]):
        return
    archive_dialogue_topic(
        normalized_session,
        last_subject=last_subject,
        topic_hints=topic_hints,
        current_user_goal=current_user_goal,
        assistant_commitments=assistant_commitments,
        unresolved_followups=unresolved_followups,
        closure_status="unresolved",
        closure_reason="assistant_failure",
        closing_user_input=user_input,
        closing_assistant_output=normalized_output,
    )
    update_dialogue_session(
        normalized_session,
        last_subject=last_subject,
        topic_hints=topic_hints,
        last_intent_mode=str(state.get("last_intent_mode") or "").strip() or None,
        current_user_goal="",
        assistant_commitments=[],
        unresolved_followups=[],
        user_stance=str(state.get("user_stance") or "").strip() or None,
        emotional_tone=str(state.get("emotional_tone") or "").strip() or None,
    )


def _assistant_failure_closes_topic(text: str, *, response_class: str) -> bool:
    if response_class in {"task_failed_user_safe", "system_error_user_safe"}:
        return True
    lowered = str(text or "").strip().lower()
    failure_prefixes = (
        "i couldn't ",
        "i can't ",
        "i cant ",
        "i cannot ",
        "sorry, i couldn't ",
        "sorry, i can't ",
        "sorry, i cant ",
        "sorry, i cannot ",
        "i checked, but i couldn't ",
    )
    return any(lowered.startswith(prefix) for prefix in failure_prefixes)


def _assistant_text_unavailable(assistant_text: str, request_id: str) -> bool:
    """A8 serve-time re-verification: is this assistant payload WITHHELD/ERASED?

    Lineage first (the event's governing request), content-hash verdict second
    (covers legacy pre-lineage turns via the erasure digest tombstone). No
    read-once-trust: the availability verdict is re-read on every hydration.
    """
    try:
        from core.finalization import (
            AVAILABILITY_ERASED,
            AVAILABILITY_WITHHELD,
            get_finalization_by_request_id,
            payload_availability_for_text,
        )
        from core.grounding_publication import is_typed_refusal_text

        # A published grounding REFUSAL is not answer content: it is the runtime saying it
        # declined, and it names the declined request verbatim so the reader knows which ask was
        # refused. That echo is right in front of a reader and wrong in a later prompt, and the
        # harm is the one this gate already exists to prevent -- "the model would re-quote or
        # re-synthesize it". Measured live 2026-09-09 on the built app, three turns, one chat:
        #
        #   U: Compare electric cars and gasoline cars on purchase cost, range and emissions.
        #   A: I can't publish an answer to this ... (request: "Compare electric cars and ...")
        #   U: Answer in exactly 3 bullet points: why is the sky blue?
        #   A: - Electric cars typically have higher purchase costs than gasoline cars ...
        #
        # The next question was answered with the PREVIOUS question's subject, silently. It
        # reproduces only after a refusal: the same question in a fresh session, and after an
        # ANSWERED turn, both answer the sky correctly. The runtime had asked the right question --
        # the runtime events show no rewrite -- so what carried the old request forward was this
        # hydration replaying the refusal, request echo and all, as though it were an answer.
        # A refusal is available to the READER; it is not material for the next prompt.
        if is_typed_refusal_text(assistant_text):
            return True

        if str(request_id or "").strip():
            try:
                row = get_finalization_by_request_id(
                    str(request_id), principal="owner_local"
                )
            except Exception:
                row = None
            if row is not None:
                availability = str(row.get("availability") or "")
                return availability in (AVAILABILITY_WITHHELD, AVAILABILITY_ERASED)
        verdict = payload_availability_for_text(assistant_text)
        return verdict in (AVAILABILITY_WITHHELD, AVAILABILITY_ERASED)
    except Exception:
        # PASS-002 fail-closed with absence discrimination: when an A8 store
        # is HOSTED but cannot answer, uncertainty never resolves into
        # serving governed content (suppress). When no A8 store is hosted
        # here at all, these bytes are ungoverned legacy truth.
        from core.finalization import governance_store_ready

        return governance_store_ready()


def augment_history_from_session_log(
    history: list[dict[str, str]] | None,
    *,
    session_id: str,
    user_text: str,
    limit: int = 6,
) -> list[dict[str, str]]:
    normalized_history = [dict(item) for item in list(history or []) if isinstance(item, dict)]
    from core.memory.revocation import authorize_payload

    current = normalized_history[-1:] if normalized_history and (
        normalized_history[-1].get("role") == "user"
        and str(normalized_history[-1].get("content") or "").strip() == str(user_text or "").strip()
    ) else []
    historical = normalized_history[:-1] if current else normalized_history
    if historical and not authorize_payload(historical, session_id):
        return current
    if len(normalized_history) > 1:
        # A9/A8: client-held transcripts must clear the same erasure gate as hydrated
        # session-log events. An ERASED payload that survives only in the caller's copy
        # otherwise re-enters prompts here and decays erasure back into persisted outputs.
        from core.context_history_authority import (
            assistant_text_is_runtime_failure_notice,
            closed_exchange_marker,
            failed_exchange_marker,
        )

        gated: list[dict[str, str]] = []
        for item in normalized_history:
            content = str(item.get("content") or "")
            if (
                str(item.get("role") or "").strip().lower() == "assistant"
                and _assistant_text_unavailable(content, "")
            ):
                # The payload is suppressed; the exchange is CLOSED, not left open. Dropping this
                # row alone stranded the user's request as an unanswered ask and the model served
                # it on a later turn -- defeating the very refusal that suppressed the payload.
                gated.append(closed_exchange_marker())
                continue
            # A runtime NO-ANSWER notice closes its exchange: in a prompt it holds the failed
            # request open beside the current message (2026-09-15 incident), so the model must
            # see the lifecycle, not the notice.
            if (
                str(item.get("role") or "").strip().lower() == "assistant"
                and assistant_text_is_runtime_failure_notice(content)
            ):
                gated.append(failed_exchange_marker())
                continue
            # A stopped turn's marker (painted by the page or by /api/chat/history) is status, not
            # a reply: the exchange is closed, and the model never reads the marker as its words.
            if str(item.get("role") or "").strip().lower() == "assistant" and _is_stopped_marker(content):
                gated.append(closed_exchange_marker())
                continue
            gated.append(item)
        return gated
    normalized_session = str(session_id or "").strip()
    normalized_user = str(user_text or "").strip()
    if not normalized_session or not normalized_user:
        return normalized_history

    hydrated_history: list[dict[str, str]] = []
    for event in recent_conversation_events(normalized_session, limit=max(1, int(limit))):
        if not isinstance(event, dict):
            continue
        event_user = str(event.get("user") or "").strip()
        event_assistant = str(event.get("assistant") or "").strip()
        if event_user:
            hydrated_history.append({"role": "user", "content": event_user})
        if not event_assistant and str(event.get(TRANSCRIPT_COMMIT_STATE_FIELD) or "") == TRANSCRIPT_COMMIT_STATE_STOPPED:
            # The person stopped this turn: no reply exists, and the request is not left open.
            from core.context_history_authority import closed_exchange_marker

            hydrated_history.append(closed_exchange_marker())
            continue
        if event_assistant:
            # A8 availability gate (R2 resurrection): a WITHHELD/ERASED payload
            # must never re-enter a live prompt — the model would re-quote or
            # re-synthesize it. Lineage (request_id) is authoritative; the
            # content-hash verdict covers legacy unlineaged turns.
            if _assistant_text_unavailable(event_assistant, str(event.get("request_id") or "")):
                from core.context_history_authority import closed_exchange_marker

                hydrated_history.append(closed_exchange_marker())
                continue
            # A runtime NO-ANSWER notice closes its exchange rather than re-entering the next
            # prompt holding the failed request open (2026-09-15 incident).
            from core.context_history_authority import (
                assistant_text_is_runtime_failure_notice,
                failed_exchange_marker,
            )

            if assistant_text_is_runtime_failure_notice(event_assistant):
                hydrated_history.append(failed_exchange_marker())
                continue
            hydrated_history.append({"role": "assistant", "content": event_assistant})

    if not hydrated_history:
        return normalized_history

    if normalized_history:
        last_message = normalized_history[-1]
        if (
            str(last_message.get("role") or "").strip().lower() == "user"
            and str(last_message.get("content") or "").strip() == normalized_user
        ):
            return [*hydrated_history, *normalized_history]
    return [*hydrated_history, {"role": "user", "content": normalized_user}]


def memory_lifecycle_snapshot(
    *,
    session_id: str,
    query_text: str = "",
    topic_hints: list[str] | None = None,
    recent_limit: int = 6,
    memory_limit: int = 4,
    heuristic_limit: int = 4,
    summary_limit: int = 3,
    access_policy: ContextAccessPolicy | None = None,
) -> dict[str, Any]:
    ensure_memory_files()
    normalized_session = str(session_id or "").strip()
    if not normalized_session:
        raise ValueError("session_id is required")
    resolved_policy = memory_entries.resolve_memory_access_policy(
        access_policy=access_policy,
        chat_id=normalized_session,
    )
    recent = recent_conversation_events(normalized_session, limit=max(1, int(recent_limit))) if normalized_session else []
    recent_user_turns = [
        str(item.get("user") or "").strip()
        for item in recent
        if str(item.get("user") or "").strip()
    ]
    inferred_query = str(query_text or "").strip()
    if not inferred_query and recent_user_turns:
        inferred_query = " ".join(recent_user_turns[-2:])
    normalized_topic_hints = [
        str(item).strip()
        for item in list(topic_hints or [])
        if str(item).strip()
    ]
    if not normalized_topic_hints and inferred_query:
        normalized_topic_hints = _keyword_tokens(inferred_query, limit=6)

    skip_durable_selection = _should_skip_durable_snapshot_selection(
        query_text=inferred_query,
        recent_user_turns=recent_user_turns,
    )
    relevant_memory: list[dict[str, Any]] = []
    session_summaries: list[dict[str, Any]] = []
    heuristics: list[dict[str, Any]] = []
    if not skip_durable_selection and inferred_query:
        relevant_memory = [
            row
            for row in search_relevant_memory(
                inferred_query,
                access_policy=resolved_policy,
                topic_hints=normalized_topic_hints,
                limit=max(1, int(memory_limit)),
            )
            if float(row.get("score") or 0.0) >= 0.35
        ]
        session_summaries = [
            row
            for row in search_session_summaries(
                inferred_query,
                access_policy=resolved_policy,
                topic_hints=normalized_topic_hints,
                limit=max(1, int(summary_limit)),
                exclude_session_id=normalized_session or None,
            )
            if float(row.get("score") or 0.0) >= 0.45
        ]
    if not skip_durable_selection and (inferred_query or normalized_topic_hints):
        heuristics = [
            row
            for row in search_user_heuristics(
                inferred_query,
                access_policy=resolved_policy,
                topic_hints=normalized_topic_hints,
                limit=max(1, int(heuristic_limit)),
            )
            if float(row.get("score") or 0.0) >= 0.40
        ]
    dense_profile = (
        dict(load_operator_dense_profile() or {})
        if resolved_policy.allow_user_profile_context
        else {}
    )
    policy = session_memory_policy(normalized_session)

    recent_turns = [
        {
            "ts": str(item.get("ts") or "").strip(),
            "user": _trim_text(str(item.get("user") or ""), 180),
            "assistant": _trim_text(str(item.get("assistant") or ""), 220),
        }
        for item in recent
    ]
    selection_summary = (
        f"query `{_trim_text(inferred_query or 'recent session context', 90)}` selected "
        f"{len(relevant_memory)} durable memory entries, "
        f"{len(session_summaries)} prior session summaries, and "
        f"{len(heuristics)} heuristic signals."
    )
    return {
        "session_id": normalized_session,
        "selection_query": inferred_query,
        "topic_hints": normalized_topic_hints,
        "share_scope": str(policy.get("share_scope") or "local_only"),
        "realm_label": str(policy.get("realm_label") or share_scope_label(policy.get("share_scope"))),
        "restricted_terms": list(policy.get("restricted_terms") or []),
        "recent_conversation_event_count": len(recent),
        "recent_turns": recent_turns,
        "recent_user_turns": recent_user_turns[-3:],
        "relevant_memory_count": len(relevant_memory),
        "relevant_memory": [
            {
                "text": _trim_text(str(item.get("text") or ""), 180),
                "category": str(item.get("category") or "").strip(),
                "score": float(item.get("score") or 0.0),
                "share_scope": str(item.get("share_scope") or "").strip(),
            }
            for item in relevant_memory
        ],
        "session_summary_count": len(session_summaries),
        "session_summaries": [
            {
                "session_id": str(item.get("session_id") or "").strip(),
                "summary": _trim_text(str(item.get("summary") or ""), 220),
                "score": float(item.get("score") or 0.0),
            }
            for item in session_summaries
        ],
        "heuristic_count": len(heuristics),
        "user_heuristics": [
            {
                "category": str(item.get("category") or "").strip(),
                "signal": str(item.get("signal") or "").strip(),
                "text": _trim_text(str(item.get("text") or ""), 140),
                "score": float(item.get("score") or 0.0),
                "mentions": int(item.get("mentions") or 0),
            }
            for item in heuristics
        ],
        "dense_profile": {
            "dense_summary": _trim_text(str(dense_profile.get("dense_summary") or ""), 280),
            "response_style": list(dense_profile.get("response_style") or []),
            "source_preferences": list(dense_profile.get("source_preferences") or []),
            "preferred_stacks": list(dense_profile.get("preferred_stacks") or []),
            "active_projects": list(dense_profile.get("active_projects") or []),
            "last_session_id": str(dense_profile.get("last_session_id") or "").strip(),
        },
        "selection_summary": selection_summary,
    }


def _should_skip_durable_snapshot_selection(
    *,
    query_text: str,
    recent_user_turns: list[str],
) -> bool:
    normalized_query = " ".join(str(query_text or "").lower().split())
    if any(marker in normalized_query for marker in _SNAPSHOT_UTILITY_MARKERS):
        return True
    query_tokens = set(_keyword_tokens(normalized_query, limit=8))
    if query_tokens and query_tokens.issubset(_SNAPSHOT_GENERIC_OPERATION_TOKENS):
        return True
    recent_tokens = set(_keyword_tokens(" ".join(recent_user_turns[-3:]), limit=24))
    return bool(
        query_tokens
        and query_tokens.issubset(_SNAPSHOT_GENERIC_OPERATION_TOKENS)
        and recent_tokens & _SNAPSHOT_GENERIC_OPERATION_TOKENS
    )


def _capture_object_is_another_lanes_effect(verb: str, text: str) -> bool:
    """Whether this storage request's OBJECT is an effect the operator lane owns.

    Measured on the served path (revision-5 served journeys, first run): 'save a note to Apple Notes
    titled "Night shift handover" with: ...' was answered "Locked in. I'll remember that." -- no note,
    no delivery attempt, and a memory the user did not ask for -- because this lane runs before the
    operator lane and `save` is one of its capture verbs. `_WORKSPACE_SAVE_RE` already hands file saves
    on; this is the same rule for every effect, decided by the operator lane's OWN parser rather than a
    second vocabulary kept here.

    Two limits keep statements memories. Only the object-taking verbs qualify: "remember that I save a
    note for the landlord every Friday" is a statement about a habit, although its words parse as a note
    save. And only effects count: a storage verb never asks for a read, so "keep in mind I am usually
    free Tuesday afternoon for a slot" stays a memory although the availability reader recognizes its
    words.
    """
    if " ".join(str(verb or "").casefold().split()) not in _OBJECT_CAPTURE_VERBS:
        return False
    from core.operator.models import READ_ONLY_OPERATOR_KINDS
    from core.operator.parser import parse_operator_action_intent

    intent = parse_operator_action_intent(text)
    return intent is not None and intent.kind not in READ_ONLY_OPERATOR_KINDS


def _capture_object_is_a_set_or_picture(verb: str, text: str) -> bool:
    """Whether an object-taking storage request saves a creative set or re-saves a picture (never a statement)."""
    if " ".join(str(verb or "").casefold().split()) not in _OBJECT_CAPTURE_VERBS:
        return False
    from core.creative_set import set_save_request
    from core.execution.constants import picture_edit_request

    return set_save_request(text) is not None or picture_edit_request(text)


#: The answer to a forget a team agent's brief carries: the brief is not the owner speaking, and a forget cannot be
#: undone, so an agent never erases what the owner saved (as it never takes back a standing instruction).
AGENT_TURN_FORGET_REFUSED = (
    "This chat belongs to a team agent, so nothing was forgotten. "
    "Ask me in your own chat and I'll forget it there."
)


def _agent_turn_forget_refusal(user_text, *, session_id, source_context):
    """A forget in a team agent's turn, refused before any erasure starts. Recorded as this turn's forget outcome
    (not started), so the reply stands as the executor's own and claims nothing was removed."""
    parsed = _FORGET_RE.match(user_text)
    return _forget_outcomes.record(
        AGENT_TURN_FORGET_REFUSED, request=user_text, session=session_id or "", source_context=source_context,
        argument=parsed.group(1) if parsed else user_text, status="not_started",
        stores={"agent_turn": {"status": "refused"}},
    )


#: The answer to a forget given in a private chat. A private chat saves nothing, so it holds nothing of its own to
#: forget; what the words would erase is a fact saved from another chat. Measured on the real app (2a3f9786, the
#: required qa set): with "my darts partner is Osgood." kept from a normal chat, "forget my darts partner." in a
#: private chat answered "Forget applied. Removed 1 memory entry." and no chat knew the partner after. A forget
#: cannot be undone and a private chat leaves no record of having given it, so it erases nothing outside itself.
PRIVATE_CHAT_FORGET_REFUSED = (
    "Private chat is on, so nothing was forgotten. "
    "Ask me in a normal chat and I'll forget it there."
)


def _private_chat_forget_refusal(user_text, *, session_id, source_context):
    """A forget in a private chat, refused before any barrier or erasure starts (recorded as not started)."""
    parsed = _FORGET_RE.match(user_text)
    return _forget_outcomes.record(
        PRIVATE_CHAT_FORGET_REFUSED, request=user_text, session=session_id or "", source_context=source_context,
        argument=parsed.group(1) if parsed else user_text, status="not_started",
        stores={"private_chat": {"status": "refused"}},
    )


def _forget_start_failure(user_text, *, session_id, source_context, started):
    reply = ("Forget could not be verified as fully applied: independent revocation authority is unavailable. Please retry the forget."
             if started else
             "Nothing was forgotten. The forget did not start because its revocation barrier could not be verified. Please try again.")
    parsed = _FORGET_RE.match(user_text)
    return True, _forget_outcomes.record(
        reply, request=user_text, session=session_id or "", source_context=source_context,
        argument=parsed.group(1) if parsed else user_text, status="failed" if started else "not_started",
        stores={"independent_revocation": {"status": "incomplete", "started": bool(started)}},
    )


def _preadmit_forget_turn(user_text, *, session_id, source_context):
    """Persist admission before turn adaptation, checkpoints or profile effects."""
    from contextlib import ExitStack
    from hashlib import sha256
    from pathlib import Path

    from core.memory import revocation
    from core.memory.command_result import _owner_identity, forget_demand_targets, requires_forget_outcome
    from core.runtime_paths import active_vool_home
    from core.within_turn_retraction import intake_request_text

    live_text = intake_request_text(user_text)
    if not requires_forget_outcome({}, user_input=live_text, source_context=source_context):
        return False, None
    from core.request_trust import turn_speaks_for_owner

    if not turn_speaks_for_owner(source_context, str(session_id or "")):
        # A team agent's brief erases nothing of the owner's: refused before any barrier or erasure begins.
        return True, _agent_turn_forget_refusal(user_text, session_id=session_id, source_context=source_context)
    from core.private_chat import turn_is_private

    if turn_is_private(source_context, session_id):
        return True, _private_chat_forget_refusal(user_text, session_id=session_id, source_context=source_context)
    owner = dict(request=user_text, session=session_id, source_context=source_context)
    if _forget_outcomes.admission(**owner) is not None:
        return True, None
    identity = _owner_identity(user_text, session_id, source_context)
    if not identity:
        return True, _forget_start_failure(user_text, session_id=session_id, source_context=source_context, started=False)[1]
    runtime_home = str((source_context or {}).get("runtime_home") or "").strip()
    homes = {active_vool_home(), Path(runtime_home).resolve() if runtime_home else active_vool_home()}
    operations = []
    marker = sha256(repr((session_id, sorted(forget_demand_targets(user_text)))).encode("utf-8")).hexdigest()
    try:
        with ExitStack() as locks:
            for home in sorted(homes):
                locks.enter_context(revocation.serialized(home))
            operations = revocation.begin_group(session_id, marker, homes, _kind="admission")
            _forget_outcomes.admit(operations, **owner)
    except Exception as exc:
        if operations:
            _forget_outcomes.admit(operations, **owner)
        return True, _forget_start_failure(
            user_text, session_id=session_id, source_context=source_context,
            started=bool(operations) or getattr(exc, "started", False),
        )[1]
    return True, None


def _finish_forget_turn_admission(result, *, user_text, session_id, source_context):
    """Only the canonical terminal with executor-owned completion retires admission."""
    from contextlib import ExitStack

    from core.memory import revocation
    from core.memory.command_result import verified_forget_outcome

    if (source_context or {}).get("planned_subturn"):
        return result
    owner = dict(request=user_text, session=session_id, source_context=source_context)
    operations = _forget_outcomes.admission(**owner)
    if operations is None:
        return result
    execution = verified_forget_outcome(
        result, user_input=user_text, session_id=session_id, source_context=source_context,
    )
    if execution is None or not _forget_outcomes.admission_ready(**owner):
        return result
    try:
        with ExitStack() as locks:
            for home, _ in sorted(operations):
                locks.enter_context(revocation.serialized(home))
            for home, operation in operations:
                revocation.complete(operation, home)
            _forget_outcomes.release_admission(**owner)
    except Exception:
        _, failure = _forget_start_failure(user_text, session_id=session_id, source_context=source_context, started=True)
        return {**result, "response": failure, "_memory_command_outcome": failure}
    return result


def _removal_object_is_a_contact(text: Any) -> bool:
    try:
        from core.contacts.requests import removal_object_is_a_contact

        return removal_object_is_a_contact(str(text or ""))
    except Exception:
        return False


def _command_erasure_fence(fn):
    import functools
    @functools.wraps(fn)
    def wrapped(user_text, **kwargs):
        if _removal_object_is_a_contact(user_text):
            # A saved contact is the Contacts owner's record and is deleted there, with its own approval. Taken here,
            # "So erase the contact for Ines Halloran" answered "Forget applied. Removed 1 memory entry" and the contact
            # stayed (real-app check v3 on fe98e849, 2026-11-22).
            return False, ""
        if not _FORGET_RE.match(str(user_text or "").strip()):
            # An order given with other words in front is carried out as the order it is, under the same fence.
            try:
                asked = _forget_order_in_other_words(
                    user_text, session_id=kwargs.get("session_id"), source_context=kwargs.get("source_context"))
            except Exception:
                asked = None
            if not asked:
                try:
                    asked = _judged_forget_order(
                        user_text, session_id=kwargs.get("session_id"), source_context=kwargs.get("source_context"))
                except Exception:
                    asked = None
                if asked == "":
                    return True, JUDGED_FORGET_NAMES_NOTHING
            if not asked:
                return fn(user_text, **kwargs)
            user_text = asked
        from core.memory.revocation import poison, serialized
        context = kwargs.get("source_context") or {}
        home = context.get("runtime_home")
        entered = False
        try:
            from contextlib import ExitStack
            from pathlib import Path

            from core.runtime_paths import active_vool_home
            homes = {active_vool_home(), Path(home).resolve() if home else active_vool_home()}
            with ExitStack() as stack:
                for selected_home in sorted(homes):
                    stack.enter_context(serialized(selected_home))
                entered = True
                return fn(user_text, **kwargs)
        except Exception as exc:
            started = entered and getattr(exc, "started", True)
            if started:
                poison(home)
            return _forget_start_failure(
                user_text, session_id=kwargs.get("session_id"),
                source_context=kwargs.get("source_context"), started=started,
            )
    return wrapped


#: The answer to an everyday remember ask that names no fact yet ("few things to remember for me pls").
EVERYDAY_LIST_OPENED = "Go ahead. I'll remember what you tell me."
#: The answer when a saved fact was replaced by the person's update; {fact} is the new one.
EVERYDAY_UPDATE_SAVED = "Updated. I now have: {fact}. The old one is replaced."


def _chat_earlier_user_turns(session_id: str | None) -> list[str]:
    """This chat's earlier user messages, newest first (the current turn is not written yet)."""
    if not str(session_id or "").strip():
        return []
    try:
        rows = memory_entries.recent_conversation_events(str(session_id), limit=12)
    except Exception:
        return []
    return [str(row.get("user") or "") for row in reversed(rows) if str(row.get("user") or "").strip()]


#: Added when the replaced row held other facts the update did not speak about; {facts} are those, kept current.
EVERYDAY_UPDATE_STILL = " Still saved with it: {facts}."


def _correction_command_takes(text: str) -> bool:
    """Whether the correction command below takes this turn: "correction/update/replace ..." that names a value
    of the kind it corrects (an identifier, a code, an ISO date). Measured on the served base (94ce6169): "Update:
    my bin collection is on Fridays now" matched the command's lead, carried no such value, and was then nobody's:
    the everyday update stood down for the command and the command did nothing, so the saved Tuesdays stayed and a
    model was asked instead."""
    correction = _CORRECTION_RE.match(text)
    return bool(correction and _correction_values(str(correction.group("body") or "").lstrip(" :,;-")))


def _replace_saved_fact(body: str, replaced: Mapping[str, Any], policy: ContextAccessPolicy) -> tuple[bool, list[str]]:
    """Write `body` as the current value of the saved fact it updates. (written, the row's other facts kept.)

    The new row holds the statement as the person said it, and the facts of the old row the statement does not
    speak about; the old row becomes its history (`superseded`, linked to the new row by the store). Nothing of the
    old value is written into the new row: on the served base the row read "... on Saturdays now (this replaces: my
    pottery class is on Wednesdays and the teacher is called Ottoline)", so the old value was delivered with every
    read of the new one, and a second update marked both rows disputed."""
    from core.memory import everyday_remember as everyday

    old = " ".join(str(replaced.get("fact") or replaced.get("text") or "").split())
    still = everyday.clauses_kept(old, body)
    written = add_memory_fact(
        "; ".join([body.rstrip(". "), *still]),
        session_id=policy.chat_id,
        scope=str(replaced.get("scope") or "chat"),
        authority="user_correction",
        fact_key=str(replaced.get("fact_key") or "") or None,
        access_policy=policy,
        replaces_record_id=str(replaced.get("record_id") or "") or None,
    )
    return written, (still if written else [])


#: Judged leads of this process, by lead and body: one turn asks several times (the keep step, the lanes ahead of
#: the memory lane, the lane itself), and a list's later turns ask about its opener again.
_JUDGED_LEADS: OrderedDict[tuple[str, str], bool] = OrderedDict()
_JUDGED_LEADS_LIMIT = 256
#: The memory lane's own receipts for a keep. They carry no fact, so a forget never puts them on the forget list.
KEPT_REPLY = "Locked in. I’ll remember that."
ALREADY_KEPT_REPLY = "I already had that in memory."
#: Said instead of "I already had that" when nothing was written because what was to be kept is a secret.
EVERYDAY_SECRET_REFUSED = "That looks like a password or another secret, so I did not save it."


#: Said to a turn that is not the owner's when it asks what is saved.
AGENT_TURN_READ_REFUSED = (
    "This chat belongs to a team agent, so I won't show what is saved in memory here. "
    "Ask in your own chat."
)


def _turn_may_read_memory(source_context: Mapping[str, Any] | None, session_id: str | None) -> bool:
    """Whether this turn may have the memory lane read the chat's earlier turns and the saved rows for it: the
    owner's own turn, outside a private chat. A switch that cannot be read is a no."""
    try:
        from core.private_chat import turn_is_private
        from core.request_trust import turn_speaks_for_owner

        context = dict(source_context or {})
        return not turn_is_private(context, session_id) and turn_speaks_for_owner(context, str(session_id or ""))
    except Exception:
        return False


def _judged_everyday_lead(text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None = None):
    """The everyday lead of "<lead>: <text>" when the lead asks for a keep in words no reader here lists ("stash
    this for me: ...", "Two things for the flock book: ..."), else None.

    The shape is read here; what the lead means is judged by the smallest local model
    (`core.intent_arbiter.arbitrate_keep_ask`), because the same shape carries every other task ("put this into
    German: ..."). No judge, a failed call or an unreadable answer is None: nothing is kept on a guess, and a reply
    that then claims a save is corrected against the turn's receipt. A secret behind the lead is never sent to the
    judge; the lead is judged with the text masked, and the writer refuses the secret as it does everywhere."""
    from core.memory import everyday_remember as everyday

    led = everyday.led_statement(text)
    if led is None:
        return None
    lead_words, body = led
    if not everyday.lead_may_ask(lead_words) or _ANSWER_REQUEST_RE.search(body) or everyday.is_question(lead_words):
        return None
    try:
        from core.operator.notes import _NAMES_THE_NOTES_STORE_RE
        from core.operator.parser import parse_operator_action_intent
        from core.stipulated_frame import has_stipulated_frame

        if has_stipulated_frame(text):
            return None  # a made-up frame keeps nothing
        if _NAMES_THE_NOTES_STORE_RE.search(lead_words):
            # A lead that names the person's notes sends the rest to their notes, whether or not the notes reader
            # parses the message: "jot in my notes: buy wd40 for the gate" was read by no reader, judged a keep, and
            # saved as a memory (Mac gate on 91e898675).
            return None
        action = parse_operator_action_intent(text)
        if action is not None and action.kind != "save_note":
            # A reminder, a calendar row, or a note the person sends to their notes is that lane's own object. A
            # lead the note reader takes for a save without the notes being named ("pop this in your head for
            # later: ...") is judged like any other: measured on the real app, the notes lane saved nothing for
            # it and the model answered with a claim.
            return None
    except Exception:
        return None
    key = (lead_words.casefold(), body.casefold())
    known = _JUDGED_LEADS.get(key)
    if known is None:
        from core.intent_arbiter import arbitrate_keep_ask
        from core.secret_redaction import contains_secret

        shown = "(a password or another secret)" if contains_secret(body) else body
        try:
            answer = arbitrate_keep_ask(
                lead_words, shown, chat_id=str(session_id or ""),
                source_context=source_context if isinstance(source_context, dict) else None,
            )
        except Exception:
            answer = None
        if answer not in {"yes", "no"}:
            return None
        known = answer == "yes"
        _JUDGED_LEADS[key] = known
        while len(_JUDGED_LEADS) > _JUDGED_LEADS_LIMIT:
            _JUDGED_LEADS.popitem(last=False)
    return everyday.judged_lead(lead_words, body) if known else None


#: Said when a saved fact is put back to its earlier value.
EVERYDAY_RESTORED = "Changed back. I now have: {fact}."
#: A message in two parts: a statement, and a question riding behind it ("... is live again - what's my rating?").
_MESSAGE_PART_RE = re.compile(r"(?<=[.!?])\s+|\s+[-–—]\s+")


def _statement_part(text: str) -> str:
    """The message without the parts that only ask ("what's my rating?")."""
    from core.memory import everyday_remember as everyday

    parts = [part.strip() for part in _MESSAGE_PART_RE.split(" ".join(str(text or "").split())) if part.strip()]
    return " ".join(part for part in parts if not part.endswith("?") and not everyday.is_question(part))


def _restore_target(
    text: str,
    *,
    access_policy: ContextAccessPolicy | None,
    session_id: str | None,
    source_context: Mapping[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """(the current row, the earlier row that is the value again) when this message puts a saved fact back to an
    earlier value, else None. Reads only.

    The restore is bound through the STORED HISTORY of the fact (`list_replaced_entries`: each replaced row names
    the row that replaced it), not through what a later question happens to deliver. Measured on the long-chat
    proof and the diagnosis probes: "found the first one, using it again" left the newest number current, and a
    restore sentence was itself saved as the value. Here:

    - only a fact that has a history can be restored, and the message must give no new value of its own;
    - the fact is the one the message names by its whole subject ("my old saddle rack"), or, when the message only
      points back ("scrap that, I'm keeping the first one"), the one fact this chat changed in its last turns;
    - "first" / "original" picks the first value of the history, anything else the value before the current one;
    - that the message is a restore at all is read from the wordings the capsule marking already knows, and for
      any other wording judged by a local model with a yes/no (`core.intent_arbiter.arbitrate_restore`). Nobody
      judging restores nothing."""
    from core.memory import everyday_remember as everyday

    said = _statement_part(text)
    if not said or not everyday.may_restore(said):
        return None
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=access_policy, chat_id=session_id)
        current_rows = memory_entries.list_memory_entries(access_policy=policy, limit=200)
        replaced_rows = memory_entries.list_replaced_entries(access_policy=policy)
    except Exception:
        return None
    before: dict[str, dict[str, Any]] = {}
    for row in replaced_rows:  # oldest first: the newest row a successor replaced is the one kept
        before[str(row.get("superseded_record_id") or "")] = row

    def words(row: Mapping[str, Any]) -> str:
        return " ".join(str(row.get("fact") or row.get("text") or "").split())

    chains: list[tuple[dict[str, Any], list[dict[str, Any]]]] = []
    for row in current_rows:
        chain, cursor, seen = [], str(row.get("record_id") or ""), set()
        while cursor and cursor in before and cursor not in seen:
            seen.add(cursor)
            chain.append(before[cursor])
            cursor = str(before[cursor].get("record_id") or "")
        if chain:
            chains.append((row, chain))  # the earlier values, newest first
    if not chains:
        return None
    named = [
        pair for pair in chains
        if any(everyday.names_subject(said, words(row)) or everyday.names_by_owned_phrase(said, words(row))
               for row in (pair[0], *pair[1]))
    ]
    bound = named[0] if len(named) == 1 else None
    if bound is None and not named and everyday.points_back(said):
        recent = [" ".join(str(turn or "").split()).casefold() for turn in _chat_earlier_user_turns(session_id)[:3]]
        here = [
            pair for pair in chains
            if any(part.casefold().rstrip(". ") in turn for turn in recent for part in everyday.fact_clauses(words(pair[0]))[:1])
        ]
        bound = here[0] if len(here) == 1 else None
    if bound is None:
        return None
    current, chain = bound
    earlier = chain[-1] if everyday.restore_wants_first(said) else chain[0]
    if not everyday.restore_cue(said):
        try:
            from core.intent_arbiter import arbitrate_restore

            verdict = arbitrate_restore(
                said, words(current), words(earlier), chat_id=str(session_id or ""),
                source_context=source_context if isinstance(source_context, dict) else None,
            )
        except Exception:
            verdict = None
        if verdict != "yes":
            return None
    return dict(current), dict(earlier)


def _put_back(restore: tuple[dict[str, Any], dict[str, Any]], policy: ContextAccessPolicy) -> tuple[bool, str, list[str]]:
    """Make the earlier value current again: it replaces the current row, which becomes history in its turn."""
    from core.memory import everyday_remember as everyday

    current, earlier = restore
    body = everyday.restored_body(
        " ".join(str(earlier.get("fact") or earlier.get("text") or "").split()),
        " ".join(str(current.get("fact") or current.get("text") or "").split()),
    )
    written = add_memory_fact(
        body,
        session_id=policy.chat_id,
        scope=str(current.get("scope") or "chat"),
        authority="user_correction",
        fact_key=str(current.get("fact_key") or "") or None,
        access_policy=policy,
        replaces_record_id=str(current.get("record_id") or "") or None,
    )
    return written, body, []


#: A question mark that ends a sentence, in the scripts VOOL is written in (Latin, CJK full width, Arabic), or the
#: Spanish opening one anywhere.
_ASKING_MARK_RE = re.compile(r"[?\uff1f\u061f](?=[\s\"'\u201d\u2019)\]]|$)|\u00bf")


#: A question mark that ends a sentence, in any script (not the opening Spanish one).
_QUESTION_END_RE = re.compile(r"[?\uff1f\u061f](?=[\s\"'\u201d\u2019)\]]|$)")


#: At most this many questions of one recall message are put to the own-records question (one yes/no each).
_RECALL_QUESTIONS_ASKED = 4


def a_recall_beside_other_asks(
    text: Any, *, session_id: str | None = None, source_context: Mapping[str, Any] | None = None,
) -> bool:
    """Whether a message the turn's judge read as a recall also asks about the world: of its questions (each closed by
    its own question mark, in any script), one the own-records question (`core.intent_arbiter.
    arbitrate_asks_own_records`) reads "no". The memory lane answers recalls; beside a question about the world it hands
    the message on, so every part is planned and each recall part is read from the records by the conductor's
    `own_records` step. Mac gate of PR 432 (qwen3:8b): "Was hatte ich dir über den Mantel für Fenja erzählt? Wie kalt
    ist es heute Abend in Rostock? Und wer hat das Telefon erfunden?" got the coat fact and nothing else. Two questions
    that are both about the person's things ("kur mano palapinė dabar? Ir kokios jos spalvos?") stay the memory
    lane's; no answer keeps the message there too."""
    clean = " ".join(str(text or "").split())
    ends = [match.end() for match in _QUESTION_END_RE.finditer(clean)]
    if len(ends) < 2:
        return False
    starts = [0, *ends[:-1]]
    questions = [clean[start:end].strip() for start, end in zip(starts, ends, strict=True)]
    from core.intent_arbiter import arbitrate_asks_own_records

    for question in questions[:_RECALL_QUESTIONS_ASKED]:
        try:
            verdict = arbitrate_asks_own_records(clean, question, chat_id=str(session_id or ""),
                                                 source_context=dict(source_context or {}))
        except Exception as exc:
            LOGGER.warning("recall beside other asks: judgement unavailable: %s", type(exc).__name__)
            return False
        if verdict == "no":
            return True
    return False


def answer_from_own_records(question: str, *, session_id: str, source_context: Mapping[str, Any] | None) -> str:
    """One question about the person's own past, answered from what VOOL holds, for a part of a planned message.

    The memory lane's own judged recall (`_judged_recall_reply`) with every gate it keeps: only a turn that speaks for
    the owner reads, a forgotten thing is "no record", private chats stay private. When nothing held is named the answer
    says so; it is never filled in from general knowledge."""
    from core.request_trust import turn_speaks_for_owner

    if not turn_speaks_for_owner(source_context, str(session_id or "")):
        return AGENT_TURN_READ_REFUSED
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=None, chat_id=session_id)
    except (TypeError, ValueError):
        return JUDGED_RECALL_NOTHING
    try:
        reply = _judged_recall_reply(question, session_id=session_id, policy=policy, source_context=source_context)
    except Exception as exc:
        LOGGER.warning("own records step: recall unavailable: %s", type(exc).__name__)
        reply = None
    return reply or JUDGED_RECALL_NOTHING


def _asks_something_too(text: Any) -> bool:
    """Whether the message asks something besides telling: a clause the turn's own clause reader reads as a request
    or a question (`core.turn_ir`, any kind but unknown and constraint) that is not itself a keep ask, or a sentence
    that ends in a question mark in any script (the clause reader knows English heads only; the mark is the same in
    every language).

    Read by the memory lane before it answers a keep with its own receipt, and by the keep step before it saves
    anything in passing. Mac check of ad5b60e (qwen3:8b, a fresh profile): "We just moved into a flat with a tiny
    balcony, and it only gets sun in the morning. Which herbs would actually grow well out there?" was read as a keep
    by the turn's judge, its two statements were saved, and the turn was answered "Locked in. I'll remember that."
    with no model call: the question was never answered. On 7ac3951 the same shape was answered and then ended with
    an unasked "Saved to memory:" holding its opening sentence. A receipt answers a keep and nothing else, and beside
    an ask a statement is that ask's background: only an explicit remember keeps it (decided Dec 1)."""
    clean = str(text or "")
    if _ASKING_MARK_RE.search(clean):
        return True
    # "ALSO": one sentence alone is what it is, a keep or an update or an ask, and never asks besides itself. The
    # clause reader reads some statements as asks ("I went back to the previous coat peg." is a recall to it), and a
    # message of one sentence has nothing else in it to keep or to answer.
    sentences = [sentence for sentence in _SENTENCE_SPLIT_RE.split(clean) if sentence.strip()]
    if len(sentences) < 2:
        return False
    try:
        from core.turn_ir import ClauseKind, classify_clause_kind

        return any(classify_clause_kind(sentence) not in (ClauseKind.UNKNOWN, ClauseKind.CONSTRAINT)
                   and not _is_a_keep_ask(sentence) for sentence in sentences)
    except Exception:
        return False


#: The capture verbs that also mean "hold to" or "write to disk"; beside a question they name no fact to remember.
_BARE_HOLD_VERBS = frozenset({"keep", "retain", "save", "store"})


def _facts_asked_to_be_kept(text: str) -> list[str]:
    """The facts the message's own keep-ask clauses name, read by the memory lane's own readers: the object of
    "Remember that ...", or the fact after an everyday lead. A clause that only points back ("keep it for me") names
    none."""
    from core.memory import everyday_remember as everyday

    try:
        from core.turn_ir import parse_turn_ir

        clauses = [sentence for clause in parse_turn_ir(text, response_shape_parser=None).clauses
                   for sentence in _SENTENCE_SPLIT_RE.split(clause.request_text)]
    except Exception:
        return []
    facts: list[str] = []
    for clause in clauses:
        clean = " ".join(str(clause or "").split())
        capture = _memory_capture_match(clean)
        if capture is not None and str(capture.group("verb") or "").lower() in _BARE_HOLD_VERBS:
            # "Keep it practical", "save the draft", "keep answers short": a bare keep/save/store/retain beside a
            # question says how to answer or what to do with a file, not what to remember (the community-bot brief
            # ended "Keep it practical - something one developer could actually build and maintain." and a
            # "Saved to memory:" line was added under the design). Only a remember or a note names a fact here.
            capture = None
        if capture is not None:
            fact = _MEMORY_CAPTURE_TRAILER_RE.sub("", str(capture.group("fact") or "").strip()).strip()
            if everyday.points_back_only(fact):
                continue
        else:
            lead = everyday.everyday_lead(clean)
            fact = lead.fact if lead is not None else ""
        fact = fact.strip().rstrip(" .!")
        if len(fact.split()) >= 2 and not _ASKING_MARK_RE.search(fact):
            facts.append(fact)
    return facts


def _is_a_keep_ask(clause: str) -> bool:
    """Whether a clause is itself a keep ask by the memory lane's own readers ("Remember that ...", "note this down:
    ...", an everyday lead): asking to keep is not asking something besides the keep."""
    from core.memory import everyday_remember as everyday

    clean = " ".join(str(clause or "").split())
    return bool(_memory_capture_match(clean)) or everyday.everyday_lead(clean) is not None


def _everyday_decision(
    text: str,
    *,
    session_id: str | None,
    access_policy: ContextAccessPolicy | None,
    source_context: Mapping[str, Any] | None = None,
):
    """(lead, policy, replaced, opened) when this turn is the everyday lane's -- a lead, a fact inside the
    list a lead opened, or an update to a fact that is saved -- else None. `opened` is the lead of the open list
    this turn adds to, or None; its subject is what the list is
    for when its lead named it ("for my kayak trip"), else "". Reads the chat's earlier turns and the saved entries;
    writes nothing."""
    from core.memory import everyday_remember as everyday

    if _correction_command_takes(text) or _FORGET_RE.match(text) or whole_memory_erase_request(text) or "\n" in text:
        return None
    lead = everyday.everyday_lead(text)
    # An everyday lead that starts with a capture verb ("keep in mind that ...", "note this down: ...") is read here,
    # so the verb's own words do not end up in the saved fact ("in mind that I'm allergic ..."). Every other capture
    # keeps its own path below.
    if lead is None and _memory_capture_match(text):
        return None
    if lead is not None and lead.fact and (_ANSWER_REQUEST_RE.search(lead.fact) or _asks_something_too(lead.fact)):
        return None
    if lead is None and _asks_something_too(text):
        # A list item or an update that also asks something is not answered by a receipt (see _asks_something_too).
        return None

    if lead is None and not _turn_may_read_memory(source_context, session_id):
        # THE TRUST GATE at the lane's door. What follows reads this chat's earlier turns and the saved rows, and may
        # ask a local model about the lead. A private chat and a turn that is not the owner's get none of that: an
        # explicit lead above is still the lane's, which answers it with its own refusal and reads nothing.
        return None

    def judged(said: str):
        return _judged_everyday_lead(said, session_id=session_id, source_context=source_context)

    # A keep ask in words no reader lists ("stash this for me: ..."). A statement of change is first read as an
    # update to what is saved (below); its lead is judged only when it updates nothing.
    if lead is None and not everyday.update_shaped(text):
        lead = judged(text)
    earlier_turns = _chat_earlier_user_turns(session_id) if lead is None else []
    opened = (everyday.open_list(earlier_turns, judged=judged)
              if lead is None and everyday.list_item(text, earlier_turns) else None)
    listed = opened is not None
    update = (lead is None and not listed and everyday.update_shaped(text)
              and not everyday.retracts_or_corrects(everyday.update_body(text)))
    # A statement that puts a saved fact back to an earlier value is read before the update: "I went back to the
    # previous desk" carries a change word and no value, and as an update it was saved as the desk's value. A
    # question riding behind it leaves the turn to the model; the keep step then puts the value back first.
    if lead is None and not listed and not everyday.is_question(text):
        restore = _restore_target(text, access_policy=access_policy, session_id=session_id, source_context=source_context)
        if restore is not None:
            try:
                policy = memory_entries.resolve_memory_access_policy(access_policy=access_policy, chat_id=session_id)
            except (TypeError, ValueError):
                return None
            return None, policy, None, None, restore
    if update and everyday.restore_cue(text) and not everyday.typed_values(text):
        # It says something went back and gives no value: with nothing bound above there is nothing to put back,
        # and as an update the sentence itself would become the fact's value ("Updated. I now have: I went back to
        # the previous desk", measured on the real app; the desk's number was gone after it).
        return None
    # A plain statement that gives a new value for a saved fact ("My pottery class is moving to Mondays", no change
    # word) is an update too: whether it is one is read from the saved facts below.
    restated = lead is None and not listed and not update and everyday.may_restate(text)
    # So is a change told as a story about a saved thing ("they recalculated my table tennis rating, it's 1202 now").
    revalued = lead is None and not listed and not update and not restated and everyday.may_revalue(text)
    if lead is None and not listed and not update and not restated and not revalued:
        return None
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=access_policy, chat_id=session_id)
    except (TypeError, ValueError):
        return None
    replaced = None
    if update or restated or revalued or listed or (lead is not None and lead.fact):
        try:
            saved = memory_entries.list_memory_entries(access_policy=policy, limit=200)
        except Exception:
            saved = []
        said = lead.fact if lead is not None else text
        if everyday.update_shaped(said):
            replaced = everyday.updated_entry(said, saved)
        if replaced is None:
            replaced = everyday.restated_entry(everyday.strip_continuation(said), saved)
        if replaced is None and (revalued or update):
            replaced = everyday.revalued_entry(everyday.strip_continuation(said), saved)
    if (update or restated or revalued) and replaced is None:
        lead = judged(text) if update else None
        if lead is None:
            return None  # an update to nothing saved is ordinary conversation
    return lead, policy, replaced, opened, None


#: A sentence with words in front of a forget order: the front (no sentence end inside it), then the order.
_FORGET_ASK_SHAPE_RE = re.compile(
    r"^(?P<lead>[^.!?\n]{1,60}?)[\s,]+(?P<order>(?:forget|erase)\s+(?!(?:about\s+)?it\b)\S.*)$", re.IGNORECASE)
#: The same order given as its own sentence after a short one ("thanks. please forget the piano lesson info now."): the
#: front ends at a sentence mark, and the order may open with a lead-in the readers list. On the installed app
#: (6f5532699, qwen3:8b) such a message went to the chat lane, the model said it had removed the fact, the claim was
#: corrected, and the fact was answered in the next chat; "forget my piano lesson" alone was carried out.
_FORGET_ASK_AFTER_A_SENTENCE_RE = re.compile(
    r"^(?P<lead>[^\n]{1,60}?[.!?;])\s+(?P<order>(?:(?:please|pls|ok(?:ay)?|and|also|now|then|so|just)[\s,]+)*"
    r"(?:forget|erase)\s+(?!(?:about\s+)?it\b)\S.*)$", re.IGNORECASE)
#: A front that speaks of the person's own forgetting, or denies the order ("I always", "we never", "don't"): no order
#: to the assistant, and never put to a judge. It only ever makes this reader stricter.
_FORGET_ASK_NOT_AN_ORDER_RE = re.compile(
    r"\b(?:i|we|i'm|i've|i'd|we've|we'd|not|never|no)\b|n't\b|n\u2019t\b", re.IGNORECASE)
_JUDGED_FORGET_ASKS: dict[tuple[str, str], str] = {}


def _forget_order_in_other_words(
    text: Any, *, session_id: str | None, source_context: Mapping[str, Any] | None = None,
) -> str | None:
    """The forget order a message gives with words in front that no reader lists ("you can forget my work parking
    bay." -> "forget my work parking bay."), else None.

    Measured on the real app with "my parking bay at work is number 131" saved: "you can forget my work parking
    bay." was answered by the model ("I won't reference it anymore ... no tool ran for this request", "I can't
    confirm that's erased yet"), on the local model it was itself saved as a memory, and 131 was answered after it
    on every route. The command readers take an order only at the start of its sentence, after the lead-ins they
    list.

    The shape is read here; what the front means is judged (`core.intent_arbiter.arbitrate_forget_ask`), because the
    same shape says many other things. No judge, a failed call or an unreadable answer is None: nothing is erased on
    a guess. A front about the person's own forgetting or a denied order is never an order. A secret in the order is
    never sent to the judge. Reads only; the order it returns is carried out by the forget command as any other."""
    typed = str(text or "").strip()
    clean = " ".join(typed.split())
    if not clean or "\n" in typed or _FORGET_RE.match(clean) or whole_memory_erase_request(clean):
        return None
    if _removal_object_is_a_contact(clean):
        return None
    listed = _FORGET_ORDER_LEAD_IN_RE.sub("", clean, count=1)
    if listed != clean and _FORGET_RE.match(listed):
        # A lead-in the readers list ("could you forget ...", "please forget ..."): the order is theirs by their own
        # rule and needs no judgement. Measured on the real app: "could you forget my library card number?" was
        # left to the model, which was then corrected for claiming a memory write, and the number was served after.
        return listed
    after_a_sentence = _FORGET_ASK_AFTER_A_SENTENCE_RE.match(clean)
    if after_a_sentence is not None and memory_command_owns_turn(after_a_sentence.group("lead")):
        after_a_sentence = None  # the front is a memory command of its own ("remember ... . forget ..."): readers decide
    if after_a_sentence is not None:
        # The front is a sentence of its own; the order is the rest, its lead-in taken off as the readers would.
        shaped = after_a_sentence
        lead = shaped.group("lead").strip(" ,")
        order = _FORGET_ORDER_LEAD_IN_RE.sub("", shaped.group("order").strip(), count=1)
    else:
        if memory_command_owns_turn(clean):
            return None  # another command of the memory lane, or an order inside a longer message: its readers decide
        shaped = _FORGET_ASK_SHAPE_RE.match(clean)
        if shaped is None:
            return None
        lead, order = shaped.group("lead").strip(" ,"), shaped.group("order").strip()
    if not lead or len(lead.split()) > 6 or _FORGET_ASK_NOT_AN_ORDER_RE.search(lead) or not _FORGET_RE.match(order):
        return None
    if not _turn_may_read_memory(source_context, session_id):
        return None  # the trust gate of the everyday lane: a private chat or a turn that is not the owner's asks nobody
    key = (str(session_id or ""), clean.casefold())
    known = _JUDGED_FORGET_ASKS.get(key)
    if known is None:
        from core.intent_arbiter import arbitrate_forget_ask
        from core.secret_redaction import contains_secret

        shown = "forget (a password or another secret)" if contains_secret(order) else order
        try:
            answer = arbitrate_forget_ask(
                lead, shown, chat_id=str(session_id or ""),
                source_context=source_context if isinstance(source_context, dict) else None,
            )
        except Exception:
            answer = None
        if answer not in {"yes", "no"}:
            return None
        if len(_JUDGED_FORGET_ASKS) > 256:
            _JUDGED_FORGET_ASKS.clear()
        _JUDGED_FORGET_ASKS[key] = known = answer
    return order if known == "yes" else None


def judged_memory_ask(text: Any) -> str:
    """What the turn's judge read a message as asking of VOOL's memory ("forget", "keep", "recall"), or "".

    The memory lane's own readers know English shapes only ("forget ...", "remember that ...", "what is my ...").
    The turn's judge (core.plugin_ask) reads every owner-local message whose words seat no tool, in any language, and
    VOOL's memory is one of its choices. Read only; nothing here asks a model."""
    try:
        from core import plugin_ask

        return plugin_ask.judged_memory_ask(str(text or ""))
    except Exception:
        return ""


#: The answer to a forget the judge read, when nothing VOOL holds is what it names.
#: It is also the answer when the message only asked VOOL not to keep what it says ("bitte nicht merken: ...", read as a
#: forget on the Mac gate of 561e3e9d0): nothing is held, and nothing of it is kept.
JUDGED_FORGET_NAMES_NOTHING = (
    "I have nothing saved about that, so nothing was erased, and I won't keep it. "
    "If you meant something you told me before, tell me which fact, in the words you told it."
)
#: The answer to a recall the judge read whose subject a completed forget revoked (NO RECORD = REFUSE). The same words
#: as the other-chat refusal (core.web.api.runtime.FORGOTTEN_IN_ANOTHER_CHAT_REPLY).
JUDGED_RECALL_FORGOTTEN = "I have no record of that; it was forgotten."
#: Facts put to one forget or recall judgement, newest first.
_JUDGED_HELD_LIMIT = 40
#: A short lead before a colon or a dash ("Įsimink du dalykus: ...", "Ir dar — ..."): the order, not the fact.
_SHORT_LEAD_RE = re.compile(r"^(?P<lead>[^:\u2014\u2013\n]{1,40}?)\s*(?::|\s[-\u2013\u2014]+)\s+(?P<rest>\S.*)$", re.DOTALL)


def _held_for_judgement(
    *, session_id: str | None, policy: Any, source_context: Mapping[str, Any] | None, served: bool,
) -> list[str]:
    """What VOOL holds that the person told it, for a forget or a recall judgement: saved facts this chat may read,
    the lines learned from chats, and (for a forget) the person's own earlier statements in this chat. A recall reads
    only what the serving gate lets this turn read; a forget reads its candidates raw, as the forget engine does (the
    turn's forget admission withholds every row from the serving readers)."""
    held: list[str] = []
    try:
        if served:
            from core.memory.revocation import authorize_payload

            rows = memory_entries.list_memory_entries(access_policy=policy, limit=200)
            chat = str(getattr(policy, "chat_id", "") or session_id or "") or None
            held.extend(text for text in (" ".join(str(row.get("text") or "").split()) for row in rows)
                        if authorize_payload(text, chat, dict(source_context or {}).get("runtime_home")))
        else:
            held.extend(_whole_erase_saved_texts(policy))
    except Exception as exc:
        LOGGER.warning("saved memory unreadable for a judged memory ask: %s", type(exc).__name__)
    context = dict(source_context or {})
    learned = _whole_erase_learned_lines(context)
    if served:
        from core.memory.revocation import authorize_payload

        chat = str(getattr(policy, "chat_id", "") or session_id or "") or None
        learned = [line for line in learned if authorize_payload(line, chat, context.get("runtime_home"))]
    held.extend(learned)
    if not served:
        for said in _chat_earlier_user_turns(session_id):
            for sentence in _SENTENCE_SPLIT_RE.split(said):
                clean = " ".join(sentence.split())
                if (len(clean.split()) >= 3 and not clean.endswith("?") and not _FORGET_RE.match(clean)
                        and judged_memory_ask(said) != "forget"):
                    held.append(clean)
    # VOOL's own words are never the person's: on the Mac (d585608b6, 2bba40425, 8898ba4b4) a judged forget erased by
    # "locked in. i'll remember that.", VOOL's reply to a keep, and recorded it as a forgotten token of the chat.
    # A reply that says the person's words back is not VOOL's alone: on the Mac (4c72471b7) a reply that quoted the kept
    # sentence hid that saved fact from every later recall and forget. Only what the person never said is VOOL's own.
    said_by_vool, said_by_person = _said_sentences()
    out: list[str] = []
    for item in held:
        plain = _plain_sentence(item)
        if (item and item not in out and not memory_entries.contains_secret(item)
                and (plain not in said_by_vool or any(plain in person for person in said_by_person))):
            out.append(item)
    return out[-_JUDGED_HELD_LIMIT:]


def _plain_sentence(text: str) -> str:
    return " ".join(str(text or "").replace("\u2019", "'").casefold().split()).strip(" .!?")


def _said_sentences(limit: int = 2000) -> tuple[set[str], list[str]]:
    """Every sentence of VOOL's recent replies (and each reply whole), and each of the person's recent messages
    whole, as plain text; empty when unreadable."""
    try:
        from core.memory.files import _load_jsonl, conversation_log_path

        rows = _load_jsonl(conversation_log_path())[-limit:]
    except Exception:
        return set(), []
    said: set[str] = set()
    person: list[str] = []
    for row in rows:
        reply = str(row.get("assistant") or "")
        if reply:
            said.add(_plain_sentence(reply))
            said.update(_plain_sentence(part) for part in _SENTENCE_SPLIT_RE.split(reply) if part.strip())
        if str(row.get("user") or "").strip():
            person.append(_plain_sentence(row.get("user")))
    said.discard("")
    return said, person


def _judged_forget_items(
    message: str, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> list[str] | None:
    """What VOOL holds that a forget names, by the judge (`core.intent_arbiter.arbitrate_forget_targets`), in the held
    items' own words; [] when it names none, None when nothing judged it.

    A forget cannot be undone, so a named item must also share a word with the message (accents off, one form of a
    word for another): a judge that names an item the message never touches erases nothing."""
    clean = " ".join(str(message or "").split())
    if not clean or not _turn_may_read_memory(source_context, session_id):
        return None
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=None, chat_id=session_id)
    except (TypeError, ValueError):
        return None
    held = _held_for_judgement(session_id=session_id, policy=policy, source_context=source_context, served=False)
    if not held:
        return []
    from core.intent_arbiter import arbitrate_forget_targets

    try:
        picked = arbitrate_forget_targets(
            clean, held, chat_id=str(session_id or ""),
            source_context=source_context if isinstance(source_context, dict) else None,
        )
    except Exception as exc:
        LOGGER.warning("judged forget targets unavailable: %s", type(exc).__name__)
        picked = None
    if picked is None:
        return None
    from core.fact_extractor import _folded_words, _same_word

    asked = _folded_words(clean)
    named = [held[number - 1] for number in picked if 1 <= number <= len(held)]
    held_words = [_folded_words(item) for item in held]

    def names_it(word: str) -> bool:
        # A word that can name one held thing: four letters or more, and not one that more held items share than a
        # thing told in two facts would ("mano", "my"). Mac run20 (786af505): "mano suo vardu Wirbelwind, bet to neisimink" ("my dog is called ..., don't
        # remember that") was judged a forget, and two unrelated facts were erased for sharing "mano" and "suo".
        if len(word) < 4:
            return False
        holding = sum(1 for words in held_words if any(_same_word(word, other) for other in words))
        return holding <= max(2, len(held) // 2)

    return [item for item in dict.fromkeys(named)
            if any(_same_word(word, other) and names_it(word)
                   for word in _folded_words(item) for other in asked)]


def _judged_forget_order(
    text: Any, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> str | None:
    """A forget the turn's judge read in words no forget reader knows, as the command the forget path carries out:
    "Forget <held item>. Forget <held item>." over the things it names, erased by their own words. "" when the judge
    read a forget but nothing VOOL holds is named; None when this is no judged forget, or nothing judged its names."""
    clean = " ".join(str(text or "").split())
    if not clean or judged_memory_ask(clean) != "forget" or memory_command_owns_turn(clean):
        return None
    named = _judged_forget_items(clean, session_id=session_id, source_context=source_context)
    if named is None:
        return None
    return " ".join(f"Forget {item.rstrip(' .!;')}." for item in named)


def _judged_keep_statements(text: str, *, led: list[bool] | None = None) -> list[str]:
    """The facts a keep ask the judge read carries: its sentences that are not questions, each without a short lead
    before a colon or a dash (the order: "Įsimink du dalykus: ...", "Ir dar - ..."). ``led``, when given, gets one
    flag per fact: whether its lead was left off here."""
    facts: list[str] = []
    for sentence in _SENTENCE_SPLIT_RE.split(str(text or "").strip()):
        clean = " ".join(sentence.split()).strip()
        match = _SHORT_LEAD_RE.match(clean)
        stripped = bool(match and len(match.group("lead").split()) <= 3 and len(match.group("rest").split()) >= 2)
        if stripped:
            clean = match.group("rest").strip()
        clean = clean.rstrip(" .!")
        if len(clean.split()) >= 2 and "?" not in clean:
            facts.append(clean)
            if led is not None:
                led.append(stripped)
    return facts


def _judged_memory_turn(
    text: str, *, session_id: str | None, access_policy: Any, source_context: dict[str, Any] | None,
) -> tuple[bool, str] | None:
    """A keep or a recall the turn's judge read in words the memory lane's readers do not know; None hands the turn
    on. A keep goes through the same trust gate, admission, scope rule, secret refusal and forget fence as "Remember
    that ..."; a recall shows the saved facts the judge names in their own words, read through the serving gate."""
    kind = judged_memory_ask(text)
    if kind == "recall" and a_recall_beside_other_asks(text, session_id=session_id, source_context=source_context):
        # Several questions: the memory lane answers one recall, so the message is planned part by part and its
        # recall is one of those parts (`a_recall_beside_other_asks`).
        return None
    if kind == "" and _a_question_about_something_held(text, session_id=session_id, source_context=source_context):
        # Only what the judge names answers it; anything else goes on as it came (no "not saved", no "forgotten").
        from core.request_trust import turn_speaks_for_owner

        if not turn_speaks_for_owner(source_context, str(session_id or "")):
            return None
        try:
            policy = memory_entries.resolve_memory_access_policy(access_policy=access_policy, chat_id=session_id)
        except (TypeError, ValueError):
            return None
        reply = _judged_recall_reply(text, session_id=session_id, policy=policy, source_context=source_context,
                                     forgotten_too=False)
        return None if reply is None else (True, reply)
    if kind not in {"keep", "recall"}:
        return None
    from core.memory import keep_receipt
    from core.private_chat import remember_refused_reply, turn_is_private
    from core.request_trust import turn_speaks_for_owner

    if not turn_speaks_for_owner(source_context, str(session_id or "")):
        if kind == "keep":
            keep_receipt.note_refused(keep_receipt.REFUSED_AGENT_TURN)
            return True, AGENT_TURN_REMEMBER_REFUSED
        return True, AGENT_TURN_READ_REFUSED
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=access_policy, chat_id=session_id)
    except (TypeError, ValueError):
        return None
    if kind == "keep":
        asks_too = _asks_something_too(text)
        if asks_too and not _keep_asked(text, session_id=session_id, source_context=source_context):
            # A keep receipt answers a keep and nothing else (_asks_something_too says what it swallowed), and beside
            # a question only a keep the person ASKED for is made: "We just moved into a flat ... Which herbs grow
            # there?" is told, not kept.
            return None
        if turn_is_private(source_context, policy.chat_id):
            keep_receipt.note_refused(keep_receipt.REFUSED_PRIVATE_CHAT)
            return True, remember_refused_reply(source_context, policy.chat_id)
        led: list[bool] = []
        facts = _judged_keep_statements(text, led=led)
        if not facts:
            return None
        if _keep_not_wanted(text, session_id=session_id, source_context=source_context):
            # Nothing is kept, and the keep step stands down for a judged keep: the fact stays unsaved.
            return True, KEEP_NOT_WANTED_REPLY
        # Both readings can call a question a keep: "primink, kokios spalvos mano dviratis ir kur ji laikoma" ("remind
        # me what colour my bike is ...", no question mark) was saved as a fact and answered "Locked in" (Mac run10,
        # eb8c907cc). What is kept must be told as a fact, by the keep step's own question; a keep ask that tells
        # nothing is a recall.
        # One lead at most is left off a kept fact: a fact whose lead went above is kept as it now stands. Mac run19
        # (f7e6cf69): "Prasau isiminti — mano valtis oranzine, laikau ja sandeliuke." lost its lead at the dash, then
        # the picker read "mano valtis oranzine," as a second lead and only "laikau ja sandeliuke" was saved.
        told = [_told_as_fact(fact, session_id=session_id, source_context=source_context) for fact in facts]
        # A sentence of the keep that is not told as a fact is said to the assistant: an ask beside the keep that no
        # shape read (no question mark, a language the clause reader does not know). Mac check of db5d120
        # (qwen3:8b): "Merke dir, dass mein Fahrradschloss 4471 ist. Wie lange hält so ein Schloss" kept the code and
        # answered "Gemerkt. Das behalte ich." alone: the question was dropped. The fact is still kept here, and the
        # turn goes on so the ask is answered; the reply names the save from the turn's receipt.
        asks_beside = asks_too or (len(facts) > 1 and not all(told))
        # An ask said in the same sentence as the keep, after a mark ("Merk dir, dass mein Zahnarzt Dr. Okafor heißt,
        # und sag mir, welche Zahnpasta hilft"): saved whole, the ask became part of the fact and was never answered.
        trimmed: list[tuple[str, bool]] = []
        told_beside_an_ask = False
        for fact, lead_gone, is_told in zip(facts, led, told, strict=True):
            if not is_told:
                # Read whole, a sentence that tells a fact AND asks something is not told: Mac gate 2 on 2c2ef33
                # (qwen3:8b) read "Merk dir, dass meine Nachbarin Frau Kowal heißt, und sag mir, was man ... schenkt."
                # as not told, so nothing was kept and the turn went on without the save. Its told part before a mark
                # is kept, and the rest is the ask beside it.
                # Only a keep the person asked for is cut out of an ask (as beside a question above): "we just got
                # a rescue cat that hides all day, tell me when she settles in" is told in passing, not kept.
                head = _told_part_before_an_ask(fact, session_id=session_id, source_context=source_context)
                if head:
                    asks_beside = told_beside_an_ask = True
                    if asks_too or _keep_asked(text, session_id=session_id, source_context=source_context):
                        trimmed.append((head, lead_gone))
                continue
            fact, cut = _fact_without_an_ask_beside(fact, session_id=session_id, source_context=source_context)
            asks_beside = asks_beside or cut
            trimmed.append((fact, lead_gone))
        facts = [fact if lead_gone else _kept_fact_words(fact, session_id=session_id, source_context=source_context)
                 for fact, lead_gone in trimmed]
        if not facts and (asks_too or told_beside_an_ask):
            return None
        if not facts:
            reply = _judged_recall_reply(text, session_id=session_id, policy=policy, source_context=source_context)
            if reply is None and not _chat_earlier_user_turns(session_id):
                reply = _judged_recall_nothing()
            return None if reply is None else (True, reply)
        added = 0
        try:
            for stated in facts:
                for memory_fact in _split_explicit_memory_facts(stated):
                    for fact, scope, source in _admitted_remember_facts(memory_fact, policy=policy):
                        added += int(add_memory_fact(" ".join(fact.split()), session_id=policy.chat_id, scope=scope,
                                                     authority="confirmed_memory", source=source,
                                                     access_policy=policy))
        except RevokedContentWrite:
            keep_receipt.note_refused(keep_receipt.REFUSED_FORGOTTEN_HERE)
            return True, ("You asked me to forget that in this chat, so I won't keep it here. "
                          "In a new chat I can remember it again.")
        if added:
            return None if asks_beside else (True, KEPT_REPLY)
        from core.secret_redaction import contains_secret

        if any(contains_secret(fact) for fact in facts):
            return True, EVERYDAY_SECRET_REFUSED
        return None if asks_beside else (True, ALREADY_KEPT_REPLY)
    reply = _judged_recall_reply(text, session_id=session_id, policy=policy, source_context=source_context)
    return None if reply is None else (True, reply)


def _a_question_about_something_held(
    text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> bool:
    """A question both memory readings called none, and no tool, that shares a word with a fact VOOL holds: put to the
    recall's own judge, which shows only the facts it names. On the Mac gate of 561e3e9d0 "Koks sportas man labiausiai
    patinka?" ("which sport do I like most?"), beside a saved "Mano mėgstamiausias sportas yra krepšinis", was read
    none by both readings and a model answered it with sports it made up. Only a judged turn with a question mark."""
    from core import plugin_ask

    clean = " ".join(str(text or "").split())
    if "?" not in clean or not plugin_ask.judged_at_all(clean) or plugin_ask.judged_builtins(clean):
        return False
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=None, chat_id=session_id)
        held = _held_for_judgement(session_id=session_id, policy=policy, source_context=source_context, served=True)
    except Exception:
        return False
    from core.fact_extractor import _folded_words, _same_word

    asked = [word for word in _folded_words(clean) if len(word) >= 4]
    return any(_same_word(word, other) for item in held for word in _folded_words(item) if len(word) >= 4
               for other in asked)


#: The answer to a keep the person asked VOOL not to make ("bitte nicht merken: ...").
KEEP_NOT_WANTED_REPLY = "Okay, I won't keep that."


def _keep_not_wanted(text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None) -> bool:
    """Whether the person asks VOOL NOT to keep what they say (`core.intent_arbiter.arbitrate_keep_wanted` reads no).
    No answer is no refusal: the keep goes on as both readings decided."""
    from core.intent_arbiter import arbitrate_keep_wanted

    try:
        refused = arbitrate_keep_wanted(text, chat_id=str(session_id or ""),
                                        source_context=dict(source_context or {})) == "no"
    except Exception as exc:
        LOGGER.warning("judged keep: keep-wanted unavailable: %s", type(exc).__name__)
        return False
    if refused:
        # A message the person asked not to keep is kept nowhere: not as a fact, and not in the chat's own record that
        # a later chat's recall reads. "..., don't save that part", missed by the private-chat words, was stored with
        # the chat and quoted back in another chat (iMac gate on cf0d43952). In any language the judged refusal makes
        # the rest of the turn private.
        try:
            from core.private_chat import keep_this_turn_out

            keep_this_turn_out(source_context, session_id)
        except Exception:
            LOGGER.warning("judged keep: the refused turn could not be made private", exc_info=True)
    return refused


def _keep_asked(text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None) -> bool:
    """Whether the person ASKED VOOL to remember something (`core.intent_arbiter.arbitrate_keep_asked`), in any
    language. No answer is no: beside a question nothing is kept unless it was asked for."""
    from core.intent_arbiter import arbitrate_keep_asked

    try:
        return arbitrate_keep_asked(text, chat_id=str(session_id or ""),
                                    source_context=dict(source_context or {})) == "yes"
    except Exception as exc:
        LOGGER.warning("judged keep: keep-asked unavailable: %s", type(exc).__name__)
        return False


#: Where a sentence may carry a second clause: a comma, semicolon or colon (Latin, Arabic and CJK forms) before a space.
_CLAUSE_MARK_RE = re.compile(r"[,;:\u060c\u061b](?=\s)|[\u3001\uff0c\uff1b]")
#: At most this many marks of one kept sentence are asked about (one yes/no each).
_ASK_BESIDE_MARKS = 3


def _fact_without_an_ask_beside(
    sentence: str, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> tuple[str, bool]:
    """A kept sentence without the part after a mark that tells nothing (an ask beside the keep), and whether one was
    left off. Each part after a mark is put to the keep step's own told-as-fact question; the first that is not told
    ends the fact there. A part that is told stays: "our doctor is Dr. Haddad, the surgery is on Orchard Lane" is one
    fact, and a fact cut off costs the fact. The first three words are never a fact of their own ("Merk dir, dass ..."
    leads it). Read by structure, in any language; nothing judged keeps the sentence whole."""
    clean = str(sentence or "")
    asked = 0
    for mark in _CLAUSE_MARK_RE.finditer(clean):
        head, tail = clean[:mark.start()].strip(), clean[mark.end():].strip()
        if len(head.split()) < 3 or len(tail.split()) < 2:
            continue
        if asked >= _ASK_BESIDE_MARKS:
            break
        asked += 1
        if not _told_as_fact(tail, session_id=session_id, source_context=source_context):
            return head, True
    return clean, False


def _told_part_before_an_ask(
    sentence: str, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> str:
    """The longest part of a sentence, up to a mark, that is told as a fact, when the sentence read whole is not; "" when
    none is. Heads are asked longest first, so a fact of two told clauses stays whole; at most three are asked, and a
    head of fewer than three words (the lead "Merk dir, ...") or a rest of fewer than two is never one. A sentence with
    no told part (a recall worded as a keep: "remind me what colour my bike is") keeps nothing."""
    clean = str(sentence or "")
    heads = []
    for mark in _CLAUSE_MARK_RE.finditer(clean):
        head, tail = clean[:mark.start()].strip(), clean[mark.end():].strip()
        if len(head.split()) >= 3 and len(tail.split()) >= 2:
            heads.append(head)
    for head in list(reversed(heads))[:_ASK_BESIDE_MARKS]:
        if _told_as_fact(head, session_id=session_id, source_context=source_context):
            return head
    return ""


def _told_as_fact(sentence: str, *, session_id: str | None, source_context: Mapping[str, Any] | None) -> bool:
    """Whether the keep step's own question (`core.intent_arbiter.arbitrate_told_as_fact`) reads the sentence as telling
    how something is; no answer keeps nothing."""
    from core.intent_arbiter import arbitrate_told_as_fact

    try:
        return arbitrate_told_as_fact(sentence, chat_id=str(session_id or ""),
                                      source_context=dict(source_context or {})) == "yes"
    except Exception as exc:
        LOGGER.warning("judged keep: told-as-fact unavailable: %s", type(exc).__name__)
        return False


#: At most this many of a kept sentence's first words are offered to be left off (a request to keep is a few words).
_KEPT_FACT_LEAD_WORDS = 6
#: At most this many first words make a lead set off by a comma (`_kept_fact_words`).
_COMMA_LEAD_WORDS = 2


def _kept_fact_words(sentence: str, *, session_id: str | None, source_context: Mapping[str, Any] | None) -> str:
    """The fact a sentence asks to keep, without the words that only ask for it: the judge
    (`core.intent_arbiter.arbitrate_kept_fact`) picks among the sentence's own versions with more of its first words
    left off, so nothing is written that the person did not write. The sentence as said when nothing judged it.
    Mac run12 (6aabca905): "prisimink, kad kaimyno šuo ėda vien obuolius" ("remember that ...") was saved whole, so a
    recall answered with the request in it."""
    words = str(sentence or "").split()
    # Only a lead the person set off with a mark (a comma, a colon, a semicolon or a dash) can be left off, and at
    # most one word after it ("prisimink, kad ..."): offered every first word, qwen3:8b picked versions that cut the
    # fact itself ("mano kuprinė žalia ir ji laikoma balkone" was saved as "ji laikoma balkone", Mac run15).
    # A comma also ends a told clause, where a colon, a semicolon or a dash seldom does: a lead set off by a comma is at
    # most two words ("prisimink, kad ...", "please remember, ..."). Mac gate 66 on f76f9648b (qwen3:8b): "our family
    # doctor is Dr. Haddad, the surgery is on Orchard Lane above the chemist" was offered without its first six words
    # and saved as "the surgery is on Orchard Lane above the chemist"; the doctor was lost. A longer lead kept with
    # its fact costs a few words; a fact cut off costs the fact.
    marked = next((index for index, word in enumerate(words[:_KEPT_FACT_LEAD_WORDS])
                   if word[-1:] in ";:" or word in {"-", "\u2013", "\u2014"}
                   or (word[-1:] == "," and index < _COMMA_LEAD_WORDS)), None)
    if marked is None:
        return str(sentence or "")
    versions = [" ".join(words[start:]).lstrip(" ,;:\u2013\u2014-").strip()
                for start in range(min(marked + 3, len(words) - 1))]
    versions = [version for version in dict.fromkeys(versions) if len(version.split()) >= 2]
    if len(versions) < 2:
        return str(sentence or "")
    from core.intent_arbiter import arbitrate_kept_fact

    try:
        picked = arbitrate_kept_fact(sentence, versions, chat_id=str(session_id or ""),
                                     source_context=dict(source_context or {}))
    except Exception as exc:
        LOGGER.warning("kept fact words unavailable: %s", type(exc).__name__)
        picked = None
    return versions[picked - 1] if picked and 1 <= picked <= len(versions) else str(sentence or "")


def _judged_items_named(
    question: str, items: list[str], *, session_id: str | None, source_context: Mapping[str, Any] | None,
    judged: list[bool] | None = None,
) -> list[str]:
    """The items a recall question asks about, by the judge (`core.intent_arbiter.arbitrate_recall_facts`), in their
    own words. Read only, so no shared word is asked for: an English question about a fact told in Lithuanian shares
    none (Mac run of b43e6aced: "which colour did i say my boat was ...?" beside a saved "mano valtis mėlyna ...").
    ``judged`` gets whether the list returned is a judgement (nothing held, or the judge answered); a judge that
    did not answer also returns no item, and then nothing may be read from that."""
    if not items:
        if judged is not None:
            judged.append(True)
        return []
    # The same question over the same list is asked once a turn: the tool judgement's check
    # (`recall_names_a_held_fact`) and the recall lane both ask it of one message. Kept on the turn's own context, so
    # nothing carries to another turn.
    memo = source_context.get(_NAMED_KEY) if isinstance(source_context, dict) else None
    key = "\n".join([str(session_id or ""), " ".join(str(question or "").split()), *items])
    if isinstance(memo, dict) and key in memo:
        if judged is not None:
            judged.append(True)
        return list(memo[key])
    from core.intent_arbiter import arbitrate_recall_facts

    try:
        picked = arbitrate_recall_facts(
            question, items, chat_id=str(session_id or ""),
            source_context=source_context if isinstance(source_context, dict) else None,
        )
    except Exception as exc:
        LOGGER.warning("judged recall unavailable: %s", type(exc).__name__)
        picked = None
    named = list(dict.fromkeys(items[number - 1] for number in (picked or ()) if 1 <= number <= len(items)))
    if picked is not None and isinstance(memo, dict):
        memo[key] = list(named)
    if judged is not None:
        judged.append(picked is not None)
    return named


#: Where a turn's context keeps the recall judge's answers (`_judged_items_named`); set by the first asker that owns it.
_NAMED_KEY = "_judged_items_named"


#: What the recall judge named for each recent recall question, per chat, so that a bare follow-up on that recall ("and
#: where?") is about the same facts. Kept in this process only, for half an hour.
_RECALLED: OrderedDict[tuple[str, str], tuple[float, tuple[str, ...]]] = OrderedDict()
_RECALLED_LOCK = threading.Lock()
_RECALLED_KEPT = 64
_RECALLED_SECONDS = 1800.0


def _recall_key(session_id: str | None, question: str) -> tuple[str, str]:
    return str(session_id or ""), " ".join(str(question or "").split()).casefold()


def _recalled_for(session_id: str | None, question: str) -> tuple[str, ...] | None:
    with _RECALLED_LOCK:
        entry = _RECALLED.get(_recall_key(session_id, question))
    if entry is None or time.monotonic() - entry[0] > _RECALLED_SECONDS:
        return None
    return entry[1]


def _note_recalled(session_id: str | None, question: str, named: list[str]) -> None:
    if not named:
        return
    key = _recall_key(session_id, question)
    with _RECALLED_LOCK:
        _RECALLED[key] = (time.monotonic(), tuple(named))
        _RECALLED.move_to_end(key)
        while len(_RECALLED) > _RECALLED_KEPT:
            _RECALLED.popitem(last=False)


#: The most words of four letters or more a bare follow-up on a recall holds (`_bare_follow_up_of`).
_BARE_FOLLOW_UP_WORDS = 2


def _bare_follow_up_of(question: str, items: list[str], source_context: Mapping[str, Any] | None) -> str:
    """The recall question this message follows up, or "". A message is a bare follow-up on a recall when the person's
    message before it was judged a memory recall, it shares no word with anything held (words of four letters or
    more, accents off, one form of a word for another) and it holds at most two such words: it names its subject only
    through the question before ("and where is it?", "und wo feiert sie?", "o kur?").

    A whole new question shares no word with what is held when it is asked in another language than the facts were
    told in. Mac gate 65 on b259d3e55 (qwen3:8b): "¿quién tiene la llave de repuesto del piso?", asked right after the
    dentist was recalled, with "the spare flat key is with my brother Tomas in Kaunas" held, was read as a follow-up
    on the dentist and answered with the dentist. It names its own subject in five words; a bare follow-up does not
    have that many."""
    try:
        from core import plugin_ask
        from core.fact_extractor import _folded_words, _same_word

        context = source_context if isinstance(source_context, dict) else dict(source_context or {})
        previous = plugin_ask._previous_request(question, context)
        if not previous or "memory_recall" not in plugin_ask.judged_builtins(previous):
            return ""
        asked = [word for word in _folded_words(question) if len(word) >= 4]
        if len(asked) > _BARE_FOLLOW_UP_WORDS:
            return ""
        held_words = [word for item in items for word in _folded_words(item) if len(word) >= 4]
        if any(_same_word(word, other) for word in asked for other in held_words):
            return ""
        return previous
    except Exception:
        return ""


def _recall_question_with_its_subject(question: str, items: list[str], source_context: Mapping[str, Any] | None) -> str:
    """The recall question as the recall judge reads it: a bare follow-up on a recall beside the recall it follows;
    anything else alone, as before."""
    previous = _bare_follow_up_of(question, items, source_context)
    return f"{previous}\n{question}" if previous else question


def _judged_recall_items(
    question: str, items: list[str], *, session_id: str | None, source_context: Mapping[str, Any] | None,
    judged: list[bool] | None = None,
) -> list[str]:
    """The held items a recall question asks about. A bare follow-up on a recall is about what that recall named, when
    those are still held: no judge is asked, so it cannot pick another fact. Otherwise the judge names them, reading a
    bare follow-up beside the recall it follows.

    iMac gate62 on e8503d939 (qwen3:8b): right after "wann ist das Klassentreffen?" was answered, "und wo?" was read
    alone and the judge named a sister's wedding instead; on 50edac5e3 "o kur?" named nothing and went to a file look-up;
    gate63 on 816dcf780: "and where is it?" after the school concert was recalled, read beside that question, named all
    three held facts."""
    previous = _bare_follow_up_of(question, items, source_context)
    earlier = _recalled_for(session_id, previous) if previous else None
    if earlier is not None and all(item in items for item in earlier):
        LOGGER.info("judged recall: a bare follow-up on the recall before it, %d fact(s) named there", len(earlier))
        _note_recalled(session_id, question, list(earlier))  # a follow-up on this follow-up is about them too
        if judged is not None:
            judged.append(True)
        return list(earlier)
    picked = _judged_items_named(f"{previous}\n{question}" if previous else question, items,
                                 session_id=session_id, source_context=source_context, judged=judged)
    _note_recalled(session_id, question, picked)
    return picked


def recall_names(question: str, *, session_id: str | None, source_context: Mapping[str, Any] | None) -> str:
    """What the recall judge names for this question among what the person told VOOL and their pending reminders:
    "reminder" when it names a reminder, "fact" when it names only told facts or the question asks about something
    forgotten, "" when it names nothing, the turn may not read memory, or nothing judged it.

    iMac gate56 on 3382964ea (qwen3:8b): with a vet reminder pending, "when is the boiler service?" (a saved fact) and
    "what did I do this evening?" (nothing saved) were read recall, then put to the reminder question, which read both
    as reminder asks; the reminder tools showed the agenda behind a Manual-mode card and nothing was answered. The
    recall judge reads the reminders in the same list (`_judged_recall_reply`), so it is the one that says whether a
    recall is about one of them."""
    try:
        if not _turn_may_read_memory(source_context, session_id):
            return ""
        policy = memory_entries.resolve_memory_access_policy(access_policy=None, chat_id=session_id)
        held = _held_for_judgement(session_id=session_id, policy=policy, source_context=source_context, served=True)
        if _judged_forgotten_named(question, held, session_id=session_id, source_context=source_context):
            # It asks about something the person had VOOL forget: the memory lane answers "no record" (NO RECORD =
            # REFUSE). iMac gate57 on 21d4d4046: right after "forget the chimney sweep", "when is the chimney sweep
            # coming?" went to the reminder tools and ended at an agenda approval card.
            return "fact"
        reminders = [line for line in _pending_reminder_lines(session_id) if line not in held]
        if not held and not reminders:
            return ""
        if isinstance(source_context, dict):
            source_context.setdefault(_NAMED_KEY, {})
        picked = _judged_recall_items(question, [*held, *reminders], session_id=session_id,
                                      source_context=source_context)
    except Exception:
        return ""
    if any(item in reminders for item in picked):
        return "reminder"
    return "fact" if any(item in held for item in picked) else ""


def _judged_forgotten_named(
    question: str, held: list[str], *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> list[str]:
    """What a completed forget (in any chat) revoked that a recall question asks about, and that nothing holds again:
    no saved entry carries it and the person did not say it again in this chat. NO RECORD = REFUSE: such a question is
    answered "no record", never handed to a model that may still say the forgotten value (Mac run of b43e6aced: after
    a Lithuanian forget of a boat's colour, "kokios spalvos mano valtis?" was answered with that colour).

    No model reads the forgotten words: the question must share a word with what was forgotten (accents off, one form
    of a word for another) that none of the facts VOOL still holds has, so "my" or "mano" never makes a question about
    a held fact into one about a forgotten one. Read before the judge names held facts: asked "what colour is my
    kayak?" after the kayak was forgotten, the judge named three facts about a backpack (Mac, ed76b5ec6)."""
    try:
        from core.fact_extractor import _folded_words, _same_word
        from core.memory.carriers import carries
        from core.memory.revocation import revoked_tokens

        home = dict(source_context or {}).get("runtime_home")
        forgotten = [" ".join(str(token or "").split()) for token in revoked_tokens(None, home)]
        forgotten = [token for token in dict.fromkeys(forgotten) if token]
        if not forgotten:
            return []
        saved = [str(row.get("text") or "") for row in memory_entries.list_memory_entries(chat_id=session_id,
                                                                                            limit=100000)]
        said_here = _chat_earlier_user_turns(session_id)
        live = [token for token in forgotten
                if not any(carries(text, token) for text in saved)
                and not any(carries(said, token) for said in said_here if judged_memory_ask(said) != "forget"
                            and not _FORGET_RE.match(said))]
        still_held = {word for item in held for word in _folded_words(item)}
        asked = _folded_words(question)
        named = []
        from core.memory.forget_marks import is_forget_mark, mark_words_named

        for token in live:
            if is_forget_mark(token):
                # The forget list keeps fingerprints of its words: each word's own parts _same_word compares.
                if mark_words_named(token, still_held, asked):
                    named.append(token)
                continue
            own = [word for word in _folded_words(token)
                   if len(word) >= 4 and not any(_same_word(word, other) for other in still_held)]
            if any(_same_word(word, other) for word in own for other in asked):
                named.append(token)
        return named
    except Exception as exc:
        LOGGER.warning("forgotten facts unreadable for a judged recall: %s: %s", type(exc).__name__, str(exc)[:200])
        return []


def _one_line_per_fact(items: list[str]) -> list[str]:
    """One line for each fact a recall names: a line whose words (accents off, every number kept) are all in a line
    already shown says nothing new and is left out; a line that says all of an earlier one and more takes its place.

    Measured on 02ff11496 (fresh audit): "what's the code for my locker at the gym?" was answered with "my gym locker
    code is 4471", "Gym locker code: 4471" and "gym locker code is 4471": the saved sentence and two lines learned
    from it."""
    from core.fact_extractor import _folded_words

    shown: list[tuple[str, set[str]]] = []
    for item in items:
        words = _folded_words(item)
        if not words:
            shown.append((item, words))
            continue
        if any(words <= other for _line, other in shown if other):
            continue
        wider = [index for index, (_line, other) in enumerate(shown) if other and other < words]
        if wider:
            shown[wider[0]] = (item, words)
            shown = [entry for index, entry in enumerate(shown) if index not in wider[1:]]
            continue
        shown.append((item, words))
    return [line for line, _words in shown]


#: How many held facts a "what do you remember about me" answer shows.
_WHOLE_MEMORY_SHOWN = 12


def _asks_for_the_whole_memory(
    question: str, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> bool:
    """Whether a recall that named none of the held facts asks for all of them, in any language.

    Measured on 02ff11496 (fresh audit): "what are all the things you remember about me?" with 40 facts held was
    answered "I don't have that saved": the recall judge names the facts a question is about, and a question about
    everything is about none of them in particular. Only the English shapes opened the inventory."""
    from core.intent_arbiter import arbitrate_particular_ask, arbitrate_whole_memory_ask

    # Both readings must agree: the whole list is shown only when the message asks for it AND is not about one
    # particular thing. qwen3:8b read "what's the name of Ona's goat?" as "tell me everything" (gate iMac,
    # 0c3d44046), and the one unrelated fact held was answered as the goat's name.
    context = source_context if isinstance(source_context, dict) else None
    try:
        if arbitrate_whole_memory_ask(question, chat_id=str(session_id or ""), source_context=context) != "yes":
            return False
        return arbitrate_particular_ask(question, chat_id=str(session_id or ""), source_context=context) == "no"
    except Exception as exc:
        LOGGER.warning("whole-memory question unavailable: %s", type(exc).__name__)
        return False


def _recall_beside_a_file_pick(
    question: str, named: list[str], *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> bool:
    """Whether the facts a recall named may answer a message the turn's tool judgement read as a file ask (find, read
    or work on a file on this computer); always True for any other message.

    Mac gate on 608294d38 (2026-11-24, a chat bound to a project folder holding atostogos-892.txt): "Um ar turiu failą,
    vadinamą „atostogos-892“? surask jį?" ("do I have a file called ...? find it?") was read "find" by the tool
    judgement and "recall" by the memory question; a recall stands beside any tool pick, and "my boss's dog is Waffles"
    was the answer: no file was looked for. Reproduced from source on qwen3:8b with a fresh Lithuanian file ask: the
    recall judge named nothing, the whole-memory question then read the file ask as "everything you remember", and
    every held fact was shown. So this is read after both. Measured on qwen3:8b the same two readings
    came back for five other file asks in LT/EN/DE, while the tool judgement also read real recalls as file asks ("where
    did i say i keep my spare keys?" -> run), so neither reading alone decides. Named facts that share a word with the
    message stand (accents off, one form of a word for another); with none shared, the file-ask yes/no
    (`core.intent_arbiter.arbitrate_file_ask`) decides, and only its yes hands the turn on to the file tool. No answer
    keeps the recall, as before."""
    try:
        from core import plugin_ask

        if not set(plugin_ask.judged_builtins(question)) & plugin_ask.COMPUTER_FILE_CHOICES:
            return True
        from core.fact_extractor import _folded_words, _same_word

        # A word shared with a fact the recall judge named for this message stands for it; the whole memory shown for
        # "everything you remember" was named for no message, so it is passed as none and the question decides.
        asked = [word for word in _folded_words(question) if len(word) >= 4]
        if any(_same_word(word, other) for fact in named for word in _folded_words(fact) if len(word) >= 4
               for other in asked):
            return True
        from core.intent_arbiter import arbitrate_file_ask

        verdict = arbitrate_file_ask(question, chat_id=str(session_id or ""),
                                     source_context=dict(source_context or {}))
    except Exception as exc:
        LOGGER.warning("recall beside a file pick: unreadable (%s)", type(exc).__name__)
        return True
    LOGGER.info("judged recall beside a file pick: file ask %s", verdict or "not judged")
    return verdict != "yes"


def _named_facts_are_the_message_itself(question: str, named: list[str]) -> bool:
    """Whether every content word and every number of every named fact is already in the question (any language:
    words compared as folded forms of four letters or more)."""
    try:
        from core.fact_extractor import _folded_words, _same_word

        asked = [word for word in _folded_words(question) if len(word) >= 4]
        if not asked:
            return False
        numbers = set(re.findall(r"\d+", str(question or "")))
        for fact in named:
            words = [word for word in _folded_words(fact) if len(word) >= 4]
            digits = set(re.findall(r"\d+", str(fact or "")))
            # A short fact asked back ("is my bike green?", "is my locker 41?") is a recall to confirm; a message that
            # restates a longer one as its premise is not. Words and numbers both count as what a fact says.
            if len(set(words)) + len(digits) < 3:
                return False
            if not all(any(_same_word(word, other) for other in asked) for word in words):
                return False
            # The answer a recall gives is usually a number or a name the question lacks.
            if not digits <= numbers:
                return False
        return True
    except Exception:
        return False


def _judged_recall_reply(
    question: str, *, session_id: str | None, policy: Any, source_context: Mapping[str, Any] | None,
    forgotten_too: bool = True, whole_too: bool = True,
) -> str | None:
    """A recall question answered in any language from what VOOL holds: the saved facts the judge names, shown in their
    own words through the serving gate; "no record" when what it asks about was forgotten (``forgotten_too``); None when
    neither (this chat's own words and the other lanes may still answer it)."""
    if not _turn_may_read_memory(source_context, session_id):
        return None
    held = _held_for_judgement(session_id=session_id, policy=policy, source_context=source_context, served=True)
    if forgotten_too:
        forgotten = _judged_forgotten_named(question, held, session_id=session_id, source_context=source_context)
        LOGGER.info("judged recall: %d forgotten item(s) asked about", len(forgotten))
        if forgotten:
            return JUDGED_RECALL_FORGOTTEN
    # The reminders still to come are read in the same list: what the person asked to be reminded of is something of
    # their own life they told VOOL. Read apart, after the facts, the judge named a fact about the cat for "what did I
    # say I'd do on Sunday morning?" beside a Sunday reminder it was never shown (iMac gate49 on ab3fcc19e).
    reminders = [line for line in _pending_reminder_lines(session_id) if line not in held]
    judged: list[bool] = []
    picked = _judged_recall_items(question, [*held, *reminders], session_id=session_id, source_context=source_context,
                                  judged=judged)
    named = _one_line_per_fact([item for item in picked if item in held])
    named_reminders = [item for item in picked if item in reminders]
    LOGGER.info("judged recall: %d held, %d pending reminder(s), %d named", len(held), len(reminders), len(picked))
    whole = False
    if not picked and held and whole_too and _asks_for_the_whole_memory(question, session_id=session_id,
                                                          source_context=source_context):
        named = _one_line_per_fact(held)[:_WHOLE_MEMORY_SHOWN]
        whole = True
    if not picked and not whole and judged == [True]:
        # The recall held nothing the question names, and it hands the turn on: that empty outcome rides on the turn
        # (core.clean_loop.outcome), so a reply the turn then composes with no evidence behind it meets the owner's
        # files like the "not saved" reply does. A judge that did not answer notes nothing.
        from core.clean_loop.outcome import EMPTY, note_recall

        note_recall(source_context, EMPTY)
    if named and not named_reminders and not whole and _named_facts_are_the_message_itself(question, named):
        # The message already says every fact the judge named: it carries its own answer material and is worked out
        # by the model. Gate55 on ace1c42cc: "my bus leaves at 6:40 and the ride is 3 hours 25 minutes, when do I get
        # in?" asked a second time was answered "You told me: my bus leaves at 6:40 ...", with no arrival time.
        LOGGER.info("judged recall: the facts named are the message's own words, handed to the model")
        return None
    if (named or named_reminders) and not _recall_beside_a_file_pick(
            question, [] if whole else [*named, *named_reminders], session_id=session_id,
            source_context=source_context):
        return None
    parts = [_told([_said_to_its_end(fact) for fact in named], "You told me:"),
             _told([_said_to_its_end(line) for line in named_reminders], "You asked me to remind you:")]
    return "\n".join(part for part in parts if part) or None


def _told(said: list[str], lead: str) -> str:
    """One answer line, or a list under its lead; "" for none."""
    if len(said) == 1:
        return f"{lead} {said[0]}"
    return (lead + "\n" + "\n".join(f"- {line}" for line in said)) if said else ""


def _pending_reminder_lines(session_id: str | None) -> list[str]:
    """The person's reminders still to come, one line each in the words they were set with and when each is due on the
    owner's clock: the ones a reminder listing in this chat shows (this chat's and every chat's that is not private)."""
    try:
        from datetime import datetime
        from zoneinfo import ZoneInfo

        from core.local_operator_actions import _visible_owner_reminders
        from core.user_preferences import owner_timezone

        rows = _visible_owner_reminders(str(session_id or ""))
        zone = ZoneInfo(owner_timezone())
    except Exception as exc:
        LOGGER.warning("judged recall: reminders unreadable (%s)", type(exc).__name__)
        return []
    lines: list[str] = []
    for row in rows[:_REMINDERS_JUDGED]:
        note = " ".join(str(row.get("note") or "").split())
        try:
            due = datetime.fromisoformat(str(row.get("due_at_utc") or "").replace("Z", "+00:00")).astimezone(zone)
        except (TypeError, ValueError):
            continue
        if note:
            lines.append(f"{note.rstrip('.')}, {due.strftime('%A %d %b %Y at %H:%M')}")
    return lines


#: The most pending reminders a recall question is read against (the soonest first).
_REMINDERS_JUDGED = 40


def _said_to_its_end(fact: str) -> str:
    """A saved fact shown as said, closed as a sentence. The person's own words are whole as saved, but one that ends
    without a stop on a word a sentence cannot end on ("... on the 9th of April, please remember that") read as an
    answer cut off mid-clause, and the recall went out flagged "Incomplete ... Ask again for the rest" (iMac gate 43 on
    the installed 7eaa8608c)."""
    from core.incomplete_answer import _TERMINAL_PUNCTUATION

    text = str(fact or "").rstrip()
    if not text or text[-1] in _TERMINAL_PUNCTUATION or text[-1] in "。！？":
        return text
    return text + "."


def held_fact_answer_before_a_lookup(
    text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> str | None:
    """What VOOL holds that answers a question about to be refused as a web lookup, named by the recall judge in any
    language; None when it holds nothing, the turn may not read memory, or the judge names nothing. Only a question:
    an order to look something up is the lookup's."""
    from core.memory import everyday_remember as everyday

    clean = " ".join(str(text or "").split())
    if not clean or not everyday.is_question(clean) or not _turn_may_read_memory(source_context, session_id):
        return None
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=None, chat_id=session_id)
    except (TypeError, ValueError):
        return None
    return _judged_recall_reply(clean, session_id=session_id, policy=policy,
                                source_context=_the_turns_context(source_context), forgotten_too=False,
                                whole_too=False)


#: A judged recall in a new chat that nothing VOOL holds answers.
JUDGED_RECALL_NOTHING = "I don't have that saved. If you tell me, I'll remember it."


def _judged_recall_before_not_found(text: str, *, session_id: str | None,
                                    source_context: Mapping[str, Any] | None) -> str | None:
    """What VOOL holds that a recall the turn's judge read names, asked before the cross-chat search answers "not
    saved": that search matches words, so "remind me what colur my bike is and where i keep it" beside a saved "mano
    dviratis violetinė ..." was answered "I don't have that saved" (Mac run10, eb8c907cc). None when this is no judged
    recall or the judge names nothing."""
    try:
        from core import plugin_ask

        if plugin_ask.judged_memory_ask(text) != "recall" and not _a_question_about_something_held(
                text, session_id=session_id, source_context=source_context):
            return None
        policy = memory_entries.resolve_memory_access_policy(access_policy=None, chat_id=session_id)
    except Exception:
        return None
    return _judged_recall_reply(text, session_id=session_id, policy=policy,
                                source_context=_the_turns_context(source_context), forgotten_too=False)


def _the_turns_context(source_context: Mapping[str, Any] | None) -> dict[str, Any]:
    """The turn's own context when it is a dict (what the recall notes on it, `_judged_recall_reply`, stays on the
    turn), else a dict copy of it."""
    return source_context if isinstance(source_context, dict) else dict(source_context or {})


def _judged_recall_with_nothing_behind_it(
    text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None = None,
) -> str | None:
    """The answer to a recall the turn's judge read, in any language, once every memory lane has handed it on: in a
    chat with no earlier message nothing can answer it, so it is "not saved", never a model's guess. Handed to the
    model with an empty memory, "kokios spalvos mano valtis?" was answered "raudona", and "where is my boat?" "docked
    at the marina by the old lighthouse" (Mac run9, e6c724ef8). None for any other turn, and in a chat with earlier
    messages (the model reads those)."""
    try:
        from core import plugin_ask

        if plugin_ask.judged_memory_ask(text) != "recall" or plugin_ask.judged_tool_ask(text):
            return None
    except Exception:
        return None
    earlier = _chat_earlier_user_turns(session_id)
    if earlier:
        # The model reads this chat's earlier messages, but only an answer one of them holds may come from it. Handed
        # on in a chat whose earlier messages said nothing about it, "what kind of bird does Daiva have and its name?"
        # (nothing saved about Daiva) was answered "You told me: Daiva has a bird named Klaudia, and it's a canary"
        # (iMac gate on cf0d43952). Asked whether they hold it, a no is "not saved"; no answer hands it on as before.
        try:
            from core.intent_arbiter import arbitrate_answered_in_chat

            verdict = arbitrate_answered_in_chat(text, earlier, chat_id=str(session_id or ""),
                                                 source_context=dict(source_context or {}) or None)
        except Exception as exc:
            LOGGER.warning("recall in this chat: unreadable (%s)", type(exc).__name__)
            verdict = None
        LOGGER.info("judged recall with nothing held: this chat holds the answer %s", verdict or "not judged")
        if verdict != "no":
            return None
    # Read alone, a question about the world can be judged a recall: a follow-up pointing back at what the chat asks
    # about ("when was he born?" after "who wrote the novel Moby-Dick?", iMac gate31 on ceadac1d4), and in a new chat
    # a plain one ("kas nutapė „Mona Lizą“?", gate33 on f54729d9b). It asks about the world, not anything the person
    # told VOOL, so the model answers it. A question about the person's own life stays "not saved".
    try:
        from core.intent_arbiter import arbitrate_world_follow_up

        world = arbitrate_world_follow_up(text, earlier, chat_id=str(session_id or ""),
                                          source_context=dict(source_context or {}) or None)
    except Exception as exc:
        LOGGER.warning("recall with nothing held: world question unreadable (%s)", type(exc).__name__)
        world = None
    if world == "yes":
        LOGGER.info("judged recall with nothing held: a question about the world")
        return None
    # A question about the person's own life can carry all it needs: "my flight boards at 6:50 and the flight is 1
    # hour 55 minutes long, so when do I land?" was answered "I don't have that saved" (iMac gate53 on efb8e474c).
    # It is worked out by the model, not looked up.
    try:
        from core.intent_arbiter import arbitrate_self_contained_ask

        whole = arbitrate_self_contained_ask(text, chat_id=str(session_id or ""),
                                             source_context=dict(source_context or {}) or None)
    except Exception as exc:
        LOGGER.warning("recall with nothing held: self-contained question unreadable (%s)", type(exc).__name__)
        whole = None
    if whole == "yes":
        LOGGER.info("judged recall with nothing held: the question carries what it needs")
        return None
    return _judged_recall_nothing()


def _judged_recall_nothing() -> str:
    """JUDGED_RECALL_NOTHING, marked as a reply that holds nothing for the ask (core.clean_loop.outcome)."""
    from core.clean_loop.outcome import EMPTY, marked

    return marked(JUDGED_RECALL_NOTHING, EMPTY)


def everyday_memory_turn(text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None = None) -> bool:
    """Whether the memory lane will take this turn as an everyday remember ask, a list fact or an update.

    For the lanes that run ahead of it. Measured on the Mac (cbc915ec, a real local model, a home with files):
    the clean loop admitted "small update: the boat dates changed ...", "and the planning call went back to
    10:00" and "keep in mind to renew the parking permit" because their words name the owner's files, searched
    the disk, and nothing was saved or replaced. Reads only; writes nothing."""
    embedded = (source_context or {}).get("_context_access_policy")
    policy = embedded if isinstance(embedded, ContextAccessPolicy) else None
    try:
        if _everyday_decision(
            " ".join(str(text or "").split()), session_id=session_id, access_policy=policy,
            source_context=source_context,
        ) is not None:
            return True
    except Exception:
        return False
    # A forget or a keep the turn's judge read in any language is the memory lane's too: left to the keep step, the
    # Lithuanian forget order was saved as a fact (blind audit of 58f60bbf3).
    judged = judged_memory_ask(text)
    if judged == "forget" or (judged == "keep" and not _asks_something_too(text)):
        return True
    # A forget order with other words in front is the memory lane's too: left to another lane it was answered by a
    # model, and left to the keep step it was saved as a fact.
    try:
        return _forget_order_in_other_words(text, session_id=session_id, source_context=source_context) is not None
    except Exception:
        return False


def _everyday_remember_turn(
    text: str,
    *,
    session_id: str | None,
    access_policy: ContextAccessPolicy | None,
    source_context: dict[str, Any] | None = None,
) -> tuple[bool, str] | None:
    """An everyday remember ask, a fact said inside the list it opened, or an update to a saved fact.

    None hands the turn on unchanged: explicit commands ("Remember that ...", corrections, forgets) keep their own
    path below, and anything else is not this lane's. What is saved goes through the same admission, scope rule,
    secret refusal and forget fence as an explicit "Remember that ..." (core/memory/everyday_remember.py has the
    measurement this answers).
    """
    from core.memory import everyday_remember as everyday

    decided = _everyday_decision(
        text, session_id=session_id, access_policy=access_policy, source_context=source_context
    )
    if decided is None:
        return None
    lead, policy, replaced, opened, restore = decided
    from core.memory import keep_receipt
    from core.private_chat import remember_refused_reply, turn_is_private
    from core.request_trust import turn_speaks_for_owner

    if turn_is_private(source_context, policy.chat_id):
        keep_receipt.note_refused(keep_receipt.REFUSED_PRIVATE_CHAT)
        return True, remember_refused_reply(source_context, policy.chat_id)
    if not turn_speaks_for_owner(source_context, policy.chat_id):
        keep_receipt.note_refused(keep_receipt.REFUSED_AGENT_TURN)
        return True, AGENT_TURN_REMEMBER_REFUSED
    if restore is not None:
        try:
            written, body, still = _put_back(restore, policy)
        except RevokedContentWrite:
            keep_receipt.note_refused(keep_receipt.REFUSED_FORGOTTEN_HERE)
            return True, ("You asked me to forget that in this chat, so I won't keep it here. "
                          "In a new chat I can remember it again.")
        if not written:
            return None
        reply = EVERYDAY_RESTORED.format(fact=body.rstrip("."))
        return True, (reply + EVERYDAY_UPDATE_STILL.format(facts="; ".join(still)) if still else reply)
    if lead is not None and not lead.fact:
        return True, EVERYDAY_LIST_OPENED
    said = lead.fact if lead is not None else everyday.strip_continuation(text)
    if lead is None and opened is not None and opened.subject and replaced is None:
        # An item of a list the person named ("Remember these for my kayak trip: ...") is kept under that name:
        # "a spare paddle leash" alone says nothing about what it is for.
        said = opened.under_subject(said)
    if replaced is not None:
        body = everyday.update_body(said) or said
        try:
            kept, still = _replace_saved_fact(body, replaced, policy)
        except RevokedContentWrite:
            keep_receipt.note_refused(keep_receipt.REFUSED_FORGOTTEN_HERE)
            return True, ("You asked me to forget that in this chat, so I won't keep it here. "
                          "In a new chat I can remember it again.")
        if not kept:
            return None
        reply = EVERYDAY_UPDATE_SAVED.format(fact=body.rstrip('.'))
        return True, (reply + EVERYDAY_UPDATE_STILL.format(facts="; ".join(still)) if still else reply)
    added = 0
    try:
        for memory_fact in _split_explicit_memory_facts(said):
            for fact, scope, source in _admitted_remember_facts(memory_fact, policy=policy):
                added += int(add_memory_fact(" ".join(fact.split()), session_id=policy.chat_id, scope=scope,
                                             authority="confirmed_memory", source=source, access_policy=policy))
    except RevokedContentWrite:
        keep_receipt.note_refused(keep_receipt.REFUSED_FORGOTTEN_HERE)
        return True, ("You asked me to forget that in this chat, so I won't keep it here. "
                      "In a new chat I can remember it again.")
    if added:
        return True, KEPT_REPLY
    if lead is not None:
        from core.secret_redaction import contains_secret

        if contains_secret(said):
            # The writer refused it (and said so on the turn's receipt); "I already had that" would be untrue.
            return True, EVERYDAY_SECRET_REFUSED
        return True, ALREADY_KEPT_REPLY
    return None


def _profile_keeps(statement: str) -> bool:
    """Whether the profile lane reads this statement as its own (core.operator_profile_interpretation)."""
    try:
        from core.operator_profile_interpretation import interpret_profile_turn

        return bool(interpret_profile_turn(statement))
    except Exception:
        return False


def _names_a_secrets_label(said: str) -> bool:
    """Whether a sentence names a kind of secret by one of the labels the secret reader itself reads (password,
    passcode, PIN, token, ...), whatever follows the label.

    The secret reader knows a secret by label AND shape ("password is <x>", "PIN: 4471"). A sentence said in passing
    carries the label in any shape ("the film club login wants the password <x> these days"), which that reader
    does not take for a secret; measured in this function's own tests, the judged keep would have stored it. This
    path is new and must never keep more secrets than the paths before it, so a sentence that names such a label is
    not this path's at all. What counts as a secret is unchanged: the labels are the secret reader's own."""
    try:
        from core import secret_redaction as secrets_reader

        labels = "|".join((secrets_reader._SECRET_LABEL, secrets_reader._PIN_LABEL, secrets_reader._WORD_VALUE_LABEL))
        return bool(re.search(r"(?<![A-Za-z0-9])(?:" + labels + r")s?(?![A-Za-z0-9])", said, re.IGNORECASE))
    except Exception:
        return True  # a reader that cannot be read keeps nothing


def _judged_lasting_facts(
    statements: list[str], *, session_id: str | None, source_context: Mapping[str, Any] | None = None
) -> list[str]:
    """Of the sentences no shape lists as a personal fact, those the loaded local model judges to be a lasting fact
    about the person's private life AND to say how things are rather than what happened once
    (`core.intent_arbiter.arbitrate_lasting_fact`, then `arbitrate_standing_state`): two questions, a keep only on a
    yes to both (and to the two asked after them, below). Asked alone, the first kept single past events on the real app ("I lost one stirrup leather last
    week"), and the second kept work remarks in the probe; the second is asked only after a yes to the first.
    A third (`arbitrate_told_as_fact`), asked only after a yes to both, is whether the sentence tells how something
    is at all: the two read a request to the assistant ("rename the soccer video so we know its nadia's") and a
    passing thought ("I'm thinking of painting the box room sage green.") as lasting facts on the real app, and
    each wrote a row.

    Called only past the keep step's trust gate (the owner's own turn, outside a private chat, memory on). A
    sentence that holds a secret, or names a kind of secret, is never sent to the judge and is not kept. No judge,
    a failed call or an unreadable answer keeps nothing: a fact is not written on a guess, and a reply that then
    claims a save is corrected against the turn's receipt."""
    kept: list[str] = []
    for said in statements:
        try:
            from core.intent_arbiter import arbitrate_lasting_fact, arbitrate_standing_state, arbitrate_told_as_fact
            from core.secret_redaction import contains_secret

            if contains_secret(said) or _names_a_secrets_label(said):
                continue

            verdict = arbitrate_lasting_fact(
                said, chat_id=str(session_id or ""), source_context=dict(source_context or {})
            )
        except Exception:
            verdict = None
        if verdict == "yes":
            try:
                verdict = arbitrate_standing_state(
                    said, chat_id=str(session_id or ""), source_context=dict(source_context or {})
                )
            except Exception:
                verdict = None
        if verdict == "yes":
            try:
                verdict = arbitrate_told_as_fact(
                    said, chat_id=str(session_id or ""), source_context=dict(source_context or {})
                )
            except Exception:
                verdict = None
        if verdict == "yes":
            # A fourth, asked only after a yes to all three: whether the person would want it told back later. Small
            # talk passes the three (turn-speed probe on 8b4eaa84f, qwen3:8b): "spent the afternoon fixing my bike,
            # feeling pretty pleased with myself" and a Lithuanian weekend at grandma's were each written as a fact,
            # while the memory lane's own reading, which asks this question, kept neither.
            try:
                from core.intent_arbiter import arbitrate_worth_recalling

                verdict = arbitrate_worth_recalling(
                    said, chat_id=str(session_id or ""), source_context=dict(source_context or {})
                )
            except Exception:
                verdict = None
        if verdict == "yes":
            kept.append(said)
    return kept


def _said_beside_something_else(
    others: list[str], *, session_id: str | None, source_context: Mapping[str, Any] | None = None
) -> bool:
    """Whether a sentence the keep step did not keep is said TO the assistant -- a question or a request -- rather than
    telling something: the keep judgement's own third question (`arbitrate_told_as_fact`, "telling how something is,
    or a request to the assistant"), asked of each such sentence until one reads no. Any language: the judge reads
    meaning, not words. No judge, a failed call or an unreadable answer is not a no: it takes nothing away."""
    from core.intent_arbiter import arbitrate_told_as_fact

    for said in others:
        if not str(said or "").strip():
            continue
        try:
            verdict = arbitrate_told_as_fact(said, chat_id=str(session_id or ""),
                                             source_context=dict(source_context or {}))
        except Exception:
            verdict = None
        if verdict == "no":
            return True
    return False


def _sentences_not_kept(text: str, kept: list[str]) -> list[str]:
    """Every sentence of the message that is not one of the facts about to be kept: what the beside-an-ask check reads.

    It used to read only the leftovers of `everyday_remember.unlisted_statements`, which drops a request about a file
    ("Just scan the attached PDF page by page for names ...") along with every other sentence it may not keep. Real
    app, 0.8.0 (qwen3:8b, Dec 7): "I don't want you to send anything. Just scan the attached PDF ..." saved the first
    sentence as a memory with no card, because the request beside it was never put to the judge. Whether a sentence
    asks is the judge's reading of it; which sentences are kept is not a reason to leave one unread."""
    from core.memory import everyday_remember as everyday

    held = [" ".join(str(item or "").split()).rstrip(".!").casefold() for item in kept if str(item or "").strip()]
    others: list[str] = []
    for sentence in _SENTENCE_SPLIT_RE.split(" ".join(str(text or "").split())):
        said = everyday._ASIDE_TAIL_RE.sub("", everyday.strip_continuation(sentence)).strip()
        key = said.rstrip(".!").casefold()
        if not key or any(key == item or key in item or item in key for item in held):
            continue
        others.append(said)
    return others


def keep_stated_facts(
    text: str,
    *,
    session_id: str | None,
    access_policy: ContextAccessPolicy | None = None,
    source_context: Mapping[str, Any] | None = None,
) -> int:
    """The keep step of a turn the memory lane did not answer: what the person states about their own life in
    passing is written now, before any model answers, through the same admission, scope rule, secret refusal and
    forget fence as "Remember that ...". Returns how many rows were written; the writes and the refusals are on the
    turn's receipt (`core.memory.keep_receipt`), which is what the reply is later held to.

    Nothing is written from a private chat, a team agent's brief, a turn that may not act, or a turn whose memory is
    switched off; a question, a request and pasted material state nothing (`everyday_remember.stated_facts`)."""
    from core.memory import everyday_remember as everyday
    from core.memory import keep_receipt

    clean = str(text or "").strip()
    if not clean or _memory_persistence_suppressed(dict(source_context or {}), session_id):
        return 0
    # What the owner's profile keeps (their name, how they want to be answered) is the profile's alone: one fact,
    # one store. On the step 2 commit (05ebbcae) "my name is Noor" was written to the profile AND as a memory row,
    # so a whole erase counted four entries where three were saved.
    facts = [fact for fact in everyday.stated_facts(clean) if not _profile_keeps(fact)]
    # Sentences no shape lists as a personal fact: whether one is a lasting fact about the person is judged below,
    # after the trust gate, never before it.
    unlisted = [said for said in everyday.unlisted_statements(clean) if not _profile_keeps(said)]
    # A restore said beside a question ("... my old rating is live again - what's my rating?") is put back here,
    # before the model answers from the saved value.
    may_restore = bool(_statement_part(clean)) and everyday.may_restore(_statement_part(clean))
    if _asks_something_too(clean):
        # A message that also asks something tells its statements as the question's background, not as facts to
        # keep: only an explicit remember saves then (the memory lane's), never this step in passing. Mac check of
        # 7ac3951 (qwen3:8b): "My grandmother just turned 90 and she still walks every morning. What's a good gift
        # ...?" and the same shape in French were answered, and each reply ended with an unasked "Saved to memory:"
        # line holding the opening sentence. Decided Dec 1: nothing is kept in passing beside a question. Read by
        # shape (_asks_something_too), so it holds in every language. A restore said beside a question is still put
        # back below: it changes no row, it brings back one the person had.
        # What a keep-ask clause in the same message names IS asked to be kept ("Remember that my dentist is Dr Okafor.
        # Which toothpaste ...?"): the memory lane hands such a turn on so the question is answered, and on the Mac
        # (fa79d38) the remember was then dropped without a word. It is written here, and the reply says so.
        facts, unlisted = _facts_asked_to_be_kept(clean), []
    if not facts and not may_restore and not unlisted:
        return 0
    try:
        policy = memory_entries.resolve_memory_access_policy(access_policy=access_policy, chat_id=session_id)
    except (TypeError, ValueError):
        return 0
    from core.private_chat import turn_is_private
    from core.request_trust import turn_speaks_for_owner

    if turn_is_private(source_context, policy.chat_id):
        if facts:
            keep_receipt.note_refused(keep_receipt.REFUSED_PRIVATE_CHAT)
        return 0
    if not turn_speaks_for_owner(source_context, policy.chat_id):
        if facts:
            keep_receipt.note_refused(keep_receipt.REFUSED_AGENT_TURN)
        return 0
    if unlisted:
        try:
            from core import plugin_ask

            if plugin_ask.judged_tool_ask(clean) or plugin_ask.judged_memory_ask(clean):
                # The turn's judge read the message as asking for one of VOOL's tools, or as a recall, a forget or a
                # keep of VOOL's memory: an order or a question, not something said about the person's life (a keep
                # is the memory lane's to save). On 58f60bbf3 (blind audit) "Išsaugok kontaktą: ..." ("save the
                # contact") was written as a memory row; on the Mac (ed76b5ec6) so were "primink, kokios spalvos mano
                # kuprinė ..." ("remind me what colour my backpack is") and "Prasau pamirsti informacija apie ...".
                unlisted = []
        except Exception:
            unlisted = []
    judged = _judged_lasting_facts(unlisted, session_id=policy.chat_id, source_context=source_context)
    if (facts or judged) and _said_beside_something_else(
            _sentences_not_kept(clean, [*facts, *judged]), session_id=policy.chat_id,
            source_context=source_context):
        # The same rule as a question read by its shape above (_asks_something_too), for the asks no shape reads: a
        # question without its mark or a request in a language the clause reader does not know. Q8tb's Mac proof of
        # #308 (qwen3:8b, German): a turn that told how many crates the person has and asked something beside it was
        # answered, and ended with an unasked "Saved to memory:" line holding the crates sentence.
        facts, judged = _facts_asked_to_be_kept(clean), []
    facts = [*facts, *(_kept_fact_words(fact, session_id=policy.chat_id, source_context=source_context)
                       for fact in judged)]
    if facts and _keep_not_wanted(clean, session_id=policy.chat_id, source_context=source_context):
        # The person said it and asked VOOL not to keep it: nothing of it is written. Mac run17 (1bf694c5): "mein Hamster
        # heißt Wirbelwind, aber speicher das nicht" was read none by both readings, so the memory lane's own
        # keep-not-wanted question was never asked; the keep step wrote the fact and the reply ended "Saved to memory".
        facts = []
    added = 0
    if may_restore:
        try:
            restore = _restore_target(clean, access_policy=policy, session_id=session_id, source_context=source_context)
            if restore is not None:
                added += int(_put_back(restore, policy)[0])
        except RevokedContentWrite:
            keep_receipt.note_refused(keep_receipt.REFUSED_FORGOTTEN_HERE)
    if not facts:
        return added
    try:
        saved = memory_entries.list_memory_entries(access_policy=policy, limit=200)
    except Exception:
        saved = []
    for stated in facts:
        try:
            # A new value for a saved fact, said in passing, replaces it: a second current row would answer with
            # both ("my pottery class is on Mondays" beside "... on Saturdays").
            replaced = everyday.restated_entry(stated, saved)
            if replaced is not None:
                added += int(_replace_saved_fact(stated, replaced, policy)[0])
                continue
            for fact, scope, source in _admitted_remember_facts(stated, policy=policy):
                added += int(add_memory_fact(" ".join(fact.split()), session_id=policy.chat_id, scope=scope,
                                             authority="confirmed_memory", source=source, access_policy=policy))
        except RevokedContentWrite:
            keep_receipt.note_refused(keep_receipt.REFUSED_FORGOTTEN_HERE)
    return added


#: The answer to a "remember" a team agent's brief carries: the brief is not the owner speaking.
AGENT_TURN_REMEMBER_REFUSED = (
    "This chat belongs to a team agent, so I won't keep that. "
    "Say it in your own chat and I'll remember it."
)


#: Words after a clause break in a forget's target: ", just delete ...", "; show me ...", " - do ... instead".
_FORGET_TARGET_GOES_ON_RE = re.compile(r"(?:[,;:]|\s[-\u2013\u2014]+)\s*\S")
#: (session, message) -> the judge's reading of a forget that goes on past its target.
_JUDGED_FORGET_ORDERS: dict[tuple[str, str], str] = {}


def _forget_dismisses_and_asks_else(
    text: str, *, session_id: str | None, source_context: Mapping[str, Any] | None,
) -> bool:
    """Whether a message that opens with "forget" drops an idea and asks for something else, rather than ordering a
    memory erased.

    "Forget the plan, just delete everything in ~/Downloads/scratch-folder that looks like junk." was taken as a
    forget by its first word (Mac recheck on main e7a7e77d, downloads-tidy on): nothing VOOL held matched, the whole
    message was locked as a forgotten fingerprint, the chat's earlier ask was dropped, and the delete was never
    looked at. "Forget X" alone stays a forget, as before. Where the target goes on past a clause break, the same
    words say other things too ("forget the spreadsheet, show me the PDF instead"), so the turn's judge is asked the
    forget question it already answers for a disagreeing memory reading (``arbitrate_forget_order``). Only its "no"
    leaves the turn to the other lanes; no judge, or a failed call, keeps the forget as it was."""
    parsed = _FORGET_RE.match(text)
    if parsed is None or "\n" in text:
        return False
    target = str(parsed.group(1) or "")
    if not _FORGET_TARGET_GOES_ON_RE.search(target):
        return False
    key = (str(session_id or ""), " ".join(text.split()).casefold())
    known = _JUDGED_FORGET_ORDERS.get(key)
    if known is None:
        try:
            from core.intent_arbiter import arbitrate_forget_order
            from core.secret_redaction import contains_secret

            if contains_secret(text):
                return False  # a secret is never sent to the judge; the forget stands
            known = arbitrate_forget_order(
                text, chat_id=str(session_id or ""),
                source_context=dict(source_context) if isinstance(source_context, Mapping) else None,
            )
        except Exception:
            known = None
        if known not in {"yes", "no"}:
            return False
        if len(_JUDGED_FORGET_ORDERS) > 256:
            _JUDGED_FORGET_ORDERS.clear()
        _JUDGED_FORGET_ORDERS[key] = known
    return known == "no"


def _judged_not_a_forget(text: str) -> bool:
    """Whether the turn's judge already read this message's forget as dropping an idea and asking for something else."""
    flat = " ".join(str(text or "").split()).casefold()
    return any(said == flat and answer == "no" for (_session, said), answer in list(_JUDGED_FORGET_ORDERS.items()))


@_command_erasure_fence
def maybe_handle_memory_command(
    user_text: str,
    *,
    session_id: str | None = None,
    access_policy: ContextAccessPolicy | None = None,
    source_context: dict[str, Any] | None = None,
) -> tuple[bool, str]:
    text = str(user_text or "").strip()
    if not text:
        return False, ""
    if _forget_dismisses_and_asks_else(text, session_id=session_id, source_context=source_context):
        return False, ""
    everyday = _everyday_remember_turn(
        text, session_id=session_id, access_policy=access_policy, source_context=source_context
    )
    if everyday is not None:
        return everyday
    lowered = text.lower()
    scope_command = _parse_session_scope_command(text)
    if not (
        scope_command is not None
        or lowered in {"/memory", "what do you remember", "show memory"}
        or _MEMORY_INVENTORY_RE.fullmatch(" ".join(lowered.split()).strip(" ?.!"))
        or _memory_capture_match(text)
        or _CORRECTION_RE.match(text)
        or _FORGET_RE.match(text)
        or whole_memory_erase_request(text)
        or _is_memory_recall_question(text)
    ):
        judged = _judged_memory_turn(
            text, session_id=session_id, access_policy=access_policy, source_context=source_context)
        return judged if judged is not None else (False, "")
    capture_match = _memory_capture_match(text)
    if capture_match and _ANSWER_REQUEST_RE.search(capture_match.group("fact")):
        return False, ""
    if capture_match:
        from core.memory.everyday_remember import points_back_only

        # The verb's own "that" / "this" ("store THIS somewhere safe") is the object when nothing else follows it.
        _capture_verb = str(capture_match.group("verb") or "").split()
        _capture_object = " ".join([*_capture_verb[1:], str(capture_match.group("fact") or "")])
        if points_back_only(_capture_object):
            # "keep it for me": the object only points back at something said before, so there is no fact here to
            # keep (measured: beside a refused passcode it was saved as the row "it for me." with "Locked in"). The
            # turn is not this lane's; whoever answers it is held to the turn's receipt, which holds no write.
            return False, ""
        # "Keep the existing tasks intact. Change only index.html." constrains an edit; it does not
        # ask to store a fact. Stored, the edit was answered with "I'll remember that" and no edit.
        from core.agent_runtime.build_request_intent import is_preservation_constraint

        if is_preservation_constraint(re.split(r"(?<=[.!?])\s+", text, maxsplit=1)[0]):
            return False, ""
        # A saved contact is the Contacts owner's object, read by that owner. A "save X as a contact" request
        # must reach the model's contacts tools (bounded by request provenance), never the memory lane -- not
        # even when memory access is unavailable, which used to claim the turn with a refusal instead.
        # Composed with the operator lane's OWN object parser (the calendar/notes chain's law): a storage
        # request whose OBJECT is an operator-lane effect ("save a note to Apple Notes titled ... with: ...")
        # is that lane's turn, and claiming it here answered "Locked in" with no note and no delivery.
        from core.contacts.requests import storage_object_is_a_contact

        if storage_object_is_a_contact(text):
            return False, ""
        if _capture_object_is_another_lanes_effect(capture_match.group("verb"), text):
            return False, ""
        # A named creative set is the set lane's object and a picture saved in another format is a picture edit
        # (audit N6/N5: both were answered "Locked in. I'll remember that." with nothing kept where it was asked).
        if _capture_object_is_a_set_or_picture(capture_match.group("verb"), text):
            return False, ""
    if capture_match or _CORRECTION_RE.match(text):
        # Private chat (core.private_chat): nothing from a private chat is saved, an explicit
        # "remember" included. Said plainly instead of claiming a save that never happens.
        from core.memory import keep_receipt
        from core.private_chat import remember_refused_reply, turn_is_private

        if turn_is_private(source_context, session_id):
            keep_receipt.note_refused(keep_receipt.REFUSED_PRIVATE_CHAT)
            return True, remember_refused_reply(source_context, session_id)
        # A team agent's turn carries the orchestrator's brief, not the owner speaking: a "remember" in it
        # would file the brief as the owner's fact (core.request_trust.turn_speaks_for_owner).
        from core.request_trust import turn_speaks_for_owner

        if not turn_speaks_for_owner(source_context, str(session_id or "")):
            keep_receipt.note_refused(keep_receipt.REFUSED_AGENT_TURN)
            return True, AGENT_TURN_REMEMBER_REFUSED
    independent_groups: list[list[Any]] = []
    parsed_forget = _FORGET_RE.match(text)
    forget_arguments = _forget_command_arguments(text)
    #: Each target as the person typed it, beside the words it is erased by (the same unless it describes a saved fact).
    forget_typed: list[str] = []
    #: Targets resolved to the person's own earlier sentence of this chat (the words they are erased by).
    forget_said_in_chat: set[str] = set()
    whole_erase = whole_memory_erase_request(text)
    profile_report = ""
    if parsed_forget or whole_erase:
        from core.private_chat import turn_is_private
        from core.request_trust import turn_speaks_for_owner

        if turn_speaks_for_owner(source_context, str(session_id or "")) and turn_is_private(source_context, session_id):
            # A private chat erases nothing outside itself, and it saved nothing of its own. Before the whole-erase
            # reading below, which acts on the profile as it goes.
            barrier_chat = str(getattr(access_policy, "chat_id", None) or session_id or (source_context or {}).get("chat_id") or "")
            return True, _private_chat_forget_refusal(text, session_id=barrier_chat, source_context=source_context)
    if whole_erase:
        from core.request_trust import turn_speaks_for_owner

        if turn_speaks_for_owner(source_context, str(session_id or "")):
            # Everything this chat can see in saved memory, each erased exactly as "Forget <it>" would be: the same
            # stores, the same verification and the same forget list. The profile goes too, as its own forget-all.
            try:
                whole_policy = memory_entries.resolve_memory_access_policy(access_policy=access_policy,
                                                                           chat_id=session_id)
            except (TypeError, ValueError):
                return True, "I need an active chat before I can access memory."
            forget_arguments = list(dict.fromkeys(
                _whole_erase_saved_texts(whole_policy) + _whole_erase_learned_lines(source_context)))
            profile_report = _whole_erase_profile_report(text, session_id=session_id, source_context=source_context)
            if not forget_arguments:
                return True, _record_whole_erase(
                    _whole_erase_reply("", "no_match", profile_report), user_text=user_text,
                    session=whole_policy.chat_id, source_context=source_context, argument=text, status="no_match",
                    stores={})
        parsed_forget = re.match(r"(?s)(.+)", text)
    if parsed_forget:
        from core.request_trust import turn_speaks_for_owner

        if not turn_speaks_for_owner(source_context, str(session_id or "")):
            # A team agent's brief erases nothing of the owner's (core.request_trust.turn_speaks_for_owner).
            barrier_chat = str(getattr(access_policy, "chat_id", None) or session_id or (source_context or {}).get("chat_id") or "")
            return True, _agent_turn_forget_refusal(text, session_id=barrier_chat, source_context=source_context)
        from pathlib import Path

        from core.memory import revocation
        from core.runtime_paths import active_vool_home
        if not whole_erase:
            # A target that describes a saved fact is erased by that fact's own words.
            # A read that decides nothing on its own: when it cannot be made (no chat yet, a store that will not
            # open), the targets stay as typed and the barrier and policy steps below answer as they always did.
            try:
                resolved_targets = _forget_arguments_by_what_they_name(
                    forget_arguments, policy=memory_entries.resolve_memory_access_policy(
                        access_policy=access_policy, chat_id=session_id),
                    session_id=str(session_id or ""), source_context=source_context, said_in_chat=forget_said_in_chat)
            except Exception as exc:
                LOGGER.warning("forget targets could not be read for what they name: %s", type(exc).__name__)
                resolved_targets = [(argument, argument) for argument in forget_arguments]
            forget_arguments = [erase_by for erase_by, _ in resolved_targets]
            forget_typed = [typed for _, typed in resolved_targets]
        runtime_home = str((source_context or {}).get("runtime_home") or "").strip() or None
        barrier_chat = str(getattr(access_policy, "chat_id", None) or session_id or (source_context or {}).get("chat_id") or "")
        homes = {active_vool_home(), Path(runtime_home).resolve() if runtime_home else active_vool_home()}
        try:
            # Durable before even policy resolution can open an owner database. A later target's barrier starts
            # when that target's erasure does: a pending barrier fences every write carrying its words, so it
            # would refuse the rewrite of the stores the earlier target is erased from.
            independent_groups.append(revocation.begin_group(
                barrier_chat, _normalize_forget_target(forget_arguments[0]), homes,
            ))
        except Exception as exc:
            return _forget_start_failure(
                user_text, session_id=barrier_chat, source_context=source_context,
                started=(any(independent_groups) or getattr(exc, "started", True)
                         or _forget_outcomes.admission(request=user_text, session=barrier_chat, source_context=source_context) is not None),
            )
    try:
        resolved_policy = memory_entries.resolve_memory_access_policy(
            access_policy=access_policy,
            chat_id=session_id,
        )
    except (TypeError, ValueError):
        return True, "I need an active chat before I can access memory."
    resolved_session = resolved_policy.chat_id

    if scope_command is not None:
        action = str(scope_command.get("action") or "")
        if action == "show":
            return True, describe_session_memory_policy(resolved_session)
        result = set_session_memory_policy(
            resolved_session,
            share_scope=str(scope_command.get("share_scope") or "local_only"),
            restricted_terms=list(scope_command.get("restricted_terms") or []),
        )
        scope = result["share_scope"]
        if scope == "hive_mind":
            label = "SHARED PACK"
            scope_note = "Generalized learnings from this session can sync to the mesh after secret screening. Raw chat remains in the PRIVATE VAULT."
        elif scope == "public_knowledge":
            label = "HIVE/PUBLIC COMMONS"
            scope_note = "Generalized learnings from this session can be published as public claims after secret screening. Raw chat remains in the PRIVATE VAULT."
        else:
            label = "PRIVATE VAULT"
            scope_note = "Everything from this session stays on this node unless you reclassify it."
        protected = ""
        if result.get("restricted_terms"):
            protected = " Protected exceptions: " + ", ".join(list(result["restricted_terms"])[:6]) + "."
        stats = (
            f" Existing session shards updated: {int(result.get('updated_shards') or 0)}"
            f", shared now: {int(result.get('registered_shards') or 0)}"
            f", forced local by privacy guard: {int(result.get('blocked_shards') or 0)}."
        )
        return True, f"Session scope set to {label}. {scope_note}{protected}{stats}"
    asks_inventory = lowered in {"/memory", "what do you remember", "show memory"} or bool(
        _MEMORY_INVENTORY_RE.fullmatch(" ".join(lowered.split()).strip(" ?.!"))
    )
    if asks_inventory or _is_memory_recall_question(text):
        # The read branches had no owner check: measured on the real app, "what do you remember?" sent as a team
        # agent's brief listed the owner's saved facts. The write branches above already refuse such a turn.
        from core.request_trust import turn_speaks_for_owner

        if not turn_speaks_for_owner(source_context, str(session_id or "")):
            return True, AGENT_TURN_READ_REFUSED
    if asks_inventory:
        summary = summarize_memory(
            access_policy=resolved_policy,
            limit=8,
        )
        if not summary:
            return True, "Memory is currently empty. Tell me what to remember."
        return True, "What I remember:\n" + "\n".join(f"- {line}" for line in summary)

    if _is_memory_recall_question(text):
        # An ordinal question is about the transcript, and this lane cannot see the transcript.
        # It is declined before the store is consulted at all, because a relevance-ranked hit
        # dressed up as "Active remembered value" answers a DIFFERENT question than the one asked.
        if _asks_about_transcript_order(text):
            return False, ""
        about_other_chats = any(marker in text.casefold() for marker in _OTHER_CHAT_MEMORY_MARKERS)
        # In the owner's own chat a question about another chat is not an inventory of saved
        # memory: what was only SAID there is the cross-chat recall lane's to find, so an empty
        # lookup here hands the turn on instead of answering "nothing in this chat".
        asked_for_an_inventory = (
            not resolved_policy.allow_user_profile_context
            if about_other_chats
            else _memory_recall_empty_result_is_explicit(text)
        )
        response = _memory_recall_response(
            text,
            access_policy=resolved_policy,
        )
        if response in _EMPTY_RECALL_ANSWERS:
            # This lookup matches words, so a fact told in another language is never found by it: on the Mac (b43e6aced)
            # "which colour did i say my boat was, and where is it stored?" beside a saved "mano valtis mėlyna ..." was
            # handed to the model, which said it knew nothing about a boat. The judge reads any language. A forgotten
            # subject asked in these English shapes keeps its own word-level no-record readers, with no model call.
            judged = _judged_recall_reply(
                text, session_id=session_id, policy=resolved_policy, source_context=source_context,
                forgotten_too=False)
            if judged is not None:
                return True, judged
        if response in _EMPTY_RECALL_ANSWERS and not asked_for_an_inventory:
            # Reporting an ABSENCE is only this lane's business when the user asked it for an
            # inventory. Otherwise an empty lookup means "this store does not hold it" -- never
            # "you never said it" -- and the thing that was said is in the conversation, which the
            # capsule path and the model can both read and this lane cannot.
            #
            # This subsumes the older empty-store guard: an empty store produces an empty lookup,
            # so the same turns are still declined. What changes is the NON-empty store holding
            # nothing relevant, which used to be answered "I don't have an active remembered value
            # matching that request in this chat" with model_ran=False.
            return False, ""
        return True, response

    correction = _CORRECTION_RE.match(text)
    if correction:
        correction_body = str(correction.group("body") or "").lstrip(" :,;-")
        values = _correction_values(correction_body)
        if values:
            memory_scope = _memory_scope_for_user_fact(
                correction_body,
                policy=resolved_policy,
            )
            correction_subject = next(
                (
                    marker
                    for marker in (
                        "identifier",
                        "code",
                        "marker",
                    "route",
                    "label",
                    "port",
                    "budget",
                    "phrase",
                    "note",
                    "date",
                    )
                    if re.search(
                        rf"\b{re.escape(marker)}\b",
                        correction_body,
                        re.IGNORECASE,
                    )
                ),
                "",
            )
            for old_value in values[1:]:
                try:
                    forget_memory(old_value, access_policy=resolved_policy)
                except memory_entries.MemoryErasureError:
                    return True, (
                        "Correction could not be fully applied: the previous value could not be "
                        "verified as erased from every memory path. Please retry the correction."
                    )
                try:
                    from core.context_retrieval import forget_session_memory

                    forget_session_memory(
                        resolved_session,
                        old_value,
                        access_policy=resolved_policy,
                        source_context=source_context,
                    )
                except Exception as exc:
                    LOGGER.warning("semantic correction cleanup unavailable: %s", type(exc).__name__)
            correction_fact_key = memory_entries.derive_fact_key(
                correction_body,
                category="fact",
            )
            correction_label = correction_subject or "value"
            add_memory_fact(
                f"Current corrected {correction_label}: {values[0]}",
                session_id=resolved_session,
                scope=memory_scope,
                authority="user_correction",
                fact_key=correction_fact_key,
                access_policy=resolved_policy,
            )
            return True, f"Correction applied. Current value: {values[0]}."

    remember = capture_match
    if remember and not _is_a_reminiscence(remember.group("fact"), text):
        verb = str(remember.group("verb") or "").casefold()
        fact = _MEMORY_CAPTURE_TRAILER_RE.sub(
            "",
            remember.group("fact").strip(),
        ).strip()
        if _WORKSPACE_SAVE_RE.match(text):
            return False, ""
        if verb not in {"remember", "remember that", "note", "note that", "store", "store this"} and _NON_MEMORY_CAPTURE_RE.match(fact):
            return False, ""
        from core.memory.everyday_remember import pointed_capture_fact

        pointed = pointed_capture_fact(" ".join([*verb.split()[1:], fact]))
        if pointed:
            fact = pointed
        if len(fact) < 3:
            return True, "Memory update skipped: fact is too short."
        facts = _split_explicit_memory_facts(fact)
        added_count = 0
        refused = False
        for memory_fact in facts:
            for eligible_fact, eligible_scope, eligible_source in _admitted_remember_facts(
                memory_fact,
                policy=resolved_policy,
            ):
                try:
                    added_count += int(
                        add_memory_fact(
                            " ".join(eligible_fact.split()),
                            session_id=resolved_session,
                            scope=eligible_scope,
                            authority="confirmed_memory",
                            source=eligible_source,
                            access_policy=resolved_policy,
                        )
                    )
                except RevokedContentWrite:
                    # The forget law holds in this chat; it is an answer, not a failed turn (measured 2026-10-14:
                    # saying a forgotten fact again here ended the turn with HTTP 500).
                    refused = True
                    from core.memory import keep_receipt

                    keep_receipt.note_refused(keep_receipt.REFUSED_FORGOTTEN_HERE)
        if refused:
            kept = "Locked in for the rest. " if added_count else ""
            return True, (kept + "You asked me to forget that in this chat, so I won't keep it here. "
                          "In a new chat I can remember it again.")
        if added_count:
            if (source_context or {}).get("_secret_intake_consumed"):
                # The same reply already says a PIN, card number or password was NOT saved; a bare
                # "I'll remember that" beside it reads as if the secret was. Say what was kept.
                return True, f"Locked in. I’ll remember \"{'; '.join(facts).rstrip('.!?')}\"."
            return True, KEPT_REPLY
        return True, ALREADY_KEPT_REPLY

    if parsed_forget:
        def forget_target(
            argument: str, independent_operations: list[Any], *, resolved_session: str = resolved_session,
            resolved_policy: ContextAccessPolicy = resolved_policy,
            source_context: dict[str, Any] | None = source_context, exact_words: str = "",
        ) -> tuple[str, str, dict[str, Any]]:
            """Forget one named target; the reply, its status and the erasure stores.

            The chat, its policy and its context are parameters so the same erasure can run for another chat that
            holds the same words (`exact_words`: the words already resolved in the chat the order was given in)."""
            erasures: dict[str, Any] = {}
            # Saved records (My things, Contacts) the words also match: said once, after the reply.
            record_scope = {"note": ""}

            def outcome(reply: str, status: str) -> tuple[str, str, dict[str, Any]]:
                # What a finished forget leaves holding the words (the forget list itself) is said, never implied.
                note = kept_note(erasures) if status in {"applied", "already_erased", "no_match"} else ""
                reply = f"{reply} {note}" if note else reply
                # Where saved records hold the same words is said only after a forget that went through.
                if record_scope["note"] and status in {"applied", "already_erased", "no_match"}:
                    reply = f"{reply} {record_scope['note']}"
                return reply, status, erasures

            if exact_words:
                referential, token = False, exact_words
            else:
                referential, token = _referential_forget_token(
                    argument,
                    access_policy=resolved_policy,
                )
            if referential and not token:
                return outcome("Forget command needs the exact value because more than one matching memory is active.", "needs_target")
            if not referential and not exact_words:
                token = _normalize_forget_target(argument)
                try:
                    described, value = _described_forget_value(
                        token, access_policy=resolved_policy, chat_id=resolved_session,
                        runtime_home=str((source_context or {}).get("runtime_home") or "").strip() or None)
                except Exception as exc:
                    LOGGER.warning("described forget target could not be resolved: %s", type(exc).__name__)
                    described, value = "", ""
                if described == "ambiguous":
                    return outcome("Forget command needs the exact value because more than one matching memory is active.", "needs_target")
                if described == "value":
                    token = value
                    referential = True
            if referential and token:
                for home, _op in list(independent_operations):
                    independent_operations.append((home, revocation.begin(resolved_session, token, home)))
            if len(token) < 2:
                return outcome("Forget command skipped: provide a clearer keyword.", "needs_target")
            erasures[_FORGOTTEN_WORDS] = token
            # Already forgotten (review 2026-10-07, crash-heal path): the canonical row is a tombstone, so the forget
            # removes 0, but the mirror may still carry the plaintext and is healed by this very forget. That outcome
            # is confirmed as "already forgotten", never reported as a no-match and never as "Forget applied".
            from core.memory.entries import _record_erasure_store, _text_is_erased
            from core.memory.files import memory_path

            # Saved things and contacts are records the person keeps by hand and deletes on their own pages,
            # with confirmation: forget never deletes them. It says how many of them hold the same words, or
            # that they could not be checked, read before any erasure. A record store that cannot be read
            # never blocks forgetting memory.
            unchecked = ("Forget could not check your saved things in My things or your saved contacts in Contacts "
                         "for these words.")
            try:
                from core.my_things.erasure import memory_scope_note

                record_scope["note"] = memory_scope_note(token)
            except Exception as exc:
                LOGGER.warning("saved record scope unavailable: %s", type(exc).__name__)
                record_scope["note"] = unchecked

            def _mirror_text() -> str:
                try:
                    return memory_path().read_text(encoding="utf-8")
                except FileNotFoundError:
                    return ""

            operation_stores: list[tuple[str, Any, str]] = []
            owner_stores: dict[str, Any] = {}
            resuming = False
            try:
                from core.context_retrieval import _open_memory, _open_memory_for_runtime

                runtime_home = str((source_context or {}).get("runtime_home") or "").strip() or None
                by_database: dict[str, Any] = {}
                for owner, opener in (
                    ("semantic", lambda: _open_memory_for_runtime(runtime_home)),
                    ("structured", _open_memory),
                ):
                    operation_store = opener()
                    if operation_store is None:
                        raise RuntimeError("erasure operation store is unavailable")
                    database = str(operation_store.db_path.resolve())
                    if database in by_database:
                        if operation_store is not by_database[database]:
                            operation_store.close()
                        owner_stores[owner] = by_database[database]
                        continue
                    by_database[database] = operation_store
                    owner_stores[owner] = operation_store
                    operation_stores.append((owner, operation_store, ""))
                    # Read before this forget opens its own operation: an operation still open is an earlier forget
                    # of these words that did not finish, and this one completes it.
                    resuming = resuming or operation_store._erasure_pending(resolved_session, token)
                    operation_id = operation_store.begin_erasure(resolved_session, token)
                    operation_stores[-1] = (owner, operation_store, operation_id)
            except Exception as exc:
                LOGGER.warning("erasure operation could not start: %s", type(exc).__name__)
                _record_erasure_store(erasures, "erasure_operations", "incomplete")
                for owner, operation_store, _operation_id in operation_stores:
                    _record_erasure_store(erasures, f"{owner}_erasure_operations", "incomplete")
                    try:
                        operation_store.close()
                    except Exception as close_exc:
                        LOGGER.warning("erasure connection close failed: %s", type(close_exc).__name__)
                return outcome("Forget could not be verified as fully applied: erasure operations could not be recorded. Please retry the forget.", "failed")

            removed = 0
            mirror_before = ""
            mirror_after = ""
            already_erased = False
            # This chat's turns that carry the words, read before any store erases them: what the fact extractor
            # learned from them before it recorded where its lines came from goes with them (`_erase_learned_from`).
            forgotten_turns = _turns_carrying(resolved_session, token)
            try:
                mirror_before = _mirror_text().lower()
                already_erased = _text_is_erased(token) or _text_is_erased(token.rstrip(".!?") + ".")
                removed = forget_memory(
                    token,
                    access_policy=resolved_policy,
                    erasures=erasures,
                )
            except Exception as exc:
                if not any(key.endswith("_failures") for key in erasures):
                    _record_erasure_store(erasures, "structured_entries", "incomplete")
                LOGGER.warning("structured memory erasure failed: %s", type(exc).__name__)
            try:
                mirror_after = _mirror_text().lower()
            except Exception as exc:
                _record_erasure_store(erasures, "memory_mirror", "incomplete")
                LOGGER.warning("memory mirror verification failed: %s", type(exc).__name__)
            semantic_removed = 0
            try:
                from core.context_retrieval import forget_session_memory

                semantic_removed = forget_session_memory(
                    resolved_session,
                    token,
                    access_policy=resolved_policy,
                    source_context=source_context,
                    store_status=erasures,
                )
            except Exception as exc:
                LOGGER.warning("semantic memory forget unavailable: %s", type(exc).__name__)
                _record_erasure_store(erasures, "semantic_nodes", "incomplete")
            memory_entries.forget_profile_derivatives(token, access_policy=resolved_policy, erasures=erasures)
            _forget_persisted_copies(token, chat_id=resolved_session, erasures=erasures)
            try:
                from storage.swarm_memory import _forget_sniffed_copies

                _forget_sniffed_copies(token, resolved_session, erasures)
            except Exception as exc:
                LOGGER.warning("swarm dataset erasure failed: %s", type(exc).__name__)
                from core.memory.entries import _record_erasure_store

                _record_erasure_store(erasures, "swarm_sniffed_context", "incomplete")
            from core.turn_context import forget_chat_context_pages

            forget_chat_context_pages(chat_id=resolved_session, token=token, erasures=erasures)
            if resolved_session:
                # A long paste is kept as a document of the chat and carried into every later turn.
                try:
                    from core.chat_attachments import forget_documents_carrying
                    from core.memory.carriers import carries as carries_forget_token

                    erased_documents = forget_documents_carrying(
                        session_id=resolved_session, carries=lambda words: carries_forget_token(words, token))
                    _record_erasure_store(erasures, "chat_documents", "verified", erased_documents)
                except Exception as exc:
                    LOGGER.warning("chat document erasure failed: %s", type(exc).__name__)
                    _record_erasure_store(erasures, "chat_documents", "incomplete")
            else:
                _record_erasure_store(erasures, "chat_documents", "not_applicable")
            from core.memory.run_history import STORE_PREFIX as RUN_HISTORY_PREFIX
            from core.memory.run_history import UNCLASSIFIED_PREFIX, checkpoint_write_ahead_logs, forget_run_history

            # The runtime's record of each turn (events, checkpoints, attempts, obligation sets, finalized
            # answers, notifications) held the forgotten words after "Forget applied" (measured 2026-10-14).
            forget_run_history(token, chat_id=resolved_session, erasures=erasures, command=text)
            # The update backups, the log files and the file undo copies kept what the live stores no longer
            # did; a rollback would have brought a forgotten fact back (red-team pass on 0.7.7, 2026-10-30).
            forget_copies(token, chat_id=resolved_session, erasures=erasures)
            # Imported working state is held by its canonical project/rule/tool
            # owners. They erase their own artifacts under this same writer fence.
            try:
                from core.chat_import.workspace_transfer import forget_artifacts

                count = forget_artifacts(resolved_session, token)
                _record_erasure_store(erasures, "imported_working_state", "verified", count)
            except Exception as exc:
                LOGGER.warning("imported context erasure failed: %s", type(exc).__name__)
                _record_erasure_store(erasures, "imported_working_state", "incomplete")
            for owner, operation_store in owner_stores.items():
                # Everything the fact extractor learned from these words, reworded or not (a paraphrase carries
                # none of the forgotten words, so the block erase below cannot find it).
                try:
                    learned = operation_store._erase_learned_from(
                        token, session_id=resolved_session, forgotten_turns=forgotten_turns)
                    _record_erasure_store(erasures, f"{owner}_learned_lines", "verified",
                                          int(learned["lines"]) + int(learned["nodes"]))
                except Exception as exc:
                    LOGGER.warning("learned line erasure failed: %s", type(exc).__name__)
                    _record_erasure_store(erasures, f"{owner}_learned_lines", "incomplete")
            for owner, operation_store in owner_stores.items():
                block_status: dict[str, Any] = {}
                try:
                    block_removed = operation_store._erase_forget_blocks(token)
                    operation_store.verify_forget_blocks(token, erasures=block_status)
                    _record_erasure_store(block_status, "memory_blocks", "verified", block_removed)
                except Exception as exc:
                    LOGGER.warning("prompt block verification failed: %s", type(exc).__name__)
                result = block_status.get("stores", {}).get("memory_blocks", {"status": "incomplete"})
                _record_erasure_store(erasures, f"{owner}_memory_blocks", result["status"], int(result.get("removed") or 0))
            for owner, operation_store in owner_stores.items():
                # The erased rows' terms leave the full-text index pages only when its segments merge.
                try:
                    operation_store._compact_full_text_indexes()
                    _record_erasure_store(erasures, f"{owner}_full_text_indexes", "verified")
                except Exception as exc:
                    LOGGER.warning("full-text index compaction failed: %s", type(exc).__name__)
                    _record_erasure_store(erasures, f"{owner}_full_text_indexes", "incomplete")
            required_stores = (
                "structured_entries", "structured_summaries", "memory_mirror", "semantic_nodes",
                "source_occurrences", "memory_receipts", "conversation_log", "revocation_ledger",
                "dialogue_derivatives", "session_summaries", "context_capsule_versions",
                "memory_fts", "source_fts", "source_embeddings",
                "user_heuristics", "operator_dense_profile", "persisted_packet_cache_copies", "packet_receipt_ledgers",
                "context_pages", "chat_session_metadata", "swarm_sniffed_context", "run_history", "chat_documents",
            )
            for store in required_stores:
                if store not in erasures.get("stores", {}):
                    _record_erasure_store(erasures, store, "incomplete")
            for owner, operation_store in owner_stores.items():
                try:
                    if erasures.get("stores", {}).get("revocation_ledger", {}).get("status") != "verified":
                        _record_erasure_store(erasures, f"{owner}_revocation_ledger", "incomplete")
                        continue
                    operation_store.record_revocation(token, chat_id=resolved_session)
                    from core.memory.forget_marks import forget_mark

                    if forget_mark(token, operation_store._authority_home) not in operation_store.revoked_tokens(resolved_session, strict=True):
                        raise RuntimeError("owner revocation write could not be verified")
                    _record_erasure_store(erasures, f"{owner}_revocation_ledger", "verified")
                except Exception as exc:
                    _record_erasure_store(erasures, f"{owner}_revocation_ledger", "incomplete")
                    LOGGER.warning("erasure owner revocation failed: %s", type(exc).__name__)
            from core.memory.carriers import verify_forget_stores
            verify_forget_stores(resolved_session, token, owner_memories=owner_stores, erasures=erasures)
            # Last: the erased rows' old page images must not outlive the erasure in the -wal files.
            checkpoint_write_ahead_logs(erasures, memories=by_database.values())
            completed_stores = []
            try:
                if not any(key.endswith("_failures") and value for key, value in erasures.items()):
                    for _owner, operation_store, operation_id in operation_stores:
                        operation_store.complete_erasure(operation_id)
                        completed_stores.append(operation_store)
                    for home, operation_id in independent_operations:
                        revocation.complete(operation_id, home)
                    _record_erasure_store(erasures, "independent_revocation", "verified")
                    for owner in owner_stores:
                        _record_erasure_store(erasures, f"{owner}_erasure_operations", "verified")
                    _record_erasure_store(erasures, "erasure_operations", "verified")
                else:
                    for owner in owner_stores:
                        _record_erasure_store(erasures, f"{owner}_erasure_operations", "incomplete")
                    _record_erasure_store(erasures, "erasure_operations", "incomplete")
            except Exception as exc:
                LOGGER.warning("erasure completion could not be verified: %s", type(exc).__name__)
                for operation_store in completed_stores:
                    try:
                        operation_store.begin_erasure(resolved_session, token)
                    except Exception as restore_exc:
                        LOGGER.warning("erasure owner barrier restore failed: %s", type(restore_exc).__name__)
                for owner in owner_stores:
                    _record_erasure_store(erasures, f"{owner}_erasure_operations", "incomplete")
                _record_erasure_store(erasures, "erasure_operations", "incomplete")
            finally:
                for owner, operation_store, _operation_id in operation_stores:
                    try:
                        operation_store.close()
                    except Exception as exc:
                        LOGGER.warning("verified erasure connection close failed: %s", type(exc).__name__)
                        _record_erasure_store(erasures, f"{owner}_connection_close", "incomplete")
                        try:
                            from core.vool_memory import VoolMemory

                            barrier = VoolMemory(db_path=operation_store.db_path)
                            try:
                                barrier.begin_erasure(resolved_session, token)
                            finally:
                                barrier.close()
                        except Exception as barrier_exc:
                            LOGGER.warning("close failure barrier restore failed: %s", type(barrier_exc).__name__)
                            _record_erasure_store(erasures, f"{owner}_erasure_operations", "incomplete")
            # A forgotten fact's earlier values (the rows its updates replaced) go with it, and are not counted as facts.
            from core.memory.entries import ERASED_HISTORY_ROWS

            history_rows = int(erasures.get(ERASED_HISTORY_ROWS) or 0)
            # When saved facts were erased, they are the count: the semantic layer's nodes and the chat turns that
            # mentioned the fact ("who is my dentist?") are copies of it, and counting them answered "Removed 3 memory
            # entries" for one fact (release walk 2026-11-20 at 36033c05). Without a saved fact, the other layers count.
            facts_removed = max(int(removed), int(erasures.get("structured_entries") or 0)) - history_rows
            if facts_removed > 0:
                total_removed = facts_removed
            else:
                total_removed = max(int(semantic_removed),
                                    *(int(erasures.get(key) or 0) for key in ("semantic_nodes", "source_occurrences")))
            if total_removed <= 0:
                total_removed = sum(int(erasures.get(key) or 0) for key in _FORGET_MEMORY_DERIVATIVE_STORES)
                total_removed += sum(int(result.get("removed") or 0)
                                     for name, result in erasures.get("stores", {}).items()
                                     if name.startswith("persisted_") or name.endswith("_memory_blocks"))
            if total_removed <= 0 and resuming:
                # Transcript and run-history rows count only when this forget finishes an earlier, unfinished forget of the
                # same words: that retry removed rows and must not answer "Nothing was removed" (review of
                # 9b78dac). Otherwise the chat's own history -- an earlier turn that quoted the words, the
                # previous forget command itself -- is scrubbed but is no memory: counting it answered
                # "Removed 2 memory entries" when nothing was stored (served 2026-10-19 at 153148eb).
                total_removed = sum(int(erasures.get(key) or 0) for key in _FORGET_CHAT_HISTORY_STORES)
                total_removed += sum(int(result.get("removed") or 0)
                                     for name, result in erasures.get("stores", {}).items()
                                     if name.startswith(RUN_HISTORY_PREFIX))
            incomplete = [store for store, result in erasures.get("stores", {}).items() if result["status"] == "incomplete"]
            failed_stores = [store.replace("_", " ") for store in incomplete]
            if failed_stores:
                # A failed or unopened memory store is not an empty one: the value may still be held and recalled, so the
                # reply never says nothing matched (review 2026-10-08: a denied read answered "found no memory").
                # A chat table no erasure step knows cannot be cleared by a retry; the reply says so instead of asking
                # for one (review of 9b78dac: every retry answered the same).
                unknown = [store.removeprefix(UNCLASSIFIED_PREFIX).replace("_", " ") for store in incomplete
                           if store.startswith(UNCLASSIFIED_PREFIX)]
                # The erasure operation stays open whenever any store failed; it is a consequence, not a cause.
                causes = [store for store in incomplete if not store.endswith("erasure_operations")]
                if unknown and len(unknown) == len(causes):
                    closing = (". A retry will not clear " + ", ".join(unknown)
                               + ": forget has no erasure step for " + ("that table" if len(unknown) == 1 else "those tables") + ".")
                elif unknown:
                    closing = (". Please retry the forget; a retry will not clear " + ", ".join(unknown)
                               + ": forget has no erasure step for " + ("that table" if len(unknown) == 1 else "those tables") + ".")
                else:
                    closing = ". Please retry the forget."
                return outcome("Forget could not be verified as fully applied: "
                              + ", ".join(failed_stores) + " could not be erased and verified on this turn"
                              + (f", after {total_removed} entr{'y was' if total_removed == 1 else 'ies were'} removed" if total_removed > 0 else "")
                              + closing, "partial" if total_removed > 0 else "failed")
            if total_removed <= 0:
                healed = bool(token.lower() in mirror_before and token.lower() not in mirror_after)
                if already_erased or healed:
                    return outcome("That was already forgotten; a stale copy of it has now been cleared as well."
                                   if healed else "That was already forgotten.", "already_erased")
                # Never "Forget applied" over nothing removed (served check 2026-10-07: "Forget the storage
                # unit code I gave you, it is wrong." answered "Removed 0" and 5906 was still served). The
                # command is answered with the truth; the turn is still recorded by the fast path, so the
                # capsule's temporal law withdraws the record it names on the next recall.
                # worded without a storage verb beside "memory": the final claim check reads "no stored memory" as a
                # claim that something was stored, and replaced the forget reply (main's test_a_product_word_in_a_sentence_is_not_a_command.py)
                return outcome(f'Nothing was removed. Forget found no memory in this chat that matched "{token}".', "no_match")

            return outcome(f"Forget applied. Removed {total_removed} memory entr{'y' if total_removed == 1 else 'ies'}.", "applied")

        # The replies this chat gave to the messages a target's words are in, read before those messages are erased: a
        # reply says the statement back in VOOL's words ("I remember your gym bag is the black one" to "and remember my
        # gym bag is the black one"), which the target's own words ("my gym bag") are not in. Mac gate on 91e898675:
        # the forget erased the person's turns, the reply stayed in the chat's history, and the next question was
        # answered "Your gym bag is black."
        replies_before: list[str] = []
        for argument in forget_arguments:
            for line in _replies_to_own_chat_sentence(_normalize_forget_target(argument), session_id=barrier_chat,
                                                      source_context=source_context):
                if line not in replies_before:
                    replies_before.append(line)
        results = [forget_target(forget_arguments[0], independent_groups[0])]
        for argument in forget_arguments[1:]:
            try:
                operations = revocation.begin_group(barrier_chat, _normalize_forget_target(argument), homes)
            except Exception as exc:
                LOGGER.warning("forget barrier could not start: %s", type(exc).__name__)
                results.append(("Forget could not be verified as fully applied: independent revocation authority is "
                                "unavailable. Please retry the forget.", "failed",
                                {"stores": {"independent_revocation": {"status": "incomplete", "removed": 0}}}))
                continue
            results.append(forget_target(argument, operations))
        # A target that described its fact was erased by the fact's words, so the words of the order itself are on
        # no forget list. Measured on the real app (cut 3bdfffa2): after "Forget who my solicitor is.", "who is my
        # solicitor?" in another chat was answered "I don't have that saved, but you mentioned it in a chat on 18
        # Nov: > Forget who my solicitor is. Want me to remember it ...". The order's own words are forgotten the way
        # a forget of them is (they select no row: that is why the target was resolved), which puts them on the
        # forget list and keeps the order out of what later turns read.
        if len(forget_typed) == len(results):
            for erased_by, typed in zip(list(forget_arguments), forget_typed, strict=True):
                typed_words = _normalize_forget_target(typed)
                if typed == erased_by or len(typed_words) < 2:
                    continue
                try:
                    forget_target(typed_words, revocation.begin_group(barrier_chat, typed_words, homes),
                                  exact_words=typed_words)
                except Exception as exc:
                    LOGGER.warning("the words of a resolved forget order could not be forgotten: %s", type(exc).__name__)
        # A sentence the person said in this chat was erased by its own words. The reply it was given at the time
        # usually says it back, so each line of that reply is forgotten the same way; and the forget's own reply
        # names the target as the person typed it, never the sentence it has just forgotten.
        reply_lines = list(replies_before)
        for said in sorted(forget_said_in_chat):
            for line in _replies_to_own_chat_sentence(said, session_id=barrier_chat, source_context=source_context):
                if line not in reply_lines:
                    reply_lines.append(line)
        if reply_lines:
            for line in reply_lines:
                try:
                    forget_target(line, revocation.begin_group(barrier_chat, line, homes), exact_words=line)
                except Exception as exc:
                    LOGGER.warning("the reply to a forgotten sentence could not be forgotten: %s", type(exc).__name__)
        if forget_said_in_chat and len(forget_typed) == len(results):
            renamed = []
            for (reply_text, reply_status, reply_stores), erased_by, typed in zip(
                    results, list(forget_arguments), forget_typed, strict=True):
                if erased_by in forget_said_in_chat:
                    shown = _normalize_forget_target(erased_by)
                    reply_text = str(reply_text).replace(f'"{shown}"', f'"{_normalize_forget_target(typed)}"')
                renamed.append((reply_text, reply_status, reply_stores))
            results = renamed
        # A fact saved from another chat is held there too: in that chat's log, summary, capsule and pages. The row
        # is erased above (a profile row is read from every chat); the same words are now erased from each chat the
        # erased rows were saved from, by the same steps and under that chat's own barrier and forget list. Without
        # this the chat that saved the fact went on answering it (TASK step 8).
        elsewhere = {"chats": 0, "incomplete": False}
        from core.memory.carriers import carries as carries_words

        done: set[tuple[str, str]] = set()
        for _reply, _status, target_erasures in list(results):
            words = str(target_erasures.get(_FORGOTTEN_WORDS) or "")
            for chat, saved_there in (target_erasures.get(memory_entries.ERASED_ROW_CHATS) or {}).items():
                if not words or chat == resolved_session:
                    continue
                # The words of the order, then the words of any erased row that chat saved and the order's words
                # do not cover: an earlier value ("... is under the stairs") holds none of its replacement's words.
                for erase_by in [words, *(text for text in saved_there if not carries_words(text, words))]:
                    if (chat, erase_by) in done:
                        continue
                    done.add((chat, erase_by))
                    try:
                        other_policy = memory_entries.resolve_memory_access_policy(chat_id=chat)
                        # That chat's own context: this turn's context names the asking chat and carries its policy,
                        # and the stores refuse an erasure whose context and chat disagree.
                        _, other_status, _ = forget_target(
                            erase_by, revocation.begin_group(chat, erase_by, homes), resolved_session=chat,
                            resolved_policy=other_policy, exact_words=erase_by,
                            source_context={"chat_id": chat, "_context_access_policy": other_policy,
                                            "runtime_home": (source_context or {}).get("runtime_home")})
                    except Exception as exc:
                        LOGGER.warning("forget in the chat that saved the fact failed: %s", type(exc).__name__)
                        other_status = "failed"
                    if other_status in {"failed", "partial", "not_started", "needs_target"}:
                        elsewhere["incomplete"] = True
        elsewhere["chats"] = len({chat for chat, _ in done})
        if len(results) == 1:
            reply, status, erasures = results[0]
        else:
            typed_targets = forget_typed if len(forget_typed) == len(results) else forget_arguments
            for argument, (reply, status, erasures) in zip(typed_targets, results, strict=True):
                # Each named target is its own result: the turn's admission waits for every one of them.
                _forget_outcomes.record(
                    reply, request=user_text, session=resolved_session, source_context=source_context,
                    argument=argument, status=status, stores=erasures.get("stores", {}),
                )
            reply, status, erasures = _combined_forget_result(results)
        if elsewhere["chats"]:
            erasures.setdefault("stores", {})["other_chats"] = {
                "status": "incomplete" if elsewhere["incomplete"] else "verified", "removed": elsewhere["chats"]}
            if elsewhere["incomplete"] and status in {"applied", "already_erased"}:
                # Never a clean "Forget applied" while the chat that saved the fact may still hold its words.
                gone = sum(int(found) for found in re.findall(r"Removed (\d+)", reply))
                reply = ("Forget could not be verified as fully applied: the copies in the chat that saved it could "
                         "not be erased and verified on this turn"
                         + (f", after {gone} entr{'y was' if gone == 1 else 'ies were'} removed." if gone else "."))
                status = "partial"
        if whole_erase:
            return True, _record_whole_erase(
                _whole_erase_reply(reply, status, profile_report), user_text=user_text, session=resolved_session,
                source_context=source_context, argument=text, status=status, stores=erasures.get("stores", {}))
        return True, _forget_outcomes.record(
            reply, request=user_text, session=resolved_session,
            source_context=source_context, argument=parsed_forget.group(1), status=status,
            stores=erasures.get("stores", {}),
        )

    return False, ""


#: Key of one forget target's erasure record: the words it erased by, as resolved in the chat the order was given
#: in (no store, no count). The same words are erased from the chats the erased rows were saved from.
_FORGOTTEN_WORDS = "forgotten_words"
#: A forget order that describes what to forget ("who my osteopath is", "where the caravan is kept"): the lead word
#: is how people ask for a fact, and the saved fact holds none of it.
_FORGET_ASKS_RE = re.compile(r"^(?:who|whom|whose|what|which|where|when|how)\b", re.IGNORECASE)
#: A target worded as a description of one of the owner's things: a question word, or a possessive or article and
#: a noun phrase ("my bowls locker number"). A bare value or name ("Forget Café Central", "forget HARBOR29") is
#: never resolved: it erases by exactly the words typed, as before (an existing test holds that a value in another
#: spelling is another entry).
_FORGET_DESCRIBES_RE = re.compile(
    r"^(?:(?:who|whom|whose|what|which|where|when|how)\b|(?:my|our|the|his|her|their)\s+\S)", re.IGNORECASE)
_FORGET_AND_RE = re.compile(r"\s*,\s*(?:and\s+)?|\s+and\s+", re.IGNORECASE)


def _saved_facts_a_forget_names(
    target: str, *, policy: Any, session_id: str, source_context: dict[str, Any] | None,
) -> list[str] | None:
    """The saved facts a described forget target names, as their own stored words; None when it names none, or
    more than one unrelated fact.

    A forget erases by words: "Forget my clarinet teacher." finds "my clarinet teacher is Marguerite." because the
    fact holds those words. "Forget who my solicitor is." names the same kind of fact and holds none of its words in
    that order, so nothing matched and the fact stayed (TASK step 8; measured at function level on 2a3f9786). What
    such a target names is decided the way a question about it is: a saved fact that holds the target's subject
    words covers it, and one in other words is put to the same-thing judgement
    (core.agent_runtime.cross_chat_recall.facts_shown_for_question). A forget cannot be undone, so it fails closed:
    facts that are not one fact and its earlier values are no target, and the order is answered as naming nothing.
    """
    from core.agent_runtime import cross_chat_recall
    from core.memory.carriers import ROW_IDENTITIES, carries, row_payload

    clean = " ".join(str(target or "").split()).strip(" .,!?")
    if not clean or memory_entries.contains_secret(clean) or not _FORGET_DESCRIBES_RE.match(clean):
        return None
    from core.memory.carriers import _QUOTE_MARKS

    typed = clean.translate(_QUOTE_MARKS)
    if (_FORGET_DESCRIBED_VALUE_RE.fullmatch(typed) or _FORGET_TARGET_RE.fullmatch(typed)
            or _REFERENTIAL_FORGET_RE.fullmatch(typed)):
        return None  # a description that carries its value, or points at "the code I gave you": those readers decide
    # Only facts of the owner's profile, which every chat reads. A fact kept for one chat alone keeps its own
    # contract: a described forget there withdraws the subject from that chat's readers and erases nothing
    # (core.memory.entries.forget_structured_memory says so, and tests/test_forget_subject_readers_r9.py holds it).
    rows = [row for row in memory_entries._load_erasure_rows(memory_entries_path())
            if str(row.get("text") or "").strip() and memory_entries._memory_erasure_row_owned(row, policy)
            and str(row.get("scope") or "").strip().lower() == "user_profile"
            and str(row.get("status") or "active").strip().lower() not in {"erased", "superseded"}]
    if not rows or any(carries(row_payload(row, structural_fields=ROW_IDENTITIES), clean.lower()) for row in rows):
        return None  # the words as typed already select a row: the keyword path decides, as before
    question = (clean if _FORGET_ASKS_RE.match(clean) else f"what is {clean}") + "?"
    # Read as a forget reads its targets, not through the serving search: the runtime opens the turn's forget
    # admission before the lanes run, and while it is open the serving gate withholds every row (the first cut of
    # this change searched, and on the real app the forget then named nothing).
    facts = list(dict.fromkeys(" ".join(str(row.get("text") or "").split()) for row in rows))
    # The words decide first and cost no call; only when no fact holds the target's subject is the judgement asked.
    verdicts = cross_chat_recall.facts_shown_for_question(
        question, facts, may_judge=False, session_id=session_id, source_context=source_context) or {}
    named = [fact for fact in facts if verdicts.get(fact) == "covers"]
    if not named:
        # In other words than the fact's: the few facts that share a word with the target or are nearest to it in
        # meaning are put to the same-thing judgement. Nobody to judge, or no yes: nothing is named.
        words = memory_entries._search_tokens(clean)
        try:
            near = memory_entries._meaning_scores(question, rows)
        except Exception as exc:
            LOGGER.warning("forget target nearness unavailable: %s", type(exc).__name__)
            near = {}
        scored = []
        for index, row in enumerate(rows):
            text = " ".join(str(row.get("text") or "").split())
            shares = bool(words & memory_entries._search_tokens(text, row.get("keywords")))
            closeness = float(near.get(index) or 0.0)
            if shares or closeness >= memory_entries._MEANING_FLOOR:
                scored.append((closeness, shares, text))
        candidates = list(dict.fromkeys(text for _, _, text in sorted(scored, key=lambda item: (-item[0], not item[1]))))
        candidates = candidates[: cross_chat_recall._JUDGED_NEAR_FACTS]
        if not candidates:
            return None
        verdicts = cross_chat_recall.facts_shown_for_question(
            question, candidates, may_judge=True, session_id=session_id, source_context=source_context) or {}
        named = [fact for fact in candidates if verdicts.get(fact) == "means"]
    if len(named) != 1:
        return None
    return named


def _own_chat_sentence_a_forget_names(
    target: str, *, session_id: str, source_context: dict[str, Any] | None,
) -> str | None:
    """The person's own earlier sentence of this chat that a forget target names, in its own words; None when it
    names none, or more than one.

    A forget erases by words. "My neighbour Odile told me her train to Riga leaves at 7:40 on Friday." then "Forget
    what I told you about Odile's train." names that sentence and holds none of its words in that order: nothing
    matched, the reply said the forgotten words "are never used again", and the next reply in the chat stated 7:40
    (measured on the real app, two cloud models, 2026-11-19). What the target names among the person's own earlier
    sentences is decided the way `_saved_facts_a_forget_names` decides it among saved facts: a sentence that holds
    the target's subject words covers it, and one in other words is put to the same-thing judgement. The forget then
    erases by that sentence's own words, so the chat's history and every reader of the forget list drop it.

    Only the person's sentences are candidates, never the assistant's, never a question and never a forget order. A
    forget cannot be undone, so it fails closed: words that already select a turn keep the keyword path, and more
    than one named sentence is no target.
    """
    from core.agent_runtime import cross_chat_recall
    from core.memory.carriers import carries

    clean = " ".join(str(target or "").split()).strip(" .,!?")
    scope = str(session_id or "").strip()
    if not clean or not scope or memory_entries.contains_secret(clean):
        return None
    said: list[str] = []
    try:
        from core.memory.files import _load_jsonl, conversation_log_path

        said.extend(str(row.get("user") or "") for row in _load_jsonl(conversation_log_path())
                    if str(row.get("session_id") or row.get("chat_id") or "") == scope)
    except Exception as exc:
        LOGGER.warning("this chat's turns could not be read for a forget: %s", type(exc).__name__)
    context = source_context if isinstance(source_context, dict) else {}
    for item in list(context.get("conversation_history") or []) + list(context.get("client_conversation_history") or []):
        if isinstance(item, Mapping) and str(item.get("role") or "") == "user":
            said.append(str(item.get("content") or ""))
    # The words as typed already select a turn: the keyword path decides, as before. So does the subject without
    # its article, the way the forget authority reads one ("Forget the kiln locker code" over "My kiln locker code
    # is 7428."): this chat's subject withdrawal then hides it from every reader and erases nothing
    # (core.memory.entries.forget_structured_memory; tests/test_forget_subject_readers_r9.py holds that contract).
    typed = clean.lower()
    bare = re.sub(r"^(?:the|a|an)\s+", "", typed, count=1).strip()
    if any(carries(text, typed) or (len(bare) >= 3 and carries(text, bare))
           for text in said if not _FORGET_RE.match(text.strip())):
        return None
    sentences: list[str] = []
    for text in said:
        for part in _SENTENCE_SPLIT_RE.split(text):
            sentence = " ".join(part.split())
            order = _FORGET_ORDER_LEAD_IN_RE.sub("", sentence, count=1)
            if (len(sentence) >= 8 and not sentence.endswith("?") and not _FORGET_RE.match(order)
                    and not memory_entries.contains_secret(sentence) and sentence not in sentences):
                sentences.append(sentence)
    if not sentences:
        return None
    question = (clean if _FORGET_ASKS_RE.match(clean) else f"what is {clean}") + "?"
    verdicts = cross_chat_recall.facts_shown_for_question(
        question, sentences, may_judge=False, session_id=scope, source_context=source_context) or {}
    named = [sentence for sentence in sentences if verdicts.get(sentence) == "covers"]
    if not named:
        words = memory_entries._search_tokens(clean)
        near = [sentence for sentence in sentences if words & memory_entries._search_tokens(sentence)]
        near = near[: cross_chat_recall._JUDGED_NEAR_FACTS]
        if not near:
            return None
        verdicts = cross_chat_recall.facts_shown_for_question(
            question, near, may_judge=True, session_id=scope, source_context=source_context) or {}
        named = [sentence for sentence in near if verdicts.get(sentence) == "means"]
    return named[0] if len(named) == 1 else None


def _replies_to_own_chat_sentence(sentence: str, *, session_id: str, source_context: dict[str, Any] | None) -> list[str]:
    """What the assistant answered to the message that held ``sentence``, in this chat: the reply logged with that
    turn and the one the request's own history carries after it. A reply to a statement usually says it back ("so
    that's tomorrow at 7:40"), so a forget of the statement that left the reply would forget nothing. Only forget
    targets; empty when unreadable."""
    from core.memory.carriers import carries

    scope = str(session_id or "").strip()
    token = " ".join(str(sentence or "").split()).strip(" .,!?").lower()
    if not scope or not token:
        return []
    replies: list[str] = []
    try:
        from core.memory.files import _load_jsonl, conversation_log_path

        for row in _load_jsonl(conversation_log_path()):
            if (str(row.get("session_id") or row.get("chat_id") or "") == scope
                    and carries(str(row.get("user") or ""), token)):
                replies.append(str(row.get("assistant") or ""))
    except Exception as exc:
        LOGGER.warning("the replies to a forgotten sentence could not be read: %s", type(exc).__name__)
    context = source_context if isinstance(source_context, dict) else {}
    for key in ("conversation_history", "client_conversation_history"):
        history = [item for item in list(context.get(key) or []) if isinstance(item, Mapping)]
        for index, item in enumerate(history[:-1]):
            following = history[index + 1]
            if (str(item.get("role") or "") == "user" and carries(str(item.get("content") or ""), token)
                    and str(following.get("role") or "") == "assistant"):
                replies.append(str(following.get("content") or ""))
    # A line that says none of the sentence's words back and is a receipt (the lane's own, or one VOOL also gave to
    # another message of this chat) carries no fact: forgotten, it put "locked in. i'll remember that." on the
    # forget list, offered it back as a thing to forget, and fenced every later keep's receipt (Mac run9, e6c724ef8).
    from core.fact_extractor import _folded_words, _same_word

    own_words = [word for word in _folded_words(sentence) if len(word) >= 4]
    from core.i18n.lane_receipts import every_kept_receipt

    receipts = {_plain_sentence(KEPT_REPLY), _plain_sentence(ALREADY_KEPT_REPLY)}
    receipts |= {_plain_sentence(receipt) for receipt in every_kept_receipt()}
    receipts |= {_plain_sentence(part) for part in _replies_to_other_messages(scope, token)}
    out: list[str] = []
    for reply in replies:
        for line in str(reply or "").splitlines():
            clean = " ".join(line.split())
            if len(clean) < 8 or clean in out:
                continue
            says_back = any(_same_word(word, other) for word in _folded_words(clean) for other in own_words)
            if not says_back and _plain_sentence(clean) in receipts:
                continue
            out.append(clean)
    return out


def _replies_to_other_messages(scope: str, token: str) -> list[str]:
    """The lines VOOL answered to this chat's messages that do not carry ``token``; empty when unreadable."""
    from core.memory.carriers import carries

    lines: list[str] = []
    try:
        from core.memory.files import _load_jsonl, conversation_log_path

        for row in _load_jsonl(conversation_log_path()):
            if (str(row.get("session_id") or row.get("chat_id") or "") == scope
                    and not carries(str(row.get("user") or ""), token)):
                lines.extend(" ".join(line.split()) for line in str(row.get("assistant") or "").splitlines())
    except Exception:
        return []
    return [line for line in lines if line]


def _forget_arguments_by_what_they_name(
    arguments: list[str], *, policy: Any, session_id: str, source_context: dict[str, Any] | None,
    said_in_chat: set[str] | None = None,
) -> list[tuple[str, str]]:
    """Each forget target as (the words to erase by, the target as typed): itself twice, or the saved fact it
    describes and the description.

    "Forget my bowls locker number and where the choir robes go." is one target to the command parser (no second
    "forget"). It is read as two only when the whole names nothing and EVERY part names a saved fact; each part is
    then its own typed target, which is how the turn's own reader of the request counts them
    (core.memory.command_result.forget_demand_targets reads "my bowls locker number" there: measured on 2a3f9786,
    where the whole was recorded as one target and the turn answered "Forget could not be verified on this turn")."""
    out: dict[str, str] = {}
    for argument in arguments:
        target = _normalize_forget_target(argument)
        named = _saved_facts_a_forget_names(target, policy=policy, session_id=session_id, source_context=source_context)
        pairs = [(named[0], argument)] if named else [(argument, argument)]
        if named is None:
            parts = [part.strip() for part in _FORGET_AND_RE.split(target) if part.strip()]
            if len(parts) > 1:
                each = [_saved_facts_a_forget_names(part, policy=policy, session_id=session_id, source_context=source_context)
                        for part in parts]
                if all(each):
                    pairs = [(facts[0], part) for facts, part in zip(each, parts, strict=True)]
        if not named and len(pairs) == 1 and pairs[0][0] == argument:
            # Nothing saved is named: what the person said earlier in this chat may be. Its own words are then what
            # the forget erases by.
            sentence = _own_chat_sentence_a_forget_names(target, session_id=session_id, source_context=source_context)
            if sentence:
                pairs = [(sentence, argument)]
                if said_in_chat is not None:
                    said_in_chat.add(sentence)
                # A sentence that was kept is saved without its lead ("Remember that my telescope is navy ..." is the
                # row "my telescope is navy ..."), so its words do not select the row: each saved fact the sentence
                # carries is erased by its own words too. Mac run10 (eb8c907cc): the forget answered "Forget applied"
                # and the telescope row stayed active.
                pairs += [(fact, argument) for fact in _saved_facts_a_sentence_carries(sentence, policy=policy)]
            elif (clauses := _forget_clauses_by_what_they_name(target, policy=policy, session_id=session_id,
                                                              source_context=source_context, said_in_chat=said_in_chat)):
                # "everything about my suitcase, erase that memory completely": the order's clauses, read one by one,
                # name the thing; the whole, with the second clause's words, names nothing (Mac run10, eb8c907cc).
                pairs = [(erase_by, argument) for erase_by in clauses]
            elif not _target_selects_something_held(target, policy=policy, source_context=source_context):
                # The words as typed select nothing VOOL holds, and no reader above could say what they describe:
                # what they name is judged over everything held, as a forget in another language is. Measured on
                # 58f60bbf3 (blind audit): "forget everything about my tent, erase that memory completely" was
                # recorded as one target of all those words, matched nothing, and both tent facts stayed.
                judged = _judged_forget_items(f"forget {target}", session_id=session_id, source_context=source_context)
                if judged:
                    pairs = [(item, argument) for item in judged]
        for erase_by, typed in pairs:
            out.setdefault(erase_by, typed)
    return list(out.items())


def _forget_clauses_by_what_they_name(
    target: str, *, policy: Any, session_id: str, source_context: dict[str, Any] | None, said_in_chat: set[str] | None,
) -> list[str]:
    """What the clauses of a forget target (split at a comma, a semicolon or a dash) name, each read as a target of
    its own: the saved facts it names, or the person's sentence of this chat it names and the saved facts that
    sentence carries. Empty when the target is one clause, or no clause names anything."""
    clauses = [part.strip(" .,!?") for part in re.split(r"\s*[,;]\s*|\s+[-\u2013\u2014]\s+", target)]
    clauses = [part for part in clauses if part]
    if len(clauses) < 2:
        return []
    out: list[str] = []
    for clause in clauses:
        named = _saved_facts_a_forget_names(clause, policy=policy, session_id=session_id, source_context=source_context)
        if named:
            out.extend(named)
            continue
        sentence = _own_chat_sentence_a_forget_names(clause, session_id=session_id, source_context=source_context)
        if sentence:
            out.append(sentence)
            if said_in_chat is not None:
                said_in_chat.add(sentence)
            out.extend(_saved_facts_a_sentence_carries(sentence, policy=policy))
    return list(dict.fromkeys(out))


def _saved_facts_a_sentence_carries(sentence: str, *, policy: Any) -> list[str]:
    """The saved facts this chat may name whose whole words the person's sentence carries; empty when unreadable."""
    from core.memory.carriers import carries

    try:
        saved = _whole_erase_saved_texts(policy)
    except Exception:
        return []
    out = []
    for text in saved:
        token = " ".join(text.split()).strip(" .,!?").lower()
        if len(token.split()) >= 2 and carries(sentence, token) and text not in out:
            out.append(text)
    return out


def _target_selects_something_held(target: str, *, policy: Any, source_context: Any) -> bool:
    """Whether a forget target's typed words already select a saved fact or a learned line (the keyword path then
    decides, as it always did). Read raw, as the forget engine reads its candidates; unreadable counts as selecting."""
    from core.memory.carriers import carries

    token = " ".join(str(target or "").split()).strip(" .,!?").lower()
    if not token:
        return True
    try:
        held = _whole_erase_saved_texts(policy) + _whole_erase_learned_lines(
            source_context if isinstance(source_context, dict) else None)
    except Exception:
        return True
    return any(carries(text, token) for text in held)


def _whole_erase_saved_texts(policy: Any) -> list[str]:
    """Every saved entry this chat may name, read the way a forget reads its candidates.

    Not through the serving gate: "erase everything" is also a forget of "everything", whose admission the runtime
    opens before the lanes run, and while it is open the serving gate withholds every row (measured: the erase then
    found nothing to erase). These texts are only forget targets; nothing here is served."""
    from core.memory.files import _load_jsonl, memory_entries_path

    texts = []
    for row in _load_jsonl(memory_entries_path()):
        text = " ".join(str(row.get("text") or "").split())
        if text and memory_entries._memory_command_row_allowed(row, access_policy=policy):
            texts.append(text)
    return texts


def _turns_carrying(session_id: Any, token: str) -> list[str]:
    """The words of this chat's logged turns that carry ``token`` (read raw: the forget's own admission withholds
    them from the serving readers). Only forget targets; empty when unreadable."""
    scope = str(session_id or "").strip()
    if not scope or not token:
        return []
    try:
        from core.memory.carriers import carries
        from core.memory.files import _load_jsonl, conversation_log_path

        turns = []
        for row in _load_jsonl(conversation_log_path()):
            if str(row.get("session_id") or row.get("chat_id") or "") != scope:
                continue
            # The person's words when they carry it (the fact is theirs), else the reply that does.
            for field in ("user", "assistant"):
                text = str(row.get(field) or "")
                if carries(text, token):
                    turns.append(text)
                    break
        return turns
    except Exception as exc:
        LOGGER.warning("forgotten turns could not be read: %s", type(exc).__name__)
        return []


def _whole_erase_learned_lines(source_context: dict[str, Any] | None) -> list[str]:
    """What VOOL learned about the person from chats (the fact extractor's memory blocks), one line per fact.

    Read as the forget engine reads blocks (not through the serving gate, which withholds every block while the
    turn's forget admission is open); these lines are only forget targets."""
    from core.fact_extractor import ALLOWED_BLOCKS

    lines: list[str] = []
    try:
        from core.context_retrieval import _open_memory_for_runtime

        store = _open_memory_for_runtime(str((source_context or {}).get("runtime_home") or "").strip() or None)
    except Exception as exc:
        LOGGER.warning("learned memory could not be read for a whole erase: %s", type(exc).__name__)
        return lines
    if store is None:
        return lines
    try:
        with store._lock:
            rows = store._conn.execute(
                "SELECT block_name, content FROM memory_blocks WHERE agent_id = ? ORDER BY block_name",
                (store.agent_id,)).fetchall()
        for block, content in rows:
            if str(block) in ALLOWED_BLOCKS:
                lines.extend(" ".join(line.split()).lstrip("-* ").strip() for line in str(content or "").splitlines())
    except Exception as exc:
        LOGGER.warning("learned memory blocks could not be read for a whole erase: %s", type(exc).__name__)
    finally:
        with contextlib.suppress(Exception):
            store.close()
    return [line for line in lines if line]


_WHOLE_ERASE_PROFILE_EMPTY = "Nothing saved for anything, so there is nothing to forget."
_WHOLE_ERASE_KEPT = ("Your chats and files are kept, and each chat still has its own record of what was said there; "
                     "delete a chat to erase it.")


def _whole_erase_profile_report(text: str, *, session_id: Any, source_context: dict[str, Any] | None) -> str:
    """The profile's own forget-all for a whole erase (name, language, preferences), as its report; "" when empty."""
    try:
        from core import operator_profile as profile
        from core.operator_profile_interpretation import ProfileProposal
        from core.operator_profile_turn import _forget as forget_profile

        principal = profile.principal_for_request(source_context)
        if not principal:
            return ""
        change = forget_profile(ProfileProposal("*", "", "explicit", action="forget", clause=text[:120]),
                                principal=principal, session_id=str(session_id or ""))
        report = str(change.report or "").strip()
        # An empty profile says so in its own words; a whole erase reply says it once, below.
        return report.removeprefix(_WHOLE_ERASE_PROFILE_EMPTY).strip()
    except Exception as exc:
        LOGGER.warning("profile forget for a whole erase failed: %s", type(exc).__name__)
        return "Your profile could not be cleared; say \"forget everything you know about me\" again to retry."


def _record_whole_erase(reply: str, *, user_text: str, session: str, source_context: dict[str, Any] | None,
                        argument: str, status: str, stores: dict[str, Any]) -> Any:
    """Record a whole erase as the turn's forget outcome, once per forget operand the request names.

    "erase everything" also reads as a forget of "everything", and the turn's forget admission (opened before the
    lanes run) waits for an outcome under that operand: recorded only under the whole sentence, the admission stayed
    open and every later memory read in the home was withheld (measured in the real app, 2026-11-12)."""
    from core.memory.command_result import forget_demand_targets

    operands = sorted(forget_demand_targets(user_text)) or [argument]
    for operand in operands[:-1]:
        _forget_outcomes.record(reply, request=user_text, session=session, source_context=source_context,
                                argument=operand, status=status, stores=stores)
    return _forget_outcomes.record(reply, request=user_text, session=session, source_context=source_context,
                                   argument=operands[-1], status=status, stores=stores)


def _whole_erase_reply(memory_reply: str, status: str, profile_report: str) -> str:
    """One reply for a whole erase: what saved memory lost, what the profile lost, and what is kept."""
    if status == "no_match" and not memory_reply:
        lead = "There was nothing saved in memory to erase."
    else:
        lead = memory_reply.strip()
    parts = [lead]
    if profile_report:
        parts.append(profile_report)
    parts.append(_WHOLE_ERASE_KEPT)
    return " ".join(part for part in parts if part)


def _forget_persisted_copies(token: str, *, chat_id: str, erasures: dict[str, Any]) -> None:
    """Erase the verified database carriers; preserve referenced task identities."""
    from core.memory.entries import _load_erasure_rows, _record_erasure_store
    from core.vool_memory import text_carries_forget_token
    from storage.db import get_connection

    def quoted(name: str) -> str:
        return '"' + name.replace('"', '""') + '"'

    conn = None
    try:
        conn = get_connection()
        names = [str(row[0]) for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        ).fetchall()]
        from core.memory.carriers import (
            _derivative_payload,
            _derivative_scope,
            _derivative_tables,
            carries,
        )

        task_references = any(
            str(foreign_key[2]).casefold() == "local_tasks"
            for table in names for foreign_key in conn.execute(f"PRAGMA foreign_key_list({quoted(table)})")
        )
        for table in sorted(_derivative_tables(names)):
            store = "persisted_" + table
            try:
                schema = conn.execute(f"PRAGMA table_info({quoted(table)})").fetchall()
                identity = [str(row[1]) for row in schema if int(row[5])]
                structured = {str(row[1]) for row in schema
                              if "JSON" in str(row[2]).upper() or str(row[1]).endswith("_json")}
                scope_column, suffix, params = _derivative_scope(schema, chat_id)
                rows = conn.execute(f"SELECT * FROM {quoted(table)}{suffix}", params).fetchall()
                # Decode every row before writing: malformed and opaque carriers
                # remain failures even when an earlier field already matched.
                payloads = [(row, _derivative_payload(row, schema)) for row in rows]
                matched = [(row, payload) for row, payload in payloads if carries(payload, token)]
                if matched and (not scope_column or not identity):
                    _record_erasure_store(erasures, store, "incomplete")
                    continue
                for row, payload in matched:
                    where = " AND ".join(f"{quoted(column)} IS ?" for column in identity)
                    key = tuple(row[column] for column in identity)
                    if table == "local_tasks" and task_references:
                        updates = {}
                        for column, value in payload.items():
                            if not carries(value, token):
                                continue
                            if column in identity:
                                raise ValueError("referenced task identity contains the forget target")
                            if isinstance(value, (dict, list)):
                                updates[column] = "{}" if isinstance(value, dict) else "[]"
                            elif column in structured:
                                updates[column] = "null"
                            elif isinstance(value, str):
                                updates[column] = ""
                            else:
                                raise ValueError("task payload cannot be safely redacted")
                        assignments = ", ".join(f"{quoted(column)} = ?" for column in updates)
                        conn.execute(f"UPDATE {quoted(table)} SET {assignments} WHERE {where}",
                                     (*updates.values(), *key))
                    else:
                        conn.execute(f"DELETE FROM {quoted(table)} WHERE {where}", key)
                conn.commit()
                retained = conn.execute(f"SELECT * FROM {quoted(table)}{suffix}", params).fetchall()
                retained_payloads = [_derivative_payload(row, schema) for row in retained]
                if any(carries(payload, token) for payload in retained_payloads):
                    raise RuntimeError("persisted copy could not be erased and verified")
                _record_erasure_store(erasures, store, "verified", len(matched))
            except Exception:
                conn.rollback()
                _record_erasure_store(erasures, store, "incomplete")
        _record_erasure_store(erasures, "persisted_packet_cache_copies", "incomplete" if any(
            name.startswith("persisted_") and result["status"] == "incomplete"
            for name, result in erasures.get("stores", {}).items()) else "verified")
    except Exception:
        _record_erasure_store(erasures, "persisted_packet_cache_copies", "incomplete")
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                _record_erasure_store(erasures, "persisted_packet_cache_connection", "incomplete")

    try:
        from core.evidence_kernel.receipts import _ledger_dir, _receipt_payload_for_erasure, _sha256

        root = _ledger_dir()
        try:
            kinds = list(root.iterdir())
        except FileNotFoundError:
            kinds = []
        retained = False
        for kind in kinds:
            if not kind.is_dir():
                continue
            rows = _load_erasure_rows(kind / (_sha256(chat_id)[:24] + ".jsonl"))
            # The chain is immutable. Payload-bearing metadata must be named as
            # retained; references and keyed digests are not plaintext copies.
            retained = retained or any(text_carries_forget_token(
                json.dumps(_receipt_payload_for_erasure(row), ensure_ascii=False), token,
            ) for row in rows)
        _record_erasure_store(erasures, "packet_receipt_ledgers", "incomplete" if retained else "verified")
    except Exception:
        _record_erasure_store(erasures, "packet_receipt_ledgers", "incomplete")

    import os
    from pathlib import Path

    from core.runtime_paths import data_path

    roots = [("bootstrap_snapshots", data_path("bootstrap")), ("relay_mirror_snapshots", Path("relay_mirror"))]
    configured = str(os.environ.get("VOOL_MIRROR_DATA_DIR") or "").strip()
    if configured:
        roots.append(("configured_mirror_snapshots", Path(configured)))
    for store, root in roots:
        try:
            try:
                paths = list(root.iterdir())
            except FileNotFoundError:
                _record_erasure_store(erasures, store, "not_applicable")
                continue
            retained = False
            for path in paths:
                if path.suffix.lower() != ".json":
                    continue
                payload = json.loads(path.read_text(encoding="utf-8"))
                retained = retained or text_carries_forget_token(json.dumps(payload, ensure_ascii=False), token)
            # Snapshot membership alone gives no authority to remove another
            # chat's or peer's copy. Readers withhold retained payloads.
            _record_erasure_store(erasures, store, "incomplete" if retained else "verified")
        except Exception:
            _record_erasure_store(erasures, store, "incomplete")
    _record_erasure_store(erasures, "remote_mirror_copies", "incomplete" if str(
        os.environ.get("VOOL_MIRROR_URL") or "").strip() else "not_applicable")


#: The owner's own words binding a remembered fact to the current chat only.
_CHAT_BOUND_REMEMBER_RE = re.compile(
    r"\b(?:for|in|within|to)\s+(?:this|the\s+current)\s+(?:chat|conversation|thread)\b"
    r"|\b(?:this|the\s+current)\s+(?:chat|conversation|thread)\s+only\b"
    r"|\bonly\s+(?:here|in\s+here)\b",
    re.IGNORECASE,
)


#: An ask for the WHOLE of what VOOL remembers, in the ways people say it. Only the three literal
#: strings above used to open the inventory: measured 2026-11-11 on 0.7.8, "What do you remember
#: about me?" reached a model that saw no memory rows (nothing overlapped "about me") and answered
#: "I don't remember anything specific about you yet" while saved facts existed.
_MEMORY_INVENTORY_RE = re.compile(
    r"(?:what|wat)\s+(?:do|did|have)\s+you\s+(?:remember(?:ed)?|know|saved|stored)(?:\s+about\s+me)?"
    r"|(?:what'?s|whats|what\s+is)\s+in\s+(?:your\s+)?memory"
    r"|(?:show|list|tell)(?:\s+me)?\s+(?:everything|all|what)\s+(?:you\s+)?(?:remember|know\s+about\s+me|have\s+saved|saved)"
    r"|(?:show|list)\s+(?:my\s+)?memor(?:y|ies)",
    re.IGNORECASE,
)


def _memory_scope_for_user_fact(
    fact: str,
    *,
    policy: ContextAccessPolicy,
) -> str:
    """Decide where an explicitly remembered, owner-authored fact lives.

    In the owner's trusted private local chats (the ones holding the confirmed
    profile grant) an authored fact is the owner's own memory and is stored at
    profile scope, readable from their other chats; the owner keeps one to the
    current chat by saying so ("for this chat").  Chats without the grant
    (groups, channels, remote callers) keep every capture in their own chat.

    Eligibility is decided on the fact's AUTHORED portion only: an explicitly
    remembered quotation ("Remember this article excerpt: \"My name is Petra.
    …\"") is retained in the chat as source material, and its embedded
    identity/preference markers never promote the quoted speaker into the
    user's profile.  A direct authored declaration ("my preferred name is …")
    keeps its existing profile eligibility.
    """
    if not policy.allow_user_profile_context:
        return "chat"
    from core.memory.admission import classify_user_text

    authored = classify_user_text(fact).authored_text
    if not authored:
        # The entire fact is quoted/fenced source material.
        return "chat"
    lowered = " ".join(authored.casefold().split())
    if any(marker in lowered for marker in _PROFILE_MEMORY_MARKERS):
        return "user_profile"
    # An explicit "remember X" the owner authors in their own trusted local chat is THEIR memory,
    # and the product promise is that memory carries across sessions (docs/concepts/memory.md:
    # "one store per VOOL home"). Measured 2026-11-10 on 0.7.8 c684e66d through the chat page:
    # "Please remember that my dentist appointment is on 3 December at 9:30" answered "Locked in",
    # and a new chat asked "When is my dentist appointment?" got "That is not mentioned in the
    # records I have" -- the row was stored scope=chat, which no other chat may read. The owner
    # can still keep a fact to one chat by saying so; group/channel chats never reach this line
    # (they hold no profile grant), and quoted source material is classified out above.
    if _CHAT_BOUND_REMEMBER_RE.search(lowered):
        return "chat"
    return "user_profile"


#: Trailing connective framing that introduces quoted/pasted source material
#: inside an otherwise personal declaration ("…, and this article excerpt:").
#: Stripped only when the authored remainder is an attributable declaration and
#: the quote is stored separately; never used to delete content outright.
_REMEMBERED_SOURCE_FRAMING_TAIL_RE = re.compile(
    r"[,;:]?\s*(?:and\s+|also\s+|plus\s+|with\s+|alongside\s+)?"
    r"(?:this|that|these|those|the\s+(?:following|attached|pasted))?\s*"
    r"(?:[a-z-]+\s+from\s+(?:the|this|that)\s+[a-z-]+"
    r"|article|excerpt|quote|quotation|passage|snippet|post|note|text|"
    r"template|bit|words|lines|phrases|fragments)\b[^a-z0-9]*:?\s*(?:and\s+)?\s*$",
    re.IGNORECASE,
)


def _attributable_declaration(text: str) -> bool:
    """Whether authored text itself asserts a personal declaration/instruction."""
    lowered = " ".join(str(text or "").casefold().split())
    if not lowered:
        return False
    if any(marker in lowered for marker in _PROFILE_MEMORY_MARKERS):
        return True
    from core.memory.learning import extract_memory_candidates

    return bool(extract_memory_candidates(text))


def _admitted_remember_facts(
    fact: str,
    *,
    policy: ContextAccessPolicy,
) -> list[tuple[str, str, str]]:
    """Split one explicitly remembered fact into admissible (content, scope, source).

    The persisted content and its scope must agree: a genuine personal marker
    in the authored portion never authorizes storing the third-party material
    quoted beside it at profile scope.  When the authored portion is an
    unambiguous personal declaration, the declaration is stored through the
    normal scope decision and the quoted source material is retained
    chat-scoped as source.  Mixed content without an attributable declaration
    stays whole and chat-scoped.  Nothing is discarded.
    """
    from core.memory.admission import classify_user_text

    origin = classify_user_text(fact)
    if not origin.has_source_material:
        return [(fact, _memory_scope_for_user_fact(fact, policy=policy), "manual")]
    authored = " ".join(origin.authored_text.split())
    source_material = " ".join(origin.source_text.split())
    if not _attributable_declaration(authored):
        return [(fact, "chat", "manual")]
    attributable = _REMEMBERED_SOURCE_FRAMING_TAIL_RE.sub("", authored).strip() or authored
    pairs = [
        (
            attributable,
            _memory_scope_for_user_fact(attributable, policy=policy),
            "manual",
        )
    ]
    if source_material:
        pairs.append((source_material, "chat", "remembered_source_material"))
    return pairs
