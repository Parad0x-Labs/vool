from __future__ import annotations

import re

from core.execution.constants import asks_runtime_for_a_fact, text_without_paths

from .models import OperatorActionIntent

# What a storage scan has to be ABOUT before it can be the answer. See the gate at its use site.
_STORAGE_TOPIC_RE = re.compile(
    r"\b(?:disk|disks|drive|drives|ssd|hdd|volume|volumes|partition|partitions|storage|space|"
    r"capacity|folder|folders|file|files|bloat|temp|cache)\b",
    re.IGNORECASE,
)

_INSPECT_HINTS = (
    "disk bloat",
    "what is eating space",
    "what's eating space",
    "taking space",
    "space usage",
    "find large files",
    "find the large files",
    "biggest files",
    "largest files",
    "find c drive",
    "find disk",
)
_CLEAN_HINTS = ("clean temp", "cleanup temp", "clean cache", "cleanup cache", "remove temp")
_PROCESS_HINTS = (
    "what processes",
    "top processes",
    "startup offenders",
    "process offenders",
    "memory hogs",
    "cpu hogs",
)
_SERVICE_HINTS = (
    "what services",
    "running services",
    "service offenders",
    "startup services",
    "startup items",
    "launch agents",
    "background services",
)
_TOOL_HINTS = (
    "what tools do you have",
    "list tools",
    "show tools",
    "tool inventory",
    "what can you execute",
    "what actions can you take",
)
_SCHEDULE_HINTS = (
    "schedule a meeting",
    "schedule meeting",
    "create calendar event",
    "create meeting",
    "schedule an event",
)
#: "make a reminder", "put a reminder in for 5pm", "set me up a reminder": the same order as "set a reminder". With "make",
#: "hey make a remidner to book a haircut tomorrow at 3pm ty" was left to the model, which booked a calendar event and
#: answered "Reminder scheduled" with another reminder's id (real-app check v3 on fe98e849, 2026-11-22).
_REMINDER_HINT_RE = re.compile(
    r"\bremind\s+me\b|(?<!\bi )(?<!\bwe )(?<!\bhe )(?<!\bshe )(?<!\bthey )"
    r"\b(?:set|create|schedule|add|make|put|set\s+up|setup)\s+(?:me\s+)?(?:up\s+)?"
    r"(?:(?:a|an|the|my)\s+)?(?:new\s+|quick\s+)?reminder\b",
    re.IGNORECASE,
)
#: The reminder words a slip is read as (core.typo_fold: a swapped, dropped or doubled letter; "remidner", "reminer").
#: "remainder" is a real word one letter from "reminder" ("show the deficit or remainder"): listed so the fold leaves it
#: as it is, the way core.contacts.requests lists "contract" beside "contact".
_REMINDER_VOCABULARY = ("reminder", "reminders", "remainder", "remainders")
_LIST_REMINDERS_RE = re.compile(
    r"\b(?:what|which|show|list)\b[^\n!?.]*\breminders?\b|\bmy\s+reminders?\b", re.IGNORECASE
)
_CANCEL_REMINDER_RE = re.compile(
    r"\b(?:cancel|delete|remove|call\s+off|scrub|scrap|drop|kill|nix|get\s+rid\s+of)\b[^\n!?.]*\breminders?\b", re.IGNORECASE,
)
_MOVE_REMINDER_RE = re.compile(
    r"\b(?:move|push|shift|delay|postpone|reschedule|resched)\b[^\n!?.!]*\breminders?\b", re.IGNORECASE,
)
_COMPLETE_REMINDER_RE = re.compile(
    r"\b(?:complete|completed|finish(?:ed)?|check(?:ed)? off|mark)\b[^\n!?.]*\breminders?\b"
    r"|\breminders?\b[^\n!?.]*\b(?:is|as)?\s*done\b",
    re.IGNORECASE,
)
_EDIT_REMINDER_RE = re.compile(
    r"\b(?:edit|rename|reword|change)\b[^\n!?.]*\breminders?\b", re.IGNORECASE,
)
_CANCEL_CALENDAR_RE = re.compile(
    r"\b(?:cancel|delete|remove|call\s+off|scrub)\b[^\n!?.]*\b(?:calendar|meeting|event|draft|\.ics|ics)\b", re.IGNORECASE
)
_MOVE_CALENDAR_RE = re.compile(
    r"\b(?:move|push|shift|reschedule|resched|change)\b[^\n!?.!]*\b(?:calendar|meeting|event|series|draft)\b", re.IGNORECASE
)
# A bare cancel whose words name no object, only a pointer back at the last thing: "cancel that
# one", "actually cancel that", "call it off", "cancel the last one". The clause carries no noun,
# so no noun-bearing lane above can own it; without this recognizer it fell through to the model,
# which replied "the reminder is canceled" while the stored row stayed scheduled (audit R07,
# 2026-10-29). The dispatch resolves the pointer against this chat's own rows and reports the
# real outcome. The match is anchored to a WHOLE clause and the anaphor may be followed only by
# politeness, so "cancel that flight" / "cancel that meeting" keep their own lanes (or none).
_CANCEL_ANAPHOR = r"(?:that\s+one|this\s+one|the\s+last\s+one|the\s+previous\s+one|the\s+latest\s+one|that|this|it|them|those)"
_CANCEL_LEAD = (
    r"(?:\s*(?:hey|ok|okay|so|and|but|please|just|simply|really|actually|sorry|hmm|wait|no|nope|yeah|yes|"
    r"never\s*mind|nevermind|on\s+second\s+thought|forget\s+it|can\s+you|could\s+you|would\s+you|will\s+you|"
    r"i\s+want\s+to|i\s+need\s+to|i'?d\s+like\s+to|i\s+would\s+like\s+to))*\s*"
)
_CANCEL_TAIL = r"(?:\s*(?:please|now|then|instead|thanks|thank\s+you|will\s+you|would\s+you|could\s+you|for\s+me))*\s*[.!]?\s*$"
_BARE_CANCEL_REFERENT_RE = re.compile(
    (r"^" + _CANCEL_LEAD + r"(?:cancel|scrub)\s+" + _CANCEL_ANAPHOR + _CANCEL_TAIL)
    + (r"|^" + _CANCEL_LEAD + r"call\s+" + _CANCEL_ANAPHOR + r"\s+off" + _CANCEL_TAIL)
    + (r"|^" + _CANCEL_LEAD + r"call\s+off\s+" + _CANCEL_ANAPHOR + _CANCEL_TAIL),
    re.IGNORECASE,
)
# The provider-backed availability lane: the request asks what is free/busy on a day or
# calendar. Checked with the draft-calendar kinds above so "cancel the event" still wins,
# but before the storage/process families and before _SCHEDULE_HINTS.
_FREE_SLOT_RE = re.compile(
    r"\bfree[\s-]{0,32}\d{0,16}[\s-]{0,32}(?:minute|min|hour|hr|half)?[\s-]{0,32}slot", re.IGNORECASE
)
_AVAILABILITY_RE = re.compile(
    r"\b(?:availability|available|free|busy|open)\b[^\n!?.]{0,400}\b(?:slot|time|calendar|schedule|window)\b"
    r"|\b(?:slot|calendar|schedule)\b[^\n!?.]{0,400}\b(?:availability|available|free|busy)\b"
    r"|\b(?:check|show|what|find|look)\b[^\n!?.]{0,400}\b(?:my|the)\s{1,32}(?:calendar|schedule)\b",
    re.IGNORECASE,
)
# "calendar" used as the name of a piece of code ("what does the calendar script print", "open
# calendar.py") is a project file, not the user's calendar. Measured 2026-10-29 (re-audit coding:S2):
# that question was read as an availability check and answered "no calendar provider is configured".
_CALENDAR_AS_CODE_RE = re.compile(
    r"\b(?:calendar|schedule|scheduler)(?:[\s_-]+|\.)"
    r"(?:script|scripts|file|module|code|program|function|class|component|py|js|ts|sh)\b",
    re.IGNORECASE,
)
# The agenda lane: the request asks WHAT IS ON the chosen calendars on a day/range. It must
# be checked before _AVAILABILITY_RE, whose broad "(show|what) ... my calendar" would otherwise
# claim every agenda question for the free-slot lane.
# The everyday windows an agenda ask names ("on tomorrow", "what have I got on friday", "this
# week's appointments"). A closed word class shared by the agenda recognizers below;
# parse_agenda_window (core.operator.calendar_agenda) resolves the same words into real bounds.
_AGENDA_WINDOW = (
    r"(?:today|tonight|tomorrow|yesterday|this\s+week|next\s+week|this\s+weekend|next\s+weekend|"
    r"the\s+weekend|this\s+month|next\s+month|upcoming|monday|tuesday|wednesday|thursday|friday|saturday|sunday)"
)
_AGENDA_RE = re.compile(
    r"\bwhat(?:'s| is)\s+on\s+(?:my|the|their|our)\s+(?:calendar|schedule|plate)\b"
    r"|\bwhat\s+do\s+(?:i|you|we)\s+have\b[^\n!?.]*\b(?:today|tomorrow|this week|next week|upcoming)\b"
    # "do I have anything on tomorrow" / "what have I got on friday" / "what am I doing this
    # weekend": the same have/got family over the whole window class.
    r"|\b(?:do|did)\s+(?:i|we)\s+have\b[^\n!?.]*\b" + _AGENDA_WINDOW + r"\b"
    r"|\bwhat\s+(?:have\s+(?:i|we)\s+got|am\s+(?:i|we)\s+doing)\b[^\n!?.]*\b(?:on\s+|for\s+|during\s+)?" + _AGENDA_WINDOW + r"\b"
    r"|\banything\s+(?:on|for|in|during)\s+" + _AGENDA_WINDOW + r"\b"
    # "show me this week's appointments" / "this week's meetings": a window possessive over an
    # event noun, in either order. Event nouns only: "what does my schedule look like this week"
    # keeps the availability lane that has always answered it (pinned by the fast-path tests).
    r"|\b(?:show|list|pull\s+up)\b[^\n!?.]*\b(?:this|next|the)\s+(?:week|weekend|month)'s?\b[^\n!?.]*\b(?:appointments?|meetings?|events?|schedule|calendar|agenda)\b"
    r"|\b(?:appointments?|meetings?|events?)\b[^\n!?.]*\b(?:this|next)\s+(?:week|weekend|month)\b"
    r"|\b(?:show|read|walk (?:me )?through)\b[^\n!?.]*\b(?:my|the)\s+(?:day|agenda)\b"
    r"|\b(?:my|the|this)\s+agenda\b[^\n!?.]*\b(?:for|from|this week|next week|today|tomorrow)\b"
    r"|\bagenda\s+(?:for|from)\b"
    r"|\bupcoming\s+(?:events?|meetings?|appointments?)\b"
    r"|\b(?:on|for)\s+(?:my|the)\s+calendar\b[^\n!?.]*\b(?:this week|next week|today|tomorrow)\b"
    r"|\bcalendar\b[^\n!?.]*\bfrom\s+[0-9]{4}-[0-9]{2}-[0-9]{2}\b"
    # "do I have any meetings this week?" -- measured 2026-11-11 (battery v9, installed build): it
    # missed this lane, reached a model with no calendar read, and was refused by the evidence check.
    r"|\b(?:do|will)\s+(?:i|we)\s+have\s+(?:any(?:thing)?\s+)?(?:meetings?|appointments?|events?|calls?)\b"
    r"[^\n!?.]*\b(?:today|tonight|tomorrow|this week|next week|this weekend)\b",
    re.IGNORECASE,
)
_SEARCH_CALENDAR_RE = re.compile(
    r"\b(?:search|find|look (?:up|for))\b[^\n!?.]*\bcalendar\b[^\n!?.]*\b(?:for|about|named|called|containing)\b"
    r"|\b(?:search|find)\b[^\n!?.]*\b(?:events?|meetings?|appointments?)\b[^\n!?.]*\b(?:about|named|called|containing|with)\b",
    re.IGNORECASE,
)
_LIST_CALENDARS_RE = re.compile(
    r"\b(?:list|show)\s+(?:my\s+|the\s+|all\s+|me\s+my\s+)?calendars?\b"
    r"|\b(?:which|what)\s+calendars?\b",
    re.IGNORECASE,
)
_INSPECT_EVENT_RE = re.compile(
    r"\b(?:show|describe|inspect|view|check|details\s+(?:of|for))\b[^\n!?.]*\bevent\b", re.IGNORECASE
)
# The named-event reads: a definite subject from the person's own life ("the school play", "the
# dentist appointment") under a schedule question. The subject is captured so the stand-downs can
# read it, and so the handler can search the store for those words.
_EVENT_SUBJECT = r"(?:the|my|this|that|our|an?)\s+(?P<evref>[A-Za-z][\w\-']*(?:\s+[\w\-']+){0,3})"
# A PUBLIC schedule is not a calendar row: "when is the next bus", "when is sunrise", "when does
# the episode come out" are live-info/world asks and keep their lanes. Closed subject classes on
# the CAPTURED subject only -- the frame never claims a sentence whose subject names a live
# service, a celestial event, a media release, or opening hours.
_LIVE_SCHEDULE_SUBJECT_RE = re.compile(
    r"\b(?:bus(?:es)?|trains?|trams?|ferries?|flights?|planes?|boats?|tube|metro|subway|shuttle|shuttles?|"
    r"sunrises?|sunsets?|moonrise|eclipses?|meteor\s+showers?|episode|episodes|premiere|premières?|"
    r"come[s]?\s+out|release[ds]?)\b",
    re.IGNORECASE,
)
_HOURS_ASK_RE = re.compile(r"\b(?:opens?|closes?|closed|open)\b|\bwhat\s+time\s+is\s+it\b", re.IGNORECASE)
_WHEN_EVENT_RE = re.compile(
    r"\bwhen\s+(?:is|are|was|were|does|do|did)\s+" + _EVENT_SUBJECT, re.IGNORECASE
)
_WHERE_EVENT_RE = re.compile(
    r"\b(?:where|what\s+time)\s+(?:is|are|was|were)\s+" + _EVENT_SUBJECT, re.IGNORECASE
)
_SOON_EVENT_RE = re.compile(
    r"\bis\s+" + _EVENT_SUBJECT + r"\s+(?:soon|coming\s+up|still\s+on|happening)\b", re.IGNORECASE
)
_SEEING_EVENT_RE = re.compile(
    r"\bam\s+i\s+(?:seeing|meeting|attending|going\s+to|due\s+(?:at|for))\s+"
    r"(?:(?:the|my|a|an|our)\s+)?(?P<evref>[A-Za-z][\w\-']*(?:\s+[\w\-']+){0,3})",
    re.IGNORECASE,
)
_COMING_UP_EVENT_RE = re.compile(
    r"\banything\s+coming\s+up\s+(?:with|for|about|regarding|on)\s+"
    r"(?:(?:the|my|our)\s+)?(?P<evref>[A-Za-z][\w\-']*(?:\s+[\w\-']+){0,3})",
    re.IGNORECASE,
)
# A past-tense ask ("was the dentist this week") is a schedule read only when it names a window:
# without one it is an opinion question ("was the school play good") and keeps the model lane.
_WAS_EVENT_RE = re.compile(r"\b(?:was|were)\s+" + _EVENT_SUBJECT, re.IGNORECASE)
_AGENDA_WINDOW_WORD_RE = re.compile(r"\b" + _AGENDA_WINDOW + r"\b", re.IGNORECASE)
_NAMED_EVENT_READ_RES = (_WHEN_EVENT_RE, _WHERE_EVENT_RE, _SOON_EVENT_RE, _SEEING_EVENT_RE, _COMING_UP_EVENT_RE)
# The frames whose words are personal on their own ("am I seeing ...", "anything coming up with
# ..."). The bare when/where/is-it-soon/was frames are not: "where is the eiffel tower", "where is
# the bathroom", "when is the election" share their shape, so those frames claim only a subject
# that names a thing people put on their own calendar.
_PERSONAL_EVENT_FRAMES = (_SEEING_EVENT_RE, _COMING_UP_EVENT_RE)
_PERSONAL_EVENT_NOUN_RE = re.compile(
    r"\b(?:appointments?|meetings?|plays?|lessons?|class(?:es)?|practices?|parties|party|dinners?|lunch(?:es)?|"
    r"breakfasts?|recitals?|rehearsals?|interviews?|dentist|doctor|check-?ups?|visits?|calls?|sessions?|"
    r"trainings?|weddings?|birthdays?|anniversar(?:y|ies)|exams?|haircuts?|bookings?|reservations?|events?|"
    r"retros?|stand-?ups?|ceremon(?:y|ies)|graduations?|recitals?|playdates?|sleepovers?|school\s+run|"
    r"parents?\s+evening|vet|physio|therapy|surgery|scan|concerts?|shows?|gigs?)\b",
    re.IGNORECASE,
)
# A place or a pick, not a booking: "where is the nearest doctor", "when is the best time to
# visit" ask about the world even though they carry an event noun.
_NOT_A_BOOKING_RE = re.compile(r"\b(?:nearest|closest|nearby|near\s+me|best|cheapest|good|open)\b", re.IGNORECASE)


