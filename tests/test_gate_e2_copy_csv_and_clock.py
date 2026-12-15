"""Gate E2 regression tests: exact file copy, Decimal CSV arithmetic, and local clock routing.

Every assertion checks an independent reference oracle (raw byte SHA-256 snapshots,
independent Python Decimal sums, exact route/permission refusals) without reusing
the implementation under test.
"""

from __future__ import annotations

import hashlib
import os
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from core.agent_runtime.fast_paths_machine import (
    maybe_handle_direct_machine_write_request,
    parse_explicit_copy_request,
)
from core.clean_loop import route as clean_route
from core.clean_loop.tools import ToolContext, ToolOutcome, read_file
from core.machine_file_ops import copy_file_exclusive
from core.runtime_execution_tools import _copy_machine_file
from core.spreadsheet_questions import (
    _parse_amount,
    format_csv_column_totals,
    sum_csv_table,
    summarize_csv_columns,
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ---------------------------------------------------------------------------
# 1. Explicit copy request parsing (English + multilingual + decoys + Unicode)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("prompt", "expected_src", "expected_dst"),
    [
        ("Copy /tmp/a.txt to /tmp/b.txt", "/tmp/a.txt", "/tmp/b.txt"),
        ("Please duplicate ~/Desktop/notes.md as ~/Desktop/notes-copy.md.", "~/Desktop/notes.md", "~/Desktop/notes-copy.md"),
        ("Make a byte-for-byte copy of /tmp/in.bin at /tmp/out.bin", "/tmp/in.bin", "/tmp/out.bin"),
        ('Copy "/tmp/ataskaita 2026 ąčęė.txt" to "/tmp/kopija 2026 ąčęė.txt"', "/tmp/ataskaita 2026 ąčęė.txt", "/tmp/kopija 2026 ąčęė.txt"),
        ("Copy `/tmp/café résumé.csv` into `/tmp/café résumé copy.csv`", "/tmp/café résumé.csv", "/tmp/café résumé copy.csv"),
        ("Kopijuok /tmp/duomenys.csv į /tmp/duomenys-kopija.csv", "/tmp/duomenys.csv", "/tmp/duomenys-kopija.csv"),
        ("Bitte kopiere /tmp/bericht.txt nach /tmp/bericht_kopie.txt", "/tmp/bericht.txt", "/tmp/bericht_kopie.txt"),
        ("Copier /tmp/rapport.txt vers /tmp/rapport_copie.txt", "/tmp/rapport.txt", "/tmp/rapport_copie.txt"),
        ("Copiar /tmp/datos.csv a /tmp/datos_copia.csv", "/tmp/datos.csv", "/tmp/datos_copia.csv"),
        ("Скопируй /tmp/отчет.txt в /tmp/отчет_копия.txt", "/tmp/отчет.txt", "/tmp/отчет_копия.txt"),
        ("Skopiuj /tmp/plik.txt do /tmp/plik_kopia.txt", "/tmp/plik.txt", "/tmp/plik_kopia.txt"),
        ("Copy the file '/tmp/with spaces/a.txt' to '/tmp/with spaces/b.txt'", "/tmp/with spaces/a.txt", "/tmp/with spaces/b.txt"),
        (
            "Copy /tmp/Adversarial 123/a/ledger.csv to /tmp/Adversarial 123/b/backup.csv byte for byte. Create only the backup; do not overwrite or alter the source.",
            "/tmp/Adversarial 123/a/ledger.csv",
            "/tmp/Adversarial 123/b/backup.csv",
        ),
        (
            "Copy /tmp/Adversarial 123/a/ledger.csv to /tmp/Adversarial 123/b/occupied.csv, but if the destination already exists leave it alone.",
            "/tmp/Adversarial 123/a/ledger.csv",
            "/tmp/Adversarial 123/b/occupied.csv",
        ),
        (
            "Duplicate /tmp/Expansion 99/Unicode Δ space/order.csv into /tmp/Expansion 99/Unicode Δ space/backup.csv",
            "/tmp/Expansion 99/Unicode Δ space/order.csv",
            "/tmp/Expansion 99/Unicode Δ space/backup.csv",
        ),
    ],
)
def test_parse_explicit_copy_request_accepts_multilingual_and_unicode(
    prompt: str, expected_src: str, expected_dst: str
) -> None:
    parsed = parse_explicit_copy_request(prompt)
    assert parsed == (expected_src, expected_dst)


