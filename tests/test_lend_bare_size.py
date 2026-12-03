"""The decoder ceiling stands on the median bare interpreter, not on whichever launch came first."""


def test_bare_size_is_the_median_of_its_samples(monkeypatch):
    from core.lend import task_worker

    M = 1024 * 1024
    # Shaped like the macOS CI job on 96990dd7: one launch read 146 MiB above the rest.
    readings = iter([401204 * M, 401058 * M, 401069 * M, 401061 * M, 401066 * M])
    monkeypatch.setattr(task_worker, '_bare_sample', lambda: next(readings))
    assert task_worker.bare_size() == 401066 * M


def test_one_low_launch_does_not_starve_the_decoder(monkeypatch):
    from core.lend import task_worker

    readings = iter([700, 1000, 1010, 990, 1005])
    monkeypatch.setattr(task_worker, '_bare_sample', lambda: next(readings))
    assert task_worker.bare_size() == 1000


def test_decoder_starts_under_its_ceiling_from_a_bare_launcher(monkeypatch):
    import subprocess
    import sys

    from core.lend import task_worker

    ceiling = 64 * 1024 ** 3
    monkeypatch.setattr(task_worker, 'DECODER_CEILING', ceiling)
    seen = []
    real_run = subprocess.run
    monkeypatch.setattr(task_worker.subprocess, 'run', lambda argv, **kw: seen.append((argv, kw)) or real_run(argv, **kw))
    result = task_worker.run_decoder(
        [sys.executable, '-I', '-c', 'import resource;print(resource.getrlimit(resource.RLIMIT_AS)[0])'],
        capture_output=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert int(result.stdout) == ceiling
    # The ceiling is lowered after a fresh exec, never in a forked copy of the worker.
    argv, kwargs = seen[0]
    assert 'preexec_fn' not in kwargs
    assert argv[:4] == [sys.executable, '-I', '-S', '-c'] and argv[5] == str(ceiling)


def test_decoder_needs_an_absolute_program_and_a_ceiling(monkeypatch):
    import pytest

    from core.lend import task_worker

    monkeypatch.setattr(task_worker, 'DECODER_CEILING', None)
    with pytest.raises(OSError):
        task_worker.run_decoder(['/bin/true'])
    monkeypatch.setattr(task_worker, 'DECODER_CEILING', 64 * 1024 ** 3)
    with pytest.raises(OSError):
        task_worker.run_decoder(['ffmpeg', '-version'])
