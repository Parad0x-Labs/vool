"""Usage & Budgets opens with the day and the month against their limits, and says when a limit needs a look.

A real daemon on the paid OpenRouter-compatible lane (the rig of tests/test_ai_spend_served.py): one
billed answer is counted, then the day's limit is set just above it, so the day is nearly used. The
status card reads the same spending answer as the Paid models card and flags only that window.
"""
from __future__ import annotations

import math
import secrets
import uuid

import pytest

from tests import served_browser
from tests._served_daemon import _session
from tests.test_ai_spend_served import _limits, _priced, _spend, _turn
from tests.test_conversation_intent_served import served_openrouter


@pytest.fixture(scope="module")
def rig(tmp_path_factory):
    yield from served_openrouter(tmp_path_factory)


def test_budgets_glance_flags_a_day_nearly_used(rig):
    daemon, service = rig.daemon, rig.service
    assert _limits(daemon, {"daily": 4.0, "monthly": 40.0})[0] == 200
    service.reply = _priced(0.12)
    # Letters only: a hex tag can spell a model size ("135b") and send the turn down another lane.
    tag = "".join(secrets.choice("cdfghjkmnpqrstvwxz") for _ in range(4))
    _turn(daemon, f"[spend] one word for {tag} calm", _session(f"glance-{uuid.uuid4()}"))
    counted = _spend(daemon)["today"]["counted_usd"]
    assert counted > 0
    # Limits are kept in whole cents: round up, so the day is nearly used and not already at its limit.
    near = math.ceil(counted * 105) / 100
    assert counted / near >= 0.8
    assert _limits(daemon, {"daily": near, "per_call": near})[0] == 200
    day = _spend(daemon)
    assert day["today"]["state"] == "near" and day["month"]["state"] == "ok", day

    manager, browser = served_browser.launch_chromium()
    try:
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(daemon.base_url + "/settings#budgets", wait_until="networkidle")
        page.wait_for_function("() => document.querySelectorAll('.vs-status-item').length >= 3 && [...document.querySelectorAll('.vs-status-item .vs-chip')].every(c => c.textContent !== 'Loading…')")
        items = page.evaluate(
            """() => [...document.querySelectorAll('.vs-status-item')].map(b => ({label: b.querySelector('.vs-status-label').textContent,
                 value: b.querySelector('.vs-chip').textContent, warn: b.querySelector('.vs-chip').classList.contains('warn')}))"""
        )
        by = {i["label"]: i for i in items}
        assert by["Today"]["warn"] and not by["This month"]["warn"], items
        board_today = page.locator(".spend-window[data-window=today] .spend-of").text_content()
        assert by["Today"]["value"] == board_today, (items, board_today)
        assert page.locator(".vs-status-sum").text_content() == "1 to look at"
        assert by["Memory kept free for your other apps"]["value"].endswith("%"), items
        # The rarely changed limits are folded; the paid models card is not.
        fold = page.locator("details.vs-adv")
        assert not fold.evaluate("d => d.open") and fold.locator(".row[data-row=ram_reserve_pct]").count() == 1
        assert page.locator("section[data-card=spend] .row[data-row=spend]").is_visible()
        assert errors == [], errors
    finally:
        browser.close()
        manager.stop()