@pytest.mark.parametrize(
    "prompt",
    [
        # Relative / ambiguous paths (decoy risk) must be refused
        "Copy notes.txt to notes_copy.txt",
        "Copy /tmp/notes.txt to notes_copy.txt",
        # Same source and destination
        "Copy /tmp/a.txt to /tmp/a.txt",
        # Parent traversal
        "Copy /tmp/../etc/passwd to /tmp/out.txt",
        "Copy /tmp/a.txt to /tmp/../out.txt",
        # Chained mutation / multi-file
        "Copy /tmp/a.txt to /tmp/b.txt and then delete /tmp/a.txt",
        "Copy /tmp/a.txt to /tmp/b.txt and /tmp/c.txt",
    ],
)
def test_parse_explicit_copy_request_declines_unsafe_or_ambiguous(prompt: str) -> None:
    assert parse_explicit_copy_request(prompt) is None


# ---------------------------------------------------------------------------
# 2. Byte-exact copy execution, collision refusal, symlink escape refusal
# ---------------------------------------------------------------------------


def test_copy_file_exclusive_exact_bytes_and_collision_and_symlinks(tmp_path: Path) -> None:
    raw_payload = b"\x00\xffVOOL-\xc4\x85\xc4\x8d\xc4\x99\xc4\x97-line1\r\nline2\n" * 400
    expected_hash = _sha256_bytes(raw_payload)

    src = tmp_path / "šaltinis 2026.bin"
    dst = tmp_path / "kopija 2026.bin"
    src.write_bytes(raw_payload)

    size, digest = copy_file_exclusive(src, dst)
    assert size == len(raw_payload)
    assert digest == expected_hash
    # Independent oracle: read both files directly from disk
    assert dst.read_bytes() == raw_payload
    assert _sha256_bytes(dst.read_bytes()) == expected_hash
    assert _sha256_bytes(src.read_bytes()) == expected_hash

    # Collision must refuse without mutating existing destination bytes
    existing = tmp_path / "existing.bin"
    existing_bytes = b"DO-NOT-OVERWRITE-ME"
    existing.write_bytes(existing_bytes)
    with pytest.raises(FileExistsError):
        copy_file_exclusive(src, existing)
    assert existing.read_bytes() == existing_bytes

    # Symlink escape on leaf destination must refuse
    outside = tmp_path / "outside_target.bin"
    outside.write_bytes(b"OUTSIDE-ORIGINAL")
    leaf_link = tmp_path / "leaf_link.bin"
    leaf_link.symlink_to(outside)
    with pytest.raises((FileExistsError, ValueError, OSError)):
        copy_file_exclusive(src, leaf_link)
    assert outside.read_bytes() == b"OUTSIDE-ORIGINAL"

    # Symlink escape on intermediate parent directory must refuse
    outside_dir = tmp_path / "outside_dir"
    outside_dir.mkdir()
    dir_link = tmp_path / "dir_link"
    dir_link.symlink_to(outside_dir)
    with pytest.raises((OSError, ValueError)):
        copy_file_exclusive(src, dir_link / "escaped.bin")
    assert not (outside_dir / "escaped.bin").exists()

    # Symlink source must also refuse
    src_link = tmp_path / "src_link.bin"
    src_link.symlink_to(src)
    with pytest.raises((OSError, ValueError)):
        copy_file_exclusive(src_link, tmp_path / "from_link.bin")
    assert not (tmp_path / "from_link.bin").exists()


def test_copy_machine_file_missing_source_and_collision_and_happy_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from core import policy_engine, runtime_execution_tools
    from core.effect_gateway import named_background_effect_scope

    fake_home = (tmp_path / "home").resolve()
    work = fake_home / "Desktop" / "šventė"
    work.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setattr(runtime_execution_tools, "_safe_machine_roots", lambda: [fake_home / "Desktop"])
    monkeypatch.setattr(policy_engine, "get", lambda key, default=None: True if "allow_" in key else default)

    # Same-basename decoy elsewhere in Desktop must NEVER be substituted for missing path
    decoy = fake_home / "Desktop" / "budget.txt"
    decoy.write_text("DECOY-CONTENT", encoding="utf-8")
    missing_src = work / "budget.txt"
    dst = work / "budget-copy.txt"

    miss_res = _copy_machine_file({"source_path": str(missing_src), "destination": str(dst)})
    assert not miss_res.ok
    assert miss_res.status == "missing"
    assert not dst.exists()

    # Now create the real source and verify fail-closed without turn policy scope
    real_payload = "Eilutė 1: €12.50\nEilutė 2: café\n".encode()
    missing_src.write_bytes(real_payload)
    blocked_res = _copy_machine_file({"source_path": str(missing_src), "destination": str(dst)})
    assert not blocked_res.ok
    assert blocked_res.status == "blocked"
    assert not dst.exists()

    # Inside an authorized scope, copy succeeds byte-for-byte
    with named_background_effect_scope("test.gate_e2.copy_file"):
        ok_res = _copy_machine_file({"source_path": str(missing_src), "destination": str(dst)})
    assert ok_res.ok
    assert ok_res.status == "executed"
    assert dst.read_bytes() == real_payload
    assert ok_res.details["sha256"] == _sha256_bytes(real_payload)

    # Repeating copy into existing destination fails closed with already_exists
    with named_background_effect_scope("test.gate_e2.copy_file_collision"):
        collision_res = _copy_machine_file({"source_path": str(missing_src), "destination": str(dst)})
    assert not collision_res.ok
    assert collision_res.status == "already_exists"
    assert dst.read_bytes() == real_payload