def _is_personal_event_subject(subject: str) -> bool:
    """True when a bare when/where frame's subject names a thing on the person's own calendar."""
    return bool(_PERSONAL_EVENT_NOUN_RE.search(subject)) and _NOT_A_BOOKING_RE.search(subject) is None
# Space runs read whole where a word follows (`\s++`, `\s*+`), and the article with its spaces as one optional step:
# shared out between neighbouring space patterns, "schedule" + 32k spaces + a word took seconds. Same matches.
_PROPOSE_EVENT_RE = re.compile(
    r'\bpropose\s++(?:(?:a|an|the)\s*+)?(?:[\w-]+\s++){0,2}?(?:meeting|event|call|review|sync|appointment|slot)\b'
    r'|\bpropose\s+["\u201c]'
    r'|\boption\s+\d+\b[^\n!?.]*\b(?:propose|schedule|book|create)\b'
    r'|\bschedule\s++(?:the\s+)?[^\n!?.]*\baction\b[^\n!?.]*\bnote', re.IGNORECASE
)
_RENAME_EVENT_RE = re.compile(
    r"\b(?:rename|retitle)\b[^\n!?.]*\b(?:event|meeting|calendar|it)\b|\bchange\s+the\s+title\s+of\b", re.IGNORECASE
)
# Saving a note. "save"/"store" always ask the notes tool. The recording verbs ask it too, except when
# the note is a piece of writing FOR someone: "write me a short note to my neighbour about the fence" asks
# the model to write words, and was answered with the notes tool's ask-back (UX finding J-03, measured
# 2026-10-19 on 153148eb). "write" alone composes; it saves only with a storing cue (write down, titled,
# "with:", "note:", into my notes, note to self).
_STORE_NOTE_RE = re.compile(
    r"\b(?:save|store)\b[^\n!?.]*\bnote\b(?!-)|\bsave\s+meeting\s+notes\b|\bnote\s+(?:this|that|it)\s+down\b"
    # "keep a note for me: the code is 5523" is a keep-family ask, owned by _KEEP_NOTE_RE in _NoteSaveRecognizer
    # below, behind the ask gate that keeps statements and questions about keeping a note ("I keep a note that
    # my insurance renews in May", "why should I keep a note that nobody reads?") from saving one.
    # "save this: buy zucchini", "save this one: ..." -- the words after the colon are the note (audit N6). A statement
    # about the owner after the colon ("save this: my bike rack is spot 12") is a fact to remember, not a note.
    r"|^\W*(?:(?:please|pls|can\s+you|could\s+you)\s+)*(?:save|keep|jot\s+down)\s+(?:this|that)(?:\s+one)?(?:\s+for\s+me)?\s*:(?!\d)\s*"
    r"(?!(?:my|i|i'm|im|i've|ive|i'd|our|we|we're|we've|mine)\b)\S",
    re.IGNORECASE,
)
_RECORD_NOTE_RE = re.compile(
    r"\b(?P<verb>write|create|jot|take|make)\b(?P<between>[^\n!?.]*?)\bnote\b(?!-)(?P<after>[^\n!?.]*)", re.IGNORECASE
)
# A note addressed to a PERSON ("to my neighbour", "for my son's teacher", "to the school", "for Tom"). A bare
# verb ("a note to buy milk"), a time ("for tomorrow") or a thing ("for the meeting", "for work") is not
# someone: those notes are kept (review of af37f78: "take a note to buy milk" had stopped saving).
_NOT_A_PERSON = (
    r"(?:own\s+)?(?:notes?|notes\s+app|notebook|workspace|desktop|documents|downloads|folders?|files?|records?|list|"
    r"shopping|calendar|diary|journal|work|job|project|meeting|trip|holiday|reference|later|tomorrow|today|week|weekend|"
    r"morning|evening|class(?:es)?|exam|appointment|errands?|chores?)\b"
)
_PERSON_NOUN = (
    r"(?:neighbou?rs?|teachers?|school|landlord|landlady|nurses?|doctor|postman|postwoman|babysitter|team|people|"
    r"co-?workers?|colleagues?|boss|friends?|family|kids?|children|staff|guests?|hosts?|tenants?|clients?|customers?|"
    r"manager|cleaner|plumber|council|committee|office|parents?|caretaker|coach|vet|dentist|courier|driver|"
    r"mum|mom|dad|grandma|grandpa|aunt|uncle|wife|husband|partner|sister|brother|son|daughter)\b"
)
_NOTE_ADDRESSEE_RE = re.compile(
    r"^\s*(?:to|for)\s+(?:"
    r"(?:my|our|his|her|their|your)\s+(?!" + _NOT_A_PERSON + r")[\w'-]+"
    r"|(?:the|a|an|this|that|these|those)\s+(?:[\w'-]+\s+)?" + _PERSON_NOUN +
    r"|(?:him|her|them|everyone|everybody|someone|somebody)\b"
    r"|" + _PERSON_NOUN + r")",
    re.IGNORECASE,
)
_NOT_A_NAME = re.compile(
    r"(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|"
    r"August|September|October|November|December|Apple|I)\b"
)
_NOTE_NAMED_ADDRESSEE_RE = re.compile(r"^\s*(?:to|for)\s+(?P<name>[A-Z][a-z]+)\b")


def _note_is_addressed(after: str) -> bool:
    if _NOTE_ADDRESSEE_RE.match(after):
        return True
    named = _NOTE_NAMED_ADDRESSEE_RE.match(after)
    return bool(named and not _NOT_A_NAME.match(named.group("name")))


