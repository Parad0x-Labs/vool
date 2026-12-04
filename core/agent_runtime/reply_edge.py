"""The last words of a reply, read at the one seam every served result passes (`_seal_semantic_result`).

Advice beside today's prices, with no web (Mac answer-quality row 10 on d5d044b0, real qwen3:8b, clean loop
off and on): "suggest a good tripod for travel and tell me what it costs today" came back with the advice and
"you can expect to pay between $100 and $150", and no word that the prices need Web lookups. The front door
lets that turn through for the advice (`core.online_asks.advice_beside_live_prices`); here the reply loses
every sentence that states a price no lookup backed, and says plainly that prices need Web lookups and where
to turn them on. Read only on the reply text; never raises.
"""
from __future__ import annotations

import csv
import io
import json
import re
from typing import Any

WEB_OFF_PRICES_LINE = (
    "Current prices need Web lookups, which are off, so I've left them out. "
    "You can turn them on in Settings, Privacy & Permissions."
)
_MONEY_RE = re.compile(
    r"(?:[$£€¥₹]\s?\d|\d[\d,.]*\s?(?:usd|eur|gbp|dollars?|euros?|pounds?|bucks)\b)", re.IGNORECASE
)
_SENTENCE_RE = re.compile(r"[^.!?\n]*(?:[.!?]+|$)")
# The model's own "I can't check prices / check a retailer" sentences: the plain line says it once, correctly.
_PRICE_DEFLECTION_RE = re.compile(
    r"\b(?:real[- ]time\s+pric|live\s+pric|current\s+pric|latest\s+pric|check(?:ing)?\s+(?:online\s+)?retailers?|"
    r"prices?\s+(?:can|may|might|will)\s+vary)",
    re.IGNORECASE,
)
_WEB_OFF_NOTE_RE = re.compile(
    r"\n*Web lookups are off, so this is from what I already know and may be out of date\. "
    r"You can turn them on in Settings, Privacy & Permissions\.\s*$"
)


_BUT_RE = re.compile(r",?\s+(?:but|however|though)\s+", re.IGNORECASE)


def _after_deflection(sentence: str) -> str:
    """The sentence without the model's own "I can't check prices" clause; "" when that is all it says."""
    if not _PRICE_DEFLECTION_RE.search(sentence):
        return sentence
    parts = _BUT_RE.split(sentence, maxsplit=1)
    if len(parts) == 2 and not _PRICE_DEFLECTION_RE.search(parts[1]):
        rest = parts[1].strip()
        return " " + rest[:1].upper() + rest[1:] if rest else ""
    return ""


def _without_prices(text: str) -> str:
    kept_lines: list[str] = []
    for line in str(text or "").split("\n"):
        if "|" in line and _MONEY_RE.search(line):
            # A table row: blank the cells that state a price, keep the row's other cells.
            cells = line.split("|")
            line = "|".join("—" if _MONEY_RE.search(cell) else cell for cell in cells)
            kept_lines.append(line)
            continue
        sentences = [s for s in _SENTENCE_RE.findall(line) if s]
        kept = [_after_deflection(s) for s in sentences if not _MONEY_RE.search(s)]
        kept = [s for s in kept if s.strip()]
        if sentences and not kept and line.strip():
            continue
        kept_lines.append("".join(kept).rstrip() if sentences else line)
    out = "\n".join(kept_lines)
    out = re.sub(r"\n{3,}", "\n\n", out).strip()
    # A sentence that opened "..., but" loses its lead with the deflection; keep what remains readable.
    return re.sub(r"^\s*(?:but|however|that said)[,\s]+", "", out, flags=re.IGNORECASE)


def web_off_prices_reply(text: str, request: str, source_context: dict[str, Any] | None) -> str:
    """`text` as sent for an advice-and-prices ask on a turn with no web; `text` unchanged otherwise."""
    try:
        from core.remote_fetch_policy import effective_web_available

        if effective_web_available(source_context):
            return text
        from core.online_asks import advice_beside_live_prices

        if not advice_beside_live_prices(request, source_context):
            return text
        body = _WEB_OFF_NOTE_RE.sub("", str(text or ""))
        from core.model_output_guard import web_off_live_value_notice

        body = web_off_live_value_notice(body)
        if WEB_OFF_PRICES_LINE in body:
            body = body.replace(WEB_OFF_PRICES_LINE, "")
        body = _without_prices(body)
        if not body:
            return text
        return f"{body}\n\n{WEB_OFF_PRICES_LINE}"
    except Exception:
        return text


