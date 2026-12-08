"""Standalone fixed job program, copied into private scratch before confinement.

No runtime imports, tool dispatch, provider clients or input-selected commands.
"""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import signal
import subprocess
import sys
import threading
import time
import warnings
import zipfile
from pathlib import Path
from xml.etree import ElementTree

# Address-space growth allowed after the fixed program has started and before guest bytes are read.
# Inputs are at most 10 MiB and photos at most 20 MP, so a legitimate job stays well inside it.
MEMORY_HEADROOM = 512 * 1024 * 1024


def watchdog(seconds):
    parent = os.getppid()
    deadline = time.monotonic() + seconds

    def watch():
        while time.monotonic() < deadline and os.getppid() == parent:
            time.sleep(0.1)
        Path('deadline').touch()
        try:
            # The trusted launcher gives this recorded worker its own session.
            # Stop its decoders as well, including when the supervisor died.
            os.killpg(os.getpgrp(), signal.SIGKILL)
        finally:
            os._exit(2)

    threading.Thread(target=watch, daemon=True).start()


# A bare interpreter -- no site, no ctypes -- waits on its stdin while the worker measures it. It used to
# measure itself, which meant importing ctypes and loading libproc first: the baseline then included that
# probe's own mappings, a bare decoder started below it, and the macOS CI job measured a decoder growing
# past the headroom (CI #716, tests/lend/test_jobs.py).
BARE = "import sys\nsys.stdout.write('r')\nsys.stdout.flush()\nsys.stdin.read(1)\n"


def mapped_size(pid=None):
    import ctypes

    info = (ctypes.c_uint64 * 12)()
    proc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
    # PROC_PIDTASKINFO: struct proc_taskinfo is 96 bytes; pti_virtual_size is its first field.
    target = os.getpid() if pid is None else pid
    if proc.proc_pidinfo(target, 4, ctypes.c_uint64(0), info, ctypes.sizeof(info)) != ctypes.sizeof(info):
        raise OSError('worker memory size unavailable')
    return info[0]


#: How many bare interpreters ``bare_size`` measures; the lowest stands for where a decoder can start.
BARE_SAMPLES = 5


def _sample_limit():
    """The limit a bare sample starts under: this process's size plus the headroom, never above a limit
    this process already has, which a child cannot raise (macOS CI on #332: measured after the worker's
    own limit, every sample failed to start)."""
    import resource

    limit = mapped_size() + MEMORY_HEADROOM
    hard = resource.getrlimit(resource.RLIMIT_AS)[1]
    return limit if hard == resource.RLIM_INFINITY else min(limit, hard)