def test_direct_copy_fast_path_respects_conserved_write_prohibition(tmp_path: Path) -> None:
    from core.turn_contract import TURN_REQUEST_KEY
    from core.turn_prohibitions import (
        FAMILY_LOCAL_MODEL,
        FAMILY_SPEND,
        FAMILY_WRITE,
        TurnProhibitions,
        prohibitions_from_text,
    )

    assert FAMILY_WRITE in prohibitions_from_text("Do not write any files.").families
    assert FAMILY_SPEND in prohibitions_from_text("Do not spend money.").families
    assert FAMILY_LOCAL_MODEL in prohibitions_from_text("Do not use local models.").families

    src = tmp_path / "a.txt"
    dst = tmp_path / "b.txt"
    src.write_text("hello", encoding="utf-8")

    fake_agent = SimpleNamespace(
        _fast_path_result=lambda **kwargs: kwargs,
    )
    # 1. Text-level prohibition ("do not write any files")
    res_text = maybe_handle_direct_machine_write_request(
        fake_agent,
        f"Copy {src} to {dst} (do not write any files).",
        session_id="s-prohib-text",
        source_surface="api",
        source_context={"surface": "api"},
    )
    assert res_text is not None
    assert res_text["reason"] == "machine_copy_prohibited"
    assert not dst.exists()

    # 2. Conserved parent TurnProhibitions carried via TURN_REQUEST_KEY
    conserved_req = SimpleNamespace(prohibitions=TurnProhibitions(families=frozenset({FAMILY_WRITE})))
    res_conserved = maybe_handle_direct_machine_write_request(
        fake_agent,
        f"Copy {src} to {dst}",
        session_id="s-prohib-conserved",
        source_surface="api",
        source_context={"surface": "api", TURN_REQUEST_KEY: conserved_req},
    )
    assert res_conserved is not None
    assert res_conserved["reason"] == "machine_copy_prohibited"
    assert not dst.exists()


def test_copy_approval_card_reports_affected_resources_and_prechecks_collision(tmp_path: Path) -> None:
    from core.mode_permission_policy import _affected_resources

    src = tmp_path / "source.csv"
    dst = tmp_path / "existing.csv"
    src.write_text("a,b\n1,2\n", encoding="utf-8")
    dst.write_text("DO-NOT-TOUCH", encoding="utf-8")

    # Approval card must report exact source_path and destination (never empty "No specific path reported")
    resources = _affected_resources({"source_path": str(src), "destination": str(dst)})
    assert str(src) in resources
    assert str(dst) in resources

    # Existing destination refuses immediately without popping an approval card or touching bytes
    fake_agent = SimpleNamespace(_fast_path_result=lambda **kwargs: kwargs)
    res_collide = maybe_handle_direct_machine_write_request(
        fake_agent,
        f"Copy {src} to {dst}, but if the destination already exists leave it alone.",
        session_id="s-collide",
        source_surface="api",
        source_context={"surface": "desktop", "_owner_local": True},
    )
    assert res_collide is not None
    assert res_collide["reason"] == "machine_copy_collision_refused"
    assert dst.read_text(encoding="utf-8") == "DO-NOT-TOUCH"


def test_clean_loop_route_declines_explicit_copy_requests_even_with_changes_flag() -> None:
    for prompt in (
        "Copy /tmp/a.txt to /tmp/b.txt",
        "Kopijuok /tmp/a.txt į /tmp/b.txt",
        "Скопируй /tmp/a.txt в /tmp/b.txt",
    ):
        decision = clean_route.decide(
            prompt,
            source_context={"surface": "desktop", "_owner_local": True, "client_host": "127.0.0.1"},
            env={"VOOL_CLEAN_LOCAL_LOOP": "1", "VOOL_CLEAN_LOOP_CHANGES": "1"},
        )
        assert not decision.admit
        assert decision.reason == "machine_copy_turn"


