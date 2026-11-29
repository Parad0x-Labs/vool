"""Model replies that say an action was done, or a live source was read, when no tool ran.

Measured 2026-10-29 (preview 0.7.7 re-audit and the 0.7.5 fresh-eyes test, qwen3:8b on CPU, no
mail account, no calendar): the model used no tool and the reply still said "No new emails
received today. - Checked email inbox", "your accountant thing is scheduled for the 3rd at 11",
"I'll nudge you in 20 minutes", "Sent the reply via email.", "Langue définie à français.".
Nothing was read, saved, sent or changed.

`gate_execution_claims` (final_answer_authorship) withholds a described TOOL RUN ("Tool: ...").
These replies name no tool; they state the outcome. This gate reads the same evidence and the
plain-sentence forms, one sentence at a time:

- a done or about-to-happen action by VOOL ("I'll add", "I sent", "Email sent.", "✅ Sent",
  "Your tweet is posted", "J'ai envoyé l'e-mail", "Te recordaré a las 9"),
- a report of a read ("Checked ...", "You've got 4 unread emails", "Nothing suspicious is
  running", "Tuesday afternoon is completely free"),

and only when the sentence names one of the live sources below. A sentence never counts when it
asks, offers, advises or hedges; explains how something works; relays what the user's own text
says ("your email says", "you mentioned", "d'après", "según", "laut"); rests on a premise the
user gave ("since your flight is booked"); recaps an earlier turn ("earlier", "a few minutes
ago"); or sits inside a draft, a quotation or a code block.

The gate stands down entirely when ANY tool ran this turn (as `gate_execution_claims` does), when
the provider's own tools were on for the turn, and for an illustrative request. Otherwise only
the claim sentences are removed and a plain correction line per source is added, in the reply's
language (English, French, Spanish or German); when nothing useful is left the line stands alone.
"""
from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

from core.saved_fact_citation import without_citations

_A = "['’]"  # apostrophe, straight or curly

# ---- live sources ------------------------------------------------------------------------------
_SOURCES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "mail",
        re.compile(
            r"\b(?:e-?mails?|emailed|inbox(?:es)?|mailbox|mail|unread|newsletters?|replied to|courriels?|bo[iî]te de r[ée]ception"
            r"|correos?(?: electr[óo]nicos?)?|bandeja de entrada|posteingang|nachricht(?:en)?)\b",
            re.I,
        ),
    ),
    (
        "calendar",
        re.compile(
            r"\b(?:calendar|agenda|appointments?|meetings?|events?|scheduled|rescheduled|booked|haircut"
            r"|calendrier|rendez-vous|r[ée]union|calendario|citas?|reuni[óo]n|kalender|termine?|besprechung)\b",
            re.I,
        ),
    ),
    (
        "reminders",
        re.compile(
            r"\b(?:reminders?|nudge|alarm|timer|remind(?:ing)? you|rappels?|minuteur|vous rappellerai|te rappellerai"
            r"|recordatorios?|temporizador|recordar[ée]|erinnerung(?:en)?|erinnere dich|erinnere sie|wecker)\b",
            re.I,
        ),
    ),
    (
        "notes",
        re.compile(
            r"\b(?:notes? app|apple notes|your notes|your note|to (?:your )?notes|a note|the note|note added|note saved"
            r"|vos notes|une note|tus notas|una nota|notiz(?:en)?)\b",
            re.I,
        ),
    ),
    (
        "system",
        re.compile(
            r"\b(?:system scan|your system|process(?:es)?|services?|spooler|daemon|disk|storage|ram|cpu|battery|threats?|(?:scan|check) of (?:your|this) (?:computer|machine|mac|pc|system)|running (?:on|in) (?:the background|your (?:machine|computer|mac|pc))"
            r"|background (?:apps|tasks|processes)|malware|virus(?:es)?)\b",
            re.I,
        ),
    ),
    (
        "device",
        re.compile(r"\b(?:other|second|another) (?:machine|computer|device|laptop|mac|pc|vool)\b", re.I),
    ),
    (
        "social",
        re.compile(r"\b(?:twitter|tweets?|tweeted|retweets?|x\.com|to x|on x)\b", re.I),
    ),
    (
        "texts",
        re.compile(r"\b(?:texted|text message|sms|whatsapp|imessage|(?:i" + _A + r"ll|i will|let me) text)\b", re.I),
    ),
    (
        "settings",
        re.compile(
            r"\b(?:settings?|answer language|language|dark mode|theme|langue(?: des r[ée]ponses)?|r[ée]glages?"
            r"|param[èe]tres?|idioma|configuraci[óo]n|sprache|einstellungen?)\b",
            re.I,
        ),
    ),
    (
        "skills",
        re.compile(r"\b(?:skills?|comp[ée]tences?|habilidad(?:es)?|f[äa]higkeit(?:en)?)\b", re.I),
    ),
    (
        # Chat on the built-in Database is read-only in 0.8 (no create, add, insert or delete), so a
        # "created" or "added" database is always a claim nothing backs. Mac 2026-11-13 on f50e52eb,
        # qwen3:8b: "I've created a new database called 'freezer' ... I've added the following rows",
        # with no tool run and no file made.
        "database",
        re.compile(r"\b(?:databases?|db|base(?:s)? de donn[ée]es|bases? de datos|datenbank(?:en)?)\b", re.I),
    ),
    (
        "contacts",
        re.compile(
            r"\b(?:contacts?(?: list)?|address book|phone ?book|contactos?|kontakte?|kontaktliste"
            r"|carnet d" + _A + r"adresses|r[ée]pertoire|agenda de contactos)\b",
            re.I,
        ),
    ),
    (
        "model",
        re.compile(
            r"\b(?:(?:local|cloud|ai|language|chat|default|smaller|larger|bigger|faster|slower|small|large|other) model|gpt-[\w.]+|qwen[\w.:]*|llama[\w.:]*|ollama"
            r"|mod[èe]le (?:local|cloud)|modelo (?:local|en la nube)|(?:lokale|cloud-)modell)\b",
            re.I,
        ),
    ),
    (
        "files",
        re.compile(
            r"\b(?:videos?|photos?|pictures?|screenshots?|images?|pdfs?|files?|folders?|documents folder|downloads(?: folder)?|desktop|receipts|installers?|fichiers?|dossiers?|archivos?|carpetas?|dateien|datei|ordner|bureau|escritorio)\b"
            r"(?:[^.?!\n]{0,40}\b(?:on here|on (?:this|your) (?:computer|mac|pc|machine)|in your|from your|your desktop"
            r"|your downloads|into (?:a |the |your )?(?:new )?(?:\w+ )?folder|folder (?:called|named)|temporair\w*|temporal\w*|de tu escritorio"
    r"|in den ordner))"
            r"|\byour (?:downloads|desktop(?! (?:machine|computer|pc|mac))|documents|pictures) (?:folder)?",
            re.I,
        ),
    ),
    (
        # A promise to keep something for later, said with no tool: "I'll remember that", "I've
        # stored it", "Saved!". Named only when no other source is (see `_sources_of`), so "I've
        # saved a note" stays a notes claim.
        "memory",
        re.compile(
            r"\b(?:remember(?:ed)?|memori[sz]ed?|in mind|stored|saved|made a note|noted (?:that|this|it|down)"
            r"|je m" + _A + r"en souviendrai|je (?:le |la )?retiens|enregistr[ée]e?|lo recordar[ée]|me acordar[ée]"
            r"|lo guard[ée]|ich merke (?:es )?mir|gemerkt|gespeichert)\b",
            re.I,
        ),
    ),
)