UNFETCHED_PRICES_LINE = "The lookup I ran didn't confirm current prices, so I've left out any figure it didn't state."
UNFETCHED_PRICES_NAMES_LINE = (
    "The lookup I ran didn't confirm current prices, so I've left out any figure or model the pages I read didn't state."
)
_AMOUNT_RE = re.compile(r"\d[\d,]*(?:\.\d+)?")
_PRICE_RE = re.compile(
    r"[$£€¥₹]\s?\d[\d,]*(?:\.\d+)?(?:\s?[-–—]\s?[$£€¥₹]?\s?\d[\d,]*(?:\.\d+)?)?"
    r"|\d[\d,]*(?:\.\d+)?\s?(?:usd|eur|gbp|dollars?|euros?|pounds?|bucks)\b",
    re.IGNORECASE,
)
# A sentence ends at terminal punctuation followed by space and a capital, a bold mark or a bracket, so "e.g.,"
# and "$1.50" stay inside their sentence.
_SENTENCE_END_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z*\[(\"“])")


def _amount(text: str) -> str:
    value = text.replace(",", "")
    if "." in value:
        value = value.rstrip("0").rstrip(".")
    return value


# A long run of letters and digits together is an identifier, not a figure: a receipt id, a hash, a session id.
# CI on #345 (2026-12-04): the web step's observation carries "receipt_id": "tool-receipt-<64 hex>", and a hex
# digest that happened to hold the run "180" made the model's own "(around $180)" read as a price the page stated.
_IDENTIFIER_RE = re.compile(r"[A-Za-z0-9_-]{12,}")


def _without_identifiers(text: str) -> str:
    def blank(match: re.Match[str]) -> str:
        token = match.group(0)
        mixed = any(ch.isalpha() for ch in token) and any(ch.isdigit() for ch in token)
        return " " if mixed else token

    return _IDENTIFIER_RE.sub(blank, text)


def _stated_amounts(text: str) -> set[str]:
    return {_amount(match.group(0)) for match in _AMOUNT_RE.finditer(_without_identifiers(str(text or "")))}


# One amount written as money: a currency sign right before it, or a currency word right after it. Each number
# must carry its own mark, so the bare far end of a range ("$20 – 90% off") is not money.
_MONEY_NUMBER = r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?"
_OWN_MONEY_RE = re.compile(
    rf"[$£€¥₹][^\S\r\n]*({_MONEY_NUMBER})(?!\d|[.,]\d|\s*%)"
    rf"|(?<![\d.,])({_MONEY_NUMBER})[^\S\r\n]*(?:usd|eur|gbp|dollars?|euros?|pounds?|bucks)\b",
    re.IGNORECASE,
)


def _stated_prices(text: str) -> set[str]:
    """The amounts `text` writes as money, each number carrying its own currency mark, and no other number."""
    return {
        _amount(match.group(1) or match.group(2))
        for match in _OWN_MONEY_RE.finditer(str(text or ""))
    }


def _file_prices(item: dict[str, Any]) -> set[str]:
    """Read each table cell separately so a quantity cannot become part of a price."""
    text = str(item.get("text") or "")
    media_type = str(item.get("media_type") or "").partition(";")[0].strip().lower()
    name = str(item.get("name") or "").lower()
    if media_type == "text/csv" or name.endswith(".csv"):
        delimiter = ","
    elif media_type == "text/tab-separated-values" or name.endswith(".tsv"):
        delimiter = "\t"
    else:
        return _stated_prices(text)

    prices: set[str] = set()
    try:
        for row in csv.reader(io.StringIO(text, newline=""), delimiter=delimiter, strict=True):
            for cell in row:
                prices.update(_stated_prices(cell))
    except csv.Error:
        # A truncated or malformed table cannot establish cell boundaries.
        return set()
    return prices


def _attached_prices(context: dict[str, Any]) -> set[str]:
    """Prices stated by the files bound to this running turn (core.chat_attachments.bound_to_turn)."""
    turn = str(context.get("attachment_turn_id") or "")
    session = str(context.get("session_id") or context.get("runtime_session_id") or "")
    rows = [item for item in context.get("external_evidence") or [] if isinstance(item, dict)]
    if not turn or not rows:
        return set()
    try:
        from core.chat_attachments import bound_to_turn
    except Exception:
        return set()
    stated: set[str] = set()
    for item in rows:
        if bound_to_turn(item, session_id=session, turn_id=turn):
            stated |= _file_prices(item)
    return stated


def _unstated_price(sentence: str, stated: set[str]) -> bool:
    for price in _PRICE_RE.finditer(sentence):
        if any(_amount(number.group(0)) not in stated for number in _AMOUNT_RE.finditer(price.group(0))):
            return True
    return False


# An alphanumeric model code ("V10", "MT055X", "BeFree2"): a price beside one is a claim about that model.
_MODEL_CODE_RE = re.compile(r"\b(?=[A-Za-z0-9-]*[A-Za-z])(?=[A-Za-z0-9-]*\d)[A-Za-z][A-Za-z0-9-]{1,11}\b")
_PRICE_CORE = r"[$£€¥₹]\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:[-–—]|to)\s?[$£€¥₹]?\s?\d[\d,]*(?:\.\d+)?)?"
# A price said as an aside the sentence stands without: "(from $200)", ", around $150,", "for about $90".
_PRICE_ASIDE_RE = re.compile(
    r"\s*\((?:[^()]*?)" + _PRICE_CORE + r"(?:[^()]*?)\)"
    r"|,\s*(?:for|at|from|around|about|roughly|under|over|starting\s+at|priced\s+at)\s+(?:about\s+|around\s+|roughly\s+|just\s+)?"
    + _PRICE_CORE + r"\s*,(?=\s)"
    r"|,?\s*(?:for|at|from|around|about|roughly|under|over|starting\s+at|priced\s+at)\s+(?:about\s+|around\s+|roughly\s+|just\s+)?"
    + _PRICE_CORE + r"(?=\s*[,.;!?)]|\s*$)",
    re.IGNORECASE,
)


def _priced_sentence_kept(sentence: str, stated: set[str], pages: str) -> str:
    """The sentence as sent: unchanged when every price in it is stated; without its unstated price asides when
    that leaves it whole (the tripod it names stays); "" when a price is its claim or it pins one on a model code the
    pages never name."""
    if not _PRICE_RE.search(sentence):
        return sentence
    page_words = pages.lower()
    for code in _MODEL_CODE_RE.findall(sentence):
        if code.lower() not in page_words and not code.isdigit():
            return ""
    if not _unstated_price(sentence, stated):
        return sentence
    trimmed = _PRICE_ASIDE_RE.sub(lambda m: "" if _unstated_price(m.group(0), stated) else m.group(0), sentence)
    trimmed = re.sub(r"\s+([,.;!?])", r"\1", trimmed).strip()
    if trimmed == sentence.strip() or _unstated_price(trimmed, stated) or len(trimmed.split()) < 4:
        return ""
    return trimmed


# An ask for something to buy or its price: there a product named beside the pages is a claim about the pages too.
_SHOPPING_ASK_RE = re.compile(
    r"\b(?:suggest|recommend\w*|best|buy|buying|which\s+\w+\s+should|cost|costs|price|prices|cheap\w*|budget|"
    r"worth\s+it)\b",
    re.IGNORECASE,
)
# A sentence that leans on a price said before it ("2. This price is based on the latest reviews").
_LEANS_ON_A_PRICE_RE = re.compile(
    r"^\W*(?:\d+[.)]\s*)?(?:this|that|these|those|the|said)\s+(?:price|prices|figure|figures|cost|costs|amount|"
    r"estimate|range|pricing)\b",
    re.IGNORECASE,
)
# A sentence whose subject is the thing the sentence before it named ("It's a bit more expensive, but ...").
_LEANS_ON_A_NAME_RE = re.compile(
    r"^\W*(?:\d+[.)]\s*)?(?:it|it's|it’s|its|this\s+one|that\s+one|this\s+model|that\s+model|this\s+tripod|"
    r"that\s+tripod|the\s+latter|the\s+former|they|they're|they’re|both)\b",
    re.IGNORECASE,
)
_LIST_MARKER_ONLY_RE = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s*$")


def _names_an_unfetched_model(sentence: str, pages: str) -> bool:
    """A full model code ("MT055XPRO3": two or more letters and digits) no fetched page names. Mac AQ row 12 on
    f7a80b44: "the **Manfrotto MT055XPRO3 Travel Light Carbon Tripod**" was on none of the pages read."""
    page_words = pages.lower()
    for code in _MODEL_CODE_RE.findall(sentence):
        letters = sum(ch.isalpha() for ch in code)
        digits = sum(ch.isdigit() for ch in code)
        if letters >= 2 and digits >= 2 and code.lower() not in page_words:
            return True
    return False


# A product named with its model number ("Gitzo Traveler 2", "Manfrotto Befree 190"), not a measure ("2.8 lb").
_NAMED_MODEL_RE = re.compile(
    r"\b((?:[A-Z][\w'’-]*\s+){0,3}[A-Z][\w'’-]*)\s+(\d{1,4}[A-Za-z]{0,3})\b(?![.,]\d)"
    r"(?!\s*(?:%|lbs?|kg|g|oz|mm|cm|in|inch(?:es)?|ft|x|×|mph|km|years?|months?|weeks?|days?|hours?|minutes?)\b)"
)
_NOT_A_MODEL_WORDS = frozenset(
    {
        "step", "steps", "option", "part", "day", "week", "chapter", "section", "top", "tip", "pick", "no", "number",
        "level", "page", "table", "list", "item", "version", "january", "february", "march", "april", "may", "june",
        "july", "august", "september", "october", "november", "december", "q", "phase", "round", "row", "rule",
    }
)


def _names_an_unnamed_model(sentence: str, pages: str) -> bool:
    """A product named with a model number no fetched page has. Mac AQ row 12 on ff3afc71: the reply named the
    "Gitzo Traveler 2" and the "Manfrotto Befree 190" while the pages had "Gitzo Traveler Series 1 Kit", "Manfrotto
    Befree" and "Befree GT XPRO", and no "190" anywhere. The name's last word with its number must be on a page."""
    folded = " ".join(pages.lower().split())
    for match in _NAMED_MODEL_RE.finditer(sentence):
        last = match.group(1).split()[-1].strip("*_").lower()
        number = match.group(2).lower()
        if last in _NOT_A_MODEL_WORDS or (number.isdigit() and len(number) == 4 and 1900 <= int(number) <= 2100):
            continue
        if f"{last} {number}" not in folded:
            return True
    return False


def _pages_block(source_context: dict[str, Any] | None, lead: str, *, picks_only: bool = False) -> str:
    """The pages this turn's web lookups read, in their own words (titles, addresses, product and price lines)."""
    context = source_context if isinstance(source_context, dict) else {}
    steps = []
    for line in str(context.get("_tool_loop_web_text") or "").splitlines():
        try:
            observation = json.loads(line)
        except ValueError:
            continue
        if isinstance(observation, dict) and observation.get("ok") is not False:
            steps.append({"tool_name": str(observation.get("intent") or ""), "ok": True, "observation": observation})
    from core.agent_runtime.research_tool_loop_facade import web_lookup_in_plain_words

    return web_lookup_in_plain_words(steps, lead=lead, picks_only=picks_only)


#: Shown when a shopping answer lost a name or a price at the edge: what the pages did say.
PAGES_SAY_TOO_LEAD = "Here is what the pages I read say, in their own words:"


def unfetched_prices_reply(text: str, source_context: dict[str, Any] | None, request: str = "") -> str:
    """`text` without the sentences that state a price no page the turn's web lookup fetched states.

    Mac recheck 2026-11-13 on f50e52eb (qwen3:8b, Web lookups on): web.search returned pages saying "from $20 to
    $600" for travel tripods, and the reply said "the Gitzo V10 (from $200)" and "most reliable travel tripods
    range $30–$600". Neither $200 nor $30 is on any page. A price reaches the reply only when a fetched page
    states it; the rest go, and one line says so. Only on a turn whose tool loop ran a web lookup.
    """
    try:
        context = source_context if isinstance(source_context, dict) else {}
        pages = str(context.get("_tool_loop_web_text") or "")
        if not pages.strip():
            return text
        stated = _stated_amounts(pages)
        # The person's own words and records are a source too: a figure they gave (and the turn's ask) is never
        # an unfetched price.
        stated |= _stated_amounts(request)
        try:
            from core.bootstrap_context import admitted_capsule_evidence_text

            stated |= _stated_amounts(admitted_capsule_evidence_text(context))
        except Exception:
            pass
        for item in context.get("conversation_history") or []:
            if isinstance(item, dict) and item.get("role") == "user":
                stated |= _stated_amounts(str(item.get("content") or ""))
        # The files the person attached to THIS turn are their words too: a price an attached
        # sheet states is never an unfetched price (measured 2026-12-03 on 0.8.0-beta: a correct
        # "$2.61 today" read from an attached fact sheet was cut because no web page stated it).
        # Two limits keep this from loosening the edge: only money the file writes AS money counts
        # (its "90%" never backs a "$90"), and only a file the store says is bound to this running
        # turn (a row carried in from an earlier turn by a resume or merged history is not).
        stated |= _attached_prices(context)
        shopping = bool(_SHOPPING_ASK_RE.search(str(request or "")))
        dropped = False
        names_dropped = False
        kept_lines: list[str] = []
        # After a sentence naming a product the pages don't have is dropped, the sentences that go on about "it" go
        # too, up to the next sentence that isn't about "it" (Mac AQ row 12 on b7a5266d: "It's highly recommended
        # for its stability ... It's a bit more expensive, but it's worth the investment" was left about nothing).
        leaning = False
        for line in str(text or "").split("\n"):
            priced = bool(_PRICE_RE.search(line))
            if not priced and not (shopping and (_MODEL_CODE_RE.search(line) or _NAMED_MODEL_RE.search(line))) and not (
                dropped and _LEANS_ON_A_PRICE_RE.search(line)
            ) and not (leaning and line.strip()):
                kept_lines.append(line)
                continue
            if priced and "|" in line:
                cells = line.split("|")
                blanked = ["—" if _PRICE_RE.search(cell) and _unstated_price(cell, stated) else cell for cell in cells]
                dropped = dropped or blanked != cells
                kept_lines.append("|".join(blanked))
                continue
            sentences = _SENTENCE_END_RE.split(line)
            kept = []
            for sentence in sentences:
                if leaning and _LEANS_ON_A_NAME_RE.search(sentence):
                    dropped = True
                    continue
                leaning = False
                said = _priced_sentence_kept(sentence, stated, pages)
                if said.strip() and shopping and (
                    _names_an_unfetched_model(said, pages) or _names_an_unnamed_model(said, pages)
                ):
                    said = ""
                    names_dropped = True
                    leaning = True
                if said.strip() and dropped and _LEANS_ON_A_PRICE_RE.search(said) and not _PRICE_RE.search(said):
                    said = ""
                if said != sentence:
                    dropped = True
                if said.strip():
                    kept.append(said)
            if not "".join(kept).strip():
                continue
            kept_lines.append(" ".join(kept))
        if not dropped:
            return text
        kept_lines = [line for line in kept_lines if not _LIST_MARKER_ONLY_RE.match(line)]
        body = re.sub(r"\n{3,}", "\n\n", "\n".join(kept_lines)).strip()
        had_notice = _LOOKUP_NOTICE_RE.search(body)
        if had_notice and not names_dropped and not shopping:
            return body
        notice = UNFETCHED_PRICES_NAMES_LINE if names_dropped else (had_notice.group(0) if had_notice else UNFETCHED_PRICES_LINE)
        body = re.sub(r"\n{3,}", "\n\n", _LOOKUP_NOTICE_RE.sub("", body)).strip()
        # On a shopping ask, what the pages did say goes with what was left out (Mac AQ row 12 on ff3afc71: the pages
        # had the Peak Design Travel Tripod "around $599" and the reply used none of it).
        # Only the pages' priced picks, and when the model's own product names went, the answer leads with them (Mac AQ
        # row 12 on b7a5266d: the block showed a guide's byline and FAQ, under two dangling "It's ..." sentences).
        said = _pages_block(context, PAGES_SAY_TOO_LEAD, picks_only=True) if shopping else ""
        parts = (said, body, notice) if names_dropped else (body, said, notice)
        return "\n\n".join(part for part in parts if part)
    except Exception:
        return text


_ASKS_TO_PROCEED_RE = re.compile(
    r"\b(?:please\s+confirm|confirm\s+(?:if|whether|that)\s+you(?:['’]d|\s+would)\s+like|shall\s+i\s+(?:proceed|go\s+ahead)"
    r"|should\s+i\s+(?:proceed|go\s+ahead)|(?:would|do)\s+you\s+(?:like|want)\s+me\s+to\s+(?:proceed|go\s+ahead))\b",
    re.IGNORECASE,
)
_OWN_COLLECTION_RE = re.compile(
    r"\bmy\s+(?P<name>[a-z][a-z'-]{2,24})\s+(?:items|inventory|stock|list|entries|records|rows|db|database|table)\b",
    re.IGNORECASE,
)


def _database_names() -> list[str]:
    try:
        from core.plugin_tools import plugin_scratch_dir

        root = plugin_scratch_dir("vool-database") / "databases"
        return sorted(path.stem for path in root.glob("*.sqlite") if path.is_file())[:12]
    except Exception:
        return []


def _no_tool_ran(source_context: dict[str, Any] | None) -> bool:
    try:
        from core.final_answer_authorship import _turn_executed_anything

        context = source_context if isinstance(source_context, dict) else {}
        return not _turn_executed_anything(str(context.get("turn_id") or ""), context)
    except Exception:
        return False


def missing_collection_reply(text: str, request: str, source_context: dict[str, Any] | None) -> str:
    """A reply that only asks leave to read a collection the person does not have, said plainly instead.

    Mac AQ row 3 on cbc915ec (qwen3:8b): "show my freezer items, the ones expiring last at the top", with no freezer
    database (chat cannot create one in 0.8), came back "Let me check your freezer items and sort them ... Please
    confirm if you'd like to proceed." with no tool run. Only a reply that asks to proceed, on a turn where nothing
    ran, about "my <name> items/list/db" when no database has that name.
    """
    try:
        body = str(text or "")
        if len(body) > 500 or not _ASKS_TO_PROCEED_RE.search(body):
            return text
        named = _OWN_COLLECTION_RE.search(str(request or ""))
        if named is None:
            return text
        name = named.group("name").lower()
        databases = _database_names()
        if any(name == db.lower() or name.rstrip("s") == db.lower().rstrip("s") for db in databases):
            return text
        if not _no_tool_ran(source_context):
            return text
        reply = f"There's no {name} database here, so I have nothing to show. I can't create or change a database from chat."
        if databases:
            reply += " Your databases: " + ", ".join(databases) + "."
        return reply
    except Exception:
        return text


_LOOKUP_NOTICE_RE = re.compile(r"The lookup I ran didn't confirm [^.]*?, so I've left out any [^.]*?\.")
PAGES_SAY_INSTEAD_LEAD = "Here is what the pages I found say, in their own words:"


def pages_instead_of_a_bare_notice(text: str, source_context: dict[str, Any] | None) -> str:
    """A reply that is nothing but the lookup notice, with the pages the lookup read in front of it.

    Mac AQ row 12 on 98b42315 (quiet machine, Web on): the whole reply was "The lookup I ran didn't confirm current
    ... figures, so I've left out any figure it didn't state." while the page read held the tripods and their
    weights. The notice is never the whole reply when pages were read: their titles, addresses and priced lines come
    first, in the pages' own words, and the notice stays under them."""
    try:
        if _LOOKUP_NOTICE_RE.sub("", str(text or "")).strip():
            return text
        pages = _pages_block(source_context, PAGES_SAY_INSTEAD_LEAD)
        return f"{pages}\n\n{str(text).strip()}" if pages else text
    except Exception:
        return text


def edge_reply(result: dict[str, Any], request: str, source_context: dict[str, Any] | None) -> dict[str, Any]:
    """The result with its reply read at the edge. Never raises; returns `result` itself when nothing changes."""
    try:
        response = str((result or {}).get("response") or "")
        if not response.strip():
            return result
        changed = web_off_prices_reply(response, request, source_context)
        changed = unfetched_prices_reply(changed, source_context, request)
        changed = missing_collection_reply(changed, request, source_context)
        changed = pages_instead_of_a_bare_notice(changed, source_context)
        if changed == response:
            return result
        return {**result, "response": changed}
    except Exception:
        return result


__all__ = [
    "UNFETCHED_PRICES_LINE",
    "UNFETCHED_PRICES_NAMES_LINE",
    "WEB_OFF_PRICES_LINE",
    "edge_reply",
    "missing_collection_reply",
    "pages_instead_of_a_bare_notice",
    "unfetched_prices_reply",
    "web_off_prices_reply",
]
