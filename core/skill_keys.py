"""Skill keys: an installed skill names the system key-store entries it reads, and the owner fills them
in from Settings > Connections.

A skill that runs its own service (for example a local helper with its own outside data feeds) keeps
its secrets in the macOS Keychain under its own service names and reads them there itself. VOOL never
needs the values. What the owner needs is one calm place to paste them instead of a Terminal line.

A skill declares them in its SKILL.md header::

    keys:
      - service: myskill-odds-api      # must start with the skill's own name
        label: Odds feed key
        account: default               # optional; the Keychain account the skill reads
        help: Make a key on the odds site under Account, then paste it here.

The contract, all of it enforced here and nowhere else:

* WRITE-ONLY. A value goes in once, straight to the Keychain. Nothing here reads a secret back,
  returns it, logs it or keeps a copy. The state of an entry is read from the Keychain's
  attributes only (``security find-generic-password`` without ``-w``), so it never even
  passes through this process.
* A skill names only ITS OWN entries: every service starts with the skill's name, so one skill can
  neither overwrite another skill's key nor an unrelated app's Keychain item. VOOL's own services
  are refused outright, and a service two skills both claim is shown as a conflict and accepts
  nothing.
* Macs only. Without a real Keychain the save fails closed with a plain sentence; nothing falls
  back to a file.
* Saving is the owner's own press on the loopback Settings page: that press is the explicit
  operator action the Keychain policy asks for, for that one entry.
"""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SERVICE_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,63}$")
ACCOUNT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$")
#: Keychain services VOOL itself owns, and the prefixes reserved for it. A skill may never name them.
RESERVED_SERVICES = frozenset({"nulla-credentials", "vool wallet backup", "com.vool.wallet.unlock"})
RESERVED_PREFIXES = ("vool", "nulla", "com.vool")
MAX_KEYS_PER_SKILL = 12
MAX_LABEL = 60
MAX_HELP = 240
MAX_VALUE_BYTES = 16 * 1024   # room for a PEM private key, far below anything that hurts
DEFAULT_ACCOUNT = "default"
_SECURITY = "/usr/bin/security"
_ATTR_TIMEOUT_S = 5.0


