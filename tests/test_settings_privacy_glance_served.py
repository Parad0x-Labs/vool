"""Privacy & Permissions opens with what is on, one click from each setting, and keeps rarely used settings folded.

The status card reads the same answers its rows show, so a switch pressed further down the page is
reflected at once; a search or a link to a folded setting opens the fold instead of hiding the match.
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser


def _glance(page) -> dict:
    return page.evaluate(
        """() => Object.fromEntries([...document.querySelectorAll('.vs-status-item')].map(b =>
             [b.dataset.statusRow, b.querySelector('.vs-chip').textContent]))"""
    )


def test_privacy_glance_follows_the_switches_and_the_fold_opens_for_a_match(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(daemon.base_url + "/settings#permissions", wait_until="networkidle")
                page.wait_for_selector(".vs-status-item[data-status-row=web_lookups] .vs-chip.off")

                glance = _glance(page)
                assert set(glance) == {"autonomy_mode", "web_lookups", "live_browser", "automatic_checks", "private_web"}, glance
                assert "—" not in glance["autonomy_mode"], glance  # the option's name, not its explanation
                assert all(v != "Could not read" for v in glance.values()), glance

                # Rarely used settings sit in one closed fold at the end of the page.
                fold = page.locator("section.vs-adv-card details.vs-adv")
                assert fold.count() == 1 and not fold.evaluate("d => d.open")
                assert fold.locator(".row[data-row=private_web]").count() == 1

                # A switch pressed lower on the page shows on the card without a reload.
                page.locator(".row[data-row=web_lookups] button.sw").click()
                page.wait_for_selector(".vs-status-item[data-status-row=web_lookups] .vs-chip.on", timeout=20000)

                # The card's item opens its setting.
                page.locator(".vs-status-item[data-status-row=automatic_checks]").click()
                page.wait_for_selector(".row[data-row=automatic_checks].hit")

                # A jump chip brings its card into view.
                page.evaluate("() => { document.getElementById('pane').scrollTop = 0; }")
                page.locator(".vs-jump-chip[data-jump=data]").click()
                page.wait_for_timeout(300)
                top = page.evaluate("() => document.querySelector('section[data-card=data]').getBoundingClientRect().top")
                assert 0 <= top < 900 * 0.6, top  # in view, near the top as far as the page can scroll

                # A search word from inside the fold finds it with the fold open.
                page.fill("#search", "vpn")
                page.wait_for_selector(".row[data-row=private_web].hit", timeout=10000)
                assert page.locator("details.vs-adv").evaluate("d => d.open")

                # A link straight to a folded setting opens the fold too.
                page.fill("#search", "")
                page.evaluate("() => go('permissions', 'private_web')")
                page.wait_for_function("() => document.querySelector('details.vs-adv') && document.querySelector('details.vs-adv').open")
                assert errors == [], errors
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
