"""Served proof: a phone that may read chats is not thereby allowed to rename, archive or delete them.

"Read chat history" also let a phone rename, archive and delete the owner's chats (SETTINGS-AUDIT
2026-12-04). Managing chats is now its own right, shown beside it under Advanced: on from pairing
as before, and switched off on its own without taking reading away.
"""
from __future__ import annotations

import json

import pytest

from tests._phone_turn_rig import PhoneDaemon
from tests._reader_served_rig import CapturingProvider
from tests.served_browser import launch_chromium


@pytest.fixture(scope="module")
def phone(tmp_path_factory):
    root = tmp_path_factory.mktemp("manage-chats")
    daemon = PhoneDaemon(root / "vool", provider=CapturingProvider(), env_extra={"HOME": str(root)})
    daemon.start()
    try:
        daemon.pair()
        yield daemon
    finally:
        daemon.stop()


def _rules(daemon):
    return json.loads((daemon.home / "data" / "mobile_companion" / "state.json").read_text())["devices"][daemon.device_id]["rules"]


def test_reading_and_managing_are_separate_rights(phone):
    assert _rules(phone)["manage_chats"] is True and _rules(phone)["history"] is True
    turn = phone.phone_turn("hello from the phone")
    chat = str(turn.get("chat_id") or turn.get("vool_session_id") or "")
    assert chat, turn
    renamed = phone.phone_action("chats.rename", {"chat_id": chat, "title": "Phone chat"})
    assert not renamed.get("error"), renamed

    manager, browser = launch_chromium()
    try:
        page = browser.new_page(viewport={"width": 1280, "height": 1000})
        page.goto(f"{phone.base_url}/settings#phone", wait_until="networkidle")
        device = page.locator(f"section.phone-device[data-device='{phone.device_id}']")
        device.locator("details.phone-advanced > summary").click()
        box = device.get_by_label("Rename, archive and delete chats", exact=True)
        assert box.is_checked()
        box.uncheck()
        device.get_by_role("button", name="Save permissions").click()
        page.wait_for_timeout(2000)
    finally:
        browser.close()
        manager.stop()
    assert _rules(phone)["manage_chats"] is False and _rules(phone)["history"] is True

    listed = phone.phone_action("chats.list", {})
    assert not listed.get("error"), listed
    refused = phone.phone_action("chats.rename", {"chat_id": chat, "title": "Renamed again"})
    assert refused.get("error") == "http_403", refused


def test_a_phone_paired_before_keeps_what_reading_gave_it():
    from core.mobile_companion.policy import enabled

    assert enabled({"rules": {"history": True}}, "manage_chats") is True
    assert enabled({"rules": {"history": False}}, "manage_chats") is False
    assert enabled({"rules": {"history": True, "manage_chats": False}}, "manage_chats") is False
