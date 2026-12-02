"""VOOL's own x402 ``exact`` client for Solana: reading the challenge and building the fee-sponsored payment.

The canonical Solana ``exact`` scheme (x402 specification, ``scheme_exact_svm``): the resource names a fee payer (its
facilitator), the client builds a v0 transaction whose first account is that fee payer, signs ONLY its own slot as
the transfer authority, and sends the base64 transaction in the payment header; the facilitator checks it, cosigns
and settles it. The transaction carries, in this order:

1. ComputeBudget ``SetComputeUnitLimit`` and ``SetComputeUnitPrice`` (fixed, tiny: the fee payer pays them);
2. ONE transfer: SPL ``TransferChecked`` between the two parties' associated token accounts, or a System transfer
   for native SOL;
3. ONE Memo: the offer's ``extra.memo`` when it names one, else a fresh 16-byte random nonce (what makes two
   otherwise identical payments two transactions).

Every money fact the builder uses comes from the terms the owner approved and this wallet's registry (payee, amount,
mint, decimals, token program), never from the offer: the offer contributes only the fee payer recorded at parking,
its memo, and the wire it is echoed on. The bytes are then held to those same terms by
``core.wallet.paykit_x402.verify_payment_message`` before the one signature, exactly as a third-party builder's were.

Reading here is pure (no network, no key). Building needs ``solders``, a dependency of every install.
"""
from __future__ import annotations

import base64
import json
import secrets
from collections.abc import Callable, Mapping
from typing import Any

from core.wallet import chains
from core.wallet.security import wallet_fault

AUTHORITY = "core.wallet.x402_svm"

X402_VERSION = 2
X402_VERSION_V1 = 1
SCHEME_EXACT = "exact"

COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111"
MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"

#: The compute settings every payment carries: the facilitator pays the fee, so they are fixed and minimal.
COMPUTE_UNIT_LIMIT = 20_000
COMPUTE_UNIT_PRICE_MICRO_LAMPORTS = 1
_SET_COMPUTE_UNIT_LIMIT = 2
_SET_COMPUTE_UNIT_PRICE = 3
_TRANSFER_CHECKED = 12
#: The memo nonce when the offer names no memo (the scheme requires at least 16 bytes of uniqueness).
MEMO_NONCE_BYTES = 16
#: The longest memo an offer may ask this wallet to sign (UTF-8 bytes). The memo is the resource's text inside a
#: transaction this wallet signs, so it is bounded rather than taken whole.
MAX_MEMO_BYTES = 256

_V1_NAMES = {"solana": chains.SOLANA_MAINNET, "solana-devnet": chains.SOLANA_DEVNET}
_V1_NAME_FOR = {chains.SOLANA_MAINNET: "solana", chains.SOLANA_DEVNET: "solana-devnet"}
#: Private (never on the wire) key under which a v2 challenge's envelope ``resource`` is carried on each parsed entry.
RESOURCE_INFO_KEY = "__vool_resource_info__"
_U64_BOUND = 1 << 64


# --- reading the challenge ----------------------------------------------------------------------------------------

def _header(headers: Mapping[str, Any] | None, name: str) -> str:
    for key, value in (headers or {}).items():
        if str(key).lower() == name:
            return str(value or "")
    return ""


def _envelope_from_header(value: str) -> dict[str, Any] | None:
    try:
        decoded = json.loads(base64.b64decode(value.strip().encode("ascii"), validate=True).decode("utf-8"))
    except Exception:  # a malformed header is no challenge, never a crash at the door
        return None
    return decoded if isinstance(decoded, dict) else None


def _envelope_from_json(value: str | bytes) -> dict[str, Any] | None:
    try:
        decoded = json.loads(value)
    except Exception:
        return None
    return decoded if isinstance(decoded, dict) else None


def offer_network(entry: Mapping[str, Any]) -> str:
    """An entry's network as a Solana CAIP-2 id (a v1 name mapped), or '' when it names no Solana network."""
    network = str(entry.get("network") or "").strip()
    if network in (chains.SOLANA_MAINNET, chains.SOLANA_DEVNET):
        return network
    return _V1_NAMES.get(network, "")


def amount_of(entry: Mapping[str, Any]) -> int:
    """An entry's amount in base units (``amount``, or v1's ``maxAmountRequired``); -1 when it is not a u64."""
    raw = entry.get("amount")
    if raw is None:
        raw = entry.get("maxAmountRequired")
    if isinstance(raw, bool):
        return -1
    try:
        amount = int(str(raw).strip())
    except (TypeError, ValueError):
        return -1
    return amount if 0 <= amount < _U64_BOUND else -1


