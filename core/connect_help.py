"""The "Help to connect" guide behind every key and connection in Settings → Connections.

Each connection VOOL supports gets the same four parts, in plain words: how to get the key, where to
paste it, how to check it works, and what to do when it does not. The common failures (wrong key,
expired key, no permission, no credit, rate limit, VOOL could not go online, the service is down) are
written once and offered for every connection; a connection adds its own only where its failure is
its own (Kalshi's clock check, X's plans).

Presentation only. English below is the catalog source (``connecthelp.*`` keys); every locale carries
the same keys. ``{label}`` is the connection's brand name and never translates. Nothing here is a
transport destination: where a key may be sent stays with each provider's registry.
"""
from __future__ import annotations

from collections.abc import Callable

#: The catalog source for every sentence this module adds. Order is presentation order.
TEXT: dict[str, str] = {
    "connecthelp.button": "Help to connect",
    "connecthelp.button_aria": "Help to connect {label}",
    "connecthelp.title": "Connect {label}",
    "connecthelp.get": "Get it",
    "connecthelp.paste": "Paste it",
    "connecthelp.check": "Check it works",
    "connecthelp.trouble": "If it doesn’t work",
    "connecthelp.close": "Close",
    # How to get a key, for services that hand out one API key.
    "connecthelp.key.get1": "Open the {label} site with the link below and sign in, or make an account.",
    "connecthelp.key.get2": "Find the API keys page (often under Settings, Account or Dashboard) and create a new key. Copy it right away: many sites show it only once.",
    "connecthelp.key.paste": "Here in Connections, under Paste a key, pick {label} in the list, paste the key and press Save key. VOOL asks {label} once whether the key works and saves it only if it does.",
    "connecthelp.key.check": "Press Test next to the saved key at any time. A green light means {label} accepted it.",
    "connecthelp.custom.get1": "Have the address of your server ready. It is the OpenAI-compatible address that ends in /v1. If the server uses a key, have that too.",
    "connecthelp.custom.paste": "Pick Custom endpoint in the list, fill in the address, choose where the key goes, paste the key and press Save key.",
    # Common troubleshooting, one entry per failure the checks can name.
    "connecthelp.trouble.wrong.problem": "{label} says the key is wrong",
    "connecthelp.trouble.wrong.fix": "Copy the key again in full, with no spaces before or after it. If it still fails, make a new key on the {label} site and paste that one.",
    "connecthelp.trouble.expired.problem": "It worked before and stopped",
    "connecthelp.trouble.expired.fix": "The key may have expired or been deleted on the {label} site. Make a new key there, remove the old one here, then add the new one.",
    "connecthelp.trouble.permission.problem": "{label} refuses the request",
    "connecthelp.trouble.permission.fix": "The key is real but is not allowed to do this. On the {label} site, check the key’s permissions and your plan, then press Test again.",
    "connecthelp.trouble.credit.problem": "No credit or quota left",
    "connecthelp.trouble.credit.fix": "Add credit or change your plan on the {label} site. VOOL never pays for you.",
    "connecthelp.trouble.rate.problem": "{label} is limiting requests",
    "connecthelp.trouble.rate.fix": "Wait a few minutes and press Test again. Free plans allow fewer requests.",
    "connecthelp.trouble.offline.problem": "VOOL could not reach {label}",
    "connecthelp.trouble.offline.fix": "Check your internet connection. If this chat is set to Local Only, VOOL stays offline and does not contact {label}. A VPN, firewall or work network can also block the site.",
    "connecthelp.trouble.outage.problem": "{label} did not answer, or is having trouble",
    "connecthelp.trouble.outage.fix": "This is not about your key. Try again later.",
    # X (Twitter): several keys, its own dialog.
    "connecthelp.x.paste": "Here in Connections, open X (Twitter) and press Connect X. Paste each key into its labelled field.",
    "connecthelp.x.check": "VOOL checks the keys with one read on X and, for your own account, shows which account they belong to before saving. Anything VOOL would post waits for your approval.",
    "connecthelp.x.plan.problem": "X says your plan does not allow it",
    "connecthelp.x.plan.fix": "Most X API reads need a paid X developer plan. Check your plan and your app’s permissions on developer.x.com.",
    # Telegram and Discord: a bot key, connected from the Phone and chat apps page.
    "connecthelp.chat.paste": "Open Settings → Phone and chat apps, pick {label} and press its Connect button. Paste the key there.",
    "connecthelp.chat.check": "The card shows Connected once {label} accepted the key and you said hello to your bot. Only you can talk to it.",
    "connecthelp.discord.get1": "Open the Discord developer page with the link below and sign in.",
    "connecthelp.chat.wrong.problem": "The key is refused",
    "connecthelp.chat.wrong.fix": "Make a new key for your {label} bot and connect again with it. An old key stops working once a new one is made.",
    # Kalshi and Polymarket.
    "connecthelp.kalshi.get1": "Sign in at kalshi.com with the link below. Kalshi accounts are for US residents.",
    "connecthelp.kalshi.get2": "Open your account settings (Account & security) and find API Keys. Press Create New API Key.",
    "connecthelp.kalshi.get3": "Kalshi shows a Key ID and downloads a private key file. Keep that file safe: Kalshi cannot show it again.",
    "connecthelp.kalshi.paste": "Here in Connections, open Prediction markets and press Connect Kalshi. Paste the Key ID, then choose the key file (or paste all of it, including the BEGIN and END lines).",
    "connecthelp.kalshi.check": "VOOL reads your Kalshi balance once and saves the key only if Kalshi accepts it. The key file stays on this computer. VOOL places a bet with it only when you approve it or a permission you gave covers it, inside the limits you set.",
    "connecthelp.kalshi.clock.problem": "Kalshi rejects a key that should work",
    "connecthelp.kalshi.clock.fix": "Kalshi checks the time on every request, so your computer’s clock must be right. Turn on Set time automatically in your system settings, then try again. Also check that the Key ID and the key file belong to the same key.",
    "connecthelp.kalshi.file.problem": "VOOL says the key file is not a key",
    "connecthelp.kalshi.file.fix": "Choose the file Kalshi downloaded when you made the key, not a screenshot or a copy of part of it. A file with a password on it cannot be used: make a new key on Kalshi.",
    "connecthelp.polymarket.get1": "Open polymarket.com with the link below and sign in.",
    "connecthelp.polymarket.get2": "Open your profile (your picture at the top right) and copy your wallet address. It starts with 0x.",
    "connecthelp.polymarket.paste": "Here in Connections, open Prediction markets, press Connect Polymarket and paste the address.",
    "connecthelp.polymarket.check": "VOOL reads the value of your open positions once and saves the address. The address is public. VOOL never asks for your password, private key or recovery phrase.",
    "connecthelp.polymarket.zero.problem": "It shows $0",
    "connecthelp.polymarket.zero.fix": "Polymarket has no open positions for that address. Check you copied the address from your own Polymarket profile.",
    "connecthelp.polymarket.address.problem": "VOOL says the address is not valid",
    "connecthelp.polymarket.address.fix": "Copy the whole address: 0x followed by 40 letters and numbers, with nothing else.",
    # Group headings for the connections that are not a single pasted key.
    "connecthelp.group.x.title": "X (Twitter)",
    "connecthelp.group.x.description": "Read posts and, with your approval, post as you.",
    "connecthelp.group.chat.title": "Chat apps",
    "connecthelp.group.chat.description": "Talk to your VOOL from Telegram or Discord.",
    "connecthelp.group.prediction.title": "Prediction markets",
    "connecthelp.group.prediction.description": "See your Kalshi and Polymarket balances and positions. Kalshi bets stay off until you set limits, and each one needs your approval or a permission you gave.",
    "connecthelp.x.description": "Your own X developer app keys.",
    "connecthelp.telegram.description": "A Telegram bot that only answers you.",
    "connecthelp.discord.description": "A Discord bot that only answers you.",
    "connecthelp.kalshi.description": "Read your Kalshi cash and positions.",
    "connecthelp.polymarket.description": "Read the value of your Polymarket positions.",
}

