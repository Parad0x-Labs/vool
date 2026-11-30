"""Shared payload traversal and final, read-only verification of memory carriers.

The serialized writer row is the payload schema. Unknown fields are payload,
including nested keys; only explicitly named storage identities are excluded.
"""
from __future__ import annotations

import functools
import json
import logging
import os
import re
import unicodedata
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from core.memory.admission import _APOSTROPHES

_SEPARATORS = re.compile(r"[\s\-_]+")
_LOG = logging.getLogger(__name__)

# These identify an owner/row, rather than a remembered value. Do not replace
# this list with suffix rules: a future field named answer_id can carry prose.
ROW_IDENTITIES = frozenset({
    "record_id", "event_id", "event_sequence", "request_id", "session_id",
    "chat_id", "chat_scope", "origin_chat_id", "origin_session_id", "project_id",
    "origin_project_id", "agent_id", "node_id", "occurrence_id", "receipt_id",
    "source_id", "heuristic_id", "created_at", "updated_at", "recorded_at", "ts",
    "last_confirmed_at", "erased_at", "erasure_salt", "erasure_digest", "content_hash",
    "body_sha256", "lineage_request_id", "superseded_record_id", "source_occurrence_id",
    "turn_id", "parent_turn_id", "archive_id", "topic_id", "previous_version_id", "source_key", "review_key",
    "version_id", "payload_hash", "record_hash", "transcript_head_hash", "page_hash",
    "content_ref", "admission_id", "principal", "pin_id", "_erasure_rowid",
    # Bookkeeping: a page's byte size and task id, an admission's generation, a page's erased flag, a writer's
    # confidence. Measured on the 0.7.1 Mac smoke: a turn page of 114 bytes failed "Forget 14." as if it
    # still held the forgotten words.
    "bytes", "generation", "erased", "confidence", "task_id",
})
NODE_IDENTITIES = ROW_IDENTITIES | frozenset({
    "timestamp", "embedding", "linked_node_ids", "base_importance", "access_count",
    "last_access", "valid_from", "valid_to", "embedding_backend",
})
SOURCE_IDENTITIES = ROW_IDENTITIES | frozenset({"source_sequence", "statement_at", "event_at"})
RECEIPT_IDENTITIES = SOURCE_IDENTITIES | frozenset({
    "writer", "model", "cost_calls", "cost_tokens",
})


def payload_strings(value: Any) -> tuple[str, ...]:
    """Every decoded leaf and mapping key, rejecting opaque/unreadable shapes."""
    if value is None:
        return ()
    if isinstance(value, bytes):
        return (value.decode("utf-8", errors="strict"),)
    if isinstance(value, str):
        return (value,)
    if isinstance(value, Mapping):
        return tuple(part for key, item in value.items()
                     for part in (*payload_strings(key), *payload_strings(item)))
    if isinstance(value, (list, tuple)):
        return tuple(part for item in value for part in payload_strings(item))
    if isinstance(value, (int, float, bool)):
        return (str(value),)
    raise ValueError("memory carrier has an opaque payload")


_QUOTE_MARKS = str.maketrans({**dict.fromkeys(_APOSTROPHES, "'"), "\u201c": '"', "\u201d": '"'})


def fold_forget_text(text: Any) -> str:
    """Case folded, curly quotes written straight, every decimal digit written as an ASCII digit.

    A fullwidth "１２" or a "١٢" in another script is the number 12. Letters are not normalized
    beyond case: a decomposed and a composed spelling stay distinct entries (the exactness law in
    tests/test_memory_forget_resurrection_p0.py, test_collision_classes_prefix_suffix_unicode_casefold).
    """
    folded = str(text or "").casefold()
    if folded.isascii():
        return folded
    # A phone keyboard's curly quote is the same mark as a straight one: "Bob’s" is "Bob's".
    folded = folded.translate(_QUOTE_MARKS)
    return "".join(str(unicodedata.decimal(char)) if char.isdecimal() else char for char in folded)


def normalized_forget_text(text: Any) -> str:
    """Case, the script of a digit and separators (whitespace, hyphen, underscore) are not meaning:
    "thermal-pool" is "thermal pool"."""
    return " ".join(_SEPARATORS.split(fold_forget_text(text))).strip()


#: Characters that join two digit runs into one number: "3.12", "1,200", "12:30", "2026-10-12", "10/12".
_NUMBER_JOINTS = frozenset(".,:/-_")


@functools.lru_cache(maxsize=4096)
def _needle_pattern(needle: str) -> tuple[re.Pattern[str], bool, bool, bool]:
    normalized = normalized_forget_text(needle)
    parts = [re.escape(part) for part in normalized.split(" ") if part]
    pattern = re.compile(r"[\s\-_]+".join(parts)) if parts else re.compile(r"(?!)")
    numeric = any(char.isdecimal() for char in normalized)
    return (pattern, numeric, bool(normalized) and normalized[0].isdecimal(),
            bool(normalized) and normalized[-1].isdecimal())


