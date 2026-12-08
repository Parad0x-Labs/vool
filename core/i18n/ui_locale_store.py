"""The app language the person picked, kept by VOOL itself for every window and every restart.

The language picker used to live only in the page's ``vool_ui_locale`` cookie. The Mac app's
windows share a WebKit store that is thrown away on quit, so a reopened Settings or a restart
started with no cookie and showed English again, the same way the theme was lost
(core/ui_palette.py keeps the theme in ``appearance.json`` for that reason). The picker now
saves its choice here as well; the cookie stays for a plain browser tab.

One precedence for every reader (page renders, the turn's bound locale, the wallet):
``?ui_locale=`` > the saved choice > the cookie > English (core.web.api.service._ui_locale_choice).
"""
from __future__ import annotations

import json
import os

UI_LOCALE_FILE = "ui_locale.json"


def _ui_locale_file():
    from core.runtime_paths import data_path

    return data_path(UI_LOCALE_FILE)


def _supported(tag: object) -> str:
    """The supported app-language tag ``tag`` names, or "" when it names none."""
    from core.i18n.catalog import SOURCE_LOCALE
    from core.i18n.locales import negotiate_ui_locale, ui_catalog_tags

    text = str(tag or "").strip()
    if not text:
        return ""
    if text.lower() == SOURCE_LOCALE:
        return SOURCE_LOCALE
    negotiated = negotiate_ui_locale(text)
    if negotiated != SOURCE_LOCALE and negotiated in ui_catalog_tags():
        return negotiated
    return ""


def saved_ui_locale() -> str:
    """The language saved by the picker, or "" when none was saved (or the file cannot be read)."""
    try:
        data = json.loads(_ui_locale_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(data, dict):
        return ""
    return _supported(data.get("locale"))


def save_ui_locale(tag: object) -> str:
    """Keep one app language for every window and restart; returns what was stored.

    A tag that names no app language is refused (ValueError), never stored as English."""
    locale = _supported(tag)
    if not locale:
        raise ValueError("unknown language")
    path = _ui_locale_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps({"locale": locale}) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return locale
