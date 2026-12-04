"""VOOL mobile companion API — the phone's ONLY door into the desktop.

Landed 2026-09-02 (P1, build/mobile-companion-p1-20260902) on the Device Link
foundation (core/device_link — the operator-gated bridge this module finally
wires for the COMPANION shape: chats, approvals, status; never files, never a
shell, never credentials).

WHAT THE PHONE CAN DO (the entire surface — a closed action catalog):
    chats.list / chats.prepare / chats.history / chats.send
    attachments.limits / attachments.upload
    approvals.pending / approvals.resolve
    status.snapshot / proof.get / devices.me / notifications.poll
Every catalog action is mediated by a Device Link grant; there is no raw verb,
no path parameter, and no filesystem/ signer / credential reach of any kind.
The desktop's fs/terminal verbs from core.device_link.protocol exist in the
envelope ladder but this module NEVER offers them: COMPANION_ACTIONS is the
whole offer, checked after the grant authorizes and before any handler runs.

IDENTITY (both directions, proven cryptographically):
    desktop -> phone: the pairing QR carries the desktop's Ed25519
    fingerprint; every claim response is SIGNED by that authority key and the
    phone verifies the signature against the pinned fingerprint (the claim
    also returns the public key; sha256(key) must equal the pin) before
    storing credentials.
    phone -> desktop: PROOF OF POSSESSION. The phone's Ed25519 keypair is
    generated on-device from securely random seed material; only the private
    seed ever leaves volatile memory, into the platform keystore. The pairing
    claim carries a signature by that key over the server-held challenge,
    pairing id, code, phone public key and expiry — the desktop verifies it
    BEFORE issuing any grant, so a forged or replayed public key cannot
    register. device_id = "phone:" + sha256(pubkey)[:20]. EVERY subsequent
    request additionally carries an Ed25519 signature by the registered key
    over the same canonical bytes the grant HMAC protects (device id, action,
    parameters digest, nonce, timestamp, grant identity) — a stolen grant
    secret without the phone's private key is useless, and a stolen private
    key without a live grant is equally useless. Reinstalls/lost keys cannot
    resume: a new key is a new device_id and must re-pair.

AUTHENTICATION: the exact Device Link request surface — HMAC-SHA256 over the
canonical {grant_id, verb:"vool.action", params:{action,...}, nonce,
timestamp} bytes with the grant's bearer secret, a per-process nonce replay
shield, a +/-120 s clock window, and instant revocation.

PAIRING: short-lived (default 5 min, clamp 60..900), SINGLE-USE device codes
with per-session attempt caps, per-host token buckets, constant-time compares,
and a hash-chained receipt journal (mobile_companion_receipts.jsonl) recording
every pairing outcome, revocation, approval decision and security refusal.

REVOCATION: durable (state.json), checked on EVERY authenticated request via
both the store's device status and the live GrantRegistry. A lost/revoked
device loses authority on its next packet — and restarts don't resurrect it,
because the service rehydrates the registry from the store at boot.

LOCAL-Network FIRST: the companion is served by the same always-on daemon on
the machine's own interface; binding beyond loopback stays the operator's
explicit act (VOOL_ALLOWED_HOSTS + --bind), exactly like the desktop UI.
A remote relay is DISABLED unless explicitly configured
(VOOL_MOBILE_RELAY_ENABLED=1); while disabled, any request that arrives
declaring relay provenance is refused and receipted, fail-closed.

NO SECRETS ON THE PHONE: the phone holds exactly one secret — the grant bearer
secret minted for it at pairing. API/provider/model keys, wallet keys and the
desktop signer never leave this machine; no endpoint in this module returns
them, and none could (the action catalog cannot name them).
"""
from __future__ import annotations

import base64
import contextlib
import copy
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import threading
import time
import uuid
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from core.device_link import identity as device_identity
from core.device_link import protocol as device_protocol
from core.mobile_companion import compat as _compat
from core.mobile_companion.policy import PhoneHistoryRequired, scoped_chat_handle
from core.request_trust import is_loopback_host

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Tunables (env-overridable, all clamped)
# ---------------------------------------------------------------------------

_PAIRING_TTL_DEFAULT = 300
_PAIRING_TTL_MIN = 60
_PAIRING_TTL_MAX = 900
_MAX_DEVICES_DEFAULT = 8
_PAIRING_MAX_ATTEMPTS = 6
_DEVICE_RATE_CAP = 300          # tokens
_DEVICE_RATE_REFILL = 1.0       # tokens/second
_PAIR_HOST_RATE_CAP = 12        # failed claims per host per window
_PAIR_START_RATE_CAP = 12       # pairing starts per host per window
_RATE_WINDOW = 300.0            # seconds the buckets cover
_MOBILE_UPLOAD_CEILING = 3 * 1024 * 1024  # keeps base64 bodies under the shell's 4 MiB JSON cap


def _env_int(name: str, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(hi, int(os.environ.get(name, "") or default)))
    except (TypeError, ValueError):
        return default


def pairing_ttl_seconds() -> int:
    return _env_int("VOOL_MOBILE_PAIRING_TTL_SECONDS", _PAIRING_TTL_DEFAULT, _PAIRING_TTL_MIN, _PAIRING_TTL_MAX)


def max_devices() -> int:
    return _env_int("VOOL_MOBILE_MAX_DEVICES", _MAX_DEVICES_DEFAULT, 1, 32)


def relay_enabled() -> bool:
    """Saved owner opt-in controls the outbound worker; retain the legacy gate."""
    from core.mobile_companion.listener import load_settings
    value = load_settings()
    return (value["enabled"] and value.get("mode") == "relay") or str(os.environ.get("VOOL_MOBILE_RELAY_ENABLED") or "").strip().lower() in {"1", "true", "yes", "on"}


def _utcnow() -> datetime:
    # Module-level clock so expiry tests can travel honestly instead of sleeping.
    return datetime.now(timezone.utc)


def _now() -> float:
    return float(time.time())


# ---------------------------------------------------------------------------
# The closed action catalog — the phone's entire capability surface
# ---------------------------------------------------------------------------

COMPANION_ACTIONS: frozenset[str] = frozenset({
    "chats.list",
    "chats.prepare",
    "chats.history",
    "chats.send",
    "chats.progress",
    "chats.cancel",
    "chats.rename",
    "chats.archive",
    "chats.delete",
    "attachments.limits",
    "attachments.upload",
    "files.list",
    "files.fetch",
    "approvals.pending",
    "approvals.resolve",
    "status.snapshot",
    "proof.get",
    "devices.me",
    "devices.unpair",
    "notifications.poll",
    "notifications.preferences.get",
    "notifications.preferences.set",
    "notifications.feed",
    "notifications.read",
    "devices.switch_off", "devices.lost_computer",
    "wallet.status", "wallet.balances", "wallet.receipts", "wallet.contacts",
    "abilities.check", "abilities.dictate", "abilities.location",
    "capture.begin", "capture.chunk", "capture.finish", "capture.removed",
    "media.list", "media.thumb", "media.read", "media.exported", "media.set_thumb", "media.favorite",
    "wallet.pending", "wallet.preview", "wallet.propose", "wallet.approve", "wallet.decline", "wallet.freeze",
})

#: Anything a grant could theoretically reach that this surface refuses to
#: offer. Named for the receipt, so a future regression reads as a security
#: event instead of a silent capability leak.
_REFUSED_ACTION_FAMILIES = ("fs", "term", "script", "input", "screen", "clip", "app", "download", "signer", "credential")


# ---------------------------------------------------------------------------
# Persistent companion state (durable device registry + receipts)
# ---------------------------------------------------------------------------

def _state_dir() -> Path:
    from core.runtime_paths import active_data_dir

    # Daemon-owned data area — the phone has no filesystem reach, so this file
    # is unreachable from the companion surface by construction.
    path = active_data_dir() / "mobile_companion"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _canonical_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")


class CompanionStore:
    """Durable device registry + pairing sessions + rate buckets + receipt chain head.

    One JSON document, atomically replaced on every mutation; the receipt
    journal is a separate append-only JSONL with a sha256 chain (each row
    commits to the previous row's hash, and the head lives in this store).
    """

    def __init__(self, root: Path) -> None:
        self._root = Path(root)
        self._state_path = self._root / "state.json"
        self._receipts_path = self._root / "mobile_companion_receipts.jsonl"
        self._lock = threading.RLock()
        self._data: dict[str, Any] = {"version": 1, "devices": {}, "pairings": {}, "rate": {}, "chain_head": ""}
        self._load()

    # -- persistence ------------------------------------------------------

    def _load(self) -> None:
        if self._state_path.exists():
            try:
                raw = json.loads(self._state_path.read_text())
            except (json.JSONDecodeError, OSError):
                raw = None
            if isinstance(raw, dict) and raw.get("version") == 1:
                self._data = raw
        else:
            self._save()

    def _save(self) -> None:
        tmp = self._state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._data, indent=2))
        os.chmod(tmp, 0o600)
        os.replace(tmp, self._state_path)

    # -- devices ----------------------------------------------------------

    def devices(self) -> dict[str, dict[str, Any]]:
        return dict(self._data["devices"])

    def claim_wire_nonce(self, nonce_key: str, now: float) -> bool:
        with self._lock:
            nonces = {key: expiry for key, expiry in self._data.get("wire_nonces", {}).items()
                      if isinstance(expiry, (int, float)) and expiry > now}
            if nonce_key in nonces or len(nonces) >= 16384:
                return False
            # The grant timestamp window is 120 seconds in either direction.
            nonces[nonce_key] = now + 300
            self._data["wire_nonces"] = nonces
            self._save()
            return True

    def remember_turn(self, device_id: str, key: str, record: dict) -> dict:
        with self._lock:
            device = self._data["devices"][device_id]
            turns = device.setdefault("turns", {})
            existing = turns.get(key)
            if existing is not None:
                if existing["digest"] != record["digest"]:
                    raise ValueError("idempotency key already binds different content")
                return dict(existing)
            while len(turns) >= 2048:
                del turns[next(iter(turns))]
            turns[key] = record
            self._save()
            return dict(record)

    def turn(self, device_id: str, key: str) -> dict | None:
        with self._lock:
            value = ((self._data["devices"].get(device_id) or {}).get("turns") or {}).get(key)
            return dict(value) if value else None

    def edit_notifications(self, device_id: str, update):
        import copy

        from core.mobile_companion.notifications import initial_state

        with self._lock:
            device = self._data["devices"].get(device_id)
            if not device or device.get("status") != "active":
                raise PermissionError("device_revoked")
            state = copy.deepcopy(device.get("notification_state") or initial_state())
            result = update(state, device)
            device["notification_state"] = state
            self._save()
            return result

    def device(self, device_id: str) -> Optional[dict[str, Any]]:
        rec = self._data["devices"].get(str(device_id or ""))
        return dict(rec) if rec else None

    def active_device_count(self) -> int:
        return sum(1 for rec in self._data["devices"].values() if rec.get("status") == "active")

    def put_device(self, record: dict[str, Any]) -> None:
        with self._lock:
            self._data["devices"][str(record["device_id"])] = record
            self._save()

    def mark_device(self, device_id: str, **fields: Any) -> Optional[dict[str, Any]]:
        with self._lock:
            rec = self._data["devices"].get(str(device_id or ""))
            if not rec:
                return None
            rec.update(fields)
            self._save()
            return dict(rec)

    # -- pairing sessions ---------------------------------------------------

    def pairings(self) -> dict[str, dict[str, Any]]:
        return dict(self._data["pairings"])

    def pairing(self, pairing_id: str) -> Optional[dict[str, Any]]:
        rec = self._data["pairings"].get(str(pairing_id or ""))
        return dict(rec) if rec else None

    def put_pairing(self, record: dict[str, Any]) -> None:
        with self._lock:
            self._data["pairings"][str(record["pairing_id"])] = record
            self._save()

    def update_pairing(self, pairing_id: str, **fields: Any) -> Optional[dict[str, Any]]:
        with self._lock:
            rec = self._data["pairings"].get(str(pairing_id or ""))
            if not rec:
                return None
            rec.update(fields)
            self._save()
            return dict(rec)

    # -- rate buckets -------------------------------------------------------

    def allow_rate(self, key: str, *, cap: int, window: float = _RATE_WINDOW, now: Optional[float] = None) -> bool:
        """Fixed-window counter persisted in the store (survives restarts)."""
        ts = now if now is not None else _now()
        with self._lock:
            buckets = self._data.setdefault("rate", {})
            start, count = buckets.get(key, (ts, 0))
            if ts - float(start) >= window:
                start, count = ts, 0
            if int(count) >= int(cap):
                return False
            buckets[key] = (start, int(count) + 1)
            self._save()
            return True

    # -- receipts (append-only, hash-chained) --------------------------------

    def append_receipt(self, kind: str, *, device_id: str = "", detail: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        with self._lock:
            seq = int(self._data.get("receipt_seq") or 0) + 1
            payload = {
                "seq": seq,
                "receipt_id": uuid.uuid4().hex,
                "at": _utcnow().isoformat(),
                "kind": str(kind),
                "device_id": str(device_id or ""),
                "detail": detail or {},
            }
            prev = str(self._data.get("chain_head") or "")
            row = dict(payload)
            row["prev"] = prev
            row["hash"] = hashlib.sha256(_canonical_bytes(row)).hexdigest()
            with self._receipts_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(row, sort_keys=True) + "\n")
            self._data["receipt_seq"] = seq
            self._data["chain_head"] = row["hash"]
            self._save()
            return row

    def receipts(self, *, after_seq: int = 0, limit: int = 200) -> tuple[list[dict[str, Any]], str, Optional[bool]]:
        rows: list[dict[str, Any]] = []
        if self._receipts_path.exists():
            try:
                for line in self._receipts_path.read_text().splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    row = json.loads(line)
                    if int(row.get("seq") or 0) > int(after_seq):
                        rows.append(row)
            except (json.JSONDecodeError, OSError):
                return rows, str(self._data.get("chain_head") or ""), False
        rows.sort(key=lambda r: int(r.get("seq") or 0))
        return rows[-int(limit):], str(self._data.get("chain_head") or ""), self.chain_verified()

    def chain_verified(self) -> Optional[bool]:
        """Recompute the full chain. True/False; None when no journal exists yet."""
        if not self._receipts_path.exists():
            return None
        prev = ""
        try:
            for line in self._receipts_path.read_text().splitlines():
                line = line.strip()
                if not line:
                    continue
                row = json.loads(line)
                if str(row.get("prev") or "") != prev:
                    return False
                digest = hashlib.sha256(_canonical_bytes({k: row[k] for k in row if k != "hash"})).hexdigest()
                if not hmac.compare_digest(digest, str(row.get("hash") or "")):
                    return False
                prev = str(row.get("hash") or "")
        except (json.JSONDecodeError, OSError, KeyError):
            return False
        return hmac.compare_digest(prev, str(self._data.get("chain_head") or ""))


