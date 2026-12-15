"""Should this turn take the clean local path? One pure decision, in a fixed order.

1. The flag `VOOL_CLEAN_LOCAL_LOOP` is on (default ON; 0/false/no/off turns it off), and the turn is not one
   of the memory lane's commands (a forget, a "remember that", the memory list), which are never the loop's,
   not even as a short follow-up (`core.persistent_memory.memory_command_owns_turn`).
2. The turn is not RED: no pay/send/delete/post/cancel-style verb and no money words. VOOL has no
   text-level risky-action classifier to reuse (its consent gates sit at the effect, which this loop
   never reaches), so this is a small verb floor. RED turns keep the normal ceremony. Nor is it a
   write (create, move, rename, save...), unless the changes flag is on (then the change is shown as
   a card first). A question ("when do i have to pay the plumber by", also after a joining word: "and
   how much am i paying for it") asks for facts, so its verb counts as neither, but only when every clause is a question.
   Money words are RED in any form.
3. Nothing else owns the turn: not a planned sub-turn, a resumed checkpoint, a browser workflow, a
   project-bound chat, a private chat (its words never reach this loop's brain) or a chat with an
   active goal workflow, nor an ask about a file sent with the chat ("the attached report.pdf") when
   none is bound, and it is the owner's own local turn.
4. It is about the owner's own files or computer (or a short follow-up to a clean-loop turn, or it
   shares a distinctive word with the name of one of the owner's files, or, checked last, it is a
   question about something the owner's documents hold: `tools.document_matches`), and not a
   live/online question, which the online lanes own. No skill keeps it: the person names no skill
   VOOL has ("use the project archaeology skill") and the ask picks no skill the person added (made
   by them, or added from Browse, the Skill Codex, a file or an MCP server). Those turns keep the
   normal lane, the only one that reads skills; VOOL's built-in skills picked by words alone do not.
5. A brain answers: a ready local model, or with `VOOL_CLEAN_LOOP_CLOUD` on (default ON) the owner's own cloud model
   (resolved last: it is the only costly check).
"""
from __future__ import annotations

import os
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

FLAG_ENV = "VOOL_CLEAN_LOCAL_LOOP"
_TRUTHY = {"1", "true", "yes", "on"}

_RED_RE = re.compile(
    r"\b(?:pay|paying|send|sending|transfer|wire|remit|settle|top\s*up|withdraw|cash\s+(?:out|him|her|them)|lend|reimburse|refund|charge|deposit|"
    r"unlock|lock|freeze|block|close\s+(?:it|the|my|this|that)|buy|purchase|sell|trade|swap|donate|tip\s+(?:him|her|them|the)|"
    r"order\s+(?:me|a|an|some)|book\s+(?:me|a|an)|reserve|subscribe|unsubscribe|cancel|"
    r"delete|deleting|remove|removing|erase|wipe|trash|shred|purge|clear\s+out|clean\s+out|clean\s+up|"
    r"empty\s+(?:the\s+)?(?:trash|bin)|get\s+rid|uninstall|install|kill|shut\s*down|reboot|restart\s+(?:it|my|the)|"
    r"format\s+(?:the|my|this|that)\s+(?:drive|disk|usb|computer|laptop|mac|pc)|"
    r"post\s+(?:it|this|that|to|on|a|an|my)|publish|tweet|share|upload|email\s+(?:it|this|that|him|her|them|to)|"
    r"message\s+(?:him|her|them)|sign\s+(?:it|this|that|the|up|in|me)|submit|approve|authori[sz]e)\b",
    # (An amount alone is not RED: "find the €129 invoice" asks about a file. The verbs above still
    # catch "send €50 to anna"; Fable consult 2026-10-28.)
    re.I,
)
# Destructive verbs stay RED in a question too: "is it ok to delete everything in Downloads" is an
# ask to delete in polite form (review 2026-10-28, N4). Only the everyday verbs ("when do i pay the
# plumber", "when did we move the audit") are exempt in a question.
_DESTRUCTIVE_RE = re.compile(
    r"\b(?:delete|deleting|remove|removing|erase|wipe|trash|shred|purge|clear\s+out|clean\s+out|"
    r"empty\s+(?:the\s+)?(?:trash|bin)|get\s+rid|uninstall|kill|shut\s*down|reboot|format)\b",
    re.I,
)
_MONEY_RE = re.compile(
    r"\b(?:wallet|crypto|bitcoin|btc|eth|solana|usdc|(?:credit|debit|visa)\s*-?\s*card|bank\s*-?\s*account|iban|cvv|cvc|"
    r"card\s+number|security\s+code|sort\s+code|routing\s+number|pin\s+(?:number|code)|card\s+pin|passwords?|mastercard|amex|paypal|venmo|zelle)\b", re.I
)
# A question asks for facts: "when do i have to pay the plumber by", "when did we move the audit to".
# The verb inside it is the subject of the question, not an order (Mac hold-out 2026-10-28: both were
# sent to the old pipeline and answered wrong). The loop only reads; a change still needs its card,
# the owner's yes and VOOL's own approval. Money words stay RED in any form.
_QUESTION_RE = re.compile(
    r"^\s*(?:when|what(?!\s+if\b)|what'?s|whats|which|where|who|whose|why|how\s+(?:much|many|long|big|old|often|far)|"
    r"did|was|were|am|is|are|have|has)\b",
    re.I,
)
_WRITE_RE = re.compile(
    r"\b(?:move|moving|rename|renaming|copy|copying|duplicate|create|creating|write|save|saving|put|stick|"
    r"make\s+(?:me\s+)?(?:a|an|new)|set\s+up|organi[sz]e|tidy|sort\s+out|edit|append|add\s+(?:a|an|it|this|that|to))\b",
    re.I,
)
# "where did i put my cv", "what did i write", "it didnt save": the owner recalling, not asking for a change.
_RECALL_RE = re.compile(
    r"\b(?:did\s+(?:i|you)|i|i'?ve|i\s+had|didn'?t|did\s+not|wasn'?t)\s+(?:just\s+|already\s+)?"
    r"(?:move|rename|copy|create|write|save|put|stick|make|edit)\w*",
    re.I,
)
_ONLINE_RE = re.compile(
    r"\b(?:weather|forecast|news|headlines|stock|share\s+price|exchange\s+rate|price\s+of|search\s+(?:the\s+)?(?:web|internet|online)|"
    r"google|online|website|https?://|www\.)\b",
    re.I,
)
_TOPIC_RE = re.compile(
    r"\b(?:files?|folders?|pdfs?|csv|docs?|documents?|downloads?|desktop|photos?|pictures?|pics?|images?|screenshots?|"
    r"videos?|movies?|music|songs?|to\s*do|list|invoices?|receipts?|bills?|owe|cv|resume|tax|bank|statement|boarding\s+pass|"
    r"itinerar(?:y|ies)|meetings?|reports?|insurance|lease|rent|"
    r"contracts?|payslips?|warrant(?:y|ies)|appointments?|recipes?|disk|drive|storage|space|ram|memory|cpu|processor|specs?|"
    r"screen|monitors?|resolution|process(?:es)?|running|background|services?|logs?|errors?|slow|sluggish|junk|temp|"
    r"privacy|private|left\s+(?:this|my)\s+(?:computer|mac|laptop|machine)|sent\s+to\s+the\s+cloud)\b",
    re.I,
)
# "minutes" is not a topic: "meetings?" already covers meeting minutes, and a bare "minutes" admitted
# "15 minutes a day" (skills thread, 2026-11-12). Notes are not a topic either, see is_notes_ask.
# The person's notes ("check my notes", "find my note about the plumber") belong to the notes tools,
# which this loop does not have: it answered from files and the claim gate then said "I haven't
# looked through your notes". A notes FILE ("my notes.md", "the notes on my desktop") stays a file.
_NOTES_RE = re.compile(
    r"\b(?:my|our)\s+notes?\b|\bnotes?\s+app\b|\bapple\s+notes\b|"
    r"\b(?:a|any|the)\s+notes?\s+(?:about|on|for|that|i|where|with|mentioning)\b|"
    r"\b(?:in|through|search|check|find|look\s+in)\s+(?:my\s+|the\s+)?notes\b(?!\s*\.)",
    re.I,
)
_NOTES_FILE_RE = re.compile(
    r"\bnotes?\s*\.\w|\bnotes?\s+(?:file|folder|doc|document|pdf|txt)s?\b|"
    r"\b(?:files?|folders?|desktop|downloads|documents\s+folder|pdfs?)\b|\.(?:md|txt|pdf|docx?|rtf)\b",
    re.I,
)
# Tickets, flights, bookings and reservations count only when they are the owner's: "my flight",
# "the tickets i bought", "what seat am i in on the flight". Without that they are prices and
# timetables for the web ("how much is a ticket for the louvre these days", "cheapest flight from
# krakow to rome"), which this loop answered from the owner's files (red3 wordings, 2026-11-12).
_OWNED_TRAVEL_RE = re.compile(
    r"\b(?:my|our)\s+(?:[\w'-]+\s+){0,2}(?:tickets?|flights?|bookings?|reservations?|boarding)\b|"
    r"\b(?:tickets?|flights?|bookings?|reservations?)\s+(?:i|we|i've|we've)\b|"
    r"\b(?:am|do|did|have|are|was|were)\s+(?:i|we)\b[^.?!]{0,40}\b(?:tickets?|flights?|bookings?|reservations?)\b",
    re.I,
)
# The machine itself counts only when it is the owner's: "my laptop", "this mac", not "mac or windows".
_MACHINE_RE = re.compile(r"\b(?:my|this|the)\s+(?:own\s+)?(?:laptop|computer|mac(?:book)?|pc|machine)\b", re.I)
# Ownership counts only with a file action of the owner's own ("did i move the audit", "i saved the
# invoice"). A bare possessive ("my cat is called Biscuit", default-on delivery 2026-11-01) is
# ordinary chat, not an ask about the owner's files or computer: claiming it kept the turn out of
# the old pipeline, which then never wrote its routing provenance (turn_routing_events.jsonl) —
# the no-trace contract's ordinary-chat control broke. The same holds for "my speed" style general
# asks (the document-admission hold-out's reported false admission).
_OWNED_RE = re.compile(
    r"\b(?:did\s+(?:i|we)|i\s+(?:wrote|saved|downloaded|took|put|keep|named|made|have|had|got|need|owe))\b",
    re.I,
)
_WORD_RE = re.compile(r"[a-z0-9]+")
_ASK_STOP = frozenset(
    {
        "the", "and", "for", "with", "what", "whats", "when", "where", "which", "who", "whose", "why", "how", "much",
        "many", "long", "does", "did", "was", "were", "are", "have", "has", "had", "this", "that", "these", "those",
        "there", "here", "from", "into", "about", "your", "you", "can", "could", "would", "should", "will", "get",
        "goes", "going", "need", "tell", "show", "find", "file", "files", "folder", "new", "old", "last", "first",
        "next", "some", "any", "all", "one", "two", "best", "better", "good", "make", "made", "know", "like",
        "want", "please", "thing", "things", "stuff", "today", "week", "time", "copy", "final", "untitled", "img",
        "image", "screenshot", "document", "notes", "note", "draft",
        # What a listing ask calls the listing itself ("downloads folder contents", "what is inside documents"): no
        # file is about "contents", so the words must not decline a listing that ran (Chat R8 C5 on the Mac).
        "contents", "content", "inside", "items", "item", "list", "listing", "entries", "entry", "everything",
        # The words of a redirect ("no thanks, try documents instead", "nah look on the desktop") say where to look, never
        # what: the earlier ask carries the subject (core.clean_loop.hook).
        "thanks", "thank", "instead", "rather", "look", "nah", "nope",
    }
)


