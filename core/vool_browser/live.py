"""Owner-supervised browsing. Remote documents are inert, untrusted evidence.

The existing engine discovery and pinned HTTP gateway own launch and transport.
The model can propose, inspect and stop. Only the same-origin owner HTTP door
can consume a proposal. Nothing in a tool argument can approve one.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import contextvars
import copy
import ipaddress
import json
import shutil
import socket
import tempfile
import threading
import time
import uuid
import zlib
from datetime import timezone
from email.utils import parsedate_to_datetime
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.parse import parse_qsl, quote, urlencode, urljoin, urlsplit, urlunsplit
from urllib.request import Request

from core.runtime_paths import active_data_dir
from core.secret_env import child_env
from core.vool_browser.engine import find_engine_binary, isolation_launch_flags, refuse_real_profile_target
from core.vool_browser.ops import Untrusted

MAX_BYTES = 2_000_000
# A page's look: its stylesheets, raster images and fonts, fetched only while the page the owner
# approved is loading, GET only, through the same pinned public-address gateway, without cookies,
# and within one budget per page. Scripts, frames, media, XHR and everything else stay refused.
ASSET_TYPES = {
    "stylesheet": ("text/css",),
    "image": ("image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/x-icon", "image/vnd.microsoft.icon",
              # An SVG used as an image cannot run script or fetch anything in Chromium.
              "image/svg+xml"),
    "font": ("font/woff2", "font/woff", "font/ttf", "font/otf", "application/font-woff", "application/font-woff2", "application/x-font-woff"),
}
ASSET_REQUESTS = 80
#: Redirect hops an owner's own step follows; a step VOOL asked for still stops at the first one.
OWNER_REDIRECTS = 5
ASSET_BYTES = 12_000_000
TIMEOUT = 8
#: How long a proposal waits for the owner's decision.
_APPROVAL_WINDOW_S = 120
ENGINE_START_TIMEOUT = 60
_LOCK = threading.RLock()
_SESSIONS: dict[tuple[str, str], LiveSession] = {}


class BrowserFault(ValueError):
    pass


def _exited(process: Any) -> bool:
    import psutil

    try:
        return process.status() == psutil.STATUS_ZOMBIE
    except psutil.NoSuchProcess:
        return True


def _root() -> Path:
    return active_data_dir() / "live_browser"


def enabled() -> bool:
    try:
        return json.loads((_root() / "setting.json").read_text()).get("enabled") is True
    except (OSError, ValueError, AttributeError):
        return False


def configured() -> bool:
    return (_root() / "setting.json").exists()


def available() -> bool:
    from core import policy_engine

    return enabled() and policy_engine.allow_web_fallback() and not policy_engine.local_only_mode()


def settings() -> dict[str, Any]:
    from core import policy_engine

    return {"ok": True, "enabled": enabled(), "available": available(), "agent_in_window": works_in_window(),
            "local_only": policy_engine.local_only_mode(), "web_enabled": policy_engine.allow_web_fallback()}


def set_enabled(value: bool) -> dict[str, Any]:
    from core import policy_engine

    if type(value) is not bool:
        raise BrowserFault("invalid_setting")
    if value and (policy_engine.local_only_mode() or not policy_engine.allow_web_fallback()):
        raise BrowserFault("web_off")
    with _LOCK:
        _root().mkdir(parents=True, exist_ok=True, mode=0o700)
        target = _root() / "setting.json"
        temp = target.with_suffix(".tmp")
        saved = _saved()
        if not target.exists():
            # Turned on for the first time: VOOL's own steps start in the separate view (one page, nothing
            # remembered), not the window where the person is signed in to sites. Working in that window is the
            # person's own choice, the switch beside this one (sls 2026-12-04, SETTINGS-AUDIT fix 4). A computer
            # that had the browser before keeps what it had.
            saved.setdefault("agent_in_window", False)
        temp.write_text(json.dumps({**saved, "enabled": value}))
        temp.replace(target)
        if not value:
            _stop_each(list(_SESSIONS.items()))
    if not value:
        # Off means off for the everyday window too, private windows included.
        from . import desk

        desk.stop_all()
    return settings()


def _saved() -> dict[str, Any]:
    try:
        data = json.loads((_root() / "setting.json").read_text())
    except (OSError, ValueError):
        return {}
    return {key: data[key] for key in ("enabled", "agent_in_window") if type(data.get(key)) is bool} if isinstance(data, dict) else {}


def set_agent_in_window(value: bool) -> dict[str, Any]:
    """Choose where VOOL's own browser steps run. Open sessions end, so the next step uses the choice."""
    if type(value) is not bool:
        raise BrowserFault("invalid_setting")
    with _LOCK:
        _root().mkdir(parents=True, exist_ok=True, mode=0o700)
        target = _root() / "setting.json"
        temp = target.with_suffix(".tmp")
        temp.write_text(json.dumps({**_saved(), "agent_in_window": value}))
        temp.replace(target)
        _stop_each(list(_SESSIONS.items()))
    return settings()


def _check() -> None:
    if not available():
        raise BrowserFault("web_off")


def _key(chat: str) -> tuple[str, str]:
    if not chat or len(chat) > 256:
        raise BrowserFault("chat_required")
    return str(active_data_dir()), chat


def chat_active(chat: str) -> bool:
    from core.context_namespace import load_chat_namespace

    try:
        namespace = load_chat_namespace(chat)
        return namespace is None or namespace.lifecycle_state == "active"
    except Exception:
        raise BrowserFault("chat_inactive") from None


def session(chat: str, *, create: bool = False) -> LiveSession | None:
    key = _key(chat)
    with _LOCK:
        if create and not chat_active(chat):
            raise BrowserFault("chat_inactive")
        item = _SESSIONS.get(key)
        if item is not None and not item.closed:
            from core.private_chat import is_private

            if item.private != is_private(chat):
                item.stop()
        if create and item is not None and item.closed and item.state != "stopped":
            raise BrowserFault("busy")
        if create and (item is None or item.closed):
            _check()
            item = _new_session(chat)
            _SESSIONS[key] = item
        return item


def works_in_window() -> bool:
    """Whether VOOL's own browser steps run in the person's VOOL browser window.

    Off on a computer that first turned the browser on after it became the person's choice (set_enabled
    writes it); on for one that had the browser before, unless switched off. Off, VOOL keeps to the
    separate view: one page, page scripts off, nothing remembered.
    """
    try:
        return json.loads((_root() / "setting.json").read_text()).get("agent_in_window") is not False
    except (OSError, ValueError, AttributeError):
        return True


def _new_session(chat: str) -> LiveSession:
    from core.private_chat import is_private

    # A private chat never touches the lasting profile: it keeps the separate view,
    # whose profile is deleted when the chat's browser closes.
    if works_in_window() and not is_private(chat):
        from .desk_session import DeskSession

        return DeskSession(chat)
    return LiveSession(chat)


def stop_chat(chat: str) -> None:
    key = _key(chat)
    with _LOCK:
        item = _SESSIONS.get(key)
        if item:
            item.stop()
            _SESSIONS.pop(key, None)


def _stop_each(items: list[tuple[tuple[str, str], LiveSession]]) -> None:
    # One failed cleanup does not leave the other browsers running. Each failed
    # session stays registered so its purge can be retried.
    failure = None
    for key, item in items:
        try:
            item.stop()
            _SESSIONS.pop(key, None)
        except BrowserFault as exc:
            failure = failure or exc
    if failure is not None:
        raise failure


def stop_all() -> None:
    with _LOCK:
        _stop_each(list(_SESSIONS.items()))


def _sent_fields(content_type: str, body: bytes) -> list[tuple[str, str, bool]] | None:
    kind = content_type.split(";")[0].strip().lower()
    try:
        if kind == "application/x-www-form-urlencoded":
            return [(name, value, False) for name, value in parse_qsl(body.decode("utf-8", "strict"), keep_blank_values=True, strict_parsing=bool(body))]
        if kind == "multipart/form-data":
            from email.parser import BytesParser

            message = BytesParser().parsebytes(b"Content-Type: " + content_type.encode("latin-1") + b"\r\nMIME-Version: 1.0\r\n\r\n" + body)
            if not message.is_multipart() or message.defects:
                return None
            sent = []
            for part in message.get_payload():
                name = part.get_param("name", header="content-disposition")
                filename = part.get_param("filename", header="content-disposition")
                if not isinstance(name, str) or (filename is not None and not isinstance(filename, str)):
                    return None
                payload = part.get_payload(decode=True) or b""
                sent.append((name, filename if filename is not None else payload.decode("utf-8", "strict"), filename is not None))
            return sent
    except (UnicodeError, ValueError):
        return None
    return None