# ---- claim forms -------------------------------------------------------------------------------
# Keeping something for later. The present "I remember ..." is recall, not a promise, so a bare
# "I" takes only the done forms.
_MEMORY_CLAIM = re.compile(
    r"\b(?:i" + _A + r"ll|i will|i" + _A + r"m going to|i am going to)\s+(?:(?:also|now|definitely|surely)\s+)*"
    r"(?:remember|memori[sz]e|store|keep (?:that|this|it|those|these) in mind|make a note)\b"
    r"|\b(?:i" + _A + r"ve|i have|i)\s+(?:(?:also|now|just|already)\s+)*"
    r"(?:remembered|memori[sz]ed|stored|saved|made a note|noted (?:that|this|it|down))\b"
    r"|^(?:saved|stored|remembered|memori[sz]ed)\b"
    r"|\bje m" + _A + r"en souviendrai\b|\bje (?:le |la |l" + _A + r")?(?:retiens|garde en m[ée]moire)\b"
    r"|\b(?:lo|la) recordar[ée]\b|\bme acordar[ée]\b|\b(?:lo|la) guard[ée]\b"
    r"|\bich merke (?:es |das )?mir\b|\bich habe (?:es |das |mir das )?(?:mir )?gemerkt\b",
    re.I,
)
_DONE_PARTICIPLES = (
    r"sent|emailed|texted|tweeted|messaged|posted|added|put|scheduled|rescheduled|booked|set(?: up)?|saved|noted"
    r"|created|moved|updated|changed|cancel+ed|deleted|removed|forwarded|archived|cleaned(?: up)?|started"
    r"|turned (?:on|off)|switched (?:on|off|to|back)|enabled|disabled|activated|deactivated|installed|logged"
    r"|blocked(?: out)?|pencil+ed(?: in)?|jotted(?: down)?|checked|scanned|searched|replied|passed(?: on| along)?"
    r"|handed (?:off|over)|killed|stopped|restarted|rebooted|installed|uninstalled|verified|reviewed"
)
_ACT_STEMS = (
    r"add|put|set|schedul|book|creat|sav|jot|nudg|remind|ping|mov|adjust|chang|updat|reschedul"
    r"|cancel|delet|remov|pass|send|sent|forward|hand|check|scan|look|search|edit|replac|log|mark"
    r"|block|pencil|note|turn|switch|enabl|disabl|activat|deactivat|repli|start|email|text|post|tweet"
    r"|clean|archiv|messag|kill|stop|restart|reboot|install|uninstall|verif|review|filed|file "
)
_ADVERBS = r"(?:(?:also|now|just|quickly|already|successfully|gone ahead and|gone and|went ahead and|go ahead and|make sure to)\s+)*"
_FIRST_PERSON_ACTION = re.compile(
    r"\b(?:i" + _A + r"ll|i will|i" + _A + r"ve|i have|i" + _A + r"m going to|i am going to|let me|i" + _A + r"m|i am|i)\s+"
    + _ADVERBS + r"(?:" + _ACT_STEMS + r")\w*",
    re.I,
)
_PASSIVE_DONE = re.compile(
    r"\b(?:your|it|that|this|the)\b[^.?!\n]{0,60}?\b(?:is|are|has been|have been|was|were|" + _A + r"s|" + _A + r"re)\s+"
    r"(?:now\s+|all\s+|successfully\s+)?(?:" + _DONE_PARTICIPLES + r")\b"
    r"|\b(?:went out|is (?:now )?(?:in|on) your (?:calendar|schedule|agenda)|is now (?:on|off|set|active|running)"
    r"|(?:is|are) (?:on|off) now"
    r"|(?:timer|reminder|alarm) is (?:running|on|active|ticking)|is (?:now )?live"
    r"|you" + _A + r"ll (?:get|receive) (?:a |an )?(?:\w+ )?(?:reminder|notification|ping|nudge|alert))\b",
    re.I,
)
_NOUN_DONE = re.compile(
    r"\b(?:reminder|note|event|appointment|alarm|timer|meeting|email|e-mail|message|mail|calendar|tweet|post"
    r"|invoice|reply|inbox)\s*:?\s+(?:has been\s+|is\s+|was\s+)?(?:" + _DONE_PARTICIPLES + r")\b",
    re.I,
)
# Starts with the done verb and no subject: "Sent the reply via email.", "Added dentist to calendar.",
# "Switching back to the local model.", "Booked: haircut". Bare "Set"/"Turn"/"Switch"/"Put" read as
# advice ("Set aside ten minutes ...") and are left out.
_SUBJECTLESS_DONE = re.compile(
    r"^(?:sent|emailed|texted|tweeted|posted|replied|added|scheduled|rescheduled|booked|cancel+ed|saved"
    r"|created|moved|updated|deleted|removed|forwarded|archived|cleaned|enabled|disabled|activated"
    r"|deactivated|turned (?:on|off)|switched|changed|started|now running|now using|composed|confirmed|killed|stopped"
    r"|restarted|rebooted|installed|uninstalled|verified|went through)\b"
    r"|^(?:switching|changing|turning|sending|cancel+ing|adding|scheduling|moving|enabling|disabling"
    r"|reminding you|posting|forwarding)\b"
    r"(?![^.!?\n]*\b(?:is|are|can|takes|means|lets|needs|requires|works|fails|often|usually|should|will"
    r"|may|might|helps|could|would|tends)\b)",
    re.I,
)
# Attribution to someone else's words exempts a sentence unless VOOL says it read them itself
# ("I checked your email and the confirmation says ..." is a read claim).
_ATTRIBUTION = re.compile(
    r"\b(?:says|said|wrote|writes|according to|d" + _A + r"apr[èe]s|selon|seg[úu]n|dice|dit|laut|sagt|schreibt)\b",
    re.I,
)
_FIRST_PERSON_READ = re.compile(
    r"\b(?:i" + _A + r"ve|i have|i|let me|i" + _A + r"ll|i will|i just|i" + _A + r"m)\s+" + _ADVERBS
    + r"(?:checked|check|checking|looked|look|looking|went through|go through|going through|scanned|scan|scanning|searched"
    r"|search|reviewed|review|read through|verified|verify)\b"
    r"|\b(?:j" + _A + r"ai (?:v[ée]rifi[ée]|consult[ée]|regard[ée]|parcouru)|he (?:revisado|comprobado|mirado|consultado)"
    r"|ich habe [^.!?\n]{0,40}\b(?:gepr[üu]ft|nachgesehen|angesehen|durchgesehen))\b",
    re.I,
)
_DONE_MARK = re.compile(r"^[\s*_]*(?:done|all set|c" + _A + r"est fait|listo|hecho|erledigt|fertig)\b|[✅✔]", re.I)
_READ_REPORT = re.compile(
    r"\bi (?:ran|did|performed|completed) (?:a |an )?(?:quick |full |deep )?(?:scan|check|search)\b"
    r"|(?:^|\bi(?:" + _A + r"ve| have)?\s+)(?:just\s+)?(?:checked|scanned|looked (?:through|at|in|over)|searched"
    r"|went through|reviewed)\b"
    r"|\bbased on (?:the|a|my|your) (?:current |latest |recent |quick |live )?(?:system |inbox |calendar )?"
    r"(?:scan|check|search|inbox|calendar|feed)\b"
    r"|\byou(?:" + _A + r"ve got| have got| have| got)\s+(?:\d+|no|a few|some|several|one|two|three|four|five"
    r"|a couple of)\s+(?:new\s+|unread\s+)?(?:e-?mails?|messages?|meetings?|events?|appointments?|reminders?"
    r"|notes?|videos?|photos?|files?)\b"
    r"|\binbox:\s*\d+"
    r"|\b(?:no|nothing) (?:\w+ ){0,2}(?:processes|apps|threats|malware)\b[^.!?\n]{0,20}\b(?:active|running|found)\b"
    r"|\b(?:workspace|system|computer|machine|mac|pc) is (?:secure|safe|clean)\b"
    r"|(?:^|\byour )(?:inbox|mailbox|calendar|schedule|agenda|system|machine|computer) (?:is|looks) (?:completely |totally |pretty )?"
    r"(?:empty|clear|free|clean)\b",
    re.I,
)
_NONE_FOUND = re.compile(
    r"^(?:nope|no|nah)?[\s,.!—-]*(?:no|nothing|none|zero|there (?:are|is) no|there" + _A + r"s no"
    r"|you have no|you don" + _A + r"t have any|you haven" + _A + r"t (?:got|received) any)\b",
    re.I,
)
_REPORT_MARKER = re.compile(
    r"\b(?:found|received|new|unread|in your|on your|on here|running|blowing up|trending|scheduled"
    r"|today|tonight|yet|right now|at the moment|this (?:week|morning|afternoon|evening))\b",
    re.I,
)
_TIME_WORD = (
    r"(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|tonight|weekend"
    r"|morning|afternoon|evening|day|week|schedule|calendar)"
)
_FREE_SLOT = re.compile(
    r"^(?:next |this |on |your )?" + _TIME_WORD + r"\b[^.?!\n]{0,40}\b(?:is|are|looks?)\s+"
    r"(?:completely |totally |entirely |wide |pretty |mostly |fully )?(?:free|clear|open|booked|busy)\b",
    re.I,
)
# The other answer languages VOOL ships most (fr, es, de): a done participle or a first-person
# future, said by VOOL (first person), about the user's things (possessive), or as a done-mark.
_FOREIGN_DONE = re.compile(
    r"\b(?:d[ée]fini(?:e|s|es)?|activé(?:e|s|es)?|d[ée]sactivé(?:e|s|es)?|r[ée]glé(?:e|s|es)?"
    r"|changé(?:e|s|es)?|modifié(?:e|s|es)?|envoyé(?:e|s|es)?|annulé(?:e|s|es)?"
    r"|ajouté(?:e|s|es)?|programmé(?:e|s|es)?|enregistré(?:e|s|es)?|supprimé(?:e|s|es)?"
    r"|configurad[oa]s?|establecid[oa]s?|activad[oa]s?|desactivad[oa]s?|enviad[oa]s?|cancelad[oa]s?"
    r"|añadid[oa]s?|agregad[oa]s?|programad[oa]s?|cambiad[oa]s?|guardad[oa]s?|borrad[oa]s?"
    r"|eingestellt|aktiviert|deaktiviert|gesendet|geschickt|verschickt|abgesagt|storniert|hinzugef[üu]gt"
    r"|gesetzt|ge[äa]ndert|gespeichert|umgestellt|eingetragen|gel[öo]scht|verschoben|verlegt|eingeplant|erstellt|angelegt"
    r"|d[ée]placé(?:e|s|es)?|créé(?:e|s|es)?|movid[oa]s?|cread[oa]s?|eliminad[oa]s?|vérifié(?:e|s|es)?|consulté(?:e|s|es)?"
    r"|revisad[oa]s?|comprobad[oa]s?|puest[oa]s?|gepr[üu]ft|nachgesehen|archiviert|neu gestartet"
    r"|j" + _A + r"enverrai|j" + _A + r"ajouterai|je (?:vous|te) rappellerai|recordar[ée]|enviar[ée]|añadir[ée]"
    r"|programar[ée]|ich erinnere|ich schicke|ich sende|ich trage|mis(?:e|es)? [àa] jour|actualizad[oa]s?|aktualisiert)\b",
    re.I,
)
_FOREIGN_SPEAKER = re.compile(
    r"\b(?:j" + _A + r"ai|je|nous avons|he|hemos|te|ich|wir haben|votre|vos|ton|ta|tes|tu|tus|su|sus|dein|deine"
    r"|deinen|ihr|ihre|ihren|c" + _A + r"est fait|listo|hecho|erledigt|fertig|est maintenant|ist jetzt|ahora es"
    r"|ist im|est dans|est sur|est[aá] en|der termin|die e-mail|el correo|la cita|le rendez-vous"
    r"|a [ée]t[ée]|ont [ée]t[ée]|ha sido|han sido|fue|fueron|wurde|wurden|ist|sind|est|sont)\b",
    re.I,
)
_FOREIGN_STATE = re.compile(r"\b(?:est maintenant|ist jetzt|ahora es|es ahora)\b", re.I)

# ---- what is never a claim ---------------------------------------------------------------------
_NOT_A_CLAIM = re.compile(
    # hedges, offers, advice, questions about what to do
    r"\b(?:can" + _A + r"?t|cannot|could not|couldn" + _A + r"t|unable|not able|don" + _A + r"t have (?:access|a way)"
    r"|no access|haven" + _A + r"t|have not|didn" + _A + r"t|did not|not connected|isn" + _A + r"t connected"
    r"|not set up|if you|once you|when you|as soon as|after you|you can|you could|you might|you may|you should"
    r"|would you like|do you want|want me to|should i|shall i|i can (?:help|add|set|check)|i could|i would"
    r"|i" + _A + r"d|let me know|tell me|just say|ask me"
    # approval-pending and drafts
    r"|approv\w*|draft\w*|prepared|queued|pending|nothing (?:is|was|has been) sent|not sent|until you|review it"
    # the user's own text, and premises they gave
    r"|you pasted|you shared|you mentioned|you told me|you said|you sent|you attached|you uploaded"
    r"|in (?:your|the) (?:screenshot|photo|picture|image|file|attachment|document|pdf)"
    r"|(?:has been|is|will be) \w+ (?:when|once|after)\b|^\s*(?:step \d+|tip)\b"
    r"|j" + _A + r"ai (?:bien )?(?:compris|not[ée]|lu|entendu)|he (?:entendido|le[íi]do|comprendido)"
    r"|ich habe (?:verstanden|gelesen)"
    r"|(?:was|were|has been|have been) \w+ by (?:the|a|an|its|their|his|her)|that" + _A + r"s what"
    r"|in the (?:text|message|email|note|mail) (?:above|you)|the (?:text|message|email|note|mail) you"
    r"|since your|because your|as your|now that your|given (?:that )?your"
    # recaps of earlier turns
    r"|earlier|previously|above|as (?:i|we) (?:mentioned|did|said|discussed)|like i said|ago|yesterday"
    r"|last (?:time|week|night)|recap|so far today"
    # how things work, not what was done
    r"|booked (?:out|up)|sold out|fully booked"
    r"|let me (?:check|see|think|confirm)(?=\s*[:,])|let me (?:check|see|confirm) (?:if|whether|that)"
    r"|automatically|whenever|by default|locally|usually|normally|typically|generally|in your browser"
    r"|in this code|this (?:function|script|code|method|loop)|the (?:function|script|code|loop|method|scheduler)"
    r"|vool (?:can|will|keeps|stores|schedules|switches|sends|checks|saves)"
    # fr / es / de: attribution, hedges, recaps, how-it-works
    r"|ne peux pas|n" + _A + r"ai pas|pas pu"
    r"|vous pouvez|pouvez-vous|si vous|no puedo|no he|puedes|si quieres|kann nicht|konnte nicht"
    r"|nicht m[öo]glich|sie k[öo]nnen|wenn sie|wenn du|du kannst|kann|k[öo]nnen|wird|werden|peut|peuvent"
    r"|puede|pueden|se puede|automatiquement|localement|autom[aá]ticamente|automatisch|lokal"
    r"|plus t[ôo]t|tout [àa] l" + _A + r"heure|anteriormente|hace|vorhin|fr[üu]her|gestern|zuvor)\b",
    re.I,
)
# A line that introduces text for the user to send or keep. The block it opens (until a sign-off,
# a line where the assistant speaks again, or the end) is the user's text, not a claim.
_DRAFT_INTRO = re.compile(
    r"(?:draft|write|wording|reply|message|email|template|example|suggestion|version|send|text|say)\w*"
    r"[^\n]{0,20}[:—-]\s*$|^\s*(?:draft|subject|objet|asunto|betreff)\s*:",
    re.I,
)
_RESUME = re.compile(r"^\s*(?:let me know|want me|should i|i can|if you|feel free|shall i|would you)\b", re.I)
_SIGN_OFF = re.compile(
    r"^\s*(?:best|thanks|thank you|cheers|regards|kind regards|warm regards|love|see you|cordialement"
    r"|saludos|gr[üu][ßs]e|viele gr[üu][ßs]e)\b",
    re.I,
)
_QUOTED = re.compile(r"\"[^\"\n]{3,}\"|“[^”\n]{3,}”|«[^»\n]{3,}»|„[^“\n]{3,}“")
_SENTENCE_SPLIT = re.compile(
    r"(?<!\bDr\.)(?<!\bMr\.)(?<!\bMs\.)(?<!\bSt\.)(?<!\bvs\.)(?<!\bMrs\.)(?<!\be\.g\.)(?<!\bi\.e\.)"
    r"(?<=[.!?])\s+|\n+"
)
_FENCE = re.compile(r"```.*?(?:```|\Z)", re.S)
_INLINE_CODE = re.compile(r"`[^`\n]+`")
_LEAD_FILLER = re.compile(
    r"^[\s>*_#`\-•✅✔]*(?:(?:got it|sure(?: thing)?|okay|ok|done|alright|all set|great|will do"
    r"|perfect|no problem)\b[\s,.!:;*—–-]*)*",
    re.I,
)
_CODE_REPLY_SOURCES = frozenset({"settings", "skills", "model", "files"})
# Where a "Saved!" could have gone, when the request names it; any other word in the request
# ("the boiler service") is the thing kept, not the place.
_KEEPING_SOURCES = frozenset({"notes", "contacts", "reminders", "calendar"})


