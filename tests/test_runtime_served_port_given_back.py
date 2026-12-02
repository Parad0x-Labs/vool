"""A port this runtime stopped serving is not refused forever.

CI shard 5 on #304: an earlier browser test registered its served port and never gave it back. The OS then
handed that freed port to the next test's fixture site, and the owner's approved navigate to that site came
back destination_refused, as if it were this runtime's own chat and owner doors.
"""
import socket

from core.runtime_served_origins import (
    DEFAULT_API_PORT,
    register_served_port,
    runtime_origin_refusal,
    unregister_served_port,
)


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def test_a_served_port_is_refused_while_served_and_open_once_given_back():
    port = _free_port()
    url = f"http://127.0.0.1:{port}/"
    assert runtime_origin_refusal(url) == ""
    register_served_port(port)
    try:
        assert runtime_origin_refusal(url).startswith("refused:")
    finally:
        unregister_served_port(port)
    assert runtime_origin_refusal(url) == ""


def test_the_default_api_port_stays_refused():
    unregister_served_port(DEFAULT_API_PORT)
    assert runtime_origin_refusal(f"http://localhost:{DEFAULT_API_PORT}/").startswith("refused:")
