"""The "Test" button for a sports data service in Settings → Connections: one cheap real read.

One request per press, to the address pinned in ``core.sports_providers``, through the one outbound
door, under the named scope ``sports.connection_probe``:

* A **keyed** service is asked with the stored key through the same verifier that judged the key at
  Save (``core.credential_intelligence.verification``), so Save and Test can never disagree. The key
  is read from the credential store for that one request and is never part of the answer.
* An **open** service is asked with no key at all. Its answer is judged by the same status rules.

The answer is a short state in the vocabulary every other Test button uses: ``ok``, ``no_key``,
``unauthorized`` (HTTP 401/403, or the service's own "wrong key" body), ``rate_limited`` (429),
``timeout``, ``unreachable``, ``provider_unavailable`` (5xx), ``endpoint_not_found``,
``malformed_response``, ``unexpected_schema``, ``redirected``, ``refused``, ``unconfirmed``. A keyed
verdict is kept for the Connections light (``core.connection_checks``); an open service has no key to
keep a verdict about.
"""
from __future__ import annotations

import contextlib
from typing import Any

from core import sports_providers as sp

SCOPE = "sports.connection_probe"
#: An open service's answer is read only far enough to judge it; a download is not kept.
_MAX_JSON_BYTES = 2_000_000
_MAX_FILE_BYTES = 512

_TEST_STATES = {
    "verified": "ok", "invalid": "unauthorized", "unauthorized": "unauthorized", "exhausted": "exhausted",
    "rate_limited": "rate_limited", "timeout": "timeout", "network_unavailable": "unreachable",
    "provider_unavailable": "provider_unavailable", "redirected": "redirected", "malformed_response": "malformed_response",
    "unexpected_schema": "unexpected_schema", "endpoint_not_found": "endpoint_not_found", "refused": "refused",
}


def _result(cfg: sp.SportsProviderConfig, status: str, http_status: int | None = None, detail: str = "",
            *, remaining: str = "") -> dict[str, Any]:
    """One check answer for the page, from the verifier's status word."""
    state = _TEST_STATES.get(status, "unconfirmed")
    out: dict[str, Any] = {
        "provider": cfg.provider_id, "label": cfg.label, "keyed": cfg.keyed, "state": state,
        "detail": detail if state in ("refused", "unconfirmed") else state,
        "http_status": http_status,
        # The service itself said the key is wrong (a 401, or its own error body with another status).
        "rejected": cfg.keyed and status == "invalid",
    }
    if remaining.isdigit():
        out["requests_remaining"] = int(remaining)
    return out


def _probe_keyed(cfg: sp.SportsProviderConfig, *, timeout_s: float) -> dict[str, Any]:
    from core.credential_intelligence.provider_registry import default_registry
    from core.credential_intelligence.verification import verify_provider_credential
    from core.credential_store import CredentialReadError, get_credential, strict_reads

    base = {"provider": cfg.provider_id, "label": cfg.label, "keyed": True, "rejected": False}
    try:
        with strict_reads():
            key = get_credential(cfg.credential_slot)
    except CredentialReadError:
        return {**base, "state": "failed", "detail": "the saved key could not be read from this machine's key store",
                "http_status": None}
    if not str(key or "").strip():
        return {**base, "state": "no_key", "detail": "no key stored", "http_status": None}
    wanted = {cfg.remaining_header: ""} if cfg.remaining_header else {}
    outcome = verify_provider_credential(str(key), default_registry().get(cfg.registry_id), timeout_s=timeout_s,
                                         scope=SCOPE, response_headers=wanted)
    remaining = wanted.get(cfg.remaining_header, "") if outcome.status == "verified" else ""
    return _result(cfg, outcome.status, outcome.http_status, outcome.detail, remaining=remaining)


def _probe_open(cfg: sp.SportsProviderConfig, *, timeout_s: float) -> dict[str, Any]:
    import urllib.error

    from core.credential_intelligence.provider_registry import sports_descriptor
    from core.credential_intelligence.verification import classify_verification_response, is_timeout_error
    from core.effect_gateway import named_background_effect_scope
    from core.remote_fetch_policy import RemoteFetchRefusedError, open_remote_url

    wants_json = cfg.answer == "json"
    try:
        with named_background_effect_scope(SCOPE):
            try:
                response = open_remote_url(
                    cfg.check_url, headers={"Accept": "application/json" if wants_json else "*/*"}, method="GET",
                    timeout=timeout_s, provider_id=cfg.registry_id, keyed_or_keyless="keyless",
                )
            except urllib.error.HTTPError as exc:
                response = exc  # a non-2xx status is the service's answer, not a transport failure
            status = int(getattr(response, "status", None) or getattr(response, "code", None) or 0)
            body = b""
            if 200 <= status < 300:
                body = response.read(_MAX_JSON_BYTES if wants_json else _MAX_FILE_BYTES) or b""
            with contextlib.suppress(Exception):
                response.close()
    except RemoteFetchRefusedError:
        return _result(cfg, "refused", detail="the runtime did not permit this request")
    except Exception as exc:
        return _result(cfg, "timeout" if is_timeout_error(exc) else "network_unavailable")
    if 200 <= status < 300 and not wants_json:
        # A file download: the 2xx with a body is the whole answer; there is no JSON shape to read.
        return _result(cfg, "verified" if body else "malformed_response", status)
    outcome = classify_verification_response(sports_descriptor(cfg), status=status, body=body,
                                             headers=getattr(response, "headers", None))
    return _result(cfg, outcome.status, outcome.http_status, outcome.detail)


def probe_sports_provider(provider_id: str, *, timeout_s: float | None = None) -> dict[str, Any]:
    """Check one sports data service with one real request. No key material in the answer."""
    cfg = sp.config_for(provider_id)
    if cfg is None:
        return {"provider": str(provider_id or "")[:40], "state": "failed", "detail": "unknown provider",
                "http_status": None, "keyed": False, "rejected": False}
    from core.credential_intelligence.verification import VERIFY_TIMEOUT_S

    bound = VERIFY_TIMEOUT_S if timeout_s is None else float(timeout_s)
    if not cfg.keyed:
        return _probe_open(cfg, timeout_s=bound)
    result = _probe_keyed(cfg, timeout_s=bound)
    from core.connection_checks import record

    # The verdict rule reads a refused key as "unauthorized with a 401". A service that words the same
    # refusal with another status (a 400, a 403, or a 200 with an error body) refused the key all the same.
    record(cfg.credential_slot, {**result, "http_status": 401} if result.get("rejected") else result)
    return result


__all__ = ["SCOPE", "probe_sports_provider"]