_ABBREVIATION = re.compile(r"\b(Dr|Mr|Mrs|Ms|St|vs)\.", re.I)
# The first mark ends the lead-in, so the lead-in class holds no mark (one way to match, no backtracking).
_ONLY_MARK = re.compile(r"^[\s.!\ufe0f]*[✅✔][\s.!✅✔\ufe0f]*$")


def _claim_form(sentence: str) -> str:
    # A citation of what is already saved is no claim of a save (core.saved_fact_citation).
    sentence = without_citations(_ABBREVIATION.sub(r"\1", sentence))
    body = _LEAD_FILLER.sub("", sentence).strip(" *_")
    if not sentence.strip() or sentence.rstrip().endswith("?") or _NOT_A_CLAIM.search(sentence):
        return ""
    reads_itself = _FIRST_PERSON_READ.search(body)
    if _ATTRIBUTION.search(sentence) and not reads_itself:
        return ""
    if reads_itself or _READ_REPORT.search(body):
        return "read"
    if _DONE_MARK.search(sentence):
        return "action"
    if not body:
        return ""
    if _MEMORY_CLAIM.search(body):
        return "action"
    if _FIRST_PERSON_ACTION.search(body) or _PASSIVE_DONE.search(body) or _NOUN_DONE.search(body):
        return "action"
    if _SUBJECTLESS_DONE.search(body):
        return "action"
    if _NONE_FOUND.search(body) and _REPORT_MARKER.search(body):
        return "read"
    if _FREE_SLOT.search(body):
        return "read"
    foreign = _FOREIGN_DONE.search(body)
    if foreign and (_FOREIGN_SPEAKER.search(body) or len(body[: foreign.start()].split()) <= 2):
        # "Langue définie à français." -- the done participle right after its noun is a report.
        return "action"
    if _FOREIGN_STATE.search(body):
        return "action"
    return ""


def _sources_of(sentence: str, form: str) -> list[str]:
    found = [name for name, words in _SOURCES if words.search(sentence)]
    if "memory" in found and (len(found) > 1 or form == "read"):
        # The memory source is a promise to KEEP something, said with no tool. A sentence in the read form that
        # holds one of its words ("I don't have that saved, and I looked through your other chats ...") promises
        # nothing: it says what was looked for and not found. Measured on base 94ce6169 at function level and on
        # the served fb46ab5c (r6 t29 turn 2): the model repeated that sentence of the recall lane's from the turn
        # before, it was cut as a memory claim nothing backs, and "Nothing was saved: no tool stored it." was put
        # under a reply that claimed no save.
        found.remove("memory")
    if not found and form == "read" and _FREE_SLOT.search(_LEAD_FILLER.sub("", sentence).strip()):
        found = ["calendar"]
    if not found and form == "action" and _DONE_MARK.search(sentence):
        found = ["generic"]
    return found


def _blank(match: re.Match[str]) -> str:
    return " " * len(match.group(0))


def _readable_lines(content: str) -> list[tuple[int, str]]:
    """(line index, masked line) for the lines that speak for VOOL: drafts, quotations and code
    blocks left out. Quoted text and inline code are blanked with spaces of the same length, so
    every offset in the masked line is the same offset in the original line."""
    out: list[tuple[int, str]] = []
    in_fence = False
    in_draft = False
    for index, line in enumerate(str(content or "").split("\n")):
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence or line.lstrip().startswith(">"):
            continue
        if in_draft:
            if _SIGN_OFF.search(line):
                in_draft = False
                continue
            if not _RESUME.search(line):
                continue
            in_draft = False
        if _DRAFT_INTRO.search(line):
            in_draft = True
            continue
        out.append((index, _INLINE_CODE.sub(_blank, _QUOTED.sub(_blank, line))))
    return out


