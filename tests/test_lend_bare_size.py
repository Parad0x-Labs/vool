"""The decoder ceiling stands on the lowest bare interpreter, so a decoder never grows past the headroom."""


def test_bare_size_is_the_lowest_of_its_samples(monkeypatch):
    from core.lend import task_worker

    M = 1024 * 1024
    # Shaped like the macOS CI job on 96990dd7: one launch read 146 MiB above the rest.
    readings = iter([401204 * M, 401058 * M, 401069 * M, 401061 * M, 401066 * M])
    monkeypatch.setattr(task_worker, '_bare_sample', lambda *_limit: next(readings))
    monkeypatch.setattr(task_worker, 'mapped_size', lambda pid=None: 400000 * 1024 * 1024)
    assert task_worker.bare_size() == 401058 * M


def test_most_launches_reading_high_do_not_widen_the_decoder_ceiling(monkeypatch):
    from core.lend import task_worker

    M = 1024 * 1024
    # Shaped like the macOS CI job on #335: three of five launches read in the higher place, the
    # decoder then started in the lower one and was allowed a 600 MiB allocation.
    readings = iter([401204 * M, 401196 * M, 401067 * M, 401204 * M, 401068 * M])
    monkeypatch.setattr(task_worker, '_bare_sample', lambda *_limit: next(readings))
    monkeypatch.setattr(task_worker, 'mapped_size', lambda pid=None: 400000 * M)
    decoder_start = 401069 * M
    room = task_worker.bare_size() + task_worker.MEMORY_HEADROOM - decoder_start
    assert room <= task_worker.MEMORY_HEADROOM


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


def test_each_bare_sample_starts_under_a_limit(monkeypatch):
    import sys

    from core.lend import task_worker

    launched = []

    class Child:
        pid = 4242

        def __init__(self, argv, **_kw):
            import io

            launched.append(argv)
            self.stdout, self.stdin = io.BytesIO(b'r'), io.BytesIO()

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(task_worker.subprocess, 'Popen', Child)
    monkeypatch.setattr(task_worker, 'mapped_size', lambda pid=None: 1000)
    assert task_worker._bare_sample(5000) == 1000
    # The launcher lowers the limit, then becomes the bare interpreter that is measured.
    assert launched[0][:6] == [sys.executable, '-I', '-S', '-c', task_worker.DECODER_LAUNCH, '5000']
    assert launched[0][6:] == [sys.executable, '-I', '-S', '-c', task_worker.BARE]


def test_a_sample_limit_never_asks_above_the_current_limit(monkeypatch):
    import resource

    from core.lend import task_worker

    monkeypatch.setattr(task_worker, 'mapped_size', lambda pid=None: 10 ** 15)
    hard = resource.getrlimit(resource.RLIMIT_AS)[1]
    expected = 10 ** 15 + task_worker.MEMORY_HEADROOM
    assert task_worker._sample_limit() == (expected if hard == resource.RLIM_INFINITY else min(expected, hard))
    monkeypatch.setattr(resource, 'getrlimit', lambda _which: (4096, 8192))
    assert task_worker._sample_limit() == 8192
