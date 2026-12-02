"""A phone that has sent its whole request head is never the "slow sender" the listener drops.

When every slot is busy the listener frees one by dropping the slowest sender. A connection whose
head the server has not parsed yet used to count as having sent nothing, so the phone that
connected first (the oldest) went first, even with its whole head and body waiting unread for a
handler thread that had not started yet. Seen on CI as a dropped 1 MB upload under header churn.
"""
from __future__ import annotations

import socket
import time
from http.server import BaseHTTPRequestHandler

import pytest

from core.mobile_companion import listener

HEAD = b"POST /api/mobile/companion HTTP/1.1\r\nHost: phone\r\nContent-Length: 4\r\n\r\nbody"
DRIP = b"POST /api/mobile/companion HTTP/1.1\r\nX-Drip: "


@pytest.fixture
def server():
    value = listener._Server(("127.0.0.1", 0), BaseHTTPRequestHandler)
    pairs = []
    yield value, pairs
    value.server_close()
    for pair in pairs:
        for end in pair:
            end.close()


def _connection(value, pairs, sent: bytes, *, source: str, age: float, **progress):
    ours, theirs = socket.socketpair()
    pairs.append((ours, theirs))
    theirs.sendall(sent)
    value.reading[ours] = {"source": source, "started": time.monotonic() - age, "bytes": 0, "body": False, **progress}
    return ours, theirs


def _dropped(theirs) -> bool:
    theirs.settimeout(1)
    try:
        return theirs.recv(1) == b""
    except TimeoutError:
        return False


def test_an_unread_whole_head_outranks_drippers_that_came_later(server):
    value, pairs = server
    phone = _connection(value, pairs, HEAD, source="10.0.0.2", age=3.0)
    drips = [_connection(value, pairs, DRIP, source="127.0.0.1", age=age) for age in (2.0, 1.5, 1.0)]
    assert value._evict_slow_sender("127.0.0.9") is True
    assert phone[0] in value.reading, "the phone with its whole head sent was dropped"
    assert drips[0][0] not in value.reading and _dropped(drips[0][1]), "the oldest dripper is the one dropped"
    assert all(drip[0] in value.reading for drip in drips[1:])
    assert not _dropped(phone[1])


def test_a_parsed_head_is_kept_and_only_whole_heads_leave_nothing_to_drop(server):
    value, pairs = server
    # The handler already read this head out of the socket and parsed it.
    parsed = _connection(value, pairs, b"", source="10.0.0.3", age=4.0, head=True)
    waiting = _connection(value, pairs, HEAD, source="10.0.0.2", age=3.0)
    assert value._evict_slow_sender("127.0.0.9") is False
    assert parsed[0] in value.reading and waiting[0] in value.reading


def test_a_head_that_never_ends_is_still_a_dripper(server):
    value, pairs = server
    # A head padded with complete header lines but no blank line is still being dripped.
    padded = _connection(value, pairs, DRIP + b"a\r\nX-More: b\r\n", source="10.0.0.4", age=2.0)
    assert value._evict_slow_sender("127.0.0.9") is True
    assert padded[0] not in value.reading and _dropped(padded[1])
