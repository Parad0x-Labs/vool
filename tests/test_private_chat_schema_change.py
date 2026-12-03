"""A table created elsewhere at start-up must not make an ordinary chat read as private."""
import sqlite3

import pytest


class _SchemaChangedOnce:
    """A connection whose first statement fails the way SQLite does while another store adds a table."""

    failures = 1

    def __init__(self, conn):
        self._conn = conn

    def execute(self, *args):
        if _SchemaChangedOnce.failures:
            _SchemaChangedOnce.failures -= 1
            raise sqlite3.OperationalError("database schema has changed")
        return self._conn.execute(*args)

    def __getattr__(self, name):
        return getattr(self._conn, name)


@pytest.fixture
def store(tmp_path, monkeypatch):
    from core import private_chat

    path = tmp_path / "vool.db"
    monkeypatch.setattr(private_chat, "get_connection", lambda: _SchemaChangedOnce(sqlite3.connect(path)))
    return private_chat


def test_an_ordinary_chat_is_not_private_after_a_schema_change(store):
    _SchemaChangedOnce.failures = 1
    assert store.is_private("chat-a") is False


def test_turning_private_on_survives_a_schema_change(store):
    _SchemaChangedOnce.failures = 1
    assert store.set_private("chat-b", True) is True
    _SchemaChangedOnce.failures = 1
    assert store.is_private("chat-b") is True


def test_a_store_that_stays_broken_still_fails_closed(store):
    _SchemaChangedOnce.failures = 99
    assert store.is_private("chat-c") is True