#: Spellings of one character that a forget matches as that character, on both sides: a fullwidth form
#: (U+FF01..U+FF5E, "Ｈａｒｇｒｅａｖｅ", "ＺＸ－４４１０") is its ASCII character; the hyphen (U+2010),
#: non-breaking hyphen (U+2011), figure dash (U+2012), en dash (U+2013), minus sign (U+2212) and small
#: hyphen-minus (U+FE63) are "-"; the invisible soft hyphen (U+00AD), zero-width space (U+200B),
#: zero-width joiner (U+200D), word joiner (U+2060) and zero-width no-break space (U+FEFF) are no
#: character ("Harg\u200breave" shows as "Hargreave"). Every other character maps to itself, one for one,
#: so a span found in the folded text could map back to the original. The em dash is
#: punctuation between words, not a hyphen, and is not folded; letters are not normalized beyond this
#: (the exactness law in `fold_forget_text`).
_SPELLING_FOLD = {
    **{code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F)},
    **dict.fromkeys((0x2010, 0x2011, 0x2012, 0x2013, 0x2212, 0xFE63), ord("-")),
    **dict.fromkeys((0x00AD, 0x200B, 0x200D, 0x2060, 0xFEFF), None),
}

#: The first fold: `_SPELLING_FOLD` without the zero-width characters and U+FE63, which were added later.
#: Folded away, those join two digit runs into one number ("3\u200b12" is "312") or make a number joint
#: ("10\ufe6312" is "10-12"), so the full fold alone would lose matches the first fold has. Both are
#: tried, the first one first: each fold only adds matches.
_LATER_FOLD_CODES = frozenset({0xFE63, 0x200B, 0x200D, 0x2060, 0xFEFF})
_FIRST_FOLD = {code: to for code, to in _SPELLING_FOLD.items() if code not in _LATER_FOLD_CODES}


def _fold_class(table: Mapping[int, int | None], *, removed: bool = False) -> re.Pattern[str]:
    """A character class of the characters ``table`` changes (only those it removes, with ``removed``)."""
    codes = sorted(code for code, to in table.items() if not removed or to is None)
    return re.compile("[" + "".join(re.escape(chr(code)) for code in codes) + "]")


#: Any character `_SPELLING_FOLD` changes. A text without one is its own fold: the cheap test that keeps a
#: long non-ASCII text (accents, CJK) from being translated character by character for every forgotten word.
_SPELLING_FOLD_CHARS = _fold_class(_SPELLING_FOLD)
_FIRST_FOLD_CHARS = _fold_class(_FIRST_FOLD)
#: The characters only the full fold changes, each with its replacement: the full fold is the first fold
#: with these replaced (none is a character the first fold writes, and each maps to at most one
#: character), which `str.replace` does without the per-character cost of `str.translate`.
_LATER_FOLD = tuple((chr(code), "" if _SPELLING_FOLD[code] is None else chr(_SPELLING_FOLD[code]))
                    for code in sorted(_LATER_FOLD_CODES))
#: The folds in the order they are tried, each with the class of the characters it removes.
_SPELLING_FOLDS = (
    (_FIRST_FOLD, _fold_class(_FIRST_FOLD, removed=True)),
    (_SPELLING_FOLD, _fold_class(_SPELLING_FOLD, removed=True)),
)


def _spelling_forms(text: str) -> tuple[str, str]:
    """``text`` in `_FIRST_FOLD` and in `_SPELLING_FOLD` form (a text with no character a fold changes is
    returned as it is)."""
    if text.isascii() or _SPELLING_FOLD_CHARS.search(text) is None:
        return text, text
    later = [(char, to) for char, to in _LATER_FOLD if char in text]
    if not later:
        full = text.translate(_FIRST_FOLD)
        return full, full
    first = text.translate(_FIRST_FOLD) if _FIRST_FOLD_CHARS.search(text) is not None else text
    full = first
    for char, to in later:
        full = full.replace(char, to)
    return first, full


def _spelling_passes(text: str, needle: str) -> list[tuple[int, str, str]]:
    """The folded (fold index, text, needle) pairs to try after the text as written: each only when it
    differs from the pair tried before it."""
    passes: list[tuple[int, str, str]] = []
    previous = (text, needle)
    for index, form in enumerate(zip(_spelling_forms(text), _spelling_forms(needle), strict=True)):
        if form != previous:
            passes.append((index, *form))
            previous = form
    return passes


