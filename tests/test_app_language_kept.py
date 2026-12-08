"""The app language the person picked is kept by VOOL itself, not only in a cookie.

The Mac app's windows share a WebKit store that is thrown away on quit, so a language kept only in
the page's ``vool_ui_locale`` cookie came back as English in a reopened window or after a restart
(the same flaw the theme had, fixed in core/ui_palette.py). The picker now saves its choice on the
server (POST /api/ui-locale, core/i18n/ui_locale_store.py) and every reader goes through one
precedence: ?ui_locale= > the saved choice > the cookie > English.
"""
from __future__ import annotations

import re

import pytest

from core.web.api.service import dispatch_get, dispatch_post, request_ui_locale


class _Stamp:
    runtime_version_stamp = {"commit": "t"}


LOCAL_JSON = {"content-type": "application/json", "host": "127.0.0.1:11435"}


@pytest.fixture(autouse=True)
def own_profile(tmp_path, monkeypatch):
    monkeypatch.setenv("VOOL_HOME", str(tmp_path / "home"))


def _save(locale, headers=None, client_host="127.0.0.1"):
    return dispatch_post(path="/api/ui-locale", body={"locale": locale}, headers=dict(headers or LOCAL_JSON),
                         runtime=_Stamp(), model_name="m", workspace_root_provider=lambda: None,
                         client_host=client_host)


def _page_locale(path, headers=None, query=None):
    response = dispatch_get(path=path, query=query or {}, runtime=_Stamp(), model_name="m",
                            headers=headers or {}, client_host="127.0.0.1")
    body = response.body.decode("utf-8") if isinstance(response.body, bytes) else str(response.body)
    match = re.search(r'<html lang="([a-zA-Z-]+)"', body)
    return match.group(1) if match else "(none)"


def test_a_saved_language_opens_every_window_without_a_cookie():
    response = _save("fr")
    assert response.status == 200, response.body
    # A reopened Settings and a fresh chat window carry no cookie at all.
    assert _page_locale("/settings") == "fr"
    assert _page_locale("/chat") == "fr"
    # A chat turn and every other request from such a window read the same choice.
    assert request_ui_locale({}) == "fr"


def test_the_latest_pick_wins_over_a_stale_cookie_and_a_query_still_wins_over_both():
    assert _save("ja").status == 200
    assert _page_locale("/settings", {"cookie": "vool_ui_locale=de"}) == "ja"
    assert _page_locale("/settings", {"cookie": "vool_ui_locale=de"}, {"ui_locale": ["pl"]}) == "pl"
    assert _save("en").status == 200
    assert _page_locale("/settings", {"cookie": "vool_ui_locale=de"}) == "en"


def test_with_nothing_saved_the_cookie_still_decides():
    assert _page_locale("/settings", {"cookie": "vool_ui_locale=es"}) == "es"
    assert _page_locale("/settings") == "en"


def test_a_tag_that_names_no_app_language_is_refused_and_nothing_changes():
    assert _save("pt").status == 200
    for bad in ("xx-invalid", "", "sw", None):
        response = _save(bad)
        assert response.status == 400, (bad, response.body)
    assert _page_locale("/chat") == "pt"


def test_only_this_apps_own_page_on_this_computer_may_save_it():
    assert _save("de", client_host="192.0.2.7").status == 403
    assert _save("de", headers={"content-type": "text/plain"}).status == 403
    assert _save("de", headers={**LOCAL_JSON, "origin": "http://127.0.0.1:9999"}).status == 403
    assert _save("de", headers={**LOCAL_JSON, "sec-fetch-site": "cross-site"}).status == 403
    assert _page_locale("/settings") == "en"


def test_an_unreadable_saved_file_falls_back_to_the_cookie():
    from core.i18n.ui_locale_store import _ui_locale_file

    path = _ui_locale_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    for broken in ("{not json", '["fr"]', '{"locale": "klingon"}'):
        path.write_text(broken, encoding="utf-8")
        assert _page_locale("/settings", {"cookie": "vool_ui_locale=ko"}) == "ko", broken
        assert _page_locale("/settings") == "en", broken


def test_the_wallet_reads_the_saved_choice_for_a_page_request_and_leaves_a_projection_alone():
    from core.i18n.turn_locale import bind_turn_locale, reset_turn_locale, turn_locale
    from core.web.api.wallet_api import _request_locale

    assert _save("vi").status == 200
    with _request_locale({"host": "127.0.0.1:11435"}):
        assert turn_locale() == "vi"
    token = bind_turn_locale("ar")
    try:
        with _request_locale(None):
            assert turn_locale() == "ar"
    finally:
        reset_turn_locale(token)
