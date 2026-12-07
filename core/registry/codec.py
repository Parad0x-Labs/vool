"""Bounded, deterministic data formats shared by authors, reviewers and clients."""
from __future__ import annotations

import base64
import hashlib
import json
import re

MAX_DOCUMENT = 24 * 1024 * 1024
MAX_PACKAGE = 16 * 1024 * 1024
HEX = re.compile(r"^[a-f0-9]{64}$")
COMMIT = re.compile(r"^[a-f0-9]{40}$")
IDENTITY = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
VERSION = re.compile(r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$")

# Public names that would read as VOOL's own, or as an official or built-in source. A name is kept back
# when its look-alike skeleton starts with one of these stems, so voolteam, vool-official, v00l-team,
# parad0x, paradox-labs, Cyrillic "vооl" and the like are refused, not only the exact names.
# The VOOL team's own publisher name. Only team members can publish under it, so its skills are listed first.
TEAM_PUBLISHER = "vool-team"
HOUSE_NAME_STEMS = ("vool", "paradox", "official", "native")
# Characters that are drawn like a Latin letter: digits and symbols people swap in, and the Cyrillic and
# Greek letters that look the same in most fonts.
_LOOKALIKE = str.maketrans({
    "0": "o", "1": "l", "3": "e", "5": "s", "|": "l", "!": "i", "$": "s", "@": "a",
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i", "ј": "j", "ӏ": "l",
    "ѕ": "s", "к": "k", "т": "t", "м": "m", "н": "h", "в": "b", "ԁ": "d", "ɩ": "l", "ı": "i",
    "α": "a", "ε": "e", "ο": "o", "ρ": "p", "ν": "v", "υ": "u", "ι": "i", "κ": "k", "τ": "t", "χ": "x",
})


def name_skeleton(name: str) -> str:
    """The plain lowercase Latin letters a public name reads as: width, case, accents, look-alike
    letters and digits folded, every separator dropped."""
    import unicodedata

    folded = unicodedata.normalize("NFKC", str(name)).casefold()
    plain = "".join(char for char in unicodedata.normalize("NFKD", folded) if not unicodedata.combining(char))
    return "".join(char for char in plain.translate(_LOOKALIKE) if char.isalnum())


def reads_as_house_name(name: str) -> bool:
    """True when a public name would read as VOOL's own or as an official source (see HOUSE_NAME_STEMS)."""
    return name_skeleton(name).startswith(HOUSE_NAME_STEMS)


def version_key(value: str) -> tuple:
    main, _, prerelease = value.partition("-")
    return (*(int(part) for part in main.split(".")), not bool(prerelease), tuple(
        (0, int(part)) if part.isdigit() else (1, part) for part in prerelease.split(".") if part))


# The registry refusal VOOL shows as it is, because a person can understand and act on it.
DOWNLOADS_PAUSED = "downloads of this skill are paused while a person looks into it"
# A signed package that failed VOOL's own safety checks on this device (core.registry.native.unsafe).
FAILED_SAFETY_CHECKS = "this skill did not pass VOOL's own safety checks, so it can't be installed"
NEWER_VERSION_REQUIRED = "Choose a higher version number to update this skill."


class RegistryError(ValueError):
    """Untrusted registry input or incomplete evidence was refused.

    ``fix`` is for the author, where the rule knows it: what to write instead. The message itself
    stays a short stable phrase, because pages and tools match on it.
    """

    fix = ""


def canonical(value) -> bytes:
    try:
        result = json.dumps(value, sort_keys=True, separators=(",", ":"),
                            ensure_ascii=True, allow_nan=False).encode("ascii")
        if len(result) > MAX_DOCUMENT:
            raise RegistryError("document exceeds byte limit")
        return result
    except (ValueError, TypeError, RecursionError):
        raise RegistryError("document is not bounded JSON data") from None


def digest(value) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def decode(raw: bytes, limit: int = MAX_DOCUMENT):
    if not isinstance(raw, bytes) or len(raw) > limit:
        raise RegistryError("document exceeds byte limit")

    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise RegistryError("duplicate JSON field")
            result[key] = value
        return result

    def constant(_value):
        raise RegistryError("non-finite JSON number")

    try:
        return json.loads(raw, object_pairs_hook=pairs, parse_constant=constant)
    except (ValueError, UnicodeError, RecursionError):
        raise RegistryError("invalid JSON document") from None


def unbase64(value: str) -> bytes:
    try:
        if not isinstance(value, str) or len(value) > MAX_DOCUMENT:
            raise ValueError()
        return base64.b64decode(value, validate=True)
    except (ValueError, TypeError):
        raise RegistryError("invalid base64 data") from None


def require(condition: bool, message: str, fix: str = "") -> None:
    if not condition:
        error = RegistryError(message)
        error.fix = fix
        raise error
