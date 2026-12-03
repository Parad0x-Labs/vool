"""Owner-local add-on review gestures, never a model tool or caller-selected URL."""
from __future__ import annotations

from urllib.parse import urlsplit

from core import addon_store
from core.addon_security import AddonError


def same_origin_json_refusal(headers: dict) -> tuple[int, dict] | None:
    """A JSON request from this app's own page, or the refusal. Shared by every add-on and plugin door."""
    lower = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
    if "application/json" not in lower.get("content-type", "").lower():
        return 415, {"error": "json_required", "message": "A JSON request is required."}
    origin = lower.get("origin", "")
    host = lower.get("host", "")
    if origin and (urlsplit(origin).netloc != host or urlsplit(origin).scheme not in {"http", "https"}):
        return 403, {"error": "cross_origin", "message": "Cross-origin add-on changes are refused."}
    if lower.get("sec-fetch-site") == "cross-site":
        return 403, {"error": "cross_origin", "message": "Cross-site add-on changes are refused."}
    return None


def handle_addon_post(body: dict, headers: dict, client_host: str) -> tuple[int, dict]:
    if client_host not in {"127.0.0.1", "::1", "localhost"}:
        return 403, {"error": "owner_local_required", "message": "Use the local VOOL app to manage add-ons."}
    if refusal := same_origin_json_refusal(headers):
        return refusal
    action = body.get("action")
    fields = {
        "save_key": {"action", "value"}, "remove_key": {"action"}, "test_key": {"action"},
        "scan": {"action", "id", "approved"}, "local_install": {"action", "id", "approved"}, "install": {"action", "review_id", "accepted", "risk_override", "risk_acknowledged"},
        "reject": {"action", "review_id"}, "review": {"action", "review_id"},
        "local_check": {"action", "id"}, "local_report": {"action", "id"},
        "github_search": {"action", "query"},
        "github_repository": {"action", "repository"},
        "github_inspect": {"action", "repository", "ref", "path"},
        "registry_refresh": {"action", "approved"},
        "registry_picture": {"action", "id", "sha256", "approved"},
        "registry_listing": {"action", "id", "version", "approved"},
        "registry_prepare": {"action", "id", "version", "approved"},
        "registry_install": {"action", "id", "version", "review_id", "accepted", "enable"},
        "registry_recall": {"action", "enabled"},
        "registry_rate": {"action", "id"},
        "skill_publish": {"action", "name"},
        "plugin_prepare": {"action", "path", "update"},
        "plugin_github_prepare": {"action", "repository", "revision", "path", "approved", "update"},
        "plugin_install": {"action", "review_id", "digest", "accepted", "findings_seen"},
        "plugin_cancel_review": {"action", "review_id"},
        "plugin_enable": {"action", "id", "accepted", "approval_digest"},
        "plugin_disable": {"action", "id"},
        "plugin_connect": {"action", "id", "slot", "value"},
        "plugin_test": {"action", "id"},
        "plugin_models": {"action", "id"},
        "plugin_uninstall": {"action", "id", "remove_key"},
        "plugin_notice_dismiss": {"action"},
        "plugin_tools_setting": {"action", "enabled"},
        "plugin_browser_starter": {"action", "name"},
    }
    if not isinstance(action, str) or action not in fields or set(body) - fields[action]:
        return 400, {"error": "invalid_action", "message": "Unknown action or unexpected fields."}
    try:
        if action.startswith("plugin_"):
            from core import plugin_manager
            from core.plugin_lifecycle import LifecycleError

            try:
                result = plugin_manager.handle(action, body)
            except LifecycleError as exc:
                refused = {"ok": False, "error": "plugin_refused", **plugin_manager.user_message(str(exc))}
                note = getattr(exc, "maker_note", None)
                if note:
                    refused["maker_note"] = note  # for the plugin's maker: the field at fault and what to change
                return 400, refused
        elif action == "skill_publish":
            # A check on this device and a website link; nothing is sent from here.
            if not isinstance(body.get("name"), str):
                return 400, {"error": "invalid_action", "message": "Unknown action or unexpected fields."}
            from core.registry.client import CLOSED, is_open
            from core.registry.handoff import publish_handoff

            if not is_open():
                return 400, {"error": "registry_closed", "message": CLOSED}
            result = publish_handoff(body["name"])
        elif action.startswith("registry_"):
            from core.registry.client import handle

            result = handle(action, body)
        elif action.startswith('github_'):
            from core import addon_discovery
            if action == 'github_search':
                result = addon_discovery.search(str(body.get('query', '')))
            elif action == 'github_repository':
                result = addon_discovery.repository(str(body.get('repository', '')))
                result.pop('tree', None)
            else:
                result = addon_discovery.inspect(str(body.get('repository', '')), str(body.get('ref', '')), str(body.get('path', '')))
        elif action in {"save_key", "remove_key", "test_key"}:
            result = addon_store.security_action(action, body.get("value", ""))
        elif action == "local_check":
            result = addon_store.local_check(str(body.get("id", "")))
        elif action == "local_report":
            result = addon_store.local_report_saved(str(body.get("id", "")))
        elif action == "local_install":
            # VOOL's own bundled skills only: the local check, no key and no network.
            result = addon_store.prepare_local(str(body.get("id", "")), approved=body.get("approved") is True)
        elif action == "scan":
            result = addon_store.prepare(str(body.get("id", "")), approved=body.get("approved") is True)
        elif action == "install":
            result = addon_store.install_review(str(body.get("review_id", "")), accepted=body.get("accepted") is True,
                                               risk_override=body.get("risk_override") is True,
                                               risk_acknowledged=body.get("risk_acknowledged") is True)
        elif action == "review":
            result = addon_store.review_saved(str(body.get("review_id", "")))
        else:
            result = addon_store.reject(str(body.get("review_id", "")))
        return 200, result
    except AddonError as exc:
        from core.plugin_manager import message_key

        return exc.status, {"ok": False, "error": exc.code, "message": exc.message,
                            "message_key": "addons." + message_key(exc.message)}
    except ValueError as exc:
        from core.registry.codec import DOWNLOADS_PAUSED, FAILED_SAFETY_CHECKS, NEWER_VERSION_REQUIRED, RegistryError

        if isinstance(exc, RegistryError):
            # These get their own codes, so the page can say so calmly in the person's language.
            code = {DOWNLOADS_PAUSED: "registry_paused", FAILED_SAFETY_CHECKS: "registry_unsafe",
                    NEWER_VERSION_REQUIRED: "registry_newer"}.get(str(exc))
            return 400, {"ok": False, "error": code or "registry_refused", "message": str(exc)}
        # Where it was refused, by type and frame, never the text, which can carry a path or input
        # (a plugin install refused this way on CI, #315 tests (6), left nothing to read).
        import logging
        import traceback
        from pathlib import Path

        where = " < ".join(f"{Path(frame.filename).name}:{frame.lineno} {frame.name}"
                           for frame in reversed(traceback.extract_tb(exc.__traceback__)[-6:]))
        logging.getLogger(__name__).warning("Add-on %s refused: %s at %s", action, type(exc).__name__, where)
        return 400, {"ok": False, "error": "addon_refused", "message": "The add-on input was refused."}
    except Exception as exc:
        # Preserve a diagnostic class without logging exception text or private values.
        import logging

        logging.getLogger(__name__).warning("Add-on operation failed (%s)", type(exc).__name__)
        # Never echo transport errors, credential values or personal storage paths.
        return 500, {"ok": False, "error": "addon_operation_failed", "message": "The add-on operation could not finish. Check storage access and review its status before retrying."}
