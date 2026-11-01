"""VOOL native desktop window (pywebview: WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux).

Opens the VOOL chat UI (served by the local runtime on 127.0.0.1:11435) in a real native window --
its own title and taskbar/Dock entry, no browser tab strip, no address bar -- so VOOL looks like a
desktop app rather than a browser tab. On Windows, when the WebView2 runtime is absent (WebView2 is
not guaranteed on Windows 10), it falls back to the Edge --app opener BEFORE trying pywebview,
because a missing runtime does not always raise from webview.start(); this keeps a launch from
dead-ending on a blank window. macOS provides WKWebView. On Linux the package runs this host on the
system python3 (installer/bundle/linux/window_host.py), because the distribution's GTK and WebKitGTK
bindings (python3-gi, gir1.2-webkit2-4.1) are built for that interpreter only; the runtime it
supervises keeps the package's own interpreter (VOOL_RUNTIME_PYTHON). pywebview is tried directly; if
no native window can be shown there, a packaged
launch FAILS CLOSED (exit 1) rather than silently opening a browser and calling it success -- an
app-mode browser window is used only when VOOL_ALLOW_BROWSER_FALLBACK=1 opts in explicitly.
A single-instance guard stops repeated launches from stacking windows: a named mutex on Windows,
an exclusive flock on POSIX.

Single-lifetime ownership (2026-09-02): this host is the ONE supervisor of both the window and the
owned runtime child. A watchdog polls supervisor.assert_alive() for the whole window lifetime --
an externally killed daemon deterministically closes the window and exits the host (exit 3) instead
of leaving an empty window holding the single-instance lock. SIGTERM/SIGINT/SIGHUP run the same
teardown the normal-quit finally-block runs, then exit -- the default disposition would kill the
host without unwinding and orphan the daemon. Boot/teardown sweep vool_api.pid when it names a
provably dead pid (the owned child's pidfile after a SIGKILL; the daemon cannot clean up then).
Exit codes: 0 normal quit (and clean external termination), 1 failed launch, 3 owned runtime lost.
"""
from __future__ import annotations

import contextlib
import ctypes
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

_API_ORIGIN = str(os.environ.get("VOOL_NATIVE_API_URL") or "http://127.0.0.1:11435").rstrip("/")
URL = f"{_API_ORIGIN}/chat"
SETTINGS_URL = f"{_API_ORIGIN}/settings"
SETUP_URL = f"{_API_ORIGIN}/setup"
HEALTH = f"{_API_ORIGIN}/healthz"
_HERE = os.path.dirname(os.path.abspath(__file__))
_PROJECT_ROOT = os.path.dirname(os.path.dirname(_HERE))
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

# AFTER the sys.path line above, never before it. The .app launcher runs this file as a SCRIPT
# ("python .../installer/bundle/vool_window.py"), so at import time the project root is on sys.path
# only because the two lines above just put it there. An `installer.bundle` import in the header
# block raised ImportError and the window never opened -- invisible to the suite, which imports this
# as a module with the root already on the path.
from installer.bundle import linux_desktop, pet_native

_WEBVIEW2_GUID = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
_LOCK_HANDLES: list[int] = []  # POSIX: keep the flocks held for the process lifetime
# The pre-rename app (NULLA-named builds already installed) single-instances on these SAME
# names under ITS state dir/mutex namespace. The rename must not split that guard: an old
# window and a VOOL window open at once fight over the one canonical runtime port, and the
# newer host would take it over from the older window mid-session. Both generations must
# exclude each other, so the VOOL host locks BOTH the canonical and the legacy name and
# treats EITHER being held as "a window is already open". See
# docs/VOOL_IDENTITY_COMPATIBILITY_MAP.md: the legacy lock paths are compatibility
# identifiers, frozen exactly like the bundle id.
_WIN_MUTEX_NAMES = ("Local\\VOOL_WINDOW_SINGLETON", "Local\\NULLA_WINDOW_SINGLETON")
_POSIX_LOCK_STATE_DIRS = ("VOOL", "NULLA")  # state-dir names, canonical first


def _state_dir() -> str:
    """Per-OS writable state dir for the window's log + lock."""
    from core.runtime_paths import native_state_dir

    path = str(native_state_dir())
    os.makedirs(path, exist_ok=True)
    return path


def _log(message: str) -> None:
    with contextlib.suppress(Exception):
        with open(os.path.join(_state_dir(), "open.log"), "a", encoding="utf-8") as handle:
            handle.write(message.rstrip() + "\n")


def _posix_lock_base() -> str:
    """The base directory both generations' window locks live under (POSIX)."""
    from core.runtime_paths import native_lock_base

    return str(native_lock_base())


def _single_instance() -> bool:
    """True if this is the only VOOL window; False if one is already open.

    Windows holds named mutexes for the process lifetime; POSIX holds an exclusive flock on
    a lockfile per state dir (the handles are kept in a module global so the locks live as
    long as the window). BOTH the canonical and the legacy NULLA-named lock are taken, so a
    pre-rename window and a VOOL window exclude each other instead of stacking two windows
    that fight over the one canonical runtime port (see _WIN_MUTEX_NAMES above). The legacy
    lock is CREATED even on machines that never had the old app: without holding it, an old
    NULLA.app launched after the upgrade would open beside this window.
    An unavailable lock fails closed: an unproved singleton cannot own the runtime.
    """
    # Lock primitives belong to the host OS, independently of the renderer lane.
    if os.name == "nt":
        try:
            from core.runtime_paths import active_vool_home, runtime_home_is_isolated

            suffix = ""
            if runtime_home_is_isolated():
                import hashlib

                suffix = "_" + hashlib.sha256(str(active_vool_home()).encode("utf-8")).hexdigest()[:24]
            kernel32 = ctypes.windll.kernel32
            for name in _WIN_MUTEX_NAMES:
                if not kernel32.CreateMutexW(None, False, name + suffix):
                    return False
                if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
                    return False
            return True
        except Exception:
            return False
    try:
        import fcntl
    except Exception:
        return False
    acquired: list[int] = []
    for state_name in _POSIX_LOCK_STATE_DIRS:
        lock_dir = os.path.join(_posix_lock_base(), state_name)
        try:
            os.makedirs(lock_dir, exist_ok=True)
            # A raw fd (not a context-managed file) is deliberate: the flock lives exactly as
            # long as this descriptor stays open, so it must outlive this function for the
            # whole window session.
            fd = os.open(os.path.join(lock_dir, "window.lock"), os.O_CREAT | os.O_RDWR, 0o644)
        except Exception:
            for held in acquired:
                with contextlib.suppress(OSError):
                    os.close(held)
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            for held in acquired:
                with contextlib.suppress(OSError):
                    os.close(held)
            _ask_open_window_to_come_forward()
            return False  # held by another window -- this generation or the pre-rename one
        acquired.append(fd)
    _LOCK_HANDLES.extend(acquired)
    return True


# Linux: a second launch (the app menu again, or `vool` in a terminal) asks the open window to come
# forward instead of exiting with nothing on screen. The request goes over a private socket beside the
# window lock (this user's state folder, mode 0600) and carries the launch's activation token, so the
# desktop lets the window take focus: focus-stealing prevention ignores a raise without one, and Wayland
# requires it. Not a signal: WebKit's JavaScript engine takes SIGUSR1 over in this process for its
# garbage collector, and a SIGUSR1 from a second launch ended the open window (measured 2026-11-12).
_PRESENT_WINDOWS: list[object] = []
_PRESENT_SERVER: dict[str, object] = {}
_SUN_PATH_MAX = 107  # bytes in a Unix socket path, without the terminating NUL


def _present_socket_path() -> str:
    return os.path.join(_posix_lock_base(), _POSIX_LOCK_STATE_DIRS[0], "window.sock")


def _launch_activation_token() -> str:
    """The desktop's activation token for this launch: Wayland's, else X11's startup id."""
    token = ""
    if os.environ.get("WAYLAND_DISPLAY"):
        token = str(os.environ.get("XDG_ACTIVATION_TOKEN") or "")
    token = token or str(os.environ.get("DESKTOP_STARTUP_ID") or "")
    return token if len(token) <= 512 and token.isprintable() else ""


def _ask_open_window_to_come_forward() -> None:
    if not sys.platform.startswith("linux"):
        return
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(3.0)
            client.connect(_present_socket_path())
            client.sendall((_launch_activation_token() + "\n").encode("utf-8"))
        _log("asked the open VOOL window to come forward")
    except Exception as exc:
        _log(f"could not reach the open VOOL window ({exc!r})")


def _serve_come_forward_requests() -> None:
    """Linux, once this host holds the single-instance lock: answer second launches."""
    if not sys.platform.startswith("linux"):
        return
    path = _present_socket_path()
    if len(path.encode("utf-8")) > _SUN_PATH_MAX:
        _log("second-launch handoff unavailable (state folder path too long for a socket)")
        return
    try:
        # A leftover from a host that did not exit cleanly. This host holds the window lock, so no
        # open window owns that path.
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        previous = os.umask(0o177)
        try:
            server.bind(path)
        finally:
            os.umask(previous)
        os.chmod(path, 0o600)
        server.listen(4)
    except OSError as exc:
        _log(f"second-launch handoff unavailable ({exc!r})")
        return
    _PRESENT_SERVER.update(server=server, path=path)

    def _serve() -> None:
        while True:
            try:
                connection, _address = server.accept()
            except OSError:
                return  # closed at teardown
            with connection:
                connection.settimeout(2.0)
                try:
                    data = connection.recv(600)
                except OSError:
                    data = b""
            token = data.decode("utf-8", "replace").strip()
            if len(token) > 512 or not token.isprintable():
                token = ""
            with contextlib.suppress(Exception):
                _present_open_window(token)

    threading.Thread(target=_serve, name="vool-come-forward", daemon=True).start()


def _stop_serving_come_forward_requests() -> None:
    server = _PRESENT_SERVER.pop("server", None)
    path = _PRESENT_SERVER.pop("path", None)
    if server is not None:
        with contextlib.suppress(Exception):
            server.close()
    if path:
        with contextlib.suppress(OSError):
            os.unlink(path)


def _present_open_window(token: str = "") -> None:
    for window in list(_PRESENT_WINDOWS):
        if sys.platform.startswith("linux"):
            _linux_present(window, token)
        else:
            _focus_window(window)
    _log(f"second launch: open window brought forward (activation token {'passed' if token else 'none'})")


def _has_webview2() -> bool:
    """True if the Evergreen WebView2 runtime is installed (registry), so pywebview can render."""
    try:
        import winreg
    except Exception:
        return False
    for hive, path in (
        (winreg.HKEY_LOCAL_MACHINE, rf"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{_WEBVIEW2_GUID}"),
        (winreg.HKEY_LOCAL_MACHINE, rf"SOFTWARE\Microsoft\EdgeUpdate\Clients\{_WEBVIEW2_GUID}"),
        (winreg.HKEY_CURRENT_USER, rf"SOFTWARE\Microsoft\EdgeUpdate\Clients\{_WEBVIEW2_GUID}"),
    ):
        try:
            with winreg.OpenKey(hive, path) as key:
                version, _ = winreg.QueryValueEx(key, "pv")
                if version and str(version) not in ("", "0.0.0.0"):
                    return True
        except OSError:
            continue
    return False


def _wait_for_server(timeout_s: float | None = None) -> bool:
    if timeout_s is None:
        # When the launcher could not even start the runtime (VOOL_RUNTIME_START_FAILED=1), polling
        # a dead port for 90 s is pointless silence: the connect error shows in a few seconds.
        timeout_s = 5.0 if os.environ.get("VOOL_RUNTIME_START_FAILED") == "1" else 90.0
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(HEALTH, timeout=2) as resp:
                if getattr(resp, "status", 200) == 200:
                    return True
        except Exception:
            pass
        time.sleep(1.0)
    return False


