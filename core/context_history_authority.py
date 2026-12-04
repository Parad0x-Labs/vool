"""Authority and bounds for provider-bound conversation history.

History admission and history expansion are deliberately different decisions:

* server-resolved scope decides whether any history may be selected;
* every admitted ordinary chat gets the most recent completed user/assistant exchange;
* continuation/relevance is only a hint to expand beyond that adjacency floor.

Keeping this contract in one typed policy prevents a lexical classifier from becoming an access
control gate again.  The classifier never appears in ``scope_allows_transcript`` and cannot turn it
off.  It can only select the already-authorized bounded expansion lane.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Any

ADJACENCY_FLOOR_MESSAGES = 2
EXPANDED_HISTORY_MESSAGES = 10
# A same-chat recall turn ("what did you say the archive number was?") binds its
# answer to the visible transcript itself — the system guidance tells the model to
# inspect these messages directly. A 10-message envelope holds ~4 exchanges, so the
# exchange that carried the answer silently fell out of longer chats and the model
# could only report absence (measured 2026-09-29, q90 dev corpus F12-08: the PV-2217
# ledger answer was 5 exchanges back). The recall envelope is explicitly requested
# only by recall turns; ordinary expansion keeps the 10-message shape and the shared
# 5000-char budget still bounds every window.
RECALL_HISTORY_MESSAGES = 24
HISTORY_MAX_CHARS = 5000
#: The ONE lawful exceedance of ``HISTORY_MAX_CHARS``: a continuation turn that explicitly
#: references a prior artifact (``_mentions_continuation`` in the prompt normalizer) must carry
#: that artifact whole, or the model truthfully answers that it cannot see the code it was told
#: to continue (measured live 2026-09-17: the 19,764-char task board was appended to the history
#: and then removed by the 5,000-char clamp; six consecutive paid turns answered "I don't have
#: access to the previous agent's code"). Bounded at 40,000 so the exception can never become an
#: unbounded prompt: a caller asking for more still gets 40,000, and every non-continuation turn
#: keeps the 5,000-char envelope exactly as before.
CONTINUATION_CARRY_HISTORY_MAX_CHARS = 40_000
AUTHORITATIVE_CORRECTIONS_PREFIX = (
    "Latest explicit user corrections for this chat are authoritative. "
    "They supersede older conflicting statements: "
)

#: The assistant side of an exchange whose published reply may not enter a live prompt.
#:
#: A8 suppression is ROW-scoped, but the semantic unit of a transcript is the EXCHANGE.  Dropping
#: only the assistant row leaves the user's request standing with nothing answering it, and a
#: pending-looking request is what a model acts on: measured live on build 7fe94596, acceptance
#: turn 6 ("who wrote the novel 1984?") was REFUSED, and turn 7 -- an unrelated question -- opened
#: with "The novel *1984* was written by George Orwell."  The runtime published in its own voice
#: the content it had declined to publish one turn earlier, so the contamination does not merely
#: add noise: it DEFEATS the refusal.
#:
#: This module already states history LIFECYCLE and AUTHORITY facts to the model in exactly this
#: way (see ``AUTHORITATIVE_CORRECTIONS_PREFIX``).  The request text itself is deliberately kept --
#: an explicit retry ("try again"), a previous-turn operand, a correction and a standing
#: prohibition all need their referent -- and only its lifecycle is restated: handled, closed, not
#: pending.  It carries no answer content and does not re-quote the refusal, which is what bled.
CLOSED_EXCHANGE_NOTICE = (
    "[Closed exchange: this earlier request was already handled and its reply is not available "
    "in this context. It is not an open request - answer it again only if the user asks again.]"
)


def closed_exchange_marker() -> dict[str, str]:
    """The stand-in that keeps a suppressed exchange a PAIR rather than a dangling request.

    Emitted in the ``assistant`` role because the exchange genuinely is complete -- the assistant
    did reply, and that reply is unavailable here.  Holding the role also makes the existing
    pairing machinery correct for free: ``most_recent_completed_exchange`` sees a completed pair,
    and ``enforce_history_budget`` groups the request and this notice into one semantic unit, so
    the budget can never drop the notice and re-strand the request it closes.
    """

    return {"role": "assistant", "content": CLOSED_EXCHANGE_NOTICE}


def is_closed_exchange_marker(text: Any) -> bool:
    """Whether `text` is this module's own closed-exchange notice.

    Self-recognition against the exported constant, the same device the refusal leads use: the
    marker is runtime status, never answer content, so no caller may treat it as a previous answer
    to re-present, shorten or quote.
    """

    return str(text or "").strip() == CLOSED_EXCHANGE_NOTICE


#: The assistant side of an exchange whose turn ended WITHOUT a model answer -- the runtime
#: published one of its own failure notices instead ("`model` hit its output limit ... Retry the
#: turn", "I couldn't get a usable model response ..."). To the READER that notice is right and
#: stays in the transcript; in a later PROMPT it is a trap. It sits in the assistant role holding
#: the very request it failed to answer, phrased as a pending instruction ("Retry the turn"), so
#: the next question arrives beside what still reads as an open task. Measured live 2026-09-15: a
#: wallet-security review turn truncated at the output limit, and the NEXT, unrelated design
#: question was answered with "Thank you for the detailed task description ... 1. Identify the 7
#: most important security or abuse risks" -- the failed turn's task, served as the current one.
#:
#: Same law as the closed marker above: keep the pair, restate the LIFECYCLE (attempted, never
#: answered, not open) and carry no request echo, which is what bled.
FAILED_EXCHANGE_NOTICE = (
    "[Failed exchange: this earlier request was attempted and never answered - the turn failed "
    "before a usable reply existed, and the runtime told the user to retry. It is not an open "
    "request: answer the user's current message, not this one.]"
)

#: The notice families the runtime itself authors when no model answer existed. Matched on stable
#: lead shapes and signature clauses of core/agent_runtime/memory_runtime.py and
#: core/incomplete_answer.py, never on a model's own wording: a genuine (even partial) answer
#: never begins with these. A partial answer keeps its own text -- only the no-answer notices
#: close the exchange.
_RUNTIME_FAILURE_NOTICE_RE = re.compile(
    r"^\s*(?:i\s+couldn't\s+get\s+a\s+(?:usable|live)\s+model\s+response"
    r"|i\s+found\s+(?:a\s+matching\s+cached\s+answer|relevant\s+local\s+memory)"
    r"|the\s+answer\s+came\s+back\s+cut\s+off"
    r"|\*?`?[\w.:/-]+`?\*?\s+hit\s+its\s+output\s+limit\s+before\s+it\s+completed\s+the\s+answer"
    # The provider-failure surfaces memory_runtime authors when a paid turn never produced a
    # reply (402 payment/no-provider, pinned-model refusal, fallback budget exhaustion). They
    # are notices, not answers, and a wall of them replayed as assistant history taught the
    # next model that every earlier turn had failed (measured live 2026-09-17: twenty
    # consecutive retry turns' 402 notices made claude deny an artifact riding its own prompt).
    # A paid lane's 402 notice, "<Provider> answered HTTP 402 <code>: ..." or "... payment or balance
    # required": older chats hold them for lanes this build no longer has, so the shape is matched
    # whatever single word names the provider.
    r"|[\w.-]+\s+answered\s+http\s+\d{3}\s+(?:[a-z]+_[a-z_]+\s*:|payment\s+or\s+balance\s+required)"
    r"|`[^`\n]+`\s+was\s+the\s+only\s+model\s+this\s+turn\s+was\s+allowed\s+to\s+use"
    r"|`[^`\n]+`\s+failed,\s+and\s+this\s+turn's\s+fallback\s+time\s+budget\s+ran\s+out"
    # The plain-words notices (memory_runtime NO_ANSWER_LEAD / UNFINISHED_ANSWER_LEAD, app bugs
    # 2026-11-12). The older wordings above and the signature clause below stay: chats already
    # hold them.
    r"|i\s+couldn['’]t\s+(?:get\s+an\s+answer\s+this\s+time|finish\s+this\s+answer)\s*:"
    r")"
    r"|no\s+cached\s+or\s+remembered\s+text\s+was\s+substituted",
    re.IGNORECASE,
)


def failed_exchange_marker() -> dict[str, str]:
    """The assistant-role stand-in for a turn that ended in a runtime failure notice."""

    return {"role": "assistant", "content": FAILED_EXCHANGE_NOTICE}


def is_failed_exchange_notice(text: Any) -> bool:
    """Whether `text` is this module's own failed-exchange notice (self-recognition)."""

    return str(text or "").strip() == FAILED_EXCHANGE_NOTICE