# ---------------------------------------------------------------------------
# The service singleton (one per daemon process)
# ---------------------------------------------------------------------------

_SERVICE: Optional[MobileCompanionService] = None
_SERVICE_LOCK = threading.Lock()


class MobileCompanionService:
    """Owns the authority key, the grant registry and the durable store."""

    def __init__(self, *, store: Optional[CompanionStore] = None, signing_key=None, clock: Optional[Callable[[], datetime]] = None) -> None:
        self._store = store or CompanionStore(_state_dir())
        from core.mobile_companion.ingress import CompanionIngress

        self.ingress = CompanionIngress(self._store)
        self._authority_key = signing_key  # injectable for tests; lazily loaded otherwise
        self._clock = clock or _utcnow
        self.registry = device_protocol.GrantRegistry()
        self.dispatch_lock = threading.Lock()
        # Rehydrate: grants and revocations survive a daemon restart because
        # the store — not the registry — is the durable authority.
        for rec in self._store.devices().values():
            grant = rec.get("grant") or {}
            if grant.get("grant_id"):
                self.registry.register(grant)
                if rec.get("status") != "active":
                    self.registry.revoke(str(grant["grant_id"]), reason=str(rec.get("revoke_reason") or "device not active"))

    # -- accessors ----------------------------------------------------------

    @property
    def store(self) -> CompanionStore:
        return self._store

    def authority_key(self):
        if self._authority_key is None:
            # Explicit operator-chosen path, never <runtime_home>/data/keys
            # (that sibling belongs to the canonical signer — see identity.py).
            self._authority_key = device_identity.load_or_create(
                _state_dir() / "device_authority_key.json"
            )
        return self._authority_key

    def desktop_fingerprint(self) -> str:
        return device_identity.fingerprint(self.authority_key())

    def desktop_short_fingerprint(self) -> str:
        return device_identity.short_fingerprint(self.authority_key())

    def utcnow(self) -> datetime:
        return (self._clock or _utcnow)()

    def set_clock(self, clock: Callable[[], datetime]) -> None:
        self._clock = clock


def mobile_companion_service() -> MobileCompanionService:
    global _SERVICE
    with _SERVICE_LOCK:
        if _SERVICE is None:
            _SERVICE = MobileCompanionService()
        return _SERVICE


def reset_mobile_companion_service() -> None:
    """Test/daemon-shutdown hook: drop the singleton so a fresh VOOL_HOME binds a fresh store."""
    global _SERVICE
    with _SERVICE_LOCK:
        _SERVICE = None


# ---------------------------------------------------------------------------
# Response helpers (lazy import — .service imports this module lazily too)
# ---------------------------------------------------------------------------

def _json(status: int, payload: dict[str, Any]):
    from core.web.api.service import json_response

    return json_response(status, payload)


def _err(status: int, code: str, message: str = ""):
    return _json(status, {"ok": False, "error": message or code, "code": code})


def _relay_declared(headers: dict[str, Any], body: dict[str, Any]) -> bool:
    flagged = str((headers or {}).get("x-vool-mobile-relay") or (headers or {}).get("X-VOOL-Mobile-Relay") or "").strip()
    if flagged:
        return True
    return bool((body or {}).get("relay"))


def _check_relay(headers: dict[str, Any], body: dict[str, Any], store: CompanionStore, *, ingress=None):
    """Fail-closed relay gate: disabled (the default) refuses declared-relay traffic."""
    if _relay_declared(headers, body) and not relay_enabled():
        if ingress is None:
            store.append_receipt("security.relay_refused", detail={"relay": "declared_while_disabled"})
        else:
            ingress.refused("security.relay_refused", reason="declared_while_disabled")
        return _err(403, "relay_disabled", "remote relay is not enabled on this desktop")
    return None


def _verify_ed25519(public_key_hex: str, payload: bytes, signature_hex: str) -> bool:
    """Constant-failure Ed25519 verification over raw bytes; never raises."""
    try:
        from nacl.exceptions import BadSignatureError
        from nacl.signing import VerifyKey

        VerifyKey(bytes.fromhex(str(public_key_hex or ""))).verify(
            payload, bytes.fromhex(str(signature_hex or "")))
        return True
    except (BadSignatureError, ValueError, TypeError):
        return False


def _public_device(rec: dict[str, Any]) -> dict[str, Any]:
    """Never leak the grant (its bearer secret least of all) to a listing."""
    from core.mobile_companion.notifications import defaults as notification_defaults
    from core.mobile_companion.policy import cap_display

    return {
        "device_id": rec.get("device_id"),
        "name": rec.get("name"),
        "platform": rec.get("platform"),
        "kind": rec.get("kind", "phone"),
        "binding_state": (rec.get("binding") or {}).get("state", ""),
        # Chat apps: who pressed Start and waits for the owner's yes (a name only), and who it is paired with.
        "pairing_candidate": str(((rec.get("binding") or {}).get("candidate") or {}).get("name") or "")
        if (rec.get("binding") or {}).get("state") == "waiting" and ((rec.get("binding") or {}).get("candidate")) else None,
        "owner_label": rec.get("owner_label") if rec.get("kind") == "bot" else None,
        # The bot's own public username (from Telegram or Discord at connect), so Settings can name and open it.
        "bot_name": rec.get("bot_name") if rec.get("kind") == "bot" else None,
        # While a chat app waits for its owner: when that wait ends, and Discord's invite page (no secret).
        "pairing_expires_at": (rec.get("binding") or {}).get("expires_at")
        if rec.get("kind") == "bot" and (rec.get("binding") or {}).get("state") == "waiting" else None,
        "invite_url": (rec.get("invite_url") or None)
        if rec.get("kind") == "bot" and (rec.get("binding") or {}).get("state") == "waiting" else None,
        "bot_user_id": (rec.get("bot_user_id") or None)
        if rec.get("kind") == "bot" and (rec.get("binding") or {}).get("state") == "waiting" else None,
        "discord_in_server": bool(rec.get("discord_in_server"))
        if rec.get("kind") == "bot" and (rec.get("binding") or {}).get("state") == "waiting" else None,
        "notification_preferences": ((rec.get("notification_state") or {}).get("preferences") or notification_defaults()) if rec.get("kind") == "bot" else None,
        "public_key": rec.get("public_key"),
        "status": rec.get("status"),
        "paired_at": rec.get("paired_at"),
        "last_seen_at": rec.get("last_seen_at"),
        "revoked_at": rec.get("revoked_at"),
        "revoke_reason": rec.get("revoke_reason"),
        "grant_id": (rec.get("grant") or {}).get("grant_id"),
        "envelope": (rec.get("grant") or {}).get("envelope"),
        "rules": dict(rec.get("rules") or {}), "right_expiry": dict(rec.get("right_expiry") or {}),
        "permission_revision": int(rec.get("permission_revision") or 0),
        "payment_cap": dict(rec.get("payment_cap") or {}),
        "payment_cap_display": cap_display(rec.get("payment_cap") or {}),
        "file_scope": copy.deepcopy(rec.get("file_scope")) if isinstance(rec.get("file_scope"), dict) else None,
        "cloud_monthly_usd": rec.get("cloud_monthly_usd"),
        "cloud_spent_month_usd": _phone_cloud_spent(rec),
        # Which app language the phone last spoke (1 = from before the check); Settings suggests an update.
        "app_api": _compat.app_api(rec.get("app_api")),
        "app_update_available": _compat.app_api(rec.get("app_api")) < _compat.NEWEST_APP_API,
    }


#: How long one folder may wait on the system's own access question before the owner is told.
_PREPARE_WAIT_SECONDS = 20.0


def prepare_phone_folders(device: dict[str, Any]) -> list[dict[str, str]]:
    """Open each folder this phone may use once, on the computer, and say which ones VOOL can use."""
    from core.runtime_execution_tools import _safe_machine_roots

    scope = device.get("file_scope") or {}
    if not (device.get("rules") or {}).get("computer_tools"):
        return []
    if device.get("kind") == "bot" and scope.get("mode") not in {"folders", "all"}:
        return []  # a chat app has files only once the owner chose folders, or all of them
    paths = list(scope.get("folders") or []) if scope.get("mode") == "folders" else [str(p) for p in _safe_machine_roots()]
    report = []
    deadline = time.monotonic() + 60.0
    for path in paths[:20]:
        if time.monotonic() >= deadline:
            report.append({"folder": path, "state": "waiting"})
            continue
        outcome: dict[str, str] = {}

        def look(target=path, out=outcome):
            try:
                with os.scandir(target) as entries:
                    next(entries, None)
                out["state"] = "ready"
            except PermissionError:
                out["state"] = "blocked"
            except OSError:
                out["state"] = "missing"

        worker = threading.Thread(target=look, daemon=True)
        worker.start()
        worker.join(max(0.0, min(_PREPARE_WAIT_SECONDS, deadline - time.monotonic())))
        report.append({"folder": path, "state": outcome.get("state", "waiting")})
    return report


def _phone_cloud_spent(rec: dict[str, Any]) -> float | None:
    """What this phone's cloud calls cost this month, for Settings; ``None`` when unreadable."""
    if rec.get("kind") == "bot":
        return None
    try:
        from core.model_spend_ledger import spender_month_total

        return round(spender_month_total(f"phone:{rec.get('device_id')}"), 4)
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Pairing
# ---------------------------------------------------------------------------

def _new_pairing_code() -> str:
    # 8 chars from an unambiguous alphabet — typeable, scannable, single-use.
    alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(8))


def start_pairing(body: dict[str, Any], headers: dict[str, Any], service: MobileCompanionService, client_host: str, *, companion_host: str = "", away_host: str = ""):
    from urllib.parse import urlsplit

    store = service.store
    if not is_loopback_host(client_host):
        return _err(403, "owner_local_required", "pairing is started from the desktop")
    refusal = _check_relay(headers, body, store)
    if refusal is not None:
        return refusal
    if not store.allow_rate(f"pair_start:{client_host}", cap=_PAIR_START_RATE_CAP):
        store.append_receipt("pairing.rate_limited", detail={"client_host": client_host, "phase": "start"})
        return _err(429, "pairing_rate_limited", "too many pairing attempts; wait and retry")

    ttl = pairing_ttl_seconds()
    pairing_id = "pair_" + secrets.token_hex(8)
    code = _new_pairing_code()
    expires_at_epoch = _now() + ttl
    # The challenge forces the phone to prove possession of the Ed25519
    # private key it is registering: the claim signature must cover
    # server-held values (challenge, code, expiry) it can only obtain by
    # being shown this pairing — and can only sign with the key it owns.
    challenge = secrets.token_hex(32)
    record = {
        "pairing_id": pairing_id,
        "code_hash": hashlib.sha256(code.encode("utf-8")).hexdigest(),
        # The plaintext code is needed to reconstruct the signed claim
        # payload; owner-only file (0600), short-lived by design.
        "code": code,
        "challenge": challenge,
        "created_at": service.utcnow().isoformat(),
        "expires_at_epoch": expires_at_epoch,
        "ttl_seconds": ttl,
        "attempts": 0,
        "status": "waiting",
        "client_hint": str(body.get("device_hint") or "")[:64],
        "companion_host": companion_host,
    }
    store.put_pairing(record)
    store.append_receipt("pairing.started", detail={"pairing_id": pairing_id, "ttl_seconds": ttl})

    advertise_host = companion_host or str(os.environ.get("VOOL_MOBILE_ADVERTISE_HOST") or "").strip()
    if not advertise_host:
        # Advertise what the desktop itself is addressed by — host AND port,
        # so the QR the phone scans dials the same surface.
        host_header = str((headers or {}).get("host") or (headers or {}).get("Host") or "").strip()
        advertise_host = urlsplit("//" + host_header).netloc if host_header else ""
    qr_uri = (
        "vool-pair://" + advertise_host
        + "?fp=" + service.desktop_fingerprint()
        + "&pid=" + pairing_id
        + "&code=" + code
        + "&exp=" + str(int(expires_at_epoch))
        # The computer's hidden address for away from home: a route only, the phone still checks fp.
        + ("&away=" + away_host if re.fullmatch(r"[a-z2-7]{56}\.onion", away_host or "") else "")
        + _compat.qr_params()
    ) if advertise_host else ""
    return _json(200, {
        "ok": True,
        "pairing_id": pairing_id,
        "code": code,
        "expires_in_seconds": ttl,
        "expires_at_epoch": int(expires_at_epoch),
        "challenge": challenge,
        "desktop_fingerprint": service.desktop_fingerprint(),
        "desktop_short_fingerprint": service.desktop_short_fingerprint(),
        "qr_uri": qr_uri,
        "pairing_page": "/api/mobile/pairing/page?pairing_id=" + pairing_id,
        "manual_entry": {"pairing_id": pairing_id, "code": code},
    })