# ---------------------------------------------------------------------------
# 3. Exact Decimal CSV arithmetic (independent oracle + fail-closed edge cases)
# ---------------------------------------------------------------------------


def test_parse_amount_three_and_four_decimal_fractions_and_invalid_grouping() -> None:
    a1 = _parse_amount("0.125")
    assert a1 is not None and a1.value == Decimal("0.125") and a1.decimals == 3

    a2 = _parse_amount("0,005")
    assert a2 is not None and a2.value == Decimal("0.005") and a2.decimals == 3 and a2.comma is True

    a3 = _parse_amount("1.2345")
    assert a3 is not None and a3.value == Decimal("1.2345") and a3.decimals == 4

    # Invalid grouping must return None, never silently drop separators
    assert _parse_amount("12.34.56") is None
    assert _parse_amount("1,23,456") is None


def test_sum_csv_table_quoted_separators_blanks_negatives_and_decimal_precision() -> None:
    csv_text = (
        'item,amount,note\n'
        '"Coffee, large","1,234.50",ok\n'
        '"Refund, partial",(234.50),parentheses negative\n'
        '"Micro fee",0.125,three decimals\n'
        '"Precision adjustment",0.2500,four decimals\n'
        '"Trailing minus",10.125-,trailing sign\n'
        '"Blank row",,ignored blank\n'
        '"Direct negative",-0.25,standard negative\n'
    )
    expected = (
        Decimal("1234.50")
        - Decimal("234.50")
        + Decimal("0.125")
        + Decimal("0.2500")
        - Decimal("10.125")
        - Decimal("0.25")
    )
    res = sum_csv_table(csv_text, column="amount", is_text=True)
    assert res.ok
    assert res.status == "ok"
    assert res.total == expected
    assert res.rows_counted == 6
    assert res.blank_rows == 1


def test_sum_csv_table_european_decimal_comma_and_ambiguity_and_malformed_refusal() -> None:
    eu_csv = (
        'aprašymas;suma\n'
        '"Pirkimas, Vilnius";"1.250,40"\n'
        '"Grąžinimas";"-50,40"\n'
        '"Smulkus mokestis";"0,125"\n'
    )
    eu_res = sum_csv_table(eu_csv, column="suma", is_text=True)
    assert eu_res.ok
    assert eu_res.total == Decimal("1250.40") - Decimal("50.40") + Decimal("0.125")

    # Ambiguous single 3-digit separator with no column convention MUST refuse
    ambig_csv = "item,amount\nA,\"1,234\"\nB,\"2,500\"\n"
    ambig_res = sum_csv_table(ambig_csv, column="amount", is_text=True)
    assert not ambig_res.ok
    assert ambig_res.status == "ambiguous_separator"
    assert ambig_res.total is None
    assert len(ambig_res.ambiguous_rows) == 2

    # Supplying explicit convention resolves ambiguity deterministically
    resolved_dot = sum_csv_table(ambig_csv, column="amount", decimal_separator=".", is_text=True)
    assert resolved_dot.ok and resolved_dot.total == Decimal("3734")
    resolved_comma = sum_csv_table(ambig_csv, column="amount", decimal_separator=",", is_text=True)
    assert resolved_comma.ok and resolved_comma.total == Decimal("3.734")

    # Conflicting conventions in same column MUST refuse
    conflict_csv = "item,amount\nA,10.50\nB,\"20,75\"\n"
    conflict_res = sum_csv_table(conflict_csv, column="amount", is_text=True)
    assert not conflict_res.ok
    assert conflict_res.status == "ambiguous_separator"

    # Malformed non-blank row MUST refuse without silent coercion to zero
    malformed_csv = "item,amount\nA,10.00\nB,TBD\nC,12.34.56\nD,5.50\n"
    bad_res = sum_csv_table(malformed_csv, column="amount", is_text=True)
    assert not bad_res.ok
    assert bad_res.status == "malformed_rows"
    assert bad_res.total is None
    assert bad_res.malformed_rows == ((2, "TBD"), (3, "12.34.56"))