def assistant_text_is_runtime_failure_notice(text: Any) -> bool:
    """Whether an assistant row is a runtime-authored NO-ANSWER notice rather than an answer.

    Recognizes this runtime's own failure surfaces only. Fail-open by design: anything the
    recognizer does not know -- including a truncated-but-real partial answer, an honest denial a
    guard rewrote the reply into, or any model wording -- stays in the prompt as history.
    """

    return bool(_RUNTIME_FAILURE_NOTICE_RE.search(str(text or "").strip()))


def assistant_text_is_no_answer(text: Any) -> bool:
    """Whether an assistant row says that no answer exists: a runtime NO-ANSWER notice or a refusal.

    The two families the prompt-history gate already keeps out of the next prompt: the notices
    above (the failed-exchange marker) and every refusal `core.grounding_publication` lists in
    `is_typed_refusal_text` (the closed marker, `_assistant_text_unavailable`). Memory keeps them out
    of recall for the same reason. Stored as "assistant said", a refusal ("I can't publish this
    answer: ... `qwen3:4b` is not certified to author on this runtime ...") was served beside a later
    question as a fact of the chat, and the model answered that it had no context (Database run
    14a, 2026-11-12). The person's own words from that turn are kept. Self-recognition only: the
    runtime's own leads, never a model's wording, so an answer that explains a failure stays.
    """
    if assistant_text_is_runtime_failure_notice(text):
        return True
    try:
        from core.grounding_publication import is_typed_refusal_text

        return bool(is_typed_refusal_text(str(text or "")))
    except Exception:
        return False

