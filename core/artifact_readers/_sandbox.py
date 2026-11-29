"""How a reader is allowed to run an external decoder: confined, bounded, offline -- or not at all.

A document reader is the one place in this runtime where *hostile bytes chosen by someone else*
are handed to a complex C parser. ffmpeg, libarchive, PDFKit and Vision are all excellent and all
have had memory-safety CVEs. So the decoder does not get the machine, and where the machine cannot
enforce that, the decoder does not run:

* **Confinement is a precondition, not a preference.** Without an OS sandbox this module refuses
  ``ReaderUnavailable`` *before* spawning anything. Scrubbing the environment and setting rlimits
  is neither network nor filesystem confinement, and a build that only did those would be running
  untrusted parsers with the operator's whole home directory readable. Every capability report
  derives from :func:`confinement_available`, so a machine without it reports those formats
  BLOCKED rather than quietly reading them unconfined.
* **No network.** The profile denies every outbound socket. A PDF with a remote XObject, a DOCX
  with a linked image, an HLS playlist inside a video container -- none can fetch, because the
  process that would fetch cannot open a socket.
* **Scoped reads.** The operator's home, other volumes, ``/private/etc``, the system keychains,
  other processes' temporary containers and every sibling scratch directory are denied. What is
  left is this extraction's own scratch directory plus the system framework tree the decoder needs
  in order to start. A decoder cannot read the file it was not given.
* **Scoped writes.** One per-extraction scratch directory. Nothing else -- including the scratch
  directories of other extractions running at the same moment.
* **Bounded output, CPU, files and wall clock**, enforced *while* the decoder runs: stdout and
  stderr are drained in chunks against separate caps, and passing either kills the process group
  immediately rather than after this process has already buffered the flood.
* **A kill is a typed error.** Never a partial result presented as a complete one.

Two bounds are deliberately NOT claimed. ``ulimit -v``/``RLIMIT_AS`` is not settable on macOS
(measured 2026-09-03), so there is no address-space ceiling; and the profile allows reading the
system framework tree, because a dynamically linked binary that cannot read its own libraries
aborts before ``main``. Both are stated here rather than implied away.
"""

from __future__ import annotations

import contextlib
import errno
import os
import platform
import selectors
import shutil
import signal
import subprocess
import tempfile
import time
from collections.abc import Iterator, Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path

from . import _landlock
from ._limits import (
    EXTRACTION_TIMEOUT_S,
    MAX_SCRATCH_BYTES,
    MAX_SCRATCH_SCAN_ENTRIES,
    SCRATCH_POLL_SECONDS,
    SUBPROCESS_CPU_SECONDS,
    SUBPROCESS_MAX_ADDRESS_SPACE_BYTES,
    SUBPROCESS_MAX_OPEN_FILES,
    SUBPROCESS_MAX_OUTPUT_BYTES,
    SUBPROCESS_MAX_STDERR_BYTES,
    SUBPROCESS_TIMEOUT_S,
)
from ._types import ReaderFailed, ReaderRefused, ReaderUnavailable

_SANDBOX_EXEC = "/usr/bin/sandbox-exec"
_SHELL = "/bin/sh"

#: The ONLY paths whose file CONTENT a decoder may read, beyond its own scratch directory and
#: whatever the caller grants explicitly. Measured, not guessed: each entry is here because a real
#: decoder failed without it (2026-09-03), and the set was checked against `/bin/cat`, `bsdtar`,
#: `ffprobe`, `ffmpeg`, PDFKit and Vision.
#:
#: These are executable, library and framework trees -- not user data. `(literal "/")` is the root
#: DIRECTORY entry (an `opendir`, needed for path resolution), never the bytes of any file.
_RUNTIME_DATA_SUBPATHS: tuple[str, ...] = (
    "/usr/lib",                 # dylibs
    "/usr/share",               # ICU, timezone and locale data
    "/System",                  # frameworks, and the dyld cache on current macOS
    "/bin",
    "/usr/bin",
    "/sbin",
    "/private/var/db/dyld",     # dyld cache on older macOS
    "/opt/homebrew/bin",        # ffmpeg / ffprobe themselves
    "/opt/homebrew/lib",        # and the libraries they link
    "/opt/homebrew/Cellar",
    "/opt/homebrew/opt",
)
#: Homebrew's prefix on Intel Macs is /usr/local, where video.py already looks for ffmpeg; without
#: these trees the Intel ffmpeg is found but cannot load its libraries. Granted on x86_64 only, so
#: Apple Silicon keeps the measured set above. Mirrors those four trees; not yet measured on Intel.
_INTEL_HOMEBREW_DATA_SUBPATHS: tuple[str, ...] = (
    "/usr/local/bin",
    "/usr/local/lib",
    "/usr/local/Cellar",
    "/usr/local/opt",
)
_RUNTIME_DATA_LITERALS: tuple[str, ...] = (
    "/",                        # the root directory entry, for path resolution
    "/dev/null",
    "/dev/zero",
    "/dev/urandom",
    "/dev/random",
    "/dev/dtracehelper",
)


def _runtime_data_subpaths() -> tuple[str, ...]:
    if platform.machine().lower() == "x86_64":
        return _RUNTIME_DATA_SUBPATHS + _INTEL_HOMEBREW_DATA_SUBPATHS
    return _RUNTIME_DATA_SUBPATHS