def _is_solana_exact(entry: Mapping[str, Any]) -> bool:
    protocol = entry.get("protocol")
    if protocol is not None and protocol != "x402":
        return False
    return entry.get("scheme") == SCHEME_EXACT and bool(offer_network(entry))


def _select(envelope: dict[str, Any], network: str) -> tuple[dict[str, Any] | None, int]:
    version = envelope.get("x402Version")
    version = version if isinstance(version, int) and not isinstance(version, bool) else X402_VERSION
    accepts = envelope.get("accepts")
    if not isinstance(accepts, list):
        return None, version
    entries = [dict(entry) for entry in accepts if isinstance(entry, dict) and _is_solana_exact(entry)]
    resource = envelope.get("resource")
    if isinstance(resource, dict) and isinstance(resource.get("url"), str) and resource["url"]:
        for entry in entries:
            info: dict[str, Any] = {"url": entry["resource"] if isinstance(entry.get("resource"), str) and entry["resource"] else resource["url"]}
            if isinstance(entry.get("description"), str) and entry["description"]:
                info["description"] = entry["description"]
            elif isinstance(resource.get("description"), str):
                info["description"] = resource["description"]
            entry[RESOURCE_INFO_KEY] = info
    if not entries:
        return None, version
    on_network = [entry for entry in entries if offer_network(entry) == network]
    candidates = on_network or entries  # an offer on another network is kept, so the door names that refusal
    priced = [entry for entry in candidates if amount_of(entry) >= 0]
    return (min(priced or candidates, key=lambda entry: amount_of(entry) if amount_of(entry) >= 0 else _U64_BOUND)), version


def parse_challenge(headers: Mapping[str, Any] | None, body: bytes | str | None, *, network: str) -> tuple[dict[str, Any] | None, int]:
    """(the Solana ``exact`` entry this wallet would pay, the challenge's declared x402 version), or (None, 0).

    Read in the order the wire puts them: the v2 ``PAYMENT-REQUIRED`` header (base64 JSON), then a v1
    ``X-PAYMENT-REQUIRED`` header (plain JSON), then the 402 body. Among the challenge's Solana ``exact`` entries the
    ones on ``network`` (this wallet's row) win, and of those the cheapest. Pure: reads only what it is handed."""
    for envelope in (_envelope_from_header(_header(headers, "payment-required")) if _header(headers, "payment-required") else None,
                     _envelope_from_json(_header(headers, "x-payment-required")) if _header(headers, "x-payment-required") else None,
                     _envelope_from_json(body) if body else None):
        if envelope is None:
            continue
        entry, version = _select(envelope, network)
        if entry is not None:
            return entry, int(version)
    return None, 0


def fee_payer_of(entry: Mapping[str, Any]) -> str:
    """The resource's fee payer the entry names (top-level ``feePayerKey``, else ``extra.feePayer``), or '' when it
    names none or explicitly opts out of sponsoring (``feePayer: false``)."""
    if entry.get("feePayer") is False:
        return ""
    extra = entry.get("extra") if isinstance(entry.get("extra"), dict) else {}
    named = entry.get("feePayerKey") or extra.get("feePayer")
    return str(named).strip() if isinstance(named, str) else ""


def field_of(entry: Mapping[str, Any], key: str) -> Any:
    """A field the entry carries top-level first, then under ``extra`` (the wire allows both), else None."""
    if entry.get(key) not in (None, ""):
        return entry.get(key)
    extra = entry.get("extra") if isinstance(entry.get("extra"), dict) else {}
    value = extra.get(key)
    return None if value in (None, "") else value


def memo_of(entry: Mapping[str, Any]) -> str:
    extra = entry.get("extra") if isinstance(entry.get("extra"), dict) else {}
    memo = extra.get("memo")
    return memo if isinstance(memo, str) else ""


def resource_of(entry: Mapping[str, Any]) -> str:
    """The resource an entry names: the challenge's ``resource.url`` (v2), else its own ``resource`` (v1), else ''."""
    info = entry.get(RESOURCE_INFO_KEY)
    if isinstance(info, dict) and isinstance(info.get("url"), str):
        return info["url"]
    named = entry.get("resource")
    return named if isinstance(named, str) else ""


# --- building the payment -----------------------------------------------------------------------------------------

def associated_account(owner: str, mint: str, token_program: str = TOKEN_PROGRAM) -> str:
    from solders.pubkey import Pubkey

    address, _bump = Pubkey.find_program_address(
        [bytes(Pubkey.from_string(owner)), bytes(Pubkey.from_string(token_program)), bytes(Pubkey.from_string(mint))],
        Pubkey.from_string(ASSOCIATED_TOKEN_PROGRAM),
    )
    return str(address)


