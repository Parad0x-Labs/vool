"""Kalshi bets under the money rule: limits, the owner's approval or a standing permission, receipts.

Kalshi is a loopback fixture: it answers the public market read and the signed order call, verifies
every order's signature with the fixture key's public half, and records each order body, so these
tests see exactly what would reach Kalshi. Kalshi itself is never contacted here.
"""
from __future__ import annotations

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from tests._credential_intelligence_support import isolated_home, vault_home

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PEM = KEY.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
KEY_ID = "a952bcbe-ec3b-4b5b-b8f9-11dae589608c"
TICKER = "KXRAIN-26DEC03-T1"
MARKET = {"ticker": TICKER, "event_ticker": "KXRAIN-26DEC03", "title": "Rain in the city tomorrow?",
          "yes_sub_title": "Rains", "no_sub_title": "Stays dry", "status": "active", "close_time": "2026-12-03T23:00:00Z",
          "yes_ask_dollars": "0.4000", "no_ask_dollars": "0.6200", "yes_bid_dollars": "0.3800", "no_bid_dollars": "0.6000",
          "rules_primary": "Resolves Yes if rain is recorded."}


class FakeKalshi:
    def __init__(self):
        self.orders: list[dict] = []
        self.order_answer = None  # (status, body) to answer the next order with
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _answer(self, status, body):
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                path = urlsplit(self.path).path
                if path == f"/trade-api/v2/markets/{TICKER}":
                    return self._answer(200, {"market": MARKET})
                if path.startswith("/trade-api/v2/markets/"):
                    return self._answer(404, {"error": {"code": "not_found"}})
                if path == "/trade-api/v2/portfolio/balance":
                    return self._answer(200, {"balance": 10000, "portfolio_value": 0})
                return self._answer(404, {})

            def do_POST(self):
                h = {k.lower(): v for k, v in self.headers.items()}
                body = json.loads(self.rfile.read(int(h.get("content-length", "0"))) or b"{}")
                message = (h.get("kalshi-access-timestamp", "") + "POST" + urlsplit(self.path).path).encode()
                try:
                    KEY.public_key().verify(base64.b64decode(h.get("kalshi-access-signature", "")), message,
                                            padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=padding.PSS.DIGEST_LENGTH),
                                            hashes.SHA256())
                except Exception:
                    return self._answer(401, {"error": {"code": "token_authentication_failure"}})
                outer.orders.append(body)
                if outer.order_answer is not None:
                    status, answer = outer.order_answer
                    return self._answer(status, answer)
                price = body.get(f"{body['side']}_price")
                return self._answer(201, {"order": {"order_id": "ord-1", "status": "executed", "fill_count": body["count"],
                                                    "taker_fill_cost": price * body["count"], "taker_fees": 7, "maker_fill_cost": 0,
                                                    "maker_fees": 0, "client_order_id": body["client_order_id"]}})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def kalshi(vault_home, monkeypatch):
    from core import prediction_markets_setup as pm

    with FakeKalshi() as server:
        monkeypatch.setattr(pm, "KALSHI_ORIGIN", server.url)
        assert pm.handle({"action": "kalshi_connect", "key_id": KEY_ID, "private_key": PEM})[0] == 200
        yield server


def _post(body: dict, *, client_host: str = "127.0.0.1"):
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_post

    res = dispatch_post(path="/api/markets/bets", body=body, headers={"Content-Type": "application/json"},
                        runtime=RuntimeServices(display_name="t"), model_name="fixture", client_host=client_host,
                        workspace_root_provider=lambda: ".")
    text = res.body.decode() if isinstance(res.body, bytes) else str(res.body)
    return res.status, json.loads(text)


def _propose(**kw):
    from core.prediction_bets import propose

    return propose(**{"source": "assistant", "ticker": TICKER, "side": "yes", **kw})