def _profile(*, scratch: str, extra_read: Sequence[str], allow_gpu: bool,
             allow_mach_lookup: bool = True, allow_child_signals: bool = False,
             extra_read_files: Sequence[str] = ()) -> str:
    """Deny by default; keep execution working; allow file CONTENT only where it is needed.

    The distinction that matters, and the one an earlier version of this file got wrong:

    * **Execution, library mapping and path resolution stay broad.** A dynamically linked binary
      that cannot map its own libraries aborts before ``main``, with no diagnostic at all -- an
      allowlist that omits one framework path looks exactly like a crashing decoder.
    * **File CONTENT is denied everywhere and re-granted by allowlist.** ``file-read-data`` is
      revoked across the whole filesystem and returned only for the runtime trees above, this
      extraction's scratch directory, and whatever the caller explicitly asks for.

    The previous shape -- allow everything, then deny a list of familiar private directories --
    was not an extraction-only policy, and a review demonstrated it: a synthetic file in an
    unrelated ``/private/var/tmp`` directory was read in full, because that directory was simply
    not on the list. A blacklist answers "which secrets did we think of"; this answers "what does
    the decoder need".
    """
    lines = [
        "(version 1)",
        "(deny default)",
        "(deny network*)",
        "(allow process-fork)",
        "(allow process-exec*)",
        "(allow sysctl-read)",
    ]
    if allow_mach_lookup:
        lines.append("(allow mach-lookup)")
    if allow_child_signals:
        # An inherited sandbox instance only; never the unsandboxed host or
        # another worker. Used by an offline worker's parent-death watchdog.
        lines.append("(allow signal (target same-sandbox))")
        # The same worker measures the mapped size of a bare interpreter it started, to set the
        # memory ceiling its decoders inherit (core/lend/task_worker.bare_size). Its own sandbox only.
        lines.append("(allow process-info* (target same-sandbox))")
    if allow_gpu:
        # Vision's recognizer runs on the GPU/Neural Engine and cannot open those devices without
        # this. Measured: without it VNRecognizeTextRequest fails with a generic ObjC error and
        # OCR returns nothing -- which would have read as "the scan had no text". OCR path only.
        lines.append("(allow iokit-open)")
    # Metadata, execution and mapping: broad, because the loader needs them and they expose
    # existence and size, never contents.
    lines.append('(allow file-read* (subpath "/"))')
    # Contents: nothing, anywhere...
    lines.append('(deny file-read-data (subpath "/"))')
    # ...except these. Last-match-wins, so this is the complete content-read set.
    allowed = [f'(literal "{path}")' for path in _RUNTIME_DATA_LITERALS]
    allowed += [f'(subpath "{path}")' for path in _runtime_data_subpaths()]
    allowed.append(f'(subpath "{scratch}")')
    allowed += [f'(subpath "{path}")' for path in extra_read]
    # Single files, never their directory: a framework Python's shared library sits directly in its
    # version directory, beside Resources and Headers, and granting that directory would grant the
    # whole interpreter prefix.
    allowed += [f'(literal "{path}")' for path in extra_read_files]
    lines.append("(allow file-read-data " + " ".join(allowed) + ")")
    # WRITES ARE SCRATCH-ONLY, with no caller-supplied widening. There used to be an
    # `extra_write` parameter, and the one decoder that used it (textutil, granted the per-user
    # temp directory) turned out to permit overwriting unrelated files there -- read denial does
    # not prevent mutation, and such writes are outside the scratch quota's scan. That decoder now
    # converts through stdout instead and needs no grant, so the parameter is gone rather than
    # left available for the next caller to reach for.
    lines.append(f'(allow file-write* (subpath "{scratch}"))')
    lines.append('(allow file-write-data (literal "/dev/null"))')
    return "\n".join(lines) + "\n"


@dataclass(frozen=True)
class SandboxResult:
    returncode: int
    stdout: bytes
    stderr: bytes
    #: Always True on a returned result: an unconfined run raises rather than returning one.
    network_confined: bool = True


# Linux confinement is bubblewrap. The decoder gets an empty mount namespace holding only the
# system's own program and library trees (read-only), the paths a caller names (read-only) and its
# scratch directory (read-write); every namespace is unshared, so it has no network, no view of
# other processes and no home folder. The same contract the macOS profile enforces by path.
#
# Three things the namespaces alone did not give, each measured 2026-10-29 on bubblewrap 0.9.0:
# * The root, /dev and a /tmp tmpfs were writable and outside the scratch quota's scan: 2.3 GB of
#   memory-backed files written by one decoder, exit 0. So there is no /tmp tmpfs (TMPDIR is the
#   scratch directory) and the root and /dev are remounted read-only once the binds are in place.
# * Run by root, bubblewrap keeps root's capabilities inside: the decoder remounted /usr read-write
#   and wrote a file the host could see. Every capability is dropped.
# * A decoder could create a nested user namespace holding every capability (the entry point of
#   most unprivileged kernel exploits). Refused where this bubblewrap can refuse it (0.8.0+).
_BWRAP_SYSTEM_READ = ("/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/etc/ld.so.cache",
                      "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives")