def _stem(word: str) -> str:
    return word[:-1] if len(word) > 4 and word.endswith("s") else word


def ask_words(text: str) -> set[str]:
    """The distinctive words of an ask (four letters or more, or a word with a digit like "q3")."""
    words = set()
    for word in _WORD_RE.findall(str(text or "").lower()):
        if word in _ASK_STOP or word.isdigit():
            continue
        if len(word) >= 4 or (len(word) >= 2 and any(ch.isdigit() for ch in word)):
            words.add(_stem(word))
    return words


def names_owner_file(text: str, file_words: Callable[[], set[str]] | None) -> bool:
    """True when the ask shares a distinctive word with the name of one of the owner's own files
    ("lisbon" and "Lisbon boarding pass.pdf", "balcony" no, "flat" and "flat viewing notes.md")."""
    if file_words is None:
        return False
    words = ask_words(text)
    if not words:
        return False
    try:
        names = file_words()
    except Exception:
        return False
    return bool(words & names)
_SELF_RE = re.compile(r"\b(?:my\s+name|call\s+me|who\s+am\s+i|about\s+me)\b|^\s*(?:please\s+)?(?:remember|forget)\b", re.I)
_APPROVAL_RE = re.compile(r"^\s*(?:yes|yep|yeah|ok|okay|sure|go\s+ahead|do\s+it|approve[d]?|confirm(?:ed)?|no|nope|stop)\b", re.I)

# A reply to a change card is a whole short answer, nothing more: "ok, but not the pdfs", "yes?" or
# "yes and also..." are new asks, never an approval (independent review 2026-10-28).
_YES_WORDS = frozenset({
    "yes", "yes please", "yep", "yeah", "yup", "ok", "okay", "sure", "go ahead", "do it", "please do",
    "ok do it", "okay do it", "yes do it", "yes go ahead", "ok go ahead", "sounds good",
})
_NO_WORDS = frozenset({
    "no", "nope", "no thanks", "no thank you", "stop", "don't", "dont", "leave it", "never mind",
    "nevermind", "forget it", "no leave it",
})
_UNDO_RE = re.compile(
    r"(?:please )?(?:undo(?: (?:that|it|this|everything|all of it))?|put (?:them|it|everything|all of it) back|"
    r"revert(?: (?:that|it))?|take (?:that|it) back|change it back)(?: please)?",
)


def _bare(text: str) -> str:
    """Lower case, commas dropped, spaces collapsed, trailing full stops and "!" off. A "?" stays,
    so a question never reads as an answer."""
    return " ".join(str(text or "").lower().replace(",", " ").split()).rstrip(".! ")


_FOLLOW_UP_WORDS = 14
_FOLLOW_UP_TTL_S = 900.0
_RECENT: OrderedDict[str, float] = OrderedDict()
_RECENT_LOCK = threading.Lock()
#: The owner's ask of each session's last loop turn, and what the judge read of a message after it:
#: (session, earlier ask, message) -> "yes" (it continues that ask) / "no" (a matter of its own) / None.
_RECENT_ASK: dict[str, str] = {}
_CONTINUES: OrderedDict[tuple[str, str, str], str | None] = OrderedDict()


@dataclass(frozen=True)
class RouteDecision:
    admit: bool
    reason: str
    brain: Any = None
    #: Admitted only because the owner's documents hold its words (no topic, ownership or file-name
    #: word). Such a turn may be one VOOL's memory answers; finding nothing, it falls through.
    by_documents: bool = False
    #: Admitted on a judge's reading (a recall of the owner's own life, or a lookup about it that cannot run), not on
    #: a word it shares with a file: the loop is shown where the owner's documents are kept, and what it read is
    #: weighed by whether it answers, never by the words it shares with the ask.
    by_judgement: bool = False
    #: A question about the owner's own things that names no file or place on the computer: the loop's model chooses
    #: the document it is about by meaning before the first answer step (core.clean_loop.tools.pick_documents).
    by_meaning: bool = False


CHANGES_ENV = "VOOL_CLEAN_LOOP_CHANGES"


def changes_enabled(env: Mapping[str, str] | None = None) -> bool:
    """Write asks (new folder, move, rename, new file) come here only with their own flag: the change
    is rehearsed, shown as a card and undoable (core.clean_loop.changes). Default OFF."""
    return str((env if env is not None else os.environ).get(CHANGES_ENV) or "").strip().lower() in _TRUTHY


def flag_on(env: Mapping[str, str] | None = None) -> bool:
    # Default ON (0.8): unset or empty runs the clean loop; 0/false/no/off turns it off, and so does
    # any other value that is not a known yes ("disabled", "never"): fail closed (review 2026-11-02).
    value = str((env if env is not None else os.environ).get(FLAG_ENV) or "").strip().lower()
    return not value or value in _TRUTHY


# A follow-up often opens with a joining word: "and how much am i paying for it a year", "so when is it
# due", "ok what about the other one" (R4-CL review 2026-10-31, R38). The joining word is not the ask.
_LEAD_IN_RE = re.compile(r"^\s*(?:(?:and|so|ok|okay|but|also|oh)\b[\s,.!-]*)+", re.I)
# A question excuses its verb only when the whole turn is questions: "when is the rent due, then wire it"
# and "what is my balance? pay it" carry an order after the question (money review 2026-10-31).
_CLAUSE_SPLIT_RE = re.compile(r"[?.!;,:&+/(\n\u2026]+|\s-\s|\s+(?:and\s+)?then\b|\s+(?:and|so|'n|n')\s+", re.I)
# "is it ok to transfer my savings" asks permission for an order: polite, still RED.
_PERMISSION_RE = re.compile(
    r"\b(?:(?:is\s+it|would\s+it\s+be|it'?s)\s+(?:ok|okay|fine|alright|all\s+right)\s+(?:to|if)|"
    r"(?:are|were)\s+you\s+able\s+to|(?:can|could|would|will)\s+you)\b",
    re.I,
)
# In a question an order verb is the question's subject only right after its own subject: "when do i
# have to pay the plumber", "how much am i paying". "what about paying anna" and "what is due next pay
# it" are orders (money review 2026-10-31).
_SUBJECT_BEFORE_RE = re.compile(r"\b(?:i|we|you|he|she|they|it)(?:\s+[\w']+){0,3}\s+$", re.I)
# The subject of a question can be anyone, not only a pronoun: in "how much did the revenue office pay us back",
# "pay" follows the question's own auxiliary and its subject, so it is what the question asks about (iMac gate69 on
# 9d3c1de06: read as an order to pay, the turn was RED and the tax return in Documents was never searched). An ask
# to do it ("can you pay ...", "is it ok to pay ...") is caught by _PERMISSION_RE before this is read.
_AUX_SUBJECT_BEFORE_RE = re.compile(
    r"\b(?:did|does|do|has|have|had|was|were|is|are|will|would)\s+(?:[\w'.-]+\s+){1,5}$", re.I
)


# These are also everyday nouns ("how much was the deposit", "when is the refund due", "which block is my
# flat in"): in a question they are an order only where an order starts (money review 2026-10-31).
_NOUN_TOO = frozenset({"refund", "charge", "deposit", "block", "lock", "transfer"})
_ORDER_START_RE = re.compile(r"(?:^|[?.!;,:\n]|\b(?:you|please|to|and|then|just|now|so))\s*$", re.I)


def _verbs_are_the_questions_own(value: str, pattern: re.Pattern[str]) -> bool:
    for match in pattern.finditer(value):
        before = value[: match.start()]
        if match.group(0).lower() in _NOUN_TOO:
            if _ORDER_START_RE.search(before):
                return False
            continue
        if not (_SUBJECT_BEFORE_RE.search(before) or _AUX_SUBJECT_BEFORE_RE.search(before)):
            return False
    return True


def is_question(text: str) -> bool:
    value = _LEAD_IN_RE.sub("", str(text or ""), count=1)
    clauses = [c for c in _CLAUSE_SPLIT_RE.split(value) if c and c.strip(" ,-")]
    return bool(clauses) and all(_QUESTION_RE.search(_LEAD_IN_RE.sub("", c, count=1)) for c in clauses)


# Sending something out of this computer is RED even asked as a question ("can you upload my cv to
# dropbox?", "is it ok to share these with my landlord"): the owner's things leave. Recalling it ("what
# did i send to anna") is a question about the past and stays a question.
_OUTWARD_RE = re.compile(r"\b(?:upload|send|share|post|publish|tweet|email|forward)\b", re.I)
_OUTWARD_RECALL_RE = re.compile(
    r"\b(?:did|have|had)\s+(?:i|we|you)\s+(?:ever\s+|already\s+|just\s+|last\s+)?"
    r"(?:upload|send|share|post|publish|tweet|email|forward)\b",
    re.I,
)