def _sent_as_reviewed(content_type: str | None, body: bytes | None, reviewed: list[dict] | None) -> bool:
    """A submission goes out only as the owner reviewed it: the same fields in the same
    order and the same values (a password's value is never shown, so only its name is).
    Anything that cannot be read back, such as an unknown encoding, is refused."""
    if reviewed is None:
        return False
    sent = _sent_fields(str(content_type or ""), body or b"")
    if sent is None or len(sent) != len(reviewed):
        return False
    def lines(text: str) -> str:
        # Browsers send line breaks as CRLF; the reviewed form data holds them as typed.
        return text.replace("\r\n", "\n").replace("\r", "\n")

    for (name, value, is_file), field in zip(sent, reviewed, strict=True):
        if lines(name) != lines(field["name"]) or is_file != bool(field.get("file")):
            return False
        if not field.get("secret") and lines(value) != lines(field["value"]):
            return False
    return True


def _canonical_url(value: Any) -> str:
    import idna

    try:
        parts = urlsplit(str(value or "").strip())
        if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
            raise ValueError("destination")
        host = parts.hostname
        host = f"[{host}]" if ":" in host else idna.encode(host, uts46=True).decode("ascii")
        port = parts.port
        authority = host if port is None or port == (443 if parts.scheme == "https" else 80) else f"{host}:{port}"
        result = urlunsplit((parts.scheme, authority, quote(parts.path or "/", safe="/%:@!$&'()*+,;=-._~"), quote(parts.query, safe="/%?:@!$&'()*+,;=-._~"), ""))
        if len(result) > 4096:
            raise ValueError("destination")
        return result
    except (ValueError, UnicodeError):
        raise BrowserFault("destination_refused") from None


def _private_by_name(url: str, fixture_origin: str = "") -> bool:
    """A local name or a non-public IP literal. Names that RESOLVE privately are refused at fetch."""
    parts = urlsplit(url)
    if fixture_origin and f"{parts.scheme}://{parts.netloc}" == fixture_origin:
        return False
    host = (parts.hostname or "").strip("[]").lower().rstrip(".")
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".lan", ".home.arpa")):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return not address.is_global or address.is_multicast


def _harmful(url: str) -> bool:
    """On the lists of harmful sites. VOOL's own steps never open such a site; only the
    person can, from the warning in their own browser window."""
    from . import site_lists

    return site_lists.listed_url(url)


def _addresses(url: str, fixture_origin: str = "") -> tuple[str, ...]:
    parts = urlsplit(url)
    if parts.scheme not in {"https", "http"} or not parts.hostname or parts.username or parts.password:
        raise BrowserFault("destination_refused")
    if _harmful(url):
        raise BrowserFault("harmful_site")
    if parts.fragment:
        parts = parts._replace(fragment="")
    from core.runtime_served_origins import runtime_origin_refusal

    if runtime_origin_refusal(url):
        raise BrowserFault("destination_refused")
    from core import private_web

    if private_web.resolved_at_far_end(parts.hostname):
        return ()
    answers = tuple(sorted({r[4][0] for r in socket.getaddrinfo(parts.hostname, parts.port or (443 if parts.scheme == "https" else 80), type=socket.SOCK_STREAM)}))
    fixture = bool(fixture_origin) and f"{parts.scheme}://{parts.netloc}" == fixture_origin
    if not answers or (any(not ipaddress.ip_address(a).is_global or ipaddress.ip_address(a).is_multicast for a in answers) and not fixture):
        raise BrowserFault("destination_refused")
    return answers


def _same_url(a: str, b: str) -> bool:
    """One address, as Chromium and the gate each spell it (fragment and bare-host slash aside)."""
    def norm(value: str) -> tuple:
        parts = urlsplit(str(value or "").split("#", 1)[0])
        return (parts.scheme.lower(), parts.netloc.lower(), parts.path or "/", parts.query)
    return norm(a) == norm(b)


def _fetch(url: str, method: str, headers: dict, data: bytes | None, fixture_origin: str, stopped: tuple[threading.Event, threading.Event], source_context: dict, download: bool, telemetry=None, asset: tuple[str, ...] = ()) -> tuple[int, dict, bytes]:
    """No ambient proxy, pinned DNS, no redirects, bounded decoded response."""
    from core.effect_gateway import named_background_effect_scope
    from core.remote_fetch_policy import open_remote

    _check()
    addresses = _addresses(url, fixture_origin)
    if any(event.is_set() for event in stopped):
        raise BrowserFault("stopped")
    _check()
    safe_headers = {k: v for k, v in headers.items() if k.lower() in {"content-type", "cookie", "accept", "user-agent"}}
    safe_headers["Accept-Encoding"] = "identity"
    req = Request(url, data=data, headers=safe_headers, method=method)
    with contextlib.ExitStack() as scope:
        scope.enter_context(named_background_effect_scope("browser.owner_action", source_context={**source_context, "surface": "api", "platform": "web_companion", "allow_remote_fetch": True}))
        if telemetry is not None:
            scope.enter_context(telemetry())
        try:
            response = open_remote(req, timeout=TIMEOUT, redirect_policy="refuse", pinned_addresses=addresses)
        except HTTPError as exc:
            if 300 <= exc.code < 400:
                return exc.code, {**dict(exc.headers), "_cookies": exc.headers.get_all("Set-Cookie", [])}, b""
            response = exc
        with response:
            status = response.status
            if download and not 200 <= status < 300:
                raise BrowserFault("page_failed")
            result_headers = dict(response.headers)
            result_headers["_cookies"] = response.headers.get_all("Set-Cookie", [])
            if 300 <= status < 400:
                return status, result_headers, b""
            if int(response.headers.get("Content-Length", "0")) > MAX_BYTES:
                raise BrowserFault("page_too_large")
            media_type = response.headers.get("Content-Type", "").split(";", 1)[0].lower()
            if asset:
                if media_type not in asset:
                    raise BrowserFault("download_refused")
            elif not download and ("attachment" in response.headers.get("Content-Disposition", "").lower() or media_type not in {"text/html", "text/plain", "application/xhtml+xml"}):
                raise BrowserFault("download_refused")
            chunks = []
            size = 0
            while size <= MAX_BYTES:
                if any(event.is_set() for event in stopped):
                    raise BrowserFault("stopped")
                chunk = response.read(min(65536, MAX_BYTES + 1 - size))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
            raw = b"".join(chunks)
            if len(raw) > MAX_BYTES:
                raise BrowserFault("page_too_large")
            encoding = response.headers.get("Content-Encoding", "identity").strip().lower()
            if encoding in {"gzip", "deflate"}:
                decoder = zlib.decompressobj(31 if encoding == "gzip" else 15)
                try:
                    decoded = decoder.decompress(raw, MAX_BYTES + 1)
                except zlib.error:
                    if encoding != "deflate":
                        raise BrowserFault("page_failed") from None
                    decoder = zlib.decompressobj(-15)
                    decoded = decoder.decompress(raw, MAX_BYTES + 1)
                if len(decoded) > MAX_BYTES or decoder.unconsumed_tail:
                    raise BrowserFault("page_too_large")
                if not decoder.eof or decoder.unused_data:
                    raise BrowserFault("page_failed")
                raw = decoded
            elif encoding not in {"identity", ""}:
                raise BrowserFault("page_failed")
            return status, result_headers, raw


def _driver_process(manager: Any) -> Any:
    """The driver subprocess handle of an ``async_playwright()`` manager, or None.

    Playwright keeps it on private attributes, and 1.65 moved it: the pipe
    transport used to hang off the manager's Connection and now hangs off its
    PlaywrightClient. Both known layouts are read. Anything else returns None and
    the caller fails closed instead of running a driver it cannot clean up.
    """
    for owner in (getattr(manager, "_client", None), getattr(manager, "_connection", None)):
        proc = getattr(getattr(owner, "_transport", None), "_proc", None)
        if proc is not None and isinstance(getattr(proc, "pid", None), int):
            return proc
    return None


_OPEN_HERE = """el => {
  const here = n => { if (n && n.getAttribute('target')) n.setAttribute('target', '_self'); };
  here(el.closest('a,area')); here(el.form || el.closest('form'));
  if (el.getAttribute('formtarget')) el.setAttribute('formtarget', '_self');
  for (const base of document.querySelectorAll('base[target]')) base.setAttribute('target', '_self');
}"""


