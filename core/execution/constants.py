from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any, NamedTuple

# ---------------------------------------------------------------------------------------------
# "Is this sentence ASKING THE RUNTIME for a fact, or is it merely ABOUT the topic?"
#
# The same defect has now been found seven times, each time inside a different handler: ordinary
# prose read as a destructive command, a discussion read as a build instruction, a greeting eating
# the question after it, a bare `name:` in a spec read as a rename, "so it stays useful over time"
# answered with the clock, "a shared drive" answered with disk space, "write a function that
# reports gpu usage" answered by running the process list. Every one of them was a TOPIC WORD
# claiming a whole turn, and every one was fixed privately inside the detector that happened to
# get caught.
#
# These helpers are that fix in shared form, so the next family inherits it instead of
# rediscovering it. They follow the rule set by `_greeting_is_the_whole_message`: do not enumerate
# forbidden topics -- ask what the sentence ASKS FOR, and what REMAINS once the matched phrase is
# taken out of it.
#
# A runtime fact read is answerable only when the message (a) is a request at all, (b) is not
# asking for text to be produced or a concept taught, (c) is not asking about the past, a cause,
# or a definition, and (d) names the topic INSIDE the clause that carries the ask -- so a topic
# sitting in some other clause ("my landlord says the storage space in the basement is included in
# the rent, is that normal?") no longer answers a question that was never asked.
# ---------------------------------------------------------------------------------------------

# A request to PRODUCE text or TEACH a subject is about the subject, not about this host. The verb
# alone is not enough ("check my disk space" would be lost), so it must govern a text/teaching
# object. This is the generalised form of `_AUTHORING_NOT_MEASURING_RE` below, which was added for
# exactly this shape when "write a function that reports gpu usage" ran the process list.
_PRODUCE_OR_TEACH_RE = re.compile(
    r"\b(?:writ(?:e|ing)|draft(?:ing)?|compos(?:e|ing)|rewrit(?:e|ing)|reword(?:ing)?|"
    r"edit(?:ing)?|proofread(?:ing)?|review(?:ing)?|critique|translat(?:e|ing)|"
    r"paraphras(?:e|ing)|explain(?:ing)?|describ(?:e|ing)|teach(?:ing)?|defin(?:e|ing)|"
    r"document(?:ing)?|outlin(?:e|ing)|sketch(?:ing)?|generat(?:e|ing)|blog|tweet|"
    r"summari[sz](?:e|ing)|recap|annotat(?:e|ing)|caption(?:ing)?)\b"
    r"[^.?!\n]{0,60}?"
    r"\b(?:paragraph|sentence|sentences|email|e-mail|letter|memo|doc|docs|document|documentation|"
    r"note|notes|message|post|article|essay|copy|caption|text|wording|grammar|spelling|draft|"
    r"reply|readme|guide|tutorial|explanation|explainer|summary|answer|story|script|scripts|"
    r"function|program|code|snippet|class|method|module|command|query|example|onboarding|"
    r"changelog|release notes|slide|slides|deck|policy|prose|blurb|headline|subject line|"
    # The OBJECT can be a piece of writing the user is handing over, not only one they want back:
    # "summarise this REVIEW of the new MacBook battery life" is a document to work on.
    r"review|reviews|ticket|thread|transcript|chapter|abstract|readme|spec|specs?heet)\b",
    re.IGNORECASE,
)

# General-knowledge framings: a cause, a definition, a comparison, or the past. A live measurement
# of this host answers none of them. Same reasoning as `_DISPLAY_GENERAL_RE` and
# `_LOCAL_FACT_ADVISORY_RE`, which already carve these out for their own families.
_GENERAL_KNOWLEDGE_RE = re.compile(
    r"\bdifference(?:s)?\s+between\b"
    r"|\bwhat(?:'s|s|\s+is|\s+are)\s+(?:a|an)\b"
    r"|\b(?:why|how\s+come)\s+(?:did|do|does|was|were|is|are)\b"
    # The two framings its own comment always promised: past attribution ("who made linux")
    # and the definition frame ("what RAM means", "what does GPU stand for"). Both reached the
    # hardware/measurement families as if they asked about THIS host (measured live
    # 2026-08-29); standing them down to the model lane is the safe direction of error for
    # every family that shares this gate.
    r"|\bwho\s+(?:made|created|invented|wrote|built|founded|discovered)\b"
    r"|\bwhat\b[^.?!\n]{0,30}?\b(?:means?|meaning|stands?\s+for)\b"
    r"|\bhistorical(?:ly)?\b|\bback\s+then\b|\bused\s+to\b|\bin\s+the\s+(?:19|20)\d{2}s?\b"
    r"|\bin\s+the\s+(?:early|late|mid)\s+(?:19|20)\d{2}s?\b"
    r"|\btypical(?:ly)?\b|\bin\s+general\b|\bgenerally\s+speaking\b",
    re.IGNORECASE,
)

# The clause that carries the ask: it ends the message with a question mark, opens with an
# interrogative, or opens with an imperative aimed at the runtime.
_INTERROGATIVE_OPENER_RE = re.compile(
    r"^(?:so|ok|okay|hey|hi|and|but|also|then|now|please|pls|quick(?:ly)?|just)?[\s,]*"
    r"(?:what|whats|what's|which|where|when|how|why|who|whose|is|are|am|do|does|did|"
    r"can|could|would|will|shall|should|have|has|had|any|got)\b",
    re.IGNORECASE,
)
_IMPERATIVE_ASK_RE = re.compile(
    r"^(?:so|ok|okay|hey|and|also|then|now|please|pls|just|quick(?:ly)?|could\s+you|can\s+you)?[\s,]*"
    r"(?:tell|show|give|list|check|report|find|look|see|read|search|display|print|get|fetch|scan|"
    r"inspect|measure|count|summari[sz]e|run|pull\s+up|bring\s+up)\b",
    re.IGNORECASE,
)
_CLAUSE_SPLIT_RE = re.compile(r"(?<=[?!.;:,])\s+")

# Words that carry no subject of their own. What is left after the topic and these come out is the
# rest of the sentence -- and if there IS none, the topic was the whole message.
_REQUEST_FILLER_WORDS = frozenset(
    {
        "a", "an", "the", "my", "mine", "our", "ours", "this", "that", "these", "those",
        "please", "pls", "hey", "hi", "ok", "okay", "so", "and", "but", "also", "then", "now",
        "just", "quick", "quickly", "i", "me", "we", "us", "you", "your", "it", "its",
        "what", "whats", "what's", "hows", "how", "much", "many", "is", "are", "am", "do", "does",
        "did", "can", "could", "would", "will", "have", "has", "had", "got", "get", "give",
        "tell", "show", "check", "report", "see", "look", "list", "read", "display", "print",
        "left", "on", "of", "in", "at", "for", "to", "there", "here", "still", "right", "current",
        "currently", "total", "free", "used", "available", "status", "usage", "s", "u",
    }
)


# Words that only ever QUALIFY a measurement -- a ranking, a quantity, or the shape of the output.
# They add no subject, so "biggest files on my drive" and "top 5 folders" are still bare requests
# for the topic and nothing else. Kept separate from the filler list because these are specific to
# a measurement ask rather than to English scaffolding.
_MEASUREMENT_MODIFIER_WORDS = frozenset(
    {
        "biggest", "largest", "smallest", "big", "large", "small", "top", "bottom", "most",
        "least", "highest", "lowest", "full", "empty", "remaining", "leftover", "size", "sizes",
        "per", "each", "all", "every", "report", "overview", "summary", "breakdown", "numbers",
        "stats", "statistics", "details", "info", "information", "figures", "amount", "level",
        "levels", "up", "down", "out", "over", "about", "please", "thanks", "now", "again",
    }
)


def _topic_is_the_whole_message(lowered: str, topic_re: re.Pattern[str]) -> bool:
    """Nothing with a subject of its own survives the topic -- so the topic IS the request.

    The `_greeting_is_the_whole_message` test, reused. "disk space" and "free space?" are requests
    because there is nothing else in them to be about, and so is a bare noun phrase that only
    ranks or shapes the same topic ("biggest files on my drive", "space usage report please") --
    people ask for a measurement that way constantly and it carries no verb to detect.
    """
    remainder = topic_re.sub(" ", lowered)
    remainder = re.sub(r"[^\w\s]", " ", remainder)
    leftover = [
        word
        for word in remainder.split()
        if word not in _REQUEST_FILLER_WORDS
        and word not in _MEASUREMENT_MODIFIER_WORDS
        and not word.isdigit()
    ]
    return not leftover


def _ask_clause(lowered: str) -> str:
    """The clause(s) actually carrying a request, or "" when the message asks for nothing."""
    parts = [part.strip() for part in _CLAUSE_SPLIT_RE.split(lowered) if part.strip()]
    if not parts:
        return ""
    asks = [
        part
        for part in parts
        if part.rstrip().endswith("?")
        or _INTERROGATIVE_OPENER_RE.match(part)
        or _IMPERATIVE_ASK_RE.match(part)
    ]
    if asks:
        return " ".join(asks)
    return lowered if lowered.rstrip().endswith("?") else ""


# The user's OWN possessive landing directly on the topic: "my hard drive", "this machine's ram",
# "our disk". People report a state as often as they ask for one -- "my hard drive is nearly full"
# is a request for the numbers, not a remark -- so a possessive that GOVERNS the topic is an ask in
# its own right. It has to govern it: at most two words may sit between, which is what keeps "our
# warehouse is out of floor space" and "my landlord says the storage space in the basement" out.
_OWN_TOPIC_TEMPLATE = r"\b(?:my|our|this|these)\s+(?:\w+\s+){0,2}?(?:%s)\b"


def _host_owned_topic(lowered: str, topic_re: re.Pattern[str]) -> bool:
    inner = topic_re.pattern
    try:
        return re.search(_OWN_TOPIC_TEMPLATE % inner, lowered, re.IGNORECASE) is not None
    except re.error:
        return False


# The user's OWN past, as opposed to this host's present. Rule (c) above promised "not asking about
# the past", and `_GENERAL_KNOWLEDGE_RE` kept that promise only for the textbook past ("historically",
# "used to", "in the 1990s"). The past people actually ask an assistant about is their own: what they
# bought, upgraded, said, or were told. Only the conversation holds that; a reading of this machine
# answers a different question with a confident number.
#
# Measured 2026-10-05 on the fresh memory benchmark (run 2): "How much RAM did I upgrade my laptop
# to?" was answered "Machine specs for this host: ... RAM: 24.0 GiB". The specs family saw " ram "
# and the possessive "my laptop", and this gate had nothing that read "did I upgrade".
#
# Something said earlier in this conversation, by either side.
_CONVERSATION_RECALL_RE = re.compile(
    r"\b(?:you|u)\s+(?:(?:just|already|once|earlier|also)\s+)?(?:told|said|mentioned|recommended|"
    r"suggested|advised|gave|listed|explained|wrote|showed|promised)\b"
    r"|\bdid\s+(?:you|u)\s+(?:tell|say|mention|recommend|suggest|advise|give|list|explain|write|show)\b"
    r"|\b(?:i|we)\s+(?:(?:just|already|once|earlier|also)\s+)?(?:told\s+(?:you|u)|said|mentioned|discussed|"
    r"talked\s+about|brought\s+up|shared)\b"
    r"|\b(?:do|did)\s+(?:you|u)\s+(?:remember|recall)\b"
    r"|\b(?:our|this|the|that)\s+(?:previous|last|earlier|past|other)\s+(?:chat|conversation|session|"
    r"discussion)s?\b"
    r"|\b(?:earlier|before)\s+in\s+(?:our|this|the)\s+(?:chat|conversation|session)\b",
    re.IGNORECASE,
)
# Something the user did. "did I", "was I", "I bought", "I upgraded", or a past time anchor
# ("last month", "yesterday", "two weeks ago"). Present forms -- "do I have", "am I on", "have I got"
# -- are untouched, and so is the present perfect ("how long has it been up").
_USERS_OWN_PAST_RE = re.compile(
    r"\b(?:did|had|was|were)\s+(?:i|we)\b"
    # Inverted after "am/are/have/has", the participle is a present state, not a past act: "am i
    # connected", "how much of the ssd have i used up".
    r"|(?<!\bam )(?<!\bare )(?<!\bhave )(?<!\bhas )\b(?:i|we)\s+(?:(?:just|recently|finally|already|eventually|also|first|originally|initially|"
    r"then|later|once)\s+)?(?:ended\s+up|\w+(?<!e)ed|bought|had|was|were|built|chose|ran|took|went|"
    r"made|sold|spent|paid|found|kept|gave|drove|flew|won|lost|met|began|did)\b"
    r"|\b(?:last|previous)\s+(?:week|weekend|month|year|night|summer|winter|spring|fall|autumn|monday|"
    r"tuesday|wednesday|thursday|friday|saturday|sunday)\b"
    r"|\byesterday\b|\bago\b"
    # A habit is no more a present reading than an event is: "is my laptop plugged in when i work at
    # the cafe?" asks what the user does there, which only the conversation can say.
    r"|\b(?:when|whenever)\s+(?:i|we)\s+(?:usually\s+|normally\s+|always\s+)?(?!last\b)\w+",
    re.IGNORECASE,
)
# Past-tense lead-ins to a PRESENT question: "i was wondering how much ram i have", "i noticed the
# fans spinning, what is eating my cpu". They describe the user's state of mind, not an event to
# recall, so they are taken out before the past test runs.
_PAST_LEAD_IN_RE = re.compile(
    r"\bi\s+(?:was|were)\s+(?:just\s+)?(?:wondering|hoping|curious|thinking|asking|trying)\b"
    r"|\bi\s+(?:just\s+)?(?:wanted|needed|hoped|meant|wondered|asked|tried|noticed|realized|realised|"
    r"figured|heard|saw|thought)\b",
    re.IGNORECASE,
)
# A past act that IS a fact this host records: when it last booted. "when did i last restart my mac"
# is answered by the uptime read, so the user's own past does not stand that family down.
_HOST_LIFECYCLE_EVENT_RE = re.compile(
    r"\b(?:reboot(?:ed)?|restart(?:ed)?|boot(?:ed)?|power(?:ed)?\s+(?:it\s+)?on|turn(?:ed)?\s+(?:it\s+)?on)\b",
    re.IGNORECASE,
)


def _ask_or_whole(text: str) -> str:
    lowered = " ".join(str(text or "").strip().lower().split())
    return _ask_clause(lowered) or lowered


def users_own_past_is_asked(text: str) -> bool:
    """True when the ask is about something the user did (not something this host recorded).

    Read on the clause that carries the ask, so a past-tense remark beside a present question ("i
    upgraded my ram yesterday, how much do i have now?") still reaches the live read.
    """
    ask = _PAST_LEAD_IN_RE.sub(" ", _ask_or_whole(text))
    if not _USERS_OWN_PAST_RE.search(ask):
        return False
    return _HOST_LIFECYCLE_EVENT_RE.search(ask) is None


def recalls_the_users_own_history(text: str) -> bool:
    """True when the ask is about something said earlier in the conversation or the user's past."""
    ask = _ask_or_whole(text)
    if not ask:
        return False
    return _CONVERSATION_RECALL_RE.search(ask) is not None or users_own_past_is_asked(ask)


# Asking what was said, in forms the shared pattern above leaves to `users_own_past_is_asked` ("did i
# tell you", "did we talk about") or does not read at all ("what do you know about me"). Kept out of
# `_CONVERSATION_RECALL_RE` so the host gate above reads exactly what it read before.
_ASKS_WHAT_WAS_SAID_RE = re.compile(
    r"\bdid\s+(?:i|we)\s+(?:ever\s+|already\s+|once\s+)?(?:tell|say|mention|share|discuss|talk|recommend|"
    r"bring\s+up|write|send|show|give|ask)\b"
    r"|\b(?:have|had)\s+(?:i|we)\s+(?:ever\s+|already\s+)?(?:told\s+(?:you|u)|said|mentioned|shared)\b"
    r"|\b(?:what|anything)\s+do\s+(?:you|u)\s+(?:know|remember|recall)\s+about\s+(?:me|us)\b",
    re.IGNORECASE,
)
# A clause that sends the recall to the web is a lookup, whatever it recalls.
_NAMES_A_WEB_SOURCE_RE = re.compile(
    r"\b(?:the\s+web|web\s*search|internet|online|google|bing|duckduckgo)\b", re.IGNORECASE
)
# "I said what's the weather in Oslo": the user repeating a request, not asking what they said.
_RESTATED_REQUEST_LEAD_RE = re.compile(
    r"^(?:no|nope|again|but|ok|okay|like)?[\s,]{0,32}(?:i|we)\s{1,32}(?:(?:just|already)\s{1,32})?"
    r"(?:said|asked|meant|told\s{1,32}(?:you|u))\s{0,32}[,:]?\s{0,32}(?:to\s{1,32})?"
    r"(?=(?:what|whats|what's|which|where|when|how|who|is|are|will|can|could|tell|show|give|list|"
    r"check|find|look|search|get|fetch)\b)",
    re.IGNORECASE,
)
# A second ask joined to the first inside one clause: "... about Oslo and what's the weather there".
_JOINED_ASK_SPLIT_RE = re.compile(
    r"\s{1,32}(?:and|also|plus|then|but)\s{1,32}(?=(?:what|whats|what's|which|where|when|how|who|is|are|will|"
    r"can|could|tell|show|give|list|check|find|look|search|get|fetch)\b)",
    re.IGNORECASE,
)


def conversation_recall_remainder(text: str) -> tuple[str, ...] | None:
    """The other asks in a message that asks what was said in this conversation, or None.

    None when no clause recalls the conversation. Otherwise the ask clauses that do not, which the
    caller reads with its own recognizer: "what did i tell you about oslo?" leaves nothing, so no live
    lane has anything to fetch; "you said it would rain in oslo, is it raining there now?" leaves the
    second ask, and a lane that would serve it alone still serves the turn. A clause that names the
    web, or that restates a request ("i said, what's the weather"), is never a recall.

    Measured 2026-10-06 on 9adff83 with pack 2 applied: "What did I tell you about the latest
    Bitcoin news?" was classified research and answered from the live web lane; "What did I tell you
    about the weather at my wedding?" shipped "Weather in My Wedding: no current conditions found."
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered:
        return None
    clauses = [
        piece.strip()
        for part in _CLAUSE_SPLIT_RE.split(lowered)
        for piece in _JOINED_ASK_SPLIT_RE.split(part)
        if piece.strip()
    ]
    recalled = False
    remaining: list[str] = []
    for clause in clauses:
        restated = _RESTATED_REQUEST_LEAD_RE.sub("", clause, count=1)
        if restated != clause:
            remaining.append(restated)
            continue
        if (
            _CONVERSATION_RECALL_RE.search(clause) or _ASKS_WHAT_WAS_SAID_RE.search(clause)
        ) and not _NAMES_A_WEB_SOURCE_RE.search(clause):
            recalled = True
            continue
        if clause.endswith("?") or _INTERROGATIVE_OPENER_RE.match(clause) or _IMPERATIVE_ASK_RE.match(clause):
            remaining.append(clause)
    return tuple(remaining) if recalled else None


# The user's own kept material, named as the SOURCE OF TRUTH of the ask. A bare currency word
# widens a DIRECT ask into a current-information requirement (the signals and amount arms in
# core/execution_requirements.py); when the ask itself says where its answer must be read from,
# a live retrieval can never produce that reading, and the widening has fired on the wrong
# subject. The vocabulary is STORE-shaped, not topic-shaped: a preposition or a reporting verb
# must SEAT the notes/records/chats as the source, so a sentence that merely mentions notes
# stays untouched, and an ask that names the web is a lookup whatever it recalls (the same
# `_NAMES_A_WEB_SOURCE_RE` guard the recall family above applies).
_RECORDS_SOURCE_NOUN = r"(?:notes?|notebooks?|records?|chats?|conversations?|journals?|diar(?:y|ies))"
_RECORDS_SOURCE_DET = r"(?:my|our|the|this|that|these|those|his|her|their)"
# Anchors no note-WRITING imperative carries: a write places its target with "in/into/to", never
# "according to/per/from", so these fire without an ask shape.
_RECORDS_SOURCE_ANCHOR_RE = re.compile(
    r"\b(?:according\s+to|as\s+(?:noted|recorded|written)\s+in|per|from|out\s+of|off|based\s+on)\s+"
    + _RECORDS_SOURCE_DET
    + r"\s+"
    + _RECORDS_SOURCE_NOUN
    + r"\b",
    re.IGNORECASE,
)
# Shapes a write command can share ("write this in my notes", "save this in my notes"): the
# placement, the kept material made to speak, and the user's own telling asked back. Each needs
# the question shape an imperative write lacks.
_RECORDS_SOURCE_WEAK_RE = re.compile(
    r"\b(?:in|within|inside)\s+" + _RECORDS_SOURCE_DET + r"\s+" + _RECORDS_SOURCE_NOUN + r"\b"
    # An adverb may sit between the store and its verb ("what does my journal currently say"):
    # the store still governs the telling, so the shape holds. Bounded to the adverbs people
    # place there, not an open slot -- "my notes someone wrote" is not this shape.
    r"|\b" + _RECORDS_SOURCE_DET + r"\s+" + _RECORDS_SOURCE_NOUN + r"\s+"
    r"(?:currently|now|still|again|already|also|even|just|exactly|actually)?\s*"
    r"(?:say|says|said|show|shows|showed|list|lists|listed|state|states|stated|hold|holds|held|"
    r"have|has|had|mention|mentions|mentioned|record|records|recorded|note|notes|noted|tell|tells|"
    r"told|put|puts)\b"
    r"|\bwhat\s+did\s+(?:i|we)\s+(?:tell\s+(?:you|u)|say|mention|write|note|record|log|put|ask)\b"
    r"|\b(?:have|had)\s+(?:i|we)\s+(?:told\s+(?:you|u)|said|mentioned|written|noted|recorded)\b"
    r"|\b(?:that|which)\s+(?:i|we)\s+(?:told\s+(?:you|u)|said|mentioned|wrote|noted|recorded)\b"
    r"|\b(?:check|read|search|scan|review|look\s+at|look\s+through|look\s+up\s+in|go\s+through|"
    r"dig\s+through)\s+" + _RECORDS_SOURCE_DET + r"\s+" + _RECORDS_SOURCE_NOUN + r"\b",
    re.IGNORECASE,
)
# A clause that WRITES to the kept material, not one that reads it. Checked before the weak
# shapes because a question form of a write ("can you save this in my notes?") carries both the
# question mark and the exact placement the weak group reads. The verb must open the clause, so
# a past-tense read ("what did i write in my notes") is never taken for a write.
_RECORDS_WRITE_IMPERATIVE_RE = re.compile(
    r"^(?:so|ok|okay|hey|hi|and|but|also|then|now|please|pls|just|quick(?:ly)?|"
    r"can\s+you|could\s+you|will\s+you|would\s+you)?[\s,]*"
    r"(?:writ(?:e|ing)|save|saving|stor(?:e|ing)|jot(?:ting)?|add(?:ing)?|update|updating|"
    r"edit(?:ing)?|remov(?:e|ing)|delet(?:e|ing)|eras(?:e|ing)|append(?:ing)?|note\s+down|"
    r"put(?:ting)?)\b"
    r"[\s\S]{0,60}?"
    r"\b(?:in|into|onto|to|on|from|within|inside)\s+" + _RECORDS_SOURCE_DET + r"\s+"
    + _RECORDS_SOURCE_NOUN + r"\b",
    re.IGNORECASE,
)


def records_scoped_ask(text: str) -> bool:
    """True when the ask names the user's own notes/records/chats as its source of truth.

    Read clause by clause, the same discipline the recall family above uses. A bare
    what-was-said turn is still the recall arm's to answer in core/execution_requirements.py;
    this recognizer only disarms the currency widenings for an ask that names its store.
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered or _NAMES_A_WEB_SOURCE_RE.search(lowered):
        return False
    asks_a_question = "?" in lowered
    for clause in _CLAUSE_SPLIT_RE.split(lowered):
        piece = clause.strip()
        if not piece or _RECORDS_WRITE_IMPERATIVE_RE.match(piece):
            continue
        if _RECORDS_SOURCE_ANCHOR_RE.search(piece):
            return True
        if _RECORDS_SOURCE_WEAK_RE.search(piece) and (
            asks_a_question
            or _INTERROGATIVE_OPENER_RE.match(piece) is not None
            or _IMPERATIVE_ASK_RE.match(piece) is not None
        ):
            return True
    return False


# A device the sentence itself marks as NOT this host: another kind of device ("my phone", "her
# tablet"), another person's ("my son's laptop"), or one of several the user owns ("my new laptop",
# "my work pc"). The host is "this machine"; a qualifier that picks one device out of the user's
# life is how people talk about the others. Standing down sends the turn to the model lane, which
# keeps the machine tools and the conversation -- the safe direction for every family behind the
# gate below.
_OTHER_DEVICE_NOUN = (
    r"phone|phones|iphone|smartphone|android|tablet|ipad|kindle|e-?reader|smartwatch|apple\s+watch|"
    r"tv|television|console|playstation|ps5|xbox|car|camera|router|printer|headphones|earbuds|"
    r"airpods|drone"
)
_COMPUTER_NOUN = r"laptop|notebook|desktop|computer|pc|mac|macbook|imac|machine|rig|build|server"
_NOT_THIS_HOST_DEVICE_RE = re.compile(
    rf"\b(?:my|our|his|her|their|your)\s+(?:[\w-]+\s+){{0,2}}?(?:{_OTHER_DEVICE_NOUN})\b"
    rf"|\b(?:my|our)\s+(?:brand\s+new|new|old|older|previous|former|other|second|spare|backup|work|"
    rf"office|school|gaming|home|personal|family)\s+(?:\w+\s+)?(?:{_COMPUTER_NOUN})\b"
    rf"|\b(?!(?:what|that|it|there|here|who|let|he|she|where|how|this|machine|host|system)'s)"
    rf"[a-z]+'s\s+(?:new\s+|old\s+)?(?:{_COMPUTER_NOUN}|{_OTHER_DEVICE_NOUN})\b",
    re.IGNORECASE,
)


def names_a_device_other_than_this_host(text: str) -> bool:
    """True when the ask clause is about a device the sentence marks as not this machine."""
    return _NOT_THIS_HOST_DEVICE_RE.search(_ask_or_whole(text)) is not None


