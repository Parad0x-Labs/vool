"""Models & Providers opens with the model asked first, how many local models are ready, and the cloud tools switch.

Each item reads the same answer its own setting shows, and opens it with one click, even when the
setting sits in the closed "More settings" fold.
"""
from __future__ import annotations

import json
from urllib.request import urlopen

from tests import _reader_served_rig as rig
from tests import served_browser


def _glance(page) -> dict:
    return page.evaluate(
        """() => Object.fromEntries([...document.querySelectorAll('.vs-status-item')].map(b =>
             [b.dataset.statusRow, b.querySelector('.vs-chip').textContent]))"""
    )


def test_models_glance_reads_what_the_rows_show_and_opens_a_folded_switch(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            with urlopen(daemon.base_url + "/api/models/local", timeout=60) as response:
                local = json.load(response)["models"]
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#models", wait_until="networkidle")
                page.wait_for_function("() => [...document.querySelectorAll('.vs-status-item .vs-chip')].every(c => c.textContent !== 'Loading…')")

                glance = _glance(page)
                assert list(glance) == ["model_pin", "local_models", "model_own_tools"], glance
                assert glance["model_pin"] == "VOOL picks for each chat", glance  # nothing pinned on a fresh copy
                ready = sum(1 for m in local if m.get("readiness") == "ready")
                assert glance["local_models"] == (f"{ready} of {len(local)} ready" if local else "None on this computer"), glance
                assert glance["model_own_tools"] == "Off", glance

                # The switch is folded away; its item opens the fold at it, and the card follows the press.
                assert not page.locator("details.vs-adv").evaluate("d => d.open")
                page.locator(".vs-status-item[data-status-row=model_own_tools]").click()
                page.wait_for_function("() => document.querySelector('details.vs-adv').open")
                page.locator(".row[data-row=model_own_tools] button.sw").click()
                page.wait_for_selector(".vs-status-item[data-status-row=model_own_tools] .vs-chip.on", timeout=20000)
                with urlopen(daemon.base_url + "/api/settings/prefs", timeout=60) as response:
                    assert json.load(response)["model_own_tools"] is True
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
