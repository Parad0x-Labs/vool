"""x402 on Base, paid from a Crypto Pilot wallet: VOOL's own EIP-3009 client, the money authority this wallet's.

A v2 ``PAYMENT-REQUIRED`` challenge's ``exact`` EVM entry is paid with an EIP-3009 ``transferWithAuthorization``
the resource's facilitator submits and pays the gas for. This lane reads the challenge, builds the authorization from
the approved terms (:func:`build_payment_header`, on ``core.wallet.evm``'s typed data) and keeps every decision about
money here:

1. A 402 the ordinary x402 door meets for a Crypto Pilot wallet on Base or Base Sepolia (:func:`claims_challenge`)
   becomes ONE capped proposal bound to that exact request, under the origin ``x402_sdk`` (:func:`park_challenge`),
   when its ``exact`` entry for the wallet's own row names the registry's EIP-3009 token. Nothing is signed. The
   request binding, its one key per request and its replay rules are the Solana x402 lane's
   (``core.wallet.paykit_x402``).
2. The owner approves it on the Crypto Pilot sheet: one quote, one credential. The lifecycle claims it (the amount
   held; no network fee, the facilitator pays it), then the authorization is built inside the signing session and
   signed through :class:`GuardedTypedDataSigner`, which signs ONCE and only typed data that is exactly the approved
   transfer (:func:`verify_authorization_request`), then the SAME stored request goes once, with the payment, to the
   challenged origin only.
3. Settlement is believed only from the chain: a successful receipt carrying, from the token contract, this wallet's
   ``AuthorizationUsed`` for this nonce and its ``Transfer`` of exactly the approved amount to the approved payee
   (:func:`authorization_settlement`). A transaction the resource names is checked that way; otherwise the observer
   finds it by the authorization's own nonce. An authorization the chain never used is worthless once a finalized
   block is past its ``validBefore``: only then does the payment fail, with nothing moved and no fee, and the amount
   stop counting against the limits (one that never left is released then).

Signing needs the ``evm`` extra (eth-account), which the app ships; without it the wallet's EVM lanes refuse typed
(``wallet_dependency_unavailable``). (Before 0.8.1 this lane delegated reading and building to the x402 Foundation
SDK, an optional extra; the module, origin, channel and binding names kept from then are stored values, unchanged so
payments recorded then still read.)
"""
from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import secrets
import time
from typing import Any

from core.wallet import chains, config, custody, proposals
from core.wallet.security import wallet_fault

AUTHORITY = "core.wallet.x402_sdk"
PAYMENT_REQUIRED_HEADER = "payment-required"
PAYMENT_SIGNATURE_HEADER = "PAYMENT-SIGNATURE"
PAYMENT_RESPONSE_HEADER = "payment-response"
SCHEME_EXACT = "exact"
PRIMARY_TYPE = "TransferWithAuthorization"
#: keccak("AuthorizationUsed(address,bytes32)"): the event an EIP-3009 token emits when an authorization is used
AUTHORIZATION_USED_TOPIC0 = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5"
#: a validBefore computed from the builder's clock may sit this far past the guard's (the two clocks are read apart)
CLOCK_SKEW_SECONDS = 30
#: the authorization's window must have at least this long left, on the chain's clock and ours, when the request leaves
SEND_MARGIN_SECONDS = 5
#: blocks per ``eth_getLogs`` read when the chain is searched for an authorization's use
LOG_SPAN_BLOCKS = 500

#: proposal_id -> the delivered resource body, for the caller of the approval that delivered it. Process memory only:
#: a paid response is the caller's data, never written to the wallet store (its digest and size are).
_DELIVERED_BODIES: dict[str, bytes] = {}
#: proposal_id -> a resource body that arrived before its payment was confirmed. Process memory only; released by
#: :func:`held_body` once the transfer is confirmed, dropped when it ends any other way.
_HELD_BODIES: dict[str, bytes] = {}
#: payments whose caller waits for a held body (pay-per-answer AI registers its own just before approval); any other
#: payment's early answer is not held, so nothing collects bodies no one will ever read
_HOLD_FOR: set[str] = set()


def eip3009_asset(network: Any, address: str = "") -> chains.AssetSpec | None:
    """The registry's EIP-3009 token on this row (an asset with a pinned EIP-712 name and version), or None. With
    ``address``, only that contract: the address is the token's identity, never its symbol."""
    try:
        spec = chains.resolve_network(network)
    except Exception:
        return None
    if not spec.is_evm:
        return None
    for asset in spec.assets.values():
        if asset.native or not asset.eip712_name or not asset.eip712_version:
            continue
        if not address or asset.address.lower() == str(address).strip().lower():
            return asset
    return None


