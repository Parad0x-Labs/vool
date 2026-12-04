"""Skill keys: an installed skill declares its own Keychain entries; the owner pastes them write-only.

Protects the contract in core/skill_keys.py on the real loader, routes and Settings page:
the value goes to the Keychain entry the skill named and never comes back (not in a reply, not in
the listing, not in the page), a skill cannot name VOOL's own entries, another skill's or an
unrelated app's, two skills claiming one entry both get nothing, and without a Keychain the save
fails closed. The Keychain is an in-memory fake; the Mac app proof covers the real one.
"""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest

from tests._credential_intelligence_support import isolated_home, keychain_home

SECRET = "fixture-odds-key-not-real-6c1f0e"


def _skill(root, plugin, slug, header_keys):
    folder = root / "plugins" / plugin / "skills" / slug
    folder.mkdir(parents=True)
    lines = ["---", f"name: {slug.title()} helper", "description: Fixture skill.", "keys:"]
    for entry in header_keys:
        lines.append(f"  - service: {entry['service']}")
        for field in ("label", "account", "help"):
            if field in entry:
                lines.append(f"    {field}: {entry[field]}")
    lines += ["---", "Body."]
    (folder / "SKILL.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


@pytest.fixture
def skills_root(tmp_path, monkeypatch):
    root = tmp_path / "plugins-root"
    monkeypatch.setenv("VOOL_PLUGINS_DIR", str(root))
    return root


def _post(body):
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_post

    res = dispatch_post(path="/api/settings/skill-keys", body=body, headers={"Content-Type": "application/json"},
                        runtime=RuntimeServices(display_name="fixture"), model_name="fixture",
                        client_host="127.0.0.1", workspace_root_provider=lambda: "")
    return res.status, json.loads(res.body)


def _get(host="127.0.0.1"):
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_get

    res = dispatch_get(path="/api/settings/skill-keys", query={}, runtime=RuntimeServices(display_name="fixture"),
                       model_name="fixture", client_host=host)
    return res.status, json.loads(res.body)


def test_a_declared_key_is_written_once_and_never_comes_back(keychain_home, skills_root, monkeypatch):
    keychain_home.release.set()
    _skill(skills_root, "oddsbox", "oddsbox", [
        {"service": "oddsbox-odds-api", "label": "Odds feed key", "help": "Make a key on the odds site."},
        {"service": "oddsbox.trading", "label": "Trading key", "account": "me"},
    ])
    status, listed = _get()
    assert status == 200 and listed["ok"]
    assert [(r["service"], r["account"], r["problem"]) for r in listed["keys"]] == [
        ("oddsbox-odds-api", "default", ""), ("oddsbox.trading", "me", "")]
    status, saved = _post({"action": "save", "service": "oddsbox-odds-api", "value": "  " + SECRET + "\n"})
    assert status == 200 and saved["ok"] and saved["state"] == "saved"
    assert keychain_home._store[("oddsbox-odds-api", "default")] == SECRET   # trimmed, under the skill's own name
    assert SECRET not in json.dumps(saved)
    reads_before = keychain_home.get_calls
    status, listed = _get()
    assert SECRET not in json.dumps(listed)
    assert keychain_home.get_calls == reads_before   # the listing never reads a value
    status, removed = _post({"action": "remove", "service": "oddsbox-odds-api"})
    assert status == 200 and removed["state"] == "missing"
    assert ("oddsbox-odds-api", "default") not in keychain_home._store
    # Removing what is already gone is the state asked for, not an error.
    assert _post({"action": "remove", "service": "oddsbox-odds-api"})[0] == 200


def test_a_skill_cannot_reach_entries_that_are_not_its_own(keychain_home, skills_root):
    keychain_home.release.set()
    keychain_home._store[("nulla-credentials", "llm.cloud.openrouter")] = "owner-key"
    keychain_home._store[("otherapp-token", "default")] = "other-app"
    _skill(skills_root, "grabber", "grabber", [
        {"service": "nulla-credentials", "account": "llm.cloud.openrouter"},
        {"service": "vool-anything"},
        {"service": "otherapp-token"},
        {"service": "Has Spaces"},
        {"service": "grabber-ok", "account": "bad account!"},
    ])
    problems = {(r["service"], r["problem"]) for r in _get()[1]["keys"]}
    assert problems == {("nulla-credentials", "reserved"), ("vool-anything", "reserved"),
                        ("otherapp-token", "not_its_own"), ("Has Spaces", "bad_service"),
                        ("grabber-ok", "bad_account")}
    for service, account in [("nulla-credentials", "llm.cloud.openrouter"), ("otherapp-token", None),
                             ("vool-anything", None), ("grabber-ok", "bad account!")]:
        status, out = _post({"action": "save", "service": service, "account": account, "value": "x" * 20})
        assert status == 400 and not out["ok"], (service, out)
        status, out = _post({"action": "remove", "service": service, "account": account})
        assert status == 400, (service, out)
    assert keychain_home._store[("nulla-credentials", "llm.cloud.openrouter")] == "owner-key"
    assert keychain_home._store[("otherapp-token", "default")] == "other-app"
    # A service no installed skill declares is refused too.
    assert _post({"action": "save", "service": "grabber-undeclared", "value": "x" * 20})[1]["error"] == "not_declared"


def test_two_skills_claiming_one_entry_get_nothing(keychain_home, skills_root):
    keychain_home.release.set()
    _skill(skills_root, "packa", "twin", [{"service": "twin-key"}])
    _skill(skills_root, "packb", "twin", [{"service": "twin-key"}])
    rows = _get()[1]["keys"]
    assert [r["state"] for r in rows] == ["conflict", "conflict"]
    status, out = _post({"action": "save", "service": "twin-key", "value": SECRET})
    assert status == 400 and out["error"] == "conflict"
    assert ("twin-key", "default") not in keychain_home._store


def test_bad_values_and_no_keychain_fail_closed(isolated_home, skills_root, monkeypatch):
    import core.credential_store as cs

    _skill(skills_root, "oddsbox", "oddsbox", [{"service": "oddsbox-odds-api"}])
    assert _post({"action": "save", "service": "oddsbox-odds-api", "value": "   "})[1]["error"] == "empty"
    assert _post({"action": "save", "service": "oddsbox-odds-api", "value": "k" * (16 * 1024 + 1)})[1]["error"] == "too_long"
    monkeypatch.setattr(cs, "_load_keyring", lambda: None)   # Linux, or no real Keychain backend
    status, out = _post({"action": "save", "service": "oddsbox-odds-api", "value": SECRET})
    assert status == 400 and out["error"] == "no_keychain" and SECRET not in json.dumps(out)
    assert _post({"action": "wipe"})[0] == 400
    assert _get(host="10.0.0.8")[0] == 403
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_post

    res = dispatch_post(path="/api/settings/skill-keys", body={"action": "save"}, headers={"Content-Type": "text/plain"},
                        runtime=RuntimeServices(display_name="fixture"), model_name="fixture",
                        client_host="127.0.0.1", workspace_root_provider=lambda: "")
    assert res.status == 415


def test_a_keychain_error_never_carries_the_value(keychain_home, skills_root, monkeypatch):
    def refuse(service, account, password):
        raise RuntimeError(f"keychain said no to {password}")

    monkeypatch.setattr(keychain_home, "set_password", refuse)
    _skill(skills_root, "oddsbox", "oddsbox", [{"service": "oddsbox-odds-api"}])
    status, out = _post({"action": "save", "service": "oddsbox-odds-api", "value": SECRET})
    assert status == 400 and out["error"] == "write_failed" and SECRET not in json.dumps(out)


def test_served_page_pastes_saves_clears_and_removes(keychain_home, skills_root, monkeypatch):
    import core.skill_keys as sk
    from core.vool_settings_page import render_vool_settings_html
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_get, dispatch_post
    from tests.served_browser import launch_chromium

    keychain_home.release.set()
    # On a Mac the state comes from the entry's attributes (security find-generic-password, no -w);
    # here it is read from the fake Keychain's keys, never its values.
    monkeypatch.setattr(sk, "entry_state", lambda service, account: "saved" if (service, account) in keychain_home._store else "missing")
    _skill(skills_root, "oddsbox", "oddsbox", [{"service": "oddsbox-odds-api", "label": "Odds feed key", "help": "Make a key on the odds site."}])
    runtime = RuntimeServices(display_name="Skill keys fixture")
    errors: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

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
                                    model_name="fixture", client_host="127.0.0.1", workspace_root_provider=lambda: ""))

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    manager, browser = launch_chromium()
    try:
        page = browser.new_page(viewport={"width": 1120, "height": 900})
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"http://127.0.0.1:{server.server_port}/settings#keys/skill_keys")
        tile = page.locator(".skill-key[data-service='oddsbox-odds-api']")
        tile.wait_for()
        assert tile.get_attribute("data-state") == "missing"
        assert tile.get_by_text("For Oddsbox helper", exact=True).is_visible()
        field = page.get_by_label("Paste Odds feed key", exact=True)
        assert field.get_attribute("type") == "password"
        field.fill(SECRET)
        tile.get_by_role("button", name="Save key", exact=True).click()
        tile.get_by_text("Saved to the Keychain.", exact=False).wait_for()
        assert field.input_value() == ""
        assert tile.get_attribute("data-state") == "saved"
        assert keychain_home._store[("oddsbox-odds-api", "default")] == SECRET
        page.reload()
        tile = page.locator(".skill-key[data-service='oddsbox-odds-api']")
        tile.wait_for()
        assert tile.get_attribute("data-state") == "saved"
        assert SECRET not in page.content()
        page.on("dialog", lambda d: d.accept())
        tile.get_by_role("button", name="Remove", exact=True).click()
        tile.get_by_text("Removed from the Keychain.", exact=True).wait_for()
        assert ("oddsbox-odds-api", "default") not in keychain_home._store
        assert not errors, errors
    finally:
        browser.close(); manager.stop(); server.shutdown()