def _bwrap() -> str:
    for candidate in ("/usr/bin/bwrap", "/bin/bwrap"):
        if os.access(candidate, os.X_OK):
            return candidate
    return ""


_BWRAP_OPTIONS: dict[str, str] = {}


def _bwrap_supports(option: str) -> bool:
    if "help" not in _BWRAP_OPTIONS:
        try:
            shown = subprocess.run([_bwrap(), "--help"], stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
            _BWRAP_OPTIONS["help"] = (shown.stdout + shown.stderr).decode("utf-8", "replace")
        except (OSError, subprocess.SubprocessError):
            _BWRAP_OPTIONS["help"] = ""
    return option in _BWRAP_OPTIONS["help"]


def _bwrap_prefix(*, scratch: str, extra_read: Sequence[str]) -> list[str]:
    command = [_bwrap(), "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL"]
    if _bwrap_supports("--disable-userns"):
        command += ["--unshare-user", "--disable-userns"]
    command += ["--proc", "/proc", "--dev", "/dev"]
    for path in (*_BWRAP_SYSTEM_READ, *extra_read):
        if os.path.exists(path):
            command += ["--ro-bind", path, path]
    command += ["--bind", scratch, scratch, "--remount-ro", "/dev", "--remount-ro", "/"]
    return [*command, "--chdir", scratch, "--"]


_BWRAP_WORKS: dict[str, bool] = {}
_BWRAP_RECHECK_SECONDS = 30.0
_BWRAP_CHECKED_AT: dict[str, float] = {}


def _bwrap_works() -> bool:
    """Present is not enough: a kernel that refuses unprivileged namespaces makes bwrap exit 1.

    Only a pass is kept for good. A failure is checked again after a short wait, so a person who
    installs bubblewrap (the reply tells them to) can read the file without restarting VOOL."""
    if _BWRAP_WORKS.get("ok") is False and time.monotonic() - _BWRAP_CHECKED_AT.get("ok", 0.0) > _BWRAP_RECHECK_SECONDS:
        _BWRAP_WORKS.clear()
        _BWRAP_OPTIONS.clear()
    if "ok" not in _BWRAP_WORKS:
        ok = False
        if _bwrap() and os.access(_SHELL, os.X_OK):
            probe_dir = tempfile.mkdtemp(prefix="vool-bwrap-probe-")
            try:
                probe = subprocess.run([*_bwrap_prefix(scratch=probe_dir, extra_read=()), _SHELL, "-c", "true"],
                                       stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
                ok = probe.returncode == 0
            except (OSError, subprocess.SubprocessError):
                ok = False
            finally:
                shutil.rmtree(probe_dir, ignore_errors=True)
        _BWRAP_WORKS["ok"] = ok
        _BWRAP_CHECKED_AT["ok"] = time.monotonic()
    return _BWRAP_WORKS["ok"]


# Where bubblewrap cannot start -- stock Ubuntu 24.04 refuses unprivileged user namespaces through
# AppArmor, so every PDF was refused there -- the decoder is confined by the kernel's own Landlock
# plus a seccomp filter instead (_landlock.py). Same contract, no namespace and no privilege: reads
# only beneath the system trees above, the paths a caller names and its scratch; writes only in its
# scratch; no socket of any kind; no other process signalled, traced or read. bubblewrap stays first
# wherever it starts: it is the backend the 2026-10-29 review hardened, and its namespaces also hide
# the other processes. Landlock is checked the same way bubblewrap is: by confining a real child and
# watching it fail to read a file outside its scratch while it writes one inside.
_LANDLOCK_WORKS: dict[str, bool] = {}
_LANDLOCK_CHECKED_AT: dict[str, float] = {}


def _landlock_command(
    argv: Sequence[str], *, scratch: str, extra_read: Sequence[str], cpu_seconds: int, status_fd: int | None = None
) -> list[str]:
    return _landlock.command(
        argv,
        scratch=scratch,
        read=[*_BWRAP_SYSTEM_READ, *extra_read],
        cpu_seconds=cpu_seconds,
        address_space=SUBPROCESS_MAX_ADDRESS_SPACE_BYTES,
        file_size=MAX_SCRATCH_BYTES,
        open_files=SUBPROCESS_MAX_OPEN_FILES,
        status_fd=status_fd,
    )


def _launcher_status(descriptor: int) -> bytes:
    """What the launcher wrote on its status pipe: its refusal, or nothing once the decoder was
    exec'd. Read after the decoder exited, when no process holds the write end any more."""
    try:
        os.set_blocking(descriptor, False)
        return os.read(descriptor, 4096)
    except OSError:  # BlockingIOError included: nothing was written
        return b""
    finally:
        os.close(descriptor)


def _landlock_works() -> bool:
    """Whether a decoder started through the Landlock launcher is really held. Cached like bubblewrap:
    a pass for good, a failure checked again after a short wait."""
    if _LANDLOCK_WORKS.get("ok") is False and time.monotonic() - _LANDLOCK_CHECKED_AT.get("ok", 0.0) > _BWRAP_RECHECK_SECONDS:
        _LANDLOCK_WORKS.clear()
    if "ok" not in _LANDLOCK_WORKS:
        ok = False
        if _landlock.available() and os.access(_SHELL, os.X_OK):
            probe_dir = tempfile.mkdtemp(prefix="vool-landlock-probe-")
            canary_dir = tempfile.mkdtemp(prefix="vool-landlock-canary-")
            try:
                canary = Path(canary_dir) / "canary.txt"
                canary.write_text("CANARY\n", encoding="utf-8")
                script = 'cat "$1" 2>/dev/null; echo ok > "$2/inside" && echo WROTE'
                command = _landlock_command([os.path.realpath(_SHELL), "-c", script, "probe", str(canary), probe_dir],
                                            scratch=probe_dir, extra_read=(), cpu_seconds=10)
                probe = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=30, cwd=probe_dir,
                                       env={"PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8", "HOME": probe_dir, "TMPDIR": probe_dir},
                                       start_new_session=True)
                inside = Path(probe_dir) / "inside"
                ok = (probe.returncode == 0 and probe.stdout.strip() == b"WROTE"
                      and inside.is_file() and inside.read_text(encoding="utf-8") == "ok\n")
            except (OSError, subprocess.SubprocessError):
                ok = False
            finally:
                shutil.rmtree(probe_dir, ignore_errors=True)
                shutil.rmtree(canary_dir, ignore_errors=True)
        _LANDLOCK_WORKS["ok"] = ok
        _LANDLOCK_CHECKED_AT["ok"] = time.monotonic()
    return _LANDLOCK_WORKS["ok"]


def _linux_backend() -> str:
    """'bwrap' where bubblewrap starts, else 'landlock' where the kernel holds a decoder by itself,
    else '' (nothing runs)."""
    if _bwrap_works():
        return "bwrap"
    if _landlock_works():
        return "landlock"
    return ""


def confinement_backend() -> str:
    """Which sandbox a decoder runs in on this machine: 'sandbox-exec', 'bwrap', 'landlock' or ''."""
    if platform.system() == "Darwin":
        return "sandbox-exec" if os.path.exists(_SANDBOX_EXEC) and os.access(_SHELL, os.X_OK) else ""
    if platform.system() == "Linux":
        return _linux_backend()
    return ""


def confinement_available() -> bool:
    """Whether this machine can actually confine a decoder. Nothing external runs without it."""
    if platform.system() == "Darwin":
        return os.path.exists(_SANDBOX_EXEC) and os.access(_SHELL, os.X_OK)
    if platform.system() == "Linux":
        return bool(_linux_backend())
    return False


def confinement_unavailable_reason() -> str:
    if confinement_available():
        return ""
    if platform.system() == "Linux":
        if _landlock.abi_version() < _landlock.MIN_ABI:
            kernel = "this kernel has no Landlock sandbox VOOL can use (it needs Linux 6.2 or newer with Landlock on)"
        else:
            kernel = "this kernel's Landlock sandbox did not pass VOOL's start check"
        if not _bwrap():
            return f"the Linux sandbox (bubblewrap) is not installed on this computer, and {kernel}"
        return f"the Linux sandbox (bubblewrap) is installed but this system does not let it start, and {kernel}"
    if platform.system() != "Darwin":
        return f"process confinement for untrusted decoders is implemented for macOS and Linux only; this host is {platform.system()}"
    return "the macOS sandbox (/usr/bin/sandbox-exec) is not available on this machine"


def _remediation() -> str:
    if platform.system() != "Linux":
        return "Use a macOS host where the sandbox is available, or attach the content as text."
    if not _bwrap():
        return "On Linux, install bubblewrap (for example: sudo apt install bubblewrap) and try again, or paste the text instead."
    # Installed but refused: Ubuntu 24.04 blocks it by default. Installing it again changes nothing.
    return "Paste the text instead. Your system blocks the Linux sandbox that VOOL reads files in."


def require_confinement(fmt: str = "") -> None:
    """Raise BEFORE any decoder is spawned when this machine cannot confine it."""
    if confinement_available():
        return
    raise ReaderUnavailable(
        f"Reading this file needs an external decoder, and {confinement_unavailable_reason()}. "
        f"It was not read: this runtime does not run untrusted document parsers unconfined.",
        code="confinement_unavailable",
        remediation=_remediation(),
        fmt=fmt,
    )


# --- the extraction-wide budget -------------------------------------------------------------------


@dataclass
class ExtractionBudget:
    """One attachment's whole extraction: a deadline and a scratch quota, shared by every call.

    Per-call timeouts alone cannot bound a video that decodes 24 frames, each inside its own
    90-second limit. This deadline is what makes ``EXTRACTION_TIMEOUT_S`` a real ceiling rather
    than a declaration: every ``run_confined`` shortens its own timeout to fit inside what is left.
    """

    deadline: float
    scratch: Path | None = None
    quota_bytes: int = MAX_SCRATCH_BYTES

    def remaining(self) -> float:
        return self.deadline - time.monotonic()

    def over_quota(self) -> bool:
        """Cheap enough to ask on every watchdog tick; safe enough to ask while a decoder runs."""
        if self.scratch is None:
            return False
        return _directory_bytes(self.scratch) > self.quota_bytes

    def quota_refusal(self, fmt: str = "") -> ReaderRefused:
        shown = (
            f"{self.quota_bytes // (1024 * 1024)} MB"
            if self.quota_bytes >= 1024 * 1024
            else f"{max(1, self.quota_bytes // 1024)} KB"
        )
        return ReaderRefused(
            f"Reading this {fmt or 'file'} produced more than {shown} of intermediate data; it was stopped.",
            code="scratch_quota_exceeded",
            remediation="The file expands to far more than its size suggests.",
            fmt=fmt,
        )

    def check(self, fmt: str = "") -> None:
        if self.remaining() <= 0:
            raise ReaderFailed(
                f"Reading this {fmt or 'file'} passed the {EXTRACTION_TIMEOUT_S}s limit for one attachment; it was not read.",
                code="extraction_timeout",
                remediation="The file is larger or more complex than this reader's time budget allows.",
                fmt=fmt,
            )
        if self.over_quota():
            raise self.quota_refusal(fmt)


_BUDGET: ContextVar[ExtractionBudget | None] = ContextVar("vool_reader_budget", default=None)


@contextlib.contextmanager
def extraction_budget(*, scratch: Path | None = None, seconds: int = EXTRACTION_TIMEOUT_S) -> Iterator[ExtractionBudget]:
    """Open one attachment's budget. A nested open REUSES the outer one, so a targeted re-read
    inside an extraction cannot quietly grant itself a fresh deadline."""
    existing = _BUDGET.get()
    if existing is not None:
        if scratch is not None and existing.scratch is None:
            existing.scratch = scratch
        yield existing
        return
    budget = ExtractionBudget(deadline=time.monotonic() + max(1, int(seconds)), scratch=scratch)
    token = _BUDGET.set(budget)
    try:
        yield budget
    finally:
        _BUDGET.reset(token)


def current_budget() -> ExtractionBudget | None:
    return _BUDGET.get()


def _never_granted() -> list[str]:
    """Folders no decoder scope may cover, whatever a caller computed: the owner's home folder and
    VOOL's own data. An installation tree inside the home folder (a uv or pyenv interpreter, the
    venv's site-packages) is still grantable; the home folder itself, or a tree that holds it, is
    not -- an interpreter installed with ``--prefix=$HOME`` would otherwise hand a decoder every
    file the owner has."""
    protected: list[str] = []
    with contextlib.suppress(Exception):
        protected.append(str(Path.home().resolve()))
    with contextlib.suppress(Exception):
        from core.runtime_paths import active_vool_home

        protected.append(str(Path(active_vool_home()).resolve()))
    return protected


def _resolved(paths: Sequence[str]) -> list[str]:
    """Real paths only, de-duplicated, existing directories only. A scope entry that does not
    resolve to a real directory is dropped rather than written into the profile as dead text, and so
    is one that would cover the whole file system, the home folder or VOOL's data (`_never_granted`)."""
    protected = _never_granted()
    out: list[str] = []
    for entry in paths:
        try:
            real = str(Path(entry).resolve())
        except (OSError, ValueError):
            continue
        if real == "/" or any(guarded == real or guarded.startswith(real.rstrip("/") + "/") for guarded in protected):
            continue
        if real not in out and os.path.isdir(real):
            out.append(real)
    return out


def _resolved_files(paths: Sequence[str]) -> list[str]:
    """Like `_resolved`, for single files: real paths of existing regular files only, de-duplicated,
    never one inside VOOL's data. A file inside the home folder may be named, as an installation tree
    there may (a uv or pyenv interpreter): it is one named file, never the folder around it."""
    vool_home = ""
    with contextlib.suppress(Exception):
        from core.runtime_paths import active_vool_home

        vool_home = str(Path(active_vool_home()).resolve()).rstrip("/") + "/"
    out: list[str] = []
    for entry in paths:
        try:
            real = str(Path(entry).resolve())
        except (OSError, ValueError):
            continue
        if vool_home and real.startswith(vool_home):
            continue
        if real not in out and os.path.isfile(real):
            out.append(real)
    return out


def _directory_bytes(root: Path, *, max_entries: int = MAX_SCRATCH_SCAN_ENTRIES) -> int:
    """Bytes under `root`, measured safely enough to run repeatedly while a decoder is alive.

    Three properties this needs and a naive ``os.walk`` does not have:

    * **Symlinks are never followed** -- neither for size (``lstat``, so a link counts as a link,
      not as its target) nor for traversal (a link to ``/`` would otherwise walk the filesystem).
    * **The scan is bounded.** A decoder that creates a million files must not turn the watchdog
      into the denial of service it is supposed to prevent. Hitting the entry cap returns
      ``inf``: an unmeasurable scratch is over budget by definition, which fails closed.
    * **It touches nothing outside `root`.** No unrelated directory is read to enforce a quota.
    """
    total = 0
    seen = 0
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    seen += 1
                    if seen > max_entries:
                        return float("inf")  # type: ignore[return-value]
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(Path(entry.path))
                    total += int(info.st_size)
        except OSError:
            continue
    return total


class Scratch:
    """A private directory for one extraction. Everything in it goes when the block ends."""

    def __init__(self, prefix: str = "vool-reader-") -> None:
        self._prefix = prefix
        self.path = Path("")

    def __enter__(self) -> Scratch:
        self.path = Path(tempfile.mkdtemp(prefix=self._prefix)).resolve()
        os.chmod(self.path, 0o700)
        return self

    def __exit__(self, *_exc: object) -> None:
        if self.path:
            shutil.rmtree(self.path, ignore_errors=True)

    def bytes_used(self) -> int:
        return _directory_bytes(self.path)


# --- running one decoder --------------------------------------------------------------------------


def _limited_argv(argv: Sequence[str], *, cpu_seconds: int) -> list[str]:
    """Wrap the decoder in a shell that sets its own rlimits, then execs it.

    Deliberately NOT ``preexec_fn``: the served runtime is threaded, and running Python between
    ``fork`` and ``exec`` in a threaded process can deadlock on a lock another thread holds. The
    shell does the same work with no Python in the child. ``ulimit -v`` is omitted because macOS
    refuses to set it -- see ``_limits.SUBPROCESS_CPU_SECONDS``.
    """
    # NO `ulimit -u`. RLIMIT_NPROC counts every process owned by the real UID, not the ones this
    # decoder starts, so any value low enough to bound a fork bomb is already far below the
    # operator's existing process count -- and the first fork fails with EAGAIN. Measured
    # 2026-09-03: at 64 it made every decoder that spawns a helper exit 128 before doing any work.
    # Runaway children are bounded by the process-group kill in `_kill_group` instead, which is
    # what actually reaps them.
    memory = f"ulimit -v {int(SUBPROCESS_MAX_ADDRESS_SPACE_BYTES // 1024)}; " if platform.system() == "Linux" else ""
    script = (
        f"ulimit -c 0; ulimit -t {int(cpu_seconds)}; ulimit -n {int(SUBPROCESS_MAX_OPEN_FILES)}; "
        f'ulimit -f {int(MAX_SCRATCH_BYTES // 512)}; {memory}exec "$0" "$@"'
    )
    return [_SHELL, "-c", script, *argv]


def _exited(process: subprocess.Popen) -> bool:
    """Whether the decoder has exited. On Linux it is NOT reaped here: while it stays a zombie its
    process-group id cannot be handed to anyone else, so the group kill that ends every run still
    reaches whatever it left behind, and only that. A decoder confined by Landlock shares the
    server's process table; a child it forked and left running would otherwise outlive the read."""
    if process.returncode is not None:
        return True
    if platform.system() == "Linux":
        try:
            return os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
        except ChildProcessError:
            pass
    return process.poll() is not None


def _kill_group(process: subprocess.Popen) -> None:
    """Kill the decoder AND anything it spawned: a decoder that forked must not outlive its turn."""
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError) as exc:
        if getattr(exc, "errno", None) not in (errno.ESRCH, errno.EPERM, None):
            raise
    except OSError:
        pass
    with contextlib.suppress(subprocess.TimeoutExpired):
        process.wait(timeout=10)


