"""A cloud turn that carries the owner's own saved facts stops for review only when the owner asked.

The owner's standing rule: privacy is advice, not a jail. The preview is a choice the owner switches
on in Settings. With it off, a call to the cloud model the owner chose is not held merely because
its context carries the owner's own saved facts, profile, session summary or files. With it on,
those still open the review, as before. Project rules that ask, a privacy class the cloud policy
does not allow, and local-only mode keep stopping whatever the switch says. Every review stop is
logged with the terms that fired, never with what the request carries.

Real ``request_context`` / ``seal_provider_invocation`` / settings code; the only fake is the
provider behind an HTTP socket on this computer.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from adapters.base_adapter import ModelRequest
from core import provider_http
from core.cloud_escalation_policy import set_free_cloud_enabled
from core.disclosure import wire
from core.disclosure.settings import save_settings
from core.disclosure.sources import SourceCatalog
from core.provider_invocation_gateway import seal_provider_invocation
from core.remote_fetch_policy import remote_fetch_policy_scope

CHAT = "review-stop-chat"
QUESTION = "Plan my Thursday."
FACT = "The owner's dentist visit is on Thursday at nine."
OWNER_SOURCES = ("runtime_memory", "user_profile", "session_summary", "private_file")


@contextmanager
def _provider():
    bodies: list[bytes] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            bodies.append(self.rfile.read(int(self.headers["Content-Length"])))
            body = b'{"choices":[{"message":{"content":"received"}}]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1/chat/completions", bodies
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.fixture
def cloud(tmp_path, monkeypatch):
    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "home"))
    set_free_cloud_enabled(True)
    with _provider() as provider:
        yield provider
    wire.close_chat(CHAT)


def _item(source_type):
    # A selected context item as the context assembler records it: identity and hash, never its text.
    return {"item_id": f"item-{source_type}", "source_type": source_type, "scope": "owner",
            "source_id": f"source-{source_type}", "content_hash": "0" * 64, "reason": "selected"}


def _send(url, source_type, *, turn, scope=None, metadata=None, project_id=""):
    catalog = SourceCatalog()
    catalog.add(QUESTION, "conversation", "*")
    catalog.add(FACT, "memory", "fact-1")
    request = ModelRequest("answer", QUESTION, trace_id=turn,
                           context={"chat_id": CHAT, "items_included": [_item("persona"), _item(source_type)]},
                           metadata=dict(metadata or {}))
    payload = {"model": "outside-scripted", "messages": [
        {"role": "system", "content": FACT}, {"role": "user", "content": QUESTION}]}
    bound = {"chat_id": CHAT, "request_id": turn, "_disclosure_sources": catalog, **(scope or {})}
    if project_id:
        bound["project_id"] = project_id
    with remote_fetch_policy_scope(bound):
        permit = seal_provider_invocation(request=request, provider_id="outside", model_id="outside-scripted",
                                          operation="chat", payload=payload, destination_url=url, cloud_destination=True)
        return provider_http.post(url, json=permit.consume(), timeout=5).json()


def _review_lines(caplog):
    return [r.getMessage() for r in caplog.records if r.name == "core.disclosure.wire" and "disclosure review" in r.getMessage()]


@pytest.mark.parametrize("source_type", OWNER_SOURCES)
def test_preview_off_sends_the_owners_own_sources_without_a_stop(cloud, source_type):
    url, bodies = cloud
    save_settings(preview_enabled=False)
    answer = _send(url, source_type, turn=f"off-{source_type}")
    assert answer["choices"][0]["message"]["content"] == "received"
    assert len(bodies) == 1 and FACT in json.loads(bodies[0])["messages"][0]["content"]
    assert [p for p in wire.previews(chat_id=CHAT) if p["state"] == "waiting"] == []


@pytest.mark.parametrize("source_type", OWNER_SOURCES)
def test_preview_on_still_stops_a_caller_that_cannot_wait(cloud, source_type, caplog):
    url, bodies = cloud
    save_settings(preview_enabled=True)
    caplog.set_level(logging.INFO, logger="core.disclosure.wire")
    with pytest.raises(wire.DisclosurePreviewNeeded):
        _send(url, source_type, turn=f"on-{source_type}")
    assert bodies == []
    [line] = _review_lines(caplog)
    assert "owner_sources" in line and "surface=told_at_once" in line and "provider=outside" in line


def test_preview_on_waits_for_the_chat_page_that_declared_it(cloud):
    url, bodies = cloud
    save_settings(preview_enabled=True)
    with ThreadPoolExecutor() as executor:
        future = executor.submit(_send, url, "runtime_memory", turn="on-wait", scope={wire.REVIEW_WAITS_KEY: "wait"})
        deadline = time.monotonic() + 10
        waiting = []
        while time.monotonic() < deadline and not waiting:
            waiting = [p for p in wire.previews(chat_id=CHAT) if p["state"] == "waiting"]
            time.sleep(0.02)
        assert waiting and waiting[0]["detached"] is False and bodies == []
        wire.decide(waiting[0]["id"], waiting[0]["sha256"], "send")
        assert future.result(timeout=10)["choices"][0]["message"]["content"] == "received"
    assert bodies == [waiting[0]["body"].encode("utf-8")]


def test_preview_off_a_project_rule_that_asks_still_stops(cloud, tmp_path, caplog):
    from core.disclosure.rules import confirm, propose
    from core.project_store import create_project

    url, bodies = cloud
    save_settings(preview_enabled=False)
    folder = tmp_path / "workspace"
    folder.mkdir()
    ok, project = create_project("Workshop", str(folder))
    assert ok, project
    proposal = propose(project["id"], [{"kind": "memory", "source": "*", "mode": "ask"}])
    confirm(proposal["id"], proposal["sha256"])
    caplog.set_level(logging.INFO, logger="core.disclosure.wire")
    with pytest.raises(wire.DisclosurePreviewNeeded):
        _send(url, "runtime_memory", turn="off-rule", project_id=project["id"])
    assert bodies == []
    [line] = _review_lines(caplog)
    assert "rules_ask" in line and "owner_sources" not in line


@pytest.mark.parametrize("privacy_class", ["personal", "persistent-memory", "private-files", "source-code"])
def test_preview_off_a_privacy_class_the_cloud_policy_does_not_allow_still_stops(cloud, privacy_class, caplog):
    url, bodies = cloud
    save_settings(preview_enabled=False)
    caplog.set_level(logging.INFO, logger="core.disclosure.wire")
    with pytest.raises(wire.DisclosurePreviewNeeded):
        _send(url, "persona", turn=f"off-class-{privacy_class}", metadata={"privacy_class": privacy_class})
    assert bodies == []
    [line] = _review_lines(caplog)
    assert "privacy_hold" in line


@pytest.mark.parametrize("privacy_class", ["secrets", "wallet", "unknown"])
def test_preview_off_a_never_remote_privacy_class_is_still_refused(cloud, privacy_class):
    url, bodies = cloud
    save_settings(preview_enabled=False)
    with pytest.raises(wire.DisclosureRefused, match="on your computer"):
        _send(url, "runtime_memory", turn=f"off-never-{privacy_class}", metadata={"privacy_class": privacy_class})
    assert bodies == []


def test_preview_off_a_declared_privacy_requirement_still_stops(cloud):
    url, bodies = cloud
    save_settings(preview_enabled=False)
    with pytest.raises(wire.DisclosurePreviewNeeded):
        _send(url, "runtime_memory", turn="off-declared", metadata={"_disclosure_sensitive": True})
    assert bodies == []


def test_preview_off_local_only_mode_still_refuses(cloud):
    from core.policy_engine import set_operator_policy_values

    url, bodies = cloud
    save_settings(preview_enabled=False)
    set_operator_policy_values({"system.local_only_mode": True})
    with pytest.raises(wire.DisclosureRefused):
        _send(url, "runtime_memory", turn="off-local-only")
    assert bodies == []


def test_the_review_log_names_the_terms_and_never_the_request_content(cloud, caplog):
    url, bodies = cloud
    save_settings(preview_enabled=True)
    caplog.set_level(logging.INFO, logger="core.disclosure.wire")
    with pytest.raises(wire.DisclosurePreviewNeeded):
        _send(url, "user_profile", turn="log-check")
    [line] = _review_lines(caplog)
    assert line.startswith("disclosure review: reason=")
    assert "owner_sources" in line and "files" in line
    every = "\n".join(r.getMessage() for r in caplog.records)
    assert FACT not in every and QUESTION not in every
    # With the preview off nothing stops and nothing is logged as a stop.
    caplog.clear()
    save_settings(preview_enabled=False)
    _send(url, "user_profile", turn="log-check-off")
    assert _review_lines(caplog) == [] and len(bodies) == 1
