"""Notifications opens with the Mac copy of alerts, quiet hours, new-mail alerts and sound.

The notifications panel shares its reads with the card, so turning quiet hours on in the panel shows the
hours on the card at once.
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser


def _glance(page) -> dict:
    return page.evaluate("() => Object.fromEntries([...document.querySelectorAll('.vs-status-item')].map(b => [b.querySelector('.vs-status-label').textContent, b.querySelector('.vs-chip').textContent]))")


def test_notifications_glance_follows_quiet_hours(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#notifications", wait_until="networkidle")
                page.wait_for_function("() => document.querySelectorAll('.vs-status-item').length >= 3 && "
                                       "![...document.querySelectorAll('.vs-status-item .vs-chip')].some(c => c.textContent === 'Loading…')")
                glance = _glance(page)
                assert glance["Quiet hours"] == "Off" and glance["Sound"] in {"On", "Off"}, glance
                assert "New mail alerts" in glance, glance

                page.locator("label.vns-toggle", has_text="Quiet hours from").locator("input").check()
                page.wait_for_function("() => [...document.querySelectorAll('.vs-status-item')].some(b => b.textContent.includes('22:00–07:00'))", timeout=20000)
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