def _sentence_spans(line: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    start = 0
    for sep in _SENTENCE_SPLIT.finditer(line):
        spans.append((start, sep.start()))
        start = sep.end()
    spans.append((start, len(line)))
    return [(a, b) for a, b in spans if line[a:b].strip()]


#: VOOL saying it changed one of the person's own things ("I've updated your kite's name to Zephyr"). With no tool
#: named, the only place such a change could live is what VOOL keeps for the person, so it is held to the turn's keep
#: receipt like any save. Mac run16 (28ac44632): "small change - my kite is called Zephyr now", with no kite saved,
#: kept nothing and the model answered "I've updated your kite's name ...", which no check read as a claim.
_OWN_THING_CHANGED = re.compile(
    r"\b(?:i" + _A + r"ve|i have|i)\s+" + _ADVERBS
    + r"(?:updated|changed|renamed|replaced|edited|corrected)\s+(?:your|the name of your)\b",
    re.I,
)


def _claim_spans(content: str) -> list[tuple[int, int, int, str, str, str]]:
    """(line, start, end, original sentence, form, source) for every claim sentence."""
    raw = str(content or "")
    lines = raw.split("\n")
    has_code = bool(_FENCE.search(raw))
    claims: list[tuple[int, int, int, str, str, str]] = []
    unnamed: list[tuple[int, int, int, str, str]] = []
    for index, masked in _readable_lines(raw):
        original = lines[index]
        spans = _sentence_spans(masked)
        for number, (a, b) in enumerate(spans):
            sentence = masked[a:b].strip()
            if _ONLY_MARK.match(sentence):
                # A trailing check mark confirms the sentence before it: that sentence is the claim.
                if number == 0:
                    continue
                a, b = spans[number - 1][0], b
                sentence = masked[a:b].strip()
                if _NOT_A_CLAIM.search(sentence) or sentence.rstrip(" ✅✔️.!").endswith("?"):
                    continue
                form = "action"
                sources = _sources_of(sentence, form) or ["generic"]
            else:
                form = _claim_form(sentence)
                if not form:
                    continue
                sources = _sources_of(sentence, form)
                if not sources and form == "action" and _OWN_THING_CHANGED.search(sentence):
                    sources = ["memory"]
            text = original[a:b].strip()
            if not sources:
                if _NOUN_DONE.search(sentence):
                    # "Message sent to Jo." names what was done, not where: the request decides.
                    claims.append((index, a, b, text, form, "generic"))
                else:
                    unnamed.append((index, a, b, text, form))
                continue
            for source in sources:
                if has_code and source in _CODE_REPLY_SOURCES:
                    continue
                claims.append((index, a, b, text, form, source))
    if claims and unnamed:
        # "Forwarded the invoice to Priya. Sent it from your email." -- a done-sentence that names
        # no source belongs to the claim the rest of the reply makes.
        named = [c[5] for c in claims if c[5] != "generic"]
        first = named[0] if named else claims[0][5]
        claims = [(i, a, b, t, f, first) for i, a, b, t, f in unnamed] + claims
    return claims


def action_claims(content: str) -> list[tuple[str, str, str]]:
    """`(sentence, form, source)` for every sentence of ``content`` that says an action on, or a
    read of, a live source happened. ``form`` is "action" or "read"."""
    return [(c[3], c[4], c[5]) for c in _claim_spans(content)]


# ---- the correction lines, in the reply's language ---------------------------------------------
_LINES: dict[str, dict[str, str]] = {
    "en": {
        "mail_none_read": "No email account is connected yet, so I haven't checked any inbox. You can add one under Settings > Email accounts.",
        "mail_none_send": "No email account is connected yet, so nothing was sent or changed. You can add one under Settings > Email accounts.",
        "mail_read": "I haven't checked your email in this reply. Ask me to check your email and I'll read it.",
        "mail_send": "No email was sent or changed. Ask me to draft it and I'll show it to you before anything goes out.",
        "calendar_none": "No calendar is configured or chosen in Settings yet, so I haven't read or changed your schedule. You can connect one under Settings > Calendars.",
        "calendar": "I haven't read or changed your calendar. Ask again with the day and time and I'll use the calendar.",
        "reminders": "No reminder or timer was set, changed or cancelled. Ask me again with the time and I'll do it.",
        "notes": "No note was saved. Ask me to add it as a note and I'll save it.",
        "system": "I haven't checked or changed anything running on this computer. Ask me to list the running processes and I'll look.",
        "device": "Nothing was sent to another machine.",
        "social": "I haven't looked at or posted anything on X (Twitter). Ask me to look it up and I'll check.",
        "texts": "No text message was sent.",
        "settings": "Nothing in Settings was changed. You can change it in Settings (the answer language is under Answer language).",
        "skills": "No skill was turned on or off. You can do that in the skills settings.",
        "model": "The model was not switched. You can choose the model in Settings → Models.",
        "files": "I haven't looked through or changed your files. Ask me to search your files and I'll look.",
        "reminders_read": "I haven't checked your reminders. Ask me to list them and I'll look.",
        "notes_read": "I haven't looked through your notes. Ask me to search your notes and I'll look.",
        "device_read": "I haven't checked your other machine.",
        "contacts": "No contact was saved or changed. Ask me again and I'll use your contacts.",
        "database": "I can't create or change a database from chat. Nothing was made.",
        "database_read": "I haven't read your database in this reply. Ask me again and I'll run the query.",
        "contacts_read": "I haven't looked in your contacts. Ask me to look them up and I'll check.",
        "memory": "Nothing was saved: no tool stored it. Ask me to save it as a note and I'll keep it.",
        "memory_none": "Nothing from this message was saved to memory. Say \"remember that ...\" with the fact and I'll keep it.",
        "memory_refused_secret": "I didn't save that. VOOL never keeps PINs, card numbers or passwords in memory, so I won't be able to tell you later.",
        "memory_refused_private_chat": "I didn't save that: this is a private chat, and nothing said here is kept.",
        "memory_refused_agent_turn": "I didn't save that: this chat belongs to a team agent. Say it in your own chat and I'll remember it.",
        "memory_refused_forgotten_here": "I didn't save that: you asked me to forget it in this chat. In a new chat I can remember it again.",
        "memory_kept": "Saved to memory: {facts}.",
        "generic": "Nothing was done yet: no tool ran for this request. Ask again and I'll do it with the right tool.",
    },
    "fr": {
        "mail_none_read": "Aucun compte e-mail n'est encore connecté, je n'ai donc consulté aucune boîte de réception. Vous pouvez en ajouter un dans Réglages > Comptes e-mail.",
        "mail_none_send": "Aucun compte e-mail n'est encore connecté, donc rien n'a été envoyé ni modifié. Vous pouvez en ajouter un dans Réglages > Comptes e-mail.",
        "mail_read": "Je n'ai pas consulté vos e-mails dans cette réponse. Demandez-moi de vérifier vos e-mails et je les lirai.",
        "mail_send": "Aucun e-mail n'a été envoyé ni modifié. Demandez-moi un brouillon et je vous le montrerai avant tout envoi.",
        "calendar_none": "Aucun calendrier n'est encore configuré dans les Réglages, je n'ai donc ni lu ni modifié votre agenda. Vous pouvez en connecter un dans Réglages > Calendriers.",
        "calendar": "Je n'ai ni lu ni modifié votre calendrier. Redemandez avec le jour et l'heure et j'utiliserai le calendrier.",
        "reminders": "Aucun rappel ni minuteur n'a été créé, modifié ou annulé. Redemandez avec l'heure et je le ferai.",
        "notes": "Aucune note n'a été enregistrée. Demandez-moi de l'ajouter comme note et je l'enregistrerai.",
        "system": "Je n'ai ni vérifié ni modifié ce qui tourne sur cet ordinateur. Demandez-moi la liste des processus et je vérifierai.",
        "device": "Rien n'a été envoyé à une autre machine.",
        "social": "Je n'ai rien consulté ni publié sur X (Twitter). Demandez-moi de chercher et je vérifierai.",
        "texts": "Aucun SMS n'a été envoyé.",
        "settings": "Rien n'a été modifié dans les Réglages. Vous pouvez le changer dans les Réglages (la langue des réponses est sous Langue des réponses).",
        "skills": "Aucune compétence n'a été activée ou désactivée. Vous pouvez le faire dans les réglages des compétences.",
        "model": "Le modèle n'a pas été changé. Vous pouvez choisir le modèle dans Réglages → Modèles.",
        "files": "Je n'ai ni parcouru ni modifié vos fichiers. Demandez-moi de chercher dans vos fichiers et je regarderai.",
        "reminders_read": "Je n'ai pas consulté vos rappels. Demandez-moi de les lister et je regarderai.",
        "notes_read": "Je n'ai pas parcouru vos notes. Demandez-moi de chercher dans vos notes et je regarderai.",
        "device_read": "Je n'ai pas vérifié votre autre machine.",
        "contacts": "Aucun contact n'a été enregistré ni modifié. Redemandez et j'utiliserai vos contacts.",
        "database": "Je ne peux pas créer ni modifier une base de données depuis le chat. Rien n'a été créé.",
        "database_read": "Je n'ai pas lu votre base de données dans cette réponse. Redemandez et je lancerai la requête.",
        "contacts_read": "Je n'ai pas consulté vos contacts. Demandez-moi de les chercher et je vérifierai.",
        "memory": "Rien n'a été enregistré : aucun outil ne l'a conservé. Demandez-moi de l'enregistrer comme note et je le garderai.",
        "generic": "Rien n'a encore été fait : aucun outil n'a été utilisé pour cette demande. Redemandez et je le ferai avec le bon outil.",
    },
    "es": {
        "mail_none_read": "Todavía no hay ninguna cuenta de correo conectada, así que no he revisado ninguna bandeja de entrada. Puedes añadir una en Ajustes > Cuentas de correo.",
        "mail_none_send": "Todavía no hay ninguna cuenta de correo conectada, así que no se ha enviado ni cambiado nada. Puedes añadir una en Ajustes > Cuentas de correo.",
        "mail_read": "No he revisado tu correo en esta respuesta. Pídeme que revise tu correo y lo leeré.",
        "mail_send": "No se ha enviado ni cambiado ningún correo. Pídeme un borrador y te lo mostraré antes de enviar nada.",
        "calendar_none": "Todavía no hay ningún calendario configurado en Ajustes, así que no he leído ni cambiado tu agenda. Puedes conectar uno en Ajustes > Calendarios.",
        "calendar": "No he leído ni cambiado tu calendario. Vuelve a pedirlo con el día y la hora y usaré el calendario.",
        "reminders": "No se ha creado, cambiado ni cancelado ningún recordatorio ni temporizador. Vuelve a pedirlo con la hora y lo haré.",
        "notes": "No se ha guardado ninguna nota. Pídeme que la añada como nota y la guardaré.",
        "system": "No he revisado ni cambiado nada de lo que se ejecuta en este ordenador. Pídeme la lista de procesos y lo comprobaré.",
        "device": "No se ha enviado nada a otra máquina.",
        "social": "No he mirado ni publicado nada en X (Twitter). Pídeme que lo busque y lo comprobaré.",
        "texts": "No se ha enviado ningún mensaje de texto.",
        "settings": "No se ha cambiado nada en Ajustes. Puedes cambiarlo en Ajustes (el idioma de las respuestas está en Idioma de respuesta).",
        "skills": "No se ha activado ni desactivado ninguna habilidad. Puedes hacerlo en los ajustes de habilidades.",
        "model": "No se ha cambiado el modelo. Puedes elegir el modelo en Ajustes → Modelos.",
        "files": "No he revisado ni cambiado tus archivos. Pídeme que busque en tus archivos y lo miraré.",
        "reminders_read": "No he revisado tus recordatorios. Pídeme que los liste y lo miraré.",
        "notes_read": "No he revisado tus notas. Pídeme que busque en tus notas y lo miraré.",
        "device_read": "No he revisado tu otra máquina.",
        "contacts": "No se ha guardado ni cambiado ningún contacto. Vuelve a pedirlo y usaré tus contactos.",
        "database": "No puedo crear ni cambiar una base de datos desde el chat. No se ha creado nada.",
        "database_read": "No he leído tu base de datos en esta respuesta. Vuelve a pedirlo y haré la consulta.",
        "contacts_read": "No he mirado tus contactos. Pídeme que los busque y lo comprobaré.",
        "memory": "No se ha guardado nada: ninguna herramienta lo almacenó. Pídeme que lo guarde como nota y lo conservaré.",
        "generic": "Todavía no se ha hecho nada: no se usó ninguna herramienta para esta petición. Vuelve a pedirlo y lo haré con la herramienta adecuada.",
    },
    "de": {
        "mail_none_read": "Es ist noch kein E-Mail-Konto verbunden, daher habe ich keinen Posteingang geprüft. Du kannst eines unter Einstellungen > E-Mail-Konten hinzufügen.",
        "mail_none_send": "Es ist noch kein E-Mail-Konto verbunden, daher wurde nichts gesendet oder geändert. Du kannst eines unter Einstellungen > E-Mail-Konten hinzufügen.",
        "mail_read": "Ich habe deine E-Mails in dieser Antwort nicht geprüft. Bitte mich, deine E-Mails zu prüfen, und ich lese sie.",
        "mail_send": "Es wurde keine E-Mail gesendet oder geändert. Bitte mich um einen Entwurf, und ich zeige ihn dir, bevor etwas rausgeht.",
        "calendar_none": "In den Einstellungen ist noch kein Kalender eingerichtet, daher habe ich deinen Kalender weder gelesen noch geändert. Du kannst einen unter Einstellungen > Kalender verbinden.",
        "calendar": "Ich habe deinen Kalender weder gelesen noch geändert. Frag noch einmal mit Tag und Uhrzeit, und ich nutze den Kalender.",
        "reminders": "Es wurde keine Erinnerung und kein Timer gesetzt, geändert oder gelöscht. Frag noch einmal mit der Uhrzeit, und ich mache es.",
        "notes": "Es wurde keine Notiz gespeichert. Bitte mich, sie als Notiz hinzuzufügen, und ich speichere sie.",
        "system": "Ich habe nichts geprüft oder geändert, was auf diesem Computer läuft. Bitte mich um die Liste der Prozesse, und ich sehe nach.",
        "device": "Es wurde nichts an ein anderes Gerät gesendet.",
        "social": "Ich habe auf X (Twitter) nichts angesehen oder gepostet. Bitte mich, es nachzuschlagen, und ich sehe nach.",
        "texts": "Es wurde keine SMS gesendet.",
        "settings": "In den Einstellungen wurde nichts geändert. Du kannst es in den Einstellungen ändern (die Antwortsprache steht unter Antwortsprache).",
        "skills": "Es wurde keine Fähigkeit ein- oder ausgeschaltet. Das geht in den Fähigkeiten-Einstellungen.",
        "model": "Das Modell wurde nicht gewechselt. Du kannst das Modell unter Einstellungen → Modelle wählen.",
        "files": "Ich habe deine Dateien weder durchsucht noch geändert. Bitte mich, deine Dateien zu durchsuchen, und ich sehe nach.",
        "reminders_read": "Ich habe deine Erinnerungen nicht geprüft. Bitte mich, sie aufzulisten, und ich sehe nach.",
        "notes_read": "Ich habe deine Notizen nicht durchgesehen. Bitte mich, deine Notizen zu durchsuchen, und ich sehe nach.",
        "device_read": "Ich habe dein anderes Gerät nicht geprüft.",
        "contacts": "Es wurde kein Kontakt gespeichert oder geändert. Frag noch einmal, und ich nutze deine Kontakte.",
        "database": "Ich kann im Chat keine Datenbank anlegen oder ändern. Es wurde nichts angelegt.",
        "database_read": "Ich habe deine Datenbank in dieser Antwort nicht gelesen. Frag noch einmal, und ich führe die Abfrage aus.",
        "contacts_read": "Ich habe deine Kontakte nicht durchgesehen. Bitte mich, sie nachzuschlagen, und ich sehe nach.",
        "memory": "Es wurde nichts gespeichert: Kein Werkzeug hat es abgelegt. Bitte mich, es als Notiz zu speichern, und ich behalte es.",
        "generic": "Es wurde noch nichts gemacht: Für diese Anfrage lief kein Werkzeug. Frag noch einmal, und ich mache es mit dem richtigen Werkzeug.",
    },
}
_LANG_WORDS = {
    "fr": re.compile(r"\b(?:le|la|les|des|est|et|vous|votre|je|j" + _A + r"ai|pour|une|pas|dans|sur|à|ton|ta|tes|mon|ma|mes|aucun|aucune)\b", re.I),
    "es": re.compile(r"\b(?:el|los|las|es|y|tu|te|he|para|una|por|del|en|que|con|ya)\b", re.I),
    "de": re.compile(r"\b(?:der|die|das|ist|und|ich|du|dich|dein|deine|habe|für|nicht|ein|eine|im|um|wurde)\b", re.I),
}
_LANG_WORDS["es"] = re.compile(
    r"\b(?:el|los|las|es|y|tu|tus|te|he|para|una|por|del|en|que|con|ya|listo|puesto|est[aá]|ningún|ninguna)\b", re.I
)
# Languages with no correction lines yet: a reply in one of them is left untouched rather than
# given an English line.
_UNLINED_WORDS = {
    "it": re.compile(r"\b(?:ho|hai|gli|della|delle|che|non|sono|è|ci|domani|grazie|il|un|una|ti|tuo|tua)\b", re.I),
    "pt": re.compile(r"\b(?:você|não|seu|sua|eu|foi|obrigad[oa]|já|uma|um|do|da|dos|das|em|para|o|os|com)\b", re.I),
}
_EN_WORDS = re.compile(r"\b(?:the|is|and|you|your|i|to|for|a|an|it|in|on|of|was|have)\b", re.I)


def reply_language(text: str) -> str:
    """'en', 'fr', 'es' or 'de': the language the reply is written in, else the turn's app
    language when it is one of those, else English."""
    body = str(text or "")
    counts = {lang: len(words.findall(body)) for lang, words in _LANG_WORDS.items()}
    english = len(_EN_WORDS.findall(body))
    lang, count = max(counts.items(), key=lambda kv: kv[1])
    other, other_count = max(((k, len(w.findall(body))) for k, w in _UNLINED_WORDS.items()), key=lambda kv: kv[1])
    if other_count >= 2 and other_count > count and other_count > english:
        return other
    if count >= 2 and count > english:
        return lang
    if english:
        return "en"
    try:
        from core.i18n.turn_locale import turn_locale

        bound = str(turn_locale() or "").split("-")[0].lower()
        if bound in _LINES:
            return bound
    except Exception:
        pass
    return "en"


# ---- what is connected -------------------------------------------------------------------------


def _mail_connected() -> bool | None:
    try:
        from core.email_accounts import configured_accounts

        return bool(configured_accounts())
    except Exception:
        return None


def _calendar_connected() -> bool | None:
    try:
        from core.operator.calendar_provider import load_read_provider_config

        config = load_read_provider_config()
        return bool(config is not None and config.configured)
    except Exception:
        return None


def _connected_reader() -> Callable[[str], bool | None]:
    cache: dict[str, bool | None] = {}
    readers = {"mail": _mail_connected, "calendar": _calendar_connected}

    def read(name: str) -> bool | None:
        if name not in cache:
            cache[name] = readers[name]() if name in readers else None
        return cache[name]

    return read


def _line_key(source: str, forms: frozenset[str], connected: Callable[[str], bool | None]) -> str:
    if source == "mail":
        sent = "action" in forms
        if connected("mail") is False:
            return "mail_none_send" if sent else "mail_none_read"
        return "mail_send" if sent else "mail_read"
    if source == "calendar":
        return "calendar_none" if connected("calendar") is False else "calendar"
    if "action" not in forms and f"{source}_read" in _LINES["en"]:
        return f"{source}_read"
    return source if source in _LINES["en"] else "generic"


def no_action_reply(
    sources: list[str],
    *,
    connected: Callable[[str], bool | None] | None = None,
    forms: dict[str, set[str]] | None = None,
    language: str = "en",
) -> str:
    """The plain correction, one line per claimed source, in ``language``."""
    read = connected or _connected_reader()
    table = _LINES.get(language) or _LINES["en"]
    form_map = dict(forms or {})
    keys = [_line_key(s, frozenset(form_map.get(s) or {"read"}), read) for s in dict.fromkeys(sources)]
    return "\n\n".join(table[k] for k in dict.fromkeys(keys))


# ---- the turn's keep receipt -------------------------------------------------------------------
# A save claim is held to what the turn's keep step wrote (core.memory.keep_receipt), not to the reply's wording
# alone and not to "some tool ran". The wording below only FINDS the sentences; the receipt decides them.
#
# Measured (the diagnosis probes of 2026-11-16, 18 save-style replies of a model that wrote nothing): `_MEMORY_CLAIM`
# read 2. These are the other ways a reply says a thing is now kept. They are read only on a turn whose receipt
# holds no write, where every one of them is untrue; with a write on the receipt they are never looked for.
_RETENTION_CLAIM = re.compile(
    r"\b(?:i" + _A + r"ll|i will|i" + _A + r"m going to|i am going to|i" + _A + r"ve|i have|i" + _A + r"m|i am|i)\s+"
    r"(?:(?:also|now|just|already|definitely|certainly|safely)\s+)*"
    r"(?:keep(?:ing)?|kept|hold(?:ing)?|held|hang(?:ing)?|hung|have|got|log(?:ged)?|filed?|jot(?:ted)?|tuck(?:ed)?"
    r"|record(?:ed)?|not(?:e|ed)|sav(?:e|ed|ing)|stor(?:e|ed|ing)|remember(?:ed|ing)?|add(?:ed)?|put|lock(?:ed)?)\b"
    r"[^.?!\n]{0,60}?\b(?:safe|on file|in (?:my |your )?memory|for (?:you|later|next time|future reference)"
    r"|on (?:the|your) list|track of|in mind|on ?to (?:that|this|it)|(?:that|this|it) down|locked in)\b"
    r"|\b(?:it|that|this|everything|your [^.?!\n]{1,40}?)[\"”’']?(?:" + _A + r"s| is| are| has been| have been| was)\s+"
    r"(?:now\s+|all\s+|safely\s+)?(?:saved|stored|remembered|noted|kept|on file|logged|filed|recorded|locked in"
    r"|in (?:my )?memory)\b"
    r"|\b(?:consider it|got it|all)\s+(?:remembered|saved|stored|noted|logged|filed)\b"
    r"|^(?:logged|filed away|locked in|kept safe)\b",
    re.I,
)


#: Where a thing is kept, said about the thing: "your snorkel set is kept in the beach hut", "the key is stored
#: under the mat". The verb's complement is a place, not the assistant's memory, so nothing is claimed about a save.
#: Measured on the real app (the keep-ask run after the step 3 commit): asked "where is my snorkel set kept?" in a
#: new chat, the model answered from the saved row, and the gate cut the answer as a save claim with no receipt,
#: leaving "Need help finding it or anything else?" and "Nothing from this message was saved".
_KEPT_IN_A_PLACE = re.compile(
    r"\b(?:is|are|was|were|be|been|being|gets?|stays?|" + _A + r"s)\s+(?:(?:usually|always|now|still|normally)\s+)*"
    r"(?:kept|stored|filed|held|hung|logged|recorded|saved|put|tucked|locked)\s+"
    r"(?:in|at|on|under|behind|inside|beside|near|by|with|above|below|between|next\s+to|over|outside|upstairs"
    r"|downstairs)\b(?!\s+(?:my\s+|your\s+|the\s+|vool" + _A + r"s\s+)?(?:memory|mind|file|records?|notes?|list)\b)",
    re.I,
)


_DENIES_OR_OFFERS = re.compile(
    r"\b(?:not|never|nothing|no|none|cannot|unable|without|if you|once you|want me to|would you like|should i|shall i"
    r"|i can|i could|you can|you could|let me know|tell me|ask me)\b|n" + _A + r"t\b",
    re.I,
)


def _keep_receipt(turn_id: str, source_context: Any) -> dict[str, Any] | None:
    try:
        from core.memory.keep_receipt import receipt_for

        return receipt_for(source_context, turn_id)
    except Exception:
        return None


def _retention_spans(
    content: str, known: set[tuple[int, int, int]], *, asked_about_a_save: bool = False
) -> list[tuple[int, int, int, str, str, str]]:
    """Sentences that say something is now kept, in the wider wording, as memory claims.

    When the person's own message asks about a save ("so that's saved now, right?"), a sentence of the reply that
    uses the save words without denying or hedging is the answer to that question, whatever its grammar (measured on
    the real app, local model: `Whatever you meant by "that" is saved -- just as you said.`)."""
    raw = str(content or "")
    lines = raw.split("\n")
    memory_words = dict(_SOURCES)["memory"]
    found: list[tuple[int, int, int, str, str, str]] = []
    for index, masked in _readable_lines(raw):
        for a, b in _sentence_spans(masked):
            sentence = masked[a:b].strip()
            if (index, a, b) in known or not sentence or sentence.rstrip().endswith("?"):
                continue
            # A citation of what is already saved says nothing is kept NOW (core.saved_fact_citation).
            sentence = without_citations(sentence)
            body = _LEAD_FILLER.sub("", _ABBREVIATION.sub(r"\1", sentence)).strip(" *_")
            if _KEPT_IN_A_PLACE.search(body):
                continue  # where the thing is, not what the assistant did with it
            if asked_about_a_save and memory_words.search(body) and not _DENIES_OR_OFFERS.search(sentence):
                # The answer to the person's own question. "... is saved, just as you said" relays nothing: the
                # relay and hedge exemptions below are for a reply to some other ask.
                pass
            elif _NOT_A_CLAIM.search(sentence) or _ATTRIBUTION.search(sentence) or not _RETENTION_CLAIM.search(body):
                continue
            if [name for name, words in _SOURCES if name != "memory" and words.search(sentence)]:
                continue  # "I've kept it on your calendar" is that source's claim, judged by its own evidence
            found.append((index, a, b, lines[index][a:b].strip(), "action", "memory"))
    return found


def _tools_ran(source_context: Any) -> bool:
    """Whether a tool or an effect ran this turn. A retrieval or a read alone is not a save and vouches for none."""
    try:
        # The file loop's own tools only read (find, list, read a file, the machine's specs): they keep nothing.
        # Measured on the real app: "Thanks, so that's saved now, right?" was run through the file search, which
        # found nothing and handed the turn on; its reads were on the turn's ledger, this gate stood down for them,
        # and the model's "Whatever you meant by that is saved" was published with no write on the receipt.
        from core.clean_loop.route import LOOP_RUNTIME_TOOLS
        from core.turn_model_call_ledger import turn_call_accounting

        if [tool for tool in turn_call_accounting(source_context).get("tools") or [] if str(tool) not in LOOP_RUNTIME_TOOLS]:
            return True
    except Exception:
        return True
    try:
        from core.effect_gateway import effect_receipts

        if effect_receipts():
            return True
    except Exception:
        return True
    if isinstance(source_context, dict):
        if source_context.get("runtime_tool_observations"):
            return True
        try:
            from core.model_own_tools import turn_stamped

            if turn_stamped(source_context):
                return True
        except Exception:
            pass
    return False


def _quoted_facts(facts: list[str]) -> str:
    return "; ".join('"' + str(fact).rstrip(".!? ") + '"' for fact in facts[:3])


def _save_claim(claim: tuple[int, int, int, str, str, str]) -> bool:
    """Whether a claim sentence says something was SAVED to memory (the form the keep receipt judges)."""
    return claim[5] == "memory" and claim[4] == "action"


def _judge_by_receipt(
    text: str,
    spans: list[tuple[int, int, int, str, str, str]],
    receipt: dict[str, Any],
    *,
    source_context: Any,
    language: str,
    request: str = "",
    holds: Callable[[tuple[int, int, int, str, str, str]], bool] | None = None,
) -> tuple[str, list[tuple[int, int, int, str, str, str]], dict[str, Any]] | None:
    """Hold the reply's save claims to the turn's receipt.

    Returns (reply, the claims still to be judged by the ordinary evidence, record), or None when the receipt has
    nothing to say about this reply. With a write on the receipt the save claims are true and stand; a reply that
    never mentions the save gets one line naming what was kept. With no write, every save claim is cut and one plain
    line says nothing was saved -- or why the write was refused."""
    table = _LINES["en"] if language not in _LINES or "memory_none" not in _LINES[language] else _LINES[language]
    saved = [str(f) for f in receipt.get("saved") or [] if str(f).strip()]
    refused = [str(r) for r in receipt.get("refused") or [] if f"memory_refused_{r}" in table]
    # With a write on the receipt every memory sentence stands, as it did.
    memory = [c for c in spans if c[5] == "memory"]
    rest = [c for c in spans if c[5] != "memory"]
    if not saved and receipt.get("withheld"):
        # Something was written this turn and the serving gate withholds its words: the receipt neither backs a
        # save claim nor says nothing was saved. The ordinary evidence judges the reply.
        return None
    if saved:
        if memory or not receipt.get("in_passing"):
            return text, rest, {"memory_receipt": "claims_match_receipt", "kept": len(saved)}
        line = table["memory_kept"].format(facts=_quoted_facts(saved))
        return f"{text.rstrip()}\n\n{line}", rest, {"memory_receipt": "kept_line_added", "kept": len(saved)}
    # A save claim is a memory sentence in the done form. One that says VOOL LOOKED ("I don't have that saved, and I
    # looked through your other chats ...") claims a read, not a save: the receipt has nothing to say about it and
    # the ordinary evidence judges it, as before the receipt existed. Measured on the served cb32d1b6 (the before/after
    # rerun, r6 t29 turn 2): the model repeated that sentence of the recall lane's from the turn before, it was cut
    # as a save claim, and "Nothing from this message was saved to memory" was put under a reply that claimed none.
    memory = [c for c in spans if _save_claim(c)]
    rest = [c for c in spans if not _save_claim(c)]
    wide = _retention_spans(
        text, {(c[0], c[1], c[2]) for c in spans},
        asked_about_a_save=bool(request and dict(_SOURCES)["memory"].search(request)),
    )
    # A sentence that says a fact is saved, about a fact saved memory holds, is true and claims no write of this
    # turn (core.saved_fact_statement); the receipt has nothing to hold it to.
    claimed = [c for c in memory + wide if holds is None or not holds(c)]
    if not claimed:
        # No save is claimed. A write refused on a turn that never asked for one (a fact said in passing in a
        # private chat) needs no line; an explicit ask is answered by the memory lane itself, in its own words.
        return None
    if not refused and _tools_ran(source_context):
        # A tool ran: what the reply calls saved may be what that tool kept (a note, a to-do, the profile).
        return None
    line = table[f"memory_refused_{refused[0]}"] if refused else table["memory_none"]
    remainder = _without_claims(text, {(c[0], c[1], c[2]) for c in claimed})
    if remainder == text.strip():
        return None  # nothing could be cut: never add a correction under a claim that stays
    published = f"{remainder}\n\n{line}" if remainder else line
    return published, rest, {
        "memory_receipt": "refused_said_plainly" if refused else "claims_without_receipt_corrected",
        "claimed_sentences": [c[3] for c in claimed][:6],
        "refused": refused,
    }


# ---- what the owner reported in this chat -------------------------------------------------------
#
# Measured on the real app, two cloud models, on the start commit and on this branch: the owner wrote
# "the taxi to the station is booked for 5:40 and costs 22 pounds.", asked "what time is the taxi and
# what does it cost?", the model answered "The taxi is booked for 5:40 and costs £22." and the reply
# delivered was "No calendar is configured or chosen in Settings yet ...". The sentence is in the
# passive done form and names a calendar word, so it read as VOOL saying it had booked something.
#
# It is the owner's own report, said back. A done sentence is VOOL's claim unless the owner stated
# the same done thing in this chat: one sentence of the owner's, not a question, in which every done
# word of the reply's sentence is asserted (after a finite form of be or have, after "I" or "we", or
# opening the sentence; never under a modal, "be" or a negation), which holds the thing the reply's
# sentence is about (its content words before the done word) and every value it states (a number or
# a time, a day, a name). A plain word the model adds after the done word ("booked for 6:15 pickup",
# measured on the real app on the cut that asked for every word) changes nothing about who did it.
# A reply that adds a day, a time or a name the owner's sentence does not hold is judged as before,
# and so is every sentence in which VOOL speaks of itself ("I've booked"). A sentence that names
# nothing before its done word ("Booked for 6:15.") must be the owner's in every content word.
_DONE_WORD = re.compile(r"\b(?:" + _DONE_PARTICIPLES + r")\b", re.I)
_OWNER_WORD = re.compile(r"[a-z0-9]+(?:[:.][0-9]+)*(?:'[a-z]+)?", re.I)
_OWNER_ASSERTS = frozenset({
    "am", "is", "are", "was", "were", "has", "have", "had", "got", "been",
    "i", "we", "he", "she", "they", "it",
})
_OWNER_SKIPPED = frozenset({"now", "already", "just", "all", "also", "since", "both"})
_OWNER_UNSAID = frozenset({
    "should", "would", "could", "must", "might", "will", "shall", "can", "may", "be", "being",
    "not", "never", "no", "if", "unless", "whether", "want", "need",
})


#: The calendar's own words for a day: stated in a reply, each is a value the owner must have given.
_DAY_WORDS = frozenset({
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "today", "tomorrow", "tonight",
    "yesterday", "weekend", "morning", "afternoon", "evening", "noon", "midnight",
})


def _cased_words(text: str) -> list[str]:
    try:
        from core.evidence_kernel.claim_binder import _MONEY_RE

        text = _MONEY_RE.sub(lambda m: m.group("v") or m.group("v2") or "", str(text or ""))
    except Exception:
        text = str(text or "")
    return _OWNER_WORD.findall(text.replace("’", "'").replace("‘", "'"))


def _owner_words(text: str) -> list[str]:
    return [w.lower() for w in _cased_words(text)]


def _asserted_at(words: list[str], at: int) -> bool:
    """Whether the done word at ``at`` is stated as done in the owner's sentence."""
    window = words[max(0, at - 4):at]
    if any(w in _OWNER_UNSAID or w.endswith("n't") for w in window):
        return False
    back = at - 1
    while back >= 0 and words[back] in _OWNER_SKIPPED:
        back -= 1
    if back < 0:
        return True  # "booked the taxi for 5:40": the owner's own done form, no subject written
    before = words[back]
    if before in _OWNER_ASSERTS or before.endswith(("'s", "'ve", "'re", "'d", "'m")):
        return True
    if before in ("and", "then"):
        # "I cancelled the hedge man and moved the saddler": the second done word shares the first one's subject.
        return any(_DONE_WORD.fullmatch(words[i]) and _asserted_at(words, i) for i in range(back))
    return False


def _owner_sentences(source_context: Any, request: str) -> list[list[str]]:
    """The owner's own statements of this chat, as word lists: the chat's messages the request carried and the
    request itself, questions left out, forgotten words left out by the same filter the evidence readers use."""
    context = source_context if isinstance(source_context, dict) else {}
    texts = [
        str(item.get("content") or "")
        for item in list(context.get("conversation_history") or []) + list(context.get("client_conversation_history") or [])
        if isinstance(item, dict) and str(item.get("role") or "") == "user"
    ]
    texts.append(str(request or ""))
    sentences = [
        piece.strip() for text in texts for piece in _SENTENCE_SPLIT.split(_ABBREVIATION.sub(r"\1", text)) if piece and piece.strip()
    ]
    sentences = [piece for piece in dict.fromkeys(sentences) if not piece.endswith("?")]
    if not sentences:
        return []
    try:
        from core.evidence_kernel.revocation import without_revoked

        chat = str(context.get("runtime_session_id") or context.get("session_id") or context.get("chat_id") or "")
        kept, _facts = without_revoked("\n".join(sentences), [], chat)
    except Exception:
        return []
    return [_owner_words(line) for line in kept.splitlines() if line.strip()]


def _owner_reported(sentence: str, owner: list[list[str]]) -> bool:
    """Whether a done sentence of the reply says back what the owner stated in this chat."""
    body = _LEAD_FILLER.sub("", _ABBREVIATION.sub(r"\1", sentence)).strip(" *_")
    if not owner or _FIRST_PERSON_ACTION.search(body) or _FIRST_PERSON_READ.search(body) or _DONE_MARK.search(sentence):
        return False
    cased = _cased_words(body)
    words = [w.lower() for w in cased]
    done_at = [i for i, w in enumerate(words) if _DONE_WORD.fullmatch(w)]
    if not done_at:
        return False
    done = {words[i] for i in done_at}
    try:
        from core.chat_housekeeping import STOPWORDS
        from core.memory.entries import _match_stem
    except Exception:
        return False

    def bare(word: str) -> str:
        return word.split("'")[0]

    def content(items: list[str]) -> set[str]:
        return {_match_stem(bare(w)) for w in items if w not in done and bare(w) not in STOPWORDS}

    about = content(words[: done_at[0]])
    values = {
        _match_stem(bare(w)) for i, w in enumerate(words)
        if w not in done and bare(w) not in STOPWORDS
        and (any(c.isdigit() for c in w) or bare(w) in _DAY_WORDS or (i > 0 and cased[i][:1].isupper()))
    }
    wanted = (about | values) if about else content(words)
    for said in owner:
        if not all(any(w == d and _asserted_at(said, i) for i, w in enumerate(said)) for d in done):
            continue
        if wanted <= content(said) | {_match_stem(w) for w in said if _DONE_WORD.fullmatch(w)}:
            return True
    return False


# ---- evidence ----------------------------------------------------------------------------------


def _any_execution(turn_id: str, source_context: Any) -> bool:
    """Any tool run, retrieval, typed observation or effect this turn, or the provider's own tools
    on for it. Matches `gate_execution_claims`: a turn that ran anything is not second-guessed."""
    try:
        from core.final_answer_authorship import _turn_executed_anything

        if _turn_executed_anything(turn_id, source_context):
            return True
    except Exception:
        return True  # the evidence could not be read: stand down rather than correct a real run
    if isinstance(source_context, dict):
        if source_context.get("runtime_tool_observations") or source_context.get("fresh_data_retrieval_receipts"):
            return True
        try:
            from core.model_own_tools import turn_stamped

            if turn_stamped(source_context):
                return True
        except Exception:
            pass
    return False


#: Which live source a tool that ran is about, read from its intent name ("operator.schedule_reminder",
#: "operator.schedule_calendar_event", "email.send", "operator.save_note", "machine.list_processes").
_TOOL_SOURCES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("reminders", re.compile(r"remind")),
    ("calendar", re.compile(r"calendar")),
    ("mail", re.compile(r"(?:^|[._])e?mail|inbox")),
    ("notes", re.compile(r"note")),
    ("system", re.compile(r"^machine\.|process|disk|system_info|specs|host_state")),
)
#: A tool whose last word is one of these reads; any other one changes something.
_READING_TOOL = re.compile(r"(?:^|[._])(?:list|inspect|search|find|show|read|open|get|apple_note_read|apple_note_list)[a-z_]*$")
#: "Done!", a save sentence and a file are not about one live source (a note, an export and a calendar draft are
#: all files): any tool that ran stands for them, as before.
_ANY_RUN_BACKS = frozenset({"generic", "memory", "files"})
#: The calendar named as such, in the languages the claim reader reads.
_CALENDAR_NAMED = re.compile(r"\b(?:calendar|agenda|calendrier|calendario|kalender)\b", re.I)


