"""Other model apps on this computer: find, add, check -- against a real stand-in server on loopback.

The stand-in speaks the OpenAI ``/v1/models`` and ``/v1/chat/completions`` shapes the way LM Studio,
llama.cpp's ``llama-server`` and other OpenAI-compatible servers do. Nothing here is mocked between
VOOL and that server: the probe, the add route, the stored lane and the adapter's chat call all
travel over a real socket on 127.0.0.1.
"""

from __future__ import annotations

import contextlib
import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from core import local_model_servers as servers
from core.web.api.runtime import RuntimeServices
from core.web.api.service import dispatch_get, dispatch_post
from storage.db import get_connection
from storage.migrations import run_migrations

LMSTUDIO_ROWS = [
    {"id": "qwen2.5-7b-instruct", "object": "model", "owned_by": "organization_owner"},
    {"id": "text-embedding-nomic-embed-text-v1.5", "object": "model", "owned_by": "organization_owner"},
]


def capable_reply(payload: dict[str, Any]) -> dict[str, Any]:
    """What a model that uses tools well sends back, on the OpenAI wire: the calls the request's
    tools ask for, then the answer built from the tool results. The server reads only the request."""

    def call(name: str, arguments: dict[str, Any], call_id: str) -> dict[str, Any]:
        return {"id": call_id, "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}

    names = {str((tool.get("function") or {}).get("name") or "") for tool in payload.get("tools") or []}
    messages = list(payload.get("messages") or [])
    tool_results = [str(m.get("content") or "") for m in messages if m.get("role") == "tool"]
    if {"vool_probe_add", "vool_probe_lookup_nonce"} <= names:
        return {"role": "assistant", "content": "", "tool_calls": [
            call("vool_probe_add", {"left": 19, "right": 23}, "call-add"),
            call("vool_probe_lookup_nonce", {"key": "alpha"}, "call-nonce"),
        ]}
    if "vool_probe_echo" in names:
        token = "recovered" if any("synthetic_validation_error" in text for text in tool_results) else "repair-me"
        return {"role": "assistant", "content": "", "tool_calls": [call("vool_probe_echo", {"token": token}, "call-echo")]}
    if names:
        return {"role": "assistant", "content": "Hello from the stand-in."}
    nonce = "missing"
    for text in tool_results:
        try:
            body = json.loads(text)
        except ValueError:
            continue
        if isinstance(body, dict) and body.get("nonce"):
            nonce = body["nonce"]
    if nonce == "missing":
        return {"role": "assistant", "content": "Hello from the stand-in."}
    return {"role": "assistant", "content": f"CERTIFIED sum=42 nonce={nonce}"}


class StandIn:
    """A loopback HTTP server whose /v1/models answer the test sets."""

    def __init__(self) -> None:
        self.models_status = 200
        self.models_body: Any = {"object": "list", "data": list(LMSTUDIO_ROWS)}
        self.server_header = ""
        self.delay = 0.0
        self.tool_capable = False
        self.chat_requests: list[dict[str, Any]] = []
        self.paths: list[str] = []
        self.required_key = ""  # set: every request must carry "Authorization: Bearer <key>"
        self.tools_error = 0  # set: a request carrying tools gets this server error (llama-server without --jinja)
        self.all_error = 0  # set: every chat request gets this server error (the app is broken, not its tools)
        self.unrunnable = 0  # door probes the stand-in refused as not a chat (nothing ran)
        self.open_list = False  # with a key set: the model list stays open, as llama-server keeps it
        self.bare_refusal = 0  # a non-API program: this status, empty body, no auth scheme (AirPlay)
        self.auth_seen: list[str] = []
        stand_in = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                return

            def _send(self, status: int, body: bytes, content_type: str = "application/json") -> None:
                try:
                    self._write(status, body, content_type)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # the client gave up first (the hang test), which is the point

            def _write(self, status: int, body: bytes, content_type: str) -> None:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                if stand_in.server_header:
                    self.send_header("Server", stand_in.server_header)
                self.end_headers()
                self.wfile.write(body)

            def version_string(self) -> str:
                return stand_in.server_header or "stand-in"

            def _refused_key(self) -> bool:
                sent = str(self.headers.get("Authorization") or "")
                stand_in.auth_seen.append(sent)
                if stand_in.bare_refusal:
                    self.send_response(stand_in.bare_refusal)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return True
                if stand_in.open_list and self.command == "GET":
                    return False
                if stand_in.required_key and sent != f"Bearer {stand_in.required_key}":
                    self._send(401, b'{"error": "invalid api key"}')
                    return True
                return False

            def do_GET(self) -> None:
                stand_in.paths.append(self.path)
                if stand_in.delay:
                    time.sleep(stand_in.delay)
                if self._refused_key():
                    return
                if self.path != "/v1/models":
                    self._send(404, b"{}")
                    return
                body = stand_in.models_body
                raw = body if isinstance(body, bytes) else json.dumps(body).encode()
                self._send(stand_in.models_status, raw, "application/json" if not isinstance(body, bytes) else "text/html")

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
                if self._refused_key():
                    return
                stand_in.chat_requests.append(payload)
                if not isinstance(payload.get("messages"), list):
                    # As llama-server, LM Studio and vLLM do: a body that is not a chat runs nothing.
                    stand_in.unrunnable += 1
                    self._send(400, b'{"error": "messages must be an array"}')
                    return
                if stand_in.all_error or (stand_in.tools_error and payload.get("tools")):
                    self._send(stand_in.all_error or stand_in.tools_error, b'{"error": {"code": 500, "type": "server_error"}}')
                    return
                if self.path != "/v1/chat/completions":
                    self._send(404, b"{}")
                    return
                message = capable_reply(payload) if stand_in.tool_capable else None
                reply = {
                    "id": "chatcmpl-1",
                    "object": "chat.completion",
                    "created": 0,
                    "model": payload.get("model"),
                    "choices": [
                        {
                            "index": 0,
                            "message": message or {"role": "assistant", "content": "Hello from the stand-in."},
                            "finish_reason": "tool_calls" if message and message.get("tool_calls") else "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 5, "total_tokens": 10},
                }
                self._send(200, json.dumps(reply).encode())

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.port = int(self.httpd.server_address[1])
        self.base_url = f"http://127.0.0.1:{self.port}/v1"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture()
def stand_in():
    server = StandIn()
    try:
        yield server
    finally:
        server.close()


@pytest.fixture()
def clean_lanes():
    run_migrations()

    def _wipe() -> None:
        conn = get_connection()
        try:
            conn.execute("DELETE FROM model_provider_manifests WHERE provider_name LIKE 'local-server-%'")
            conn.commit()
        finally:
            conn.close()

    _wipe()
    yield
    _wipe()


def _dead_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = int(sock.getsockname()[1])
    sock.close()
    return port


def _json(response) -> dict:
    return json.loads(bytes(response.body or b"{}").decode("utf-8"))


def _post(path: str, body: dict, *, client_host: str = "127.0.0.1", headers: dict | None = None):
    return dispatch_post(
        path=path,
        body=body,
        headers=headers if headers is not None else {"Content-Type": "application/json", "Host": "127.0.0.1:8765"},
        runtime=RuntimeServices(),
        model_name="vool",
        workspace_root_provider=lambda: "/tmp",
        client_host=client_host,
    )


# --- the address guard: refused before anything is sent ------------------------------------------


@pytest.mark.parametrize(
    ("typed", "base"),
    [
        ("127.0.0.1:1234", "http://127.0.0.1:1234/v1"),
        ("localhost:8080/v1", "http://localhost:8080/v1"),
        ("http://localhost:8080/v1/", "http://localhost:8080/v1"),
        ("http://[::1]:1234/v1/models", "http://[::1]:1234/v1"),
        ("127.0.0.1:5000/api/v1", "http://127.0.0.1:5000/api/v1"),
    ],
)
def test_a_typed_address_on_this_computer_becomes_its_api_root(typed: str, base: str) -> None:
    assert servers.normalize_address(typed) == base


@pytest.mark.parametrize(
    ("typed", "code"),
    [
        ("169.254.10.20:1234", "other_computer"),
        ("169.254.0.5:8080", "other_computer"),
        ("example.com:1234", "not_local"),
        ("8.8.8.8:1234", "not_local"),
        ("127.0.0.1.example.com:1234", "not_local"),
        ("http://user:pw@127.0.0.1:1234", "bad_address"),
        ("ftp://127.0.0.1:1234", "bad_address"),
        ("127.0.0.1:1234/v1?x=1", "bad_address"),
        ("", "bad_address"),
        ("not an address", "bad_address"),
    ],
)
def test_an_address_off_this_computer_is_refused_without_contact(monkeypatch, typed: str, code: str) -> None:
    contacted: list[str] = []
    monkeypatch.setattr(servers, "probe_server", lambda base, **_: contacted.append(base))
    with pytest.raises(servers.AddressRefused) as refused:
        servers.check_address(typed)
    assert refused.value.code == code
    assert contacted == []


# --- what one probe reads -------------------------------------------------------------------------


def test_lm_studio_is_named_by_its_own_reply_and_embeddings_are_left_out(stand_in) -> None:
    probe = servers.probe_server(stand_in.base_url)
    assert probe.status == "found"
    assert probe.kind == "lmstudio"
    assert probe.to_dict()["name"] == "LM Studio"
    assert probe.models == ["qwen2.5-7b-instruct"]
    assert probe.skipped == 1
    assert stand_in.paths == ["/v1/models"]


def test_llama_cpp_is_named_by_its_server_header(stand_in) -> None:
    stand_in.server_header = "llama.cpp"
    stand_in.models_body = {"object": "list", "data": [{"id": "Qwen3-4B-Q4_K_M.gguf", "object": "model", "owned_by": "me"}]}
    probe = servers.probe_server(stand_in.base_url)
    assert probe.status == "found"
    assert probe.kind == "llamacpp"


def test_a_server_that_does_not_say_what_it_is_stays_unnamed(stand_in) -> None:
    stand_in.models_body = {"object": "list", "data": [{"id": "mistral-7b", "object": "model", "owned_by": "user"}]}
    probe = servers.probe_server(stand_in.base_url)
    assert probe.status == "found"
    assert probe.kind == ""
    assert probe.to_dict()["name"] == ""
    assert probe.address == f"127.0.0.1:{stand_in.port}"


def test_vllm_states_its_served_context_length(stand_in) -> None:
    stand_in.models_body = {"object": "list", "data": [{"id": "Qwen/Qwen3-8B", "owned_by": "vllm", "max_model_len": 16384}]}
    probe = servers.probe_server(stand_in.base_url)
    assert probe.kind == "vllm"
    assert probe.context_windows == {"Qwen/Qwen3-8B": 16384}


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (200, b"<html>not json</html>", "not_a_model_server"),
        (200, {"object": "list", "data": []}, "no_models"),
        (200, {"object": "list", "data": [{"id": "nomic-embed-text", "owned_by": "x"}]}, "only_non_chat"),
        (200, {"models": ["a"]}, "not_a_model_server"),
        (401, {"error": "unauthorized"}, "needs_key"),
        (500, {"error": "boom"}, "not_a_model_server"),
        (200, {"object": "list", "data": [{"id": "qwen3:8b", "owned_by": "library"}]}, "is_ollama"),
        (200, {"object": "list", "data": [{"id": "vool", "owned_by": "vool-runtime"}]}, "is_vool"),
    ],
)
def test_failure_shapes_read_as_one_plain_status(stand_in, status: int, body: Any, expected: str) -> None:
    stand_in.models_status = status
    stand_in.models_body = body
    probe = servers.probe_server(stand_in.base_url)
    assert probe.status == expected
    assert probe.models == []


def test_a_server_that_is_down_reads_as_not_answering() -> None:
    probe = servers.probe_server(f"http://127.0.0.1:{_dead_port()}/v1")
    assert probe.status == "not_answering"


def test_a_server_that_hangs_is_given_up_on_quickly(stand_in) -> None:
    stand_in.delay = 3.0
    started = time.monotonic()
    probe = servers.probe_server(stand_in.base_url, timeout=0.4)
    assert probe.status == "not_answering"
    assert time.monotonic() - started < 2.0


def test_find_probes_only_the_listed_loopback_ports_and_keeps_only_model_servers(monkeypatch, stand_in) -> None:
    dead = _dead_port()
    monkeypatch.setattr(servers, "KNOWN_PORTS", ((stand_in.port, "lmstudio"), (dead, "llamacpp")))
    found = servers.find_local_servers()
    assert [probe.base_url for probe in found] == [stand_in.base_url]
    assert found[0].kind == "lmstudio"


def test_find_skips_vools_own_port(monkeypatch, stand_in) -> None:
    monkeypatch.setattr(servers, "KNOWN_PORTS", ((stand_in.port, "lmstudio"),))
    assert servers.find_local_servers(own_port=stand_in.port) == []
    assert stand_in.paths == []


def test_the_documented_port_list_stays_short_and_loopback_only() -> None:
    assert [port for port, _ in servers.KNOWN_PORTS] == [1234, 8080, 8000, 1337, 5001, 5000]


# --- the routes: find, add, list, and the add's own guards -----------------------------------------


def test_find_route_answers_found_servers_and_refusals(monkeypatch, stand_in, clean_lanes) -> None:
    monkeypatch.setattr(servers, "KNOWN_PORTS", ((stand_in.port, "lmstudio"),))
    found = _post("/api/models/local/servers/find", {})
    assert found.status == 200
    payload = _json(found)
    assert [s["name"] for s in payload["servers"]] == ["LM Studio"]
    assert payload["servers"][0]["models"] == ["qwen2.5-7b-instruct"]

    typed = _post("/api/models/local/servers/find", {"address": f"localhost:{stand_in.port}"})
    assert _json(typed)["servers"][0]["status"] == "found"

    lan = _post("/api/models/local/servers/find", {"address": "169.254.10.20:1234"})
    assert _json(lan) == {"ok": True, "refused": "other_computer", "servers": []}

    remote = _post("/api/models/local/servers/find", {}, client_host="169.254.0.4")
    assert remote.status == 403
    cross = _post("/api/models/local/servers/find", {}, headers={"Content-Type": "application/json", "Origin": "https://evil.example"})
    assert cross.status == 403
    unknown = _post("/api/models/local/servers/find", {"address": "x", "ports": [22]})
    assert unknown.status == 400


def test_add_route_registers_a_served_model_as_a_local_lane_the_person_picks(stand_in, clean_lanes) -> None:
    missing = _post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "not-served"})
    assert missing.status == 404
    embed = _post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "text-embedding-nomic-embed-text-v1.5"})
    assert embed.status == 404
    public = _post("/api/models/local/servers/add", {"base_url": "http://example.com:1234/v1", "model_name": "qwen2.5-7b-instruct"})
    assert public.status == 400 and _json(public)["refused"] == "not_local"

    added = _post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"})
    assert added.status == 200, _json(added)
    payload = _json(added)
    assert payload["provider_name"] == f"local-server-{stand_in.port}"
    assert payload["provider_id"] == f"local-server-{stand_in.port}:qwen2.5-7b-instruct"
    assert payload["certification_url"] == "/api/model-tool-certification/run"

    from core.local_model_policy import manifest_is_local
    from core.local_model_tool_certification import certification_applies
    from core.model_registry import ModelRegistry
    from core.model_selection_policy import provider_cost_class

    manifest = ModelRegistry().get_manifest(payload["provider_name"], "qwen2.5-7b-instruct")
    assert manifest is not None and manifest.enabled
    assert manifest.runtime_config["base_url"] == stand_in.base_url
    assert manifest_is_local(manifest)
    assert provider_cost_class(manifest) == "free_local"
    # The same tool check as an Ollama model applies, and Auto never routes to it on its own.
    assert certification_applies(manifest)
    assert manifest.metadata["chat_selection_only"] is True

    listing = dispatch_get(
        path="/api/models/local", query={}, runtime=RuntimeServices(), model_name="vool", client_host="127.0.0.1", headers={}
    )
    rows = _json(listing)["servers"]
    assert [(r["provider_id"], r["name"], r["readiness"]) for r in rows] == [
        (payload["provider_id"], "LM Studio", "not_checked")
    ]