# A colon that separates the note's words: never one inside a clock time ("at 10:30").
_NOTE_WORDS_COLON_RE = re.compile(r"^[^\n:]{0,40}?(?<!\d):(?!\d)")
# "write me a note", "write my mum a little note": the person the words are for comes right after the verb.
_NOTE_RECIPIENT_FIRST_RE = re.compile(r"^\s*(?:me|him|her|them|us|my\s+\w+|our\s+\w+)\s+(?:a|an|the|some)\b", re.IGNORECASE)
# Notes that are writing by their kind, or by what they do ("a note thanking the nurse").
_COMPOSED_NOTE_KIND_RE = re.compile(
    r"\b(?:thank[\s-]*you|thanks|sympathy|condolences?|farewell|goodbye|love|apology|get[\s-]*well|birthday|welcome"
    r"|congratulations?|congrats|cover|excuse|permission|sick|apologetic|friendly|polite|kind|sweet|heartfelt|formal|cute)\s*$",
    re.IGNORECASE,
)
_COMPOSED_NOTE_PURPOSE_RE = re.compile(
    r"^\s*(?:thanking|congratulating|welcoming|apologi[sz]ing|asking|inviting|telling|explaining|reminding|wishing"
    r"|introducing|excusing|requesting|letting|informing|saying\s+(?:sorry|thanks|thank\s+you|goodbye))\b",
    re.IGNORECASE,
)
# What makes "write a note" a request to keep one, not to compose one.
_WRITE_NOTE_STORE_CUE_RE = re.compile(
    r"^\s*(?:down|it\s+down|this\s+down|that\s+down)\b"  # write down a note / write it down as a note
    r"|\b(?:titled|called|named)\b|\bwith\s*:(?!\d)|^\s*:(?!\d)|^\s*to\s+(?:my)?self\b"
    r"|\b(?:in|to|into|inside|on)\s+(?:my|the)\s+(?:own\s+)?(?:notes|notes\s+app|notebook|workspace)\b|\bapple\s+notes\b",
    re.IGNORECASE,
)
# The keep-family verbs ("keep a note", "add a note", "put (down) a note", "stick a note in",
# "pop/drop/jot a note", "retain a note"): their object is the INDEFINITE "a note" with at most
# a small adjective. "the/this/that note" is a note that already exists ("keep that note, I
# like it") and "notes" a habit ("keep notes of what you spend"); neither offers new words to
# the notes tool. The "down" particle may sit before the object ("put down a note") or after it
# ("put a note down for the plumber visit on friday"), where the gap check below reads it.
_KEEP_NOTE_RE = re.compile(
    r"\b(?P<verb>keep|add|put|stick|pop|drop|jot|retain)(?:\s+down)?\s+a\s+(?:(?:quick|short|new|little)\s+)?note\b(?!-)"
    r"(?P<after>[^\n!?.]*)",
    re.IGNORECASE,
)
# "save this one: buy zucchini and halloumi for saturdays bbq": the note is the "one" the chat is
# holding and the colon carries its words. Under the same ask gate as the keep family, because
# "I'll save this: ..." is a promise, not a request. A statement about the owner after the colon
# ("save this: my bike rack is spot 12", "save this: I take the 8:10 train") is a fact to
# remember, not a note: the same owner-word guard as the colon form in _STORE_NOTE_RE above.
_SAVE_DEMONSTRATIVE_RE = re.compile(
    r"\b(?:save|store)\s+(?:this|that)(?:\s+one)?\s*:(?!\d)"
    r"(?!\s*(?:my|i|i'm|im|i've|ive|i'd|our|we|we're|we've|mine)\b)",
    re.IGNORECASE,
)
# The same family holding the chat's own referent as the object ("stick this in my notes: call
# the bank", "pop this in my notes: renew passport"): the notes store is REQUIRED as the
# destination, because "this" offers no words of its own — "put this on the fridge" pins paper
# somewhere and keeps nothing. "this note"/"that note" is a note that already exists ("keep
# this note private") and stays out the same way as in the family above.
_KEEP_DEMONSTRATIVE_RE = re.compile(
    r"\b(?:keep|add|put|stick|pop|drop|jot|retain)(?:\s+down)?\s+(?:this|that)\b(?!\s+notes?\b)"
    r"(?P<after>[^\n!?.]*)",
    re.IGNORECASE,
)
# "note down that the meter reads 4471" / "write down the gate code 1199": the phrasal verb
# itself stores, with no note object at all. Bare "note that ..." / "note how ..." — no "down" —
# is information said to the chat and never matches here: the particle is what makes the verb a
# storing one. A rest that still holds the word "note" belongs to the record lane below, whose
# person and kind guards know it. The words after the verb are a that-clause, a non-clock
# colon, a dash separator, or a plain object with no finite verb ("note down the gate code
# 1199"); "write down your goals is good advice" is advice about writing, not a note to keep.
_NOTE_DOWN_RE = re.compile(r"\b(?:note|write|jot)\s+down\b(?P<rest>[^\n!?.]*)", re.IGNORECASE)
_NOTE_DOWN_FINITE_RE = re.compile(
    r"\b(?:is|are|was|were|am|has|have|had|does|do|did|will|would|shall|should|could|might|must)\b"
    r"|'s\b",
    re.IGNORECASE,
)
# The only words allowed before the verb of an ask: nothing, a leading please/kindly, one
# can/could/will/would you, and the fillers please/just/also. Measured 2026-10-28 (amendment 1,
# SKILL MASTER thread) against the tool-seating branch (Job 4, R13): it passed its four probes
# but saved notes from statements ("I keep a note that my insurance renews in May") and questions
# ("why should I keep a note that nobody reads?") -- a subject or question word before the verb
# is someone talking about keeping a note, not asking this runtime to keep one.
_ASK_CUE_PREFIX_RE = re.compile(
    r"\s*(?:(?:please|kindly)\s+)?(?:(?:can|could|will|would)\s+you\s+)?(?:(?:please|just|also)\s+)*",
    re.IGNORECASE,
)
# What after the object makes the request carry note words: a that-clause, a colon separator
# (read through the clock-colon guard), saying/says, an about-phrase ("add a note about the
# boiler service"), or an of-phrase ("keep a note of my prescriptions"). A destination alone
# ("put a note on the piano") or "keep in mind ..." names no words to keep, so it is not a
# save. "of" carries the words only straight after the note: later in the sentence it belongs
# to those words ("know it is out of tune"), never to the ask.
_KEEP_NOTE_CONTENT_RE = re.compile(r"\bthat\b|\bsay(?:s|ing)\b|\babout\b", re.IGNORECASE)
_KEEP_NOTE_OF_RE = re.compile(r"^\s*of\b", re.IGNORECASE)
# "for ..." is a cue only when it is not the gap-filler "for me"/"for later": "put a note down
# for the plumber visit on friday" carries the visit as the note's words, while "keep a note
# for me: garage keypad code is 5523" waits behind the filler. A dash separator is a hyphen
# between spaces or an en/em dash, never the hyphen inside "double-sided" or "note-taking".
_KEEP_NOTE_FOR_RE = re.compile(r"\bfor\b(?!\s+(?:me|later)\b)", re.IGNORECASE)
_KEEP_NOTE_DASH_RE = re.compile(r"(?<=\s)-(?=\s)|[\u2013\u2014]")
# What the span between the note object and its first content cue may hold: nothing (the cue
# follows the note), "for me"/"for later", or the notes store itself as the destination ("to
# my notes app", "in my notebook", "on my workspace", "Apple Notes", "to myself"). Any other
# thing in that span ("to the invoice", "on the piano", "in the email") is something the note
# is added onto, and a note added onto another thing is not kept in the notes store. The
# particle "down" may also sit there, alone ("put a note down for the plumber visit on
# friday") or in front of the store ("put a note down in my notes: ...").
_STORE_PLACE_WORDS = (
    r"for\s+(?:me|later)"
    r"|(?:to|in|into|inside|on)\s+(?:(?:my|the)\s+)?(?:own\s+)?(?:notes|notes\s+app|notebook|workspace)"
    r"|(?:(?:to|in|into|inside|on)\s+)?apple\s+notes"
    r"|to\s+(?:my)?self"
)
_KEEP_NOTE_STORE_PLACE_RE = re.compile(_STORE_PLACE_WORDS, re.IGNORECASE)
# The notes store itself, without the gap-fillers: "for me"/"for later"/"to myself" may stand between a NOTE and its
# words, but behind "this"/"that" they name no store at all. "keep this in the back of your head for later: ..." asks
# the assistant to remember, and the filler read as a destination made it a note save (Mac gate 15 on 06a3f89fc: the
# fact went to the notes and a later question about it found nothing held).
_DEMONSTRATIVE_STORE_PLACE_RE = re.compile(
    r"(?:to|in|into|inside|on)\s+(?:(?:my|the)\s+)?(?:own\s+)?(?:notes|notes\s+app|notebook|workspace)"
    r"|(?:(?:to|in|into|inside|on)\s+)?apple\s+notes",
    re.IGNORECASE,
)
_KEEP_NOTE_DOWN_PLACE_RE = re.compile(r"down(?:\s+(?:" + _STORE_PLACE_WORDS + r"))?", re.IGNORECASE)


# "log today's session: 5k run, 28 minutes" / "track my run: 5k in 28 minutes": a log of the person's own day, with
# its entry after the colon, is a note. Mac AQ row 4b on cbc915ec: "Got it -- 5k run in 28 minutes. ... How did it
# feel?" with nothing kept. Only log/track, only "my/today's/this/the <thing>:" and only with an entry after the colon.
_LOG_ENTRY_RE = re.compile(
    r"\b(?:log|track)\s+(?:(?:today|tonight|yesterday)['’]?s?|my)\s+(?:[a-z][\w'-]*\s+){0,3}?[a-z][\w'-]*"
    r"\s*:\s*\S",
    re.IGNORECASE,
)


def asks_to_log_an_entry(text: str) -> bool:
    """Whether the ask logs an entry of the person's own day ("log today's session: 5k run, 28 minutes").

    The wording leaves nothing for a chosen model to decide: the entry is after the colon and the ask is to keep it.
    """
    words = str(text or "")
    logged = _LOG_ENTRY_RE.search(words)
    return bool(logged) and _note_ask_is_positioned(words, logged.start())


# What may stand between "keep that" and the notes store when the referent is the whole object: a short noun
# phrase naming the answer ("routine", "plan", "list for me"), then the notes store, then the sentence end.
_REFERENT_INTO_NOTES_RE = re.compile(
    r"\s*(?:[a-z][\w'-]*\s+){0,3}?"
    r"(?:to|in|into|inside|on)\s+(?:(?:my|the)\s+)?(?:own\s+)?(?:notes|notes\s+app|notebook|apple\s+notes)"
    r"(?:\s+(?:please|pls|for\s+me|for\s+later|too))?\s*$",
    re.IGNORECASE,
)


def _note_ask_is_positioned(text: str, start: int) -> bool:
    """True when the verb at `start` opens its own sentence, or follows only ask cues.

    Only the verb's own sentence counts (split on . ! ? and newlines): "I take the 7:15 train.
    Keep a note of it." is still an ask, while the same prefix inside one sentence is a report.
    """
    prefix = re.split(r"[.!?\n]", text[:start])[-1]
    return _ASK_CUE_PREFIX_RE.fullmatch(prefix) is not None


def _keep_note_first_cue(after: str) -> int | None:
    """The position of the FIRST content cue in `after`, or None when no cue comes.

    The cue set is the one `_KEEP_NOTE_CONTENT_RE` searches anywhere (that-clause, say/says/
    saying, about), the first non-clock colon (`_NOTE_WORDS_COLON_RE`), "of" only straight
    after the note (`_KEEP_NOTE_OF_RE`), "for" outside the gap-fillers "for me"/"for later"
    (`_KEEP_NOTE_FOR_RE`), and a dash separator (`_KEEP_NOTE_DASH_RE`)."""
    cue: int | None = None

    def earlier(candidate: int) -> None:
        nonlocal cue
        if cue is None or candidate < cue:
            cue = candidate

    words = _KEEP_NOTE_CONTENT_RE.search(after)
    if words:
        earlier(words.start())
    colon = _NOTE_WORDS_COLON_RE.match(after)
    if colon:
        earlier(colon.end() - 1)
    of = _KEEP_NOTE_OF_RE.match(after)
    if of:
        earlier(of.start())
    for_word = _KEEP_NOTE_FOR_RE.search(after)
    if for_word:
        earlier(for_word.start())
    dash = _KEEP_NOTE_DASH_RE.search(after)
    if dash:
        earlier(dash.start())
    return cue


def _keep_note_cue_gap(after: str) -> str | None:
    """The span between the note object and its FIRST content cue, or None when no cue comes."""
    cue = _keep_note_first_cue(after)
    return None if cue is None else after[:cue]


def _keep_note_gap_may_store(gap: str) -> bool:
    """True when the span before the content cue holds only whitespace, a store place, the
    "down" particle, or "down" in front of a store place."""
    place = gap.strip()
    return (
        not place
        or _KEEP_NOTE_STORE_PLACE_RE.fullmatch(place) is not None
        or _KEEP_NOTE_DOWN_PLACE_RE.fullmatch(place) is not None
    )


