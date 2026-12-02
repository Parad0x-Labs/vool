"""Kalshi and Polymarket connections from Settings: check, save, Test and Remove, read-only.

Kalshi and Polymarket are loopback fixtures that answer the documented shapes. The Kalshi fixture
verifies each request's signature with the public half of the fixture key, so a wrong signing string,
padding or header is refused exactly as Kalshi refuses it. Neither real service is contacted here;
what the real services answer is checked on the owner's machine.
"""
from __future__ import annotations

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, padding, rsa

from tests._credential_intelligence_support import isolated_home, vault_home

KEY_ID = "a952bcbe-ec3b-4b5b-b8f9-11dae589608c"
ADDRESS = "0x56687bf447db6ffa42ffe2204a05edaa20f55839"


def _rsa_pem(key) -> str:
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                             serialization.NoEncryption()).decode()


def _pkcs8_pem(key) -> str:
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                             serialization.NoEncryption()).decode()


RSA_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
ED_KEY = ed25519.Ed25519PrivateKey.generate()


def _verify(public, message: bytes, signature: bytes) -> bool:
    try:
        if isinstance(public, ed25519.Ed25519PublicKey):
            public.verify(signature, message)
        else:
            public.verify(signature, message, padding.PSS(mgf=padding.MGF1(hashes.SHA256()),
                                                          salt_length=padding.PSS.DIGEST_LENGTH), hashes.SHA256())
        return True
    except Exception:
        return False


