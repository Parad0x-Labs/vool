"""Shared dark UI colors. Character artwork and semantic status colors stay separate.

The status colours for TEXT are muted to sit with the warm stone accent: a calm app has no neon
green, signal yellow or alarm red in its words. Each is still distinct and readable on every surface.

The status LIGHTS (the small dots beside Connected, On, Working, Needs attention) take their own
``--sig-*`` tokens: deeper, fuller green, amber and red, so a light reads as a light at a glance.
The muted text colours made them look tinted and dull (sls, 2026-12-05, Connections and every
Settings page). They stay small, flat and unanimated (only a stored working key breathes), so the
page keeps its calm.
"""
from __future__ import annotations

from urllib.parse import unquote

DARK_PALETTE_CSS = """:root {
  color-scheme: dark;
  --bg:#141416; --chat:#101216; --panel:#1b1b1e; --panel-solid:#1b1b1e;
  --field:#232326; --active:#232326; --user:#2b2b30;
  --ink:#e6e2dc; --text:#e6e2dc; --muted:#aaa5a0; --border:#39393f;
  --accent:#c3b8a8; --accent2:#b5a58f; --accent-ink:#171513;
  --accent-rgb:195,184,168; --accent-soft:rgba(var(--accent-rgb),.12);
  --grad:linear-gradient(135deg,var(--accent),var(--accent2));
  --success:#8fb59a; --ok:var(--success); --bad:#d08a82; --warn:#cfae6e;
  --live:#2fbf6b; --live-rgb:47,191,107;
  --sig-ok:#2fbf6b; --sig-warn:#f0a332; --sig-bad:#ec5850;
  --mk-bg:#18181b; --mk-border:#39393f; --shadow:rgba(0,0,0,.45);
}"""

# ---- Appearance: Dark (default), Light, or Same as this computer; and a conversation text size -----------
# A per-person presentation choice. The server keeps it in one small file in VOOL's data folder
# (``appearance.json``) and paints the right theme in the very first frame of every VOOL page (chat,
# Settings, setup), so there is no dark flash before light and every window agrees. It never reaches
# a model, a provider or the network, and it changes no behaviour -- only colours and text size.
#
# Why a file and not only the page's cookie: the Mac and Linux app windows run on a nonpersistent
# WebKit store (installer/bundle/vool_window.py), so a cookie a page writes is gone when the app
# quits, and a newly opened window was not guaranteed to see it either. Test build 9206e12
# (2026-12-05): Light chosen in Settings, Settings closed and reopened, the new window was dark
# again. The cookie is still written and still read when no file choice exists, so a browser tab
# that chose a look before this file existed keeps it.
APPEARANCE_COOKIE = "vool_appearance"
APPEARANCE_THEMES = ("dark", "light", "system")
APPEARANCE_TEXT_SCALES = (100, 112, 125)

_LIGHT_TOKENS = """
  color-scheme: light;
  --bg:#f3f1ed; --chat:#f9f8f6; --panel:#ffffff; --panel-solid:#ffffff;
  --field:#ece9e4; --active:#e6e2dc; --user:#e9e4dc;
  --ink:#1f1d1a; --text:#1f1d1a; --muted:#5c5750; --border:#d6d1c9;
  --accent:#6a5941; --accent2:#7b6a51; --accent-ink:#ffffff;
  --accent-rgb:106,89,65; --accent-soft:rgba(var(--accent-rgb),.12);
  --success:#15803d; --ok:var(--success); --bad:#b42318; --warn:#a15c07;
  --live:#16a34a; --live-rgb:22,163,74;
  --sig-ok:#16a34a; --sig-warn:#df8b00; --sig-bad:#dc2e2e;
  --mk-bg:#ebe8e3; --mk-border:#cdc7be; --shadow:rgba(0,0,0,.12); --bg-elev:#ffffff;
  /* Tokens the dark page never defines (its rules fall back to a fixed dark colour): the toast,
     the Skills & Plugins store. */
  --bg2:#ffffff; --fg:#1f1d1a; --surface:#ffffff; --warning:#a15c07;
"""