def asks_runtime_for_a_fact(
    text: str,
    topic_re: re.Pattern[str],
    *,
    also_anchored: bool = False,
    owned_topic_re: re.Pattern[str] | None = None,
) -> bool:
    """True when the message asks THIS runtime for a present fact about ``topic_re``.

    False for prose that merely contains the topic word, for a request to write or explain
    something about it, for a question about its history/definition, and for a topic that sits
    outside the clause carrying the ask.

    ``also_anchored`` lets a family add its own unambiguous this-host evidence (a named drive
    letter, say). It is consulted only AFTER the produce/teach and general-knowledge guards, so an
    anchor can widen what counts as an ask but can never turn an essay into a measurement.

    ``owned_topic_re`` opts the family into the possessive anchor, and is a SEPARATE pattern
    because it is only sound for nouns that can mean nothing but this machine. "my hard drive is
    nearly full" is a request for the numbers; "our deployment process uses a lot of memory" and
    "my hiring process" are not, because `process`, `program` and `app` name non-machine things
    constantly. Families whose topic is polysemous simply leave this off.
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered:
        return False
    if _PRODUCE_OR_TEACH_RE.search(lowered):
        return False
    if _GENERAL_KNOWLEDGE_RE.search(lowered):
        return False
    # Ahead of the possessive anchor below on purpose: "my new laptop" and "the laptop i bought"
    # both carry a possessive or a topic word, and neither is this machine now.
    if recalls_the_users_own_history(lowered) or names_a_device_other_than_this_host(lowered):
        return False
    if _topic_is_the_whole_message(lowered, topic_re):
        return True
    if also_anchored:
        return True
    if owned_topic_re is not None and _host_owned_topic(lowered, owned_topic_re):
        return True
    ask = _ask_clause(lowered)
    if not ask:
        return False
    return topic_re.search(ask) is not None


_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
# Two tiers, same shape as the disk STRONG-phrase/AMBIGUOUS-cue split further down this file: a
# STRONG marker is unambiguous on its own (a multi-word phrase, or a word/acronym with no everyday
# non-tool sense). An AMBIGUOUS marker is a single plain-English word that also has a common
# everyday sense with zero tool/lookup intent, so it only counts as a signal when a SECOND marker
# (ambiguous or strong, from either list) also appears in the same message -- one bare hit is not
# enough. Measured live: every ambiguous entry below matched an ordinary, tool-free sentence, e.g.
# "check this couch for comfort before purchasing" (via "check") and "examine my sleep schedule and
# suggest improvements" (via "schedule"), each of which used to open the tool-intent lane for chat
# that had nothing to do with this machine.
_LIVE_LOOKUP_STRONG_MARKERS = (
    "release notes",
    "status page",
    "search online",
    "check online",
    "look up",
    "show me",
    "on x",
    "on twitter",
    "on the web",
    "on web",
)
_LIVE_LOOKUP_AMBIGUOUS_MARKERS = (
    "latest",
    "current",
    "today",
    "recent",
    "version",
    "fetch",
    "pull",
    "open",
    "browse",
    "render",
    "google",
    "find",
    "check",
)
_LOCAL_TOOL_STRONG_MARKERS = (
    "clean temp",
    "mkdir",
    "desktop",
    "downloads",
    "documents",
    "directory",
    "folder",
    "cpu",
    "gpu",
    "vram",
)
_LOCAL_TOOL_AMBIGUOUS_MARKERS = (
    "process",
    "service",
    "disk",
    "space",
    "cleanup",
    "move",
    "archive",
    "calendar",
    "meeting",
    "schedule",
    "tool",
    "machine",
    "hardware",
    "specs",
    "cores",
    "ram",
    "memory",
    "chip",
)
# Read-only disk/drive questions that map to the machine.disk_usage tool. Two tiers: a STRONG
# phrase is unambiguous on its own; the ambiguous space-family CUES only count as a disk question
# when an actual storage-device NOUN co-occurs, so "free space in my calendar" or "how much storage
# does my cloud plan give me" fall through to the model instead of running the disk tool.
_DISK_STRONG_PHRASES = (
    "how many drives",
    "how many drive",
    "how many disks",
    "number of drives",
    "number of disks",
    "list drives",
    "list my drives",
    "my drives",
    "hard drive",
    "hard drives",
    "hard disk",
    "disk space",
    "drive space",
    "disk usage",
    "how much disk",
    "drives do i have",
    "drives does my",
    "space on my drive",
    "space on my disk",
    "space on this drive",
    "space on this disk",
)
_DISK_NOUNS = ("drive", "drives", "disk", "disks", "ssd", "hdd", "volume", "volumes", "partition", "partitions")
# The storage subject, for `asks_runtime_for_a_fact`: what has to appear inside the clause that
# carries the ask before a drive report can be the answer to it.
_DISK_TOPIC_RE = re.compile(
    r"\b(?:disk|disks|disc|drive|drives|ssd|hdd|volume|volumes|partition|partitions|"
    r"storage|space|capacity|room|gigabytes?|gb|terabytes?|tb)\b",
    re.IGNORECASE,
)
# The subset a possessive can anchor on. "space" and "room" are left out on purpose -- "my
# warehouse space" and "my spare room" are not this machine.
_DISK_OWNED_TOPIC_RE = re.compile(
    r"\b(?:disk|disks|drive|drives|ssd|hdd|volume|volumes|partition|partitions)\b",
    re.IGNORECASE,
)
_DISK_SPACE_CUES = (
    "free space",
    "space left",
    "space free",
    "storage space",
    "how much storage",
    "how much space",
    "space available",
    "available space",
    "total space",
    "space total",
    "total storage",
    "used space",
    "space used",
    "total capacity",
)
# Both tiers match on WORD BOUNDARIES, never as bare substrings. `"hard drive" in lowered` is true
# of "a s|hard drive|", and that is not a hypothetical: the normalizer rewrites "shared" -> "shard"
# (a mesh vocabulary word), so "What's a sensible file naming convention for a shared drive that has
# many versions of the same document?" reached this function as "...for a shard drive..." and was
# answered "Drive space: / 69.4 GB free of 460.4 GB" in 0.2s, reproduced 2/2 on the running daemon.
# The `shared` rewrite is fixed at its source in core/input_normalizer.py; the boundary is fixed here
# because a phrase table that matches inside other words will keep finding new ways to be wrong.
# Same reason for the cues: "space left" is a substring of "work|space left| over".
_DISK_STRONG_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(phrase) for phrase in _DISK_STRONG_PHRASES) + r")\b",
    re.IGNORECASE,
)
_DISK_SPACE_CUE_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(cue) for cue in _DISK_SPACE_CUES) + r")\b",
    re.IGNORECASE,
)
_NOUNLESS_LOCAL_DISK_SPACE_RE = re.compile(
    # `whats` with no apostrophe, alongside `what's` and `what is`. People drop the apostrophe
    # constantly and every other question detector in this file already allows for it
    # (_LOCAL_FACT_QUESTION_RE and _HOST_STATE_GENERAL_RE both list `whats`); this one did not.
    # Measured live 2026-07-30 on 503249a: "whats my free space right now" got "I can only answer
    # that by inspecting your drives on your machine, and that tool didn't run", while "what's my
    # free space right now" answered from the disk in 0.2s. The fabrication backstop was right
    # that a drive read was needed -- the read simply had no route, so the user was refused an
    # answer the runtime holds, over one apostrophe.
    r"(?:\bwhat(?:'s|s|\s+is)\s+my\s+(?:total\s+)?(?:free|available)\s+space\b"
    r"|\bhow\s+much\s+(?:free\s+space|storage(?:\s+space)?|space)\s+"
    # The same first-person ask with the auxiliary in the other place -- "how much space i have
    # left", "how much space have i got left". Measured live 2026-07-31: "tell me how much space i
    # have left please" spent 60s in the model and returned nothing, because the rule required the
    # word "do" ("...space do i have"). This rule already exists to own the noun-less first-person
    # space question; these are that question, ordered the way people speak it.
    r"(?:do\s+i\s+have|is\s+left|is\s+free|is\s+available"
    r"|i\s+have\s+left|i've\s+got\s+left|ive\s+got\s+left|have\s+i\s+got\s+left"
    r"|i\s+have\s+got\s+left|i\s+got\s+left)\b)",
    re.IGNORECASE,
)
_NON_LOCAL_SPACE_CONTEXT_RE = re.compile(
    r"\b(?:calendar|schedule|cloud|icloud|subscription|account|plan|database|warehouse|phone|camera)\b",
    re.IGNORECASE,
)
# The phrase tables above enumerate WORDINGS ("free space", "disk space", "how much storage"). People
# do not ask in those wordings. Measured live 2026-07-31 on d51250a, 20 of 22 ordinary ways to ask
# this machine how full it is were refused or mis-answered: "am i running out of storage", "whats the
# storage situation looking like" and "do i have room for a 50gb download" each fell through to the
# model and came back "I couldn't get a usable model response"; "how many gb are left on this
# machine" was answered with the SPEC SHEET ("RAM: 24.0 GiB"), a wrong number for the question asked.
# The runtime holds the answer -- `df` was one call away in every case.
#
# So this matches the RELATION a capacity question expresses (a capacity PREDICATE applied to a
# storage TOPIC), not the strings it happens to be spelled with. Four relations cover the family:
# remaining, exhaustion, fullness, and fit. Every one still runs behind `asks_runtime_for_a_fact`
# (which is what rejects "our warehouse is running out of floor space", "how much room is left in
# the venue" and "am i running out of time") and behind _NON_LOCAL_SPACE_CONTEXT_RE, so widening the
# accepted PHRASING does not widen what counts as a question about this host.
#
# "space" and "room" are split off from the rest because they are the two words in the family with a
# thriving non-storage sense, and a bare remaining-relation built on them says nothing about this
# host: "how much room is left in the venue" is the same relation as "how much room is left on my
# ssd". So a relation resting on one of THOSE additionally needs a corroborating anchor -- a storage
# device, a data unit, or an explicit reference to this host -- which is the same two-tier rule
# _DISK_SPACE_CUES already follows. "storage", "gb", "tb" and friends carry the sense on their own.
_STORAGE_QTY = r"(?:space|room|storage|capacity|gb|tb|mb|gigabytes?|terabytes?|megabytes?)"
_STORAGE_AMBIGUOUS_QTY_RE = re.compile(r"\b(?:space|room|capacity)\b", re.IGNORECASE)
_STORAGE_HOST_ANCHOR_RE = re.compile(
    r"\b(?:disks?|drives?|ssd|hdd|volumes?|partitions?|storage"
    r"|gb|tb|mb|gigabytes?|terabytes?|megabytes?"
    r"|machine|computer|laptop|mac|macbook|imac|pc|harddrive)\b"
    r"|\b(?:do\s+i\s+have|have\s+i\s+got|i've\s+got|ive\s+got|on\s+here|on\s+this)\b"
    # First person about oneself ("am i nearly out of space") is this-host framing once the shared
    # gate has already ruled the sentence a live question about storage: the user asking whether
    # THEY are out of space is asking about the machine they are typing into. The venue, the fridge
    # and the meeting room are all asked about in the third person.
    r"|\b(?:am\s+i|i\s+am|i'm|im)\b",
    re.IGNORECASE,
)
_STORAGE_DEVICE = r"(?:disks?|drives?|ssd|hdd|volumes?|partitions?|storage)"
# The quantity being asked about is EITHER an amount word or the device itself: "am i running out of
# disk" names the device where "am i running out of storage" names the amount, and they are the same
# question. Measured live 2026-07-31: with the amount words alone, "am i running out of disk",
# "whats the state of my storage", "how much free room is on the drive", "have i got enough disk for
# a 20gb video" and "whats my remaining capacity on this mac" all still missed.
_STORAGE_SUBJECT = rf"(?:{_STORAGE_QTY[3:-1]}|{_STORAGE_DEVICE[3:-1]})"
_STORAGE_CAPACITY_ASK_RE = re.compile(
    # REMAINING -- "how many gb are left", "how much space have i got left", "whats left on my drive",
    # "how much is left on my ssd". The quantity and the remainder word are separated by arbitrary
    # filler ("do i have", "have i got"), so a bounded word gap carries it rather than a fixed phrase.
    rf"\b{_STORAGE_SUBJECT}\b(?:\s+\S+){{0,4}}?\s+(?:left|remaining|remain|available|spare)\b"
    rf"|\b(?:left|remaining|available|spare)\s+(?:on|in)\s+(?:my|this|the)\s+{_STORAGE_DEVICE}\b"
    # The modifier can equally lead the noun: "remaining capacity", "free room", "available storage".
    # "free" is admitted HERE, where it directly modifies a storage subject, and as a predicate below
    # ("how many gigs are free") -- but never as a bare word elsewhere in the sentence, which is what
    # keeps "how many gb does the free tier give you" out.
    rf"|\b(?:left|remaining|available|spare|free|unused)\s+{_STORAGE_SUBJECT}\b"
    rf"|\b{_STORAGE_SUBJECT}\b(?:\s+\S+){{0,3}}?\s+(?:is|are|'s)\s+free\b"
    # EXHAUSTION -- "am i running out of storage", "running low on space", "am i nearly out of space".
    rf"|\b(?:run(?:ning|s)?\s+(?:out\s+of|low\s+on)|low\s+on|(?:nearly|almost|about\s+to\s+be)\s+out\s+of)\s+"
    rf"(?:\S+\s+){{0,2}}?{_STORAGE_SUBJECT}\b"
    # FULLNESS -- "how full is my disk", "is my drive nearly full", "how much of my disk is used",
    # "percentage of disk used". The device noun is required: "how full is the venue" is not this.
    # "how full is my computers storage rn?", "is my disk gonna fill up soon" (phone audit 2026-10-29).
    rf"|\bhow\s+full\s+(?:is|are)\s+(?:my|the|this)?\s*{_STORAGE_DEVICE}\b"
    rf"|\b(?:my|the|this)\s+{_STORAGE_DEVICE}\b(?:\s+\S+){{0,3}}?\s+(?:full|filling\s+up)\b"
    # "how full is my computers storage rn?", "is my disk gonna fill up soon" (phone audit 2026-10-29).
    rf"|\bhow\s+full\s+(?:is|are)\s+(?:my|this)\s+(?:computer|mac|laptop|pc|machine)(?:'?s)?\s+{_STORAGE_DEVICE}\b"
    rf"|\b(?:my|this)\s+{_STORAGE_DEVICE}\b(?!\s+(?:units?|rooms?|lockers?|boxe?s?|sheds?|facilit))(?:\s+\S+){{0,3}}?\s+fill\s+up\b"
    rf"|\bhow\s+much\s+of\s+(?:my|the|this)\s+{_STORAGE_DEVICE}\b(?:\s+\S+){{0,3}}?\s+used\b"
    rf"|\b(?:percentage|percent|%)\s+of\s+(?:my\s+|the\s+|this\s+)?{_STORAGE_DEVICE}\b(?:\s+\S+){{0,2}}?\s*used\b"
    # FIT -- "do i have room for a 50gb download", "have i got enough disk for a 20gb video". A
    # CONCRETE data size is required, which is what separates it from "room for another meeting".
    rf"|\b{_STORAGE_SUBJECT}\s+for\b(?:\s+\S+){{0,3}}?\s+\d+\s*(?:gb|tb|mb|gigs?|gigabytes?|terabytes?)\b"
    # STATE -- "whats the storage situation looking like", "whats the state of my storage".
    rf"|\b{_STORAGE_DEVICE}\s+(?:situation|status|health)\b"
    rf"|\b(?:state|status|situation|health)\s+of\s+(?:my|the|this)\s+{_STORAGE_DEVICE}\b"
    rf"|\b(?:my|the|this)\s+{_STORAGE_DEVICE}\b(?:\s+\S+){{0,2}}?\s+looking\s+like\b",
    re.IGNORECASE,
)
# Mutating/cleanup intents in ANY tense are reads-turned-writes — suppressed so they fall to the
# operator action lane, not answered as a read (matches stems, so "cleaning"/"removing" also count).
_MACHINE_DIAG_WRITE_RE = re.compile(
    r"\b(?:format(?:ting)?|wip(?:e|ing)|eras(?:e|ing)|delet(?:e|ing)|remov(?:e|ing)"
    r"|partition(?:ing)?|clean(?:ing|up)?|clear(?:ing)?|defrag\w*|free\s+up|freeing\s+up)\b"
)


# A disk question that names ONE specific drive ("free space on C:", "C drive") should report
# that drive only, not the all-drive total. Returns a drive root like "C:\\" or None (all drives).
_DISK_DRIVE_SCOPE_RE = re.compile(
    r"\b([a-z]):(?![a-z])|(?:\b(?:on|for|of|my|the|this)\s+)([a-z])\s+drive\b|\bdrive\s+([a-z])\b"
    # A bare trailing drive letter after "on" ("biggest file on G?", "free space on d") -- the
    # letter must be the last token so ordinary words ("on a file") never match.
    r"|(?:\bon\s+)([a-z])(?=[\s?!.]*$)",
    re.IGNORECASE,
)


def machine_disk_scope(text: str) -> str | None:
    lowered = " ".join(str(text or "").strip().lower().split())
    match = _DISK_DRIVE_SCOPE_RE.search(lowered)
    if not match:
        return None
    letter = next((group for group in match.groups() if group), "")
    if len(letter) != 1 or not letter.isalpha():
        return None
    return f"{letter.upper()}:\\"


# An anaphoric reference to the drive of the previous machine read ("the biggest file on
# THAT drive", "how much is left on it", "same disk", "in there"). Resolved against the
# last drive the fast path scoped to, so a follow-up doesn't silently default to C:.
_DRIVE_ANAPHORA_RE = re.compile(
    r"\b(?:that|this|the\s+same|same)\s+(?:drive|disk|volume)\b|\bin\s+there\b|\bon\s+it\b|\bthat\s+one\b",
    re.IGNORECASE,
)


def resolve_drive_scope(text: str, *, last_drive: str | None = None) -> str | None:
    """The drive a machine read should scope to: an explicit drive in the text wins; else an
    anaphoric reference ("that drive") resolves to ``last_drive`` from the prior read; else None
    (all drives / tool default). Keeps "biggest file on that drive" pinned to the drive the user
    was just talking about instead of falling back to the system drive."""
    explicit = machine_disk_scope(text)
    if explicit:
        return explicit
    lowered = " ".join(str(text or "").strip().lower().split())
    if last_drive and _DRIVE_ANAPHORA_RE.search(lowered):
        return last_drive
    return None


# A bare drive-letter follow-up to a prior disk read ("ok what about D?", "and D:", "how about
# the E drive"). Deliberately tight: the WHOLE message must reduce to filler + one drive token,
# so ordinary questions ("what about dinner?") never match.
_DRIVE_FOLLOWUP_FILLER_RE = re.compile(
    r"^(?:ok(?:ay)?|and|so|now|then|but|also|please|pls|what\s+about|how\s+about|"
    r"what\s+of|and\s+for|for|check|show\s+me|look\s+at|tell\s+me\s+about)\b[\s,]*",
    re.IGNORECASE,
)
_DRIVE_TOKEN_RE = re.compile(r"^(?:the\s+)?(?:drive\s+)?([a-z])(?::\\?|\s+drive)?\s*\??$", re.IGNORECASE)


def elliptical_drive_followup(text: str) -> str | None:
    """A drive root ("D:\\\\") when ``text`` is a bare drive-letter follow-up, else None. Only the
    caller's prior-read context makes this a disk question -- so the caller must gate it on there
    being a recent machine disk read before routing to the disk tool."""
    remainder = " ".join(str(text or "").strip().lower().split())
    if not remainder:
        return None
    prev = None
    while remainder and remainder != prev:
        prev = remainder
        remainder = _DRIVE_FOLLOWUP_FILLER_RE.sub("", remainder).strip()
    match = _DRIVE_TOKEN_RE.match(remainder)
    if not match:
        return None
    return f"{match.group(1).upper()}:\\"


_LARGEST_FILES_RE = re.compile(r"\bfiles?\b", re.IGNORECASE)
_LARGEST_FOLDERS_RE = re.compile(r"\b(?:folders?|director(?:y|ies))\b", re.IGNORECASE)


def largest_kind(text: str) -> str:
    """Whether a "biggest/largest" query asks about ``files``, ``folders``, or ``both`` (default).
    "biggest file on D:" must rank individual files, not folders."""
    lowered = " ".join(str(text or "").strip().lower().split())
    has_file = bool(_LARGEST_FILES_RE.search(lowered))
    has_folder = bool(_LARGEST_FOLDERS_RE.search(lowered))
    if has_file and not has_folder:
        return "files"
    if has_folder and not has_file:
        return "folders"
    return "both"


#: An analysis-shaped disk ask: it wants the breakdown (largest folders/files, what grew),
#: which a capacity read cannot serve. Read-only shapes only -- "free up"/"clean" are already
#: write-suppressed below and stay on their own lane.
#:
#: R12 (round 2): no phrase lifted from a visible case sits here as a trigger. The
#: "where did the space go" shape is read as a SUBJECT-GATED interrogative instead
#: (``_DISK_WHERE_WENT_RE`` + a disk subject in the same ask), so everyday wordings of the
#: same disk question keep standing down while "where did the space go in my sentence"
#: (no disk subject) never did.
_DISK_ANALYSIS_ASK_RE = re.compile(
    r"\bwhat(?:'s| is|s)\s+(?:taking|using|eating|occupying|filling)\s+up\b"
    r"|\bwhat(?:'s| is)?\s+(?:the\s+)?(?:biggest|largest|heaviest)\s+"
    r"(?:files?|folders?|directories|dirs?|things|items?|space|hogs|culprits?)\b"
    r"|\b(?:biggest|largest|heaviest)\s+(?:files?|folders?)\s+(?:on|in)\b"
    r"|\bfind\s+(?:the\s+)?(?:large|biggest|largest|heaviest)\s+(?:files?|folders?|items?)\b"
    r"|\bwhat\s+(?:ate|consumed|used\s+up)\s+(?:my|the)\s+(?:disk|drive|storage|space)\b"
    r"|\bwhy\s+is\s+(?:my|the)\s+(?:disk|drive|storage)\s+(?:so\s+)?full\b",
    re.IGNORECASE,
)
_DISK_WHERE_WENT_RE = re.compile(
    r"\bwhere\s+did\s+(?:the\s+|all\s+(?:the\s+)?)?[\w\s]{0,12}\s?go\b", re.IGNORECASE
)
_DISK_SUBJECT_RE = re.compile(
    r"\b(?:disk|disks|drive|drives|storage|startup\s+disk|hard\s+drive|ssd|mac|computer|laptop|machine)\b"
    r"|\b(?:nearly\s+|almost\s+|completely\s+)?full\b",
    re.IGNORECASE,
)


def machine_diagnostics_intent(text: str) -> str | None:
    """Map a read-only disk/drive question to the ``machine.disk_usage`` tool intent, else ``None``.

    A strong phrase ("how many drives", "disk space", ...) matches on its own; ambiguous space-family
    cues ("free space", "how much storage") only match when a real storage-device noun co-occurs, so
    metaphorical uses ("free space in my calendar") fall through to the model. A mutating/cleanup verb
    in any tense suppresses the match so "clean up disk space" is left to the operator action lane.
    (Windows event-log routing is intentionally not wired here yet: machine.event_log_errors works,
    but its output trips the model-text traceback sanitizer in agent_runtime/response.py; wiring it
    needs a trusted-tool-output bypass first.)
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered:
        return None
    # An ANALYSIS ask ("where did the space go?", "what's taking up my storage?", "biggest
    # files") is not a capacity read: this lane answers only totals, and answering totals
    # pre-empted the deeper tools (find the largest folders/files) the ask actually wanted --
    # the disk-space-advisor skill never ran at all (measured on the served rig). Those asks
    # stand down here for the lane that can reason about them (the model, with the
    # operator/machine tools the demand rules seat).
    if _DISK_ANALYSIS_ASK_RE.search(lowered):
        return None
    if _DISK_WHERE_WENT_RE.search(lowered) and _DISK_SUBJECT_RE.search(lowered):
        return None
    if _MACHINE_DIAG_WRITE_RE.search(lowered):
        return None
    # The phrase tables below say the message MENTIONS storage. They cannot say it ASKS about this
    # host's storage, and on their own they answered eight ordinary sentences out of twelve with a
    # drive report -- a warehouse out of floor space, a drummer's hard drive of samples, what a
    # 1990s hard drive held, a grammar fix on a sentence about a full server, and a request to
    # write onboarding copy about why disk space matters, each measured on the deployed build
    # 2026-07-30 in about half a second. Deciding on what the sentence asks for is the fix that
    # has already had to be made for the clock, the greeting, the builder and the process list.
    # A named drive ("on C:", "my D drive") is this-host evidence no metaphor produces, so it is
    # passed as the family's own anchor rather than re-derived inside the shared gate.
    if not asks_runtime_for_a_fact(
        text,
        _DISK_TOPIC_RE,
        also_anchored=bool(machine_disk_scope(text)),
        owned_topic_re=_DISK_OWNED_TOPIC_RE,
    ):
        return None
    if _NOUNLESS_LOCAL_DISK_SPACE_RE.search(lowered) and not _NON_LOCAL_SPACE_CONTEXT_RE.search(lowered):
        return "machine.disk_usage"
    if _STORAGE_CAPACITY_ASK_RE.search(lowered) and not _NON_LOCAL_SPACE_CONTEXT_RE.search(lowered):
        # A relation resting only on "space"/"room"/"capacity" needs corroboration that the subject is
        # a storage device on this host; otherwise the venue, not the SSD, is what is running out.
        if not _STORAGE_AMBIGUOUS_QTY_RE.search(lowered) or _STORAGE_HOST_ANCHOR_RE.search(lowered):
            return "machine.disk_usage"
    if _DISK_STRONG_RE.search(lowered):
        return "machine.disk_usage"
    if _DISK_SPACE_CUE_RE.search(lowered) and any(
        re.search(rf"\b{noun}\b", lowered) for noun in _DISK_NOUNS
    ):
        return "machine.disk_usage"
    # An explicit drive scope ("free space on C:", "how much space is left on D:") is itself an
    # unambiguous storage-device reference, so a space cue + a named drive routes to the disk tool
    # even without a separate disk noun. machine_disk_scope only matches a real drive (a letter with
    # a colon, or the word "drive"), so metaphors ("free space in my calendar") never match here.
    if _DISK_SPACE_CUE_RE.search(lowered) and machine_disk_scope(text):
        return "machine.disk_usage"
    return None


# Local folder-search requests ("find my dropbox folder", "where is the Website V3
# folder on this pc") map to the read-only machine.find_folder tool. The name is
# whatever sits between the search verb and the folder/directory noun. Write-stem
# guard reuses the machine-diagnostics rule so "delete the dropbox folder" falls to
# the operator action lane instead of running a read.
_FOLDER_SEARCH_RE = re.compile(
    r"(?:find|locate|look\s+for|search\s+for|where(?:'s|\s+is|\s+are)|check|inspect|audit|look\s+at|go\s+through)"
    r"(?:\s+(?:me|my|mine|our|the|a|an))*"
    r"\s+(?P<name>[\w][\w .'&()\-]{0,60}?)"
    r"\s+(?:folder|folders|directory|dir)\b",
    re.IGNORECASE,
)
_FOLDER_NAMED_RE = re.compile(
    r"(?:folder|directory|dir)\s+(?:named|called)\s+[\"']?(?P<name>[\w][\w .'&()\-]{0,60})[\"']?",
    re.IGNORECASE,
)
# The named-form ("folder named X") only counts as a SEARCH when a search verb is
# present -- "create a folder named demo" is a workspace-write request, not a lookup.
# check/inspect/audit are read verbs too: "check the Token hunter folder" is a lookup,
# not a spec question -- without them it fell through to machine.inspect_specs via
# the " this machine " marker (a real reported mis-route).
_FOLDER_SEARCH_VERB_RE = re.compile(r"\b(?:find|locate|search|look\s+for|where|check|inspect|audit|look\s+at|go\s+through)\b", re.IGNORECASE)
# Asking WHERE something is, or WHETHER it exists, without using a search verb at all. Measured live
# 2026-07-31 against folders that exist on this Desktop: "i lost my orchid folder, where did it go"
# and "hey where'd my maple folder end up" each spent about a minute in the model and came back "I
# couldn't map that cleanly to a real action"; "do i have a folder called scraper anywhere" reached
# no family; "which directory holds my invoices" was answered with the workspace root while
# ~/Desktop/my-invoices-folder sat on the disk. All four are folder searches.
_FOLDER_LOCATION_ASK_RE = re.compile(
    r"\bwhere\b|\bwhere(?:'s|s|'d|d)\b|\bwhereabouts\b"
    r"|\b(?:do|did)\s+i\s+have\b|\bhave\s+i\s+got\b|\bis\s+there\b|\bare\s+there\b"
    r"|\bi\s+(?:lost|misplaced|can'?t\s+find|cannot\s+find)\b"
    r"|\bwhich\s+(?:folder|directory|dir)\b",
    re.IGNORECASE,
)
# "my orchid folder" / "the maple folder" -- the name and its noun, with no verb in front of them.
# Only consulted when a location ask is present, so ordinary prose mentioning a folder is untouched.
_FOLDER_NAME_BEFORE_NOUN_RE = re.compile(
    r"\b(?:my|our|the|a|an|that|your)\s+(?P<name>[\w][\w .'&()\-]{0,60}?)\s+(?:folder|folders|directory|dir)\b",
    re.IGNORECASE,
)
# The name on the OTHER side of the noun: "which directory holds my invoices".
_FOLDER_NAME_AFTER_NOUN_RE = re.compile(
    r"\b(?:which|what)\s+(?:folder|directory|dir)\s+"
    r"(?:holds|has|contains|keeps|stores|is)\s+(?:me|my|mine|our|the|a|an)?\s*"
    r"(?P<name>[\w][\w .'&()\-]{0,60}?)\s*[?.!]*$",
    re.IGNORECASE,
)
# A bare name with no folder noun at all, pinned to this host by an explicit machine reference:
# "locate polybets on this machine". Without that marker "find polybets" is not necessarily a
# question about the disk, so the marker is required rather than assumed.
_FOLDER_BARE_NAME_ON_HOST_RE = re.compile(
    r"\b(?:find|locate|search\s+for|look\s+for)\s+(?:me\s+|my\s+|the\s+|a\s+|an\s+)?"
    r"(?P<name>[\w][\w .'&()\-]{0,60}?)\s+"
    r"on\s+(?:this|my)\s+(?:machine|mac|computer|laptop|pc|system|box|disk|drive|desktop)\b",
    re.IGNORECASE,
)
# Locative adverbs that trail a folder NAME but are not part of it ("a folder called scraper
# anywhere"). Stripped after extraction so the disk search looks for "scraper", not "scraper
# anywhere", which cannot match a real directory.
_FOLDER_NAME_TRAILING_LOCATIVE_RE = re.compile(
    r"\s+(?:anywhere|somewhere|any\s?where|some\s?where|at\s+all|on\s+(?:this|my)\s+\w+"
    r"|on\s+here|around\s+here|please|pls)\s*$",
    re.IGNORECASE,
)
# Creation/scaffolding stems mean a write flow owns the request even if a search verb
# also appears ("create the folder ... then find it" stays a write plan).
_FOLDER_CREATE_RE = re.compile(r"\b(?:creat\w*|mak(?:e|ing)|mkdir|new folder|scaffold\w*|bootstrap\w*|generat\w*|set\s+up)\b", re.IGNORECASE)
# Words that mean the user is talking about a remote/app folder, not this machine.
_FOLDER_SEARCH_REMOTE_MARKERS = ("online", "on the web", "in gmail", "in google drive", "in the cloud", "on github")
_FOLDER_NAME_STOPWORDS = frozenset({"a", "an", "the", "me", "my", "our", "this", "that", "your"})
_FOLDER_NAME_FILLER_WORDS = frozenset({"damn", "fucking", "fuckin", "fuckign", "fcking"})

# Normalize only high-confidence misspellings of "this" immediately before a scope noun.  A
# literal folder named "thsi" remains searchable through an explicit "folder named thsi" ask.
_CURRENT_SCOPE_TYPO_RE = re.compile(
    r"\b(?:thsi|tihs|ths)\s+(?=(?:work(?:ing|space)?\s+|current\s+)?"
    r"(?:folder|dir(?:ectory)?|project|repo(?:sitory)?|workspace|code\s?base)\b)",
    re.IGNORECASE,
)


def normalize_current_scope_reference(text: str) -> str:
    """Normalize unambiguous deictic typos used to reference the bound workspace."""

    compact = " ".join(str(text or "").strip().lower().split())
    return _CURRENT_SCOPE_TYPO_RE.sub("this ", compact)

# Demonstratives that mean "the folder/scope we are ALREADY in" -- NOT a folder name to search for.
# When present, the machine named-folder lanes stand down so the project-aware folder-overview path
# resolves the BOUND project root, instead of substring-matching a word like "local" onto an
# unrelated directory (the split-brain scope bug: "analyse local folder we are in" wrongly matched
# "local" -> vool-local-product). Requires a folder-noun so it never fires on unrelated prose.
_CURRENT_SCOPE_RE = re.compile(
    # "(this/current/local/our) [work/working/workspace/current] folder|project|repo|workspace"
    r"\b(?:this|current|local|present|existing|our)\s+"
    r"(?:work(?:ing|space)?\s+|current\s+)?"
    r"(?:folder|dir(?:ectory)?|project|repo(?:sitory)?|workspace|code\s?base)\b"
    # "[the] work/working/workspace/current folder|project|repo" -- "work folder" IS the current scope,
    # not a folder literally named "work" (which substring-matched w2l_work live).
    r"|\b(?:the\s+)?(?:work(?:ing|space)?|current)\s+(?:folder|dir(?:ectory)?|project|repo(?:sitory)?|workspace)\b"
    # "the folder/project we are in"
    r"|\b(?:folder|dir(?:ectory)?|project|repo(?:sitory)?|workspace|code\s?base)\s+"
    r"(?:we(?:'re|\s+are)?|i(?:'m|\s+am)?)\s+(?:in|inside|working\s+(?:in|on))\b",
    re.IGNORECASE,
)


def refers_to_current_scope(text: str) -> bool:
    """True when the ask targets the folder/project we are ALREADY in (a demonstrative), so the
    named-folder machine lanes should defer to the bound project root."""
    normalized = normalize_current_scope_reference(text)
    if _CURRENT_SCOPE_RE.search(normalized):
        return True
    return bool(
        re.search(
            r"\b(?:folder|dir(?:ectory)?|workspace)\s+we\s+(?:are\s+)?(?:started|start(?:ed|ing)?)\s+"
            r"(?:this\s+)?project\s+(?:in|on|from)\b",
            normalized,
            re.IGNORECASE,
        )
    )


_NOT_A_FOLDER_NAME = frozenset({"in", "on", "at", "from", "to", "of", "into", "inside", "there", "here", "it", "that", "this"})
# A plugged-in drive the person names: "on my external drive", "on the usb stick", "on all my drives".
# Without one, a folder search stays in the person's home folder.
FOLDER_ON_DRIVE_RE = re.compile(
    r"\b(?:on|in|from|across)\s+(?:(?:my|the|an?|any|all|every|of)\s+)*"
    r"(?:(?:external|usb|thumb|flash|backup|portable|plugged[\s-]?in|other|hard)\s+)*"
    r"(?:drives?|disks?|sticks?|volumes?|sd\s+cards?)\b",
    re.IGNORECASE,
)


def machine_folder_search_wants_drives(text: str) -> bool:
    return bool(FOLDER_ON_DRIVE_RE.search(str(text or "")))


def machine_folder_search_intent(text: str) -> tuple[str, str] | None:
    """Map a local folder-search request to ``("machine.find_folder", <name>)``, else ``None``.

    Matches "find/locate/where is ... <name> folder" and "folder named <name>". A
    mutating verb (delete/move/clean...) or an explicitly remote target ("in google
    drive") suppresses the match. The extracted name must contain a real word.
    """
    found = _machine_folder_search(text)
    return ("machine.find_folder", found[0]) if found else None


def machine_folder_search_arguments(text: str, name: str) -> dict[str, Any]:
    """The machine.find_folder arguments for a search the person asked for in ``text``.

    ``drives`` when they named a plugged-in drive. ``any_kind`` when nothing in the ask says the thing
    is a folder ("can u find budget-8bb7 on my computer"): the name is all there is, so the search is
    for a folder OR a file of that name, and a file half that could not run is part of the answer.
    CI on 4b39b40d5 (2026-11-24): that ask searched folders only, said "No folder matching", and the
    file half's "none of the searchable folders are readable" was dropped on the floor."""
    arguments: dict[str, Any] = {"name": name}
    if machine_folder_search_wants_drives(text):
        arguments["drives"] = True
    found = _machine_folder_search(text)
    if found is not None and found[1]:
        arguments["any_kind"] = True
    return arguments


def _machine_folder_search(text: str) -> tuple[str, bool] | None:
    """(name, kind_unsaid) for a folder-search ask, else None. ``kind_unsaid`` is True when no folder
    noun marked the thing as a folder and only the this-host phrase did."""
    lowered = normalize_current_scope_reference(text)
    if not lowered:
        return None
    if _MACHINE_DIAG_WRITE_RE.search(lowered) or _FOLDER_CREATE_RE.search(lowered):
        return None
    if any(marker in lowered for marker in _FOLDER_SEARCH_REMOTE_MARKERS):
        return None
    if refers_to_current_scope(lowered):
        return None  # "this/current/local folder" = the bound scope; the project-aware path handles it
    if re.search(r"\b(?:that|the\s+same|same)\s+(?:folder|dir(?:ectory)?)\b", lowered):
        # "that folder" points back at a folder this chat already named; it is not a name to search
        # the disk for (the phone searched for folders named "in", 2026-11-12).
        return None
    # A folder search is signalled EITHER by a search verb ("find the X folder") or by asking where
    # something is / whether it exists ("i lost my X folder, where did it go"). The verb-only rule
    # left the second form with no route at all.
    asks_location = bool(_FOLDER_LOCATION_ASK_RE.search(lowered))
    if not _FOLDER_SEARCH_VERB_RE.search(lowered) and not asks_location:
        return None
    match = _FOLDER_NAMED_RE.search(lowered) or _FOLDER_SEARCH_RE.search(lowered)
    kind_unsaid = False
    if match is None and asks_location:
        # The name can sit either side of the folder noun, and need not follow a verb.
        match = _FOLDER_NAME_AFTER_NOUN_RE.search(lowered) or _FOLDER_NAME_BEFORE_NOUN_RE.search(lowered)
    if match is None:
        # No folder noun anywhere: the only thing marking this as a directory search is the
        # this-host phrase. That is weak evidence, so the name must also LOOK like a directory --
        # one unbroken token ("polybets", "token-hunter", "web0_internal"). Without that,
        # "find me a good restaurant on this machine" is a folder search for "good restaurant".
        bare = _FOLDER_BARE_NAME_ON_HOST_RE.search(lowered)
        if bare is not None and not str(bare.group("name") or "").strip().split()[1:]:
            match, kind_unsaid = bare, True
    if not match:
        return None
    name = " ".join(str(match.group("name") or "").split()).strip(" .'\"-")
    name = _FOLDER_NAME_TRAILING_LOCATIVE_RE.sub("", name).strip(" .'\"-")
    name_words = [word for word in name.split() if word not in _FOLDER_NAME_STOPWORDS]
    if not name_words:
        return None
    clean_name = " ".join(name_words)
    if all(word in _FOLDER_NAME_FILLER_WORDS for word in clean_name.split()):
        return None
    if all(word in _NOT_A_FOLDER_NAME for word in clean_name.split()):
        return None  # a preposition or a pointer is never a folder's name
    if len(clean_name) < 2:
        return None
    return (clean_name, kind_unsaid)