#: Common failures, in the order a person meets them.
COMMON_TROUBLE = ("wrong", "expired", "permission", "credit", "rate", "offline", "outage")
#: Failures that cannot happen for a connection without a paid key (no credit, no plan).
KEYLESS_TROUBLE = ("rate", "offline", "outage")


def _texter(locale: str) -> Callable[..., str]:
    from core.i18n.catalog import catalog_for

    catalog = catalog_for(locale)

    def text(key: str, label: str = "", fallback: str | None = None) -> str:
        resolved = catalog.text(key)
        if resolved == key:
            resolved = TEXT.get(key, fallback if fallback is not None else key)
        return resolved.replace("{label}", label)

    return text


def _trouble(text: Callable[..., str], label: str, ids: tuple[str, ...], own: tuple[str, ...] = ()) -> list[dict[str, str]]:
    """``own`` entries (full key stems) come first: they are the failure this connection is known for."""
    stems = [*own, *(f"connecthelp.trouble.{i}" for i in ids)]
    return [{"problem": text(f"{stem}.problem", label), "fix": text(f"{stem}.fix", label)} for stem in stems]


def key_help(locale: str, provider: str, label: str, *, group: str, steps: list[str] | None = None) -> dict[str, object]:
    """Help for a connection that is one pasted key in the Your keys form."""
    text = _texter(locale)
    if provider == "custom":
        get = [text("connecthelp.custom.get1", label)]
        paste = text("connecthelp.custom.paste", label)
    else:
        get = list(steps) if steps else [text("connecthelp.key.get1", label), text("connecthelp.key.get2", label)]
        paste = text("connecthelp.key.paste", label)
    trouble = COMMON_TROUBLE if group in {"models", "search", "chain", "market", "sports"} else KEYLESS_TROUBLE
    return {"get": get, "paste": paste, "check": text("connecthelp.key.check", label),
            "trouble": _trouble(text, label, trouble), "action": "key"}


