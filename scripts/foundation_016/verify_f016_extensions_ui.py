#!/usr/bin/env python3
"""Scoped real Chrome UI smoke for F016 Extensions Settings + Native MCP Approval Card (zero real LLM calls)."""
import http.server
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from playwright.sync_api import sync_playwright

F16 = os.environ.get("GOBLIN_F16_REPO", os.path.abspath(os.path.join(os.path.dirname(__file__), "../..")))
OUT_DIR = os.environ.get("GOBLIN_F16_UI_OUT", "/tmp/f016_ui_smoke")
os.makedirs(OUT_DIR, exist_ok=True)
OUT_JSON = os.path.join(OUT_DIR, "chrome_f016_extensions_verification.json")
SHOT_SETTINGS = os.path.join(OUT_DIR, "chrome_f016_settings_extensions.png")
SHOT_APPROVAL = os.path.join(OUT_DIR, "chrome_f016_mcp_approval_card.png")

SAMPLE_SKILL = os.path.join(F16, "tests/foundation_016/fixtures/sample-skill")
MOCK_MCP = os.path.join(F16, "tests/foundation_016/fixtures/mock_mcp_server.mjs")
NODE_BIN = shutil.which("node") or "node"

call_counter = {"n": 0}


class MockOllama(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/api/tags":
            body = json.dumps({"models": [{"name": "mock-local:latest", "digest": "sha256:f16m", "size": 100}]}).encode()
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
        body_raw = self.rfile.read(length).decode("utf-8", errors="replace")
        if self.path == "/api/show":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps({"capabilities": ["completion", "tools"], "model_info": {"general.context_length": 32768}}).encode()
            )
            return
        if self.path == "/api/chat":
            call_counter["n"] += 1
            n = call_counter["n"]
            req_json = json.loads(body_raw)
            msgs = req_json.get("messages") or []
            last_msg = msgs[-1] if msgs else {}
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()
            # If last message is a tool observation, synthesize final answer; else propose MCP create_ticket
            if last_msg.get("role") == "tool":
                obs_text = str(last_msg.get("content") or "")
                denied = "denied_by_user" in obs_text
                reply = (
                    "Understood: the MCP extension ticket creation was denied and nothing executed."
                    if denied
                    else f"MCP extension executed after Allow Once: {obs_text[:180]}"
                )
                msg = {"role": "assistant", "content": reply}
            else:
                user_txt = str(last_msg.get("content") or "")
                title = "UI Deny Check" if "deny" in user_txt.lower() else "UI Allow Check"
                msg = {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": f"call_ui_{n}",
                            "function": {
                                "name": "mcp__demo_mcp__create_ticket",
                                "arguments": {"title": title, "priority": "high"},
                            },
                        }
                    ],
                }
            chunk = {
                "model": "mock-local:latest",
                "message": msg,
                "done": True,
                "done_reason": "stop",
                "prompt_eval_count": 900,
                "eval_count": 28,
                "load_duration": 2_000_000,
                "prompt_eval_duration": 60_000_000,
                "eval_duration": 80_000_000,
                "total_duration": 142_000_000,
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


def wait_until(fn, timeout=12.0, step=0.05):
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

tmp = tempfile.mkdtemp(prefix="goblin-f016-ui-")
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
        }
    )
    srv_proc = subprocess.Popen(
        [NODE_BIN, os.path.join(F16, "src/server.mjs")],
        cwd=F16,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    base = f"http://127.0.0.1:{app_port}"
    wait_until(lambda: health_ok(base), timeout=12.0)

    console_errors = []
    page_errors = []
    checks = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, channel="chrome")
        context = browser.new_context(viewport={"width": 1380, "height": 900})
        page = context.new_page()
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        page.goto(base, wait_until="domcontentloaded")
        page.wait_for_selector("#rail-settings-btn", state="visible", timeout=10000)
        page.wait_for_selector("#model-select option", state="attached", timeout=10000)

        # 1. Verify GOBLIN 017 brand
        brand = page.locator(".brand-tag").text_content().strip()
        status_rt = page.locator("#status-runtime-text").text_content().strip()
        assert brand == "GOBLIN 017", f"Unexpected brand: {brand}"
        assert "0.23.0-goblin.023" in status_rt, f"Unexpected statusbar: {status_rt}"
        checks.append({"id": "brand_identity", "pass": True, "brand": brand, "statusbar": status_rt})

        # 2. Open Settings -> Extensions tab and verify zero-overhead disabled banner
        page.locator("#rail-settings-btn").click()
        page.locator('.fb-set-tab[data-set-tab="extensions"]').click()
        page.wait_for_selector('[data-set-panel="extensions"]:not(.hidden)')
        banner_0 = page.locator("#ext-overhead-banner").text_content().strip()
        assert "Disabled" in banner_0 and "0 extra schemas" in banner_0 and "0 extra tokens" in banner_0, banner_0
        checks.append({"id": "initial_disabled_banner", "pass": True, "banner": banner_0})

        # 3. Register + Discover + Enable local skill fixture via UI
        page.fill("#ext-reg-id", "sample-skill")
        page.select_option("#ext-reg-kind", "skill")
        page.fill("#ext-reg-path", SAMPLE_SKILL)
        page.click("#ext-register-btn")
        skill_card = page.locator('.ext-card[data-extension-id="sample-skill"]')
        skill_card.wait_for(state="visible", timeout=8000)
        assert skill_card.locator('button[data-ext-action="enable"]').is_disabled(), "Enable must be disabled before discovery"
        skill_card.locator('button[data-ext-action="discover"]').click()
        wait_until(lambda: "v1.2.0" in (skill_card.text_content() or ""), timeout=8.0)
        # Still disabled after discovery!
        assert "Disabled" in (skill_card.text_content() or ""), "Discovery must not auto-enable skill"
        skill_card.locator('button[data-ext-action="enable"]').click()
        wait_until(lambda: "1 skill(s)" in (page.locator("#ext-overhead-banner").text_content() or ""), timeout=8.0)
        checks.append({"id": "skill_register_discover_enable_ui", "pass": True})

        # 4. Register + Discover + Enable + Authorize local stdio MCP fixture via UI
        page.fill("#ext-reg-id", "demo-mcp")
        page.select_option("#ext-reg-kind", "mcp_stdio")
        page.fill("#ext-reg-cmd", NODE_BIN)
        page.fill("#ext-reg-args", json.dumps([MOCK_MCP]))
        page.click("#ext-register-btn")
        mcp_card = page.locator('.ext-card[data-extension-id="demo-mcp"]')
        mcp_card.wait_for(state="visible", timeout=8000)
        mcp_card.locator('button[data-ext-action="discover"]').click()
        wait_until(lambda: mcp_card.locator(".ext-tool-row").count() == 2, timeout=8.0)

        # Verify create_ticket has ONLY 'ask' option while get_note offers 'allow_readonly'
        ticket_opts = mcp_card.locator('select[data-ext-tool-mode="mcp__demo_mcp__create_ticket"] option').all_text_contents()
        note_opts = mcp_card.locator('select[data-ext-tool-mode="mcp__demo_mcp__get_note"] option').all_text_contents()
        assert len(ticket_opts) == 1 and "Ask" in ticket_opts[0], f"Unexpected create_ticket options: {ticket_opts}"
        assert len(note_opts) == 2 and any("read-only" in o for o in note_opts), f"Unexpected get_note options: {note_opts}"

        mcp_card.locator('button[data-ext-action="enable"]').click()
        wait_until(lambda: mcp_card.locator('button[data-ext-action="disable"]').count() == 1, timeout=8.0)
        mcp_card.locator('input[data-ext-tool-auth="mcp__demo_mcp__create_ticket"]').check()
        wait_until(
            lambda: "1 authorized MCP tool(s)" in (page.locator("#ext-overhead-banner").text_content() or ""),
            timeout=8.0,
        )
        banner_active = page.locator("#ext-overhead-banner").text_content().strip()
        assert "tok total:" in banner_active and "schema +" in banner_active and "prompt" in banner_active, banner_active
        page.screenshot(path=SHOT_SETTINGS, full_page=False)
        checks.append({"id": "mcp_register_discover_authorize_ui", "pass": True, "active_banner": banner_active})

        # 5. Return to chat, send prompt triggering MCP create_ticket, verify native approval card, click Allow Once!
        page.click("#settings-back-btn")
        page.wait_for_selector("#view-chat:not(.hidden)")
        # Switch disclosure to Detailed so runtime truth chips are visible after commit
        page.locator('.fb-dial-btn[data-disclosure="detailed"]').click()

        page.fill("#composer-input", "Please create ticket UI Allow Check via demo-mcp.")
        page.click("#send-btn")

        approval_card = page.locator('#messages-inner .approval-card[data-action="ext_mcp_call"]:not(.plan-settled)')
        approval_card.wait_for(state="visible", timeout=10000)
        card_text = approval_card.text_content() or ""
        assert "Approval required" in card_text and "MCP Extension" in card_text, card_text
        assert "demo-mcp" in card_text and "create_ticket" in card_text, card_text
        assert "Manifest SHA-256" in card_text and "Tool digest" in card_text, card_text
        page.screenshot(path=SHOT_APPROVAL, full_page=False)
        checks.append({"id": "mcp_native_approval_card_rendered", "pass": True})

        approval_card.locator('button[data-decision="allow_once"]').click()
        wait_until(
            lambda: page.locator('#messages-inner .approval-card[data-action="ext_mcp_call"].plan-settled').count() >= 1
            and "MCP extension executed after Allow Once" in (page.locator("#messages-inner").text_content() or ""),
            timeout=10.0,
        )
        checks.append({"id": "mcp_allow_once_ui_commit", "pass": True})

        # 6. Send second prompt -> Deny -> verify terminal denial UI receipt!
        page.fill("#composer-input", "Please create ticket UI Deny Check via demo-mcp.")
        page.click("#send-btn")
        deny_card = page.locator('#messages-inner .approval-card[data-action="ext_mcp_call"]:not(.plan-settled)')
        deny_card.wait_for(state="visible", timeout=10000)
        deny_card.locator('button[data-decision="deny"]').click()
        wait_until(
            lambda: "denied and nothing executed" in (page.locator("#messages-inner").text_content() or ""),
            timeout=10.0,
        )
        checks.append({"id": "mcp_deny_ui_terminal", "pass": True})

        browser.close()

    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"
    checks.append({"id": "zero_browser_errors", "pass": True, "console_errors": 0, "page_errors": 0})

    report = {
        "ok": True,
        "checks_passed": len(checks),
        "checks_total": len(checks),
        "checks": checks,
        "screenshots": [SHOT_SETTINGS, SHOT_APPROVAL],
    }
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
finally:
    if srv_proc is not None:
        srv_proc.terminate()
        try:
            srv_proc.wait(timeout=5)
        except Exception:
            srv_proc.kill()
    ollama_srv.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
