"""Words VOOL composed itself come back in the language the person asked in, with the data unchanged.

Real app (main d2007c948, qwen3:8b, Dec 8): French, Spanish and Polish asks to an imported skill were answered 0 of 4
in their language; the English came from fast-path templates and the synthesis fallback. The rewrite is the model's
(stood in for here, since the tests reach no model); what is checked is when it is asked for, that a rewrite which
changes any data is refused, and that both seams every composed reply passes use it. Asks are fresh wording.
"""
from __future__ import annotations

from unittest import mock

import pytest

from core.i18n import composed_reply_language as crl

REPLY = "Folder: ~/Downloads/stall-week-49 holds 10 files. The total is 954 units, sold on 3/12/2026."
GOOD = {
    "fr": "Dossier : ~/Downloads/stall-week-49 contient 10 fichiers. Le total est de 954 unités, vendues le 3/12/2026.",
    "es": "Carpeta: ~/Downloads/stall-week-49 tiene 10 archivos. El total es de 954 unidades, vendidas el 3/12/2026.",
    "pl": "Folder: ~/Downloads/stall-week-49 zawiera 10 plików. Razem jest 954 sztuk, sprzedanych 3/12/2026.",
    "de": "Ordner: ~/Downloads/stall-week-49 enthält 10 Dateien. Die Summe ist 954 Stück, verkauft am 3/12/2026.",
}
ASKS = {
    "fr": "Tu peux jeter un œil au dossier du marché et me dire combien on a vendu ?",
    "es": "¿Me dices cuántas unidades vendimos en el puesto esta semana?",
    "pl": "Czy możesz sprawdzić, ile sztuk sprzedaliśmy w tym tygodniu na straganie?",
    "de": "Kannst du mir sagen, wie viele Stück wir diese Woche am Stand verkauft haben?",
}


@pytest.mark.parametrize("locale", sorted(ASKS))
def test_the_ask_language_is_read_from_its_own_words(locale):
    assert crl.asked_language(ASKS[locale]) == locale


def test_an_english_ask_asks_for_no_rewrite():
    with mock.patch("core.intent_arbiter.render_in_language") as render:
        assert crl.in_the_asks_language(REPLY, "how many units did the stall sell this week?") == REPLY
    render.assert_not_called()


@pytest.mark.parametrize("locale", sorted(ASKS))
def test_a_composed_english_reply_comes_back_in_the_asks_language(locale):
    with mock.patch("core.intent_arbiter.render_in_language", return_value=GOOD[locale]) as render:
        assert crl.in_the_asks_language(REPLY, ASKS[locale]) == GOOD[locale]
    render.assert_called_once()


@pytest.mark.parametrize("broken", [
    GOOD["fr"].replace("954", "945"),                                   # a number changed
    GOOD["fr"].replace("~/Downloads/stall-week-49 ", ""),               # a path dropped
    GOOD["fr"].replace("3/12/2026", "12/3/2026"),                       # a date rewritten
    "Folder: ~/Downloads/stall-week-49 holds 10 files. The total is 954 units, sold on 3/12/2026. Sure!",  # English
    "Dossier.",                                                          # most of it dropped
])
def test_a_rewrite_that_changes_more_than_the_wording_is_refused(broken):
    with mock.patch("core.intent_arbiter.render_in_language", return_value=broken):
        assert crl.in_the_asks_language(REPLY, ASKS["fr"]) == REPLY


def test_with_no_model_to_ask_the_reply_is_served_as_it_was():
    with mock.patch("core.intent_arbiter.render_in_language", return_value=None):
        assert crl.in_the_asks_language(REPLY, ASKS["es"]) == REPLY


def test_a_reply_already_in_the_asks_language_is_not_rewritten():
    with mock.patch("core.intent_arbiter.render_in_language") as render:
        assert crl.in_the_asks_language(GOOD["de"], ASKS["de"]) == GOOD["de"]
    render.assert_not_called()


def test_a_translation_request_keeps_its_own_rules():
    ctx = {"response_language_policy": {"expected_language": "none", "reason": "translation_request"}}
    with mock.patch("core.intent_arbiter.render_in_language") as render:
        assert crl.in_the_asks_language(REPLY, ASKS["fr"], source_context=ctx) == REPLY
    render.assert_not_called()


def test_the_fast_path_seam_serves_the_rewrite():
    from apps.vool_agent import VoolAgent

    agent = VoolAgent(backend_name="test-backend", device="channel-test", persona_id="default")
    with mock.patch("core.intent_arbiter.render_in_language", return_value=GOOD["pl"]):
        result = agent._fast_path_result(
            session_id="composed-language", user_input=ASKS["pl"], response=REPLY, confidence=0.9,
            source_context={"_owner_local": True}, reason="machine_read",
        )
    assert result["response"] == GOOD["pl"]


def test_the_final_chat_output_seam_serves_the_rewrite():
    from core.agent_runtime.response import _validate_final_chat_output

    ctx = {"conversation_history": [{"role": "user", "content": ASKS["es"]}]}
    with mock.patch("core.intent_arbiter.render_in_language", return_value=GOOD["es"]):
        out = _validate_final_chat_output(REPLY, source_context=ctx)
    assert out == GOOD["es"]


def test_the_rewrite_goes_through_the_sealed_local_site_as_text_not_a_verdict(monkeypatch):
    from core import intent_arbiter

    sent: dict = {}

    class _Answer:
        def raise_for_status(self):
            return None

        def json(self):
            return {"message": {"content": GOOD["fr"]}}

    def post(url, json=None, timeout=None):
        sent.update(json or {})
        return _Answer()

    monkeypatch.setattr(intent_arbiter, "arbiter_enabled", lambda: True)
    monkeypatch.setattr(intent_arbiter, "_judge_model_for", lambda source_context: "qwen3:8b")
    monkeypatch.setattr("requests.post", post)
    assert intent_arbiter.render_in_language(REPLY, "French") == GOOD["fr"]
    assert "format" not in sent and sent["options"]["num_predict"] > 24
    assert REPLY in sent["messages"][0]["content"]