def connection_groups(locale: str) -> list[dict[str, object]]:
    """The connections that are not one pasted key: X, the chat apps, and the prediction markets."""
    text = _texter(locale)

    def row(provider: str, label: str, slot: str, url: str, action: str, get: list[str], paste: str, check: str,
            trouble: list[dict[str, str]]) -> dict[str, object]:
        return {"provider": provider, "label": label, "slot": slot, "url": url,
                "description": text(f"connecthelp.{provider}.description", label),
                "get": get, "paste": paste, "check": check, "trouble": trouble, "action": action}

    x = "X (Twitter)"
    x_row = row("x", x, "x.api.default", "https://developer.x.com/en/portal/dashboard", "x",
                [text("xsetup.public_step1", x), text("xsetup.public_step2", x), text("xsetup.public_step3", x),
                 text("xsetup.step1_help", x)],
                text("connecthelp.x.paste", x), text("connecthelp.x.check", x),
                _trouble(text, x, ("wrong", "expired", "credit", "rate", "offline", "outage"), ("connecthelp.x.plan",)))
    chat = []
    for provider, label, url, get in (
        ("telegram", "Telegram", "https://t.me/BotFather", [text("phone.bot_steps_telegram", "Telegram")]),
        ("discord", "Discord", "https://discord.com/developers/applications",
         [text("connecthelp.discord.get1", "Discord"), text("phone.bot_steps_discord", "Discord")]),
    ):
        chat.append(row(provider, label, "", url, "chat", get, text("connecthelp.chat.paste", label),
                        text("connecthelp.chat.check", label),
                        _trouble(text, label, ("offline", "outage"), ("connecthelp.chat.wrong",))))
    kalshi = row("kalshi", "Kalshi", "prediction.kalshi", "https://kalshi.com/account/profile", "kalshi",
                 [text("connecthelp.kalshi.get1", "Kalshi"), text("connecthelp.kalshi.get2", "Kalshi"),
                  text("connecthelp.kalshi.get3", "Kalshi")],
                 text("connecthelp.kalshi.paste", "Kalshi"), text("connecthelp.kalshi.check", "Kalshi"),
                 _trouble(text, "Kalshi", ("wrong", "expired", "permission", "rate", "offline", "outage"),
                          ("connecthelp.kalshi.clock", "connecthelp.kalshi.file")))
    polymarket = row("polymarket", "Polymarket", "prediction.polymarket", "https://polymarket.com", "polymarket",
                     [text("connecthelp.polymarket.get1", "Polymarket"), text("connecthelp.polymarket.get2", "Polymarket")],
                     text("connecthelp.polymarket.paste", "Polymarket"), text("connecthelp.polymarket.check", "Polymarket"),
                     _trouble(text, "Polymarket", KEYLESS_TROUBLE,
                              ("connecthelp.polymarket.address", "connecthelp.polymarket.zero")))
    return [
        {"id": "x", "title": text("connecthelp.group.x.title"), "description": text("connecthelp.group.x.description"),
         "providers": [x_row]},
        {"id": "chat", "title": text("connecthelp.group.chat.title"),
         "description": text("connecthelp.group.chat.description"), "providers": chat},
        {"id": "prediction", "title": text("connecthelp.group.prediction.title"),
         "description": text("connecthelp.group.prediction.description"), "providers": [kalshi, polymarket]},
    ]


__all__ = ["COMMON_TROUBLE", "KEYLESS_TROUBLE", "TEXT", "connection_groups", "key_help"]