def is_red(text: str) -> bool:
    value = str(text or "")
    if _MONEY_RE.search(value) or _DESTRUCTIVE_RE.search(value):
        return True
    if _OUTWARD_RE.search(_OUTWARD_RECALL_RE.sub(" ", value)):
        return True
    if not _RED_RE.search(value):
        return False
    return bool(_PERMISSION_RE.search(value)) or not is_question(value) or not _verbs_are_the_questions_own(value, _RED_RE)


def is_write(text: str) -> bool:
    value = str(text or "")
    if not _WRITE_RE.search(_RECALL_RE.sub(" ", value)):
        return False
    return bool(_PERMISSION_RE.search(value)) or not is_question(value)


# An order to run something ("Run the tests and show me the errors", "run pytest and show me the logs",
# "Run the build in the background") belongs to the command lane: this loop only reads, so it would
# answer about errors and logs while the command never ran (wire-core review 2026-11-12, V-048). The
# machine-health words in such an order ("errors", "logs", "background") must not pull it in. "run" is
# an order only where an order starts; "the last run", "my passport runs out" and "which apps run at
# startup" are not orders.
_RUN_RE = re.compile(
    r"\b(?:re-?run|run|execute|launch|compile)\b(?!\s+(?:out|low|short|late|hot|slow|into|over|across)\b)",
    re.I,
)


# An edit of a video or a recording ("cut the boring first ten seconds out of my holiday video") belongs to the media
# tools and the media-studio skill, which only the normal lane seats; this loop has neither and only reads. It held the
# turn once 5b20ca27 stopped reading "first ten" as a pointer into a list (CI #683, test_skill_picker_served_turns).
_MEDIA_EDIT_RE = re.compile(
    r"\b(?:cut|trim|crop|splice|mute|rotate|stabili[sz]e|speed\s+up|slow\s+down|add\s+(?:music|captions?|subtitles?)|"
    r"fade|loop|reverse|join|merge)\b.{0,80}?\b(?:video|videos|clip|clips|footage|movie|film|recording|audio|song|track|"
    r"podcast|voice\s*memo|mp4|mov|mkv|webm|mp3|wav|m4a)\b"
    r"|\b(?:video|clip|footage|movie|recording|audio|song|podcast)\b.{0,40}?\b(?:cut|trim|crop|mute|rotate|shorter|louder|quieter)\b",
    re.I,
)


def is_media_edit(text: str) -> bool:
    value = str(text or "")
    # "which recording did i cut last week" asks about one; an order or a request ("could you mute ...") edits one.
    return bool(_MEDIA_EDIT_RE.search(value)) and (bool(_PERMISSION_RE.search(value)) or not is_question(value))


def is_run_order(text: str) -> bool:
    value = str(text or "")
    for match in _RUN_RE.finditer(value):
        before = _LEAD_IN_RE.sub("", value[: match.start()], count=1)
        if _ORDER_START_RE.search(before) or _PERMISSION_RE.search(before):
            return True
    return False


#: The turn judge's built-in choices (core.plugin_ask.BUILTIN_CHOICES) this loop answers itself: finding and reading
#: the person's own files is what it is for. Every other tool choice is an order for a tool it does not hold. A Find
#: sent to the normal lane met a file-name finder that never reads a document: "and on which day did it land?" was
#: answered with the computer's specs and "what wheel size should I order for the wagon?" with "I don't have
#: access", the tyre size in Documents/Car (iMac gate69 on 9d3c1de06).
_JUDGED_CHOICES_THIS_LOOP_SERVES = frozenset({"find", "read"})


def _judged_tools(text: str) -> frozenset[str]:
    """The built-in tool choices the turn's judge read in this text, in any language (core.plugin_ask, judged once
    before any lane). Empty when nothing judged it: the words above then decide alone.

    The words read an order to run something only by its English verbs ("run", "execute", "launch"): "start the
    tests and list the failures", "spin up the dev server and tell me if it crashes" and every order in another
    language were admitted to this read-only loop because a machine-health word ("failures", "crashes", "errors")
    made them read as questions about the computer, and the command never ran (V-048)."""
    try:
        from core.plugin_ask import BUILTIN_CHOICES, judged_builtins

        tools = {key for key, _description, _seats in BUILTIN_CHOICES}
        return frozenset(key for key in judged_builtins(text) if key in tools)
    except Exception:
        return frozenset()


def change_reply(text: str) -> str:
    """"yes", "no" or "undo" for a bare reply to a change card; "" for anything else."""
    value = _bare(text)
    if _UNDO_RE.fullmatch(value):
        return "undo"
    if value in _NO_WORDS:
        return "no"
    if value in _YES_WORDS:
        return "yes"
    return ""


# "how much of my stuff went to online AI today" asks about this computer, not the web: the privacy
# meter answers it locally (Mac demo 2026-10-28: it was sent to the web lanes and refused).
_PRIVACY_ASK_RE = re.compile(
    r"\b(?:privacy|private|online\s+(?:ai|models?)|cloud\s+(?:ai|models?)|"
    r"(?:went|go|gone|sent|send|left|leave|leaves|shared?)\s+(?:to\s+)?(?:the\s+)?(?:online|cloud|internet|openai|anthropic|chatgpt|claude))\b",
    re.I,
)


# "search online for the privacy policy of my bank" asks for the web, not about what left this computer.
_NOT_PRIVACY_RE = re.compile(
    r"\b(?:search|look\s+up|google|browse|polic(?:y|ies)|website|news|headlines?|latest|fined?|lawsuit|"
    r"https?://|www\.)\b", re.I
)


def is_privacy_ask(text: str) -> bool:
    value = str(text or "")
    return bool(_PRIVACY_ASK_RE.search(value)) and not _NOT_PRIVACY_RE.search(value)


def is_online_ask(text: str) -> bool:
    """Whether the ask needs the web: the words above, or a public fact that changes and fresh
    information as `core.online_asks` reads them (one reading with the tool-demand authority and
    the web-off note). Red team round 3 (R3-08, 2026-11-12, Web lookups off): "is the warsaw zoo
    open on mondays in winter?" was admitted here and this loop's brain answered it from memory."""
    value = str(text or "")
    if is_privacy_ask(value):
        return False
    if _ONLINE_RE.search(value):
        return True
    from core.online_asks import asks_for_online_facts

    if asks_for_online_facts(value):
        return True
    # A web address with no scheme ("go to example.net and give me the gist") is a page to read,
    # which the web lane owns: with the loop on it was answered by the loop's model instead, and
    # with Web lookups off that skipped the plain "Web lookups are off" answer.
    try:
        from core.agent_runtime.fast_paths_web import url_read_request

        return url_read_request(value) is not None
    except Exception:
        return False


def is_notes_ask(text: str) -> bool:
    """An ask about the person's notes, for the notes tools; a notes file stays a file ask."""
    value = str(text or "")
    return bool(_NOTES_RE.search(value)) and not _NOTES_FILE_RE.search(value)


def asks_about_own_files_or_computer(text: str) -> bool:
    value = str(text or "")
    if _SELF_RE.search(value):
        return False
    return bool(
        _TOPIC_RE.search(value) or _OWNED_TRAVEL_RE.search(value) or _MACHINE_RE.search(value) or _OWNED_RE.search(value)
    )


# A planning or drafting ask that a typed content skill claims belongs to that skill's lane: this
# loop's brain answers from the owner's files and carries no skill guidance. Measured on the real
# chat page 2026-11-12: "Plan a launch campaign for our privacy tool across X and LinkedIn" was
# taken as a privacy-meter ask, and the next short ask ("content calendar for bluesky n mastodon")
# as its follow-up, so the social content manager never reached the model. An ask that names the
# owner's files ("the content calendar file in my Documents") still comes here.
_SKILL_OWNED_FAMILIES = frozenset({"social_content", "editorial"})
# Only an explicit file or folder reference keeps such an ask here. The broad topic words this
# loop admits on ("privacy", "list", "reports", "notes" alone) are a product's subject in a content
# ask ("a campaign for our privacy tool"), not a request to read the owner's files.
_NAMES_FILES_RE = re.compile(
    r"\b(?:my|our|the|this|that|these|those)\s+(?:[\w-]+\s+){0,2}"
    r"(?:files?|folders?|pdfs?|docs?|documents?|downloads|desktop|spreadsheets?|csv|notes?\s+(?:file|folder|app))\b"
    r"|\b[\w-]+\.(?:pdf|docx?|txt|md|csv|xlsx?|pages|numbers|key)\b",
    re.I,
)


# Admission above is permissive: a topic word is enough to TRY the loop. The loop may then decline
# (core.clean_loop.hook) unless the ask is explicitly about the owner's own things, which needs one of:
#  - a possessive bound to a file or machine noun ("my invoices", "our holiday photos", "my budget sheet");
#  - the owner's own act on it ("the pdf i saved", "the receipt we downloaded");
#  - a named local place used as a place ("in downloads", "on the desktop", "~/x", "/Users/x/y").
_OWN_NOUN = (
    r"(?:files?|folders?|pdfs?|csv|docs?|documents?|downloads?|desktop|photos?|pictures?|pics?|images?|screenshots?|videos?|"
    r"invoices?|receipts?|bills?|notes?|sheets?|spreadsheets?|cv|resume|statements?|contracts?|payslips?|leases?|"
    r"tickets?|flights?|bookings?|reservations?|itinerar(?:y|ies)|reports?|recipes?|laptop|computer|mac(?:book)?|pc|machine|"
    r"disk|drive|storage|memory|ram|cpu|screen|apps?|budget|taxes|tax\s+return|"
    r"insurance|polic(?:y|ies)|manuals?|scans?|certificates?|passports?|licen[sc]es?|warrant(?:y|ies)|mortgage|loan|payslips?)"
)
_OWN_POSSESSIVE_RE = re.compile(rf"\b(?:my|our)\s+(?:[\w'-]+\s+){{0,3}}?{_OWN_NOUN}\b", re.I)
# "a pdf OF MY boat insurance", "photos of our trip": the owner's possessive on what the file is about.
_OWN_OF_RE = re.compile(rf"\b{_OWN_NOUN}\s+(?:[\w'-]+\s+){{0,2}}(?:of|for|from|about)\s+(?:my|our)\b", re.I)
_OWN_ACT_RE = re.compile(
    rf"\b{_OWN_NOUN}\s+(?:(?:that|which)\s+)?(?:i|we)(?:'ve|\s+have)?\s+(?:\w+\s+)?(?:saved|downloaded|wrote|written|made|took|taken|put|kept|got|booked|stored|scanned|had)\b",
    re.I,
)
_OWN_PLACE_RE = re.compile(
    r"(?:\b(?:in|on|from|to|under|inside|into|at|of)\s+(?:(?:my|the|our)\s+)?(?:downloads?|desktop|documents|pictures|home)\b(?!\s+(?:pc|computer|app|icon|wallpaper|speed|forms?)))"
    r"|(?:^|\s)~/|(?:^|\s)/(?:users|home|volumes)/\S+",
    re.I,
)


