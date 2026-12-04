"""Served proof: while Crypto is off (the default), Settings shows no wallet controls.

Before: with Crypto off, the Crypto page still offered "Networks and wallets" and "More ways to add a
wallet" (with a second "Enable VOOL Wallet" button), and a paired phone showed a Payments choice, a
wallet account menu, a wallet PIN field, a Freeze payments button and three money rights. Turning
Crypto on in the same Settings window brings them all back, without a reload.
"""
from __future__ import annotations

import pytest

from tests._phone_turn_rig import PhoneDaemon
from tests._reader_served_rig import CapturingProvider
from tests.served_browser import launch_chromium

_COUNT = """() => { const v = n => n && n.offsetParent !== null;
  const q = s => [...document.querySelectorAll(s)].filter(v).length;
  return {account: q('select[aria-label="Wallet account"]'), pin: q('input[placeholder="Wallet PIN or password"]'),
          rights: q('input[data-right="wallet_view"],input[data-right="payment_propose"],input[data-right="payment_approve"]'),
          payments: [...document.querySelectorAll('legend')].filter(n => v(n) && n.textContent === 'Payments').length,
          freeze: [...document.querySelectorAll('button')].filter(n => v(n) && /Freeze payments/.test(n.textContent)).length}; }"""
_ROWS = "() => [...document.querySelectorAll('#paneBody .row')].map(r => r.dataset.row)"


@pytest.fixture(scope="module")
def phone(tmp_path_factory):
    root = tmp_path_factory.mktemp("crypto-off")
    daemon = PhoneDaemon(root / "vool", provider=CapturingProvider(), env_extra={"HOME": str(root)})
    daemon.start()
    try:
        daemon.pair()
        yield daemon
    finally:
        daemon.stop()


def _phone_controls(page, base_url):
    page.goto(f"{base_url}/settings#phone", wait_until="networkidle")
    device = page.locator("section.phone-device").first
    device.wait_for()
    if device.get_by_role("button", name="Change").count():
        device.get_by_role("button", name="Change").click()
    device.locator("details.phone-advanced > summary").click()
    page.wait_for_timeout(300)
    return page.evaluate(_COUNT)


def test_wallet_controls_follow_the_crypto_switch(phone):
    manager, browser = launch_chromium()
    try:
        page = browser.new_page(viewport={"width": 1280, "height": 1200})
        assert _phone_controls(page, phone.base_url) == {"account": 0, "pin": 0, "rights": 0, "payments": 0, "freeze": 0}
        page.goto(f"{phone.base_url}/settings#wallet", wait_until="networkidle")
        page.wait_for_selector("[data-row='wallet_enabled']")
        assert page.evaluate(_ROWS) == ["wallet_enabled", "wallet_safety"]

        page.locator("[data-row='wallet_enabled'] [role=switch], [data-row='wallet_enabled'] input[type=checkbox]").first.click()
        page.wait_for_selector("[data-row='crypto_networks']")
        assert page.evaluate(_ROWS) == ["wallet_enabled", "crypto_networks", "wallet_legacy", "wallet_safety"]
        shown = _phone_controls(page, phone.base_url)
        assert shown["account"] == 1 and shown["pin"] == 1 and shown["rights"] == 3 and shown["payments"] == 1, shown
    finally:
        browser.close()
        manager.stop()
