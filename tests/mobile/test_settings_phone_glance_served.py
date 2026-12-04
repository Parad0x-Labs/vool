"""Phone and chat apps opens with whether the phone door is open, away from home too, and what is paired.

A real daemon with the phone listener up pairs a phone over the sealed door; the card counts it as the
phone panel below does, and the away-from-home item stays off until it is switched on.
"""
from __future__ import annotations

from tests import served_browser
from tests._phone_turn_rig import PhoneDaemon
from tests._reader_served_rig import CapturingProvider


def test_phone_glance_counts_a_paired_phone(tmp_path):
    with CapturingProvider() as provider:
        daemon = PhoneDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            daemon.pair()
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#phone", wait_until="networkidle")
                page.wait_for_function("() => document.querySelectorAll('.vs-status-item').length === 4 && "
                                       "![...document.querySelectorAll('.vs-status-item .vs-chip')].some(c => c.textContent === 'Loading…')")
                glance = page.evaluate("() => [...document.querySelectorAll('.vs-status-item')].map(b => [b.querySelector('.vs-status-label').textContent, b.querySelector('.vs-chip').textContent])")
                assert glance == [["Use VOOL from my phone", "On"], ["Also use VOOL away from home", "Off"], ["Paired phones", "1"], ["Chat apps", "0"]], glance
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