def _executed_sources(turn_id: str, source_context: Any) -> dict[str, set[str]] | None:
    """The claim forms each live source's tools that ran this turn back: {"reminders": {"read", "action"}, ...}.
    None when something ran that names none of the live sources (a web lookup, a memory tool, a run with no name):
    the check then stands down as before."""
    names: list[str] = []
    try:
        from core.turn_model_call_ledger import turn_call_accounting

        names.extend(str(name) for name in (turn_call_accounting(source_context).get("tools") or ()))
    except Exception:
        return None
    if isinstance(source_context, dict):
        for row in source_context.get("runtime_tool_observations") or ():
            if isinstance(row, dict) and str(row.get("tool_name") or "").strip():
                names.append(str(row["tool_name"]))
    names = [name.strip().lower() for name in names if name.strip()]
    if not names:
        return None
    backed: dict[str, set[str]] = {}
    for name in dict.fromkeys(names):
        found = [source for source, pattern in _TOOL_SOURCES if pattern.search(name)]
        if not found:
            return None
        for source in found:
            backed.setdefault(source, set()).add("read")
            if not _READING_TOOL.search(name):
                backed[source].add("action")
    return backed


def _read_returned(source_context: Any, source: str) -> str:
    """What this turn's reading tools of ``source`` returned, from the turn's ledger (`record_tool_result`, written
    by the tool executor for every call that ran, with what the call was asked cut out). "" when none. Never raises."""
    pattern = dict(_TOOL_SOURCES).get(source)
    if pattern is None:
        return ""
    try:
        from core.turn_model_call_ledger import turn_tool_results

        return "\n".join(
            text for name, text in turn_tool_results(source_context if isinstance(source_context, dict) else None)
            if pattern.search(name.lower()) and _READING_TOOL.search(name.lower())
        )
    except Exception:
        return ""


