"""Every connection in Settings → Connections carries the full "Help to connect" guide.

Derived from the live provider tables, so a provider added later cannot ship without its guide; and
rendered through every shipped catalog, so no locale shows a key name or the English source instead.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from core.connect_help import TEXT

CATALOGS = Path(__file__).resolve().parents[1] / "core" / "i18n" / "catalogs"
LOCALES = sorted(p.stem for p in CATALOGS.glob("*.json"))


def _rows(locale: str):
    from core.provider_key_guide import provider_key_guide

    for group in provider_key_guide(locale):
        for row in group["providers"]:
            yield group, row


def test_every_supported_connection_has_a_guide():
    from core.chain_providers import CHAIN_PROVIDERS
    from core.cloud_providers import PROVIDERS
    from core.coingecko_auth import PLANS
    from core.search_providers import SEARCH_PROVIDERS

    listed = {(g["id"], r["provider"]) for g, r in _rows("en")}
    expected = ({("models", p) for p in PROVIDERS} | {("search", p) for p in SEARCH_PROVIDERS}
                | {("chain", p) for p in CHAIN_PROVIDERS} | {("market", p.provider_id) for p in PLANS.values()}
                | {("x", "x"), ("chat", "telegram"), ("chat", "discord"), ("prediction", "kalshi"), ("prediction", "polymarket")})
    assert expected <= listed


@pytest.mark.parametrize("locale", LOCALES)
def test_each_guide_has_all_four_parts_in_every_language(locale):
    for group, row in _rows(locale):
        where = f"{locale}:{group['id']}:{row['provider']}"
        assert row["get"] and all(isinstance(s, str) and s.strip() for s in row["get"]), where
        assert row["paste"].strip() and row["check"].strip(), where
        assert len(row["trouble"]) >= 3, where
        texts = [*row["get"], row["paste"], row["check"], *(t["problem"] for t in row["trouble"]), *(t["fix"] for t in row["trouble"])]
        for text in texts:
            assert "{label}" not in text and "connecthelp." not in text, (where, text)
        assert row["action"] in {"key", "x", "chat", "kalshi", "polymarket"}, where
        assert not row["url"] or row["url"].startswith("https://"), where


def test_trouble_covers_the_failures_the_checks_can_name():
    """A paid key's guide answers each state a Test can end in: wrong, expired, permission, credit,
    rate limit, offline, outage."""
    rows = {r["provider"]: r for _, r in _rows("en")}
    problems = {t["problem"] for t in rows["openrouter"]["trouble"]}
    for stem in ("wrong", "expired", "permission", "credit", "rate", "offline", "outage"):
        assert TEXT[f"connecthelp.trouble.{stem}.problem"].replace("{label}", "OpenRouter") in problems


@pytest.mark.parametrize("locale", [tag for tag in LOCALES if tag != "en"])
def test_the_guide_reads_in_the_locale_not_in_english(locale):
    messages = json.loads((CATALOGS / f"{locale}.json").read_text(encoding="utf-8"))["messages"]
    missing = [key for key in TEXT if key not in messages]
    assert not missing, missing[:3]
    rows = {r["provider"]: r for _, r in _rows(locale)}
    assert rows["kalshi"]["check"] != TEXT["connecthelp.kalshi.check"]


def test_the_guide_reaches_the_page_and_the_market_dialogs_are_wired():
    from core.vool_settings_page import render_vool_settings_html

    html = render_vool_settings_html()
    assert '"provider": "polymarket"' in html and '"trouble"' in html
    for needle in ("openMarketConnectDialog", "/api/markets/setup", "marketsFold", "connecthelp.button"):
        assert needle in html