def _needle_found(text: str, needle: str) -> bool:
    """Whether ``needle`` stands in the already folded ``text`` by the forget law (`forget_needle_in`)."""
    pattern, numeric, digit_first, digit_last = _needle_pattern(needle)
    match = pattern.search(text)
    if not numeric:
        while match is not None:
            if _own_word(text, *match.span()):
                return True
            match = pattern.search(text, match.start() + 1)
        return False
    while match is not None:
        start, end = match.span()
        if _own_number(text, start, end, digit_first, digit_last):
            return True
        match = pattern.search(text, start + 1)
    return False


#: A whitespace run. VOOL's input normalizer (`core.input_normalizer._join_tokens`) rejoins a request
#: with English spacing: every character that is neither a word character nor whitespace is its own
#: token and the rejoin puts a space before it, after it, or both. The normalized request is what the run history records (a checkpoint's ``request_text``, the
#: "Received request: ..." session event), so a word typed as "Sea​Lark", "pa$$word" or "R&D"
#: is kept there as "Sea ​ Lark", "pa $ $ word" or "R & D".
_SPACE_RUN_RE = re.compile(r"(\s+)")
#: A character the full fold removes, beside whitespace: the one way the re-spacing parts a word whose
#: needle has no punctuation ("Sea ​ Lark" for "SeaLark").
_INVISIBLE_BESIDE_SPACE_RE = re.compile(r"\s[­​‍⁠﻿]|[­​‍⁠﻿]\s")
_PUNCTUATION_RE = re.compile(r"[^\w\s]")


def _respaced_form(text: str) -> str:
    """``text`` with the input normalizer's spacing taken back, then in the full fold. The spacing goes
    first: the fold removes the soft hyphen and the zero-width characters the spaces stand beside."""
    return _spelling_forms(_without_set_apart_spacing(text))[1]


def _without_set_apart_spacing(text: str) -> str:
    """``text`` without any whitespace run that touches a set-apart character. Done in plain code over
    the space runs: a pattern with a space run on either side of the character was retried from every
    space, so a long space run took seconds (CodeQL py/polynomial-redos)."""
    chunks = _SPACE_RUN_RE.split(text)
    kept: list[str] = []
    for index, chunk in enumerate(chunks):
        if index % 2:
            before, after = chunks[index - 1], chunks[index + 1]
            if (before and _PUNCTUATION_RE.match(before[-1])) or (after and _PUNCTUATION_RE.match(after[0])):
                continue
        kept.append(chunk)
    return "".join(kept)


@functools.lru_cache(maxsize=4096)
def _needle_has_punctuation(needle: str) -> bool:
    return _PUNCTUATION_RE.search(normalized_forget_text(needle)) is not None


def _respaced_needle_found(text: str, needle: str) -> bool:
    """Whether ``needle`` stands in ``text`` once the input normalizer's re-spacing is taken back on both
    sides. Tried last, and only where the re-spacing can part the needle: the needle holds a set-apart
    character, or the text holds an invisible one beside a space. A needle of letters, digits and
    separators never spans a visible punctuation mark, so moving the spaces around one adds no match."""
    if not (_needle_has_punctuation(needle)
            or (not text.isascii() and _INVISIBLE_BESIDE_SPACE_RE.search(text) is not None)):
        return False
    return _needle_found(_respaced_form(text), _respaced_form(needle))


def forget_needle_in(hay: Any, needle: str) -> bool:
    """Whether a forget needle occurs in a text.

    Both sides are compared in ``normalized_forget_text`` form; ``hay`` may be given raw or already
    normalized (raw keeps the punctuation the number rule below reads). A needle without digits is a
    plain substring, as it always was. A needle with digits names a number or a code, and is only that
    number where it stands as its own:

    * the run of letters and digits it sits in may not hold other digits: "forget 12" erases
      "gate code 12", "12kg" and "B12", never "room 312", "1234" or a hex id such as "a12f9c";
    * a digit at the needle's edge may not continue the number across one of ``. , : / - _`` followed
      by a digit: "12" is not erased from "3.12", "12.5", "12:30", "2026-10-12" or "10/12", and "200"
      is not erased from "1,200". A sentence's full stop or comma ("is 12. Then", "12, and") is not
      followed by a digit and does not protect the number.

    Measured 2026-10-14: "forget 12" also erased "the meeting is in room 312".

    A text or a needle written in another spelling of the same characters (`_SPELLING_FOLD`: fullwidth
    ASCII, a hyphen or dash variant, a soft hyphen or zero-width character) is also compared folded, in the
    first fold and then the full one. The folds only add matches: a text that matched as written, or in
    the first fold, still matches, and plain ASCII on both sides is compared exactly as before.

    Last, both sides are compared with the input normalizer's re-spacing taken back
    (`_respaced_needle_found`): the run history keeps the normalized request, which sets every
    punctuation mark and invisible character apart with spaces ("Sea ​ Lark", "pa $ $ word"), so a
    forget of the word as typed must find it there too (measured 2026-11-12 on a served build: after
    "Forget SeaLark" applied, a checkpoint and a session event still held "Sea ​ Lark").
    """
    needle = str(needle or "")
    if needle.startswith("fk1:") or (isinstance(hay, str) and hay.startswith("fk1:")):
        from core.memory.forget_marks import is_forget_mark, mark_in_text, text_in_mark

        if is_forget_mark(needle):
            # The forget list keeps fingerprints of the words, never the words (core.memory.forget_marks).
            return hay == needle if is_forget_mark(hay) else mark_in_text(hay, needle)
        if is_forget_mark(hay):
            return text_in_mark(hay, needle)
    text = fold_forget_text(hay)
    if _needle_found(text, needle):
        return True
    if any(_needle_found(folded_text, folded_needle)
           for _, folded_text, folded_needle in _spelling_passes(text, needle)):
        return True
    return _respaced_needle_found(text, needle)


