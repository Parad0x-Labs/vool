"""SERVED: a weather question whose live lookup failed is not answered "not in the records".

Measured on a fresh install with a model set up: "what's the weather in Paris today?" reached
the model, the live weather lookup failed, and the published reply was "That is not mentioned in
the records I have from our conversations, so I am not going to state one." The memory step had
found nothing in the new chat and left its typed records-absence marker on the turn, and the
publication gate read that marker alone as "this turn's support was the chat's records". A live
ask is not a records question: the reply has to say the current information could not be
obtained.

A real daemon (``apps.vool_api_server`` in its own process and home) on the OpenRouter-compatible
lane, pointed at the SYNTHETIC OpenAI-compatible service of ``tests/test_conversation_intent_served``.
The daemon's internet is a dead proxy, so the weather lookup fails the same way every run.

Pinned:
* weather with a model and a failed lookup: the model is called once and the reply is the
  current-information refusal, never the records notice;
* the failure path that must stay: a question about what the user said, in a chat with no records,
  still gets the records notice.
"""
from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest

from core.unsourced_current_claim import RECORDS_WITHDRAWAL_NOTICE
from tests._web_lookups import switch_web_lookups_on_in_home
from tests.test_conversation_intent_served import (
    OR_MODEL,
    OpenAICompatibleService,
    OpenRouterCompatibleDaemon,
    _answer_text,
    _or_certification,
    _or_completion,
    _session,
    _user_text,
)

DEAD = "http://127.0.0.1:9"
WEATHER = "what's the weather in Paris today?"
WEATHER_REPLY = "It is 18 C and sunny in Paris right now."
RECORDS_QUESTION = "How many tonnes does the yard currently hold according to my notes?"
RECORDS_REPLY = "Your notes say the yard currently holds 12,400 tonnes."
CURRENT_INFORMATION_LEAD = "I looked this up, but what I found doesn't back the answer I wrote"


class OfflineOpenRouterDaemon(OpenRouterCompatibleDaemon):
    """The OpenRouter-compatible daemon with its internet fenced: every lookup fails, loopback answers."""

    def env(self) -> dict[str, str]:
        env = super().env()
        loopback = "127.0.0.1,localhost,::1"
        for name in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
            env[name] = DEAD
        env["NO_PROXY"] = env["no_proxy"] = loopback
        # Web lookups are on (with them off nothing is looked up at all); the fence above is what
        # makes every lookup fail.
        env["VOOL_ENABLE_WEB"] = "1"
        # "A chat with no records" is also a person with no papers about it. Without this the
        # daemon reads whatever is under the home folder of the machine running the test.
        owner_home = self.home.parent / "owner-home"
        owner_home.mkdir(parents=True, exist_ok=True)
        env["HOME"] = str(owner_home)
        return env


def _scripted(body: dict) -> dict:
    probe = _or_certification(body)
    if probe is not None:
        return probe
    text = _user_text(body)
    if "according to my notes" in text:
        return _or_completion(body, content=RECORDS_REPLY)
    return _or_completion(body, content=WEATHER_REPLY)


@pytest.fixture(scope="module")
def lane(tmp_path_factory):
    service = OpenAICompatibleService().start()
    service.reply = _scripted
    daemon = OfflineOpenRouterDaemon(tmp_path_factory.mktemp("live-not-records") / "home", service)
    try:
        # A failed live lookup needs the lookup to be allowed first: Web lookups on, as the person sets it.
        switch_web_lookups_on_in_home(daemon.env())
        daemon.start()
        status, catalog = daemon.call("GET", "/api/cloud/models?provider=openrouter")
        assert status == 200, catalog
        status, pinned = daemon.call("POST", "/api/cloud/model", {"model": OR_MODEL, "provider": "openrouter", "confirm_paid": True})
        assert status == 200 and pinned.get("ok") is True, pinned
        status, certified = daemon.call(
            "POST", "/api/model-tool-certification/run", {"provider_name": "openrouter-byok", "model_name": OR_MODEL}, timeout=420.0
        )
        assert status == 200, certified
        yield SimpleNamespace(service=service, daemon=daemon)
    finally:
        daemon.stop()
        service.stop()


def _turn(lane, text: str) -> tuple[str, list[dict], list[dict]]:
    session = _session(f"live-not-records-{uuid.uuid4()}")
    before = len(lane.service.inference_requests())
    status, answer = lane.daemon.chat(text, session_id=session)
    assert status == 200, answer
    arrived = lane.service.inference_requests()[before:]
    return _answer_text(answer), arrived, lane.daemon.events(session)


def test_weather_with_a_failed_lookup_is_not_answered_from_the_records(lane) -> None:
    # Web lookups are on and every lookup fails at the fence. Since 2026-11-12 (nothing is fetched
    # with the switch off) this test runs with the switch on, where the weather lane itself states
    # the failed reading; it used to reach the model only because the switch-off run let the lane
    # fetch anyway and then handed the failure on.
    reply, _arrived, events = _turn(lane, WEATHER)
    lookups = [event for event in events if event.get("event_type") == "live_data_plan_completed"]
    assert lookups and "0/1 succeeded" in str(lookups[-1].get("message")), lookups
    assert reply != RECORDS_WITHDRAWAL_NOTICE
    assert "records" not in reply.lower(), reply
    assert "paris" in reply.lower() and "no current conditions" in reply.lower(), reply
    assert WEATHER_REPLY not in reply, "an unobserved reading is never published"


def test_a_question_about_what_was_said_in_a_chat_with_no_records_keeps_the_records_notice(lane) -> None:
    # Since the cross-chat recall lane answers questions about the person's own notes, it searches
    # every chat and project and says plainly that nothing is saved, without a model call. Either
    # honest answer is right; what must never happen is the invented figure.
    reply, arrived, _events = _turn(lane, RECORDS_QUESTION)
    assert RECORDS_REPLY not in reply and "12,400" not in reply, reply
    if arrived:
        assert [_user_text(body) for body in arrived] == [RECORDS_QUESTION]
        assert reply == RECORDS_WITHDRAWAL_NOTICE, reply
    else:
        assert reply.startswith("I don't have that saved"), reply
