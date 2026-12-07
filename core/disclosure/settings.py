"""The owner's choice of a preview before cloud models see files, and the one notice that names it.

Minimum friction by default (sls, 2026-12-07: "we do privacy but we dont do jail rules"): what the
owner sends goes to the cloud model they picked without a stop. The preview is a choice in
Settings > Privacy, off until the owner turns it on. A saved choice is kept as it is, so an owner who
turned the preview on keeps it.

The first cloud send of a fresh profile, from the VOOL app or the Locker alike, makes one notice due:
what went and to where, with a link to Settings > Privacy. It never blocks the send. It is kept on
this profile (one flag for every surface) until the owner presses OK or the link, then never again.

Not covered by this switch, and unchanged: sensitive content (memory, profile, private files), project
rules, money, wallet and memory safety.
"""
from __future__ import annotations

import json
import os
import threading

_LOCK = threading.Lock()
#: The preview's default for an owner who never chose.
PREVIEW_DEFAULT = False


def _path():
    from core.runtime_paths import active_config_home_dir

    return active_config_home_dir() / "disclosure.json"


def _read_locked() -> dict:
    try:
        saved = json.loads(_path().read_text())
    except FileNotFoundError:
        saved = {}
    if (not isinstance(saved, dict) or type(saved.get("preview_enabled", PREVIEW_DEFAULT)) is not bool
            or type(saved.get("cloud_notice", "")) is not str or type(saved.get("cloud_notice_what", "")) is not str
            or type(saved.get("cloud_notice_to", "")) is not str):
        raise ValueError("disclosure settings could not be read")
    return saved


def _write_locked(saved: dict) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as stream:
        stream.write(json.dumps(saved))
    temporary.replace(path)
    path.chmod(0o600)


def _view(saved: dict) -> dict:
    chosen = "preview_enabled" in saved
    enabled = saved.get("preview_enabled", PREVIEW_DEFAULT)
    due = saved.get("cloud_notice") == "due" and not chosen and not enabled
    return {"preview_enabled": enabled, "preview_chosen": chosen,
            # The first cloud send's notice, while it waits for the owner's OK: what went ("" = the
            # message itself) and the host it went to.
            "cloud_notice": {"what": saved.get("cloud_notice_what", ""), "to": saved.get("cloud_notice_to", "")} if due else None,
            "keep_copies": False, "retention_days": 30, "copies_available": False}


def load_settings() -> dict:
    with _LOCK:
        return _view(_read_locked())


def save_settings(*, preview_enabled: bool) -> dict:
    if type(preview_enabled) is not bool:
        raise ValueError("choose whether to show previews")
    with _LOCK:
        saved = _read_locked()
        saved["preview_enabled"] = preview_enabled
        _write_locked(saved)
        return _view(saved)


def note_first_cloud_send(*, what: str, to: str) -> None:
    """Something went to a cloud model with no preview: the notice becomes due once per profile, for an
    owner who never chose. ``what`` names the files ("" for the message alone); ``to`` is the host."""
    with _LOCK:
        try:
            saved = _read_locked()
        except (OSError, ValueError):
            return
        if "preview_enabled" in saved:
            return
        if saved.get("cloud_notice") == "due" and what and not saved.get("cloud_notice_what"):
            # The same first turn sent its files after a call that carried the message alone: name them.
            saved["cloud_notice_what"] = str(what)[:200]
        elif saved.get("cloud_notice"):
            return
        else:
            saved.update(cloud_notice="due", cloud_notice_what=str(what or "")[:200], cloud_notice_to=str(to or "")[:200])
        try:
            _write_locked(saved)
        except OSError:
            return


def mark_cloud_notice_seen() -> dict:
    with _LOCK:
        saved = _read_locked()
        saved["cloud_notice"] = "seen"
        saved.pop("cloud_notice_what", None)
        saved.pop("cloud_notice_to", None)
        _write_locked(saved)
        return _view(saved)