def skill_owns_turn(text: str) -> bool:
    value = str(text or "")
    try:
        from core.tool_demand_signals import resolve_demand_signals

        families = set(resolve_demand_signals(value).required_families)
    except Exception:
        return False
    if not families & _SKILL_OWNED_FAMILIES:
        return False
    return not (_NAMES_FILES_RE.search(value) or _MACHINE_RE.search(value))
# "do i have a letter from the landlord anywhere", "have i got the boiler receipt saved": the owner asks what they have kept.
# A disk search that found nothing answers it (Chat R8 C7 on the Mac: the recall lane said "I don't have that saved").
_OWN_HAVE_RE = re.compile(
    r"\b(?:do|did)\s+(?:i|we)\s+(?:still\s+)?(?:have|keep|own)\b.{1,80}?\b(?:anywhere|saved|stored|kept|on\s+(?:here|this\s+(?:computer|mac|laptop|machine)))\b"
    r"|\bhave\s+(?:i|we)\s+(?:got|kept|saved)\b.{1,80}?\b(?:anywhere|saved|stored|kept)\b",
    re.I,
)


def asks_explicitly_about_own_things(text: str) -> bool:
    """Whether the ask itself says it is about the owner's things (see the comment above)."""
    value = str(text or "")
    if _SELF_RE.search(value):
        return False
    return bool(
        _OWN_POSSESSIVE_RE.search(value) or _OWN_OF_RE.search(value) or _OWN_ACT_RE.search(value) or _OWN_PLACE_RE.search(value)
        or _MACHINE_RE.search(value) or _OWN_HAVE_RE.search(value)
    )


# A verb whose object is the owner ("remind me what the last gas bill was", "could you give us the lease end date",
# "what was the boiler quote again, walk me through it") says what VOOL should do for them, never what a file is
# about, so no file holds it. Read by that shape (a word followed by "me" or "us"), not from a list of verbs.
# Gate 78 on 3a7db75c6: "remind me what the last gas bill was" kept only "remind" once the topic noun "bill" was set
# aside ("gas" is too short to count), so the read of Documents/Home/gas-bill.txt ("Amount: 71.60 EUR") was thrown
# away as sharing no word with the ask and the turn answered "I don't have that saved".
_VERB_FOR_THE_OWNER_RE = re.compile(r"\b[a-z]+\s+(?=(?:me|us)\b)", re.I)


def own_content_words(text: str) -> set[str]:
    """The distinctive words of the ask without the topic nouns that got it admitted, nor a verb whose object is
    the owner ("remind me ...", "give us ...")."""
    value = _VERB_FOR_THE_OWNER_RE.sub(" ", str(text or ""))
    value = _OWN_POSSESSIVE_RE.sub(" ", _TOPIC_RE.sub(" ", value))
    return ask_words(value)


def note_clean_turn(session_id: str, ask: str = "") -> None:
    """Remember that this session's last turn ran here, and what the owner asked in it, so a short follow-up stays on
    the same path."""
    if not session_id:
        return
    with _RECENT_LOCK:
        _RECENT[session_id] = time.monotonic()
        _RECENT.move_to_end(session_id)
        if str(ask or "").strip():
            _RECENT_ASK[session_id] = " ".join(str(ask).split())[:400]
        else:
            _RECENT_ASK.pop(session_id, None)
        while len(_RECENT) > 256:
            gone, _at = _RECENT.popitem(last=False)
            _RECENT_ASK.pop(gone, None)


def forget_clean_turn(session_id: str) -> None:
    """The session's last loop turn left nothing to follow up on (it found nothing)."""
    with _RECENT_LOCK:
        _RECENT.pop(session_id, None)


def _continues_the_last_ask(text: str, session_id: str, source_context: Mapping[str, Any] | None) -> str | None:
    """What the judge read of a short message right after a loop turn: "yes" when it asks more about that turn's ask,
    "no" when it is a matter of its own (a new question, small talk), None when nothing judged it. Asked once per
    message (core.intent_arbiter.arbitrate_continues_ask, any language); only with the turn's context, read back from
    the cache without it."""
    with _RECENT_LOCK:
        earlier = _RECENT_ASK.get(session_id, "")
    value = " ".join(str(text or "").split())
    if not earlier or value == earlier:
        return None
    key = (session_id, earlier, value)
    with _RECENT_LOCK:
        if key in _CONTINUES:
            return _CONTINUES[key]
    if source_context is None:
        return None
    try:
        from core.intent_arbiter import arbitrate_continues_ask

        verdict = arbitrate_continues_ask(value, earlier, chat_id=str(session_id or ""),
                                          source_context=dict(source_context or {}) or None)
    except Exception:
        verdict = None
    with _RECENT_LOCK:
        _CONTINUES[key] = verdict
        while len(_CONTINUES) > 256:
            _CONTINUES.popitem(last=False)
    return verdict


def _is_follow_up(text: str, session_id: str, source_context: Mapping[str, Any] | None = None) -> bool:
    """Whether a message continues this session's last loop turn: short, soon after it, no approval and no ask for
    another tool, and not read by the judge as a matter of its own. By time and length alone, a question of its own
    and small talk were run through the files with the last turn's evidence: iMac gate72 on 5a77c9176 answered "how
    short-sighted is my left eye?" from the dentist note before it, and "hey, how's your day going?" with the heating
    bill the turn before had read."""
    value = str(text or "")
    if not session_id or len(value.split()) > _FOLLOW_UP_WORDS or _APPROVAL_RE.search(value):
        return False
    try:
        from core.conversation_state import is_social_only

        # A closing or a reaction ("meh ok whatever, thanks anyway") asks for nothing: it is no follow-up,
        # so the loop does not re-answer the last ask for it.
        if is_social_only(value):
            return False
    except Exception:
        pass
    if _judged_for_another_tool(value):
        return False
    with _RECENT_LOCK:
        seen = _RECENT.get(session_id)
    if seen is None or time.monotonic() - seen >= _FOLLOW_UP_TTL_S:
        return False
    return _continues_the_last_ask(value, session_id, source_context) != "no"


#: The turn judge's built-in choices this loop answers itself: a file looked for or read on this computer.
_FILE_CHOICES = frozenset({"find", "read"})


def _judged_for_another_tool(text: str) -> bool:
    """The turn's judge (core.plugin_ask, any language) read this message as an ask for one of VOOL's other tools.

    A short message right after a files turn was taken as its follow-up by time and length alone, so "Primink man
    už 3 dienų 8 val. palaistyti gėles" (a reminder) sent after a file search went to this loop, whose brain has no
    reminder tool, and nothing was set. What the judge read decides; "and the other one?" picks nothing and stays."""
    try:
        from core.plugin_ask import judged_builtins

        return bool(set(judged_builtins(text)) - _FILE_CHOICES)
    except Exception:
        return False


#: A word that points back at what the chat just showed: "how big is IT?", "and THAT one?", "the OTHER one".
_POINTS_BACK_RE = re.compile(r"\b(?:it|its|that|this|those|these|them|they|one|ones|other|others|same|there)\b", re.I)


def stands_alone(text: str) -> bool:
    """Whether a message that arrived right after a files turn is a question of its own: it has distinctive words
    and none that points back ("how often does the wormery get fed?", not "and what does that sheet say?").

    `_is_follow_up` goes by time and length alone, so such a question is run through the files too. When the files
    then answer nothing, it was never a follow-up (core.clean_loop.hook hands it on)."""
    value = str(text or "")
    return bool(ask_words(value)) and not _POINTS_BACK_RE.search(_LEAD_IN_RE.sub("", value))


def _carries_attachments(source_context: Mapping[str, Any]) -> bool:
    """A turn that carries files (the chat's attachments, a channel's media) belongs to the lanes
    that read them: this loop's brain sees only the words and its own tools, so "what token is in
    the attached notes?" was answered from the owner's disk with the file itself never read. When
    the evidence cannot be counted, a turn that names any is treated as carrying it."""
    if str(source_context.get("attachment_turn_id") or "").strip():
        return True
    evidence = source_context.get("external_evidence")
    try:
        from core.agent_runtime.request_authority import bounded_evidence

        return bool(bounded_evidence(evidence).recognized)
    except Exception:
        return bool(evidence)


# The ask points at material sent WITH the chat: "the attached site-survey.pdf", "this attachment",
# "the file I uploaded", "I attached". This loop never sees attachments, only the words and the owner's
# disk, so with nothing bound it answered such an ask from the model (CI on the default-on loop,
# test_media_product_served, 2026-11-13). The lanes that read attachments, and the disk-PDF lane that
# says plainly the file is nowhere on this computer, own it. "the report that has the floor plan attached"
# names no chat material and stays a files ask.
_ATTACHMENT_REF_RE = re.compile(
    r"\b(?:the|this|that|these|those|my)\s+(?:attached|uploaded)\b|"
    r"\b(?:the|this|that|these|those|my)\s+attachments?\b|"
    r"\b(?:i|i'?ve|i\s+have|we|we'?ve)\s+(?:just\s+)?(?:attached|uploaded)\b|"
    r"\b(?:attached|uploaded)\s+(?:files?|pdfs?|docs?|documents?|images?|photos?|pictures?|screenshots?|"
    r"spreadsheets?|csvs?|sheets?|scans?)\b",
    re.I,
)


def asks_about_chat_attachment(text: str) -> bool:
    """Whether the ask points at a file sent with the chat rather than one on the owner's disk."""
    return bool(_ATTACHMENT_REF_RE.search(str(text or "")))