class LiveSession:
    #: False here: the separate view. True in the session that works in the person's window.
    in_window = False

    def __init__(self, chat: str, *, fixture_origin: str = "", lease_seconds: float = 120) -> None:
        from core.private_chat import is_private

        self.chat = chat
        self.private = is_private(chat)
        # Test fixtures can allow exactly their own random loopback origin through
        # this Python constructor. No request or tool field can set this value.
        self.fixture_origin = fixture_origin
        self.id = uuid.uuid4().hex
        self.profile = _root() / "profiles" / self.id
        self.closed = False
        self.takeover = False
        self.pending: dict[str, Any] | None = None
        self.state = "ready"
        self.result: dict[str, Any] = {}
        self.frame = ""
        self.url = ""
        self.title = ""
        # The owner's back/forward list: addresses this session finished loading, in order.
        # Going back is an ordinary GET of that address, through the same gateway and permit.
        self.history: list[str] = []
        self.history_index = -1
        self.view = [1100, 720]
        self._document_origin = ""
        self.nodes: list[dict] = []
        self._forms: list[dict] = []
        self._submission_previews: dict[str, list[dict]] = {}
        self.revision = 0
        self.last_activity = time.monotonic()
        self._lease_seconds = max(1, float(lease_seconds))
        self._owner_deadline = self.last_activity + self._lease_seconds
        self._completed: dict[str, dict] = {}
        # How each of the last few proposals ended, by id, for the chat card: a step the owner
        # took over from must never read "Done" because the page behind it is still there.
        self._ended: dict[str, str] = {}
        self._telemetry: dict[str, Any] = {}
        self._lease_cleanup = None
        self._mutex = threading.RLock()
        self._stop_lock = threading.Lock()
        self._owner_filled: set[tuple[str, int, str]] = set()
        # The current address came from submitting a GET form: its query holds the
        # form's fields (hidden ones and the owner's entries), which a model never reads.
        self._url_from_form = False
        self._loop, self._thread = self._start_loop()
        self._context = None
        self._driver = None
        self._driver_manager = None
        self._driver_start = None
        self._opening = None
        self._engine_closed = False
        self._loop_stop_requested = False
        self._closing_future = None
        self._page = None
        self._task = None
        self._permit: dict[str, Any] | None = None
        self._blocked = ""
        self._stopped = threading.Event()
        self._routes: set[asyncio.Task] = set()
        self._execution_task = None
        self.cleanup_metrics = {}
        self._owned_processes: dict[int, float] = {}
        # Chromium's own scratch directory (Unix sockets, temp files); created at
        # launch, removed with the profile.
        self._engine_tmp: Path | None = None
        self._driver_pid = 0
        self._download: tuple[str, bytes] | None = None
        # Open only while an approved page is loading: what its look may still fetch.
        self._assets: dict[str, Any] | None = None
        self._proxy_server = None
        self._proxy_clients: set[Any] = set()
        self.engine_network_refusals = 0
        # Requests the page itself made outside an approved load, refused before any network.
        self.page_request_refusals = 0
        self._loop.call_soon_threadsafe(self._check_owner_lease)

    def _start_loop(self):
        """The event loop this session's engine work runs on, and the thread that owns it."""
        loop = asyncio.new_event_loop()
        self._loop = loop
        thread = threading.Thread(target=contextvars.Context().run, args=(self._run,), daemon=True, name="live-browser")
        thread.start()
        return loop, thread

    def _end_loop(self) -> None:
        if not self._loop_stop_requested:
            self._loop.call_soon_threadsafe(self._loop.stop)
            self._loop_stop_requested = True
        self._thread.join(timeout=2)
        if self._thread.is_alive():
            raise BrowserFault("cleanup_failed")

    def owner_heartbeat(self) -> None:
        """Only the owner HTTP state door renews presence, never model reads."""
        with self._mutex:
            if not self.closed:
                self._owner_deadline = time.monotonic() + self._lease_seconds

    def _check_owner_lease(self) -> None:
        if self.closed:
            return
        if time.monotonic() < self._owner_deadline:
            self._loop.call_later(min(5, self._lease_seconds / 2), self._check_owner_lease)
            return
        # Cleanup cannot join this event loop from its own thread. The owned
        # cleanup thread leaves the loop free to finish context/driver closure.
        self._lease_cleanup = threading.Thread(target=self._expire_owner_lease, daemon=True)
        self._lease_cleanup.start()

    def _expire_owner_lease(self) -> None:
        # Preserve cleanup_failed and the retryable session for the owner.
        with contextlib.suppress(BrowserFault):
            self.stop()

    def _complete(self, proposal_id: str, result: dict) -> None:
        with self._mutex:
            self._completed[proposal_id] = result
            self._end(proposal_id, str(result.get("status") or ("executed" if result.get("ok") else "failed")))
            while len(self._completed) > 8:
                self._completed.pop(next(iter(self._completed)))

    def _end(self, proposal_id: str, status: str) -> None:
        # Caller holds _mutex. The first ending recorded is the true one.
        self._ended.setdefault(proposal_id, status)
        while len(self._ended) > 8:
            self._ended.pop(next(iter(self._ended)))

    def wait_for_owner(self, proposal: dict, source_context: dict) -> dict:
        """Continue the original served tool call after its exact owner decision."""
        from core.i18n import catalog_for
        from core.runtime_task_events import emit_runtime_event
        from core.tool_intent_executor import _turn_was_cancelled

        proposal_id = proposal["id"]
        view_url = "/browser?chat=" + quote(self.chat)
        emit_runtime_event(
            source_context, event_type="browser_approval_required",
            message=catalog_for(str(source_context.get("ui_locale") or "en")).text("live.approval_required"),
            details={"view_url": view_url, "proposal_id": proposal_id, "op": proposal["op"]},
        )
        from core import runtime_active_clock

        with contextlib.ExitStack() as human_wait:
            if runtime_active_clock.enabled():
                # The owner is waited on from the moment the proposal was put in front of them, not from when this
                # call got here: the approval event above and the navigation note before it took half a second on
                # a loaded CI runner (fe98e849, shard 5), and that half second was charged to the turn's own clock.
                asked_at = float(proposal.get("expires") or 0) - _APPROVAL_WINDOW_S
                human_wait.enter_context(runtime_active_clock.paused(since=asked_at if asked_at > 0 else None))
            return self._wait_for_decision(proposal, source_context, human_wait, _turn_was_cancelled)

    def _wait_for_decision(self, proposal: dict, source_context: dict, human_wait, cancelled) -> dict:
        proposal_id = proposal["id"]
        view_url = "/browser?chat=" + quote(self.chat)
        while time.monotonic() < proposal["expires"] + 22:
            if cancelled(source_context) or not available():
                self.stop()
                return {"ok": False, "status": "cancelled" if available() else "web_off"}
            with self._mutex:
                if self.closed:
                    return {"ok": False, "status": self.state}
                if not self.pending or self.pending["id"] != proposal_id:
                    human_wait.close()  # Engine/model time remains chargeable.
                if proposal_id in self._completed:
                    return {**copy.deepcopy(self._completed.pop(proposal_id)), "view_url": view_url}
                if self.takeover:
                    return {"ok": False, "status": "paused", "view_url": view_url}
                if self.pending and self.pending["id"] == proposal_id and time.monotonic() >= proposal["expires"]:
                    self.pending = None
                    self._submission_previews.pop(proposal_id, None)
                    self._telemetry.pop(proposal_id, None)
                    self.state = "refused"
                    self._end(proposal_id, "stale_approval")
                    return {"ok": False, "status": "stale_approval", "view_url": view_url}
            self._stopped.wait(.05)
        self.stop()
        return {"ok": False, "status": "operation_timeout", "view_url": view_url}

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._loop.run_forever()
        tasks = asyncio.all_tasks(self._loop)
        for task in tasks:
            task.cancel()
        self._loop.run_until_complete(asyncio.gather(*tasks, return_exceptions=True))
        self._loop.run_until_complete(self._loop.shutdown_asyncgens())
        self._loop.close()

    async def _open(self) -> None:
        # Takeover can cancel an operation while the engine is starting. One
        # shielded initializer prevents a partial context or duplicate driver.
        if self._opening is None:
            self._opening = asyncio.create_task(self._initialize())
        await asyncio.shield(self._opening)

    async def _initialize(self) -> None:
        if self._context is not None:
            return
        from playwright.async_api import async_playwright

        binary = find_engine_binary()
        if not binary:
            raise BrowserFault("engine_missing")
        if not self.profile.resolve().is_relative_to(active_data_dir().resolve()) or refuse_real_profile_target(str(self.profile.resolve())):
            raise BrowserFault("invalid_profile")
        self.profile.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self._driver_start is None:
            self._driver_manager = async_playwright()
            self._driver_start = asyncio.create_task(self._driver_manager.start())
        self._driver = await asyncio.shield(self._driver_start)
        if self.closed:
            raise BrowserFault("stopped")
        # The driver's actual subprocess handle, never a process-name search.
        proc = _driver_process(self._driver_manager)
        if proc is None:
            # An unknown Playwright layout: no owned handle means no exact cleanup,
            # so the engine is stopped and the page is refused, never run untracked.
            with contextlib.suppress(Exception):
                await self._driver.stop()
            raise BrowserFault("engine_missing")
        self._driver_pid = proc.pid
        self._record_process(proc.pid)
        flags = [a for a in isolation_launch_flags(profile_dir=str(self.profile)) if not a.startswith("--user-data-dir=")]

        # Chromium puts its Unix sockets under TMPDIR. A socket path is limited to
        # about 100 bytes, and the profile path under the VOOL data directory can
        # already be that long, so on Linux the engine died at launch (SIGTRAP) and
        # every page answered page_failed. A short private directory of its own,
        # owner-only and removed with the profile, keeps the sockets valid.
        if self._engine_tmp is None:
            self._engine_tmp = Path(tempfile.mkdtemp(prefix="vool-lb-"))
        self._proxy_server = await asyncio.start_server(self._deny_engine_network, '127.0.0.1', 0)
        proxy_port = self._proxy_server.sockets[0].getsockname()[1]
        # Only the approved Python gateway can reach a site. Chromium's background
        # services see a rejecting loopback proxy; DNS and QUIC cannot bypass it.
        flags += ['--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
        self._context = await self._driver.chromium.launch_persistent_context(
            user_data_dir=str(self.profile), executable_path=binary, headless=True,
            args=flags, timeout=ENGINE_START_TIMEOUT * 1000, chromium_sandbox=True,
            proxy={'server':f'http://127.0.0.1:{proxy_port}', 'bypass':'<-loopback>'},
            downloads_path=str(self.profile / "downloads"), env=child_env(TMPDIR=str(self._engine_tmp)),
            java_script_enabled=False, service_workers="block", accept_downloads=False,
            permissions=[], viewport={"width": 1100, "height": 720},
        )
        self._browser = self._context.browser
        self._record_driver_tree()
        await self._context.route("**/*", self._route)
        await self._context.route_web_socket("**/*", lambda ws: ws.close())
        self._page = self._context.pages[0] if self._context.pages else await self._context.new_page()
        self._page.set_default_timeout(TIMEOUT * 1000)
        self._context.on("page", lambda page: asyncio.create_task(page.close()) if page != self._page else None)
        self._page.on("dialog", lambda dialog: asyncio.create_task(dialog.dismiss()))
        self._page.on("download", lambda download: asyncio.create_task(download.cancel()))

    async def _deny_engine_network(self, reader, writer) -> None:
        self._proxy_clients.add(writer)
        self.engine_network_refusals += 1
        try:
            with contextlib.suppress(asyncio.TimeoutError, ConnectionError):
                await asyncio.wait_for(reader.read(4096), timeout=1)
                writer.write(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
                await writer.drain()
        finally:
            writer.close()
            with contextlib.suppress(asyncio.TimeoutError, ConnectionError):
                await asyncio.wait_for(writer.wait_closed(), timeout=1)
            self._proxy_clients.discard(writer)

    async def _route(self, route: Any) -> None:
        request = route.request
        task = asyncio.current_task()
        self._routes.add(task)
        permit = self._permit
        try:
            _check()
            assets = self._assets
            if (assets is not None and not self.closed and request.method == "GET" and request.resource_type in ASSET_TYPES
                    and urlsplit(request.url).scheme in {"http", "https"}):
                await self._route_asset(route, request, assets)
                return
            if self.closed or not permit or not _same_url(request.url, permit["url"]) or request.method != permit["method"] or permit["used"]:
                if (not self.closed and request.method == "GET" and request.is_navigation_request()
                        and self._page is not None and request.frame == self._page.main_frame
                        and urlsplit(request.url).scheme in {"http", "https"}):
                    # A page moving itself on (a meta refresh) is not the owner's hand. Answering
                    # "no content" keeps the current page on screen instead of an error page, and
                    # the pane offers the address so the owner can open it with one click.
                    self.result.setdefault("redirect", Untrusted.wrap(request.url, url=self.url or request.url, origin=""))
                    await route.fulfill(status=204, body=b"")
                    return
                self.page_request_refusals += 1
                await route.abort()
                return
            permit["used"] = True
            if request.method != "GET" and not _sent_as_reviewed(await request.header_value("content-type"), request.post_data_buffer, permit.get("fields")):
                self._blocked = "submission_changed"
                await route.abort()
                return
            status, headers, raw = await asyncio.to_thread(_fetch, request.url, request.method, await request.all_headers(), request.post_data_buffer, self.fixture_origin, (self._stopped, permit["cancelled"]), {"session_id": self.chat, "private_chat": self.private}, False, permit.get("telemetry"))
            if self.closed or self._permit is not permit or not available():
                await route.abort()
                return
            await self._accept_cookies(request.url, headers.get("_cookies", []))
            low = {k.lower(): v for k, v in headers.items()}
            if 300 <= status < 400:
                target = urljoin(request.url, low.get("location", ""))
                if (permit.get("follow", 0) > 0 and status in {301, 302, 303, 307, 308}
                        and urlsplit(target).scheme in {"http", "https"}
                        and (request.method == "GET" or status in {301, 302, 303})):
                    # The owner's own step (an address they typed, a link they clicked, a form they
                    # approved) goes where the site sends it, one hop at a time, each hop through
                    # the same gate: GET, pinned public address, no private or local target.
                    permit["next"] = target
                    # "No content" ends this navigation without an error page; the step then
                    # opens the next hop itself (see _navigating).
                    await route.fulfill(status=204, body=b"")
                    return
                self._blocked = "redirect_refused"
                self.result = {"redirect": Untrusted.wrap(target, url=request.url, origin="")}
                if request.is_navigation_request() and self._page is not None and request.frame == self._page.main_frame:
                    # Keep the page that was on screen instead of an error page; the pane offers the address.
                    await route.fulfill(status=204, body=b"")
                else:
                    await route.abort()
                return
            # No remote scripts, frames, forms that target another browsing context,
            # refresh navigation or subresources can escape the request gate.
            clean = {k: v for k, v in headers.items() if k.lower() == "content-type"}
            clean["X-DNS-Prefetch-Control"] = "off"
            clean["Content-Security-Policy"] = ("default-src 'none'; style-src 'unsafe-inline' http: https:; img-src http: https: data:; "
                                                "font-src http: https: data:; form-action 'self'; frame-src 'none'; base-uri 'none'")
            if 200 <= status < 300 and request.is_navigation_request():
                self._assets = {"left": ASSET_REQUESTS, "bytes": ASSET_BYTES, "cancelled": permit["cancelled"], "telemetry": permit.get("telemetry")}
            await route.fulfill(status=status, headers=clean, body=raw)
            parts = urlsplit(request.url)
            self._document_origin = (parts.scheme, parts.netloc)
        except asyncio.CancelledError:
            with contextlib.suppress(Exception):
                await route.abort()
            raise
        except Exception as exc:
            self._blocked = str(exc) if isinstance(exc, BrowserFault) else "connection_failed"
            self.result["failure_class"] = type(exc).__name__
            self.result["failure_phase"] = "network"
            with contextlib.suppress(Exception):
                if request.is_navigation_request() and self._page is not None and request.frame == self._page.main_frame:
                    # Keep the page that was on screen, as a refused redirect does. Aborted, the
                    # engine showed its own error page (chrome-error:// in the address bar) and
                    # reloaded it, and that reload read as the page sending the owner on to the
                    # address that had just failed (real pane, 2026-11-12).
                    await route.fulfill(status=204, body=b"")
                else:
                    await route.abort()
        finally:
            self._routes.discard(task)

    async def _route_asset(self, route: Any, request: Any, assets: dict[str, Any]) -> None:
        if assets["left"] <= 0 or assets["bytes"] <= 0 or assets["cancelled"].is_set():
            await route.abort()
            return
        assets["left"] -= 1
        try:
            # Two headers only: no cookie, no referrer, nothing that says which page asked.
            status, headers, raw = await asyncio.to_thread(
                _fetch, request.url, "GET", {"accept": "*/*", "user-agent": await request.header_value("user-agent") or ""}, None,
                self.fixture_origin, (self._stopped, assets["cancelled"]), {"session_id": self.chat, "private_chat": self.private},
                False, assets.get("telemetry"), ASSET_TYPES[request.resource_type],
            )
        except Exception:
            await route.abort()
            return
        # A redirect (3xx) is never followed, so an asset cannot bounce to a private or local address.
        if self.closed or self._assets is not assets or not 200 <= status < 300 or len(raw) > assets["bytes"]:
            await route.abort()
            return
        assets["bytes"] -= len(raw)
        # Only the type, never cookies, and an asset is never sniffed into something else. An SVG is
        # served to Chromium as an image under a policy that also forbids script and every fetch, so it
        # stays a picture even if a page tries to open it as a document.
        # Header names arrive in whatever case the site sent (HTTP/2 sends them lower case); an
        # empty type under nosniff makes Chromium drop the stylesheet or picture without a word.
        media_type = next((str(v) for k, v in headers.items() if k.lower() == "content-type"), "")
        await route.fulfill(status=status, body=raw, headers={
            "Content-Type": media_type, "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"})

    async def _accept_cookies(self, url: str, headers: list[str]) -> None:
        host = urlsplit(url).hostname
        cookies = []
        for value in headers:
            jar = SimpleCookie()
            try:
                jar.load(value)
            except CookieError:
                continue
            for morsel in jar.values():
                # Host-only scope: a response cannot plant a cookie for another
                # site or a public suffix. No cookie jar is ever persisted.
                declared = morsel["domain"].lstrip(".").lower()
                if declared and host != declared and not host.endswith("." + declared):
                    continue
                default_path = urlsplit(url).path.rpartition("/")[0] or "/"
                path = morsel["path"] if morsel["path"].startswith("/") else default_path
                cookie = {"name": morsel.key, "value": morsel.value, "domain": host,
                          "path": path, "secure": bool(morsel["secure"]),
                          "httpOnly": bool(morsel["httponly"])}
                same_site = morsel["samesite"].capitalize()
                if same_site in {"Lax", "Strict", "None"}:
                    cookie["sameSite"] = same_site
                try:
                    if morsel["max-age"]:
                        cookie["expires"] = max(1, time.time() + int(morsel["max-age"]))
                    elif morsel["expires"]:
                        date = parsedate_to_datetime(morsel["expires"])
                        cookie["expires"] = max(1, (date if date.tzinfo else date.replace(tzinfo=timezone.utc)).timestamp())
                except (TypeError, ValueError, OverflowError):
                    continue
                cookies.append(cookie)
        if cookies:
            await self._context.add_cookies(cookies)

    @property
    def engine_ready(self) -> bool:
        """The cold start finished: driver, engine and first page exist.

        This is the same boundary _execute_bounded uses to give the engine start
        its own allowance outside the operation budget. A failed start reports
        True as well; the operation's own handling then classifies it."""
        opening = self._opening
        return opening is not None and opening.done()

    def snapshot(self) -> dict[str, Any]:
        if not self.closed and not available():
            self.stop()
        with self._mutex:
            pending = copy.deepcopy(self.pending)
            if pending and pending['id'] in self._submission_previews:
                pending['submission'] = copy.deepcopy(self._submission_previews[pending['id']])
            if pending:
                pending["expires_in"] = max(0, int(pending["expires"] - time.monotonic()))
            return {"ok": True, "id": self.id, "state": self.state, "takeover": self.takeover,
                    "pending": pending, "url": self.url, "revision": self.revision, "title": self.title,
                    "can_back": self.history_index > 0, "can_forward": 0 <= self.history_index < len(self.history) - 1,
                    "view": list(self.view),
                    "nodes": self.nodes, "frame": self.frame, "result": self.result,
                    "private": self.private, "closed": self.closed, "download_ready": self._download is not None,
                    "in_window": self.in_window,
                    "ended": dict(self._ended)}

    def propose(self, op: str, args: dict[str, Any], *, actor: str = "agent") -> dict[str, Any]:
        _check()
        with self._mutex:
            self.last_activity = time.monotonic()
            if self.closed or self.state == "running" or self.pending:
                raise BrowserFault("busy")
            if actor == "agent" and self.takeover:
                raise BrowserFault("paused")
            if op in {"back", "forward", "reload"}:
                # Owner-only moves through the addresses this session already loaded.
                if actor != "owner":
                    raise BrowserFault("unsupported")
                step = {"back": -1, "forward": 1, "reload": 0}[op]
                index = self.history_index + step
                if not 0 <= index < len(self.history) or (op == "reload" and not self.url):
                    raise BrowserFault("invalid_input")
                op, args = "navigate", {"url": self.history[index], "history": index}
            if op not in {"navigate", "inspect", "click", "type", "scroll", "download", "upload"}:
                raise BrowserFault("unsupported")
            safe: dict[str, Any] = {}
            review = None
            if op in {"navigate", "download"}:
                url = _canonical_url(args.get("url"))
                if _private_by_name(url, self.fixture_origin):
                    # Plainly private or local by its own name: refused before any card, so the
                    # person is never asked to allow something that can never run.
                    raise BrowserFault("destination_refused")
                if _harmful(url):
                    # Refused before any card too: allowing it is not something a card can do.
                    raise BrowserFault("harmful_site")
                safe["url"] = url
                if op == "navigate" and actor == "owner" and type(args.get("history")) is int:
                    safe["history"] = args["history"]
                if op == "download":
                    parts = urlsplit(url)
                    if (parts.scheme, parts.netloc) != self._document_origin:
                        raise BrowserFault("destination_refused")
            if op in {"click", "type", "upload"}:
                selector = str(args.get("selector") or "")
                # Only a currently visible, observed node is actionable. Model CSS,
                # coordinates, page-supplied tool calls and hidden nodes cannot mint it.
                node = next((n for n in self.nodes if selector == n["selector"]), None)
                if node is None:
                    raise BrowserFault("element_missing")
                if node.get("target_too_long"):
                    raise BrowserFault("destination_refused")
                safe.update(node)
                if node.get("payment"):
                    raise BrowserFault("use_wallet")
                if node.get("navigates") or (op == "type" and args.get("submit")):
                    if node.get("password_form") and node["method"] == "GET":
                        raise BrowserFault("invalid_input")
                    safe["target"] = _canonical_url(node["target"])
                if op == "type":
                    text = str(args.get("text") or "")
                    if len(text) > 10000 or node.get("type") == "file":
                        raise BrowserFault("invalid_input")
                    if node["tag"] == "select":
                        choices = [o for o in node.get("options", []) if text in {o["value"], o["label"]}]
                        if len(choices) != 1 or args.get("submit"):
                            raise BrowserFault("invalid_input")
                        text = choices[0]["value"]
                    safe.update(text=text, submit=bool(args.get("submit")))
                    if safe["submit"] and safe["method"] == "GET" and node.get("name"):
                        parts = urlsplit(safe["target"])
                        pairs = parse_qsl(parts.query, keep_blank_values=True)
                        if sum(k == node["name"] for k, _ in pairs) != 1:
                            raise BrowserFault("invalid_input")
                        pairs = [(k, text if k == node["name"] else v) for k, v in pairs]
                        submitter = self._forms[node["form"]].get("default_submit") if node.get("form", -1) >= 0 else None
                        if submitter and submitter.get("image"):
                            raise BrowserFault("invalid_input")
                        if submitter and submitter.get("name"):
                            pairs.append((submitter["name"], submitter.get("value", "")))
                        safe["target"] = urlunsplit(parts._replace(query=urlencode(pairs)))
                if op == "upload":
                    file = args.get("file")
                    if node.get("type") != "file" or not isinstance(file, dict):
                        raise BrowserFault("invalid_input")
                    try:
                        raw = base64.b64decode(str(file.get("buffer") or ""), validate=True)
                    except ValueError:
                        raise BrowserFault("invalid_input") from None
                    if len(raw) > 1_000_000:
                        raise BrowserFault("page_too_large")
                    safe["file"] = {"name": Path(str(file.get("name") or "upload")).name[:100], "mimeType": "application/octet-stream", "buffer": base64.b64encode(raw).decode()}
                submits = (op == "click" and node.get("form", -1) >= 0 and node.get("navigates")) or (op == "type" and safe.get("submit"))
                if submits:
                    if node.get("form", -1) < 0:
                        raise BrowserFault("invalid_input")
                    from core.vool_browser.live_forms import submission_preview
                    from core.vool_browser.live_requests import submission_allowed

                    if actor == "agent" and not submission_allowed():
                        raise BrowserFault("request_scope_required")
                    try:
                        review = submission_preview(self._forms[node['form']], node, safe)
                    except ValueError:
                        raise BrowserFault("invalid_input") from None
            if op == "scroll":
                safe["direction"] = "up" if args.get("direction") == "up" else "down"
            token = uuid.uuid4().hex
            if actor == "agent":
                from core.remote_fetch_policy import capture_remote_fetch_telemetry

                self._telemetry[token] = capture_remote_fetch_telemetry()
            self.pending = {"id": token, "op": op, "args": safe, "actor": actor,
                            "revision": self.revision, "expires": time.monotonic() + _APPROVAL_WINDOW_S}
            if review is not None:
                self._submission_previews[token] = review
            self.state = "approval_required"
            return {"ok": False, "status": "approval_required", "view_url": "/browser?chat=" + quote(self.chat), "proposal": copy.deepcopy(self.pending)}

    #: What the owner's own hand in the pane may run without a second click: moving around
    #: and filling a field. Anything that sends data (a form, an upload), saves a file or
    #: pays keeps its review, whoever asked for it.
    OWNER_DIRECT_OPS = frozenset({"navigate", "scroll", "click", "type"})

    def run_owner_step(self, proposal_id: str) -> dict[str, Any] | None:
        """Run an owner proposal at once when it is a plain step; None leaves it for review.

        Only the owner HTTP door calls this, with a proposal it just made as the owner from
        the pane's own controls. Agent proposals never reach here and always wait for Allow.
        """
        with self._mutex:
            pending = self.pending
            if (not pending or pending["id"] != proposal_id or pending["actor"] != "owner"
                    or pending["op"] not in self.OWNER_DIRECT_OPS or proposal_id in self._submission_previews
                    or pending["args"].get("submit")):
                return None
        return self.decide(proposal_id, True)

    def decide(self, proposal_id: str, approve: bool) -> dict[str, Any]:
        _check()
        with self._mutex:
            pending = self.pending
            if not pending or pending["id"] != proposal_id:
                raise BrowserFault("stale_approval")
            review = self._submission_previews.pop(proposal_id, None)
            self.pending = None  # consume before dispatch; no replay, even after failure
            refused = not approve
            if refused:
                self._telemetry.pop(pending["id"], None)
                self.state = "refused"
                self._complete(pending["id"], {"ok": False, "status": "refused"})
            elif pending["expires"] < time.monotonic() or pending["revision"] != self.revision:
                self._telemetry.pop(pending["id"], None)
                self.state = "refused"
                raise BrowserFault("stale_approval")
            else:
                self.state = "running"
                pending["_telemetry"] = self._telemetry.pop(pending["id"], None)
                pending["_review"] = review
                # An owner-approved command has its own execution context. A nested
                # caller cannot accidentally transfer model confinement or authority.
                self._task = contextvars.Context().run(asyncio.run_coroutine_threadsafe, self._execute_bounded(pending), self._loop)
        # A snapshot may stop a session whose switch went off; stopping takes the
        # stop lock, so it is never reached while this session's mutex is held.
        return self.snapshot() if refused else {"ok": True, "state": "running"}

    async def _execute_bounded(self, proposal: dict) -> None:
        # A cold engine start (driver plus launch) gets its own allowance, so the
        # 20 s operation budget is not spent before the page is touched. A start
        # that fails or stalls is reported by _execute, which opens again.
        self._execution_task = asyncio.current_task()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(self._open(), timeout=ENGINE_START_TIMEOUT)
        try:
            await asyncio.wait_for(self._execute(proposal), timeout=20)
        except asyncio.TimeoutError:
            self._permit = None
            if not self.closed:
                self.result = {"failure_class": "operation_timeout", "failure_phase": "operation"}
                self.nodes = []
                self.frame = ""
                self.state = "page_failed"
                self._complete(proposal["id"], {"ok": False, "status": "page_failed", **self.result})

    async def _submit_and_wait(self, action) -> None:
        async with self._page.expect_navigation(wait_until="domcontentloaded", timeout=TIMEOUT * 1000):
            await action

    async def _navigating(self, step) -> None:
        """Run one navigating step; an owner's step then follows the site's redirects.

        The gate refuses each redirect response and names its target ("next" on the permit) when
        the permit allows following. Each hop is then a fresh, gated navigation: GET, pinned public
        address, the same private and local address refusal. A step VOOL asked for has no hops.
        """
        try:
            await step
        except Exception:
            if not (self._permit and self._permit.get("next")):
                raise
        while self._permit and self._permit.get("next") and not self.closed:
            permit = self._permit
            target = permit.pop("next")
            if permit.get("follow", 0) <= 0:
                self._blocked = "redirect_refused"
                self.result["redirect"] = Untrusted.wrap(target, url=self.url or target, origin="")
                return
            permit.update(url=target.split("#")[0], method="GET", used=False, follow=permit["follow"] - 1, fields=None)
            try:
                await self._page.goto(target, wait_until="domcontentloaded", timeout=TIMEOUT * 1000)
            except Exception:
                if not permit.get("next"):
                    raise

    async def _execute(self, proposal: dict) -> None:
        self._execution_task = asyncio.current_task()
        observe = True
        phase = "engine_start"
        try:
            _check()
            if self.closed:
                raise BrowserFault("stopped")
            await self._open()
            if self.closed:
                raise BrowserFault("stopped")
            phase = "page_action"
            op, args = proposal["op"], proposal["args"]
            self._blocked = ""
            self.result = {}
            self._download = None
            if op == "download":
                # Fetching an approved attachment must not navigate the live
                # document to an aborted/error page and lose its origin.
                self._permit = {"url": args["url"], "method": "GET", "used": True, "op": op, "cancelled": threading.Event(), "telemetry": proposal.get("_telemetry")}
                cookies = await self._context.cookies(args["url"])
                headers = {"Cookie": "; ".join(c["name"] + "=" + c["value"] for c in cookies)}
                status, response_headers, raw = await asyncio.to_thread(
                    _fetch, args["url"], "GET", headers, None, self.fixture_origin,
                    (self._stopped, self._permit["cancelled"]),
                    {"session_id": self.chat, "private_chat": self.private}, True, proposal.get("_telemetry"),
                )
                if self.closed:
                    raise BrowserFault("stopped")
                await self._accept_cookies(args["url"], response_headers.get("_cookies", []))
                if 300 <= status < 400:
                    self._blocked = "redirect_refused"
                    low = {k.lower(): v for k, v in response_headers.items()}
                    self.result = {"redirect": Untrusted.wrap(urljoin(args["url"], low.get("location", "")), url=args["url"], origin="")}
                else:
                    self._download = ("download.bin", raw)
            elif op == "navigate":
                self._url_from_form = False
                self._permit = {"url": args["url"].split("#")[0], "method": "GET", "used": False, "op": op, "cancelled": threading.Event(), "telemetry": proposal.get("_telemetry"),
                                "follow": OWNER_REDIRECTS if proposal.get("actor") == "owner" else 0}
                await self._navigating(self._page.goto(args["url"], wait_until="domcontentloaded", timeout=TIMEOUT * 1000))
            elif op in {"click", "type", "upload"}:
                # Only an action that leaves the page decides whether the next address was built by a form;
                # a fill on the result page keeps the address it was given.
                if args.get("submit") or (op == "click" and args.get("navigates")):
                    self._url_from_form = bool(args.get("form", -1) >= 0 and args.get("method") == "GET")
                if proposal.get("actor") == "owner" and op == "click" and not args.get("navigates"):
                    self._owner_filled.add(self._field_key(args))
                node = self._page.locator(args["selector"])
                if await node.count() != 1 or not await node.is_visible():
                    raise BrowserFault("element_missing")
                # A link or form made to open in another window opens here instead: the
                # session has one page, and the page it asked for is the one to read next.
                await node.evaluate(_OPEN_HERE)
                if op == "upload":
                    payload = dict(args["file"])
                    payload["buffer"] = base64.b64decode(payload["buffer"])
                    await node.set_input_files(payload)
                elif op == "type":
                    if args["tag"] == "select":
                        await node.select_option(value=args["text"])
                    else:
                        await node.fill(args["text"])
                    if proposal.get("actor") == "owner":
                        self._owner_filled.add(self._field_key(args))
                    if args.get("submit"):
                        self._permit = {"url": args["target"], "method": args["method"], "used": False, "op": op, "cancelled": threading.Event(), "telemetry": proposal.get("_telemetry"), "fields": proposal.get("_review"),
                                        "follow": OWNER_REDIRECTS if proposal.get("actor") == "owner" else 0}
                        await self._navigating(self._submit_and_wait(node.press("Enter")))
                elif args.get("navigates"):
                    self._permit = {"url": args["target"], "method": args["method"], "used": False, "op": op, "cancelled": threading.Event(), "telemetry": proposal.get("_telemetry"), "fields": proposal.get("_review"),
                                    "follow": OWNER_REDIRECTS if proposal.get("actor") == "owner" else 0}
                    await self._navigating(self._submit_and_wait(node.click()))
                else:
                    # A control that does not navigate (a checkbox, a plain button) is
                    # allowed no request at all.
                    await node.click()
            elif op == "scroll":
                await self._page.mouse.wheel(0, -600 if args["direction"] == "up" else 600)
            outcome = "ready" if not self._blocked else self._blocked
        except asyncio.CancelledError:
            observe = False
            outcome = "stopped" if self.closed else "paused" if self.takeover else "cancelled"
        except Exception as exc:
            self.result.setdefault("failure_class", type(exc).__name__)
            self.result.setdefault("failure_phase", phase)
            outcome = "ready" if self._download else (self._blocked or (str(exc) if isinstance(exc, BrowserFault) else "page_failed"))
        finally:
            proposal.pop("_telemetry", None)
            proposal.pop("_review", None)
            permit, self._permit = self._permit, None
            if not observe or outcome != "ready":
                self._assets = None
            try:
                if observe and not self.closed and self._page is not None:
                    try:
                        await self._observe()
                    except Exception as exc:
                        self.result["observation_failure_class"] = type(exc).__name__
                        self.result.setdefault("failure_phase", "observation")
                        self.nodes = []
                        self.frame = ""
                        if outcome == "ready" and not self._download:
                            outcome = "page_failed"
            finally:
                # The page's look had its chance while it loaded; nothing more is fetched for it.
                self._assets = None
                if permit:
                    permit["cancelled"].set()
            if not self.closed and outcome == "ready" and self.url and proposal["op"] in {"navigate", "click", "type", "upload"}:
                self._remember(proposal["args"].get("history"))
            if not self.closed:
                from core.vool_browser.receipts import build_receipt

                self.result["receipt"] = build_receipt(
                    op=proposal["op"], session=self.id, outcome=outcome,
                    final_url=self.url, origin=urlsplit(self.url).netloc,
                    approved_proposal_id=proposal["id"], revision=proposal["revision"],
                )
                self.state = outcome
                completed = {"ok": outcome == "ready", "status": "executed" if outcome == "ready" else outcome, "receipt": self.result["receipt"]}
                if outcome != "ready":
                    # Keep classification, never raw exception text or page data,
                    # on the completion returned to the original waiting call.
                    completed.update({key: self.result[key] for key in
                                      ("failure_class", "failure_phase", "observation_failure_class")
                                      if key in self.result})
                if outcome == "ready" and self.result.get("page"):
                    completed.update(copy.deepcopy(self.result["page"]))
                    completed["result"] = copy.deepcopy(self.result)
                    completed["nodes"] = {"content_class": "untrusted_page_evidence", "authority": "none", "items": self.model_nodes()}
                self._complete(proposal["id"], self.for_model(completed))

    def _remember(self, index: Any) -> None:
        if type(index) is int and 0 <= index < len(self.history):
            self.history_index = index
            self.history[index] = self.url
            return
        if self.history_index >= 0 and self.history[self.history_index] == self.url:
            return
        del self.history[self.history_index + 1:]
        self.history.append(self.url)
        if len(self.history) > 50:
            del self.history[0]
        self.history_index = len(self.history) - 1

    async def _observe(self) -> None:
        if self._assets is not None:
            # Give the page's look a moment to arrive; a slow image never holds the page up.
            with contextlib.suppress(Exception):
                await self._page.wait_for_load_state("load", timeout=4000)
        for attempt in range(3):
            try:
                await self._observe_once()
                return
            except Exception as exc:
                # A page that tries to move on by itself (a meta refresh) starts a navigation the
                # gate refuses; Chromium drops the reading context while it does. The page stays
                # where the owner put it, so read it again once things settle.
                if attempt == 2 or self.closed or "Execution context was destroyed" not in str(exc):
                    raise
                with contextlib.suppress(Exception):
                    await self._page.wait_for_load_state("domcontentloaded", timeout=2000)
                await asyncio.sleep(0.2)

    async def _observe_once(self) -> None:
        self.url = self._page.url
        # Fixed source, never a caller/page expression. Stable visible-node handles
        # are regenerated after every action and invalidated by the revision.
        from core.vool_browser.live_forms import OBSERVE, payment_form

        observed = await self._page.evaluate(OBSERVE)
        if self.closed:
            return
        self.nodes, self._forms = observed['nodes'], observed['forms']
        view = observed.get('view')
        if isinstance(view, list) and len(view) == 2 and all(type(v) is int and v > 0 for v in view):
            self.view = view
        for node in self.nodes:
            form = self._forms[node['form']] if node['form'] >= 0 else None
            if form is not None and payment_form(form):
                node['payment'] = True
            if node.get('payment'):
                node.pop('value', None)
                node.pop('value_truncated', None)
        text = (await self._page.locator("body").inner_text())[:50000]
        self.title = (await self._page.title())[:300]
        self.result["page"] = Untrusted.wrap(text, url=self.url, origin=urlsplit(self.url).netloc, title=self.title)
        try:
            shot = await self._page.screenshot(type="jpeg", quality=65, timeout=3000)
        except Exception as exc:
            # The page is read; only its picture was slow. A busy computer paints late, so the
            # picture gets one longer try before the look counts as failed.
            if type(exc).__name__ != "TimeoutError" or self.closed:
                raise
            shot = await self._page.screenshot(type="jpeg", quality=65, timeout=TIMEOUT * 1000)
        self.frame = base64.b64encode(shot).decode()
        self.revision += 1

    def take_over(self, value: bool) -> dict[str, Any]:
        with self._mutex:
            self.takeover = value
            if self.pending:
                if value:
                    self._end(self.pending["id"], "paused")
                self._telemetry.pop(self.pending["id"], None)
                self._submission_previews.pop(self.pending["id"], None)
            self.pending = None
            running = bool(value and self._task and not self._task.done())
            if running:
                if self._permit:
                    self._permit["cancelled"].set()
                self._task.cancel()
            elif self.state == "approval_required":
                self.state = "ready"
        if running:
            # Cancellation completes through _complete, which needs _mutex.
            # Never hold the caller's lock while waiting on that event loop.
            settling = asyncio.run_coroutine_threadsafe(self._settle_takeover(), self._loop)
            try:
                settling.result(timeout=3)
            except Exception as exc:
                raise BrowserFault("busy") from exc
        return self.snapshot()

    async def _settle_takeover(self) -> None:
        # Let cancellation reach the asyncio task even if the outer future was
        # cancelled before its coroutine began. No new operation overlaps it.
        await asyncio.sleep(0)
        task = self._execution_task
        if task and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if not self.closed:
            self.state = "ready"

    def stop(self) -> None:
        # A second stop waits for the first one's cleanup and reports its real end;
        # it never answers "stopped" while the profile may still be on disk.
        with self._stop_lock:
            self._stop()

    def _stop(self) -> None:
        with self._mutex:
            if self.closed and self.state == "stopped":
                return
            self.closed = True
            self.pending = None
            self.frame = ""
            self.nodes = []
            self.result = {}
            self._download = None
            self._assets = None
            self.history, self.history_index, self.title = [], -1, ""
            self._completed.clear()
            self._telemetry.clear()
            self._forms.clear()
            self._submission_previews.clear()
            self.url = ""
            self._document_origin = ""
            self.state = "stopping"
            self._stopped.set()
        try:
            if not self._engine_closed:
                future = self._closing_future
                if future is None or (future.done() and (future.cancelled() or future.exception())):
                    future = asyncio.run_coroutine_threadsafe(self._close(), self._loop)
                    self._closing_future = future
                future.result(timeout=12)
                self._engine_closed = True
            self._end_loop()
            # Closed transport proxies retain URLs and request metadata. Do not
            # keep them in a completed private session or across a purge retry.
            self._page = self._context = self._driver = None
            self._driver_manager = self._driver_start = self._opening = None
            self._task = self._execution_task = self._closing_future = None
            self._browser = None
            self._proxy_server = None
            self._proxy_clients.clear()
            self._owned_processes.clear()
            self._routes.clear()
            if self.profile.exists() or self.profile.is_symlink():
                shutil.rmtree(self.profile)
            if self._engine_tmp is not None:
                if self._engine_tmp.exists() or self._engine_tmp.is_symlink():
                    shutil.rmtree(self._engine_tmp)
                self._engine_tmp = None
        except Exception as exc:
            self.cleanup_metrics["failure"] = type(exc).__name__
            self.state = "cleanup_failed"
            raise BrowserFault("cleanup_failed") from exc
        self.state = "stopped"

    def _record_process(self, pid: int) -> None:
        import psutil

        process = psutil.Process(pid)
        self._owned_processes[pid] = process.create_time()

    def _stop_owned_processes(self, include_driver: bool = False) -> None:
        import psutil

        # IDs originate only from our launch handle and our own browser's CDP
        # session. Creation times fence PID reuse. No names or global scans.
        owned = list(self._owned_processes.items())
        owned.sort(key=lambda entry: entry[0] == self._driver_pid)
        waiting = []
        for pid, created in owned:
            if pid == self._driver_pid and not include_driver:
                continue
            try:
                process = psutil.Process(pid)
                if process.create_time() != created:
                    continue
                process.terminate()
                waiting.append(process)
            except psutil.NoSuchProcess:
                pass
        _, alive = psutil.wait_procs(waiting, timeout=0.5)
        for process in alive:
            with contextlib.suppress(psutil.NoSuchProcess):
                if process.create_time() == self._owned_processes.get(process.pid):
                    process.kill()
        _, alive = psutil.wait_procs(alive, timeout=1)
        # A killed engine child whose parent died first is reparented to PID 1. Where
        # PID 1 does not reap (a container's own entry process), it stays a zombie: it
        # has exited and holds nothing but its table entry, so it is stopped. Any
        # process still running keeps the failure.
        alive = [process for process in alive if not _exited(process)]
        if alive:
            raise BrowserFault("cleanup_failed")

    def _record_driver_tree(self) -> None:
        import psutil

        # A cancelled launch may not yet have returned its browser handle. The
        # exact transport subprocess still owns that launch and its descendants.
        proc = _driver_process(self._driver_manager)
        if proc is None:
            return
        self._driver_pid = proc.pid
        try:
            if proc.pid not in self._owned_processes:
                self._record_process(proc.pid)
            parent = psutil.Process(proc.pid)
            if parent.create_time() != self._owned_processes[proc.pid]:
                return
            for child in parent.children(recursive=True):
                self._owned_processes[child.pid] = child.create_time()
        except psutil.NoSuchProcess:
            pass

    async def _close(self) -> None:
        started = time.monotonic()
        task = self._execution_task
        self.cleanup_metrics["phase"] = "driver_start"
        opening = self._opening
        starting = self._driver_start
        if opening and not starting:
            opening.cancel()
            await asyncio.gather(opening, return_exceptions=True)
        if starting and not starting.done():
            # Wait only for the owned subprocess handle, never for the page
            # operation (which may itself be hung). Shield keeps it recoverable.
            until = time.monotonic() + 1
            while not starting.done() and not self._driver_pid and time.monotonic() < until:
                self._record_driver_tree()
                await asyncio.sleep(.01)
            self._record_driver_tree()
            if not starting.done():
                await asyncio.to_thread(self._stop_owned_processes, True)
                done, _ = await asyncio.wait({starting}, timeout=1)
                if not done:
                    raise BrowserFault("cleanup_failed")
        if starting and starting.done() and not starting.cancelled():
            with contextlib.suppress(Exception):
                self._driver = starting.result()
        self._record_driver_tree()
        if task and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if opening and not opening.done():
            opening.cancel()
            await asyncio.gather(opening, return_exceptions=True)
        self.cleanup_metrics["phase"] = "engine_close"
        routes = list(self._routes)
        for route_task in routes:
            route_task.cancel()
        if routes:
            await asyncio.gather(*routes, return_exceptions=True)
        if self._proxy_server:
            self._proxy_server.close()
            await self._proxy_server.wait_closed()
        for writer in tuple(self._proxy_clients):
            writer.close()
        self._proxy_clients.clear()
        closing = []
        if self._context:
            closing.append(asyncio.create_task(self._context.close()))
        if getattr(self, "_browser", None):
            closing.append(asyncio.create_task(self._browser.close()))
        if closing:
            await asyncio.wait(closing, timeout=1)
        self._record_driver_tree()
        await asyncio.to_thread(self._stop_owned_processes)
        if closing:
            _, pending = await asyncio.wait(closing, timeout=1)
            for pending_task in pending:
                pending_task.cancel()
            await asyncio.gather(*closing, return_exceptions=True)
        if self._driver:
            self.cleanup_metrics["phase"] = "driver_close"
            stopping = asyncio.create_task(self._driver.stop())
            done, _ = await asyncio.wait({stopping}, timeout=1)
            if not done:
                await asyncio.to_thread(self._stop_owned_processes, True)
                done, _ = await asyncio.wait({stopping}, timeout=1)
                if not done:
                    stopping.cancel()
            await asyncio.gather(stopping, return_exceptions=True)
        if task and task is not asyncio.current_task() and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self.cleanup_metrics["total"] = time.monotonic() - started
        self.cleanup_metrics["phase"] = "closed"

    def download(self) -> tuple[str, bytes] | None:
        result = self._download
        self._download = None
        return result

    def _field_key(self, node: dict) -> tuple[str, int, str]:
        return self.url.split("#")[0], int(node.get("form", -1)), str(node.get("name") or node.get("selector") or "")

    def for_model(self, value: Any) -> Any:
        """Model-facing output with a form-built address reduced to its path."""
        full = self.url
        if not self._url_from_form or "?" not in full:
            return value
        bare = urlunsplit(urlsplit(full)._replace(query="", fragment=""))

        def strip(item: Any) -> Any:
            if isinstance(item, str):
                return item.replace(full, bare)
            if isinstance(item, dict):
                return {key: strip(entry) for key, entry in item.items()}
            if isinstance(item, list):
                return [strip(entry) for entry in item]
            return item

        return strip(copy.deepcopy(value))

    def model_nodes(self) -> list[dict]:
        """The observation as a model may read it: no value the owner typed and no
        form field carried in a GET form's address (hidden fields included)."""
        with self._mutex:
            nodes = copy.deepcopy(self.nodes)
        for node in nodes:
            # Picture coordinates are the owner's pointing aid, not page evidence.
            node.pop("box", None)
            if self._field_key(node) in self._owner_filled:
                for key in ("value", "value_truncated", "checked"):
                    node.pop(key, None)
            if node.get("form", -1) >= 0 and node.get("method") == "GET" and node.get("target"):
                node["target"] = urlunsplit(urlsplit(node["target"])._replace(query=""))
        return nodes


def tool_intent(intent: str, arguments: dict, source_context: dict) -> dict:
    """The existing chat tool seam; tool payloads only propose, never decide."""
    from core.remote_fetch_policy import local_only_active, remote_fetch_allowed_by_context
    from core.vool_browser.live_contracts import SUPPORTED
    from core.vool_browser.live_requests import confine, tool_allowed

    if intent not in SUPPORTED:
        raise BrowserFault("unsupported")
    confine()
    if not tool_allowed(intent, arguments):
        raise BrowserFault("request_scope_required")
    chat = str(source_context.get("session_id") or source_context.get("runtime_session_id") or "")
    op = intent.removeprefix("vool-browser.")
    local = op in {"cancel", "session.close", "session.status", "inspect"}
    if local_only_active(source_context) and op not in {"cancel", "session.close", "session.status"}:
        item = session(chat)
        if item:
            item.stop()
        raise BrowserFault("web_off")
    if not local:
        _check()
        if local_only_active(source_context) or not remote_fetch_allowed_by_context(source_context):
            raise BrowserFault("web_off")
    item = session(chat, create=not local)
    if item is None:
        raise BrowserFault("unknown_session")
    if op == "session.close" and item.pending:
        return {"ok": False, "status": "approval_required", "view_url": "/browser?chat=" + quote(chat)}
    if op in {"cancel", "session.close"}:
        item.stop()
        return {"ok": True, "status": "stopped"}
    if op in {"session.status", "inspect"}:
        if op == "inspect" and item.in_window and item.refresh() == "moved":
            # The tab is on another site than the one a step was allowed for.
            return {"ok": False, "status": "page_moved",
                    "note": "The tab now shows a different site than the one you were allowed to open. "
                            "Propose vool-browser.navigate for the page you need."}
        snap = item.snapshot()
        if op == "session.status":
            snap.pop("frame", None)
            snap.pop("nodes", None)
            snap.pop("result", None)
            if snap.get("pending"):
                # The owner may have entered a password or selected a file in
                # the pane. Model status needs approval metadata, not its bytes.
                snap["pending"] = {key: snap["pending"][key] for key in ("id", "op", "actor", "expires")}
            snap["status"] = "executed"
            return item.for_model(snap)
        if snap["pending"]:
            return {"ok": False, "status": "approval_required", "view_url": "/browser?chat=" + quote(chat)}
        result = snap["result"]
        page = result.get("page")
        if not page or snap["state"] != "ready":
            return {"ok": False, "status": snap["state"] if snap["state"] != "ready" else "no_page"}
        observed = {"ok": True, "status": "executed", "result": result,
                    "receipt": result.get("receipt"), **page,
                    "nodes": {"content_class": "untrusted_page_evidence", "authority": "none", "items": item.model_nodes()}}
        if arguments.get("mode") in {"scroll_up", "scroll_down"} and not getattr(item, "in_window", False):
            # The page text and element list already span the whole page (scripts are
            # off, nothing loads on scroll), so a scroll would show a reader nothing new.
            # Moving the view is the owner's, in the pane; it needs no approval round.
            observed["note"] = "The observation already covers the whole page; scrolling only moves the owner's view."
        return item.for_model(observed)
    if op == "session.open":
        op = "navigate"
        arguments = {"url": arguments.get("start_url")}
    return _tool_proposal(item, op, arguments, source_context)


def _tool_proposal(item: LiveSession, op: str, arguments: dict, source_context: dict) -> dict:
    from core.vool_browser.live_requests import within_turn

    # A model proposal needs a person's turn to answer to. A caller that never
    # opened one (another channel, a background job) proposes nothing.
    if not within_turn():
        raise BrowserFault("request_scope_required")
    try:
        proposed = item.propose(op, arguments)
    except BrowserFault as fault:
        if str(fault) in {"destination_refused", "harmful_site"} and op == "navigate":
            from core.vool_browser.live_requests import note_unanswered

            note_unanswered(op, str(arguments.get("url") or ""), str(fault))
        if str(fault) != "element_missing" or op not in {"click", "type", "upload"}:
            raise
        # A handle the observation does not list is the model's argument mistake, not a
        # page fault: it gets the correction back instead of losing the turn. Nothing is
        # resolved for it (a label never becomes a handle), and no page text rides along.
        return {"ok": False, "status": "invalid_arguments",
                "error": "selector must be an element handle exactly as the latest page observation "
                         "lists it, not a label or CSS. Call vool-browser.inspect to read the current "
                         "handles, then call " + "vool-browser." + op + " again with one of them."}
    if op == "navigate":
        from core.vool_browser.live_requests import note_navigation_proposal

        note_navigation_proposal(arguments["url"])
    if source_context.get("live_browser_wait_for_owner") is True:
        outcome = item.wait_for_owner(proposed["proposal"], source_context)
        if outcome.get("ok"):
            from core.vool_browser.live_requests import note_completed

            note_completed(op, str(item.url or proposed["proposal"]["args"].get("url") or ""))
        if not outcome.get("ok") and outcome.get("status") not in {None, "", "approval_required", "invalid_arguments"}:
            from core.vool_browser.live_requests import note_unanswered

            note_unanswered(op, str(proposed["proposal"]["args"].get("url") or proposed["proposal"]["args"].get("target") or ""), outcome["status"])
        return outcome
    return proposed