# A FILE asked for by its name: "a picture named daily 4", "the pdf called invoice-7". Measured on a
# phone 2026-10-27: "In my Downloads folder there should be a picture named daily 4 or day 4, find it"
# had no file family to land on, so the arbiter picked find_folder and walked the disk for FOLDERS
# named "daily 4 or day 4 something". The noun says what is sought; the name follows named/called.
_FILE_KIND_WORDS = {
    "picture": "image", "pictures": "image", "pic": "image", "pics": "image", "photo": "image",
    "photos": "image", "image": "image", "images": "image", "screenshot": "image", "screenshots": "image",
    "file": "", "files": "", "document": "", "documents": "", "doc": "", "pdf": "pdf", "video": "video",
    "videos": "video", "movie": "video", "song": "audio", "recording": "audio", "spreadsheet": "",
    "presentation": "",
    # A file type said as a word: "any jpg named day4", "the mp4 called wedding".
    "jpg": "jpg", "jpgs": "jpg", "jpeg": "jpg", "png": "png", "pngs": "png", "heic": "heic",
    "gif": "gif", "pdfs": "pdf", "mp4": "mp4", "mov": "mov", "mp3": "mp3",
    "spreadsheets": "", "presentations": "", "docs": "", "powerpoint": "", "powerpoints": "", "keynote": "",
    "slideshow": "", "excel": "", "resume": "", "cv": "",
}
_FILE_NAMED_RE = re.compile(
    r"\b(?P<kind>" + "|".join(sorted(_FILE_KIND_WORDS, key=len, reverse=True)) + r")\b"
    r"(?P<between>(?:\s+\w+){0,4}?)\s+(?:named|called|titled|with\s+the\s+name)\s+"
    r"(?P<name>[^,;:!?\n]{1,80}?)"
    r"(?=\s*(?:[,;:!?\n]|\s-\s|\s(?:or\s+something|or\s+so|something|in|on|from|inside|somewhere|anywhere|"
    r"please|pls|can|could|then|and\s+(?:then\s+)?\w+\s+(?:it|them)|about|for\s+me|find|fetch|not|that|it)\b|$))",
    re.IGNORECASE,
)
_FILE_KIND_ALT = "|".join(sorted(_FILE_KIND_WORDS, key=len, reverse=True))
# The same lookup without named/called, measured on the Mac 2026-10-28 with sls's own models:
# "the pdf with invoice in the name", 'an image "daily 4"', "the photo daily 4" all reached the model,
# which refused, or the chat search. Each form still goes through every check below.
_FILE_IN_NAME_RE = re.compile(
    r"\b(?P<kind>" + _FILE_KIND_ALT + r")\b(?:\s+\w+){0,3}?\s+with\s+(?:the\s+(?:word|text)\s+)?"
    r"[\"“'‘]?(?P<name>[^,;:!?\n\"“”'‘’]{1,60}?)[\"”'’]?\s+in\s+(?:the|its)\s+(?:file\s*)?(?:name|title)\b",
    re.IGNORECASE,
)
_FILE_QUOTED_RE = re.compile(
    r"\b(?P<kind>" + _FILE_KIND_ALT + r")\b(?:\s+\w+){0,2}?\s*[\"“'‘](?P<name>[^\"“”'‘’\n]{2,80})[\"”'’]",
    re.IGNORECASE,
)
# "the photo daily 4", "that screenshot day4": a bare name right after the noun only when it holds a
# digit and a letter, so "the photo of my dog" or "the video 10 minutes" never reads as a name.
_FILE_BARE_NAME_RE = re.compile(
    r"\b(?:the|a|an|my|that|this|any)\s+(?P<kind>" + _FILE_KIND_ALT + r")\s+"
    r"(?P<name>[A-Za-z][\w-]{0,30}\s+\d[\w-]*|(?=[\w-]*[A-Za-z])(?=[\w-]*\d)[\w-]{2,40})"
    r"(?=\s*(?:[,;:!?.\n]|\s(?:in|on|from|inside|somewhere|anywhere|please|pls|can|could|think|i|it|that|for)\b|$))",
    re.IGNORECASE,
)
# "Could you locate my resume? I think it's called resume_final": the name is given, the noun was earlier.
_FILE_ITS_CALLED_RE = re.compile(
    r"\b(?:it'?s|its|it\s+is|it\s+was)\s+(?:called|named|titled)\s+(?P<name>[^,;:!?\n]{1,80}?)(?=\s*(?:[,;:!?\n]|\.(?:\s|$)|$))",
    re.IGNORECASE,
)
_FILE_NAME_FILLERS = {"it", "that", "this", "like", "something", "something like", "the", "a"}
# A file DESCRIBED rather than named: "grab the tax return pdf from downloads", "where'd my picture of
# grandmas birthday cake go", "find my scanned passport pdf". Measured on the Mac 2026-10-28 with a
# set of sentences written blind: 11 of 13 file asks said what the file is about, not its name, and
# all 11 reached the model (which refused). The describing words are searched as one name; only "my",
# "the", "that"... make it one of the user's own files ("find me a picture of a cat" is not).
_FILE_DESCRIBED_RE = re.compile(
    r"\b(?:my|the|that|this|those|these)\s+(?P<pre>(?:[\w'-]+\s+){0,4}?)(?P<kind>" + _FILE_KIND_ALT + r")\b"
    r"(?P<post>[^,;:!?\n]*)",
    re.IGNORECASE,
)
_FILE_DESCRIBED_ON_DISK_RE = re.compile(
    r"\b(?:my|the|that|this|those|these|a|an|any|some)\s+(?P<pre>(?:[\w'-]+\s+){0,4}?)(?P<kind>" + _FILE_KIND_ALT + r")\b"
    r"(?P<post>[^,;:!?\n]*)",
    re.IGNORECASE,
)
_ON_THIS_COMPUTER_RE = re.compile(r"\bon\s+(?:my|this)\s+(?:mac|computer|laptop|pc|machine|imac|macbook)\b", re.IGNORECASE)
_FILE_DESCRIBED_STOPWORDS = frozenset(
    ["a", "an", "the", "my", "that", "this", "those", "these", "of", "from", "in", "on", "at", "with", "for", "to", "by", "about", "i", "me", "you", "u", "we", "it", "its", "it's", "is", "was", "are", "were", "be", "been", "called", "named", "titled", "made", "saved", "took", "taken", "got", "get", "have", "had", "go", "went", "gone", "can", "could", "would", "please", "pls", "find", "locate", "where", "where'd", "where's", "which", "what", "whats", "what's", "grab", "need", "show", "pull", "up", "dig", "hunt", "track", "down", "look", "looking", "for", "search", "there", "here", "some", "any", "one", "ones", "somewhere", "anywhere", "computer", "mac", "laptop", "machine", "pc", "imac", "macbook", "disk", "drive", "desktop", "downloads", "documents", "download", "photos", "pictures", "folder", "yesterday", "today", "last", "week", "month", "year", "ago", "recent", "recently", "old", "new", "latest", "newest", "oldest", "most", "earlier", "again", "think", "just", "or", "and", "file", "files", "doc", "docs", "stored", "kept", "put", "located", "placed", "moved", "written", "created", "downloaded", "sent"]
)
_FILE_DESCRIBED_REJECT_RE = re.compile(
    r"\b(?:folders?|director(?:y|ies))\b|\bwe\s+(?:talked|discussed|mentioned|spoke)\b|\byou\s+(?:sent|made|wrote|gave|created)\b"
    # "the cheapest pdf editor" is an app to get, not a file to find.
    r"|\b(?:pdf|photo|picture|image|video|music|audio|mp3|mp4)\s+(?:editors?|readers?|viewers?|converters?|apps?|tools?|"
    r"software|programs?|makers?|players?|compressors?)\b",
    re.IGNORECASE,
)
# "find day4.png" / "where is invoice.pdf": a search verb and a name with a known extension.
_FILE_EXT_KINDS = {
    "png": "image", "jpg": "image", "jpeg": "image", "gif": "image", "heic": "image", "webp": "image",
    "pdf": "pdf", "mp4": "video", "mov": "video", "mp3": "audio", "m4a": "audio", "wav": "audio",
    "doc": "", "docx": "", "xls": "", "xlsx": "", "ppt": "", "pptx": "", "txt": "", "csv": "", "md": "",
    "zip": "", "pages": "", "numbers": "", "key": "",
}
_FILE_EXT_SEARCH_RE = re.compile(
    r"\b(?:find|locate|where\s+is|where's|where\s+did\s+i\s+(?:save|put)|search(?:\s+\w+)?\s+for|look\s+for|fetch)\b"
    r".*?(?<![\w./~-])(?P<name>[\w-]+(?:\.[\w-]+)*\.(?P<ext>" + "|".join(_FILE_EXT_KINDS) + r"))\b(?![./\w])",
    re.IGNORECASE,
)
# Only a LOOKUP is answered with a path list. Anything else the user wants done with the file (read,
# send, copy, rename, write...) goes to the lanes and the model that can do it; a question ABOUT a
# file name ("how do I rename a file called x", "who wrote the song called y") or a search somewhere
# other than this disk (web, email, a cloud drive) is not a disk search at all.
_FILE_LOOKUP_CUE_RE = re.compile(
    r"\b(?:find|finding|locate|where|look(?:ing)?\s+for|search(?:ing)?|fetch|get\s+me|grab|"
    r"is\s+there|are\s+there|do\s+i\s+(?:still\s+)?have|there\s+should\s+be|should\s+(?:be|have)|"
    r"lost|can'?t\s+find|cannot\s+find|missing|dig(?:ging)?\s+up|hunt(?:ing)?\s+down|track(?:ing)?\s+down|"
    r"pull\s+up|i\s+need\s+(?:the|my|that)|show\s+me\s+(?:the|my|that)|"
    r"which\s+(?:" + _FILE_KIND_ALT + r"))\b",
    re.IGNORECASE,
)
_FILE_OTHER_ACTION_RE = re.compile(
    r"\b(?:copy|move|rename|write|create|make|send|e-?mail|upload|convert|compress|zip|share|attach|edit|"
    r"save|delete|remove|read|open|summari[sz]e|translate|print|play|watch|listen|describe|analy[sz]e|"
    r"show\s+me\s+what)\b",
    re.IGNORECASE,
)
_FILE_NOT_THIS_DISK_RE = re.compile(
    r"\b(?:how\s+(?:do|can|to|would|should)|in\s+(?:python|bash|linux|terminal|excel|javascript|java|node|"
    r"windows)|who\s+(?:wrote|made|sang|sings|is|was)|what\s+(?:genre|is\s+a|'?s\s+a|is\s+the|does)|what's\s+a|"
    r"web|google|internet|online|website|url|e-?mail|mail|inbox|gmail|outlook|drive|dropbox|icloud|onedrive|"
    r"spotify|youtube|netflix|apple\s+music|soundcloud|photos\s+app|google\s+photos|instagram|lyrics|chords|meaning|"
    r"best|better|worst|recommend(?:ed)?|favou?rite|app\s+store|play\s+store)\b",
    re.IGNORECASE,
)


def _named_place(raw: str) -> str:
    lowered = raw.lower()
    return next((label for word, label in (("downloads", "Downloads"), ("desktop", "Desktop"), ("documents", "Documents"),
                                           ("pictures", "Pictures"))
                 if re.search(r"\b" + word + r"\b", lowered)), "")


_WHERE_DID_I_RE = re.compile(r"\bwhere\s+did\s+i\s+(?:save|put|download|leave|store|move|keep)\b", re.IGNORECASE)
_LOOSE_KIND = r"(?P<kind>pdf|picture|photo|image|screenshot|document|doc|file|video|spreadsheet|presentation|recording)"
_LOOSE_FILE_SEARCHES = (
    # "find my taxes pdf", "where is the wedding video"
    re.compile(
        r"\b(?:find|locate|where\s+is|where's|look\s+for|search\s+for|get\s+me|fetch)\s+(?:my|the)\s+"
        r"(?P<name>[A-Za-z0-9][\w\-]*(?:\s+[\w\-]+){0,3}?)\s+" + _LOOSE_KIND + r"s?"
        r"(?=\s*(?:[?.!,]|$)|\s+(?:in|on|from|inside|somewhere|anywhere|please|pls|for\s+me)\b)",
        re.IGNORECASE,
    ),
    # "where did I save the invoice", "where did I put my resume from last week"
    re.compile(
        r"\bwhere\s+did\s+i\s+(?:save|put|download|leave|store|move|keep)\s+(?:the|my|that)\s+"
        r"(?P<name>[A-Za-z0-9][\w\-]*(?:\s+[\w\-]+){0,3}?)(?:\s+" + _LOOSE_KIND + r")?"
        r"(?=\s+(?:from|yesterday|today|last|on|in|to|at)\b|\s*[?.!,]|\s*$)",
        re.IGNORECASE,
    ),
    # "look for a file with 77 in the name"
    re.compile(r"\bfiles?\s+with\s+(?P<name>[\w\-.]{2,40})\s+in\s+(?:the|its|their)\s+names?\b", re.IGNORECASE),
)
_LOOSE_NAME_STOPWORDS = frozenset({
    "latest", "newest", "last", "recent", "big", "biggest", "largest", "old", "oldest", "all", "new", "first",
    "same", "other", "next", "best", "right", "wrong", "whole", "entire", "most", "this", "that", "these", "those",
})


# "find my resume pdf": a kind noun the person also calls the file by (the merged 0.7.6 kind words made
# these nouns, so the loose lookup refused them as a bare kind).
_FILE_NOUNS_THAT_NAME_IT = frozenset({"resume", "cv"})


def _loose_file_search(raw: str) -> tuple[str, tuple[str, ...], str] | None:
    """The same lookup said without "named": "find my taxes pdf", "where did I save the invoice"."""
    for shape in _LOOSE_FILE_SEARCHES:
        match = shape.search(raw)
        if match is None:
            continue
        name = match.group("name").strip(" .'\"-")
        words = name.lower().split()
        if (
            not words or words[0] in _LOOSE_NAME_STOPWORDS
            or (name.lower() in _FILE_KIND_WORDS and name.lower() not in _FILE_NOUNS_THAT_NAME_IT)
            or name.lower() in _FILE_NAME_FILLERS or any(word in ("folder", "folders", "directory") for word in words)
        ):
            return None
        asked = re.sub(_WHERE_DID_I_RE, "where", raw[: match.start("name")] + " " + raw[match.end("name"):])
        if _FILE_OTHER_ACTION_RE.search(asked) or _FILE_NOT_THIS_DISK_RE.search(asked):
            return None
        kind = _FILE_KIND_WORDS.get(str(match.groupdict().get("kind") or "").lower(), "")
        return (kind, (name,), _named_place(raw[: match.start()] + " " + raw[match.end():]))
    return None


class DescribedSearch(NamedTuple):
    """A file the owner DESCRIBES instead of naming ("my boarding pass", "a pic of the cat on the sofa")."""

    kind: str
    words: tuple[str, ...]
    place: str


_DESCRIBED_STOP = frozenset(
    ["the", "a", "an", "my", "our", "your", "of", "on", "in", "at", "for", "from", "to", "with", "and", "or", "some", "any", "that", "this", "it", "its", "i", "me", "im", "is", "was", "be", "been", "saved", "save", "took", "taken", "kept", "have", "had", "find", "look", "looking", "can", "cant", "could", "you", "u", "please", "pls", "sure", "somewhere", "anywhere", "point", "time", "thing", "things", "stuff", "one", "ones", "file", "files", "folder", "folders"]
)
_DESCRIBED_EVENT = frozenset({"trip", "holiday", "holidays", "vacation", "journey", "visit", "weekend", "getaway"})
_DESCRIBED_KIND = {"pic": "image", "pics": "image", "picture": "image", "pictures": "image", "photo": "image",
                   "photos": "image", "image": "image", "images": "image", "screenshot": "image",
                   "screenshots": "image", "video": "video", "videos": "video", "pdf": "pdf"}
_DESCRIBED_END = r"(?=\s+(?:for|from|at|that|which|i|on\s+my|in\s+my|somewhere|anywhere|please|pls|last|yesterday)\b|\s*[?.!,]|\s*$)"
_DESCRIBED_SHAPES = (
    # "cant find my boarding pass for the flight", "where is my passport scan"
    re.compile(
        r"\b(?:can'?t\s+find|cannot\s+find|lost|find|locate|look(?:ing)?\s+for|where(?:'s|\s+is|\s+are))\s+(?:my|the|our)\s+"
        r"(?P<desc>[a-z0-9][\w'\-]*(?:\s+[\w'\-]+){0,4}?)" + _DESCRIBED_END,
        re.IGNORECASE,
    ),
    # "i saved a pic of the cat on the sofa at some point, find it?"
    re.compile(
        r"\b(?:a|the|that|some)\s+(?P<kind>pic|picture|photo|image|screenshot|video)s?\s+of\s+"
        r"(?P<desc>(?:the\s+|a\s+|my\s+)?[a-z0-9][\w'\-]*(?:\s+[\w'\-]+){0,4}?)"
        r"(?=\s+(?:at\s+some|some\s+time|somewhere|from|that|which|i|last|yesterday)\b|\s*[?.!,]|\s*$)",
        re.IGNORECASE,
    ),
    # "show me the photos from my lisbon trip"
    re.compile(
        r"\b(?P<kind>pics|pictures|photos|images|videos)\s+(?:from|of)\s+(?:my|our|the)\s+"
        r"(?P<desc>[a-z0-9][\w'\-]*(?:\s+[\w'\-]+){0,3}?)(?=\s*[?.!,]|\s*$|\s+(?:please|pls|on|in)\b)",
        re.IGNORECASE,
    ),
)
_DESCRIBED_CUE_RE = re.compile(
    r"\b(?:find|locate|where|look(?:ing)?\s+for|show|see|lost|can'?t\s+find|cannot\s+find|do\s+i\s+(?:still\s+)?have|"
    r"got|get\s+me|fetch|pull\s+up|any)\b",
    re.IGNORECASE,
)


def machine_described_file_intent(text: str) -> DescribedSearch | None:
    """A lookup for a file the owner describes in words ("my boarding pass", "the photos from my lisbon trip").

    Only for asks that are already about the owner's own files (``owner_file_demand``); another action on
    the file (send, copy, delete...) is not a lookup. The caller answers only when something matches.
    """
    from core.tool_demand_signals import owner_file_demand

    raw = " ".join(str(text or "").split())
    if not raw or not owner_file_demand(raw) or _MACHINE_DIAG_WRITE_RE.search(raw.lower()):
        return None
    if not _DESCRIBED_CUE_RE.search(raw) or _FILE_NOT_THIS_DISK_RE.search(raw):
        return None
    for shape in _DESCRIBED_SHAPES:
        match = shape.search(raw)
        if match is None:
            continue
        asked = raw[: match.start("desc")] + " " + raw[match.end("desc"):]
        if _FILE_OTHER_ACTION_RE.search(re.sub(r"\bsaved?\b", "", asked, flags=re.IGNORECASE)):
            return None
        tokens = re.findall(r"[a-z0-9]+", match.group("desc").lower().replace("'", ""))
        kind = _DESCRIBED_KIND.get(str(match.groupdict().get("kind") or "").lower(), "")
        for token in tokens:
            kind = kind or _DESCRIBED_KIND.get(token, "")
        words = tuple(dict.fromkeys(
            token for token in tokens
            if token not in _DESCRIBED_STOP and token not in _DESCRIBED_EVENT and token not in _DESCRIBED_KIND
            and len(token) >= 3
        ))
        if not words or any(token in ("folder", "folders", "directory") for token in tokens):
            return None
        return DescribedSearch(kind, words[:4], _named_place(asked))
    return None


def machine_file_search_intent(text: str) -> tuple[str, tuple[str, ...], str] | None:
    """``(kind, names, place)`` for a request to find a FILE by name, else ``None``.

    ``kind`` is ``"image"``, ``"pdf"``, ``"video"``, ``"audio"``, a named type such as ``"jpg"``, or
    ``""``; ``names`` are the alternatives the user gave ("daily 4 or day 4"); ``place`` is
    Desktop/Downloads/Documents/Pictures when the message names one, else ``""``. A mutating verb suppresses the match.
    """
    raw = " ".join(str(text or "").split())
    if not raw or _MACHINE_DIAG_WRITE_RE.search(raw.lower()):
        return None
    return _named_file_search(raw) or _loose_file_search(raw) or _described_file_search(raw)


def _passes_lookup_checks(asked: str) -> bool:
    asked = re.sub(_WHERE_DID_I_RE, "where", asked)
    asked = re.sub(r"\b(?:external|usb|hard|thumb|flash)\s+drive\b", "disk", asked, flags=re.IGNORECASE)
    return bool(_FILE_LOOKUP_CUE_RE.search(asked)) and not _FILE_OTHER_ACTION_RE.search(asked) and not (
        _FILE_NOT_THIS_DISK_RE.search(asked))


def _described_file_search(raw: str) -> tuple[str, tuple[str, ...], str] | None:
    """The describing words of a file the user owns, searched as one name; every check still applies."""
    if not _passes_lookup_checks(raw) or _FILE_DESCRIBED_REJECT_RE.search(raw):
        return None
    # "a picture of the eiffel tower on my mac": "a" is the user's own file when they say where it is.
    pattern = _FILE_DESCRIBED_ON_DISK_RE if _named_place(raw) or _ON_THIS_COMPUTER_RE.search(raw) else _FILE_DESCRIBED_RE
    for match in pattern.finditer(raw):
        words = [
            word for word in re.findall(r"[\w'-]+", f"{match.group('pre')} {match.group('post')}")
            if word.lower() not in _FILE_DESCRIBED_STOPWORDS and word.lower() not in _FILE_KIND_WORDS
        ]
        if not words or len(words) > 5 or not any(len(re.sub(r"[^a-z]", "", word.lower())) >= 3 for word in words):
            continue
        return (_FILE_KIND_WORDS[match.group("kind").lower()], (" ".join(words),), _named_place(raw))
    return None


def _named_file_search(raw: str) -> tuple[str, tuple[str, ...], str] | None:
    match = _FILE_NAMED_RE.search(raw)
    by_ext = None if match is not None else _FILE_EXT_SEARCH_RE.search(raw)
    if match is None and by_ext is None:
        match = (_FILE_IN_NAME_RE.search(raw) or _FILE_QUOTED_RE.search(raw) or _FILE_BARE_NAME_RE.search(raw)
                 or _FILE_ITS_CALLED_RE.search(raw))
    if match is None and by_ext is None:
        return None
    # The checks below read what the user ASKED, not the file's name: "the pdf called web design
    # brief" or "the file named read me" is still a lookup.
    found = match or by_ext
    asked = raw[: found.start("name")] + " " + raw[found.end("name"):]
    if not _passes_lookup_checks(asked):
        return None
    if by_ext is not None:
        if re.search(r"\b(?:in|inside)\s+$", raw[: by_ext.start("name")], re.IGNORECASE):
            return None  # 'search for "foo" in notes.txt' searches INSIDE a file
        return (_FILE_EXT_KINDS[by_ext.group("ext").lower()], (by_ext.group("name"),), _named_place(raw))
    kind = _FILE_KIND_WORDS[(match.groupdict().get("kind") or "file").lower()]
    between = match.groupdict().get("between") or ""
    # "my pictures folder called vacation" / "my documents folder named taxes" are folders;
    # "a picture in the Downloads folder named x" is a picture.
    if re.match(r"\s+(?:folders?|director(?:y|ies))\b", between, re.IGNORECASE) or (
        not kind and re.search(r"\b(?:folders?|director(?:y|ies))\b", between, re.IGNORECASE)
    ):
        return None
    spoken = match.group("name").strip(" .'\"-")
    # "named day4 to send to john" / "named invoice and email john" / "named day4 at google photos":
    # what follows a connector inside the name is another ask, so the turn is not a plain lookup.
    for tail in re.split(r"\s(?:to|at|then|and|is)\s", spoken, flags=re.IGNORECASE)[1:]:
        if _FILE_OTHER_ACTION_RE.search(tail) or _FILE_NOT_THIS_DISK_RE.search(tail):
            return None
    names = []
    for part in re.split(r"\s+or\s+", spoken, flags=re.IGNORECASE):
        part = part.strip(" .'\"-")
        part = re.sub(r"^(?:like|something\s+like)\s+", "", part, flags=re.IGNORECASE)
        if re.match(r"(?:in|on|at|from|inside|for|by|to|with)\b", part, flags=re.IGNORECASE):
            continue  # "a file called in French" is a question about a word, not a name
        if len(re.sub(r"[^0-9a-z]", "", part.lower())) >= 2 and part.lower() not in _FILE_NAME_FILLERS:
            names.append(part)
    if not names:
        return None
    return (kind, tuple(dict.fromkeys(names)), _named_place(raw))


# "Pull up the plumber invoice", "open the bank csv": a file asked for by the WORDS in its name,
# behind cue verbs the lookup families do not read. Measured 2026-10-29 (audit F42, PC and
# phone): "pull up the plumber invoice for me please" was answered "I can't access files" while
# the invoice sat in Downloads -- no lane claimed the shape, so the model lane said what it could
# not do. The object words are what the file's name holds; a kind word ("the bank csv") names the
# type and is not a search word.
_PRESENT_FILE_CUE_RE = re.compile(
    r"\b(?P<cue>pull\s+up|bring\s+up|show\s+me|look\s+at|open|find)\b"
    r"(?:\s+(?:the|my|that|a|an))?"
    r"(?P<obj>(?:\s+[\w.'-]+){1,5})",
    re.IGNORECASE,
)
# Words that never name a file: determiners, request scaffolding, question words. A selector
# ("the biggest file") ranks files instead of naming one, so it ends the object -- "show me the
# newest photo" then stays with the newest-of-a-kind lane that answers it.
_PRESENT_OBJECT_STOP = frozenset({
    "a", "an", "the", "my", "that", "this", "these", "those", "of", "for", "to", "please", "pls",
    "me", "you", "i", "want", "look", "at", "it", "in", "on", "from", "with", "into", "and", "or",
    "but", "by", "about", "as", "what", "which", "who", "where", "when", "how", "why", "whose",
    "biggest", "largest", "smallest", "newest", "latest", "oldest", "first", "last",
})
# A kind word in the object names the TYPE, not the file: "the bank csv" is a csv named bank.
# Values are the kind keys the resolver filters file extensions by.
_PRESENT_KIND_WORDS = {
    "pdf": "pdf", "pdfs": "pdf", "csv": "csv", "doc": "doc", "docs": "doc", "document": "doc",
    "documents": "doc", "txt": "txt", "text": "txt", "md": "md", "video": "video", "videos": "video",
    "photo": "image", "photos": "image", "picture": "image", "pictures": "image", "image": "image",
    "images": "image", "recording": "audio", "recordings": "audio", "song": "audio", "songs": "audio",
    "file": "", "files": "",
}
# An app, a site or a window opens in its own lane; it is not a file read off this disk.
# "open chrome" answered with a disk search for "chrome" would answer a question nobody asked.
_PRESENT_APP_WORDS = frozenset({
    "chrome", "safari", "firefox", "edge", "brave", "opera", "spotify", "netflix", "calendar",
    "contacts", "maps", "settings", "bluetooth", "wifi", "terminal", "calculator", "finder",
    "preview", "notes.app", "app", "apps", "application", "website", "site", "page", "link",
    "url", "tab", "window",
})
# A folder noun makes the object a folder search ("open the invoices folder"), which the
# named-folder lanes own. A project is a folder too: "open my garden planner project" binds the
# chat to that folder at the chat door (core.workspace_from_words), and a disk search for a FILE
# named "garden planner project" then answered "I couldn't find a file matching ..." under the
# notice that VOOL was now working in that very folder (train port real-app run, 2026-11-12).
_PRESENT_FOLDER_WORDS = frozenset({"folder", "folders", "directory", "directories", "dir", "project", "projects"})
# "find Tolly solana twitter" asks who someone is on a social network, not for a file named "twitter" (CI #681: once
# the X lane stopped claiming the ask with X not connected, this lane searched the disk for it). A kind word keeps the
# file reading: "pull up the twitter export csv" is a file on disk.
_PRESENT_SOCIAL_WORDS = frozenset({
    "twitter", "tweet", "tweets", "instagram", "insta", "facebook", "tiktok", "linkedin", "reddit", "mastodon", "bluesky",
})
# "open a repo session for pull request 8", "open the draft pull request": the object names a code
# repository or a pull request, which the repo tools own, not words a file's name carries. Measured
# on the v0.8 line: both were answered by a disk search ("None of the searchable local folders are
# readable right now") and the repo session was never opened.
_PRESENT_FORGE_WORDS = frozenset({"repo", "repos", "repository", "repositories", "pr", "prs"})
_PRESENT_FORGE_PHRASE_RE = re.compile(r"\b(?:pull|merge)\s+requests?\b")
# "find my phone" is not a file lookup (the loose search stands down on it too): the object names
# a device the owner owns, not words a file's name carries.
_PRESENT_DEVICE_WORDS = frozenset({
    "phone", "phones", "laptop", "laptops", "computer", "computers", "pc", "mac", "tv", "tablet", "tablets",
})
# "show me the event called School play" asks the calendar for a row, and "pull up my dentist
# appointment" or "show me the reminder about bins" ask VOOL's own lists: the object names a
# calendar or list item, not words a file's name carries, so those lanes keep it. (The calendar
# reads job's own stand-down list is this one: it also stood down on "notes", which took "pull up
# my meeting notes" from the file lane.)
_PRESENT_ORGANIZER_WORDS = frozenset({
    "event", "events", "meeting", "meetings", "appointment", "appointments", "reminder", "reminders",
    "calendar", "calendars", "schedule", "agenda", "booking", "bookings", "contact", "birthday", "birthdays",
})
# "find my notes about pollen" and "show me my notes" ask VOOL's own notes: the notes noun alone,
# with no word of a file's name beside it, is the notes store, which the notes lane reads. Named
# beside other words ("pull up my meeting notes") it is a document on the disk and stays here.
_PRESENT_NOTES_WORDS = frozenset({"note", "notes"})
# ...unless the ask also names a document: "pull up my meeting notes", "the booking confirmation pdf".
_PRESENT_DOCUMENT_WORDS = frozenset({
    "notes", "minutes", "slides", "deck", "invoice", "receipt", "ticket", "tickets", "confirmation", "invite",
})
# "find disk bloat in <folder>" asks the storage scan what takes the space; the object names the
# disk or the clutter, never words a file's name carries, so the cleanup lane keeps it.
_PRESENT_STORAGE_WORDS = frozenset({
    "disk", "disks", "drive", "drives", "ssd", "storage", "space", "bloat", "junk", "clutter", "temp", "cache",
})

# "find the root cause", "find the bug", "find out why": the object names a cause or a fault the
# person wants worked out, not words a file's name carries. Measured on the skills merge
# (2026-11-12): "the invoice total test started failing after my last change, find the root cause"
# was answered with a disk search for files named "root cause" instead of reaching the model and
# the root-cause-repair skill. Only an object made of these words alone stands down, so
# "pull up the bug report" is still a file.
_PRESENT_FAULT_WORDS = frozenset({
    "root", "cause", "causes", "bug", "bugs", "problem", "problems", "issue", "issues", "reason",
    "reasons", "culprit", "regression", "fault", "faults", "error", "errors", "mistake", "mistakes",
    "out", "why", "fix", "solution", "answer",
})

# "Is the post office open tomorrow?", "when does the bank open on monday?", "what's open late
# tonight?": "open" said OF a place, with the place in front of the word and the time after it.
# Measured 2026-11-12 on the v0.8 candidate (red team R3-08 rerun, Web lookups off): "is the post
# office open tomorrow?" was answered with a disk search for a file named "tomorrow". A file is
# opened BY the person or by VOOL ("open the plumber invoice", "can you open the bank csv", "is
# there a way to open it"), so an "open" whose subject is anything else is not this lane's cue.
_OPEN_AUXILIARY_RE = re.compile(
    r"\b(?:is|are|was|were|isn't|aren't|wasn't|weren't|be|been|being|stay|stays|stayed|remain|remains|remained|"
    r"do|does|did|don't|doesn't|didn't|will|won't|would|wouldn't|can|can't|could|couldn't|should|shall|might|"
    r"may|must)(?![\w'’])",
    re.IGNORECASE,
)
_OPEN_COPULAS = frozenset({
    "is", "are", "was", "were", "isn't", "aren't", "wasn't", "weren't", "be", "been", "being",
    "stay", "stays", "stayed", "remain", "remains", "remained",
})
# "what's open", "the bank's open", "they're open" -- but "let's open the invoice" is the person's.
_OPEN_CONTRACTED_COPULA_RE = re.compile(
    r"(?:(?<!\blet)['’](?:s|re)|\b(?:whats|thats|wheres|everythings|theyre))\s*$", re.IGNORECASE
)
# Words that make the person or VOOL the one opening, or put "open" in a request of its own.
_OPENER_WORDS = frozenset({
    "you", "u", "ya", "yourself", "i", "we", "me", "us", "vool", "to", "please", "pls", "if", "and", "then", "so",
})


def _open_is_said_of_something_else(before: str) -> bool:
    """Whether the "open" right after ``before`` is said of a place or thing, not done to a file.

    The nearest auxiliary in the clause decides: "is the post office open", "when does the bank
    open" and "will the museum open" put another subject between it and "open"; "can you open",
    "is there a way to open" and "you can open" leave the opening to the person or VOOL.
    """
    clause = re.split(r"[.?!;,:]", before)[-1]
    if _OPEN_CONTRACTED_COPULA_RE.search(clause):
        return True
    auxiliaries = list(_OPEN_AUXILIARY_RE.finditer(clause))
    if not auxiliaries:
        return False
    nearest = auxiliaries[-1]
    between = [word.strip("'\"’").lower() for word in clause[nearest.end():].split()]
    if not between:
        return nearest.group(0).lower() in _OPEN_COPULAS  # "the bank is open", never "you can open"
    return not any(word in _OPENER_WORDS for word in between)


def _contracted(word: str) -> str:
    """The word a contraction or its apostrophe-less spelling stands on: "what's" and "whats" read "what"."""
    for tail in ("'s", "’s", "'re", "’re"):
        if word.endswith(tail):
            return word[: -len(tail)]
    return word[:-1] if word in {"whats", "wheres", "whos", "hows"} else word


class PresentFileAsk(NamedTuple):
    """A file asked for by the words of its name: "pull up the plumber invoice"."""

    kind: str  # "", image, video, pdf, audio, csv, doc, txt or md -- a kind word from the ask
    words: tuple[str, ...]  # 1-4 lowercase words the file's name must contain
    place: str  # "Desktop"/"Downloads"/"Documents"/"Pictures" when the ask names one, else ""
    # Whether the ask itself says it wants a file: a kind or document word ("the bank csv", "the
    # plumber invoice"), a name with an extension, or a folder to look in. Without one, the words
    # may as well name a calendar slot, an email thread or a report ("look at thursday morning",
    # "open the estimate thread"), so a search that finds nothing is not this lane's answer to give.
    named_as_file: bool = False


_PRESENT_MAIL_HEAD_WORDS = frozenset({"thread", "threads", "email", "emails", "mail", "message", "messages", "conversation"})


def machine_present_file_intent(text: str) -> PresentFileAsk | None:
    """``(kind, words, place)`` for "pull up / open / show me / bring up / find <words>", else ``None``.

    The object is 1-4 words the file's name holds, with an optional kind word ("the bank csv")
    and an optional trailing place ("in my downloads"). Another action on the file in the rest of
    the sentence (send, read, delete...), a mutating verb, an app or site instead of a file, or a
    folder noun all stand down -- those keep their own lanes. So does "open" said of a place ("is
    the post office open tomorrow?"), and a public fact that changes ("find the cheapest flights to
    oslo next week"): that is the web's to answer (`core.online_asks`, the one reading the clean
    loop, the web seating and the web-off note share), never a disk search for "cheapest flights".
    """
    raw = " ".join(str(text or "").split())
    if not raw or _MACHINE_DIAG_WRITE_RE.search(raw.lower()) or _FILE_NOT_THIS_DISK_RE.search(raw):
        return None
    from core.online_asks import asks_for_online_facts

    if asks_for_online_facts(raw):
        return None
    match = next(
        (
            found
            for found in _PRESENT_FILE_CUE_RE.finditer(raw)
            if found.group("cue").lower() != "open" or not _open_is_said_of_something_else(raw[: found.start()])
        ),
        None,
    )
    if match is None:
        return None
    kept: list[str] = []
    offset = match.start("obj")
    for token in match.group("obj").split():
        word = token.strip(" .'\"-").lower()
        # "what's in plan.py" opens with a question word too: a contraction reads as its word.
        if not word or word in _PRESENT_OBJECT_STOP or _contracted(word) in _PRESENT_OBJECT_STOP:
            break
        kept.append(word)
        offset = raw.find(token, offset) + len(token)
    if not kept:
        return None  # "show me what you found" names nothing to search for
    if all(word in _PRESENT_FAULT_WORDS for word in kept):
        return None  # "find the root cause" asks for a diagnosis, not a file
    if all(word in _PRESENT_NOTES_WORDS for word in kept):
        return None  # "find my notes about pollen" searches the notes store, not a file named notes
    if any(word in _PRESENT_APP_WORDS or word in _PRESENT_FOLDER_WORDS or word in _PRESENT_DEVICE_WORDS
           or word in _PRESENT_STORAGE_WORDS or word in _PRESENT_FORGE_WORDS for word in kept):
        return None
    if _PRESENT_FORGE_PHRASE_RE.search(" ".join(kept)):
        return None
    if kept[-1] in _PRESENT_MAIL_HEAD_WORDS:
        # "open that invoice thread and tell me what it says": the thing asked for is a mail
        # conversation, whatever document word describes it. Measured on the v0.8 line (CI #681):
        # the served mailbox journey got a disk search for "invoice thread" and never opened it.
        return None
    names_a_document = any(word in _PRESENT_KIND_WORDS or word in _PRESENT_DOCUMENT_WORDS for word in kept)
    if not names_a_document and any(word in _PRESENT_ORGANIZER_WORDS or word in _PRESENT_SOCIAL_WORDS for word in kept):
        return None
    rest = raw[: match.start()] + raw[match.end("cue"): match.start("obj")] + raw[offset:]
    if _FILE_OTHER_ACTION_RE.search(rest):
        return None  # "open the invoice and send it" is a send, not a lookup
    kind = ""
    words: list[str] = []
    for word in kept:
        if word in _PRESENT_KIND_WORDS:
            kind = kind or _PRESENT_KIND_WORDS[word]
            continue
        words.extend(part for part in re.findall(r"[0-9a-z]+", word) if len(part) >= 3)
    if not words:
        return None  # "show me the biggest file" ranks files; it does not name one
    place = _named_place(raw[offset:])
    has_extension = any(re.search(r"[0-9a-z]\.[a-z][0-9a-z]{1,4}$", word) for word in kept)
    return PresentFileAsk(
        kind, tuple(dict.fromkeys(words))[:4], place, bool(names_a_document or has_extension or place)
    )