#: Surfaces that are never the owner's own session, whatever peer the request came from.
_REMOTE_SURFACES = frozenset({"mobile_companion", "channel", "null_protocol"})


def _owner_context_blocks(source_context: Mapping[str, Any], session_id: str) -> str:
    if source_context.get("planned_subturn"):
        return "planned_subturn"
    if source_context.get("turn_routing_retry") or source_context.get("runtime_checkpoint_resumed"):
        return "resumed_turn"
    if str(source_context.get("_trusted_project_id") or "").strip():
        return "project_owns_turn"
    if _carries_attachments(source_context):
        return "attachment_turn"
    try:
        from core.private_chat import turn_is_private

        # A private turn belongs to the private-chat machinery (core.private_chat): its words must
        # not reach this loop's brain — with VOOL_CLEAN_LOOP_CLOUD on (default) that can be the
        # owner's cloud model — and its pin/rename/move asks must keep the switch's own refusal
        # (no-trace contract, default-on delivery 2026-11-01: "pin this chat" in a private chat was
        # claimed here as a follow-up and answered by the brain).
        if turn_is_private(source_context, session_id):
            return "private_turn"
    except Exception:
        # The switch could not be read: treat the turn as private, as core.private_chat.record_chat_ref does.
        return "private_turn"
    try:
        from core.goal_workflow import load_active_goal_for_session

        if session_id and load_active_goal_for_session(session_id):
            return "workflow_owns_turn"
    except Exception:
        pass
    # The surface names the device, and it decides before the peer: a paired phone's send or a remote
    # agent's null:// call that reaches the chat door through anything on this computer (the
    # companion relay, a local proxy or tunnel) has a loopback peer and is stamped owner-local
    # (privacy review 2026-11-02).
    for key in ("surface", "platform"):
        if str(source_context.get(key) or "").strip().lower() in _REMOTE_SURFACES:
            return "not_owner_local"
    try:
        from core.request_trust import request_is_owner_local

        if not request_is_owner_local(dict(source_context)):
            return "not_owner_local"
    except Exception:
        return "not_owner_local"
    return ""


def _database_work_owns(text: str, source_context: Mapping[str, Any]) -> bool:
    """A data question about the person's own databases, or a follow-up inside a database chat."""
    try:
        from core.database_work_state import active_database_work_intents
        from core.tool_demand_signals import asks_for_database_work

        if asks_for_database_work(text):
            return True
        # Inside a database chat a bare follow-up stays with the database tools, but a turn that
        # plainly asks about the owner's files or computer is still this loop's.
        return bool(active_database_work_intents(dict(source_context))) and not asks_about_own_files_or_computer(text)
    except Exception:
        return False


def _vool_lane_owns(text: str) -> str:
    """A reason when one of VOOL's own commands or tool lanes answers the turn, "" otherwise.

    "use the model's own tools" is VOOL's switch, and a plugin tool ask belongs to the plugin lane, which says
    when the plugin is off. Both are answered without a model. Admitted here because a word of the ask named
    one of the owner's files (CI #697/#699: the runner's home holds the repository, so "tools" did), the loop's
    model was called first, twice, then fell through; the switch's "Done." was then cut as a model's claim, and
    a turned-off plugin's ask reached the provider."""
    try:
        from core.model_own_tools import parse_tools_command

        if parse_tools_command(text):
            return "vool_command"
    except Exception:
        pass
    try:
        from core.tool_demand_signals import resolve_demand_signals

        families = set(resolve_demand_signals(str(text or "")).required_families)
        if "plugin" in families:
            return "plugin_turn"
        # Contacts are records the Contacts tools read and write with their own approval; this loop has only file tools.
        # Admitted because "add" is a change, "um add Ines Halloran to my contacts, number +1 555 0154 thx" was answered
        # by this loop's model with a file proposal ("Your proposal ... has been shown") and no card and no contact
        # (real-app check v3 on fe98e849, 2026-11-22).
        if "contacts" in families:
            return "contacts_turn"
    except Exception:
        pass
    try:
        from core.agent_runtime.fast_paths_machine import parse_explicit_copy_request

        if parse_explicit_copy_request(str(text or "")) is not None:
            return "machine_copy_turn"
    except Exception:
        pass
    try:
        if not _NAMES_FILES_RE.search(str(text or "")):
            from core.agent_runtime.fast_paths_utility import date_time_fast_path

            if date_time_fast_path(None, str(text or ""), source_surface="api") is not None:
                return "utility_clock_turn"
    except Exception:
        pass
    return ""


#: The calendar reads, which cannot run with no calendar chosen (`_pick_can_run`); putting an event on it is not one.
_CALENDAR_READS = frozenset({"operator.show_agenda", "operator.check_availability"})


def _operator_order(text: str, cannot_run: frozenset[str] = frozenset()) -> bool:
    """A reminder, calendar or notes order is the personal tools' own turn, with their own approval; this loop has only
    file and machine reads. "remind me at six to look at the crash logs" was admitted because "crash logs" reads as a
    question about the computer, and no reminder was ever set (V-048, the same class as a run order). A read that
    cannot run this turn (`cannot_run`: a calendar read with no calendar chosen) is no such turn: it could only say
    that nothing is set up, beside the owner's documents that may hold the answer. Then only the words' own reading
    counts: the judge's seats are those of the pick that cannot run (every other pick of it returned before)."""
    try:
        from core.tool_demand_signals import owner_local_operator_intents

        if cannot_run:
            words_only = getattr(owner_local_operator_intents, "__wrapped__", owner_local_operator_intents)
            return bool(set(words_only(str(text or ""))) - cannot_run)
        return bool(owner_local_operator_intents(str(text or "")))
    except Exception:
        return False


def _asks_about_this_chat(text: str, session_id: str = "") -> bool:
    """An ask about this chat's own messages ("um what was my last question", "ok what did i ask frist here"): the
    transcript reader's, never a search of the disk. Admitted here, each ran two loop model calls, then fell through
    and the model answered with the wrong message (real-app check v3 on fe98e849, 2026-11-22: A6, C7)."""
    try:
        from core.agent_runtime.same_chat_recall import _ordering_recall_kind
        from core.context_history_authority import is_same_chat_history_recall

        if _ordering_recall_kind(text) in {"first_question", "last_question"}:
            return True
        # "and the one before it?" right after a files turn points into that turn's own list: the loop's follow-up.
        return bool(is_same_chat_history_recall(text)) and not _is_follow_up(text, session_id)
    except Exception:
        return False


def _memory_lane_owns(text: str, session_id: str = "", source_context: Mapping[str, Any] | None = None) -> bool:
    """A forget, a "remember that", the memory list: the memory lane's commands. Taken here as a follow-up of
    a files turn, a forget was answered by the loop's model and nothing was forgotten (served, 2026-11-12).
    Also its everyday asks, the facts of a list one opened, and an update to a saved fact: on the Mac (cbc915ec,
    real local model) "small update: the boat dates changed ..." and "keep in mind to renew the parking permit"
    named the owner's files, were searched for on the disk, and nothing was saved or replaced."""
    try:
        from core.persistent_memory import everyday_memory_turn, memory_command_owns_turn
    except Exception:
        # The memory lane cannot be asked: the turn keeps the old pipeline, which owns these commands.
        return True
    return memory_command_owns_turn(text) or everyday_memory_turn(
        text, session_id=session_id, source_context=source_context
    )


#: The ask points at what the owner told VOOL ("any seat preference i told you about?", "did I mention my dentist's
#: number?", "do you remember where Tobiah lives?"): the answer is in what was said, never in a file on the disk.
_TOLD_VOOL_RE = re.compile(
    r"\b(?:i|we)\s+(?:(?:have|had|'ve|’ve|already|just)\s+)?(?:told|tell|gave|give|mentioned|mention|said|say)\s+"
    r"(?:to\s+)?(?:you|u)\b"
    r"|\b(?:did|have|had)\s+(?:i|we)\s+(?:ever\s+|already\s+)?(?:tell|told|mention(?:ed)?|give|gave|say|said)\b"
    r"|\b(?:do|did)\s+(?:you|u)\s+(?:still\s+)?(?:remember|recall)\b",
    re.I,
)


#: An ask that reads, finds or opens something ("what's in the quarterly report?", "find the boat letter", "where did i
#: save the receipts?"): a file's, whatever a saved fact shares with it.
_FILE_ACT_RE = re.compile(
    r"\b(?:find|open|read|show\s+me|search|locate|look\s+(?:for|in|through|up)|summari[sz]e|contents?\s+of)\b"
    r"|\bwhat'?s\s+in\b|\bwhat\s+(?:is|was)\s+in\b|\bwhat\s+(?:does|do|did)\s+[^?]{1,60}?\b(?:say|says|show|list)\b"
    r"|\bwhere\s+(?:did|have|had)\s+(?:i|we)\s+(?:\w+\s+)?(?:save|saved|put|store|stored|keep|kept|download|downloaded|file|filed|move|moved)\b"
    # A document by its kind ("the boat booking letter", "the rent receipts", "the parking permit form").
    r"|\b(?:letters?|receipts?|invoices?|contracts?|scans?|forms?|certificates?|statements?|checklists?|handbooks?|"
    r"brochures?|manuals?|screenshots?|attachments?|documents?|docs?|files?|folders?|pdfs?|spreadsheets?)\b",
    re.I,
)


def points_at_files(text: str) -> bool:
    """Whether the ask itself points at the owner's files or computer, beyond sharing a topic word with them.

    `asks_about_own_files_or_computer` admits on topic words ("rent", "reports", "notes"): enough to TRY the loop,
    not to say the ask is about a file. "when is the rent due?" with "the rent is now due on the 1st" saved was
    searched on the disk and answered "The rent receipts are in the blue folder" (held-out set, real model)."""
    value = str(text or "")
    return bool(asks_explicitly_about_own_things(value) or _NAMES_FILES_RE.search(value) or _FILE_ACT_RE.search(value))


