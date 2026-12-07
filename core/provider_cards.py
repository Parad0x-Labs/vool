"""Provider cards: one data file per category, read by the Connections page AND by VOOL itself.

A card describes one outside service VOOL can use: what it is, how it is connected (a pasted key, an
account, a page of its own, or built in), which registered tools it backs, what it is best at, its
limits and its terms. The same card feeds two readers, so they can never disagree:

* Settings → Connections draws its tiles and its Connected card from it (``connections_payload``).
* The tool registry seats every card as a source (``core.tool_registry.ToolSource``): the navigator
  lists each source as connected or not, with the reason, and the tool offer carries the "best use"
  and limits lines of the sources the user connected. Connecting or disconnecting in Settings changes
  both on the next read, because a source's state is read from the credential store at call time.

Cards live in ``core/provider_card_data/<category>.json`` (``{"<id>": {card}}``). They are checked when
read, loudly: an unknown category, access or connection kind, a tool that is not registered, or a
key slot that the provider tables do not know is a load error, never a quiet gap. The model-facing
lines (``best_use``, ``limits``, ``terms``) are English like every tool description; the words a
person reads on the page are catalog keys (``connections.*``), with the card's ``what`` as the
English source.

A card grants nothing: no permission, credential, host or money field reads it. A skill that brings
its own services registers its own sources under its own name (``tool_registry.register_sources``);
those stay with the skill and leave with it.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

CARD_DIR = Path(__file__).with_name("provider_card_data")

#: Page order of the categories, and the file each one lives in.
CATEGORIES: tuple[str, ...] = ("ai", "search", "markets", "crypto", "sports", "accounts", "chat")
#: How a person gets the service: shown on the tile as a badge.
ACCESS = frozenset({"built_in", "no_key", "free_key", "paid", "account", "address", "sign_in", "bot_token"})
#: How it is connected. ``key``: the shared key form; ``kalshi``/``polymarket``/``x``: their own dialogs;
#: ``page``: another Settings page owns it; ``builtin``: nothing to connect; ``soon``: not available yet;
#: ``open``: an outside service that answers without a key (nothing to store; its Test is one plain read).
CONNECT_KINDS = frozenset({"key", "kalshi", "polymarket", "x", "page", "builtin", "soon", "open"})
#: Tiles shown before "Show more" in each category.
TOP = 3

#: The catalog source for each category's heading and one line (``connections.category.*``).
CATEGORY_TEXT: dict[str, tuple[str, str]] = {
    "ai": ("AI models", "One OpenRouter key reaches many models. Or bring a key from one provider."),
    "search": ("Search and browsing", "Built-in search works with no key. A key gives fresher, deeper results."),
    "markets": ("Prediction markets", "Your balances and positions. Bets only under your limits."),
    "crypto": ("Crypto", "Live prices and chain data. Read only: these keys never sign or pay."),
    "sports": ("Sports data", "Scores, fixtures, odds and stats. Open sources need no key; the others use your own key."),
    "accounts": ("Accounts", "Your own accounts. Anything that acts as you waits for your OK."),
    "chat": ("Chat apps", "Talk to VOOL from your phone."),
}

_TEXT_FIELDS = ("best_use", "limits", "terms", "what")
#: ``notice``: a licence, terms or credit line shown on the tile itself, for a data source whose
#: licence asks for it (OpenLigaDB's ODbL credit line) or whose terms limit what the data may be used for.
_KEYS = frozenset({"label", "order", "access", "connect", "serves", "recommended", "notice", *_TEXT_FIELDS})


class ProviderCardError(ValueError):
    """A card is malformed. Raised when cards are read, never at turn time."""


@dataclass(frozen=True)
class ProviderCard:
    id: str
    category: str
    label: str
    order: int
    access: str
    connect: dict[str, str]
    serves: tuple[str, ...]
    best_use: str
    limits: str
    terms: str
    what: str
    recommended: bool = False
    notice: str = ""

    @property
    def kind(self) -> str:
        return self.connect["kind"]

    @property
    def slot(self) -> str:
        return str(self.connect.get("slot") or "")


def _parse(category: str, cid: str, raw: Any) -> ProviderCard:
    where = f"{category}.json:{cid}"
    if not isinstance(raw, dict):
        raise ProviderCardError(f"{where}: a card is an object")
    unknown = set(raw) - _KEYS
    if unknown:
        raise ProviderCardError(f"{where}: unknown fields {sorted(unknown)}")
    for name in ("label", "access", *_TEXT_FIELDS):
        if not str(raw.get(name) or "").strip():
            raise ProviderCardError(f"{where}: {name} is required")
    if raw["access"] not in ACCESS:
        raise ProviderCardError(f"{where}: access {raw['access']!r} is not one of {sorted(ACCESS)}")
    connect = raw.get("connect")
    if not isinstance(connect, dict) or connect.get("kind") not in CONNECT_KINDS:
        raise ProviderCardError(f"{where}: connect.kind must be one of {sorted(CONNECT_KINDS)}")
    kind = connect["kind"]
    if kind == "key" and not all(connect.get(k) for k in ("group", "provider", "slot")):
        raise ProviderCardError(f"{where}: a key connection names its group, provider and slot")
    if kind in {"kalshi", "polymarket", "x"} and not connect.get("slot"):
        raise ProviderCardError(f"{where}: a {kind} connection names its slot")
    if kind == "open" and not all(connect.get(k) for k in ("group", "provider")):
        raise ProviderCardError(f"{where}: an open connection names its group and provider")
    if kind == "page" and not connect.get("page"):
        raise ProviderCardError(f"{where}: a page connection names its Settings page")
    serves = raw.get("serves", [])
    if not isinstance(serves, list) or not all(isinstance(i, str) and i for i in serves):
        raise ProviderCardError(f"{where}: serves is a list of tool intents")
    return ProviderCard(
        id=cid, category=category, label=str(raw["label"]), order=int(raw.get("order") or 0),
        access=str(raw["access"]), connect={str(k): str(v) for k, v in connect.items()},
        serves=tuple(serves), best_use=str(raw["best_use"]).strip(), limits=str(raw["limits"]).strip(),
        terms=str(raw["terms"]).strip(), what=str(raw["what"]).strip(), recommended=bool(raw.get("recommended")),
        notice=str(raw.get("notice") or "").strip(),
    )


_cards: tuple[ProviderCard, ...] | None = None


def load_cards(directory: Path = CARD_DIR) -> tuple[ProviderCard, ...]:
    """Every card, in page order. Raises ``ProviderCardError`` on the first malformed one."""
    found: list[ProviderCard] = []
    seen: set[str] = set()
    for category in CATEGORIES:
        path = directory / f"{category}.json"
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise ProviderCardError(f"{path.name}: {exc}") from exc
        if not isinstance(data, dict):
            raise ProviderCardError(f"{path.name}: the file is an object of cards")
        for cid, raw in data.items():
            if cid in seen:
                raise ProviderCardError(f"{cid}: two cards share this id")
            seen.add(cid)
            found.append(_parse(category, cid, raw))
    extra = sorted(p.name for p in directory.glob("*.json") if p.stem not in CATEGORIES)
    if extra:
        raise ProviderCardError(f"unknown category files: {extra}")
    return tuple(sorted(found, key=lambda c: (CATEGORIES.index(c.category), c.order, c.id)))


def cards() -> tuple[ProviderCard, ...]:
    global _cards
    if _cards is None:
        _cards = load_cards()
    return _cards


def card(card_id: str) -> ProviderCard | None:
    return next((c for c in cards() if c.id == card_id), None)


# --------------------------------------------------------------------------------------- state


def _indexed(slot: str) -> bool:
    """Disk-index presence only: no key is read while building a tool list or a page."""
    try:
        from core.credential_store import credential_is_indexed

        return bool(credential_is_indexed(slot))
    except Exception:
        return False


def _email_connected() -> bool:
    try:
        from core.email_accounts import configured_accounts

        return bool(configured_accounts())
    except Exception:
        return False


#: The key a chat app's bot keeps once it is connected (core/mobile_companion/bot_runtime.py).
_CHAT_SLOTS = {"telegram": "mobile.bot.telegram", "discord": "mobile.bot.discord"}


def status(item: ProviderCard, checks: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
    """Where one connection stands: ``built_in``, ``soon``, ``off``, ``working``, ``attention`` or
    ``unchecked`` (connected, never tested), with the last check's verdict and time when there is one."""
    if item.kind in {"builtin", "open"}:
        return {"state": "built_in"}
    if item.kind == "soon":
        return {"state": "soon"}
    if item.kind == "page":
        if item.connect["page"] == "email":
            return {"state": "unchecked" if _email_connected() else "off"}
        slot = _CHAT_SLOTS.get(item.id, "")
        return {"state": "unchecked" if slot and _indexed(slot) else "off"}
    if not _indexed(item.slot):
        return {"state": "off"}
    if checks is None:
        from core.connection_checks import all_checks

        checks = all_checks()
    last = checks.get(item.slot)
    if not last:
        return {"state": "unchecked"}
    out = {"checked_at": float(last.get("checked_at") or 0.0), "reason": str(last.get("reason") or "")}
    out["state"] = "working" if last.get("verdict") == "ok" else "attention"
    return out


