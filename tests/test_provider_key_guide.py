"""Categorized onboarding and the actual saved-key workflow; providers are loopback fixtures."""
from __future__ import annotations

import json
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest

from tests._credential_intelligence_support import FakeProviderServer, isolated_home, vault_home


def test_guide_projects_supported_catalogues_and_pins_official_links():
    from core.cloud_providers import PROVIDERS
    from core.credential_intelligence.provider_registry import default_registry
    from core.provider_key_guide import provider_key_guide
    from core.search_providers import SEARCH_PROVIDERS
    every = provider_key_guide()
    assert [g['id'] for g in every] == ['models', 'search', 'chain', 'market', 'sports', 'x', 'chat', 'prediction']
    # The pasted-key groups are projected from the intake registry; X, the chat apps and the prediction
    # markets connect through their own setups and carry their own help (tests/test_connect_help.py).
    groups = every[:5]
    assert {r['provider'] for r in groups[0]['providers']} == set(PROVIDERS)
    assert {r['provider'] for r in groups[1]['providers']} == set(SEARCH_PROVIDERS)
    registry = default_registry()
    for group in groups:
        for row in group['providers']:
            prefix = {'search': 'search.', 'chain': 'chain.', 'market': 'market.', 'sports': 'sports.'}.get(group['id'], '')
            pid = prefix + row['provider']
            assert registry.get(pid).credential_slot == row['slot']
            assert len(row['description']) < 100
            assert not row['url'] or row['url'].startswith('https://')
    from core.coingecko_auth import PLANS
    assert {r['provider'] for r in groups[3]['providers']} == set(PLANS)
    from core.vool_settings_page import render_vool_settings_html
    html = render_vool_settings_html()
    assert 'Getting a web-search key' not in html
    assert '__KEY_PROVIDER_GUIDE__' not in html
    assert 'core/credential_store.py' not in html


