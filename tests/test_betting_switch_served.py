"""Served proof: real-money betting has its own switch; the amounts are not the way to turn it on.

SETTINGS-AUDIT 2026-12-04 fix 5: "Most per bet" and "Most per day" were the only way to turn Kalshi
betting on, and the permissions that skip asking sat further down. Now one switch says whether VOOL
may bet at all; turning it on asks for both limits, turning it off sets betting off at once.
"""
from __future__ import annotations

import json
from urllib.request import Request, urlopen

from tests import _reader_served_rig as rig
from tests import served_browser


def _state(daemon):
    request = Request(daemon.base_url + "/api/markets/bets", data=json.dumps({"action": "state"}).encode(),
                      headers={"Content-Type": "application/json"}, method="POST")
    with urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode())


def test_betting_is_turned_on_and_off_by_its_own_switch(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            assert _state(daemon)["limits"]["per_bet_cents"] == 0
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 1100})
                page.goto(daemon.base_url + "/settings#keys", wait_until="networkidle")
                page.evaluate("() => document.querySelectorAll('details').forEach(d => { if (d.querySelector('.market-bets')) d.open = true; })")
                box = page.locator(".market-bets")
                allow = box.get_by_label("Allow real-money bets on Kalshi")
                allow.wait_for()
                assert not allow.is_checked() and not box.locator(".bets-limits").is_visible()
                allow.check()
                limits = box.locator(".bets-limits")
                assert limits.is_visible()
                limits.get_by_label("Most per bet ($)").fill("0")
                limits.get_by_role("button", name="Turn on with these limits").click()
                box.get_by_text("Set both limits above 0 to turn betting on.").wait_for()
                assert _state(daemon)["limits"]["per_bet_cents"] == 0
                limits.get_by_label("Most per bet ($)").fill("2")
                limits.get_by_label("Most per day ($)").fill("5")
                limits.get_by_role("button", name="Turn on with these limits").click()
                page.wait_for_function("() => { const c = document.querySelector('.market-bets .bets-allow'); return c && c.checked; }")
                page.wait_for_timeout(500)
                assert _state(daemon)["limits"] == {**_state(daemon)["limits"], "per_bet_cents": 200, "daily_cents": 500}
                box.get_by_label("Allow real-money bets on Kalshi").uncheck()
                box.get_by_text("Betting is off. No bet is placed, and no permission can place one.").wait_for()
                assert _state(daemon)["limits"]["per_bet_cents"] == 0 and _state(daemon)["limits"]["daily_cents"] == 0
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
