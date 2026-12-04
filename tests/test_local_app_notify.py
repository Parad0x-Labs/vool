"""A local app notifies the owner through VOOL's bell (and from there macOS and the phone).

Served through the same dispatcher the app uses. The door is owner-local, same-origin, bounded and replay-safe.
"""
from __future__ import annotations

import json

import pytest

from tests.pa_beta_gate._pc_calendar_rig import api_get, api_post, bell, prepare_home


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("VOOL_MODEL_RADAR_POLLER", "0")
    from core.operator import local_app_notify

    local_app_notify._SENT.clear()
    return prepare_home(tmp_path, monkeypatch)


def _post(body, *, host="127.0.0.1", headers=None):
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_post

    res = dispatch_post(path="/api/notifications/local", body=body, headers=headers or {"content-type": "application/json"},
                        runtime=RuntimeServices(display_name="N"), model_name="vool", workspace_root_provider=lambda: "/tmp",
                        client_host=host)
    return res.status, json.loads(res.body.decode("utf-8"))


def test_a_notice_lands_in_the_bell_named_by_its_app(home):
    status, out = _post({"app": "Trading desk", "title": "3 losses in a row", "body": "Real money lost its last 3 bets.", "key": "streak:42"})
    assert status == 200 and out["ok"] and out["created"], out
    [item] = [i for i in bell()["items"] if i["source_kind"] == "local_app"]
    assert item["title"] == "Trading desk: 3 losses in a row" and item["body"] == "Real money lost its last 3 bets."


def test_a_replay_adds_nothing(home):
    body = {"app": "Trading desk", "title": "Big win", "key": "win:7"}
    assert _post(body)[1]["created"] is True
    again = _post(body)[1]
    assert again["ok"] and again["created"] is False
    assert len([i for i in bell()["items"] if i["source_kind"] == "local_app"]) == 1


def test_only_the_owners_own_session_and_page_may_post(home):
    assert _post({"app": "x", "title": "t", "key": "k"}, host="192.168.1.20")[0] == 403
    status, out = _post({"app": "x", "title": "t", "key": "k"},
                        headers={"content-type": "application/json", "origin": "http://evil.example", "host": "127.0.0.1:11435"})
    assert status == 403 and not out["ok"]
    assert _post({"app": "x", "title": "t", "key": "k"}, headers={"content-type": "text/plain"})[0] == 415


@pytest.mark.parametrize("body", [
    {"title": "no app", "key": "k"},
    {"app": "x", "key": "k"},
    {"app": "x", "title": "no key"},
    {"app": "x", "title": "t" * 121, "key": "k"},
    {"app": "x", "title": "t", "key": "k", "body": "b" * 501},
    {"app": "../etc", "title": "t", "key": "k"},
    {"app": "x", "title": "t", "key": "k", "open": "https://example.com"},
])
def test_bad_notices_are_refused_with_a_reason(home, body):
    status, out = _post(body)
    assert status == 400 and not out["ok"] and out["error"]


def test_a_runaway_app_is_capped(home):
    from core.operator.local_app_notify import MAX_PER_WINDOW

    for n in range(MAX_PER_WINDOW):
        assert _post({"app": "Noisy", "title": f"n{n}", "key": f"k{n}"})[0] == 200
    status, out = _post({"app": "Noisy", "title": "one more", "key": "k-extra"})
    assert status == 429 and "not added" in out["error"]
    assert _post({"app": "Quiet", "title": "still fine", "key": "k1"})[0] == 200       # one app's cap is its own


def test_the_notice_goes_to_macos_with_its_own_wording(home):
    from core.operator.native_notifications import GENERIC_BODY, NATIVE_KINDS

    assert "local_app" in NATIVE_KINDS and GENERIC_BODY["local_app"]


def test_the_phone_gets_it_as_an_inbox_item(home):
    from core.mobile_companion.notifications import _project
    from core.operator import notification_center

    _post({"app": "Trading desk", "title": "Daily loss limit hit", "key": "loss:1"})
    [item] = [i for i in bell()["items"] if i["source_kind"] == "local_app"]
    event = _project(notification_center.load_item(item["notification_id"]))
    assert event["event_type"] == "desktop_inbox" and event["detail"] == "Trading desk: Daily loss limit hit"
