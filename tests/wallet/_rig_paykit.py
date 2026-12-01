"""A hermetic x402 resource that settles the canonical Solana ``exact`` payment the way a facilitator does.

It answers 402 with a v2 ``PAYMENT-REQUIRED`` challenge naming its own fee payer. A request carrying
``PAYMENT-SIGNATURE`` is decoded, the payer's signature is checked over the transaction's own message, the fee payer
cosigns, and the settled bytes are handed to the scripted RPC so ``getTransaction`` returns them: the wallet's chain
proof reads exactly what this resource "landed". Nothing here reaches a network beyond loopback, and the only keys
are throwaway test keys generated per resource.
"""
from __future__ import annotations

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from tests.wallet._rig import OTHER_DESTINATION, ScriptedRpc

DEVNET_CAIP2 = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
PAID_BODY = b'{"report": "quarterly numbers", "paid": true}'


def _land(rpc: Any, landed: Any, *, fails: bool) -> str:
    """Hand the cosigned transaction to the chain stand-in. A simulated node executes it and decides itself ('' when it
    would not land at all); the scripted RPC records it as landed, failed when ``fails``. Returns its id."""
    land = getattr(rpc, "land_versioned", None)
    if land is not None:
        return str(land(bytes(landed), fail=fails))
    tx_id = str(landed.signatures[0])
    rpc.transactions[tx_id] = bytes(landed)
    rpc.landed.add(tx_id)
    if fails:
        rpc.failed_transactions.add(tx_id)
    return tx_id


def _answer_oddly(handler: BaseHTTPRequestHandler, how: str) -> bool:
    """Answer a paid request whose payment already landed the way ``how`` names: 'status:<code>' a bare status (no
    headers, no body), 'redirect' a 302 to another path on the same origin, 'oversize' a body over the wallet's byte
    limit, 'drop' closes the connection without answering. 'ok' returns False: the caller answers normally."""
    if how == "ok":
        return False
    if how == "drop":
        handler.close_connection = True
        return True
    if how == "redirect":
        status, headers, body = 302, {"Location": "/paid/elsewhere"}, b""
    elif how == "oversize":
        from core.wallet.outbound import MAX_RESPONSE_BYTES

        status, headers, body = 200, {"Content-Type": "application/json"}, b"x" * (MAX_RESPONSE_BYTES + 1024)
    elif how.startswith("status:"):
        status, headers, body = int(how.split(":", 1)[1]), {}, b""
    else:
        raise ValueError(f"unknown paid answer {how!r}")
    handler.send_response(status)
    for k, v in headers.items():
        handler.send_header(k, v)
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    try:
        handler.wfile.write(body)
    except OSError:  # the wallet stops reading at its byte limit
        pass
    return True


