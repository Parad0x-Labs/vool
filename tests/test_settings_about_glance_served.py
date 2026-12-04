"""About & Diagnostics opens with VOOL Doctor's result part by part, then the version and updates.

The card shows each part in the words the check's own list uses, and follows "Check again".
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser

LISTED = "() => [...document.querySelectorAll('[data-testid=doctor-list] .doctor-item')].map(i => [i.querySelector('b').textContent, i.querySelector('.doctor-state').textContent])"
GLANCE = "() => [...document.querySelectorAll('.vs-status-item')].map(b => [b.querySelector('.vs-status-label').textContent, b.querySelector('.vs-chip').textContent])"


def test_about_glance_is_the_doctor_result(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#about", wait_until="networkidle")
                page.wait_for_selector("[data-testid=doctor-list] .doctor-item")
                page.wait_for_function("() => document.querySelector('.vs-status-item .vs-status-label').textContent !== 'Check VOOL'")
                listed, glance = page.evaluate(LISTED), page.evaluate(GLANCE)
                assert listed and glance[:len(listed)] == listed, (glance, listed)
                assert [g[0] for g in glance[len(listed):]] == ["Version", "App updates"], glance
                needs = sum(1 for _, state in listed if state in {"Needs attention", "Could not check"})
                assert page.locator(".vs-status-sum").text_content() == (f"{needs} to look at" if needs else "All set")

                page.locator("[data-testid=doctor-run]").click()
                page.wait_for_function("() => !document.querySelector('[data-testid=doctor-run]').disabled")
                assert page.evaluate(GLANCE)[:len(listed)] == page.evaluate(LISTED)
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