def _fallback_to_edge() -> None:
    """Open via the Edge --app opener when the native window is unavailable; log if even that fails."""
    ps1 = os.path.join(_HERE, "vool-open.ps1")
    if not os.path.exists(ps1):
        _log("fallback: vool-open.ps1 not found; no window opened")
        return
    try:
        from core.runtime_paths import native_runtime_home

        subprocess.Popen(
            ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", ps1],
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={**os.environ, "VOOL_HOME": str(native_runtime_home())},
        )
        _log("opened via Edge --app fallback")
    except Exception as exc:
        _log(f"fallback FAILED to launch Edge opener: {exc!r}")


_MAC_APP_MODE_BROWSERS = (
    ("Google Chrome", "/Applications/Google Chrome.app"),
    ("Microsoft Edge", "/Applications/Microsoft Edge.app"),
    ("Brave Browser", "/Applications/Brave Browser.app"),
    ("Chromium", "/Applications/Chromium.app"),
)


def _credential_isolation_flags() -> list[str]:
    """The keychain-isolation flags, read from the ONE authority that defines them.

    This module is deliberately stdlib-only, so the import is guarded -- but a failure
    to load them REFUSES the launch rather than proceeding without them. Copying the
    two literals here instead would create a second authority that could drift from
    `core.vool_browser.engine` silently, and the whole point of this repair is that a
    launch path which builds its own argv is a launch path that forgets.
    """
    try:
        from core.vool_browser.engine import CREDENTIAL_ISOLATION_FLAGS
    except Exception as exc:  # pragma: no cover - exercised by the guard test
        _log(f"fallback REFUSED: credential-isolation flags unavailable: {exc!r}")
        return []
    return list(CREDENTIAL_ISOLATION_FLAGS)


def _disposable_profile_flags() -> list[str]:
    """A VOOL-owned throwaway profile, the keychain-isolation flags, and the
    first-run switches.

    This fallback used to run `open -na "Google Chrome" --args --app=<url>` with
    none of the three. Chrome with no `--user-data-dir` uses the operator's DEFAULT
    profile -- their cookies, logins and live session -- and without
    `--no-first-run` / `--no-default-browser-check` it can also show first-run and
    default-browser prompts. The Windows sibling (`vool-open.ps1`) has always
    passed all three; this is the macOS/Linux lane catching up.

    Returns an empty list if no throwaway directory can be made, and the caller
    then refuses rather than launching against the real profile.
    """
    isolation = _credential_isolation_flags()
    if not isolation:
        # Fail closed. A disposable profile without these still initialises "Chrome
        # Safe Storage" against the real Keychain on macOS and prompts the operator.
        return []
    try:
        from core.runtime_paths import runtime_temp_dir

        profile = tempfile.mkdtemp(prefix="vool-window-profile-", dir=runtime_temp_dir())
    except OSError as exc:
        _log(f"fallback REFUSED: no disposable browser profile could be created: {exc!r}")
        return []
    return [
        f"--user-data-dir={profile}",
        *isolation,
        "--no-first-run",
        "--no-default-browser-check",
    ]


def _fallback_to_browser_posix() -> None:
    """macOS/Linux: open the chat in an app-mode browser window (no tab strip).

    Never the operator's own browser profile. If a disposable profile cannot be
    created, this refuses -- it does NOT fall through to `open <url>`, because the
    default browser opens the operator's real profile too, which is the thing being
    avoided.
    """
    isolation = _disposable_profile_flags()
    if not isolation:
        return
    if sys.platform == "darwin":
        for app_name, app_path in _MAC_APP_MODE_BROWSERS:
            user_path = os.path.expanduser(os.path.join("~", app_path.lstrip("/")))
            if os.path.isdir(app_path) or os.path.isdir(user_path):
                with contextlib.suppress(Exception):
                    subprocess.Popen(
                        ["open", "-na", app_name, "--args", f"--app={URL}", *isolation]
                    )
                    _log(f"opened via {app_name} --app fallback (disposable profile)")
                    return
        _log(
            "fallback REFUSED: no Chromium-family browser is installed, and opening the "
            "default browser would use the operator's own profile"
        )
        return
    for exe in ("google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"):
        if shutil.which(exe):
            with contextlib.suppress(Exception):
                subprocess.Popen([exe, f"--app={URL}", *isolation])
                _log(f"opened via {exe} --app fallback (disposable profile)")
                return
    _log(
        "fallback REFUSED: no Chromium-family browser on PATH, and xdg-open would use "
        "the operator's own browser profile"
    )


def _browser_fallback_allowed() -> bool:
    """True only when the operator explicitly opted into the browser fallback. A packaged .app
    launch that silently opened Chrome used to exit 0 and LOOK like native success; the packaged
    native path must fail closed instead."""
    return str(os.environ.get("VOOL_ALLOW_BROWSER_FALLBACK", "")).strip().lower() in ("1", "true", "yes", "on")


# ---------------------------------------------------------------------------------------------------
# Linux package lane. installer/bundle/linux/window_host.py runs this host on the system python3 and
# names the package version it runs from; the runtime keeps the package's own interpreter.
# ---------------------------------------------------------------------------------------------------
_LINUX_PACKAGE: dict[str, Path | None] = {}


def configure_linux_package(version_root: str | Path) -> None:
    """Record the installed package version this host runs from (``<install>/versions/<commit>``).

    ``install`` is the package's own folder (``~/.local/share/vool``), the one the updater switches
    ``current`` in; it is None when the version folder is not inside an installed layout (an unpacked
    tarball), and then no update handoff is attempted."""
    root = Path(version_root).resolve()
    install = root.parent.parent if root.parent.name == "versions" else None
    _LINUX_PACKAGE.update(root=root, install=install, icon=root / "vool.png")


def _linux_icon() -> Path | None:
    icon = _LINUX_PACKAGE.get("icon")
    return icon if icon is not None and icon.is_file() else None


def _tell_linux_user(title: str, body: str) -> None:
    if sys.platform.startswith("linux"):
        linux_desktop.tell_user(title, body, icon=_linux_icon())


def _claim_linux_app_identity() -> None:
    """Linux: name the window ``vool``/``VOOL`` before GTK starts, so the desktop matches it to
    vool.desktop (``StartupWMClass=VOOL`` on X11, the app id ``vool`` on Wayland) and the dock shows
    VOOL's name and icon rather than python3's. GDK reads the program name once, when it is first
    imported, so this runs before pywebview loads its GTK backend."""
    if not sys.platform.startswith("linux"):
        return
    try:
        import gi
        from gi.repository import GLib

        GLib.set_prgname("vool")
        GLib.set_application_name("VOOL")
        gi.require_version("Gdk", "3.0")
        gi.require_version("Gtk", "3.0")
        from gi.repository import Gdk, Gtk  # noqa: F401  (Gtk: its first import initialises GTK)

        # GTK's initialisation resets the program class to the capitalised program name ("Vool",
        # measured 2026-11-12), so the class is set after it, before any window exists. pywebview's
        # later import of Gtk does not initialise it again.
        Gdk.set_program_class("VOOL")
    except Exception as exc:  # the window still opens, under the interpreter's name
        _log(f"Linux app identity not claimed ({exc!r})")


def _linux_start_options() -> dict:
    """Linux: always the GTK backend (pywebview picks Qt on KDE, which the package does not carry)
    and VOOL's own icon."""
    options: dict[str, object] = {"gui": "gtk"}
    icon = _linux_icon()
    if icon is not None:
        options["icon"] = str(icon)
    return options


_LINUX_PAGE_STORAGE: dict[str, bool] = {}


def _linux_keep_page_storage(window: object) -> None:
    """``before_show`` handler: GTK main thread, after pywebview configured the view and before it
    loads the first page.

    pywebview's default private mode gives each view an ephemeral WebKit context, so nothing a page
    stores reaches the disk (like the Mac window's nonpersistent store), but on GTK it also switches
    the page's localStorage off. The chat page's script stops at its first localStorage use, and Send
    and Enter did nothing (measured 2026-11-12 on Ubuntu 24.04). localStorage is switched back on,
    and only for a context WebKit confirms is ephemeral: chat text a page keeps there never becomes a
    file outside what VOOL's forget covers."""
    try:
        from webview.platforms import gtk as backend

        view = backend.BrowserView.instances[window.uid].webview
        ephemeral = bool(view.is_ephemeral())
        if not ephemeral:
            _log("page storage left off: the WebKit context is not ephemeral")
            _LINUX_PAGE_STORAGE.update(ephemeral=False, local_storage=False)
            return
        settings = view.get_settings()
        settings.set_enable_html5_local_storage(True)
        enabled = bool(settings.get_enable_html5_local_storage())
        _LINUX_PAGE_STORAGE.update(ephemeral=True, local_storage=enabled)
        _log(f"page storage in memory only: ephemeral=True local_storage={enabled}")
    except Exception as exc:
        _log(f"page storage could not be switched on ({exc!r})")


def _linux_wrap_window_factory(webview_module: object) -> None:
    """Every window this host creates (the chat, Settings, the companion) gets the page-storage
    handler above: they are all made through ``webview.create_window``."""
    original = getattr(webview_module, "create_window", None)
    if original is None or getattr(original, "_vool_page_storage", False):
        return

    def create_window(*args, **kwargs):
        window = original(*args, **kwargs)
        if window is not None:
            with contextlib.suppress(Exception):
                window.events.before_show += _linux_keep_page_storage
        return window

    create_window._vool_page_storage = True  # type: ignore[attr-defined]
    webview_module.create_window = create_window


# In-app update with the window open (Linux package). The updater's detached worker stops the runtime
# this window owns, makes the new version `current` and starts it headless (core/updater/linux.py,
# LinuxBundleHelper). That stop is not a crash: the window stays open while the worker runs, then
# hands over to the new version's own window process, which takes over the runtime the updater
# started, so closing the window afterwards still stops VOOL.
_UPDATE_HANDOFF: dict[str, object] = {}
_UPDATE_WAIT_S = 30 * 60          # the worker swaps, restarts, health-checks, and rolls back if needed
_UPDATED_RUNTIME_WAIT_S = 180.0   # after the worker has finished, for VOOL to answer again
_ADOPT_ENV = "VOOL_WINDOW_ADOPT_RUNTIME_PID"
_ADOPTED_RUNTIME: dict[str, int] = {}


def _update_worker_running() -> bool:
    """True while VOOL's own updater is replacing the installed package's runtime."""
    if _LINUX_PACKAGE.get("install") is None:
        return False
    try:
        from core.runtime_paths import active_data_dir
        from core.updater.worker import worker_alive

        return bool(worker_alive(active_data_dir()))
    except Exception as exc:
        _log(f"update worker state unreadable ({exc!r})")
        return False


def _await_updated_runtime(supervisor: object, done: threading.Event) -> dict | None:
    """Wait for the update worker to finish and for a VOOL runtime of this profile to answer.
    Returns that runtime's identity, or None when VOOL did not come back (or the window closed)."""
    deadline = time.monotonic() + _UPDATE_WAIT_S
    answer_by: float | None = None
    while time.monotonic() < deadline and not done.is_set():
        if _update_worker_running():
            answer_by = None
        else:
            if answer_by is None:
                answer_by = time.monotonic() + _UPDATED_RUNTIME_WAIT_S
            identity = supervisor.profile_runtime_identity()
            if identity:
                return identity
            if time.monotonic() >= answer_by:
                return None
        done.wait(1.0)
    return None


