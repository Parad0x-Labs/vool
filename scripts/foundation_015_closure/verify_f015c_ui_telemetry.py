#!/usr/bin/env python3
"""Real Chrome UI smoke test for F015-CLOSURE telemetry, partial coverage, and Settings control."""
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

F15C = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-015-CLOSURE")
OUT_DIR = f"{F15C}/evidence/foundation_015_closure"
os.makedirs(OUT_DIR, exist_ok=True)
OUT_JSON = f"{OUT_DIR}/chrome_f015c_telemetry_verification.json"
SHOT_PATH = f"{OUT_DIR}/chrome_f015c_partial_and_telemetry.png"

call_counter = {"n": 0}


class MockOllama(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/api/tags":
            body = json.dumps({"models": [{"name": "mock-local:latest", "digest": "sha256:f15cm", "size": 100}]}).encode()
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
            # Call 1 (Turn 1): complete cache reporting
            if n == 1:
                chunk = {
                    "model": "mock-local:latest",
                    "message": {"role": "assistant", "content": "Turn 1 complete cache telemetry."},
                    "done": True,
                    "done_reason": "stop",
                    "prompt_eval_count": 2800,
                    "prompt_eval_cached_count": 2650,
                    "eval_count": 24,
                    "load_duration": 2_000_000,
                    "prompt_eval_duration": 180_000_000,
                    "eval_duration": 240_000_000,
                    "total_duration": 422_000_000,
                }
            # Call 2 (Turn 2, Step 1): tool call WITH cached count (90/100)
            elif n == 2:
                chunk = {
                    "model": "mock-local:latest",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{"id": "ui_sys_1", "function": {"name": "system_info", "arguments": {"scope": "self"}}}],
                    },
                    "done": True,
                    "done_reason": "stop",
                    "prompt_eval_count": 100,
                    "prompt_eval_cached_count": 90,
                    "eval_count": 12,
                    "load_duration": 1_000_000,
                    "prompt_eval_duration": 40_000_000,
                    "eval_duration": 60_000_000,
                    "total_duration": 101_000_000,
                }
            # Call 3 (Turn 2, Step 2): final answer WITHOUT cached count -> partial (1/2 calls)!
            elif n == 3:
                chunk = {
                    "model": "mock-local:latest",
                    "message": {"role": "assistant", "content": "Turn 2 mixed partial cache telemetry."},
                    "done": True,
                    "done_reason": "stop",
                    "prompt_eval_count": 100,
                    "eval_count": 18,
                    "load_duration": 1_000_000,
                    "prompt_eval_duration": 50_000_000,
                    "eval_duration": 70_000_000,
                    "total_duration": 121_000_000,
                }
            # Call 4 (Turn 3): completely omits cached count -> unavailable!
            else:
                chunk = {
                    "model": "mock-local:latest",
                    "message": {"role": "assistant", "content": "Turn 3 unavailable cache telemetry."},
                    "done": True,
                    "done_reason": "stop",
                    "prompt_eval_count": 2850,
                    "eval_count": 16,
                    "load_duration": 2_000_000,
                    "prompt_eval_duration": 150_000_000,
                    "eval_duration": 200_000_000,
                    "total_duration": 352_000_000,
                }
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