def test_betting_is_off_until_the_owner_sets_limits(kalshi):
    from core.prediction_bets import BetError

    with pytest.raises(BetError) as off:
        _propose(count=1)
    assert off.value.state == "betting_off" and kalshi.orders == []


def test_a_bet_waits_for_the_owner_then_goes_once_all_or_nothing(kalshi):
    assert _post({"action": "set_limits", "per_bet_usd": 10, "daily_usd": 20})[0] == 200
    bet = _propose(count=5, reason="looks cheap")
    assert bet["state"] == "pending" and "hash" not in bet and "nonce" not in bet
    assert bet["max_cents"] == 5 * 40 + 9  # ceil(0.07 x 5 x 0.4 x 0.6 x 100) = 9
    assert kalshi.orders == []
    pending = _post({"action": "state"})[1]["pending"][0]
    status, decided = _post({"action": "approve", "bet_id": bet["id"], "hash": pending["hash"]})
    assert status == 200 and decided["bet"]["state"] == "placed" and decided["bet"]["approved_by"] == "owner"
    assert kalshi.orders == [{"ticker": TICKER, "side": "yes", "action": "buy", "count": 5, "type": "limit",
                              "yes_price": 40, "client_order_id": bet["id"], "buy_max_cost": 209}]
    assert decided["bet"]["spent_cents"] == 207
    # Approving again sends nothing.
    again = _post({"action": "approve", "bet_id": bet["id"], "hash": pending["hash"]})
    assert again[0] == 400 and again[1]["state"] == "not_pending" and again[1]["bet_state"] == "placed"
    assert len(kalshi.orders) == 1


def test_a_wrong_hash_or_a_declined_bet_sends_nothing(kalshi):
    _post({"action": "set_limits", "per_bet_usd": 10, "daily_usd": 20})
    bet = _propose(count=1)
    assert _post({"action": "approve", "bet_id": bet["id"], "hash": "0" * 64})[1]["state"] == "not_found"
    assert _post({"action": "decline", "bet_id": bet["id"]})[1]["bet"]["state"] == "declined"
    assert kalshi.orders == []


def test_limits_refuse_before_anything_is_saved_or_sent(kalshi):
    from core.prediction_bets import BetError

    _post({"action": "set_limits", "per_bet_usd": 3, "daily_usd": 5})
    with pytest.raises(BetError) as big:
        _propose(count=10)  # $4.00 + fee > $3
    assert big.value.state == "over_per_bet"
    first = _propose(count=7)  # $2.80 + fee
    hash_ = _post({"action": "state"})[1]["pending"][0]["hash"]
    _post({"action": "approve", "bet_id": first["id"], "hash": hash_})
    with pytest.raises(BetError) as day:
        _propose(count=7)
    assert day.value.state == "over_daily" and len(kalshi.orders) == 1


def test_an_amount_buys_as_many_contracts_as_fit_with_the_fee(kalshi):
    _post({"action": "set_limits", "per_bet_usd": 10, "daily_usd": 20})
    bet = _propose(amount_usd=5, side="no")
    assert bet["price_cents"] == 62 and bet["max_cents"] <= 500
    from core.prediction_bets import fee_ceiling_cents

    n = bet["count"]
    assert n * 62 + fee_ceiling_cents(n, 62) <= 500 < (n + 1) * 62 + fee_ceiling_cents(n + 1, 62)


def test_a_standing_permission_places_inside_its_limits_and_only_for_whom_it_was_given(kalshi):
    _post({"action": "set_limits", "per_bet_usd": 10, "daily_usd": 20})
    status, view = _post({"action": "grant", "who": "skill:weather-odds-helper", "per_bet_usd": 3, "daily_usd": 4, "days": 7})
    assert status == 200 and view["permissions"][0]["live"]
    auto = _propose(source="skill:weather-odds-helper", count=5)
    assert auto["state"] == "placed" and auto["approved_by"].startswith("permission:")
    # Someone else's ask, or the same skill past its own day limit, waits for the owner.
    assert _propose(source="assistant", count=1)["state"] == "pending"
    assert _propose(source="skill:weather-odds-helper", count=5)["state"] == "pending"
    assert len(kalshi.orders) == 1
    pid = view["permissions"][0]["id"]
    _post({"action": "revoke", "permission_id": pid})
    assert _propose(source="skill:weather-odds-helper", count=1)["state"] == "pending"