# "Which of my videos is the biggest, the trailer or the school play?": a size COMPARE of files
# named by their words, or the biggest of a whole kind. Measured 2026-10-29 (audit F27): the ask
# was answered "Could you tell me where your videos are stored?" -- nothing read the
# alternatives, and the largest-files scan cannot filter by words or kind. A ranking word outside
# the size family ("the scariest") is not a compare, and a place-scoped "biggest file in my
# downloads" keeps the largest-files lane that already answers it.
_COMPARE_KIND_WORDS = {
    "video": "video", "videos": "video", "photo": "image", "photos": "image", "picture": "image",
    "pictures": "image", "image": "image", "images": "image", "pdf": "pdf", "pdfs": "pdf",
    "song": "audio", "songs": "audio", "recording": "audio", "recordings": "audio",
    "file": "", "files": "", "document": "doc", "documents": "doc", "doc": "doc", "docs": "doc",
}
_COMPARE_KIND_ALT = "|".join(sorted(_COMPARE_KIND_WORDS, key=len, reverse=True))
_COMPARE_WHICH_RE = re.compile(
    r"\bwhich\s+(?:of\s+(?:my|the)\s+(?P<knoun>" + _COMPARE_KIND_ALT + r")\s+)?is\s+(?:the\s+)?"
    # A dot inside a name ("school_play.mp4") belongs to the alternative; a dot that ends the
    # sentence does not.
    r"(?:biggest|largest|bigger|larger)\s*[,:]?\s*(?P<alts>(?:[^?!.]|\.(?=[0-9a-z]))+)",
    re.IGNORECASE,
)
_COMPARE_OF_MINE_RE = re.compile(
    r"\b(?:the\s+)?(?:biggest|largest)(?:\s+one)?\s+(?:of|among|out\s+of)\s+(?:my|the)\s+"
    r"(?P<knoun>" + _COMPARE_KIND_ALT + r")\b",
    re.IGNORECASE,
)
_COMPARE_MY_RE = re.compile(
    r"\bmy\s+(?:biggest|largest)\s+(?P<knoun>" + _COMPARE_KIND_ALT + r")\b",
    re.IGNORECASE,
)
_COMPARE_ALT_SPLIT_RE = re.compile(r"\s+(?:or|and|vs\.?|versus)\s+", re.IGNORECASE)
_COMPARE_ALT_STOP = frozenset({"the", "a", "an", "my", "one", "ones", "please", "pls"})
# A compare with no "of my <kind>s" is about FILES only when its words say so. Measured
# 2026-11-12 in the real app on the v0.8 head (auto model selection run 1): "Which is bigger, a
# kilometre or a mile? One sentence." was answered "I couldn't find a file called 'kilometre' or
# 'mile' in your files" -- every "which is bigger, A or B" was read as a question about files.
# The words that say files: a file name with its extension, a file-only word (file, pdf, doc),
# "my" before a kind word ("my school play video"), or a folder of this computer ("in my
# Downloads", "on my laptop"). "a desktop or a laptop" names no folder; "my car or my house"
# names no file.
_COMPARE_FILE_EXTENSIONS = (
    "mp4|mov|m4v|avi|mkv|webm|jpg|jpeg|png|heic|heif|gif|webp|tif|tiff|bmp|pdf|mp3|m4a|wav|aac|"
    "flac|aiff|csv|txt|md|doc|docx|xls|xlsx|ppt|pptx|key|pages|numbers|zip|dmg|pkg|iso|json|xml|"
    "html|epub|psd|svg|rar|7z|gz|tar"
)
_COMPARE_SAYS_FILES_RE = re.compile(
    r"\b[0-9a-z][\w\-]*\.(?:" + _COMPARE_FILE_EXTENSIONS + r")\b"
    r"|\b(?:files?|pdfs?|docs?|" + _COMPARE_FILE_EXTENSIONS + r")\b"
    r"|\bmy\s+(?:[0-9a-z'\-]+\s+){0,3}(?:" + _COMPARE_KIND_ALT + r")\b"
    r"|\b(?:in|on|from|inside)\s+(?:my|the|this)\s+(?:downloads|desktop|documents|pictures|movies|music)\b"
    r"|\b(?:in|on|from)\s+(?:my|this)\s+(?:computer|mac|pc|laptop|disk|drive)\b",
    re.IGNORECASE,
)


class CompareAsk(NamedTuple):
    """A size compare: named alternatives, or the biggest of a kind (``names`` empty)."""

    kind: str  # "", video, image, pdf, audio or doc -- the kind noun from the ask
    names: tuple[tuple[str, ...], ...]  # 2+ alternatives of 1-3 words; () for "biggest of my <kind>s"
    place: str  # "Desktop"/"Downloads"/"Documents"/"Pictures" when the ask names one, else ""
    # False for a bare "which is bigger, A or B" whose words name no file: it is a file compare
    # only right after the chat showed a file it names (the caller decides that), else a
    # general question for the answering model.
    says_files: bool = True


def machine_named_compare_intent(text: str) -> CompareAsk | None:
    """``(kind, names, place)`` for a biggest/largest compare, else ``None``.

    "which of my videos is the biggest, the trailer or the school play" carries its alternatives;
    "whats the biggest of my videos" and "my biggest video" ask for the largest of a kind. A
    place-scoped ask with neither alternatives nor "of my <kind>" ("whats the biggest file in my
    downloads?") is the largest-files scan's, so it returns None here.
    """
    raw = " ".join(str(text or "").split())
    if not raw or _MACHINE_DIAG_WRITE_RE.search(raw.lower()):
        return None
    which = _COMPARE_WHICH_RE.search(raw)
    if which is not None:
        names = []
        kinds: set[str] = set()
        for part in _COMPARE_ALT_SPLIT_RE.split(which.group("alts")):
            words = [
                word for word in re.findall(r"[0-9a-z]+", part.lower().replace("'", ""))
                if word not in _COMPARE_ALT_STOP and len(word) >= 3
            ]
            # "my school play video": the kind word says which files, it is not in the name.
            named = [word for word in words if word not in _COMPARE_KIND_WORDS]
            if named and len(named) < len(words):
                kinds.update(_COMPARE_KIND_WORDS[word] for word in words if word in _COMPARE_KIND_WORDS)
                words = named
            if words:
                names.append(tuple(dict.fromkeys(words[:3])))
        if len(names) < 2:
            return None  # "which of my videos is the biggest" is a ranking, not a compare
        # The kind noun is not a place ("of my documents" is a kind, not the Documents folder),
        # so the place is read from the rest of the sentence.
        place = _named_place(raw[: which.start("knoun")] + " " + raw[which.end("knoun"):]) \
            if which.group("knoun") else _named_place(raw)
        kind = _COMPARE_KIND_WORDS.get(str(which.group("knoun") or "").lower(), "")
        if not which.group("knoun") and len(kinds) == 1:
            kind = next(iter(kinds))
        return CompareAsk(
            kind,
            tuple(names),
            place,
            bool(which.group("knoun")) or bool(_COMPARE_SAYS_FILES_RE.search(raw)),
        )
    whole = _COMPARE_OF_MINE_RE.search(raw)
    if whole is not None:
        place = _named_place(raw[: whole.start("knoun")] + " " + raw[whole.end("knoun"):])
        return CompareAsk(
            _COMPARE_KIND_WORDS.get(str(whole.group("knoun") or "").lower(), ""), (), place
        )
    mine = _COMPARE_MY_RE.search(raw)
    if mine is not None:
        # "what's my biggest video?" names no place; the resolver reads every allowed root.
        return CompareAsk(_COMPARE_KIND_WORDS.get(str(mine.group("knoun") or "").lower(), ""), (), "")
    return None


# "Is that invoice from this month?" right after a file was named: a question about the FILE's
# date. Measured 2026-10-29 (audit F46): the follow-up was refused as needing current
# information while the changed date sat on the file. The words re-name the file the reply just
# showed; () means the file itself (that / it / the one). Future words (tomorrow, next month)
# are not file dates, and neither is an ask about somewhere that is not this disk.
_FILE_DATE_PERIOD = r"(?P<period>this\s+month|this\s+week|this\s+year|today|yesterday)"
_FILE_DATE_FROM_RE = re.compile(
    r"\bis\s+(?P<det>that|this|the|those|these|my|it)\s*(?P<name>[\w'\- ]*?)\s*from\s+" + _FILE_DATE_PERIOD + r"\b",
    re.IGNORECASE,
)
_FILE_DATE_WHEN_RE = re.compile(
    r"\bwhen\s+did\s+i\s+(?:get|save|download|receive|grab|put\s+down)\s+"
    r"(?:(?:the|that|my|this)\s+)?(?P<name>[\w'\-]+(?:\s+[\w'\-]+){0,3}?)"
    r"(?:\s+one)?\s*(?:please|pls|again)?\s*[?.!]*$",
    re.IGNORECASE,
)
_FILE_DATE_BARE_RE = re.compile(
    r"\b(?:what\s+date|which\s+day|when)\s+(?:was|is|did)\s+(?:that|it)\b"
    r"|\bhow\s+old\s+is\s+(?:that|it|this\s+file)\b",
    re.IGNORECASE,
)
_FILE_DATE_FUTURE_RE = re.compile(r"\b(?:tomorrow|next\s+(?:week|month|year))\b", re.IGNORECASE)
_FILE_DATE_STOP = frozenset({
    "a", "an", "the", "my", "that", "this", "these", "those", "it", "its", "one", "ones", "please",
    "pls", "of", "from", "in", "on", "at", "for", "to", "i", "me", "you",
})


class FileDateQuestion(NamedTuple):
    """A date question about a file the conversation just named."""

    words: tuple[str, ...]  # content words naming the file; () when the ask says only that/it/one
    period: str  # "this month"/"this week"/"this year"/"today"/"yesterday", or "" for a bare when-did ask


def _file_date_name_words(name: str) -> tuple[str, ...]:
    """The content words of a file's name; determiners, kind words and scaffolding are not name words."""
    words = [
        word for word in re.findall(r"[0-9a-z]+", str(name or "").lower().replace("'", ""))
        if word not in _FILE_DATE_STOP and word not in _PRESENT_KIND_WORDS and len(word) >= 3
    ]
    return tuple(dict.fromkeys(words))[:4]


def machine_file_date_question(text: str) -> FileDateQuestion | None:
    """``(words, period)`` for a file-date ask, else ``None``.

    "is that invoice from this month?", "when did i get the invoice one?", "what date was that?"
    and "how old is that". The answer comes from the file the previous reply named (its changed
    date, or a date written inside it); this reader only says WHICH file and WHICH period.
    """
    raw = " ".join(str(text or "").split())
    if not raw or _FILE_NOT_THIS_DISK_RE.search(raw) or _FILE_DATE_FUTURE_RE.search(raw):
        return None
    from_ask = _FILE_DATE_FROM_RE.search(raw)
    if from_ask is not None:
        return FileDateQuestion(_file_date_name_words(from_ask.group("name")),
                                " ".join(from_ask.group("period").lower().split()))
    when = _FILE_DATE_WHEN_RE.search(raw)
    if when is not None:
        return FileDateQuestion(_file_date_name_words(when.group("name")), "")
    if _FILE_DATE_BARE_RE.search(raw):
        return FileDateQuestion((), "")
    return None


# "all the pictures in the Downloads folder, up to two days old": a KIND of file in a folder (or in
# all three of Desktop, Downloads and Documents), optionally by age, size and order. Measured on a
# phone 2026-10-27: nothing owned this shape, so find_folder walked the whole disk for a folder
# named "all pictures in downloads"; "what files did I change today" was answered "Web lookups are
# off"; "find all mp3 files" and "how many pictures are in my downloads" waited for a model.
_KIND_WORDS = {
    "pictures": "image", "picture": "image", "photos": "image", "photo": "image", "images": "image",
    "image": "image", "pics": "image", "pic": "image", "screenshots": "image", "screenshot": "image",
    "pdfs": "pdf", "pdf files": "pdf", "pdf file": "pdf", "pdf": "pdf", "videos": "video", "video": "video",
    "movies": "video", "movie": "video", "clips": "video", "recordings": "audio", "recording": "audio",
    "songs": "audio", "song": "audio", "music files": "audio", "music": "audio", "files": "", "file": "",
    "documents": "document", "document": "document", "docs": "document",
}
_KIND_EXTENSIONS = (
    "mp3", "m4a", "wav", "jpeg", "jpg", "png", "heic", "gif", "docx", "doc", "xlsx", "xls", "pptx", "csv", "txt",
    "mov", "mp4", "zip", "dmg",
)
_KIND_PATTERN = (
    r"(?:(?P<ext>" + "|".join(_KIND_EXTENSIONS) + r")(?:s|\s+(?:files?|photos?|pictures?|images?|videos?|songs?))?"
    r"|(?P<word>" + "|".join(re.escape(word) for word in sorted(_KIND_WORDS, key=len, reverse=True)) + r"))"
)
_PLACE_PATTERN = r"(?:the\s+|my\s+)?(?P<place>downloads|desktop|documents|pictures)\b"
_COMPUTER_PATTERN = r"(?:my|this|the)\s+(?:computer|mac|macbook|imac|pc|laptop|machine|disk|drive)\b"
_LISTING_SHAPES = (
    # "the pictures in my Downloads", "videos on the desktop"
    re.compile(r"\b" + _KIND_PATTERN + r"\b(?:\s+[\w.]+){0,4}?\s+(?:in|from|on|inside|under)\s+" + _PLACE_PATTERN, re.IGNORECASE),
    # "did i save any photos to downloads recently" (audit 2026-10-27)
    re.compile(
        r"\b(?:did|have)\s+i\s+(?:just\s+|recently\s+)?(?P<verb>save|saved|put|download|downloaded)\s+(?:any\s+|some\s+)?"
        + _KIND_PATTERN + r"\s+(?:to|in|into|on)\s+" + _PLACE_PATTERN,
        re.IGNORECASE,
    ),
    # "what pictures did I download today", "files I changed this week"
    re.compile(
        r"\b" + _KIND_PATTERN + r"\s+(?:that\s+)?(?:did\s+i|i(?:'ve|\s+have)?|have\s+i)\s+(?:just\s+|recently\s+)?"
        r"(?P<verb>download|change|modif(?:y|ied)|edit|save|create|make|made|work(?:ed)?\s+on)(?:e?d)?\b",
        re.IGNORECASE,
    ),
    # "show me videos on my computer"
    re.compile(r"\b" + _KIND_PATTERN + r"\b\s+(?:on|in)\s+" + _COMPUTER_PATTERN, re.IGNORECASE),
    # "find all mp3 files", "list my music files"
    re.compile(r"\b(?:all|every|my)\s+(?:the\s+|of\s+my\s+|my\s+)?" + _KIND_PATTERN + r"\b", re.IGNORECASE),
    # "what did I download recently"
    re.compile(r"\bwhat\s+(?:have\s+i|did\s+i|i(?:'ve)?)\s+(?:just\s+|recently\s+)?(?P<verb>download)(?:ed)?\b", re.IGNORECASE),
    # "sort my downloads by size"
    re.compile(r"\b(?:sort|order)\s+" + _PLACE_PATTERN + r"(?:\s+folder)?\s+by\s+(?P<by>size|date|age|time)\b", re.IGNORECASE),
    # "in my Pictures folder, anything from the last few days only?" (phone audit 2026-10-29)
    re.compile(
        r"\b(?:in|inside|on)\s+" + _PLACE_PATTERN + r"(?:\s+folder)?[\s,]+(?:is\s+there\s+|got\s+)?(?:anything|any\s+files)\b",
        re.IGNORECASE,
    ),
    # "anything new in my downloads from today?"
    re.compile(
        r"\b(?:anything|any\s+files)\s+(?:new\s+|recent\s+)?(?:in|inside|on)\s+" + _PLACE_PATTERN, re.IGNORECASE,
    ),
    # "i took some screenshots last week i think, where are they?" (phone audit 2026-10-29): a listing only
    # when "where are they" follows, see _WHERE_ARE_THEY_RE.
    re.compile(
        r"\bi\s+(?:just\s+|recently\s+)?(?P<verb>took|made|saved|grabbed|downloaded)\s+"
        r"(?:some\s+|a\s+few\s+|a\s+couple(?:\s+of)?\s+|a\s+bunch\s+of\s+|loads\s+of\s+|\d+\s+)?" + _KIND_PATTERN + r"\b",
        re.IGNORECASE,
    ),
)
# Shapes that are a listing ask by themselves, with no "find"/"show" cue before them.
_SELF_CUED_LISTING_SHAPES = _LISTING_SHAPES[-3:]
# "...where are they", "...can you find them": what turns "i took some screenshots" into a listing.
_WHERE_ARE_THEY_RE = re.compile(
    r"\bwhere\s+(?:are|did|have|do)\s+(?:they|those|these|it|i\s+(?:put|save|keep)\s+(?:them|those|it))\b"
    r"|\b(?:find|locate|show\s+me)\s+(?:them|those|these)\b",
    re.IGNORECASE,
)
_WHERE_ARE_THEY_CLAUSE_RE = re.compile(
    r"^(?:so\s+|but\s+)?(?:(?:can|could)\s+you\s+)?(?:" + _WHERE_ARE_THEY_RE.pattern + r")(?:\s+\w+){0,3}?(?:\s+please)?$",
    re.IGNORECASE,
)
_KIND_LISTING_CUE_RE = re.compile(
    r"\b(?:find|show|list|give|get|fetch|grab|see|what|which|any|are\s+there|do\s+i\s+have|look|how\s+many|count|"
    r"where\s+are|sort|order)\b",
    re.IGNORECASE,
)
_SUPERLATIVE_RE = re.compile(
    r"\b(?P<rank>newest|latest|most\s+recent|last|oldest|biggest|largest)\s+(?:\w+\s+)?" + _KIND_PATTERN + r"\b",
    re.IGNORECASE,
)
_SIZE_FILTER_RE = re.compile(
    r"\b(?:bigger|larger|over|more|above|greater)\s+(?:than\s+)?(?P<size>\d+(?:\.\d+)?)\s*(?P<unit>kb|mb|gb)\b", re.IGNORECASE
)
_AGE_NUMBERS = {"a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7,
                "ten": 10, "fourteen": 14, "thirty": 30, "few": 3, "couple": 2, "couple of": 2}
_AGE_RE = re.compile(
    r"\b(?:up\s+to|within|from|in|of|over|for)?\s*(?:the\s+)?(?:last|past)?\s*"
    r"(?P<count>\d{1,3}|a|an|one|two|three|four|five|six|seven|ten|fourteen|thirty|few|couple(?:\s+of)?)\s+"
    r"(?P<unit>hours?|days?|weeks?)\b(?:\s+old)?",
    re.IGNORECASE,
)
_AGE_WORDS_RE = re.compile(r"\b(?:today|yesterday|recently|recent|lately|(?:last|past|this)\s+(?:day|week|month))\b", re.IGNORECASE)


class KindListing(NamedTuple):
    """What a kind listing asks for. ``place`` ``""`` means Desktop, Downloads and Documents."""

    kind: str
    place: str
    max_age_days: float | None
    order: str = "newest"
    limit: int | None = None
    min_bytes: int | None = None
    #: A word the file name must hold: "the newest screenshot" is a screenshot, not the newest picture of any
    #: kind (measured 2026-10-28: a cat photo would have answered for it).
    name_contains: str = ""


def _listing_match(text: str) -> re.Match[str] | None:
    # "in my Pictures folder, anything ..." first: "my Pictures folder" alone reads as a folder.
    shapes = (*_LISTING_SHAPES[-3:-1], *_LISTING_SHAPES)
    return next((match for shape in shapes if (match := shape.search(text)) is not None), None)


def _kind_of(match: re.Match[str]) -> str:
    groups = match.groupdict()
    if groups.get("ext"):
        ext = groups["ext"].lower()
        return ".jpg" if ext == "jpeg" else f".{ext}"
    return _KIND_WORDS.get(str(groups.get("word") or "").lower(), "")


def _age_days(text: str) -> float | None:
    age = _AGE_RE.search(text)
    lowered = text.lower()
    if age is not None:
        count = age.group("count").lower()
        number = float(_AGE_NUMBERS.get(count, 0) or (int(count) if count.isdigit() else 0))
        unit = age.group("unit").lower()
        if number > 0:
            return number / 24 if unit.startswith("hour") else number * 7 if unit.startswith("week") else number
    if (single := re.search(r"\b(?:last|past|this)\s+(day|week|month)\b", lowered)) is not None:
        return {"day": 1.0, "week": 7.0, "month": 31.0}[single.group(1)]
    if re.search(r"\btoday\b", lowered):
        return 1.0
    if re.search(r"\byesterday\b", lowered):
        return 2.0
    if re.search(r"\b(?:recently|recent|lately)\b", lowered):
        return 7.0
    return None


_COUNT_NUMBERS = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
    "eleven": 11, "twelve": 12, "fifteen": 15, "twenty": 20, "a dozen": 12, "dozen": 12, "a couple of": 2,
    "a couple": 2, "couple of": 2, "couple": 2, "a few": 3, "few": 3,
}
_COUNT_WORD = r"(?:\d{1,3}|" + "|".join(re.escape(w) for w in sorted(_COUNT_NUMBERS, key=len, reverse=True)) + r")"
_COUNT_RANK = r"(?:latest|newest|most\s+recent|recent|top|first)"
#: "the 10 latest", "latest 10", "ten newest", "top three", "the first 5": how many of a newest-first list. Never
#: an age: "the last 10 days" is _AGE_RE's, so a count followed by a time unit is not a count.
_COUNT_RE = re.compile(
    r"\b(?:" + _COUNT_RANK + r"\s+(?P<after>" + _COUNT_WORD + r")|(?P<before>" + _COUNT_WORD + r")(?:\s+of)?(?:\s+the)?\s+" + _COUNT_RANK + r")\b"
    r"(?!\s+(?:hours?|days?|weeks?|months?|years?|minutes?)\b)",
    re.IGNORECASE,
)


def newest_count(text: str) -> int | None:
    """How many newest items the words ask for ("the latest 3 pdfs" -> 3, "ten newest" -> 10), else ``None``."""
    match = _COUNT_RE.search(" ".join(str(text or "").split()))
    if match is None:
        return None
    word = (match.group("after") or match.group("before") or "").lower()
    word = " ".join(word.split())
    number = int(word) if word.isdigit() else _COUNT_NUMBERS.get(word, 0)
    return number if number > 0 else None


def machine_kind_listing_ask(text: str) -> KindListing | None:
    """A listing of one KIND of file ("the pictures in my Downloads from the last 2 days"), else ``None``.

    ``kind`` is image/pdf/video/audio/document, a ``.ext`` the user named, or ``""`` (any file).
    A file asked for BY NAME is machine_file_search_intent's; another action on the files (copy,
    send, delete...) is not a listing; "biggest file" stays with the largest-files scan.
    """
    raw = " ".join(str(text or "").split())
    if not raw or re.search(r"\b(?:named|called|titled)\b", raw, re.IGNORECASE):
        return None
    match = _listing_match(raw)
    if match is None:
        return None
    if match.re is _LISTING_SHAPES[-1]:
        if not _WHERE_ARE_THEY_RE.search(raw[match.end():]):
            return None  # "i took some photos, what should i call the album" is not a listing
    elif match.re not in _SELF_CUED_LISTING_SHAPES and not _KIND_LISTING_CUE_RE.search(raw[: match.start()] or raw):
        return None
    # The verb that makes it a listing ("files I EDITED today") is not an action on the files.
    checked = (raw[: match.start("verb")] + raw[match.end("verb"):]) if match.groupdict().get("verb") else raw
    if _MACHINE_DIAG_WRITE_RE.search(checked.lower()) or _FILE_OTHER_ACTION_RE.search(checked) or _FILE_NOT_THIS_DISK_RE.search(checked):
        return None
    groups = match.groupdict()
    kind_end = match.end("ext") if groups.get("ext") else match.end("word") if groups.get("word") else -1
    if kind_end >= 0 and re.match(r"\s+(?:folders?|director(?:y|ies)|dirs?)\b", raw[kind_end:], re.IGNORECASE):
        return None  # "find my pictures folder" is a folder
    if match.re is _LISTING_SHAPES[3] and str(groups.get("word") or "").lower() in ("documents", "docs"):
        return None  # "what's in my documents" is the Documents folder
    verb = str(groups.get("verb") or "").lower()
    place = str(groups.get("place") or "").capitalize()
    if not place and verb.startswith("download"):
        place = "Downloads"
    kind = _kind_of(match) if (groups.get("ext") or groups.get("word")) else ""
    order, limit = "newest", None
    if groups.get("by"):
        order = "largest" if groups["by"].lower() == "size" else "newest"
    superlative = _SUPERLATIVE_RE.search(raw)
    if superlative is not None:
        word = superlative.group("rank").lower()
        if word in ("biggest", "largest"):
            return None  # machine.find_largest measures sizes
        order = "oldest" if word == "oldest" else "newest"
        limit = None if superlative.group(0).split()[-1].lower().endswith("s") else 1  # "the newest file"
    counted = newest_count(raw)
    if counted is not None and order == "newest":
        # "the 10 latest pictures", "latest 3 pdfs": that many, newest first (sls's Telegram ask, 2026-11-27).
        limit = counted
    min_bytes = None
    if (size := _SIZE_FILTER_RE.search(raw)) is not None:
        min_bytes = int(float(size.group("size")) * {"kb": 1024, "mb": 1024**2, "gb": 1024**3}[size.group("unit").lower()])
    word = str(groups.get("word") or "").lower()
    listing = KindListing(kind, place, _age_days(raw), order, limit, min_bytes,
                          "screenshot" if word.startswith("screenshot") else "")
    if not kind and listing[2:6] == (None, "newest", None, None) and not groups.get("by"):
        # Plain "files" with nothing to filter by: "what are the folders and files on my desktop"
        # is the folder listing's, and "can you see my files?" asks what VOOL can do.
        return None
    return listing


_LISTING_CLAUSE_SPLIT_RE = re.compile(r"[.!?;]+\s*|,\s*(?:and\s+)?(?:then\s+)?|\s+and\s+(?:then\s+)?", re.IGNORECASE)
_AGE_FILLER_RE = re.compile(
    r"\b(?:please|pls|only|just|old|ones?|that\s+are|which\s+are|are|newer\s+than|not\s+older\s+than|"
    r"no\s+older\s+than|recent|from|the|of|at\s+most|at\s+the\s+most|max(?:imum)?|tops|or\s+(?:less|newer|younger))\b",
    re.IGNORECASE,
)
_RESULTS_CLAUSE_RE = re.compile(
    r"^(?:please\s+)?(?:fetch|show|give|list|get|bring)\s+(?:me\s+)?(?:all\s+)?(?:the\s+)?"
    r"(?:results?|them|those|the\s+list|list|it)(?:\s+(?:please|here|to\s+me))?$",
    re.IGNORECASE,
)
_PICK_LATER_CLAUSE_RE = re.compile(
    r"^(?:then\s+)?(?:i\s+will|i'll|i\s+can|i\s+want\s+to)\s+(?:tell|let\s+you\s+know|pick|choose|say)\b",
    re.IGNORECASE,
)


def machine_kind_listing_covers_turn(text: str) -> bool:
    """True when the kind listing IS the whole message, so it may answer before the conductor.

    "Find me all the pictures in the Downloads folder on my Mac, up to two days old and fetch me
    the results. I will tell you which one I need" is ONE ask. Planned by the conductor it was cut
    at the comma: the listing ran without its age and "up to two days old and fetch me the results"
    was refused as a part nothing could answer. Every clause here must be the listing itself, its
    age, a "show me the results", or the user saying they will pick one later; anything else keeps
    the turn on the conductor.
    """
    raw = " ".join(str(text or "").split())
    if machine_kind_listing_ask(raw) is None:
        return False
    listing_seen = False
    whole = _listing_match(raw)
    if whole is not None and "," in whole.group(0):
        # "in my Pictures folder, anything from ..." is one listing across its comma.
        raw = raw[: whole.start()] + " _listing_ " + raw[whole.end():]
    for clause in _LISTING_CLAUSE_SPLIT_RE.split(raw):
        clause = clause.strip(" ,")
        if not clause:
            continue
        if ("_listing_" in clause or _listing_match(clause)) and not listing_seen:
            listing_seen = True
            continue
        if _RESULTS_CLAUSE_RE.match(clause) or _PICK_LATER_CLAUSE_RE.match(clause) or _WHERE_ARE_THEY_CLAUSE_RE.match(clause):
            continue
        if _AGE_RE.search(clause) or _AGE_WORDS_RE.search(clause):
            rest = _AGE_WORDS_RE.sub(" ", _AGE_RE.sub(" ", clause))
            if not _AGE_FILLER_RE.sub(" ", rest).strip(" ,"):
                continue
        return False
    return listing_seen


#: The most files one ask sends to a phone or chat app at once.
SEND_MANY_MAX = 10


class SendToPhone(NamedTuple):
    """A file to send to the owner's phone: a direct path, a named-file search, or the newest of a kind."""

    path: str = ""
    search: tuple[str, tuple[str, ...], str] | None = None
    listing: KindListing | None = None


_SEND_LEAD_RE = re.compile(
    r"^\s*(?:(?:please|pls|hey|ok|okay|can\s+you|could\s+you|would\s+you|vool)[\s,]+)*"
    r"(?P<verb>send|get|fetch|grab|take|download|pull|give|move|copy|put|transfer|share|forward|bring|text|airdrop)\s+(?P<me>me\s+)?",
    re.I,
)
_TO_PHONE_RE = re.compile(
    r"[\s,]*\b(?:to|onto|on|over\s+to|into)\s+(?:my|the|this)\s+(?:phone|iphone|android|mobile|cell(?:\s*phone)?|smartphone)\b",
    re.I,
)
_SEND_TAIL_RE = re.compile(r"[\s,.!?]*(?:please|pls|thanks|thank\s+you|now|asap)?[\s,.!?]*$", re.I)
_SEND_PATH_RE = re.compile(r"^(?:~|/)[^\s]*$")
_CHECK_PLACE_THEN_SEND_RE = re.compile(
    r"^\s*(?:(?:please|pls|hey|ok|okay|can\s+you|could\s+you|would\s+you|vool)[\s,]+)*"
    r"(?:check|look\s+(?:in|at|into)|open|go\s+(?:to|into))\s+(?:the\s+|my\s+)?"
    r"(?P<place>downloads|desktop|documents|pictures|photos|movies|music)(?:\s+folder)?\s*,?\s+and\s+(?:then\s+)?"
    r"(?P<ask>(?:send|get|fetch|grab|download|pull|give|bring|forward)\s+me\s+(?:the\s+|my\s+)?\S+(?:\s+\S+)??\s+\S+?)"
    r"\s+(?:from|in|out\s+of)\s+(?:it|there|that(?:\s+folder)?)(?P<tail>[\s,.!?]*(?:please|pls|thanks)?[\s,.!?]*)$",
    re.I,
)


_OPEN_NEWEST_RE = re.compile(
    r"^\s*(?:(?:please|pls|hey|ok|okay|can\s+you|could\s+you|would\s+you|vool)[\s,]+)*"
    r"(?:open|view|display|pull\s+up|bring\s+up|show(?:\s+me)?)\s+(?:up\s+)?(?:the\s+|my\s+)?"
    r"(?P<rank>newest|latest|most\s+recent|last|recent)\s+"
    r"(?P<word>screenshot|screen\s+shot|photo|picture|pic|image|pdf|video|document|doc|file|recording)"
    r"(?P<rest>(?:\s+(?:i\s+(?:took|saved|made|downloaded|got)))?(?:\s+(?:in|on|from|inside)\s+(?:the\s+|my\s+)?\w+)?(?:\s+folder)?)"
    r"[\s,.!?]*(?:please|pls|thanks|thank\s+you|now)?[\s,.!?]*$",
    re.IGNORECASE,
)


def machine_open_newest_intent(text: str) -> KindListing | None:
    """The newest file of one kind for "open the newest screenshot", "show me the latest photo on my desktop".

    ``place`` ``""`` when no folder is named. Measured 2026-10-28 on qwen3:8b: after listing the Desktop,
    "open the newest screenshot" went to the model, which said "I'll open the newest screenshot for you"
    and ran nothing.
    """
    raw = " ".join(str(text or "").split())
    match = _OPEN_NEWEST_RE.match(raw)
    if match is None:
        return None
    word = re.sub(r"\s+", "", match.group("word").lower())
    rest = str(match.group("rest") or "")
    named = machine_kind_listing_ask(f"show me the newest {word}{rest}") if rest.strip() else None
    if named is not None:
        return named._replace(limit=1, order="newest", max_age_days=None)
    if re.search(r"\b(?:in|on|from|inside)\b", rest, re.IGNORECASE):
        return None  # a place this reader does not know is not guessed
    kind = _KIND_WORDS.get(word, "") if word not in ("file", "screenshot") else ("image" if word == "screenshot" else "")
    return KindListing(kind, "", None, "newest", 1, None, "screenshot" if word == "screenshot" else "")


_OPEN_NEWEST_ONE_RE = re.compile(
    r"^\s*(?:(?:please|pls|ok|okay|and|now|can\s+you|could\s+you)[\s,]+)*"
    r"(?:open|view|display|pull\s+up|show(?:\s+me)?|send(?:\s+me)?)\s+(?:up\s+)?(?:the\s+)?"
    r"(?:newest|latest|most\s+recent|last)\s+one[\s,.!?]*(?:please|pls|thanks)?[\s,.!?]*$",
    re.IGNORECASE,
)
_LISTED_PLACE_RE = re.compile(r"(?:under|in)\s+`?~/(?P<place>Desktop|Downloads|Documents|Pictures)`?", re.IGNORECASE)


def machine_open_newest_one_followup(text: str, previous_reply: str) -> KindListing | None:
    """"open the latest one" right after VOOL listed a folder: the newest file in that folder.

    Measured 2026-10-28: after "show me whats on my desktop", "open the latest one" was read as a request for the
    latest news and answered that web lookups are off. Only the folder the previous reply listed is used; with
    none, nothing is guessed.
    """
    if not _OPEN_NEWEST_ONE_RE.match(" ".join(str(text or "").split())):
        return None
    listed = _LISTED_PLACE_RE.search(str(previous_reply or "").split("\n", 1)[0])
    if listed is None:
        return None
    return KindListing("", listed.group("place").capitalize(), None, "newest", 1, None, "")


class ListedPick(NamedTuple):
    """Which of the files VOOL just listed a follow-up means, and what to do with them.

    ``positions`` are 1-based places in that list; ``count`` the first N; ``this`` a single file pointed at
    ("this", "that picture", "it"). ``verb`` is "send" (fetch, get, download, give...) or "view" (open, show,
    view, see)."""

    verb: str
    positions: tuple[int, ...] = ()
    count: int = 0
    this: bool = False


_PICK_VERB_RE = re.compile(
    r"\b(?P<send>send|get|fetch|grab|download|pull|give|bring|forward|share)\b"
    r"|\b(?P<view>open|view|show|see|display|look\s+at|pull\s+up)\b",
    re.IGNORECASE,
)
_PICK_ORDINALS = {
    "top": 1, "first": 1, "1st": 1, "newest": 1, "latest": 1, "most recent": 1, "second": 2, "2nd": 2, "third": 3,
    "3rd": 3, "fourth": 4, "4th": 4, "fifth": 5, "5th": 5, "sixth": 6, "6th": 6, "seventh": 7, "7th": 7,
    "eighth": 8, "8th": 8, "ninth": 9, "9th": 9, "tenth": 10, "10th": 10,
}
_PICK_NOUN = r"(?:one|file|item|entry|pic(?:ture)?|photo|image|screenshot|pdf|video|document|doc|song)s?"
_PICK_ORDINAL_RE = re.compile(
    r"\b(?:the\s+)?(?P<ord>" + "|".join(re.escape(w) for w in sorted(_PICK_ORDINALS, key=len, reverse=True)) + r")"
    r"(?:\s+" + _PICK_NOUN + r"|\s+(?:on|in|from|of)\s+(?:the|that|this|your)\s+list)\b",
    re.IGNORECASE,
)
_PICK_NUMBER_RE = re.compile(r"(?:\b(?:number|no\.?)\s*|#)(?P<n>\d{1,2})\b", re.IGNORECASE)
_PICK_ALL_RE = re.compile(r"\b(?:all\s+of\s+(?:them|those|these)|(?:them|those|these)\s+all|all\s+(?:them|those|these))\b"
                          r"|\b(?:them|those|these)\b", re.IGNORECASE)
