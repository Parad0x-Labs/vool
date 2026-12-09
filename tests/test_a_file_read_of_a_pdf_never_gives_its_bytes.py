"""A read_file of a PDF never gives the PDF's raw bytes, and never reads the PDF behind the PDF reader's back.

Mac recheck on main e7a7e77d (qwen3:8b, from source): with pdf-document-review and pdf-share-check on, the model
reached the PDFs through workspace.read_file and machine.read_file and got "%PDF-1.x ... stream ..." as the file's
"text": the NUL sniff passed them, since a PDF often carries no NUL byte up front. A PDF's text has one reader,
pdf.extract_text (pdf.ocr for a scan), under its own permit and failures; read_file now names the file as a PDF and
points to that reader, and refuses other binary formats by their opening bytes. Wording and file names are fresh.
"""
from __future__ import annotations

import zipfile
from pathlib import Path

import pytest

from tests.reader_fixtures import pdf_with_text, scanned_pdf

_LINES = ["Allotment plot 14 lease", "Rent: 42.00 per season", "Tenant: R. Okafor"]


@pytest.fixture
def home(tmp_path, monkeypatch):
    root = tmp_path / "home"
    (root / "Downloads").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(root))
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: root))
    return root


def _machine_read(path: Path):
    from core.runtime_execution_tools import _read_machine_file

    return _read_machine_file({"path": str(path)})


def _workspace_read(root: Path, rel: str):
    from core.runtime_execution_tools import _read_file

    return _read_file({"path": rel}, workspace_root=root)


def _says_pdf_reader_and_no_bytes(result, shown: str) -> None:
    assert result.ok is False
    assert result.status == "pdf_needs_pdf_reader"
    assert shown in result.response_text and "pdf.extract_text" in result.response_text
    for noise in ("%PDF", "endobj", "stream", "Rent: 42.00"):
        assert noise not in result.response_text


def test_the_machine_reader_points_a_pdf_to_the_pdf_reader(home):
    pdf = home / "Downloads" / "plot-14-lease.pdf"
    pdf.write_bytes(pdf_with_text(_LINES))
    _says_pdf_reader_and_no_bytes(_machine_read(pdf), "plot-14-lease.pdf")


def test_the_workspace_reader_points_a_pdf_to_the_pdf_reader(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    (root / "lease.pdf").write_bytes(pdf_with_text(_LINES))
    _says_pdf_reader_and_no_bytes(_workspace_read(root, "lease.pdf"), "lease.pdf")


def test_a_scanned_pdf_is_pointed_to_ocr_and_gives_no_bytes(home):
    pdf = home / "Downloads" / "permit-scan.pdf"
    pdf.write_bytes(scanned_pdf(["PERMIT 0093"]))
    result = _machine_read(pdf)
    assert result.ok is False and result.status == "pdf_needs_pdf_reader"
    assert "pdf.ocr" in result.response_text and "%PDF" not in result.response_text


def test_the_pdf_tool_still_reads_the_text_read_file_points_to(home):
    from core.pdf_tools import extract_text

    pdf = home / "Downloads" / "plot-14-lease.pdf"
    pdf.write_bytes(pdf_with_text(_LINES))
    assert "Tenant: R. Okafor" in str(extract_text(str(pdf)).get("text") or "")


@pytest.mark.parametrize("name", ["notes.docx", "photo.png", "skill.zip"])
def test_other_binary_formats_are_not_handed_on_as_text(home, name):
    target = home / "Downloads" / name
    if name.endswith((".docx", ".zip")):
        with zipfile.ZipFile(target, "w") as archive:
            archive.writestr("word/document.xml", "<w:t>hello</w:t>")
    else:
        target.write_bytes(b"\x89PNG\r\n\x1a\n" + b"IHDR" + b"x" * 64)
    result = _machine_read(target)
    assert result.ok is False and result.status == "binary_file"


def test_plain_text_still_reads_as_before(home):
    note = home / "Downloads" / "seed-list.txt"
    note.write_text("beans\nchard\n", encoding="utf-8")
    result = _machine_read(note)
    assert result.ok and "chard" in result.response_text