def _bare_sample(limit=None):
    # The bare interpreter starts under an address-space limit, as every decoder does: without one it
    # maps about 146 MiB more (macOS CI on #315 and #331). The launcher sets the limit, then becomes it.
    limit = _sample_limit() if limit is None else limit
    child = subprocess.Popen([sys.executable, '-I', '-S', '-c', DECODER_LAUNCH, str(limit),
                              sys.executable, '-I', '-S', '-c', BARE], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        ready = child.stdout.read(1)
        if ready != b'r':
            raise OSError('decoder memory size unavailable')
        return mapped_size(child.pid)
    finally:
        with contextlib.suppress(Exception):
            child.stdin.close()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def bare_size(samples=BARE_SAMPLES):
    """The mapped size of a bare interpreter, measured from outside while it waits: the lowest of
    ``samples`` launches.

    On macOS a launch starts in one of two places about 140 MiB apart, and which one is a coin toss per
    launch. A decoder's ceiling stands on this size, so on the higher one a decoder that started at the
    lower one could grow the headroom plus that gap: the median did so whenever most samples read high
    (macOS CI on #335: samples high, decoder low, a 600 MiB allocation under a 512 MiB headroom was
    allowed). On the lowest, growth stays within the headroom wherever the decoder starts; one that starts
    high has the headroom less the gap."""
    limit = _sample_limit()
    return min(_bare_sample(limit) for _ in range(samples))


#: The ceiling a decoder this worker starts runs under (`run_decoder`), set by `limit_memory`.
DECODER_CEILING = None


def limit_memory(headroom=MEMORY_HEADROOM):
    """Bound this worker's growth and its decoders' growth to the headroom, each from where it starts.

    macOS refuses a small absolute RLIMIT_AS (a fresh process already maps hundreds of GiB of
    shared regions), so each ceiling is relative, and absolute once set. The worker's is its own
    mapped size plus the headroom. A decoder starts as a fresh process that maps less than this
    worker does, so its ceiling is a bare interpreter's size (measured from outside, see
    ``bare_size``) plus the headroom, set by a bare interpreter that then becomes the decoder (`run_decoder`).

    One ceiling for both, at the smaller size, left the worker the headroom minus its own start-up
    size over a bare interpreter: on the macOS CI job (42d3f4c44) every lent PDF and photo job ended
    "lend worker exited 1 (MemoryError)" inside its own fixed program. It bounds growth, not
    resident memory. Not measurable means not started: the job fails closed.
    """
    import resource

    global DECODER_CEILING
    # The baseline first: launching its probes grows this worker, and that growth must count in its
    # own size, not eat the headroom (macOS CI on #332: measured after the limit, the worker then
    # failed its own 400 MiB allocation).
    try:
        fresh = bare_size()
    except (subprocess.SubprocessError, ValueError) as exc:
        raise OSError('decoder memory size unavailable') from exc
    if fresh <= 0:
        raise OSError('decoder memory size unavailable')
    own = mapped_size()
    ceiling = own + headroom
    resource.setrlimit(resource.RLIMIT_AS, (ceiling, ceiling))
    if resource.getrlimit(resource.RLIMIT_AS) != (ceiling, ceiling):
        raise OSError('worker memory limit not applied')
    DECODER_CEILING = min(own, fresh) + headroom


# Lowers the address-space ceiling in a fresh, bare interpreter and then becomes the decoder. The
# ceiling used to be set in the forked child before exec: that child is a copy of the worker, which by
# then maps more than a decoder's ceiling, macOS refuses an RLIMIT_AS below what a process already
# maps, and the decoder never started ("lend worker exited 1 (subprocess.SubprocessError)" on the
# recording jobs, macOS CI on #330 and #331). A bare interpreter starts below the ceiling; the limit
# survives the exec, so the decoder starts and grows under it.
DECODER_LAUNCH = ("import os,resource,sys\n"
                  "ceiling=int(sys.argv[1])\n"
                  "resource.setrlimit(resource.RLIMIT_AS,(ceiling,ceiling))\n"
                  "os.execv(sys.argv[2],sys.argv[2:])\n")


def run_decoder(argv, **kwargs):
    """`subprocess.run` for a decoder, under the decoder ceiling. Without one set, nothing is started."""
    if not DECODER_CEILING:
        raise OSError('decoder memory limit not set')
    program = os.fspath(argv[0])
    if not os.path.isabs(program):
        raise OSError('decoder path must be absolute')
    return subprocess.run([sys.executable, '-I', '-S', '-c', DECODER_LAUNCH, str(DECODER_CEILING), program,
                           *map(os.fspath, argv[1:])], **kwargs)


def clean_pdf(data, limits):
    from pypdf import PdfReader
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

    if data.startswith(b'%PDF'):
        reader = PdfReader(io.BytesIO(data), strict=True)
        if reader.is_encrypted or len(reader.pages) > 100:
            raise ValueError('document limit')
        text = '\n\n'.join(page.extract_text() or '' for page in reader.pages)
    elif data.startswith(b'PK'):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            item = archive.getinfo('word/document.xml')
            if item.file_size > 2*1024*1024:
                raise ValueError('document limit')
            xml = archive.read(item)
            if b'<!ENTITY' in xml or b'<!DOCTYPE' in xml:
                raise ValueError('entities')
            tree = ElementTree.fromstring(xml)
            ns = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
            text = '\n'.join(''.join(n.itertext()) for n in tree.iter(ns+'p'))
    else:
        text = data.decode('utf-8', errors='strict')
    if not text.strip() or len(text) > limits['max_length']:
        raise ValueError('text limit')
    font = Path('/System/Library/Fonts/Supplemental/Arial Unicode.ttf')
    if not font.exists():
        import reportlab

        font = Path(reportlab.__file__).parent/'fonts/Vera.ttf'
    face = TTFont('LendBody', str(font))
    if any(ord(ch) not in face.face.charToGlyph for ch in text if not ch.isspace()):
        raise ValueError('unsupported glyph')
    pdfmetrics.registerFont(face)
    style = ParagraphStyle('body', fontName='LendBody', fontSize=11, leading=16, splitLongWords=True)
    from xml.sax.saxutils import escape

    story = []
    for block in text.splitlines():
        if block:
            story.append(Paragraph(escape(block), style))
        else:
            story.append(Spacer(1, 8))
    out = io.BytesIO()
    SimpleDocTemplate(out, title='Document', author='', pageCompression=1).build(story)
    result = out.getvalue()
    checked = PdfReader(io.BytesIO(result), strict=True)
    if not checked.pages or len(checked.pages) > 200:
        raise ValueError('output limit')
    return result, 'document.pdf'


def contact_sheet(data, limits):
    from PIL import Image, ImageOps
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas

    warnings.simplefilter('error', Image.DecompressionBombWarning)
    Image.MAX_IMAGE_PIXELS = 20000000
    members = [data]
    if data.startswith(b'PK'):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            items = archive.infolist()
            if not 1 <= len(items) <= min(100, limits['max_length']):
                raise ValueError('photo count')
            if any(i.is_dir() or i.file_size > limits['max_bytes'] for i in items):
                raise ValueError('member size')
            if sum(i.file_size for i in items) > limits['max_bytes']:
                raise ValueError('expanded size')
            # Nothing is extracted by filename. Links, path traversal, and
            # remote references remain meaningless bytes in the archive.
            members = [archive.read(i) for i in items]
    out = io.BytesIO()
    pdf = canvas.Canvas(out, pagesize=(595, 842), pageCompression=1)
    for index, raw in enumerate(members):
        if index and index % 6 == 0:
            pdf.showPage()
        with Image.open(io.BytesIO(raw)) as image:
            if image.format not in {'JPEG', 'PNG', 'WEBP'}:
                raise ValueError('photo format')
            image.load()
            # Shrink first, then turn and convert the small copy: turning and converting the full photo made two
            # more full-size copies, and a set of large photos hit the worker's memory ceiling before its time
            # limit ("lend worker exited 1 (MemoryError)", CI macOS Dec 8). Palette images are converted first, so
            # the shrink is not limited to nearest-neighbour.
            if image.mode in {'1', 'P'}:
                image = image.convert('RGBA' if 'transparency' in image.info else 'RGB')
            image.thumbnail((1000, 1000))
            image = ImageOps.exif_transpose(image).convert('RGB')
            x = 30 + (index % 2)*280
            y = 590 - ((index % 6)//2)*270
            pdf.drawImage(ImageReader(image), x, y, width=255, height=230,
                          preserveAspectRatio=True, anchor='c')
            pdf.drawString(x, y-16, str(index+1))
    pdf.save()
    return out.getvalue(), 'contact-sheet.pdf'


def recording(limits):
    # An explicit local-only input/output invocation. No playlist can fetch
    # anything: sockets are denied, and only this scratch is writable.
    import shutil

    probe = shutil.which('ffprobe', path='/opt/homebrew/bin:/usr/local/bin')
    ffmpeg = shutil.which('ffmpeg', path='/opt/homebrew/bin:/usr/local/bin')
    duration = run_decoder([probe, '-v', 'error', '-show_entries', 'format=duration',
                            '-of', 'default=nw=1:nk=1', 'input.bin'], capture_output=True,
                           check=True, timeout=limits['max_seconds'])
    seconds = float(duration.stdout)
    if not 0 < seconds <= min(3600, limits['max_length']) or limits['trim_start'] >= seconds:
        raise ValueError('recording length')
    run_decoder([ffmpeg, '-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe',
                 '-i', 'input.bin', '-ss', str(limits['trim_start']), '-t', str(limits['trim_length']),
                 '-map_metadata', '-1', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', 'output.bin'],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=limits['max_seconds'])
    return Path('output.bin').read_bytes(), 'recording.wav'


def main():
    started = time.monotonic()
    seconds = float(sys.argv[2])
    # The trusted parent records our exact process identity before allowing
    # any guest bytes into a parser. A cut during spawn cannot leave an
    # unrecorded parser running after the parent disappears.
    deadline = time.monotonic()+1
    while not Path('start.ok').exists():
        if time.monotonic() >= deadline or os.getppid() == 1:
            os._exit(2)
        time.sleep(.01)
    watchdog(max(.001, seconds-(time.monotonic()-started)))
    limit_memory()
    sys.path.insert(0, sys.argv[1])
    limits = json.loads(Path('terms.json').read_text())
    data = Path('input.bin').read_bytes()
    if len(data) > limits['max_bytes']:
        raise ValueError('input limit')
    capability = limits['capability']
    if capability == 'clean_pdf':
        result, name = clean_pdf(data, limits)
    elif capability == 'contact_sheet':
        result, name = contact_sheet(data, limits)
    elif capability == 'recording':
        result, name = recording(limits)
    else:
        raise ValueError('unavailable capability')
    if not result or len(result) > 10*1024*1024:
        raise ValueError('output limit')
    Path('output.bin').write_bytes(result)
    print(json.dumps({'name': name, 'sha256': hashlib.sha256(result).hexdigest()}))


if __name__ == '__main__':
    main()