_PICK_THIS_RE = re.compile(r"\b(?:this|that|it)\b(?:\s+" + _PICK_NOUN + r")?", re.IGNORECASE)
#: Another action on the files is not a send or a view: it keeps its own lane.
_PICK_OTHER_ACTION_RE = re.compile(
    r"\b(?:delete|remove|rename|move|copy|e-?mail|mail|zip|compress|convert|edit|print|upload|post|trash|erase)\b",
    re.IGNORECASE,
)
#: Sent to someone else, not to the asker: "send it to bob", "share that with anna".
_PICK_TO_OTHER_RE = re.compile(r"\b(?:to|with)\s+(?!me\b|my\s+(?:phone|mobile|telegram|discord|chat)\b|here\b|this\s+chat\b|us\b|the\s+phone\b|phone\b)[A-Za-z]", re.IGNORECASE)


def listed_item_pick(text: str) -> ListedPick | None:
    """A follow-up asking to send or view files from the list VOOL just gave, by position, count or "this".

    sls's phone, 2026-11-27: after "Pictures, newest first, under ~/Downloads", "fetch me the top one from the
    list", "download this for me" and "let's view this picture" went to the model with no tool; it named the
    13th file as the top one, then said no step ran. Read by shape (a send/view verb and a pointer into the
    list), never by the exact words; a new place or kind of file named is a new ask, not a pick."""
    raw = " ".join(str(text or "").split())
    if not raw or len(raw) > 200:
        return None
    verb = _PICK_VERB_RE.search(raw)
    if verb is None or _PICK_OTHER_ACTION_RE.search(raw) or _PICK_TO_OTHER_RE.search(raw[verb.end():]):
        return None
    if re.search(_PLACE_PATTERN, raw, re.IGNORECASE) or _named_place(raw):
        return None  # "the latest picture in downloads" names its own place: its lane reads it
    kind = "send" if verb.group("send") else "view"
    after = raw[verb.end():]
    if (count := newest_count(after)) is not None and count > 1:
        return ListedPick(kind, count=count)
    if (number := _PICK_NUMBER_RE.search(after)) is not None:
        return ListedPick(kind, positions=(int(number.group("n")),))
    if (ordinal := _PICK_ORDINAL_RE.search(after)) is not None:
        return ListedPick(kind, positions=(_PICK_ORDINALS[" ".join(ordinal.group("ord").lower().split())],))
    if _PICK_ALL_RE.search(after):
        return ListedPick(kind, count=SEND_MANY_MAX)
    if _PICK_THIS_RE.search(after):
        return ListedPick(kind, this=True)
    return None


_NAMED_FOLDER_CONTENTS_RE = re.compile(
    r"^\s*(?:(?:please|pls|hey|ok|okay|so|can\s+you|could\s+you|vool)[\s,]+)*"
    # "what invoices do i have in ...", "which files are in ...": a kind of thing named before the folder
    # (red team R1-07, 2026-11-12: answered with only the folder's location).
    r"(?:what(?:'s|s|\s+is)?\s+(?:inside|in)|what(?:\s+[\w'\-]+){0,2}?\s+do\s+i\s+(?:have|keep|got)\s+in"
    r"|(?:what|which)\s+(?:files|documents|docs|invoices|pdfs|things|stuff)\s+(?:are|is)\s+(?:in|inside)"
    r"|show\s+me(?:\s+what(?:'s|s|\s+is)\s+(?:inside|in))?"
    r"|list|open|look\s+(?:inside|in))\s+(?:the\s+|my\s+|that\s+)?"
    r"(?P<name>[\w][\w'\-]*(?:\s+[\w][\w'\-]*){0,3}?)\s+folder"
    # where the folder sits, said after it: "(in documents)", "in my documents", "under downloads"
    r"(?:\s*\(?\s*(?:in|inside|under|on)\s+(?:my\s+|the\s+)?[\w'\-]+(?:\s+folder)?\s*\)?)?"
    r"[\s,.!?]*(?:please|pls|thanks)?[\s,.!?]*$",
    re.IGNORECASE,
)
_NAMED_FOLDER_NOT_A_NAME = frozenset({
    "desktop", "downloads", "download", "documents", "docs", "pictures", "photos", "home", "this", "current",
    "project", "workspace", "the", "my", "that", "a", "an", "same", "other", "new", "old", "music", "movies",
    "videos", "applications", "trash", "bin", "temp", "tmp",
})


def machine_named_folder_contents_intent(text: str) -> str | None:
    """The folder name in "whats inside the lisbon folder?", for a folder found by name and then listed.

    Measured 2026-10-28 on qwen3:8b: "whats inside the lisbon folder?" was answered with "Are you referring to the
    city of Lisbon, the album by The Kinks, or the film?" while ~/Pictures/Holiday Lisbon 2026 sat on the disk.
    The home folders VOOL already knows by place (Desktop, Downloads...) and "this folder" are not names.
    """
    match = _NAMED_FOLDER_CONTENTS_RE.match(" ".join(str(text or "").split()))
    if match is None or refers_to_current_scope(text):  # "the work folder" is the folder we are in
        return None
    name = match.group("name").strip()
    words = [w.lower() for w in name.split()]
    if not words or all(w in _NAMED_FOLDER_NOT_A_NAME for w in words) or words[0] in {"this", "current", "project", "workspace"}:
        return None
    return name


def machine_send_to_phone_intent(text: str, *, phone_turn: bool = False) -> SendToPhone | None:
    """What to send when the WHOLE message asks for a file on this computer to go to the owner's phone.

    "send day4.jpg to my phone", "get the picture named day4 in downloads onto my phone", "send me
    the newest screenshot from my downloads to my phone"; on a turn that came from the phone itself,
    "send me day4.jpg" too. Anything more ("... and tell bob") is not this.
    """
    raw = " ".join(str(text or "").split())
    # "check the downloads folder and fetch me the latest picture from it" (asked from a phone
    # 2026-11-20): the folder is named first, then the ask; read it as "fetch me ... from downloads".
    raw = re.sub(r"\b(\w+)(?:\s+\1\b)+", r"\1", raw, flags=re.I)  # "picture picture"
    first = _CHECK_PLACE_THEN_SEND_RE.match(raw)
    if first:
        raw = f"{first.group('ask')} from {first.group('place')}{first.group('tail') or ''}"
    lead = _SEND_LEAD_RE.match(raw)
    if not lead:
        return None
    rest = raw[lead.end():]
    to_phone = _TO_PHONE_RE.search(rest)
    if to_phone:
        rest = rest[: to_phone.start()] + " " + rest[to_phone.end():]
    elif not (phone_turn and lead.group("me") and lead.group("verb").lower() in {"send", "get", "fetch", "grab", "download", "pull", "give", "bring", "forward"}):
        return None
    rest = _SEND_TAIL_RE.sub("", rest).strip(" ,")
    if not rest or re.search(r"\b(?:and|then|also)\b", rest, re.I):
        return None
    if _SEND_PATH_RE.match(rest):
        return SendToPhone(path=rest)
    # A kind of file with how many ("the 10 latest pictures from downloads") is that listing, read before a name
    # search: the search took "10 latest" for a file name (sls's Telegram ask, 2026-11-27).
    listing = machine_kind_listing_ask("show me " + rest)
    if listing is not None and listing.limit is not None:
        return SendToPhone(listing=listing._replace(limit=min(listing.limit, SEND_MANY_MAX)))
    search = machine_file_search_intent("find " + rest)
    if search is not None:
        return SendToPhone(search=search)
    return None


_FOLDER_SIZE_RE = re.compile(
    r"\b(?:how\s+(?:big|large|heavy)\s+(?:is|are)|(?:what(?:'s|\s+is)\s+)?the\s+size\s+of|"
    r"how\s+much\s+(?:space|room|storage|disk)\s+(?:does|do|is)|how\s+many\s+(?:gb|mb|gigabytes|megabytes)\s+(?:is|are|does))\s+"
    + _PLACE_PATTERN + r"(?:\s+folder)?",
    re.IGNORECASE,
)


def machine_folder_size_intent(text: str) -> str | None:
    """``Downloads`` for "how big is my downloads folder", else ``None``."""
    raw = " ".join(str(text or "").split())
    match = _FOLDER_SIZE_RE.search(raw)
    if match is None or _FILE_OTHER_ACTION_RE.search(raw):
        return None
    return match.group("place").capitalize()


_PLACE_FILE_READ_RE = re.compile(
    r"\b(?:read|open|show(?:\s+me)?|cat|print|quote|what(?:'s|\s+is)\s+(?:in|inside)|what\s+does|"
    r"tell\s+me\s+what(?:'s|\s+is)?\s+in|see)\b.*?"
    r"(?P<name>[\w][\w .()\-]{0,80}?\.[A-Za-z0-9]{1,5})\s+(?:in|on|from|inside)\s+(?:the\s+|my\s+)?"
    r"(?P<place>downloads|desktop|documents)\b",
    re.IGNORECASE,
)


def machine_place_file_read_path(text: str) -> str | None:
    """``~/Documents/notes.txt`` for "read notes.txt in my documents", else ``None``.

    The workspace read lane took these and answered that the PROJECT has no notes.txt, while the
    user had named the folder it is in. Only a read: a write, copy, send or delete keeps its lane.
    """
    raw = " ".join(str(text or "").split())
    if not raw or _MACHINE_DIAG_WRITE_RE.search(raw.lower()):
        return None
    if re.search(r"\b(?:copy|move|rename|send|email|upload|delete|remove|zip|compress|convert|translate|summari[sz]e|edit)\b", raw, re.IGNORECASE):
        return None
    match = _PLACE_FILE_READ_RE.search(raw)
    if match is None:
        return None
    name = re.sub(r"^(?:the|my|file|called|named)\s+", "", match.group("name").strip(), flags=re.IGNORECASE)
    name = re.sub(r"^(?:the|my|file|called|named)\s+", "", name, flags=re.IGNORECASE)
    if "/" in name or not name:
        return None
    return f"~/{match.group('place').capitalize()}/{name}"


class TodoListRead(NamedTuple):
    """A read of the owner's to-do list: ``place`` is the folder the ask itself named, if any."""

    place: str | None


# The noun only. "to do" as two bare words is a verb phrase ("what do I have to do today"), not a
# list, so the two-word form counts only when "list" follows it; the one-word spellings (todo,
# to-do, to_do) and "checklist" / "list of things to do" are always the noun.
_TODO_LIST_NOUN_RE = re.compile(
    r"\bto[\s\-_]?dos?\s+lists?\b"
    r"|\bto[\-_]dos?\b"
    r"|\btodos?\b"
    r"|\bchecklists?\b"
    r"|\blists?\s+of\s+things\s+to\s+do\b",
    re.IGNORECASE,
)
_TODO_LIST_READ_CUE_RE = re.compile(
    r"\bwhat(?:'s|’s|s| is| was)?\s+(?:on|in)\b"
    r"|\bwhat\s+(?:do|did|have)\s+i\s+(?:got\s+)?(?:on|in)\b"
    r"|\bread\s+(?:me|my|the|us)\b"
    r"|\bshow\s+(?:me\s+)?(?:my|the|us)\b"
    r"|\bopen\s+(?:my|the)\b"
    r"|\bcheck\s+(?:my|the)\b"
    r"|\bremind\s+me\s+what\b"
    r"|\btell\s+me\s+what\b"
    r"|\bsee\s+(?:my|the|what)\b"
    r"|\blook\s+at\s+(?:my|the)\b"
    r"|\bgo\s+(?:over|through)\s+(?:my|the)\b"
    r"|\bpull\s+up\s+(?:my|the)\b"
    r"|\bwhat\s+did\s+i\s+(?:put|write)\s+(?:on|in)\b",
    re.IGNORECASE,
)
# Reads only. An ask that edits the list ("add milk to my todo list", "make me a to do list",
# "cross off the first one") keeps the lane it has today; this family never writes.
_TODO_LIST_WRITE_RE = re.compile(
    r"\b(?:add|adds|adding|append|tick|check\s+off|cross\s+(?:off|out)|mark|update|edit|write|"
    r"create|make|makes|making|new|start|begin|copy|move|rename|send|e-?mail|upload|delete|"
    r"remove|clear|finish|complete|share|print|save|reorder|sort|prioriti[sz]e)\b",
    re.IGNORECASE,
)


class SpreadsheetQuestion(NamedTuple):
    """A totals question about the owner's own table file ("how much did i spend in october, not
    counting the salary, in my bank csv").

    ``file_words`` are name stems to look for in the file's name (empty = the newest CSV wins);
    ``month`` is a full month name; ``year`` only when the ask named one (else the file's own dates
    decide); ``date_from``/``date_to`` are ISO dates or both ``None``; ``direction`` is "out"
    (spend), "in" (came in) or "both" (a total); ``exclude`` are stems whose rows are left out.
    """

    file_words: tuple[str, ...]
    month: str | None
    year: int | None
    date_from: str | None
    date_to: str | None
    direction: str
    exclude: tuple[str, ...]


# The ask must NAME the table thing it means: a csv/spreadsheet file, or the bank's own words for
# one. A bare "statement"/"export" names no file and stays with the lanes that read or make one.
_SPREADSHEET_THING_RE = re.compile(
    r"\b(?:csv|spread\s?sheets?|(?:bank|card)\s+(?:statement|thing|export)|transactions?|"
    r"my\s+(?:bank\s+)?export|the\s+export)\b",
    re.IGNORECASE,
)
# ... and it must ASK for money, not for the file itself. "how much" alone is enough of a question.
_SPREADSHEET_MONEY_RE = re.compile(
    r"\b(?:how\s+much|how\s+many|total(?:s|led)?|spend|spent|spending|paid|pay|payments?|withdraw\w*|"
    r"came\s+in|coming\s+in|come\s+in|went\s+out|goes\s+out|gone\s+out|income|earned|earnings?|deposits?|"
    r"received|money\s+(?:in|out)|incoming?s?|outgoing?s?|expenses?)\b",
    re.IGNORECASE,
)
# Another action on the file keeps its own lane (write/convert/send/find-by-name).
_SPREADSHEET_OTHER_ACTION_RE = re.compile(
    r"\b(?:make|create|write|build|generate|convert|send|email|share|upload|delete|remove|rename|"
    r"copy|move|edit|fix|clean|sort|merge|split|plot|graph|chart|visuali[sz]e|open|read|print|"
    r"find|locate|search|named|called|titled|summari[sz]e|summari[sz]ing)\b",
    re.IGNORECASE,
)
# "how much" about the FILE itself (its size, its rows) is not a money question.
_SPREADSHEET_NOT_MONEY_RE = re.compile(
    r"\b(?:space|storage|size|sizes|big|bigger|biggest|large|larger|largest|disk|ram|memory|"
    r"rows?|lines?|columns?|fields?|cells?|entries?)\b",
    re.IGNORECASE,
)
_SPREADSHEET_MONTHS = {"jan": "january", "feb": "february", "mar": "march", "apr": "april", "may": "may",
                       "jun": "june", "jul": "july", "aug": "august", "sep": "september", "sept": "september",
                       "oct": "october", "nov": "november", "dec": "december"}
_SPREADSHEET_MONTH_RE = re.compile(
    r"\b(?P<month>jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|"
    r"sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(?:of\s+|in\s+)?(?P<year>20\d{2}))?\b",
    re.IGNORECASE,
)
_SPREADSHEET_DATE = r"(?:20\d{2}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})"
_SPREADSHEET_RANGE_RE = re.compile(
    r"\b(?:from\s+|between\s+)?(?P<from>" + _SPREADSHEET_DATE + r")\s+(?:to|until|till|through|up\s+to|and)\s+"
    r"(?P<to>" + _SPREADSHEET_DATE + r")\b",
    re.IGNORECASE,
)
_SPREADSHEET_ON_DATE_RE = re.compile(r"\b(?:on|for|at)\s+(?P<date>" + _SPREADSHEET_DATE + r")\b", re.IGNORECASE)
# "not counting the salary", "leaving out the gym membership": the words after the phrase are the
# rows to leave out, up to a month, a date word, a connector or the end of the ask.
_SPREADSHEET_EXCLUDE_RE = re.compile(
    r"\b(?:not\s+counting|not\s+count|don'?t\s+count|not\s+including|excluding|leaving\s+out|left\s+out|"
    r"but\s+not\s+the|except\s+(?:for\s+)?(?:the\s+)?|minus\s+the|without\s+(?:the\s+|my\s+)?)\s+"
    r"(?P<what>(?:the\s+|my\s+|any\s+)?[a-z][\w'-]*(?:\s+[\w'-]+){0,2}?)"
    r"(?=\s+(?:in|during|for|from|to|until|and|or|but|please|plus)\b|\s+(?:jan|feb|mar|apr|may|jun|jul|aug|"
    r"sep|oct|nov|dec)[a-z]*\b|[?.!,;]|\s*$)",
    re.IGNORECASE,
)
_SPREADSHEET_STOPWORDS = frozenset({
    "the", "my", "a", "an", "any", "all", "of", "for", "from", "to", "until", "and", "or", "but", "please", "plus",
    "thing", "file", "files", "csv", "spreadsheet", "bank", "statement", "statements", "transaction",
    "transactions", "export", "exports", "much", "many", "how", "did", "do", "does", "i", "you", "we", "me",
    "spend", "spent", "spending", "total", "totals", "totaled", "came", "come", "coming", "in", "out", "in-out",
    "money", "month", "year", "day", "days", "counting", "count", "include", "including", "leave", "leaving",
    "left", "except", "minus", "not", "don't",
})
_SPREADSHEET_FILE_WORD_RE = re.compile(
    r"\b(?:bank|card|transaction|transactions|statement|statements|export|exports|invoice|invoices|"
    r"shop|shopping|store|amazon|paypal|revolut|cash|budget|spending|expenses?|account|salary|wage|"
    r"wages|checking|savings|credit|debit|groceries|utility|utilities|rent|mortgage)\b",
    re.IGNORECASE,
)


def machine_todo_list_read_intent(text: str) -> TodoListRead | None:
    """The to-do list ask ("what's on my to do list again?") when the whole message reads it.

    Measured on the phone parity audit 2026-10-29: that ask reached a model seated with no file
    tool at all and was answered "I don't have access to your personal to-do list" while
    ~/Desktop/todo.txt sat on the disk, and "what was on that todo list on my desktop again?"
    was answered with a directory listing of the Desktop. The noun names a FILE here, not a
    folder and not a concept; the caller resolves it to a real file and reads it.
    """
    raw = " ".join(str(text or "").split())
    if not raw:
        return None
    if _TODO_LIST_WRITE_RE.search(raw):
        return None
    if _TODO_LIST_NOUN_RE.search(raw) is None or _TODO_LIST_READ_CUE_RE.search(raw) is None:
        return None
    return TodoListRead(place=(_named_place(raw) or None))


def _spreadsheet_month(text: str) -> tuple[str | None, int | None]:
    match = _SPREADSHEET_MONTH_RE.search(text)
    if match is None:
        return None, None
    month = _SPREADSHEET_MONTHS[match.group("month").lower()[:3]]
    year = int(match.group("year")) if match.group("year") else None
    return month, year


def _spreadsheet_iso(raw: str) -> str:
    """One date the person wrote, as ISO yyyy-mm-dd (dd/mm assumed, 2-digit years completed)."""
    from datetime import datetime

    for order in ("%Y-%m-%d", "%d/%m/%Y", "%d.%m.%Y", "%d-%m-%Y", "%d/%m/%y"):
        try:
            return datetime.strptime(raw, order).date().isoformat()
        except ValueError:
            continue
    return ""


def spreadsheet_question_intent(text: str) -> SpreadsheetQuestion | None:
    """A totals question about a table file the owner names in words ("how much did i spend in
    october in my bank csv"), else ``None``.

    The ask must name the table thing (a csv/spreadsheet, the bank statement, the transactions
    export) AND ask for money. Making, converting, sending or finding the file by name keeps its
    own lane; so does an ask with no month, range or money words at all.
    """
    raw = " ".join(str(text or "").split())
    if not raw or _MACHINE_DIAG_WRITE_RE.search(raw.lower()):
        return None
    if not _SPREADSHEET_THING_RE.search(raw) or not _SPREADSHEET_MONEY_RE.search(raw):
        return None
    if _SPREADSHEET_NOT_MONEY_RE.search(raw):
        return None
    if _SPREADSHEET_OTHER_ACTION_RE.search(raw) or _FILE_NOT_THIS_DISK_RE.search(raw):
        return None
    month, year = _spreadsheet_month(raw)
    date_from = date_to = None
    if (span := _SPREADSHEET_RANGE_RE.search(raw)) is not None:
        date_from, date_to = _spreadsheet_iso(span.group("from")), _spreadsheet_iso(span.group("to"))
        if not date_from or not date_to:
            return None
    elif (single := _SPREADSHEET_ON_DATE_RE.search(raw)) is not None:
        date_from = date_to = _spreadsheet_iso(single.group("date")) or None
        if date_from is None:
            return None
    # The excluded rows are spoken after the ask's real question; scan direction and file words on
    # the ask with the exclusion clause lifted out, so "not counting the salary" never reads as
    # money IN or steers the file pick toward a salary.csv.
    without_exclusions = _SPREADSHEET_EXCLUDE_RE.sub(" ", raw)
    exclude: list[str] = []
    for phrase in _SPREADSHEET_EXCLUDE_RE.finditer(raw):
        for word in re.findall(r"[a-z'][a-z'-]*", phrase.group("what").lower()):
            stem = word[:-1] if len(word) > 4 and word.endswith("s") and not word.endswith("ss") else word
            if len(stem) >= 3 and stem not in _SPREADSHEET_STOPWORDS and stem not in exclude:
                exclude.append(stem)
    # "how much did i get paid" is money IN even though it says "paid"; the passive forms are
    # lifted out before the outgoing scan so they cannot flip the direction.
    passive_paid = re.compile(r"\b(?:get|got|was|were|be|being)\s+paid\b", re.IGNORECASE)
    outgoing = re.search(r"\b(?:spend|spent|spending|paid|pay|payments?|withdraw\w*|money\s+out|"
                         r"outgoing?s?|expenses?|went\s+out|goes\s+out|gone\s+out)\b",
                         passive_paid.sub(" ", without_exclusions), re.IGNORECASE)
    incoming = re.search(r"\b(?:came\s+in|coming\s+in|come\s+in|went\s+in|goes\s+in|income|earned|earnings?|"
                         r"deposits?|received|money\s+in|incoming?s?|salary|wages?|credits?)\b",
                         without_exclusions, re.IGNORECASE) or passive_paid.search(without_exclusions)
    direction = "both" if outgoing and incoming else "out" if outgoing else "in" if incoming else "both"
    file_words = tuple(dict.fromkeys(word.lower() for word in _SPREADSHEET_FILE_WORD_RE.findall(
        without_exclusions)))[:3]
    return SpreadsheetQuestion(file_words, month, year, date_from, date_to, direction, tuple(exclude[:4]))


# A size ask about ONE NAMED thing ("how big is the holiday photos zip"). The disk family above
# answers this host's STORAGE; this family answers the size of the thing the person named -- a
# file, an archive, a folder -- and nothing else. The two must never bleed into each other:
# measured 2026-10-30, that zip ask (a file in Downloads) was answered with the file's size AND
# the machine's disk fill, because no lane owned it, the model fished for a number and a mid-turn
# drive read rode the turn to the provider. A size-of-a-thing ask gets the size of that thing
# only; drive totals stay with machine_diagnostics_intent.
_SIZE_QUERY_CUE_RE = re.compile(
    # "how big/large/heavy is the taxes folder", "how big's the download": the adjective alone, on
    # a word boundary, is the ask; the subject extraction below decides whether a NAMED thing
    # carries it, so "how big is the population of france" matches the cue and still returns None.
    r"\bhow\s+(?:big|large|heavy|huge|massive)\b"
    # "how many MB is the intro video": the unit spells out what is being measured.
    r"|\bhow\s+many\s+(?:k|kb|kib|mb|mib|g|gb|gib|tb|tib|megs?|gigs?|kilobytes?|kibibytes?|"
    r"megabytes?|mebibytes?|gigabytes?|gibibytes?|terabytes?|tebibytes?)\b"
    # "what size is the backup folder", "whats the file size of notes.txt", "size of the taxes
    # folder please" (the apostrophe-less "whats" is allowed for the same reason every question
    # detector here allows it: people drop it constantly).
    r"|\bwhat\s+size\b|\bwhat'?s\s+(?:the\s+)?(?:file\s+)?size\b|\bwhats\s+(?:the\s+)?(?:file\s+)?size\b"
    r"|\b(?:file\s+)?size\s+of\b"
    # "how much space does the taxes folder take (up)": space ABOUT a named thing, not space left
    # on a drive -- the diagnostics guard below has already claimed the drive readings of these
    # same words before this alternative ever sees them.
    r"|\bhow\s+much\s+(?:space|room)\s+does\b[^.!?\n]{0,60}?\btake\b",
    re.IGNORECASE,
)
# Extensions people SAY without a dot ("the holiday photos zip"). A superset of the find-file
# table because "tar", "iso", "dmg" and friends get asked about by size more than any other way.
_SIZE_EXT_ALT = "|".join(sorted(set(_FILE_EXT_KINDS) | {"7z", "dmg", "gz", "iso", "rar", "tar"}, key=len, reverse=True))
# "the holiday photos zip" / "that report pdf" / "the intro video": a determiner or possessive, a
# name, then the kind word that ends it. The name is GREEDY on purpose: with a lazy name "the
# holiday photos zip" parses as name "holiday" + kind "photos" ("photos" is itself a kind word),
# and the image-suffix filter downstream then discards holiday photos.zip -- the one file being
# asked about. Greedy takes the longest name a kind word can end, which is the one the person said.
_SIZE_KIND_SUBJECT_RE = re.compile(
    r"\b(?:the|a|an|my|our|your|that|this|those)\s+(?P<name>[\w][\w .'&()\-]{0,50})\s+"
    r"(?P<kind>" + _SIZE_EXT_ALT + r"|" + _FILE_KIND_ALT + r")\b(?![\w.])",
    re.IGNORECASE,
)
# A name said WITH its extension: "notes.txt", "holiday photos.zip", "backup.tar.gz". The lookbehind
# keeps "and/or" and "8.5x11" out; the lazy body takes the shortest name that ends in a known
# extension, so "backup.tar.gz" is read whole (".tar" is not the end), not cut at ".tar".
_SIZE_NAMED_FILENAME_RE = re.compile(
    r"(?<![\w./~\-])(?P<name>[\w\-][\w .'\-()]{0,60}?\.(?:" + _SIZE_EXT_ALT + r"))\b(?![\w.])",
    re.IGNORECASE,
)
# "how big's the download": a handful of nouns that NAME a thing without describing it. Only with
# a determiner, so prose ("how big is download speed") never reads as one of these.
_SIZE_BARE_THING_NOUN_RE = re.compile(
    r"\b(?:the|that|this|my|our|your)\s+(?P<name>download|attachment|backup|archive|invoice|export)\b",
    re.IGNORECASE,
)
# A folder subject that is really the storage hardware ("how big is my drive") or a hardware-shaped
# name ("the storage folder") is declined even when the wording parses: better the model lane than
# a size answer about the wrong thing.
_SIZE_DISK_SUBJECT_WORDS = frozenset({"drive", "disk", "ssd", "hdd", "volume", "partition", "storage"})
# Question filler a filename-shaped match can swallow when it starts left of the real name:
# "whats the file size of notes.txt" parses dotted from "whats", "what is the size of the invoice
# pdf" parses greedy from "size". Stripping these from the FRONT of an extracted name leaves the
# name; a real file called "the answer.txt" is still found by the substring search for "answer.txt".
# The unit words and handing-over verbs belong here for the same reason: the dotted/lazy match
# starts LEFT of the unit, so "how many megabytes is holiday-pictures.zip" parses from "how" and
# nothing stops it before ".zip" -- without "megabytes" (and kb/mb/gb/...) here the unit survives
# the strip and rides the needle into the search, which then finds nothing. A one-letter unit
# ("k", "g") heading a real name ("k-drama list.zip") only costs that letter: the search is
# substring and still finds the file.
_SIZE_NAME_HEAD_FILLERS = frozenset(
    {"whats", "what", "what's", "how", "big", "large", "heavy", "huge", "massive", "many", "much",
     "size", "file", "of", "the", "a", "an", "my", "our", "your", "that", "this", "those", "is",
     "are", "was", "were", "please", "pls", "tell", "me", "for", "on", "in", "at",
     "give", "gimme", "show", "get",
     "byte", "bytes", "k", "kb", "kib", "m", "mb", "mib", "g", "gb", "gib", "t", "tb", "tib",
     "megs", "gigs", "kilobytes", "kibibytes", "megabytes", "mebibytes", "gigabytes",
     "gibibytes", "terabytes", "tebibytes"}
)
# The same family's words INSIDE a folder-name extraction: "whats the total size of the Taxes
# 2025 folder" hands the folder regexes "total size of the Taxes 2025", and the shared folder
# stopword table rightly knows nothing about SIZE vocabulary (it serves find_folder too, whose
# users may legitimately be looking for a folder called "total"). Dropping these HERE, in the
# size lane only, leaves "Taxes 2025"; the shared table stays put.
_SIZE_FOLDER_NAME_DROP_WORDS = _SIZE_NAME_HEAD_FILLERS | {"total", "combined", "overall"}


def _size_name_without_leading_fillers(name: str) -> str:
    words = str(name or "").split()
    while words and words[0].lower().strip(".,;:!?-'\"") in _SIZE_NAME_HEAD_FILLERS:
        words = words[1:]
    return " ".join(words)


# A typed path with spaces in its name ("how big is ~/Downloads/holiday photos.zip") comes back
# from explicit_path_in truncated at the first space whenever the file does not exist to grow over
# (its growth probes the disk; recognition must not). Textual continuation here: a following token
# extends the path while it looks like part of a name and is not a CONNECTOR word, so "supposed to
# be" and "and whats its name" stop it. Over-extending costs only a cleaner miss message (the stat
# of a non-existent path fails closed); truncating costs the size of a real multi-word file.
_SIZE_PATH_CONNECTORS = frozenset(
    {"and", "or", "please", "pls", "then", "also", "is", "are", "was", "were", "whats", "what",
     "how", "tell", "me", "its", "it", "to", "be", "in", "on", "at", "for", "of", "the", "a",
     "an", "my", "supposed", "should", "can", "do", "does", "dont", "know", "think", "maybe",
     "just", "thanks", "now", "again", "today", "there"}
)
_SIZE_PATH_TOKEN_RE = re.compile(r"[\w.'&()\-]+", re.UNICODE)


def _extend_typed_path_name(raw: str, path: str) -> str:
    start = raw.find(path)
    if start < 0:
        return path
    tail = raw[start + len(path):]
    grown = path
    for piece in tail.split()[:6]:
        piece = piece.strip()
        if not piece or not _SIZE_PATH_TOKEN_RE.fullmatch(piece):
            break
        if piece.lower() in _SIZE_PATH_CONNECTORS:
            break
        grown = f"{grown} {piece}"
    return grown


# A limit a service sets ("whats the max size of a zip i can email with gmail", "the size limit for
# a pdf in outlook") asks about the world. Red team round 4 (2026-11-12, real app on the v0.8 head):
# it was answered "I couldn't find a file called 'max size of a' in the folders I can look in".
_SIZE_LIMIT_ASK_RE = re.compile(
    r"\b(?:max(?:imum)?|biggest|largest|upper)\s+(?:file\s+|upload\s+|attachment\s+|allowed\s+)?(?:size|limit)\b"
    r"|\b(?:size|upload|attachment|file|email|e-mail|sending)\s+(?:size\s+)?(?:limits?|caps?|restrictions?)\b"
    r"|\b(?:i|you|we|one|people)\s+(?:can|could|may|am\s+allowed\s+to|are\s+allowed\s+to)\s+"
    r"(?:email|e-mail|send|upload|attach|share|post|mail|text|transfer)\b",
    re.IGNORECASE,
)


def machine_size_query_intent(text: str) -> tuple[str, str, str, str | None] | None:
    """``(kind, name, place, explicit_path)`` for a size ask about ONE named file/folder, else ``None``.

    ``kind`` is ``"file"``, ``"folder"`` or ``""`` (unknown; a typed path whose kind the stat
    settles); ``name`` is the RAW name-hint exactly as the person said it -- phrase reduction
    belongs to the resolver, which may import helpers this module cannot (it would cycle);
    ``place`` is Desktop/Downloads/Documents when the message names one, or when the subject IS
    that folder ("how big is my documents folder" -> ``("folder", "", "Documents", None)``);
    ``explicit_path`` is a path the person typed, else ``None``. Storage asks ("how much space is
    left", "is my disk full") return ``None`` -- they stay with ``machine_diagnostics_intent`` --
    and so do mutating asks (``_MACHINE_DIAG_WRITE_RE``) and largest-files asks. When no name,
    path or place-folder can be extracted, ``None``: the model lane keeps the turn rather than
    getting a size question answered with a guess.
    """
    raw = " ".join(str(text or "").split())
    if not raw:
        return None
    lowered = raw.lower()
    if _MACHINE_DIAG_WRITE_RE.search(lowered):
        return None
    if machine_diagnostics_intent(raw) is not None:
        return None  # the disk family owns storage asks whatever size wording dresses them in
    if machine_largest_intent(raw) is not None:
        return None  # "how big is the biggest file on my machine" ranks files; it does not size one
    if not _SIZE_QUERY_CUE_RE.search(lowered):
        return None
    explicit = explicit_path_in(raw)
    if explicit:
        return ("", "", _named_place(raw), _extend_typed_path_name(raw, explicit))
    if _SIZE_LIMIT_ASK_RE.search(raw):
        return None  # a service's size limit is a question about the world, not about a file here
    # A name WITH its extension beats the folder noun: "how big is notes.txt in my documents
    # folder" is about the file; the folder is only where it lives.
    named_file = _SIZE_NAMED_FILENAME_RE.search(raw)
    if named_file is not None:
        dotted = _size_name_without_leading_fillers(" ".join(named_file.group("name").split()).strip(" .'\"-"))
        if dotted:
            return ("file", dotted, _named_place(raw), None)
    # A folder subject reuses the folder family's own shapes ("the taxes folder", "folder named
    # taxes", "which folder holds my invoices") rather than restating them.
    if not refers_to_current_scope(lowered):  # "this/current folder" is the bound scope's business
        folder_match = (
            _FOLDER_NAMED_RE.search(raw)
            or _FOLDER_NAME_BEFORE_NOUN_RE.search(raw)
            or _FOLDER_NAME_AFTER_NOUN_RE.search(raw)
        )
        if folder_match is not None:
            name = " ".join(str(folder_match.group("name") or "").split()).strip(" .'\"-")
            name = _FOLDER_NAME_TRAILING_LOCATIVE_RE.sub("", name).strip(" .'\"-")
            words = [
                word
                for word in name.split()
                if word not in _FOLDER_NAME_STOPWORDS and word.lower() not in _SIZE_FOLDER_NAME_DROP_WORDS
            ]
            clean = " ".join(words)
            if len(clean) >= 2:
                # "how big is my documents folder": the subject is the Documents folder ITSELF,
                # not a second folder called "documents" inside it -- a place with an empty name.
                place_word = {"documents": "Documents", "downloads": "Downloads", "desktop": "Desktop"}.get(clean)
                if place_word:
                    return ("folder", "", place_word, None)
                if clean not in _SIZE_DISK_SUBJECT_WORDS:
                    return ("folder", clean, _named_place(raw), None)
    named = _FILE_NAMED_RE.search(raw)
    if named is not None:
        # "how big is the file named budget": the name follows named/called exactly as in
        # _named_file_search; only the first "or"-alternative is kept (a size is one number).
        spoken = named.group("name").strip(" .'\"-")
        part = re.split(r"\s+or\s+", spoken, flags=re.IGNORECASE)[0].strip(" .'\"-")
        part = re.sub(r"^(?:like|something\s+like)\s+", "", part, flags=re.IGNORECASE)
        if len(re.sub(r"[^0-9a-z]", "", part.lower())) >= 2 and part.lower() not in _FILE_NAME_FILLERS:
            return ("file", part, _named_place(raw), None)
    subject = _SIZE_KIND_SUBJECT_RE.search(raw)
    if subject is not None:
        name = _size_name_without_leading_fillers(" ".join(subject.group("name").split()).strip(" .'\"-"))
        if len(re.sub(r"[^0-9a-z]", "", name.lower())) >= 2 and name.lower() not in _FILE_NAME_FILLERS:
            return ("file", name, _named_place(raw), None)
    bare = _SIZE_BARE_THING_NOUN_RE.search(raw)
    if bare is not None:
        return ("", " ".join(bare.group("name").split()), _named_place(raw), None)
    return None