def lane_rows() -> list[chains.ChainIdentity]:
    """The rows this lane can pay on: EVM rows with a registered EIP-3009 token whose Crypto Pilot lane is ready."""
    from core.wallet import capabilities

    return [spec for spec in chains.all_networks() if spec.is_evm and eip3009_asset(spec.network) is not None and capabilities.pilot_transfer_ready(spec)]


def pilot_wallet_row(wallet_id: str) -> chains.ChainIdentity | None:
    """The row of a Crypto Pilot wallet whose setup is finished, when it is one this lane pays on; else None. Reads only."""
    if custody.seal_policy(str(wallet_id or "")) != custody.PILOT_SEAL_POLICY or custody.setup_state(str(wallet_id or "")) not in {"", "ready"}:
        return None
    profile = custody.get_wallet(str(wallet_id or ""))
    if profile is None:
        return None
    try:
        spec = chains.resolve_network(profile.network)
    except Exception:
        return None
    return spec if spec.network in {row.network for row in lane_rows()} else None


# --- the challenge ---------------------------------------------------------------------------------------------------

def _header(headers: dict[str, Any] | None, name: str) -> str:
    for key, value in (headers or {}).items():
        if str(key).lower() == name:
            return str(value or "")
    return ""


def _raw_challenge(headers: dict[str, Any] | None) -> dict[str, Any] | None:
    """The v2 ``PAYMENT-REQUIRED`` header as JSON (``{x402Version: 2, accepts: [...], resource?}``), or None."""
    raw = _header(headers, PAYMENT_REQUIRED_HEADER)
    if not raw:
        return None
    try:
        decoded = json.loads(base64.b64decode(raw.encode("ascii"), validate=False).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(decoded, dict) or int(decoded.get("x402Version") or 0) != 2 or not isinstance(decoded.get("accepts"), list):
        return None
    return decoded


def names_challenge(headers: dict[str, Any] | None, *, network: str) -> bool:
    """Whether a 402 carries a v2 ``exact`` entry on this EVM row. Reads only."""
    decoded = _raw_challenge(headers)
    if decoded is None:
        return False
    try:
        wanted = chains.resolve_network(network).network
    except Exception:
        return False
    for entry in decoded["accepts"]:
        if not isinstance(entry, dict) or str(entry.get("scheme") or "") != SCHEME_EXACT:
            continue
        try:
            if chains.resolve_network(str(entry.get("network") or "")).network == wanted:
                return True
        except Exception:
            continue
    return False


def claims_challenge(headers: dict[str, Any] | None, body: bytes | None, *, wallet_id: str) -> bool:
    """Whether a 402 the ordinary x402 door met belongs to this lane: the wallet is a Crypto Pilot wallet, ready, on a
    row this lane pays on, and the 402 carries a v2 ``exact`` entry on that row. VOOL's own x402 client keeps every
    other wallet's offers. Reads only."""
    spec = pilot_wallet_row(wallet_id)
    return spec is not None and names_challenge(headers, network=spec.network)


def _terms_from_entry(entry: dict[str, Any], *, wallet_network: str, payer: str, source_context: dict[str, Any] | None) -> dict[str, Any]:
    """The cost-bearing facts of the challenge's ``exact`` entry on this wallet's row, judged by THIS wallet's registry.
    Refused typed before any proposal: another network, a token the registry does not pin, another EIP-712 domain,
    a transfer method other than EIP-3009, a malformed or self payee, a window longer than this wallet's own."""
    def refuse(reason: str, **context: Any) -> Exception:
        return wallet_fault("x402_scheme_unavailable", authority=AUTHORITY, context={"reason": reason, **context}, source_context=source_context)

    if str(entry.get("scheme") or "") != SCHEME_EXACT:
        raise refuse("offer_scheme_not_exact")
    try:
        spec = chains.resolve_network(str(entry.get("network") or ""))
    except Exception:
        raise refuse("offer_network_not_declared", network=str(entry.get("network") or "")[:64]) from None
    if spec.network != chains.resolve_network(wallet_network).network or not spec.is_evm:
        raise refuse("offer_network_differs_from_wallet", network=spec.network[:64])
    asset = eip3009_asset(spec.network, str(entry.get("asset") or ""))
    if asset is None:
        raise refuse("offer_asset_not_registered", asset=str(entry.get("asset") or "")[:48])
    extra = dict(entry.get("extra") or {}) if isinstance(entry.get("extra"), dict) else {}
    method = str(extra.get("assetTransferMethod") or "eip3009").strip().lower()
    if method != "eip3009":
        # Permit2 pulls through an allowance this wallet would first have to grant: another instrument, not this lane's
        raise refuse("offer_transfer_method_not_eip3009", method=method[:24])
    name, version = extra.get("name"), extra.get("version")
    if (name is not None and str(name) != asset.eip712_name) or (version is not None and str(version) != asset.eip712_version):
        raise refuse("offer_token_domain_differs", name=str(name or "")[:48], version=str(version or "")[:16])
    raw_amount = entry.get("amount")
    try:
        amount = int(str(raw_amount if raw_amount is not None and not isinstance(raw_amount, bool) else "0"))
    except ValueError:
        raise refuse("offer_amount_invalid") from None
    if amount <= 0:
        raise refuse("offer_amount_invalid")
    pay_to = str(entry.get("payTo") or "").strip()
    if not chains.destination_matches_family(spec.network, pay_to):
        raise refuse("offer_payee_invalid")
    if pay_to.lower() == str(payer).lower():
        raise refuse("offer_payee_is_this_wallet")
    raw_window = entry.get("maxTimeoutSeconds")
    window = int(raw_window) if isinstance(raw_window, int) and not isinstance(raw_window, bool) else 0
    if window <= 0 or window > config.x402_max_window_seconds():
        # the builder signs validBefore = now + this window; the signed authorization is a bearer instrument, so its live
        # window (and how long an unsettled payment keeps its hold) is this wallet's policy, never the site's
        raise refuse("offer_window_outside_policy", window=window, limit=config.x402_max_window_seconds())
    return {"network": spec.network, "asset": asset.symbol, "asset_address": asset.address, "decimals": int(asset.decimals), "amount_minor": amount,
            "pay_to": pay_to, "eip712_name": asset.eip712_name, "eip712_version": asset.eip712_version, "max_timeout_seconds": window}


def _entry_for(challenge: dict[str, Any], network: str) -> dict[str, Any] | None:
    """The challenge's first ``exact`` entry on this row, exactly as received, or None."""
    for entry in list(challenge.get("accepts") or []):
        if not isinstance(entry, dict):
            continue
        try:
            same = chains.resolve_network(str(entry.get("network") or "")).network == network
        except Exception:
            continue
        if same and str(entry.get("scheme") or "") == SCHEME_EXACT:
            return dict(entry)
    return None


def offer_key(resource: str, method: str, body: bytes, terms: dict[str, Any]) -> str:
    """The idempotency key of a proposal of this lane: the offer (the resource it names, its payee, amount, token and
    network) and the request's method and body, never the URL it was fetched at, as the other x402 lanes key theirs."""
    material = json.dumps([resource, method, hashlib.sha256(bytes(body or b"")).hexdigest(), terms["pay_to"].lower(), int(terms["amount_minor"]),
                           terms["asset_address"].lower(), terms["network"]])
    return "x402sdk:" + hashlib.sha256(material.encode("utf-8")).hexdigest()[:24]


def park_challenge(answer: dict[str, Any], *, url: str, method: str, headers: dict[str, str] | None, body: bytes, wallet_id: str,
                   source_context: dict[str, Any] | None = None) -> Any:
    """The 402 the owner's request met (``answer``, already received: nothing is sent here) -> the offer's ONE capped
    proposal with that exact request bound to it, or a typed refusal. Never signs."""
    from core.wallet import evm, paykit_x402, x402
    from core.wallet.store import dumps

    # Nothing is parked that this install could never sign: an install without EVM signing refuses at the door.
    evm.require_evm_dependencies("x402_eip3009_payment", source_context=source_context)
    profile = custody.require_wallet(wallet_id, source_context=source_context)
    clean_url, clean_method, raw_body = paykit_x402._clean_request(url, method, body, source_context=source_context)
    replay_headers = paykit_x402._clean_headers(headers)
    digest = paykit_x402.request_digest(clean_method, clean_url, raw_body)
    already = paykit_x402.existing_outcome(digest, source_context=source_context)
    if already is not None:
        # this request is already parked or paid: a later caller can never rebind it to another proposal
        return already
    status = int(answer["status"])
    spec = pilot_wallet_row(wallet_id)
    if spec is None:
        raise wallet_fault("x402_scheme_unavailable", authority=AUTHORITY, context={"reason": "x402_sdk_pilot_lane_not_supported", "network": str(profile.network)[:64]},
                           source_context=source_context)
    challenge = _raw_challenge(answer.get("headers"))
    entry = _entry_for(challenge, spec.network) if challenge is not None else None
    if entry is None:
        return x402.X402Outcome(status=x402.OUTCOME_REFUSED, http_status=status, body=answer["body"])
    terms = _terms_from_entry(entry, wallet_network=spec.network, payer=profile.public_key, source_context=source_context)
    cap = config.x402_cap_minor()
    if terms["amount_minor"] > cap:
        raise wallet_fault("wallet_x402_cap_exceeded", authority=AUTHORITY, context={"amount_minor": terms["amount_minor"], "limit": str(cap), "asset": terms["asset"], "reason": "above_automatic_cap"}, source_context=source_context)
    resource_info = challenge.get("resource") if isinstance(challenge.get("resource"), dict) else None
    resource = str((resource_info or {}).get("url") or "")
    # the entry is kept exactly as received: the payment echoes it as ``accepted``, which the resource compares whole
    offer = {"x402Version": 2, "requirement": entry, "resource": resource_info}
    binding = {
        "pay_to": terms["pay_to"], "amount_minor": int(terms["amount_minor"]), "asset": terms["asset"], "network": terms["network"], "version": x402.BINDING_VERSION_X402_SDK,
        "offer_json": dumps(offer), "resource_origin": paykit_x402._origin_of(clean_url), "resource_method": clean_method, "eip712_name": terms["eip712_name"],
        "eip712_version": terms["eip712_version"], "asset_transfer_method": "eip3009", "max_timeout_seconds": int(terms["max_timeout_seconds"]),
        "max_facilitator_fee_minor": 0, "max_network_fee_minor": 0, "sponsored_gas": 1, "fee_asset": terms["asset"], "asset_address": terms["asset_address"],
        "request_body_b64": base64.b64encode(raw_body).decode("ascii"), "request_headers_json": dumps(replay_headers),
    }
    # the proposal and its claim on the request commit together, as on the other x402 lanes: nothing ever sees it unbound
    claim = x402._RequestClaim(digest, clean_url, clean_method, binding, source_context=source_context)
    proposal = proposals.propose_transaction(
        wallet_id=wallet_id, destination=terms["pay_to"], amount_minor=terms["amount_minor"], asset=terms["asset"], origin=proposals.ORIGIN_X402_SDK,
        memo=f"x402 {clean_method} {resource}"[:200], idempotency_key=offer_key(resource, clean_method, raw_body, terms), source_context=source_context,
        network=terms["network"], claim=claim,
    )
    return paykit_x402.parked(proposal, claim, http_status=status, body=answer["body"], source_context=source_context)


def binding_for(proposal_id: str) -> dict[str, Any] | None:
    """This lane's binding of this proposal, or None. Another lane's binding is never this lane's."""
    from core.wallet import x402

    binding = x402.binding_for_proposal(str(proposal_id))
    if binding and int(binding.get("version") or 1) == x402.BINDING_VERSION_X402_SDK:
        return binding
    return None


def delivered_body(proposal_id: str) -> bytes | None:
    """The resource body the approval of this proposal delivered, handed out once."""
    return _DELIVERED_BODIES.pop(str(proposal_id), None)


def held_body(proposal_id: str) -> tuple[str, bytes | None]:
    """A body held while its payment was still confirming: ``("confirmed", body)`` once (the transfer is confirmed now),
    ``("waiting", None)`` while it is still in flight, ``("ended", None)`` when the transfer ended without confirming
    (the body is dropped: an unpaid answer is never handed out), or ``("none", None)`` when nothing is held."""
    from core.wallet import transfers

    pid = str(proposal_id)
    if pid not in _HELD_BODIES:
        return "none", None
    state = str((transfers.latest_receipt(pid) or {}).get("state") or "")
    if state == transfers.STATE_CONFIRMED:
        return "confirmed", _HELD_BODIES.pop(pid, None)
    if state in transfers.TERMINAL_STATES:
        _HELD_BODIES.pop(pid, None)
        return "ended", None
    return "waiting", None


def hold_for(proposal_id: str) -> None:
    _HOLD_FOR.add(str(proposal_id))


def wants_hold(proposal_id: str) -> bool:
    return str(proposal_id) in _HOLD_FOR


def peek_held(proposal_id: str) -> bytes | None:
    """The held body, NOT handed out: only for a check that must act before the payment confirms (never shown)."""
    return _HELD_BODIES.get(str(proposal_id))


def release_hold(proposal_id: str) -> None:
    """The caller stopped waiting: drop the held body and the registration."""
    _HELD_BODIES.pop(str(proposal_id), None)
    _HOLD_FOR.discard(str(proposal_id))


def forget_request(proposal_id: str) -> None:
    """Blank the stored request (body and headers) of this payment's binding once it can no longer be sent: this lane
    delivers once and never re-sends, and a pay-per-answer question must not outlive its payment. Freed bytes are
    zeroed (secure_delete) so the question does not linger in the database file."""
    from core.wallet import x402
    from core.wallet.store import connection

    with connection() as conn:
        conn.execute("PRAGMA secure_delete = ON")
        conn.execute("UPDATE wallet_x402_bindings SET request_body_b64 = '', request_headers_json = '{}' WHERE proposal_id = ? AND version = ?",
                     (str(proposal_id), int(x402.BINDING_VERSION_X402_SDK)))
    # a write-ahead log still holds the old page until a checkpoint copies it back and truncates the log
    with contextlib.suppress(Exception), connection() as conn:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")


def pilot_quote_block(binding: dict[str, Any], proposal: proposals.TransactionProposal) -> dict[str, Any]:
    """This lane's facts a Crypto Pilot quote shows and its digest binds: the one request the payment is for, the
    token contract and its EIP-712 domain, the authorization's window, and that the site's facilitator pays the
    network fee (this wallet pays none). The approval reads the binding again and compares, so a binding that changed
    after the preview is refused before the credential."""
    return {
        "protocol": "x402", "built_by": "VOOL", "origin": str(proposal.origin), "binding_id": str(binding.get("binding_id") or ""),
        "request_digest": str(binding.get("request_digest") or ""), "url": str(binding.get("url") or ""), "method": str(binding.get("method") or "GET"),
        "resource_origin": str(binding.get("resource_origin") or ""), "token": str(binding.get("asset_address") or ""),
        "eip712_name": str(binding.get("eip712_name") or ""), "eip712_version": str(binding.get("eip712_version") or ""),
        "window_seconds": int(binding.get("max_timeout_seconds") or 0), "sponsored": True, "payer_fee_max_minor": 0,
    }


def terms_for(binding: dict[str, Any], proposal: proposals.TransactionProposal, *, payer: str) -> dict[str, Any]:
    """The approved terms the signature guard enforces: the PROPOSAL's payee and amount (what the owner approved),
    the registry's token on the proposal's row and its EIP-712 pin, the row's chain id, and the window bound at parking."""
    spec = chains.resolve_network(proposal.network)
    asset = eip3009_asset(spec.network, str(binding.get("asset_address") or ""))
    if asset is None or asset.symbol != str(proposal.asset):
        raise wallet_fault("wallet_signing_unavailable", authority=AUTHORITY, context={"proposal_id": proposal.proposal_id, "reason": "x402_sdk_token_not_registered"})
    return {"payer": str(payer), "pay_to": str(proposal.destination), "amount_minor": int(proposal.amount_minor), "chain_id": int(spec.chain_id),
            "token": asset.address, "eip712_name": asset.eip712_name, "eip712_version": asset.eip712_version, "window_seconds": int(binding.get("max_timeout_seconds") or 0)}


# --- the guard on the one signature -------------------------------------------------------------------------------

def _field_pairs(fields: Any) -> list[tuple[str, str]]:
    pairs = []
    for field in list(fields or []):
        if isinstance(field, dict):
            pairs.append((str(field.get("name")), str(field.get("type"))))
        else:
            pairs.append((str(getattr(field, "name", "")), str(getattr(field, "type", ""))))
    return pairs


def _nonce_hex(value: Any) -> str:
    raw = bytes(value) if isinstance(value, (bytes, bytearray)) else bytes.fromhex(str(value or "").removeprefix("0x")) if str(value or "") else b""
    if len(raw) != 32:
        raise ValueError("nonce_not_32_bytes")
    return "0x" + raw.hex()


def verify_authorization_request(domain: Any, types: Any, primary_type: str, message: dict[str, Any], *, terms: dict[str, Any], now: float) -> dict[str, Any]:
    """The typed data this wallet is asked to sign, held to the approved terms field by field. Returns VOOL's own
    typed-data form of it (``evm.transfer_with_authorization_typed_data``), whose digest the key signs. Refuses typed
    (``wallet_signature_invalid``) anything else: another primary type or field list, another token, chain or domain,
    another payer, payee or amount, an authorization valid before now or for longer than the approved window, a nonce
    that is not 32 bytes."""
    from core.wallet import evm

    def refuse(reason: str) -> Exception:
        return wallet_fault("wallet_signature_invalid", authority=AUTHORITY, context={"reason": reason})

    if str(primary_type) != PRIMARY_TYPE:
        raise refuse("x402_sdk_primary_type_not_transfer_with_authorization")
    wanted = [(field["name"], field["type"]) for field in evm.TRANSFER_WITH_AUTHORIZATION_TYPES]
    fields = dict(types or {}).get(PRIMARY_TYPE)
    if _field_pairs(fields) != wanted or set(dict(types or {})) - {PRIMARY_TYPE, "EIP712Domain"}:
        raise refuse("x402_sdk_type_fields_differ")
    get = (lambda name, alt: domain.get(name, domain.get(alt))) if isinstance(domain, dict) else (lambda name, alt: getattr(domain, alt, getattr(domain, name, None)))
    seen_domain = (str(get("name", "name")), str(get("version", "version")), int(get("chainId", "chain_id") or 0), str(get("verifyingContract", "verifying_contract") or "").lower())
    if seen_domain != (terms["eip712_name"], terms["eip712_version"], int(terms["chain_id"]), terms["token"].lower()):
        raise refuse("x402_sdk_domain_not_the_registry_token")
    message = dict(message or {})
    try:
        valid_after, valid_before, value = int(message.get("validAfter")), int(message.get("validBefore")), int(message.get("value"))
        nonce = _nonce_hex(message.get("nonce"))
    except (TypeError, ValueError):
        raise refuse("x402_sdk_message_malformed") from None
    if str(message.get("from") or "").lower() != terms["payer"].lower():
        raise refuse("x402_sdk_payer_not_this_wallet")
    if str(message.get("to") or "").lower() != terms["pay_to"].lower():
        raise refuse("x402_sdk_payee_not_approved")
    if value != int(terms["amount_minor"]):
        raise refuse("x402_sdk_amount_not_approved")
    if valid_after < 0 or valid_after > now:
        raise refuse("x402_sdk_valid_after_in_the_future")
    if valid_before <= now or valid_before > now + int(terms["window_seconds"]) + CLOCK_SKEW_SECONDS:
        raise refuse("x402_sdk_window_not_approved")
    return evm.transfer_with_authorization_typed_data(
        chain_id=int(terms["chain_id"]), token=terms["token"], token_name=terms["eip712_name"], token_version=terms["eip712_version"],
        from_address=str(message["from"]), to=str(message["to"]), value=value, valid_after=valid_after, valid_before=valid_before, nonce=nonce,
    )


class GuardedTypedDataSigner:
    """This wallet's own Crypto Pilot session behind :func:`verify_authorization_request` (``address`` and
    ``sign_typed_data``), good for ONE signature. The key never leaves the session; the builder only ever sees the
    address and the signature."""

    def __init__(self, session: Any, *, terms: dict[str, Any], clock: Any = time.time) -> None:
        from eth_utils import to_checksum_address

        self._session = session
        self._terms = dict(terms)
        self._clock = clock
        self._address = to_checksum_address(str(terms["payer"]))
        self.typed_data: dict[str, Any] = {}
        self.signature = ""

    @property
    def address(self) -> str:
        return self._address

    def sign_typed_data(self, domain: Any, types: Any, primary_type: str, message: dict[str, Any]) -> bytes:
        if self.signature:
            raise wallet_fault("wallet_duplicate_payment", authority=AUTHORITY, context={"reason": "x402_sdk_second_signature_refused"})
        typed = verify_authorization_request(domain, types, primary_type, message, terms=self._terms, now=float(self._clock()))
        signature = str(self._session.sign_evm_typed_data(typed))
        self.typed_data, self.signature = typed, signature
        return bytes.fromhex(signature.removeprefix("0x"))

    def authorization(self) -> dict[str, Any]:
        """What the row keeps of the signed authorization: what the observer needs to find or rule out its use."""
        message = self.typed_data.get("message") or {}
        return {"kind": "eip3009", "token": self._terms["token"], "nonce": str(message.get("nonce") or ""), "valid_after": int(message.get("validAfter") or 0),
                "valid_before": int(message.get("validBefore") or 0)}


def build_payment_header(binding: dict[str, Any], signer: GuardedTypedDataSigner, *, clock: Any = time.time) -> tuple[str, str]:
    """(header name, value) for the stored offer: the EIP-3009 authorization the offer asks for (its payee, amount,
    token, EIP-712 domain and window on its chain), valid from 0 until now plus that window, under a fresh random
    32-byte nonce, signed once through the guard, which refuses typed data that is not the approved transfer. Building
    from the offer, not the approval, keeps what is signed and the entry echoed back (``accepted``, exactly as
    received) the same thing; the v2 ``PAYMENT-SIGNATURE`` also carries the challenge's resource."""
    from core.wallet import evm

    offer = json.loads(str(binding.get("offer_json") or "{}"))
    requirement = dict(offer.get("requirement") or {})
    extra = requirement.get("extra") if isinstance(requirement.get("extra"), dict) else {}
    try:
        value, window = int(str(requirement.get("amount") or "")), int(requirement.get("maxTimeoutSeconds") or 0)
    except (TypeError, ValueError):
        raise wallet_fault("wallet_signature_invalid", authority=AUTHORITY, context={"reason": "x402_sdk_amount_not_approved"}) from None
    typed = evm.transfer_with_authorization_typed_data(
        chain_id=int(chains.resolve_network(str(requirement.get("network") or "")).chain_id), token=str(requirement.get("asset") or ""),
        token_name=str(extra.get("name") or ""), token_version=str(extra.get("version") or ""), from_address=signer.address,
        to=str(requirement.get("payTo") or ""), value=value, valid_after=0, valid_before=int(clock()) + window,
        nonce="0x" + secrets.token_bytes(32).hex(),
    )
    signature = signer.sign_typed_data(typed["domain"], typed["types"], typed["primaryType"], typed["message"])
    message = signer.typed_data["message"]
    authorization = {"from": str(message["from"]), "to": str(message["to"]), "value": str(message["value"]), "validAfter": str(message["validAfter"]),
                     "validBefore": str(message["validBefore"]), "nonce": str(message["nonce"])}
    envelope: dict[str, Any] = {"x402Version": 2, "payload": {"authorization": authorization, "signature": "0x" + bytes(signature).hex()}, "accepted": requirement}
    if isinstance(offer.get("resource"), dict):
        envelope["resource"] = offer["resource"]
    return PAYMENT_SIGNATURE_HEADER, base64.b64encode(json.dumps(envelope, separators=(",", ":")).encode("utf-8")).decode("ascii")


# --- what the resource answers, and what the chain proves -------------------------------------------------------

def settlement_claim(headers: dict[str, Any] | None) -> dict[str, Any]:
    """The resource's ``PAYMENT-RESPONSE`` (base64 JSON): {transaction, success, network, payer}. A claim, never proof."""
    raw = _header(headers, PAYMENT_RESPONSE_HEADER)
    if not raw:
        return {}
    try:
        settled = json.loads(base64.b64decode(raw.strip().encode("ascii"), validate=False).decode("utf-8"))
    except Exception:
        return {}
    if not isinstance(settled, dict):
        return {}
    tx = str(settled.get("transaction") or "")
    return {"transaction": tx if chains.EVM_TX_RE.match(tx) else "", "success": settled.get("success") is True, "network": str(settled.get("network") or ""),
            "payer": str(settled.get("payer") or "")}


def _topic_address(address: str) -> str:
    return "0x" + str(address).lower().removeprefix("0x").rjust(64, "0")


def _log_value(log: dict[str, Any]) -> int | None:
    try:
        return int(str(log.get("data") or "0x").removeprefix("0x") or "", 16)
    except ValueError:
        return None


def proves_authorization(receipt: Any, *, token: str, payer: str, pay_to: str, amount_minor: int, nonce: str) -> bool:
    """Whether ``receipt`` is this payment: it succeeded, and the token contract logged both ``AuthorizationUsed(payer,
    nonce)`` and ``Transfer(payer, pay_to, exactly amount_minor)``. A reverted receipt used nothing (the authorization
    stays usable until its window closes), and another payment of the same amount to the same payee names another
    nonce."""
    from core.wallet import evm

    if not isinstance(receipt, dict) or str(receipt.get("status") or "").lower() not in {"0x1", "1"}:
        return False
    used = transferred = False
    payer_topic, payee_topic, nonce_topic = _topic_address(payer), _topic_address(pay_to), str(nonce).lower()
    for log in receipt.get("logs") or []:
        if not isinstance(log, dict) or str(log.get("address") or "").lower() != str(token).lower():
            continue
        topics = [str(topic).lower() for topic in (log.get("topics") or [])]
        if len(topics) == 3 and topics[0] == AUTHORIZATION_USED_TOPIC0 and topics[1] == payer_topic and topics[2] == nonce_topic:
            used = True
        elif len(topics) == 3 and topics[0] == evm.TRANSFER_TOPIC0 and topics[1] == payer_topic and topics[2] == payee_topic and _log_value(log) == int(amount_minor):
            transferred = True
    return used and transferred


def authorization_settlement(client: Any, tx_hash: str, *, token: str, payer: str, pay_to: str, amount_minor: int, nonce: str) -> tuple[str, dict[str, Any] | None]:
    """('settled', receipt) when the chain holds a receipt under ``tx_hash`` that :func:`proves_authorization`; else
    ('unknown', None). Reads only; one read."""
    if not chains.EVM_TX_RE.match(str(tx_hash or "")):
        return "unknown", None
    try:
        receipt = client._call("eth_getTransactionReceipt", [str(tx_hash)])
    except Exception:
        return "unknown", None
    if proves_authorization(receipt, token=token, payer=payer, pay_to=pay_to, amount_minor=amount_minor, nonce=nonce):
        return "settled", receipt
    return "unknown", None


def authorization_logs(client: Any, *, token: str, payer: str, nonce: str, from_block: int, valid_before: int) -> list[dict[str, Any]]:
    """The token's ``AuthorizationUsed(payer, nonce)`` logs from ``from_block`` on: where the chain says this
    authorization was used, whoever submitted it. The token takes it only in a block stamped before ``valid_before``,
    so the walk ends with the first span whose last block is stamped at or past it, however far the chain has moved
    since; each read spans at most :data:`LOG_SPAN_BLOCKS` (public endpoints refuse wide ranges). Reads only; raises
    when the node does not answer."""
    latest = int(str(client._call("eth_blockNumber", [])), 16)
    topics = [AUTHORIZATION_USED_TOPIC0, _topic_address(payer), str(nonce).lower()]
    found: list[dict[str, Any]] = []
    start = max(0, int(from_block))
    while start <= latest:
        end = min(latest, start + LOG_SPAN_BLOCKS - 1)
        answer = client._call("eth_getLogs", [{"address": str(token), "fromBlock": hex(start), "toBlock": hex(end), "topics": topics}])
        found.extend(log for log in (answer or []) if isinstance(log, dict))
        if valid_before > 0 and int(str((client._call("eth_getBlockByNumber", [hex(end), False]) or {})["timestamp"]), 16) >= int(valid_before):
            break
        start = end + 1
    return found


#: authorizationState(address,bytes32)
_AUTHORIZATION_STATE_SELECTOR = "0xe94a0102"
#: balanceOf(address)
_BALANCE_OF_SELECTOR = "0x70a08231"


def authorization_used(client: Any, *, token: str, payer: str, nonce: str, block: str) -> bool | None:
    """The token's own ``authorizationState(payer, nonce)`` at ``block``: True once used (or cancelled), False while
    still usable; None when the node did not answer a word."""
    data = _AUTHORIZATION_STATE_SELECTOR + _topic_address(payer)[2:] + str(nonce).lower().removeprefix("0x").rjust(64, "0")
    try:
        answer = str(client._call("eth_call", [{"to": str(token), "data": data}, str(block)]) or "")
        return int(answer.removeprefix("0x") or "x", 16) != 0
    except Exception:
        return None


def token_balance(client: Any, *, token: str, owner: str, block: str = "latest") -> int:
    """The token's ``balanceOf(owner)``. Raises on an unreadable answer: a balance is never guessed."""
    data = _BALANCE_OF_SELECTOR + _topic_address(owner)[2:]
    answer = str(client._call("eth_call", [{"to": str(token), "data": data}, str(block)]) or "")
    return int(answer.removeprefix("0x"), 16)


__all__ = [
    "AUTHORITY", "AUTHORIZATION_USED_TOPIC0", "LOG_SPAN_BLOCKS", "SEND_MARGIN_SECONDS", "GuardedTypedDataSigner", "authorization_logs",
    "authorization_settlement", "authorization_used", "binding_for", "build_payment_header", "claims_challenge", "delivered_body",
    "eip3009_asset", "lane_rows", "names_challenge", "park_challenge", "pilot_quote_block", "pilot_wallet_row", "proves_authorization",
    "settlement_claim", "terms_for", "token_balance", "verify_authorization_request",
]