class ScriptedPayKitResource:
    """``mode``: 'ok' (settle and deliver) | 'settle_fails' (the landed transaction failed) | 'no_settlement_header'
    (deliver without naming a transaction) | 'wrong_settlement' (name a transaction that does not exist) |
    'names_earlier_payment' (land this payment but name the FIRST one this resource landed: a real, successful
    transaction carrying the same payer's signature, over another message). ``paid_answer``: see ``_answer_oddly``."""

    def __init__(self, rpc: ScriptedRpc, *, amount_minor: int = 1500, asset: str = "SOL", pay_to: str = OTHER_DESTINATION,
                 network: str = DEVNET_CAIP2, fee_payer: bool = True, wire_version: int = 2, mode: str = "ok", paid_answer: str = "ok",
                 memo: str = "") -> None:
        from solders.keypair import Keypair

        self.rpc = rpc
        self.amount_minor = amount_minor
        self.asset = asset
        self.pay_to = pay_to
        self.network = network
        self.with_fee_payer = fee_payer
        self.wire_version = wire_version
        self.mode = mode
        self.paid_answer = paid_answer
        self.memo = memo
        self.fee_payer = Keypair()
        self.requests: list[dict[str, Any]] = []
        self.paid_requests: list[dict[str, Any]] = []
        self.landed: list[str] = []
        self._lock = threading.Lock()
        resource = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                return

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                payment = self.headers.get("PAYMENT-SIGNATURE") or self.headers.get("X-PAYMENT") or ""
                record = {"method": self.command, "path": self.path, "body": body, "content_type": self.headers.get("Content-Type") or "",
                          "authorization": self.headers.get("Authorization") or "", "cookie": self.headers.get("Cookie") or "", "paid": bool(payment)}
                with resource._lock:
                    resource.requests.append(record)
                if not payment:
                    challenge = resource.challenge()
                    encoded = base64.b64encode(json.dumps(challenge).encode()).decode()
                    self._send(402, json.dumps(challenge).encode(), {"Content-Type": "application/json", "PAYMENT-REQUIRED": encoded})
                    return
                settled = resource.settle(payment)
                with resource._lock:
                    resource.paid_requests.append({**record, "settled": settled})
                if _answer_oddly(self, resource.paid_answer):
                    return
                headers = {"Content-Type": "application/json"}
                if settled and resource.mode != "no_settlement_header":
                    named = {"wrong_settlement": "1" * 88, "names_earlier_payment": resource.landed[0]}.get(resource.mode, settled)
                    answer = {"success": True, "transaction": named, "network": resource.network, "payer": ""}
                    headers["PAYMENT-RESPONSE"] = base64.b64encode(json.dumps(answer).encode()).decode()
                self._send(200 if settled else 402, PAID_BODY if settled else b'{"error": "payment invalid"}', headers)

            do_GET = _handle  # noqa: N815 - http.server dispatches by these names
            do_POST = _handle  # noqa: N815
            do_PUT = _handle  # noqa: N815

            def _send(self, status: int, body: bytes, headers: dict[str, str]) -> None:
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def challenge(self) -> dict[str, Any]:
        offer: dict[str, Any] = {"scheme": "exact", "network": self.network, "amount": str(self.amount_minor), "asset": self.asset,
                                 "payTo": self.pay_to, "maxTimeoutSeconds": 60, "extra": {}}
        if self.with_fee_payer:
            offer["extra"]["feePayer"] = str(self.fee_payer.pubkey())
        if self.memo:
            offer["extra"]["memo"] = self.memo
        return {"x402Version": self.wire_version, "resource": {"url": self.url}, "accepts": [offer]}

    def settle(self, header: str) -> str:
        """Verify the payer's signature over the transaction's message, cosign as fee payer, land it. Returns the
        transaction id, or '' when the payment does not verify."""
        from solders.message import to_bytes_versioned
        from solders.transaction import VersionedTransaction

        try:
            envelope = json.loads(base64.b64decode(header))
            raw = base64.b64decode(envelope["payload"]["transaction"])
            tx = VersionedTransaction.from_bytes(raw)
        except Exception:
            return ""
        message = tx.message
        signed_bytes = bytes(to_bytes_versioned(message))
        keys = list(message.account_keys)
        if not keys or keys[0] != self.fee_payer.pubkey():
            return ""
        required = int(message.header.num_required_signatures)
        signatures = list(tx.signatures)
        for index in range(1, required):
            if not signatures[index].verify(keys[index], signed_bytes):
                return ""
        signatures[0] = self.fee_payer.sign_message(signed_bytes)
        landed = VersionedTransaction.populate(message, signatures)
        tx_id = _land(self.rpc, landed, fails=self.mode == "settle_fails")
        if tx_id:
            self.landed.append(tx_id)
        return tx_id

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._server.server_address[1]}/paid/report"

    def __enter__(self) -> ScriptedPayKitResource:
        self._thread.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self._server.shutdown()
        self._server.server_close()


class ScriptedChallengeResource:
    """A hermetic resource that answers every request with a 402 carrying only ``WWW-Authenticate: <challenge>`` (an
    MPP ``Payment`` challenge, or any other scheme) and no x402 offer. It records every request it receives."""

    def __init__(self, challenge: str) -> None:
        self.challenge = challenge
        self.requests: list[dict[str, Any]] = []
        self.paid_requests: list[dict[str, Any]] = []
        resource = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                resource.requests.append({"method": self.command, "path": self.path,
                                          "paid": bool(self.headers.get("Authorization") or self.headers.get("PAYMENT-SIGNATURE"))})
                body = b'{"error": "payment required"}'
                self.send_response(402)
                self.send_header("WWW-Authenticate", resource.challenge)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._server.server_address[1]}/paid/charge"

    def __enter__(self) -> ScriptedChallengeResource:
        self._thread.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
