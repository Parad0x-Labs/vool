"""Settings search finds a choice drawn inside a panel, and opens the panel at it.

Before: the search read only each row's own name, help and search words. A choice drawn inside a
panel ("Attachments in this project" in the project cloud rules, "Quiet hours" in notifications, the
Telegram tab of the phone page) was not found, so "attachments", "email alerts" or "turn off the
internet" said nothing matched, and "Telegram" opened API Keys instead of the phone page.

The panel index is read from the page's own script (core/settings_search_index.py), so these
queries are typed the way a person would, never matched against a list of known phrasings.
"""
from __future__ import annotations

import json
from urllib.request import Request, urlopen

from tests import _reader_served_rig as rig
from tests import served_browser


def _search(page, query: str) -> dict:
    page.fill("#search", "")
    page.fill("#search", query)
    page.wait_for_timeout(1500)
    return page.evaluate(
        """(q) => { q = q.trim().toLowerCase(); const pick = preferredRow(q) || bestRow(q);
             const nested = document.querySelector('.hit-nested');
             return {section: document.querySelector('#paneTitle').textContent, row: pick ? pick.id : null,
                     nested: nested ? nested.textContent.trim() : null}; }""",
        query,
    )


def test_search_reaches_choices_inside_panels(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            folder = tmp_path / "Garden"
            folder.mkdir()
            request = Request(daemon.base_url + "/api/projects", data=json.dumps({"name": "Garden", "root": str(folder)}).encode(),
                              headers={"Content-Type": "application/json"}, method="POST")
            with urlopen(request, timeout=60) as response:
                assert response.status == 200
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings", wait_until="networkidle")

                found = _search(page, "attachments")
                assert found["row"] == "cloud_disclosure", found
                assert found["nested"] and "attachments in this project" in found["nested"].lower(), found

                found = _search(page, "quiet hours")
                assert found["row"] == "notifications_panel", found
                assert found["nested"] and "quiet hours" in found["nested"].lower(), found

                assert _search(page, "Telegram")["row"] == "phone_access"
                assert _search(page, "stop going online")["row"] == "automatic_checks"
                # "Keep VOOL offline" is the one switch for it.
                assert _search(page, "turn off the internet")["row"] == "keep_offline"
                assert _search(page, "email alerts")["row"] == "notifications_panel"
                # A choice inside a panel, typed in another app language: found by its German label.
                with page.expect_navigation(wait_until="networkidle"):
                    page.locator("#uiLocaleSelect").select_option("de")
                found = _search(page, "stille stunden")
                assert found["row"] == "notifications_panel", found
                # Theme exists (Appearance), so no "there is no theme" note.
                assert _search(page, "dark mode")["row"] == "appearance_theme"
                assert errors == []
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