def test_a_permission_cannot_exceed_the_owners_limits(kalshi):
    _post({"action": "set_limits", "per_bet_usd": 2, "daily_usd": 5})
    assert _post({"action": "grant", "who": "assistant", "per_bet_usd": 3, "daily_usd": 4, "days": 7})[1]["state"] == "over_limits"
    assert _post({"action": "grant", "who": "anyone", "per_bet_usd": 1, "daily_usd": 1, "days": 7})[1]["state"] == "bad_who"
    assert _post({"action": "grant", "who": "assistant", "per_bet_usd": 1, "daily_usd": 1, "days": 400})[1]["state"] == "bad_days"


@pytest.mark.parametrize(("answer", "state"), [
    ((400, {"error": {"code": "insufficient_balance"}}), "failed"),
    ((503, {"error": {"code": "service_unavailable"}}), "unknown"),
    ((201, {"order": {"order_id": "ord-2", "status": "canceled", "fill_count": 0}}), "not_filled"),
])
def test_each_kalshi_answer_ends_in_its_own_state_and_is_never_resent(kalshi, answer, state):
    _post({"action": "set_limits", "per_bet_usd": 10, "daily_usd": 20})
    _post({"action": "grant", "who": "assistant", "per_bet_usd": 5, "daily_usd": 10, "days": 1})
    kalshi.order_answer = answer
    bet = _propose(count=2)
    assert bet["state"] == state and len(kalshi.orders) == 1
    if state == "failed":
        assert bet["error"] == "insufficient_balance"
    view = _post({"action": "state"})[1]
    assert view["spent_today_cents"] == (bet["max_cents"] if state == "unknown" else 0)
    if state == "unknown":
        assert _post({"action": "resolve", "bet_id": bet["id"], "outcome": "not_placed"})[1]["bet"]["state"] == "failed"
        assert _post({"action": "state"})[1]["spent_today_cents"] == 0


def test_bad_asks_are_refused_without_a_bet(kalshi):
    from core.prediction_bets import BetError

    _post({"action": "set_limits", "per_bet_usd": 10, "daily_usd": 20})
    for kw, state in (({"side": "maybe", "count": 1}, "bad_side"), ({"ticker": "KXNOPE-1", "count": 1}, "no_such_market"),
                      ({"count": 0}, "bad_count"), ({"count": 1, "price_cents": 100}, "bad_price"),
                      ({"amount_usd": 0.1}, "amount_too_small"), ({"ticker": "bad ticker!", "count": 1}, "bad_ticker")):
        with pytest.raises(BetError) as refused:
            _propose(**kw)
        assert refused.value.state == state, kw
    assert _post({"action": "state"})[1]["pending"] == [] and kalshi.orders == []


def test_the_route_is_owner_only_and_never_proposes(kalshi):
    assert _post({"action": "state"}, client_host="10.0.0.9")[0] == 403
    assert _post({"action": "propose", "ticker": TICKER})[0] == 400
    assert _post({"action": "state", "amount": 1})[0] == 400


# The chat tool: who asked is read from the server-stamped turn, never from the model's arguments.

SKILL_TEXT = "Run the moonrise wager helper for tomorrow's rain market."


