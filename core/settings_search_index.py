"""What each Settings panel shows inside it, for the Settings search.

A row of the Settings model names its own label, help and keywords, but a panel ("Use VOOL from my
phone", "Before files go to cloud", "Your keys") draws dozens of further choices from script: radio
buttons, switches, tabs, menus. Those labels exist only as catalog keys inside the script that draws
them, so a search for a choice inside a panel found nothing.

This module reads the page's own script once, follows each panel from its entry in ``renderWidget``
through every top-level function it calls (and through the fragment that registers the window
object it mounts), and collects the catalog keys used along the way. The page turns those keys into
text in the reader's language, so the index follows the page as labels are added or renamed. Only
short, label-like messages are kept: sentences of help and error text would make every word match.
"""
from __future__ import annotations

import re
from functools import cache

_DECLARATION = re.compile(r"(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(")
_CALL = re.compile(r"(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(")
_LITERAL = re.compile(r"'([a-z][a-z0-9_]*(?:\.[A-Za-z0-9_-]+)+)'|\"([a-z][a-z0-9_]*(?:\.[A-Za-z0-9_-]+)+)\"")
#: ``tr('folder')`` in a fragment whose ``tr`` reads ``VOOLT('disclosure.'+key)``.
_PREFIXED_LOOKUP = re.compile(r"VOOLT\??\.?\(\s*['\"]([a-z][a-z0-9_]*\.)['\"]\s*\+\s*[A-Za-z_$][\w$]*")
_SHORT_CALL = re.compile(r"(?<![\w$.])(?:tr|t)\(\s*'([a-z][a-z0-9_]*)'")
#: ``T('phone.right.'+name, label)``: every message one level under that prefix.
_DYNAMIC = re.compile(r"(?<![\w$.])(?:T|tfmt|VOOLT)\(\s*'([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*\.)'\s*\+")
_BRANCH = re.compile(r"if\s*\(\s*w\s*===\s*'([a-z0-9_]+)'\s*\)\s*(\{|return\b)")
#: A fragment a panel draws with: ``window.VoolDisclosureSettings.mount(host)``, ``window.VoolXSocial.rating(card, a)``, ``widgetSurface(stack, 'VoolDrop', ...)``,
#: ``const extras = window.VoolSettingsExtras;``.
_WINDOW_MOUNT = re.compile(r"window\.(Vool[A-Za-z]+)\.\w+\(|'(Vool[A-Za-z]+)'|=\s*window\.(Vool[A-Za-z]+)\s*;")
#: Helpers every panel calls; following them would give every panel every key.
_SHARED = frozenset({"el", "T", "tfmt", "getJSON", "renderWidget", "renderRow", "renderPane", "go", "live"})
_MAX_LABEL = 60


def _skip_string(text: str, start: int) -> int:
    quote = text[start]
    i = start + 1
    while i < len(text):
        if text[i] == "\\":
            i += 2
            continue
        if text[i] == quote:
            return i + 1
        if quote != "`" and text[i] == "\n":
            return i + 1
        i += 1
    return i


def _skip_comment(text: str, i: int) -> int:
    """The index after a comment starting at ``i``, or ``i`` when none starts there."""
    if text.startswith("//", i):
        end = text.find("\n", i)
        return len(text) if end < 0 else end + 1
    if text.startswith("/*", i):
        end = text.find("*/", i + 2)
        return len(text) if end < 0 else end + 2
    return i


# A "/" after one of these (or after `return`/`typeof`, or at the start) opens a regex literal, not a division.
_REGEX_BEFORE = frozenset("(,=:[!&|?{};+-*%<>~^")


def _skip_regex(text: str, i: int) -> int:
    """The index after a regex literal starting at ``i``, or ``i`` when none starts there.

    Without this, ``.replace(/^https?:\\/\\//, '')`` reads as a ``//`` comment that eats the rest of the line, its
    closing braces with it, and the function's text runs on into the next ones (CI on #405: the phone panel's
    keys were indexed under the local models panel)."""
    if text[i] != "/" or text.startswith(("//", "/*"), i):
        return i
    j = i - 1
    while j >= 0 and text[j] in " \t\r\n":
        j -= 1
    if j >= 0 and text[j] not in _REGEX_BEFORE:
        word_end = j + 1
        while j >= 0 and (text[j].isalnum() or text[j] in "_$"):
            j -= 1
        if text[j + 1:word_end] not in {"return", "typeof", "case", "in", "of"}:
            return i
    k = i + 1
    in_class = False
    while k < len(text):
        ch = text[k]
        if ch == "\\":
            k += 2
            continue
        if ch == "\n":
            return i
        if ch == "[":
            in_class = True
        elif ch == "]":
            in_class = False
        elif ch == "/" and not in_class:
            k += 1
            while k < len(text) and text[k].isalpha():
                k += 1
            return k
        k += 1
    return i