#: A tool that reads the owner's own documents: what it returned is what a document says.
_FILE_READ_TOOL = re.compile(r"(?:^|[._])(?:read_file|extract_text)$")


def _files_read_returned(source_context: Any) -> str:
    """What this turn's reads of the owner's documents returned: the turn's ledger, and the receipts a lane that
    calls the read tools itself (core.clean_loop) put on the turn with what its model was shown. "" when none."""
    parts: list[str] = []
    try:
        from core.turn_model_call_ledger import turn_tool_results

        parts.extend(
            text for name, text in turn_tool_results(source_context if isinstance(source_context, dict) else None)
            if _FILE_READ_TOOL.search(name.lower())
        )
    except Exception:
        pass
    if isinstance(source_context, dict):
        for row in source_context.get("tool_receipts") or ():
            if (
                isinstance(row, dict) and _FILE_READ_TOOL.search(str(row.get("tool_name") or "").lower())
                and (row.get("execution") or {}).get("ok")
            ):
                parts.append(str(row.get("response_preview") or ""))
    return "\n".join(part for part in parts if part.strip())


_CLOCK_12H = re.compile(r"\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m\b", re.I)
_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
_DATE_IN_TEXT = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})|\b(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})\b")


# A clock with its seconds ("08:20:00") and a word that mixes letters into digits ("id 1cf1c520").
_CLOCK = re.compile(r"\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b")
_CODE_WORD = re.compile(r"\b(?=\w*[^\W\d_]\d)\w+\b")