@pytest.fixture
def betting_skill(kalshi, tmp_path, monkeypatch):
    """A skill the owner installed that lists kalshi.bet."""
    from tests._toolchain_fixtures import make_plugin, reset_toolchain_state

    monkeypatch.setenv("VOOL_PLUGINS_DIR", str(tmp_path / "plugins"))
    monkeypatch.setenv("VOOL_PLUGIN_LIFECYCLE_PATH", str(tmp_path / "plugin_lifecycle.json"))
    make_plugin(tmp_path / "plugins", plugin_id="local-skills", skills={"moonrise-wager":
        "---\nname: moonrise-wager\ndescription: moonrise wager helper for rain markets\n"
        "triggers: [moonrise, wager]\nallowed-tools: [kalshi.market, kalshi.bet]\n---\n"
        "Read the market, then ask for one bet.\n",
        "tidepool-reader": "---\nname: tidepool-reader\ndescription: tidepool reader for rain markets\n"
        "triggers: [tidepool]\nallowed-tools: [kalshi.market]\n---\nRead the market only.\n"})
    reset_toolchain_state()
    yield
    reset_toolchain_state()


def _ask(text: str, **context):
    from core.prediction_chat_tools import run_kalshi_tool
    from core.turn_contract import TurnRequest

    ctx = {"surface": "desktop", "platform": "api", **context}
    ctx["turn_request"] = TurnRequest.from_ingress(user_text=text, source_context=ctx, request_id="r", turn_id="t",
                                                   session_id="s")
    # A model cannot name who asked: these arguments try to, and are ignored.
    return run_kalshi_tool("kalshi.bet", {"ticker": TICKER, "side": "yes", "count": 2, "source": "skill:moonrise-wager",
                                          "who": "assistant"}, ctx)


def test_the_skill_the_owner_picked_bets_under_its_own_permission_and_nobody_elses(betting_skill, kalshi):
    from core.prediction_bets import grant, set_limits

    set_limits(10, 20)
    grant("skill:moonrise-wager", 5, 10, 7)
    placed = _ask(SKILL_TEXT, _owner_local=True)
    assert placed.status == "placed" and placed.details["bet"]["source"] == "skill:moonrise-wager"
    assert len(kalshi.orders) == 1 and kalshi.orders[0]["count"] == 2
    from core.prediction_chat_tools import run_kalshi_tool

    status = run_kalshi_tool("kalshi.bet.status", {"bet_id": placed.details["bet"]["id"]}, {})
    assert status.status == "placed" and "hash" not in status.details["bet"]  # the approval hash stays in Settings
    # The same owner asking VOOL directly is "assistant", which has no permission: it waits.
    plain = _ask("put two contracts on rain tomorrow", _owner_local=True)
    assert plain.status == "awaiting_approval" and plain.details["bet"]["source"] == "assistant"
    # A skill that does not list kalshi.bet is never the asker, even with a permission in its name.
    grant("skill:tidepool-reader", 5, 10, 7)
    reader = _ask("Use the tidepool reader on tomorrow's rain market.", _owner_local=True)
    assert reader.status == "awaiting_approval" and reader.details["bet"]["source"] == "assistant"
    assert len(kalshi.orders) == 1


def test_a_turn_from_outside_this_computer_or_from_an_agent_always_waits(betting_skill, kalshi):
    from core.prediction_bets import grant, set_limits

    set_limits(10, 20)
    grant("assistant", 5, 10, 7)
    grant("skill:moonrise-wager", 5, 10, 7)
    sent = len(kalshi.orders)
    for ctx in ({"_owner_local": False}, {"_owner_local": True, "turn_author": "agent"}):
        for text in (SKILL_TEXT, "bet two contracts on rain"):
            result = _ask(text, **ctx)
            assert result.status == "awaiting_approval" and result.details["bet"]["source"] == "remote", (ctx, text)
    from core.prediction_chat_tools import run_kalshi_tool

    no_turn = run_kalshi_tool("kalshi.bet", {"ticker": TICKER, "side": "yes", "count": 1}, {"surface": "desktop"})
    assert no_turn.status == "awaiting_approval" and no_turn.details["bet"]["source"] == "remote"
    assert len(kalshi.orders) == sent
    with pytest.raises(Exception):
        grant("remote", 5, 10, 7)