_SAME_CHAT_HISTORY_RECALL_RE = re.compile(
    r"^\s*(?:(?:great|perfect|nice|cool|awesome|thanks|thank\s+you)[,!\s]+|"
    r"can|could|would\s+you\s+)?(?:"
    r"what|which|list|show|repeat|recall|remind|summarize|tell\s+me"
    r")\b[^\n]{0,240}\b(?:"
    r"earlier|before|above|history|this\s+(?:chat|conversation)|"
    r"(?:did|have)\s+(?:we|i|you)\s+(?:ask|answer|say|calculate)|"
    r"(?:my|our)\s+first\s+(?:question|thing|message|ask|request)|"
    r"(?:question|thing|message|ask|request)\s+(?:i|we)\s+(?:asked|said|typed|wrote|sent)|"
    r"what\s+(?:i|we)\s+(?:asked|said|typed|wrote|sent)\b[^.!?]{0,20}\bfirst\b"
    r")\b",
    re.IGNORECASE,
)
# Bare follow-ups that resolve against the reply they follow ("the one before that?",
# "before that?"). Whole-message anchored: a sentence that merely mentions "the one
# before the shelf" keeps its ordinary reading.
_BARE_PREVIOUS_REFERENCE_RE = re.compile(
    r"^\s*(?:and\s+|so\s+|then\s+|ok(?:ay)?[,.]?\s+|what\s+about\s+|how\s+about\s+)*"
    r"(?:the\s+)?one\s+before(?:\s+(?:that|this|it))?\s*[?.]?\s*$"
    r"|^\s*(?:and\s+|so\s+|then\s+|ok(?:ay)?[,.]?\s+)*before\s+that\s*[?.]?\s*$",
    re.IGNORECASE,
)
_DIRECT_TRANSCRIPT_RECALL_HEAD_RE = re.compile(
    r"^(?:(?:and|also|ok|okay|so|then|great|perfect|nice|cool|awesome|thanks|thank\s+you)[,!\s]+)*(?:"
    r"what|which|show|list|repeat|recall|remind|tell\s+me|part\s+[a-z0-9]+|"
    r"(?:list\s+)?item\s+\d+"
    r")\b",
    re.IGNORECASE,
)
_DIRECT_TRANSCRIPT_SUBJECT_RE = re.compile(
    r"\b(?:title|heading|headline|name|word|phrase|sentence|line|number|value|result|answer|"
    r"math|maths|calculation|multiply|multiplication|product|part|(?:list\s+)?item|entry|bullet)\b",
    re.IGNORECASE,
)
_DIRECT_TRANSCRIPT_REFERENCE_RE = re.compile(
    r"\b(?:earlier|before|above|previous|last\s+(?:answer|reply|response|message)|just\s+now|"
    r"this\s+(?:chat|conversation)|from\s+(?:the\s+)?(?:chat|conversation))\b|"
    r"\byou\b[^.!?]{0,60}\b(?:gave|give|said|say|wrote|write|used|use|suggested|called|got|get|answered)\b",
    re.IGNORECASE,
)
_DIRECT_RECALL_TYPO_WORDS = {
    "wht": "what",
    "waht": "what",
    "wat": "what",
    "titl": "title",
    "headng": "heading",
    "sentnce": "sentence",
    "phrse": "phrase",
    "numbr": "number",
    "frm": "from",
    "b4": "before",
    "u": "you",
    "gve": "gave",
}


@dataclass(frozen=True)
class ContextHistorySelection:
    transcript_allowed: bool
    max_messages: int
    max_chars: int
    authority_reason: str
    expansion_reason: str

    @property
    def expands_beyond_adjacency(self) -> bool:
        return self.transcript_allowed and self.max_messages > ADJACENCY_FLOOR_MESSAGES


#: What "we" worked out in a conversation -- settled, decided, agreed, chose, planned -- is in that
#: conversation's earlier turns, VOOL's own replies included ("We settled it: the tide table first").
JOINT_DECISION_RE = re.compile(
    r"\b(?:we|us)\b[^?.!]{0,40}?\b(?:settl\w*|decid\w*|agree\w*|conclu\w*|chose|choos\w*|pick\w*|"
    r"went\s+with|go(?:ing)?\s+with|land(?:ed)?\s+on|plann?\w*|figur\w*\s+out|work\w*\s+out|sort\w*\s+out)\b",
    re.IGNORECASE,
)
#: "where did we leave off?", "where were we?", "what were we working on?": the conversation's own course.
RESUME_RE = re.compile(
    r"\b(?:where\s+(?:did|had|have)\s+we\s+(?:leave|left|stop(?:ped)?|get|got)\b|where\s+were\s+we\b|"
    r"what\s+were\s+we\s+(?:doing|working\s+on|talking\s+about|discussing|up\s+to)\b|"
    r"what\s+(?:did|have)\s+we\s+(?:talk(?:ed)?|chat(?:ted)?)\s+about\b)",
    re.IGNORECASE,
)
#: The gap after a lead word is a comma gap or a space gap, never both: with "\s*,?\s+" a run of spaces could be
#: shared out between the two space groups many ways, which backtracks exponentially on text not collapsed first.
_CONVERSATION_QUESTION_HEAD_RE = re.compile(
    r"^\s*(?:(?:and|so|ok|okay|also|then|remind\s+me|tell\s+me|can\s+you\s+remind\s+me)(?:\s*,\s+|\s+))*"
    r"(?:what|which|how|where|when|did|have|had)\b",
    re.IGNORECASE,
)


