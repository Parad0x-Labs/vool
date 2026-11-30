"""What an older VOOL left behind on a lane this build does not have: model pins and provider rows.

A pin or a saved model row that names a provider or adapter this build has no code for is never a lane: the pin is
cleared (never moved onto another paid key) and the row is never loaded. Plugin ids that read as VOOL's stay refused.
"""
from __future__ import annotations

import json
import secrets

import pytest

from core import cloud_escalation_policy as policy
from core import plugin_lifecycle as lifecycle
from core import plugin_manager as manager
from core.credential_store import get_credential, store_credential
from tests.test_plugin_manager_v1 import installed, package
from tests.test_plugin_services_v1 import https_service

__all__ = ["https_service", "package"]


def older_profile():
    """A store an older VOOL wrote: a global pin and one chat pin on a provider this build does not have."""
    store_credential('llm.cloud.openai', secrets.token_urlsafe(32))
    raw = {'policy': {'mode': 'auto', 'model': 'old-model', 'provider': 'gone-lane', 'daily_cap': 25, 'free_cloud_enabled': False},
           'chat_models': {'openclaw:' + 'a' * 20: {'model': 'old-model', 'provider': 'gone-lane', 'revision': 2},
                           'openclaw:' + 'b' * 20: {'model': 'chosen-model', 'provider': 'openai', 'revision': 4},
                           'openclaw:' + 'c' * 20: {'model': 'qwen3:8b', 'provider': 'local', 'revision': 1},
                           'openclaw:' + 'd' * 20: {'model': 'm', 'provider': 'plugin-someone-s-provider', 'revision': 1}},
           'usage': {'date': '2026-10-23', 'count': 3}}
    assert policy._write_raw(raw)
    return raw


def test_a_fresh_profile_has_nothing_to_clear(package, https_service):
    assert not policy.clear_unknown_provider_pins()
    assert not policy._store_path().exists()
    assert lifecycle.records() == []
    assert not https_service['log'].exists()


def test_a_pin_on_a_provider_this_build_lacks_is_cleared_and_kept_beside_the_store(package, https_service):
    original = older_profile()
    assert policy.clear_unknown_provider_pins()
    raw = policy._read_raw()
    # Cleared, never moved onto another paid key: the next paid choice goes through the model picker
    # and its spending confirmation. A mode with no provider would resolve to whichever key is saved.
    assert raw['policy']['provider'] == '' and raw['policy']['model'] == '' and raw['policy']['mode'] == 'off'
    assert raw['chat_models']['openclaw:' + 'a' * 20] == {'model': '', 'provider': '', 'revision': 3}
    # Every pin this build still has is left exactly as it was: a provider in its table, a chat's local
    # pin, and a plugin's provider (kept even while that plugin is not installed).
    for chat in ('b', 'c', 'd'):
        assert raw['chat_models']['openclaw:' + chat * 20] == original['chat_models']['openclaw:' + chat * 20]
    assert raw['usage'] == original['usage']
    assert raw['cleared_pins']['policy'] == original['policy']
    assert raw['cleared_pins']['chats'] == {'openclaw:' + 'a' * 20: original['chat_models']['openclaw:' + 'a' * 20]}
    assert not policy.clear_unknown_provider_pins()   # said once: a second start changes nothing
    assert policy.load_policy().provider == '' and policy.load_policy().mode == 'off'
    assert not https_service['log'].exists()


def test_startup_clears_such_a_pin_before_any_lane_is_registered(package, https_service, monkeypatch):
    from core import runtime_provider_defaults
    from core.model_registry import ModelRegistry

    older_profile()
    monkeypatch.setenv('VOOL_LOCAL_MODELS_ENABLED', '0')
    runtime_provider_defaults.ensure_default_runtime_providers(ModelRegistry())
    assert policy._read_raw()['policy']['provider'] == ''
    assert policy.chat_model_selection('openclaw:' + 'a' * 20) == {'model': '', 'provider': ''}


