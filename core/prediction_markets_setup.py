"""Kalshi and Polymarket connections: save and check them from Settings, read-only.

* **Kalshi** -- the API Key ID and the private key file Kalshi gives when an API key is created
  (Account & security → API Keys). Checked with one signed ``GET /portfolio/balance`` before it is
  saved; the private key never leaves this computer (only a signature of that one request does).
* **Polymarket** -- the public wallet address shown on the person's Polymarket profile. Nothing
  secret is involved: Polymarket's Data API answers positions for any address. Checked with one
  read of the address's position value before it is saved.

Nothing here places, changes or cancels an order, moves money or signs a transaction. Every request
is a read through the one outbound door (Local Only and the per-turn veto apply). A connection is
stored only after the service answered the check; a rejection, rate limit, timeout or outage stores
nothing. Payloads carry no key material, only states and the read-only figures the check returned.
"""
from __future__ import annotations

import base64
import json
import re
import threading
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

KALSHI_SLOT = "prediction.kalshi"
POLYMARKET_SLOT = "prediction.polymarket"
KALSHI_LABEL = "Kalshi"
POLYMARKET_LABEL = "Polymarket"
KALSHI_ORIGIN = "https://external-api.kalshi.com"
KALSHI_BALANCE_PATH = "/trade-api/v2/portfolio/balance"
POLYMARKET_ORIGIN = "https://data-api.polymarket.com"
POLYMARKET_VALUE_PATH = "/v2/value"
REQUEST_TIMEOUT_S = 15.0
MAX_RESPONSE_BYTES = 64 * 1024
MAX_PEM_CHARS = 16 * 1024

_KEY_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{7,127}")
_ADDRESS_RE = re.compile(r"0x[0-9a-fA-F]{40}")
_lock = threading.RLock()


class MarketSetupError(Exception):
    """A refused or failed step: ``state`` is what the Settings page words; nothing was saved."""

    def __init__(self, state: str, *, http_status: int | None = None, detail: str = ""):
        super().__init__(state)
        self.state, self.http_status, self.detail = state, http_status, detail


@dataclass(frozen=True, repr=False)
class KalshiKey:
    key_id: str
    private_key_pem: str

    def __repr__(self) -> str:
        return "<Kalshi API key: sealed>"


# --------------------------------------------------------------------------- input


def kalshi_key(key_id: object, private_key: object) -> KalshiKey:
    if not isinstance(key_id, str) or not key_id.strip():
        raise MarketSetupError("missing_key_id")
    if not isinstance(private_key, str) or not private_key.strip():
        raise MarketSetupError("missing_private_key")
    key_id = key_id.strip()
    if not _KEY_ID_RE.fullmatch(key_id):
        raise MarketSetupError("bad_key_id")
    pem = private_key.strip().replace("\r\n", "\n")
    if len(pem) > MAX_PEM_CHARS or "-----BEGIN" not in pem or "PRIVATE KEY-----" not in pem:
        raise MarketSetupError("bad_private_key")
    _load_private_key(pem)  # refuses a damaged, password-protected or unsupported key before anything is sent
    return KalshiKey(key_id=key_id, private_key_pem=pem + "\n")


def polymarket_address(value: object) -> str:
    if not isinstance(value, str) or not value.strip():
        raise MarketSetupError("missing_address")
    value = value.strip()
    if not _ADDRESS_RE.fullmatch(value) or int(value[2:], 16) == 0:
        raise MarketSetupError("bad_address")
    return value.lower()


def _load_private_key(pem: str) -> Any:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ed25519, rsa

    try:
        key = serialization.load_pem_private_key(pem.encode("ascii"), password=None)
    except TypeError:
        raise MarketSetupError("private_key_locked") from None  # a passphrase-protected file
    except (ValueError, UnicodeEncodeError):
        raise MarketSetupError("bad_private_key") from None
    except Exception:  # an unsupported algorithm surfaces as UnsupportedAlgorithm
        raise MarketSetupError("bad_private_key") from None
    if not isinstance(key, (rsa.RSAPrivateKey, ed25519.Ed25519PrivateKey)):
        raise MarketSetupError("bad_private_key")
    return key


