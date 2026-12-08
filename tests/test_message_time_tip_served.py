"""Resting the mouse on a message, a working-card line or a piece of a streamed reply shows when it was
written, on the served chat page; the streamed reply's markup carries no times."""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests import served_browser

SETUP = r"""() => {
  const sent = addMsg('user', 'When does the ferry leave?', '2026-11-30T08:15:00.000Z');
  sent.id = 'tip-sent';
  const old = addMsg('assistant', 'An answer from an older chat.', null);
  old.id = 'tip-old';
  const run = { text: '', updatedAt: '2026-11-30T08:16:00.000Z' };
  run.textEl = document.createElement('div');
  run.textEl.id = 'tip-reply';
  logEl.appendChild(run.textEl);
  run.text = 'First the timetable.\n\n';
  paintStreamingText(run);
  run.updatedAt = '2026-11-30T08:20:00.000Z';
  run.text += 'Then the price list.\n';
  paintStreamingText(run);
  return { n: run.textEl.children.length, markup: run.textEl.innerHTML.includes('data-at') };
}"""


def _tip(page, selector: str) -> str:
    page.mouse.move(5, 5)
    page.wait_for_timeout(300)
    page.hover(selector, position={"x": 4, "y": 4})
    page.wait_for_timeout(1000)
    return page.evaluate("() => { const t = document.querySelector('.time-tip'); return t && !t.hidden ? t.textContent : ''; }")


def test_time_tip_on_messages_and_reply_pieces(tmp_path):
    with rig.CapturingProvider(default="unused") as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider,
                                  env_extra={"VOOL_INSTALL_PROFILE": "hybrid-fallback"})
        try:
            daemon.start(timeout=120)
            manager, browser = served_browser.launch_chromium()
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 800}, timezone_id="Europe/Berlin",
                                        locale="en-GB")
                errors: list[str] = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.route("**/*", lambda route: route.continue_()
                           if route.request.url.startswith(daemon.base_url) else route.abort())
                page.goto(daemon.base_url + "/chat", wait_until="domcontentloaded")
                page.wait_for_selector("#input", timeout=10000)
                page.wait_for_load_state("networkidle")
                page.wait_for_timeout(1500)
                got = page.evaluate(SETUP)
                got.update(said=_tip(page, "#tip-sent"), none=_tip(page, "#tip-old"),
                           first=_tip(page, "#tip-reply > :nth-child(1)"),
                           second=_tip(page, "#tip-reply > :nth-child(2)"))
                assert errors == []
                # 08:15 UTC is 09:15 in Berlin: the tip reads the machine's own zone.
                assert "09:15" in got["said"], got
                assert got["none"] == "", got           # no recorded time: no guessed one
                assert got["n"] == 2, got
                assert "09:16" in got["first"] and "09:20" in got["second"], got
                assert got["markup"] is False, got
            finally:
                browser.close()
                manager.stop()
        finally:
            daemon.stop()