def advice_asked_beside_its_setting(text: str) -> bool:
    """A question that asks the person's own next step, beside a sentence that only sets the scene, is advice.

    Mac run of 079e667 (qwen3:8b, Dec 1): "poetry lock hangs forever on my work laptop since this morning. Where should I
    start looking?" was picked a Find by the turn's judge, and the model called `machine.find_largest` on the workspace;
    "Gradle sync takes ages on my desktop since yesterday's update. Any quick fix I should try first?" was admitted to the
    files-and-computer loop on "my desktop", which listed processes and machine specs and answered with generic advice.
    In both, the computer is only where something else misbehaves: it sits in the told sentence, and the question asks
    what the person should do. Read by shape, from the asking units of the message (`execution_requirements.asked_text`,
    which leaves told sentences out) and the advice reader the tool-intent gate already uses: the asked part reads as
    advice only and points at no file or folder of the owner's. A question that itself names the computer or a file
    ("where should I look for poetry logs on my laptop?") is read as before.
    """
    value = " ".join(str(text or "").split())
    if not value:
        return False
    try:
        from core.execution_requirements import asked_text

        asked = " ".join(str(asked_text(value) or "").split())
    except Exception:
        return False
    if not asked or asked == value:
        return False
    from core.runtime_execution_tools import looks_like_advice_only_execution_prompt

    # The advice reader knows "should I"; the same ask with the person first ("any quick fix I should try?") is
    # turned round for it, so its own execution words still decide.
    if not looks_like_advice_only_execution_prompt(_PERSON_FIRST_SHOULD_RE.sub(r"should \1", asked)):
        return False
    return not points_at_files(asked)


_PERSON_FIRST_SHOULD_RE = re.compile(r"\b(i|we)\s+should\b", re.I)


#: What "my ..." names when it is a matter of the owner's life and not a file kind or the machine: "our chalet
#: booking", "my lease", "my flight". Every word here is already in `_OWN_NOUN`; this is the part of that list a
#: saved fact can be about.
_OWN_MATTER_RE = re.compile(
    r"\b(?:my|our)\s+(?:[\w'-]+\s+){0,3}?(?:leases?|tickets?|flights?|bookings?|reservations?|itinerar(?:y|ies)|"
    r"recipes?|budget|taxes|insurance|polic(?:y|ies)|passports?|licen[sc]es?|warrant(?:y|ies)|mortgage|loan)\b",
    re.I,
)


def points_at_a_file_or_the_machine(text: str) -> bool:
    """`points_at_files`, except that a bare "my <matter>" ("our chalet booking", "my lease") does not count.

    Such a phrase is enough to try the loop and to keep its answer when nothing else knows the matter ("when does
    my lease end?" with a lease PDF and nothing told). It does not say the ask is about a file: measured on the real
    app with "our chalet booking is on 13 september" saved, "when is our chalet booking?" was searched on the disk
    and answered from a document that mentions a chalet. A file kind ("my lease pdf"), a file act ("open", "where
    did I save"), a place or the machine still point at files, whatever a saved fact shares with them."""
    value = str(text or "")
    if not points_at_files(value):
        return False
    if _NAMES_FILES_RE.search(value) or _FILE_ACT_RE.search(value):
        return True
    # Only the owner's own things point at files here: do they still, once the bare "my <matter>" is set aside?
    return asks_explicitly_about_own_things(_OWN_MATTER_RE.sub(" ", value))


def _stated_fact_was_kept(text: str, source_context: Mapping[str, Any] | None) -> bool:
    """The message states a fact about the owner's life, and the turn's keep step saved it (the turn's receipt).

    Measured on the real app (base): "my shredder oil is type F, the thin one." was admitted because "oil" names a
    file, and answered "I see files related to oil and purchase plans". A statement the keep step kept is the owner
    telling VOOL something; nothing in it asks about a file."""
    try:
        from core.memory import keep_receipt
        from core.memory.everyday_remember import is_question as asks_back

        receipt = keep_receipt.receipt_for(dict(source_context or {}))
        if not (isinstance(receipt, dict) and receipt.get("in_passing") and receipt.get("saved")):
            return False
        return not is_question(text) and not asks_back(text) and not points_at_files(text)
    except Exception:
        return False


def _saved_list_answers(text: str, session_id: str, source_context: Mapping[str, Any] | None) -> bool:
    """A question into a list the owner keeps in memory, by the list's name ("what's in the flock book?")."""
    try:
        from core.agent_runtime.cross_chat_recall import saved_list_answers
        from core.memory.everyday_remember import is_question as asks_back

        if not (is_question(text) or asks_back(text)):
            return False
        return saved_list_answers(text, session_id=session_id, source_context=dict(source_context or {}))
    except Exception:
        return False


def asks_what_owner_told(text: str) -> bool:
    """Whether the ask is about something the owner told VOOL, not about their files."""
    return bool(_TOLD_VOOL_RE.search(str(text or "")))


def _saved_fact_holds_file_words(
    text: str, session_id: str, source_context: Mapping[str, Any] | None, file_words: Callable[[], set[str]] | None
) -> bool:
    """The only words that tie the ask to the owner's files ("cabin" of "cabin booking.md") are the subject of a fact the
    owner saved ("we booked the cabin at lake Varna ..."), and the ask points at no file: it asks about that subject.

    H2H memory set on the real local model (88b3247e): "if today is 1 march, how many days until the cabin trip
    starts?" was admitted because "cabin" names a file, the loop read "cabin booking.md" and its answer was withheld
    ("I didn't look anything up for this ..."); the follow-up "and how many nights are we staying?" stayed in the loop
    and answered "182 days"."""
    if file_words is None:
        return False
    try:
        matched = ask_words(text) & set(file_words())
        if not matched:
            return False
        from core.chat_housekeeping import _doc_stems, _term_in, query_terms
        from core.context_scope import ContextAccessPolicy
        from core.memory.entries import search_relevant_memory

        wanted = [term for word in matched for term in query_terms(word)] or sorted(matched)
        policy = ContextAccessPolicy.for_request(session_id=session_id, source_context=dict(source_context or {}))
        for row in search_relevant_memory(" ".join(sorted(matched)), access_policy=policy, limit=6):
            stems = _doc_stems(" ".join(str(row.get("text") or "").split()))
            if all(_term_in(term, stems) for term in wanted):
                return True
    except Exception:
        return False
    return False


def _names_owners_person(text: str, session_id: str, source_context: Mapping[str, Any] | None) -> bool:
    """A question naming someone a saved fact ties to the owner ("my brother Tobiah", "his daughter is called Marta")."""
    try:
        from core.agent_runtime.cross_chat_recall import saved_memory_names

        return is_question(text) and saved_memory_names(
            text, session_id=session_id, source_context=dict(source_context or {})
        )
    except Exception:
        return False


def _web_runs(source_context: Mapping[str, Any] | None) -> bool:
    """Whether a web lookup can run for this turn (Web lookups on, not Local Only, not an offline chat). Unreadable,
    it can: the turn keeps the web lane, as before."""
    try:
        from core.remote_fetch_policy import effective_web_available, offline_turn_active

        return not offline_turn_active() and bool(effective_web_available(dict(source_context or {})))
    except Exception:
        return True


def _pick_can_run(pick: str, web_runs: bool, text: str = "") -> bool:
    """Whether the tool behind a judged pick can run this turn. The web, the mail search and a calendar read can be
    known not to (Web lookups off, no mail account connected, no calendar chosen for sync); every other pick is taken
    as runnable, as before. Only a question reads a calendar: an order puts an event on it, which the calendar lane
    answers itself (its card, or the line that no calendar is set up)."""
    if pick == "web":
        return web_runs
    if pick == "mail":
        try:
            from core.runtime_tool_contracts import _email_lane_available

            return bool(_email_lane_available("read"))
        except Exception:
            return True
    if pick == "contacts" and asks(text):
        # A question the Contacts tools answer only from saved contacts: with none saved, they could only say so.
        return _contacts_saved()
    if pick == "calendar" and asks(text):
        return _calendar_readable()
    return True


def _calendar_readable() -> bool:
    """Whether a calendar is chosen to read; a fault reads as yes (the calendar lane then decides, as before)."""
    try:
        from core.operator.calendar_agenda import calendar_readable

        return calendar_readable()
    except Exception:
        return True


# A request to be told something: a verb whose object is the owner, then what they want to know, a definite thing or
# an embedded question ("can you tell me the number on our zone permit", "give me the date the tenancy finishes",
# "remind us when we check in at the hotel"). Read by that shape, never by the verb: "remind me TO water the plants"
# and "make me A list" are orders. iMac gate79 on 503bdeee5: "can you tell me the number on our zone permit" (no
# question mark) was not a question, so the judge's Contacts pick held the turn with no contact saved, the files were
# never searched and the reply was "I don't have that saved"; the permit sat in Documents/Car.
_TELL_ME_RE = re.compile(
    r"\b[a-z]+\s+(?:me|us)\s+(?!to\b)(?:the|my|our|what|when|where|which|who|whose|why|how|if|whether)\b", re.I
)


def asks(text: str) -> bool:
    """A message shaped as a question to be answered: a wh- or auxiliary-led question (`is_question`), one that
    ends on a question mark in any language ("do I have anything booked for my eyes coming up?", "ar turiu ką nors
    užsirašęs?"), or a request to be told something (`_TELL_ME_RE`). Only for choosing which reader answers; the write,
    run and red gates keep `is_question`, under which "can you upload my cv?" stays an order."""
    value = str(text or "").strip()
    return is_question(value) or value.endswith(("?", "\uff1f", "\u061f")) or bool(_TELL_ME_RE.search(value))


def _contacts_saved() -> bool:
    """Whether the owner keeps any contact; a store fault reads as yes (the Contacts tools then decide, as before)."""
    try:
        from core.contacts.store import active_contacts

        return bool(active_contacts())
    except Exception:
        return True


