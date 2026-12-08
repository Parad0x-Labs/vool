"""A lent job runs below the owner's own VOOL, so a guest's heavy decode cannot starve the owner's requests."""
from __future__ import annotations

import subprocess
import sys
import time
from types import SimpleNamespace

import psutil
import pytest

from core.lend import worker
from core.lend.terms import LendError


def test_the_worker_starts_below_the_owners_priority_before_it_may_begin(tmp_path, monkeypatch):
    seen: dict = {}

    def confined(argv, *, scratch, on_start, **_kwargs):
        process = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], start_new_session=True)
        try:
            assert not (scratch/'start.ok').exists()
            on_start(process)
            # The priority is in place by the time the worker is told it may start.
            seen['nice'] = psutil.Process(process.pid).nice()
            seen['go'] = (scratch/'start.ok').exists()
        finally:
            process.kill()
            process.wait()
        return SimpleNamespace(returncode=1, stdout=b'', stderr=b'')

    monkeypatch.setattr(worker, 'available', lambda capability: True)
    monkeypatch.setattr(worker, 'runtime_reads', lambda: ())
    monkeypatch.setattr(worker, 'runtime_files', lambda: ())
    monkeypatch.setattr(worker, 'command', lambda directory, value: ['worker'])
    monkeypatch.setattr(worker, 'run_confined', confined)
    terms = {'capability': 'contact_sheet', 'max_seconds': 5, 'expires': int(time.time()*1000)+60_000}
    with pytest.raises(LendError):
        worker.execute(tmp_path, b'input', terms, job_id='a'*32)
    assert seen == {'nice': worker.WORKER_NICENESS, 'go': True}