def claim_pairing(body: dict[str, Any], headers: dict[str, Any], service: MobileCompanionService, client_host: str, *, sealed_fields=None):
    store = service.store
    def refusal_receipt(reason):
        if sealed_fields is not None:
            service.ingress.refused("pairing.failed", reason=reason)
        else:
            store.append_receipt("pairing.failed", detail={"pairing_id": str(body.get("pairing_id") or ""),
                                                         "reason": reason, "client_host": client_host})

    refusal = _check_relay(headers, body, store, ingress=service.ingress if sealed_fields is not None else None)
    if refusal is not None:
        return refusal
    pairing_id = str(body.get("pairing_id") or "").strip()
    code = str(body.get("code") or "").strip()
    device_name = str(body.get("device_name") or "").strip()[:64]
    platform = str(body.get("platform") or "").strip()[:32]
    public_key = str(body.get("device_public_key") or "").strip().lower()
    proof_signature = str(((body.get("device_proof") or {}) if isinstance(body.get("device_proof"), dict) else {}).get("signature") or "").strip().lower()
    # An app too old for this computer is told so before any code is used up.
    if _compat.app_too_old(_compat.app_api(body.get("app_api"))):
        return _err(426, "app_update_required", "Update the VOOL app on this phone, then scan again.")

    if not pairing_id or not code or not device_name or not public_key or len(public_key) != 64 or not proof_signature:
        return _err(400, "invalid_request",
                    "pairing_id, code, device_name, a 64-hex device_public_key and "
                    "device_proof.signature are required")
    try:
        bytes.fromhex(public_key)
        bytes.fromhex(proof_signature)
    except ValueError:
        return _err(400, "invalid_request", "device_public_key and device_proof.signature must be hex")

    session = store.pairing(pairing_id)
    if session is None:
        refusal_receipt("unknown_pairing")
        return _err(404, "pairing_unknown", "no such pairing session")
    if session.get("status") == "claimed":
        refusal_receipt("code_replayed")
        return _err(409, "pairing_used", "this pairing code was already used")
    if float(session.get("expires_at_epoch") or 0) <= _now():
        if session.get("status") != "expired":
            store.update_pairing(pairing_id, status="expired")
        refusal_receipt("expired")
        return _err(410, "pairing_expired", "pairing code expired; start a new pairing on the desktop")
    if int(session.get("attempts") or 0) >= _PAIRING_MAX_ATTEMPTS:
        if session.get("status") != "locked":
            store.update_pairing(pairing_id, status="locked")
        refusal_receipt("attempt_cap")
        return _err(429, "pairing_locked", "too many wrong codes; start a new pairing")
    if not store.allow_rate(f"pair_claim_host:{client_host}", cap=_PAIR_HOST_RATE_CAP):
        refusal_receipt("host_rate")
        return _err(429, "pairing_rate_limited", "too many claims from this address; wait and retry")

    if not hmac.compare_digest(hashlib.sha256(code.encode("utf-8")).hexdigest(), str(session.get("code_hash") or "")):
        store.update_pairing(pairing_id, attempts=int(session.get("attempts") or 0) + 1)
        refusal_receipt("bad_code")
        return _err(401, "bad_code", "pairing code did not match")

    if store.active_device_count() >= max_devices():
        refusal_receipt("device_limit")
        return _err(409, "device_limit", "device limit reached; revoke a device first")

    # ---- PROOF OF POSSESSION ---------------------------------------------
    # The claim signature is verified against the public key the claim
    # REGISTERS, over a payload of server-held values (challenge, code,
    # expiry, pairing id). A claimant without the matching private key —
    # a forged or replayed public key — cannot produce it, and every input
    # to the payload comes from this session, never from the request body.
    proof_payload = {
        "kind": "vool.mobile.pairing.proof.v1",
        "pairing_id": pairing_id,
        "code": str(session.get("code") or ""),
        "challenge": str(session.get("challenge") or ""),
        "device_public_key": public_key,
        "expires_at": int(float(session.get("expires_at_epoch") or 0)),
    }
    if not _verify_ed25519(public_key, _canonical_bytes(proof_payload), proof_signature):
        store.update_pairing(pairing_id, attempts=int(session.get("attempts") or 0) + 1)
        refusal_receipt("proof_of_possession")
        return _err(401, "proof_of_possession_failed",
                    "device signature over the pairing challenge did not verify")

    if sealed_fields is not None:
        from core.mobile_companion.notifications import initial_state

        sealed_fields = {**sealed_fields, "notification_state": initial_state()}
    device_id = "phone:" + hashlib.sha256(bytes.fromhex(public_key)).hexdigest()[:20]
    grant = device_protocol.issue_grant(
        signing_key=service.authority_key(),
        device_name=device_name,
        envelope=device_protocol.ENVELOPE_VIEW_ONLY,
        scope_kind=device_protocol.SCOPE_UNTIL_REVOKED,
        granted_to_peer_id=device_id,
        max_uses=10**9,
    )
    service.registry.register(grant)

    proof_payload = {
        "kind": "vool.mobile.pairing.claim.v1",
        "pairing_id": pairing_id,
        "device_id": device_id,
        "grant_id": grant["grant_id"],
        "desktop_fingerprint": service.desktop_fingerprint(),
    }
    signature = device_protocol.sign_with_authority_key(
        service.authority_key(), _canonical_bytes(proof_payload))

    record = {
        "device_id": device_id,
        "name": device_name,
        "platform": platform,
        "public_key": public_key,
        "status": "active",
        "paired_at": service.utcnow().isoformat(),
        "last_seen_at": service.utcnow().isoformat(),
        "pairing_id": pairing_id,
        "grant": grant,
    }
    if sealed_fields is not None:
        record.update(sealed_fields)
    store.put_device(record)
    store.update_pairing(pairing_id, status="claimed", device_id=device_id)
    store.append_receipt("pairing.claimed", device_id=device_id, detail={
        "pairing_id": pairing_id, "name": device_name, "platform": platform, "client_host": client_host})

    # The bearer secret crosses the wire exactly once, right here.
    return _json(200, {
        "ok": True,
        "device_id": device_id,
        "grant_id": grant["grant_id"],
        "grant_secret": grant["grant_secret"],
        "envelope": grant["envelope"],
        "scope_kind": grant["scope_kind"],
        "desktop_fingerprint": service.desktop_fingerprint(),
        "desktop_short_fingerprint": service.desktop_short_fingerprint(),
        "desktop_public_key": device_identity.public_hex(service.authority_key()),
        "desktop_proof": {"payload": proof_payload, "signature": signature},
        "compat": _compat.describe(),
    })


# ---------------------------------------------------------------------------
# Authenticated companion dispatch
# ---------------------------------------------------------------------------

def _companion_error_for(reason: str) -> tuple[int, str]:
    lowered = reason.lower()
    # The clock-window refusal's text ends "(replay shield)" — classify by the
    # specific phrase before the generic replay family.
    if "timestamp" in lowered:
        return 401, "timestamp_window"
    if "replay" in lowered:
        return 409, "replay_detected"
    if "revoked" in lowered:
        return 401, "device_revoked"
    if "hmac" in lowered or "signature" in lowered:
        return 401, "signature_invalid"
    if "expired" in lowered:
        return 401, "grant_expired"
    if "budget" in lowered:
        return 401, "grant_exhausted"
    return 401, "unauthorized"


def dispatch_companion(
    body: dict[str, Any],
    headers: dict[str, Any],
    *,
    runtime,
    model_name: str,
    client_host: str,
    workspace_root_provider,
    service: MobileCompanionService,
):
    store = service.store
    refusal = _check_relay(headers, body, store)
    if refusal is not None:
        return refusal

    device_id = str(body.get("device_id") or "").strip()
    grant_id = str(body.get("grant_id") or "").strip()
    action = str(body.get("action") or "").strip()
    params = body.get("params") if isinstance(body.get("params"), dict) else {}
    nonce = str(body.get("nonce") or "").strip()
    timestamp = str(body.get("timestamp") or "").strip()
    signature = str(body.get("signature") or "").strip()
    device_signature = str(body.get("device_signature") or "").strip().lower()
    if any(len(value) > bound for value, bound in ((device_id, 128), (grant_id, 256), (action, 96), (nonce, 256), (timestamp, 128), (signature, 512), (device_signature, 512))):
        store.append_receipt("security.invalid_request", detail={"reason": "field_bounds"})
        return _err(400, "invalid_request", "This request could not be read.")
    if not device_id or not grant_id or not action or not nonce or not timestamp or not signature or not device_signature:
        return _err(400, "invalid_request",
                    "device_id, grant_id, action, nonce, timestamp, signature and "
                    "device_signature are required")

    device = store.device(device_id)
    if device is None:
        return _err(401, "device_unknown", "no such device")
    if device.get("status") != "active":
        store.append_receipt("security.revoked_device_attempt", device_id=device_id,
                             detail={"action": action, "status": device.get("status")})
        return _err(401, "device_revoked", "this device's authority was revoked on the desktop")

    grant = dict(device.get("grant") or {})
    if str(grant.get("grant_id") or "") != grant_id:
        return _err(401, "signature_invalid", "grant does not belong to this device")

    if not store.allow_rate(f"device:{device_id}", cap=_DEVICE_RATE_CAP, window=_RATE_WINDOW):
        store.append_receipt("security.device_rate_limited", device_id=device_id, detail={"action": action})
        return _err(429, "device_rate_limited", "too many requests; slow down")

    # The exact Device Link decision pipeline: revocation, self-signature,
    # expiry, budget, +/-120 s window, nonce replay shield, request HMAC,
    # envelope coverage. verb is pinned to vool.action (VIEW_ONLY's operator
    # verb); the companion catalog below is the narrower product truth.
    with service.dispatch_lock:
        ok, reason, _detail = service.registry.authorize(
            grant=grant,
            verb="vool.action",
            params={"action": action, **params},
            nonce=nonce,
            timestamp=timestamp,
            signature=signature,
        )
    if not ok:
        status, code = _companion_error_for(reason)
        store.append_receipt("security.authorization_refused", device_id=device_id, detail={"action": action, "code": code})
        if code == "replay_detected":
            store.append_receipt("security.replay_detected", device_id=device_id, detail={"action": action, "nonce": nonce[:16]})
        return _err(status, code, reason)

    # ---- DEVICE SIGNATURE --------------------------------------------------
    # Transport-key proof on EVERY request: an Ed25519 signature by the phone's
    # REGISTERED key (from the device record — a public key in the request
    # body is never trusted) over the same canonical bytes the grant HMAC
    # protects: device id, action, parameters digest, nonce, timestamp and
    # grant identity. A stolen grant secret without the phone's private key
    # stops here; a stolen private key without a live grant stops at the
    # HMAC/revocation checks above.
    request_proof = {
        "kind": "vool.mobile.request.v1",
        "device_id": device_id,
        "action": action,
        "params_sha256": hashlib.sha256(_canonical_bytes(params)).hexdigest(),
        "nonce": nonce,
        "timestamp": timestamp,
        "grant_id": grant_id,
    }
    if not _verify_ed25519(str(device.get("public_key") or ""), _canonical_bytes(request_proof), device_signature):
        store.append_receipt("security.device_signature_invalid", device_id=device_id, detail={"action": action})
        return _err(401, "device_signature_invalid",
                    "request was not signed by this device's registered key")

    if action not in COMPANION_ACTIONS:
        family = action.split(".", 1)[0]
        if family in _REFUSED_ACTION_FAMILIES:
            store.append_receipt("security.action_refused", device_id=device_id,
                                 detail={"action": action, "reason": "family_not_offered_to_companion"})
        return _err(403, "action_not_offered", f"the mobile companion does not offer {action!r}")

    from core.mobile_companion.policy import refusal

    policy_error = refusal(store.device(device_id) or {}, action)
    if policy_error:
        store.append_receipt("security.phone_right_refused", device_id=device_id, detail={"action": action, "reason": policy_error})
        return _err(403, policy_error, "This permission is off, expired, or needs approval on your computer.")
    level = _compat.app_api(body.get("app_api"))
    if _compat.app_too_old(level):
        return _err(426, "app_update_required", "Update the VOOL app on this phone.")
    store.mark_device(device_id, last_seen_at=service.utcnow().isoformat(), app_api=level)
    handler = _ACTION_HANDLERS.get(action)
    if handler is None:
        return _err(403, "action_not_offered", f"the mobile companion does not offer {action!r}")
    try:
        status, result = handler(params, runtime=runtime, model_name=model_name, client_host=client_host,
                                 workspace_root_provider=workspace_root_provider, service=service, device=device)
    except PhoneHistoryRequired as exc:
        store.append_receipt("security.phone_right_refused", device_id=device_id, detail={"action": action, "reason": "history_required"})
        return _err(403, "phone_history_required", str(exc))
    except Exception as exc:
        from core.error_surface import safe_error_text

        return _err(500, "companion_handler_error", safe_error_text(exc))
    if action not in {"devices.unpair", "devices.lost_computer"}:
        fresh = store.device(device_id) or {}
        if fresh.get("status") != "active":
            store.append_receipt("security.revoked_inflight_response", device_id=device_id, detail={"action": action})
            return _err(401, "device_revoked", "This phone was unpaired while its request was running.")
        fresh_refusal = refusal(fresh, action)
        try:
            if action in {"chats.send", "attachments.upload"} and params.get("chat_id"):
                scoped_chat_handle(fresh, str(params["chat_id"]))
        except PhoneHistoryRequired:
            fresh_refusal = "phone_history_required"
        if fresh_refusal:
            store.append_receipt("security.phone_right_refused", device_id=device_id, detail={"action": action, "reason": fresh_refusal})
            return _err(403, fresh_refusal, "This phone's permission changed. Check its settings on your computer.")
    if action in _SCREEN_ONLY_ACTIONS:
        # "Hide my name on screen" covers the phone too: these results are only ever drawn on
        # the phone's screen, so the phone gets the same masked text the desktop pages show.
        # Nothing the phone sends back (ids, decisions, its own messages) passes through here.
        from core.screen_privacy import mask_value

        result = mask_value(result)
    elif action in _DISPLAY_TEXT_FIELDS and isinstance(result, dict):
        # Results that mix shown text with values the phone acts on (a tap's target screen, ids, event types,
        # cursors): only the shown text is masked. Masking every string turned a target screen that matched the
        # owner's name into dots, and the tap opened the wrong tab (audit 2026-12-04).
        result = _mask_display_text(result, _DISPLAY_TEXT_FIELDS[action])
    payload = {"ok": status < 400, "action": action, "device_id": device_id, "result": result}
    if status >= 400:
        payload["error"] = str(result.get("error") or "This action could not be completed.")
        code = str(result.get("code") or result.get("error") or "")
        payload["code"] = code if code and code.replace("_", "").isalnum() else "companion_action_refused"
    return _json(status, payload)


# Phone reads whose results only reach the phone's screen. proof.get stays whole: its hashes are
# checked against the text they cover.
_SCREEN_ONLY_ACTIONS = frozenset({
    "devices.me", "status.snapshot", "chats.list", "chats.history", "chats.send",
    "approvals.pending", "approvals.resolve",
})

# Phone reads whose results carry both text drawn on the screen and values the phone acts on. Only the named
# text fields of each event are masked; everything else reaches the phone exactly as it is.
_DISPLAY_TEXT_FIELDS: dict[str, tuple[str, ...]] = {
    "notifications.poll": ("message", "detail"),
    "notifications.feed": ("message", "detail"),
    "chats.progress": ("message",),
}


def _mask_display_text(result: dict[str, Any], fields: tuple[str, ...]) -> dict[str, Any]:
    from core.screen_privacy import config, mask_text

    cfg = config()
    if not cfg.get("enabled"):
        return result
    events = result.get("events")
    if not isinstance(events, list):
        return result
    shown = []
    for event in events:
        if isinstance(event, dict):
            event = {**event, **{name: mask_text(event[name], cfg) for name in fields if isinstance(event.get(name), str)}}
        shown.append(event)
    return {**result, "events": shown}


# ---------------------------------------------------------------------------
# Action handlers — each returns (status, result_dict)
# ---------------------------------------------------------------------------