def asks_about_this_conversation(text: str) -> bool:
    """A question about what "we" worked out in this conversation, or where it left off.

    Such a question continues the conversation it is asked in: its answer is in the earlier turns,
    so the model reads them, not just the last exchange. Measured on the real chat (chat import
    run 4, 2026-11-12): "What did we settle last time?", asked one exchange after a continued
    chat's decision, reached the model with only that last exchange, and the decision was not in it.
    A quoted example is content, as in ``is_same_chat_history_recall``.
    """

    raw = " ".join(str(text or "").split())
    if not raw or raw.startswith(('"', "'", "`", "\u201c", "\u2018")):
        return False
    return bool(RESUME_RE.search(raw) or (JOINT_DECISION_RE.search(raw) and _CONVERSATION_QUESTION_HEAD_RE.match(raw)))


#: The words an order-of-asking question is made of. A slip of one ("frist", "quesiton", "lsat") still asks it: "ok what
#: did i ask frist here thx" was answered by the model from the wrong message (real-app check v3 on fe98e849, 2026-11-22).
#: Folded by the runtime's one typo budget (core.typo_fold).
_ORDER_ASK_WORDS = ("first", "last", "previous", "question", "questions", "asked", "message", "messages")
#: A lead-in before the ask ("um what was my last question", "ok what did i ask first here"): up to three words with
#: no "I"/"my" of their own. "I wonder what my last question to the doctor should be" keeps its lead and stays prose.
_ASK_LEAD_IN_RE = re.compile(
    r"^\s*(?P<lead>(?:(?!(?:what|which|whats|show|list|repeat|recall|remind|tell|summari[sz]e)\b)[a-z]+[,!.:;-]*\s+){1,3}?)"
    r"(?=(?:what|which|whats|what's|show|list|repeat|recall|remind|tell|summari[sz]e)\b)",
    re.IGNORECASE,
)
_ASK_LEAD_IN_OWNER_RE = re.compile(r"\b(?:i|i'm|me|my|we|our|us)\b", re.IGNORECASE)
#: "what was my last question", "what did I just ask", "remind me my previous message": the person's own latest message
#: in this chat, read from the transcript (core.agent_runtime.same_chat_recall). Left to the model, "um what was my last
#: question :)" was answered with the message before it (real-app check v3 on fe98e849, 2026-11-22).
_LAST_OWN_MESSAGE_RE = re.compile(
    r"^\s*(?:(?:what|which)(?:'s|s)?\s+(?:was|were|is)?\s*(?:my|our|the)\s+(?:last|previous|latest|most\s+recent)\s+"
    r"(?:question|message|ask|request)\b(?!\s+(?:to|for|about|on|of)\b)"
    # The message just before the one being written: "what was the question right before this one", "which message
    # came before this", "what did i ask just before this". "This" is the current message, so what it names is the
    # person's own latest message (real-app gate on the v0.8 line, Nov 24: the model quoted the current message back).
    r"|(?:(?:remind|tell)\s+me[,:]?\s+)?(?:what|which)(?:'s|s)?\s+(?:was|were|is|came)?\s*(?:my|our|the)\s+(?:question|message|ask|request)\s+"
    r"(?:(?:i|we)\s+(?:asked|sent|wrote|typed)\s+)?(?:(?:right|just|directly|immediately)\s+)?before\s+(?:this|that)"
    r"(?:\s+one)?\s*(?:[?.!]|$|\s+(?:please|pls|thanks|thank\s+you|ty|thx)\b)"
    r"|(?:(?:remind|tell)\s+me[,:]?\s+)?(?:what|which)\s+did\s+(?:i|we)\s+(?:ask|say|type|write|send)\s+(?:(?:right|just|directly|immediately)\s+)?"
    r"before\s+this(?:\s+one)?\b"
    r"|(?:(?:remind|tell)\s+me[,:]?\s+)?(?:what|which)\s+(?:question|message|ask|request)\s+(?:came|was)\s+(?:(?:right|just|directly|immediately)\s+)?"
    r"before\s+this(?:\s+one)?\s*(?:[?.!]|$)"
    r"|(?:what|which)\s+did\s+(?:i|we)\s+(?:just\s+|last\s+)(?:ask|say|type|write|send)\b"
    r"|(?:remind|tell)\s+me\s+(?:what\s+)?(?:my|our)\s+(?:last|previous)\s+(?:question|message)\s+was\b)",
    re.IGNORECASE,
)


def plain_order_ask(text: str) -> str:
    """The ask with a slip of its order words mended and a lead-in of its own words dropped."""
    from core.typo_fold import fold_near_miss_tokens

    clean = fold_near_miss_tokens(" ".join(str(text or "").split()), _ORDER_ASK_WORDS)
    lead = _ASK_LEAD_IN_RE.match(clean)
    if lead is not None and not _ASK_LEAD_IN_OWNER_RE.search(lead.group("lead")):
        clean = clean[lead.end():]
    return clean


def asks_for_last_own_message(text: str) -> bool:
    """Whether the ask is for the person's own latest message in this chat ("what was my last question?")."""
    return bool(_LAST_OWN_MESSAGE_RE.search(plain_order_ask(text)))


