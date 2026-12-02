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
