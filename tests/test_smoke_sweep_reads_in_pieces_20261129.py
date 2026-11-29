"""The release smoke's file sweep finds a phrase anywhere in a file without reading the file whole.

The smoke HOME is also the bundled Ollama's model folder, so the sweep reads the multi-GB model blob. Read in one
go it starved the app on the 14 GB Intel runner (b0a34043) and the app closed itself under the next checks.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]


def _smoke():
    spec = importlib.util.spec_from_file_location("macos_bundle_smoke_sweep", REPO / "ops/macos_bundle_smoke.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("offset", range(0, 12))
def test_a_phrase_across_two_pieces_is_found(tmp_path, offset):
    smoke = _smoke()
    path = tmp_path / "blob"
    path.write_bytes(b"x" * offset + b"silver birch" + b"y" * 7)
    assert smoke._file_holds(path, b"silver birch", chunk=5)
    assert not smoke._file_holds(path, b"silver birches", chunk=5)


def test_the_sweep_never_reads_more_than_one_piece_at_a_time(tmp_path, monkeypatch):
    smoke = _smoke()
    home = tmp_path / "home"
    (home / "blobs").mkdir(parents=True)
    (home / "blobs" / "model").write_bytes(b"\0" * (3 << 20) + b"PIN is 4821")
    (home / "clean.txt").write_text("nothing here")
    reads = []
    real_open = Path.open

    def counting_open(self, mode="r", *args, **kwargs):
        handle = real_open(self, mode, *args, **kwargs)
        if "b" in mode:
            read = handle.read

            def counted(size=-1):
                reads.append(size)
                return read(size)
            handle.read = counted
        return handle

    monkeypatch.setattr(Path, "open", counting_open)
    monkeypatch.setattr(Path, "read_bytes", lambda self: pytest.fail("the sweep read a whole file"))
    assert smoke.files_holding(home, "PIN is 4821") == ["blobs/model"]
    assert reads and all(0 < size <= smoke.SWEEP_CHUNK_BYTES for size in reads)
