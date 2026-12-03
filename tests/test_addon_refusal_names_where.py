"""A refused add-on action leaves its cause in the log: the type and where it was raised, never the text."""
import logging


def test_a_refused_plugin_install_logs_where_it_was_refused(monkeypatch, caplog):
    from core import plugin_manager
    from core.web.api import addon_api

    def refuse(_action, _body):
        raise ValueError("/Users/someone/private/path")

    monkeypatch.setattr(plugin_manager, "handle", refuse)
    monkeypatch.setattr(addon_api, "same_origin_json_refusal", lambda _headers: None, raising=False)
    with caplog.at_level(logging.WARNING, logger=addon_api.__name__):
        status, body = addon_api.handle_addon_post(
            {"action": "plugin_install", "review_id": "0" * 32, "digest": "d", "accepted": True, "findings_seen": 0},
            {}, "127.0.0.1")
    assert (status, body["error"]) == (400, "addon_refused")
    line = " ".join(record.getMessage() for record in caplog.records)
    assert "plugin_install refused: ValueError at" in line and "refuse" in line
    assert "/Users/someone" not in line