def _a_question_the_owners_papers_may_answer(
    text: str, judged: frozenset[str], session_id: str, source_context: Mapping[str, Any] | None,
    documents_kept: Callable[[], bool] | None,
) -> bool:
    """A question no tool and no memory reading claimed that the judge reads as answered by a paper the owner keeps
    (core.intent_arbiter.arbitrate_own_papers_ask, any language), while the owner keeps documents. The judges read a
    question about the owner's own home, money or plans as plain chat when it names no file, no memory and no tool,
    or when Find's own yes/no dropped the pick as something to be told: iMac gate71 and gate72 (b8194f74d, 5a77c9176)
    answered the cost of a window or roof job with general advice while the quote sat in Documents/Home. Asked only
    after the cheap reads; no word of the ask is matched."""
    if judged or documents_kept is None or not asks(text):
        return False
    try:
        from core.plugin_ask import judged_memory_ask

        if judged_memory_ask(text) in {"keep", "forget"}:
            return False
        from core.agent_runtime.cross_chat_recall import short_question_the_owner_answered

        if short_question_the_owner_answered(text, session_id=session_id, source_context=dict(source_context or {})):
            # What the owner told VOOL answers it, in other words than its own ("how much does the gardener cost?"
            # with "our gardener Mr Novak charges 18 euros an hour" kept): memory's, not the files' (iMac gate73 on
            # 9cd9f2095: admitted here, the files found nothing and the saved fact was never asked).
            return False
        if not documents_kept():
            return False
        from core.intent_arbiter import arbitrate_own_papers_ask

        verdict = arbitrate_own_papers_ask(
            text, chat_id=str(session_id or ""), source_context=dict(source_context or {}) or None
        )
    except Exception:
        return False
    import logging

    logging.getLogger(__name__).info("clean loop own papers judged: %s", verdict or "none")
    return verdict == "yes"


def _judged_a_file_the_owner_keeps(judged: frozenset[str], documents_kept: Callable[[], bool] | None) -> bool:
    """Whether the turn's judge read the ask as a file of the owner's to find or read (any language, any wording),
    and the owner keeps documents to look in: the judge's reading, not a word the ask shares with a file."""
    if not (judged & _FILE_CHOICES) or documents_kept is None:
        return False
    try:
        return bool(documents_kept())
    except Exception:
        return False


def _judged_recall_with_documents(text: str, documents_kept: Callable[[], bool] | None) -> bool:
    """Whether the turn's judge read the ask as a recall of the owner's own facts while the owner keeps documents."""
    if documents_kept is None:
        return False
    try:
        from core.plugin_ask import judged_memory_ask

        return judged_memory_ask(text) == "recall" and bool(documents_kept())
    except Exception:
        return False


def _a_recall_the_documents_may_hold(
    text: str, session_id: str, source_context: Mapping[str, Any] | None,
    documents_kept: Callable[[], bool] | None,
) -> bool:
    """A question the turn's judge read as a recall of the owner's own facts (core.plugin_ask, any language), that
    nothing saved answers, while the owner keeps documents. Read in that order: the judge's reading and memory first,
    the bounded document index last. No word of the ask has to be in a document: the loop reads them. (The judge's
    reading says it asks for a fact, in whatever form: "how strong are my glasses" is no question by its words.)"""
    if documents_kept is None:
        return False
    try:
        from core.plugin_ask import judged_memory_ask

        if judged_memory_ask(text) != "recall":
            return False
    except Exception:
        return False
    if asks_what_owner_told(text) or _saved_memory_answers(text, session_id, source_context):
        return False
    try:
        return bool(documents_kept())
    except Exception:
        return False


def _a_lookup_about_the_owners_life(
    text: str, session_id: str, source_context: Mapping[str, Any] | None,
    documents_kept: Callable[[], bool] | None,
) -> bool:
    """A lookup that cannot run, read by the judge as a question about the owner's own life, not the world
    (core.intent_arbiter.arbitrate_world_follow_up, any language), while the owner keeps documents: "when do the
    kids' holidays start and end" beside the school dates in Documents/Kids, with Web lookups off. Asked only when
    nothing in the ask's words points at a file, and only after the cheap reads."""
    if documents_kept is None:
        return False
    try:
        if not documents_kept():
            return False
        from core.intent_arbiter import arbitrate_world_follow_up

        return arbitrate_world_follow_up(
            text, [], chat_id=str(session_id or ""), source_context=dict(source_context or {}) or None
        ) == "no"
    except Exception:
        return False


def _saved_memory_answers(text: str, session_id: str, source_context: Mapping[str, Any] | None) -> bool:
    """A question a fact the owner saved answers ("what's the booking code for the boat?" after it was saved), when
    the ask does not itself point at files. On the Mac (cbc915ec) such questions were admitted because their words
    name a file, and the loop answered from the disk ("I have not completed a search inside your files") while the
    answer sat in memory."""
    try:
        from core.agent_runtime.cross_chat_recall import saved_memory_answers
        from core.memory.everyday_remember import is_question as asks_back  # "remind me what my lead is called"

        if not (is_question(text) or asks_back(text)):
            return False
        return saved_memory_answers(text, session_id=session_id, source_context=dict(source_context or {}))
    except Exception:
        return False


#: The runtime tools this loop's own file and computer tools run (core.clean_loop.tools): a skill
#: from Browse whose tools are among these, and which the normal lane may not seat, is better
#: served here (skill_keeps_turn).
LOOP_RUNTIME_TOOLS = frozenset({
    "machine.disk_usage",
    "machine.find_file",
    "machine.find_largest",
    "machine.inspect_specs",
    "machine.list_directory",
    "machine.list_processes",
    "machine.read_file",
    "pdf.extract_text",
})


def skill_keeps_turn(text: str, source_context: Mapping[str, Any] | None) -> str:
    """Why a skill keeps this turn in the normal lane, the only lane that reads skills, or "".

    ``named_skill_turn``: the person names a skill VOOL has, built-in or added ("Use the project
    archaeology skill for the file history"). ``added_skill_turn``: the ask picks, by its words, a
    skill the person added (made by them, or added from Browse, the Skill Codex, a file or an MCP
    server). This loop's brain never sees skills, so taking either turn would pass over the skill.
    A built-in skill picked by words alone does not count: the loop keeps those file asks. Nor does
    an added VOOL Browse skill picked by words alone whose declared tools the normal lane may not
    seat while this loop holds them (``LOOP_RUNTIME_TOOLS``: the disk, PDF and CSV skills), since
    there the normal lane would have only the skill's words
    (core.tool_offer_assembly.skill_needs_lane_tools). One law with the conductor and the turn
    planner (core.tool_offer_assembly.skill_picks_turn). Checked after the cheap gates and before
    the brain; an error leaves the decision as it was.
    """
    try:
        from core.tool_offer_assembly import skill_picks_turn

        return skill_picks_turn(text, source_context=dict(source_context or {}), lane_tools=LOOP_RUNTIME_TOOLS)
    except Exception:
        return ""


def _own_words_before_a_paste(text: str) -> str | None:
    """The owner's own lines in front of a pasted mail or message, or None when the text holds no paste."""
    try:
        from core.memory.admission import holds_a_pasted_message, text_before_a_pasted_message

        if not holds_a_pasted_message(str(text or "")):
            return None
        return text_before_a_pasted_message(str(text or ""))
    except Exception:
        return None


def _moved_to_a_folder(source_context: Mapping[str, Any] | None) -> bool:
    """Whether the owner moved the last ask to a folder ("try the documents folder instead"): a lookup inside a folder is a
    file search, whatever the ask's own words ("a note about...") would have sent to the notes tools."""
    context = source_context or {}
    slots = context.get("_conversation_slots")
    return bool(context.get("_conversation_changed") and isinstance(slots, dict) and str(slots.get("path") or "").strip())


def _names_a_skill_package(text: str) -> bool:
    try:
        from core.agent_runtime.fast_paths_skill import named_skill_package

        return bool(named_skill_package(text))
    except Exception:
        return False


