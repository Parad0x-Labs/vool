"""VOOL memory as a read-only MCP server (stdio) for coding agents on this computer.

Claude Code, Codex, Hermes or OpenClaw start this file themselves; it speaks MCP over
stdin/stdout and asks the running VOOL app over loopback. It has two tools, both read-only:

- ``memory_search(query, limit)``: remembered facts that share words with the query.
- ``memory_list(limit)``: the newest remembered facts.

Nothing works until the owner ticks "Let coding agents on this computer read my memory" in
VOOL Settings > Memory. That tick writes the token this server reads; unticking deletes it.
What the agent receives goes to that agent's own model provider.

Standard library only. Example (Claude Code):

    claude mcp add vool-memory -- python3 /path/to/vool/apps/vool_memory_mcp.py
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

PROTOCOL_VERSION = "2025-06-18"
SERVER_INFO = {"name": "vool-memory", "version": "1.0.0"}
DEFAULT_URL = "http://127.0.0.1:11435"
ACCESS_FILE = "memory_external_access.json"

TOOLS = [
    {
        "name": "memory_search",
        "description": "Search what the user told VOOL to remember (read-only). Returns matching facts with when they were saved.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "What to look for, in the user's words."},
                "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 10},
            },
            "required": ["query"],
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "memory_list",
        "description": "List the newest facts the user told VOOL to remember (read-only).",
        "inputSchema": {
            "type": "object",
            "properties": {"limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 10}},
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
]


def _vool_home() -> Path:
    explicit = os.environ.get("VOOL_HOME", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from core.runtime_paths import active_vool_home

        return active_vool_home()
    except Exception:
        return Path.home() / ".vool"


def _token() -> str:
    path = Path(os.environ.get("VOOL_MEMORY_ACCESS_FILE", "") or (_vool_home() / "data" / ACCESS_FILE))
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    return str(payload.get("token") or "") if isinstance(payload, dict) and payload.get("enabled") else ""


def _base_url() -> str:
    url = os.environ.get("VOOL_URL", "").strip() or DEFAULT_URL
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if host not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("VOOL_URL must point at this computer (127.0.0.1 or localhost)")
    return url.rstrip("/")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None  # the token never follows a redirect


# Loopback only: no proxy (an HTTP_PROXY in the agent's environment would otherwise receive the
# token) and no redirects. _base_url already refuses any host but this computer.
_LOOPBACK_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _recall(query: str, limit: int) -> dict[str, Any]:
    token = _token()
    if not token:
        return {"error": "Reading VOOL memory is off. Turn it on in VOOL Settings > Memory."}
    params = urllib.parse.urlencode({"q": query, "limit": max(1, min(int(limit), 50))})
    request = urllib.request.Request(
        f"{_base_url()}/api/memory/recall?{params}", headers={"Authorization": f"Bearer {token}"}
    )
    try:
        with _LOOPBACK_OPENER.open(request, timeout=20) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read().decode("utf-8"))
        except ValueError:
            detail = {}
        return {"error": str(detail.get("message") or detail.get("error") or f"VOOL answered {exc.code}")}
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return {"error": f"VOOL is not reachable: {exc}"}


def _tool_result(payload: dict[str, Any]) -> dict[str, Any]:
    if payload.get("error") or not payload.get("ok"):
        return {"content": [{"type": "text", "text": str(payload.get("error") or "VOOL refused the read.")}], "isError": True}
    entries = payload.get("entries") or []
    if not entries:
        text = "No remembered fact matches."
    else:
        text = "\n".join(f"- {e.get('fact', '')} (saved {str(e.get('created_at', ''))[:10]})" for e in entries)
    return {"content": [{"type": "text", "text": text}], "structuredContent": {"entries": entries}, "isError": False}


def handle(message: dict[str, Any]) -> dict[str, Any] | None:
    method = message.get("method")
    msg_id = message.get("id")
    if msg_id is None:
        return None  # notification
    if method == "initialize":
        result: dict[str, Any] = {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
        }
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = message.get("params") or {}
        name = params.get("name")
        args = params.get("arguments") or {}
        try:
            limit = int(args.get("limit") or 10)
        except (TypeError, ValueError):
            limit = 10
        if name == "memory_search":
            result = _tool_result(_recall(str(args.get("query") or ""), limit))
        elif name == "memory_list":
            result = _tool_result(_recall("", limit))
        else:
            return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32602, "message": f"unknown tool {name!r}"}}
    else:
        return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": msg_id, "result": result}


def main() -> int:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            reply: dict[str, Any] | None = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
        else:
            reply = handle(message) if isinstance(message, dict) else None
        if reply is not None:
            sys.stdout.write(json.dumps(reply) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