#: How long output a finished decoder left in its pipes may take to be read before whatever it
#: started and left holding those pipes is ended.
_LEFTOVER_GRACE_SECONDS = 1.0


def _signal_group(process: subprocess.Popen) -> None:
    """SIGKILL the decoder's process group without reaping the decoder. Linux only, and only while
    the decoder is an unreaped zombie, so the group id cannot belong to anything else."""
    with contextlib.suppress(OSError):
        os.killpg(os.getpgid(process.pid), signal.SIGKILL)


def _supervise(
    process: subprocess.Popen,
    *,
    deadline: float,
    max_stdout: int,
    max_stderr: int,
    fmt: str,
    budget: ExtractionBudget | None = None,
) -> tuple[bytes, bytes]:
    """Supervise one decoder for the lifetime of the JOB, not the lifetime of its pipes.

    The distinction is load-bearing, and an earlier version got it wrong. Monitoring used to run
    ``while selector.get_map()`` -- that is, only while stdout or stderr were still open. A child
    that closes both (``exec 1>&- 2>&-``) reaches EOF immediately, the loop exits, and the
    subsequent ``wait()`` lets it run on unwatched: measured, a decoder closed its pipes, wrote
    8 KB against a 4 KB quota, slept, and still wrote its completion marker. The quota was
    reported afterwards, which is a complaint, not a limit.

    So the loop ends when the OWNED JOB ends -- pipes drained *and* the process exited -- and the
    quota and deadline are checked on their own cadence throughout, whether or not anything is
    still being written. There is deliberately no requirement that a decoder keep a pipe open or
    produce output: a silent child that closes its pipes and does legitimate work runs to
    completion exactly as before. Output caps still apply for as long as the pipes are open.
    """
    chunks: dict[int, list[bytes]] = {1: [], 2: []}
    sizes = {1: 0, 2: 0}
    caps = {1: max_stdout, 2: max_stderr}
    selector = selectors.DefaultSelector()
    for key, stream in ((1, process.stdout), (2, process.stderr)):
        if stream is not None:
            os.set_blocking(stream.fileno(), False)
            selector.register(stream, selectors.EVENT_READ, key)
    overflowed = 0
    quota_blown = False
    next_quota_check = time.monotonic() + SCRATCH_POLL_SECONDS
    exited_at: float | None = None
    leftovers_ended = False
    try:
        while True:
            pipes_open = bool(selector.get_map())
            if not pipes_open and _exited(process):
                break  # the job is over: nothing left to read, nothing left running
            now = time.monotonic()
            if (pipes_open and not leftovers_ended and platform.system() == "Linux" and process.returncode is None
                    and _exited(process)):
                # The decoder is gone (a zombie, not reaped: its group id still names only what it
                # started), but something it started still holds its output open. The job ended with
                # the decoder: what it left behind is ended once what it wrote has been read, rather
                # than keeping the read waiting to its deadline (independent review F3, 2026-11-12).
                if exited_at is None:
                    exited_at = now
                elif now - exited_at >= _LEFTOVER_GRACE_SECONDS:
                    _signal_group(process)
                    leftovers_ended = True
            if now >= deadline:
                _kill_group(process)
                raise ReaderFailed(
                    f"Reading this {fmt or 'file'} ran out of time before finishing, so the file was not read.",
                    code="decoder_timeout",
                    remediation="The file is larger or more complex than this reader's time budget allows.",
                    fmt=fmt,
                )
            if budget is not None and now >= next_quota_check:
                next_quota_check = now + SCRATCH_POLL_SECONDS
                if budget.over_quota():
                    quota_blown = True
                    break
            wait_for = max(0.0, min(deadline - now, SCRATCH_POLL_SECONDS))
            if not pipes_open:
                # Pipes closed, child still alive. Keep supervising on the poll cadence rather
                # than handing the child an unwatched run.
                time.sleep(wait_for)
                continue
            for event, _mask in selector.select(timeout=wait_for):
                key = event.data
                try:
                    data = event.fileobj.read(65536)
                except (BlockingIOError, InterruptedError):
                    continue
                except OSError:
                    data = b""
                if not data:
                    selector.unregister(event.fileobj)
                    continue
                sizes[key] += len(data)
                if sizes[key] > caps[key]:
                    overflowed = key
                    break
                chunks[key].append(data)
            if overflowed:
                break
    finally:
        selector.close()
    if quota_blown:
        _kill_group(process)
        if budget is not None:
            raise budget.quota_refusal(fmt)
        raise ReaderRefused("The extraction exceeded its scratch quota.", code="scratch_quota_exceeded", fmt=fmt)
    if overflowed:
        _kill_group(process)
        which = "output" if overflowed == 1 else "diagnostics"
        raise ReaderRefused(
            f"Reading this {fmt or 'file'} produced more {which} than the "
            f"{max(1, caps[overflowed] // (1024 * 1024))} MB limit allows and was stopped; the file was not read.",
            code="decoder_output_too_large",
            remediation="The file appears designed to exhaust the reader rather than to be read.",
            fmt=fmt,
        )
    return b"".join(chunks[1]), b"".join(chunks[2])