#: The conversation itself named as the thing asked about: "this chat", "here so far", "what we covered / discussed /
#: talked about / went over". A "we" verb followed by a place or a third party ("we discussed at the meeting", "we
#: covered with the landlord") is about another conversation and is left alone.
_THIS_CONVERSATION_RE = re.compile(
    r"\bthis\s+(?:chat|conversation|thread|session)\b(?!\s+(?:with|between|from)\b)"
    r"|\b(?:in\s+)?here\s+so\s+far\b|\bso\s+far\s+(?:in\s+)?(?:here|this\s+chat)\b"
    r"|\b(?:we|i|you)\s+(?:have\s+|'ve\s+|already\s+|just\s+)?"
    r"(?:covered|discussed|talked\s+about|went\s+over|gone\s+over|went\s+through|gone\s+through|chatted\s+about|"
    r"spoke\s+about|done|did|asked\s+about|asked)\b(?!\s+(?:at|during|with|in\s+(?:the|my|our|a)|on\s+the)\b)"
    r"(?=[^.?!]{0,20}(?:\b(?:here|today|so\s+far|in\s+this\s+chat|now)\b|[?.!]|$))",
    re.IGNORECASE,
)
#: Asking for the conversation back, in summary or as a list: recap, summary, sum up, go over, list, run through.
_RECAP_ASK_RE = re.compile(
    r"\b(?:recap|summar(?:y|ies|i[sz]e|i[sz]ing)|sum\s+(?:it\s+|this\s+|that\s+)?up|go\s+(?:back\s+)?over|"
    r"run\s+(?:me\s+)?through|rundown|overview|list|everything|all\s+(?:the\s+)?(?:things|stuff|topics))\b",
    re.IGNORECASE,
)


def asks_for_chat_recap(text: str) -> bool:
    """A request to have THIS conversation recapped or listed back ("so recap this chat for me ty", "list all the things
    we covered here please", "can you sum up what we've discussed so far?").

    The answer is the chat's own transcript, never a tool, a file search or a memory lookup. Recognised by its two
    parts, wherever they sit and whatever wraps them: an ask for a recap or a list, and the conversation named as its
    object. Real-app gate on the v0.8 line (Nov 24): "list all the things we covered here please" was routed to the
    tool list and answered with "Tool families on this runtime"; "so recap this chat for me ty" was not seen as a
    question about the chat at all. A quoted example is content, as in ``is_same_chat_history_recall``."""
    raw = " ".join(str(text or "").split())
    if not raw or raw.startswith(('"', "'", "`", "\u201c", "\u2018")):
        return False
    return bool(_RECAP_ASK_RE.search(raw) and _THIS_CONVERSATION_RE.search(raw))


def is_same_chat_history_recall(text: str) -> bool:
    """Recognize a direct request to inspect earlier turns in the current chat.

    This is deliberately anchored at the start.  Quoted examples such as ``the fixture says
    \"what was my previous question?\"`` remain ordinary content instead of gaining transcript
    expansion authority.
    """

    raw = str(text or "").strip()
    # A quoted/code example is content to discuss, not authority to inspect private transcript.
    if not raw or raw.startswith(('"', "'", "`", "“", "‘")):
        return False
    if asks_for_chat_recap(raw):
        return True
    normalized = plain_order_ask(raw)
    if _SAME_CHAT_HISTORY_RECALL_RE.search(normalized):
        return True
    if _BARE_PREVIOUS_REFERENCE_RE.match(normalized):
        return True
    typo_folded = " ".join(
        _DIRECT_RECALL_TYPO_WORDS.get(word.casefold(), word.casefold())
        for word in re.findall(r"[A-Za-z0-9']+", normalized)
    )
    return bool(
        _DIRECT_TRANSCRIPT_RECALL_HEAD_RE.search(typo_folded)
        and _DIRECT_TRANSCRIPT_SUBJECT_RE.search(typo_folded)
        and _DIRECT_TRANSCRIPT_REFERENCE_RE.search(typo_folded)
    )


def select_history_policy(
    *,
    scope_allows_transcript: bool,
    expansion_hint: bool | None,
    authority_reason: str,
    requested_max_messages: int = EXPANDED_HISTORY_MESSAGES,
    requested_max_chars: int = HISTORY_MAX_CHARS,
    explicit_zero_history: bool = False,
) -> ContextHistorySelection:
    """Resolve scope authority first, then a bounded expansion shape.

    ``None`` preserves broad-history behavior for legacy internal callers that have no typed hint.
    Real chat ingress stamps a boolean.  A false hint selects adjacency; it never revokes scope.
    """

    max_chars = max(0, min(int(requested_max_chars), HISTORY_MAX_CHARS))
    if explicit_zero_history or not scope_allows_transcript:
        return ContextHistorySelection(
            transcript_allowed=False,
            max_messages=0,
            max_chars=max_chars,
            authority_reason=(
                "explicit_zero_history"
                if explicit_zero_history
                else str(authority_reason or "scope_denied")
            ),
            expansion_reason="history_not_admitted",
        )

    expand = expansion_hint is not False
    requested = max(ADJACENCY_FLOOR_MESSAGES, int(requested_max_messages))
    ceiling = (
        RECALL_HISTORY_MESSAGES
        if requested > EXPANDED_HISTORY_MESSAGES
        else EXPANDED_HISTORY_MESSAGES
    )
    max_messages = min(requested, ceiling) if expand else ADJACENCY_FLOOR_MESSAGES
    return ContextHistorySelection(
        transcript_allowed=True,
        max_messages=max_messages,
        max_chars=max_chars,
        authority_reason=str(authority_reason or "authorized_scope"),
        expansion_reason=(
            "continuation_or_relevance_hint"
            if expand and max_messages > ADJACENCY_FLOOR_MESSAGES
            else "same_chat_adjacency_floor"
        ),
    )