def _action_devices_me(params: dict[str, Any], *, service: MobileCompanionService, device: dict[str, Any], **_kw):
    from core.mobile_companion.policy import cap_display

    rec = service.store.device(str(device.get("device_id") or ""))
    if rec is None:
        return 401, {"error": "device_no_longer_registered"}
    return 200, {
        "device_id": rec.get("device_id"),
        "name": rec.get("name"),
        "platform": rec.get("platform"),
        "status": rec.get("status"),
        "paired_at": rec.get("paired_at"),
        "last_seen_at": rec.get("last_seen_at"),
        "desktop_fingerprint": service.desktop_fingerprint(),
        "desktop_short_fingerprint": service.desktop_short_fingerprint(),
        "rules": dict(rec.get("rules") or {}), "right_expiry": dict(rec.get("right_expiry") or {}),
        "payment_cap": dict(rec.get("payment_cap") or {}),
        "payment_cap_display": cap_display(rec.get("payment_cap") or {}),
        "approval_key_status": "unproven_use_computer",
        "compat": _compat.describe(),
    }


def _action_devices_unpair(params: dict[str, Any], *, service: MobileCompanionService, device: dict[str, Any], **_kw):
    """Phone-initiated unpair: revoke the CALLING device, nothing else.

    The device record the dispatcher authenticated is the only target — any
    device_id in params is deliberately ignored, so one paired phone can never
    unpair another. The revocation is the desktop operator's own revoke path
    (durable store + live registry + receipt), so the phone's authority dies
    with this very response and its next request fails device_revoked.
    """
    device_id = str(device.get("device_id") or "")
    rec = revoke_device(service, device_id, reason="unpaired from this phone")
    if rec is None:
        return 401, {"error": "device_no_longer_registered"}
    # A distinct receipt kind so the journal separates a phone-initiated unpair
    # from a desktop revocation (revoke_device already receipted the revocation).
    service.store.append_receipt("device.unpaired", device_id=device_id, detail={"via": "phone"})
    return 200, {
        "device_id": rec.get("device_id"),
        "status": rec.get("status"),
        "revoked_at": rec.get("revoked_at"),
        "desktop_fingerprint": service.desktop_fingerprint(),
        "desktop_short_fingerprint": service.desktop_short_fingerprint(),
    }


def _action_status_snapshot(params: dict[str, Any], *, runtime, model_name: str, service: MobileCompanionService, **_kw):
    cloud_state: dict[str, Any] = {}
    try:
        from core.cloud_connection_state import connection_status

        cloud_state = dict(connection_status() or {})
    except Exception:
        cloud_state = {"state": "unavailable"}
    escalation: dict[str, Any] = {}
    try:
        from core import cloud_escalation_policy as _cep

        policy = _cep.load_policy()
        escalation = {"model": getattr(policy, "model", "") or "", "mode": getattr(policy, "mode", "") or ""}
    except Exception:
        escalation = {"model": "", "mode": ""}
    stamp = dict(getattr(runtime, "runtime_version_stamp", None) or {})
    return 200, {
        "desktop": {
            "display_name": getattr(runtime, "display_name", "VOOL"),
            "runtime_started_at": getattr(runtime, "runtime_started_at", None),
            "version": stamp,
            "fingerprint": service.desktop_fingerprint(),
            "short_fingerprint": service.desktop_short_fingerprint(),
        },
        "model": {
            "current": model_name,
            "cloud_model": escalation.get("model") or cloud_state.get("model") or "",
            "cloud_state": cloud_state.get("state"),
            "cloud_detail": cloud_state.get("detail") or "",
            "checked_at": cloud_state.get("checked_at") or "",
        },
        "relay": {"enabled": relay_enabled(), "mode": "remote-relay" if relay_enabled() else "local-network"},
        "proof_chip_note": "per-turn proof via the proof.get action with the turn's chat_id and request_id",
        "compat": _compat.describe(),
    }


def _action_chats_list(params: dict[str, Any], **_kw):
    from core.memory.entries import list_conversation_sessions

    rows = list_conversation_sessions(limit=100)
    search = str(params.get("search") or "").strip().casefold()[:200]
    if search:
        rows = [row for row in rows if search in str(row.get("title") or "").casefold()]
    return 200, {
        "chats": [
            {
                "chat_id": row.get("session_id"),
                "title": row.get("title"),
                "updated_at": row.get("updated_at"),
                "turn_count": row.get("turn_count"),
                "archived": bool(row.get("archived")),
            }
            for row in rows
        ],
        "total": len(rows),
    }


def _read_session_id(handle: str) -> str:
    """Session id for READ actions: a canonical id passes verbatim (the same
    unguessable-id bar the desktop's own read routes apply); a phone handle
    derives to its canonical session."""
    cleaned = str(handle or "").strip()
    if cleaned.startswith("openclaw:") and len(cleaned) == len("openclaw:") + 20:
        return cleaned
    return _effective_session_id(cleaned)


def _effective_session_id(handle: str) -> str:
    """Map a phone-held chat handle onto the canonical session id.

    The /api/chat pipeline resumes canonical desktop ids verbatim ONLY for
    owner-local clients (anti-spoofing: a remote peer must not graft onto an
    existing desktop namespace by guessing its id). Non-owner handles are
    sha256-derived — DETERMINISTICALLY, so the same phone handle always maps
    to the same canonical session: that is the phone's conversation
    continuity, and it never needs to present a desktop id at all.
    """
    from core.web.api.runtime import stable_openclaw_session_id

    return stable_openclaw_session_id(
        body={"session_id": str(handle or "").strip()},
        history=[],
        headers={},
        allow_canonical_resume=False,
    )


def _action_chats_prepare(params: dict[str, Any], *, device=None, **_kw):
    # A PHONE-side handle (never a desktop canonical id): continuity comes
    # from the deterministic derivation in _effective_session_id.
    handle = "mob-" + secrets.token_hex(10)
    return 200, {"chat_id": handle, "canonical_chat_id": _effective_session_id(scoped_chat_handle(device, handle))}


def _action_chats_history(params: dict[str, Any], *, runtime, model_name: str, device=None, **_kw):
    from core.web.api.service import dispatch_get

    chat_id = str(params.get("chat_id") or "").strip()
    if not chat_id:
        return 400, {"error": "chat_id is required"}
    limit = _clamp_int(params.get("limit"), default=200, lo=1, hi=500)
    # The REAL desktop handler — same truth the desktop UI reads, no parallel
    # reconstruction that could drift from it. The phone's handle resolves to
    # the same canonical session every time (see _effective_session_id).
    # /api/chat/history is an owner-local door. This forward runs only after the phone's grant
    # HMAC and its registered device signature have both verified (dispatch_companion), so the
    # server vouches for it as the owner's own read; a raw request from the phone's address
    # would be refused.
    from core.request_trust import IN_PROCESS_OWNER_PEER

    response = dispatch_get(
        path="/api/chat/history",
        query={"session": [_read_session_id(scoped_chat_handle(device, chat_id))], "limit": [str(limit)]},
        runtime=runtime,
        model_name=model_name,
        client_host=IN_PROCESS_OWNER_PEER,
    )
    try:
        payload = json.loads(response.body or b"{}")
    except (json.JSONDecodeError, TypeError):
        return 500, {"error": "history_unreadable", "message": "Your chats could not be loaded just now. Pull to refresh and try again."}
    if response.status != 200:
        return response.status, payload
    messages = []
    for row in payload.get("messages") or []:
        item = {"role": row.get("role"), "content": row.get("content")}
        if row.get("attachments"):
            item["attachments"] = row.get("attachments")
        if row.get("ts"):
            item["ts"] = row.get("ts")
        if isinstance(row.get("a7"), dict):
            item["answer_state"] = row.get("a7", {}).get("status")
        if row.get("request_id"):
            item["request_id"] = row.get("request_id")
        messages.append(item)
    return 200, {"chat_id": chat_id, "messages": messages}


def _action_chats_send(
    params: dict[str, Any],
    *,
    runtime,
    model_name: str,
    client_host: str,
    workspace_root_provider,
    service: MobileCompanionService,
    device: dict[str, Any],
    approval_token: str = "",
    resume_turn_id: str = "",
    **_kw,
):
    """One phone or chat-app chat turn through the real /api/chat.

    ``approval_token`` and ``resume_turn_id`` are passed only in process, by a chat app's worker
    finishing a turn its owner approved on the computer (core.mobile_companion.bot_runtime): the
    same message runs again as the turn that asked, under that approval, as the app's own resume
    does. Nothing a phone sends reaches them (params is the phone's request; these are keywords).
    """
    from core.web.api.service import dispatch_post

    message = str(params.get("message") or "").strip()
    if not message:
        return 400, {"error": "message is required"}
    if len(message) > 32768:
        return 400, {"error": "message too long", "message": "That message is too long. The limit is 32,768 characters; shorten it and send again."}
    chat_id = str(params.get("chat_id") or "").strip()
    attachments = [str(a) for a in params.get("attachments") or [] if str(a or "").strip()][:8]
    request_id = "mob-" + uuid.uuid4().hex
    idempotency_key = str(params.get("idempotency_key") or "")
    if idempotency_key:
        import re

        if not re.fullmatch(r"[a-zA-Z0-9_-]{16,100}", idempotency_key):
            return 400, {"error": "invalid_idempotency_key"}
        request_id = "mob-" + hashlib.sha256((str(device["device_id"]) + ":" + idempotency_key).encode()).hexdigest()[:40]
        chat_id = chat_id or request_id
    phone_chat_id = chat_id or request_id
    server_chat_id = scoped_chat_handle(device, phone_chat_id)
    if idempotency_key:
        digest = hashlib.sha256(_canonical_bytes({"chat_id": chat_id, "message": message, "attachments": attachments})).hexdigest()
        try:
            service.store.remember_turn(str(device["device_id"]), idempotency_key, {
                "digest": digest, "cancel_id": request_id, "chat_id": phone_chat_id,
                "session_id": _read_session_id(server_chat_id), "created_at": service.utcnow().isoformat()})
        except ValueError:
            service.store.append_receipt("chat.idempotency_conflict", device_id=str(device["device_id"]))
            return 409, {"error": "idempotency_conflict"}
    body: dict[str, Any] = {
        "messages": [{"role": "user", "content": message}],
        "stream": False,
        "source_context": {"surface": "mobile_companion"},
        "platform": "mobile_companion",
    }
    if idempotency_key:
        body["turn_id"] = request_id
    if approval_token and resume_turn_id:
        body["turn_id"] = resume_turn_id
        body["approval_token"] = approval_token
    body["session_id"] = server_chat_id
    if device.get("kind") == "bot":
        body["platform"] = device["platform"]
        body["source_context"] = {"surface": "channel", "platform": device["platform"]}
    if attachments:
        body["attachments"] = attachments
    # The REAL /api/chat pipeline — session derivation, mode resolution, the
    # turn gate, finalization and the receipt envelope all belong to it.
    extra = {}
    if device.get("sealed_protocol"):
        from core.web.api.runtime import stable_openclaw_session_id

        # The authenticated companion may resume the owner's existing chat,
        # while its tool/paid-call source remains a remote channel.
        def companion_session(**kwargs):
            kwargs["allow_canonical_resume"] = bool((device.get("rules") or {}).get("history"))
            return stable_openclaw_session_id(**kwargs)

        extra["stable_openclaw_session_id_provider"] = companion_session
        body["surface"] = "channel"
        body["source_context"] = {**body["source_context"], "surface": "channel"}
    from contextlib import nullcontext

    from core.request_trust import trusted_remote_device

    # The sealed, signed request verified above: the chat door names this phone on the turn, and its
    # rights on the computer (not this request) decide which of the owner's tools the turn may use.
    # A chat app's turn comes from its bot worker in this process, after the chat app named the
    # owner's bound account as the sender; it is named too, so only the folders the owner chose for
    # it can open (core.request_trust.remote_turn_chat_app).
    is_bound_bot = device.get("kind") == "bot" and (device.get("binding") or {}).get("state") == "bound"
    phone_scope = (
        trusted_remote_device(str(device["device_id"]))
        if (device.get("sealed_protocol") and device.get("kind") != "bot") or is_bound_bot
        else nullcontext()
    )
    def run_turn():
        with phone_scope:
            return dispatch_post(
                path="/api/chat",
                body=body,
                headers={"content-type": "application/json"},
                runtime=runtime,
                model_name=model_name,
                workspace_root_provider=workspace_root_provider,
                client_host=client_host,
                request_id=request_id,
                **extra,
            )

    # One turn, one context, as an HTTP request gets on its own thread. A chat app's worker sends
    # every message from the same thread, and a turn's per-turn state lives in context variables
    # (core.semantic.semantic_result_seam keeps the admitted answer there): run in the worker's own
    # context, the next message was finalized under the previous answer's identity, refused as a
    # different answer, and the chat app was told to check the computer for an answer that never came.
    import contextvars

    response = contextvars.copy_context().run(run_turn)
    try:
        payload = json.loads(response.body or b"{}")
    except (json.JSONDecodeError, TypeError):
        return 500, {"error": "turn_unreadable", "message": "Your message was sent, but the reply could not be shown just now. Open the chat again to see it."}
    if response.status == 202:
        return 202, {"chat_id": phone_chat_id, "pending": True, "turn_id": request_id}
    if response.status != 200:
        return response.status, payload
    if payload.get("done_reason") == "request_in_progress":
        # The phone resent a turn the computer is still answering (a local model can take minutes). The chat
        # door never runs it twice; before, its empty "still working" reply reached the phone as the answer.
        return 202, {"chat_id": phone_chat_id, "pending": True, "turn_id": request_id}
    envelope_msg = payload.get("message") or {}
    commit = payload.get("vool_response_commit") or {}
    result: dict[str, Any] = {
        # Phone-facing continuity: the phone keeps ITS handle; the canonical
        # desktop id is reported alongside, never required for the next turn.
        "chat_id": phone_chat_id,
        "canonical_chat_id": payload.get("vool_session_id") or _read_session_id(server_chat_id),
        "reply": envelope_msg.get("content"),
        "done_reason": payload.get("done_reason"),
        "commit": {"type": commit.get("type"), "request_id": commit.get("request_id")} if commit else {},
        "model": payload.get("model"),
        "turn_id": request_id,
    }
    if device.get("kind") != "bot" and not approval_token:
        waiting = _phone_turn_waiting(device, request_id)
        if waiting is not None:
            # The turn stopped for the owner's OK. The phone shows the same question the computer
            # does, and the turn is kept so an answer from the phone can finish it (_finish_on_phone).
            result["approval"] = waiting
            _hold_phone_turn(service, device, waiting, request_id, {
                "message": message, "chat_id": phone_chat_id, "attachments": attachments,
                "idempotency_key": idempotency_key})
    return 200, result


