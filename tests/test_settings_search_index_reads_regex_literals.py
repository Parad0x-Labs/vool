"""The settings search index reads each panel's text by brace depth. A regex literal holding "//" is not a
comment: read as one, it ate the line's closing braces and one panel's keys were indexed under another (CI on
#405: "Telegram" found the local models panel, not Phone access)."""
from __future__ import annotations

from core.settings_search_index import _functions


def test_a_regex_with_slashes_ends_its_function_where_the_brace_does() -> None:
    script = (
        "function first(row) {\n"
        "  const a = { address: String(row.url).replace(/^https?:\\/\\//, '').replace(/\\/.*$/, '') };\n"
        "  return a;\n"
        "}\n"
        "function second() { return T('phone.bot_title'); }\n"
    )
    found = _functions(script)
    assert set(found) == {"first", "second"}
    assert "phone.bot_title" not in found["first"]
    assert found["second"].strip().endswith("}")


def test_division_is_not_read_as_a_regex() -> None:
    script = "function f(a, b) { const half = a / 2; const q = b / a; return { half, q }; }\nfunction g() { return 1; }\n"
    found = _functions(script)
    assert set(found) == {"f", "g"}
    assert "return 1" not in found["f"]