def build_message(*, payer: str, pay_to: str, amount_minor: int, mint: str, decimals: int, fee_payer: str, blockhash: str, memo: str) -> bytes:
    """The versioned (v0) message bytes of the payment, ``0x80`` prefix included: what the payer signs."""
    from solders.hash import Hash
    from solders.instruction import AccountMeta, Instruction
    from solders.message import MessageV0, to_bytes_versioned
    from solders.pubkey import Pubkey

    budget = Pubkey.from_string(COMPUTE_BUDGET_PROGRAM)
    instructions = [
        Instruction(budget, bytes([_SET_COMPUTE_UNIT_LIMIT]) + COMPUTE_UNIT_LIMIT.to_bytes(4, "little"), []),
        Instruction(budget, bytes([_SET_COMPUTE_UNIT_PRICE]) + COMPUTE_UNIT_PRICE_MICRO_LAMPORTS.to_bytes(8, "little"), []),
    ]
    payer_key = Pubkey.from_string(payer)
    if mint:
        program = Pubkey.from_string(TOKEN_PROGRAM)
        data = bytes([_TRANSFER_CHECKED]) + int(amount_minor).to_bytes(8, "little") + bytes([int(decimals) & 0xFF])
        instructions.append(Instruction(program, data, [
            AccountMeta(Pubkey.from_string(associated_account(payer, mint)), False, True),
            AccountMeta(Pubkey.from_string(mint), False, False),
            AccountMeta(Pubkey.from_string(associated_account(pay_to, mint)), False, True),
            AccountMeta(payer_key, True, False),
        ]))
    else:
        from solders.system_program import TransferParams, transfer

        instructions.append(transfer(TransferParams(from_pubkey=payer_key, to_pubkey=Pubkey.from_string(pay_to), lamports=int(amount_minor))))
    instructions.append(Instruction(Pubkey.from_string(MEMO_PROGRAM), memo.encode("utf-8"), []))
    message = MessageV0.try_compile(Pubkey.from_string(fee_payer), instructions, [], Hash.from_string(str(blockhash)))
    return bytes(to_bytes_versioned(message))


def build_transaction(message: bytes, *, payer: str, sign: Callable[[bytes], bytes]) -> bytes:
    """The wire transaction: ``message`` with the payer's ONE signature in its slot and every other required
    signature (the fee payer's) left as the zero placeholder the facilitator fills."""
    from solders.message import MessageV0
    from solders.pubkey import Pubkey
    from solders.signature import Signature
    from solders.transaction import VersionedTransaction

    parsed = MessageV0.from_bytes(bytes(message)[1:])
    required = int(parsed.header.num_required_signatures)
    signers = list(parsed.account_keys)[:required]
    index = signers.index(Pubkey.from_string(payer))
    signature = bytes(sign(bytes(message)))
    if len(signature) != 64:
        raise wallet_fault("wallet_signature_invalid", authority=AUTHORITY, context={"reason": "svm_signature_length"})
    slots = [Signature.default() for _ in range(required)]
    slots[index] = Signature.from_bytes(signature)
    return bytes(VersionedTransaction.populate(parsed, slots))


def payment_header(entry: Mapping[str, Any], wire_version: int, transaction: bytes) -> tuple[str, str]:
    """(header name, value) carrying the transaction on the wire the challenge declared. v2: ``PAYMENT-SIGNATURE``,
    base64 JSON ``{x402Version: 2, accepted: <the entry exactly as received>, payload: {transaction}, resource?}``.
    v1: ``X-PAYMENT``, base64 JSON ``{x402Version: 1, scheme, network: <v1 name>, payload: {transaction}}``."""
    payload = {"transaction": base64.b64encode(bytes(transaction)).decode("ascii")}
    if int(wire_version) == X402_VERSION_V1:
        envelope: dict[str, Any] = {"x402Version": X402_VERSION_V1, "scheme": SCHEME_EXACT,
                                    "network": _V1_NAME_FOR.get(offer_network(entry), "solana"), "payload": payload}
        name = "X-PAYMENT"
    else:
        accepted = {key: value for key, value in entry.items() if key != RESOURCE_INFO_KEY}
        envelope = {"x402Version": X402_VERSION, "accepted": accepted, "payload": payload}
        info = entry.get(RESOURCE_INFO_KEY)
        if isinstance(info, dict):
            envelope["resource"] = info
        elif isinstance(entry.get("resource"), str) and entry["resource"]:
            envelope["resource"] = {"url": entry["resource"]}
        name = "PAYMENT-SIGNATURE"
    return name, base64.b64encode(json.dumps(envelope, separators=(",", ":")).encode("utf-8")).decode("ascii")


def new_memo_nonce() -> str:
    return secrets.token_bytes(MEMO_NONCE_BYTES).hex()