PHONE_HELD_TURNS_MAX = 8


def _phone_turn_waiting(device: dict[str, Any], turn_id: str) -> dict[str, Any] | None:
    """The approval a phone's turn is stopped on, read from the one approval store, or None."""
    import core.mode_permission_policy as mpp

    device_id = str(device.get("device_id") or "")
    if not turn_id or not device_id:
        return None
    mpp._ensure_approvals_restored()
    now = _now()
    with mpp._LOCK:
        for token, approval in mpp._APPROVALS.items():
            if (approval.get("remote_device") == device_id and str(approval.get("task_id") or "") == turn_id
                    and approval.get("status") == "pending" and float(approval.get("expires_at") or 0) > now):
                return _phone_approval_row(token, approval, device)
    return None


def _phone_approval_row(token: str, approval: dict[str, Any], device: dict[str, Any] | None) -> dict[str, Any]:
    diff_preview = str(approval.get("diff_preview") or "")
    return {
        "approval_id": token,
        "task_id": approval.get("task_id"),
        "intent": approval.get("intent"),
        "action": approval.get("action"),
        "action_plain": approval.get("action_plain") or "",
        "affected_resources": approval.get("affected_resources"),
        "expected_side_effects": approval.get("expected_side_effects"),
        "reversible": approval.get("reversible"),
        "scope_options": approval.get("scope_options"),
        "planned_actions": approval.get("planned_actions"),
        "planned_action_count": approval.get("planned_action_count"),
        "diff_preview": diff_preview[:1024],
        "raised_at": approval.get("raised_at"),
        "expires_at": approval.get("expires_at"),
        "phone_may_answer": bool(device) and _phone_may_answer(approval, device),
    }


def _hold_phone_turn(service, device: dict[str, Any], waiting: dict[str, Any], turn_id: str, params: dict[str, Any]) -> None:
    device_id = str(device.get("device_id") or "")
    with service.dispatch_lock:
        fresh = service.store.device(device_id) or {}
        held = [row for row in fresh.get("phone_held_turns") or [] if isinstance(row, dict)
                and row.get("approval_id") != waiting["approval_id"]
                and float(row.get("expires_at") or 0) > _now()][-(PHONE_HELD_TURNS_MAX - 1):]
        held.append({"approval_id": waiting["approval_id"], "turn_id": turn_id, "params": params,
                     "expires_at": float(waiting.get("expires_at") or 0)})
        service.store.mark_device(device_id, phone_held_turns=held)


def _take_phone_turn(service, device: dict[str, Any], approval_id: str) -> dict[str, Any] | None:
    device_id = str(device.get("device_id") or "")
    if not hasattr(service, "dispatch_lock") or not hasattr(service.store, "device"):
        return None
    with service.dispatch_lock:
        fresh = service.store.device(device_id) or {}
        held = [row for row in fresh.get("phone_held_turns") or [] if isinstance(row, dict)]
        taken = next((row for row in held if row.get("approval_id") == approval_id), None)
        if taken is not None:
            service.store.mark_device(device_id, phone_held_turns=[row for row in held if row is not taken])
        return taken


def _finish_on_phone(row: dict[str, Any], *, approval_id: str, runtime, model_name: str, client_host: str,
                     workspace_root_provider, service, device: dict[str, Any]) -> str:
    """Run a phone's held turn again under the approval the phone just gave, as a chat app's worker
    does for an approval its owner gave (core.mobile_companion.bot_runtime). The answer is written to
    the chat; the phone reads it there. Returns the new request's idempotency key."""
    params = dict(row.get("params") or {})
    # A new request for the same turn: the first one's committed answer was the question.
    params["idempotency_key"] = hashlib.sha256(
        (str(params.get("idempotency_key") or row.get("turn_id") or "") + ":approved:" + approval_id).encode()
    ).hexdigest()

    def run():
        try:
            status, result = _action_chats_send(
                params, runtime=runtime, model_name=model_name, client_host=client_host,
                workspace_root_provider=workspace_root_provider, service=service, device=device,
                approval_token=approval_id, resume_turn_id=str(row.get("turn_id") or ""))
            service.store.append_receipt("chat.turn_resumed" if status == 200 else "chat.turn_resume_refused",
                                         device_id=str(device.get("device_id") or ""),
                                         detail={"status": status, "turn_id": (result or {}).get("turn_id")})
        except Exception:
            logger.exception("a phone turn could not finish after its approval")

    threading.Thread(target=run, name="phone-approved-turn", daemon=True).start()
    return params["idempotency_key"]


def _action_chats_progress(params, *, service, device, **_kw):
    from core.runtime_task_events import list_runtime_session_events

    record = service.store.turn(str(device["device_id"]), str(params.get("idempotency_key") or ""))
    if record is None:
        return 404, {"error": "turn_not_found"}
    after = _clamp_int(params.get("after"), default=0, lo=0, hi=2**62)
    rows = list_runtime_session_events(record["session_id"], after_seq=after, limit=100)
    selected = [row for row in rows if row.get("client_turn_id") == record["cancel_id"]]
    return 200, {"events": selected, "next_after": max([after] + [int(row["seq"]) for row in rows])}


def _action_chats_cancel(params, *, service, device, **_kw):
    from core.web.api.turn_cancel import request_cancel

    record = service.store.turn(str(device["device_id"]), str(params.get("idempotency_key") or ""))
    if record is None:
        return 404, {"error": "turn_not_found"}
    state = request_cancel(record["session_id"], record["cancel_id"])
    service.store.append_receipt("chat.cancel_requested", device_id=str(device["device_id"]), detail={"state": state})
    return 200, {"state": state}


