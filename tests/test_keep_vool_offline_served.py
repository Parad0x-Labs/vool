"""Served proof: one "Keep VOOL offline" switch, and turning it off restores exactly what was on before.

SETTINGS-AUDIT 2026-12-04 fix 2: staying offline was spread over several rows, local-only mode had no
switch in Settings, and leaving it turned web lookups and going online on its own back ON whatever
the person had chosen.
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser


def _boundary(daemon):
    import json
    from urllib.request import urlopen

    with urlopen(daemon.base_url + "/api/onboarding/pact?view=boundary", timeout=30) as response:
        return json.loads(response.read().decode())


def _switch(page, name):
    return page.get_by_role("switch", name=name, exact=True)


def test_keep_offline_pauses_everything_and_gives_back_only_what_was_on(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        daemon.switch_web_lookups_on()
        try:
            daemon.start(timeout=120)
            before = _boundary(daemon)
            assert before["allow_web_fallback"] is True and before["outbound_enabled"] is False and not before["local_only_mode"], before
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 1000})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#permissions", wait_until="networkidle")
                offline = _switch(page, "Keep VOOL offline")
                assert offline.get_attribute("aria-checked") == "false"
                offline.click()
                page.wait_for_function("() => document.querySelector('[data-row=keep_offline] [role=switch]').getAttribute('aria-checked') === 'true'", timeout=20000)
                during = _boundary(daemon)
                assert during["local_only_mode"] is True and during["allow_web_fallback"] is False and during["outbound_enabled"] is False, during
                web = _switch(page, "Web lookups")
                assert web.get_attribute("aria-checked") == "false" and web.is_disabled()
                assert "Keep VOOL offline is on" in page.locator("[data-row=web_lookups]").inner_text()

                _switch(page, "Keep VOOL offline").click()
                page.wait_for_function("() => document.querySelector('[data-row=keep_offline] [role=switch]').getAttribute('aria-checked') === 'false'", timeout=20000)
                after = _boundary(daemon)
                # Back the way it was: web lookups on (it was on), going online on its own still off (it was off).
                assert after["local_only_mode"] is False and after["allow_web_fallback"] is True and after["outbound_enabled"] is False, after
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