def is_current_user_message(
    item: dict[str, str],
    *,
    current_user_text: str,
    current_user_raw_text: str = "",
    current_turn_id: str = "",
) -> bool:
    """Match the current USER row by provenance first, with text as a legacy fallback."""

    if item.get("role") != "user":
        return False
    item_turn_id = str(item.get("turn_id") or "").strip()
    if current_turn_id and item_turn_id:
        return item_turn_id == current_turn_id
    item_key = _message_comparison_key(item.get("content"))
    current_keys = {
        key
        for key in (
            _message_comparison_key(current_user_text),
            _message_comparison_key(current_user_raw_text),
        )
        if key
    }
    return bool(item_key and item_key in current_keys)


def _message_comparison_key(value: Any) -> str:
    """Normalize identity only; model-facing content remains byte-for-byte untouched."""

    collapsed = " ".join(str(value or "").split()).strip()
    return unicodedata.normalize("NFC", collapsed)


def most_recent_completed_exchange(
    items: list[dict[str, str]],
) -> list[dict[str, str]]:
    """Return the newest completed user -> assistant pair, ignoring incomplete trailing sends."""

    normalized = [
        {"role": str(item.get("role") or "").strip().lower(), "content": str(item.get("content") or "")}
        for item in list(items or [])
        if isinstance(item, dict)
        and str(item.get("role") or "").strip().lower() in {"user", "assistant"}
        and str(item.get("content") or "").strip()
    ]
    def _pair_ending_at(assistant_index: int) -> list[dict[str, str]]:
        for user_index in range(assistant_index - 1, -1, -1):
            role = normalized[user_index]["role"]
            if role == "assistant":
                break
            if role == "user":
                return [normalized[user_index], normalized[assistant_index]]
        return []

    # A CLOSED exchange is complete but carries no content, so it is not what this adjacency floor
    # exists to hand the model. Preferring it would drop a real previous answer that the current
    # turn still depends on: with "What is 12 times 8?" -> "96", then a refused turn, then "Now
    # divide that by 6", the newest completed pair is the closed one and the operand 96 never
    # reaches the prompt. Measured while adding the closed-exchange notice, which is what made a
    # suppressed exchange "completed" at all.
    fallback: list[dict[str, str]] = []
    for assistant_index in range(len(normalized) - 1, -1, -1):
        if normalized[assistant_index]["role"] != "assistant":
            continue
        pair = _pair_ending_at(assistant_index)
        if not pair:
            continue
        if is_closed_exchange_marker(pair[1]["content"]):
            # Remember it: if the whole window is closed exchanges, returning one still beats
            # returning nothing, because it keeps the request paired instead of dangling and
            # leaves an explicit retry its referent.
            fallback = fallback or pair
            continue
        return pair
    return fallback


