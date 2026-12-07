"""Sports data services in Settings → Connections: the cards, the saved-key flow and the Test read.

THE LAWS UNDER TEST
-------------------
* **Every service has a card, and only the agreed ones.** One card per row of
  ``core.sports_providers``, with what it gives, whether it needs a key, and its licence or terms
  line. OpenLigaDB's card carries its ODbL credit line as written. ESPN and Jolpica F1 have no card.
* **A key is stored only after its service accepts it, where the service documents it, and is never
  returned.** Save goes through the verified intake flow; the credentials door removes a sports key
  and refuses to write one.
* **Test is one real read with a short, true answer.** 200 is ``ok``; 401 and 403 are
  ``unauthorized``; 429 is ``rate_limited``; a late answer is ``timeout``; no answer is
  ``unreachable``. A service that words a wrong key another way (HTTP 200 with an error body, a 400)
  is read as refusing the key.

Services are loopback fixtures scripted with each service's documented or measured answer; the real
hosts are never contacted and no real key is read.
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest

from tests._credential_intelligence_support import (
    FakeProviderServer,
    isolated_home,
    sweep_home_for_secret,
    vault_home,
)

KEY = "sportsfixturekey0123456789abcdef"
CREDIT = "Daten von OpenLigaDB (www.openligadb.de), lizenziert unter ODbL 1.0"

#: What each keyed service answers to a key it accepts (its documented shape, cut to what is read).
ACCEPTED = {
    "api_football": {"get": "status", "errors": [], "response": {"account": {}, "requests": {"current": 1, "limit_day": 100}}},
    "football_data": {"count": 1, "competitions": [{"id": 2021, "name": "Premier League"}]},
    "the_odds_api": [{"key": "soccer_epl", "title": "EPL", "active": True}],
    "api_tennis": {"success": 1, "result": [{"event_type_key": 265, "event_type_type": "Atp Singles"}]},
    "datagolf": [{"dg_id": 1, "player_name": "Fixture, Player"}],
    "cricketdata": {"status": "success", "data": [{"id": "x", "name": "India"}]},
    "balldontlie": {"data": [{"id": 1, "full_name": "Atlanta Hawks"}]},
    "pandascore": [{"id": 1, "name": "LoL", "slug": "league-of-legends"}],
}
#: Where each keyed service documents its key: ("header", name) or ("query", name).
PLACEMENT = {
    "api_football": ("header", "x-apisports-key"), "football_data": ("header", "x-auth-token"),
    "the_odds_api": ("header", "x-api-key"), "api_tennis": ("query", "APIkey"), "datagolf": ("query", "key"),
    "cricketdata": ("query", "apikey"), "balldontlie": ("header", "authorization"),
    "pandascore": ("header", "authorization"),
}
OPEN = ("openligadb", "nflverse", "nhl", "mlb", "clubelo", "openfootball", "statsbomb", "cricsheet", "opendota")


@pytest.fixture
def sports_host(monkeypatch):
    """Point one sports service at a loopback fake, keeping its own path and query."""
    from core import sports_providers as sp

    def install(provider_id: str, server_url: str) -> None:
        cfg = sp.SPORTS_PROVIDERS[provider_id]
        path = urlsplit(cfg.check_url).path or "/"
        monkeypatch.setitem(sp.SPORTS_PROVIDERS, provider_id,
                            dataclasses.replace(cfg, check_url=server_url.rstrip("/") + path))

    return install


def _save(provider_id: str, key: str = KEY):
    from core.credential_intelligence.intake import CredentialIntake
    from core.credential_intelligence.provider_registry import default_registry

    intake = CredentialIntake(registry=default_registry())
    intake.paste(key)
    intake.select_provider(f"sports.{provider_id}")
    return intake, intake.verify()


def _post(path: str, body: dict, *, client_host: str = "127.0.0.1"):
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_post

    res = dispatch_post(path=path, body=body, headers={"Content-Type": "application/json"},
                        runtime=RuntimeServices(display_name="t"), model_name="fixture", client_host=client_host,
                        workspace_root_provider=lambda: ".")
    return res.status, json.loads(res.body)


def _get(path: str):
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_get

    res = dispatch_get(path=path, query={}, runtime=RuntimeServices(display_name="t"), model_name="fixture",
                       client_host="127.0.0.1")
    return res.status, json.loads(res.body)


def _closed_port_url() -> str:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return f"http://127.0.0.1:{s.getsockname()[1]}"


# --------------------------------------------------------------------------- the cards

def test_every_sports_service_has_a_card_and_only_the_agreed_ones():
    from core.provider_cards import cards
    from core.sports_providers import SPORTS_PROVIDERS

    sports = {c.id: c for c in cards() if c.category == "sports"}
    assert set(sports) == set(SPORTS_PROVIDERS) == set(PLACEMENT) | set(OPEN)
    assert not any("espn" in cid or "jolpica" in cid for cid in sports)
    for cid, card in sports.items():
        cfg = SPORTS_PROVIDERS[cid]
        assert card.label == cfg.label and card.what and card.notice and card.terms, cid
        if cfg.keyed:
            assert (card.kind, card.slot, card.connect["provider"]) == ("key", cfg.credential_slot, cid)
            assert card.access in {"free_key", "paid"}
            assert (card.access == "paid") == cfg.paid, cid
        else:
            assert (card.kind, card.slot, card.access, card.connect["provider"]) == ("open", "", "no_key", cid)
    assert {cid for cid, card in sports.items() if card.access == "paid"} == {"api_tennis", "datagolf"}
    assert sports["openligadb"].notice == CREDIT
    assert "non-commercial" in sports["mlb"].notice.lower()
    assert "non-commercial" in sports["datagolf"].notice.lower()
    assert "CC-BY-4.0" in sports["nflverse"].notice and "CC0" in sports["openfootball"].notice


@pytest.mark.parametrize("locale", ["en", "de", "ar"])
def test_the_served_page_draws_every_card_with_its_notice(locale):
    from core.provider_cards import connections_catalog
    from core.sports_providers import SPORTS_PROVIDERS
    from core.vool_settings_page import render_vool_settings_html

    group = next(g for g in connections_catalog(locale)["categories"] if g["id"] == "sports")
    rows = {r["id"]: r for r in group["providers"]}
    assert set(rows) == set(SPORTS_PROVIDERS)
    assert all(r["what"] and r["notice"] and r["group"] == "sports" for r in rows.values())
    # The credit line is the licence's own wording: it is shown as written in every language.
    assert rows["openligadb"]["notice"] == CREDIT
    if locale != "en":
        english = {r["id"]: r for r in next(g for g in connections_catalog("en")["categories"] if g["id"] == "sports")["providers"]}
        assert group["title"] != "Sports data"
        assert all(rows[cid]["what"] != english[cid]["what"] for cid in rows), "a card is not translated"
    html = render_vool_settings_html(ui_locale=locale)
    for cfg in SPORTS_PROVIDERS.values():
        assert json.dumps(cfg.label, ensure_ascii=False) in html, cfg.label
    assert CREDIT in html
    assert "/api/sports/test" in html and "conn-notice" in html


def test_the_key_form_offers_each_keyed_service_and_no_open_one():
    from core.credential_intelligence.provider_registry import default_registry
    from core.provider_key_guide import provider_key_guide
    from core.sports_providers import SPORTS_PROVIDERS

    group = next(g for g in provider_key_guide() if g["id"] == "sports")
    assert {r["provider"] for r in group["providers"]} == set(PLACEMENT)
    registry = default_registry()
    for row in group["providers"]:
        descriptor = registry.get("sports." + row["provider"])
        assert descriptor.credential_slot == row["slot"] == SPORTS_PROVIDERS[row["provider"]].credential_slot
        assert descriptor.kind == "sports_data"
        assert row["url"].startswith("https://") and row["get"] and row["trouble"]
    assert not any(registry.get("sports." + pid) for pid in OPEN), "an open service has no key to verify"


def test_each_keyed_service_is_registered_with_its_documented_address_and_key_placement():
    from core.credential_intelligence.provider_registry import default_registry

    registry = default_registry()
    want = {
        "api_football": ("header", "x-apisports-key", "https://v3.football.api-sports.io/status"),
        "football_data": ("header", "X-Auth-Token", "https://api.football-data.org/v4/competitions"),
        "the_odds_api": ("header", "x-api-key", "https://api.the-odds-api.com/v4/sports"),
        "api_tennis": ("query_token", "APIkey", "https://api.api-tennis.com/tennis/"),
        "datagolf": ("query_token", "key", "https://feeds.datagolf.com/get-player-list"),
        "cricketdata": ("query_token", "apikey", "https://api.cricapi.com/v1/countries"),
        "balldontlie": ("header", "Authorization", "https://api.balldontlie.io/v1/teams"),
        "pandascore": ("bearer", "", "https://api.pandascore.co/videogames"),
    }
    for pid, (style, name, endpoint) in want.items():
        d = registry.get(f"sports.{pid}")
        assert (d.auth_style, d.auth_name, d.verify_endpoint, d.credential_slot) == (style, name, endpoint, f"sports.data.{pid}"), pid


def test_open_services_are_checked_at_their_public_addresses():
    from core.sports_providers import SPORTS_PROVIDERS

    assert SPORTS_PROVIDERS["openligadb"].check_url == "https://api.openligadb.de/getavailableleagues"
    assert SPORTS_PROVIDERS["nhl"].check_url.startswith("https://api-web.nhle.com/")
    assert SPORTS_PROVIDERS["mlb"].check_url.startswith("https://statsapi.mlb.com/")
    for pid in OPEN:
        cfg = SPORTS_PROVIDERS[pid]
        assert not cfg.keyed and cfg.auth_style == "none" and not cfg.auth_name, pid


# --------------------------------------------------------------------------- Save: verified, placed, never returned

@pytest.mark.parametrize("provider_id", sorted(PLACEMENT))
def test_a_key_is_stored_only_after_its_service_accepts_it_and_is_never_returned(provider_id, vault_home, sports_host):
    from core import credential_store

    slot = f"sports.data.{provider_id}"
    with FakeProviderServer([(200, ACCEPTED[provider_id])] * 2) as server:
        sports_host(provider_id, server.url)
        intake, outcome = _save(provider_id)
        assert outcome.status == "verified", outcome
        assert not credential_store.has_credential(slot), "stored before the person confirmed"
        assert intake.complete() is not None
        req = server.requests[0]
        where, name = PLACEMENT[provider_id]
        if where == "query":
            assert parse_qs(req["query"]).get(name) == [KEY]
            assert not req["auth_present"]
        else:
            assert name in req["header_names"] and KEY not in req["query"]
            if name == "authorization":
                sent = KEY if provider_id == "balldontlie" else f"Bearer {KEY}"
                assert req["auth_sha256"] == hashlib.sha256(sent.encode()).hexdigest()
            if name == "x-api-key":
                assert req["header_sha256"]["x-api-key"] == hashlib.sha256(KEY.encode()).hexdigest()
        status, payload = _post("/api/sports/test", {"provider": provider_id})
        assert status == 200 and payload["state"] == "ok", payload
        assert server.request_count == 2
    assert credential_store.get_credential(slot) == KEY
    # Nothing that answers the page ever carries the key back.
    listed = _get("/api/settings/credentials")[1]
    assert slot in json.dumps(listed) and KEY not in json.dumps(listed)
    assert KEY not in json.dumps(payload) and KEY not in json.dumps(_get("/api/settings/connections")[1])
    assert sweep_home_for_secret(vault_home, KEY) == []


@pytest.mark.parametrize(("provider_id", "answer", "status"), [
    ("the_odds_api", (401, {"message": "API key is not valid.", "error_code": "INVALID_KEY"}), "invalid"),
    ("pandascore", (401, {"error": "Invalid credentials"}), "invalid"),
    ("balldontlie", (401, "Unauthorized"), "invalid"),
    ("football_data", (400, {"message": "Your API token is invalid.", "errorCode": 400}), "invalid"),
    ("datagolf", (403, "invalid api key, check it here: https://datagolf.com/api-access"), "invalid"),
    ("api_football", (200, {"get": "status", "errors": {"token": "Error/Missing application key."}, "results": 0, "response": []}), "invalid"),
    ("cricketdata", (200, {"status": "failure", "reason": "Invalid API Key"}), "invalid"),
    ("api_tennis", (200, {"error": "1", "result": [{"param": None, "msg": "Wrong login credentials", "cod": 1004}]}), "invalid"),
    ("the_odds_api", (429, {"message": "slow down", "error_code": "EXCEEDED_FREQ_LIMIT"}), "rate_limited"),
    ("pandascore", (403, {"error": "not in your plan"}), "unauthorized"),
    ("football_data", (500, {"message": "down"}), "provider_unavailable"),
])
def test_a_key_its_service_does_not_accept_is_never_stored(provider_id, answer, status, vault_home, sports_host):
    from core import credential_store

    with FakeProviderServer([answer]) as server:
        sports_host(provider_id, server.url)
        intake, outcome = _save(provider_id)
        assert outcome.status == status, outcome
        assert server.request_count == 1
        with pytest.raises(Exception):
            intake.complete()
    assert not credential_store.has_credential(f"sports.data.{provider_id}")
    assert sweep_home_for_secret(vault_home, KEY) == []


def test_the_credentials_door_removes_a_sports_key_and_never_writes_one(vault_home, sports_host):
    from core import credential_store

    status, payload = _post("/api/settings/credentials", {"name": "sports.data.pandascore", "value": KEY})
    assert status == 400 and not credential_store.has_credential("sports.data.pandascore"), payload
    with FakeProviderServer([(200, ACCEPTED["pandascore"])]) as server:
        sports_host("pandascore", server.url)
        intake, outcome = _save("pandascore")
        assert outcome.status == "verified"
        intake.complete()
    assert credential_store.has_credential("sports.data.pandascore")
    status, payload = _post("/api/settings/credentials", {"name": "sports.data.pandascore", "delete": True})
    assert status == 200 and payload["removed"] is True and payload["connected"] is False, payload
    assert not credential_store.has_credential("sports.data.pandascore")
    status, payload = _post("/api/sports/test", {"provider": "pandascore"})
    assert payload["state"] == "no_key"


# --------------------------------------------------------------------------- Test: one read, a short true answer

def _store(provider_id: str) -> None:
    from core.credential_store import store_credential

    store_credential(f"sports.data.{provider_id}", KEY, label="fixture")


STATUS_CASES = [
    ((200, None), "ok", 200),
    ((401, {"message": "no"}), "unauthorized", 401),
    ((403, {"message": "no"}), "unauthorized", 403),
    ((429, {"message": "slow down"}), "rate_limited", 429),
    ((404, {"message": "gone"}), "endpoint_not_found", 404),
    ((503, {"message": "down"}), "provider_unavailable", 503),
    ((200, "<html>not an API</html>"), "malformed_response", 200),
]


@pytest.mark.parametrize(("answer", "state", "http"), STATUS_CASES)
def test_a_keyed_check_maps_the_service_answer_to_a_short_state(answer, state, http, vault_home, sports_host):
    from core.sports_connection_state import probe_sports_provider

    _store("the_odds_api")
    body = ACCEPTED["the_odds_api"] if answer[1] is None else answer[1]
    with FakeProviderServer([(answer[0], body, {"x-requests-remaining": "487"})]) as server:
        sports_host("the_odds_api", server.url)
        result = probe_sports_provider("the_odds_api")
        assert server.request_count == 1, "the check is one request"
        assert server.requests[0]["path"] == "/v4/sports"
    assert (result["state"], result["http_status"]) == (state, http), result
    assert result["rejected"] is (http == 401)
    # the quota counter is reported only with an answer the service accepted
    assert result.get("requests_remaining") == (487 if state == "ok" else None)
    assert KEY not in json.dumps(result)


@pytest.mark.parametrize(("answer", "state", "http"), STATUS_CASES)
def test_an_open_check_maps_the_service_answer_to_a_short_state(answer, state, http, vault_home, sports_host):
    from core.sports_connection_state import probe_sports_provider

    body = [{"leagueId": 1, "leagueShortcut": "bl1"}] if answer[1] is None else answer[1]
    with FakeProviderServer([(answer[0], body)]) as server:
        sports_host("openligadb", server.url)
        result = probe_sports_provider("openligadb")
        assert server.request_count == 1
        req = server.requests[0]
        assert req["path"] == "/getavailableleagues" and req["query"] == "" and not req["auth_present"]
    assert (result["state"], result["http_status"], result["keyed"], result["rejected"]) == (state, http, False, False), result


@pytest.mark.parametrize("provider_id", ["the_odds_api", "openligadb"])
def test_a_late_answer_is_a_timeout_and_no_answer_is_unreachable(provider_id, vault_home, sports_host):
    from core.sports_connection_state import probe_sports_provider

    if provider_id == "the_odds_api":
        _store(provider_id)
    with FakeProviderServer([(200, [], {}, 1.5)]) as server:
        sports_host(provider_id, server.url)
        late = probe_sports_provider(provider_id, timeout_s=0.3)
    assert (late["state"], late["http_status"]) == ("timeout", None), late
    sports_host(provider_id, _closed_port_url())
    gone = probe_sports_provider(provider_id, timeout_s=2)
    assert (gone["state"], gone["http_status"]) == ("unreachable", None), gone


def test_a_file_download_service_is_ok_on_any_answered_file(vault_home, sports_host):
    from core.sports_connection_state import probe_sports_provider

    with FakeProviderServer([(200, b"PK\x03\x04 not json at all"), (200, b""), (404, "missing")]) as server:
        sports_host("cricsheet", server.url)
        assert probe_sports_provider("cricsheet")["state"] == "ok"
        assert probe_sports_provider("cricsheet")["state"] == "malformed_response"
        assert probe_sports_provider("cricsheet")["state"] == "endpoint_not_found"


@pytest.mark.parametrize(("provider_id", "answer"), [
    ("api_football", (200, {"get": "status", "errors": {"token": "Error/Missing application key."}, "response": []})),
    ("cricketdata", (200, {"status": "failure", "reason": "Invalid API Key"})),
    ("api_tennis", (200, {"error": "1", "result": [{"msg": "Wrong login credentials", "cod": 1004}]})),
    ("football_data", (400, {"message": "Your API token is invalid.", "errorCode": 400})),
    ("datagolf", (403, "invalid api key, check it here")),
])
def test_a_wrong_key_worded_without_a_401_still_reads_as_refused_and_lights_the_card(provider_id, answer, vault_home, sports_host):
    from core.provider_cards import card, status
    from core.sports_connection_state import probe_sports_provider

    _store(provider_id)
    assert status(card(provider_id))["state"] == "unchecked"
    with FakeProviderServer([answer, (200, ACCEPTED[provider_id])]) as server:
        sports_host(provider_id, server.url)
        refused = probe_sports_provider(provider_id)
        assert (refused["state"], refused["rejected"], refused["http_status"]) == ("unauthorized", True, answer[0]), refused
        assert status(card(provider_id))["state"] == "attention"
        assert probe_sports_provider(provider_id)["state"] == "ok"
        assert status(card(provider_id))["state"] == "working"


def test_a_missing_key_and_an_unknown_service_ask_nobody(vault_home, sports_host):
    from core.sports_connection_state import probe_sports_provider

    with FakeProviderServer([(200, ACCEPTED["pandascore"])]) as server:
        sports_host("pandascore", server.url)
        assert probe_sports_provider("pandascore")["state"] == "no_key"
        unknown = probe_sports_provider("espn")
        assert (unknown["state"], unknown["detail"]) == ("failed", "unknown provider")
        assert server.request_count == 0


def test_the_test_door_is_the_owners_and_takes_only_a_provider(vault_home, sports_host):
    with FakeProviderServer([(200, [{"leagueId": 1}])] * 2) as server:
        sports_host("openligadb", server.url)
        status, payload = _post("/api/sports/test", {"provider": "openligadb"})
        assert status == 200 and payload["state"] == "ok" and payload["label"] == "OpenLigaDB", payload
        status, payload = _post("/api/sports/test", {"provider": "openligadb"}, client_host="192.168.1.50")
        assert status == 403, payload
        status, payload = _post("/api/sports/test", {"provider": "openligadb", "url": "https://example.org/"})
        assert status == 400, payload
        status, payload = _post("/api/sports/test", {})
        assert status == 400, payload
        # A name outside the closed table is turned away at the door, before any command runs.
        for name in ("espn", "../openligadb", "openligadb/../../etc", "sports.data.api_football"):
            status, payload = _post("/api/sports/test", {"provider": name})
            assert (status, payload.get("error")) == (400, "unknown provider"), (name, payload)
        # The table's own spelling rules still pick the row: case and the registry prefix.
        status, payload = _post("/api/sports/test", {"provider": "Sports.OpenLigaDB"})
        assert status == 200 and payload["provider"] == "openligadb", payload
        assert server.request_count == 2


def test_an_open_service_is_on_with_no_key_and_is_not_offered_to_the_model_as_a_source():
    from core.provider_cards import builtin_sources, card, status

    assert status(card("openligadb")) == {"state": "built_in"}
    sources = {s.id for s in builtin_sources()}
    assert not sources & set(OPEN), "an open service with no chat tool was seated as a source"
    assert set(PLACEMENT) <= sources


# --------------------------------------------------------------------------- the served page, in a browser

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