def _chat_lifecycle(params: dict[str, Any], change: dict[str, Any], *, runtime, model_name: str, service, device, receipt: str, workspace_root_provider, **_kw):
    """Rename, archive, restore or delete one chat through the computer's own sidebar door.

    /api/chat/session is owner-local. This forward runs only after the phone's grant HMAC and its
    registered device signature have both verified and its policy allows the action (the same
    vouching chats.history uses), so every rule of that door applies unchanged: delete tombstones
    the chat's namespace, erases its transcript, memory, attachments and pins, and revokes its
    standing grants exactly as a delete on the computer does."""
    from core.request_trust import IN_PROCESS_OWNER_PEER
    from core.web.api.service import dispatch_post

    chat_id = str(params.get("chat_id") or "").strip()
    if not chat_id:
        return 400, {"error": "chat_id is required"}
    session_id = _read_session_id(scoped_chat_handle(device, chat_id))
    response = dispatch_post(
        path="/api/chat/session",
        body={"session_id": session_id, **change},
        headers={"content-type": "application/json"},
        runtime=runtime,
        model_name=model_name,
        client_host=IN_PROCESS_OWNER_PEER,
        workspace_root_provider=workspace_root_provider,
    )
    try:
        payload = json.loads(response.body or b"{}")
    except (json.JSONDecodeError, TypeError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    status = int(response.status)
    if status < 400:
        service.store.append_receipt(receipt, device_id=str(device["device_id"]), detail={"chat": hashlib.sha256(session_id.encode()).hexdigest()[:16]})
    return status, ({"ok": True, **{k: payload[k] for k in ("title", "archived", "deleted", "warning") if k in payload}}
                    if status < 400 else {"error": str(payload.get("error") or "chat_change_failed")})


def _action_chats_rename(params: dict[str, Any], **kw):
    title = " ".join(str(params.get("title") or "").split())
    if not title:
        return 400, {"error": "title is required"}
    if len(title) > 200:
        return 400, {"error": "title too long"}
    return _chat_lifecycle(params, {"title": title}, receipt="chat.renamed", **kw)


def _action_chats_archive(params: dict[str, Any], **kw):
    on = params.get("on")
    if not isinstance(on, bool):
        return 400, {"error": "on must be true or false"}
    return _chat_lifecycle(params, {"archived": on}, receipt="chat.archived" if on else "chat.restored", **kw)


def _action_chats_delete(params: dict[str, Any], **kw):
    return _chat_lifecycle(params, {"delete": True}, receipt="chat.deleted", **kw)


def _action_attachments_limits(params: dict[str, Any], **_kw):
    from core import chat_attachments

    limits = dict(chat_attachments.limits_payload() or {})
    limits["mobile_max_bytes_per_file"] = _MOBILE_UPLOAD_CEILING
    limits["note"] = "photos are downscaled on the phone before upload; the desktop limits still apply"
    return 200, limits


def _action_attachments_upload(params: dict[str, Any], *, service: MobileCompanionService, device: dict[str, Any], **_kw):
    import binascii

    from core import chat_attachments

    if params.get("ability") is not None:
        from core.mobile_companion.abilities import check
        code, value = check({"ability": params["ability"]}, service=service, device=device)
        if code != 200: return code, value
        if params["ability"] not in {"camera", "photos"}: return 400, {"error": "Choose a photo source."}
    chat_id = str(params.get("chat_id") or "").strip()
    filename = str(params.get("filename") or "").strip()
    content_b64 = str(params.get("content_b64") or "").strip()
    media_type = str(params.get("media_type") or "").strip()[:128]
    kind_hint = str(params.get("kind") or "").strip().lower()
    if not chat_id or not filename or not content_b64:
        return 400, {"error": "chat_id, filename and content_b64 are required"}
    chat_id = _read_session_id(scoped_chat_handle(device, chat_id))  # the send uses this same protected namespace
    try:
        data = base64.b64decode(content_b64, validate=True)
    except (binascii.Error, ValueError):
        return 400, {"error": "content_b64 is not valid base64"}
    if not data:
        return 400, {"error": "attachment is empty", "message": "That file is empty, so there is nothing to attach."}
    if len(data) > _MOBILE_UPLOAD_CEILING:
        return 413, {"error": "attachment too large", "max_bytes": _MOBILE_UPLOAD_CEILING, "message": "That file is too big to send from this phone. Try a smaller file."}
    if kind_hint not in ("", "photo", "file"):
        return 400, {"error": "kind must be photo or file"}
    try:
        record = chat_attachments.stage_attachment(
            session_id=chat_id,
            declared_name=filename,
            declared_type=media_type,
            data=data,
        )
    except chat_attachments.AttachmentRefused as exc:
        return exc.http_status, exc.to_dict()
    service.store.append_receipt("attachment.uploaded", device_id=str(device.get("device_id") or ""),
                                 detail={"attachment_id": record.get("id"), "chat_id": chat_id,
                                         "size_bytes": record.get("size_bytes"), "kind": record.get("kind")})
    return 201, {"attachment": record}


def _action_files_list(params: dict[str, Any], *, device: dict[str, Any], **_kw):
    """Files the computer sent this phone ("send day4.jpg to my phone") that it can still save."""
    from core.mobile_companion import outgoing_files

    return 200, {"files": outgoing_files.listing(str(device.get("device_id") or ""))}


def _action_files_fetch(params: dict[str, Any], *, service: MobileCompanionService, device: dict[str, Any], **_kw):
    """One 768 KiB piece of a file sent to THIS phone; another phone's file is not found."""
    from core.mobile_companion import outgoing_files

    device_id = str(device.get("device_id") or "")
    offset = _clamp_int(params.get("offset"), default=0, lo=0, hi=outgoing_files.MAX_BYTES)
    try:
        record, data = outgoing_files.chunk(device_id, str(params.get("file_id") or ""), offset)
    except outgoing_files.SendRefused as refused:
        return 404, {"error": refused.code, "message": refused.message}
    if offset == 0:
        service.store.append_receipt("file.fetched_by_phone", device_id=device_id,
                                     detail={"file_id": record["id"], "size_bytes": record["size_bytes"]})
    return 200, {"file": record, "offset": offset, "next_offset": offset + len(data),
                 "content_b64": base64.b64encode(data).decode("ascii"),
                 "done": not data or offset + len(data) >= int(record["size_bytes"])}


from core.request_trust import REMOTE_COMPUTER_ONLY_ACTIONS as _COMPUTER_ONLY_APPROVAL_ACTIONS

#: What a phone may grant when it answers its own approval: this action, or the rest of the same request
#: or task. A project-wide grant stays on the computer.
_PHONE_APPROVAL_SCOPES = frozenset({"once", "task", "request"})


def _phone_may_answer(approval: dict[str, Any], device: dict[str, Any]) -> bool:
    """Whether this phone may answer ``approval``: its own turn raised it, for a tool the phone's
    "Use tools on my computer" right covers right now. Payments are never approved from the phone."""
    from core.request_trust import REMOTE_DEVICE_KEY, REMOTE_GRANT_COMPUTER, _remote_intent_grant, remote_turn_has_grant

    device_id = str(device.get("device_id") or "")
    if not device_id or approval.get("remote_device") != device_id:
        return False
    # What changes VOOL itself, its keys or providers, touches secrets or money, or is not known,
    # is approved on the computer whatever tool asked for it.
    if set(approval.get("actions") or ()) & _COMPUTER_ONLY_APPROVAL_ACTIONS:
        return False
    if _remote_intent_grant(str(approval.get("intent") or "")) != REMOTE_GRANT_COMPUTER:
        return False
    return remote_turn_has_grant({REMOTE_DEVICE_KEY: device_id}, REMOTE_GRANT_COMPUTER)


def _action_approvals_pending(params: dict[str, Any], *, device: dict[str, Any] | None = None, **_kw):
    # mode_permission_policy has no public list API (prompts normally ride the
    # turn stream). Reading the module's own state under its own lock — no
    # writes, no edits to that module — is the narrowest honest reader.
    import core.mode_permission_policy as mpp

    mpp._ensure_approvals_restored()
    now = _now()
    rows: list[dict[str, Any]] = []
    device_id = str((device or {}).get("device_id") or "")
    with mpp._LOCK:
        for token, approval in dict(mpp._APPROVALS).items():
            if str(approval.get("status") or "") != "pending":
                continue
            # A phone sees only what its own chats asked for (security review 2026-10-29): the
            # computer's and other phones' approvals name paths and carry diff previews.
            if not device_id or approval.get("remote_device") != device_id:
                continue
            if float(approval.get("expires_at") or 0) <= now:
                continue
            rows.append(_phone_approval_row(token, approval, device))
    rows.sort(key=lambda r: float(r.get("expires_at") or 0))
    return 200, {"approvals": rows, "needs_approval": bool(rows)}


def _action_approvals_resolve(
    params: dict[str, Any],
    *,
    service: MobileCompanionService,
    device: dict[str, Any],
    runtime=None,
    model_name: str = "",
    client_host: str = "",
    workspace_root_provider=None,
    **_kw,
):
    from core.mode_permission_policy import resolve_approval
    from core.runtime_task_events import emit_runtime_event

    approval_id = str(params.get("approval_id") or "").strip()
    decision = str(params.get("decision") or "").strip().lower()
    scope = str(params.get("scope") or "once").strip().lower()
    if not approval_id or decision not in {"allow", "deny"}:
        return 400, {"error": "approval_id and decision (allow|deny) are required"}
    if scope not in _PHONE_APPROVAL_SCOPES:
        return 400, {"error": "scope must be one of once|task|request"}
    import core.mode_permission_policy as mpp

    mpp._ensure_approvals_restored()
    with mpp._LOCK:
        pending = dict(mpp._APPROVALS.get(approval_id) or {})
    if not _phone_may_answer(pending, device):
        service.store.append_receipt("approval.kept_for_computer", device_id=str(device.get("device_id") or ""),
                                     detail={"approval_id": approval_id, "decision": decision})
        return 403, {"error": "approve_on_computer"}
    approval = resolve_approval(approval_id, decision=decision, scope=scope)
    if approval is None:
        return 409, {"error": "approval is missing, stale, expired, or already resolved"}
    allowed = str(approval.get("status") or "") == "approved"
    emit_runtime_event(
        {"runtime_session_id": approval.get("session_id") or ""},
        event_type="permission_approved" if allowed else "permission_denied",
        message=("Approved" if allowed else "Denied") + f" {approval.get('intent') or 'action'} (mobile).",
        details={
            "approval_id": str(approval.get("approval_id") or ""),
            "task_id": str(approval.get("task_id") or ""),
            "tool_name": str(approval.get("intent") or ""),
            "approval_scope": str(approval.get("scope") or "once"),
            "via": "mobile_companion",
            "device_id": str(device.get("device_id") or ""),
            "device_name": str(device.get("name") or ""),
        },
    )
    service.store.append_receipt("approval.decided", device_id=str(device.get("device_id") or ""), detail={
        "approval_id": approval_id, "decision": decision, "scope": str(approval.get("scope") or scope),
        "intent": str(approval.get("intent") or "")})
    answer: dict[str, Any] = {"approval": approval, "decision": decision}
    held = _take_phone_turn(service, device, approval_id)
    if held is not None and allowed and runtime is not None and workspace_root_provider is not None:
        answer["resumed"] = {"chat_id": str((held.get("params") or {}).get("chat_id") or ""),
                             "idempotency_key": _finish_on_phone(
                                 held, approval_id=approval_id, runtime=runtime, model_name=model_name,
                                 client_host=client_host, workspace_root_provider=workspace_root_provider,
                                 service=service, device=device)}
    return 200, answer


def _action_proof_get(params: dict[str, Any], *, client_host: str = "", device=None, **_kw):
    from core.proof_projection import build_turn_proof

    chat_id = str(params.get("chat_id") or "").strip()
    request_id = str(params.get("request_id") or "").strip()
    if not chat_id or not request_id:
        return 400, {"error": "chat_id and request_id are required"}
    # Principal isolation is the product's own law: the invocation ledger
    # records each served turn under the principal derived from its TCP peer
    # ("owner_local" / "channel:http:<host>"). The phone reads with the SAME
    # server-side derivation, so it sees the turns ITS source address served —
    # never the desktop's owner-local shelf, and no client-supplied claim.
    principal = (
        "owner_local"
        if is_loopback_host(client_host)
        else f"channel:http:{client_host or 'unknown'}"
    )
    try:
        proof = build_turn_proof(session_id=_read_session_id(scoped_chat_handle(device, chat_id)), request_id=request_id, principal=principal)
    except Exception:
        return 404, {"error": "proof_not_bound"}
    if not proof or not proof.get("bound"):
        return 404, {"error": "proof_not_bound"}
    return 200, {"proof": proof}


def _action_notifications_poll(params: dict[str, Any], **_kw):
    if (_kw.get("device") or {}).get("sealed_protocol"):
        from core.mobile_companion.notifications import poll

        return poll(params, **_kw)
    from core.runtime_task_events import list_runtime_session_events

    after = _clamp_int(params.get("after"), default=0, lo=0, hi=2**62)
    limit = _clamp_int(params.get("limit"), default=60, lo=1, hi=200)
    session = str(params.get("session") or "").strip()
    events = list_runtime_session_events(
        _read_session_id(session) if session else "", after_seq=after, limit=limit)
    next_after = after
    if events:
        next_after = max(int(item.get("seq") or 0) for item in events)
    # Completion/failure are terminal turn events; keep the rows whole (they
    # are already the product's own typed truth) and add a coarse kind so the
    # phone can badge without parsing every event family.
    classified: list[dict[str, Any]] = []
    for item in events:
        row = dict(item)
        etype = str(item.get("event_type") or "")
        row["mobile_kind"] = (
            "failure" if any(k in etype for k in ("fail", "error", "denied", "refused"))
            else "completion" if any(k in etype for k in ("finaliz", "complete", "approved", "done"))
            else "info"
        )
        classified.append(row)
    return 200, {"events": classified, "next_after": next_after, "session": session}


def _clamp_int(value: Any, *, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(hi, int(value)))
    except (TypeError, ValueError):
        return default


_ACTION_HANDLERS: dict[str, Callable[..., tuple[int, dict[str, Any]]]] = {
    "devices.me": _action_devices_me,
    "devices.unpair": _action_devices_unpair,
    "status.snapshot": _action_status_snapshot,
    "chats.list": _action_chats_list,
    "chats.prepare": _action_chats_prepare,
    "chats.history": _action_chats_history,
    "chats.send": _action_chats_send,
    "chats.progress": _action_chats_progress,
    "chats.cancel": _action_chats_cancel,
    "chats.rename": _action_chats_rename,
    "chats.archive": _action_chats_archive,
    "chats.delete": _action_chats_delete,
    "attachments.limits": _action_attachments_limits,
    "attachments.upload": _action_attachments_upload,
    "files.list": _action_files_list,
    "files.fetch": _action_files_fetch,
    "approvals.pending": _action_approvals_pending,
    "approvals.resolve": _action_approvals_resolve,
    "proof.get": _action_proof_get,
    "notifications.poll": _action_notifications_poll,
}

from core.mobile_companion import notifications as _phone_notifications


def _action_phone_switch_off(params, *, service, device, **_kw):
    from core.mobile_companion.policy import switch_off

    return switch_off(service, device, params)


def _action_wallet(params, *, service, device, _action, **_kw):
    from core.mobile_companion.payments import handle

    return handle(_action, params, service=service, device=device)


def _freeze_payments() -> bool:
    """Freeze the canonical wallet gate first; the legacy mirror is best effort.

    Getting safer must never depend on the legacy policy file being readable.
    Returns whether the legacy mirror was updated too.
    """
    from core.wallet import limits
    from core.wallet_spend_policy_store import set_frozen_mirrored

    limits.set_frozen(True, require_pin=True)
    try:
        set_frozen_mirrored(True, require_pin=True)
    except Exception:
        logger.warning("phone freeze: legacy spend policy mirror not updated; the wallet freeze is on")
        return False
    return True


def _action_freeze(params, *, service, device, **_kw):
    mirrored = _freeze_payments()
    service.store.append_receipt("payments.frozen", device_id=device["device_id"],
                                 detail={"via": "mobile", **({} if mirrored else {"legacy_mirror": "not_updated"})})
    return 200, {"frozen": True, "message": "Payments are frozen. Completed payments cannot be undone. Unfreeze on your computer."}


def _action_lost_computer(params, *, service, device, **_kw):
    """"My computer is lost": freeze payments and switch THIS phone off.

    Security review 2026-10-29: this needs no right, so it may reach only what any phone may do to
    itself. Revoking the other phones and stopping the chat apps is done on the computer (Settings).
    """
    frozen = None
    failed = []
    try:
        _action_freeze({}, service=service, device=device)
        frozen = True
    except Exception:
        failed.append("wallet_freeze")
        try:
            from core.wallet import limits

            frozen = limits.is_frozen()
        except Exception:
            # A failed write plus an unreadable store is an unknown outcome.
            frozen = None
    finally:
        try:
            revoke_device(service, device["device_id"], reason="computer reported lost")
        except Exception:
            failed.append("device_revoke")
    if failed:
        service.store.append_receipt("payments.freeze_failed", device_id=device["device_id"],
                                     detail={"via": "lost_computer", "failed": sorted(set(failed)),
                                             "frozen": frozen})
        return 503, {"error": "recovery_incomplete", "frozen": frozen,
                     "revoked": "device_revoke" not in failed, "clear_credentials": True}
    return 200, {"frozen": True, "revoked": True, "clear_credentials": True}


from functools import partial as _partial

_ACTION_HANDLERS.update({name: _partial(_action_wallet, _action=name) for name in (
    "wallet.status", "wallet.balances", "wallet.receipts", "wallet.contacts", "wallet.pending", "wallet.preview", "wallet.propose", "wallet.approve", "wallet.decline")})
_ACTION_HANDLERS.update({"devices.switch_off": _action_phone_switch_off, "wallet.freeze": _action_freeze,
                         "devices.lost_computer": _action_lost_computer})


_ACTION_HANDLERS.update({
    "notifications.preferences.get": _phone_notifications.preferences_get,
    "notifications.preferences.set": _phone_notifications.preferences_set,
    "notifications.feed": _phone_notifications.feed,
    "notifications.read": _phone_notifications.mark_read,
})


# ---------------------------------------------------------------------------
# Desktop management endpoints (owner-local)
# ---------------------------------------------------------------------------

from core.mobile_companion.abilities import check as _ability_check
from core.mobile_companion.abilities import dictate as _ability_dictate
from core.mobile_companion.abilities import location as _ability_location

_ACTION_HANDLERS.update({"abilities.check": _ability_check, "abilities.dictate": _ability_dictate, "abilities.location": _ability_location})


def _capture_action(step):
    """The phone's private capture hands a photo, video or recording to this computer (core.mobile_companion.incoming_media)."""

    def handler(params, *, service, device, **_kw):
        import binascii

        from core.mobile_companion import incoming_media
        from core.mobile_companion.abilities import check

        device_id = str(device.get("device_id") or "")
        upload_id = str(params.get("upload_id") or "")
        media_type = str(params.get("media_type") or "") if step == "begin" else incoming_media.upload_media_type(device_id, upload_id)
        code, value = check({"ability": incoming_media.ability_for(media_type)}, service=service, device=device)
        if code != 200:
            return code, value
        try:
            if step == "begin":
                result = incoming_media.begin(device_id, params)
            elif step == "chunk":
                encoded = params.get("content_b64")
                if not isinstance(encoded, str) or len(encoded) > incoming_media.CHUNK_BYTES * 4 // 3 + 4:
                    return 413, {"code": "bad_chunk", "error": "This piece of the file is too big."}
                try:
                    data = base64.b64decode(encoded, validate=True)
                except (binascii.Error, ValueError):
                    return 400, {"code": "bad_chunk", "error": "This piece of the file could not be read."}
                offset = params.get("offset")
                if type(offset) is not int or offset < 0:
                    return 400, {"code": "bad_chunk", "error": "This piece of the file could not be placed."}
                result = incoming_media.chunk(device_id, upload_id, offset, data)
            else:
                result = incoming_media.finish(device_id, upload_id)
                service.store.append_receipt("capture.saved", device_id=device_id,
                                             detail={"sha256": result["sha256"], "size_bytes": result["size_bytes"]})
        except incoming_media.MediaRefused as refused:
            if refused.code == "capture_hash_mismatch":
                service.store.append_receipt("capture.hash_mismatch", device_id=device_id, detail={})
            return refused.status, {"code": refused.code, "error": refused.message}
        return 200, result

    return handler


def _capture_removed(params, *, service, device, **_kw):
    """The phone deleted its copy after this computer confirmed it: kept as a receipt, so every capture
    has an auditable life (saved here with its hash, then removed on the phone, key destroyed or not)."""
    from core.mobile_companion import incoming_media

    device_id = str(device.get("device_id") or "")
    try:
        result = incoming_media.record_removed(device_id, str(params.get("sha256") or ""))
    except incoming_media.MediaRefused as refused:
        return refused.status, {"code": refused.code, "error": refused.message}
    removed_at = params.get("removed_at")
    service.store.append_receipt("capture.removed_on_phone", device_id=device_id, detail={
        "sha256": result["sha256"], "key_destroyed": params.get("key_destroyed") is True,
        "removed_at": removed_at if type(removed_at) in (int, float) else None})
    return 200, result


# --- VOOL Vault: the phone browses this computer's protected media library ----------------------------------------

_MEDIA_PIECE = 768 * 1024  # a multiple of 3: the phone joins base64 pieces as text when it wants to


def _media_refused(error):
    code = getattr(error, "code", "failed")
    return (404 if code == "not_found" else 409), {"code": "media_" + code, "error": "This item cannot be opened right now."}


def _media_list(params, *, service, device, **_kw):
    """One page of the library, newest (or largest) first: names, kinds, sizes and dates, never the files."""
    from core.media_library.store import KINDS, SECTIONS, LibraryError, library

    section = str(params.get("section") or "")
    kind = str(params.get("kind") or "")
    if (section and section not in SECTIONS) or (kind and kind not in KINDS):
        return 400, {"code": "bad_media_filter", "error": "Choose photos, videos or sound."}
    offset = _clamp_int(params.get("offset"), default=0, lo=0, hi=1_000_000)
    limit = _clamp_int(params.get("limit"), default=60, lo=1, hi=120)
    try:
        items = library().items(section=section, kind=kind, sort="size" if params.get("sort") == "size" else "date",
                                descending=params.get("order") != "asc", favorites=params.get("favorites") is True)
    except LibraryError as error:
        if error.code != "empty":
            return _media_refused(error)
        items = []
    public = [{**{k: meta.get(k) for k in ("id", "section", "kind", "name", "media_type", "size", "taken_at", "added_at", "damaged")},
               "favorite": bool(meta.get("favorite"))} for meta in items[offset:offset + limit]]
    return 200, {"items": public, "total": len(items), "offset": offset}


def _media_thumb(params, *, service, device, **_kw):
    """The small preview of one photo (a JPEG of a few dozen kilobytes), or none."""
    from core.media_library.store import LibraryError, library

    try:
        thumb = library().thumb(str(params.get("id") or ""))
    except (LibraryError, OSError) as error:
        return _media_refused(error)
    if thumb is None:
        return 404, {"code": "media_no_preview", "error": "No preview."}
    return 200, {"content_b64": base64.b64encode(thumb).decode("ascii")}


def _media_read(params, *, service, device, **_kw):
    """One piece of one item, opened from its sealed copy and checked as it is read. The phone streams a video
    piece by piece from wherever the player is, and carries on from the last whole piece after a break."""
    from core.media_library import sealed
    from core.media_library.store import LibraryError, library

    item_id = str(params.get("id") or "")
    lib = library()
    try:
        meta = lib.get(item_id)
        opened = lib.open(item_id)
    except (LibraryError, sealed.SealedError, OSError) as error:
        return _media_refused(error if isinstance(error, LibraryError) else LibraryError("damaged"))
    size = opened.plain_size
    offset = _clamp_int(params.get("offset"), default=0, lo=0, hi=max(0, size))
    length = _clamp_int(params.get("length"), default=_MEDIA_PIECE, lo=1, hi=_MEDIA_PIECE)
    try:
        data = b"".join(opened.range(offset, min(size, offset + length))) if offset < size else b""
    except (sealed.SealedError, OSError):
        return 409, {"code": "media_damaged", "error": "This item is damaged on the computer."}
    if offset == 0:
        service.store.append_receipt("media.opened_on_phone", device_id=str(device.get("device_id") or ""),
                                     detail={"item": item_id, "kind": meta.get("kind"), "size_bytes": size})
    return 200, {"offset": offset, "next_offset": offset + len(data), "size": size, "media_type": meta.get("media_type"),
                 "content_b64": base64.b64encode(data).decode("ascii"), "done": offset + len(data) >= size}


def _media_exported(params, *, service, device, **_kw):
    """The phone saved or shared a copy outside the Vault, at the person's own request: kept as a receipt."""
    how = str(params.get("how") or "")
    if how not in ("save", "share"):
        return 400, {"code": "bad_export", "error": "Save or share."}
    service.store.append_receipt("media.exported_on_phone", device_id=str(device.get("device_id") or ""),
                                 detail={"item": str(params.get("id") or "")[:64], "how": how})
    return 200, {"recorded": True}


_PREVIEW_LIMIT = 160 * 1024


def _media_set_thumb(params, *, service, device, **_kw):
    """A preview the phone made for an item this computer has none for (HEIC photos, videos): a small JPEG,
    checked before it is kept sealed beside the item."""
    from core.media_library.store import LibraryError, library

    try:
        data = base64.b64decode(str(params.get("content_b64") or ""), validate=True)
    except ValueError:
        data = b""
    if not data.startswith(b"\xff\xd8\xff") or len(data) > _PREVIEW_LIMIT:
        return 400, {"code": "bad_preview", "error": "Not a small JPEG preview."}
    try:
        from PIL import Image

        with Image.open(io.BytesIO(data)) as image:
            if image.format != "JPEG" or max(image.size) > 1024:
                return 400, {"code": "bad_preview", "error": "Not a small JPEG preview."}
            image.verify()
    except ImportError:
        pass
    except Exception:
        return 400, {"code": "bad_preview", "error": "Not a small JPEG preview."}
    try:
        kept = library().set_thumb(str(params.get("id") or ""), data)
    except (LibraryError, OSError) as error:
        return _media_refused(error if isinstance(error, LibraryError) else LibraryError("failed"))
    return 200, {"kept": kept}


def _media_favorite(params, *, service, device, **_kw):
    """Stars items (or takes the stars away) so the person finds them quickly. Up to 200 at once."""
    from core.media_library.store import LibraryError, library

    ids = params.get("ids")
    if not isinstance(ids, list) or not ids or len(ids) > 200 or not all(isinstance(i, str) for i in ids):
        return 400, {"code": "bad_favorite", "error": "Choose up to 200 items."}
    on = params.get("on") is True
    lib = library()
    changed, missing = 0, 0
    for item_id in dict.fromkeys(ids):
        try:
            changed += 1 if lib.set_favorite(item_id, on) else 0
        except LibraryError:
            missing += 1
        except OSError:
            return _media_refused(LibraryError("failed"))
    return 200, {"changed": changed, "missing": missing, "on": on}


_ACTION_HANDLERS.update({"media.list": _media_list, "media.thumb": _media_thumb, "media.read": _media_read,
                         "media.exported": _media_exported, "media.set_thumb": _media_set_thumb,
                         "media.favorite": _media_favorite})

_ACTION_HANDLERS.update({"capture.begin": _capture_action("begin"), "capture.chunk": _capture_action("chunk"),
                         "capture.finish": _capture_action("finish"), "capture.removed": _capture_removed})


def _devices_payload(service: MobileCompanionService) -> dict[str, Any]:
    devices = [_public_device(rec) for rec in service.store.devices().values()]
    devices.sort(key=lambda d: str(d.get("paired_at") or ""))
    return {
        "ok": True,
        "devices": devices,
        "active_count": service.store.active_device_count(),
        "max_devices": max_devices(),
        "relay_enabled": relay_enabled(),
    }


def handle_desktop_revoke(body: dict[str, Any], service: MobileCompanionService):
    store = service.store
    if bool(body.get("all")):
        revoked = []
        for rec in store.devices().values():
            if rec.get("status") == "active":
                revoked.append(revoke_device(service, str(rec["device_id"]), reason=str(body.get("reason") or "panic")))
        return _json(200, {"ok": True, "revoked": [r["device_id"] for r in revoked if r], "devices": _devices_payload(service)["devices"]})
    device_id = str(body.get("device_id") or "").strip()
    if not device_id:
        return _err(400, "invalid_request", "device_id (or all: true) is required")
    rec = revoke_device(service, device_id, reason=str(body.get("reason") or ""))
    if rec is None:
        return _err(404, "device_unknown", "no such device")
    return _json(200, {"ok": True, "device": _public_device(rec), "devices": _devices_payload(service)["devices"]})


def revoke_device(service: MobileCompanionService, device_id: str, *, reason: str = "") -> Optional[dict[str, Any]]:
    store = service.store
    previous = store.device(device_id) or {}
    grant = previous.get("grant") or {}
    if grant.get("grant_id"):
        service.registry.revoke(str(grant["grant_id"]), reason=reason or "device revoked")
    rec = store.mark_device(
        device_id,
        status="revoked",
        revoked_at=service.utcnow().isoformat(),
        revoke_reason=reason or "revoked by operator",
    )
    if rec is not None:
        store.append_receipt("device.revoked", device_id=device_id, detail={"reason": reason or "revoked by operator"})
        with contextlib.suppress(Exception):
            from core.mobile_companion.outgoing_files import forget_device

            forget_device(device_id)
        if previous.get("status") == "active" and previous.get("sealed_protocol"):
            from core.mobile_companion.device_notices import record as record_notice
            record_notice(service, device_id, "device_revoked")
    return rec


# ---------------------------------------------------------------------------
# Route entrypoints (the seam service.py delegates to)
# ---------------------------------------------------------------------------

_PAIRING_PAGE_TEMPLATE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VOOL · Pair your phone</title>
<style>
  /* Filled with str.replace (not str.format), so braces are single. Colours follow the app palette. */
  :root { color-scheme: dark; }
  body { margin: 0; background: #141416; color: #e6e2dc; font: 15px/1.5 -apple-system, "Inter", system-ui, "Segoe UI", Roboto, sans-serif;
         display: flex; justify-content: center; padding: 48px 16px; }
  .card { background: #1b1b1e; border: 1px solid #39393f; border-radius: 14px; padding: 28px; max-width: 420px; width: 100%; box-sizing: border-box; }
  h1 { font-size: 20px; margin: 0 0 6px; }
  .lead { color: #aaa5a0; font-size: 14px; margin: 0 0 18px; }
  #qr { background: #fff; padding: 16px; border-radius: 10px; width: fit-content; margin: 0 auto 14px; position: relative; }
  /* The VOOL mark sits in the middle. The code is made with the highest error correction (H, up to
     30% may be covered) and the mark covers about 5% of it, so phones still read it. */
  #qr .mark { position: absolute; left: 50%; top: 50%; width: 22%; aspect-ratio: 1; transform: translate(-50%, -50%);
              background: #fff; padding: 3px; border-radius: 10px; box-sizing: border-box; }
  #qr .mark img { display: block; width: 100%; height: 100%; border-radius: 8px; }
  .hello { font-size: 14px; margin: 0 0 4px; }
  details.say summary { cursor: pointer; }
  details.say code { display: block; margin-top: 6px; overflow-wrap: anywhere; word-break: break-all; }
  #qr table { border-collapse: collapse; }
  #qr td { width: 4px; height: 4px; }
  .code { font-size: 30px; letter-spacing: 8px; font-family: ui-monospace, Menlo, monospace; text-align: center; margin: 10px 0 4px; }
  .meta { color: #aaa5a0; font-size: 13px; text-align: center; }
  .gone #qr, .gone .code { opacity: .25; filter: grayscale(1); }
  .expired { display: none; text-align: center; margin-top: 16px; }
  .gone .expired { display: block; }
  .missing #qr, .missing .code, .missing .lead, .missing .hello, .missing > .say { display: none; }
  button { font: inherit; background: #c3b8a8; color: #171513; border: 0; border-radius: 8px; padding: 9px 16px; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .say { color: #aaa5a0; font-size: 13px; margin-top: 8px; }
  .say code { display: block; overflow-wrap: anywhere; word-break: break-all; font-size: 12px; line-height: 1.5; }
  .back { text-align: center; margin: 18px 0 0; font-size: 13px; }
  .back a { color: #aaa5a0; }
</style>
</head>
<body>
<div class="card" id="card">
  <h1>Pair your phone</h1>
  <p class="hello">Welcome! In a moment your VOOL comes with you, wherever you go.</p>
  <p class="lead">Scan this with VOOL on your phone, or type the code into it. It works once.</p>
  <div id="qr" aria-label="Pairing code as a QR image" role="img"></div>
  <div class="code" aria-label="Pairing code">__CODE__</div>
  <div class="meta" id="exp" role="status" aria-live="polite"></div>
  <p class="say">This computer's check code is <b>__SHORT_FP__</b>. If your phone shows a check code while pairing, it should be the same.</p>
  <details class="say"><summary>Show the full check code</summary><code>__FULL_FP__</code></details>
  <div class="expired">
    <p id="goneText">This code expired.</p>
    <button type="button" id="again">Make a new code</button>
    <div class="say" id="againSay" role="status" aria-live="polite"></div>
  </div>
  <p class="back"><a href="/settings#phone" id="back">Back to Settings</a></p>
</div>
<script>
(function () {
  var payload = __PAYLOAD__;
  var card = document.getElementById("card"), exp = document.getElementById("exp");
  function gone(text) {
    card.classList.add("gone");
    exp.textContent = "";
    document.getElementById("goneText").textContent = text;
  }
  function tick() {
    var left = Math.max(0, Math.round(payload.exp - Date.now() / 1000));
    if (left <= 0) { gone("This code expired."); return false; }
    var m = Math.floor(left / 60), s = left % 60;
    exp.textContent = "Expires in " + m + ":" + (s < 10 ? "0" : "") + s;
    return true;
  }
  function paired(deviceId) {
    // The phone is in: hand over to its three-choice setup in Settings on this computer.
    clearInterval(watch);
    card.innerHTML = "";
    var h = document.createElement("h1"); h.textContent = "Phone connected";
    var p = document.createElement("p"); p.className = "lead"; p.textContent = "Next, choose what your phone may do.";
    var go = document.createElement("button"); go.type = "button"; go.textContent = "Choose";
    var next = "/settings?phone_setup=" + encodeURIComponent(deviceId) + "#phone";
    go.addEventListener("click", function () { window.location.href = next; });
    card.append(h, p, go);
    setTimeout(function () { window.location.href = next; }, 1500);
  }
  var watch = null;
  if (payload.status === "missing") {
    card.classList.add("missing");
    gone("This pairing code has expired or was already used. Make a new one.");
  } else if (payload.status && payload.status !== "waiting") {
    gone("This code was already used or closed.");
  } else if (tick()) {
    var timer = setInterval(function () { if (!tick()) clearInterval(timer); }, 1000);
    watch = setInterval(function () {
      fetch("/api/mobile/pairing/status?pairing_id=" + encodeURIComponent(payload.pid))
        .then(function (r) { return r.json(); })
        .then(function (d) { if (d && d.status === "claimed" && d.device_id) paired(d.device_id); })
        .catch(function () {});
    }, 2000);
  }
  document.getElementById("again").addEventListener("click", function () {
    var btn = this, say = document.getElementById("againSay");
    btn.disabled = true; say.textContent = "";
    fetch("/api/mobile/pairing/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (res.ok && res.d && res.d.pairing_page) { window.location.href = res.d.pairing_page; return; }
        btn.disabled = false;
        say.textContent = "Couldn't make a new code" + (res.d && res.d.code === "pairing_rate_limited" ? ": too many tries. Wait a minute, then try again." : ". Please try again.");
      })
      .catch(function () { btn.disabled = false; say.textContent = "VOOL isn't answering right now. Check that it is running, then try again."; });
  });
  if (payload.status === "missing") return;
  var uri = "vool-pair://" + (payload.companion_host || window.location.host)
    + "?fp=" + payload.fp + "&pid=" + payload.pid
    + "&code=" + payload.code + "&exp=" + payload.exp
    + (/^[a-z2-7]{56}[.]onion$/.test(payload.away || "") ? "&away=" + payload.away : "")
    + (payload.compat || "");
  var qr = qrcode(0, "H");
  qr.addData(uri);
  qr.make();
  var box = document.getElementById("qr");
  box.innerHTML = qr.createTableTag(4, 8);
  var logo = "__VOOL_LOGO_URI__";
  if (logo) {
    var mark = document.createElement("span"); mark.className = "mark";
    var img = document.createElement("img"); img.src = logo; img.alt = "";
    mark.appendChild(img); box.appendChild(mark);
  }
})();
</script>
</body>
</html>
"""


def _html_pairing_page(payload: dict[str, Any], *, status: int = 200):
    from core.web.api.service import ApiResponse

    html = _PAIRING_PAGE_TEMPLATE.replace("__SHORT_FP__", str(payload.get("short_fp") or ""))
    html = html.replace("__CODE__", str(payload.get("code") or ""))
    html = html.replace("__FULL_FP__", str(payload.get("fp") or ""))
    html = html.replace("__PAYLOAD__", json.dumps(payload))
    logo = Path(__file__).resolve().parents[2] / "assets" / "vool-logo-dark.png"
    logo_uri = ("data:image/png;base64," + base64.b64encode(logo.read_bytes()).decode("ascii")) if logo.is_file() else ""
    html = html.replace("__VOOL_LOGO_URI__", logo_uri)
    vendor = (Path(__file__).resolve().parent / "mobile_vendor/qrcode.js").read_text(encoding="utf-8")
    # Inline the vendored renderer before the page logic (one file, no CDN).
    marker = "<script>"
    html = html.replace(marker, marker + chr(10) + vendor, 1)
    return ApiResponse(status, content_type="text/html; charset=utf-8", body=html.encode("utf-8"))


MOBILE_PATH_PREFIX = "/api/mobile/"


def handle_mobile_companion_get(path: str, query: dict[str, list[str]], *, runtime, model_name: str, client_host: str = "", headers=None):
    """GET routes under /api/mobile/. Returns None when the path is not ours."""
    if not path.startswith(MOBILE_PATH_PREFIX):
        return None
    service = mobile_companion_service()
    store = service.store

    def _q(name: str) -> str:
        return str((query.get(name) or [""])[0] or "").strip()

    if path == "/api/mobile/settings":
        if not is_loopback_host(client_host):
            return _err(403, "owner_local_required")
        from core.mobile_companion.listener import listener_for
        from core.mobile_companion.notifications import PRESETS
        from core.mobile_companion.notifications import defaults as notification_defaults
        from core.wallet import chains, limits
        from core.wallet.status import wallet_status

        status = wallet_status()
        accounts = status.get("accounts", [])
        for account in accounts:
            spec = chains.resolve_network(account["network"])
            account.update(display_network=spec.display_name, native_asset=chains.native_asset(spec.network).symbol)
        return _json(200, {"ok": True, **listener_for(runtime).snapshot(), "devices": _devices_payload(service)["devices"],
                           "frozen": limits.is_frozen(), "wallet_accounts": accounts,
                           # Settings keeps phone money controls out of sight while Crypto is off.
                           "crypto_enabled": bool(status.get("enabled")),
                           "notification_presets": {name: notification_defaults(name) for name in sorted(PRESETS)}})

    if path == "/api/mobile/devices":
        if not is_loopback_host(client_host):
            return _err(403, "owner_local_required", "device management is desktop-only")
        return _json(200, _devices_payload(service))

    if path == "/api/mobile/pairing/status":
        if not is_loopback_host(client_host):
            return _err(403, "owner_local_required", "pairing is observed from the desktop")
        pairing_id = _q("pairing_id")
        session = store.pairing(pairing_id) if pairing_id else None
        if session is None:
            return _err(404, "pairing_unknown", "no such pairing session")
        status = str(session.get("status") or "waiting")
        if status == "waiting" and float(session.get("expires_at_epoch") or 0) <= _now():
            status = "expired"
        return _json(200, {"ok": True, "pairing_id": pairing_id, "status": status,
                           "device_id": session.get("device_id") or "",
                           "device_name": (store.device(str(session.get("device_id") or "")) or {}).get("name", "")})

    if path == "/api/mobile/pairing/challenge":
        # Pre-claim leaf for the phone: everything needed to construct the
        # proof-of-possession payload (server-held values, never client-
        # supplied) plus the desktop identity to pin. The pairing id itself
        # is the unguessable gate.
        pairing_id = _q("pairing_id")
        session = store.pairing(pairing_id) if pairing_id else None
        if session is None:
            return _err(404, "pairing_unknown", "no such pairing session")
        if session.get("status") == "claimed":
            return _err(409, "pairing_used", "this pairing code was already used")
        if float(session.get("expires_at_epoch") or 0) <= _now():
            return _err(410, "pairing_expired", "pairing code expired; start a new pairing on the desktop")
        return _json(200, {
            "ok": True,
            "pairing_id": pairing_id,
            "challenge": str(session.get("challenge") or ""),
            "expires_at_epoch": int(float(session.get("expires_at_epoch") or 0)),
            "desktop_fingerprint": service.desktop_fingerprint(),
            "desktop_public_key": device_identity.public_hex(service.authority_key()),
        })

    if path == "/api/mobile/pairing/page":
        # The DESKTOP pairing surface: renders the actual QR image for this
        # pairing (vendored qrcode-generator, client-side), plus the manual
        # fallback fields. Owner-local, like every pairing surface.
        if not is_loopback_host(client_host):
            return _err(403, "owner_local_required", "the pairing page is desktop-only")
        pairing_id = _q("pairing_id")
        session = store.pairing(pairing_id) if pairing_id else None
        if session is None:
            # A bookmarked or old pairing link is opened in a browser, so it gets the page in its
            # expired state with "Make a new code", not a JSON error painted as text.
            return _html_pairing_page({
                "pid": "", "code": "", "fp": service.desktop_fingerprint(),
                "short_fp": service.desktop_short_fingerprint(), "exp": 0, "status": "missing",
                "companion_host": "",
            }, status=404)
        payload = {
            "pid": pairing_id,
            "code": str(session.get("code") or ""),
            "fp": service.desktop_fingerprint(),
            "short_fp": service.desktop_short_fingerprint(),
            "exp": int(float(session.get("expires_at_epoch") or 0)),
            "status": str(session.get("status") or "waiting"),
            "companion_host": str(session.get("companion_host") or ""),
            "away": "",
            "compat": _compat.qr_params(),
        }
        # The code drawn on this page carries the away address too, as the one from pairing/start does.
        from core.mobile_companion.listener import listener_for

        away = listener_for(runtime).away
        if away is not None and re.fullmatch(r"[a-z2-7]{56}\.onion", away.host or ""):
            payload["away"] = away.host
        return _html_pairing_page(payload)

    if path == "/api/mobile/receipts":
        if not is_loopback_host(client_host):
            return _err(403, "owner_local_required", "receipts are desktop-only")
        from core.wallet import caller_binding

        # Flushing is a write. A foreign browser cannot turn rejected LAN
        # traffic into one state rewrite per request through this read door.
        # Legacy in-process reads keep their read-only contract without a flush.
        if headers is not None:
            if caller_binding.refusal_reason(headers):
                return _err(403, "owner_caller_required")
            service.ingress.flush()
        after = _clamp_int(_q("after"), default=0, lo=0, hi=2**62)
        limit = _clamp_int(_q("limit"), default=200, lo=1, hi=1000)
        rows, head, verified = store.receipts(after_seq=after, limit=limit)
        return _json(200, {"ok": True, "receipts": rows, "chain_head": head, "chain_verified": verified})

    if path == "/api/mobile/info":
        # Unauthenticated capability leaf: what the companion offers and which
        # desktop it is talking to. No chat, device or model data.
        return _json(200, {
            "ok": True,
            "product": "vool-mobile-companion",
            "actions": sorted(COMPANION_ACTIONS),
            "desktop_fingerprint": service.desktop_fingerprint(),
            "desktop_short_fingerprint": service.desktop_short_fingerprint(),
            "relay_enabled": relay_enabled(),
            "pairing_ttl_seconds": pairing_ttl_seconds(),
        })

    return _err(404, "not_found", "unknown mobile companion route")


def handle_mobile_companion_post(
    path: str,
    body: dict[str, Any],
    headers: dict[str, Any],
    *,
    runtime,
    model_name: str,
    client_host: str = "",
    workspace_root_provider=None,
):
    """POST routes under /api/mobile/. Returns None when the path is not ours."""
    if not path.startswith(MOBILE_PATH_PREFIX):
        return None
    service = mobile_companion_service()

    if path == "/api/mobile/settings":
        if not is_loopback_host(client_host):
            return _err(403, "owner_local_required")
        from core.wallet import caller_binding

        if caller_binding.refusal_reason(headers):
            code = "wallet_caller_refused" if headers is None else "owner_caller_required"
            service.ingress.refused("security.settings_caller_refused", reason=code)
            return _err(403, code)
        if body.get("operation") in {"bot_connect", "bot_disconnect", "bot_notifications", "bot_allow", "bot_not_me"}:
            from core.mobile_companion.bot_runtime import ConnectRefused, answer_candidate, connect, disconnect
            from core.wallet import caller_binding
            if caller_binding.refusal_reason(headers):
                return _err(403, "owner_caller_required")
            try:
                if body["operation"] == "bot_connect":
                    result = connect(runtime, str(body.get("platform") or ""), body.get("token"),
                                     channel_link=str(body.get("channel_link") or ""))
                elif body["operation"] == "bot_disconnect":
                    result = disconnect(runtime, str(body.get("platform") or ""))
                elif body["operation"] in {"bot_allow", "bot_not_me"}:
                    result = answer_candidate(runtime, str(body.get("platform") or ""), body["operation"] == "bot_allow")
                else:
                    from core.mobile_companion.notifications import preferences_set
                    device = service.store.device(str(body.get("device_id") or "")) or {}
                    if device.get("kind") != "bot" or device.get("status") != "active":
                        raise ValueError("This chat app is disconnected.")
                    code, result = preferences_set(body.get("preferences") or {}, service=service, device=device)
                    return _json(code, {"ok": code == 200, **result})
            except ConnectRefused as refused:
                # Its own reason: a fixed sentence for the person, never what they typed.
                return _err(400, "chat_app_unavailable", str(refused))
            except (ValueError, OSError):
                return _err(400, "chat_app_unavailable", "Could not connect this chat app. Check its connection details on your computer.")
            return _json(200, {"ok": True, **result})
        if body.get("operation") == "relay":
            import re

            from core.credential_store import store_credential
            from core.mobile_companion.listener import listener_for
            from core.mobile_companion.relay import validate
            from core.wallet import caller_binding

            if caller_binding.refusal_reason(headers):
                return _err(403, "owner_caller_required")
            try:
                endpoint, room = str(body.get("endpoint") or ""), str(body.get("room") or "")
                validate(endpoint, room)
                token = str(body.get("token") or "")
                if token:
                    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token):
                        raise ValueError("Use the PC connection token from your relay.")
                    store_credential("mobile.relay.token", token, label="Phone relay")
                result = listener_for(runtime).configure(enabled=True, mode="relay", relay_endpoint=endpoint, relay_room=room)
            except (ValueError, OSError):
                return _err(400, "relay_unavailable", "Could not enable this relay. Check its address and connection details.")
            service.store.append_receipt("relay.enabled", detail={"mode": "outbound_sealed"})
            return _json(200, {"ok": True, **result})
        if body.get("operation") in {"freeze", "unfreeze"}:
            from core.wallet import limits
            from core.wallet.errors import WalletFault
            from core.wallet_spend_policy_store import set_frozen_mirrored

            try:
                if body["operation"] == "freeze":
                    mirrored = _freeze_payments()
                else:
                    set_frozen_mirrored(False, require_pin=True,
                                        wallet_id=str(body.get("wallet_id") or ""),
                                        credential=str(body.get("credential") or ""))
            except WalletFault as exc:
                service.store.append_receipt("payments.freeze_change_refused",
                                             detail={"operation": body["operation"], "reason": exc.code})
                # Wording only: the wallet's decision above is untouched. Its bare code
                # ("wallet_approval_rejected") was what the person read on the page.
                said = exc.user_message or (
                    "Payments could not be frozen. Try again."
                    if body["operation"] == "freeze"
                    else "Payments stay frozen. That wallet PIN or password was not accepted."
                    if str(body.get("wallet_id") or "")
                    else "Payments stay frozen. Unfreezing needs your wallet PIN or password, "
                    "and no wallet is set up on this computer yet."
                )
                return _err(403, exc.code, said)
            service.store.append_receipt("payments.freeze_changed", detail={"frozen": limits.is_frozen(), "via": "computer",
                **({"legacy_mirror": "not_updated"} if body["operation"] == "freeze" and not mirrored else {})})
            return _json(200, {"ok": True, "frozen": limits.is_frozen()})
        if body.get("operation") == "prepare_folders":
            # Run while the owner is at the computer, right after setup: the first look into each
            # folder is when macOS asks whether VOOL may use it, so the phone never waits on that.
            device = service.store.device(str(body.get("device_id") or "")) or {}
            if device.get("status") != "active":
                return _err(400, "phone_rules_refused", "This phone is no longer paired.")
            return _json(200, {"ok": True, "folders": prepare_phone_folders(device)})
        if body.get("operation") == "device_rules":
            from core.mobile_companion.policy import update
            from core.wallet.errors import WalletFault

            try:
                with service.dispatch_lock:
                    result = update(service, {**body, "_headers": headers})
            except ValueError as exc:
                return _err(400, "phone_rules_refused", str(exc))
            except WalletFault as exc:
                return _err(403, exc.code, exc.user_message)
            return _json(200, {"ok": True, **result})
        from core.mobile_companion.listener import listener_for

        try:
            result = listener_for(runtime).configure(enabled=body.get("enabled"),
                address=str(body.get("address") or ""), port=body.get("port", 0), away=body.get("away") is True)
        except (ValueError, OSError):
            return _err(400, "phone_network_unavailable", "Choose an available home or private-network address.")
        service.store.append_receipt("listener.changed", detail={"enabled": result["enabled"]})
        return _json(200, {"ok": True, **result})
    if path in {"/api/mobile/devices/revoke", "/api/mobile/devices"}:
        from core.wallet import caller_binding

        # Same owner binding as Settings: a page on another localhost port is not the owner.
        # (Pairing start keeps its loopback check: its QR uses the Host header, and a
        # cross-origin page cannot read the code it would create.)
        if is_loopback_host(client_host) and caller_binding.refusal_reason(headers):
            code = "wallet_caller_refused" if headers is None else "owner_caller_required"
            service.ingress.refused("security.settings_caller_refused", reason=code)
            return _err(403, code)
    if path == "/api/mobile/pairing/start":
        from core.mobile_companion.listener import listener_for

        listener = listener_for(runtime)
        companion_host = ""
        if listener.server is not None:
            address, port = listener.server.server_address
            companion_host = f"{address}:{port}"
        away_host = listener.away.host if listener.away is not None else ""
        return start_pairing(body, headers, service, client_host, companion_host=companion_host, away_host=away_host)
    if path == "/api/mobile/pairing/claim":
        return claim_pairing(body, headers, service, client_host)
    if path == "/api/mobile/companion":
        if workspace_root_provider is None:
            from core.web.api.runtime import default_workspace_root

            workspace_root_provider = default_workspace_root
        return dispatch_companion(
            body, headers,
            runtime=runtime,
            model_name=model_name,
            client_host=client_host,
            workspace_root_provider=workspace_root_provider,
            service=service,
        )
    if path in {"/api/mobile/devices/revoke", "/api/mobile/devices"}:
        if not is_loopback_host(client_host):
            return _err(403, "owner_local_required", "device management is desktop-only")
        return handle_desktop_revoke(body, service)
    return _err(404, "not_found", "unknown mobile companion route")