class FakeMarkets:
    """GET /trade-api/v2/portfolio/balance (signed, Kalshi) and GET /v2/value?user= (Polymarket)."""

    def __init__(self, public_key, script=None):
        self.script = list(script or [])
        self.requests: list[dict[str, str]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _answer(self, status, body):
                raw = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                h = {k.lower(): v for k, v in self.headers.items()}
                outer.requests.append({"path": self.path, **h})
                if outer.script:
                    return self._answer(*outer.script.pop(0))
                parts = urlsplit(self.path)
                if parts.path == "/trade-api/v2/portfolio/balance":
                    message = (h.get("kalshi-access-timestamp", "") + "GET" + parts.path).encode()
                    try:
                        signature = base64.b64decode(h.get("kalshi-access-signature", ""))
                    except ValueError:
                        signature = b""
                    if h.get("kalshi-access-key") == KEY_ID and _verify(public_key, message, signature):
                        return self._answer(200, {"balance": 12345, "portfolio_value": 400, "updated_ts": 1})
                    return self._answer(401, {"error": {"code": "token_authentication_failure"}})
                if parts.path == "/v2/value":
                    user = parse_qs(parts.query).get("user", [""])[0]
                    return self._answer(200, {"data": {"proxy_wallet": user, "value": 87.5}})
                return self._answer(404, {"error": "not found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def _serve(monkeypatch, public_key, script=None):
    from core import prediction_markets_setup as pm

    server = FakeMarkets(public_key, script)
    monkeypatch.setattr(pm, "KALSHI_ORIGIN", server.url)
    monkeypatch.setattr(pm, "POLYMARKET_ORIGIN", server.url)
    return server


@pytest.fixture
def markets(vault_home, monkeypatch):
    with _serve(monkeypatch, RSA_KEY.public_key()) as server:
        yield server


def _post(body: dict, *, client_host: str = "127.0.0.1", headers: dict | None = None):
    from core.web.api.runtime import RuntimeServices
    from core.web.api.service import dispatch_post

    res = dispatch_post(path="/api/markets/setup", body=body, headers={"Content-Type": "application/json", **(headers or {})},
                        runtime=RuntimeServices(display_name="t"), model_name="fixture", client_host=client_host,
                        workspace_root_provider=lambda: ".")
    text = res.body.decode() if isinstance(res.body, bytes) else str(res.body)
    assert "PRIVATE KEY" not in text and KEY_ID not in text, "key material came back in a response"
    return res.status, json.loads(text)


def _stored(slot: str) -> str:
    from core.credential_store import get_credential

    return get_credential(slot) or ""


def test_signature_is_the_documented_string_for_both_key_types():
    from core.prediction_markets_setup import kalshi_key, kalshi_signature

    for private, pem in ((RSA_KEY, _rsa_pem(RSA_KEY)), (RSA_KEY, _pkcs8_pem(RSA_KEY)), (ED_KEY, _pkcs8_pem(ED_KEY))):
        key = kalshi_key(KEY_ID, pem)
        sig = base64.b64decode(kalshi_signature(key, 1703123456789, "get", "/trade-api/v2/portfolio/balance?subaccount=0"))
        # The query is not signed, the method is upper case, the timestamp is milliseconds.
        assert _verify(private.public_key(), b"1703123456789GET/trade-api/v2/portfolio/balance", sig)
        assert repr(key) == "<Kalshi API key: sealed>"


@pytest.mark.parametrize(("key_id", "pem", "state"), [
    ("", "x", "missing_key_id"),
    (KEY_ID, "", "missing_private_key"),
    ("not an id!", _rsa_pem(RSA_KEY), "bad_key_id"),
    (KEY_ID, "-----BEGIN PRIVATE KEY-----\nnot base64\n-----END PRIVATE KEY-----", "bad_private_key"),
    (KEY_ID, RSA_KEY.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode(),
     "bad_private_key"),
    (KEY_ID, RSA_KEY.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                   serialization.BestAvailableEncryption(b"pw")).decode(), "private_key_locked"),
], ids=["no_key_id", "no_private_key", "bad_key_id", "not_base64", "public_key", "locked_key"])
def test_unusable_kalshi_input_is_refused_before_anything_is_sent(markets, key_id, pem, state):
    status, payload = _post({"action": "kalshi_connect", "key_id": key_id, "private_key": pem})
    assert (status, payload["state"]) == (400, state)
    assert markets.requests == []
    assert _stored("prediction.kalshi") == ""


def test_kalshi_key_is_checked_with_one_signed_balance_read_then_saved(markets):
    status, payload = _post({"action": "kalshi_connect", "key_id": KEY_ID, "private_key": _rsa_pem(RSA_KEY)})
    assert status == 200 and payload["state"] == "connected"
    assert (payload["cash"], payload["positions"]) == (123.45, 4.0)
    assert len(markets.requests) == 1 and markets.requests[0]["path"] == "/trade-api/v2/portfolio/balance"
    saved = json.loads(_stored("prediction.kalshi"))
    assert saved["key_id"] == KEY_ID and "PRIVATE KEY" in saved["private_key"]
    assert _post({"action": "status"})[1] == {"ok": True, "kalshi": True, "polymarket": ""}
    status, payload = _post({"action": "test", "provider": "kalshi"})
    assert status == 200 and payload["state"] == "ok" and payload["cash"] == 123.45
    assert _post({"action": "remove", "provider": "kalshi"})[0] == 200
    assert _stored("prediction.kalshi") == ""
    assert _post({"action": "test", "provider": "kalshi"})[1]["state"] == "no_key"


def test_ed25519_kalshi_key_connects(vault_home, monkeypatch):
    with _serve(monkeypatch, ED_KEY.public_key()):
        status, payload = _post({"action": "kalshi_connect", "key_id": KEY_ID, "private_key": _pkcs8_pem(ED_KEY)})
    assert status == 200 and payload["cash"] == 123.45


def test_a_key_kalshi_refuses_is_not_saved(markets):
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    status, payload = _post({"action": "kalshi_connect", "key_id": KEY_ID, "private_key": _rsa_pem(other)})
    assert (status, payload["state"], payload["http_status"]) == (400, "unauthorized", 401)
    assert _stored("prediction.kalshi") == ""


@pytest.mark.parametrize(("answer", "state"), [
    ((429, {"error": "slow down"}), "rate_limited"),
    ((503, {"error": "down"}), "provider_unavailable"),
    ((403, {"error": "no"}), "unauthorized"),
    ((200, {"unexpected": True}), "unexpected_schema"),
    ((200, b"<html>not json</html>"), "unexpected_schema"),
])
def test_every_failed_check_names_its_state_and_saves_nothing(vault_home, monkeypatch, answer, state):
    with _serve(monkeypatch, RSA_KEY.public_key(), [answer]):
        status, payload = _post({"action": "kalshi_connect", "key_id": KEY_ID, "private_key": _rsa_pem(RSA_KEY)})
    assert (status, payload["state"]) == (400, state)
    assert _stored("prediction.kalshi") == ""


def test_an_unreachable_service_saves_nothing(vault_home, monkeypatch):
    from core import prediction_markets_setup as pm

    monkeypatch.setattr(pm, "POLYMARKET_ORIGIN", "http://127.0.0.1:9")  # discard port: nothing listens
    status, payload = _post({"action": "polymarket_connect", "address": ADDRESS})
    assert (status, payload["state"]) == (400, "unreachable")
    assert _stored("prediction.polymarket") == ""


@pytest.mark.parametrize("address", ["", "0x12", "0x" + "0" * 40, "1x" + "a" * 40, ADDRESS + "00", " 0xZZ" + "a" * 38])
def test_a_malformed_polymarket_address_is_refused_before_anything_is_sent(markets, address):
    status, payload = _post({"action": "polymarket_connect", "address": address})
    assert status == 400 and payload["state"] in {"missing_address", "bad_address"}
    assert markets.requests == []


def test_polymarket_address_is_read_once_and_saved(markets):
    status, payload = _post({"action": "polymarket_connect", "address": ADDRESS.upper().replace("0X", "0x")})
    assert status == 200 and payload["positions"] == 87.5 and payload["account"] == "0x5668…5839"
    assert markets.requests[0]["path"] == f"/v2/value?user={ADDRESS}"
    assert "authorization" not in markets.requests[0]
    assert _stored("prediction.polymarket") == ADDRESS
    assert _post({"action": "status"})[1]["polymarket"] == "0x5668…5839"
    assert _post({"action": "test", "provider": "polymarket"})[1]["positions"] == 87.5


def test_polymarket_answer_for_another_address_is_not_trusted(vault_home, monkeypatch):
    with _serve(monkeypatch, None, [(200, {"data": {"proxy_wallet": "0x" + "1" * 40, "value": 5}})]):
        status, payload = _post({"action": "polymarket_connect", "address": ADDRESS})
    assert (status, payload["state"]) == (400, "unexpected_schema")
    assert _stored("prediction.polymarket") == ""


def test_the_route_refuses_strangers_and_unknown_fields(markets):
    assert _post({"action": "status"}, client_host="10.0.0.5")[0] == 403
    assert _post({"action": "status", "amount": 5})[0] == 400
    assert _post({"action": "place_order"})[0] == 400
    assert _post({"action": "remove", "provider": "elsewhere"})[0] == 400