def decide(
    text: str,
    *,
    source_context: Mapping[str, Any] | None,
    session_id: str = "",
    resolve_brain: Callable[[], Any] | None = None,
    browser_turn: bool = False,
    env: Mapping[str, str] | None = None,
    file_words: Callable[[], set[str]] | None = None,
    document_match: Callable[[str], bool] | None = None,
    documents_kept: Callable[[], bool] | None = None,
) -> RouteDecision:
    if not flag_on(env):
        return RouteDecision(False, "flag_off")
    # The trust checks first: a red turn, a private chat and a turn that is not the owner's are decided before the
    # memory lane is asked anything. Asking it reads this chat's earlier turns and the saved rows, and may ask a
    # local model about a lead (core.persistent_memory._everyday_decision); none of that belongs ahead of the fence.
    # Every outcome here is "not admitted", so the old pipeline, and with it the memory lane's own refusal texts
    # and a forget said in a files chat, still gets the turn.
    if is_red(text):
        return RouteDecision(False, "red_turn")
    try:
        from core.turn_prohibitions import (
            FAMILY_TOOLS,
            conserved_request_prohibitions,
            prohibitions_from_text,
        )

        _prohib_families = (
            conserved_request_prohibitions(dict(source_context or {})).families
            | prohibitions_from_text(str(text or "")).families
        )
        if FAMILY_TOOLS in _prohib_families:
            return RouteDecision(False, "tools_prohibited")
    except Exception:
        pass
    fenced = _owner_context_blocks(dict(source_context or {}), session_id)
    if fenced in {"private_turn", "not_owner_local"}:
        return RouteDecision(False, fenced)
    # A pasted mail or message is material to work on, not the owner's ask: every word check below reads the owner's
    # own lines in front of it (the paste found by its shape, core.memory.admission). iMac gate21 on 006e4a888: an
    # Italian "what is this about" over a pasted shop mail was admitted to this files loop because the sender's
    # address held "service", and a Portuguese one was read as a write order from the mail's "move your appointment".
    own = _own_words_before_a_paste(text)
    if own is not None:
        if not own.strip():
            return RouteDecision(False, "pasted_material")
        text = own
    if _memory_lane_owns(text, session_id, source_context):
        return RouteDecision(False, "memory_command")
    if _names_a_skill_package(text):
        # A message naming a skill package on disk is an import, whatever its words: the file decides
        # (core.agent_runtime.fast_paths_skill.named_skill_package). This loop only reads files, so taking the
        # turn read the zip as a file and the import card never came (TS19-C on e7a7e77d: "Could you pull in
        # the skill from <path> so I can use it?" was answered here; the same ask in French reached the card).
        return RouteDecision(False, "skill_package_named")
    if _asks_about_this_chat(text, session_id):
        return RouteDecision(False, "same_chat_recall")
    owned = _vool_lane_owns(text)
    if owned == "contacts_turn" and "contacts" in _judged_tools(text) and not _pick_can_run("contacts", True, text):
        # Only the judge's Contacts pick made it a contacts turn, and with no contact saved that lane could only say so:
        # a question of the owner's own the files may answer (iMac gate73 on 9cd9f2095: "when do we leave the dog with
        # the sitters and when do we collect her?" beside the kennel booking was a contacts turn and never searched).
        # It is weighed below as a lookup that cannot run.
        owned = ""
    if owned:
        # The database tools are a plugin too: a question about the person's own databases keeps its own reason.
        if owned == "plugin_turn" and _database_work_owns(text, dict(source_context or {})):
            return RouteDecision(False, "database_work")
        return RouteDecision(False, owned)
    if _stated_fact_was_kept(text, source_context):
        return RouteDecision(False, "stated_fact_kept")
    judged = _judged_tools(text)
    if (is_write(text) or "files" in judged) and not changes_enabled(env):
        return RouteDecision(False, "write_turn")
    if is_run_order(text) or "run" in judged:
        return RouteDecision(False, "run_turn")
    # A lookup that cannot run this turn (Web lookups off, Local Only, an offline chat) seats nothing: the web lane
    # could only refuse. A question the owner's own documents hold is then theirs to answer, never "Web lookups are
    # off" (benchmark on d8da327bc, web off: "when do the kids' holidays start and end" with the school dates in
    # Documents/Kids was refused as a lookup; the files were never searched). With no such evidence the turn keeps
    # the reason it had.
    web_runs = _web_runs(source_context)
    unrunnable_lookup = ""
    other = judged - _JUDGED_CHOICES_THIS_LOOP_SERVES
    # A calendar read that cannot run seats no operator turn, whoever proposed it: the judge's Calendar pick or the
    # words' own agenda reading (iMac gate74 on 5a4a0546a: "when is my next appointment about my vision?" was seated
    # Show agenda by its words alone, no judge picked anything, and it got "No calendar is connected yet" beside the
    # eye-clinic booking in Documents). A question only: an order puts an event on it, the calendar lane's own turn.
    cannot_run: frozenset[str] = frozenset()
    if not _calendar_readable():
        # The reads are told apart from an order by the seats themselves (Show agenda, Check availability against
        # Propose event), never by the sentence's form: iMac gate75 on a06575674, "do I have anything booked for my
        # eyes coming up?" is no wh- question, so it kept its Check availability seat and got "No calendar is
        # connected yet" beside the eye-clinic booking.
        cannot_run = _CALENDAR_READS
    if other and all(not _pick_can_run(pick, web_runs, text) for pick in other):
        # Every tool the judge picked cannot run here: the web while it is off, a mail search with no mail account
        # connected ("how much was the tax refund" judged a mail search, benchmark on d8da327bc), a calendar read with
        # no calendar chosen (iMac gate71 on b8194f74d: "when am I seeing someone about my sore shoulder" got "No
        # calendars are chosen" beside the physio booking in Documents/Health).
        unrunnable_lookup = "judged_tool_turn"
    elif other:
        # The turn's judge read an order for one of VOOL's own tools (a reminder, mail, git, the web ...) that this
        # loop does not hold; the normal lane seats it.
        return RouteDecision(False, "judged_tool_turn")
    if is_media_edit(text):
        return RouteDecision(False, "media_edit_turn")
    if browser_turn:
        return RouteDecision(False, "browser_turn")
    blocked = _owner_context_blocks(dict(source_context or {}), session_id)
    if blocked:
        return RouteDecision(False, blocked)
    if asks_about_chat_attachment(text):
        # Nothing is bound (a bound file is `attachment_turn` above), yet the ask points at one.
        return RouteDecision(False, "attachment_ask_nothing_bound")
    if is_online_ask(text):
        if web_runs:
            return RouteDecision(False, "online_ask")
        unrunnable_lookup = unrunnable_lookup or "online_ask"
    if is_notes_ask(text) and not _moved_to_a_folder(source_context):
        return RouteDecision(False, "notes_ask")
    if _database_work_owns(text, dict(source_context or {})):
        # The person's own databases belong to the database tools, which this loop's brain does not
        # have: it answered "lacks sufficient context" to "has Tomas given everything back" and "is
        # Ines holding any books" (served run14), turns the database lane answers from real rows.
        return RouteDecision(False, "database_work")
    if _operator_order(text, cannot_run):
        return RouteDecision(False, "operator_turn")
    if skill_owns_turn(text):
        return RouteDecision(False, "skill_owns_turn")
    if advice_asked_beside_its_setting(text):
        # "Gradle sync takes ages on my desktop ... Any quick fix I should try first?": the computer is where
        # something else misbehaves, and the question asks the person's next step. Nothing on the disk answers it.
        return RouteDecision(False, "advice_ask")
    by_documents = by_judgement = False
    if unrunnable_lookup:
        # Only the owner's own files admit a lookup that cannot run: a word of a file's name or text, or the judges'
        # reading that it is about the owner's own life. Finding nothing, the turn falls through to its refusal.
        by_documents = names_owner_file(text, file_words) or (
            document_match is not None and bool(document_match(text))
        )
        if not by_documents:
            by_judgement = by_documents = _judged_a_file_the_owner_keeps(judged, documents_kept) or (
                _a_recall_the_documents_may_hold(text, session_id, source_context, documents_kept)
            ) or _a_lookup_about_the_owners_life(text, session_id, source_context, documents_kept) or (
                _a_question_the_owners_papers_may_answer(text, frozenset(), session_id, source_context, documents_kept)
            )
        if not by_documents:
            return RouteDecision(False, unrunnable_lookup)
    elif not (
        asks_about_own_files_or_computer(text)
        or is_privacy_ask(text)
        or _is_follow_up(text, session_id, source_context)
        or names_owner_file(text, file_words)
    ):
        # Last, and only for the owner's own turn: words the owner's documents hold (bounded,
        # in-memory index; no model call).
        by_documents = document_match is not None and bool(document_match(text))
        if not by_documents:
            # A question about the owner's own life that nothing saved answers may be in a document they keep, worded
            # otherwise than the ask ("what tyre size does our car take" beside "Tyres: 205/55 R16" in
            # Documents/Car): benchmark on d8da327bc answered it "I don't have that saved". The turn's judge read it
            # as a recall of the owner's own facts, so the documents are searched, whatever words they share with
            # it, before memory's "not saved", which still answers when the search finds nothing.
            by_judgement = by_documents = _judged_a_file_the_owner_keeps(judged, documents_kept) or (
                _a_recall_the_documents_may_hold(text, session_id, source_context, documents_kept)
            ) or _a_question_the_owners_papers_may_answer(text, judged, session_id, source_context, documents_kept)
        if not by_documents:
            return RouteDecision(False, "not_about_own_files")
    if not _NAMES_FILES_RE.search(str(text or "")) and _saved_list_answers(text, session_id, source_context):
        # "what's in the flock book?" with "shearing day is 19 june (the flock book)" saved: the thing asked into is
        # a list the owner keeps in memory, not a file (measured on the real app: the loop answered "the term appears
        # in several documents").
        return RouteDecision(False, "saved_list")
    if not points_at_files(text) and asks_what_owner_told(text):
        # "booking a flight later, any seat preference i told you about?" (H2H memory set on the real model): admitted
        # because "seat" names a file, the loop's model read the seat notes and answered "You mentioned preferring an
        # aisle seat" while "window seats" was saved. What the owner said is memory's and the chat's, not the disk's.
        return RouteDecision(False, "asks_what_owner_told")
    if (
        not points_at_files(text)
        and not asks_about_own_files_or_computer(text)
        and not is_privacy_ask(text)
        and not _is_follow_up(text, session_id, source_context)
        and not by_documents
        and _saved_fact_holds_file_words(text, session_id, source_context, file_words)
    ):
        # Admitted only because a word names a file, and that word is what a saved fact is about.
        return RouteDecision(False, "saved_fact_subject")
    if not points_at_files(text) and _names_owners_person(text, session_id, source_context):
        # "when does Marta have her birthday?" with "his daughter is called Marta and she turns 7 on 3 august" saved
        # (held-out set, real model): admitted because "birthday" names a file, answered "Marta's birthday is not
        # mentioned in the file". A question about someone the owner told VOOL about is memory's and the model's.
        return RouteDecision(False, "names_owners_person")
    if not points_at_a_file_or_the_machine(text) and _saved_memory_answers(text, session_id, source_context):
        # Its words name a file, yet a fact the owner saved answers it and the ask does not point at files: memory
        # answers, not a search of the disk.
        return RouteDecision(False, "saved_memory_answers")
    kept = skill_keeps_turn(text, source_context)
    if kept:
        return RouteDecision(False, kept)
    brain = resolve_brain() if resolve_brain is not None else None
    if brain is None:
        return RouteDecision(False, "brain_not_local")
    # The document a question is about is chosen by meaning whenever the turn names no file or place on the computer:
    # admitted on a word, a follow-up's timing or a judge's reading, the small model otherwise answered "I don't have
    # access" without opening anything ("how much was the tax refund?" beside tax-return-2025.txt) or searched its own
    # words and stopped ("what time does our boat to Estonia leave?" beside Travel/ferry-booking.md) (iMac gate69 on
    # 9d3c1de06). The judges' reading counts where the words are no question ("how strong are my glasses").
    by_meaning = by_judgement or (
        not points_at_a_file_or_the_machine(text) and (
            is_question(text) or _judged_a_file_the_owner_keeps(judged, documents_kept)
            or _judged_recall_with_documents(text, documents_kept)
        )
    )
    return RouteDecision(True, "admitted", brain, by_documents=by_documents, by_judgement=by_judgement,
                         by_meaning=by_meaning)


__all__ = [
    "CHANGES_ENV",
    "FLAG_ENV",
    "LOOP_RUNTIME_TOOLS",
    "RouteDecision",
    "ask_words",
    "asks_about_chat_attachment",
    "asks_about_own_files_or_computer",
    "asks_explicitly_about_own_things",
    "asks_what_owner_told",
    "change_reply",
    "changes_enabled",
    "decide",
    "flag_on",
    "is_media_edit",
    "is_notes_ask",
    "is_online_ask",
    "is_privacy_ask",
    "is_question",
    "is_red",
    "is_run_order",
    "is_write",
    "names_owner_file",
    "note_clean_turn",
    "own_content_words",
    "points_at_files",
    "skill_keeps_turn",
    "skill_owns_turn",
    "stands_alone",
]
