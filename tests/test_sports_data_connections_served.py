"""Sports data services on the served Settings page, in a real browser: the Sports category draws its 17 cards, an
open service's card checks its service with no key, and a keyed one is saved and tested from the page.

Split from tests/test_sports_data_connections.py (the governed proof of the sports-key invariant): this test needs a
Chromium build, and is skipped where none is installed. Services are loopback fixtures; no real host is contacted.
"""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from tests._credential_intelligence_support import FakeProviderServer, isolated_home, vault_home
from tests.test_sports_data_connections import ACCEPTED, CREDIT, KEY, _get, _post, _store, sports_host

__all__ = ["isolated_home", "sports_host", "vault_home"]  # fixtures


def test_the_served_connections_page_shows_the_cards_and_runs_the_checks(vault_home, sports_host):
    from core import credential_store
    from core.vool_settings_page import render_vool_settings_html
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_get, dispatch_post
    from tests.served_browser import launch_chromium

    runtime = RuntimeServices(display_name="Sports fixture")
    errors: list[str] = []

    def answer(record):
        if record["path"] == "/getavailableleagues":
            return (200, [{"leagueId": 1, "leagueShortcut": "bl1"}])
        if record["path"] == "/api/v1/sports":
            return (429, {"message": "slow down"})
        return (200, ACCEPTED["the_odds_api"], {"x-requests-remaining": "487"})

    with FakeProviderServer(answer) as provider:
        for pid in ("openligadb", "mlb", "the_odds_api"):
            sports_host(pid, provider.url)

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args): pass

            def send(self, res):
                self.send_response(res.status); self.send_header("Content-Type", res.content_type)
                self.end_headers(); self.wfile.write(res.body)

            def do_GET(self):
                u = urlsplit(self.path)
                if u.path == "/settings":
                    self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers()
                    self.wfile.write(render_vool_settings_html().encode()); return
                self.send(dispatch_get(path=u.path, query=parse_qs(u.query), runtime=runtime, model_name="fixture", client_host="127.0.0.1"))

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or "{}")
                self.send(dispatch_post(path=urlsplit(self.path).path, body=body, headers=dict(self.headers), runtime=runtime,
                                        model_name="fixture", client_host="127.0.0.1", workspace_root_provider=lambda: str(vault_home)))

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        manager, browser = launch_chromium()
        try:
            page = browser.new_page(viewport={"width": 1120, "height": 900})
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"http://127.0.0.1:{server.server_port}/settings#keys")
            page.get_by_role("searchbox", name="Find a service", exact=True).wait_for()
            page.locator('.conn-chip[data-category="sports"]').click()
            section = page.locator('.conn-cat[data-category="sports"]')
            assert section.locator(".conn-tile").count() == 17
            # the open card: no key, its credit line as written, and a check that asks the service once
            open_tile = section.locator('.conn-tile[data-provider="openligadb"]')
            assert CREDIT in open_tile.inner_text() and "No key" in open_tile.inner_text()
            assert open_tile.locator("button.conn-connect").count() == 0
            assert provider.request_count == 0
            open_tile.locator("button.conn-check").click()
            open_tile.locator('.conn-check-line[data-state="ok"]').filter(has_text="OpenLigaDB answered. No key is needed.").wait_for()
            mlb_tile = section.locator('.conn-tile[data-provider="mlb"]')
            assert "Non-commercial use only" in mlb_tile.inner_text()
            mlb_tile.locator("button.conn-check").click()
            mlb_tile.locator('.conn-check-line[data-state="rate_limited"]').filter(has_text="MLB is limiting requests").wait_for()
            assert provider.request_count == 2
            # a keyed card: paid plans are marked, the key goes through Save and never comes back
            assert "Paid" in section.locator('.conn-tile[data-provider="datagolf"] .conn-badge').inner_text()
            odds_tile = section.locator('.conn-tile[data-provider="the_odds_api"]')
            odds_tile.locator("button.conn-connect").click()
            assert page.get_by_role("combobox", name="Provider", exact=True).input_value() == "the_odds_api"
            page.locator(".key-entry-form input[type=password]").fill(KEY)
            page.get_by_role("button", name="Save key", exact=True).click()
            page.locator(".key-save-state").filter(has_text="VOOL keeps it for sports data").wait_for()
            assert credential_store.get_credential("sports.data.the_odds_api") == KEY
            assert page.locator(".key-entry-form input[type=password]").input_value() == ""
            page.reload()
            test_button = page.locator(".conn-connected button.key-test[data-provider=the_odds_api]")
            test_button.wait_for()
            assert KEY not in page.content()
            test_button.click()
            page.locator(".key-test-state[data-provider=the_odds_api]").filter(has_text="Requests left: 487.").wait_for()
            page.on("dialog", lambda d: d.accept())
            page.locator(".conn-connected .conn-tile[data-provider=the_odds_api]").get_by_role("button", name="Disconnect", exact=True).click()
            test_button.wait_for(state="detached")
            assert not credential_store.has_credential("sports.data.the_odds_api")
            assert not errors, errors
        finally:
            browser.close(); manager.stop(); server.shutdown(); server.server_close()
