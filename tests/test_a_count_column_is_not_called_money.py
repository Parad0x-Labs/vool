"""A column of counts is not money, so the money lane does not total it as money.

Mac recheck on main e7a7e77d (qwen3:8b, csv-insights on): a sales log with the columns week, product_line and units
was answered "Money received across the whole file: ..." because "units" was the one numeric column, and a number
alone was read as money. Money in a table is written as money somewhere in its first cells (a currency mark, a sign
or cents) or sits under a header that names it; whole unsigned numbers under any other header are counts. A table
with no money is not a totals-of-money question, so the lane steps aside and the turn reads the file as it is.
"""
from __future__ import annotations

from pathlib import Path

import pytest

from core.execution.constants import SpreadsheetQuestion

SALES_LOG = """week,product_line,units
2026-W01,Field,6
2026-W01,Kettle,27
2026-W02,Field,24
2026-W02,Lantern,6
2026-W03,Kettle,
"""

SCORES = """Date,Player,Points
2026-10-02,Ana,12
2026-10-09,Ben,30
2026-10-16,Ana,7
"""


def _question(**fields) -> SpreadsheetQuestion:
    base = dict(file_words=(), month=None, year=None, date_from=None, date_to=None, direction="both", exclude=())
    base.update(fields)
    return SpreadsheetQuestion(**base)


def _write(tmp_path: Path, name: str, content: str) -> str:
    path = tmp_path / name
    path.write_text(content, encoding="utf-8")
    return str(path)


@pytest.mark.parametrize(("name", "content"), [("sales.csv", SALES_LOG), ("league.csv", SCORES)])
def test_counts_under_their_own_header_are_not_money(tmp_path, name, content):
    from core.spreadsheet_questions import summarize

    summary = summarize(_write(tmp_path, name, content), _question())
    assert summary.ok is False and summary.no_money_column is True
    assert "Money received" not in summary.reply and "Money out" not in summary.reply


@pytest.mark.parametrize(
    ("header", "cells"),
    [
        ("Total", ("-4", "120", "-35")),          # a sign: money leaving the account
        ("Kwota", ("4.20", "120.00", "35.10")),   # cents, under a header in any language
        ("Betrag", ("€4", "€120", "€35")),          # a currency mark
        ("", ("-4", "120", "-35")),               # a bank export's nameless column, weighed on its numbers
    ],
)
def test_money_written_as_money_is_still_totalled(tmp_path, header, cells):
    from core.spreadsheet_questions import summarize

    rows = "\n".join(f"2026-10-0{day},SHOP {day},{cell}" for day, cell in enumerate(cells, start=1))
    summary = summarize(_write(tmp_path, "bank.csv", f"Date,Description,{header}\n{rows}\n"), _question())
    assert summary.ok is True, summary.reply
    assert summary.no_money_column is False


def test_beside_a_count_the_column_written_as_money_is_the_money(tmp_path):
    from core.spreadsheet_questions import summarize

    shop = "Date,Item,Qty,Price\n2026-10-01,Tea,2,3.50\n2026-10-02,Jam,1,4.25\n"
    summary = summarize(_write(tmp_path, "shop.csv", shop), _question())
    assert summary.ok is True and summary.amount_column == "Price", summary.reply


def test_the_money_lane_steps_aside_for_a_table_with_no_money(monkeypatch, tmp_path):
    import core.agent_runtime.fast_paths_machine as fpm
    from core.runtime_execution_tools import _machine_find_file

    home = tmp_path / "home"
    for place in ("Downloads", "Documents", "Desktop"):
        (home / place).mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setattr(
        fpm, "execute_authorized_runtime_tool",
        lambda intent, args, source_context=None: _machine_find_file({"name": args["name"]}, workspace_root=home),
    )
    (home / "Downloads" / "allotment-shop-sales.csv").write_text(SALES_LOG, encoding="utf-8")
    assert fpm.answer_spreadsheet_question(_question(file_words=("sales",)), source_context={}) is None