#: A needle's last word this long may go on as a longer form of itself ("tent" in "tents", "dviratis" never needs it).
_WORD_ENDING_MAY_GROW = 4


def _own_word(text: str, start: int, end: int) -> bool:
    """`forget_needle_in`'s word rule for one match at ``text[start:end]`` (folded text): a needle of words starts where
    a word starts, and ends where a word ends unless its last word is long enough to take an ending. Tracker row 103:
    a plain substring let a short forget erase unrelated rows ("forget cat" took "my category is ...", "forget art"
    took "the party is on Friday")."""
    if start > 0 and text[start - 1].isalnum() and text[start].isalnum():
        return False
    if end < len(text) and text[end].isalnum() and text[end - 1].isalnum():
        tail = text[:end].rsplit(maxsplit=1)[-1] if text[:end].split() else ""
        last = "".join(ch for ch in tail if ch.isalnum())
        return len(last) >= _WORD_ENDING_MAY_GROW
    return True


def _own_number(text: str, start: int, end: int, digit_first: bool, digit_last: bool) -> bool:
    """`forget_needle_in`'s number rule for one match at ``text[start:end]`` (folded text)."""
    left = start
    while left > 0 and text[left - 1].isalnum():
        left -= 1
    right = end
    while right < len(text) and text[right].isalnum():
        right += 1
    own = not any(char.isdecimal() for char in text[left:start] + text[end:right])
    if own and digit_first and start >= 2 and text[start - 1] in _NUMBER_JOINTS and text[start - 2].isdecimal():
        own = False
    if own and digit_last and end + 1 < len(text) and text[end] in _NUMBER_JOINTS and text[end + 1].isdecimal():
        own = False
    return own


def text_carries(text: Any, token: str) -> bool:
    """The one forget-law carry test for a single text."""
    return forget_needle_in(text, token)


def carries(value: Any, token: str) -> bool:
    needle = normalized_forget_text(token)
    # Inspect the whole shape even after finding a match: malformed later
    # fields are still an unverified carrier, not an ignorable parse error.
    parts = payload_strings(value)
    return bool(needle) and any(forget_needle_in(part, needle) for part in parts)


#: A value the runtime made, never the user's words: a timestamp, a digest, a prefixed hex id ("req:http:<hex>"), a
#: uuid, a number.
_RUNTIME_MADE_RE = re.compile(
    r"\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?"
    r"|(?:[a-z0-9]+[-_:])*(?:[0-9a-f]{16,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})"
    r"|-?\d+(?:\.\d+)?"
)


#: The memory mirror's own marks on a line: "- [2026-10-14] " in front, "<!--mem:memory-...-->" behind.
_MIRROR_STAMPS_RE = re.compile(r"^\s*-\s*\[\d{4}-\d{2}-\d{2}\]\s*|<!--\s*mem:[A-Za-z0-9_.:-]+\s*-->\s*$")


def _without_nested_identities(value: Any, structural: frozenset[str], own: frozenset[str] = frozenset()) -> Any:
    """Nested copies of a row identity (``provenance.recorded_at``, ``provenance.content_hash``) are the
    runtime's own bookkeeping, like the top-level ones. Dropped only when the value has the runtime's shape or
    repeats one of the row's own identities (``own``), so a nested field that happens to share an identity's name
    but holds words still answers to a forget (measured 2026-10-14: "forget 14" matched every row recorded on the
    14th and then refused its own rewrite)."""
    if isinstance(value, Mapping):
        return {key: _without_nested_identities(item, structural, own) for key, item in value.items()
                if not (key in structural and (item is None or isinstance(item, (int, float))
                                               or (isinstance(item, str) and (
                                                   item in own or _RUNTIME_MADE_RE.fullmatch(item)))))}
    if isinstance(value, list):
        return [_without_nested_identities(item, structural, own) for item in value]
    return value