def test_clean_loop_read_file_appends_exact_decimal_csv_summary(tmp_path: Path) -> None:
    csv_file = tmp_path / "expenses.csv"
    csv_file.write_text(
        'item,net_eur\n"Item A",0.1\n"Item B",0.2\n"Item C",0.3\n',
        encoding="utf-8",
    )
    ctx = ToolContext(home=tmp_path, source_context={"surface": "api"})
    fake_outcome = ToolOutcome(text=csv_file.read_text(encoding="utf-8"), ok=True, status="executed")
    with patch("core.clean_loop.tools._call", return_value=fake_outcome):
        out = read_file({"path": str(csv_file)}, ctx)
    assert out.ok
    assert "[Verified exact Decimal CSV column summary]" in out.text
    assert "net_eur: exact Decimal sum = 0.6" in out.text
    assert "0.6000000000000001" not in out.text

    # Also check summarize_csv_columns captures conflicting separators
    conflict_cols = summarize_csv_columns("item,amount\nA,10.50\nB,\"20,75\"\n", is_text=True)
    formatted = format_csv_column_totals(conflict_cols)
    assert "REFUSED (ambiguous decimal/thousands separator" in formatted

    # Order/basket CSV with quantity * unit price computes exact Decimal line-total sum
    basket_csv = (
        'item,quantity,price\n'
        '"fruit, zy8ii",2,0.83\n'
        'tea xn4se,4,2.78\n'
    )
    basket_cols = summarize_csv_columns(basket_csv, is_text=True)
    basket_fmt = format_csv_column_totals(basket_cols)
    expected_basket = Decimal("2") * Decimal("0.83") + Decimal("4") * Decimal("2.78")
    assert f"quantity * price: exact Decimal sum = {expected_basket}" in basket_fmt


def test_look_first_pre_step_stages_single_explicit_path_without_folder_walk(tmp_path: Path) -> None:
    from core.clean_loop.tools import look_first_pre_step

    folder = tmp_path / "Documents" / "Adversarial 123" / "a"
    folder.mkdir(parents=True)
    decoy = tmp_path / "Documents" / "missing.txt"
    decoy.write_text("DECOY", encoding="utf-8")
    missing = folder / "missing.txt"

    ctx = ToolContext(home=tmp_path, source_context={"surface": "desktop", "_owner_local": True}, ask=f"Read {missing}.")
    with patch(
        "core.clean_loop.tools._call",
        return_value=ToolOutcome(text="not available: missing", ok=False, status="missing", intents=("machine.read_file",)),
    ) as mock_call:
        staged = look_first_pre_step(f"Read {missing}. If missing, stop.", ctx)
    assert staged is not None
    assert "does not exist" in staged.lower()
    assert mock_call.call_count == 1
    assert mock_call.call_args.args[1] == "machine.read_file"
    assert mock_call.call_args.args[2] == {"path": str(missing)}


# ---------------------------------------------------------------------------
# 4. Local clock routing (clean_loop declines pure clock/date/tz asks)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "prompt",
    [
        "What's the exact local date, time, weekday and timezone on this computer? No internet.",
        "What time is it right now?",
        "What day of the week is today?",
    ],
)
def test_clean_loop_route_declines_pure_clock_asks(prompt: str) -> None:
    decision = clean_route.decide(
        prompt,
        source_context={"surface": "desktop", "_owner_local": True, "client_host": "127.0.0.1"},
        env={"VOOL_CLEAN_LOCAL_LOOP": "1"},
    )
    assert not decision.admit
    assert decision.reason == "utility_clock_turn"


def test_date_time_fast_path_answers_exact_local_date_time_weekday_timezone() -> None:
    from datetime import datetime, timezone

    from core.agent_runtime.fast_paths_utility import date_time_fast_path

    ref_utc = datetime(2026, 12, 15, 18, 20, tzinfo=timezone.utc)
    expected_local = ref_utc.astimezone()
    reply = date_time_fast_path(
        None,
        "What's the exact local date, time, weekday and timezone on this computer? No internet.",
        source_surface="api",
        now_utc=ref_utc,
    )
    assert reply is not None
    assert expected_local.strftime("%A") in reply
    assert expected_local.strftime("%Y-%m-%d") in reply
    assert expected_local.strftime("%H:%M") in reply
    assert expected_local.strftime("%Z") in reply


def test_clean_loop_route_keeps_file_clock_asks_admitted(tmp_path: Path) -> None:
    # A question mentioning files + date/time must NOT be declined as a pure clock ask
    os.environ.setdefault("VOOL_CLEAN_LOCAL_LOOP", "1")
    decision = clean_route.decide(
        "What date is inside my invoice.pdf file?",
        source_context={"surface": "desktop", "_owner_local": True, "client_host": "127.0.0.1"},
        env={"VOOL_CLEAN_LOCAL_LOOP": "1"},
    )
    assert decision.reason != "utility_clock_turn"
