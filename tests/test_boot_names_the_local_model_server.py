"""Boot's backend line says what it checked, and counts the local model server (cut list 91).

Every start of the packaged app logged "No local backend found. Continuing in remote-only mode." while Ollama
served qwen3:8b fine: the check is BackendManager's in-process model library, which the app does not ship and
does not need. The line now names the library and asks the real local model server address once.
"""
from __future__ import annotations

import json
import logging
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from core import local_ollama_inventory
from core.web.api import runtime

#: The real inventory read, taken before the root conftest's fixture stands it down for every test: these
#: tests ask a real HTTP server of their own on a free loopback port, never the live Ollama port.
_REAL_MODELS_PAYLOAD = local_ollama_inventory._ollama_models_payload


class _Tags(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"models": [{"name": "qwen3:8b", "size": 5}]}).encode()
        self.send_response(200 if self.path == "/api/tags" else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _env(url: str) -> dict[str, str]:
    return {"VOOL_OLLAMA_URL": url, "OLLAMA_HOST": url, "VOOL_RAW_OLLAMA_API_URL": url}


def _lines(caplog) -> list[logging.LogRecord]:
    return [r for r in caplog.records if r.name == runtime.logger.name and "model library" in r.getMessage()]


def test_a_local_model_server_that_answers_is_named_and_nothing_reads_as_a_failure(caplog, monkeypatch):
    monkeypatch.setattr(local_ollama_inventory, "_ollama_models_payload", _REAL_MODELS_PAYLOAD)
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Tags)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with caplog.at_level(logging.INFO, logger=runtime.logger.name):
            runtime._log_no_in_process_library(_env(url))
    finally:
        server.shutdown()
    [line] = _lines(caplog)
    assert line.levelno == logging.INFO
    message = line.getMessage()
    assert "MLX, PyTorch or ONNX Runtime" in message and url in message and "has not answered" not in message
    assert "No local backend found" not in caplog.text and "remote-only" not in caplog.text


def test_a_server_still_starting_is_said_plainly_not_as_a_fault(caplog, monkeypatch):
    monkeypatch.setattr(local_ollama_inventory, "_ollama_models_payload", _REAL_MODELS_PAYLOAD)
    url = f"http://127.0.0.1:{_free_port()}"
    with caplog.at_level(logging.INFO, logger=runtime.logger.name):
        runtime._log_no_in_process_library(_env(url))
    [line] = _lines(caplog)
    assert line.levelno == logging.INFO
    assert url in line.getMessage() and "has not answered yet" in line.getMessage()
