"""Kalshi bets under the money rule: limits, the owner's approval or standing permission, receipts.

Nothing here lets a model, a skill or an agent move money on its own:

* **Betting is off until the owner sets limits** (most per bet, most per day, in US cents) in
  Settings. A bet over either limit is refused before anything is sent; the limits apply to every
  bet, whoever asked for it.
* **Every bet is either approved by the owner** (the exact bet, shown on a card in Settings, with a
  per-bet hash that only the owner-local page sees) **or covered by a standing permission** the
  owner gave in Settings: who it covers (VOOL in chat, or one named skill), its own per-bet and
  per-day limits (never above the global ones) and an end date. The owner revokes it at any time.
  A skill's text, a tool argument or a model's words never create or widen a permission.
* **Each bet is sent once, all or nothing.** The order is a Kalshi limit order with
  ``buy_max_cost`` set to the bet's ceiling (price × contracts + the most the fee can be), which
  Kalshi fills completely and immediately or not at all, so no order is left resting and the
  exchange itself refuses to spend more than the ceiling. ``client_order_id`` is the bet's id.
* **A lost answer is never re-sent.** A timeout or server error after sending marks the bet
  ``unknown`` and it counts against the limits until the owner checks Kalshi.
* **Every bet is a receipt**: what, for whom it was asked, whose approval or permission covered
  it, the ceiling, and what Kalshi answered (order id, contracts filled, cost and fees).

Only buying is offered. Selling or cancelling stays on Kalshi itself.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import secrets
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager, suppress
from typing import Any
from urllib.parse import quote

from core.runtime_paths import data_path

_FILE = "prediction_bets.json"
PENDING_TTL_S = 3600
MAX_PENDING = 20
REMOTE = "remote"
DAY_S = 24 * 3600
MAX_PERMISSION_DAYS = 90
MAX_LIMIT_CENTS = 1_000_000  # $10,000: a typo guard on what the Settings page accepts
TAKER_FEE_RATE = 0.07  # Kalshi fee schedule: ceil(0.07 x C x P x (1-P)); the ceiling assumes multiplier 1
LOCK_WAIT_S = 10.0
_TICKER_RE = re.compile(r"[A-Z0-9][A-Z0-9._-]{1,79}")
_SKILL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}")
_COUNTED = ("sending", "placed", "unknown")
_lock = threading.RLock()
_depth = threading.local()


class BetError(Exception):
    """A refused step: ``state`` is the reason the app words; nothing was sent."""

    def __init__(self, state: str, **facts: Any):
        super().__init__(state)
        self.state, self.facts = state, facts


# --------------------------------------------------------------------------- store


@contextmanager
def _state_lock():
    from core.cross_process_lock import LockUnavailable, PublicationLock

    with _lock:
        if getattr(_depth, "held", False):
            yield
            return
        deadline = time.monotonic() + LOCK_WAIT_S
        while True:
            held = PublicationLock(data_path(_FILE).with_suffix(".lock"))
            try:
                held.__enter__()
                break
            except LockUnavailable:
                if time.monotonic() >= deadline:
                    raise BetError("busy") from None
                time.sleep(0.02)
        _depth.held = True
        try:
            yield
        finally:
            _depth.held = False
            held.__exit__(None, None, None)


def _load() -> dict[str, Any]:
    path = data_path(_FILE)
    if not path.exists():
        return {"limits": {"per_bet_cents": 0, "daily_cents": 0}, "permissions": {}, "bets": {}}
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise BetError("store_unreadable") from None
    if not isinstance(state, dict) or not all(isinstance(state.get(k), dict) for k in ("limits", "permissions", "bets")):
        raise BetError("store_unreadable")
    return state


def _save(state: dict[str, Any]) -> None:
    """Atomic, owner-readable only, and on disk before returning: a ``sending`` mark must survive a
    crash so a bet that may have been sent is never sent again."""
    path = data_path(_FILE)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".prediction_bets.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(state, output, sort_keys=True, indent=1)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(name, 0o600)
        os.replace(name, path)
    except BaseException:
        with suppress(OSError):
            os.unlink(name)
        raise


# --------------------------------------------------------------------------- money arithmetic


def fee_ceiling_cents(count: int, price_cents: int) -> int:
    """The most Kalshi's taker fee can be for this fill, rounded up to a cent."""
    p = price_cents / 100.0
    return math.ceil(TAKER_FEE_RATE * count * p * (1 - p) * 100 - 1e-9)