_REASON_WORDS = {
    "unauthorized": "the service refused the key at the last check",
    "no_key": "no key is stored",
    "quota_exhausted": "no credit or quota left at the last check",
    "exhausted": "no credit or quota left at the last check",
    "plan_refused": "the account's plan does not allow it",
}


def _source_state(item: ProviderCard):
    def read() -> tuple[bool, str]:
        st = status(item)
        state = st["state"]
        if state in {"working", "unchecked", "built_in"}:
            return True, ""
        if state == "attention":
            return False, _REASON_WORDS.get(st.get("reason", ""), "the last check failed")
        if state == "soon":
            return False, "not available in this version"
        where = "Settings > Connections"
        if item.kind == "page":
            where = "Settings > Email" if item.connect["page"] == "email" else "Settings > Phone and chat apps"
        return False, f"not connected; the user can connect it in {where}"

    return read


def builtin_sources():
    """Every card as a tool source, for ``core.tool_registry``. Cards for services VOOL cannot use
    yet are left out: a source the model can never reach is not something it has. So is an open
    service no registered tool reads: it has no key to report on and nothing to offer a turn."""
    from core.tool_registry import ToolSource

    return tuple(
        ToolSource(id=c.id, label=c.label, serves=c.serves, best_use=c.best_use, limits=c.limits, terms=c.terms,
                   state=_source_state(c), built_in=c.kind in {"builtin", "open"})
        for c in cards() if c.kind != "soon" and not (c.kind == "open" and not c.serves)
    )