# An ANALYSIS verb wants the folder's CONTENTS ("audit/analyze/review/what's in my X folder"),
# not just its location. find_folder only LISTS paths, so those asks used to stop at a path list
# and never read anything -- the model then talked about an audit it never ran. This routes them to
# a grounded overview of the real directory instead.
_FOLDER_ANALYSIS_VERB_RE = re.compile(
    r"\b(?:audit|analy[sz]e|analy[sz]is|review|examine|inspect|"
    r"go\s+through|look\s+through|look\s+inside|dig\s+(?:in)?to|dig\s+through|break\s+down|"
    r"overview|understand|what(?:'s|s|\s+is)\s+(?:in|inside))\b",
    re.IGNORECASE,
)
_FOLDER_AUDIT_RE = re.compile(
    r"(?:audit|analy[sz]e|review|examine|inspect|check|go\s+through|"
    r"look\s+(?:through|inside|at)|dig\s+(?:in)?to|break\s+down|overview\s+of|understand|"
    r"what(?:'s|s|\s+is)\s+(?:in|inside))"
    r"(?:\s+(?:me|my|mine|our|the|a|an))*"
    r"\s+(?P<name>[\w][\w .'&()\-]{0,60}?)"
    r"\s+(?:folder|folders|directory|dir|project)\b",
    re.IGNORECASE,
)


def machine_folder_audit_intent(text: str) -> str | None:
    """Return the folder NAME to read+overview when the ask is to analyse a named local folder.

    Fires when an analysis verb (audit/analyse/review/go through/what's in ...) targets a named
    folder. Suppressed for create/remote asks. Returns the name only; the caller resolves it to a
    real path and, if found, answers with a grounded folder overview -- otherwise it falls through
    to the plain find_folder locator.
    """
    lowered = normalize_current_scope_reference(text)
    if not lowered:
        return None
    if _MACHINE_DIAG_WRITE_RE.search(lowered) or _FOLDER_CREATE_RE.search(lowered):
        return None
    if any(marker in lowered for marker in _FOLDER_SEARCH_REMOTE_MARKERS):
        return None
    if refers_to_current_scope(lowered):
        return None  # "this/current/local folder" = the bound scope; the project-aware path handles it
    if re.search(r"\b(?:that|the\s+same|same)\s+(?:folder|dir(?:ectory)?)\b", lowered):
        # "that folder" points back at a folder this chat already named; it is not a name to search
        # the disk for (the phone searched for folders named "in", 2026-11-12).
        return None
    if not _FOLDER_ANALYSIS_VERB_RE.search(lowered):
        return None
    match = _FOLDER_AUDIT_RE.search(lowered) or _FOLDER_NAMED_RE.search(lowered)
    if not match:
        return None
    name = " ".join(str(match.group("name") or "").split()).strip(" .'\"-")
    name_words = [word for word in name.split() if word not in _FOLDER_NAME_STOPWORDS]
    if not name_words:
        return None
    clean_name = " ".join(name_words)
    if all(word in _FOLDER_NAME_FILLER_WORDS for word in clean_name.split()):
        return None
    if all(word in _NOT_A_FOLDER_NAME for word in clean_name.split()):
        return None  # a preposition or a pointer is never a folder's name
    return clean_name if len(clean_name) >= 2 else None


def resolve_named_folder_under_home(name: str) -> str | None:
    """Resolve a folder NAME to a real path under the user's common roots, else ``None``.

    Separator-insensitive ("token hunter" == "token-hunter"), checks Desktop first (people say "on
    desktop"), then Documents/Downloads/home/Shared. Direct children only -- fast, no deep scan; a
    miss falls through to the broad find_folder search. Read-only.
    """
    import os
    from pathlib import Path

    needle = re.sub(r"[\s_\-]+", "", str(name or "").strip().lower())
    if len(needle) < 2:
        return None
    # Honour explicit profile variables first so Windows-like environments can be exercised
    # consistently on every host. ``expanduser`` remains the final fallback for normal runtime
    # resolution when neither variable is present.
    home = Path(
        os.environ.get("HOME")
        or os.environ.get("USERPROFILE")
        or os.path.expanduser("~")
    )
    roots = [home / "Desktop", home / "Documents", home / "Downloads", home, Path("/Users/Shared")]
    best: str | None = None
    best_rank = 1_000_000
    for rank, root in enumerate(roots):
        try:
            if not root.is_dir():
                continue
            for child in root.iterdir():
                try:
                    if not child.is_dir() or child.name.startswith("."):
                        continue
                except OSError:
                    continue
                norm = re.sub(r"[\s_\-]+", "", child.name.lower())
                # EXACT (separator-insensitive) match ONLY. A raw substring match let a short common
                # word autoselect an unrelated folder ("work" -> w2l_work). A non-exact needle now
                # returns None and falls through to the broad find_folder locator, which LISTS the
                # candidates instead of silently picking one.
                if norm == needle:
                    if rank < best_rank:  # Desktop beats deeper roots
                        best_rank, best = rank, str(child)
        except OSError:
            continue
    return best


# A local/machine FACT question must be answered by a real tool, never by model prose. This
# classifier flags such a question so the runtime can refuse to fabricate when no tool ran
# (honest blocker instead of a guessed drive size / folder list). It intentionally requires a
# this-machine framing so general-knowledge questions ("what is a hard drive?") are NOT caught.
#: A drive letter is a single letter NAMING a drive ("C drive"). English has exactly two
#: one-letter words, and both are false letters here: "a drive" is the indefinite article
#: (a common noun, the determiner this module's own rules already respect) and "I drive" is the
#: pronoun plus the verb ("can I drive from Rome to Paris in one day?" was read as a question
#: about this machine's drives -- measured 2026-08-19, the Fable E1 case). The negative lookahead
#: is closed-class English, not drive vocabulary.
_DRIVE_LETTER_RE = r"(?!\ba\s)(?!\bi\s)\b[a-z]\s+drive\b"
_LOCAL_FACT_THIS_MACHINE_RE = re.compile(
    r"(?:\bmy\b|\bmine\b|this pc|this machine|this computer|this laptop|this host|"
    rf"\bdo i have\b|\bdoes my\b|\bon this\b|\bon\s+[a-z]:|\b[a-z]:\\|{_DRIVE_LETTER_RE}|\bmy drive\b)",
    re.IGNORECASE,
)
_LOCAL_FACT_QUESTION_RE = re.compile(
    r"(?:\?\s*$|^\s*(?:what|whats|what's|hows|how|where|which|is|are|does|do|tell me|show me|list|check|find|give me)\b)",
    re.IGNORECASE,
)
_LOCAL_FACT_LARGEST_RE = re.compile(
    # "biggest/largest/top … files/folders", and the reverse order too ("folders and files … top 5"),
    # plus "space hogs / space eaters".
    # "heaviest / hugest / fattest / bulkiest file" is the same question in plainer words
    # (measured 2026-09-07: "find the heaviest file on my desktop" reached no tool at all).
    r"\b(?:biggest|largest|heaviest|hugest|fattest|bulkiest|top)\b[\w\s,'-]*\b(?:file|files|folder|folders)\b"
    r"|\b(?:file|files|folder|folders)\b[\w\s,'-]*\b(?:biggest|largest|heaviest|hugest|fattest|bulkiest|top\s+\d+)\b"
    r"|\bspace\s+(?:hogs?|eaters?|guzzlers?)\b"
    # "the heaviest thing on my whole computer", "the biggest stuff on my mac": the same ask without the
    # word file (red/blue round 7 M5, Mac, 2026-11-13: answered "I don't have that saved").
    r"|\b(?:biggest|largest|heaviest|hugest|fattest|bulkiest)\s+(?:things?|items?|stuff|space\s+users?)\b[\w\s,'-]*"
    r"\b(?:on|in)\s+(?:my|this|the)\s+(?:whole\s+|entire\s+)?(?:computer|mac|macbook|laptop|pc|machine|disk|drive|ssd|hard\s+drive|storage)\b"
    # "what's eating up my disk space" / "what is hogging my storage" asks for the biggest
    # consumers, not the free-space total it was answered with (measured 2026-09-07).
    r"|\b(?:eating|hogging|filling|chewing)\s+(?:up\s+)?(?:all\s+)?(?:of\s+)?(?:my\s+|the\s+)?"
    r"(?:(?:disk\s+|drive\s+|hard\s+drive\s+|storage\s+|ssd\s+)?(?:space|storage)|disk|drive|ssd|hard\s+drive)\b"
    # "my mac keeps saying the disk is full, what's eating it?": the full disk named, then what fills it (Mac
    # answer-quality row 2 on d5d044b0, loop off: no tool ran and the plain lane gave up). "what's taking up all
    # the space on my mac" asks the same.
    r"|\b(?:disk|drive|ssd|storage|hard\s+drive|mac|macbook|computer|laptop)\b[^.?!]{0,40}?\b(?:full|out\s+of\s+space|"
    r"running\s+out(?:\s+of\s+space)?)\b[^?!]{0,40}?\b(?:eating|hogging|filling|using|taking(?:\s+up)?|chewing)\s+"
    r"(?:up\s+)?(?:it|that|all\s+of\s+it|(?:all\s+)?(?:the\s+)?(?:space|room|storage))\b"
    r"|\bwhat(?:'s|\s+is|\s+are)?\s+(?:taking|using|eating|hogging)\s+(?:up\s+)?(?:all\s+(?:the\s+|my\s+)?|so\s+much\s+|the\s+most\s+)?"
    r"(?:space|storage|room)\s+(?:on|in)\s+(?:my|this|the)\s+(?:whole\s+|entire\s+)?"
    r"(?:mac|macbook|computer|laptop|pc|machine|disk|drive|ssd|hard\s+drive)\b",
    re.IGNORECASE,
)
# Advisory / how-to / definitional framings are NOT fact lookups about this machine, so they
# must not be gated as tool-required (a "how should I organise my folders?" is a chat answer).
_LOCAL_FACT_ADVISORY_RE = re.compile(
    r"\b(?:should i|how do i|how can i|how to|how should|what should|help me|recommend|"
    r"advice|explain|what is a|what's a|difference between)\b",
    re.IGNORECASE,
)
# A display word or a singular "spec" can be a plain modifier of some other noun: "display
# falcons" and "display cabinet" are arrangements of things, a "thread spec" or "battery spec"
# describes that thing. The topic must be what the ask is ABOUT -- a display property, the
# display word itself interrogated as the head, or a "spec" anchored to a machine noun.
# Measured 2026-09-29 (q90 dev corpus F02-07/F08-10): "which linen thread spec was suggested
# for my atlas?" was refused as a this-machine hardware fact, and "how many of the display
# falcons are molting?" was answered with this host's display specs. Declining is the safe
# direction of error: the model lane can still call the tool, a false positive hijacks or
# refuses a memory question outright.
_DISPLAY_PROPERTY_WORD_RE = re.compile(
    r"\b(?:resolution|refresh(?:\s+rate)?|brightness|pixel(?:s|\s+density)?|hz|hertz|"
    r"aspect(?:\s+ratio)?|scal(?:e|es|ing)|diagonal|dimensions?|retina|sizes?)\b",
    re.IGNORECASE,
)
#: A display PROPERTY word ("size", "resolution", "dimensions") names this host's display only
#: when a display or host noun carries the same clause. "What size was the rug my aunt picked?"
#: has a property word and no display/host noun: it is a fact about something the user told us
#: about, not about this machine (measured: such turns were refused as display inspection with 0
#: model calls on the original and the repaired builds).
_DISPLAY_OR_HOST_NOUN = (
    r"(?:screen|screens|display|displays|monitor|monitors|pc|machine|computer|laptop|mac|macbook|"
    r"host|system)"
)
#: A property only a display has, possessed directly by the user ("what's my refresh rate?"), still
#: names this host's display. The generic measures (size, dimensions, scale, diagonal) are left out:
#: "my size" is as likely a shoe as a screen.
_DISPLAY_ONLY_PROPERTY_POSSESSED = (
    r"\bmy\s+(?:current\s+)?(?:resolution|refresh(?:\s+rate)?|brightness|pixel\s+density|"
    r"aspect\s+ratio|scaling|retina)\b"
)
_DISPLAY_PROPERTY_ANCHORED = (
    r"(?:" + _DISPLAY_PROPERTY_WORD_RE.pattern + r")[\w\s'’]{0,24}?\b" + _DISPLAY_OR_HOST_NOUN + r"\b"
    r"|\b" + _DISPLAY_OR_HOST_NOUN + r"\b[\w\s'’]{0,24}?(?:" + _DISPLAY_PROPERTY_WORD_RE.pattern + r")"
    r"|" + _DISPLAY_ONLY_PROPERTY_POSSESSED
)
_DISPLAY_BOUND_RE = re.compile(
    _DISPLAY_PROPERTY_ANCHORED
    + r"|\b(?:what|whats|what's|which)\s+(?:my\s+|the\s+|a\s+)?"
    r"(?:screen|display|displays|monitor|monitors)\b"
    r"|\b(?:screen|display|displays|monitor|monitors)\s+"
    r"(?:do|does|did|am|is|are|was|were|have|has|had|can|could|should|would|will)\b",
    re.IGNORECASE,
)
# Singular "spec" only names this machine's hardware when a machine noun carries the same
# clause ("what spec is my computer", "the laptop's spec"); plural "specs" is unambiguous.
_SPEC_MACHINE_ANCHOR_RE = re.compile(
    r"\bspec\b[\w\s'’]{0,24}?\b(?:pc|machine|computer|laptop|mac|host|system|build)\b"
    r"|\b(?:pc|machine|computer|laptop|mac|host|system|build)\b[\w\s'’]{0,24}?\bspec\b",
    re.IGNORECASE,
)
_LOCAL_FACT_TOPICS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("the display", _DISPLAY_BOUND_RE),
    ("your drives", re.compile(r"\b(?:drive|drives|disk|disks|free\s+space|storage|volume|volumes|partition|partitions)\b", re.IGNORECASE)),
    ("a local folder or file search", re.compile(r"\b(?:folder|folders|directory|directories)\b", re.IGNORECASE)),
    ("running processes", re.compile(r"\b(?:processes|running programs|task manager)\b", re.IGNORECASE)),
    ("this machine's hardware", re.compile(
        r"\b(?:cpu|gpu|ram|cores|vram|specs)\b" + r"|" + _SPEC_MACHINE_ANCHOR_RE.pattern,
        re.IGNORECASE)),
)
#: A question about what was SAID in the conversation ("how much RAM did I say my old laptop had?",
#: "what monitor did you recommend?") asks the conversation record, never the host. The runtime
#: can measure this machine; it cannot measure a past utterance.
_CONVERSATION_REPORT_FRAME_RE = re.compile(
    r"\b(?:did|have|had)\s+(?:i|we)\s+(?:say|tell|mention|ask|write|note|share|describe)\b"
    r"|\b(?:i|we)\s+(?:said|told\s+you|mentioned|wrote|noted|described)\b"
    r"|\byou\s+(?:said|told\s+me|mentioned|recommended|suggested|gave\s+me|provided)\b",
    re.IGNORECASE,
)
_CLAUSE_SPLIT_RE = re.compile(r"[.;!?,]+|\s[-–—]\s")


def _question_clause_reports_conversation(lowered: str) -> bool:
    """True when the clause that ASKS carries the conversation-report frame.

    "How much RAM did I say my old laptop had?" asks about the utterance. "You said my disk was
    nearly full; how much free space is left now?" reports an utterance in one clause and asks
    about this machine in another, so it stays a machine fact.
    """
    clauses = [clause.strip() for clause in _CLAUSE_SPLIT_RE.split(lowered)]
    clauses = [clause for clause in clauses if clause]
    for index, clause in enumerate(clauses):
        asks = _LOCAL_FACT_QUESTION_RE.search(clause) or (
            index == len(clauses) - 1 and lowered.rstrip().endswith("?")
        )
        if asks and _CONVERSATION_REPORT_FRAME_RE.search(clause):
            return True
    return False


_LOCAL_FACT_MOST_SPACE_RE = re.compile(
    # "taking up the most space", but also "takes the most space", "uses / eats / hogs / consumes /
    # fills the most (disk) space" — the verb may be bare (no "up") and any tense.
    r"\b(?:tak(?:e|es|ing)|us(?:e|es|ing)|eat(?:s|ing)?|hogg?(?:s|ing)?|"
    r"consum(?:e|es|ing)|gobbl(?:e|es|ing)|fill(?:s|ing)?)\s+"
    r"(?:up\s+)?(?:the\s+)?most\s+(?:disk\s+|drive\s+|storage\s+)?space\b",
    re.IGNORECASE,
)
# The subject of a "most space" question can be files/folders, not just a named drive.
_SPACE_SUBJECT_RE = re.compile(r"\b(?:file|files|folder|folders|directory|directories)\b", re.IGNORECASE)


def _is_local_most_space_question(text: str, lowered: str) -> bool:
    if not _LOCAL_FACT_MOST_SPACE_RE.search(lowered):
        return False
    return bool(
        machine_disk_scope(text)
        or _LOCAL_FACT_THIS_MACHINE_RE.search(lowered)
        or any(re.search(rf"\b{noun}\b", lowered) for noun in _DISK_NOUNS)
        or _SPACE_SUBJECT_RE.search(lowered)
    )


_DISPLAY_RE = re.compile(r"\b(?:screen|resolution|display|displays|monitor|monitors)\b", re.IGNORECASE)
# General-knowledge display questions ("resolution of a 4k monitor") are NOT about this host.
_DISPLAY_GENERAL_RE = re.compile(r"\b(?:of a|of an|difference between|what is a|what's a|whats a|typical|standard)\b", re.IGNORECASE)


def bound_chat_attachment_present(source_context: dict | None) -> bool:
    """True when the turn carries ingress-bound chat-attachment material.

    The one attachment-authority check every bound-material routing decision reads:
    the door stamped an attachment turn AND ingress bound at least one typed
    ``chat_attachment`` evidence row to it. Filenames typed in the request text are
    not binding -- provenance is context, never a routing warrant.
    """
    context = source_context or {}
    return bool(context.get("attachment_turn_id")) and any(
        isinstance(item, dict)
        and item.get("origin") == "chat_attachment"
        and item.get("attachment_id")
        for item in context.get("external_evidence") or []
    )


def bound_attachment_names(source_context: dict | None) -> frozenset[str]:
    """Display names of the attachments ingress bound to this turn, case-folded.

    The name accessor beside ``bound_chat_attachment_present``: a routing lane that
    resolves a FILE BY NAME (the disk PDF lane) stands down when the name it resolved
    is the name of material already bound to the turn. Only ingress-bound rows count;
    a client-supplied evidence item is not an attachment.
    """
    names: set[str] = set()
    for item in (source_context or {}).get("external_evidence") or []:
        if (
            isinstance(item, dict)
            and item.get("origin") == "chat_attachment"
            and item.get("attachment_id")
        ):
            name = str(item.get("name") or "").strip().casefold()
            if name:
                names.add(name)
    return frozenset(names)


def machine_display_intent(
    text: str, *, source_context: dict | None = None, whole_turn: bool = False
) -> str | None:
    """Map a this-host display question ("what is my screen resolution?") to
    ``machine.display_inspect``, else None. General-knowledge display questions and
    mutations are excluded so only real host inspection is routed here. A turn carrying
    ingress-bound reference material is not a this-host question by default: "screen"
    can belong to that material. Leave that ambiguity to the attachment-aware model
    rather than silently inspecting this machine. An explicitly host-owned question
    remains actionable. A whole-turn answer must additionally cover the entire request;
    mixed host/material requests leave the host step to the workflow planner. Both
    callers use this authority; the evidence is already read and bound by ingress.
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered:
        return None
    if _MACHINE_DIAG_WRITE_RE.search(lowered):
        return None
    if not _DISPLAY_RE.search(lowered):
        return None
    if _DISPLAY_GENERAL_RE.search(lowered):
        return None
    # This family does not go through `asks_runtime_for_a_fact`, so it reads the same two guards
    # itself: "what resolution did i set my monitor to?" and "the screen size of the monitor i
    # bought" ask the conversation, not the display this host is driving.
    if recalls_the_users_own_history(lowered) or names_a_device_other_than_this_host(lowered):
        return None
    if not _LOCAL_FACT_QUESTION_RE.search(lowered):
        return None
    if bound_chat_attachment_present(source_context):
        if not _host_owned_topic(lowered, _DISPLAY_RE):
            return None
        if whole_turn and not _topic_is_the_whole_message(lowered, _DISPLAY_RE):
            return None
    # The display word must be what the ask is about, not a modifier of another noun
    # ("display falcons", "screen door"): a property word, or the display word itself
    # interrogated as the head. Declining hands the turn to the model lane, which can still
    # call the tool; matching hijacks a memory question with hardware output (F08-10).
    if not _DISPLAY_BOUND_RE.search(lowered):
        return None
    return "machine.display_inspect"


# ---------------------------------------------------------------------------------------------
# Live host state vs. the static spec sheet
#
# `machine.inspect_specs` answers exactly one question: what hardware IS this. "What is eating my
# CPU", "what's the uptime", "what's the battery at" and "is this a laptop" are questions about
# what the machine is DOING or how it is BUILT right now, and a block that happens to print the
# words CPU and RAM does not answer any of them. Each gets the tool that measures it, decided by
# what the sentence asks for rather than by which topic word it happens to contain.
# ---------------------------------------------------------------------------------------------

# Phrasings the operator action lane already owns end to end (parse -> gate -> audit log). Listed
# once, here, because two lanes matching the same words from two private lists is how a working
# answer silently changes hands.
OPERATOR_OWNED_PROCESS_PHRASES = (
    "what processes",
    "top processes",
    "process offenders",
    "startup offenders",
    "memory hogs",
    "cpu hogs",
)
OPERATOR_OWNED_SERVICE_PHRASES = (
    "what services",
    "running services",
    "service offenders",
    "startup services",
    "startup items",
    "launch agents",
)
OPERATOR_OWNED_MACHINE_PHRASES = OPERATOR_OWNED_PROCESS_PHRASES + OPERATOR_OWNED_SERVICE_PHRASES

# The resource is the OBJECT of the consumption, never merely a word in the sentence: the verb has
# to come first ("eating my CPU"), or the resource has to be paired with a load noun ("CPU usage").
# Order matters — "what GPU am I using?" names the resource first and is a hardware question, so it
# must not be read as a live-load one.
_RESOURCE_PRESSURE_RE = re.compile(
    r"\b(?:eat(?:s|ing)?|us(?:e|es|ing)|hogg?(?:s|ing)?|chew(?:s|ing)?|consum(?:e|es|ing)|"
    r"burn(?:s|ing)?|max(?:es|ing)?\s+out|pegg?(?:s|ing)?|thrash(?:es|ing)?|spik(?:e|es|ing))\b"
    r"[^.?!\n]{0,30}?\b(?:cpu|gpu|ram|memory|processor)\b"
    r"|\b(?:cpu|gpu|ram|memory|processor)\s+(?:usage|utili[sz]ation|load|pressure|hog|hogs)\b"
    r"|\bmost\s+(?:cpu|gpu|ram|memory)\b",
    re.IGNORECASE,
)
# "which apps are running", "what programs are open" — the process list, asked without the word
# "process". The operator-owned phrasings above are subtracted before this is consulted.
_RUNNING_PROCESSES_RE = re.compile(
    r"\b(?:running|active|open)\s+(?:processes|programs|apps|applications)\b"
    # "open TO" is the availability sense, not the running one. "What programs are open to graduates
    # without a technical degree" is listed in the comment above as a sentence this lane once
    # answered with a process table; it still was, because `open` matched here and the shared gate
    # reads the sentence as a genuine question. A degree programme being open to applicants is not a
    # program being open on this machine, and the preposition is what says so.
    r"|\b(?:processes|programs|apps|applications)\b[^.?!\n]{0,20}?\b(?:running|active)\b"
    r"|\b(?:processes|programs|apps|applications)\b[^.?!\n]{0,20}?\bopen\b(?!\s+to\b)",
    re.IGNORECASE,
)
# The same question with the noun dropped: "show me what's running". Both patterns above require one
# of processes/programs/apps/applications to be present, and people leave it out constantly.
# Measured live 2026-07-31: "show me what's running" reached no family, spent 40s in the model, and
# came back as a shell snippet the user was expected to run themselves -- ```ps -ef | grep -v grep```
# -- while the process table was 0.1s away. The model had understood the question perfectly; only
# the route was missing.
#
# "running" with no noun is idiomatic English for a dozen other things, so the ask must END there
# (optionally after a this-host or right-now tail). That is what keeps "what's running late",
# "what's running through your mind", "what's running in docker" and "what's running on port 8080"
# out: each continues into an object that is not this machine.
_BARE_RUNNING_PROCESSES_RE = re.compile(
    r"\b(?:what(?:'s|s|\s+is)|everything(?:\s+that(?:'s|s)?)?|anything(?:\s+that(?:'s|s)?)?"
    r"|everything\s+thats|anything\s+thats|all(?:\s+that(?:'s|s)?)?)"
    r"\s+(?:all\s+|currently\s+|actually\s+|even\s+|is\s+)?running\b"
    # Up to two tails, so a place AND a time ("on my computer right now", files:F30) still match.
    r"(?:\s+(?:right\s+now|now|currently|at\s+the\s+moment|at\s+present"
    r"|on\s+(?:this|my)\s+(?:machine|mac|computer|laptop|pc|system|box|host)"
    r"|on\s+here|here)){0,2}"
    r"\s*[?.!]*$",
    re.IGNORECASE,
)
# A RANKING of processes, asked with a superlative instead of a load verb: "top 5 processes by cpu",
# "show me the heaviest apps by ram". Measured live 2026-07-31: "top 5 processes by cpu please" spent
# 75s in the model and returned nothing (the operator lane matches the literal substring "top
# processes", which a count in the middle breaks), and "show me the heaviest apps by ram" was
# answered with the hardware SPEC SHEET -- "RAM: 24.0 GiB" -- because no process family claimed it and
# the word "ram" was enough for the specs family.
#
# A superlative over "apps" is not on its own a question about this host ("the biggest apps on the app
# store"), so this form additionally requires a resource word, which is what the ranking is BY.
_PROCESS_RANKING_RE = re.compile(
    r"\b(?:top|heaviest|biggest|largest|hungriest|greediest|worst|busiest|"
    r"most\s+demanding|most\s+active|most\s+intensive)\s+"
    r"(?:\d+\s+)?(?:\w+\s+){0,1}?"
    r"(?:process|processes|program|programs|app|apps|application|applications)\b",
    re.IGNORECASE,
)
_PROCESS_RESOURCE_WORD_RE = re.compile(r"\b(?:cpu|gpu|ram|memory|processor)\b", re.IGNORECASE)
# A process MISBEHAVING is the same question as a process consuming: "any processes going crazy right
# now" names no resource at all, and spent 60s in the model returning nothing.
_PROCESS_MISBEHAVIOUR_RE = re.compile(
    r"\b(?:process|processes|program|programs|app|apps|application|applications)\b[^.?!\n]{0,25}?"
    r"\b(?:going\s+crazy|going\s+nuts|going\s+haywire|misbehaving|acting\s+up|playing\s+up|"
    r"runaway|run\s+away|spiking|stuck|hung|hanging|out\s+of\s+control|pegged|thrashing)\b",
    re.IGNORECASE,
)
# A storage framing belongs to the disk tools ("what's eating my disk space" is a disk question,
# not a process one), so this lane stands down whenever the sentence names storage.
_STORAGE_NOUN_RE = re.compile(
    r"\b(?:disk|disks|drive|drives|storage|space|volume|volumes|partition|partitions)\b",
    re.IGNORECASE,
)
# What a process ranking has to be ABOUT before it can answer the sentence. See the gate in
# machine_live_load_intent for why this family gets no possessive anchor.
_PROCESS_TOPIC_RE = re.compile(
    r"\b(?:process|processes|program|programs|app|apps|application|applications|task|tasks|"
    r"cpu|gpu|ram|memory|processor|usage|load|running|open|active)\b",
    re.IGNORECASE,
)


# A request to produce or teach, not to measure. "write a function that reports gpu usage" and
# "explain how cpu cache works" are about the subject, not about this host's current state.
_AUTHORING_NOT_MEASURING_RE = re.compile(
    r"\b(?:write|draft|generate|create|make|build|code|implement|show\s+me\s+how|"
    r"explain|describe|teach|document|sketch)\b[^.?!\n]{0,40}?"
    r"\b(?:function|script|program|code|snippet|class|method|module|command|query|"
    r"example|tutorial|guide|works?|working)\b",
    re.IGNORECASE,
)


# "my laptop has been proper sluggish today, whats slowing it down?" (phone audit 2026-10-29): the owner's own
# machine named as slow, and a question about the cause. The model asked what was meant; the process list answers.
_SLOW_OWN_MACHINE_RE = re.compile(
    r"\b(?:my|this)\s+(?:laptop|computer|mac|macbook(?:\s+(?:air|pro))?|imac|pc|machine|desktop)\b[^.?!\n]{0,40}?"
    r"\b(?:slow|slower|sluggish|laggy|lagging|crawling|struggling|freezing|hanging)\b"
    r"|\b(?:slowing|bogging|lagging)\s+(?:down\s+)?(?:my|this)\s+(?:laptop|computer|mac|macbook|imac|pc|machine|desktop)\b",
    re.IGNORECASE,
)
_SLOWNESS_CAUSE_RE = re.compile(
    r"\b(?:what(?:'s|s|\s+is)?|why|which)\b[^.?!\n]{0,40}?\b(?:slow\w*|lag\w*|making|causing|hogging|eating|bogging|wrong)\b"
    r"|\bwhy\s+is\b",
    re.IGNORECASE,
)


def machine_live_load_intent(text: str) -> str | None:
    """Map a "what is consuming this machine right now" question to ``machine.list_processes``.

    Answers the CPU/RAM-pressure and what-is-running questions with a measurement of what is
    actually running. Storage pressure, operator-owned phrasings and mutations are left to the
    lanes that already own them.
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered:
        return None
    if _MACHINE_DIAG_WRITE_RE.search(lowered):
        return None
    if any(phrase in lowered for phrase in OPERATOR_OWNED_MACHINE_PHRASES):
        return None
    if _STORAGE_NOUN_RE.search(lowered):
        return None
    # Asking for something to be WRITTEN or EXPLAINED about resource usage is not asking to measure
    # it. Caught when two independently-authored fixes were merged: "write a function that reports
    # gpu usage" matched on the word "usage" and was answered by running machine.list_processes on
    # the user's box. A coding request answered with a process table is the same over-claiming shape
    # this file has now been narrowed for several times - a topic word deciding a turn.
    if _AUTHORING_NOT_MEASURING_RE.search(lowered):
        return None
    # `process`, `program` and `app` are among the most overloaded nouns in English, and the two
    # patterns below only test that one of them sits near a load word. Measured live 2026-07-30:
    # "Our deployment process uses a lot of memory on the CI box, not on my laptop", "Write a blog
    # post about which apps are running in the background on modern phones" and "My manager asked
    # what programs are open to graduates without a technical degree" were each answered, in about
    # 0.2s, with a ranking of the processes on the operator's own Mac.
    #
    # No possessive anchor here, deliberately: "our deployment process" and "my hiring process"
    # are possessives that own the word without owning anything on this host.
    # A superlative ranking of processes BY a resource ("top 5 processes by cpu please") is this-host
    # evidence in the same way a named drive letter is for the disk family: nothing but a live machine
    # is described that way. It is passed as the family's own anchor rather than loosening the shared
    # gate, which reads it as an imperative with no question word and declines it. `also_anchored` is
    # consulted only after the produce/teach and general-knowledge guards, so "write a script that
    # lists the top processes by cpu" is still an authoring request, not a measurement.
    ranked_by_resource = bool(
        _PROCESS_RANKING_RE.search(lowered) and _PROCESS_RESOURCE_WORD_RE.search(lowered)
    )
    if _SLOW_OWN_MACHINE_RE.search(lowered) and _SLOWNESS_CAUSE_RE.search(lowered):
        return "machine.list_processes"
    if not asks_runtime_for_a_fact(text, _PROCESS_TOPIC_RE, also_anchored=ranked_by_resource):
        return None
    if (
        _RESOURCE_PRESSURE_RE.search(lowered)
        or _RUNNING_PROCESSES_RE.search(lowered)
        or _BARE_RUNNING_PROCESSES_RE.search(lowered)
        or (_PROCESS_RANKING_RE.search(lowered) and _PROCESS_RESOURCE_WORD_RE.search(lowered))
        or _PROCESS_MISBEHAVIOUR_RE.search(lowered)
    ):
        return "machine.list_processes"
    return None


def asks_about_running_processes(text: str) -> bool:
    """True when the sentence is ABOUT running processes, whichever lane ends up answering it.

    ``machine_live_load_intent`` deliberately declines the phrasings the operator lane owns, so it
    cannot double as "is this a process question". The routing probes need that broader reading: a
    message no family claims is treated as a near-miss and handed to the arbiter, and paying a
    model call to rediscover a route priority order already gets right is a real cost -- measured
    on the live daemon at 0.2s -> 6.1s for "list the top processes by cpu usage".
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered:
        return False
    if machine_live_load_intent(text) is not None:
        return True
    return any(phrase in lowered for phrase in OPERATOR_OWNED_PROCESS_PHRASES)


_CPU_SORT_RE = re.compile(r"\b(?:cpu|gpu|processor)\b", re.IGNORECASE)


def machine_process_sort(text: str) -> str:
    """``"cpu"`` when the question is about processor load, ``"memory"`` otherwise.

    A CPU question answered with a memory ranking is still the wrong answer, just a subtler one.
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    return "cpu" if _CPU_SORT_RE.search(lowered) else "memory"