def run_confined(
    argv: Sequence[str],
    *,
    scratch: Path,
    timeout: int = SUBPROCESS_TIMEOUT_S,
    fmt: str = "",
    allow_gpu: bool = False,
    extra_read: Sequence[str] = (),
    max_stdout: int = SUBPROCESS_MAX_OUTPUT_BYTES,
    max_stderr: int = SUBPROCESS_MAX_STDERR_BYTES,
    allow_mach_lookup: bool = True,
    allow_child_signals: bool = False,
    on_start=None,
    extra_read_files: Sequence[str] = (),
) -> SandboxResult:
    """Run one decoder under confinement. Refuses BEFORE spawning if it cannot be confined."""
    require_confinement(fmt)
    executable = str(argv[0])
    if not os.path.isabs(executable) or not os.access(executable, os.X_OK):
        raise ReaderFailed(
            f"The reader program {executable!r} is not an executable absolute path.",
            code="decoder_not_executable",
            fmt=fmt,
        )
    scratch_path = str(Path(scratch).resolve())
    budget = current_budget()
    if budget is not None:
        budget.check(fmt)
        timeout = max(1, min(int(timeout), int(budget.remaining())))
    # Every scope path is RESOLVED before it reaches the profile. `/tmp` is a symlink to
    # `/private/tmp` on macOS, and an SBPL `subpath` matches the real path only -- an unresolved
    # entry silently grants nothing, which shows up as the decoder dying on SIGSEGV before `main`
    # rather than as a permission error. Measured 2026-09-03 on the compiled OCR helper.
    backend = confinement_backend()
    status_read = status_write = -1
    # The CPU-time ceiling is the time budget itself (or the per-decoder ceiling, when that is smaller).
    cpu_seconds = min(SUBPROCESS_CPU_SECONDS, timeout)
    if platform.system() == "Linux":
        # Exec the decoder by its real path: a virtualenv's interpreter is a link that sits outside
        # every tree the sandbox can see, while its target is a system or bundled interpreter.
        real = os.path.realpath(executable)
        scope = _resolved([*extra_read, os.path.dirname(real)])
        if backend == "landlock":
            # The launcher sets the same ceilings `_limited_argv` sets, itself, then execs the decoder.
            # It reports a refusal on a pipe of its own that closes at that exec, so nothing the
            # decoder prints or exits with can pass for the launcher's word.
            status_read, status_write = os.pipe()
            command = _landlock_command([real, *argv[1:]], scratch=scratch_path, extra_read=scope,
                                        cpu_seconds=cpu_seconds, status_fd=status_write)
        else:
            limited = _limited_argv([real, *argv[1:]], cpu_seconds=cpu_seconds)
            command = [*_bwrap_prefix(scratch=scratch_path, extra_read=scope), *limited]
    else:
        limited = _limited_argv(argv, cpu_seconds=cpu_seconds)
        profile = _profile(scratch=scratch_path, extra_read=_resolved(extra_read), allow_gpu=allow_gpu,
                           allow_mach_lookup=allow_mach_lookup, allow_child_signals=allow_child_signals,
                           extra_read_files=_resolved_files(extra_read_files))
        command = [_SANDBOX_EXEC, "-p", profile, *limited]
    # An empty environment plus only what a decoder needs to find its own libraries. No proxy
    # variables, no credentials, no real HOME: a decoder that wanted a token could not find one,
    # and one that wanted a proxy could not reach it even if the sandbox were somehow absent.
    env = {
        "PATH": "/usr/bin:/bin",
        "TMPDIR": scratch_path,
        "LC_ALL": "C.UTF-8",
        "HOME": scratch_path,
    }
    spawned = time.monotonic()
    try:
        process = subprocess.Popen(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            cwd=scratch_path,
            start_new_session=True,  # its own process group, so the whole tree can be killed
            pass_fds=(status_write,) if status_write >= 0 else (),
        )
    except OSError as exc:
        if status_read >= 0:
            os.close(status_read)
        raise ReaderFailed(f"Reading this {fmt or 'file'} could not be started ({exc}).", code="decoder_start_failed", fmt=fmt) from exc
    finally:
        if status_write >= 0:
            os.close(status_write)  # the launcher holds the only other copy

    launcher_said = b""
    deadline = time.monotonic() + timeout
    try:
        if on_start is not None:
            on_start(process)
        stdout, stderr = _supervise(process, deadline=deadline, max_stdout=max_stdout, max_stderr=max_stderr, fmt=fmt, budget=budget)
        if platform.system() == "Linux":
            # The decoder has exited and is not yet reaped: anything it forked and left behind goes
            # with its group now, before the wait below frees the group's id.
            _kill_group(process)
        try:
            process.wait(timeout=max(0.1, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            _kill_group(process)
            raise ReaderFailed(
                f"Reading this {fmt or 'file'} did not finish in time, so the file was not read.",
                code="decoder_timeout",
                fmt=fmt,
            ) from None
    finally:
        # Whatever happened, nothing the decoder started is left running or holding a pipe.
        if process.poll() is None:
            _kill_group(process)
        for stream in (process.stdout, process.stderr):
            if stream is not None:
                with contextlib.suppress(OSError):
                    stream.close()
        if status_read >= 0:
            launcher_said = _launcher_status(status_read)

    if backend == "landlock" and launcher_said.startswith(_landlock.MARKER.encode()):
        # The launcher refused to start the decoder: a sandbox step failed after the start check had
        # passed. Nothing ran. Checked again on the next read rather than trusted. Only the status
        # pipe says so: a decoder that prints the same words and exits 125 is a decoder that failed.
        _LANDLOCK_WORKS.clear()
        raise ReaderFailed(
            f"VOOL could not start reading this {fmt or 'file'} safely, so it was not read.",
            code="sandbox_start_failed",
            remediation="Try again; if it keeps failing, paste the text instead.",
            fmt=fmt,
        )
    if budget is not None:
        budget.check(fmt)
    ended_by = -process.returncode if process.returncode is not None and process.returncode < 0 else 0
    out_of_cpu = getattr(signal, "SIGXCPU", -1)
    if not ended_by and backend == "bwrap" and process.returncode in {128 + signal.SIGKILL, 128 + out_of_cpu}:
        # bwrap outlives its child and reports the signal that ended it as 128 + its number.
        ended_by = int(process.returncode) - 128
    if ended_by:
        if ended_by == out_of_cpu or time.monotonic() - spawned >= cpu_seconds:
            # The CPU-time ceiling ended it: the same budget the wall deadline keeps, met by the other clock first.
            # A CPU-bound decoder spends its CPU seconds as fast as its wall seconds, so which of the two ends it
            # is a race; it was read as a kill ("failed") instead of running out of time (CI macOS on 02930eb61,
            # tests/lend/test_browser.py: a one-second contact sheet over fifty large photos ended "failed").
            # Stopped by a signal only after its whole budget was spent, it ran out of time either way.
            raise ReaderFailed(
                f"Reading this {fmt or 'file'} ran out of time before finishing, so the file was not read.",
                code="decoder_timeout",
                remediation="The file is larger or more complex than this reader's time budget allows.",
                fmt=fmt,
            )
    if process.returncode is not None and process.returncode < 0:
        raise ReaderFailed(
            f"Reading this {fmt or 'file'} was stopped partway (signal {-process.returncode}); the file was not read.",
            code="decoder_killed",
            remediation="The file is larger or more complex than this reader's limits allow.",
            fmt=fmt,
        )
    return SandboxResult(int(process.returncode or 0), stdout, stderr, True)


__all__ = [
    "ExtractionBudget",
    "SandboxResult",
    "Scratch",
    "confinement_available",
    "confinement_backend",
    "confinement_unavailable_reason",
    "current_budget",
    "extraction_budget",
    "require_confinement",
    "run_confined",
]