def enforce_history_budget(
    items: list[dict[str, Any]],
    *,
    max_messages: int = EXPANDED_HISTORY_MESSAGES,
    max_chars: int = HISTORY_MAX_CHARS,
    continuation_carry: bool = False,
) -> list[dict[str, Any]]:
    """Apply the final provider-neutral history envelope without splitting exchanges.

    Selection, compression, retrieval, and receipt insertion all add semantic units.  Therefore
    none of their intermediate limits is authoritative.  This is the single final pass: it removes
    the oldest optional unit first, protects the newest completed user/assistant exchange while any
    optional unit remains, and drops an over-sized unit whole rather than emitting malformed prose.

    ``continuation_carry`` is the single sanctioned way to exceed ``HISTORY_MAX_CHARS``: the
    caller states that THIS turn references a prior artifact that must ride whole (see
    ``CONTINUATION_CARRY_HISTORY_MAX_CHARS``). The clamp ceiling rises for that turn only; the
    requested ``max_chars`` is still honored below it.

    Character accounting intentionally uses Python code points (``len(str)``), which is the public
    contract.  UTF-8 byte size is a separate transport concern and must not make Unicode consume a
    different history allowance.
    """

    message_limit = max(
        0,
        min(
            int(max_messages),
            RECALL_HISTORY_MESSAGES
            if int(max_messages) > EXPANDED_HISTORY_MESSAGES
            else EXPANDED_HISTORY_MESSAGES,
        ),
    )
    char_ceiling = (
        CONTINUATION_CARRY_HISTORY_MAX_CHARS if continuation_carry else HISTORY_MAX_CHARS
    )
    char_limit = max(0, min(int(max_chars), char_ceiling))
    normalized = [
        dict(item)
        for item in list(items or [])
        if isinstance(item, dict)
        and str(item.get("role") or "").strip().lower()
        in {"system", "user", "assistant", "context"}
        and str(item.get("content") or "").strip()
    ]
    if not normalized or message_limit == 0 or char_limit == 0:
        return []

    newest_pair: tuple[int, int] | None = None
    for assistant_index in range(len(normalized) - 1, -1, -1):
        if str(normalized[assistant_index].get("role") or "").strip().lower() != "assistant":
            continue
        for user_index in range(assistant_index - 1, -1, -1):
            role = str(normalized[user_index].get("role") or "").strip().lower()
            if role == "assistant":
                break
            if role == "user":
                newest_pair = (user_index, assistant_index)
                break
        if newest_pair is not None:
            break

    protected = set(newest_pair or ())
    units: list[list[tuple[int, dict[str, Any]]]] = []
    index = 0
    while index < len(normalized):
        current = normalized[index]
        current_role = str(current.get("role") or "").strip().lower()
        if (
            current_role == "user"
            and index + 1 < len(normalized)
            and str(normalized[index + 1].get("role") or "").strip().lower()
            == "assistant"
        ):
            units.append([(index, current), (index + 1, normalized[index + 1])])
            index += 2
            continue
        units.append([(index, current)])
        index += 1

    def _over_budget() -> bool:
        flattened = [message for unit in units for _position, message in unit]
        return len(flattened) > message_limit or sum(
            len(str(message.get("content") or "")) for message in flattened
        ) > char_limit

    def _retention_priority(message: dict[str, Any]) -> int:
        try:
            declared = max(0, int(message.get("_history_retention_priority") or 0))
        except (TypeError, ValueError):
            declared = 0
        if str(message.get("content") or "").startswith(AUTHORITATIVE_CORRECTIONS_PREFIX):
            return max(2, declared)
        return declared

    while units and _over_budget():
        removable = [
            (unit_index, unit)
            for unit_index, unit in enumerate(units)
            if not any(position in protected for position, _message in unit)
        ]
        removable_index = (
            min(
                removable,
                key=lambda indexed_unit: (
                    max(
                        _retention_priority(message)
                        for _position, message in indexed_unit[1]
                    ),
                    indexed_unit[0],
                ),
            )[0]
            if removable
            else None
        )
        # If the protected exchange alone cannot fit, remove its whole semantic unit.  A missing
        # pair is preferable to a half-pair or a character-sliced message that changes its meaning.
        if removable_index is None:
            if protected:
                units = [
                    unit
                    for unit in units
                    if not any(position in protected for position, _message in unit)
                ]
                continue
            removable_index = 0
        # A producer-stamped summary stands in for the turns OLDER than itself only. Shedding a
        # verbatim exchange that came AFTER it leaves a hole no record covers: measured on the
        # served two-account email journey, the turn naming the newest draft was dropped while
        # an older-turns summary was kept whole, and "Send it now." then resolved to the stale
        # draft. Under a character overage, line-reduce that summary (disclosed) first; the
        # newer exchange is dropped only when the summary cannot give the room back.
        if (
            removable_index is not None
            and max(_retention_priority(message) for _position, message in units[removable_index]) == 0
            and len([message for other in units for _position, message in other]) <= message_limit
        ):
            summary_index = next(
                (
                    candidate
                    for candidate in range(removable_index)
                    if not any(position in protected for position, _message in units[candidate])
                    and max(_retention_priority(message) for _position, message in units[candidate]) >= 1
                    and any(
                        _CONTEXT_SUMMARY_OPEN in str(message.get("content") or "")
                        for _position, message in units[candidate]
                    )
                ),
                None,
            )
            if summary_index is not None:
                summary_unit = units[summary_index]
                summary_chars = sum(
                    len(str(message.get("content") or "")) for _position, message in summary_unit
                )
                others_chars = sum(
                    len(str(message.get("content") or ""))
                    for other_index, other_unit in enumerate(units)
                    if other_index != summary_index
                    for _position, message in other_unit
                )
                shrunk = _shrink_unit_to_line_boundary(summary_unit, char_limit - others_chars)
                if shrunk is not None and sum(
                    len(str(message.get("content") or "")) for _position, message in shrunk
                ) < summary_chars:
                    units[summary_index] = shrunk
                    continue
        unit = units[removable_index]
        # A TRUSTED high-retention unit (a producer-stamped summary or an
        # authoritative correction list) that cannot fit is reduced at line
        # boundaries with an explicit disclosure before it is dropped whole:
        # each line is a complete semantic unit, so keeping the lines that fit
        # preserves more evidence than discarding the unit outright.  Ordinary
        # messages and forged-marker text carry no priority and are never
        # given this treatment.  The shrink only ever addresses a CHARACTER
        # overage — a MESSAGE-count overage cannot be shrunk away, and the
        # replacement must strictly reduce the unit or the loop below makes
        # no progress (measured: an acceptance case spun the removal loop
        # forever re-selecting a unit whose shrink returned identical bytes).
        if max(_retention_priority(message) for _position, message in unit) >= 1:
            flattened = [message for other_unit in units for _position, message in other_unit]
            over_messages = len(flattened) > message_limit
            if not over_messages:
                others_chars = sum(
                    len(str(message.get("content") or ""))
                    for other_index, other_unit in enumerate(units)
                    if other_index != removable_index
                    for _position, message in other_unit
                )
                allowance = char_limit - others_chars
                shrunk = _shrink_unit_to_line_boundary(unit, allowance)
                if shrunk is not None and sum(
                    len(str(message.get("content") or ""))
                    for _position, message in shrunk
                ) < sum(
                    len(str(message.get("content") or ""))
                    for _position, message in unit
                ):
                    units[removable_index] = shrunk
                    continue
        units.pop(removable_index)

    return [dict(message) for unit in units for _position, message in unit]