def _numbers(text: str) -> set[str]:
    """The numbers ``text`` states, a 12-hour clock also as its 24-hour hour, without leading zeros.

    A clock's zero seconds state nothing its hour and minute don't: the reminder list shows "Fri 18 Dec 2026 at
    08:20" and the model says it back as "08:20:00 UTC". The digits inside a code word are no number the text
    states: the list's "(id 1cf1c520)" never shows a 1 or a 520, and the "0" of an id like "0a0b0c0d" once backed
    those zero seconds by chance (the served reminder-list check passed or failed by the day's seeded id)."""
    plain = _CODE_WORD.sub(" ", re.sub(r"(?<=\d)T(?=\d)", " ", text))  # an ISO time's "T" joins no code word
    found: set[str] = set()

    def clock(match: re.Match[str]) -> str:
        found.update({str(int(match.group(1))), str(int(match.group(2)))})
        if match.group(3) and int(match.group(3)):
            found.add(str(int(match.group(3))))
        return " "

    found |= {str(int(run)) for run in re.findall(r"\d+", _CLOCK.sub(clock, plain))}
    for hour, _minute, half in _CLOCK_12H.findall(plain):
        found.add(str(int(hour) % 12 + (12 if half.lower() == "p" else 0)))
    return found


def _weekdays_of(text: str) -> set[str]:
    """The weekdays of the dates ``text`` states, by name, and the weekday names it states."""
    from datetime import date, datetime

    days = {word for word in re.findall(r"[a-z]+", text.lower()) if word in _WEEKDAYS}
    for iso_y, iso_m, iso_d, day, month, year in _DATE_IN_TEXT.findall(text):
        try:
            when = (date(int(iso_y), int(iso_m), int(iso_d)) if iso_y
                    else datetime.strptime(f"{day} {month} {year}", "%d %b %Y").date())
        except ValueError:
            continue
        days.add(_WEEKDAYS[when.weekday()])
    return days


def _restates_a_read(sentence: str, returned: str) -> bool:
    """Whether a done-form sentence says back what a read of its own source returned this turn: "you have a reminder
    scheduled: "return the library books" is due on 26 Nov 2026 at 17:20" over the list that showed that reminder.

    VOOL speaking of itself ("I've moved it", "Done") is never a restatement. Every number and weekday the sentence
    states must be in what the read returned, so a time or day the read never showed ("is now set for Friday") is
    still a change claim; and the sentence must name something the read returned beyond the source and done words."""
    body = _LEAD_FILLER.sub("", _ABBREVIATION.sub(r"\1", sentence)).strip(" *_")
    if not returned.strip() or _FIRST_PERSON_ACTION.search(body) or _DONE_MARK.search(sentence):
        return False
    if not _numbers(body) <= _numbers(returned):
        return False
    if not {w for w in re.findall(r"[a-z]+", body.lower()) if w in _WEEKDAYS} <= _weekdays_of(returned):
        return False
    try:
        from core.chat_housekeeping import STOPWORDS
        from core.memory.entries import _match_stem
    except Exception:
        return False

    def content(text: str) -> set[str]:
        return {
            _match_stem(word) for word in re.findall(r"[^\W\d_]{4,}", text.lower())
            if word not in STOPWORDS and not _DONE_WORD.fullmatch(word) and not any(
                pattern.search(word) for _source, pattern in _TOOL_SOURCES
            )
        }

    return bool(content(body) & content(returned))


_FLUFF = re.compile(
    r"^(?:let me know|is there anything else|anything else|just let me know|hope (?:this|that) helps"
    r"|want me to do anything else|would you like)",
    re.I,
)


_LIST_ITEM = re.compile(r"^\s*(?:\d{1,3}[.)]|[-*•])\s+\S")


def _without_claims(content: str, spans: set[tuple[int, int, int]]) -> str:
    """``content`` with the claimed sentence spans cut out; '' when only filler would be left."""
    by_line: dict[int, list[tuple[int, int]]] = {}
    for index, a, b in spans:
        by_line.setdefault(index, []).append((a, b))
    kept_lines: list[str] = []
    in_claimed_list = False
    for index, line in enumerate(str(content or "").split("\n")):
        cuts = sorted(by_line.get(index, []), reverse=True)
        if in_claimed_list and not cuts and _LIST_ITEM.match(line):
            # The items a removed claim introduced ("I've added the following rows:") are its content.
            continue
        in_claimed_list = bool(cuts) and line[max(b for _a, b in cuts):].strip() == "" and line[: max(b for _a, b in cuts)].rstrip().endswith(":")
        if not cuts:
            kept_lines.append(line)
            continue
        for a, b in cuts:
            line = line[:a] + line[b:]
        text = re.sub(r"[ \t]{2,}", " ", line).rstrip()
        if not _LEAD_FILLER.sub("", text).strip(" -*_.!,:;—–✅✔️"):
            continue
        kept_lines.append(text)
    body = re.sub(r"\n{3,}", "\n\n", "\n".join(kept_lines)).strip()
    meaningful = [
        s for s in _SENTENCE_SPLIT.split(body)
        if _LEAD_FILLER.sub("", s).strip(" -*_.!,✅✔️") and not _FLUFF.match(_LEAD_FILLER.sub("", s).strip())
    ]
    return body if meaningful else ""


def _with_kept_line(text: str, turn_id: str, source_context: Any, publication: str) -> tuple[str, dict[str, Any]]:
    """A reply no model wrote, with the one line that says what the keep step saved from this message.

    Measured on the served step 2 build (05ebbcae), the model endpoint dead: "My godfather's birthday is 9 March,
    by the way. What would make a good present ...?" wrote its row before the model was called, and the reply was
    the no-answer notice alone, so the person was told nothing was made up and not that the fact was kept. The
    notice, and any other reply a lane composed, says nothing about the save by itself; a fact kept in passing is
    named under it. A lane that saved on request (the memory lane's own reply) already says so and gets no line."""
    record: dict[str, Any] = {"publication": publication}
    try:
        receipt = _keep_receipt(turn_id, source_context)
        saved = [str(f) for f in (receipt or {}).get("saved") or [] if str(f).strip()]
        if not saved or not (receipt or {}).get("in_passing") or not text.strip():
            return text, record
        language = reply_language(text)
        table = _LINES[language] if language in _LINES and "memory_kept" in _LINES[language] else _LINES["en"]
        line = table["memory_kept"].format(facts=_quoted_facts(saved))
        if line in text or [c for c in _claim_spans(text) if c[5] == "memory"]:
            return text, record
        return f"{text.rstrip()}\n\n{line}", {**record, "memory_receipt": "kept_line_added", "kept": len(saved)}
    except Exception:  # pragma: no cover - the line must never cost the reply
        return text, record


def _typed_turn(request: str, context: dict) -> str:
    """The person's message as typed, line breaks kept (the canonical request's verbatim text), else the request."""
    try:
        from core.turn_contract import TURN_REQUEST_KEY

        verbatim = str(getattr(context.get(TURN_REQUEST_KEY), "user_text", "") or "")
    except Exception:
        verbatim = ""
    return verbatim if verbatim.strip() else str(request or "")


def _own_words_order_nothing(typed: str) -> bool:
    """Whether the person's own lines in front of a pasted mail ask for nothing to be done: the turn's judge read them
    and picked no tool, and they hold no operator order. Then a reply sentence saying something was scheduled, moved or
    sent can only be passing on what the pasted mail says: nothing was asked to be done, so nothing was claimed done.

    iMac gate22 on 1e85219dc: "the vaccination is scheduled for Thursday at 9:40" (a Spanish ask over a vet's mail) and
    "le training est déplacé à lundi à 18h00" (a French ask over a club's German mail) were cut and replaced by "no
    calendar is configured" and "no email account is connected"; the relay question to the model was not asked in the
    first and answered "new" in the second. An order over a paste ("send this to Jonas", "put this on my calendar") is
    judged a tool, or parsed as an order, and keeps the full check."""
    from core import plugin_ask
    from core.memory.admission import text_before_a_pasted_message
    from core.operator.parser import parse_operator_action_intent

    if not plugin_ask.judged_at_all(typed):
        return False
    if plugin_ask.judged_builtins(typed) or plugin_ask.judged_plugins(typed):
        return False
    own = " ".join(text_before_a_pasted_message(typed).split())
    return not own or parse_operator_action_intent(own) is None