def kalshi_signature(key: KalshiKey, timestamp_ms: int, method: str, path: str) -> str:
    """Kalshi's request signature: base64 of the signed ``timestamp + METHOD + path`` (no query).

    RSA keys sign with RSA-PSS over SHA-256 (MGF1 SHA-256, salt = digest length); Ed25519 keys
    sign the bytes directly, as Kalshi documents for its two key types."""
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ed25519, padding

    message = f"{int(timestamp_ms)}{method.upper()}{path.split('?', 1)[0]}".encode()
    private = _load_private_key(key.private_key_pem)
    if isinstance(private, ed25519.Ed25519PrivateKey):
        raw = private.sign(message)
    else:
        raw = private.sign(message, padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=padding.PSS.DIGEST_LENGTH),
                           hashes.SHA256())
    return base64.b64encode(raw).decode("ascii")


# --------------------------------------------------------------------------- the one read


def _read_json(url: str, *, headers: dict[str, str], provider_id: str, keyed: bool,
               credential_headers: tuple[str, ...], secrets_in_use: tuple[str, ...]) -> Any:
    return request_json(url, method="GET", headers=headers, provider_id=provider_id, keyed=keyed,
                        credential_headers=credential_headers, secrets_in_use=secrets_in_use)


def request_json(url: str, *, method: str, headers: dict[str, str], provider_id: str, keyed: bool,
                 credential_headers: tuple[str, ...], secrets_in_use: tuple[str, ...], body: dict[str, Any] | None = None,
                 scope: str = "prediction_markets.connection_check") -> Any:
    """One request through the outbound door. A refusal the service named carries its error code
    in ``detail``; a lost answer is ``timeout`` or ``unreachable`` (the caller decides whether the
    request may still have arrived)."""
    import urllib.error

    from core.credential_intelligence.verification import is_timeout_error
    from core.effect_gateway import named_background_effect_scope
    from core.remote_fetch_policy import CredentialRedirectRefusedError, RemoteFetchRefusedError, open_remote_url
    from core.secret_redaction import register_exact_secret

    for value in secrets_in_use:
        register_exact_secret(value)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    # A named client: Polymarket's edge refuses the default urllib agent with a 403 (measured 2026-12-02).
    wire = {**headers, "Accept": "application/json", "User-Agent": "VOOL"}
    if data is not None:
        wire["Content-Type"] = "application/json"
    try:
        with named_background_effect_scope(scope):
            response = open_remote_url(
                url, data=data, headers=wire, method=method, timeout=REQUEST_TIMEOUT_S,
                no_proxy=keyed, provider_id=provider_id, keyed_or_keyless="keyed" if keyed else "keyless",
                credential_headers=credential_headers or None,
            )
            status = int(getattr(response, "status", None) or getattr(response, "code", None) or 0)
            raw = response.read(MAX_RESPONSE_BYTES + 1) or b""
    except RemoteFetchRefusedError:
        raise MarketSetupError("refused") from None
    except CredentialRedirectRefusedError:
        raise MarketSetupError("redirected") from None
    except urllib.error.HTTPError as exc:
        failure = _http_failure(int(exc.code or 0))
        failure.detail = _error_code(exc)
        raise failure from None
    except Exception as exc:
        if is_timeout_error(exc):
            raise MarketSetupError("timeout") from None
        raise MarketSetupError("unreachable") from None
    if not 200 <= status < 300:
        raise _http_failure(status)
    if len(raw) > MAX_RESPONSE_BYTES:
        raise MarketSetupError("unexpected_schema")
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise MarketSetupError("unexpected_schema") from None


def _error_code(exc: Any) -> str:
    """The service's own error code from a refusal body ({"error": {"code": ...}}), letters only."""
    try:
        payload = json.loads((exc.read(4096) or b"").decode("utf-8"))
    except Exception:
        return ""
    error = payload.get("error") if isinstance(payload, dict) else None
    code = error.get("code") if isinstance(error, dict) else (payload.get("code") if isinstance(payload, dict) else "")
    return code if isinstance(code, str) and re.fullmatch(r"[a-z0-9_]{1,64}", code) else ""