# The few chat-page parts that paint a fixed dark colour instead of a palette token. Selectors keep
# the page rule's own id so they outrank it.
_LIGHT_FIXED_RULES = (
    (".model-lane.auto", "color:#5b4b86; background:#ece7f6;"),
    (".model-lane.cloud", "color:#2f4f7a; background:#e3ebf5;"),
    # Status words tinted for a dark backdrop take the light palette's own status colours.
    (".proof-chip .pc-state-incomplete, :LIGHT .p-firstparty, :LIGHT .att-chip .att-warn, "
     ":LIGHT .pop-prov .pp-paid", "color:var(--warn);"),
    (".proof-chip .pc-state-unverified, :LIGHT .set-status.err, :LIGHT #updateChip.upd-warn, "
     ":LIGHT .att-chip .att-error, :LIGHT .tc-mode.bypass",
     "color:var(--bad);"),
    (".pop-prov .pp-free", "color:var(--success);"),
    (".pop-prov .pp-unknown, :LIGHT .council-live .cl-state, :LIGHT .council-cell .cv.none", "color:var(--accent);"),
    ("#input::placeholder", "color:var(--muted);"),
    # Setup's "Saved" mark: the light palette's green is just under 4.5:1 on the cream page.
    (".mk-saved", "color:#166534;"),
    # The browser's own blue clear button in Settings search, in the page's muted ink instead.
    ("#search::-webkit-search-cancel-button", "filter:grayscale(1) opacity(.65);"),
    # The model menu's provider box is tinted blue for a dark backdrop; on light, the accent.
    (".pop-prov", "background:rgba(var(--accent-rgb),.06);"),
    # Contacts' primary button writes a fixed dark ink for the bright dark-theme accent.
    (".vc-btn.vc-primary", "color:var(--accent-ink);"),
    ("#companionLayer .vn-bubble-title", "color:var(--ink);"),
    ("#companionLayer .vn-caption", "background:rgba(255,255,255,.94); border-color:var(--border);"),
    # The pet's status tones are pale for a dark backdrop; on light, darken the same hue.
    ("#companionLayer .vn-bubble-activity", "color:color-mix(in srgb, var(--vn-tone, #94a3b8) 50%, #1f1d1a);"),
    ("#companionLayer .vn-caption.vn-show, :LIGHT #companionLayer .vool-ninja:hover .vn-caption, "
     ":LIGHT #companionLayer .vool-ninja:focus-visible .vn-caption",
     "color:color-mix(in srgb, var(--vn-tone, #94a3b8) 50%, #1f1d1a);"),
    # The bubble outline: the status tones are cool slates for a dark backdrop; on the warm page the
    # outline keeps the hue but leans to the warm border colour.
    ("#companionLayer .vn-bubble, :LIGHT #companionLayer .vn-bubble::after",
     "border-color:color-mix(in srgb, var(--vn-tone, #94a3b8) 45%, #cdc7be);"),
)


def _light_rules(prefix: str) -> str:
    # ":LIGHT" marks the start of each further selector in a group, so every one gets the prefix.
    return "\n".join(
        f"{prefix} {selector.replace(':LIGHT ', prefix + ' ')} {{ {body} }}" for selector, body in _LIGHT_FIXED_RULES
    )


# The calm light counterpart of the dark palette: the same warm neutrals and muted earth accent,
# never a bright or electric colour. "Same as this computer" follows the operating system's own setting.
# The explicit Light choice alone, for a page whose light look is the host's call (setup, framed).
LIGHT_ONLY_PALETTE_CSS = ':root[data-theme="light"] {' + _LIGHT_TOKENS + "}\n" + _light_rules(':root[data-theme="light"]')

LIGHT_PALETTE_CSS = (
    LIGHT_ONLY_PALETTE_CSS + "\n"
    '@media (prefers-color-scheme: light) { :root[data-theme="system"] {' + _LIGHT_TOKENS + "}\n"
    + _light_rules(':root[data-theme="system"]') + " }"
)


def parse_appearance(raw: str | None) -> tuple[str, int]:
    """``"light.112"`` -> ``("light", 112)``. Anything unknown falls back to dark at normal size."""
    theme, _, text = str(raw or "").partition(".")
    theme = theme if theme in APPEARANCE_THEMES else "dark"
    try:
        scale = int(text)
    except ValueError:
        scale = 100
    return theme, (scale if scale in APPEARANCE_TEXT_SCALES else 100)


def appearance_from_cookie_header(raw_cookie: str | None) -> tuple[str, int]:
    # Read only our own cookie, the way the page script does: a parser that stops at the first
    # cookie it cannot read (another local app's JSON value, a space) would serve the default look
    # while the page itself reads the person's choice.
    for part in str(raw_cookie or "").split(";"):
        name, sep, value = part.strip().partition("=")
        if sep and name == APPEARANCE_COOKIE:
            try:  # decoded like the page's decodeURIComponent: a broken escape means no choice
                value = unquote(value.strip().strip('"'), errors="strict")
            except UnicodeDecodeError:
                value = ""
            return parse_appearance(value)
    return parse_appearance("")


APPEARANCE_FILE = "appearance.json"


def _appearance_file():
    from core.runtime_paths import data_path

    return data_path(APPEARANCE_FILE)