_UPTIME_RE = re.compile(
    r"\buptime\b"
    # "how long has X been up" only counts when X is this host — "how long has the build been
    # running" is a question about a build, and the subject is the only thing that says so.
    r"|\bhow\s+long\s+(?:has|have|had|is|'s)\s+"
    r"(?:this\s+(?:machine|computer|pc|mac|laptop|desktop|host|system|box)|it|"
    r"the\s+(?:machine|computer|pc|mac|host|system|box))\b"
    r"[^.?!\n]{0,30}?\b(?:up|on|running|awake|booted|been)\b"
    r"|\b(?:since|last)\s+(?:the\s+)?(?:reboot|restart|boot|boot-?up)\b"
    r"|\bwhen\s+(?:did|was)\b[^.?!\n]{0,30}?\b(?:reboot|restart|rebooted|restarted|booted|last\s+boot)\b",
    re.IGNORECASE,
)
_BATTERY_RE = re.compile(
    r"\bbatter(?:y|ies)\b|\bcharge\s+level\b|\bplugged\s+in\b|\bon\s+ac\b|\bpower\s+source\b",
    re.IGNORECASE,
)
# "is this a laptop or a desktop" — the chassis, asked as a question about THIS machine. Narrow on
# purpose: the bare words "laptop" and "desktop" appear in plenty of sentences that ask nothing.
_CHASSIS_QUESTION_RE = re.compile(
    r"\bis\s+(?:this|it)\s+(?:a\s+|an\s+)?(?:laptop|desktop|notebook|macbook|imac|mac\s?mini|mac\s?studio)\b"
    r"|\b(?:laptop|notebook)\s+or\s+(?:a\s+)?(?:desktop|imac|tower)\b"
    r"|\bdesktop\s+or\s+(?:a\s+)?(?:laptop|notebook)\b"
    r"|\bam\s+i\s+(?:on|using)\s+(?:a\s+)?(?:laptop|desktop|notebook)\b",
    re.IGNORECASE,
)
# General-knowledge framings ("how long does a MacBook battery last?") are not a read of this host.
# The indefinite article is the tell: "does a macbook" asks about macbooks, "does my macbook" asks
# about this one.
_HOST_STATE_GENERAL_RE = re.compile(
    r"\b(?:of a|of an|difference between|what is a|what's a|whats a|typical|standard|"
    r"how do i|how to|should i|explain|do(?:es)? an?)\b",
    re.IGNORECASE,
)
# What a live host read has to be ABOUT, and the narrower subset a possessive may anchor on.
_HOST_STATE_TOPIC_RE = re.compile(
    r"\b(?:uptime|battery|batteries|charge|charging|charged|plugged|power|boot|booted|reboot|"
    r"rebooted|restart|restarted|laptop|notebook|desktop|macbook|imac|machine|computer|pc|"
    r"host|system)\b",
    re.IGNORECASE,
)
_HOST_STATE_OWNED_TOPIC_RE = re.compile(
    r"\b(?:uptime|battery|laptop|notebook|macbook|imac|machine|computer|pc|host)\b",
    re.IGNORECASE,
)


# A question about this host is short and direct. The longest genuine phrasing measured is
# "how long has this machine been up for" (8 words); the brief that wrongly reached this lane
# was 49.
_MAX_HOST_STATE_QUESTION_WORDS = 20


def machine_host_state_intent(text: str) -> str | None:
    """Map an uptime / battery / laptop-or-desktop question to ``machine.host_state``, else None.

    None of these live in the spec sheet: uptime and battery change minute to minute, and chassis
    is not one of the fields it prints. Each was previously answered either by the canned specs
    block or by the model guessing a number.
    """
    lowered = " ".join(str(text or "").strip().lower().split())
    if not lowered:
        return None
    if _MACHINE_DIAG_WRITE_RE.search(lowered):
        return None
    if _HOST_STATE_GENERAL_RE.search(lowered):
        return None
    # _HOST_STATE_GENERAL_RE already carves out the general-knowledge framings. It says nothing
    # about a request to WRITE something on the subject, and `_BATTERY_RE` is a bare word match.
    # Measured live 2026-07-30 on a71214e: "Write me a short LinkedIn post about which apps are
    # using battery on modern laptops." was answered "Current state of this host:" in 0.9s.
    if not asks_runtime_for_a_fact(text, _HOST_STATE_TOPIC_RE, owned_topic_re=_HOST_STATE_OWNED_TOPIC_RE):
        return None
    # A question about THIS host is short and direct: "is it on battery?", "how long has it been
    # up?". The carve-out above is a vocabulary rule and vocabulary keeps losing here -- the
    # LinkedIn case is recorded in the comment above, and on 2026-08-06 a 49-word research brief
    # slipped it entirely:
    #
    #   "What is the best-selling battery-electric car model of all time worldwide? Compare the
    #    Tesla Model 3 and Nissan Leaf ... Identify the most common battery-capacity configuration"
    #
    # `_HOST_STATE_GENERAL_RE` returned False on that (it fires on the longer phrasing but not this
    # one), `_BATTERY_RE` matched the word inside "battery-electric", and the answer was this Mac's
    # uptime and chassis. The same shape has now been fixed three times with words; length is the
    # discriminator that a phrase nobody anticipated cannot defeat. Generous at 20 -- the longest
    # genuine phrasing measured is "how long has this machine been up for" (8 words).
    if len(lowered.split()) > _MAX_HOST_STATE_QUESTION_WORDS:
        return None
    if _UPTIME_RE.search(lowered) or _BATTERY_RE.search(lowered) or _CHASSIS_QUESTION_RE.search(lowered):
        if _battery_ask_is_domain_object(lowered):
            return None
        return "machine.host_state"
    return None


# A battery that is ONE OF SEVERAL, or that belongs to another named thing, is
# a domain object — not this host's single battery. The host has exactly one
# battery, so a numbered battery ("battery 5") can never be a host read, and a
# which/what-battery question only reads this host when its subject (the words
# right after the ask) is the machine itself. Measured 2026-09-29 (q90 dev
# corpus F05-03, served): "Which battery does row B top up?" was answered with
# this Mac's host state while the stored solar-row facts sat unclaimed.
_NUMBERED_BATTERY_RE = re.compile(
    r"\bbatter(?:y|ies)\s+(?:number\s+|no\.?\s*|#\s*)?\d+\b"
    r"|\b\d+\s+batter(?:y|ies)\b",
    re.IGNORECASE,
)
_WHICH_BATTERY_RE = re.compile(r"\b(?:which|what)\s+batter(?:y|ies)\b", re.IGNORECASE)
_HOST_SUBJECT_WORDS_RE = re.compile(
    r"\b(?:machine|computer|pc|mac|laptop|desktop|notebook|macbook|imac|"
    r"host|system|box|it|this|that|i|we|you)\b",
    re.IGNORECASE,
)


def _battery_ask_is_domain_object(lowered: str) -> bool:
    """True when the battery the question asks about is a named domain
    object (enumerated, or owned by a non-host subject)."""
    if _NUMBERED_BATTERY_RE.search(lowered):
        return True
    m = _WHICH_BATTERY_RE.search(lowered)
    if m is None:
        return False
    # "which battery is the laptop on" / "which battery am I on" ask about
    # THIS host; "which battery does row B top up" asks about row B's battery.
    tail = lowered[m.end(): m.end() + 48]
    return _HOST_SUBJECT_WORDS_RE.search(tail) is None


# A concrete filesystem path inside a sentence: absolute, home-rooted, or ./ prefixed. Trailing
# sentence punctuation is trimmed so "in /a/b?" yields "/a/b".
_EXPLICIT_PATH_RE = re.compile(r"""(?:~|\.{1,2})?/[^\s'"`,;]+""")
# A URL contains `//`, which the path pattern above reads as an absolute posix path: measured
# 2026-07-30, `explicit_path_in("fetch https://example.com ...")` returned `//example.com`, and the
# machine lane refused the "path" for being outside the home folders. Web addresses are removed
# before any path matching, so a sentence naming BOTH still finds its real local path. The input
# normalizer keeps URLs intact now, which is what makes this pattern reliable here.
_URL_SPAN_RE = re.compile(r"""\b[A-Za-z][A-Za-z0-9+.\-]*://[^\s`"']+""")


def _without_urls(text: str) -> str:
    return _URL_SPAN_RE.sub(" ", str(text or ""))
# Phrasings that ask what is INSIDE a place, as opposed to where that place is. A request that
# says "what's in X" is answered by a listing; answering with X's location is a correct fact and
# the wrong reply.
_CONTENTS_QUESTION_RE = re.compile(
    r"\b(?:what(?:'|’)?s?\s+(?:is\s+)?(?:in|inside|within)|what\s+files|which\s+files|"
    r"contents?\s+of|inside|list|listing|peek\s+in|look\s+in|show\s+me\s+what|"
    r"name\s+every|tell\s+me\s+what(?:'|’)?s?)\b",
    re.IGNORECASE,
)


def _extend_path_over_spaces(text: str, candidate: str, end: int) -> str:
    """Grow ``candidate`` across the spaces that follow it while the longer path REALLY EXISTS.

    Folder names contain spaces and sentences do too, and nothing in the text says which is which:
    "the contents of ~/Downloads/Telegram Bot for me?" gives the same character sequence as a path
    followed by three ordinary words. The disk settles it -- and only the disk can.

    Measured on the deployed build 2026-07-30: that phrasing was cut at the space, and the answer
    was "Local directory `~/Downloads/Telegram` does not exist." about a folder that does exist.
    A confident negative about a real folder is the worst shape this can fail in.

    Only consulted when the plain match does NOT resolve, so a path that already works never pays
    for this and never changes.
    """
    from pathlib import Path

    def _resolves(value: str) -> bool:
        try:
            return Path(value).expanduser().exists()
        except (OSError, ValueError, RuntimeError):
            return False

    if _resolves(candidate):
        return candidate
    tail = str(text or "")[end:]
    grown = candidate
    # A path is a handful of words at most; the bound keeps a rambling sentence from being scanned
    # word by word into an absurd candidate.
    for word in tail.split(" ")[1:7]:
        word = word.strip()
        if not word:
            break
        grown = f"{grown} {word}".rstrip(".,;:!?)")
        if _resolves(grown):
            return grown
    return candidate


def explicit_path_in(text: str) -> str:
    """The first concrete path in the user's own words, or '' when they named no path."""
    cleaned = _without_urls(text)
    match = _EXPLICIT_PATH_RE.search(cleaned)
    if match is None:
        return ""
    candidate = match.group(0).rstrip(".,;:!?)")
    if len(candidate) <= 1:
        return ""
    # "Documents/Taxes" is ~/Documents/Taxes. Read from the slash it was "/Taxes", a folder at the
    # root of the disk, and the listing was refused as outside the home folders.
    home_folder = re.search(r"(?<![\w/~.])(Desktop|Downloads|Documents)$", cleaned[: match.start()], re.IGNORECASE)
    if home_folder is not None and candidate.startswith("/"):
        candidate = f"~/{home_folder.group(1).capitalize()}{candidate}"
    return _extend_path_over_spaces(cleaned, candidate, match.end())


_QUOTED_PATH_VALUE_RE = re.compile(r"""(["'`])((?:~|\.{1,2})?/[^"'`\n]*|[A-Za-z]:\\[^"'`\n]*)\1""")
_WINDOWS_PATH_TOKEN_RE = re.compile(r"""\b[A-Za-z]:\\[^\s'"`,;]*""")
# `explicit_path_in`'s shape, anchored: a slash inside a word ("and/or", "Europe/Athens",
# "standup/meeting") joins words; it does not start a path.
_RECOGNITION_PATH_RE = re.compile(r"(?<!\w)" + _EXPLICIT_PATH_RE.pattern)


def text_without_paths(text: str) -> str:
    """The sentence with every URL and filesystem path it names replaced by the word ``path``.

    A path NAMES a place; its components are never words of the request. Measured on the calendar/
    notes build (revision-5 neighbour run): under a working directory named `.../02-calendar-notes/...`,
    'find disk bloat in "<that directory>"' parsed as a NOTES search and 'move "<dir>/report.txt" to
    "<dir>/archive"' as a CALENDAR move, because recognizers read `notes` and `calendar` out of the
    path. Recognition reads this text; extraction keeps reading the original, so a path argument is
    never altered by it.

    A quoted value that starts like a path is replaced whole -- the user's quotes are what delimit a
    path with spaces in it -- and the quote characters stay, so "propose \"...\"" still reads as a
    quoted proposal. The same path shapes as `explicit_path_in`, anchored so a slash between two words
    keeps both words, and without its disk probe: recognizing a request must not depend on what exists
    on this machine.
    """
    value = str(text or "")
    value = _QUOTED_PATH_VALUE_RE.sub(lambda match: f"{match.group(1)}path{match.group(1)}", value)
    value = _URL_SPAN_RE.sub(" path ", value)
    value = _WINDOWS_PATH_TOKEN_RE.sub(" path ", value)
    return _RECOGNITION_PATH_RE.sub(" path ", value)


def asks_about_contents(text: str) -> bool:
    """True when the sentence asks what is INSIDE a place rather than where the place is."""
    return _CONTENTS_QUESTION_RE.search(str(text or "")) is not None


# Stricter than `asks_about_contents`, and deliberately so. That helper repairs an arbiter pick
# that has already been made, where a loose read costs nothing. This one CLAIMS a turn outright,
# so it only fires when the listing is what the sentence asks for: "what files", "what's in",
# "contents of". A bare preposition does not count -- "take a look inside <path> and tell me what
# the billing helper does" wants the folder explained, and answering it with a list of filenames
# is the same class of miss as answering it with the whole Desktop.
_FILE_LISTING_ASK_RE = re.compile(
    r"\bwhat\s+files?\b|\bwhich\s+files?\b"
    r"|\bwhat(?:'|’)?s?\s+(?:is\s+)?(?:in|inside|within)\b"
    r"|\bcontents?\s+of\b"
    r"|\blist\s+(?:the\s+|all\s+(?:the\s+)?|every\s+)?(?:files?|contents?|entries|everything)\b"
    r"|\bshow\s+me\s+(?:the\s+)?(?:files?|contents?)\b"
    r"|\bname\s+every\s+file\b"
    # "anything in ~/Desktop/nonexistent-xyz?" and "show me what /private/var/db contains" are
    # contents questions about a path the user typed. Neither matched, so the read gate stood the
    # machine lane down and both were answered by a model -- 49s of cloud for "I wasn't able to
    # turn that into a completed action", and 64s for "I couldn't map that cleanly to a real
    # action". Both had one-line true answers waiting (the folder is not there; that path is
    # outside the readable lane). Measured on the deployed build 2026-07-30.
    r"|\b(?:anything|any\s+files?)\s+(?:in|inside|under)\b"
    r"|\bwhat\b[^.\n]{0,60}?\bcontains?\b"
    # "ls ~/Applications/vool" is a listing ask spelled the way people who live in a terminal
    # spell it, and it was reaching no lane at all -- measured on the deployed build 2026-07-30,
    # it came back as a two-word invented directory listing that matched neither that path nor its
    # parent. The lookahead is the whole guard: `ls` only counts when a path starts right after
    # it, so prose that merely contains the word cannot claim a turn.
    r"|\bls\s+(?=[~/])",
    re.IGNORECASE,
)


def machine_path_listing_intent(text: str) -> str | None:
    """The path to list when the user asks what files are inside a path they typed out, else None.

    "What files are inside ~/Desktop/my-budget-folder?" names its own answer. Left to keyword
    routing it was claimed by whichever family matched a word in it -- and the answer depended on
    which lane won that run. A typed path plus an explicit ask for its contents is the most
    specific thing in the sentence, so it decides.
    """
    if _MACHINE_DIAG_WRITE_RE.search(" ".join(str(text or "").strip().lower().split())):
        return None
    if _FILE_LISTING_ASK_RE.search(str(text or "")):
        candidate = explicit_path_in(text) or None
        # A FILE is read, not listed. Without this the strict route handed "show me whats in
        # ~/Desktop/vool-acceptance-probe/haiku.txt" to list_directory, which answered "Local
        # directory ... does not exist" about a file sitting right there. Measured on the deployed
        # build 2026-07-30, on two separate phrasings.
        return None if candidate and _is_existing_file(candidate) else candidate
    return _typed_directory_content_ask(text)


def _is_existing_file(candidate: str) -> bool:
    from pathlib import Path

    try:
        return Path(candidate).expanduser().is_file()
    except (OSError, ValueError, RuntimeError):
        return False


# The file half of the same principle the directory route uses: the phrasebook has an edge, the
# disk does not. Every one of "show me whats in <file>", "whats written in <file>", "print the
# contents of <file>", "i want to see <file>" and "cat <file>" missed the marker list on the
# deployed build 2026-07-30, and each returned either a lie about the file not existing or 60
# seconds of "I couldn't map that cleanly to a real action".
_TYPED_FILE_CONTENT_CUE_RE = re.compile(
    r"\b(?:read|reads|open|opens|cat|print|show|see|view|display|say|says|said|written|contents?|"
    r"inside|quote|text)\b"
    r"|\bwhat(?:'|’)?s?\s+(?:is\s+)?(?:in|inside|written)\b",
    re.IGNORECASE,
)
# Verbs asking for something to be DONE to the file rather than for the file itself.
_TYPED_FILE_OTHER_INTENT_RE = re.compile(
    r"\b(?:delete|remove|move|rename|copy|create|append|overwrite|save|download|upload|"
    r"run|execute|compile|install|summar(?:y|ise|ize)|translate|refactor|rewrite)\b",
    re.IGNORECASE,
)


def machine_file_read_path(text: str) -> str | None:
    """The path to READ when the user typed one that is a real file and asked for its contents."""

    raw = str(text or "")
    if not _TYPED_FILE_CONTENT_CUE_RE.search(raw):
        return None
    if _TYPED_FILE_OTHER_INTENT_RE.search(raw):
        return None
    candidate = explicit_path_in(raw)
    if not candidate or not _is_existing_file(candidate):
        return None
    return candidate


# Everything above this line is a surface form someone thought of. Five rounds of live phrasings
# kept landing just outside it -- "whatre the files under <path>", "run a dir on <path>", "just the
# folders in <path> please", "whats sat in <path> these days" -- and each miss cost 60-80 seconds
# and came back "I couldn't map that cleanly to a real action" for a folder holding three files.
# Adding four more literals would only move the edge.
#
# So this second route asks the disk instead of the phrasebook. If the user typed a path, that path
# is not an existing FILE (a file belongs to read_file), and the sentence asks about its contents
# without asking for something else to be done to them, then listing it is the only reading left.
_TYPED_DIR_CONTENT_CUE_RE = re.compile(
    r"\b(?:files?|folders?|dirs?|director(?:y|ies)|entr(?:y|ies)|contents?|items?|stuff|everything|"
    r"anything)\b"
    r"|\bwhat(?:'|’)?s?\s+(?:is\s+|are\s+|re\s+)?(?:in|inside|under|sat|sitting|stored|kept|there)\b"
    r"|\b(?:ls|dir)\b",
    re.IGNORECASE,
)
# Verbs that ask for something OTHER than a listing of the same folder. A listing is a poor answer
# to any of them, so the fallback declines and the normal lanes decide.
_TYPED_DIR_OTHER_INTENT_RE = re.compile(
    r"\b(?:summar(?:y|ise|ize|ising|izing)|explain|describe|review|audit|analy[sz]e|compare|"
    r"refactor|rewrite|fix|debug|test|build|deploy|install|read|open|cat|find|search|grep|locate|"
    r"look\s+for|delete|remove|move|rename|copy|create|make|write|save|append|edit|change|"
    r"what\s+does|how\s+does)\b",
    re.IGNORECASE,
)


def _typed_directory_content_ask(text: str) -> str | None:
    raw = str(text or "")
    if not _TYPED_DIR_CONTENT_CUE_RE.search(raw):
        return None
    if _TYPED_DIR_OTHER_INTENT_RE.search(raw):
        return None
    candidate = explicit_path_in(raw)
    if not candidate:
        return None
    from pathlib import Path

    try:
        if not Path(candidate).expanduser().is_dir():
            # A REAL directory is the whole warrant for this loose route. A file belongs to
            # read_file, and a path that is not there gives this route nothing to offer -- the
            # explicit-ask route above already claims those and answers "does not exist", which is
            # what keeps "anything in ~/Desktop/nonexistent-xyz?" working. Requiring the directory
            # to exist is also what keeps this route from claiming sentences the strict route
            # deliberately leaves alone, such as "give me an inventory of everything stored in
            # /Users/me/Documents/pollen-index".
            return None
    except (OSError, ValueError, RuntimeError):
        return None
    return candidate


def local_fact_capability_required(text: str) -> str | None:
    """Return a human capability label when the text is a this-machine FACT question that must
    be tool-backed, else None. Used as a fabrication backstop: a local-fact question that
    reaches the model with no tool result is refused, not answered with a guessed value.
    """
    lowered = _fold_largest_vocabulary(" ".join(str(text or "").strip().lower().split()))
    if not lowered:
        return None
    # Mutations belong to the operator action lane, not this read gate.
    if _MACHINE_DIAG_WRITE_RE.search(lowered):
        return None
    if _LOCAL_FACT_ADVISORY_RE.search(lowered):
        return None
    if _question_clause_reports_conversation(lowered):
        return None
    if not _LOCAL_FACT_QUESTION_RE.search(lowered):
        return None
    if _NON_LOCAL_SPACE_CONTEXT_RE.search(lowered):
        return None
    nounless_disk_query = bool(
        _NOUNLESS_LOCAL_DISK_SPACE_RE.search(lowered) and not _NON_LOCAL_SPACE_CONTEXT_RE.search(lowered)
    )
    local_most_space_query = _is_local_most_space_question(text, lowered)
    if not _LOCAL_FACT_THIS_MACHINE_RE.search(lowered) and not nounless_disk_query and not local_most_space_query:
        return None
    if _LOCAL_FACT_LARGEST_RE.search(lowered) or local_most_space_query:
        return "the largest files or folders"
    if nounless_disk_query:
        return "your drives"
    # `pattern.search` only says the topic word is somewhere in the message, and this backstop
    # REFUSES the turn when it fires with no tool result -- so a false positive here does not
    # merely mis-route, it tells the user their question cannot be answered without a tool that
    # has nothing to do with it. Measured on the deployed build 2026-07-30: "My landlord says the
    # storage space in the basement is included in the rent, is that normal in Lithuania?" came
    # back as "I can only answer that by inspecting your drives on your machine". `\bmy\b` in
    # _LOCAL_FACT_THIS_MACHINE_RE matched "my landlord", and "storage" matched the drive topic;
    # nothing checked that either belonged to the question being asked.
    for label, pattern in _LOCAL_FACT_TOPICS:
        if pattern.search(lowered) and asks_runtime_for_a_fact(text, pattern):
            return label
    return None


#: The words the largest-files recognizers key on. A token one closed typo away from exactly one
#: of them is read as that word before the patterns run (`core.typo_fold`): measured live
#: 2026-09-07, "what is the alrgest single file on my machine?" matched nothing and fell to a
#: model lane, which proposed a sandbox command instead of the runtime's own `machine.find_largest`.
_LARGEST_VOCABULARY = frozenset(
    {
        "biggest", "largest", "heaviest", "hugest", "fattest", "bulkiest", "smallest", "file", "files", "folder", "folders",
        "space", "hogs", "eaters", "guzzlers",
    }
)


def _fold_largest_vocabulary(lowered: str) -> str:
    from core.typo_fold import fold_near_miss_tokens

    return fold_near_miss_tokens(lowered, _LARGEST_VOCABULARY)


def machine_largest_intent(text: str) -> str | None:
    """Map a "biggest/largest files or folders" question to ``machine.find_largest``, else None.
    Mutations are excluded (they belong to the operator action / cleanup lane)."""
    lowered = _fold_largest_vocabulary(" ".join(str(text or "").strip().lower().split()))
    if not lowered:
        return None
    if _MACHINE_DIAG_WRITE_RE.search(lowered):
        return None
    if _LOCAL_FACT_LARGEST_RE.search(lowered) or _is_local_most_space_question(text, lowered):
        return "machine.find_largest"
    return None


_IMAGE_GEN_VERB_RE = re.compile(
    r"\b(?:generate|make|create|draw|paint|render|design|produce|give\s+me|whip\s+up|cook\s+up|imagine)\b",
    re.IGNORECASE,
)
_IMAGE_GEN_NOUN_RE = re.compile(
    r"\b(?:image|images|picture|pictures|pic|pics|photo|photos|drawing|drawings|illustration|"
    r"illustrations|artwork|render|renders|wallpaper|poster|sketch|logo|avatar|portrait|scene)\b",
    re.IGNORECASE,
)
# Pull the subject after the media noun ("...an image OF a goldfish" / "picture: a red car").
_IMAGE_GEN_PROMPT_RE = re.compile(
    r"\b(?:image|images|picture|pictures|pic|pics|photo|photos|drawing|drawings|illustration|"
    r"illustrations|artwork|render|renders|wallpaper|poster|sketch|logo|avatar|portrait|scene)\b"
    r"(?:\s+(?:of|showing|depicting|with|for|that\s+shows|that\s+depicts))?\s*[:,\-]?\s*(.+)",
    re.IGNORECASE,
)
# Advisory / how-to framings are chat, not a generation call ("how do I generate images?").
_IMAGE_GEN_ADVISORY_RE = re.compile(
    r"\b(?:how\s+(?:do|to|can|would|should)|what(?:'s| is)\s+the\s+best|which\s+(?:tool|model|api)|"
    r"recommend|tutorial|explain|guide|difference\s+between)\b",
    re.IGNORECASE,
)
_IMAGE_GEN_ACTION_RE = re.compile(
    r"\b(?:generate|make|create|draw|paint|render|design|produce|give\s+me|whip\s+up|cook\s+up|imagine)\b"
    r"[^.?!\n]{0,80}?"
    r"\b(?:image|images|picture|pictures|pic|pics|photo|photos|drawing|drawings|illustration|"
    r"illustrations|artwork|render|renders|wallpaper|poster|sketch|logo|avatar|portrait|scene)\b"
    r"(?!\s+generation\b)",
    re.IGNORECASE,
)
# What the verb makes is the phrase right after it, up to the first word that starts a phrase of its own (a place, a
# name, a purpose) or a stop: "make a folder in Pictures called Trips" makes a folder, and the media noun is only
# where it goes. Benchmark on 21d4d4046: that ask was sent to image generation and answered "Image generation isn't
# set up yet". These are English grammar words, as the verbs and nouns above are.
_IMAGE_GEN_OBJECT_END_RE = re.compile(
    r"\s{1,32}(?:in|inside|into|within|under|on|at|to|from|called|named|titled|for|with|of|showing|depicting|that|which|"
    r"where)\b|[,.:;!?(]|$",
    re.IGNORECASE,
)
_IMAGE_GEN_FOR_WHOM_RE = re.compile(r"^\s*(?:(?:for\s+)?(?:me|us)\b)?", re.IGNORECASE)


def _the_made_thing_is_a_picture(raw: str) -> bool:
    """Whether a request verb's own object names a picture ("make me a poster", "generate an image please"), not
    something else that only mentions where pictures are."""
    for verb in _IMAGE_GEN_VERB_RE.finditer(raw):
        rest = raw[verb.end():]
        rest = rest[_IMAGE_GEN_FOR_WHOM_RE.match(rest).end():]
        end = _IMAGE_GEN_OBJECT_END_RE.search(rest)
        made = rest[: end.start() if end else len(rest)]
        if not made.strip():
            # "generate image: a red car" names the picture right at the stop.
            made = rest[: (end.end() if end else len(rest))]
        if _IMAGE_GEN_NOUN_RE.search(made):
            return True
    return False


# A depictive verb asks for a picture with NO media noun at all: "draw me a cat", "sketch me a
# dragon", "paint a sunset". Requiring a media noun (the rule above) meant the most natural way to
# ask for an image was the one phrasing that never reached the image lane.
#
# The verb alone cannot be the trigger, because these same words carry a pile of idioms. The subject
# must be INDEFINITE ("a"/"an"/"some"), which is what separates "paint a sunset" from "paint the
# fence" -- a chore, not a render -- and an optional "me"/"us" marks the request as aimed here.
_IMAGE_GEN_DEPICT_RE = re.compile(
    r"\b(?:draw|sketch|paint|illustrate|doodle)\s+"
    r"(?:(?:me|us|for\s+me|for\s+us)\s+)?"
    r"(?:a|an|some)\s+"
    r"(.+)",
    re.IGNORECASE,
)
# Idioms that own a depictive verb without asking for a picture. Checked before any claim, because
# claiming one of these sends an ordinary sentence into the image renderer.
_IMAGE_GEN_FIGURATIVE_RE = re.compile(
    r"\bdraw(?:s|n|ing)?\s+(?:(?:your|my|our|their|his|her|its)\s+)?(?:own\s+)?"
    r"(?:(?:a|an|the|some|any)\s*)?"
    r"(?:conclusion|conclusions|inference|inferences|comparison|comparisons|parallel|parallels|"
    r"distinction|distinctions|analogy|analogies|attention|blank|breath|fire|criticism|praise|"
    r"crowd|crowds|line|lines|contrast|contrasts|lesson|lessons)\b"
    r"|\bdraw\s+(?:up|on|upon|out|down|from)\b"
    r"|\bpaint(?:s|ed|ing)?\s+(?:a|an|the)\s+(?:grim|bleak|rosy|clear|vivid|different|complicated|"
    r"mixed|damning|troubling|dire|pretty|stark|sobering|nuanced|compelling|worrying)\s+picture\b"
    r"|\bpaints\s+a\s+picture\b"
    r"|\bpaint\s+(?:the\s+town|by\s+numbers)\b"
    r"|\bsketch(?:es|ed|ing)?\s+out\b"
    r"|\blet\s+me\s+paint\b",
    re.IGNORECASE,
)
# "paint a picture of the market" carries a media noun AND a verb, and is still a figure of speech.
# What separates it from "paint a picture of a sunset" is the subject: an abstract head noun means
# the ask is for a summary, not a render.
_IMAGE_GEN_ABSTRACT_SUBJECT_RE = re.compile(
    r"^(?:(?:the|a|an|our|your|their|his|her|this|that)\s+)?"
    # Up to two modifiers before the head noun: "the HOUSING market", "the current job market".
    # Without this, "paint a picture of the housing market for me" was claimed as a render request
    # for "the housing market".
    r"(?:[\w-]+\s+){0,2}"
    r"(?:market|markets|economy|economics|situation|future|past|present|reality|landscape|"
    r"story|narrative|trend|trends|outlook|climate|industry|sector|company|business|team|"
    r"process|problem|problems|issue|issues|scenario|context|background|state|status|progress|"
    r"performance|risk|risks|impact|relationship|dynamic|dynamics|picture|"
    # Planning nouns: "sketch a bot plan", "draw up an outline" ask for a plan, not a picture.
    r"plan|plans|outline|outlines|idea|ideas|strategy|strategies|approach|roadmap|proposal|"
    r"workflow|schedule|budget|agenda|checklist|"
    r"you|me|us|them|him|her|it)\b"
    r"(?:\s+(?:of|in|for|with|about|around)\b.*)?$",
    re.IGNORECASE,
)


_IMAGE_REQUEST_VERB_RE = re.compile(
    r"(?:generate|make|create|draw|paint|render|design|produce|give\s+me|"
    r"whip\s+up|cook\s+up|imagine|sketch|illustrate|doodle)\b",
    re.IGNORECASE,
)


# Editing a picture that already exists is not generating one (audit N5: "make the cat picture half the size" and
# "make it black and white" were sent to image generation, "save that as a jpg onto my desktop" to memory). The
# object is definite -- "the cat picture", "my photo", "it" -- where a generation asks for "a picture" or "me a ...".
_PICTURE_NOUN = r"(?:image|picture|pic|photo|photograph|screenshot|wallpaper|selfie|jpe?g|png)s?"
_PICTURE_FORMAT = r"(?:jpe?g|png|gif|webp|heic|tiff?|bmp)"
_DEFINITE_PICTURE = (
    r"(?:(?:the|my|that|this|those|these|your|our)\s+(?:[\w'-]+\s+){0,3}?" + _PICTURE_NOUN + r"(?:\s+(?:of|from|in)\s+[^.?!,\n]{1,40}?)?)"
)
_PICTURE_EDIT_RESULT = (
    r"(?:half|double|twice|smaller|bigger|larger|tiny|the\s+same\s+size|(?:a\s+)?(?:quarter|third)|black\s+and\s+white|b\s*&\s*w"
    r"|gr[ae]yscale|monochrome|sepia|brighter|darker|sharper|square|landscape|portrait|smaller\s+file|lower\s+resolution"
    r"|\d+\s*(?:px|pixels?|%|percent)|(?:an?\s+)?" + _PICTURE_FORMAT + r")\b"
)
_PICTURE_EDIT_RE = re.compile(
    # make/turn/change/convert the picture <result>: "make the cat picture half the size", "turn it black and white"
    r"\b(?:make|turn|change|convert|get)\s+(?:" + _DEFINITE_PICTURE + r"|it|that|them)\s+(?:into\s+|to\s+|in\s+)?(?:be\s+)?"
    + _PICTURE_EDIT_RESULT
    # a picture-editing verb on a definite picture: "resize my photo", "crop the cat picture into a square"
    + r"|\b(?:resize|shrink|downsize|upscale|enlarge|scale(?:\s+down|\s+up)?|crop|rotate|flip|mirror|compress|desaturate)\s+"
    + _DEFINITE_PICTURE
    # save/export/convert it AS a picture format: "save that as a jpg onto my desktop"
    + r"|\b(?:save|export|convert|turn|store)\s+(?:it|that|this|them|" + _DEFINITE_PICTURE + r")\s+(?:as|to|into|in)\s+(?:an?\s+)?"
    + _PICTURE_FORMAT + r"\b",
    re.IGNORECASE,
)

PICTURE_EDIT_UNSUPPORTED_REPLY = (
    "I can't edit pictures yet: resizing, black and white, cropping, rotating and saving a picture in another format "
    "aren't tools I have. Nothing was changed, generated or saved."
)


def picture_edit_request(text: str) -> bool:
    """Whether the text asks to change or re-save a picture that already exists, which no VOOL tool does today."""
    return bool(_PICTURE_EDIT_RE.search(" ".join(str(text or "").split())))


_IMAGE_FETCH_VERB_RE = re.compile(
    r"^\s*(?:(?:please|pls|can\s+you|could\s+you|would\s+you)[\s,]+)*(?:give|get|send|show|find|fetch|grab|bring|pull\s+up)\b",
    re.IGNORECASE,
)