# --------------------------------------------------------------------------------- the page


def _text(catalog, key: str, fallback: str) -> str:
    resolved = catalog.text(key)
    return resolved if resolved != key else fallback


def connections_catalog(locale: str = "en") -> dict[str, Any]:
    """What the Connections page draws, without state: the categories in order, each with its tiles.
    Names are brands and never translate, except a name that is plain words (Built-in search, Custom
    server, Email), which has its own ``connections.provider.<id>.label`` key."""
    from core.i18n.catalog import catalog_for

    catalog = catalog_for(locale)
    groups: list[dict[str, Any]] = []
    for category in CATEGORIES:
        rows = [{
            "id": item.id, "label": _text(catalog, f"connections.provider.{item.id}.label", item.label),
            "access": item.access, "kind": item.kind,
            "provider": item.connect.get("provider", item.id), "group": item.connect.get("group", ""),
            "slot": item.slot, "page": item.connect.get("page", ""), "recommended": item.recommended,
            "what": _text(catalog, f"connections.provider.{item.id}.what", item.what),
            "notice": _text(catalog, f"connections.provider.{item.id}.notice", item.notice) if item.notice else "",
        } for item in cards() if item.category == category]
        groups.append({
            "id": category,
            "title": _text(catalog, f"connections.category.{category}.title", CATEGORY_TEXT[category][0]),
            "blurb": _text(catalog, f"connections.category.{category}.blurb", CATEGORY_TEXT[category][1]),
            "top": TOP,
            "providers": rows,
        })
    return {"categories": groups}


def connection_states() -> dict[str, dict[str, Any]]:
    """Each card's state right now, by card id (``status``). No key is read and nothing goes online."""
    from core.connection_checks import all_checks

    checks = all_checks()
    return {item.id: status(item, checks) for item in cards()}


__all__ = [
    "ACCESS",
    "CARD_DIR",
    "CATEGORIES",
    "CATEGORY_TEXT",
    "CONNECT_KINDS",
    "ProviderCard",
    "ProviderCardError",
    "builtin_sources",
    "card",
    "cards",
    "connection_states",
    "connections_catalog",
    "load_cards",
    "status",
]