def update_handoff_requested() -> bool:
    """True when this window closed to hand over to the version the updater made current."""
    return bool(_UPDATE_HANDOFF)


def relaunch_current_version() -> int:
    """Open the version the updater made current, as its own window process.

    Called after main() returned, so this host's single-instance locks are already released and the
    new window can take them. The new window joins the runtime the updater started and takes it
    over (``VOOL_WINDOW_ADOPT_RUNTIME_PID``); everything else it derives from its own version."""
    install = _LINUX_PACKAGE.get("install")
    pid = int(_UPDATE_HANDOFF.get("pid") or 0)
    if install is None or pid <= 1:
        return 3
    launcher = install / "current" / "vool"
    env = dict(os.environ)
    for name in ("VOOL_OWNED_BY_WINDOW_PID", "VOOL_NATIVE_REQUIRE_OWNED_RUNTIME", "VOOL_EXPECTED_COMMIT",
                 "VOOL_RUNTIME_MODE", "VOOL_RUNTIME_PYTHON", "VOOL_PROJECT_ROOT", "VOOL_NATIVE_API_URL",
                 "DESKTOP_STARTUP_ID", "XDG_ACTIVATION_TOKEN"):
        env.pop(name, None)
    env[_ADOPT_ENV] = str(pid)
    command = [str(launcher)]
    port = urllib.parse.urlsplit(_API_ORIGIN).port
    if port and port != 11435:
        command += ["--port", str(port)]
    try:
        subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, start_new_session=True, close_fds=True)
    except OSError as exc:
        _log(f"could not open the updated version ({exc!r})")
        _tell_linux_user("VOOL was updated", "Open VOOL again to continue.")
        return 3
    _log(f"update handoff: opened {launcher} to take over runtime pid {pid}")
    return 0


def _adopt_updated_runtime(supervisor: object, identity: dict, handed_pid: str) -> None:
    """After an update handoff, take over the runtime the updater started in place of the one the
    previous window owned: exactly the pid that window handed over, which this host has just verified
    as this profile's runtime of this exact version (ensure_ready) and which still holds VOOL's
    pidfile. On close it is stopped the way the updater stops it (_stop_adopted_runtime)."""
    if not handed_pid or not getattr(supervisor, "attached_existing", False):
        return
    try:
        pid = int(handed_pid)
    except ValueError:
        return
    pidfile = _runtime_pidfile_path()
    try:
        named = int(pidfile.read_text(encoding="utf-8").strip() or "0") if pidfile is not None else 0
    except (OSError, ValueError):
        named = 0
    if pid <= 1 or identity.get("pid") != pid or named != pid:
        _log(f"handed-over runtime pid {pid} is not the serving runtime; joined without taking it over")
        return
    try:
        supervisor.adopt(pid)
    except Exception as exc:
        _log(f"runtime pid {pid} not taken over ({exc}); joined only")
        return
    _ADOPTED_RUNTIME["pid"] = pid
    _log(f"took over the runtime the updater started (pid {pid})")


def _stop_adopted_runtime() -> None:
    """Stop a runtime taken over after an update, through the updater's own stop
    (LinuxBundleHelper): it signals only the pid VOOL's pidfile names, and only when that process is
    the installed package's server running from one of its versions."""
    pid = _ADOPTED_RUNTIME.pop("pid", 0)
    install = _LINUX_PACKAGE.get("install")
    pidfile = _runtime_pidfile_path()
    if not pid or install is None or pidfile is None:
        return
    try:
        named = int(pidfile.read_text(encoding="utf-8").strip() or "0")
    except (OSError, ValueError):
        named = 0
    if named != pid:
        _log(f"runtime pid {pid} no longer holds the pidfile; left alone")
        return
    from core.updater.linux import LinuxBundleHelper

    helper = LinuxBundleHelper(app_path=install, pid_file=pidfile)
    helper.shutdown_app()
    stopped = helper.wait_until_stopped(timeout=20.0)
    _log(f"taken-over runtime pid {pid} {'stopped' if stopped else 'did not stop within 20s'}")


def _linux_present(window: object, token: str) -> None:
    """GTK main thread: un-minimise and raise, with the second launch's activation token."""
    def _present() -> bool:
        with contextlib.suppress(Exception):
            native = window.native
            if token:
                native.set_startup_id(token)
            native.deiconify()
            native.present()
        return False

    try:
        from gi.repository import GLib

        GLib.idle_add(_present)
    except Exception:
        _focus_window(window)


def _no_native_window(reason: object) -> int:
    """macOS/Linux fail-closed handler when no real native window can be shown. Windows keeps its
    own documented WebView2-absent Edge lane (_fallback above) — that is KAS's packaging contract,
    not this one."""
    if sys.platform == "win32":
        _log(f"native window unavailable ({reason!r}); using Edge fallback")
        _fallback()
        return 0
    if _browser_fallback_allowed():
        _log(f"native window unavailable ({reason!r}); VOOL_ALLOW_BROWSER_FALLBACK set, using browser")
        _fallback()
        return 0
    if sys.platform.startswith("linux"):
        # An app-menu launch has no terminal: never just a silent exit 1 with a log line.
        _tell_linux_user("VOOL cannot open its window", linux_desktop.window_guidance())
    _log("ERROR: native window unavailable "
         f"({reason!r}); refusing silent browser fallback (set VOOL_ALLOW_BROWSER_FALLBACK=1 to allow)")
    return 1


def _fallback() -> None:
    """Per-OS 'no native window' path: Edge opener on Windows, app-mode browser on macOS/Linux."""
    if sys.platform == "win32":
        _fallback_to_edge()
    else:
        _fallback_to_browser_posix()


# Strong refs to the delegate proxies + the pywebview delegates they forward to (NSWindow/NSApp
# delegates are weak, so these MUST stay alive) and the NSWindow we hide/show.
_ORIGINAL_WINDOW_DELEGATE = None
_ORIGINAL_APP_DELEGATE = None
_VOOL_WINDOW_DELEGATE = None
_VOOL_APP_DELEGATE = None
_DOCK_WINDOW = None


def _close_to_dock_enabled() -> bool:
    """macOS, default ON: the red close button hides the window to the Dock (the app stays live and
    its Dock icon reopens it) while Cmd+Q still quits cleanly. Escape hatch: VOOL_CLOSE_TO_DOCK=0
    restores the plain 'X quits the app' behavior. Never applies on Windows/Linux (KAS's lane UX).

    Done correctly by hooking the *window's* Cocoa close (windowShouldClose_) rather than pywebview's
    events.closing: the red X and Cmd+Q are DIFFERENT Cocoa methods, so hooking the window-level one
    hides on X WITHOUT vetoing applicationShouldTerminate_ (Cmd+Q). The earlier events.closing hook
    conflated the two and broke Quit, which is why it used to be off by default.
    """
    if sys.platform != "darwin":
        return False
    override = str(os.environ.get("VOOL_CLOSE_TO_DOCK", "")).strip().lower()
    return override not in ("0", "false", "no", "off")


def _run_post_start(post_start) -> None:
    """Run the post-start work once the native run loop is up.

    ``post_start`` is the dock callback and is None on every non-macOS platform by contract
    (``_dock_post_start`` returns None when close-to-Dock is disabled) — measured in the
    Linux acceptance gate (run 36982838739, job 110761047078): calling it unconditionally
    raised ``TypeError: 'NoneType' object is not callable`` on every Linux launch and
    aborted the Settings-shortcut install with it. The Settings binding below stays
    best-effort on each backend, exactly as before.
    """
    if post_start is not None:
        post_start()
    try:
        from PyObjCTools import AppHelper
        AppHelper.callAfter(_install_settings_shortcut)   # main thread, like the dock hook
    except Exception:
        _install_settings_shortcut()


def _dock_post_start(window: object):
    """Return a post-start callback (run by webview.start once the run loop is up) that installs the
    close-to-Dock delegates on the main thread, or None when disabled. Fail-soft."""
    if not _close_to_dock_enabled():
        return None

    def _post_start() -> None:
        with contextlib.suppress(Exception):
            from PyObjCTools import AppHelper

            AppHelper.callAfter(_install_dock_behavior, window)

    return _post_start


def _install_dock_behavior(window: object) -> None:
    """Main-thread: point the red X at hide-to-Dock and the Dock icon at reopen, leaving Cmd+Q to
    quit. Wraps (never replaces) pywebview's delegates by forwarding every other selector to them."""
    global _ORIGINAL_WINDOW_DELEGATE, _ORIGINAL_APP_DELEGATE
    global _VOOL_WINDOW_DELEGATE, _VOOL_APP_DELEGATE, _DOCK_WINDOW
    if _VOOL_WINDOW_DELEGATE is not None:
        return  # already installed
    try:
        import objc
        from AppKit import NSApplication
        from Foundation import NSObject
    except Exception as exc:
        _log(f"close-to-Dock: AppKit unavailable ({exc!r}); default close kept")
        return
    ns_window = getattr(window, "native", None)
    if ns_window is None:
        _log("close-to-Dock: no native NSWindow yet; default close kept")
        return
    _DOCK_WINDOW = ns_window
    app = NSApplication.sharedApplication()

    class _VoolWindowDelegate(NSObject):
        def windowShouldClose_(self, win):  # noqa: N802 (ObjC selector)
            with contextlib.suppress(Exception):
                win.orderOut_(None)  # hide; the app + its Dock icon stay alive (no last-window quit)
            _log("close button -> hidden to Dock (app stays live)")
            return False
        def respondsToSelector_(self, sel):  # noqa: N802
            if objc.super(_VoolWindowDelegate, self).respondsToSelector_(sel):
                return True
            d = _ORIGINAL_WINDOW_DELEGATE
            return bool(d is not None and d.respondsToSelector_(sel))
        def forwardingTargetForSelector_(self, sel):  # noqa: N802
            d = _ORIGINAL_WINDOW_DELEGATE
            return d if (d is not None and d.respondsToSelector_(sel)) else None

    class _VoolAppDelegate(NSObject):
        def applicationShouldHandleReopen_hasVisibleWindows_(self, sender, has_visible):  # noqa: N802
            with contextlib.suppress(Exception):
                if _DOCK_WINDOW is not None:
                    _DOCK_WINDOW.makeKeyAndOrderFront_(None)
                    NSApplication.sharedApplication().activateIgnoringOtherApps_(True)
            return True
        def respondsToSelector_(self, sel):  # noqa: N802
            if objc.super(_VoolAppDelegate, self).respondsToSelector_(sel):
                return True
            d = _ORIGINAL_APP_DELEGATE
            return bool(d is not None and d.respondsToSelector_(sel))
        def forwardingTargetForSelector_(self, sel):  # noqa: N802
            d = _ORIGINAL_APP_DELEGATE
            return d if (d is not None and d.respondsToSelector_(sel)) else None

    try:
        _ORIGINAL_WINDOW_DELEGATE = ns_window.delegate()
        _VOOL_WINDOW_DELEGATE = _VoolWindowDelegate.alloc().init()
        ns_window.setDelegate_(_VOOL_WINDOW_DELEGATE)
        _ORIGINAL_APP_DELEGATE = app.delegate()
        _VOOL_APP_DELEGATE = _VoolAppDelegate.alloc().init()
        app.setDelegate_(_VOOL_APP_DELEGATE)
        _log("close-to-Dock installed (X hides, Cmd+Q quits, Dock icon reopens)")
    except Exception as exc:
        _log(f"close-to-Dock install failed ({exc!r}); default close kept")


