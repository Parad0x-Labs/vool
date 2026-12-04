"""Chat-side handlers for the Kalshi tools: market reads, the user's own portfolio, and asking for a bet.

``kalshi.bet`` never moves money on the model's say-so. It hands one bet to ``core.prediction_bets``,
which refuses it outside the owner's limits, places it at once only when a standing permission the
owner gave in Settings covers whoever asked, and otherwise leaves it waiting for the owner's approval
in Settings. Who asked is decided here from the server-stamped turn, never from a tool argument: a
turn that is not the owner's own on this computer can never be covered by a permission, and a skill
counts as the asker only when the owner's message picked that skill on this turn and the skill lists
``kalshi.bet`` in its allowed tools.
"""
from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

KALSHI_INTENTS = frozenset({"kalshi.market", "kalshi.markets", "kalshi.portfolio", "kalshi.bet", "kalshi.bet.status"})
NOT_CONNECTED = "Kalshi is not connected. Connect it in Settings > Connections > Prediction markets."
_STATE_WORDS = {
    "pending": "The bet is waiting for the user's approval in Settings > Connections > Prediction markets. Nothing was sent yet.",
    "placed": "The bet was placed on the user's Kalshi account under the permission they gave.",
    "not_filled": "Kalshi did not fill the bet at that price, so nothing was spent.",
    "failed": "Kalshi refused the bet. Nothing was spent.",
    "unknown": "Kalshi's answer was lost, so it is unclear whether the bet was placed. The user should check Kalshi; it is never re-sent.",
}
_REFUSAL_WORDS = {
    "not_connected": NOT_CONNECTED,
    "betting_off": "Betting is off. The user turns it on by setting limits in Settings > Connections > Prediction markets.",
    "over_per_bet": "That bet is above the user's limit per bet. Nothing was saved or sent.",
    "over_daily": "That bet would go past the user's limit for the day. Nothing was saved or sent.",
    "market_closed": "That market is not open for trading.",
    "no_such_market": "Kalshi has no market with that ticker.",
    "no_price": "That side has no offer to buy right now; give a price in cents.",
    "amount_too_small": "That amount does not buy one contract at this price with its fee.",
    "too_many_pending": "Twenty bets are already waiting for the user's decision.",
}


def connected() -> bool:
    """Disk-index presence only: no key read while building the tool list."""
    try:
        from core.credential_store import has_credential
        from core.prediction_markets_setup import KALSHI_SLOT

        return bool(has_credential(KALSHI_SLOT))
    except Exception:
        return False


def _result(intent: str, ok: bool, status: str, message: str, **payload: Any):
    from core.runtime_execution_tools import RuntimeExecutionResult, _tool_observation

    return RuntimeExecutionResult(
        handled=True, ok=ok, status=status, response_text=message,
        details={**payload, "observation": _tool_observation(intent=intent, tool_surface="kalshi", ok=ok, status=status,
                                                             message=message, **payload)},
    )


def asker(source_context: dict[str, Any] | None) -> str:
    """Who asked for a bet on this turn, from the server-stamped turn only.

    ``remote`` unless the turn is the owner's own words on this computer (``core.turn_contract``, and
    not an agent's brief): no permission can name ``remote``, so a bet asked from a chat app, a shared
    link, an agent or a run with no turn always waits for the owner. For the owner's turn: ``skill:<name>`` when the person's
    message picked exactly one skill and it lists ``kalshi.bet``; otherwise ``assistant``.
    """
    from core.prediction_bets import REMOTE
    from core.request_trust import turn_is_owner_authored
    from core.turn_contract import PRINCIPAL_OWNER_LOCAL, TurnRequest

    request = dict(source_context or {}).get("turn_request")
    if (not isinstance(request, TurnRequest) or request.trust_principal != PRINCIPAL_OWNER_LOCAL
            or not turn_is_owner_authored(source_context)):
        return REMOTE
    text = str(request.user_text or "")
    if not text.strip():
        return "assistant"
    try:
        from core.tool_offer_assembly import skill_guidance_for

        guidance = skill_guidance_for(text, source_context=source_context)
    except Exception:
        return "assistant"
    if "kalshi.bet" not in set(guidance.allowed_tools):
        return "assistant"
    names = [str(row.get("name") or "").strip() for row in guidance.skills if isinstance(row, dict)]
    names = [n for n in names if n]
    return f"skill:{names[0]}" if len(names) == 1 else "assistant"


def run_kalshi_tool(intent: str, arguments: dict[str, Any] | None, source_context: dict[str, Any] | None = None):
    from core import prediction_bets
    from core.prediction_markets_setup import MarketSetupError, kalshi_public, kalshi_request, saved_kalshi

    args = dict(arguments or {})
    try:
        if intent == "kalshi.market":
            ticker = str(args.get("ticker") or "").strip().upper()
            view = prediction_bets.market_view(prediction_bets._market(ticker))
            return _result(intent, True, "ok", f"Kalshi market {ticker}.", market=view)
        if intent == "kalshi.markets":
            query = {"status": "open", "limit": max(1, min(50, int(args.get("limit") or 20))), "mve_filter": "exclude"}
            for name in ("event_ticker", "series_ticker"):
                if args.get(name):
                    query[name] = str(args[name]).strip().upper()[:80]
            data = kalshi_public("/trade-api/v2/markets?" + urlencode(query))
            rows = [prediction_bets.market_view(m) for m in (data.get("markets") or []) if isinstance(m, dict)]
            return _result(intent, True, "ok" if rows else "no_results", f"{len(rows)} open Kalshi markets.", markets=rows)
        if intent == "kalshi.portfolio":
            key = saved_kalshi()
            if key is None:
                return _result(intent, False, "not_connected", NOT_CONNECTED)
            balance = kalshi_request(key, "GET", "/trade-api/v2/portfolio/balance")
            positions = kalshi_request(key, "GET", "/trade-api/v2/portfolio/positions?limit=100")
            held = [{"ticker": p.get("ticker"), "position": p.get("position"), "exposure_cents": p.get("market_exposure"),
                     "realized_pnl_cents": p.get("realized_pnl")}
                    for p in (positions.get("market_positions") or []) if isinstance(p, dict) and p.get("position")]
            return _result(intent, True, "ok", "The user's Kalshi balance and open positions.",
                           cash_cents=balance.get("balance"), positions_value_cents=balance.get("portfolio_value"),
                           positions=held[:100])
        if intent == "kalshi.bet":
            bet = prediction_bets.propose(source=asker(source_context), ticker=args.get("ticker"), side=args.get("side"),
                                          count=args.get("count"), amount_usd=args.get("amount_usd"),
                                          price_cents=args.get("price_cents"), reason=args.get("reason") or "")
            state = str(bet.get("state"))
            return _result(intent, state in {"pending", "placed", "not_filled"}, state if state != "pending" else "awaiting_approval",
                           _STATE_WORDS.get(state, _STATE_WORDS["unknown"]), bet=bet)
        if intent == "kalshi.bet.status":
            bet = prediction_bets.status(args.get("bet_id"))
            return _result(intent, True, str(bet.get("state")), _STATE_WORDS.get(str(bet.get("state")), ""), bet=bet)
    except prediction_bets.BetError as exc:
        return _result(intent, False, exc.state, _REFUSAL_WORDS.get(exc.state, f"Refused: {exc.state}."))
    except MarketSetupError as exc:
        return _result(intent, False, exc.state, f"Kalshi could not be read ({exc.state}).")
    return _result(intent, False, "unknown_intent", "Unknown Kalshi tool.")


__all__ = ["KALSHI_INTENTS", "asker", "connected", "run_kalshi_tool"]