class _NoteSaveRecognizer:
    """`search(text)` like a compiled pattern: a match when the text asks to keep a note.

    One recognizer for the parser and for composed-request co-presence (`core.local_operator_actions`), so a
    note written for someone is never a save part of a composed request either."""

    @staticmethod
    def search(text: str) -> re.Match[str] | None:
        text = str(text or "")
        stored = _STORE_NOTE_RE.search(text)
        if stored:
            return stored
        logged = _LOG_ENTRY_RE.search(text)
        if logged and _note_ask_is_positioned(text, logged.start()):
            return logged
        for match in _KEEP_NOTE_RE.finditer(text):
            after = match.group("after")
            # The ask gate first (a statement or question about keeping is never a save), then
            # the content cue with the place it sits behind: the words may follow the note
            # directly, wait behind "for me"/"for later", or sit behind the notes store itself
            # as the destination — any other thing between the note and its words ("to the
            # invoice", "on the piano") is a place the note is added onto, not a save. Then
            # the same person guard as the record verbs: a note TO a person is composed
            # writing. "to my notes app" is a destination, not a person (`_NOT_A_PERSON`),
            # so "add a note to my notes app that ..." stays a save.
            if not _note_ask_is_positioned(text, match.start()):
                continue
            gap = _keep_note_cue_gap(after)
            if gap is None or not _keep_note_gap_may_store(gap):
                continue
            if _note_is_addressed(after):
                continue
            return match
        demonstrated = _SAVE_DEMONSTRATIVE_RE.search(text)
        if demonstrated and _note_ask_is_positioned(text, demonstrated.start()):
            return demonstrated
        for match in _KEEP_DEMONSTRATIVE_RE.finditer(text):
            after = match.group("after")
            # The ask gate as the keep family, then the notes store as a REQUIRED destination:
            # the object "this"/"that" offers no words of its own, so they must sit behind the
            # store ("stick this in my notes: call the bank"). Then the same person guard —
            # a referent going to a person is composed writing, not a kept note.
            if not _note_ask_is_positioned(text, match.start()):
                continue
            place = _DEMONSTRATIVE_STORE_PLACE_RE.search(after)
            cue = _keep_note_first_cue(after)
            if place is not None and cue is None and _REFERENT_INTO_NOTES_RE.fullmatch(after):
                # "keep that routine in my notes" after an answer: the referent is the chat's own last answer, which
                # `core.operator.notes.with_the_answer_it_follows` saves. Mac AQ row 4a on cbc915ec: the memory lane
                # took it and answered "I already had that in memory." with nothing saved anywhere.
                if not _note_is_addressed(after):
                    return match
                continue
            if place is None or cue is None or cue < place.end():
                continue
            if _note_is_addressed(after):
                continue
            return match
        for match in _RECORD_NOTE_RE.finditer(text):
            verb = match.group("verb").lower()
            between, after = match.group("between"), match.group("after")
            if verb == "make" and not re.fullmatch(r"\s*(?:an?\s+)?(?:quick\s+|short\s+|new\s+)?", between, re.IGNORECASE):
                continue  # only "make a note" itself: "make a title for a QA note" is writing
            if verb == "take" and re.match(r"^\s*of\b", after, re.IGNORECASE) and not between.strip():
                continue  # "take note of how long it takes": pay attention, not a note
            # A storing cue (down, titled, "note:", "with:", into my notes, to self) decides first.
            stores = bool(_WRITE_NOTE_STORE_CUE_RE.search(between) or _WRITE_NOTE_STORE_CUE_RE.search(after))
            if not stores and verb != "jot" and (
                _note_is_addressed(after) or _NOTE_RECIPIENT_FIRST_RE.match(between)
                or _COMPOSED_NOTE_KIND_RE.search(between) or _COMPOSED_NOTE_PURPOSE_RE.match(after)
            ):
                continue
            if verb == "write" and not stores and not _NOTE_WORDS_COLON_RE.match(after):
                continue
            return match
        for match in _NOTE_DOWN_RE.finditer(text):
            rest = match.group("rest")
            if re.search(r"\bnotes?\b", rest, re.IGNORECASE):
                continue  # a note object belongs to the record lane above, with its own guards
            # The ask gate as everywhere above: a subject or question word before the verb is
            # someone talking about writing down, not asking this runtime to keep it.
            if not _note_ask_is_positioned(text, match.start()):
                continue
            if (
                re.match(r"\s*that\b", rest, re.IGNORECASE)
                or _NOTE_WORDS_COLON_RE.match(rest)
                or _KEEP_NOTE_DASH_RE.search(rest)
                or (rest.strip() and not _NOTE_DOWN_FINITE_RE.search(rest))
            ):
                return match
        return None


_SAVE_NOTE_RE = _NoteSaveRecognizer()
_FIND_NOTES_RE = re.compile(
    r"\b(?:find|search|look\s+(?:up|for)|list|show)\b[^\n!?.]*\bnotes?\b"
    # "check my notes for the plumber", "look through my notes about the boiler", "do my notes mention
    # the dentist": a search of the notes. Skills A/B on the v0.8 head (2026-11-13): "check my notes
    # for the plumber" reached the model unparsed, which chose save_note.
    r"|\b(?:check|look\s+(?:in|into|through|at|over)|go\s+(?:through|over)|scan|skim|read\s+through|dig\s+through)\s+"
    r"(?:my|our|the)\s+(?:[\w'’-]+\s+)?notes\b(?!\s+(?:app|application|settings|folder\s+settings)\b)"
    r"|\b(?:do|does|did)\s+(?:my|our|the)\s+notes\s+(?:mention|say|talk\s+about|have|contain|include)\b"
    # "do i have a note about the boiler service anywhere", "is there a note on the dentist": a search
    # of the notes (red/blue round 7 M6, Mac, 2026-11-13: answered by the saved-chat search instead).
    r"|\b(?:do\s+(?:i|we)\s+have|have\s+(?:i|we)\s+got|is\s+there|are\s+there|did\s+(?:i|we)\s+(?:make|write|keep|save))\s+"
    r"(?:a|an|any|some)\s+(?:[\w'’-]+\s+)?notes?\s+(?:about|on|for|regarding|mentioning)\b",
    re.IGNORECASE,
)
# The recoverable-delete lane for workspace notes, and the Apple Notes family. Both are
# anchored on their own words so the workspace save/show/search lanes above keep their requests.
_ARCHIVE_NOTE_RE = re.compile(
    r"\b(?:archive|delete|remove)\b[^\n!?.]*\bnotes?\b", re.IGNORECASE,
)
_RESTORE_NOTE_RE = re.compile(
    r"\b(?:restore|bring back|unarchive)\b[^\n!?.]*\bnotes?\b", re.IGNORECASE,
)
_APPLE_NOTE_APPEND_RE = re.compile(r"\bappend\b[^\n!?.]*\bapple\s+note\b", re.IGNORECASE)
_APPLE_NOTE_RENAME_RE = re.compile(r"\brename\b[^\n!?.]*\bapple\s+note\b", re.IGNORECASE)
_APPLE_NOTE_DELETE_RE = re.compile(r"\b(?:delete|remove)\b[^\n!?.]*\bapple\s+note\b", re.IGNORECASE)
_SHOW_NOTE_RE = re.compile(
    r"\b(?:show|read|open|display)\s+(?:the|my|that)\s+note\b"
    r"|\bwhat(?:'s| is)(?:\s+in)?\s+(?:the|my|that)\s+note\b"
    r"|\b(?:show|read|open|display)\b[^\n!?.]*\bnote\s+(?:titled|called|named)\b",
    re.IGNORECASE,
)
# Words that approve the action a request names. One counts only as a word of the request itself: whole, and outside every
# value the request names (see `_approval_requested`). Exact on purpose: an approval is never typo-folded.
_APPROVAL_HINTS = ("approve", "go ahead", "do it", "proceed", "yes", "fuck it", "clean all", "delete all", "remove all")
_APPROVAL_WORDS_RE = re.compile(
    r"\b(?:" + "|".join(r"\s+".join(map(re.escape, hint.split())) for hint in _APPROVAL_HINTS) + r")\b", re.IGNORECASE
)
_APPROVE_WORD_RE = re.compile(r"\bapprove\b", re.IGNORECASE)
_APPROVAL_ID_RE = re.compile(
    r"\b(?:approve|cleanup|clean|schedule|calendar|meeting|move|archive|folder)\s+([0-9a-f]{8}-[0-9a-f-]{27,})\b",
    re.IGNORECASE,
)
_MOVE_WORD_RE = re.compile(r"\b(?:move|relocate|archive)\b", re.IGNORECASE)
# The folder noun, as the approval arm's action word: "approve folder <id>" approves, "don't approve folder <id>" does not.
_FOLDER_NOUN_RE = re.compile(r"\bfolder\b", re.IGNORECASE)
# The kind word of the folder preview's own approval line ('approve folder <id>'), right before the id.
_FOLDER_BEFORE_ID_RE = re.compile(r"\bfolder\s+(?=[0-9a-f]{8}-[0-9a-f-]{27,}\b)", re.IGNORECASE)
# "move the cat photo from Pictures to my Desktop": a file the owner names or describes, between two of their own
# folders. The handler finds the one file (core.local_operator_actions.resolve_everyday_move) and previews the move.
# "move the cat photo from Pictures to my Desktop": what is moved (`what`), from where (`src`) and to where (`dst`),
# read as the one pattern
#   ^\s*(?:(?:hey|ok|okay|so)\s*,?\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|please\s+|pls\s+|
#   i\s+(?:want|need)\s+you\s+to\s+|i'?d\s+like\s+you\s+to\s+)?
#   move\s+(?!on\b|it\b|over\b|up\b|forward\b)(?:the\s+|my\s+|this\s+|that\s+)?(?P<what>[\w'\-. ]+?)
#   (?:\s+(?:from|out\s+of|in)\s+(?:the\s+|my\s+)?(?P<src>pictures|...|music)(?:\s+folder)?)?
#   \s+(?:to|into|onto)\s+(?:the\s+|my\s+)?(?P<dst>desktop|...|music)(?:\s+folder)?\b
# reads it, now in one pass. As that pattern, a run of spaces could be shared out between `\s+`, `what` and the
# tail's own `\s+` in every way, each re-reading the rest: "move" + 32k spaces + one word never finished. Here a
# tail is tried once per run of spaces (from anywhere in a run it reads the same), and the backtracking orders the
# pattern had (the whole run first, then the article, then a run cut short) are kept, so every text gives the same
# `what`, `src`, `dst` and end as before.
_MOVE_PREFIX_RE = re.compile(
    r"\s*+(?:(?:hey|ok|okay|so)(?:\s*+,\s++|\s++))?(?:(?:can|could|would|will)\s++you\s++(?:please\s++)?|please\s++|"
    r"pls\s++|i\s++(?:want|need)\s++you\s++to\s++|i'?d\s++like\s++you\s++to\s++)?"
    r"move(\s++)", re.IGNORECASE)
_MOVE_BLOCKED_RE = re.compile(r"(?:on|it|over|up|forward)\b", re.IGNORECASE)
_MOVE_ARTICLE_RE = re.compile(r"the\s+|my\s+|this\s+|that\s+", re.IGNORECASE)
_MOVE_WHAT_CHAR_RE = re.compile(r"[\w'\-. ]")
_MOVE_TAIL_RE = re.compile(
    r"(?:\s++(?:from|out\s++of|in)\s++(?:the\s++|my\s++)?(?P<src>pictures|downloads|desktop|documents|movies|music)"
    r"(?:\s++folder)?)?"
    r"\s++(?:to|into|onto)\s++(?:the\s++|my\s++)?(?P<dst>desktop|downloads|documents|pictures|movies|music)(?:\s++folder)?\b",
    re.IGNORECASE)


class _MoveMatch:
    __slots__ = ("_end", "_groups")

    def __init__(self, what, tail):
        self._groups = {"what": what, "src": tail.group("src"), "dst": tail.group("dst")}
        self._end = tail.end()

    def group(self, name):
        return self._groups[name]

    def groupdict(self):
        return dict(self._groups)

    def end(self):
        return self._end


def _move_tail(text, start):
    """The shortest `what` from `start` and the tail after it. A tail starting inside a run of spaces reads the
    same from anywhere in that run, so each run is tried once."""
    index = start + 1
    while index <= len(text) and _MOVE_WHAT_CHAR_RE.match(text, index - 1):
        if index < len(text) and text[index].isspace() and not (index - 1 > start and text[index - 1].isspace()):
            tail = _MOVE_TAIL_RE.match(text, index)
            if tail is not None:
                return _MoveMatch(text[start:index], tail)
        index += 1
    return None