def _settings_menu(api: object) -> list:
    """The application-menu entry for Settings, or an empty list.

    pywebview merges a Menu titled ``__app__`` into the macOS application menu right under About
    (webview/platforms/cocoa.py `_add_app_menu`), which is where macOS users look for Settings.
    The dependency is UNPINNED in the bundle build (installer/bundle/build_macos_app.sh installs
    plain `pywebview`), so the menu API may be absent in a shipped app: this returns [] there and
    the window simply starts without a menu instead of failing to start at all. The page's own
    Cmd+, handler keeps working either way.
    """
    try:
        from webview.menu import Menu, MenuAction
    except Exception as exc:
        _log(f"menu API unavailable, starting without a Settings menu ({exc!r})")
        return []

    def _open() -> None:
        with contextlib.suppress(Exception):
            api.open_settings()

    try:
        return [Menu("__app__", [MenuAction("Settings\u2026", _open)])]
    except Exception as exc:
        _log(f"Settings menu could not be built ({exc!r})")
        return []


def _bind_settings_shortcut_now() -> str:
    """One attempt to give the Settings menu item its Cmd+, key equivalent.

    Returns "bound", "missing" (the app menu has no Settings item YET) or "unavailable" (not
    macOS, no AppKit, no main menu). pywebview builds every custom MenuAction with an EMPTY key
    equivalent (cocoa.py: initWithTitle_action_keyEquivalent_(title, 'handleMenuAction:', '')),
    so the shortcut has to be set on the NSMenuItem afterwards.
    """
    if sys.platform != "darwin":
        return "unavailable"
    try:
        from AppKit import NSApplication, NSCommandKeyMask
    except Exception:
        return "unavailable"
    try:
        main_menu = NSApplication.sharedApplication().mainMenu()
        if main_menu is None or main_menu.numberOfItems() < 1:
            return "missing"
        app_menu = main_menu.itemAtIndex_(0).submenu()
        if app_menu is None:
            return "missing"
        for index in range(app_menu.numberOfItems()):
            item = app_menu.itemAtIndex_(index)
            if str(item.title()).startswith("Settings"):
                item.setKeyEquivalent_(",")
                item.setKeyEquivalentModifierMask_(NSCommandKeyMask)
                _log("Settings menu item bound to Cmd+,")
                return "bound"
        return "missing"
    except Exception as exc:
        _log(f"Cmd+, binding skipped ({exc!r})")
        return "unavailable"


def _install_settings_shortcut(attempts: int = 40, delay_s: float = 0.25) -> None:
    """Bind Cmd+, to the Settings menu item, waiting for the menu to exist.

    Binds immediately when the item is already there (the in-process tests build the menu first).
    In the packaged app the post-start hook runs BEFORE pywebview has attached the application menu
    -- measured 2026-09-06 in the built bundle: the main menu was still empty, the binder returned
    silently, and the shipped item had no key equivalent -- so a missing item is re-checked on the
    main run loop every ``delay_s`` for up to ``attempts`` tries, then logged. Best-effort: a
    non-Cocoa backend or a menu without the item leaves the menu working without the shortcut.
    """
    outcome = _bind_settings_shortcut_now()
    if outcome != "missing":
        return
    try:
        from PyObjCTools import AppHelper
    except Exception:
        _log("Settings menu item not found; no shortcut bound")
        return

    def _retry(remaining: int) -> None:
        result = _bind_settings_shortcut_now()
        if result == "missing" and remaining > 0:
            AppHelper.callLater(delay_s, _retry, remaining - 1)
        elif result == "missing":
            _log("Settings menu item not found after waiting; no shortcut bound")

    with contextlib.suppress(Exception):
        AppHelper.callLater(delay_s, _retry, attempts - 1)


def _focus_window(window: object) -> None:
    """Restore and raise on the backend's UI thread.

    Cocoa's pywebview restore calls NSWindow.deminiaturize_ directly, unlike show
    which schedules its own main-thread callback. Bridge/menu callbacks arrive on
    workers: restoring there aborts the process, even for an unminimized window.
    Use the existing native dispatcher for the whole ordered focus operation.
    """
    def _raise() -> None:
        window.restore()
        window.show()

    if sys.platform == "darwin":
        pet_native.on_main_thread(_raise)
    else:
        _raise()


# The exact keyword arguments the pixel Companion's native window is created with. Defined once,
# at module scope, so the native proof harness measures the SAME window the runtime opens instead of
# a hand-copied approximation that can drift away from production without anything failing.
COMPANION_WINDOW_FLAGS: dict = {
    "width": pet_native.PET_WINDOW_WIDTH,
    "height": pet_native.PET_WINDOW_HEIGHT,
    "min_size": (120, 120),
    "resizable": False,
    "frameless": True,
    "easy_drag": True,
    "shadow": False,
    "focus": False,
    # NOT on_top: pywebview maps that to NSStatusWindowLevel (25), which floats above modal and
    # security panels. pet_native puts the window at NSFloatingWindowLevel (3) instead.
    "on_top": False,
    # SIX hex digits. pywebview validates background_color against ^#(?:[0-9a-fA-F]{3}){1,2}$ and an
    # eight-digit value raised ValueError before any window existed, so the pet could never detach.
    # With transparent=True the colour is applied at alpha 0, so the window is fully clear anyway.
    "background_color": "#000000",
    "transparent": True,
    "text_select": False,
    "zoomable": False,
}


_WINDOWS_RESERVED_NAMES = frozenset({"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)),
                                      *(f"LPT{i}" for i in range(1, 10))})


def _export_save_name(disposition: str | None, format_name: str, *, answer: bool) -> str:
    """The name the save dialog offers for a chat export: the server's own file name.

    The server names the export after the chat (``Content-Disposition``, exact UTF-8 name in
    ``filename*``, ASCII ``filename=`` as fallback), the same name the browser saves under. The
    name is offered only when it is already a safe file name by the server's own rule
    (``filename_title`` leaves it unchanged), ends in the format asked for, fits 255 bytes and is
    not a name Windows reserves; anything else, or no name at all, offers the neutral name.
    """
    import re
    from urllib.parse import unquote

    neutral = ("VOOL answer" if answer else "VOOL chat") + "." + format_name
    header = str(disposition or "")
    try:
        exact = re.search(r"filename\*\s*=\s*UTF-8''([^;\s]+)", header, re.IGNORECASE)
        if exact:
            name = unquote(exact.group(1), encoding="utf-8", errors="strict")
        else:
            quoted = re.search(r'filename\s*=\s*"([^"\\]*)"', header, re.IGNORECASE)
            name = quoted.group(1) if quoted else ""
        from core.export_filename import filename_title
    except Exception:
        return neutral
    suffix = "." + format_name
    stem = name[: -len(suffix)] if name.endswith(suffix) else ""
    if (not stem or filename_title(stem, max_bytes=255) != stem or len(name.encode("utf-8")) > 255
            or stem.split(".")[0].rstrip(" ").upper() in _WINDOWS_RESERVED_NAMES):
        return neutral
    return name