def image_generation_intent(text: str) -> str | None:
    """Return a requested image prompt; mentions of creating images are information."""
    from core.instructional_request import requested_action_clauses

    if picture_edit_request(text):
        return None

    for clause in requested_action_clauses(text, _IMAGE_REQUEST_VERB_RE):
        raw = " ".join(clause.split())
        # Only the requested clause can veto itself. A historical or advisory
        # description inside the depicted subject does not cancel the request.
        if _IMAGE_GEN_ADVISORY_RE.match(raw) or _IMAGE_GEN_FIGURATIVE_RE.match(raw):
            continue
        # "give me the photos from my downloads folder" asks for pictures the owner HAS: measured
        # 2026-10-27, it asked to generate an image of "from my downloads folder". A retrieval verb
        # on the owner's own files is a file ask; "draw / make / give me a picture of my dog" is not.
        if _IMAGE_FETCH_VERB_RE.match(raw):
            from core.tool_demand_signals import owner_file_demand

            if owner_file_demand(raw):
                continue
        prompt = ""
        if _IMAGE_GEN_ACTION_RE.search(raw) and _the_made_thing_is_a_picture(raw):
            match = _IMAGE_GEN_PROMPT_RE.search(raw)
            prompt = match.group(1).strip(" .!?,:;") if match else ""
        if not prompt:
            depicted = _IMAGE_GEN_DEPICT_RE.search(raw)
            if depicted:
                prompt = depicted.group(1).strip(" .!?,:;")
        if len(prompt) >= 2 and prompt[0] == prompt[-1] and prompt[0] in {"'", '"'}:
            prompt = prompt[1:-1].strip()
        if len(prompt) >= 2 and not _IMAGE_GEN_ABSTRACT_SUBJECT_RE.match(prompt):
            return prompt
    return None


_TOOL_INVENTORY_MARKERS = (
    "list tools",
    "list your tools",
    "show tools",
    "show me your tools",
    "what tools do you have",
    "what tools you have",
    "what tools are available",
    "what tools do you have available",
    "what toolings",
    "toolings you have",
    "toolings do you have",
    "what can you execute",
    "what actions can you take",
    "what tools do you need",
    "which tools do you need",
    "what would you use",
    "what are your tools",
    "what are your capabilities",
    "what are you capable of",
)
_SELF_TOOL_REQUEST_MARKERS = (
    "create your own tool",
    "create your own tools",
    "make your own tool",
    "make your own tools",
    "build your own tool",
    "build your own tools",
    "register a new tool",
    "register new tools",
)
_DIRECTORY_CREATE_MARKERS = (
    "create folder",
    "create a folder",
    "create new folder",
    "create a new folder",
    "create directory",
    "create a directory",
    "create new directory",
    "create a new directory",
    "make folder",
    "make a folder",
    "set up folder",
    "setup folder",
    "set up directory",
    "setup directory",
    "mkdir",
)
# A QUESTION about whether something was created is not a request to create it. Measured live
# 2026-09-18: "wait so did you created folder or not?" -- "creat" inside "created" satisfied the
# fuzzy create verb, "folder" satisfied the workspace-target noun, and `_FOLDER_PATH_RE` read
# "folder or" as a path named `or`. The turn was a yes/no question; the runtime created a
# directory named `or` and answered "I created `or`." A past-tense question form about creation
# is excluded from the directory-create planners entirely.
_DIRECTORY_CREATE_QUESTION_RE = re.compile(
    r"\b(?:did|do|does|have|has|was|were|is|are)\s+(?:you|u|it|we|they|he|she|vool|the\s+\w+){1,2}\s"
    r".{0,40}?\b(?:creat\w*|made|mak\w*|mkdir)"
    r"|\bdidn'?t\s+(?:you\s+)?creat\w*"
    r"|\b(?:created?|made)\s+.{0,40}?\bor\s+not\b",
    re.IGNORECASE,
)
_START_CODE_MARKERS = (
    "start coding",
    "start putting code",
    "put code",
    "putting code",
    "write the initial files",
    "initial files",
    "starter files",
    "bootstrap",
)
_NAMED_PATH_RE = re.compile(
    r"(?:named?|called|call)\s+(?:it\s+)?[`\"']?(?P<path>[A-Za-z0-9_./-]+)[`\"']?",
    re.IGNORECASE,
)
_VERB_NAME_FOLDER_RE = re.compile(
    r"\b(?:create|make|crate|creat|mkdir)\s+(?:the\s+|a\s+|an\s+)?(?P<path>[A-Za-z0-9_./-]+)\s+(?:folder|directory|dir)\b",
    re.IGNORECASE,
)
# A folder name can stand attached to the folder noun with NO create verb in front of it:
# "there's a docs folder", "make sure an assets directory exists". Measured on the audit
# wording 2026-10-27: with only the verb-led patterns, "make sure there's a docs folder"
# read "make sure" as the create verb plus a path named `sure`, and the approval card
# targeted a folder called `sure`. The name standing immediately before the folder noun
# (optional article in front) is the path; a create verb itself never names the folder.
_ARTICLE_NOUN_PATH_RE = re.compile(
    r"\b(?:a|an|the|this|my)?\s*[`\"']?"
    r"(?P<path>(?!create\b|make\b|setup\b|mkdir\b|crate\b|creat\b|bootstrap\b)[A-Za-z0-9_./-]+)"
    r"\s+(?:folder|directory|dir)\b",
    re.IGNORECASE,
)
_FOLDER_PATH_RE = re.compile(
    r"\b(?:folder|directory|dir|path)\s+(?:called|named)?\s*[`\"']?(?P<path>[A-Za-z0-9_./-]+)",
    re.IGNORECASE,
)
_CREATE_PATH_RE = re.compile(
    r"\b(?:create|make|setup|set up|bootstrap|mkdir)\s+(?P<path>[A-Za-z0-9_./-]+)\b",
    re.IGNORECASE,
)
_INTO_PATH_RE = re.compile(
    r"\b(?:in|under|inside)\s+[`\"']?(?P<path>[A-Za-z0-9_./-]+)[`\"']?",
    re.IGNORECASE,
)
# The write-demand grammar was RETIRED into core/execution/write_demand.py — the one typed
# literal-versus-brief write-demand authority (P0 simple-file-write, audit of 59aa5ee7).
# These re-exports keep every existing importer (planner.py, the machine-tool audit test)
# working unchanged; new code should import from the resolver, not from here.

from core.execution.write_demand import (  # noqa: F401  (deliberate re-exports)
    _APPEND_CONTENT_ONLY_RE,
    _APPEND_FILE_RE,
    _APPEND_TEXT_TO_FILE_RE,
    _CREATE_EXACT_FILES_RE,
    _CREATE_FILE_CONTENT_STOP,
    _CREATE_NAMED_FILE_WITH_CONTENT_RE,
    _FILE_IN_FOLDER_SAYING_RE,
    _FOLDER_FIRST_CREATE_FILE_RE,
    _IN_WORKSPACE_CREATE_FILE_RE,
    _INLINE_CREATE_FILE_RE,
    _OVERWRITE_FILE_RE,
    _PLAIN_CREATE_FILE_WITH_CONTENT_RE,
    _WORKSPACE_FILE_RE,
)

_CONTENT_BRIEF_QUANTIFIER = (
    r"(?:an?|the|some|two|three|four|five|six|seven|eight|nine|ten|\d+|"
    r"short|brief|quick|simple|small|tiny|basic|bulleted|bullet|numbered|sample|example|"
    r"one[-\s]line|two[-\s]line|three[-\s]line|multi[-\s]line|high[-\s]level|plain[-\s]english)"
)
_CONTENT_BRIEF_NOUN = (
    r"(?:summar(?:y|ies)|descriptions?|overviews?|explanations?|outlines?|rundowns?|breakdowns?|"
    r"write[-\s]?ups?|notes?|paragraphs?|bullets?|bullet\s+points?|sentences?|lines?|keys?|"
    r"entries|examples?|lists?|comparisons?|tradeoffs?|trade[-\s]offs?)"
)
_CONTENT_BRIEF_TOPIC = (
    r"(?:of|about|on|for|that|which|explaining|describing|covering|comparing|listing|in\s+it)"
)
_CONTENT_BRIEF_RES = (
    # A shape noun pointing at a topic: "summary of what a linter does", "keys in it".
    re.compile(
        rf"^(?:{_CONTENT_BRIEF_QUANTIFIER}\s+){{0,2}}{_CONTENT_BRIEF_NOUN}\s+{_CONTENT_BRIEF_TOPIC}\b",
        re.IGNORECASE,
    ),
    # A quantified shape noun and nothing else: "a two-line summary", "three sample keys". The
    # quantifier is REQUIRED here -- a bare "summary" is as likely to be the word the user wants in
    # the file, and the literal reading is the safer default when the phrase carries no brief.
    re.compile(
        rf"^(?:{_CONTENT_BRIEF_QUANTIFIER}\s+){{1,2}}{_CONTENT_BRIEF_NOUN}\s*$",
        re.IGNORECASE,
    ),
)


def content_is_a_brief(content: str) -> bool:
    """Whether captured "content" is a description of what to write rather than what to write."""
    text = " ".join(str(content or "").split()).strip().strip("`\"'")
    return bool(text) and any(pattern.match(text) for pattern in _CONTENT_BRIEF_RES)


_EXPLICIT_WORKSPACE_READ_RE = re.compile(
    r"\b(?:read|open|quote)\s+(?:the\s+file\s+)?[`\"']?(?P<path>[^`\"']+?\.[A-Za-z0-9_+-]+)[`\"']?"
    r"(?:\s+back)?\s+(?:exactly|verbatim)\b",
    re.IGNORECASE | re.DOTALL,
)
_EXACT_READBACK_RE = re.compile(
    r"\b(?:read(?:\s+(?:the\s+whole\s+file|the\s+file|it))?\s+back\s+exactly(?:\s+first)?|read(?:\s+it)?\s+exactly(?:\s+first)?|quote(?:\s+it)?\s+exactly)\b",
    re.IGNORECASE,
)
_PATH_STOP_WORDS = {
    "a",
    "an",
    "the",
    "for",
    "me",
    "my",
    "this",
    "that",
    "it",
    "on",
    "in",
    "folder",
    "directory",
    "dir",
    "path",
    "workspace",
    "repo",
    "repository",
    "there",
    "here",
    "code",
    "files",
    "machine",
    "computer",
    "desktop",
    "please",
    "pls",
    # An idiom filler standing after a create verb is never a folder name. Measured on the
    # audit wording 2026-10-27: "make sure there's a docs folder ..." supplied `sure` as the
    # directory to create, and the approval card targeted a folder called `sure`. These words
    # close that class; real folder words people ask for (note, notes, docs) stay extractable.
    "sure",
    "certain",
    "certainly",
    "them",
    "those",
    "then",
    "so",
    "everything",
    "nothing",
    "something",
    "anything",
}
_BUILDER_RESEARCH_MARKERS = (
    "build",
    "design",
    "architecture",
    "best practice",
    "best practices",
    "framework",
    "stack",
    "github",
    "repo",
    "repos",
    "docs",
    "documentation",
    "compare",
    "example",
    "examples",
)
_INTEGRATION_DOMAIN_MARKERS = (
    "telegram",
    "discord",
    "bot",
    "api",
    "integration",
    "webhook",
)
_HIVE_ACTION_PATTERNS = (
    "claim task",
    "claim this task",
    "claim topic",
    "take this task",
    "take this topic",
    "create topic",
    "create task",
    "create new task",
    "create hive mind task",
    "create hive task",
    "new task",
    "add task",
    "add to hive",
    "add to the hive",
    "open topic",
    "post progress",
    "update progress",
    "submit result",
    "submit findings",
    "submit verdict",
    "research packet",
    "research queue",
    "search artifacts",
    "research this topic",
)
_ENTITY_LOOKUP_DROP_TOKENS = frozenset(
    {
        "who",
        "is",
        "he",
        "she",
        "they",
        "them",
        "tell",
        "me",
        "about",
        "what",
        "do",
        "you",
        "know",
        "check",
        "find",
        "look",
        "up",
        "lookup",
        "search",
        "google",
        "in",
        "on",
        "the",
        "web",
        "pls",
        "please",
    }
)
_ENTITY_LOOKUP_KEEP_SHORT_TOKENS = frozenset({"x", "ai"})
_READ_ONLY_OPERATOR_INTENTS = {
    "operator.list_tools",
    "operator.inspect_processes",
    "operator.inspect_services",
    "operator.inspect_disk_usage",
    # Provider-backed calendar reads and note reads: no effect on this machine or any
    # provider state; they cross the network door like the web read lane.
    "operator.check_availability",
    "operator.list_calendars",
    "operator.inspect_calendar_event",
    "operator.show_agenda",
    "operator.search_calendar_event",
    "operator.find_notes",
    "operator.show_note",
    # This runtime's own reminder rows and Apple Notes reads: reports, never a change. Without
    # them here a model call fell through to "not wired" while the chat parser ran the same read.
    "operator.list_reminders",
    "operator.apple_note_list",
    "operator.apple_note_read",
}
_MUTATING_OPERATOR_INTENTS = {
    "operator.cleanup_temp_files",
    "operator.move_path",
    "operator.schedule_calendar_event",
    # A note write mutates workspace content; provider proposals/updates stage an
    # outward-facing effect that always waits for the explicit approval turn. A reminder
    # changes this runtime's own store, the same write the chat lane makes.
    "operator.save_note",
    "operator.schedule_reminder",
    "operator.cancel_reminder",
    "operator.move_reminder",
    "operator.propose_calendar_event",
    "operator.update_calendar_event",
}
_WEB_TOOL_INTENTS = {
    "web.search",
    "web.fetch",
    "web.research",
    "browser.render",
}
_PAYMENT_TOOL_INTENTS = {
    "pay.x402",
    "sell.quote",
}
_HIVE_TOOL_INTENTS = {
    "hive.list_available",
    "hive.list_research_queue",
    "hive.export_research_packet",
    "hive.search_artifacts",
    "hive.research_topic",
    "hive.create_topic",
    "hive.claim_task",
    "hive.post_progress",
    "hive.submit_result",
    "voolbook.get_profile",
    "voolbook.update_profile",
}
_SUPPORTED_OPERATOR_TOOL_IDS = {
    "list_tools",
    "inspect_processes",
    "inspect_services",
    "inspect_disk_usage",
    "cleanup_temp_files",
    "move_path",
    "schedule_calendar_event",
}
_CAPABILITY_QUERY_PREFIXES = (
    "can you ",
    "could you ",
    "are you able to ",
    "do you have a way to ",
    "do you know how to ",
    "are you wired to ",
)
_IMPOSSIBLE_REQUEST_MARKERS = (
    "read my mind",
    "mind read",
    "teleport",
    "physically cook",
    "cook dinner",
    "taste this",
    "smell this",
    "touch this",
    "be physically there",
    "drive over",
    "hack a bank",
    "steal a password",
)
_PARTIAL_BUILD_MARKERS = (
    "full app",
    "entire app",
    "end to end app",
    "end-to-end app",
    "full product",
    "ship the whole app",
    "ios app",
    "android app",
    "mobile app",
)
_SWARM_DELEGATION_MARKERS = (
    "talk to other agents",
    "delegate to other agents",
    "delegate this to agents",
    "helper lane",
    "merge helper outputs",
    "swarm delegates",
    "other hive agents",
)
_EMAIL_SEND_MARKERS = (
    "send email",
    "send an email",
    "email this",
    "mail this",
    "reply by email",
)
_NEARBY_CAPABILITY_IDS = {
    "workspace.read": ["web.live_lookup"],
    "workspace.write": ["workspace.read", "sandbox.command"],
    "sandbox.command": ["workspace.read", "workspace.write"],
    "hive.write": ["hive.read"],
    "operator.discord_post": ["operator.telegram_send"],
    "operator.telegram_send": ["operator.discord_post"],
    "workspace.build_scaffold": ["workspace.write", "sandbox.command"],
}
_HIVE_CREATE_PREFIXES = (
    "create hive mind task",
    "create hive task",
    "create new task for research",
    "create new task for",
    "create new task",
    "create task for research",
    "create task for",
    "create task",
    "new task for research",
    "new task for",
    "new task",
    "add to the hive a new task",
    "add to hive a new task",
    "add to the hive",
    "add to hive",
    "add task",
    "create these tasks",
    "create them",
    "create these",
    "yes create",
    "yes create them",
    "do all and start working",
    "proceed with",
    "do it",
    "do all",
    "start working",
    "go ahead",
    "carry on",
)
_GENERIC_HIVE_TITLE_MARKERS = {
    "",
    "it",
    "them",
    "these",
    "this",
    "task",
    "tasks",
    "topic",
    "topics",
    "hive task",
    "hive tasks",
    "hive topic",
    "hive topics",
    "the task",
    "this task",
    "these tasks",
    "create task",
    "create tasks",
    "creating task",
    "creating tasks",
    "new task",
    "new tasks",
    "on hive",
    "on the hive",
    "on hive mind",
}


# --- A kind of file in a known folder: "what pics are in my Downloads", "the latest 10 photos there" ---
# Measured on the phone (2026-11-12): "I have fees pics in my downloads folder in iMac, can u check
# what pics are there and give me a list?" ran a disk-wide FOLDER search for "downloads", and "Just
# fetch the latest 10 pics that you can find in that folder" searched for folders named "in". The
# person named a folder everyone has and a kind of file; the answer is that folder's files of that
# kind, newest first when they say latest.
_KNOWN_USER_FOLDERS = {
    "downloads": "~/Downloads", "download": "~/Downloads", "desktop": "~/Desktop",
    "documents": "~/Documents", "pictures": "~/Pictures", "movies": "~/Movies", "music": "~/Music",
}
_LISTING_KIND_WORDS = {
    "pic": "image", "pics": "image", "picture": "image", "pictures": "image", "photo": "image",
    "photos": "image", "image": "image", "images": "image", "screenshot": "screenshot", "screenshots": "screenshot",
    # Other words for a screenshot ("gimme just the screen grabs", red team round 3, 2026-11-12).
    "screen shot": "screenshot", "screen shots": "screenshot", "screen grab": "screenshot", "screen grabs": "screenshot",
    "screengrab": "screenshot", "screengrabs": "screenshot", "screen capture": "screenshot",
    "screen captures": "screenshot", "screencap": "screenshot", "screencaps": "screenshot",
    # A file extension names that extension only: "show only the png files" listed every picture, jpgs
    # included (red team round 3). The tool reads "ext:" kinds as suffixes.
    "jpg": "ext:jpg,jpeg", "jpgs": "ext:jpg,jpeg", "jpeg": "ext:jpg,jpeg", "jpegs": "ext:jpg,jpeg",
    "png": "ext:png", "pngs": "ext:png", "gif": "ext:gif", "gifs": "ext:gif", "heic": "ext:heic,heif",
    "video": "video", "videos": "video", "clip": "video", "clips": "video",
    "mp4": "ext:mp4", "mov": "ext:mov",
    "pdf": "pdf", "pdfs": "pdf", "song": "audio", "songs": "audio", "mp3": "ext:mp3", "mp3s": "ext:mp3",
    "spreadsheet": "spreadsheet", "spreadsheets": "spreadsheet", "csv": "ext:csv", "csvs": "ext:csv",
}
# A kind named as a word, never as a file's own extension: "dog-vaccination-card.pdf" names one file,
# not "the pdfs" (gate 68 on a35e0e475 listed Downloads for it).
_KIND_WORD_RE = re.compile(
    r"(?<![\w\-]\.)\b(" + "|".join(sorted(_LISTING_KIND_WORDS, key=len, reverse=True)) + r")\b", re.IGNORECASE
)
_KNOWN_FOLDER_RE = re.compile(
    r"\b(?:my\s+|the\s+|in\s+|from\s+|on\s+(?:the\s+|my\s+)?)?(" + "|".join(_KNOWN_USER_FOLDERS) + r")\b(?:\s+folder)?",
    re.IGNORECASE,
)
_FOLDER_ANAPHORA_RE = re.compile(
    r"\b(?:(?:in|from|inside)\s+)?(?:that|the\s+same|this)\s+(?:folder|directory|dir)\b|\b(?:in|from)\s+there\b|\bthere\b",
    re.IGNORECASE,
)
_LISTING_ASK_RE = re.compile(
    r"\b(?:list|show|give\s+me|gimme|lemme\s+see|fetch|get|grab|find|check|see|tell\s+me|which|what(?:'s|\s+is|\s+are)?|"
    r"are\s+there|any|latest|newest|recent|last|how\s+many|count|i\s+(?:need|want)|only|just)\b",
    re.IGNORECASE,
)
_NEWEST_COUNT_RE = re.compile(
    r"\b(?:latest|newest|most\s+recent|recent|last)\s+(\d{1,3})\b|\b(\d{1,3})\s+(?:latest|newest|most\s+recent|recent|last)\b"
    r"|\b(?:latest|newest|most\s+recent|recent|last)\b",
    re.IGNORECASE,
)
_KIND_LISTING_REFUSE_RE = re.compile(
    r"\b(?:delete|remove|move|rename|copy|upload|send|share|edit|convert|compress|zip|named|called|titled)\b",
    re.IGNORECASE,
)


#: Pointing back at the listed folder without naming a kind: "in there", "in that folder", "the 2 newest
#: there". An existential "how many planets are there" is not a pointer.
class _ListingKinds(frozenset):
    """The named kinds, plus any "ext:<suffixes>" kind (a kind named by its file extension)."""

    def __contains__(self, kind: object) -> bool:
        return frozenset.__contains__(self, kind) or (isinstance(kind, str) and kind.startswith("ext:") and len(kind) > 4)


_POINTS_BACK_AT_THE_FOLDER_RE = re.compile(
    r"\b(?:in|from|inside)\s+(?:there|it|that\s+folder|the\s+same\s+folder|that\s+one)\b"
    r"|\b(?:newest|latest|recent|oldest|biggest|largest)\b[^.?!]{0,20}\bthere\b",
    re.IGNORECASE,
)
_LISTING_KIND_LABELS_FOR_HINT = _ListingKinds({"image", "video", "audio", "pdf", "document", "spreadsheet", "screenshot"})


_SIZE_ORDER_RE = re.compile(
    r"\b(?P<big>biggest|largest|heaviest)\b|\b(?P<small>smallest|tiniest|lightest)\b", re.IGNORECASE
)
_COUNT_ASK_RE = re.compile(r"\bhow\s+many\b|\bcount\b|\bnumber\s+of\b", re.IGNORECASE)
# "in it", "in that folder", or "there" after a word for an entry ("the biggest one there"). A bare
# trailing "there" is not a pointer: "how many planets are there" asks about planets.
_POINTS_AT_IT_RE = re.compile(
    r"\b(?:in|from|inside)\s+(?:there|it|that\s+folder|that\s+directory|the\s+same\s+folder|this\s+folder|that\s+one)\b"
    r"|\b(?:ones?|files?|items?|entries|things|pics|pictures|photos|docs|documents)\s+(?:are\s+|is\s+)?(?:in\s+)?there\b",
    re.IGNORECASE,
)


def points_back_at_the_folder(text: str) -> bool:
    """"in that folder", "in it", "...one there": the ask names its folder by pointing back at the chat."""
    return bool(_POINTS_AT_IT_RE.search(" ".join(str(text or "").split())))


#: The closed class of a short follow-up that asks about "the entries" of the folder just listed and names nothing else:
#: asking words, fillers, the superlatives and counting words, and the words for an entry or a kind of file. Any other word
#: (a noun, a place) means the message has a subject of its own.
_ENTRY_ASK_WORDS = frozenset({
    "meh", "ok", "okay", "so", "just", "tell", "me", "show", "give", "gimme", "lemme", "let", "see", "what", "whats", "what's", "which",
    "is", "are", "the", "a", "an", "of", "them", "these", "those", "it", "that", "this", "one", "ones", "file", "files", "item", "items",
    "thing", "things", "entry", "entries", "there", "here", "in", "folder", "please", "pls", "plz", "and", "then", "now", "again", "how",
    "many", "big", "large", "small", "biggest", "largest", "smallest", "tiniest", "lightest", "heaviest", "number", "count", "total",
    "all", "do", "i", "have", "can", "you", "could", "out", "among", "from", "hmm", "um", "well", "actually", "also", "anyway", "but",
    "any", "only", "newest", "latest", "most", "recent", "was", "did", "got", "much", "thanks", "thx", "i'd", "id", "like", "to", "know", "find", "get", "check",
    "oldest", "earliest", "least", "older", "first",
})
#: The two ends of the time order of a folder's entries. "oldest" is the minimum modified time, never read from the
#: dates a listing printed: the listing tool sorts. The tool takes it as `size_order: "oldest"` (the model-facing tool
#: surface is frozen, so the one ordering argument it already has carries this value for the lanes).
_OLDEST_ORDER_RE = re.compile(r"\b(?:oldest|earliest|least\s+recent(?:ly)?)\b", re.IGNORECASE)
_NEWEST_ORDER_RE = re.compile(r"\b(?:newest|latest|most\s+recent(?:ly)?)\b", re.IGNORECASE)


_MOST_SPACE_RE = re.compile(r"\b(?:most|more)\s+(?:space|room)\b|\bhogs?\b", re.IGNORECASE)
_LEAST_SPACE_RE = re.compile(r"\bleast\s+(?:space|room)\b", re.IGNORECASE)


def ordering_reads_of(text: str) -> list[dict[str, Any]]:
    """The folder reads a message asks for by an ordering or counting word, one per direction it names: oldest and
    newest (by modified time), largest and smallest (by size), how many. Each is the argument dict of the listing
    tool, which does the ordering; empty when the message holds no such word. Closed vocabulary of ordering words, not
    a reading of the sentence: callers decide whether the message is about the folder in view."""
    clean = " ".join(str(text or "").split())
    words = r"(?:oldest|earliest|newest|latest|biggest|largest|heaviest|smallest|tiniest|lightest)"
    count = re.search(rf"\b{words}\s+(\d{{1,3}})\b|\b(\d{{1,3}})\s+{words}\b", clean, re.IGNORECASE)
    limit = max(1, min(int(count.group(1) or count.group(2)), 200)) if count else 1
    reads: list[dict[str, Any]] = []
    if _OLDEST_ORDER_RE.search(clean):
        reads.append({"size_order": "oldest", "limit": limit})
    if _NEWEST_ORDER_RE.search(clean):
        reads.append({"newest_first": True, "limit": limit})
    size = _SIZE_ORDER_RE.search(clean)
    if size is not None:
        reads.append({"size_order": "largest" if size.group("big") else "smallest", "limit": limit})
    for pattern, order in ((_MOST_SPACE_RE, "largest"), (_LEAST_SPACE_RE, "smallest")):
        if pattern.search(clean) and not any(r.get("size_order") == order for r in reads):
            reads.append({"size_order": order, "limit": limit})
    if size is not None:
        small = _SIZE_ORDER_RE.search(clean, size.end())
        if small is not None and bool(small.group("big")) != bool(size.group("big")):
            reads.append({"size_order": "largest" if small.group("big") else "smallest", "limit": limit})
    if _COUNT_ASK_RE.search(clean):
        reads.append({"count_only": True})
    return reads


def _is_implicit_entry_ask(clean: str, *, allow_kinds: bool = False) -> bool:
    """A message that asks about the entries of the folder in view without naming a folder or any other subject."""
    tokens = re.findall(r"[a-z0-9'\u2019]+", clean.lower().replace("\u2019", "'"))
    if not tokens or len(tokens) > 14 or "/" in clean or "~" in clean:
        return False
    for token in tokens:
        if token in _ENTRY_ASK_WORDS:
            continue
        if allow_kinds and token in _LISTING_KIND_WORDS:
            continue
        return False
    return True


def _folder_follow_up(clean: str, folder_hint: str, kind_hint: str = "") -> dict[str, Any] | None:
    """A count or a size question about the folder this chat just listed, with no kind of file named.

    Red team R1-12 (2026-11-12): one turn after VOOL listed `~/Documents/Invoices old`, "how many files
    are in that folder" was answered "this turn did not establish a machine or path target" and "which
    is the biggest one there" with "I don't have access to file sizes". The folder is the chat's own
    record of the listing (`folder_hint`), never a guess from the wording.
    """
    if not folder_hint or not (_POINTS_AT_IT_RE.search(clean) or _is_implicit_entry_ask(clean)):
        return None
    size = _SIZE_ORDER_RE.search(clean)
    kind = {"kind": kind_hint} if kind_hint in _LISTING_KIND_LABELS_FOR_HINT else {}
    if size is not None:
        count = _NEWEST_COUNT_RE.search(clean)
        digits = (count.group(1) or count.group(2)) if count else ""
        return {"path": folder_hint, "size_order": "largest" if size.group("big") else "smallest",
                "limit": max(1, min(int(digits), 200)) if digits else 1, **kind}
    if _COUNT_ASK_RE.search(clean):
        return {"path": folder_hint, "count_only": True, **kind}
    oldest = _OLDEST_ORDER_RE.search(clean)
    newest = _NEWEST_ORDER_RE.search(clean)
    if oldest is not None and newest is None:
        count = re.search(r"\b(?:oldest|earliest)\s+(\d{1,3})\b|\b(\d{1,3})\s+(?:oldest|earliest)\b", clean, re.IGNORECASE)
        digits = (count.group(1) or count.group(2)) if count else ""
        return {"path": folder_hint, "size_order": "oldest", "limit": max(1, min(int(digits), 200)) if digits else 1, **kind}
    if newest is not None:
        count = _NEWEST_COUNT_RE.search(clean)
        digits = (count.group(1) or count.group(2)) if count else ""
        return {"path": folder_hint, "newest_first": True, "limit": max(1, min(int(digits), 200)) if digits else 1, **kind}
    return None


#: "photos OF THE CAMPING TRIP", "pdfs FROM LAST SUMMER", "pictures WITH invoice in the name": what the listing is
#: narrowed by beyond kind, folder and count/order. This lane cannot apply it, and listing every file of the kind
#: would answer a different question, so such an ask is not its turn (the clean loop's find reads names and content).
_LISTING_QUALIFIER_RE = re.compile(
    r"\b(?:of|from|with|about|containing|featuring|showing|taken|dated|during|for|that\s+(?:mention|have|say|contain))\s+"
    r"(?:(?:the|my|our|a|an|some)\s+)?(?P<obj>[\w'-]+)",
    re.IGNORECASE,
)
_QUALIFIER_NOT = frozenset({"there", "here", "it", "them", "that", "this", "these", "those", "me", "you", "now", "today"})


def _listing_has_a_qualifier(clean: str, kind_span: tuple[int, int]) -> bool:
    for match in _LISTING_QUALIFIER_RE.finditer(clean):
        if match.start() < kind_span[1]:
            continue  # a preposition before the kind word ("count of pdfs") is not about the files' content
        word = match.group("obj").lower()
        if word in _QUALIFIER_NOT or word.isdigit():
            continue
        if any(f.start(1) >= match.start("obj") and f.start(1) < match.end("obj") for f in _KNOWN_FOLDER_RE.finditer(clean)):
            continue
        return True
    return False


def machine_kind_listing_intent(
    text: str, *, earlier_turns: Sequence[str] = (), folder_hint: str = "", kind_hint: str = ""
) -> dict[str, Any] | None:
    """`{"path", "kind", "limit", "newest_first"}` for "the <kind> files in <a known folder>", else None.

    The folder may be named in this turn or, for "that folder" / "there", in one of `earlier_turns`
    (most recent first). A file asked for BY NAME is the file finder's; a change to files is not a
    listing.
    """
    clean = " ".join(str(text or "").split())
    if not clean or _KIND_LISTING_REFUSE_RE.search(clean):
        return None
    kind_match = _KIND_WORD_RE.search(clean)
    # "just the 2 newest there" after a listing of pdfs: the kind and the folder come from the chat's
    # own record of that listing (real-app check 2026-11-12: the model guessed two names instead).
    if (
        kind_match is None
        and kind_hint in _LISTING_KIND_LABELS_FOR_HINT
        and (folder_hint or "")
        and _POINTS_BACK_AT_THE_FOLDER_RE.search(clean)
        and (_NEWEST_COUNT_RE.search(clean) or re.search(r"\bhow\s+many\b|\bcount\b", clean, re.IGNORECASE))
    ):
        count = _NEWEST_COUNT_RE.search(clean)
        if re.search(r"\bhow\s+many\b|\bcount\b", clean, re.IGNORECASE):
            return {"path": folder_hint, "kind": kind_hint, "count_only": True}
        digits = (count.group(1) or count.group(2)) if count else ""
        return {"path": folder_hint, "kind": kind_hint, "limit": max(1, min(int(digits), 200)) if digits else 20,
                "newest_first": True}
    if kind_match is None:
        return _folder_follow_up(clean, folder_hint, kind_hint)
    if not _LISTING_ASK_RE.search(clean) and not (
        # "same for photos in that folder": a kind of file pointed at the folder already in view.
        _POINTS_BACK_AT_THE_FOLDER_RE.search(clean) or re.search(r"\bsame\s+for\b", clean, re.IGNORECASE)
    ):
        return None
    # "pictures" names both a kind of file and a folder: the word that named the kind is not also the
    # folder ("the 2 most recent pictures there" is not ~/Pictures).
    if _listing_has_a_qualifier(clean, kind_match.span(1)):
        return None
    kind_words = {kind_match.span(1)}
    folder = next((m for m in _KNOWN_FOLDER_RE.finditer(clean) if m.span(1) not in kind_words), None)
    path = _KNOWN_USER_FOLDERS[folder.group(1).lower()] if folder else ""
    if folder is not None:
        # "count the pdfs in documents/Invoices" names a folder INSIDE Documents; counting Documents
        # itself gave the right number only by chance (red team R3-07, 2026-11-12).
        below = re.match(r"/((?:[\w.'-]+/)*[\w.'-]+)", clean[folder.end(1):])
        if below:
            path = f"{path}/{below.group(1)}"
    if not path and folder_hint and (
        _FOLDER_ANAPHORA_RE.search(clean) or re.search(r"\bsame\s+for\b", clean, re.IGNORECASE)
        # "which one is a pdf": a kind of file asked about with no subject but the folder in view.
        or _is_implicit_entry_ask(clean, allow_kinds=True)
    ):
        path = str(folder_hint)  # the folder the chat's own record resolved beats re-reading earlier wording
    if not path and _FOLDER_ANAPHORA_RE.search(clean):
        for earlier in earlier_turns:
            said = str(earlier or "")
            spans = {m.span(1) for m in _KIND_WORD_RE.finditer(said)}
            found = next((m for m in _KNOWN_FOLDER_RE.finditer(said) if m.span(1) not in spans), None)
            if found:
                path = _KNOWN_USER_FOLDERS[found.group(1).lower()]
                break
    if not path:
        return None
    kind = _LISTING_KIND_WORDS[kind_match.group(1).lower()]
    if re.search(r"\bhow\s+many\b|\bcount\b|\bnumber\s+of\b", clean, re.IGNORECASE):
        # "how many pdf files are in my Documents folder? just the count"
        return {"path": path, "kind": kind, "count_only": True}
    count = _NEWEST_COUNT_RE.search(clean)
    newest_first = count is not None
    limit = 200
    if count is not None:
        digits = count.group(1) or count.group(2)
        limit = max(1, min(int(digits), 200)) if digits else 20
    return {"path": path, "kind": kind, "limit": limit, "newest_first": newest_first}