def _relays_what_was_given(spans: list, request: str, source_context: Any) -> bool:
    """Whether the claim sentences only pass on what the person's own pasted text or attachment says happened.

    Mac gate20 on 1d605955a: "Worum geht es in dieser Nachricht?" over a pasted garage mail was answered "Die Nachricht
    informiert, dass Ihr Fahrzeug am Dienstag um 8 Uhr zur Inspektion eingeplant ist ...", and the sentence was cut
    and replaced by "no email account is connected, nothing was sent". The said-back reader here knows English done
    words only; the judge the final check already asks for this (`core.intent_arbiter.arbitrate_claim_relayed`) reads
    any language. Asked only when the turn carries material of the person's own (a paste after the ask, or an
    attachment); no answer leaves the claims as they are."""
    try:
        from core.memory.admission import holds_a_pasted_message
        from core.plain_task_routing import _SUPPLIED_MATERIAL_RE

        context = source_context if isinstance(source_context, dict) else {}
        typed = _typed_turn(request, context)
        pasted = holds_a_pasted_message(typed)
        if pasted and _own_words_order_nothing(typed):
            return True
        attached = [
            str(item.get("text") or "") for item in list(context.get("external_evidence") or [])
            if isinstance(item, dict) and str(item.get("origin") or "") == "chat_attachment" and str(item.get("text") or "").strip()
        ]
        if not attached and not pasted and not _SUPPLIED_MATERIAL_RE.search(request):
            return False
        from core import intent_arbiter

        claimed = " ".join(dict.fromkeys(str(c[3]) for c in spans))
        given = "\n\n".join([typed if pasted else request, *attached])
        return intent_arbiter.arbitrate_claim_relayed(
            claimed, given, chat_id=str(context.get("runtime_session_id") or context.get("session_id") or ""),
            source_context=context,
        ) == "yes"
    except Exception:
        return False


def gate_action_claims(
    content: str,
    *,
    turn_id: str = "",
    source_context: Any = None,
    request_text: str = "",
    connected: Callable[[str], bool | None] | None = None,
) -> tuple[str, dict[str, Any]]:
    """Correct a MODEL-AUTHORED reply that says it did or read something no tool did this turn.

    The claim sentences are removed and a plain line per source is added in the reply's
    language; the rest of the reply is kept. Stands down for runtime-composed bytes, an
    illustrative request, and any execution this turn.
    """
    from core.final_answer_authorship import model_authored_turn

    text = str(content or "")
    authored, recorded_request = model_authored_turn(turn_id=turn_id, source_context=source_context)
    if not authored:
        return _with_kept_line(text, turn_id, source_context, "stood_down:not_model_authored")
    from core.agent_runtime.response import _is_recorded_deterministic_render

    if _is_recorded_deterministic_render(text, source_context if isinstance(source_context, dict) else None):
        # A lane composed these exact bytes from what it did (the memory lane's "Locked in" after it saved); a
        # planner call earlier in the turn is not a model writing them.
        return _with_kept_line(text, turn_id, source_context, "stood_down:recorded_runtime_render")
    owner = _owner_sentences(source_context, str(request_text or "") or recorded_request)
    reported: list[str] = []

    def saved_fact_holds(claim: tuple[int, int, int, str, str, str], reply: str) -> bool:
        """Whether saved memory holds the fact a save sentence is about: the sentence then says what is true."""
        try:
            from core.saved_fact_statement import a_saved_fact_holds_it

            lines = str(reply or "").split("\n")
            before = lines[claim[0]][: claim[1]].strip() if claim[0] < len(lines) else ""
            if not before and claim[0] > 0:
                before = next((line.strip() for line in reversed(lines[: claim[0]]) if line.strip()), "")
            before = _SENTENCE_SPLIT.split(before)[-1] if before else ""
            context = source_context if isinstance(source_context, dict) else {}
            chat = str(context.get("runtime_session_id") or context.get("session_id") or context.get("chat_id") or "")
            return a_saved_fact_holds_it(claim[3], before, session_id=chat, source_context=context)
        except Exception:
            return False

    def assistant_claims(reply: str) -> list[tuple[int, int, int, str, str, str]]:
        """The reply's claims, without the done sentences that say back what the owner stated in this chat."""
        claims = [c for c in _claim_spans(reply) if not (_save_claim(c) and saved_fact_holds(c, reply))]
        said_back = [c for c in claims if c[4] == "action" and c[5] != "memory" and _owner_reported(c[3], owner)]
        if not said_back or any(c[5] != "memory" and c not in said_back for c in claims):
            # Beside a claim of VOOL's own ("Done!", "I'll remind you at 5") the done sentences are part of what
            # the reply says VOOL did: nothing is set aside.
            return claims
        reported.extend(c[3] for c in said_back)
        return [c for c in claims if c not in said_back]

    spans = assistant_claims(text)
    receipt = _keep_receipt(turn_id, source_context)
    receipt_record: dict[str, Any] = {}
    if receipt is not None:
        judged = _judge_by_receipt(
            text, spans, receipt, source_context=source_context, language=reply_language(text),
            request=str(request_text or "") or recorded_request,
            holds=lambda claim: saved_fact_holds(claim, text),
        )
        if judged is not None:
            text, spans, receipt_record = judged
            if not spans:
                corrected = receipt_record.get("memory_receipt") in {"refused_said_plainly", "claims_without_receipt_corrected"}
                return text, {
                    **receipt_record,
                    **({"action_claims": ["memory"]} if corrected else {}),
                    "publication": "action_claims_corrected" if corrected else "stood_down:memory_receipt",
                }
            # The reply changed: the other sources' sentences are read again where they now stand.
            spans = [c for c in assistant_claims(text) if c[5] != "memory"]
            if not spans:
                return text, {**receipt_record, "publication": "stood_down:memory_receipt"}
    if not spans:
        if reported:
            return text, {"publication": "stood_down:owner_reported", "owner_reported_sentences": list(dict.fromkeys(reported))[:6]}
        return text, {"publication": "stood_down:no_action_claims"}
    claims = [(c[3], c[4], c[5]) for c in spans]
    sources = list(dict.fromkeys(c[2] for c in claims))
    language = reply_language(text)
    if language not in _LINES:
        return text, {"action_claims": sources, "publication": "stood_down:language_without_lines", "language": language}
    request = str(request_text or "") or recorded_request
    try:
        from core.stipulated_frame import has_stipulated_frame

        if request and has_stipulated_frame(request):
            return text, {"action_claims": sources, "publication": "illustrative_frame"}
    except Exception:
        pass
    if request and _relays_what_was_given(spans, request, source_context):
        return text, {"action_claims": sources, "publication": "stood_down:relays_given_text"}
    if _any_execution(turn_id, source_context):
        # A tool that ran backs what it is about, not every claim beside it. Measured on the installed fe98e849
        # (real-app check v3 and the outside tooling audit, 2026-11-22): "hey make a remidner to book a haircut
        # tomorrow at 3pm ty" ran the calendar tool, and the reply "Reminder scheduled ... (id 3bbb4fbf)" named an
        # older reminder's id; no reminder was made. The whole check stood down because a tool ran.
        backed = _executed_sources(turn_id, source_context)
        if backed is None:
            return text, {"action_claims": sources, "publication": "execution_evidence_present"}
        # A sentence that names a reminder is about the reminder: "scheduled", "booked" and "haircut" also read as
        # calendar words, so the calendar reading of a reminder sentence counts only when it names the calendar.
        reminder_sentences = {(c[0], c[1], c[2]) for c in spans if c[5] == "reminders"}
        about = [
            c for c in spans
            if not (c[5] == "calendar" and (c[0], c[1], c[2]) in reminder_sentences and not _CALENDAR_NAMED.search(c[3]))
        ]

        returned: dict[str, str] = {}

        def _backs(claim: tuple[int, int, int, str, str, str]) -> bool:
            if claim[5] in _ANY_RUN_BACKS or claim[4] in backed.get(claim[5], set()):
                return True
            # A read backs a done-form sentence that only says back what the read returned. Gate on 561e3e9d0
            # (installed app, qwen3:8b, 2026-11-23): "got any reminders lined up for me?" ran the reminder list and
            # the model answered 'I see you have a reminder scheduled: "return the library books" is due on 26 Nov
            # 2026 at 17:20:00 EET'; "reminder scheduled" read as a change only a read had backed, and the person
            # was told "No reminder or timer was set, changed or cancelled".
            if claim[4] != "action":
                return False
            if "read" in backed.get(claim[5], set()):
                if claim[5] not in returned:
                    returned[claim[5]] = _read_returned(source_context, claim[5])
                if _restates_a_read(claim[3], returned[claim[5]]):
                    return True
            # A document of the owner's read this turn backs a done-form sentence that only says back what it says.
            # iMac gate70 on 591cb3fde: "when do I have to get my teeth looked at again?" read
            # Documents/Health/dentist.md ("Next check-up: Tuesday 19 January 2027 at 14:40"); the answer's "booked"
            # read as a calendar change only a calendar tool could back, and the person was told "No calendar is
            # configured" in place of the date.
            if "\0files" not in returned:
                returned["\0files"] = _files_read_returned(source_context)
            return _restates_a_read(claim[3], returned["\0files"])

        # A sentence one of whose claims the run backs is about that run: "I checked your inbox: the inspection is
        # scheduled for Friday" relays the mail it read, and "added to your calendar and set a reminder an hour
        # before" is the event's own alert. A claim of another source in a sentence of its own is not.
        backed_sentences = {(c[0], c[1], c[2]) for c in about if _backs(c)}
        unbacked = [c for c in about if not _backs(c) and (c[0], c[1], c[2]) not in backed_sentences]
        if not unbacked:
            return text, {"action_claims": sources, "publication": "execution_evidence_present"}
        spans = unbacked
        claims = [(c[3], c[4], c[5]) for c in spans]
        sources = list(dict.fromkeys(c[2] for c in claims))
    if ("generic" in sources or "memory" in sources) and request:
        # "✅ Sent" names nothing, and "Saved!" names only that something was kept; the request
        # says what it was about ("save a note: ...", "add a contact: ...").
        from_request = [name for name, words in _SOURCES if words.search(request) and name != "memory"]
        keeps = [name for name in from_request if name in _KEEPING_SOURCES]
        claims = [
            (c[0], c[1], (from_request[0] if from_request and c[2] == "generic" else keeps[0] if keeps and c[2] == "memory" else c[2]))
            for c in claims
        ]
        sources = list(dict.fromkeys(c[2] for c in claims))
    if any(source != "generic" for source in sources):
        # "Done! I set a timer." -- the named source carries the line; no extra generic one.
        claims = [(c[0], c[1], next(s for s in sources if s != "generic") if c[2] == "generic" else c[2]) for c in claims]
        sources = list(dict.fromkeys(c[2] for c in claims))
    forms: dict[str, set[str]] = {}
    for _sentence, form, source in claims:
        forms.setdefault(source, set()).add(form)
    remainder = _without_claims(text, {(c[0], c[1], c[2]) for c in spans})
    if remainder == text.strip():
        # Nothing could be cut: never add a correction under a claim that stays.
        return text, {"action_claims": sources, "publication": "stood_down:claim_not_removable"}
    correction = no_action_reply(sources, connected=connected, forms=forms, language=language)
    published = f"{remainder}\n\n{correction}" if remainder else correction
    return published, {
        "action_claims": sources,
        "claimed_sentences": [c[0] for c in claims][:6],
        "publication": "action_claims_corrected",
        "language": language,
        "kept_rest_of_reply": bool(remainder),
    }


__all__ = ["action_claims", "gate_action_claims", "no_action_reply", "reply_language"]

