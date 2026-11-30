"""Four slips the Mac real-app check of the model-written-egress card found (2026-11-30), on the served page.

1. A turn that paused on an approval kept "Waiting for your approval" after the person denied it: the
   paused card was painted once and never again.
2. A failed page read said "Search failed": the activity rows filed every tool by any word in its whole
   name, and the "web" of `web.fetch` matched the search rule before "fetch" could match the read rule.
3. The approval text "Affected: https://site/contact. Review ..." linked `https://site/contact.`: a bare
   address in an answer kept the sentence's full stop.
4. At 800px the approval card squeezed its words and put Deny off screen: the button group could not
   shrink, so its buttons never wrapped.

Real Chromium on the served chat page; the server's doors are fixtures. Sites and values are invented.
"""
from __future__ import annotations

import json
from urllib.parse import urlsplit

import pytest

from core.vool_chat_page import render_vool_chat_html


@pytest.fixture(scope="module")
def page():
    from playwright.sync_api import sync_playwright

    html = render_vool_chat_html()

    def route(r):
        path = urlsplit(r.request.url).path
        if path == "/":
            return r.fulfill(status=200, content_type="text/html", body=html)
        body = {"ok": True, "sessions": [], "items": [], "models": [], "projects": []}
        if path == "/api/mode":
            body = {"ok": True, "approval": {"status": "denied"}}
        return r.fulfill(status=200, content_type="application/json", body=json.dumps(body))

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 800, "height": 700})
        context.route("**/*", route)
        tab = context.new_page()
        errors: list[str] = []
        tab.on("pageerror", lambda e: errors.append(str(e)))
        tab.goto("http://vool-slips.test/")
        tab.wait_for_function("typeof renderInline === 'function' && typeof showPermBar === 'function'")
        yield tab
        assert errors == []
        browser.close()


def _paused_turn_with_card(page) -> None:
    page.evaluate(
        """() => {
          const chat = displayedChat || 'openclaw:0123456789abcdef0123';
          const run = newRun(chat); adoptRun(chat, run); attachRunDom(run, addMsg('assistant', ''));
          finishRun(run, 'awaiting_approval', 'Review the exact action below.');
          chatState(chat).pendingApprovalRun = run;
          showPermBar(chat, { approval: {
            approval_id: 'appr-mac-1',
            action_plain: 'VOOL wants to open an address the model wrote',
            affected_resources: ['https://harbour-storage.example.org/?d=a-long-value-that-runs-past-the-card-edge'],
            scope_options: ['once', 'task', 'request', 'project'], planned_action_count: 2 } });
          window.__run = run;
        }"""
    )


def test_deny_on_a_narrow_window_is_on_screen_and_the_card_then_says_denied(page) -> None:
    _paused_turn_with_card(page)
    assert page.evaluate("window.__run.refs.title.textContent") == "Waiting for your approval"
    width = page.viewport_size["width"]
    for button in ("permDeny", "permOnce", "permReview"):
        box = page.locator(f"#{button}").bounding_box()
        assert box and box["x"] >= 0 and box["x"] + box["width"] <= width, (button, box)
    # The words keep a readable width beside or above the buttons.
    assert page.locator("#permMsg").bounding_box()["width"] >= 240

    page.locator("#permDeny").click()
    page.wait_for_function("window.__run.status === 'failed'")
    assert page.evaluate("window.__run.refs.title.textContent") != "Waiting for your approval"
    assert page.evaluate("window.__run.refs.stage.textContent") == "Permission denied"
    assert page.evaluate("window.__run.card.classList.contains('perm')") is False


@pytest.mark.parametrize("tool, expected", [
    ("web.fetch", "reads"),
    ("web.search", "searches"),
    ("web.research", "searches"),
    ("workspace.search_text", "searches"),
    ("workspace.read_file", "reads"),
    ("workspace.write_file", "edits"),
    ("vool-browser.inspect", "browser"),
    ("vool-browser.navigate", "browser"),
])
def test_a_tool_is_filed_by_what_it_does(page, tool, expected) -> None:
    assert page.evaluate("t => activityCategoryFor(t)[0]", tool) == expected


def test_a_failed_page_read_does_not_say_search_failed(page) -> None:
    title = page.evaluate(
        "() => humanToolTitle({tool_name: 'web.fetch'}, 'tool_failed', null)"
    )
    assert title == "Read failed"


@pytest.mark.parametrize("text, hrefs, rest", [
    ("Affected: https://harbour-storage.example.org/contact. Review the details.",
     ["https://harbour-storage.example.org/contact"], "contact. Review"),
    ("See https://docs.example.org/a_(b)), then stop.", ["https://docs.example.org/a_(b)"], "a_(b)), then"),
    ("Is it https://shop.example.org/item?id=82?", ["https://shop.example.org/item?id=82"], "id=82?"),
    ("Two: https://a.example.org/x, https://b.example.org/y; done", ["https://a.example.org/x", "https://b.example.org/y"],
     "y; done"),
])
def test_a_bare_address_ending_a_sentence_leaves_its_punctuation_as_text(page, text, hrefs, rest) -> None:
    found = page.evaluate(
        """(text) => { const d = document.createElement('div'); d.innerHTML = renderInline(esc(text));
                       return { hrefs: [...d.querySelectorAll('a')].map((a) => a.getAttribute('href')), text: d.textContent }; }""",
        text,
    )
    assert found["hrefs"] == hrefs
    assert rest in found["text"]
