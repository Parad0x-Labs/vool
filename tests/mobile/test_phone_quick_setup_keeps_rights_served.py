"""Served proof: the phone's quick setup never switches back on a right the owner switched off.

A real daemon, a phone paired through the sealed QR claim (tests._phone_turn_rig), and the owner's own
clicks in Settings in a real browser. Before the fix, Done sent chat, chat history, attachments and
alerts as on with every save, so a file-only change quietly restored rights switched off under Advanced.
"""
from __future__ import annotations

import json

import pytest

from tests._phone_turn_rig import PhoneDaemon
from tests._reader_served_rig import CapturingProvider
from tests.served_browser import launch_chromium


@pytest.fixture(scope="module")
def phone(tmp_path_factory):
    root = tmp_path_factory.mktemp("phone-quick")
    (root / "home" / "Documents").mkdir(parents=True)
    daemon = PhoneDaemon(root / "vool", provider=CapturingProvider(), env_extra={"HOME": str(root / "home")})
    daemon.start()
    try:
        daemon.pair()
        yield daemon
    finally:
        daemon.stop()


def _rules(daemon) -> dict:
    state = json.loads((daemon.home / "data" / "mobile_companion" / "state.json").read_text())
    return state["devices"][daemon.device_id]["rules"]


def _switch_off_under_advanced(page, device, device_id, rights):
    device.locator("details.phone-advanced > summary").click()
    for right in rights:
        device.locator(f"input[data-right='{right}']").uncheck()
    device.get_by_role("button", name="Save permissions").click()
    # The save is done only once the page has reloaded the device and drawn it again: the button is
    # disabled until then. A set-up phone already shows its ready line, so waiting for that line alone
    # let Change open the quick setup on the old permission revision, and Done then lost to the save.
    page.wait_for_function(
        """id => {
            const row = document.querySelector(`section.phone-device[data-device='${id}']`);
            const button = row && [...row.querySelectorAll('button')].find(b => b.textContent.trim() === 'Save permissions');
            return !!button && !button.disabled;
        }""",
        arg=device_id,
    )


def test_done_changes_only_what_its_choices_changed(phone):
    manager, browser = launch_chromium()
    try:
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page.goto(f"{phone.base_url}/settings#phone", wait_until="networkidle")
        device = page.locator(f"section.phone-device[data-device='{phone.device_id}']")
        assert all(_rules(phone)[name] for name in ("chat", "history", "attachments", "alerts")), "pairing gives the basics"

        _switch_off_under_advanced(page, device, phone.device_id, ("history", "alerts"))
        page.wait_for_function("() => document.querySelector('.phone-quick-set')")
        assert not _rules(phone)["history"] and not _rules(phone)["alerts"]

        device.get_by_role("button", name="Change").click()
        device.get_by_role("radio", name="Only the folders I choose").check()
        device.locator(".phone-quick textarea").fill("~/Documents")
        device.get_by_role("button", name="Done").click()
        page.wait_for_function("() => document.querySelector('.phone-quick-ready, .phone-quick-set')")
        page.wait_for_timeout(500)
        rules = _rules(phone)
        assert rules["computer_tools"] is True, rules
        assert rules["history"] is False and rules["alerts"] is False, rules
        assert rules["chat"] is True and rules["attachments"] is True, rules

        # Chat itself off: the phone still counts as set up, and a models change leaves chat off.
        page.goto(f"{phone.base_url}/settings#phone", wait_until="networkidle")
        device = page.locator(f"section.phone-device[data-device='{phone.device_id}']")
        _switch_off_under_advanced(page, device, phone.device_id, ("chat",))
        page.wait_for_function("() => document.querySelector('.phone-quick-set')")
        device.get_by_role("button", name="Change").click()
        device.get_by_role("radio", name="Look things up online").check()
        device.get_by_role("button", name="Done").click()
        page.wait_for_function("() => document.querySelector('.phone-quick-ready, .phone-quick-set')")
        page.wait_for_timeout(500)
        rules = _rules(phone)
        assert rules["paid_services"] is True and rules["chat"] is False and rules["history"] is False, rules
    finally:
        browser.close()
        manager.stop()