def _move_inside_run(text, first, end):
    """`what` starting inside the run of spaces text[first:end], as backtracking that run's `\\s+` reads it."""
    if end - 1 > first:
        found = _move_tail(text, end - 1)
        if found is not None:
            return found
    for position in range(end - 2, first, -1):
        if text[position] == " ":
            tail = _MOVE_TAIL_RE.match(text, position + 1)
            return _MoveMatch(" ", tail) if tail is not None else None
    return None


def _everyday_move_match(text):
    head = _MOVE_PREFIX_RE.match(text)
    if head is None:
        return None
    first, end = head.span(1)
    if _MOVE_BLOCKED_RE.match(text, end) is None:
        article = _MOVE_ARTICLE_RE.match(text, end)
        if article is not None:
            found = _move_tail(text, article.end())
            if found is None:
                found = _move_inside_run(text, end + len(article.group(0).rstrip()), article.end())
            if found is not None:
                return found
        found = _move_tail(text, end)
        if found is not None:
            return found
    return _move_inside_run(text, first, end)


class _EverydayMove:
    """`EVERYDAY_MOVE_RE.search(text)`, as callers have always used it."""

    @staticmethod
    def search(text):
        return _everyday_move_match(str(text))


EVERYDAY_MOVE_RE = _EverydayMove


# A quoted value closes on the SAME mark it opened with, so an apostrophe inside double quotes belongs to the value:
# 'schedule a meeting "Parents' evening"' was read as "Parents" (gate 49 case 3, seen on the approval card, CUT 42).
_QUOTED_PATH_RE = re.compile(r""""([^"]+)"|'([^']+)'""")
# "set up a folder called Invoices on my desktop", "make a Taxes 2026 folder in Documents": one new
# folder on one of the owner's own home roots, named in everyday words. Two name shapes (after a
# "called/named" connector, or between the verb and the folder noun); the PLACE is required —
# without one of the owner's own roots named there is no safe target and this lane stays out
# (nothing is ever created in VOOL's own runtime home). The handler
# (core.operator.handlers.handle_make_directory) resolves the exact path through the machine write
# authority, previews it, and asks first.
_EVERYDAY_FOLDER_VERB_RE = r"(?:set\s+up|setup|set\-up|make|create|new)"
_EVERYDAY_FOLDER_PLACE_RE = r"(?P<place>desktop|downloads|documents|docs)"
EVERYDAY_MAKE_FOLDER_RE = re.compile(
    rf"\b{_EVERYDAY_FOLDER_VERB_RE}\s+(?:me\s+)?(?:an?\s+|the\s+)?(?:new\s+)?"
    rf"(?:"
    rf"(?:folder|directory)\s+(?:called|named|titled)\s+[\"']?(?P<name_after>[A-Za-z0-9][\w'’ \-]*?)[\"']?"
    rf"|"
    rf"[\"']?(?P<name_before>[A-Za-z0-9][\w'’ \-]*?)[\"']?\s+(?:new\s+)?(?:folder|directory)"
    rf")"
    rf"\s+(?:on|in|under|inside|within|onto|into)\s+(?:my\s+|the\s+|our\s+|your\s+)?{_EVERYDAY_FOLDER_PLACE_RE}\b",
    re.IGNORECASE,
)
_WINDOWS_PATH_RE = re.compile(r"\b([A-Za-z]:\\[^\n\r\"']*)")
_POSIX_PATH_RE = re.compile(r"\b(?:in|on|under|at)\s+(/[^?\n\r]+)")
_SPACE_WORD_RE = re.compile(r"\bspace\b")
# "delete temp files", and the everyday forms (audit 2026-10-27: "my laptop is slow, can you clear out my
# temp files?" got the memory report instead of the cleanup preview; re-audit 2026-10-29, files:F57:
# "clean up the temporary files", "tmp files").
_DELETE_TEMP_FILES_RE = re.compile(
    r"\b(?:delete|remove|clear|clean|wipe|empty|get\s+rid\s+of)\s+(?:out\s+|up\s+)?(?:all\s+)?(?:of\s+)?"
    r"(?:my\s+|the\s+|those\s+)?(?:temp(?:orary)?|tmp)\s+files?\b",
    re.IGNORECASE,
)


def _head_words_re(*phrases: str) -> re.Pattern[str]:
    """The first word of each phrase, whole: the words that name the action a recognizer's phrases ask for."""
    heads = sorted({phrase.split()[0] for phrase in phrases})
    return re.compile(r"\b(?:" + "|".join(map(re.escape, heads)) + r")\b", re.IGNORECASE)


# The words that name the action an approving kind runs, taken from the kind's own recognizer. A negation that reaches one
# withholds the approval ('yes, but do not remove temp files'); see `core.operator.approval_polarity`.
_SCHEDULE_ACTION_RE = _head_words_re(*_SCHEDULE_HINTS)
_CLEANUP_ACTION_RE = _head_words_re(*_CLEAN_HINTS, "clean temp files", "delete temp files")
# The Notes delete and calendar proposal recognizers also need the words around their verb ("apple note", "meeting"), which
# an action taken back with a pronoun does not repeat ("actually, don't delete it"). Their verbs name the action.
_NOTE_DELETE_ACTION_RE = _head_words_re("delete", "remove")
_PROPOSE_ACTION_RE = _head_words_re("propose", "book", "schedule", "create")


# "remind me, what's my locker number now?" (a comma after "me", "what's") is the same recall: on 0a84ca8f it was
# parsed as a reminder to schedule and answered "I could not read a date or time in that" (served, 2026-11-14).
# "remind me of the name of my nephew's goldfish": "remind me of X" asks to be told X again, whatever word opens X.
# Only "of my ..." was read that way, so with "of the ..." the same recall was parsed as a reminder to schedule and
# answered "I could not read a date or time in that" (served on d2dacb04, 2026-11-22). A reminder still needs its
# time or its "to ...", both checked before and inside this pattern; "remind me about the bins" is left as it was.
# Each space run is read once: runs read whole where a word follows (`\s*+`, `\s++`), and the run before the fact
# left to the fact itself (one `\s`, then `[^.!?]++`). Split between two space patterns in every way, "remind me"
# + 32k spaces + one more word held the parser for over a minute. The same texts match.
_REMIND_ME_OWN_FACT_RE = re.compile(
    r"^\s*(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:please\s+)?remind\s+me\s*+[,:\u2013\u2014-]?\s*+"
    r"(?:again(?:\s*+,\s++|\s++))?"
    r"(?:(?:of\s+|about\s+|what(?:\s+|['\u2019]s\s+))?(?:is\s+)?my\s"
    r"|(?:which|what|who|where|when|how)(?:\s|['\u2019]s\s)|the\s|of\s)"
    r"(?![^.!?]*\bto\s+\w)[^.!?]++[.!?]?\s*+$",
    re.IGNORECASE,
)


def _asks_to_recall_not_to_be_reminded(words: str) -> bool:
    """ "Remind me what I told you about my landlord" asks what was said, not for a reminder.

    Measured 2026-10-06 on 9adff83 with pack 2 applied: it was parsed as a reminder to schedule and
    answered "I could not read a date or time in that." A recollection that names a time is still
    a reminder ("remind me tomorrow at 9 what I said about the rent").
    """
    from core.execution.constants import conversation_recall_remainder
    from core.operator.when import time_expression_spans

    if time_expression_spans(words, word_dates=False):
        return False
    # "remind me my bike lock code word" / "remind me of my gym locker number": the object is one of
    # the speaker's OWN facts and nothing is to be done later (no "to ...", no time) -- a recall.
    # Measured 2026-11-11 by the acceptance runner: it was parsed as a reminder to schedule.
    if _REMIND_ME_OWN_FACT_RE.match(words):
        return True
    # A lead-in before "remind me" ("hey remind me what we were talking about :)") is no part of the ask: read with it,
    # the recall was scheduled as a reminder and answered "I could not read a date or time in that" (real-app check v3
    # on fe98e849, 2026-11-22). Only a lead-in of its own words: one with "I"/"my" in it may hold the ask.
    lead = _LEAD_BEFORE_REMIND_ME_RE.match(words)
    if lead is not None and not _OWNER_WORD_RE.search(lead.group(0)) and _REMIND_ME_OWN_FACT_RE.match(words[lead.end():]):
        return True
    return conversation_recall_remainder(words) is not None


_LEAD_BEFORE_REMIND_ME_RE = re.compile(
    r"^\s*(?:[a-z]+[,!.:;-]*\s+){1,3}?(?=(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:please\s+)?remind\s+me\b)", re.IGNORECASE,
)
_OWNER_WORD_RE = re.compile(r"\b(?:i|me|my|mine|we|us|our)\b", re.IGNORECASE)


_REMIND_ME_RE = re.compile(r"\bremind\s+me\b", re.IGNORECASE)
_QUESTIONED_OBJECT_RE = re.compile(r"\b(?:what|which|anything|something|whatever)\b", re.IGNORECASE)
_STRANDED_PREPOSITION_RE = re.compile(r"^\s*(?:of|about)\b(?P<rest>.*)$", re.IGNORECASE | re.DOTALL)


def _asks_what_it_will_remind(words: str) -> bool:
    """ "What are you going to remind me of tomorrow?" asks about reminders already set, not for a new one.

    The thing to be reminded of is the question word itself, so the "of"/"about" after "remind me" is left with
    nothing but a time after it (a stranded preposition). A new reminder always has its subject there ("remind me
    about the haircut at 4"). The question word has to sit in the same clause before "remind me", so a lead-in
    ("what a day, remind me about the bins") keeps its reminder. Measured on 58f60bbf3 (2026-11-22): "anything I
    asked you to remind me about?" and "what will you remind me about on friday" were parsed as reminders to set.
    """
    from core.operator.when import time_expression_spans

    for match in _REMIND_ME_RE.finditer(words):
        clause_start = max(words.rfind(mark, 0, match.start()) for mark in ".!?;,\n") + 1
        if not _QUESTIONED_OBJECT_RE.search(words[clause_start:match.start()]):
            continue
        stranded = _STRANDED_PREPOSITION_RE.match(words[match.end():])
        if stranded is None:
            continue
        rest = stranded.group("rest")
        clause_end = re.search(r"[.!;\n]", rest)
        rest = rest[: clause_end.start()] if clause_end else rest
        for start, end in reversed(time_expression_spans(rest)):
            rest = rest[:start] + rest[end:]
        if not re.sub(r"\b(?:on|at|in|for|by|this|next|again|then|later|week|weekend|month|morning|afternoon|evening|night)\b|[\s?,]", "", rest, flags=re.IGNORECASE):
            return True
    return False


_ASKS_ABOUT_EXISTING_REMINDER_RE = re.compile(
    r"^\s*(?:(?:did|have|had)\s+i\s+(?:already\s+)?(?:set|make|made|create|created|schedule|scheduled|add|added|get|got)"
    r"\s+(?:up\s+)?(?:(?:a|an|any|the|my)\s*)?reminders?\b"
    r"|(?:do|did)\s+i\s+(?:still\s+)?have\s+(?:a|an|any)\s+reminders?\b"
    r"|(?:is|was|are)\s+there\s+(?:a|an|any)\s+reminders?\b"
    r"|(?:any\s+|a\s+|the\s+|my\s+)?reminders?\s+(?:for|about|to|on)\b[^.!]*\?\s*+$)",
    re.IGNORECASE,
)
# (The article and its space are one optional step, and the closing space run is read whole: as two optional
# space runs in a row, "did i add" + 32k spaces split them every way and held the parser for seconds.)


# A clause that is only discourse around the pointer ("never mind", "no wait", "yes"): it
# carries no request of its own, so it does not stop the pointer clause from owning the turn.
_POINTER_DISCOURSE_CLAUSE = re.compile(
    r"^(?:(?:yes|yeah|yep|no|nope|ok|okay|please|thanks|thank\s+you|sorry|hey|wait|hmm|so|and|but|"
    r"never\s*mind|nevermind|forget\s+it|on\s+second\s+thought|i\s+changed\s+my\s+mind|actually|just)"
    r"(?:\s++(?:yes|no|wait|ok|okay|please|actually|sorry|hmm|hey|so))*?)\s*+[.!]?\s*+$",
    re.IGNORECASE,
)
# (Each space run is read whole: a run of spaces after "no" was split between the runs every way.)


