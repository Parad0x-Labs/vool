"""Read-only memory access for coding agents on this computer (the VOOL memory MCP door).

Off by default. The owner turns it on with one tick in Settings > Memory; that writes a
per-install token to ``<data>/memory_external_access.json``. The owner-local route
``GET /api/memory/recall`` answers only a loopback caller that presents that token, and
``apps/vool_memory_mcp.py`` (a stdio MCP server the agent starts itself) reads the token
from the same file. Turning the tick off deletes the file, so every token stops working.

This module owns only the switch, the token and the search over rows the memory store has
already released: rows come from ``core.memory.entries.list_memory_entries``, which applies
each chat's own access policy and the revocation/forget authority. Nothing here stores,
writes, forgets or widens memory.
"""

from __future__ import annotations

import hmac
import json
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

FILE_NAME = "memory_external_access.json"
TOKEN_HEADER = "authorization"
MAX_RESULTS = 50
_TOKEN_RE = re.compile(r"\w+", re.UNICODE)


def access_file(data_dir: Path | None = None) -> Path:
    if data_dir is None:
        from core.runtime_paths import active_data_dir

        data_dir = active_data_dir()
    return Path(data_dir) / FILE_NAME


def _read(data_dir: Path | None = None) -> dict[str, Any]:
    try:
        payload = json.loads(access_file(data_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(payload, dict) or not payload.get("enabled") or len(str(payload.get("token") or "")) < 32:
        return {}
    return payload


def is_enabled(data_dir: Path | None = None) -> bool:
    return bool(_read(data_dir))


def set_enabled(enabled: bool, data_dir: Path | None = None) -> bool:
    """Turn the door on (fresh token, owner-only file) or off (file removed). Returns the new state."""
    path = access_file(data_dir)
    if not enabled:
        path.unlink(missing_ok=True)
        return False
    if is_enabled(data_dir):
        return True
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "enabled": True,
        "token": secrets.token_urlsafe(32),
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    os.replace(tmp, path)
    return True


def token_accepted(headers: dict[str, Any] | None, data_dir: Path | None = None) -> bool:
    """True only while the door is on and the caller sends ``Authorization: Bearer <token>``."""
    expected = str(_read(data_dir).get("token") or "")
    if not expected:
        return False
    lowered = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
    value = lowered.get(TOKEN_HEADER, "").strip()
    if not value.lower().startswith("bearer "):
        return False
    return hmac.compare_digest(value[7:].strip().encode(), expected.encode())


def _terms(text: str) -> set[str]:
    return {t.casefold() for t in _TOKEN_RE.findall(str(text or "")) if len(t) > 1 or not t.isascii()}


def search_rows(rows: list[dict[str, Any]], query: str, limit: int) -> list[dict[str, Any]]:
    """Rank released rows by how many query words they share; an empty query returns the newest.

    Plain word overlap, any script. A row that shares no word and does not contain the whole
    query is left out, so an unrelated question returns nothing rather than everything.
    """
    limit = max(1, min(int(limit), MAX_RESULTS))
    query = str(query or "").strip()
    if not query:
        return rows[-limit:][::-1]
    wanted = _terms(query)
    whole = query.casefold()
    scored: list[tuple[float, str, dict[str, Any]]] = []
    for row in rows:
        text = str(row.get("fact") or row.get("text") or "")
        folded = text.casefold()
        shared = len(wanted & _terms(text))
        score = shared / max(1, len(wanted)) + (1.0 if whole and whole in folded else 0.0)
        if score > 0:
            scored.append((score, str(row.get("created_at") or ""), row))
    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [row for _, _, row in scored[:limit]]


__all__ = [
    "FILE_NAME",
    "MAX_RESULTS",
    "access_file",
    "is_enabled",
    "search_rows",
    "set_enabled",
    "token_accepted",
]