def test_a_model_row_for_an_adapter_this_build_lacks_is_never_loaded(package):
    from storage.db import get_connection
    from storage.model_provider_manifest import get_provider_manifest, list_provider_manifests

    list_provider_manifests()   # the table exists
    conn = get_connection()
    try:
        conn.execute("INSERT INTO model_provider_manifests (provider_name, model_name, source_type, adapter_type, enabled, "
                     "created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
                     ('gone-lane', 'old-model', 'http', 'gone_adapter', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'))
        conn.commit()
    finally:
        conn.close()
    assert get_provider_manifest('gone-lane', 'old-model') is None
    assert not [m for m in list_provider_manifests(enabled_only=False, limit=4096) if m.provider_name == 'gone-lane']


@pytest.mark.parametrize('claimed', ['vool-plugin-sample', 'parad0x-sample'])
def test_a_package_that_claims_a_name_that_reads_as_vools_is_refused(package, https_service, claimed):
    path = package / '.codex-plugin/plugin.json'
    raw = json.loads(path.read_text())
    raw['name'] = raw['vool']['id'] = claimed
    path.write_text(json.dumps(raw))
    with pytest.raises(lifecycle.LifecycleError, match='belongs to a plugin made by VOOL'):
        manager.prepare_local(str(package))
    assert not lifecycle.record_for(claimed)
    assert not get_credential(f'plugin.{claimed}.access')
    assert not https_service['log'].exists()


def path_token_provider(package):
    """A neutral provider that carries its key in the request path, not a wallet-funded one."""
    from tests.test_plugin_manifest_v1 import path_token_manifest

    (package / '.codex-plugin/plugin.json').write_text(json.dumps(path_token_manifest()))


def test_path_token_provider_lists_and_streams_through_existing_pin_path(package, https_service, monkeypatch):
    from adapters.base_adapter import ModelRequest
    from core import plugin_providers, plugin_services
    from core.cloud_model_control import set_cloud_model
    from core.model_registry import ModelRegistry
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_get

    path_token_provider(package)
    info = installed(package)
    manager.enable(info['id'], accepted=True, approval_digest=info['approval_digest'])
    manager.connect(info['id'], 'access', https_service['access'])
    native = plugin_services.native_request
    def routed(*args, **kwargs):
        return native(*args, **kwargs, _connector=https_service['connector'], _tls_context=https_service['context'])
    monkeypatch.setattr(plugin_services, 'native_request', routed)
    monkeypatch.setattr(plugin_providers, 'native_request', routed)
    plugin_providers.refresh_models(info['id'])
    ok, _message, _chosen = set_cloud_model('fixture-model', provider='plugin-sample-path-provider', owner_local=True, confirm_paid=True)
    assert ok, _message
    assert policy.load_policy().provider == 'plugin-sample-path-provider'
    response = dispatch_get(path='/api/cloud/models',query={'provider':['plugin-sample-path-provider']},runtime=RuntimeServices(display_name='Plugin fixture'),model_name='fixture',client_host='127.0.0.1')
    assert response.status == 200 and json.loads(response.body)['models'][0]['id'] == 'fixture-model'
    registry = ModelRegistry()
    model = registry.get_manifest('plugin-sample-path-provider', 'fixture-model')
    prompt = secrets.token_hex(12)
    chunks = list(registry.build_adapter(model).stream_text_task(ModelRequest(task_kind='chat',prompt=prompt,messages=[{'role':'user','content':prompt}])))
    assert ''.join(c.delta_text for c in chunks) == prompt[::-1]
    records = [json.loads(line) for line in https_service['log'].read_text().splitlines()]
    assert records[0]['path_auth'] and not records[0]['authorization_header']
    assert any(r['path'] == '/v1/marketplace/models' and not r['authorized'] for r in records)
    assert https_service['access'] not in json.dumps(manager.inventory()) + https_service['log'].read_text()


def test_a_key_saved_for_a_provider_this_build_lacks_is_listed_with_nothing_to_test_and_can_be_removed(package, https_service):
    """Settings lists every saved key. One an older VOOL saved for a provider this build does not have is marked so
    the page offers Remove only (there is no provider to ask), and the credentials door takes that removal although
    the slot is not one this build writes. It still refuses to SAVE a key into such a slot."""
    from types import SimpleNamespace

    from core.command_registry.groups.convergence import _handle_credentials_list
    from core.credential_store import has_credential
    from core.web.api import registry_authorities as ra

    store_credential('llm.cloud.openai', secrets.token_urlsafe(32))
    store_credential('llm.cloud.gone-lane', secrets.token_urlsafe(32))
    rows = {row['name']: row for row in _handle_credentials_list(None, None).data['credentials']}
    assert rows['llm.cloud.gone-lane']['lane_available'] is False
    assert 'lane_available' not in rows['llm.cloud.openai']
    runtime = SimpleNamespace(runtime_version_stamp={})
    refused = ra.set_credentials_authority({'name': 'llm.cloud.gone-lane', 'value': 'x' * 40}, {}, runtime, client_host='127.0.0.1')
    assert refused.status == 400
    removed = ra.set_credentials_authority({'name': 'llm.cloud.gone-lane', 'delete': True}, {}, runtime, client_host='127.0.0.1')
    assert removed.status == 200 and json.loads(removed.body)['removed'] is True
    assert not has_credential('llm.cloud.gone-lane') and has_credential('llm.cloud.openai')
    assert not https_service['log'].exists()