def _block_end(text: str, open_brace: int) -> int:
    """The index after the brace that closes ``text[open_brace]``, stepping over strings and comments."""
    depth = 0
    i = open_brace
    while i < len(text):
        ch = text[i]
        if ch in "'\"`":
            i = _skip_string(text, i)
            continue
        after = _skip_comment(text, i)
        if after == i:
            after = _skip_regex(text, i)
        if after != i:
            i = after
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return len(text)


def _functions(script: str) -> dict[str, str]:
    """The script's top-level function declarations. A function declared inside another is part of
    that function's text already, and names like ``draw`` repeat across fragments."""
    found: dict[str, str] = {}
    i = 0
    while i < len(script):
        ch = script[i]
        if ch in "'\"`":
            i = _skip_string(script, i)
            continue
        after = _skip_comment(script, i)
        if after == i:
            after = _skip_regex(script, i)
        if after != i:
            i = after
            continue
        match = _DECLARATION.match(script, i) if (i == 0 or not (script[i - 1].isalnum() or script[i - 1] in "_$.")) else None
        if match:
            brace = script.find("{", match.end())
            if brace < 0:
                break
            end = _block_end(script, brace)
            found.setdefault(match.group(1), script[brace:end])
            i = end
            continue
        if ch == "{":
            # Any other block at the top level (an IIFE, an object): nothing inside is top level.
            i = _block_end(script, i)
            continue
        i += 1
    return found


def _keys_in(code: str, catalog: set[str]) -> set[str]:
    keys = {a or b for a, b in _LITERAL.findall(code)} & catalog
    for prefix in set(_DYNAMIC.findall(code)):
        keys |= {key for key in catalog if key.startswith(prefix) and "." not in key[len(prefix):]}
    for prefix in set(_PREFIXED_LOOKUP.findall(code)):
        keys |= {prefix + short for short in _SHORT_CALL.findall(code)} & catalog
    return keys


def _scripts(page: str) -> list[str]:
    return re.findall(r"<script\b[^>]*>(.*?)</script\b[^>]*>", page, flags=re.S | re.I)


def _mounted(code: str) -> set[str]:
    return {next(name for name in groups if name) for groups in _WINDOW_MOUNT.findall(code)}


def _label_like(text: str) -> bool:
    text = text.strip()
    return (bool(text) and len(text) <= _MAX_LABEL and "{" not in text and "<" not in text
            and not text.endswith((".", "!", "?", ":", "…")))


def panel_keys(page: str, english: dict[str, str]) -> dict[str, list[str]]:
    """``{widget id: [catalog keys of the short labels that panel draws]}`` for one assembled page."""
    catalog = set(english)
    scripts = _scripts(page)
    functions: dict[str, str] = {}
    for script in scripts:
        for name, body in _functions(script).items():
            functions.setdefault(name, body)
    # A fragment mounted through a window object: every key in the script that defines it.
    objects: dict[str, set[str]] = {}
    for script in scripts:
        if "function renderWidget(" in script or "function renderPane(" in script:
            # An object the page's own script defines (the appearance helpers): its keys are every
            # key on the page, so it says nothing about one panel.
            continue
        for name in set(re.findall(r"window\.(Vool[A-Za-z]+)\s*=", script)):
            objects.setdefault(name, set()).update(_keys_in(script, catalog))
    render = functions.get("renderWidget", "")
    roots: dict[str, str] = {}
    for match in _BRANCH.finditer(render):
        start = match.start(2)
        end = _block_end(render, start) if match.group(2) == "{" else render.find(";", start) + 1
        roots[match.group(1)] = render[start:end]

    @cache
    def reach(name: str) -> frozenset[str]:
        seen: set[str] = set()
        keys: set[str] = set()
        todo = [name]
        while todo:
            current = todo.pop()
            if current in seen or current in _SHARED:
                continue
            seen.add(current)
            body = functions.get(current, "")
            keys |= _keys_in(body, catalog)
            todo.extend(call for call in _CALL.findall(body) if call in functions)
            for obj in _mounted(body):
                keys |= objects.get(obj, set())
        return frozenset(keys)

    index: dict[str, list[str]] = {}
    for widget, code in roots.items():
        keys = set(_keys_in(code, catalog))
        for call in _CALL.findall(code):
            if call in functions:
                keys |= reach(call)
        for obj in _mounted(code):
            keys |= objects.get(obj, set())
        labels = sorted(key for key in keys if _label_like(english.get(key, "")))
        if labels:
            index[widget] = labels
    return index
