"""A contact sheet of large photos stays well inside the worker's memory ceiling.

Turning and converting each full-size photo before shrinking it made two more full-size copies per photo; a set of
16 MP photos then hit the worker's address-space ceiling before its time limit (CI macOS, Dec 8: "lend worker exited 1
(MemoryError)"). The sheet now shrinks each photo first. Measured on Linux, where RLIMIT_AS counts what the process
maps: the old order needed about 200 MiB over the worker's start-up size for this set, the new one about 100 MiB.
"""
from __future__ import annotations

import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]

PROBE = textwrap.dedent('''
    import io, resource, sys, zipfile
    from PIL import Image
    photo = io.BytesIO()
    Image.new('RGB', (4000, 4000), 'green').save(photo, format='PNG')
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, 'w') as zipped:
        for n in range(50):
            zipped.writestr(f'{n}.png', photo.getvalue())
    import reportlab.pdfgen.canvas  # loaded before the ceiling, as in the worker
    from core.lend import task_worker
    own = int(open('/proc/self/statm').read().split()[0]) * resource.getpagesize()
    ceiling = own + 150 * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_AS, (ceiling, ceiling))
    output, name = task_worker.contact_sheet(archive.getvalue(), {'max_length': 100, 'max_bytes': 10 * 1024 * 1024})
    assert name == 'contact-sheet.pdf' and output.startswith(b'%PDF'), name
    print('ok')
''')


@pytest.mark.skipif(not Path('/proc/self/statm').exists(), reason='measures the mapped size through /proc (Linux)')
def test_fifty_large_photos_fit_in_well_under_the_workers_headroom():
    result = subprocess.run([sys.executable, '-c', PROBE], cwd=ROOT, capture_output=True, text=True, timeout=300)
    assert result.returncode == 0 and result.stdout.strip() == 'ok', result.stderr[-2000:]


def test_a_turned_photo_is_still_turned_after_the_shrink(tmp_path):
    import io
    import zipfile

    from PIL import Image

    from core.lend import task_worker

    photo = Image.new('RGB', (3000, 1500), 'red')
    exif = photo.getexif()
    exif[0x0112] = 6  # stored sideways: shown 1500 wide, 3000 tall
    raw = io.BytesIO()
    photo.save(raw, format='JPEG', exif=exif.tobytes())
    palette = io.BytesIO()
    Image.new('P', (2000, 2000)).save(palette, format='PNG')
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, 'w') as zipped:
        zipped.writestr('turned.jpg', raw.getvalue())
        zipped.writestr('palette.png', palette.getvalue())
    seen = []
    import reportlab.lib.utils as utils

    original = utils.ImageReader

    class Reader(original):
        def __init__(self, image):
            seen.append((image.size, image.mode))
            super().__init__(image)

    utils.ImageReader = Reader
    try:
        output, _name = task_worker.contact_sheet(archive.getvalue(), {'max_length': 100, 'max_bytes': 10 * 1024 * 1024})
    finally:
        utils.ImageReader = original
    assert output.startswith(b'%PDF')
    assert seen == [((500, 1000), 'RGB'), ((1000, 1000), 'RGB')]