def saved_appearance() -> tuple[str, int] | None:
    """The choice saved by Settings, or None when none was saved (or the file cannot be read)."""
    import json

    try:
        data = json.loads(_appearance_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("theme") not in APPEARANCE_THEMES:
        return None
    return parse_appearance(f"{data.get('theme')}.{data.get('text')}")


def save_appearance(theme: object, text: object) -> tuple[str, int]:
    """Keep one choice for every VOOL window and every restart; returns what was stored.

    An unknown theme or size is refused (ValueError) rather than silently stored as the default."""
    import json
    import os

    theme_s = str(theme or "")
    try:
        scale = int(text)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        raise ValueError("unknown text size") from None
    if theme_s not in APPEARANCE_THEMES:
        raise ValueError("unknown theme")
    if scale not in APPEARANCE_TEXT_SCALES:
        raise ValueError("unknown text size")
    path = _appearance_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps({"theme": theme_s, "text": scale}) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return theme_s, scale


def page_appearance(raw_cookie: str | None) -> tuple[str, int]:
    """The look one page render uses: the saved choice, else the page's own cookie, else dark."""
    return saved_appearance() or appearance_from_cookie_header(raw_cookie)


def appearance_html_attrs(appearance: tuple[str, int] | None) -> str:
    """The attributes the page's ``<html>`` tag carries for one appearance (empty for the default)."""
    theme, scale = appearance or ("dark", 100)
    theme, scale = parse_appearance(f"{theme}.{scale}")
    attrs = ""
    if theme != "dark":
        attrs += f' data-theme="{theme}"'
    if scale != 100:
        attrs += f' style="--vool-text-scale:{scale / 100:g}"'
    return attrs


# Live switching inside an open page: Settings saves the choice on the server (/api/appearance), writes
# the cookie for a plain browser tab, and tells every other open VOOL page (the chat window, a framed
# setup) on a same-origin BroadcastChannel, so a change shows at once without a reload. A page that
# opens, comes back from the page cache or gets focus asks the server again, so a window that missed
# the broadcast still shows the saved choice. The page's look on load is what the server painted
# on <html>; the cookie is never read over it. Embedded INSIDE each page's own script.
APPEARANCE_JS = """
(function () {
  var NAME = '%(cookie)s', THEMES = %(themes)s, SCALES = %(scales)s, root = document.documentElement;
  var URL_ = '/api/appearance';
  function clean(v) {
    v = v || {};
    var theme = THEMES.indexOf(v.theme) >= 0 ? v.theme : 'dark';
    var text = Number(v.text); if (SCALES.indexOf(text) < 0) text = 100;
    return { theme: theme, text: text };
  }
  function current() {
    var scale = parseFloat(root.style.getPropertyValue('--vool-text-scale'));
    return clean({ theme: root.getAttribute('data-theme') || 'dark', text: scale ? Math.round(scale * 100) : 100 });
  }
  function apply(v) {
    var c = clean(v);
    if (c.theme === 'dark') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', c.theme);
    if (c.text === 100) root.style.removeProperty('--vool-text-scale'); else root.style.setProperty('--vool-text-scale', String(c.text / 100));
    return c;
  }
  function writeCookie(c) {
    try { document.cookie = NAME + '=' + c.theme + '.' + c.text + '; path=/; max-age=31536000; SameSite=Strict'; } catch (e) {}
  }
  var pending = 0, saving = Promise.resolve();
  function sync() {
    if (typeof fetch !== 'function' || pending) return;
    try {
      fetch(URL_, { cache: 'no-store', credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { if (!pending && j && j.saved) apply(j); })
        .catch(function () {});
    } catch (e) {}
  }
  var channel = null;
  try { channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('vool-appearance') : null; } catch (e) { channel = null; }
  if (channel) channel.onmessage = function (e) { apply(e && e.data); };
  // Node (used to run page scripts headless) keeps a process alive while a channel is open; a page does not.
  if (channel && typeof channel.unref === 'function') channel.unref();
  window.addEventListener('focus', sync);
  window.addEventListener('pageshow', function (e) { if (e && e.persisted) sync(); });
  sync();
  window.VoolAppearance = {
    get: current,
    // Resolves true once the server kept the choice for every window and restart, false when it
    // could not (the look still applies to the open windows).
    set: function (next) {
      var c = clean(Object.assign({}, current(), next || {}));
      writeCookie(c);
      apply(c);
      if (channel) { try { channel.postMessage(c); } catch (e) {} }
      if (typeof fetch !== 'function') return Promise.resolve(false);
      pending += 1;
      // Each save carries the whole choice, so saves go one after another: two quick picks (theme,
      // then text size) must reach the server in the order they were made, or the older one wins.
      var done = saving.then(function () {
        return fetch(URL_, { method: 'POST', cache: 'no-store', credentials: 'same-origin',
                             headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) });
      })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { return !!(j && j.saved && j.theme === c.theme && Number(j.text) === c.text); })
        .catch(function () { return false; })
        .then(function (ok) { pending -= 1; return ok; });
      saving = done;
      return done;
    }
  };
})();
""" % {"cookie": APPEARANCE_COOKIE, "themes": list(APPEARANCE_THEMES), "scales": list(APPEARANCE_TEXT_SCALES)}
