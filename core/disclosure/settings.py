"""The owner's choice of a preview before cloud models see files, and the one tip that names it.

Minimum friction by default (sls, 2026-12-07: "we do privacy but we dont do jail rules"): a file the
owner attaches goes to the cloud model they picked without a stop. The preview is a choice in
Settings > Privacy, off until the owner turns it on. A saved choice is kept as it is, so an owner who
turned the preview on keeps it. The first time files go to a cloud model with the preview off, the
chat shows one calm tip saying where to turn it on; it never blocks and is shown once.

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
            or type(saved.get("file_tip", "")) is not str):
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
    return {"preview_enabled": enabled, "preview_chosen": chosen,
            # Due once files went to a cloud model with no preview, for an owner who never chose.
            "file_tip_due": saved.get("file_tip") == "due" and not chosen and not enabled,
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


def note_files_went_without_preview() -> None:
    """Files went to a cloud model with no preview: the tip becomes due once, for an owner who never chose."""
    with _LOCK:
        try:
            saved = _read_locked()
        except (OSError, ValueError):
            return
        if "preview_enabled" in saved or saved.get("file_tip"):
            return
        saved["file_tip"] = "due"
        try:
            _write_locked(saved)
        except OSError:
            return


def mark_file_tip_seen() -> dict:
    with _LOCK:
        saved = _read_locked()
        saved["file_tip"] = "seen"
        _write_locked(saved)
        return _view(saved)
