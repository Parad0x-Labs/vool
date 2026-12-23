#!/usr/bin/env python3
"""Real Chrome UI smoke test for F015 honest cache & continuation telemetry (zero real LLM calls)."""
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

F15 = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-015")
OUT_JSON = f"{F15}/evidence/foundation_015/chrome_f015_telemetry_verification.json"
SHOT_PATH = f"{F15}/evidence/foundation_015/chrome_f015_inspector_cache_telemetry.png"

call_counter = {"n": 0}


class MockOllama(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/api/tags":
            body = json.dumps({"models": [{"name": "mock-local:latest", "digest": "sha256:f15m", "size": 100}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/api/ps":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"models":[]}')
        elif self.path == "/api/version":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"version":"0.40.14-mock"}')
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
            self.wfile.write(json.dumps({"capabilities": ["completion", "tools"], "model_info": {"general.context_length": 32768}}).encode())
            return
        if self.path == "/api/chat":
            call_counter["n"] += 1
            n = call_counter["n"]
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()
            chunk = {
                "model": "mock-local:latest",
                "message": {"role": "assistant", "content": f"Mock F015 response #{n}."},
                "done": True,
                "done_reason": "stop",
                "prompt_eval_count": 2800 if n == 1 else 2850,
                "eval_count": 24,
                "load_duration": 2_000_000,
                "prompt_eval_duration": 180_000_000,
                "eval_duration": 240_000_000,
                "total_duration": 422_000_000,
            }
            if n == 1:
                chunk["prompt_eval_cached_count"] = 2650
            # Call #2 intentionally omits prompt_eval_cached_count to verify honest "unavailable"!
            self.wfile.write((json.dumps(chunk) + "\n").encode())
            return
        self.send_response(404)
        self.end_headers()


class ThreadedHTTP(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def api(base, path, method="GET", payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(f"{base}{path}", data=data, method=method, headers={"Content-Type": "application/json"})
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
        return bool(api(base, "/healthz").get("ok"))
    except Exception:
        return False


ollama_srv = ThreadedHTTP(("127.0.0.1", 0), MockOllama)
ollama_port = ollama_srv.server_address[1]
threading.Thread(target=ollama_srv.serve_forever, daemon=True).start()

tmp = tempfile.mkdtemp(prefix="goblin-f015-ui-")
srv_proc = None
try:
    sock = socketserver.TCPServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler)
    app_port = sock.server_address[1]
    sock.server_close()

    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(app_port),
        "GOBLIN_PROFILE_DIR": f"{tmp}/profile",
        "GOBLIN_WORKSPACE_BASE": f"{tmp}/workspace",
        "GOBLIN_OLLAMA_URL": f"http://127.0.0.1:{ollama_port}",
        "GOBLIN_SECRET_STORE": "memory",
        "GOBLIN_LAB_CONTINUITY": "1",
    })
    srv_proc = subprocess.Popen(["node", f"{F15}/src/server.mjs"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    base = f"http://127.0.0.1:{app_port}"
    wait_until(lambda: health_ok(base))

    chat = api(base, "/api/chats", "POST", {"title": "Telemetry Smoke", "selected_model": "mock-local:latest", "tools_enabled": True})["chat"]
    console_errors = []
    page_errors = []

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1360, "height": 840})
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        page.goto(base, wait_until="domcontentloaded")
        page.wait_for_selector(f'.chat-item[data-chat-id="{chat["id"]}"]')
        brand_text = page.locator(".brand-tag").inner_text()

        # Send Turn 1 (provider reports cached=2650, uncached=150)
        page.fill("#composer-input", "Turn 1 cached telemetry check")
        page.locator("#composer-input").press("Enter")
        wait_until(lambda: len(api(base, f"/api/chats/{chat['id']}")["turns"]) == 1 and api(base, f"/api/chats/{chat['id']}")["turns"][0]["status"] == "completed")

        # Open Inspector + Forensic disclosure to verify honest provider-reported cache telemetry in BOTH surfaces!
        page.click('button[data-disclosure="forensic"]')
        page.click("#rail-inspector-btn")
        page.wait_for_selector("#inspector-body")
        time.sleep(0.25)
        inspector_t1 = page.locator("#inspector-body").inner_text()
        receipt_t1 = page.locator(".activity-content").first.inner_text()
        page.screenshot(path=SHOT_PATH)

        # Send Turn 2 (provider omits cached count -> must display unavailable, never fake 0!)
        page.fill("#composer-input", "Turn 2 unavailable cache check")
        page.locator("#composer-input").press("Enter")
        wait_until(lambda: len(api(base, f"/api/chats/{chat['id']}")["turns"]) == 2 and api(base, f"/api/chats/{chat['id']}")["turns"][1]["status"] == "completed")
        time.sleep(0.25)
        inspector_t2 = page.locator("#inspector-body").inner_text()
        receipt_t2 = page.locator(".activity-content").nth(1).inner_text()

        # Quick Enter-rename regression check (F014c preservation)
        page.click(f'.chat-item[data-chat-id="{chat["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector("#rename-dialog[open]")
        page.fill("#rename-input", "Telemetry Verified")
        page.locator("#rename-input").press("Enter")
        wait_until(lambda: api(base, f"/api/chats/{chat['id']}")["chat"]["title"] == "Telemetry Verified")
        browser.close()

    checks = {
        "brand_is_goblin_015": brand_text.strip() == "GOBLIN 015",
        "inspector_t1_shows_reported_cached_and_uncached": (
            "2800 in" in inspector_t1
            and "2650 cached / 150 uncached" in inspector_t1
            and "Est prefix" in inspector_t1
        ),
        "receipt_t1_shows_gross_cached_est_and_continuations": (
            "gross_prompt=2800" in receipt_t1
            and "cached=2650" in receipt_t1
            and "uncached=150" in receipt_t1
            and "est reusable prefix=" in receipt_t1
            and "retries=0, continuations=0" in receipt_t1
        ),
        "inspector_and_receipt_t2_show_unavailable_not_zero": (
            "2850 in" in inspector_t2
            and "unavailable" in inspector_t2
            and "gross_prompt=2850" in receipt_t2
            and "cached=unavailable" in receipt_t2
        ),
        "rename_enter_still_works": api(base, f"/api/chats/{chat['id']}")["chat"]["title"] == "Telemetry Verified",
        "zero_console_and_page_errors": len(console_errors) == 0 and len(page_errors) == 0,
    }
    report = {
        "all_passed": all(checks.values()),
        "checks": checks,
        "brand_text": brand_text,
        "console_errors": console_errors,
        "page_errors": page_errors,
        "screenshot": SHOT_PATH,
    }
    with open(OUT_JSON, "w") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    assert report["all_passed"], f"UI telemetry check failed: {checks}"
finally:
    if srv_proc:
        srv_proc.terminate()
        srv_proc.wait(timeout=5)
    ollama_srv.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