tmp = tempfile.mkdtemp(prefix="goblin-f015c-ui-")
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
    srv_proc = subprocess.Popen(["node", f"{F15C}/src/server.mjs"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    base = f"http://127.0.0.1:{app_port}"
    wait_until(lambda: health_ok(base))

    chat = api(base, "/api/chats", "POST", {"title": "Closure Telemetry", "selected_model": "mock-local:latest", "tools_enabled": True})["chat"]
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

        # Turn 1: complete cache reporting
        page.fill("#composer-input", "Turn 1 complete cache check")
        page.locator("#composer-input").press("Enter")
        wait_until(lambda: len(api(base, f"/api/chats/{chat['id']}")["turns"]) == 1 and api(base, f"/api/chats/{chat['id']}")["turns"][0]["status"] == "completed")

        page.click('button[data-disclosure="forensic"]')
        page.click("#rail-inspector-btn")
        page.wait_for_selector("#inspector-body")
        time.sleep(0.25)
        inspector_t1 = page.locator("#inspector-body").inner_text()
        receipt_t1 = page.locator(".activity-content").first.inner_text()

        # Turn 2: mixed partial (1/2 calls) cache reporting
        page.fill("#composer-input", "Turn 2 mixed partial cache check")
        page.locator("#composer-input").press("Enter")
        wait_until(lambda: len(api(base, f"/api/chats/{chat['id']}")["turns"]) == 2 and api(base, f"/api/chats/{chat['id']}")["turns"][1]["status"] == "completed")
        time.sleep(0.25)
        inspector_t2 = page.locator("#inspector-body").inner_text()
        receipt_t2 = page.locator(".activity-content").nth(1).inner_text()
        page.screenshot(path=SHOT_PATH)

        # Turn 3: completely unavailable cache reporting
        page.fill("#composer-input", "Turn 3 unavailable cache check")
        page.locator("#composer-input").press("Enter")
        wait_until(lambda: len(api(base, f"/api/chats/{chat['id']}")["turns"]) == 3 and api(base, f"/api/chats/{chat['id']}")["turns"][2]["status"] == "completed")
        time.sleep(0.25)
        inspector_t3 = page.locator("#inspector-body").inner_text()
        receipt_t3 = page.locator(".activity-content").nth(2).inner_text()

        # Real Settings UI control check (#setting-provider-prompt-caching: auto -> off -> Save -> persisted!)
        page.click("#rail-settings-btn")
        page.wait_for_selector("#setting-provider-prompt-caching")
        initial_cache_select = page.locator("#setting-provider-prompt-caching").input_value()
        page.select_option("#setting-provider-prompt-caching", "off")
        page.click('#settings-form button[type="submit"]')
        wait_until(lambda: api(base, "/api/settings")["settings"]["provider_prompt_caching"] == "off")
        persisted_cache_setting = api(base, "/api/settings")["settings"]["provider_prompt_caching"]
        page.click("#rail-chat-btn")

        # Chat rename Enter key check
        page.click(f'.chat-item[data-chat-id="{chat["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector("#rename-dialog[open]")
        page.fill("#rename-input", "Closure Verified")
        page.locator("#rename-input").press("Enter")
        wait_until(lambda: api(base, f"/api/chats/{chat['id']}")["chat"]["title"] == "Closure Verified")
        browser.close()

    checks = {
        "brand_is_goblin_015c": brand_text.strip().upper() == "GOBLIN 015C",
        "t1_complete_cache_and_derived_uncached": (
            "2800 in" in inspector_t1
            and "2650 cached / 150 derived uncached" in inspector_t1
            and "Est prefix" in inspector_t1
            and "cached=2650, derived_uncached=150" in receipt_t1
            and "transport_retries=0, tool_cont=0, special_cont=0" in receipt_t1
        ),
        "t2_partial_cache_coverage_honestly_labeled": (
            "200 in" in inspector_t2
            and "partial (1/2 calls): 90 cached / 10 uncached" in inspector_t2
            and "cached=partial (1/2 calls: 90 cached / 10 derived_uncached)" in receipt_t2
            and "tool_cont=1, special_cont=0" in receipt_t2
        ),
        "t3_unavailable_never_zero": (
            "2850 in" in inspector_t3
            and "unavailable" in inspector_t3
            and "cached=unavailable" in receipt_t3
        ),
        "settings_ui_cache_control_persists": (
            initial_cache_select == "auto" and persisted_cache_setting == "off"
        ),
        "rename_enter_still_works": api(base, f"/api/chats/{chat['id']}")["chat"]["title"] == "Closure Verified",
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