def _own_identities(row: Any, structural: frozenset[str]) -> frozenset[str]:
    """The identity values a row states at its top level ("session_id": "chat-5906"). A nested field of the same
    kind holding one of them is the row naming itself, not words: measured 2026-10-20, in a chat named
    "chat-5906", "Forget 5906." erased "my phone number is 555-5906." through provenance.origin_chat_id."""
    if not isinstance(row, Mapping):
        return frozenset()
    return frozenset(item for key, item in row.items() if key in structural and isinstance(item, str) and item)


def memory_words(value: Any) -> Any:
    """A payload as it is checked against a forget: its row ids and stamps, at any depth, left out."""
    return _without_nested_identities(value, ROW_IDENTITIES, _own_identities(value, ROW_IDENTITIES))


def row_payload(
    row: Mapping[str, Any] | Any, *, structural_fields: Sequence[str] = (),
    json_fields: Sequence[str] = (),
) -> dict[str, Any]:
    structural = frozenset(structural_fields)
    structured = frozenset(json_fields)
    own = _own_identities(dict(row), structural)
    payload = {}
    for key, value in dict(row).items():
        if key in structural:
            continue
        if key in structured or key.endswith("_json"):
            if value is not None and isinstance(value, (str, bytes, bytearray)):
                value = json.loads(value)
        payload[key] = _without_nested_identities(value, structural, own) if structural else value
    return _without_derived_keywords(payload)


def _without_derived_keywords(payload: dict[str, Any]) -> dict[str, Any]:
    """A row's keyword index, less the keywords its own text already holds.

    The index is cut from the text at punctuation ("my step goal is 1,200" is indexed as "step", "goal",
    "200"), so a keyword alone can look like a number the text never says: "forget 200" erased the
    remembered "1,200" through it. A keyword inside the row's text adds no words the text lacks; the text
    answers for it. A keyword the text does not hold still answers to a forget.
    """
    keywords = payload.get("keywords")
    if not isinstance(keywords, list) or not keywords:
        return payload
    text = " ".join(fold_forget_text(value) for key, value in payload.items()
                    if key != "keywords" and isinstance(value, str))
    kept = [keyword for keyword in keywords
            if not (isinstance(keyword, str) and keyword.strip() and fold_forget_text(keyword) in text)]
    return {**payload, "keywords": kept}


def payload_columns(schema: Sequence[Any], *, structural_fields: Sequence[str] = ()) -> list[str]:
    """Derive the closed payload field set from the current writer schema."""
    excluded = frozenset(structural_fields)
    return [str(column[1]) for column in schema if str(column[1]) not in excluded]


def schema_json_fields(schema: Sequence[Any]) -> tuple[str, ...]:
    return tuple(str(column[1]) for column in schema
                 if "JSON" in str(column[2]).upper() or str(column[1]).endswith("_json"))


def session_metadata_carriers() -> tuple[Path, ...]:
    """The metadata writer's document and every recovery/staging copy of it.

    This is deliberately a filename-family inventory, not a list of known
    suffixes: a writer adding another backup or temporary suffix adds a
    carrier to both the sweep and its final verification automatically.
    """
    from core.memory.files import chat_session_meta_path

    path = chat_session_meta_path()
    try:
        copies = sorted(item for item in path.parent.iterdir()
                        if item.name.startswith(path.name + "."))
    except FileNotFoundError:
        copies = []
    return (path, *copies)


def _read_session_metadata(path: Path) -> dict[str, dict[str, Any]]:
    """Decode the complete writer document without dropping unknown fields."""
    try:
        payload = json.loads(path.read_text(encoding="utf-8") or "{}")
    except FileNotFoundError:
        return {}
    if not isinstance(payload, dict) or any(not isinstance(row, dict) for row in payload.values()):
        raise ValueError("session metadata has an invalid owner or payload shape")
    return payload


def read_session_metadata(path: Path) -> dict[str, dict[str, Any]]:
    """Public metadata reads withhold withdrawn and pending rows."""
    from core.memory.revocation import _carrier_authority_home, authorize_payload

    return {chat: row for chat, row in _read_session_metadata(path).items()
            if authorize_payload(row, chat, _carrier_authority_home(path))}


def session_metadata_payload(row: Mapping[str, Any]) -> dict[str, Any]:
    """All fields actually emitted by any metadata writer are carriers.

    Only the outer document key identifies the owning chat. Names such as
    ``project_id`` inside its row can still carry a user-provided value.
    """
    return dict(row)


