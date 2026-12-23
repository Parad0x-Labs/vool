#!/usr/bin/env python3
"""Real Chrome UI regression verification for F014 Closure (zero real LLM calls)."""
import http.server
import json
import os
import shutil
import socketserver
import subprocess
import tempfile
import threading
import time
import urllib.request
from playwright.sync_api import sync_playwright

F14C = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-014-CLOSURE")
OUT_JSON = f"{F14C}/evidence/foundation_014_closure/chrome_f014_closure_verification.json"
SHOT_DIALOG = f"{F14C}/evidence/foundation_014_closure/chrome_rename_dialog.png"
SHOT_FINAL = f"{F14C}/evidence/foundation_014_closure/chrome_after_rename_and_new_badge.png"


class MockOllama(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/api/tags":
            body = json.dumps(
                {"models": [{"name": "mock-local:latest", "digest": "sha256:m1", "size": 100}]}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/api/ps":
            body = json.dumps({"models": []}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/api/version":
            body = json.dumps({"version": "0.0.0-mock"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(length)
        if self.path == "/api/show":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps(
                    {"capabilities": ["completion"], "model_info": {"general.context_length": 32768}}
                ).encode()
            )
            return
        if self.path == "/api/chat":
            # Brief delay so browser switches to Chat A before Chat B completes -> triggers green NEW badge!
            time.sleep(0.55)
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()
            chunk = json.dumps(
                {
                    "model": "mock-local:latest",
                    "message": {"role": "assistant", "content": "Mock background completion OK."},
                    "done": True,
                    "done_reason": "stop",
                    "prompt_eval_count": 12,
                    "eval_count": 6,
                }
            )
            self.wfile.write((chunk + "\n").encode())
            return
        self.send_response(404)
        self.end_headers()


class ThreadedHTTP(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def api(base, path, method="GET", payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        f"{base}{path}", data=data, method=method, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())


def wait_until(fn, timeout=10.0, step=0.05):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(step)
    raise RuntimeError("Timeout waiting for condition")


def health_ok(base):
    try:
        return api(base, "/healthz").get("ok")
    except Exception:
        return False


ollama_srv = ThreadedHTTP(("127.0.0.1", 0), MockOllama)
ollama_port = ollama_srv.server_address[1]
threading.Thread(target=ollama_srv.serve_forever, daemon=True).start()

tmp = tempfile.mkdtemp(prefix="goblin-f014c-ui-verify-")
srv_proc = None
try:
    sock = socketserver.TCPServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler)
    app_port = sock.server_address[1]
    sock.server_close()

    env = os.environ.copy()
    env.update(
        {
            "GOBLIN_PORT": str(app_port),
            "GOBLIN_PROFILE_DIR": f"{tmp}/profile",
            "GOBLIN_WORKSPACE_BASE": f"{tmp}/workspace",
            "GOBLIN_OLLAMA_URL": f"http://127.0.0.1:{ollama_port}",
            "GOBLIN_SECRET_STORE": "memory",
            "GOBLIN_LAB_CONTINUITY": "1",
        }
    )
    srv_proc = subprocess.Popen(
        ["node", f"{F14C}/src/server.mjs"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    base = f"http://127.0.0.1:{app_port}"
    wait_until(lambda: health_ok(base))

    chat_a = api(
        base,
        "/api/chats",
        "POST",
        {"title": "Chat A Original", "selected_model": "mock-local:latest", "tools_enabled": False},
    )["chat"]
    chat_b = api(
        base,
        "/api/chats",
        "POST",
        {"title": "Chat B Background", "selected_model": "mock-local:latest", "tools_enabled": False},
    )["chat"]

    console_errors = []
    page_errors = []
    rename_patches = []
    message_posts = []
    consent_posts = []

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        def on_request(req):
            if req.method == "PATCH" and f"/api/chats/{chat_a['id']}" in req.url:
                rename_patches.append(req.post_data)
            if req.method == "POST" and "/messages" in req.url:
                message_posts.append(req.url)
            if req.method == "POST" and "/api/continuity/cloud-consent" in req.url:
                consent_posts.append(req.post_data)

        page.on("request", on_request)

        page.goto(base, wait_until="domcontentloaded")
        page.wait_for_selector(f'.chat-item[data-chat-id="{chat_a["id"]}"]')
        page.wait_for_selector(f'.chat-item[data-chat-id="{chat_b["id"]}"]')

        # Select Chat A first (and verify selected chat survives reload later)
        page.click(f'.chat-item[data-chat-id="{chat_a["id"]}"] .chat-item-main')
        page.wait_for_selector(f'.chat-item.active[data-chat-id="{chat_a["id"]}"]')

        # 1. Open rename dialog -> check autofocus, capture screenshot, press Enter -> persists EXACTLY ONCE
        page.click(f'.chat-item[data-chat-id="{chat_a["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector("#rename-dialog[open]")
        focused_id_on_open = page.evaluate("() => document.activeElement?.id")
        page.fill("#rename-input", "Renamed Via Enter Key")
        page.screenshot(path=SHOT_DIALOG)
        page.locator("#rename-input").press("Enter")
        wait_until(lambda: not page.locator("#rename-dialog").evaluate("el => el.open"))
        wait_until(lambda: api(base, f"/api/chats/{chat_a['id']}")["chat"]["title"] == "Renamed Via Enter Key")
        time.sleep(0.2)
        enter_patch_count = len(rename_patches)
        enter_message_posts = len(message_posts)

        # Reload and confirm BOTH renamed title AND selected chat restoration (F014 regression) survive reload!
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector(f'.chat-item.active[data-chat-id="{chat_a["id"]}"]')
        title_after_enter_reload = page.locator(
            f'.chat-item[data-chat-id="{chat_a["id"]}"] .chat-item-title'
        ).inner_text()
        active_chat_after_reload = page.locator(".chat-item.active").get_attribute("data-chat-id")

        # 2. Save button remains functional
        page.click(f'.chat-item[data-chat-id="{chat_a["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector("#rename-dialog[open]")
        page.fill("#rename-input", "Renamed Via Save Button")
        page.click("#rename-save-btn")
        wait_until(lambda: not page.locator("#rename-dialog").evaluate("el => el.open"))
        wait_until(lambda: api(base, f"/api/chats/{chat_a['id']}")["chat"]["title"] == "Renamed Via Save Button")
        save_patch_count = len(rename_patches)

        # 3. IME composition Enter does NOT prematurely save or close dialog
        page.click(f'.chat-item[data-chat-id="{chat_a["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector("#rename-dialog[open]")
        page.fill("#rename-input", "IME Composing Draft")
        ime_result = page.evaluate(
            """() => {
              const inp = document.getElementById('rename-input');
              inp.focus();
              const ev = new KeyboardEvent('keydown', {
                key: 'Enter',
                code: 'Enter',
                keyCode: 229,
                which: 229,
                isComposing: true,
                bubbles: true,
                cancelable: true,
              });
              inp.dispatchEvent(ev);
              return {
                defaultPrevented: ev.defaultPrevented,
                dialogOpen: document.getElementById('rename-dialog').open,
                activeId: document.activeElement?.id,
              };
            }"""
        )
        time.sleep(0.15)
        ime_patch_delta = len(rename_patches) - save_patch_count

        # 4. Whitespace-only & empty validation does NOT save
        page.fill("#rename-input", "   ")
        page.locator("#rename-input").press("Enter")
        time.sleep(0.15)
        whitespace_dialog_still_open = page.locator("#rename-dialog").evaluate("el => el.open")
        whitespace_validation_msg = page.locator("#rename-input").evaluate("el => el.validationMessage")
        whitespace_patch_delta = len(rename_patches) - save_patch_count

        page.fill("#rename-input", "")
        page.click("#rename-save-btn")
        time.sleep(0.15)
        empty_dialog_still_open = page.locator("#rename-dialog").evaluate("el => el.open")
        empty_patch_delta = len(rename_patches) - save_patch_count

        # 5. Escape cancels without saving
        page.fill("#rename-input", "Cancelled By Escape")
        page.keyboard.press("Escape")
        wait_until(lambda: not page.locator("#rename-dialog").evaluate("el => el.open"))
        esc_patch_delta = len(rename_patches) - save_patch_count

        # 6. Cancel button cancels without saving
        page.click(f'.chat-item[data-chat-id="{chat_a["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector("#rename-dialog[open]")
        page.fill("#rename-input", "Cancelled By Button")
        page.click("#rename-cancel-btn")
        wait_until(lambda: not page.locator("#rename-dialog").evaluate("el => el.open"))
        cancel_patch_delta = len(rename_patches) - save_patch_count
        title_after_cancels = api(base, f"/api/chats/{chat_a['id']}")["chat"]["title"]

        # 7. Unrelated chat composer Enter sends normally AND green NEW unread badge remains intact!
        page.click(f'.chat-item[data-chat-id="{chat_b["id"]}"] .chat-item-main')
        page.wait_for_selector(f'.chat-item.active[data-chat-id="{chat_b["id"]}"]')
        page.fill("#composer-input", "Trigger mock completion on Chat B")
        page.locator("#composer-input").press("Enter")
        # Immediately switch back to Chat A while Chat B runs (~550ms mock delay)
        time.sleep(0.1)
        page.click(f'.chat-item[data-chat-id="{chat_a["id"]}"] .chat-item-main')
        page.wait_for_selector(f'.chat-item.active[data-chat-id="{chat_a["id"]}"]')
        page.wait_for_selector(f'.chat-item[data-chat-id="{chat_b["id"]}"] .chat-status-pill.is-unread', timeout=6000)
        badge_info = page.evaluate(
            f"""() => {{
              const b = document.querySelector('.chat-item[data-chat-id="{chat_b["id"]}"] .chat-status-pill.is-unread');
              if (!b) return null;
              const cs = getComputedStyle(b);
              return {{
                text: b.textContent,
                renderedText: b.innerText,
                className: b.className,
                color: cs.color,
                backgroundColor: cs.backgroundColor,
                borderColor: cs.borderColor,
              }};
            }}"""
        )
        page.screenshot(path=SHOT_FINAL)

        # 8. Memory view Cloud Memory select routes cleanly through bounded consent endpoint (no 400!)
        page.click("#rail-memory-btn")
        page.wait_for_selector("#policy-cloud-mem-select")
        page.select_option("#policy-cloud-mem-select", "ordinary_only")
        wait_until(lambda: api(base, "/api/settings")["settings"]["cloud_memory_policy"] == "ordinary_only")
        after_ui_grant = api(base, "/api/settings")["settings"]
        page.select_option("#policy-cloud-mem-select", "exclude_all")
        wait_until(lambda: api(base, "/api/settings")["settings"]["cloud_memory_policy"] == "exclude_all")
        after_ui_revoke = api(base, "/api/settings")["settings"]

        browser.close()

    checks = {
        "focused_rename_input_on_open": focused_id_on_open == "rename-input",
        "enter_persisted_exactly_once": enter_patch_count == 1 and enter_message_posts == 0,
        "enter_title_survived_reload": title_after_enter_reload == "Renamed Via Enter Key",
        "selected_chat_survived_reload": active_chat_after_reload == chat_a["id"],
        "save_button_persisted": save_patch_count == 2 and title_after_cancels == "Renamed Via Save Button",
        "ime_enter_did_not_submit": (
            ime_result["defaultPrevented"] is True
            and ime_result["dialogOpen"] is True
            and ime_patch_delta == 0
        ),
        "whitespace_blocked": whitespace_dialog_still_open is True and bool(whitespace_validation_msg) and whitespace_patch_delta == 0,
        "empty_blocked": empty_dialog_still_open is True and empty_patch_delta == 0,
        "escape_cancelled_without_save": esc_patch_delta == 0,
        "cancel_button_without_save": cancel_patch_delta == 0,
        "composer_enter_sent_normally": len(message_posts) == 1,
        "green_new_badge_intact": badge_info is not None and badge_info["text"].upper() == "NEW" and "is-unread" in badge_info["className"],
        "ui_cloud_consent_select_bounded_and_revokable": (
            after_ui_grant["cloud_memory_policy"] == "ordinary_only"
            and after_ui_grant["cloud_memory_consent_expires_at"] is not None
            and after_ui_revoke["cloud_memory_policy"] == "exclude_all"
            and len(consent_posts) == 2
        ),
        "zero_console_and_page_errors": len(console_errors) == 0 and len(page_errors) == 0,
    }

    report = {
        "all_passed": all(checks.values()),
        "checks": checks,
        "details": {
            "focused_id_on_open": focused_id_on_open,
            "enter_patch_count": enter_patch_count,
            "save_patch_count": save_patch_count,
            "title_after_enter_reload": title_after_enter_reload,
            "title_after_cancels": title_after_cancels,
            "ime_result": ime_result,
            "whitespace_validation_msg": whitespace_validation_msg,
            "message_posts_count": len(message_posts),
            "badge_info": badge_info,
            "consent_posts": consent_posts,
            "console_errors": console_errors,
            "page_errors": page_errors,
        },
        "screenshots": [SHOT_DIALOG, SHOT_FINAL],
    }
    with open(OUT_JSON, "w") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    assert report["all_passed"], f"UI verification failed: {checks}"
finally:
    if srv_proc:
        srv_proc.terminate()
        srv_proc.wait(timeout=5)
    ollama_srv.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