class _WindowApi:
    """Bridge exposed to the VOOL page as ``window.pywebview.api`` (native window only).

    The launcher serves the page on loopback; macOS bridge messages must originate in the native
    main frame. Exposed operations are deliberately narrow: a folder picker, plus creation/update/hide
    of the presentation-only pixel Companion window, and chat/answer export saves whose destination
    must be selected in a native dialog. No page-supplied filesystem path is accepted.
    """

    def __init__(self) -> None:
        self._window: object | None = None
        self._webview: object | None = None
        self._companion_window: object | None = None
        self._pet: object | None = None
        self._settings_window: object | None = None
        self._setup_window: object | None = None

    def set_window(self, window: object, webview_module: object | None = None) -> None:
        self._window = window
        self._webview = webview_module

    def open_settings(self, section: object = None) -> dict:
        """Show VOOL Settings in its own native window, creating it once.

        A SECOND WINDOW on the SAME runtime: it loads the /settings route the API server already
        serves, so there is no second backend, no second session and no second settings store. A
        reopen focuses the window that exists rather than making another one, and closing it never
        touches the chat window, its draft, or the daemon.
        """
        try:
            webview_module = self._webview
            if webview_module is None:
                return {"ok": False, "error": "native_window_unavailable"}
            # A section deep link (#memory, #models, #budgets/spend, ...). Allowlisted to at most
            # three slash-separated bare identifiers (section / setting / part, the same shape the
            # page's sectionFromHash reads) so nothing a page can say turns this into an arbitrary
            # navigation. A rejected link opens Settings itself.
            wanted = str(section or "").strip().lstrip("#")
            parts = wanted.split("/")
            if len(parts) > 3 or not all(p.replace("_", "").replace("-", "").isalnum() for p in parts):
                wanted = ""
            url = f"{SETTINGS_URL}#{wanted}" if wanted else SETTINGS_URL
            existing = self._settings_window
            if existing is not None:
                try:
                    if wanted:
                        # A window already on /settings keeps its old fragment, so point it at the
                        # asked-for section before raising it.
                        existing.load_url(url)
                    _focus_window(existing)
                    return {"ok": True, "mode": "focused"}
                except Exception:
                    self._settings_window = None   # it was really destroyed; fall through and rebuild
            created = webview_module.create_window(
                "VOOL Settings",
                url,
                js_api=self,
                width=1000,
                height=720,
                min_size=(560, 420),
            )
            if created is None:
                raise RuntimeError("native settings window was not created")
            self._settings_window = created
            # Forget the handle when the window really closes, so the NEXT open builds a fresh one
            # instead of showing a destroyed object. Deliberately hooked to `closed` and NOT to
            # `closing`: a closing handler that returns False vetoes Cmd+Q as well as the red X --
            # the exact trap documented for the main window's close-to-Dock behaviour above, which
            # is why that one is hooked at the Cocoa window level instead.
            with contextlib.suppress(Exception):
                # pywebview 3 exposes events directly; newer releases use .events.
                events = getattr(created, "events", created)
                events.closed += self._on_settings_closed
            _log("settings window created")
            return {"ok": True, "mode": "created"}
        except Exception as exc:
            _log(f"settings window unavailable ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}

    def _on_settings_closed(self) -> None:
        """The settings window is gone; drop the handle so the next open creates one."""
        self._settings_window = None
        _log("settings window closed")

    def close_settings(self, _payload: object = None) -> dict:
        """Close the Settings window from inside the page (its Back button, or Escape).

        Closes THIS window only. The chat window, whatever is typed in it, and the runtime daemon
        are all untouched -- Settings never owned any of them.
        """
        try:
            window = self._settings_window
            if window is None:
                return {"ok": False, "error": "not_open"}
            window.destroy()
            self._settings_window = None
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    def open_setup(self, step: object = None) -> dict:
        """Show the guided first-run Setup in its own native window, exactly like Settings.

        A SECOND WINDOW on the SAME runtime: it loads the /setup route the API server already serves.
        A reopen focuses the window that exists; a step deep link (#step=folder) is allowlisted to a
        bare identifier so nothing a page says turns this into an arbitrary navigation. Closing it
        never touches the chat window, its draft, an open Settings window, or the daemon.
        """
        try:
            webview_module = self._webview
            if webview_module is None:
                return {"ok": False, "error": "native_window_unavailable"}
            wanted = str(step or "").strip().lstrip("#")
            if wanted.startswith("step="):
                wanted = wanted[len("step="):]
            if not wanted.replace("_", "").replace("-", "").isalnum():
                wanted = ""
            url = f"{SETUP_URL}#step={wanted}" if wanted else SETUP_URL
            existing = self._setup_window
            if existing is not None:
                try:
                    if wanted:
                        existing.load_url(url)
                    _focus_window(existing)
                    return {"ok": True, "mode": "focused"}
                except Exception:
                    self._setup_window = None
            created = webview_module.create_window(
                "VOOL Setup",
                url,
                js_api=self,
                width=920,
                height=740,
                min_size=(560, 480),
            )
            if created is None:
                raise RuntimeError("native setup window was not created")
            self._setup_window = created
            with contextlib.suppress(Exception):
                events = getattr(created, "events", created)
                events.closed += self._on_setup_closed
            _log("setup window created")
            return {"ok": True, "mode": "created"}
        except Exception as exc:
            _log(f"setup window unavailable ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}

    def _on_setup_closed(self) -> None:
        self._setup_window = None
        _log("setup window closed")

    def close_setup(self, _payload: object = None) -> dict:
        """Close the Setup window from inside the page ("Do this later", Escape, or the last step's Done)."""
        try:
            window = self._setup_window
            if window is None:
                return {"ok": False, "error": "not_open"}
            window.destroy()
            self._setup_window = None
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    def pick_folder(self) -> dict:
        """Open a native folder dialog. Returns {ok:True, path} or {ok:False, cancelled|error}."""
        try:
            window = self._window
            if window is None:
                return {"ok": False, "error": "no_window"}
            import webview

            result = window.create_file_dialog(webview.FOLDER_DIALOG)
            if not result:
                return {"ok": False, "cancelled": True}
            path = result[0] if isinstance(result, (list, tuple)) else result
            return {"ok": True, "path": str(path)}
        except Exception as exc:  # never surface a raw failure to the page
            _log(f"pick_folder failed ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}

    def save_answer_pdf(self, session_id: str, request_id: str) -> dict:
        """Save one policy-gated answer through the shared native export boundary."""
        if not isinstance(request_id, str) or not 0 < len(request_id) <= 512:
            return {"ok": False, "error": "invalid_answer_identity"}
        return self._save_chat_export(session_id, "pdf", request_id=request_id)

    def save_chat_export(self, session_id: str, format_name: str,
                         timestamps: bool = False, attachments: bool = True) -> dict:
        """Save a server-owned transcript; the page chooses no URL, bytes or destination."""
        if not isinstance(timestamps, bool) or not isinstance(attachments, bool):
            return {"ok": False, "error": "invalid_export_options"}
        return self._save_chat_export(session_id, format_name,
                                      timestamps=timestamps, attachments=attachments)

    def _save_chat_export(self, session_id: str, format_name: str, *,
                          request_id: str = "", timestamps: bool = False,
                          attachments: bool = True) -> dict:
        from urllib.parse import urlencode

        if self._window is None or self._webview is None:
            return {"ok": False, "error": "no_window"}
        if not isinstance(session_id, str) or not 0 < len(session_id) <= 512:
            return {"ok": False, "error": "invalid_answer_identity" if request_id else "invalid_export_identity"}
        if not isinstance(format_name, str) or format_name not in {"md", "txt", "pdf"}:
            return {"ok": False, "error": "invalid_export_format"}
        pdf = format_name == "pdf"
        expected_type = {"md": "text/markdown", "txt": "text/plain", "pdf": "application/pdf"}[format_name]
        limit = (4 if pdf else 16) * 1024 * 1024

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        try:
            query = {"session": session_id, "format": format_name}
            if request_id:
                query["request_id"] = request_id
            else:
                query.update(timestamps="1" if timestamps else "0",
                             no_attachments="0" if attachments else "1")
            url = _API_ORIGIN + "/api/chat/export?" + urlencode(query)
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
            with opener.open(url, timeout=30) as response:
                body = response.read(limit + 1)
                if response.headers.get_content_type() != expected_type or (pdf and not body.startswith(b"%PDF-")):
                    return {"ok": False, "error": "invalid_pdf_response" if pdf else "invalid_export_response"}
                save_name = _export_save_name(response.headers.get("Content-Disposition"), format_name,
                                              answer=bool(request_id))
            if len(body) > limit:
                return {"ok": False, "error": "pdf_too_large" if pdf else "export_too_large",
                        "message": "Export exceeds the native save size limit; no partial file was saved."}
            file_type = {"md": "Markdown documents (*.md)", "txt": "Text documents (*.txt)",
                         "pdf": "PDF documents (*.pdf)"}[format_name]
            result = self._window.create_file_dialog(self._webview.SAVE_DIALOG,
                save_filename=save_name,
                file_types=(file_type,))
            if not result:
                return {"ok": False, "cancelled": True}
            destination = Path(result[0] if isinstance(result, (list, tuple)) else result)
            # Both export surfaces preserve server bytes and share the same no-clobber delivery.
            with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".vool-export-", delete=False) as handle:
                temporary = Path(handle.name)
                try:
                    handle.write(body)
                    handle.flush()
                    os.fsync(handle.fileno())
                    os.link(temporary, destination)
                finally:
                    temporary.unlink(missing_ok=True)
            return {"ok": True}
        except urllib.error.HTTPError as exc:
            try:
                refusal = json.loads(exc.read(4096))
                message = str(refusal.get("message") or "Export refused")
            except (ValueError, AttributeError):
                message = "Export refused"
            return {"ok": False, "error": "pdf_export_refused" if pdf else "chat_export_refused", "message": message}
        except FileExistsError:
            return {"ok": False, "error": "destination_exists", "message": "Choose a new filename; the existing file was not changed."}
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    def save_deliverable(self, session_id: str, deliverable_id: str) -> dict:
        """Save a file the assistant built in this chat (``/api/chat/deliverable``) to a place the
        user picks. The page names only the chat and the file id; the server supplies the bytes,
        the filename and the type, and nothing existing on disk is overwritten."""
        import re
        from email.message import Message
        from urllib.parse import urlencode

        if self._window is None or self._webview is None:
            return {"ok": False, "error": "no_window"}
        if not isinstance(session_id, str) or not 0 < len(session_id) <= 512:
            return {"ok": False, "error": "invalid_deliverable_identity"}
        if not isinstance(deliverable_id, str) or not re.fullmatch(r"dlv_[0-9a-f]{32}", deliverable_id):
            return {"ok": False, "error": "invalid_deliverable_identity"}
        limit = 20 * 1024 * 1024

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        try:
            url = _API_ORIGIN + "/api/chat/deliverable?" + urlencode({"id": deliverable_id, "session": session_id})
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
            with opener.open(url, timeout=30) as response:
                body = response.read(limit + 1)
                disposition = Message()
                disposition["content-disposition"] = response.headers.get("Content-Disposition", "")
                filename = disposition.get_filename() or "vool-file"
            if len(body) > limit:
                return {"ok": False, "error": "deliverable_too_large", "message": "The file exceeds the native save size limit; nothing was saved."}
            filename = Path(str(filename).replace("\\", "/")).name.lstrip(".") or "vool-file"
            extension = filename.rsplit(".", 1)[-1] if "." in filename else ""
            file_types = (f"{extension.upper()} files (*.{extension})",) if extension.isalnum() else ()
            result = self._window.create_file_dialog(self._webview.SAVE_DIALOG, save_filename=filename, file_types=file_types)
            if not result:
                return {"ok": False, "cancelled": True}
            destination = Path(result[0] if isinstance(result, (list, tuple)) else result)
            with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".vool-file-", delete=False) as handle:
                temporary = Path(handle.name)
                try:
                    handle.write(body)
                    handle.flush()
                    os.fsync(handle.fileno())
                    os.link(temporary, destination)
                finally:
                    temporary.unlink(missing_ok=True)
            return {"ok": True}
        except urllib.error.HTTPError as exc:
            try:
                refusal = json.loads(exc.read(4096))
                message = str(refusal.get("message") or "The file is not available")
            except (ValueError, AttributeError):
                message = "The file is not available"
            return {"ok": False, "error": "deliverable_unavailable", "message": message}
        except FileExistsError:
            return {"ok": False, "error": "destination_exists", "message": "Choose a new filename; the existing file was not changed."}
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    @staticmethod
    def _companion_payload(payload: object) -> dict[str, str]:
        """Allowlist the presentation-only values that may cross into the desktop window."""
        from core.companion_world_fragment import normalise_companion_payload

        return normalise_companion_payload(payload)

    def detach_companion(self, payload: object = None) -> dict:
        """Move the pixel companion into a real frameless native desktop window."""
        try:
            webview_module = self._webview
            if webview_module is None:
                return {"ok": False, "error": "native_window_unavailable"}
            clean = self._companion_payload(payload)
            if self._companion_window is None:
                from core.companion_world_fragment import render_desktop_companion_html

                created = webview_module.create_window(
                    "VOOL Companion",
                    html=render_desktop_companion_html(clean),
                    js_api=self,
                    **COMPANION_WINDOW_FLAGS,
                )
                if created is None:
                    raise RuntimeError("native companion window was not created")
                self._companion_window = created
                self._pet = pet_native.PetWindowController(created)
                # Persist the pet's position the moment a drag settles, not only on hide/return:
                # one drag must hold through blur/focus and restart. The controller marshals this
                # off the main thread; see PetWindowController._report_settled.
                self._pet.on_position_settled = lambda _origin: self._remember_pet_position()
                position = clean.get("desktop_position")
                if isinstance(payload, dict) and payload.get("at_pointer") is True:
                    position = pet_native.cursor_position()
                adopted = self._pet.adopt(position)
                if isinstance(payload, dict) and payload.get("at_pointer") is True:
                    self._remember_pet_position()  # the drop spot survives a restart
                _log(f"desktop companion window created (frameless, transparent, {adopted})")
            elif self._pet is not None and self._pet.available:
                if isinstance(payload, dict) and payload.get("at_pointer") is True:
                    self._pet.adopt(pet_native.cursor_position())
                    self._remember_pet_position()
                else:
                    self._pet.show()
            else:
                self._companion_window.show()
            self.sync_companion(clean)
            return {"ok": True, "mode": "desktop"}
        except Exception as exc:
            _log(f"desktop companion unavailable ({exc!r})")
            # A window created before the failure must not stay up beside the in-app pet.
            with contextlib.suppress(Exception):
                self._hide_pet_window()
            return {"ok": False, "error": type(exc).__name__}

    def sync_companion(self, payload: object = None) -> dict:
        """Update the detached renderer from allowlisted typed presentation state."""
        clean = self._companion_payload(payload)
        window = self._companion_window
        if window is None:
            return {"ok": False, "error": "not_detached"}
        try:
            encoded = json.dumps(clean, separators=(",", ":"), ensure_ascii=True)
            window.evaluate_js(f"window.VoolDesktopCompanion&&window.VoolDesktopCompanion.update({encoded})")
            return {"ok": True}
        except Exception as exc:
            _log(f"desktop companion sync failed ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}

    def _hide_pet_window(self) -> None:
        """Order the pet out through whichever layer actually owns a window on this platform."""
        if self._pet is not None and self._pet.available:
            self._pet.hide()
        elif self._companion_window is not None:
            self._companion_window.hide()

    def pet_yield_rect(self, payload: object = None) -> dict:
        """Hand the pet the OPERATOR-ANSWER region it must not intercept pointer clicks over.

        Called by the chat page while a permission bar or mode banner is visible (payload: the
        footer's page screen rect, padded), and with null when the surface clears. Presentation
        only -- pointer routing -- and deliberately one narrow shape: a rect, validated and
        converted by the pet controller, never an arbitrary window or event handed to the page.
        """
        try:
            if self._pet is None:
                return {"ok": False, "error": "pet_not_active"}
            return self._pet.set_yield_rect(payload)
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    def _remember_pet_position(self) -> None:
        """Hand the pet's native position to the page, which persists it in the ONE existing
        companion preference (``vool_ninja_pos_v1``). No second preference store is created."""
        if self._pet is None or self._window is None:
            return
        position = self._pet.position()
        if not position:
            return
        payload = json.dumps(position, separators=(",", ":"), ensure_ascii=True)
        with contextlib.suppress(Exception):
            self._window.evaluate_js(
                "window.VoolCompanion&&window.VoolCompanion.desktopMoved&&"
                f"window.VoolCompanion.desktopMoved({payload})"
            )

    def hide_companion(self, _payload: object = None) -> dict:
        """Hide the pet from its own control. Chat, the daemon and the main window are untouched."""
        try:
            self._remember_pet_position()
            self._hide_pet_window()
            if self._window is not None:
                with contextlib.suppress(Exception):
                    self._window.evaluate_js(
                        "window.VoolCompanion&&window.VoolCompanion.desktopHidden&&"
                        "window.VoolCompanion.desktopHidden()"
                    )
            _log("desktop companion hidden")
            return {"ok": True, "mode": "hidden"}
        except Exception as exc:
            _log(f"desktop companion hide failed ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}

    def show_companion(self, _payload: object = None) -> dict:
        """Bring a hidden pet back: to the desktop if it was hidden from there, otherwise into the chat.

        The chat page owns the pet's placement and its one preference, so the page decides where it
        reappears; this only asks it to."""
        if self._window is None:
            return {"ok": False, "error": "chat_unavailable"}
        try:
            shown = self._window.evaluate_js(
                "Boolean(window.VoolCompanion&&window.VoolCompanion.showPet&&window.VoolCompanion.showPet())"
            )
            if shown is not True:
                return {"ok": False, "error": "pet_unavailable"}
            _log("companion shown again")
            return {"ok": True, "mode": "shown"}
        except Exception as exc:
            _log(f"companion show failed ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}

    def companion_visibility(self, _payload: object = None) -> dict:
        """Whether the pet is hidden right now, so Settings can offer Hide or Show. Read-only."""
        if self._window is None:
            return {"ok": False, "error": "chat_unavailable"}
        try:
            hidden = self._window.evaluate_js(
                "window.VoolCompanion&&window.VoolCompanion.isHidden?window.VoolCompanion.isHidden():null"
            )
            if not isinstance(hidden, bool):
                return {"ok": False, "error": "pet_unavailable"}
            return {"ok": True, "hidden": hidden}
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    def reset_companion_position(self, _payload: object = None) -> dict:
        """Put a lost pet back on the primary display."""
        try:
            if self._pet is None:
                return {"ok": False, "error": "not_detached"}
            position = self._pet.reset_position()
            if position is None:
                return {"ok": False, "error": "not_on_desktop"}
            self._remember_pet_position()
            return {"ok": True, "position": position}
        except Exception as exc:
            _log(f"desktop companion reset failed ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}

    def companion_overhead(self, _payload: object = None) -> dict:
        """Observed cost of the pet's cursor tracking. Measured, never assumed to be free."""
        return self._pet.stats() if self._pet is not None else {"running": False, "ticks": 0}

    def open_companion_appearance(self) -> dict:
        """Open fixed presentation controls in their owning chat window."""
        if self._window is None:
            return {"ok": False, "error": "chat_unavailable"}
        try:
            opened = self._window.evaluate_js(
                "Boolean(window.VoolCompanionDrawer && window.VoolCompanionDrawer.open())"
            )
            if opened is not True:
                return {"ok": False, "error": "appearance_unavailable"}
            # The drawer lives in the chat window: close Settings (its only caller) so the drawer is
            # in front instead of opening unseen behind it, as the in-browser Settings frame does.
            if self._settings_window is not None:
                self.close_settings()
            _focus_window(self._window)
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__}

    def attach_companion(self) -> dict:
        """Hide the native pet window and return the same renderer to the main app."""
        try:
            self._remember_pet_position()
            self._hide_pet_window()
            if self._window is not None:
                self._window.evaluate_js(
                    "window.VoolCompanion&&window.VoolCompanion.desktopReturned&&window.VoolCompanion.desktopReturned()"
                )
            _log("desktop companion returned to the VOOL window")
            return {"ok": True, "mode": "app"}
        except Exception as exc:
            _log(f"desktop companion attach failed ({exc!r})")
            return {"ok": False, "error": type(exc).__name__}


_URL_SCHEME_HANDLER = None  # keep a strong ref so the Apple Event handler is not GC'd


def _four_char_code(code: str) -> int:
    return (ord(code[0]) << 24) | (ord(code[1]) << 16) | (ord(code[2]) << 8) | ord(code[3])


def _deliver_oauth_url(url: str) -> None:
    """Parse vool://auth/<provider>/callback?code=&state= and POST {code,state} to the local runtime.

    The desktop owns state-verification + the code->key exchange; this only relays the params the
    provider handed us to the runtime, over loopback. Fail-soft: any error is logged, never raised.
    """
    import json
    import urllib.parse

    if not str(url or "").lower().startswith("vool://"):
        return
    parsed = urllib.parse.urlparse(url)
    segments = [seg for seg in (parsed.netloc + parsed.path).split("/") if seg]
    provider = ""
    if len(segments) >= 3 and segments[0] == "auth" and segments[-1] == "callback":
        provider = segments[1].lower()
    query = urllib.parse.parse_qs(parsed.query)
    code = (query.get("code") or [""])[0]
    state = (query.get("state") or [""])[0]
    if not (provider and code and state):
        _log("vool:// callback missing provider/code/state; ignored")
        return
    payload = json.dumps({"code": code, "state": state}).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:11435/api/auth/{provider}/callback",
        data=payload,
        headers={"Content-Type": "application/json", "Origin": "http://127.0.0.1:11435"},
        method="POST",
    )
    try:
        urllib.request.urlopen(request, timeout=5).read()
        _log(f"delivered vool:// {provider} oauth callback (state …{state[-6:]})")
    except Exception as exc:
        _log(f"failed to deliver vool:// oauth callback ({exc!r})")


def routine_link_path(url: str) -> str:
    """The page a ``vool://routine/<id>`` link opens (``/routines?run=<id>``), or "" for any other text.

    A shortcut, a tag or another app can hold such a link. It only shows the routine's exact list in My
    routines; the person still chooses Run there. Anything but exactly that shape is not a routine link.
    """
    import re
    import urllib.parse

    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
    except ValueError:
        return ""
    if (parsed.scheme.lower() != "vool" or parsed.netloc.lower() != "routine" or parsed.params or parsed.query
            or parsed.fragment):
        return ""
    routine_id = parsed.path[1:] if parsed.path.startswith("/") else parsed.path
    routine_id = routine_id[:-1] if routine_id.endswith("/") else routine_id
    return "/routines?run=" + routine_id if re.fullmatch(r"rt-[0-9a-f]{10}", routine_id) else ""


def _deliver_vool_url(url: str, window: object | None) -> None:
    """One vool:// link: a routine link opens My routines in this window; anything else is a sign-in callback."""
    path = routine_link_path(url)
    if not path:
        _deliver_oauth_url(url)
        return
    if window is None:
        _log("vool:// routine link arrived before the window; ignored")
        return
    _focus_window(window)
    try:
        window.load_url(_API_ORIGIN + path)
        _log("opened a vool:// routine link in My routines")
    except Exception as exc:
        _log(f"could not open a vool:// routine link ({exc!r})")


def _register_url_scheme_handler() -> None:
    """macOS: catch the vool:// launch/activation (GURL Apple Event) and relay its params.

    The .app's bash launcher exec's into THIS process, so the window is the .app's NSApplication and
    receives the Apple Event LaunchServices posts for a registered URL scheme. Registered before the
    pywebview run loop starts, so a URL that launched the app (queued by the OS) is delivered once the
    loop runs. macOS only; fail-soft.
    """
    if sys.platform != "darwin":
        return
    try:
        from Foundation import NSAppleEventManager, NSObject
    except Exception as exc:
        _log(f"vool:// scheme handler unavailable ({exc!r})")
        return

    key_direct_object = _four_char_code("----")

    class _VoolURLHandler(NSObject):
        def handleAppleEvent_withReplyEvent_(self, event, reply_event):  # noqa: N802 (ObjC selector)
            try:
                descriptor = event.paramDescriptorForKeyword_(key_direct_object)
                # The routine link opens in the window on screen (main() appends it before registering).
                window = _PRESENT_WINDOWS[-1] if _PRESENT_WINDOWS else None
                _deliver_vool_url(str(descriptor.stringValue() or ""), window) if descriptor else None
            except Exception as exc:
                _log(f"vool:// handler error ({exc!r})")

    global _URL_SCHEME_HANDLER
    try:
        _URL_SCHEME_HANDLER = _VoolURLHandler.alloc().init()
        manager = NSAppleEventManager.sharedAppleEventManager()
        get_url = _four_char_code("GURL")  # kInternetEventClass == kAEGetURL == 'GURL'
        manager.setEventHandler_andSelector_forEventClass_andEventID_(
            _URL_SCHEME_HANDLER, b"handleAppleEvent:withReplyEvent:", get_url, get_url,
        )
        _log("vool:// URL scheme handler registered")
    except Exception as exc:
        _log(f"could not register vool:// scheme handler ({exc!r})")


def _claim_macos_app_name() -> None:
    """macOS: make the menu bar, Cmd-Tab and Activity Monitor say 'VOOL'.

    The bundle is VOOL.app (CFBundleExecutable + folder frozen per the migration), so without this
    the app switcher can fall back to the executable name 'VOOL' (or 'Python'). Cocoa reads the menu
    app name from the main bundle's CFBundleName at app-init, so we overwrite that in-memory before
    pywebview builds the NSApplication. Also set the POSIX process name. macOS only; fail-soft.
    """
    if sys.platform != "darwin":
        return
    try:
        from Foundation import NSBundle, NSProcessInfo
        info = NSBundle.mainBundle().localizedInfoDictionary() or NSBundle.mainBundle().infoDictionary()
        if info is not None:
            info["CFBundleName"] = "VOOL"
        NSProcessInfo.processInfo().setProcessName_("VOOL")
        _log("claimed macOS app name VOOL")
    except Exception as exc:
        _log(f"could not claim macOS app name ({exc!r})")


def _runtime_pidfile_path() -> Path | None:
    """Where the daemon writes its pid (apps/vool_api_server: active_data_dir()/vool_api.pid).
    Same VOOL_HOME resolution the child inherits, so both agree on the one path."""
    try:
        from core.runtime_paths import active_data_dir

        return Path(active_data_dir()) / "vool_api.pid"
    except Exception:
        return None


def _pid_alive(pid: int) -> bool:
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True  # exists but not ours to signal
    return True


def _sweep_owned_runtime_pidfile(owned_pid: int | None) -> None:
    """Remove vool_api.pid when it names THIS window's own child. A SIGKILLed daemon never runs
    its cleanup, so the owner that spawned (and outlived) it must sweep. A pidfile naming any
    other process is never touched."""
    if owned_pid is None:
        return
    path = _runtime_pidfile_path()
    if path is None:
        return
    try:
        content = path.read_text(encoding="utf-8").strip()
    except OSError:
        return
    if content == str(int(owned_pid)):
        with contextlib.suppress(OSError):
            path.unlink()
        _log(f"swept owned runtime pidfile (child pid {owned_pid})")


def _sweep_stale_runtime_pidfile() -> None:
    """Boot-time hygiene: remove a leftover pidfile only when it names a PROVABLY dead pid. A
    live occupant's pidfile is load-bearing (the self-updater stops that exact process) and stays."""
    path = _runtime_pidfile_path()
    if path is None:
        return
    try:
        content = path.read_text(encoding="utf-8").strip()
    except OSError:
        return
    if content.isdigit():
        pid = int(content)
        if pid > 1 and not _pid_alive(pid):
            with contextlib.suppress(OSError):
                path.unlink()
            _log(f"swept stale runtime pidfile naming dead pid {pid}")


def _teardown_owned_runtime_and_exit(supervisor: object, owned_pid: dict[str, int | None], reason: str) -> None:
    """The one teardown a termination signal runs: release the owned runtime, sweep, exit.

    Shared by the Windows handler and the POSIX signal-watcher thread so there is exactly one
    implementation of the contract, not two that can drift.
    """
    _log(reason)
    with contextlib.suppress(Exception):
        if supervisor is not None:
            supervisor.shutdown()
    with contextlib.suppress(Exception):
        _sweep_owned_runtime_pidfile(owned_pid.get("pid"))
    # A signal that lands before ensure_ready() returns has no captured owned pid, and a
    # daemon SIGKILLed mid-graceful-shutdown never runs its own cleanup — the stale sweep
    # (provably dead pid) is the fallback that keeps the state dir clean.
    with contextlib.suppress(Exception):
        _sweep_stale_runtime_pidfile()
    _log("owned runtime released on signal")
    os._exit(0)


def _install_termination_handlers(supervisor: object, owned_pid: dict[str, int | None]) -> None:
    """SIGTERM/SIGINT/SIGHUP run the same teardown the normal-quit finally-block runs, then exit.
    The default disposition kills this host without unwinding, which is exactly how an external
    SIGTERM used to orphan the owned daemon and its 11435 listener.

    POSIX (measured 2026-09-19 on the packaged app): a Python-level handler NEVER RUNS while
    the main thread is parked in webview.start()'s native run loop (NSApp.run and friends
    never return to Python bytecode), so `kill -TERM <host>` was ignored outright — host,
    owned daemon and the port all stayed up indefinitely. The teardown therefore runs on a
    watcher thread woken by signal.set_wakeup_fd: CPython's C-level trampoline writes one
    byte per caught signal to the pipe without needing the main thread, and the watcher does
    the shutdown + sweeps + exit. The registered Python handlers stay as no-op markers so
    the default disposition (death without unwinding) never applies. Windows keeps the
    direct handler: its signal delivery is not blocked by a native run loop in the same way,
    and that lane is not re-tested here.
    """
    if os.name != "posix":
        def _terminate(signum: int, _frame: object) -> None:
            _teardown_owned_runtime_and_exit(
                supervisor, owned_pid, f"{signal.Signals(signum).name} received; tearing down the owned runtime"
            )

        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            with contextlib.suppress(Exception):
                signal.signal(sig, _terminate)
        return

    read_fd, write_fd = os.pipe()
    # The WRITE end must be non-blocking (CPython's signal trampoline writes to it from
    # async-signal context and must never stall). The READ end stays BLOCKING so the
    # watcher's os.read sleeps until a byte arrives — a non-blocking read on an empty pipe
    # raises BlockingIOError (an OSError), which this watcher must not treat as fatal.
    os.set_blocking(write_fd, False)
    try:
        signal.set_wakeup_fd(write_fd)
    except (OSError, ValueError) as exc:
        _log(f"signal wakeup pipe unavailable ({exc!r}); falling back to in-thread handlers")
        with contextlib.suppress(OSError):
            os.close(read_fd)
        with contextlib.suppress(OSError):
            os.close(write_fd)

        def _fallback_terminate(signum: int, _frame: object) -> None:
            _teardown_owned_runtime_and_exit(
                supervisor, owned_pid, f"{signal.Signals(signum).name} received; tearing down the owned runtime"
            )

        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            with contextlib.suppress(Exception):
                signal.signal(sig, _fallback_terminate)
        return

    def _mark(signum: int, _frame: object) -> None:
        # The real work happens on the watcher thread; this handler exists only so CPython
        # catches the signal (and writes the wakeup byte) instead of applying the default
        # disposition. It must stay trivially cheap — some delivery contexts call it with
        # locks held.
        return

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        with contextlib.suppress(Exception):
            signal.signal(sig, _mark)

    def _watch() -> None:
        while True:
            try:
                woke = os.read(read_fd, 16)
            except InterruptedError:
                continue
            except OSError:
                return
            if not woke:
                return  # write end closed (process teardown) — nothing more to watch
            _teardown_owned_runtime_and_exit(
                supervisor, owned_pid,
                "termination signal received (SIGTERM/SIGINT/SIGHUP) while the native run "
                "loop owned the main thread; tearing down the owned runtime",
            )

    threading.Thread(target=_watch, name="nulla-signal-watcher", daemon=True).start()


def _hand_over_after_update(supervisor: object, window: object, done: threading.Event, reason: object) -> bool:
    """The runtime stopped because VOOL's updater is replacing it (Linux package). Keep the window
    open until the update has finished and VOOL answers again, then close every window of this host
    so main() returns and the new version opens (relaunch_current_version). False when VOOL did not
    come back, or the person closed the window meanwhile: the caller then treats it as a lost runtime."""
    _log(f"runtime stopped by VOOL's updater ({reason}); the window stays open during the update")
    identity = _await_updated_runtime(supervisor, done)
    if done.is_set():
        return True  # the person closed the window; nothing to hand over
    if not identity:
        _log("VOOL did not answer again after the update")
        _tell_linux_user("VOOL stopped during the update", "Open VOOL again from your apps.")
        return False
    _UPDATE_HANDOFF.update(pid=identity.get("pid"), commit=str(identity.get("commit_full") or identity.get("commit") or ""))
    _log(f"update finished (commit={_UPDATE_HANDOFF['commit'] or 'unknown'} pid={_UPDATE_HANDOFF['pid']}); "
         "opening the updated version")
    with contextlib.suppress(Exception):
        import webview

        for each in list(getattr(webview, "windows", []) or []):
            if each is not window:
                with contextlib.suppress(Exception):
                    each.destroy()
    with contextlib.suppress(Exception):
        window.destroy()
    if not done.wait(20.0):
        _log("window did not close for the update handoff; releasing it and opening the updated version")
        for held in list(_LOCK_HANDLES):
            with contextlib.suppress(Exception):
                os.close(held)
        _LOCK_HANDLES.clear()
        relaunch_current_version()
        os._exit(0)
    return True


def _start_runtime_watchdog(supervisor: object, window: object, done: threading.Event) -> threading.Event:
    """Poll supervisor.assert_alive() for the whole window lifetime. The 2026-09-02 defect: the
    contract existed but nothing called it, so an externally killed daemon left the window host
    alive forever. On loss: log, close the window, and if the event loop has not unwound within
    20s, force exit 3 — the host never outlives its runtime by more than a bounded grace.
    Returns the `lost` event; main() exits 3 when it is set. Supervisors without the contract
    (test stand-ins) get no watchdog rather than a broken one."""
    lost = threading.Event()
    check = getattr(supervisor, "assert_alive", None)
    if not callable(check):
        return lost
    try:
        poll = max(0.05, float(os.environ.get("VOOL_RUNTIME_WATCHDOG_POLL") or "2.0"))
    except ValueError:
        poll = 2.0

    def _watch() -> None:
        while not lost.wait(poll):
            try:
                check()
            except Exception as exc:
                if _update_worker_running() and _hand_over_after_update(supervisor, window, done, exc):
                    return
                _log(f"runtime lost ({exc}); closing the window deterministically")
                lost.set()
                with contextlib.suppress(Exception):
                    window.destroy()
                if not done.wait(20.0):
                    _log("window did not close after runtime loss; forcing exit")
                    os._exit(3)
                return

    threading.Thread(target=_watch, name="vool-runtime-watchdog", daemon=True).start()
    return lost


def _install_native_frame_authority() -> None:
    if sys.platform == 'darwin':
        from installer.bundle.native_frame_authority import install_macos_frame_authority

        install_macos_frame_authority()
        try:
            pet_native.install_nonactivating_pet_host()
        except Exception as exc:  # the pet keeps an ordinary window; the app window must still open
            _log(f"nonactivating pet host unavailable ({exc!r})")


class NativeWebKitProfileError(RuntimeError):
    """The isolated native profile could not prove a nonpersistent datastore."""


def _verify_nonpersistent_store(store: object) -> None:
    try:
        persistent = store.isPersistent()
    except Exception as exc:
        raise NativeWebKitProfileError("WebKit datastore persistence is unavailable") from exc
    if persistent is not False:
        raise NativeWebKitProfileError("WebKit refused an unverified or persistent datastore")


class _IsolatedDataStoreFactory:
    def __init__(self, original: object, store: object) -> None:
        self.original = original
        self.store = store

    def defaultDataStore(self):  # noqa: N802 -- public Cocoa selector
        _verify_nonpersistent_store(self.store)
        return self.store

    def nonPersistentDataStore(self):  # noqa: N802
        return self.defaultDataStore()

    def allWebsiteDataTypes(self):  # noqa: N802
        return self.original.allWebsiteDataTypes()


class _IsolatedConfigurationAllocation:
    def __init__(self, allocation: object, owner: _IsolatedWebKit) -> None:
        self.allocation = allocation
        self.owner = owner

    def init(self):
        try:
            _verify_nonpersistent_store(self.owner.store)
            config = self.allocation.init()
            config.setWebsiteDataStore_(self.owner.store)
            bound = config.websiteDataStore()
            _verify_nonpersistent_store(bound)
            if bound is not self.owner.store and bound != self.owner.store:
                raise NativeWebKitProfileError("WebKit configuration did not retain the owned datastore")
        except NativeWebKitProfileError:
            raise
        except Exception as exc:
            raise NativeWebKitProfileError("WebKit configuration could not bind the isolated datastore") from exc
        self.owner.configured_views += 1
        _log("WebKit isolated configuration bound persistent=false")
        return config


class _IsolatedConfigurationFactory:
    def __init__(self, original: object, owner: _IsolatedWebKit) -> None:
        self.original = original
        self.owner = owner

    def alloc(self):
        try:
            _verify_nonpersistent_store(self.owner.store)
            return _IsolatedConfigurationAllocation(self.original.alloc(), self.owner)
        except NativeWebKitProfileError:
            raise
        except Exception as exc:
            raise NativeWebKitProfileError("WebKit configuration allocation is unavailable") from exc

    def new(self):
        return self.alloc().init()


class _IsolatedWebKit:
    """A Cocoa-backend namespace facade; the system WebKit module is untouched.

    WKWebView copies its configuration at initialization. Bind the owned store
    before returning a configuration to the backend, whose current implementation
    otherwise assigns its datastore only after the native view already exists.
    """

    def __init__(self, original: object) -> None:
        self.original = original
        self.configured_views = 0
        try:
            self.store = original.WKWebsiteDataStore.nonPersistentDataStore()
            _verify_nonpersistent_store(self.store)
            self.WKWebsiteDataStore = _IsolatedDataStoreFactory(original.WKWebsiteDataStore, self.store)
            self.WKWebViewConfiguration = _IsolatedConfigurationFactory(original.WKWebViewConfiguration, self)
        except NativeWebKitProfileError:
            raise
        except Exception as exc:
            raise NativeWebKitProfileError("isolated WebKit datastore is unavailable") from exc

    def __getattr__(self, name: str):
        return getattr(self.original, name)


_ISOLATED_WEBKIT: _IsolatedWebKit | None = None


def native_webkit_profile_status() -> dict:
    """Observable proof of the actual configuration binding, without profile paths."""
    if _ISOLATED_WEBKIT is None:
        return {"mode": "platform-default", "configured_views": 0}
    _verify_nonpersistent_store(_ISOLATED_WEBKIT.store)
    return {"mode": "nonpersistent", "is_persistent": False,
            "configured_views": _ISOLATED_WEBKIT.configured_views}


def _install_isolated_webkit_profile() -> bool:
    if sys.platform != "darwin":
        return False
    try:
        from core.runtime_paths import runtime_home_is_isolated

        if not runtime_home_is_isolated():
            return False
        from webview.platforms import cocoa

        instances = getattr(cocoa.BrowserView, "instances", None)
        if not isinstance(instances, dict) or instances:
            raise NativeWebKitProfileError("cannot bind an isolated datastore after native views exist")
        original = cocoa.WebKit
        if isinstance(original, _IsolatedWebKit):
            original = original.original
        owned = _IsolatedWebKit(original)
        # Change only this backend's module reference, never WebKit's ObjC classes.
        cocoa.WebKit = owned
        global _ISOLATED_WEBKIT
        _ISOLATED_WEBKIT = owned
        _log("WebKit isolated datastore ready persistent=false")
        return True
    except NativeWebKitProfileError:
        raise
    except Exception as exc:
        raise NativeWebKitProfileError("isolated Cocoa backend is unavailable") from exc


def _start_notification_bridge(window: object) -> object | None:
    """macOS notifications: run the notification helper for this host's lifetime (installer/bundle/native_notifications.py).
    A notification the person clicks brings this window forward and opens the matching bell item. Fail-soft: the bell
    keeps every alert whether or not the helper runs."""
    if sys.platform != "darwin":
        return None
    try:
        from installer.bundle.native_notifications import start_for_host
    except Exception as exc:
        _log(f"notification bridge unavailable ({exc!r})")
        return None

    def _open(entry: dict) -> None:
        _focus_window(window)
        with contextlib.suppress(Exception):
            item_id = json.dumps(str(entry.get("notification_id") or ""))
            window.evaluate_js(f"window.VoolNotify && window.VoolNotify.openItem && window.VoolNotify.openItem({item_id})")

    try:
        return start_for_host(api_origin=_API_ORIGIN, on_open=_open, log=_log)
    except Exception as exc:
        _log(f"notification bridge did not start ({exc!r})")
        return None


def _runtime_failure_text(exc: object) -> str:
    """Plain words for a runtime that could not be started or joined (Linux notification)."""
    text = str(exc)
    if "occupied" in text or "another or unproved runtime profile" in text:
        address = urllib.parse.urlsplit(_API_ORIGIN).netloc
        return (f"Another program, or another copy of VOOL, is using VOOL's address ({address}). "
                "Close it, then open VOOL again.")
    log_file = "native-runtime-child.log"
    with contextlib.suppress(Exception):
        from core.runtime_paths import active_vool_home

        log_file = str(active_vool_home() / "logs" / "native-runtime-child.log")
    return f"VOOL's engine did not start. The details are in {log_file}."


def _startup_blocker_alert_command(message: str) -> list[str] | None:
    """The per-OS command that shows the plain startup-blocker sentence, or None.

    Pure so tests can pin the exact dialog a person sees per platform without spawning one.
    """
    if sys.platform == "darwin":
        return [
            "osascript",
            "-e",
            "on run argv",
            "-e",
            'display alert "VOOL cannot start" message (item 1 of argv) as critical giving up after 30',
            "-e",
            "end run",
            message,
        ]
    if sys.platform.startswith("linux"):
        if shutil.which("zenity"):
            return ["zenity", "--error", "--no-wrap", "--title", "VOOL cannot start", "--text", message]
        if shutil.which("kdialog"):
            return ["kdialog", "--error", message, "--title", "VOOL cannot start"]
        return None
    return None


def _show_startup_blocker_dialog(message: str) -> None:
    """First-run law (2026-11-01): a decrypt failure at startup is a plain user message and
    untouched data, never a silent quit. Best-effort on every surface; the sentence is
    always logged too, so an environment without a dialog tool still names the blocker."""
    _log(f"VOOL cannot start: {message}")
    if sys.platform == "win32":
        try:
            import ctypes

            ctypes.windll.user32.MessageBoxW(None, message, "VOOL cannot start", 0x10)  # MB_ICONERROR
        except Exception as exc:
            _log(f"startup blocker dialog unavailable ({exc!r})")
        return
    command = _startup_blocker_alert_command(message)
    if command is None:
        _log("startup blocker dialog unavailable: no dialog tool on this platform")
        return
    try:
        subprocess.run(
            command,
            check=False,
            timeout=60,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception as exc:
        _log(f"startup blocker dialog failed ({exc!r})")


def _startup_blocker_message(supervisor: object) -> str | None:
    """The dead child's own plain-language boot blocker, when it named one."""
    blocker = getattr(supervisor, "startup_blocker", None)
    if isinstance(blocker, dict):
        message = str(blocker.get("message") or "").strip()
        if message:
            return message
    return None


def main() -> int:
    supervisor = None
    notification_bridge = None
    owned_pid: dict[str, int | None] = {"pid": None}
    done = threading.Event()
    # Linux package, after an in-app update: the pid of the runtime the updater started, handed over
    # by the window this one replaces. Read once and removed, so no runtime this host starts inherits it.
    handed_pid = os.environ.pop(_ADOPT_ENV, "")
    try:
        if _LINUX_PACKAGE and not linux_desktop.has_display():
            # The Linux package without a display can never show a window: say so before any runtime
            # starts. (Its launcher serves the chat for a browser then and does not come here.)
            _log("no desktop display (DISPLAY and WAYLAND_DISPLAY are unset); not opening a window")
            linux_desktop.tell_user("VOOL cannot open its window", linux_desktop.window_guidance())
            return 1
        if not _single_instance():
            _log("another VOOL window is already open; not opening a second")
            return 0
        _serve_come_forward_requests()

        # A pidfile naming a provably dead daemon is leftover garbage from a SIGKILL; clear it
        # before the identity gate so nothing mistakes it for a live occupant.
        _sweep_stale_runtime_pidfile()

        # Runtime ownership belongs to this long-lived native host, not to a short-lived shell
        # launcher. No window is created until the exact source identity answers /healthz.
        from installer.bundle.native_runtime_supervisor import NativeRuntimeError, NativeRuntimeSupervisor

        # Orphan defense for the child we are about to spawn: the daemon watches this pid and
        # exits when it dies (macOS has no PR_SET_PDEATHSIG). Armed only for the owned path --
        # an attached/foreign runtime is someone else's process tree.
        require_owned = str(os.environ.get("VOOL_NATIVE_REQUIRE_OWNED_RUNTIME") or "1").strip().lower() not in {
            "0", "false", "no", "off",
        }
        if require_owned:
            os.environ["VOOL_OWNED_BY_WINDOW_PID"] = str(os.getpid())

        supervisor = NativeRuntimeSupervisor.from_environment(module_path=__file__)
        _install_termination_handlers(supervisor, owned_pid)
        try:
            identity = supervisor.ensure_ready()
        except NativeRuntimeError as exc:
            _log(f"ERROR: exact native runtime unavailable ({exc})")
            blocker = _startup_blocker_message(supervisor)
            if blocker:
                # First-run law (2026-11-01): the runtime named its own decrypt failure;
                # the person reads it as a sentence, not as a window that never appears.
                _show_startup_blocker_dialog(blocker)
            else:
                _tell_linux_user("VOOL could not start", _runtime_failure_text(exc))
            return 1
        _adopt_updated_runtime(supervisor, identity, handed_pid)
        owned_child = getattr(supervisor, "process", None)
        if supervisor.owns_runtime and owned_child is not None:
            owned_pid["pid"] = int(owned_child.pid)
        _log(
            "runtime ready "
            f"commit={identity.get('commit_full') or identity.get('commit') or 'unknown'} "
            f"pid={identity.get('pid') or 'unknown'} "
            f"ownership={'native-host' if supervisor.owns_runtime else 'matching-existing'}"
        )

        # The WebView2 gate is Windows-only. macOS supplies WKWebView; Linux
        # operators must provision GTK/WebKitGTK or Qt before this native lane.
        if sys.platform == "win32" and not _has_webview2():
            _log("WebView2 runtime not found; using Edge fallback")
            _fallback_to_edge()
            return 0
        _claim_linux_app_identity()      # Linux: before pywebview loads GTK
        try:
            import webview  # pywebview -> WebView2 (Windows) / WKWebView (macOS) / WebKitGTK (Linux)
        except Exception as exc:
            _log(f"pywebview import failed ({exc!r})")
            return _no_native_window(exc)
        if sys.platform.startswith("linux"):
            _linux_wrap_window_factory(webview)

        try:
            isolated_webkit = _install_isolated_webkit_profile()
        except NativeWebKitProfileError as exc:
            _log(f"ERROR: native WebKit profile refused ({exc})")
            return 1
        api = _WindowApi()
        _claim_macos_app_name()          # so the menu bar / Cmd-Tab say VOOL, not VOOL/Python
        _install_native_frame_authority()
        window = webview.create_window("VOOL", URL, js_api=api, width=1220, height=860, min_size=(900, 640))
        if window is None:
            raise RuntimeError("pywebview returned no native window")
        _PRESENT_WINDOWS.append(window)
        api.set_window(window, webview)
        _register_url_scheme_handler()   # vool://auth/<provider>/callback and vool://routine/<id> (macOS)
        runtime_lost = _start_runtime_watchdog(supervisor, window, done)
        notification_bridge = _start_notification_bridge(window)
        # macOS: X hides to Dock, Cmd+Q quits (default on); the same post-start hook binds Cmd+,
        # to the Settings item, because pywebview creates custom menu items with no shortcut.
        _post_start = _dock_post_start(window)

        def _post_start_all() -> None:
            _run_post_start(_post_start)

        menu = _settings_menu(api)
        # An ambient Qt override must not bypass the verified Cocoa datastore.
        start_options = {"gui": "cocoa"} if isolated_webkit else {}
        if sys.platform.startswith("linux"):
            start_options.update(_linux_start_options())
        try:
            webview.start(_post_start_all, menu=menu, **start_options)
        except TypeError:
            # An older pywebview without the `menu` keyword: start the window anyway. Settings
            # stays reachable from the chat sidebar and from Cmd+, inside the page; only the menu
            # bar entry is missing. Never trade the whole window for the menu.
            _log("pywebview does not accept a menu; starting without the Settings menu item")
            try:
                if start_options:
                    webview.start(_post_start_all, **start_options)
                else:
                    webview.start(_post_start_all)
            except TypeError as exc:
                if isolated_webkit:
                    raise NativeWebKitProfileError("verified Cocoa backend could not start") from exc
                raise
        if _UPDATE_HANDOFF:
            _log("native window closed for the update handoff")
            return 0
        _log("native window closed")
        return 3 if runtime_lost.is_set() else 0
    except NativeWebKitProfileError as exc:
        _log(f"ERROR: native WebKit profile refused ({exc})")
        return 1
    except Exception as exc:
        _log(f"native window failed ({exc!r})")
        return _no_native_window(exc)
    finally:
        if notification_bridge is not None:
            with contextlib.suppress(Exception):
                notification_bridge.stop()
        if supervisor is not None:
            with contextlib.suppress(Exception):
                supervisor.shutdown()
            with contextlib.suppress(Exception):
                _sweep_owned_runtime_pidfile(owned_pid.get("pid"))
            with contextlib.suppress(Exception):
                _sweep_stale_runtime_pidfile()
            _log("native runtime ownership released")
        if not _UPDATE_HANDOFF:
            with contextlib.suppress(Exception):
                _stop_adopted_runtime()
        done.set()
        _stop_serving_come_forward_requests()
        for held in list(_LOCK_HANDLES):
            with contextlib.suppress(Exception):
                os.close(held)
        _LOCK_HANDLES.clear()


if __name__ == "__main__":
    sys.exit(main())
