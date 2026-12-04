"""Served proof: the email signature is set under Email, and pausing memory does not take it away.

SETTINGS-AUDIT 2026-12-04 fix 10: the signature box sat under Memory, and pausing memory switched it
off (the profile door refused every save while paused), though it is the owner's own setting.
"""
from __future__ import annotations

import json
from urllib.request import Request, urlopen

from tests import _reader_served_rig as rig
from tests import served_browser


def _post(daemon, path, body):
    request = Request(daemon.base_url + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}, method="POST")
    with urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode())


def _get(daemon, path):
    with urlopen(daemon.base_url + path, timeout=30) as response:
        return json.loads(response.read().decode())


def test_the_signature_is_set_in_email_even_while_memory_is_paused(tmp_path):
    with rig.CapturingProvider() as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider)
        try:
            daemon.start(timeout=120)
            assert _post(daemon, "/api/profile/pause", {"paused": True}).get("ok") is not False
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 1000})
                page.goto(daemon.base_url + "/settings#email", wait_until="networkidle")
                row = page.locator("[data-row=email_signature]")
                box = row.locator("textarea")
                box.wait_for()
                assert box.is_enabled()
                box.fill("Robin Vale\nGarden club")
                row.get_by_role("button", name="Save").click()
                row.get_by_text("Saved.").wait_for()
                items = [i for i in _get(daemon, "/api/profile").get("items", []) if i.get("category") == "email_signature" and i.get("status") != "deleted"]
                assert items and "Robin Vale" in str(items[0].get("value_text")), items
                assert _get(daemon, "/api/profile").get("paused") is True  # still paused: nothing was learned
                page.goto(daemon.base_url + "/settings#memory", wait_until="networkidle")
                page.wait_for_timeout(800)
                assert page.locator("#profileSignatureInput").count() == 0
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