#: Sentence-terminal punctuation: a line ending in one of these is a complete
#: clause.  A newline alone is NOT a semantic boundary — producers line-wrap
#: long sentences, and cutting at the wrap severed a permission from its
#: qualifying restriction ("may be shared" / "only with the curator").
#: tuple form: str.endswith needs each terminal as its own suffix
_LINE_TERMINALS = (".", "!", "?", "…", "。", "！", "？")

_CONTEXT_SUMMARY_OPEN = "<context_summary>"
_SUMMARY_OPEN_RE = re.compile(r"^\s*<context_summary>\s*$")
_SUMMARY_CLOSE_RE = re.compile(r"^\s*</context_summary>\s*$")


def _shrink_unit_to_line_boundary(
    unit: list[tuple[int, dict[str, Any]]],
    allowance: int,
) -> list[tuple[int, dict[str, Any]]] | None:
    """Reduce a trusted multi-line unit to complete clauses that fit *allowance*.

    Only a PREFIX of demonstrably complete lines is kept: every kept line
    must end with sentence-terminal punctuation, so a wrapped statement
    cannot be severed from its restriction.  The unit's ``<context_summary>``
    delimiters (when present) are re-emitted BALANCED, with the truncation
    disclosed before the closing tag.  Returns ``None`` when no meaningful,
    meaning-preserving reduction is possible — the first content line is
    already incomplete (the statement wraps), nothing fits, or the delimiters
    cannot stay balanced — and the caller keeps the drop-whole fail-safe.
    """
    marker = "[truncated to fit history budget]"
    marker_line = marker
    for position, message in unit:
        content = str(message.get("content") or "")
        lines = content.splitlines()
        if len(lines) <= 1:
            continue
        # separate balanced summary wrapper tags from the content lines; a
        # previous shrink's disclosure marker is tail content, not a clause,
        # and is re-derived rather than re-counted
        body_start = 0
        body_end = len(lines)
        if _SUMMARY_OPEN_RE.match(lines[0]):
            body_start = 1
        if body_end > body_start and _SUMMARY_CLOSE_RE.match(lines[body_end - 1]):
            body_end -= 1
        body = [
            line
            for line in lines[body_start:body_end]
            if line.strip() and line.strip() != marker_line
        ]
        if not body:
            continue
        if not any(line.rstrip().endswith(_LINE_TERMINALS) for line in body):
            continue  # no complete clause anywhere: not shrinkable
        open_line = lines[0] if body_start else ""
        close_line = lines[body_end] if body_end < len(lines) else ""

        def _assemble(kept_lines: list[str], open_line: str = open_line, close_line: str = close_line) -> str:
            parts = ([open_line] if open_line else []) + list(kept_lines) + [marker_line]
            if close_line:
                parts.append(close_line)
            return "\n".join(parts)

        kept: list[str] = []
        for line in body:
            if not (
                line.rstrip().endswith(_LINE_TERMINALS)
                # markdown section headers ("## Key Facts") are structural,
                # not assertions: keeping one cannot sever a restriction
                or line.lstrip().startswith("#")
            ):
                break  # a wrapped/incomplete statement: cutting here changes meaning
            kept.append(line)
            # the FINAL assembled content — tags, joins and marker included —
            # must fit the allowance; counting only line text let the rebuilt
            # unit overshoot and the re-shrink then made no progress
            if len(_assemble(kept)) > allowance:
                kept.pop()
                break
        if not kept or not any(
            line.rstrip().endswith(_LINE_TERMINALS) for line in kept
        ):
            continue  # headers alone carry no evidence: nothing meaningful kept
        shrunk_message = dict(message)
        shrunk_message["content"] = _assemble(kept)
        return [
            (other_position, shrunk_message if other_position == position else other_message)
            for other_position, other_message in unit
        ]
    return None


def history_authority_for_source(transcript_source: str) -> str:
    """Translate the actual transcript result into truthful model-request telemetry."""

    source = str(transcript_source or "none").strip()
    if source == "scope_denied":
        return "scope_denied"
    if source == "plain_task_no_history":
        return "explicit_zero_history"
    if source in {"structured_dialogue_memory", "client_conversation_history"}:
        return "chat_namespace_active"
    return "no_history_selected"


__all__ = [
    "ADJACENCY_FLOOR_MESSAGES",
    "AUTHORITATIVE_CORRECTIONS_PREFIX",
    "CLOSED_EXCHANGE_NOTICE",
    "CONTINUATION_CARRY_HISTORY_MAX_CHARS",
    "EXPANDED_HISTORY_MESSAGES",
    "HISTORY_MAX_CHARS",
    "JOINT_DECISION_RE",
    "RESUME_RE",
    "ContextHistorySelection",
    "asks_about_this_conversation",
    "assistant_text_is_no_answer",
    "closed_exchange_marker",
    "enforce_history_budget",
    "history_authority_for_source",
    "is_closed_exchange_marker",
    "is_current_user_message",
    "is_same_chat_history_recall",
    "most_recent_completed_exchange",
    "select_history_policy",
]