def _bare_cancel_referent(words: str) -> bool:
    """Whether the request is a whole clause that only cancels the last thing it points at.

    The pointer clause must be the request's ONLY content clause: a request that also carries
    words of its own ('yes, delete my apple note "Tax receipts 2025", cancel that') keeps its
    own lane, where the trailing pointer withholds the approval instead of eating the request.
    Discourse clauses ("never mind", "no wait") are not content. The pointer clause itself is
    matched anchored, so a cancel that names a thing ("cancel that meeting draft") keeps its
    noun lane.
    """
    content: list[str] = []
    for clause in re.split(r"[,;.!?\n]+", str(words or "")):
        cleaned = clause.strip()
        if not cleaned or _POINTER_DISCOURSE_CLAUSE.match(cleaned):
            continue
        content.append(cleaned)
    return len(content) == 1 and bool(_BARE_CANCEL_REFERENT_RE.match(content[0]))


def parse_operator_action_intent(user_text: str) -> OperatorActionIntent | None:
    text = str(user_text or "").strip()
    if not text:
        return None
    # Recognition reads the request with its URLs and filesystem paths blanked: a path NAMES a place,
    # and its components are never words of the request (see `text_without_paths`). Every extractor
    # below still reads `text`, so a path argument arrives unchanged.
    words = text_without_paths(text)
    from core.typo_fold import fold_near_miss_tokens

    words = fold_near_miss_tokens(words, _REMINDER_VOCABULARY)
    lowered = words.lower()
    quoted_values = _extract_quoted_values(text)
    target_path = quoted_values[0] if quoted_values else _extract_path(text)
    destination_path = quoted_values[1] if len(quoted_values) >= 2 else None
    action_id = _extract_action_id(text)

    if any(hint in lowered for hint in _TOOL_HINTS):
        return OperatorActionIntent(kind="list_tools", raw_text=text)

    # --- Scheduling vertical intents, checked BEFORE the storage/process families so a
    # "remind me to clean temp files tomorrow" is a reminder, not a cleanup; and before
    # _SCHEDULE_HINTS so "reschedule a meeting" is a MOVE, not a new draft ("schedule a
    # meeting" is a substring of "reschedule a meeting" and would otherwise win).
    # A question about a reminder that may already exist is a lookup, not a new reminder:
    # "did i set a reminder to feed the iguana" was parsed as a schedule order and leaked the time
    # parser's error text (0.7.8 sweep block 3).
    if _ASKS_ABOUT_EXISTING_REMINDER_RE.search(words) or _asks_what_it_will_remind(words):
        return OperatorActionIntent(kind="list_reminders", raw_text=text)
    if _REMINDER_HINT_RE.search(words) and not _asks_to_recall_not_to_be_reminded(words):
        return OperatorActionIntent(kind="schedule_reminder", raw_text=text)
    reminder_id_match = re.search(
        r"\breminder\s+(?:id\s+)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8})\b",
        text, re.IGNORECASE,
    )
    reminder_id = reminder_id_match.group(1).lower() if reminder_id_match else None
    if _CANCEL_REMINDER_RE.search(words):
        return OperatorActionIntent(kind="cancel_reminder", action_id=reminder_id, raw_text=text)
    if _MOVE_REMINDER_RE.search(words):
        return OperatorActionIntent(kind="move_reminder", action_id=reminder_id, raw_text=text)
    if _COMPLETE_REMINDER_RE.search(words):
        return OperatorActionIntent(kind="complete_reminder", action_id=reminder_id, raw_text=text)
    if _EDIT_REMINDER_RE.search(words):
        return OperatorActionIntent(kind="edit_reminder", action_id=reminder_id, target_label=_reminder_edit_text(text), raw_text=text)
    if _LIST_REMINDERS_RE.search(words):
        return OperatorActionIntent(kind="list_reminders", raw_text=text)
    calendar_names_code = bool(_CALENDAR_AS_CODE_RE.search(words))
    if not calendar_names_code:
        if _CANCEL_CALENDAR_RE.search(words):
            calendar_id, title = _calendar_target(text)
            return OperatorActionIntent(kind="cancel_calendar_event", action_id=calendar_id, target_label=title, raw_text=text)
        if _MOVE_CALENDAR_RE.search(words):
            calendar_id, title = _calendar_target(text)
            return OperatorActionIntent(kind="move_calendar_event", action_id=calendar_id, target_label=title, raw_text=text)

        # --- Provider-backed calendar reads and proposals. Availability first: "check
        # Tuesday afternoon for a free slot" is a read, never a mutation. Notes intents sit
        # with the scheduling family so "remind me to take notes" is still a reminder (the
        # reminder regex above already claimed it).
        if _AGENDA_RE.search(words):
            return OperatorActionIntent(kind="show_agenda", raw_text=text)
        if _SEARCH_CALENDAR_RE.search(words):
            return OperatorActionIntent(kind="search_calendar_event", target_label=_event_label(text) or _calendar_name(text), raw_text=text)
        if _FREE_SLOT_RE.search(words) or _AVAILABILITY_RE.search(words):
            return OperatorActionIntent(kind="check_availability", target_label=_calendar_name(text), raw_text=text)
    if not calendar_names_code and _LIST_CALENDARS_RE.search(words):
        return OperatorActionIntent(kind="list_calendars", raw_text=text)
    if not calendar_names_code and _INSPECT_EVENT_RE.search(words):
        return OperatorActionIntent(
            kind="inspect_calendar_event",
            target_label=_event_label(text),
            destination_path=_calendar_name(text),
            raw_text=text,
        )
    # Reads of the Apple Notes store, before the named-event reads and the workspace notes lanes: a read verb that takes
    # a note, in a request whose own words name the store (see `_apple_notes_read`).
    apple_read = _apple_notes_read(text)
    if apple_read is not None:
        return apple_read
    # --- Everyday named-event reads. "when is the school play", "where is the dentist
    # appointment", "is the school play soon", "am I seeing the dentist any time soon",
    # "anything coming up with the dentist": a definite subject from the person's own life under a
    # schedule question reads the store, like every other calendar read. A subject that names a
    # PUBLIC schedule (the next bus, sunrise, an episode release) or opening hours is live-info,
    # not a calendar row, and keeps its own lanes. Checked after the search/inspect recognizers so
    # a named search ("search my calendar for dentist") keeps its own kind.
    if not calendar_names_code:
        event_subject = _named_event_subject(words)
        if event_subject is not None and _LIVE_SCHEDULE_SUBJECT_RE.search(event_subject) is None \
                and _HOURS_ASK_RE.search(event_subject) is None:
            label = _clean_event_label(event_subject)
            if label:
                return OperatorActionIntent(kind="search_calendar_event", target_label=label, raw_text=text)
    # The pointer-only cancel: no noun anywhere, so the reminder/calendar lanes above did not
    # match. The dispatch owns what the pointer resolves to (core.local_operator_actions).
    if _bare_cancel_referent(words):
        return OperatorActionIntent(kind="cancel_reminder", referent="most_recent", raw_text=text)

    if _APPLE_NOTE_APPEND_RE.search(words):
        return OperatorActionIntent(kind="apple_note_append", target_label=_apple_note_title(text),
                                    destination_path=_apple_note_append_text(text), raw_text=text)
    if _APPLE_NOTE_RENAME_RE.search(words):
        return OperatorActionIntent(kind="apple_note_rename", target_label=_apple_note_title(text),
                                    destination_path=_apple_note_title(text), raw_text=text)
    if _APPLE_NOTE_DELETE_RE.search(words):
        title = _apple_note_title(text)
        return OperatorActionIntent(kind="apple_note_delete", target_label=title,
                                    approval_requested=_approval_requested(text, data=_unquoted_values(text, title),
                                                                           action=_NOTE_DELETE_ACTION_RE),
                                    raw_text=text)
    if _RESTORE_NOTE_RE.search(words):
        return OperatorActionIntent(kind="restore_note", target_label=_note_title(text), raw_text=text)
    if _ARCHIVE_NOTE_RE.search(words):
        return OperatorActionIntent(kind="archive_note", target_label=_note_title(text), raw_text=text)
    if _SAVE_NOTE_RE.search(words):
        return OperatorActionIntent(kind="save_note", raw_text=text)
    if _SHOW_NOTE_RE.search(words):
        # "show the note X" (singular, titled) before the plural search lane: "show my
        # notes" stays a search because the singular \bnote\b does not match "notes".
        return OperatorActionIntent(kind="show_note", target_label=_note_title(text), raw_text=text)
    if _FIND_NOTES_RE.search(words):
        return OperatorActionIntent(kind="find_notes", target_label=_note_query(text), raw_text=text)
    if _PROPOSE_EVENT_RE.search(words):
        return OperatorActionIntent(
            kind="propose_calendar_event",
            approval_requested=_approval_requested(text, data=_time_values(text), action=_PROPOSE_ACTION_RE),
            action_id=action_id,
            target_label=_calendar_name(text),
            raw_text=text,
        )
    if _RENAME_EVENT_RE.search(words):
        calendar_id, title = _calendar_target(text)
        return OperatorActionIntent(kind="update_calendar_event", action_id=calendar_id, target_label=title, raw_text=text)

    if any(hint in lowered for hint in _PROCESS_HINTS):
        return OperatorActionIntent(kind="inspect_processes", raw_text=text)

    if any(hint in lowered for hint in _SERVICE_HINTS):
        return OperatorActionIntent(kind="inspect_services", raw_text=text)

    if any(hint in lowered for hint in _SCHEDULE_HINTS) or (
        action_id and any(token in lowered for token in ("calendar", "meeting", "schedule")) and _says_approve(text)
    ):
        return OperatorActionIntent(
            kind="schedule_calendar_event",
            approval_requested=_approval_requested(text, data=_time_values(text), action=_SCHEDULE_ACTION_RE),
            action_id=action_id,
            raw_text=text,
        )

    if (
        any(hint in lowered for hint in _CLEAN_HINTS)
        or ("temp files" in lowered and "clean" in lowered)
        or _DELETE_TEMP_FILES_RE.search(lowered)
        # The approval the cleanup preview itself offers ('Reply with: approve cleanup <id>',
        # `handlers.handle_cleanup_temp_files`) named no kind here, so the offered confirmation
        # parsed as no operator action -- the same id-shaped arm the move and calendar branches
        # already have, gated the same way on `_says_approve` ("don't approve cleanup <id>"
        # selects no cleanup).
        or (action_id and any(token in lowered for token in ("cleanup", "clean")) and _says_approve(text))
    ):
        return OperatorActionIntent(
            kind="cleanup_temp_files",
            target_path=target_path,
            approval_requested=_approval_requested(text, action=_CLEANUP_ACTION_RE),
            action_id=action_id,
            raw_text=text,
        )

    everyday_folder = _everyday_make_folder(text)
    # The approval the folder preview itself offers is 'approve folder <id>'. Read as words, "approve folder"
    # names a folder called "approve" and the approve word is masked as that value, so the approval is read on
    # the line with the kind word before the id dropped: "approve <id>" approves, "don't approve <id>" does not.
    folder_approval_text = _FOLDER_BEFORE_ID_RE.sub("", text) if action_id else text
    if everyday_folder is not None or (
        action_id and "folder" in lowered and _says_approve(folder_approval_text)
    ):
        return OperatorActionIntent(
            kind="make_directory",
            target_label=(everyday_folder or {}).get("name"),
            destination_path=(everyday_folder or {}).get("place"),
            approval_requested=_approval_requested(folder_approval_text, action=_FOLDER_NOUN_RE),
            action_id=action_id,
            raw_text=text,
        )

    if (target_path and _MOVE_WORD_RE.search(lowered)) or (
        action_id and any(token in lowered for token in ("move", "archive")) and _says_approve(text)
    ) or (not target_path and not action_id and _everyday_move(text)):
        return OperatorActionIntent(
            kind="move_path",
            target_path=target_path,
            destination_path=destination_path,
            approval_requested=_approval_requested(text, action=_MOVE_WORD_RE),
            action_id=action_id,
            raw_text=text,
        )

    if any(hint in lowered for hint in _INSPECT_HINTS) or (
        _SPACE_WORD_RE.search(lowered) and any(re.search(rf"\b{token}\b", lowered) for token in ("disk", "drive", "folder", "storage"))
    ):
        # The co-occurrence of "space" and a storage noun says the sentence MENTIONS storage, not
        # that it asks this machine about its own. Measured on the deployed build 2026-07-30, "My
        # landlord says the storage space in the basement is included in the rent, is that normal
        # in Lithuania?" was answered with a scan of the home directory, a ranking of its largest
        # folders, and an offer to delete temp files. The ask in that sentence is "is that normal
        # in Lithuania" -- storage is not in it at all. The gate reads the same path-blind words as every
        # recognizer above: given the original text, a directory named `.../review/02-calendar-notes/...`
        # read as a request to review notes, and a disk request became advice.
        if asks_runtime_for_a_fact(words, _STORAGE_TOPIC_RE):
            return OperatorActionIntent(kind="inspect_disk_usage", target_path=target_path, raw_text=text)

    return None


