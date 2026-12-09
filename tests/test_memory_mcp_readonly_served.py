"""Served proof: coding agents read VOOL memory only through the owner's tick, read-only, forget respected.

The real daemon and the real stdio MCP server (apps/vool_memory_mcp.py) on a throwaway home with synthetic
facts. Pins the failure paths first: the door is closed by default, a missing or wrong token is refused, a
browser page cannot read it or flip the tick, a forgotten fact never comes back, and unticking closes it again.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from tests._blackbox_served_rig import REPO_ROOT, ServedDaemon, run_in_home

SEED = """
from core.context_namespace import ensure_chat_namespace
from core.memory.entries import add_memory_fact, forget_memory_record, list_memory_entries
from core.web.api.runtime import stable_openclaw_session_id

chat = stable_openclaw_session_id(body={"session_id": "garden-chat"}, history=[], headers={})
ensure_chat_namespace(chat, grant_confirmed_profile=True)
assert add_memory_fact("the greenhouse heater runs on the grey extension lead", session_id=chat, scope="chat")
assert add_memory_fact("the spare umbrella is in the hall cupboard", session_id=chat, scope="chat")
gone = [r for r in list_memory_entries(chat_id=chat, limit=50) if "umbrella" in str(r.get("text") or r.get("fact") or "")]
assert gone and forget_memory_record(str(gone[0]["record_id"]))
"""


def _call(url: str, *, token: str = "", method: str = "GET", body: dict | None = None,
          headers: dict | None = None) -> tuple[int, dict]:
    hdrs = dict(headers or {})
    if token:
        hdrs["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
    try:
        with urlopen(Request(url, data=data, method=method, headers=hdrs), timeout=60) as response:
            return response.status, json.loads(response.read().decode())
    except HTTPError as exc:
        return exc.code, json.loads(exc.read().decode() or "{}")


def _token(home: Path) -> str:
    out = run_in_home(home, "from core.memory.external_access import access_file; print(access_file())")
    path = Path(out.strip().splitlines()[-1])
    return json.loads(path.read_text()).get("token", "") if path.exists() else ""


def _mcp(home: Path, base_url: str, *messages: dict) -> list[dict]:
    # A proxy in the agent's environment must never receive the token: point one at a dead port.
    env = dict(os.environ, VOOL_HOME=str(home), VOOL_URL=base_url,
               HTTP_PROXY="http://127.0.0.1:9", http_proxy="http://127.0.0.1:9")
    for name in ("VOOL_MEMORY_ACCESS_FILE", "NO_PROXY", "no_proxy"):
        env.pop(name, None)
    lines = "".join(json.dumps(m) + "\n" for m in messages)
    done = subprocess.run([sys.executable, str(REPO_ROOT / "apps" / "vool_memory_mcp.py")], input=lines,
                          capture_output=True, text=True, env=env, timeout=120, cwd=str(home))
    assert done.returncode == 0, done.stderr
    return [json.loads(line) for line in done.stdout.splitlines() if line.strip()]


def test_coding_agents_read_memory_only_after_the_tick_and_never_a_forgotten_fact(tmp_path):
    home = tmp_path / "home"
    run_in_home(home, SEED)
    search = {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
              "params": {"name": "memory_search", "arguments": {"query": "what powers the greenhouse heater?"}}}
    with ServedDaemon(home) as daemon:
        recall = f"{daemon.base_url}/api/memory/recall?q={quote('greenhouse heater')}"
        tick = f"{daemon.base_url}/api/memory/external-access"

        # Off by default: no token exists and the route refuses even a well-formed request.
        assert _token(home) == ""
        status, payload = _call(recall, token="x" * 43)
        assert (status, payload.get("error")) == (403, "memory_access_off"), payload
        assert _call(tick)[1].get("enabled") is False
        closed = _mcp(home, daemon.base_url, search)
        assert closed[0]["result"]["isError"] is True and "off" in closed[0]["result"]["content"][0]["text"]

        # A web page can neither flip the tick nor read the door.
        status, _ = _call(tick, method="POST", body={"enabled": True}, headers={"Origin": "https://evil.example"})
        assert status == 403
        assert _token(home) == ""

        # The owner's one tick opens it.
        status, payload = _call(tick, method="POST", body={"enabled": True})
        assert (status, payload.get("enabled")) == (200, True), payload
        token = _token(home)
        assert len(token) >= 32
        assert _call(recall)[0] == 401
        assert _call(recall, token=token[:-1] + ("A" if token[-1] != "A" else "B"))[0] == 401
        assert _call(recall, token=token, headers={"Sec-Fetch-Site": "cross-site"})[0] == 403

        status, payload = _call(recall, token=token)
        assert status == 200
        facts = [e["fact"] for e in payload["entries"]]
        assert any("grey extension lead" in f for f in facts), facts

        # A forgotten fact stays forgotten, by search and by listing.
        status, payload = _call(f"{daemon.base_url}/api/memory/recall?q=umbrella", token=token)
        assert status == 200 and payload["entries"] == [], payload
        listed = _call(f"{daemon.base_url}/api/memory/recall?limit=50", token=token)[1]["entries"]
        assert not any("umbrella" in e["fact"] for e in listed), listed

        # An unrelated question returns nothing, not everything.
        assert _call(f"{daemon.base_url}/api/memory/recall?q=quarterly%20tax%20invoice", token=token)[1]["entries"] == []

        # The real MCP server, as a coding agent starts it: handshake, two read-only tools, an answer.
        replies = _mcp(home, daemon.base_url,
                       {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
                       {"jsonrpc": "2.0", "method": "notifications/initialized"},
                       {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                       search,
                       {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "memory_forget", "arguments": {}}})
        by_id = {r["id"]: r for r in replies}
        assert by_id[1]["result"]["serverInfo"]["name"] == "vool-memory"
        tools = by_id[2]["result"]["tools"]
        assert {t["name"] for t in tools} == {"memory_search", "memory_list"}
        assert all(t["annotations"]["readOnlyHint"] for t in tools)
        assert by_id[3]["result"]["isError"] is False
        assert "grey extension lead" in by_id[3]["result"]["content"][0]["text"]
        assert "error" in by_id[4]

        # Unticking closes the door for the token already handed out.
        status, payload = _call(tick, method="POST", body={"enabled": False})
        assert (status, payload.get("enabled")) == (200, False)
        assert _call(recall, token=token)[0] == 403
