"""A new home's forget list key is written byte for byte, whatever bytes it holds.

On Windows ``os.open`` opens in text mode unless asked for binary, so a key byte 0x0A was written as
``\\r\\n``: the key file came out longer than 32 bytes and every later read refused it as damaged. One fresh
home in about eight drew such a byte. The Windows release gauntlet runs this file."""

from __future__ import annotations

import os

import pytest

from core.memory import forget_marks

# 32 bytes holding a line feed, a carriage return, a CR LF pair and a Ctrl-Z (text-mode end of file on Windows).
_KEY_WITH_TEXT_BYTES = b"\n\x01\r\n\x02\x1a" + bytes(range(0x30, 0x30 + 25)) + b"\n"


@pytest.fixture
def fresh_home(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    real_urandom = os.urandom

    def urandom(n: int) -> bytes:
        return _KEY_WITH_TEXT_BYTES if n == 32 else real_urandom(n)

    monkeypatch.setattr(forget_marks.os, "urandom", urandom)
    yield home
    forget_marks._HOME_KEYS.pop(home.resolve(), None)


def test_a_key_with_line_feed_bytes_reads_back_unchanged(fresh_home):
    assert len(_KEY_WITH_TEXT_BYTES) == 32

    key_id, key = forget_marks.home_key(fresh_home, create=True)

    assert key == _KEY_WITH_TEXT_BYTES
    key_file = fresh_home / ".forget-authority" / forget_marks._KEY_FILE
    assert key_file.read_bytes() == _KEY_WITH_TEXT_BYTES


def test_the_same_key_opens_again_after_a_restart(fresh_home):
    first = forget_marks.home_key(fresh_home, create=True)
    forget_marks._HOME_KEYS.pop(fresh_home.resolve(), None)

    again = forget_marks.home_key(fresh_home, create=False)

    assert again == first