def _spent(state: dict[str, Any], now: float, *, permission_id: str = "") -> int:
    """Cents committed in the last 24 hours: bets placed, being sent, or with an unknown outcome."""
    total = 0
    for bet in state["bets"].values():
        if bet.get("state") not in _COUNTED or now - float(bet.get("committed_at") or 0) > DAY_S:
            continue
        if permission_id and bet.get("permission_id") != permission_id:
            continue
        actual = bet.get("spent_cents")
        total += int(actual) if bet.get("state") == "placed" and isinstance(actual, int) else int(bet.get("max_cents") or 0)
    return total


def _hash(bet: dict[str, Any]) -> str:
    frozen = {k: bet[k] for k in ("id", "ticker", "side", "count", "price_cents", "max_cents", "source", "nonce")}
    return hashlib.sha256(json.dumps(frozen, sort_keys=True).encode()).hexdigest()


def _public(bet: dict[str, Any]) -> dict[str, Any]:
    """What a model, a skill or a chat sees: never the approval hash or the nonce."""
    return {k: v for k, v in bet.items() if k not in {"nonce", "hash"}}


def _expire(state: dict[str, Any], now: float) -> None:
    for bet in state["bets"].values():
        if bet.get("state") == "pending" and now - float(bet.get("created_at") or 0) > PENDING_TTL_S:
            bet["state"], bet["updated_at"] = "expired", now


# --------------------------------------------------------------------------- limits and permissions