def test_served_guide_choose_save_restart_test_and_remove(vault_home, monkeypatch):
    from core import credential_store, search_providers
    from core.runtime_paths import data_path
    from core.vool_settings_page import render_vool_settings_html
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_get, dispatch_post
    from tests.served_browser import launch_chromium
    runtime = RuntimeServices(display_name='Guide fixture')
    errors = []
    with FakeProviderServer([(200, {'web':{'results':[{'title':'Fixture','url':'https://example.org/'}]}})] * 4) as provider:
        monkeypatch.setitem(search_providers.SEARCH_PROVIDERS, 'brave', replace(search_providers.SEARCH_PROVIDERS['brave'], search_url=provider.url+'/search'))
        policy = data_path('cloud_escalation.json')
        before_policy = policy.read_bytes() if policy.exists() else None

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def send(self, res):
                self.send_response(res.status); self.send_header('Content-Type', res.content_type)
                self.end_headers(); self.wfile.write(res.body)
            def do_GET(self):
                u=urlsplit(self.path)
                if u.path == '/settings':
                    self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers()
                    self.wfile.write(render_vool_settings_html().encode()); return
                self.send(dispatch_get(path=u.path, query=parse_qs(u.query), runtime=runtime,
                                       model_name='fixture', client_host='127.0.0.1'))
            def do_POST(self):
                body=json.loads(self.rfile.read(int(self.headers.get('Content-Length','0'))) or '{}')
                self.send(dispatch_post(path=urlsplit(self.path).path, body=body, headers=dict(self.headers),
                           runtime=runtime, model_name='fixture', client_host='127.0.0.1',
                           workspace_root_provider=lambda: str(vault_home)))
        server=ThreadingHTTPServer(('127.0.0.1',0), Handler)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        manager,browser=launch_chromium()
        try:
            page=browser.new_page(viewport={'width':1120,'height':900})
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.goto(f'http://127.0.0.1:{server.server_port}/settings#keys')
            page.get_by_role('searchbox',name='Find a service',exact=True).wait_for()
            assert provider.request_count == 0
            # Every category is on the page, each one a chip; nothing is connected yet.
            assert page.locator('.conn-cat').count() == 7
            assert page.locator('.conn-chip').count() == 8  # All, then the seven categories
            assert page.get_by_text('Nothing connected yet.',exact=False).is_visible()
            # Search shows only Brave Search, under Search and browsing.
            search=page.get_by_role('searchbox',name='Find a service',exact=True)
            search.fill('Brave')
            assert page.locator('.conn-cat').count() == 1
            assert page.locator('.conn-results .conn-tile').count() == 1
            page.get_by_role('button',name='Connect Brave Search',exact=True).click()
            assert page.get_by_role('combobox',name='Provider',exact=True).input_value() == 'brave'
            page.locator('.key-entry-form input[type=password]').fill('fixture-brave-not-real-0123456789')
            page.get_by_role('button',name='Save key',exact=True).click()
            page.get_by_text('VOOL uses it for live web lookups from now on.',exact=False).wait_for()
            assert credential_store.has_credential('search.web.brave')
            assert provider.request_count == 1
            assert provider.requests[0]['path'] == '/search'
            assert (policy.read_bytes() if policy.exists() else None) == before_policy
            assert page.locator('.key-entry-form input[type=password]').input_value() == ''
            page.reload()
            # The Connected card now holds Brave Search; reading the page sent nothing.
            tile=page.locator('.conn-connected .conn-tile[data-provider=brave]')
            tile.wait_for()
            assert tile.get_attribute('data-state') == 'unchecked'
            assert provider.request_count == 1
            page.on('dialog',lambda d:d.accept())
            page.locator('button.key-test[data-provider=brave]').click()
            page.locator('.key-test-state[data-provider=brave]').filter(has_text='accepted').wait_for()
            assert tile.get_attribute('data-state') == 'working'
            assert provider.request_count == 2
            # The same verdict reaches VOOL itself: the navigator lists Brave Search as connected.
            from core.tool_navigator import source_table
            assert next(r for r in source_table() if r['id'] == 'brave')['connected'] is True
            tile.get_by_role('button',name='Disconnect',exact=True).click()
            tile.wait_for(state='detached')
            assert not credential_store.has_credential('search.web.brave')
            assert next(r for r in source_table() if r['id'] == 'brave')['connected'] is False
            assert provider.request_count == 2
            # A key an older VOOL saved for a model provider this build does not have: listed, nothing to test,
            # and Remove really removes it.
            credential_store.store_credential('llm.cloud.gone-lane', 'fixture-gone-lane-not-real-0123456789')
            page.reload()
            gone_row=page.locator('.inline').filter(has=page.get_by_text('llm.cloud.gone-lane',exact=True))
            gone_row.get_by_role('button',name='Remove',exact=True).wait_for()
            assert gone_row.locator('button.key-test').count() == 0
            gone_row.get_by_role('button',name='Remove',exact=True).click()
            page.get_by_text('llm.cloud.gone-lane',exact=True).wait_for(state='detached')
            assert not credential_store.has_credential('llm.cloud.gone-lane')
            assert provider.request_count == 2
            search=page.get_by_role('searchbox',name='Find a service',exact=True)
            search.fill('no-such-provider')
            assert page.get_by_text('No matching provider.',exact=True).is_visible()
            search.fill('brave')
            page.get_by_role('button',name='Connect Brave Search',exact=True).click()
            assert page.get_by_role('combobox',name='Provider',exact=True).input_value() == 'brave'
            assert not errors, errors
        finally:
            if errors:
                print("Settings browser errors:", errors)
            browser.close(); manager.stop(); server.shutdown(); server.server_close()




def test_security_category_cannot_make_runtime_keys_removable():
    from core.vool_settings_page import render_vool_settings_html
    from tests.chat_page_js_harness import run_node
    source=render_vool_settings_html()
    start=source.index('const KEY_FAMILIES')
    helpers=source[start:source.index('function keyTestMessage',start)]
    # A runtime key falls in the "managed" family, which is listed with no Remove button.
    result=run_node(helpers + "\nconsole.log(JSON.stringify({scanner:keyFamilyOf('security.scanner'),runtime:keyFamilyOf('security.internal'),cas:keyFamilyOf('blackbox.cas.keys')}));")
    assert result == {'scanner':'managed', 'runtime':'managed', 'cas':'managed'}


def test_the_tool_offer_names_what_a_connected_source_is_best_at(vault_home):
    """The model is told which connected source backs a tool and its limits, from the moment the key
    is saved, and the line is gone the moment it is removed. Nothing connected: the offer is unchanged."""
    from core import credential_store
    from core.provider_cards import card
    from core.runtime_execution_tools import runtime_execution_tool_specs

    def search_description() -> str:
        spec = next(s for s in runtime_execution_tool_specs(web_available_fn=lambda: True) if s["intent"] == "web.search")
        return spec["description"]

    plain = search_description()
    assert "Connected sources for this tool" not in plain
    brave = card("brave")
    credential_store.store_credential(brave.slot, "fixture-brave-not-real-0123456789", label=brave.label)
    told = search_description()
    assert told.startswith(plain)
    assert f"{brave.label}: {brave.best_use} Limits: {brave.limits}" in told
    credential_store.delete_credential(brave.slot)
    assert search_description() == plain
