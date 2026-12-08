"""Free cloud models have their own switch (sls, Dec 8).

Saving a cloud key binds the provider and nothing more. Before this, saving an OpenRouter key
turned the free cloud lane on by itself, while the cloud mode, the status feed and Settings all
still read "off". The lane is now switched only by the owner (Auto backup: off / auto / a free
model), and every surface that reports the cloud state shows the lane's real value.
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from core import cloud_escalation_policy as cep


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path, monkeypatch):
    from core import runtime_paths

    monkeypatch.setenv("VOOL_HOME", str(tmp_path))
    runtime_paths.configure_runtime_home(tmp_path)
    yield
    runtime_paths.configure_runtime_home(None)


@pytest.fixture
def quiet_lanes(monkeypatch):
    # Lane registration and broker epochs are not what this file checks; they stay inert.
    monkeypatch.setattr("core.runtime_provider_defaults.activate_provider_byok", lambda *_a, **_k: True)
    monkeypatch.setattr("core.runtime_provider_defaults.retire_nonactive_provider_lanes", lambda *_a, **_k: None)
    monkeypatch.setattr("core.cloud_runtime.bump_cloud_broker_epoch", lambda *_a, **_k: None)


@pytest.mark.parametrize("provider", ["openrouter", "anthropic", "openai"])
def test_saving_a_key_does_not_switch_the_free_lane_on(quiet_lanes, provider):
    from core.web.api.registry_authorities import bind_saved_cloud_key

    assert cep.load_policy().free_cloud_enabled is False
    bind_saved_cloud_key(provider)
    policy = cep.load_policy()
    assert policy.provider == provider, "the key save must still bind its provider"
    assert policy.free_cloud_enabled is False
    assert policy.mode == cep.MODE_OFF


def test_saving_a_key_keeps_a_free_lane_the_owner_turned_on(quiet_lanes):
    from core.web.api.registry_authorities import bind_saved_cloud_key

    cep.set_free_cloud_enabled(True)
    bind_saved_cloud_key("openrouter")
    assert cep.load_policy().free_cloud_enabled is True


def test_auto_backup_off_turns_the_lane_off_and_keeps_the_chosen_model(monkeypatch):
    from core.cloud_model_control import set_auto_free_model

    free = SimpleNamespace(model_id="novel/heron-chat:free")
    monkeypatch.setattr("core.openrouter_catalog.safe_free_models", lambda **_k: ((free,), 0.0))
    ok, _msg, chosen = set_auto_free_model("novel/heron-chat:free", owner_local=True)
    assert ok and chosen == "novel/heron-chat:free"
    assert cep.load_policy().free_cloud_enabled is True

    ok, msg, chosen = set_auto_free_model("Off", owner_local=True)
    assert ok and chosen == "off" and "off" in msg.lower()
    policy = cep.load_policy()
    assert policy.free_cloud_enabled is False
    assert policy.auto_free_model == "novel/heron-chat:free", "turning it back on picks up the same model"

    ok, _msg, chosen = set_auto_free_model("auto", owner_local=True)
    assert ok and chosen == "auto" and cep.load_policy().free_cloud_enabled is True


def test_only_the_owner_can_switch_the_lane_off():
    from core.cloud_model_control import set_auto_free_model

    cep.set_free_cloud_enabled(True)
    ok, _msg, _chosen = set_auto_free_model("off", owner_local=False)
    assert ok is False
    assert cep.load_policy().free_cloud_enabled is True


def _status_payload(monkeypatch) -> dict:
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_get

    monkeypatch.setattr(
        "core.cloud_connection_state.connection_status",
        lambda provider=None, probe=False: {"provider": "openrouter", "state": "ok", "detail": "authorized"},
    )
    res = dispatch_get(path="/api/cloud/status", query={}, runtime=RuntimeServices(display_name="N"),
                       model_name="vool", client_host="127.0.0.1")
    assert res.status == 200
    return json.loads(res.body.decode("utf-8"))


def test_the_status_feed_reports_the_free_lane_beside_the_mode(monkeypatch):
    payload = _status_payload(monkeypatch)
    assert payload["mode"] == cep.MODE_OFF and payload["free_cloud_enabled"] is False

    cep.set_free_cloud_enabled(True)
    payload = _status_payload(monkeypatch)
    assert payload["mode"] == cep.MODE_OFF
    assert payload["free_cloud_enabled"] is True, "mode 'off' alone hid a lane that can still answer"
    assert payload["auto_free_model"] == "auto"


def test_cloud_status_in_chat_does_not_say_local_only_while_free_models_can_answer():
    from core.agent_runtime.fast_command_surface import _cloud_status_text

    off_text = _cloud_status_text(cep, cep.load_policy())
    assert "every task runs on the free local model" in off_text

    cep.set_free_cloud_enabled(True)
    on_text = _cloud_status_text(cep, cep.load_policy())
    assert "every task runs on the free local model" not in on_text
    assert "Free cloud models are ON" in on_text


def test_settings_offers_off_as_the_free_lane_switch_and_reads_it_back():
    from core.vool_settings_page import render_vool_settings_html

    html = render_vool_settings_html()
    assert "off.value = 'off'" in html
    assert "c.free_cloud_enabled === false" in html