def prune_payload(value: Any, token: str) -> Any:
    """Remove matching leaves/keys while preserving unrelated nested values."""
    if isinstance(value, Mapping):
        return {key: prune_payload(item, token) for key, item in value.items()
                if not carries(key, token)
                and (isinstance(item, (Mapping, list, tuple)) or not carries(item, token))}
    if isinstance(value, (list, tuple)):
        return [prune_payload(item, token) for item in value
                if isinstance(item, (Mapping, list, tuple)) or not carries(item, token)]
    return None if carries(value, token) else value


def _quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _derivative_tables(tables: Sequence[str]) -> set[str]:
    """The database carrier inventory shared by erasure and final verification."""
    # chat_import_messages: the inert history of chats brought in from other apps
    # (core.chat_import.store). It is no memory, but a forget in that chat must reach it.
    return ({"learning_shards", "local_tasks", "response_feedback", "context_capsule_versions",
             "chat_import_messages", "chat_import_chats"}
            | {name for name in tables if name.startswith("dialogue_")
               or any(part in name for part in ("packet", "cache", "snapshot"))}) & set(tables)


def _derivative_scope(schema: Sequence[Any], chat_id: str) -> tuple[str | None, str, tuple[str, ...]]:
    names = {str(column[1]) for column in schema}
    scope = next((name for name in ("session_id", "chat_id", "origin_session_id", "chat_scope")
                  if name in names), None)
    suffix = (f" WHERE {_quoted(scope)} = ? OR {_quoted(scope)} IS NULL OR {_quoted(scope)} = ''"
              if scope else "")
    return scope, suffix, (chat_id,) if scope else ()


def _derivative_payload(row: Any, schema: Sequence[Any]) -> dict[str, Any]:
    structured = [str(column[1]) for column in schema if "JSON" in str(column[2]).upper()]
    if any(isinstance(value, (bytes, bytearray, memoryview)) and value
           for column, value in dict(row).items() if column not in structured):
        raise ValueError("derivative payload has an opaque representation")
    return row_payload(row, structural_fields=ROW_IDENTITIES, json_fields=structured)


def _scope(row: Mapping[str, Any]) -> str:
    return str(row.get("origin_chat_id") or row.get("session_id") or row.get("chat_id")
               or row.get("chat_scope") or row.get("origin_session_id") or "")