def kalshi_request(key: KalshiKey, method: str, path: str, body: dict[str, Any] | None = None, *,
                   scope: str = "prediction_markets.connection_check") -> Any:
    """One signed Kalshi request. ``path`` is the full path from the API root (with any query)."""
    timestamp = int(time.time() * 1000)
    signature = kalshi_signature(key, timestamp, method, path)
    headers = {"KALSHI-ACCESS-KEY": key.key_id, "KALSHI-ACCESS-TIMESTAMP": str(timestamp),
               "KALSHI-ACCESS-SIGNATURE": signature}
    return request_json(KALSHI_ORIGIN + path, method=method, headers=headers, provider_id="prediction.kalshi", keyed=True,
                        credential_headers=("KALSHI-ACCESS-KEY", "KALSHI-ACCESS-SIGNATURE"),
                        secrets_in_use=(key.key_id, signature), body=body, scope=scope)


def kalshi_public(path: str) -> Any:
    """One unauthenticated Kalshi market-data read (markets are public)."""
    return request_json(KALSHI_ORIGIN + path, method="GET", headers={}, provider_id="prediction.kalshi", keyed=False,
                        credential_headers=(), secrets_in_use=())


def _http_failure(status: int) -> MarketSetupError:
    if status == 401:
        return MarketSetupError("unauthorized", http_status=status)
    if status == 403:
        return MarketSetupError("unauthorized", http_status=status)  # a refusal the Test words as "may lack permission"
    if status == 429:
        return MarketSetupError("rate_limited", http_status=status)
    if status == 408 or status >= 500:
        return MarketSetupError("provider_unavailable", http_status=status)
    return MarketSetupError("unconfirmed", http_status=status)


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def check_kalshi(key: KalshiKey) -> dict[str, float]:
    """One signed balance read. Returns cash and position value in dollars."""
    data = kalshi_request(key, "GET", KALSHI_BALANCE_PATH)
    cash = _number(data.get("balance")) if isinstance(data, dict) else None
    if cash is None:
        raise MarketSetupError("unexpected_schema")
    held = _number(data.get("portfolio_value"))
    return {"cash": round(cash / 100.0, 2), "positions": round((held or 0.0) / 100.0, 2)}


def check_polymarket(address: str) -> dict[str, float]:
    """One public read of the address's open position value, in US dollars."""
    data = _read_json(f"{POLYMARKET_ORIGIN}{POLYMARKET_VALUE_PATH}?{urlencode({'user': address})}", headers={},
                      provider_id="prediction.polymarket", keyed=False, credential_headers=(), secrets_in_use=())
    body = data.get("data") if isinstance(data, dict) else None
    value = _number(body.get("value")) if isinstance(body, dict) else None
    if value is None or str(body.get("proxy_wallet") or "").lower() != address.lower():
        raise MarketSetupError("unexpected_schema")
    return {"positions": round(value, 2)}


# --------------------------------------------------------------------------- storage


def _read_slot(slot: str) -> str:
    from core.credential_store import CredentialReadError, get_credential, strict_reads

    try:
        with strict_reads():
            return get_credential(slot) or ""
    except CredentialReadError:
        raise MarketSetupError("store_unreadable") from None


def _write_slot(slot: str, value: str, label: str) -> None:
    from core.credential_store import store_credential

    try:
        store_credential(slot, value, label=label)
    except Exception:
        raise MarketSetupError("store_failed") from None


def saved_kalshi() -> KalshiKey | None:
    """The saved Kalshi key, or None when Kalshi is not connected."""
    return _saved_kalshi()


def _saved_kalshi() -> KalshiKey | None:
    raw = _read_slot(KALSHI_SLOT)
    if not raw:
        return None
    try:
        data = json.loads(raw)
        return KalshiKey(key_id=str(data["key_id"]), private_key_pem=str(data["private_key"]))
    except (ValueError, KeyError, TypeError):
        raise MarketSetupError("store_unreadable") from None


def _saved_polymarket() -> str:
    raw = _read_slot(POLYMARKET_SLOT).strip()
    return raw if _ADDRESS_RE.fullmatch(raw) else ""


def _short(address: str) -> str:
    return f"{address[:6]}…{address[-4:]}" if address else ""


# --------------------------------------------------------------------------- actions


