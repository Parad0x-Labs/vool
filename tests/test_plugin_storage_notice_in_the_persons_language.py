"""The plugin-folder notice reads in the app language, its Rescan button included (cut list 64).

The notice's sentence and its button were English literals in the chat page, so a German or Polish
owner whose plugin folder macOS kept from VOOL read English, and the Mac settings step told them to
press a button whose name they never saw. The real page functions run here under node with the real
catalogs published as VOOLT; nothing is restated by hand.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

from core.plugin_catalog import STORAGE_DENIED, STORAGE_FAILED, STORAGE_STALLED, _reason_for
from core.vool_chat_page import render_vool_chat_html

_CATALOGS = Path(__file__).resolve().parents[1] / "core" / "i18n" / "catalogs"
_FOLDER = "/Users/owner/VOOL/plugins"
_DETAIL = "[Errno 1] Operation not permitted"

_DOM_STUB = """
function el(tag) {
  return { tag: tag, children: [], className: '', _text: '', attrs: {}, title: '',
    appendChild(c) { this.children.push(c); return c; },
    addEventListener() {}, setAttribute(k, v) { this.attrs[k] = v; },
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); this.children = []; } };
}
globalThis.document = { createElement: el, getElementById: () => null };
globalThis.window = {};
"""


def _messages(locale: str) -> dict[str, str]:
    return json.loads((_CATALOGS / f"{locale}.json").read_text(encoding="utf-8"))["messages"]


def _slice(html: str, start: str, end: str) -> str:
    i = html.index(start)
    return html[i:html.index(end, i)]


def _notices(locale: str, states: list[dict]) -> list[dict]:
    """Run the page's own _storageNotice over each storage state with `locale`'s catalog."""
    node = shutil.which("node")
    if not node:
        pytest.skip("node not available to execute the chat page script")
    html = render_vool_chat_html()
    program = (
        _DOM_STUB
        + "const MESSAGES = " + json.dumps(_messages(locale), ensure_ascii=False) + ";\n"
        + "globalThis.VOOLT = function (key) { return (key in MESSAGES) ? MESSAGES[key] : key; };\n"
        + _slice(html, "function pageT(key, fallback) {", "const queueEl = ")
        + _slice(html, "function _storageNotice(d) {", "async function rescanPlugins() {")
        + "const out = [];\n"
        + "for (const d of " + json.dumps(states, ensure_ascii=False) + ") {\n"
        + "  const n = _storageNotice(d);\n"
        + "  const btn = n.children.find(c => c.tag === 'button');\n"
        + "  out.push({ text: n.children[0].textContent, button: btn ? btn.textContent : null, hint: btn ? btn.title : null });\n"
        + "}\n"
        + "console.log(JSON.stringify(out));\n"
    )
    with tempfile.NamedTemporaryFile("w", suffix=".mjs", encoding="utf-8", delete=False) as handle:
        handle.write(program)
        path = handle.name
    try:
        result = subprocess.run([node, path], capture_output=True, text=True, timeout=60)
    finally:
        Path(path).unlink(missing_ok=True)
    assert result.returncode == 0, f"_storageNotice failed under node:\n{result.stderr[:800]}"
    return json.loads(result.stdout.strip().splitlines()[-1])


def _state(state: str, *, budget_s: float | None = 4.0) -> dict:
    return {
        "reason": _reason_for(state, _FOLDER, _DETAIL, budget_s),
        "storage": {"state": state, "plugins_dir": _FOLDER, "detail": _DETAIL, "budget_s": budget_s},
    }


_STATES = [STORAGE_DENIED, STORAGE_STALLED, STORAGE_FAILED]


def test_english_reads_exactly_as_the_server_words_it() -> None:
    """The English catalog sentences are the server's own reasons, so English owners see no change."""
    notices = _notices("en", [_state(s) for s in _STATES])
    for state, notice in zip(_STATES, notices, strict=True):
        assert notice["text"] == _reason_for(state, _FOLDER, _DETAIL, 4.0)
        assert notice["button"] == "Rescan"


@pytest.mark.parametrize("locale", sorted(p.stem for p in _CATALOGS.glob("*.json") if p.stem != "en"))
def test_every_state_and_its_button_read_in_the_app_language(locale: str) -> None:
    messages = _messages(locale)
    notices = _notices(locale, [_state(s) for s in _STATES])
    label = messages["plugins.storage.rescan"]
    assert label and label != "Rescan"
    for state, notice in zip(_STATES, notices, strict=True):
        english = _reason_for(state, _FOLDER, _DETAIL, 4.0)
        assert notice["text"] != english, f"{locale} {state} still English"
        # The facts survive translation: the folder always, the system's error where the state has one.
        assert _FOLDER in notice["text"]
        if state != STORAGE_STALLED:
            assert _DETAIL in notice["text"]
        else:
            assert "4" in notice["text"]
        assert "{" not in notice["text"], f"{locale} {state} left a placeholder: {notice['text']}"
        # The sentence names the button by the label the person sees on it.
        assert label in notice["text"], f"{locale} {state} names another button: {notice['text']}"
        assert notice["button"] == label
        assert notice["hint"] == messages["plugins.storage.rescan_hint"]
    # The Mac settings step that sends the person back here names the same button.
    assert label in messages["mac_settings.opened.files"]
    assert "Rescan" not in messages["mac_settings.opened.files"]


def test_a_state_without_its_facts_keeps_the_servers_words() -> None:
    """No folder, or a stall with no measured budget: the server's sentence, never a half-filled one."""
    no_folder = _state(STORAGE_DENIED)
    no_folder["storage"]["plugins_dir"] = ""
    no_budget = _state(STORAGE_STALLED, budget_s=None)
    unknown = {"reason": "Plugin storage has not been checked yet.", "storage": {"state": "unchecked"}}
    notices = _notices("de", [no_folder, no_budget, unknown])
    assert notices[0]["text"] == no_folder["reason"]
    assert notices[1]["text"] == no_budget["reason"]
    assert notices[2]["text"] == unknown["reason"]
    assert notices[2]["button"] == _messages("de")["plugins.storage.rescan"]
