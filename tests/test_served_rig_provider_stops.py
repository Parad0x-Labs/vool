"""The scripted provider of the served rig always stops: an accept with no connection waiting gives up.

CI on #339 (tests (4)): leaving ``CapturingProvider`` hung in ``shutdown`` while its serving thread sat in
``accept`` with nothing to accept, until the 600 s stall guard ended the shard.
"""
from __future__ import annotations

import threading
import time

import tests._reader_served_rig as rig


def test_an_accept_with_nothing_waiting_returns_and_the_provider_stops() -> None:
    with rig.CapturingProvider(default="ok") as provider:
        server = provider._server
        assert server.socket.gettimeout() == rig.ACCEPT_TIMEOUT_S
        # what the serving loop does once its selector reports a connection that is then not there
        stray = threading.Thread(target=server._handle_request_noblock, daemon=True)
        stray.start()
        stray.join(timeout=rig.ACCEPT_TIMEOUT_S * 5)
        assert not stray.is_alive(), "an accept with nothing waiting blocked"
        started = time.monotonic()
    assert time.monotonic() - started < rig.ACCEPT_TIMEOUT_S * 5


def test_the_provider_still_answers_after_its_accept_timeout() -> None:
    import json
    from urllib.request import Request, urlopen

    with rig.CapturingProvider(default="still here") as provider:
        time.sleep(rig.ACCEPT_TIMEOUT_S * 1.5)
        body = json.dumps({"model": "m", "messages": [{"role": "user", "content": "hi"}], "stream": False}).encode()
        request = Request(provider.base_url + "/api/chat", data=body, headers={"Content-Type": "application/json"}, method="POST")
        with urlopen(request, timeout=10) as response:
            answer = json.loads(response.read().decode())
    assert "still here" in json.dumps(answer)