def status() -> dict[str, Any]:
    from core.credential_store import has_credential

    address = _saved_polymarket() if has_credential(POLYMARKET_SLOT) else ""
    return {"ok": True, "kalshi": bool(has_credential(KALSHI_SLOT)), "polymarket": _short(address)}


def connect_kalshi(key_id: object, private_key: object) -> dict[str, Any]:
    key = kalshi_key(key_id, private_key)
    figures = check_kalshi(key)
    with _lock:
        _write_slot(KALSHI_SLOT, json.dumps({"key_id": key.key_id, "private_key": key.private_key_pem}), KALSHI_LABEL)
    return {"ok": True, "provider": "kalshi", "state": "connected", **figures}


def connect_polymarket(address: object) -> dict[str, Any]:
    address = polymarket_address(address)
    figures = check_polymarket(address)
    with _lock:
        _write_slot(POLYMARKET_SLOT, address, POLYMARKET_LABEL)
    return {"ok": True, "provider": "polymarket", "state": "connected", "account": _short(address), **figures}


def test_saved(provider: object) -> dict[str, Any]:
    """The Settings Test button: the same read-only check the connection used.

    Its verdict is kept for the Connections page and the tool navigator (``core.connection_checks``);
    a check that raised is recorded with the state the page words."""
    from core.connection_checks import record

    slot = {"kalshi": KALSHI_SLOT, "polymarket": POLYMARKET_SLOT}.get(provider)  # type: ignore[arg-type]
    try:
        result = _test_saved(provider)
    except MarketSetupError as exc:
        if slot:
            record(slot, {"state": exc.state, "http_status": exc.http_status})
        raise
    if slot:
        record(slot, result)
    return result


def _test_saved(provider: object) -> dict[str, Any]:
    if provider == "kalshi":
        key = _saved_kalshi()
        if key is None:
            return {"ok": False, "provider": "kalshi", "state": "no_key"}
        return {"ok": True, "provider": "kalshi", "state": "ok", **check_kalshi(key)}
    if provider == "polymarket":
        address = _saved_polymarket()
        if not address:
            return {"ok": False, "provider": "polymarket", "state": "no_key"}
        return {"ok": True, "provider": "polymarket", "state": "ok", "account": _short(address), **check_polymarket(address)}
    raise MarketSetupError("invalid")


def remove(provider: object) -> dict[str, Any]:
    from core.credential_store import delete_credential

    slot = {"kalshi": KALSHI_SLOT, "polymarket": POLYMARKET_SLOT}.get(provider)  # type: ignore[arg-type]
    if slot is None:
        raise MarketSetupError("invalid")
    with _lock:
        delete_credential(slot)
    return {"ok": True, "provider": provider, "state": "removed"}


_ACTIONS = {
    "status": (frozenset(), lambda body: status()),
    "kalshi_connect": (frozenset({"key_id", "private_key"}),
                       lambda body: connect_kalshi(body.get("key_id"), body.get("private_key"))),
    "polymarket_connect": (frozenset({"address"}), lambda body: connect_polymarket(body.get("address"))),
    "test": (frozenset({"provider"}), lambda body: test_saved(body.get("provider"))),
    "remove": (frozenset({"provider"}), lambda body: remove(body.get("provider"))),
}

#: Body fields the HTTP route accepts, and the ones withheld from the request digest (they hold a key).
FIELDS = frozenset({"action", "key_id", "private_key", "address", "provider"})
SECRET_FIELDS = ("private_key", "key_id")


def handle(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """One Settings action → (HTTP status, payload). Payloads never carry key material."""
    action = body.get("action") if isinstance(body, dict) else None
    if action not in _ACTIONS:
        return 400, {"ok": False, "state": "invalid"}
    allowed, run = _ACTIONS[action]
    if set(body) - {"action"} - allowed:
        return 400, {"ok": False, "state": "invalid"}
    try:
        return 200, run(body)
    except MarketSetupError as exc:
        return 400, {"ok": False, "state": exc.state, "http_status": exc.http_status}


__all__ = [
    "FIELDS", "KALSHI_SLOT", "POLYMARKET_SLOT", "SECRET_FIELDS", "KalshiKey", "MarketSetupError",
    "handle", "kalshi_key", "kalshi_signature", "polymarket_address",
]