def _extract_path(text: str) -> str | None:
    match = _QUOTED_PATH_RE.search(text)
    if match:
        return (match.group(1) or match.group(2)).strip()
    match = _WINDOWS_PATH_RE.search(text)
    if match:
        return match.group(1).strip().rstrip(".,")
    match = _POSIX_PATH_RE.search(text)
    if match:
        return match.group(1).strip().rstrip(".,")
    return None


def _extract_quoted_values(text: str) -> list[str]:
    values = ((match.group(1) or match.group(2)).strip() for match in _QUOTED_PATH_RE.finditer(text or ""))
    return [value for value in values if value]


def _extract_action_id(text: str) -> str | None:
    match = _APPROVAL_ID_RE.search(text)
    if not match:
        return None
    return match.group(1)


def request_own_words(text: str, *, data: tuple[str, ...] = ()) -> str:
    """The words the user said to the runtime: `text` with every value it names, and every path and URL, blanked out.

    A word inside a note title, a folder or account name, a quoted file name or a path belongs to that value. The values
    come from `core.operator.apple_notes.words_outside_values` (quoted values, folder and account names, and `data`: values
    a reader took from outside quotes); the paths from `text_without_paths`. The approval words below and the proceed
    words of a follow-up turn (`core.agent_runtime.proceed_intent_support`) are read only in these words.
    """
    from core.operator.apple_notes import words_outside_values

    return text_without_paths(words_outside_values(text, data=data))


def _everyday_move(text: str) -> bool:
    """A request to move one file between the owner's folders, and nothing else in the message.

    Not a how-to ("how do I move photos to my desktop"), not a question about a move ("did you move it?"), and not
    a move with another ask after it ("... and then email it to bob"), which the planner splits.
    """
    from core.instructional_request import asks_for_instructions_not_execution

    match = EVERYDAY_MOVE_RE.search(text)
    if match is None or asks_for_instructions_not_execution(text):
        return False
    rest = re.sub(r"^[\s,]{0,32}(?:(?:and\s{1,32})?go\s{1,32}ahead|please|pls|thanks|thank\s{1,32}you|now|for\s{1,32}me)?[\s,.!?]{0,32}$", "",
                  text[match.end():], flags=re.IGNORECASE).strip(" .!?")
    if rest and re.search(r"\b(?:and|then|also|after|but)\b|[,;]", rest, re.IGNORECASE):
        return False
    return not re.search(r"\b(?:don'?t|do\s+not|never)\b", text, re.IGNORECASE)


def _everyday_make_folder(text: str) -> dict[str, str] | None:
    """A request to make ONE new folder on one of the owner's own home roots, and nothing else in the message.

    Returns ``{"name", "place"}`` (place is Desktop/Downloads/Documents in root-label case) or ``None``. Not a
    how-to, not a question about a folder that was or is being made (the created-folder question law the
    directory-create planners already follow), not a request that also moves or deletes anything, never a folder
    with no owner-root place named, and never a name that is a path.
    """
    from core.execution.constants import _DIRECTORY_CREATE_QUESTION_RE
    from core.instructional_request import asks_for_instructions_not_execution

    if re.search(r"\b(?:move|archive|delete|remove|rename|empty|wipe)\b", text, re.IGNORECASE):
        return None
    if _DIRECTORY_CREATE_QUESTION_RE.search(text) or asks_for_instructions_not_execution(text):
        return None
    match = EVERYDAY_MAKE_FOLDER_RE.search(text)
    if match is None:
        return None
    name = (match.group("name_after") or match.group("name_before") or "").strip(" '\"")
    place = (match.group("place") or "").strip().lower()
    if not name or not place:
        return None
    # A bare article read back as the name ("make a folder on my desktop" -> name "a"): no real
    # request names its folder that, and the ask stays out of this lane.
    if name.lower() in {"a", "an", "the", "new", "another", "one", "some", "it", "that", "this", "me"}:
        return None
    if re.search(r"[/\\\n]", name) or name.startswith("."):
        return None
    rest = re.sub(
        r"^[\s,]{0,32}(?:(?:and\s{1,32})?go\s{1,32}ahead|please|pls|thanks|thank\s{1,32}you|now|for\s{1,32}me|would\s{1,32}you|could\s{1,32}you|can\s{1,32}you|if\s{1,32}you\s{1,32}would)?[\s,.!?]{0,32}$",
        "", text[match.end():], flags=re.IGNORECASE,
    ).strip(" .!?")
    if rest and re.search(r"\b(?:and|then|also|after|but)\b|[,;]", rest, re.IGNORECASE):
        return None
    if re.search(r"\b(?:don'?t|do\s+not|never)\b", text, re.IGNORECASE):
        return None
    return {"name": name, "place": {"desktop": "Desktop", "downloads": "Downloads",
                                    "documents": "Documents", "docs": "Documents"}.get(place, "")}


def _approval_requested(text: str, *, data: tuple[str, ...] = (), action: re.Pattern[str] | None = None) -> bool:
    """True when the request's own words approve the action it names, and nothing they say withholds that approval.

    An approval word counts whole and outside every value. Measured at 4f18cfdb: a substring match over the whole request
    approved 'delete my Apple note "Proceeds 2026"' and read 'is calendar <id> approved?' as the approval of that draft. It
    then stands only when the request does not negate, refuse, doubt, retract or defer it, or the `action` it names.
    Measured at cbe05fa3: 'delete my Apple note "Plan", actually don't do it' and "don't clean all temp files" parsed as
    approved. See `core.operator.approval_polarity`; in doubt, the request is asked about again.
    """
    from core.operator.approval_polarity import approval_withheld

    words = request_own_words(text, data=data)
    return _APPROVAL_WORDS_RE.search(words) is not None and not approval_withheld(
        words, approvals=_APPROVAL_WORDS_RE, actions=action)


def _says_approve(text: str) -> bool:
    """The request's own words say "approve", the word an approval id is approved with ('approve move <id>'), and nothing
    they say withholds it. "don't approve move <id>" selects no approval kind, so the kind alone runs nothing."""
    from core.operator.approval_polarity import approval_withheld

    words = request_own_words(text)
    return _APPROVE_WORD_RE.search(words) is not None and not approval_withheld(
        words, approvals=_APPROVE_WORD_RE, actions=_APPROVAL_ID_RE)


def _time_values(text: str) -> tuple[str, ...]:
    """The times a calendar request names ('tomorrow at 10am', '2026-09-21 15:30'). They are the event's time, a value the
    calendar kinds take, and never a deferral of the approval."""
    from core.operator.when import time_expression_spans

    return tuple(text[start:end] for start, end in time_expression_spans(text))


def _unquoted_values(text: str, *values: str | None) -> tuple[str, ...]:
    """The values a reader took from outside quotes ('titled Go ahead list'): data to blank before reading approval."""
    from core.operator.apple_notes import quoted_note_values

    quoted = quoted_note_values(text)
    return tuple(value for value in values if value and value not in quoted)


def unquoted_request_values(text: str) -> tuple[str, ...]:
    """The values the request names that the parser read from outside quotes: a title after 'titled', 'called' or 'named',
    a payload after 'with', a new name. A word inside one belongs to that value, exactly as a word inside a quoted title.

    The Notes delete branch passes its own title as `data` when it reads approval. A reader that does not know the
    request's kind -- the follow-up proceed reading in `core.agent_runtime.proceed_intent_support` -- asks here for the
    values of whatever request the text names. Measured at cbe05fa3: after a delete question, 'delete my apple note titled
    Go ahead list' read "go ahead" out of the title, resumed the question and dropped the new request.
    """
    intent = parse_operator_action_intent(text)
    if intent is None:
        return ()
    return _unquoted_values(text, intent.target_label, intent.destination_path)


def _append_text(text: str) -> str | None:
    """The text to append to an Apple note: quoted, or what follows 'with'/'saying'."""
    quoted = _extract_quoted_values(str(text or ""))
    if len(quoted) >= 2:
        return quoted[1]
    if quoted:
        return quoted[0]
    match = re.search(r"\b(?:with|saying|:\\s*)\s+(.+)$", str(text or ""), re.IGNORECASE)
    if match:
        return match.group(1).strip(" .!?") or None
    return None


def _apple_note_title(text: str) -> str | None:
    """An Apple note's title: its first quoted value that is data, or 'note titled/called/named/about X'.

    A quoted folder or account name ('in the "Work" folder') is scope, never the title; see
    `core.operator.apple_notes.quoted_note_values`.
    """
    from core.operator.apple_notes import quoted_note_values

    values = quoted_note_values(text)
    if values:
        return values[0]
    match = re.search(r"\bnotes?\s+(?P<how>titled|called|named|about)\s+(?P<title>[^\n,.]+)", str(text or ""), re.IGNORECASE)
    return _spoken_note_title(match) if match else None


_NOTE_TOPIC_SPAN_RE = re.compile(r"\bnotes?\s{1,32}(?:about|on|for|containing|matching|with)\s{1,32}(.+)$", re.IGNORECASE)
_NOTE_ABOUT_SPAN_RE = re.compile(r"\bnotes?\b(?:\s{1,32}down)?\s{1,32}(?:about|for)\s{1,32}(.+)$", re.IGNORECASE | re.DOTALL)
_SPOKEN_TITLE_RE = re.compile(r"\bnotes?\s+(?P<how>titled|called|named)\s+(?P<title>[^\n,.]+)", re.IGNORECASE)


def _apple_notes_read(text: str) -> OperatorActionIntent | None:
    """A read of the Apple Notes store: a read verb that takes a note, in a request whose own words name the store.

    Measured at 1d58a641: the store a notes read addressed was decided by which verb list its verb was in. Apple Notes
    knew read/show/open/display for one note and list/show for the notes, and read the app words anywhere, quotes and
    payloads included. So 'find my Apple note "Plan" in the On My Mac account' searched the workspace, and 'show my note
    titled "Apple Notes tips"' listed Apple Notes. Now every notes read asks the same two questions: does a read verb
    take a note (`apple_notes.note_read_object`), and do the request's own words name the store
    (`apple_notes.names_apple_notes`), each outside the values the request carries: its quotes, its find topic, an
    unquoted title, a payload and its paths.

    In Apple Notes, a read of one note -- a title, or a singular note -- is `apple_note_read` (no title: the handler asks
    which); a read of the notes is `apple_note_list`, carrying the find topic so the reply can say it was not searched for.
    "open Apple Notes" opens the app and reads no note.
    """
    from core.operator.apple_notes import names_apple_notes, note_read_object, quoted_note_values
    from core.operator.notes import parse_note_request

    raw = str(text or "")
    query = (_note_query(raw) or "").strip("\"'\u201c\u201d\u2018\u2019 ") or None
    spoken_match = _SPOKEN_TITLE_RE.search(raw)
    spoken = _spoken_note_title(spoken_match) if spoken_match else None
    quoted = quoted_note_values(raw)
    payload = str(parse_note_request(raw).get("body") or "").strip()
    # A save takes the words after "note about/for ..." as the note's body when they say more than a bare topic
    # (core.operator.notes.parse_note_request). In a read those words are what the read looks for, never words to
    # keep: 'show my note about rent in apple notes' names the store after its topic.
    about = _NOTE_ABOUT_SPAN_RE.search(raw)
    if about and payload == about.group(1).strip():
        payload = ""
    # A value inside a longer one is blanked with it: blanking the find topic "boxes" first would leave the payload
    # "find the Apple note about boxes" unfindable, and its words would read as the request's own.
    # The find topic is blanked as the request wrote it: the search reading drops the note and app words from it
    # (core.operator.notes.notes_search_topic), and "find notes about the Apple note migration" names no store.
    topic_match = _NOTE_TOPIC_SPAN_RE.search(raw)
    topic = (_strip_title_trailer(topic_match.group(1).strip()).strip("\"'\u201c\u201d\u2018\u2019 ")
             if topic_match else "") or query
    values = [value for value in dict.fromkeys((topic, spoken, payload)) if value and value not in quoted]
    data = tuple(value for value in sorted(values, key=len, reverse=True)
                 if not any(value != other and value in other for other in values))
    taken = note_read_object(raw, data=data)
    if taken is None or not names_apple_notes(raw, data=data):
        return None
    verb, what = taken
    if what in ("title", "note"):
        return OperatorActionIntent(kind="apple_note_read", target_label=_apple_note_title(raw), raw_text=raw)
    # The notes: a quoted value is their find topic when it is what the request searches for ('search my Apple notes
    # for "TODO"'), and a title otherwise.
    title = spoken or next((value for value in quoted if value != query), None)
    if title:
        return OperatorActionIntent(kind="apple_note_read", target_label=title, raw_text=raw)
    if what == "app" and verb == "open":
        return None
    return OperatorActionIntent(kind="apple_note_list", target_label=query, raw_text=raw)