def _cents(value: object, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0 or value > MAX_LIMIT_CENTS / 100:
        raise BetError("bad_amount", field=field)
    return round(float(value) * 100)


def set_limits(per_bet_usd: object, daily_usd: object) -> dict[str, Any]:
    """The owner's limits. 0 turns betting off. A permission above a new lower limit is clipped by it."""
    per_bet, daily = _cents(per_bet_usd, "per_bet"), _cents(daily_usd, "daily")
    if per_bet > daily:
        raise BetError("per_bet_over_daily")
    with _state_lock():
        state = _load()
        state["limits"] = {"per_bet_cents": per_bet, "daily_cents": daily, "updated_at": time.time()}
        _save(state)
    return overview()


def _who(value: object) -> str:
    if value == "assistant":
        return "assistant"
    if isinstance(value, str) and value.startswith("skill:") and _SKILL_RE.fullmatch(value[6:].strip()):
        return "skill:" + value[6:].strip()
    raise BetError("bad_who")


def grant(who: object, per_bet_usd: object, daily_usd: object, days: object) -> dict[str, Any]:
    """A standing permission (auto-bet): bets ``who`` asks for inside these limits are placed
    without a card, until ``days`` pass or the owner revokes it. Owner-local Settings only."""
    who = _who(who)
    per_bet, daily = _cents(per_bet_usd, "per_bet"), _cents(daily_usd, "daily")
    if isinstance(days, bool) or not isinstance(days, int) or not 1 <= days <= MAX_PERMISSION_DAYS:
        raise BetError("bad_days")
    if per_bet <= 0 or daily <= 0 or per_bet > daily:
        raise BetError("per_bet_over_daily")
    now = time.time()
    with _state_lock():
        state = _load()
        limits = state["limits"]
        if per_bet > int(limits.get("per_bet_cents") or 0) or daily > int(limits.get("daily_cents") or 0):
            raise BetError("over_limits", per_bet_cents=limits.get("per_bet_cents"), daily_cents=limits.get("daily_cents"))
        for old in state["permissions"].values():  # one live permission per who: the new one replaces it
            if old.get("who") == who and not old.get("revoked_at"):
                old["revoked_at"] = now
        pid = "perm_" + secrets.token_hex(8)
        state["permissions"][pid] = {"id": pid, "who": who, "per_bet_cents": per_bet, "daily_cents": daily,
                                     "created_at": now, "expires_at": now + days * DAY_S, "revoked_at": None}
        _save(state)
    return overview()


def revoke(permission_id: object) -> dict[str, Any]:
    with _state_lock():
        state = _load()
        row = state["permissions"].get(permission_id) if isinstance(permission_id, str) else None
        if row is None:
            raise BetError("not_found")
        row["revoked_at"] = row.get("revoked_at") or time.time()
        _save(state)
    return overview()


def _live_permission(state: dict[str, Any], source: str, now: float) -> dict[str, Any] | None:
    for row in state["permissions"].values():
        if row.get("who") == source and not row.get("revoked_at") and float(row.get("expires_at") or 0) > now:
            return row
    return None


# --------------------------------------------------------------------------- the market


def _market(ticker: str) -> dict[str, Any]:
    from core.prediction_markets_setup import MarketSetupError, kalshi_public

    try:
        data = kalshi_public(f"/trade-api/v2/markets/{quote(ticker, safe='')}")
    except MarketSetupError as exc:
        if exc.http_status == 404:
            raise BetError("no_such_market", ticker=ticker) from None
        raise BetError(exc.state) from None
    market = data.get("market") if isinstance(data, dict) else None
    if not isinstance(market, dict) or market.get("ticker") != ticker:
        raise BetError("unexpected_schema")
    return market


def _dollars_to_cents(value: object) -> int | None:
    try:
        cents = round(float(str(value)) * 100)
    except (TypeError, ValueError):
        return None
    return cents if 1 <= cents <= 99 else None


def market_view(market: dict[str, Any]) -> dict[str, Any]:
    """The plain facts a card or a chat answer needs about one market."""
    def price(name: str) -> int | None:
        return _dollars_to_cents(market.get(f"{name}_dollars"))

    return {
        "ticker": market.get("ticker"), "event_ticker": market.get("event_ticker"),
        "title": str(market.get("title") or market.get("yes_sub_title") or market.get("ticker") or "")[:200],
        "yes_means": str(market.get("yes_sub_title") or "")[:200], "no_means": str(market.get("no_sub_title") or "")[:200],
        "status": market.get("status"), "close_time": market.get("close_time"),
        "yes_ask_cents": price("yes_ask"), "no_ask_cents": price("no_ask"),
        "yes_bid_cents": price("yes_bid"), "no_bid_cents": price("no_bid"),
        "rules": str(market.get("rules_primary") or "")[:600],
    }


# --------------------------------------------------------------------------- proposing


def propose(*, source: str, ticker: object, side: object, count: object = None, amount_usd: object = None,
            price_cents: object = None, reason: object = "") -> dict[str, Any]:
    """Ask for one bet. Placed at once when a live permission for ``source`` covers it; otherwise
    waits for the owner's approval in Settings. Refused (nothing saved) when outside the limits."""
    from core.prediction_markets_setup import saved_kalshi

    if saved_kalshi() is None:
        raise BetError("not_connected")
    # "remote": a turn not made by the owner on this computer. No permission can name it, so such a
    # bet always waits for the owner's approval.
    source = REMOTE if source == REMOTE else _who(source)
    if not isinstance(ticker, str) or not _TICKER_RE.fullmatch(ticker.strip().upper()):
        raise BetError("bad_ticker")
    ticker = ticker.strip().upper()
    if side not in ("yes", "no"):
        raise BetError("bad_side")
    with _state_lock():
        limits = _load()["limits"]
    if int(limits.get("per_bet_cents") or 0) <= 0:
        raise BetError("betting_off")
    market = _market(ticker)
    view = market_view(market)
    if view["status"] not in ("active", "open"):
        raise BetError("market_closed", ticker=ticker)
    ask = view[f"{side}_ask_cents"]
    if price_cents is None:
        if ask is None:
            raise BetError("no_price", ticker=ticker)
        price = ask
    elif isinstance(price_cents, int) and not isinstance(price_cents, bool) and 1 <= price_cents <= 99:
        price = price_cents
    else:
        raise BetError("bad_price")
    if count is not None:
        if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= 100_000:
            raise BetError("bad_count")
        contracts = count
    elif amount_usd is not None:
        budget = _cents(amount_usd, "amount")
        unit = price + fee_ceiling_cents(1, price)
        contracts = budget // unit if unit else 0
        while contracts > 0 and contracts * price + fee_ceiling_cents(contracts, price) > budget:
            contracts -= 1
        if contracts < 1:
            raise BetError("amount_too_small", price_cents=price)
    else:
        raise BetError("bad_count")
    cost = contracts * price
    ceiling = cost + fee_ceiling_cents(contracts, price)
    now = time.time()
    with _state_lock():
        state = _load()
        _expire(state, now)
        limits = state["limits"]
        per_bet, daily = int(limits.get("per_bet_cents") or 0), int(limits.get("daily_cents") or 0)
        if ceiling > per_bet:
            raise BetError("over_per_bet", max_cents=ceiling, limit_cents=per_bet)
        left = daily - _spent(state, now)
        if ceiling > left:
            raise BetError("over_daily", max_cents=ceiling, left_cents=max(0, left))
        if sum(1 for b in state["bets"].values() if b.get("state") == "pending") >= MAX_PENDING:
            raise BetError("too_many_pending")
        bet_id = str(uuid.uuid4())
        bet = {"id": bet_id, "source": source, "ticker": ticker, "side": side, "count": contracts,
               "price_cents": price, "cost_cents": cost, "max_cents": ceiling, "market": view,
               "reason": str(reason or "")[:300], "created_at": now, "updated_at": now, "state": "pending",
               "nonce": secrets.token_hex(16), "permission_id": "", "approved_by": ""}
        bet["hash"] = _hash(bet)
        permission = _live_permission(state, source, now)
        if (permission and ceiling <= int(permission["per_bet_cents"])
                and ceiling <= int(permission["daily_cents"]) - _spent(state, now, permission_id=permission["id"])):
            bet.update(state="sending", committed_at=now, permission_id=permission["id"],
                       approved_by=f"permission:{permission['id']}")
        state["bets"][bet_id] = bet
        _save(state)
    if bet["state"] == "sending":
        return _send(bet_id)
    return _public(bet)


# --------------------------------------------------------------------------- the owner's decision


def approve(bet_id: object, bet_hash: object) -> dict[str, Any]:
    """The owner's approval of one exact bet (owner-local Settings only). The limits are checked
    again now: what was free when the bet was asked may have been used since."""
    now = time.time()
    with _state_lock():
        state = _load()
        _expire(state, now)
        bet = state["bets"].get(bet_id) if isinstance(bet_id, str) else None
        if bet is None:
            raise BetError("not_found")
        if bet.get("state") != "pending":
            _save(state)
            raise BetError("not_pending", bet_state=bet.get("state"))
        if not isinstance(bet_hash, str) or not secrets.compare_digest(bet_hash, bet["hash"]):
            raise BetError("not_found")
        limits = state["limits"]
        if bet["max_cents"] > int(limits.get("per_bet_cents") or 0):
            raise BetError("over_per_bet", max_cents=bet["max_cents"], limit_cents=limits.get("per_bet_cents"))
        left = int(limits.get("daily_cents") or 0) - _spent(state, now)
        if bet["max_cents"] > left:
            raise BetError("over_daily", max_cents=bet["max_cents"], left_cents=max(0, left))
        bet.update(state="sending", committed_at=now, updated_at=now, approved_by="owner")
        _save(state)
    return _send(bet_id)


def resolve(bet_id: object, outcome: object) -> dict[str, Any]:
    """The owner's answer for a bet whose outcome was lost, after looking on Kalshi: ``not_placed``
    frees its share of the limits; ``placed`` keeps it counted at its ceiling."""
    if outcome not in ("placed", "not_placed"):
        raise BetError("invalid")
    with _state_lock():
        state = _load()
        bet = state["bets"].get(bet_id) if isinstance(bet_id, str) else None
        if bet is None:
            raise BetError("not_found")
        if bet.get("state") != "unknown":
            raise BetError("not_unknown", bet_state=bet.get("state"))
        bet.update(state="placed" if outcome == "placed" else "failed", resolved_by_owner=True, updated_at=time.time())
        if outcome == "placed":
            bet["spent_cents"] = None  # counted at its ceiling: VOOL never saw the fill
        _save(state)
    return _public(bet)


def decline(bet_id: object) -> dict[str, Any]:
    with _state_lock():
        state = _load()
        bet = state["bets"].get(bet_id) if isinstance(bet_id, str) else None
        if bet is None:
            raise BetError("not_found")
        if bet.get("state") == "pending":
            bet["state"], bet["updated_at"] = "declined", time.time()
            _save(state)
    return _public(bet)


# --------------------------------------------------------------------------- sending


def _order_body(bet: dict[str, Any]) -> dict[str, Any]:
    return {"ticker": bet["ticker"], "side": bet["side"], "action": "buy", "count": bet["count"], "type": "limit",
            f"{bet['side']}_price": bet["price_cents"], "client_order_id": bet["id"], "buy_max_cost": bet["max_cents"]}


def _send(bet_id: str) -> dict[str, Any]:
    """Send one bet that is marked ``sending``. Called once per bet; never retried."""
    from core.prediction_markets_setup import MarketSetupError, kalshi_request, saved_kalshi

    with _state_lock():
        bet = dict(_load()["bets"][bet_id])
    update: dict[str, Any]
    try:
        key = saved_kalshi()
        if key is None:
            raise MarketSetupError("no_key")
        answer = kalshi_request(key, "POST", "/trade-api/v2/portfolio/orders", _order_body(bet), scope="prediction_markets.bet")
        order = answer.get("order") if isinstance(answer, dict) else None
        if not isinstance(order, dict) or not order.get("order_id"):
            update = {"state": "unknown", "error": "unexpected_schema"}
        else:
            filled = int(order.get("fill_count") or 0)
            cost = int(order.get("taker_fill_cost") or 0) + int(order.get("maker_fill_cost") or 0)
            fees = int(order.get("taker_fees") or 0) + int(order.get("maker_fees") or 0)
            update = {"order_id": str(order["order_id"])[:80], "order_status": str(order.get("status") or "")[:40],
                      "filled": filled, "fill_cost_cents": cost, "fees_cents": fees,
                      "spent_cents": cost + fees, "state": "placed" if filled > 0 else "not_filled"}
    except MarketSetupError as exc:
        # A refusal Kalshi named (4xx) was not executed; anything else may have reached Kalshi.
        definite = exc.state in {"no_key", "refused", "redirected", "unauthorized", "rate_limited", "unconfirmed"}
        update = {"state": "failed" if definite else "unknown", "error": exc.detail or exc.state}
    except Exception:
        update = {"state": "unknown", "error": "unexpected"}
    with _state_lock():
        state = _load()
        row = state["bets"][bet_id]
        row.update(update, updated_at=time.time())
        _save(state)
        return _public(row)


# --------------------------------------------------------------------------- reading


def overview(*, owner: bool = True) -> dict[str, Any]:
    """Limits, permissions and bets. ``owner`` adds each pending bet's approval hash (Settings only)."""
    now = time.time()
    with _state_lock():
        state = _load()
        _expire(state, now)
    limits = state["limits"]
    bets = sorted(state["bets"].values(), key=lambda b: -float(b.get("created_at") or 0))
    perms = [dict(p, live=not p.get("revoked_at") and float(p.get("expires_at") or 0) > now,
                  spent_today_cents=_spent(state, now, permission_id=p["id"]))
             for p in sorted(state["permissions"].values(), key=lambda p: -float(p.get("created_at") or 0))]
    return {"ok": True, "limits": {"per_bet_cents": int(limits.get("per_bet_cents") or 0),
                                   "daily_cents": int(limits.get("daily_cents") or 0)},
            "spent_today_cents": _spent(state, now), "permissions": perms[:20],
            "pending": [dict(_public(b), **({"hash": b["hash"]} if owner else {})) for b in bets if b.get("state") == "pending"],
            "recent": [_public(b) for b in bets if b.get("state") != "pending"][:30]}


def status(bet_id: object) -> dict[str, Any]:
    with _state_lock():
        state = _load()
        _expire(state, time.time())
    bet = state["bets"].get(bet_id) if isinstance(bet_id, str) else None
    if bet is None:
        raise BetError("not_found")
    return _public(bet)


# --------------------------------------------------------------------------- the Settings route

_ACTIONS = {
    "state": (frozenset(), lambda b: overview()),
    "set_limits": (frozenset({"per_bet_usd", "daily_usd"}), lambda b: set_limits(b.get("per_bet_usd"), b.get("daily_usd"))),
    "grant": (frozenset({"who", "per_bet_usd", "daily_usd", "days"}),
              lambda b: grant(b.get("who"), b.get("per_bet_usd"), b.get("daily_usd"), b.get("days"))),
    "revoke": (frozenset({"permission_id"}), lambda b: revoke(b.get("permission_id"))),
    "approve": (frozenset({"bet_id", "hash"}), lambda b: {"ok": True, "bet": approve(b.get("bet_id"), b.get("hash"))}),
    "decline": (frozenset({"bet_id"}), lambda b: {"ok": True, "bet": decline(b.get("bet_id"))}),
    "resolve": (frozenset({"bet_id", "outcome"}), lambda b: {"ok": True, "bet": resolve(b.get("bet_id"), b.get("outcome"))}),
}
FIELDS = frozenset({"action", "per_bet_usd", "daily_usd", "who", "days", "permission_id", "bet_id", "hash", "outcome"})


def handle(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """One owner action from Settings → (HTTP status, payload). There is no action that proposes a
    bet here: bets are asked for from chat or a skill, and only decided here."""
    action = body.get("action") if isinstance(body, dict) else None
    if action not in _ACTIONS:
        return 400, {"ok": False, "state": "invalid"}
    allowed, run = _ACTIONS[action]
    if set(body) - {"action"} - allowed:
        return 400, {"ok": False, "state": "invalid"}
    try:
        return 200, run(body)
    except BetError as exc:
        return 400, {"ok": False, **exc.facts, "state": exc.state}


__all__ = ["BetError", "approve", "decline", "fee_ceiling_cents", "grant", "handle", "market_view", "overview",
           "propose", "resolve", "revoke", "set_limits", "status"]
