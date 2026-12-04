"""Email and Calendars open with each account's state, in the words the account's own card uses.

Email is read from a fresh daemon (no account, sending not held). The calendar answer is served to the
page in the shape GET /api/calendar/accounts gives (one Mac calendar whose access was refused, one
online account that read its calendars), because adding a real calendar account here would ask the
Mac for calendar access or need a live server. The card flags only the account that needs a look.
"""
from __future__ import annotations

import json

from tests import _reader_served_rig as rig
from tests import served_browser

ACCOUNTS = {"ok": True, "accounts": [
    {"account_id": "cal-a", "provider": "eventkit", "label": "Apple Calendar on this Mac", "status": "denied",
     "status_detail": "VOOL has not been given access to Apple Calendar yet.", "sync_enabled": True, "alerts_enabled": True,
     "calendars": [], "capability": {"label": "Apple Calendar"}},
    {"account_id": "cal-b", "provider": "caldav", "label": "Work calendar", "status": "connected", "status_detail": "",
     "sync_enabled": True, "alerts_enabled": True, "last_sync_ok_at": "2026-12-04T07:02:25+00:00",
     "calendars": [{"id": "w1", "name": "Work", "present": True, "selected": True}], "capability": {"label": "CalDAV"}},
]}


def _glance(page) -> list:
    page.wait_for_function("() => document.querySelectorAll('.vs-status-item').length && "
                           "![...document.querySelectorAll('.vs-status-item .vs-chip')].some(c => c.textContent === 'Loading…')")
    return page.evaluate("""() => [...document.querySelectorAll('.vs-status-item')].map(b => [b.querySelector('.vs-status-label').textContent,
                              b.querySelector('.vs-chip').textContent, b.querySelector('.vs-chip').classList.contains('warn')])""")


def test_email_and_calendar_glance(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.route("**/api/calendar/accounts", lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(ACCOUNTS))
                           if route.request.method == "GET" else route.continue_())
                page.goto(daemon.base_url + "/settings#email", wait_until="networkidle")
                assert _glance(page) == [["Email accounts", "None yet", False], ["Sending", "Not held", False]]
                assert page.locator(".vs-status-sum").text_content() == "All set"

                page.evaluate("() => go('calendars')")
                page.wait_for_function("() => document.querySelector('#paneTitle').textContent === 'Calendars'")
                glance = _glance(page)
                assert glance == [["Apple Calendar on this Mac", "Access refused", True], ["Work calendar", "Connected", False]], glance
                assert page.locator(".vs-status-sum").text_content() == "1 to look at"
                page.locator(".vs-status-item").first.click()
                page.wait_for_selector(".row[data-row=calendar_accounts_panel].hit")
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
