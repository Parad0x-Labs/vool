"""Settings > Privacy & Permissions: one "Extra privacy" switch, and Customize for each choice under it.

sls 2026-12-07: "privacy on and off one switch and expand for your setting to tick what you want to restrict
or permit, so nerds can play with it and ordinary people can just check one step". Proven on the served
Settings page in a real browser, against the doors each choice already has:

- Default (nothing chosen): Off, files go straight to the model picked; nothing goes online.
- On: the file preview is on, and Web lookups, web pages and going online on its own are off.
- A tick that differs from both reads "Custom"; the switch from Custom goes to On.
- Off from On turns the preview off and nothing else: the switch never puts VOOL online.
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser


def _json(page, url):
    return page.evaluate("async (u) => (await fetch(u, {cache: 'no-store'})).json()", url)


def _state(page):
    disclosure = _json(page, "/api/disclosure/settings")
    boundary = _json(page, "/api/onboarding/pact?view=boundary")
    browser = _json(page, "/api/browser/settings")
    return {"preview": disclosure["preview_enabled"], "web_lookups": boundary["allow_web_fallback"],
            "automatic_checks": boundary["outbound_enabled"], "live_browser": browser["enabled"]}


def test_one_switch_and_customize_write_each_choice_through_its_own_door(tmp_path):
    with rig.CapturingProvider(default="ok") as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#permissions", wait_until="networkidle")
                switch = page.locator("#privacyMainSwitch")
                switch.wait_for(timeout=15000)
                page.wait_for_function("() => document.getElementById('privacyMainSwitch').dataset.mode", timeout=10000)
                assert switch.get_attribute("data-mode") == "off"
                assert "straight to the model" in page.locator("#privacyMainState").inner_text()
                assert _state(page) == {"preview": False, "web_lookups": False, "automatic_checks": False, "live_browser": False}

                switch.click()
                page.wait_for_function("() => document.getElementById('privacyMainSwitch').dataset.mode === 'on' && !document.getElementById('privacyMainSwitch').disabled", timeout=10000)
                assert switch.get_attribute("aria-checked") == "true"
                assert _state(page)["preview"] is True

                # Customize: a person who also wants web lookups. The switch says Custom.
                page.locator("#privacyCustomize > summary").click()
                page.locator("input[data-privacy-part='web_lookups']").check()
                page.wait_for_function("() => document.getElementById('privacyMainSwitch').dataset.mode === 'custom' && !document.getElementById('privacyMainSwitch').disabled", timeout=10000)
                assert _state(page) == {"preview": True, "web_lookups": True, "automatic_checks": False, "live_browser": False}
                assert page.locator("input[data-privacy-part='live_browser']").is_enabled()

                # From Custom, the one switch goes to On: everything back to the private side.
                switch.click()
                page.wait_for_function("() => document.getElementById('privacyMainSwitch').dataset.mode === 'on' && !document.getElementById('privacyMainSwitch').disabled", timeout=10000)
                assert _state(page) == {"preview": True, "web_lookups": False, "automatic_checks": False, "live_browser": False}

                # Off from On: the preview goes off and nothing goes online because of it.
                switch.click()
                page.wait_for_function("() => document.getElementById('privacyMainSwitch').dataset.mode === 'off' && !document.getElementById('privacyMainSwitch').disabled", timeout=10000)
                assert _state(page) == {"preview": False, "web_lookups": False, "automatic_checks": False, "live_browser": False}
                assert "Saved" in page.locator("[data-row='privacy_main']").inner_text()

                # Read back after a reload: what the doors hold, not what the page remembered.
                page.reload(wait_until="networkidle")
                page.wait_for_function("() => document.getElementById('privacyMainSwitch') && document.getElementById('privacyMainSwitch').dataset.mode === 'off'", timeout=10000)
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
