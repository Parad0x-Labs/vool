"""Memory & Personalisation opens with whether VOOL is learning, the name it uses and how much it keeps.

The card reads the same profile answer as the panel below it, so saving a name or pausing memory there
shows on the card at once.
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser


def _glance(page) -> list:
    return page.evaluate("() => [...document.querySelectorAll('.vs-status-item .vs-chip')].map(c => c.textContent)")


def test_memory_glance_follows_the_name_and_the_pause(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#memory", wait_until="networkidle")
                page.wait_for_function("() => document.querySelectorAll('.vs-status-item').length === 3 && "
                                       "![...document.querySelectorAll('.vs-status-item .vs-chip')].some(c => c.textContent === 'Loading…')")
                assert _glance(page) == ["On", "Not set", "0"], _glance(page)

                page.fill("#profileNameInput", "Robin")
                page.click("#profileNameSave")
                page.wait_for_function("() => [...document.querySelectorAll('.vs-status-item .vs-chip')].map(c => c.textContent).join('|') === 'On|Robin|1'", timeout=20000)

                page.click("#profilePauseBtn")
                page.wait_for_function("() => document.querySelector('.vs-status-item .vs-chip').textContent === 'Paused'", timeout=20000)
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