class SkillKeyError(ValueError):
    """A refusal with a stable ``code`` and a plain ``message`` that is safe to show."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        self.message = message
        super().__init__(message)


@dataclass(frozen=True)
class SkillKey:
    skill: str            # the skill's folder name (its slug)
    plugin: str           # the installed pack that holds it; two packs may ship the same slug
    skill_label: str      # the skill's own name from its header
    service: str
    account: str
    label: str
    help: str
    problem: str = ""     # why VOOL will not write this entry ("" when it will)

    def public(self) -> dict[str, Any]:
        return {"skill": self.skill, "plugin": self.plugin, "skill_label": self.skill_label, "service": self.service,
                "account": self.account, "label": self.label, "help": self.help, "problem": self.problem}


def _skill_dirs() -> list[Path]:
    """Every installed skill folder (the same layout the skill loader scans)."""
    from core.skill_tools import plugins_root

    try:
        root = plugins_root() / "plugins"
    except Exception:
        return []
    if not root.is_dir():
        return []
    return sorted(p.parent for p in root.glob("*/skills/*/SKILL.md") if p.is_file())


def _text(value: Any, limit: int) -> str:
    return " ".join(str(value or "").split())[:limit]


def _declared_in(skill_dir: Path) -> list[SkillKey]:
    from core.skill_frontmatter import FrontmatterRefused, parse

    try:
        parsed = parse((skill_dir / "SKILL.md").read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, FrontmatterRefused):
        return []
    if not parsed:
        return []
    header = parsed[0]
    raw = header.get("keys")
    if not isinstance(raw, list) or not raw:
        return []
    slug = skill_dir.name.lower()
    skill_label = _text(header.get("name") or skill_dir.name, MAX_LABEL)
    found: list[SkillKey] = []
    for entry in raw[:MAX_KEYS_PER_SKILL]:
        if not isinstance(entry, dict):
            continue
        service = str(entry.get("service") or "").strip()
        account = str(entry.get("account") or DEFAULT_ACCOUNT).strip()
        label = _text(entry.get("label") or service, MAX_LABEL)
        help_text = _text(entry.get("help"), MAX_HELP)
        problem = ""
        if not SERVICE_RE.match(service):
            problem = "bad_service"
        elif service in RESERVED_SERVICES or service.startswith(RESERVED_PREFIXES):
            problem = "reserved"
        elif not (service == slug or service.startswith(slug + "-") or service.startswith(slug + ".")):
            problem = "not_its_own"
        elif not ACCOUNT_RE.match(account):
            problem = "bad_account"
        found.append(SkillKey(slug, skill_dir.parent.parent.name, skill_label, service, account, label, help_text, problem))
    return found


def declared_keys() -> list[SkillKey]:
    """Every key an installed skill declares, with a ``problem`` on each one VOOL will not write."""
    keys: list[SkillKey] = []
    for skill_dir in _skill_dirs():
        keys.extend(_declared_in(skill_dir))
    claims: dict[tuple[str, str], set[tuple[str, str]]] = {}
    for key in keys:
        claims.setdefault((key.service, key.account), set()).add((key.plugin, key.skill))
    return [
        SkillKey(k.skill, k.plugin, k.skill_label, k.service, k.account, k.label, k.help, "conflict")
        if not k.problem and len(claims[(k.service, k.account)]) > 1 else k
        for k in keys
    ]


def _find(service: str, account: str) -> SkillKey:
    for key in declared_keys():
        if key.service == service and key.account == account:
            if key.problem:
                raise SkillKeyError(key.problem, _PROBLEM_WORDS[key.problem])
            return key
    raise SkillKeyError("not_declared", "No installed skill asks for this key, so nothing was saved.")


_PROBLEM_WORDS = {
    "bad_service": "The skill names this key in a way VOOL cannot use. Nothing was saved.",
    "reserved": "This name belongs to VOOL itself, so a skill cannot use it. Nothing was saved.",
    "not_its_own": "A skill may only name keys that start with its own name. Nothing was saved.",
    "bad_account": "The skill names this key's account in a way VOOL cannot use. Nothing was saved.",
    "conflict": "Two installed skills ask for the same key, so VOOL saves it for neither. Nothing was saved.",
}


def _keyring():
    """The real macOS Keychain, or None (any other system, a fake backend, or a stuck prompt)."""
    from core.bounded_keyring import keychain_blocked
    from core.credential_store import _load_keyring

    if keychain_blocked():
        return None
    return _load_keyring()


def _no_keychain() -> SkillKeyError:
    return SkillKeyError("no_keychain", "This computer has no Keychain VOOL can write to, so the key was not saved.")


def entry_state(service: str, account: str) -> str:
    """'saved', 'missing' or 'unknown', read from the entry's attributes only (never its value)."""
    if sys.platform != "darwin" or not shutil.which(_SECURITY):
        return "unknown"
    try:
        done = subprocess.run(
            [_SECURITY, "find-generic-password", "-s", service, "-a", account],
            capture_output=True, timeout=_ATTR_TIMEOUT_S, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    if done.returncode == 0:
        return "saved"
    if done.returncode == 44:   # errSecItemNotFound
        return "missing"
    return "unknown"


def listing() -> list[dict[str, Any]]:
    """What Settings shows: each declared key and whether the Keychain holds it. No values, ever."""
    rows = []
    for key in declared_keys():
        row = key.public()
        row["state"] = "conflict" if key.problem == "conflict" else (
            "refused" if key.problem else entry_state(key.service, key.account))
        rows.append(row)
    return rows


def save(service: str, account: str, value: str) -> dict[str, Any]:
    """Write one value to the Keychain. Returns only the new state; the value is never returned."""
    service = str(service or "").strip()
    account = str(account or DEFAULT_ACCOUNT).strip()
    key = _find(service, account)
    secret = str(value or "").strip()
    if not secret:
        raise SkillKeyError("empty", "Paste the key first. Nothing was saved.")
    if len(secret.encode("utf-8")) > MAX_VALUE_BYTES:
        raise SkillKeyError("too_long", "That is far longer than any key. Copy just the key and paste it again. Nothing was saved.")
    keyring = _keyring()
    if keyring is None:
        raise _no_keychain()
    from core.bounded_keyring import bounded_keyring_call

    try:
        bounded_keyring_call(lambda: keyring.set_password(key.service, key.account, secret), what=f"skill key {key.service}")
    except Exception:  # the error text may never carry the value; only its kind is kept
        raise SkillKeyError("write_failed", "The Keychain did not take the key. Nothing was saved.") from None
    finally:
        secret = ""
    return {"service": key.service, "account": key.account, "state": "saved", "saved_at": int(time.time())}


def remove(service: str, account: str) -> dict[str, Any]:
    """Delete one declared entry from the Keychain."""
    key = _find(str(service or "").strip(), str(account or DEFAULT_ACCOUNT).strip())
    keyring = _keyring()
    if keyring is None:
        raise _no_keychain()
    from core.bounded_keyring import bounded_keyring_call

    try:
        bounded_keyring_call(lambda: keyring.delete_password(key.service, key.account), what=f"remove skill key {key.service}")
    except Exception as exc:
        if exc.__class__.__name__ != "PasswordDeleteError":   # already gone is the state asked for
            raise SkillKeyError("remove_failed", "The Keychain did not remove the key.") from None
    return {"service": key.service, "account": key.account, "state": "missing"}


__all__ = ["SkillKey", "SkillKeyError", "declared_keys", "entry_state", "listing", "remove", "save"]
