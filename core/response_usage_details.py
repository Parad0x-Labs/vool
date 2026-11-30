"""Request-scoped display evidence. Never derives a charge from an account balance."""
from __future__ import annotations

import math
from decimal import Decimal
from typing import Any


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) and value >= 0 else None


def response_usage_details(response: Any, *, cost_class: str = "") -> dict[str, Any]:
    try:
        return _response_usage_details(response, cost_class=cost_class)
    except (TypeError, ValueError, AttributeError, ArithmeticError):
        return {"cost_state": "unreported"}


def _response_usage_details(response: Any, *, cost_class: str = "") -> dict[str, Any]:
    from core.model_pricing import cached_prompt_tokens
    from core.prompt_cache import cache_write_prompt_tokens

    usage = dict(getattr(response, "usage", None) or {})
    metadata = dict(getattr(response, "provider_metadata", None) or {})
    def count(*keys: str) -> int | None:
        for key in keys:
            value = _number(usage.get(key))
            if value is not None and value.is_integer():
                return int(value)
        return None
    result: dict[str, Any] = {
        "input_tokens": count("prompt_tokens", "input_tokens", "prompt_eval_count"),
        "output_tokens": count("completion_tokens", "output_tokens", "eval_count"),
        "cached_input_tokens": cached_prompt_tokens(usage),
        "cache_write_input_tokens": cache_write_prompt_tokens(usage),
        "request_seconds": _number(metadata.get("vool_call_seconds")),
        "cost_state": "unreported",
    }
    exact = _number(usage.get("cost"))
    details = usage.get("cost_details") or {}
    if usage.get("is_byok") or details.get("is_byok"):
        upstream = _number(details.get("upstream_inference_cost"))
        if exact is not None and upstream is not None:
            exact += upstream
    if exact is not None:
        result.update(cost_state="exact", amount=exact, currency="USD")
    elif cost_class in {"free_local", "free_cloud"}:
        result.update(cost_state="free", amount=0, currency="USD")
    return result


def _usage_part(key: str, text: str, **params: str) -> dict[str, Any]:
    return {"key": key, "params": params, "text": text}


def usage_display_parts(details: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The usage line as keyed parts: each carries its catalog key, the values the key's
    placeholders take, and the English text, so the page can show it in the app language.

    ``text`` is the English source; ``usage_display_segments`` is exactly those texts. The
    numbers are formatted here once, so every language shows the same figures.
    """
    if not details:
        return []
    parts: list[dict[str, Any]] = []
    timed = [d for d in details if d.get("request_seconds") and d.get("output_tokens") is not None]
    if len(timed) == len(details):
        seconds = sum(d["request_seconds"] for d in timed)
        output = sum(d["output_tokens"] for d in timed)
        if seconds > 0:
            rate = f"{output / seconds:.1f}"
            parts.append(_usage_part("proof.usage.rate", f"{rate} output tok/s (request time)", rate=rate))
    groups: dict[str, list[dict[str, Any]]] = {}
    unknown = any(d.get("cost_state") == "unreported" for d in details)
    for d in details:
        if d.get("cost_state") == "exact":
            groups.setdefault(d["currency"], []).append(d)
    for currency, rows in groups.items():
        amount = sum(Decimal(str(d["amount"])) for d in rows)
        text = format(amount, '.8f').rstrip('0').rstrip('.') or '0'
        prefix = "reported calls " if unknown else ""
        key = "proof.usage.charged" + ("_partial" if unknown else "")
        parts.append(_usage_part(key, f"{prefix}{text} {currency} charged", amount=text, currency=currency))
    if unknown:
        parts.append(_usage_part("proof.usage.unreported_some", "some call costs unreported") if groups
                     else _usage_part("proof.usage.unreported", "cost unreported"))
    return parts


def usage_display_segments(details: list[dict[str, Any]]) -> list[str]:
    """Combine this turn's uniquely recorded calls; unknown calls prevent an exact total."""
    return [part["text"] for part in usage_display_parts(details)]
