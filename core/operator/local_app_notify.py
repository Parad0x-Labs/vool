"""Let an app running on this computer notify the owner through VOOL.

A local app (a dashboard, a script, a bot the owner runs) has events the owner wants to hear about, and VOOL
already owns every place the owner looks: the bell, macOS notifications and the phone. This is the one door for
that: ``POST /api/notifications/local`` with an app name, a title and an optional body. The item lands in the
bell like any other alert; macOS and the phone pick it up through their existing channels and the owner's own
settings for them (quiet hours, lock-screen text, which kinds reach the phone).

Rules this holds:

* Owner-local only. The door answers a loopback peer and refuses a page on another site, the same rules as every
  other owner-local POST. It can only add a notice: it reads nothing back, opens nothing and runs nothing.
* The app names itself. Its name is shown with every notice, so the owner can tell who sent it; it is never
  trusted for anything else.
* A replay adds nothing: each notice carries the app's own key, and the bell keeps one item per key.
* Bounded. Short title and body, and at most ``MAX_PER_WINDOW`` notices per app per ``WINDOW_SECONDS``: a
  runaway app cannot bury the owner's bell or phone.
"""
from __future__ import annotations

import re
import threading
import time
from collections import deque
from collections.abc import Callable
from typing import Any

SOURCE_KIND = "local_app"
MAX_TITLE = 120
MAX_BODY = 500
MAX_KEY = 120
MAX_PER_WINDOW = 20
WINDOW_SECONDS = 600
_APP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$")
_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:._-]{0,%d}$" % (MAX_KEY - 1))
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

_LOCK = threading.Lock()
_SENT: dict[str, deque[float]] = {}


class NotifyRefused(ValueError):
    """A notice that was not recorded, with the plain reason."""

    def __init__(self, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def _clean(value: Any, limit: int, field: str, *, required: bool) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise NotifyRefused(f"{field} must be text.")
    text = _CONTROL_RE.sub("", value).strip()
    if required and not text:
        raise NotifyRefused(f"{field} is required.")
    if len(text) > limit:
        raise NotifyRefused(f"{field} is longer than {limit} characters.")
    return text


def _admit(app: str, clock: Callable[[], float]) -> None:
    now = clock()
    with _LOCK:
        sent = _SENT.setdefault(app.lower(), deque())
        while sent and now - sent[0] > WINDOW_SECONDS:
            sent.popleft()
        if len(sent) >= MAX_PER_WINDOW:
            raise NotifyRefused(
                f"{app} sent {MAX_PER_WINDOW} notices in the last {WINDOW_SECONDS // 60} minutes; this one was not added.",
                status=429,
            )
        sent.append(now)


def notify(body: Any, *, clock: Callable[[], float] = time.monotonic, **center_kwargs: Any) -> dict[str, Any]:
    """Record one notice from a local app in the bell. Raises ``NotifyRefused`` with the reason."""
    if not isinstance(body, dict) or set(body) - {"app", "title", "body", "key"}:
        raise NotifyRefused("Send app, title, key and an optional body.")
    app = _clean(body.get("app"), 40, "app", required=True)
    if not _APP_RE.fullmatch(app):
        raise NotifyRefused("app must be a short name: letters, digits, spaces, dots, dashes or underscores.")
    title = _clean(body.get("title"), MAX_TITLE, "title", required=True)
    text = _clean(body.get("body"), MAX_BODY, "body", required=False)
    key = _clean(body.get("key"), MAX_KEY, "key", required=True)
    if not _KEY_RE.fullmatch(key):
        raise NotifyRefused("key must be letters, digits, colons, dots, dashes or underscores.")
    from core.operator import notification_center

    dedupe_key = f"{SOURCE_KIND}:{app.lower()}:{key}"
    _admit(app, clock)
    item = notification_center.record_item(
        dedupe_key=dedupe_key, source_kind=SOURCE_KIND, title=f"{app}: {title}", body=text,
        payload={"app": app, "key": key}, **center_kwargs,
    )
    if item.get("created"):
        notification_center.record_delivery(item["notification_id"], channel="in_app", state="recorded", **center_kwargs)
    return {"ok": True, "notification_id": item["notification_id"], "created": bool(item.get("created"))}