def test_an_added_lane_counts_as_a_running_local_model(stand_in, clean_lanes, monkeypatch) -> None:
    from core import local_model_presence

    monkeypatch.setenv("OLLAMA_HOST", f"http://127.0.0.1:{_dead_port()}")
    assert _post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"}).status == 200
    local_model_presence.reset_cache()
    presence = local_model_presence.local_model_presence(refresh=True)
    assert presence.running and presence.endpoint == stand_in.base_url


def test_an_added_model_answers_through_the_generic_adapter(stand_in, clean_lanes) -> None:
    from adapters.base_adapter import ModelRequest
    from core.model_registry import ModelRegistry

    payload = _json(_post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"}))
    registry = ModelRegistry()
    manifest = registry.get_manifest(payload["provider_name"], "qwen2.5-7b-instruct")
    adapter = registry.build_adapter(manifest)
    health = adapter.health_check()
    assert health.get("ok") is True, health
    request = ModelRequest(task_kind="summarize", prompt="Say hello.")
    try:
        response = adapter.run_text_task(request)
    except Exception as exc:  # pragma: no cover - the failure text is the diagnosis
        pytest.fail(f"the added lane could not answer: {exc}")
    assert "Hello from the stand-in." in response.output_text
    assert stand_in.chat_requests and stand_in.chat_requests[-1]["model"] == "qwen2.5-7b-instruct"


def test_nothing_is_probed_by_reading_the_local_models_page(monkeypatch, clean_lanes) -> None:
    called: list[str] = []
    monkeypatch.setattr(servers, "probe_server", lambda *a, **k: called.append("probe"))
    monkeypatch.setattr(servers, "find_local_servers", lambda *a, **k: called.append("find"))
    response = dispatch_get(
        path="/api/models/local", query={}, runtime=RuntimeServices(), model_name="vool", client_host="127.0.0.1", headers={}
    )
    assert response.status == 200
    assert _json(response)["servers"] == []
    assert called == []


def test_an_added_model_takes_the_same_tool_check_and_a_model_that_cannot_call_tools_is_not_ready(stand_in, clean_lanes) -> None:
    """The stand-in answers prose and never calls a tool: the check must say so, not wave it through."""
    payload = _json(_post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"}))
    before = len(stand_in.chat_requests)
    run = _post(
        "/api/model-tool-certification/run",
        {"provider_name": payload["provider_name"], "model_name": "qwen2.5-7b-instruct", "timeout_seconds": 10},
    )
    assert run.status == 200, _json(run)
    result = _json(run)
    assert result["readiness"] in {"not_suitable", "check_unfinished"}
    assert len(stand_in.chat_requests) > before  # the check really talked to the server
    listing = dispatch_get(
        path="/api/models/local", query={}, runtime=RuntimeServices(), model_name="vool", client_host="127.0.0.1", headers={}
    )
    assert _json(listing)["servers"][0]["readiness"] == result["readiness"]


def test_an_added_model_that_uses_tools_well_passes_the_check_and_is_ready(stand_in, clean_lanes) -> None:
    stand_in.tool_capable = True
    payload = _json(_post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"}))
    run = _post(
        "/api/model-tool-certification/run",
        {"provider_name": payload["provider_name"], "model_name": "qwen2.5-7b-instruct", "timeout_seconds": 10},
    )
    assert run.status == 200, _json(run)
    assert _json(run)["readiness"] == "ready", _json(run)
    listing = dispatch_get(
        path="/api/models/local", query={}, runtime=RuntimeServices(), model_name="vool", client_host="127.0.0.1", headers={}
    )
    assert _json(listing)["servers"][0]["readiness"] == "ready"


# --- a model app that asks for a key, and a model that failed its check -----------------------------


@pytest.fixture()
def keyed(stand_in):
    from core import credential_store

    stand_in.required_key = "sk-local-test-7f3a"
    slot = servers.key_slot_for(stand_in.base_url)
    credential_store.delete_credential(slot)
    yield stand_in
    credential_store.delete_credential(slot)


def test_a_keyed_app_reads_needs_key_without_a_key_key_refused_with_a_wrong_one_and_found_with_its_own(keyed) -> None:
    assert servers.probe_server(keyed.base_url).status == "needs_key"
    assert servers.probe_server(keyed.base_url, api_key="wrong").status == "key_refused"
    probe = servers.probe_server(keyed.base_url, api_key=keyed.required_key)
    assert probe.status == "found" and probe.models == ["qwen2.5-7b-instruct"]


def test_find_lists_a_keyed_app_so_the_person_can_give_it_a_key(monkeypatch, keyed, clean_lanes) -> None:
    monkeypatch.setattr(servers, "KNOWN_PORTS", ((keyed.port, "lmstudio"),))
    scanned = _json(_post("/api/models/local/servers/find", {}))["servers"]
    assert [(s["address"], s["status"]) for s in scanned] == [(f"127.0.0.1:{keyed.port}", "needs_key")]
    wrong = _json(_post("/api/models/local/servers/find", {"address": f"127.0.0.1:{keyed.port}", "api_key": "nope"}))
    assert wrong["servers"][0]["status"] == "key_refused"
    right = _json(_post("/api/models/local/servers/find", {"address": f"127.0.0.1:{keyed.port}", "api_key": keyed.required_key}))
    assert right["servers"][0]["status"] == "found"
    # A key goes with one typed address only, and as one header line.
    assert _post("/api/models/local/servers/find", {"api_key": keyed.required_key}).status == 400
    assert _post("/api/models/local/servers/find", {"address": f"127.0.0.1:{keyed.port}", "api_key": "a\nb"}).status == 400


def test_a_keyed_app_is_added_with_its_key_sealed_and_its_model_checked_and_answering_with_it(keyed, clean_lanes) -> None:
    from adapters.base_adapter import ModelRequest
    from core import credential_store
    from core.model_registry import ModelRegistry

    keyed.tool_capable = True
    body = {"base_url": keyed.base_url, "model_name": "qwen2.5-7b-instruct"}
    refused = _post("/api/models/local/servers/add", body)
    assert refused.status == 401 and _json(refused)["status"] == "needs_key"
    assert _post("/api/models/local/servers/add", {**body, "api_key": "wrong"}).status == 401
    assert credential_store.get_credential(servers.key_slot_for(keyed.base_url)) is None  # a refused key is never kept

    added = _post("/api/models/local/servers/add", {**body, "api_key": keyed.required_key})
    assert added.status == 200, _json(added)
    payload = _json(added)
    manifest = ModelRegistry().get_manifest(payload["provider_name"], "qwen2.5-7b-instruct")
    slot = manifest.runtime_config["credential_key"]
    assert slot == servers.key_slot_for(keyed.base_url)
    assert keyed.required_key not in json.dumps(manifest.runtime_config)  # the manifest names the slot only
    assert credential_store.get_credential(slot) == keyed.required_key

    run = _post(
        "/api/model-tool-certification/run",
        {"provider_name": payload["provider_name"], "model_name": "qwen2.5-7b-instruct", "timeout_seconds": 10},
    )
    assert _json(run)["readiness"] == "ready", _json(run)
    adapter = ModelRegistry().build_adapter(manifest)
    assert adapter.health_check().get("ok") is True
    assert "Hello from the stand-in." in adapter.run_text_task(ModelRequest(task_kind="summarize", prompt="Say hi.")).output_text

    # Later finds and adds read the saved key without the page sending it again.
    assert servers.check_address(f"127.0.0.1:{keyed.port}").status == "found"


def test_a_keyed_lane_counts_as_running_and_refuses_before_the_wire_once_its_key_is_gone(keyed, clean_lanes, monkeypatch) -> None:
    from adapters.base_adapter import ModelRequest
    from core import credential_store, local_model_presence
    from core.model_registry import ModelRegistry

    monkeypatch.setenv("OLLAMA_HOST", f"http://127.0.0.1:{_dead_port()}")
    payload = _json(_post("/api/models/local/servers/add", {"base_url": keyed.base_url, "model_name": "qwen2.5-7b-instruct", "api_key": keyed.required_key}))
    local_model_presence.reset_cache()
    assert local_model_presence.local_model_presence(refresh=True).running

    credential_store.delete_credential(servers.key_slot_for(keyed.base_url))
    manifest = ModelRegistry().get_manifest(payload["provider_name"], "qwen2.5-7b-instruct")
    before = len(keyed.chat_requests)
    with pytest.raises(Exception) as refused:
        ModelRegistry().build_adapter(manifest).run_text_task(ModelRequest(task_kind="summarize", prompt="Say hi."))
    assert "provider_credential_unavailable" in str(refused.value)
    assert len(keyed.chat_requests) == before


def test_a_model_that_failed_its_check_can_be_checked_again_and_passes_once_it_can(stand_in, clean_lanes) -> None:
    """The verdict is not final: a person who fixes the model app (another model file, tool use
    turned on) checks again from the same row, and only a passing check makes it ready."""
    payload = _json(_post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"}))
    check = {"provider_name": payload["provider_name"], "model_name": "qwen2.5-7b-instruct", "timeout_seconds": 10}
    first = _json(_post("/api/model-tool-certification/run", check))["readiness"]
    assert first in {"not_suitable", "check_unfinished"}
    stand_in.tool_capable = True
    assert _json(_post("/api/model-tool-certification/run", check))["readiness"] == "ready"


def test_the_settings_page_offers_a_check_on_every_row_that_is_not_ready() -> None:
    """The page used to draw no button at all on a model that was not a good fit: a dead end only a reset cleared."""
    from core.vool_settings_page import render_vool_settings_html

    page = render_vool_settings_html()
    assert "readiness !== 'not_suitable' && !working" not in page
    assert "readiness !== 'ready' && !working" not in page  # a ready row can be checked again too
    assert "LM('check_again', 'Check again')" in page
    assert "servers.connect" in page and "type = 'password'" in page


def test_an_app_that_lists_models_openly_but_guards_its_chat_door_still_asks_for_the_key(keyed, clean_lanes) -> None:
    """llama.cpp's llama-server --api-key answers /v1/models to anyone (Mac gate on 6ae2cec): the key
    need and a wrong key must be read from the chat door, before anything is added or sealed."""
    from core import credential_store

    keyed.open_list = True
    assert servers.probe_server(keyed.base_url).status == "needs_key"
    assert servers.probe_server(keyed.base_url, api_key="wrong").status == "key_refused"
    assert servers.probe_server(keyed.base_url, api_key=keyed.required_key).status == "found"
    body = {"base_url": keyed.base_url, "model_name": "qwen2.5-7b-instruct"}
    assert _post("/api/models/local/servers/add", body).status == 401
    assert _post("/api/models/local/servers/add", {**body, "api_key": "wrong"}).status == 401
    assert credential_store.get_credential(servers.key_slot_for(keyed.base_url)) is None
    keyed.tool_capable = True
    payload = _json(_post("/api/models/local/servers/add", {**body, "api_key": keyed.required_key}))
    run = _post(
        "/api/model-tool-certification/run",
        {"provider_name": payload["provider_name"], "model_name": "qwen2.5-7b-instruct", "timeout_seconds": 10},
    )
    assert _json(run)["readiness"] == "ready", _json(run)
    # The door probe carries a body no app can run, so a right key never makes the model work.
    door = [r for r in keyed.chat_requests if not isinstance(r.get("messages"), list)]
    assert door and keyed.unrunnable == len(door)
    wrong = _post("/api/models/local/servers/add", {**body, "api_key": "wrong-again"})
    assert wrong.status == 401 and _json(wrong)["status"] == "key_refused"


@pytest.mark.parametrize("status", [401, 403])
def test_a_program_that_refuses_without_speaking_an_api_is_not_a_model_app_and_gets_no_key(monkeypatch, stand_in, status) -> None:
    """macOS AirPlay answers 403 with an empty body on port 5000: it is not a model app asking for a key."""
    stand_in.bare_refusal = status
    assert servers.probe_server(stand_in.base_url).status == "not_a_model_server"
    monkeypatch.setattr(servers, "KNOWN_PORTS", ((stand_in.port, "text-generation-webui"),))
    assert servers.find_local_servers() == []


def test_an_app_that_refuses_the_tool_request_is_named_as_the_cause_not_told_to_open(stand_in, clean_lanes) -> None:
    """llama-server without --jinja answers 500 to any request with tools and chats fine without
    them (Mac gate 2026-11-30): the check must say the app turned the tools down, not that it
    did not finish. A server that fails every request still reads as an unfinished check."""
    payload = _json(_post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"}))
    check = {"provider_name": payload["provider_name"], "model_name": "qwen2.5-7b-instruct", "timeout_seconds": 10}
    stand_in.tools_error = 500
    refused = _json(_post("/api/model-tool-certification/run", check))
    assert (refused["readiness"], refused["reason"]) == ("not_suitable", "tools_refused"), refused
    listing = dispatch_get(
        path="/api/models/local", query={}, runtime=RuntimeServices(), model_name="vool", client_host="127.0.0.1", headers={}
    )
    assert _json(listing)["servers"][0]["reason"] == "tools_refused"

    stand_in.tools_error = 0
    stand_in.all_error = 500
    broken = _json(_post("/api/model-tool-certification/run", check))
    assert (broken["readiness"], broken["reason"]) == ("check_unfinished", ""), broken

    stand_in.all_error = 0
    stand_in.tool_capable = True
    assert _json(_post("/api/model-tool-certification/run", check))["readiness"] == "ready"


def test_an_added_model_app_is_never_asked_for_an_ollama_inventory_on_a_turn(keyed, clean_lanes) -> None:
    """Mac gate 2026-11-30: every chat turn sent a keyless GET /api/tags to the keyed llama-server
    (routing's installed-model check read every loopback lane as Ollama)."""
    import core.memory_first_router as router
    from core.model_registry import ModelRegistry

    payload = _json(_post("/api/models/local/servers/add", {"base_url": keyed.base_url, "model_name": "qwen2.5-7b-instruct", "api_key": keyed.required_key}))
    manifest = ModelRegistry().get_manifest(payload["provider_name"], "qwen2.5-7b-instruct")
    router._INSTALLED_CACHE.clear()
    before = list(keyed.paths)
    assert router._not_installed_local(manifest) is False
    assert keyed.paths == before


# --- Use anyway: the owner's override on a model whose check did not pass ---------------------------


@pytest.fixture()
def no_overrides():
    run_migrations()

    def _wipe() -> None:
        from storage.model_tool_certification_store import _ensure_table

        conn = get_connection()
        try:
            _ensure_table(conn)
            conn.execute("DELETE FROM local_model_owner_use_anyway")
            conn.commit()
        finally:
            conn.close()

    _wipe()
    yield
    _wipe()


def _failed_lane(stand_in) -> tuple[Any, dict]:
    from core import final_answer_authorship as authorship
    from core.model_registry import ModelRegistry

    payload = _json(_post("/api/models/local/servers/add", {"base_url": stand_in.base_url, "model_name": "qwen2.5-7b-instruct"}))
    check = {"provider_name": payload["provider_name"], "model_name": "qwen2.5-7b-instruct", "timeout_seconds": 10}
    stand_in.tools_error = 500
    assert _json(_post("/api/model-tool-certification/run", check))["readiness"] == "not_suitable"
    stand_in.tools_error = 0
    manifest = ModelRegistry().get_manifest(payload["provider_name"], "qwen2.5-7b-instruct")
    authorship.invalidate_author_certification()
    return manifest, check


def _anyway(check: dict, enabled: bool):
    return _post(
        "/api/models/local/use-anyway",
        {"provider_name": check["provider_name"], "model_name": check["model_name"], "enabled": enabled},
    )


def _listing_row() -> dict:
    listing = dispatch_get(
        path="/api/models/local", query={}, runtime=RuntimeServices(), model_name="vool", client_host="127.0.0.1", headers={}
    )
    return _json(listing)["servers"][0]


def test_use_anyway_lets_a_failed_model_write_plain_answers_and_turns_back_off(stand_in, clean_lanes, no_overrides, monkeypatch) -> None:
    """The owner's rule (2026-11-30): a power user may use a model that failed its check anyway. It writes plain
    answers; the check verdict itself is untouched, and Stop using it puts the refusal back."""
    from core import final_answer_authorship as authorship

    monkeypatch.setenv("VOOL_REQUIRE_LOCAL_MODEL_CERTIFICATION", "1")

    manifest, check = _failed_lane(stand_in)
    assert authorship.author_certification(manifest).certified is False
    assert authorship.local_manifest_authorship_certified(manifest) is False
    assert _listing_row()["use_anyway"] is False

    assert _anyway(check, True).status == 200
    cert = authorship.author_certification(manifest)
    assert (cert.certified, cert.source) == (True, authorship.CERTIFICATION_SOURCE_OWNER_USE_ANYWAY)
    assert cert.state != "verified"  # the model is not made "checked"
    assert authorship.local_manifest_authorship_certified(manifest) is True
    row = _listing_row()
    assert (row["use_anyway"], row["readiness"]) == (True, "not_suitable")

    assert _anyway(check, False).status == 200
    assert authorship.author_certification(manifest).certified is False
    assert _listing_row()["use_anyway"] is False


def test_a_use_anyway_model_answers_with_tools_like_any_model(stand_in, clean_lanes, no_overrides, monkeypatch) -> None:
    """The owner's rule (2026-11-30): Use anyway means chat AND tools; only the warning line marks it. The call
    fence (the refusal before a final answer is written) lets it through, and a tool call goes on
    the wire with its tools."""
    from adapters.base_adapter import ModelRequest
    from core import final_answer_authorship as authorship
    from core.cloud_provider_contract import CloudToolDefinition
    from core.model_registry import ModelRegistry

    monkeypatch.setenv("VOOL_REQUIRE_LOCAL_MODEL_CERTIFICATION", "1")

    manifest, check = _failed_lane(stand_in)
    fence = dict(manifest=manifest, source_context={}, output_mode="plain_text", request_text="hi")
    refused = authorship.precall_author_verdict(**fence)
    assert refused is not None and refused.eligible is False
    assert _anyway(check, True).status == 200
    admitted = authorship.precall_author_verdict(**fence)
    assert admitted is not None and admitted.eligible is True
    adapter = ModelRegistry().build_adapter(manifest)
    tool = CloudToolDefinition(intent="web.search", name="web__search", description="Search.", parameters={"type": "object", "properties": {}})
    with contextlib.suppress(RuntimeError):  # the stand-in answers prose; what matters is what was sent
        adapter.run_structured_task(ModelRequest(task_kind="tool_intent", prompt="Find the weather.", output_mode="tool_intent", tools=(tool,)))
    assert stand_in.chat_requests[-1].get("tools")


def test_a_passed_check_reads_as_measured_even_with_use_anyway_on(stand_in, clean_lanes, no_overrides) -> None:
    from core import final_answer_authorship as authorship

    manifest, check = _failed_lane(stand_in)
    assert _anyway(check, True).status == 200
    stand_in.tool_capable = True
    assert _json(_post("/api/model-tool-certification/run", check))["readiness"] == "ready"
    cert = authorship.author_certification(manifest, use_cache=False)
    assert (cert.certified, cert.source) == (True, authorship.CERTIFICATION_SOURCE_MEASURED)


def test_use_anyway_is_refused_off_this_computer_and_for_unknown_or_malformed_requests(stand_in, clean_lanes, no_overrides) -> None:
    _manifest, check = _failed_lane(stand_in)
    body = {"provider_name": check["provider_name"], "model_name": check["model_name"], "enabled": True}
    assert _post("/api/models/local/use-anyway", body, client_host="192.168.1.20").status == 403
    assert _post("/api/models/local/use-anyway", {**body, "enabled": "yes"}).status == 400
    assert _post("/api/models/local/use-anyway", {**body, "tools": True}).status == 400
    assert _post("/api/models/local/use-anyway", {**body, "model_name": "not-added"}).status == 404
    assert _listing_row()["use_anyway"] is False


def test_the_settings_page_offers_use_anyway_with_its_warning_and_a_way_back() -> None:
    from core.vool_settings_page import render_vool_settings_html

    page = render_vool_settings_html()
    assert "/api/models/local/use-anyway" in page
    for key in ("anyway.use", "anyway.warning", "anyway.stop"):
        assert f"LM('{key}'" in page
