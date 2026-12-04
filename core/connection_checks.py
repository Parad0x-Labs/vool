"""What the last Test said about each connection, kept so Settings and VOOL can both read it.

Every Test button in Settings (a model key, a search key, a chain-data key, Kalshi, Polymarket, X)
runs one check with the service. Each check already words its own answer for the person; this module
keeps the one fact that outlives the click: did the service accept the key, refuse it, or leave it
unjudged. The Connections page shows a refused key as "Needs attention", and the tool navigator tells
the model the same thing, so a dead key is visible before a chat needs it.

Three verdicts, never blurred: ``ok`` (the service accepted it), ``refused`` (the service turned the
key down, or there is no credit, plan or key), ``unjudged`` (a timeout, an outage, a rate limit, no
network: nothing was said about the key, so nothing is recorded over an earlier verdict).

A record belongs to the key it judged. Storing or deleting a credential drops its record
(``core.credential_store`` calls ``forget``), so a new key never inherits the old key's red light.
Nothing secret is kept: the slot name, the verdict, a short reason code and the time.
"""
from __future__ import annotations

import json
import threading
import time
from typing import Any

_FILENAME = "connection_checks.json"
_lock = threading.Lock()

#: A service's answer that is a verdict on the key itself (or on what the account can do).
_REFUSED_REASONS = frozenset({"no_key", "quota_exhausted", "exhausted", "plan_refused"})


def _path():
    from core.runtime_paths import data_path

    return data_path(_FILENAME)


def _load() -> dict[str, dict[str, Any]]:
    path = _path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _save(data: dict[str, dict[str, Any]]) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, sort_keys=True), encoding="utf-8")
    tmp.replace(path)


def verdict_of(result: dict[str, Any] | None) -> tuple[str, str]:
    """(verdict, reason) for one check result, in the shape every Test endpoint answers.

    The same rule the Settings page's light follows: a 401 ``unauthorized`` is the service refusing
    the key; a plain 403 leaves it unjudged (it can be a firewall or a plan page).
    """
    payload = result if isinstance(result, dict) else {}
    state = str(payload.get("state") or "")
    if state == "ok":
        return "ok", "ok"
    reason = str(payload.get("detail") or "") if state == "failed" else state
    try:
        http = int(payload.get("http_status") or 0)
    except (TypeError, ValueError):
        http = 0
    if reason == "unauthorized" and http == 401:
        return "refused", "unauthorized"
    if reason in _REFUSED_REASONS:
        return "refused", reason
    return "unjudged", reason or "unknown"


def record(slot: str, result: dict[str, Any] | None, *, now: float | None = None) -> str:
    """Keep the verdict of one check for ``slot``. An unjudged answer keeps the earlier verdict."""
    name = str(slot or "").strip()
    verdict, reason = verdict_of(result)
    if not name or verdict == "unjudged":
        return verdict
    try:
        with _lock:
            data = _load()
            data[name] = {"verdict": verdict, "reason": reason, "checked_at": float(now or time.time())}
            _save(data)
    except OSError:
        pass  # the check's own answer still reaches the person; only the remembered light is lost
    return verdict


def forget(slot: str) -> None:
    """Drop the record of a credential that was just stored again or deleted."""
    name = str(slot or "").strip()
    if not name:
        return
    try:
        with _lock:
            data = _load()
            if name in data:
                del data[name]
                _save(data)
    except OSError:
        pass


def last_check(slot: str) -> dict[str, Any] | None:
    entry = _load().get(str(slot or "").strip())
    return dict(entry) if isinstance(entry, dict) else None


def all_checks() -> dict[str, dict[str, Any]]:
    return {name: dict(entry) for name, entry in _load().items() if isinstance(entry, dict)}


__all__ = ["all_checks", "forget", "last_check", "record", "verdict_of"]
