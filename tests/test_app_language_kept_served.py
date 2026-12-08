"""The language picker, proven on the served app in a real browser.

Picking a language in Settings reloads into it, and a window that never saw the page's cookie
(the Mac app's windows share a WebKit store thrown away on quit: a reopened Settings or a restart
starts with none) still opens Settings and the chat in that language.
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser


def _guard(page, base_url):
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", lambda route: route.continue_()
               if route.request.url.startswith(base_url) else route.abort())
    return errors


LANG = "document.documentElement.getAttribute('lang')"


def test_a_picked_language_survives_a_window_with_no_cookie(tmp_path):
    with rig.CapturingProvider(default="ok") as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                context = browser.new_context(viewport={"width": 1280, "height": 800})
                settings = context.new_page()
                errors = _guard(settings, daemon.base_url)
                settings.goto(daemon.base_url + "/settings", wait_until="domcontentloaded")
                settings.wait_for_selector("#uiLocaleSelect option[value='de']", state="attached", timeout=10000)
                assert settings.evaluate(LANG) == "en"
                # The pick saves the choice, then reloads. Wait for the reloaded page itself: a navigation
                # the Settings page makes on its own (its group hash) can come first and would be caught by
                # a navigation wait while the old English document is still showing (CI shard 4).
                settings.select_option("#uiLocaleSelect", "de")
                settings.wait_for_function(f"{LANG} === 'de'", timeout=15000)
                settings.wait_for_load_state("domcontentloaded")
                assert not errors, errors
                context.close()

                # A new window store: no cookie at all, like a reopened Mac window or a restart.
                fresh = browser.new_context(viewport={"width": 1280, "height": 800})
                assert fresh.cookies() == []
                for path in ("/settings", "/chat"):
                    page = fresh.new_page()
                    page_errors = _guard(page, daemon.base_url)
                    page.goto(daemon.base_url + path, wait_until="domcontentloaded")
                    assert page.evaluate(LANG) == "de", path
                    assert not page_errors, (path, page_errors)
                fresh.close()
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