def _apple_note_append_text(text: str) -> str | None:
    """The text to append to an Apple note: its second quoted data value, or what follows 'with'/'saying'.

    One quoted value is the title, never also the text to append: 'append to my apple note "Groceries" with oat milk'
    appends "oat milk", and with no text after 'with' there is nothing to append.
    """
    from core.operator.apple_notes import quoted_note_values

    values = quoted_note_values(text)
    if len(values) >= 2:
        return values[1]
    match = re.search(r"\b(?:with|saying|:\\s{0,32})\s{1,32}(.+)$", str(text or ""), re.IGNORECASE)
    if match:
        return match.group(1).strip(" .!?\"'") or None
    return None


def _reminder_edit_text(text: str) -> str | None:
    """The new wording for a reminder edit: quoted, or what follows 'to say'."""
    quoted = _extract_quoted_values(str(text or ""))
    if quoted:
        return quoted[0]
    match = re.search(r"\breminders?\b[^\n!?.]*?\bto say\s+([^.\n!?]+)", str(text or ""), re.IGNORECASE)
    if match:
        return match.group(1).strip(" .!?") or None
    return None


_SPACE_RUN_RE = re.compile(r"\s+")
_CALENDAR_TARGET_JOIN_RE = re.compile(r"(?:to|on|at)\s", re.IGNORECASE)


def _calendar_target_head(text: str) -> str:
    """``text`` up to the first space run followed by a spaced "to", "on" or "at".

    Plain code over the space runs: a split pattern with a space run before the word was retried
    from every space, so a long space run took seconds (CodeQL py/polynomial-redos)."""
    for run in _SPACE_RUN_RE.finditer(text):
        if _CALENDAR_TARGET_JOIN_RE.match(text, run.end()):
            return text[: run.start()]
    return text


def _calendar_target(text: str) -> tuple[str | None, str | None]:
    head = _calendar_target_head(text)
    identity = re.search(r"\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{8}\b", head, re.IGNORECASE)
    quoted = _extract_quoted_values(head)
    if identity:
        return identity.group(0).lower(), quoted[0] if quoted else None
    if quoted:
        return None, quoted[0]
    label = re.sub(r"\b(?:cancel|delete|remove|call\s+off|scrub|move|push|shift|reschedule|resched|change|the|my|a|an|calendar|meeting|event|draft)\b", " ", head, flags=re.IGNORECASE)
    label = " ".join(label.strip(" .!?").split())
    return None, label or None


def _calendar_name(text: str) -> str | None:
    """A calendar the user NAMES ('on the Team calendar', 'on the London calendar')."""
    match = re.search(
        r"\b(?:on|in|from|under)\s+(?:the\s+|my\s+)?([A-Z][\w&\- ]{1,30}?)\s+calendar\b",
        str(text or ""),
    )
    if not match:
        return None
    return match.group(1).strip() or None


def _named_event_subject(words: str) -> str | None:
    """The captured subject of a named-event read frame, or None when no frame asks.

    Only the frame's own subject matters here: a question word, a bare pronoun or an hours ask is
    not a thing on a calendar, and the stand-downs in `parse_operator_action_intent` read what this
    returns.
    """
    for pattern in _NAMED_EVENT_READ_RES:
        match = pattern.search(str(words or ""))
        if match is None:
            continue
        subject = str(match.group("evref") or "").strip()
        if subject and (pattern in _PERSONAL_EVENT_FRAMES or _is_personal_event_subject(subject)):
            return subject
    text = str(words or "")
    if _WAS_EVENT_RE.search(text) and _AGENDA_WINDOW_WORD_RE.search(text):
        match = _WAS_EVENT_RE.search(text)
        subject = str(match.group("evref") or "").strip()
        if subject and _is_personal_event_subject(subject):
            return subject
    return None


def _clean_event_label(ref: str) -> str | None:
    """The store-ready search words from a spoken event reference.

    Time fillers a search term must not carry ("any time soon", "tomorrow"), leading determiners
    and a generic tail noun ("the dentist appointment" searches "dentist") are stripped; the row's
    own words ("school play", "swimming lesson") are kept whole.

    Runs of spaces read as one: each tail pattern below opens on a run of spaces, and inside a long run every
    start re-read the rest of it ("when is the school" + 32k spaces + "play?" held the parser 140 s).
    """
    words = " ".join(str(ref or "").split())
    if not words:
        return None
    words = re.sub(
        r"\s{1,32}(?:any\s?time\s{1,32}soon|anytime\s{1,32}soon|soon|anytime|again|ever|today|tonight|tomorrow|"
        r"yesterday|this\s{1,32}week|next\s{1,32}week|this\s{1,32}weekend|next\s{1,32}weekend|this\s{1,32}month|next\s{1,32}month|upcoming)\s{0,32}[.!?]?\s{0,32}$",
        "", words, flags=re.IGNORECASE,
    )
    words = re.sub(r"^(?:the|my|a|an|our|this|that)\s{1,32}", "", words, flags=re.IGNORECASE)
    if len(words.split()) > 1:
        words = re.sub(
            r"\s{1,32}(?:appointments?|meetings?|events?|bookings?)\s{0,32}[.!?]?\s{0,32}$", "", words, flags=re.IGNORECASE
        )
    if len(words.split()) > 1:
        # "when does the school play start" asks about the school play; the schedule verb is the
        # question's, not the row's.
        words = re.sub(
            r"\s{1,32}(?:start|starts|begin|begins|finish|finishes|end|ends|happen|happens|take\s{1,32}place|run)\s{0,32}[.!?]?\s{0,32}$",
            "", words, flags=re.IGNORECASE,
        )
    if len(words.split()) > 1:
        # "my next meeting" names no row words of its own; the pointer word is not a search term.
        words = re.sub(
            r"\s{1,32}(?:next|last|first|upcoming|following)\s{0,32}[.!?]?\s{0,32}$", "", words, flags=re.IGNORECASE
        )
    words = words.strip(" \t'\"-.,!?")
    if words.lower() in {"next", "last", "first", "upcoming", "following"}:
        # Nothing but the pointer remains: the ask named no row words to search for.
        return None
    return words or None


def _event_label(text: str) -> str | None:
    """The event a user names: quoted, or the noun phrase before 'event'."""
    quoted = _extract_quoted_values(str(text or ""))
    if quoted:
        return quoted[0]
    match = re.search(
        r"\b(?:event|meeting)\s+(?:called|named|titled)\s+([^\n,.]+)",
        str(text or ""), re.IGNORECASE,
    )
    if match:
        return match.group(1).strip()
    match = re.search(
        r"\b(?:the|my|an?)\s+(?:project\s+|quick\s+|team\s+|prep\s+|release\s+)?([A-Za-z][\w \-']{2,40}?)\s+(?:event|meeting)\b",
        str(text or ""), re.IGNORECASE,
    )
    if match:
        return match.group(1).strip()
    # A search that names its term in plain words ("search my calendar for dentist"): a person does
    # not quote a word, and an empty term asks back "Which event?" while the row sits in the store.
    match = re.search(
        r"\b(?:search|find|look(?:\s{1,32}up|\s{1,32}for)?)\b[^\n!?.]{0,400}?\b(?:calendar|calendars|events?|meetings?|appointments?|agenda)\b"
        r"[^\n!?.]{0,400}?\b(?:for|about|named|called|containing|with)\s{1,32}(?:the\s{1,32}|a\s{1,32}|an\s{1,32}|my\s{1,32}|words?\s{1,32}from\s{1,32})?"
        r"([A-Za-z][\w \-']{1,40}?)\s{0,32}[.!?]?\s{0,32}$",
        str(text or ""), re.IGNORECASE,
    )
    if match:
        return _clean_event_label(match.group(1))
    return None


def _note_query(text: str) -> str | None:
    """The search terms after 'notes about/on/for/containing'."""
    match = re.search(
        r"\bnotes?\s{1,32}(?:about|on|for|regarding|mentioning|containing|matching|with|mention|say\s{1,32}about|talk\s{1,32}about|have\s{1,32}on|contain|include)\s{1,32}(.+?)(?:\s{1,32}(?:anywhere|somewhere|at\s{1,32}all))?\s{0,32}[?.!]?$",
        str(text or ""), re.IGNORECASE,
    )
    if match:
        from .notes import notes_search_topic

        terms = _strip_title_trailer(match.group(1).strip())
        # The same reading as the model's own query argument: "notes on anything at all" names no topic.
        return notes_search_topic(terms) or None
    return None


def _note_title(text: str) -> str | None:
    """The note title a user asks to display: quoted, or 'note titled/about X'."""
    quoted = _extract_quoted_values(str(text or ""))
    if quoted:
        return quoted[0]
    match = re.search(
        r"\bnotes?\s+(?P<how>titled|called|named|about)\s+(?P<title>[^\n,.]+)",
        str(text or ""), re.IGNORECASE,
    )
    if match:
        return _spoken_note_title(match)
    return None


# What trails a spoken title without being part of it (audit N10: "read my note about the flat viewing in apple
# notes?" looked for a note titled "the flat viewing in apple notes?"): the app or store it is in, a please, the
# question mark. After "about" the words name a topic, so a leading article is not part of the title either.
_TITLE_TRAILER_WORDS_RE = re.compile(
    r"\s(?:in|from|on)\s+(?:my\s+|the\s+)?(?:apple\s+notes(?:\s+app)?|notes\s+app|notes|workspace)$"
    r"|\s(?:please|pls|plz|thanks|thank\s+you|for\s+me|now)$",
    re.IGNORECASE,
)
_TITLE_TRAILER_PUNCT = "?!.:;'\""


def _strip_title_trailer(text: str) -> str:
    """Drop the trailing store, please and punctuation from a spoken title, one piece at a time.

    One trailing piece per pass, so a long run of spaces or marks costs one scan instead of the
    backtracking a single repeated pattern needs (CodeQL: inefficient regular expression).
    """
    title = str(text or "")
    while True:
        end = len(title)
        while end and (title[end - 1].isspace() or title[end - 1] in _TITLE_TRAILER_PUNCT):
            end -= 1
        title = title[:end]
        trailer = _TITLE_TRAILER_WORDS_RE.search(title)
        if trailer is None:
            return title
        title = title[: trailer.start()]


def _spoken_note_title(match: re.Match[str]) -> str | None:
    title = _strip_title_trailer(match.group("title").strip())
    if match.group("how").lower() == "about":
        title = re.sub(r"^(?:the|my|a|an|that|this)\s+", "", title, flags=re.IGNORECASE)
    return title.strip() or None
