"""Words VOOL composed itself come back in the language the person asked in.

A fast path's reply, a lane's notice and the fallback after a failed synthesis are written by the runtime, in English.
Real app (main d2007c948, qwen3:8b, Dec 8): French, Spanish and Polish asks to an imported skill were answered 0 of 4
in their language; every English reply came from a fast-path template or the synthesis fallback. Each lane had its own
English, and only the memory lane had its lines in the catalogs (core.i18n.lane_receipts).

One mechanism for all of them, at the two places every composed reply passes (the fast-path result and the final chat
output): when the ask's own words place it in a language other than English and the reply reads as English, the model
that answers the turn rewrites the reply's wording in that language. The rewrite is kept only when nothing but the
wording changed: every number, date, path, address, quoted or code text and file name of the reply is in it unchanged,
it reads as the ask's language, and its length stays in proportion. Otherwise, and whenever no model answers, the reply
is served as it was. A translation request, a quoted subject and an explicit "answer in ..." keep their own rules.
"""
from __future__ import annotations

import re
from typing import Any

#: The bits of a reply that are data, not wording: they must come through a rewrite byte for byte.
_KEPT_RE = re.compile(
    r"`[^`\n]+`"                              # code spans
    r"|\"[^\"\n]{1,200}\"|“[^”\n]{1,200}”"     # quoted text
    r"|https?://\S+"                          # web addresses
    r"|(?:~|/)[^\s`\"'),;]+"                  # paths
    r"|\b[\w.-]+\.[A-Za-z0-9]{2,5}\b"         # file names
    r"|\d[\d.,:/-]*\d|\d",                    # numbers, dates, times, amounts
)
_SKIP_REASONS = frozenset({"translation_request", "quoted_subject"})


_ENGLISH_NAMES = {
    "ar": "Arabic", "de": "German", "es": "Spanish", "fr": "French", "he": "Hebrew", "hi": "Hindi", "it": "Italian",
    "ja": "Japanese", "ko": "Korean", "lt": "Lithuanian", "nl": "Dutch", "pl": "Polish", "pt": "Portuguese",
    "ru": "Russian", "tr": "Turkish", "uk": "Ukrainian", "vi": "Vietnamese", "zh-Hans": "Simplified Chinese",
}


def _language_name(locale: str) -> str:
    """How the rewrite prompt names the language: its English name, with its own name beside it when VOOL has one."""
    english = _ENGLISH_NAMES.get(locale, "")
    try:
        from core.i18n.locales import endonym_for

        own = str(endonym_for(locale) or "").strip()
    except Exception:
        own = ""
    if english and own and own.casefold() != english.casefold():
        return f"{english} ({own})"
    return english or own


def asked_language(user_text: str, source_context: dict[str, Any] | None = None) -> str:
    """The language the ask is written in when its words tell it and it is not English, else ""."""
    policy = dict((source_context or {}).get("response_language_policy") or {}) if isinstance(source_context, dict) else {}
    reason = str(policy.get("reason") or "")
    if reason in _SKIP_REASONS:
        return ""
    if reason == "explicit_output_request":
        expected = str(policy.get("expected_language") or "")
        return "" if expected in ("", "en", "none") else expected
    text = str(user_text or "")
    try:
        from core.i18n.message_language import message_language
        from core.response_language_policy import evidenced_input_language

        said = evidenced_input_language(text) or message_language(text)
    except Exception:
        return ""
    return "" if said in ("", "en") else said


def _reads_as(text: str) -> str:
    try:
        from core.i18n.message_language import message_language

        return message_language(text)
    except Exception:
        return ""


def kept_bits(text: str) -> list[str]:
    return [match.group(0) for match in _KEPT_RE.finditer(str(text or ""))]


def rewrite_keeps_the_data(original: str, rewritten: str, locale: str) -> bool:
    """Whether ``rewritten`` changed only the wording of ``original``: every data bit is in it unchanged, it reads as
    ``locale`` (not English), and its length stays in proportion."""
    source, target = str(original or ""), str(rewritten or "")
    if not target.strip():
        return False
    remaining = target
    for bit in kept_bits(source):
        at = remaining.find(bit)
        if at < 0:
            return False
        remaining = remaining[:at] + remaining[at + len(bit):]
    reads = _reads_as(target)
    if reads == "en" or (reads and reads != locale):
        return False
    return 0.4 <= len(target) / max(1, len(source)) <= 2.5


def in_the_asks_language(reply: str, user_text: str, *, source_context: dict[str, Any] | None = None) -> str:
    """``reply`` in the language the ask was written in, when VOOL composed it in English; else ``reply`` unchanged."""
    text = str(reply or "")
    if not text.strip():
        return text
    locale = asked_language(user_text, source_context)
    if not locale or _reads_as(text) != "en":
        return text
    name = _language_name(locale)
    if not name:
        return text
    try:
        from core.intent_arbiter import render_in_language

        rewritten = render_in_language(text, name, source_context=source_context)
    except Exception:
        return text
    if rewritten and rewrite_keeps_the_data(text, rewritten, locale):
        return rewritten
    return text


__all__ = ["asked_language", "in_the_asks_language", "kept_bits", "rewrite_keeps_the_data"]