def verify_forget_stores(
    chat_id: str, token: str, *, owner_memories: Mapping[str, Any], erasures: dict[str, Any],
) -> None:
    """Re-read every carrier after the last sweep; never repair a late copy.

    Caller holds the common writer fence until the operation is completed.
    Each failed/unreadable carrier remains named incomplete in ``erasures``.
    """
    from core.memory.entries import _load_erasure_rows, _record_erasure_store
    from core.memory.files import (
        conversation_log_path,
        memory_entries_path,
        memory_path,
        operator_dense_profile_path,
        session_summaries_path,
        user_heuristics_path,
    )

    def verify(name: str, reader: Any) -> None:
        try:
            retained = bool(reader())
            if retained:
                _LOG.warning("forget: %s still holds the forgotten words", name)
            _record_erasure_store(erasures, name, "incomplete" if retained else "verified")
        except Exception as exc:
            _LOG.warning("forget: %s could not be verified: %s", name, type(exc).__name__)
            _record_erasure_store(erasures, name, "incomplete")

    from core.chat_import.workspace_transfer import retains_forgotten_artifacts

    verify("imported_working_state", lambda: retains_forgotten_artifacts(chat_id, token))

    def file_rows(path: Path) -> bool:
        rows = _load_erasure_rows(path)
        return any(carries(row_payload(row, structural_fields=ROW_IDENTITIES), token)
                   for row in rows if _scope(row) in {"", chat_id})

    for name, path in (
        ("structured_entries", memory_entries_path()),
        ("structured_summaries", session_summaries_path()),
        ("session_summaries", session_summaries_path()),
        ("conversation_log", conversation_log_path()),
        ("user_heuristics", user_heuristics_path()),
    ):
        verify(name, lambda path=path: file_rows(path))

    def text_file(path: Path, *, structured: bool = False) -> bool:
        try:
            value = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return False
        return carries(json.loads(value) if structured else value, token)

    def mirror() -> bool:
        from core.memory.entries import _text_is_erased, sanitize_fact

        # A foreign chat's bound mirror line is not this operation's copy.
        owners = {str(row.get("record_id") or ""): _scope(row)
                  for row in _load_erasure_rows(memory_entries_path())}
        try:
            lines = memory_path().read_text(encoding="utf-8").splitlines()
        except FileNotFoundError:
            return False
        for line in lines:
            # The line's words: its day stamp and its record marker are the writer's own.
            if not carries(_MIRROR_STAMPS_RE.sub(" ", line), token):
                continue
            match = re.search(r"<!--\s*mem:([A-Za-z0-9_.:-]+)\s*-->\s*$", line)
            if match and owners.get(match.group(1), "") not in {"", chat_id}:
                continue
            if not match:
                # The writer preserves unrelated manual lines by exact
                # erasure identity. Verify that same payload and identity;
                # a substring of a different fact is not the erased row.
                text = re.sub(r"^\s*-\s*(?:\[\d{4}-\d{2}-\d{2}\]\s*)?", "", line)
                if not _text_is_erased(sanitize_fact(text)):
                    continue
            return True
        return False

    verify("memory_mirror", mirror)
    verify("operator_dense_profile", lambda: text_file(operator_dense_profile_path(), structured=True))

    def session_metadata() -> bool:
        return any(carries(session_metadata_payload(_read_session_metadata(path).get(chat_id, {})), token)
                   for path in session_metadata_carriers())

    verify("chat_session_metadata", session_metadata)

    from core.vool_memory import _node_forget_payload, _node_matches_session, _row_to_node

    for owner, memory in owner_memories.items():
        prefix = owner + "_"

        def semantic(mem: Any = memory) -> bool:
            rows = mem._conn.execute("SELECT * FROM memory_nodes WHERE agent_id = ?", (mem.agent_id,)).fetchall()
            json_fields = schema_json_fields(mem._conn.execute("PRAGMA table_info(memory_nodes)").fetchall())
            return any(_node_matches_session(_row_to_node(row), chat_id)
                       and carries(_node_forget_payload(row, json_fields=json_fields), token) for row in rows)

        verify(prefix + "semantic_nodes", semantic)

        def sources(mem: Any = memory) -> bool:
            rows = mem._conn.execute(
                "SELECT * FROM source_occurrences WHERE agent_id = ? AND chat_scope = ?",
                (mem.agent_id, chat_id),
            ).fetchall()
            json_fields = schema_json_fields(mem._conn.execute("PRAGMA table_info(source_occurrences)").fetchall())
            return any(carries(row_payload(row, structural_fields=SOURCE_IDENTITIES, json_fields=json_fields), token) for row in rows)

        verify(prefix + "source_occurrences", sources)

        def receipts(mem: Any = memory) -> bool:
            from core.memory_receipts import receipt_payload_for_erasure

            if not mem._conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'memory_receipts'").fetchone():
                return False
            rows = mem._conn.execute(
                "SELECT * FROM memory_receipts WHERE agent_id = ? AND chat_scope = ?", (mem.agent_id, chat_id),
            ).fetchall()
            json_fields = schema_json_fields(mem._conn.execute("PRAGMA table_info(memory_receipts)").fetchall())
            for row in rows:
                source = mem._conn.execute(
                    "SELECT body FROM source_occurrences WHERE occurrence_id = ? AND agent_id = ?",
                    (row["occurrence_id"], mem.agent_id),
                ).fetchone()
                if carries(receipt_payload_for_erasure(row, source_body=source[0] if source else None,
                                                      json_fields=json_fields), token):
                    return True
            return False

        verify(prefix + "memory_receipts", receipts)

        def nodes_index(mem: Any = memory) -> bool:
            rows = mem._conn.execute(
                "SELECT f.content AS indexed_content, f.keywords AS indexed_keywords, n.* "
                "FROM memory_fts f LEFT JOIN memory_nodes n ON n.node_id = f.node_id WHERE f.agent_id = ?",
                (mem.agent_id,),
            ).fetchall()
            return any(carries([row["indexed_content"], row["indexed_keywords"]], token)
                       and (row["node_id"] is None or _node_matches_session(_row_to_node(row), chat_id)) for row in rows)

        verify(prefix + "memory_fts", nodes_index)

        def source_index(mem: Any = memory) -> bool:
            rows = mem._conn.execute(
                "SELECT f.body, o.chat_scope FROM source_fts f LEFT JOIN source_occurrences o "
                "ON o.occurrence_id = f.occurrence_id WHERE o.chat_scope = ? OR o.occurrence_id IS NULL",
                (chat_id,),
            ).fetchall()
            return any(carries(row["body"], token) for row in rows)

        verify(prefix + "source_fts", source_index)

        def vectors(mem: Any = memory) -> bool:
            return mem._conn.execute(
                "SELECT 1 FROM source_embeddings e LEFT JOIN source_occurrences o "
                "ON o.occurrence_id = e.occurrence_id WHERE e.agent_id = ? AND "
                "(o.occurrence_id IS NULL OR (o.chat_scope = ? AND "
                "(o.body = '' OR e.body_sha256 != o.body_sha256))) LIMIT 1",
                (mem.agent_id, chat_id),
            ).fetchone() is not None

        verify(prefix + "source_embeddings", vectors)
        verify(prefix + "memory_blocks", lambda mem=memory: any(
            carries(row_payload(row, structural_fields=ROW_IDENTITIES), token)
            for row in mem._conn.execute("SELECT * FROM memory_blocks WHERE agent_id = ?", (mem.agent_id,)).fetchall()
        ))

    from storage.db import get_connection

    conn = None
    try:
        conn = get_connection()
        tables = {str(row[0]) for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        for table in sorted(_derivative_tables(tables)):
            def sql_rows(table: str = table) -> bool:
                schema = conn.execute(f"PRAGMA table_info({_quoted(table)})").fetchall()
                _scope_column, suffix, params = _derivative_scope(schema, chat_id)
                rows = conn.execute(f"SELECT * FROM {_quoted(table)}{suffix}", params).fetchall()
                payloads = [_derivative_payload(row, schema) for row in rows]
                return any(carries(payload, token) for payload in payloads)

            verify(table, sql_rows)
        _verify_pages(conn, tables, chat_id, token, verify)
        from core.memory.run_history import verify_run_history

        verify_run_history(conn, tables, chat_id, token, verify)

        # The swarm learning dataset is a retained store in the same database:
        # its full serialized payload answers to this operation like every
        # other carrier, by the same owned-scope discipline its erasure uses.
        from storage.swarm_memory import _sniffed_retained_copies

        verify("swarm_sniffed_context", lambda: _sniffed_retained_copies(token, chat_id))
    except Exception:
        _record_erasure_store(erasures, "final_derivative_verification", "incomplete")
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                _record_erasure_store(erasures, "final_derivative_connection", "incomplete")

    from core.evidence_kernel.receipts import _ledger_dir, _receipt_payload_for_erasure, _sha256

    def ledgers() -> bool:
        root = _ledger_dir()
        try:
            kinds = list(root.iterdir())
        except FileNotFoundError:
            return False
        return any(carries(_receipt_payload_for_erasure(row), token)
                   for kind in kinds if kind.is_dir()
                   for row in _load_erasure_rows(kind / (_sha256(chat_id)[:24] + ".jsonl")))

    verify("packet_receipt_ledgers", ledgers)

    def chat_documents() -> bool:
        from core.chat_attachments import documents_still_carrying

        return documents_still_carrying(session_id=chat_id, carries=lambda words: carries(words, token))

    if chat_id:
        verify("chat_documents", chat_documents)
    from core.runtime_paths import data_path

    roots = [("bootstrap_snapshots", data_path("bootstrap")), ("relay_mirror_snapshots", Path("relay_mirror"))]
    configured = str(os.environ.get("VOOL_MIRROR_DATA_DIR") or "").strip()
    if configured:
        roots.append(("configured_mirror_snapshots", Path(configured)))
    for name, root in roots:
        def snapshots(root: Path = root) -> bool:
            try:
                paths = list(root.iterdir())
            except FileNotFoundError:
                return False
            return any(carries(json.loads(path.read_text(encoding="utf-8")), token)
                       for path in paths if path.suffix.lower() == ".json")

        verify(name, snapshots)


def _verify_pages(conn: Any, tables: set[str], chat_id: str, token: str, verify: Any) -> None:
    from storage.cas import get_bytes

    if "context_pages" not in tables:
        return

    def pages() -> bool:
        owned = "session_id = ?"
        params = [chat_id]
        if "turn_context_admissions" in tables:
            from core.turn_context import CHAT_PAGE_ADMISSIONS

            owned += " OR page_hash IN (" + CHAT_PAGE_ADMISSIONS + ")"
            params += [chat_id, chat_id]
        rows = conn.execute(
            "SELECT * FROM context_pages WHERE kind = 'turn_context' AND source = 'turn-context:chat_exchange' "
            "AND (" + owned + ")", params,
        ).fetchall()
        for row in rows:
            if carries(row_payload(row, structural_fields=ROW_IDENTITIES), token):
                return True
            ref = str(row["content_ref"] or "")
            data = get_bytes(ref) if ref else None
            if ref and data is None and not row["erased"]:
                raise ValueError("context content is unavailable for verification")
            if data is not None and carries(data, token):
                return True
        if "turn_context_admissions" in tables:
            rows = conn.execute(
                "SELECT * FROM turn_context_admissions WHERE session_id = ? AND source_kind = 'chat_exchange'", (chat_id,),
            ).fetchall()
            if any(carries(row_payload(row, structural_fields=ROW_IDENTITIES), token) for row in rows):
                return True
        return False

    verify("context_pages", pages)
