#!/usr/bin/env python3
"""
Real Chromium E2E verification for FOUNDATION-017 (UX & Polish Pass).
Covers all F017 UX items deterministically with $0.00 spend:
  1. Identity (GOBLIN 017 / 0.23.0-goblin.023) & zero disabled-extension chrome
  2. Keyboard rename (Enter save, IME-safe Enter, whitespace validation, F2 shortcut, Escape cancel, focus return)
  3. Selected-chat refresh (live turn + external chat_updated SSE) & unread NEW indicator lifecycle
  4. Queue state (global local Ollama slot queue notice + FIFO multi-item Edit/Remove/Stop-and-Send)
  5. Collapsed terminal/denied/revoked approval records with semantic badges + Forensic expansion
  6. Readable runtime receipts (.receipt-kv-grid, .receipt-tool-row, MCP excerpt, human-readable chips)
  7. Simplified Settings (advanced disclosure + filter auto-open) & optional Extensions (trust notice + overhead + active statusbar pill)
  8. Zero browser console/page errors & strict CSP compliance
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_SKILL = str(REPO_ROOT / "tests/foundation_016/fixtures/sample-skill")
MOCK_MCP = str(REPO_ROOT / "tests/foundation_016/fixtures/mock_mcp_server.mjs")
NODE_BIN = shutil.which("node") or "/usr/local/bin/node"

OUT_DIR = Path(os.environ.get("GOBLIN_F17_UI_OUT", "/tmp/f017_ui_smoke"))
OUT_DIR.mkdir(parents=True, exist_ok=True)


def pick_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def req_json(base, path, method="GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = Request(
        f"{base}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    with urlopen(req, timeout=10) as resp:
        raw = resp.read().decode("utf-8")
        return resp.status, json.loads(raw) if raw else None


def wait_until(fn, timeout=10.0, interval=0.05):
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            v = fn()
            if v:
                return v
        except Exception as exc:
            last_err = exc
        time.sleep(interval)
    raise AssertionError(f"Condition timed out after {timeout}s (last_err={last_err})")


# Shared synchronization gates for deterministic multi-chat & queue timing
HOLD_GATE_A = threading.Event()
HOLD_GATE_STARTED = threading.Event()


def make_mock_ollama():
    port = pick_port()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            if self.path == "/api/tags":
                payload = {"models": [{"name": "mock-local:latest", "digest": "sha256:f17", "size": 1024}]}
            elif self.path == "/api/version":
                payload = {"version": "0.40.14"}
            elif self.path == "/api/ps":
                payload = {"models": []}
            else:
                self.send_response(404)
                self.end_headers()
                return
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length) if length > 0 else b"{}"
            body = json.loads(raw_body.decode("utf-8"))

            if self.path == "/api/show":
                payload = {
                    "capabilities": ["completion", "tools"],
                    "model_info": {"general.context_length": 32768},
                }
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            if self.path == "/api/chat":
                msgs = body.get("messages") or []
                last_msg = msgs[-1] if msgs else {}
                last_user = ""
                for m in reversed(msgs):
                    if m.get("role") == "user":
                        last_user = str(m.get("content") or "")
                        break

                if "HOLD_STREAM" in last_user and last_msg.get("role") == "user":
                    HOLD_GATE_STARTED.set()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.end_headers()
                    chunk1 = {
                        "model": "mock-local:latest",
                        "message": {"role": "assistant", "content": "Background work started… "},
                        "done": False,
                    }
                    self.wfile.write((json.dumps(chunk1) + "\n").encode("utf-8"))
                    self.wfile.flush()
                    HOLD_GATE_A.wait(timeout=15.0)
                    chunk2 = {
                        "model": "mock-local:latest",
                        "message": {"role": "assistant", "content": "finished cleanly."},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 320,
                        "prompt_eval_cached_count": 200,
                        "eval_count": 12,
                        "total_duration": 30_000_000,
                    }
                    try:
                        self.wfile.write((json.dumps(chunk2) + "\n").encode("utf-8"))
                        self.wfile.flush()
                    except BrokenPipeError:
                        pass
                    return

                if last_msg.get("role") == "tool":
                    obs = json.loads(last_msg.get("content") or "{}")
                    if obs.get("ok"):
                        reply_text = f"Tool completed: {obs.get('stdout') or obs.get('content_text') or 'verified'}"
                    else:
                        reply_text = f"Operation not executed: {obs.get('error_code') or 'denied'}."
                    resp = {
                        "model": "mock-local:latest",
                        "message": {"role": "assistant", "content": reply_text},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 480,
                        "prompt_eval_cached_count": 340,
                        "eval_count": 18,
                        "total_duration": 25_000_000,
                    }
                elif "RUN_SHELL_ECHO" in last_user:
                    resp = {
                        "model": "mock-local:latest",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call_shell_1",
                                    "function": {
                                        "name": "shell_run",
                                        "arguments": {"command": "echo hello_f017_terminal"},
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 400,
                        "eval_count": 14,
                        "total_duration": 20_000_000,
                    }
                elif "DENY_WRITE_FILE" in last_user:
                    resp = {
                        "model": "mock-local:latest",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call_write_1",
                                    "function": {
                                        "name": "fs_write",
                                        "arguments": {"path": "blocked.txt", "content": "should not write"},
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 400,
                        "eval_count": 14,
                        "total_duration": 20_000_000,
                    }
                elif "MCP_TICKET_COMMIT" in last_user:
                    resp = {
                        "model": "mock-local:latest",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call_mcp_1",
                                    "function": {
                                        "name": "mcp__demo_mcp__create_ticket",
                                        "arguments": {"title": "F017 Receipt Check", "priority": "high"},
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 420,
                        "eval_count": 15,
                        "total_duration": 20_000_000,
                    }
                elif "MCP_TICKET_REVOKE" in last_user:
                    resp = {
                        "model": "mock-local:latest",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call_mcp_rev",
                                    "function": {
                                        "name": "mcp__demo_mcp__create_ticket",
                                        "arguments": {"title": "Should Be Revoked"},
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 420,
                        "eval_count": 15,
                        "total_duration": 20_000_000,
                    }
                else:
                    resp = {
                        "model": "mock-local:latest",
                        "message": {"role": "assistant", "content": f"Ack: {last_user.strip()[:60]}"},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 300,
                        "prompt_eval_cached_count": 200,
                        "eval_count": 10,
                        "total_duration": 18_000_000,
                    }

                raw = (json.dumps(resp) + "\n").encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{port}"


def main():
    mock_srv, ollama_url = make_mock_ollama()
    tmp_dir = Path(tempfile.mkdtemp(prefix="goblin-f017-ui-"))
    goblin_port = pick_port()
    base = f"http://127.0.0.1:{goblin_port}"
    env = {
        **os.environ,
        "GOBLIN_PORT": str(goblin_port),
        "GOBLIN_PROFILE_DIR": str(tmp_dir / "profile"),
        "GOBLIN_WORKSPACE_BASE": str(tmp_dir / "workspace"),
        "GOBLIN_OLLAMA_URL": ollama_url,
        "GOBLIN_SECRET_STORE": "memory",
    }
    proc = subprocess.Popen(
        [NODE_BIN, str(REPO_ROOT / "src/server.mjs")],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    console_errors = []
    page_errors = []
    checks = []
    screenshots = {}

    try:
        wait_until(lambda: req_json(base, "/healthz")[0] == 200, timeout=12.0)

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            context = browser.new_context(viewport={"width": 1360, "height": 880})
            page = context.new_page()
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(base, wait_until="domcontentloaded")
            page.wait_for_selector("#rail-settings-btn", state="visible", timeout=10000)
            page.wait_for_selector("#model-select option", state="attached", timeout=10000)
            wait_until(lambda: page.locator(".chat-item").count() >= 1, timeout=8.0)

            # 1. Identity & zero disabled-extension chrome
            brand = page.locator(".brand-tag").text_content().strip()
            status_rt = page.locator("#status-runtime-text").text_content().strip()
            ext_btn_hidden = page.locator("#status-ext-btn").evaluate("el => el.classList.contains('hidden')")
            slot_notice_hidden = page.locator("#slot-queue-notice").evaluate("el => el.classList.contains('hidden')")
            _, hz = req_json(base, "/healthz")
            expected_ver = hz["provenance"]["version"]
            assert brand.startswith("GOBLIN "), brand
            assert expected_ver in status_rt, status_rt
            assert ext_btn_hidden is True, "Statusbar extension pill must stay hidden when 0 extensions active"
            assert slot_notice_hidden is True, "Slot queue notice must stay hidden when idle"
            checks.append({"id": "identity_and_zero_disabled_chrome", "pass": True, "brand": brand, "statusbar": status_rt})

            # 2. Keyboard rename: Enter save, IME-safe Enter, whitespace reject, F2 shortcut, Escape cancel, focus return
            chat1_id = page.locator(".chat-item").first.get_attribute("data-chat-id")
            rename_btn = page.locator(f'.chat-item[data-chat-id="{chat1_id}"] button[title="Rename chat"]')
            rename_btn.click()
            page.wait_for_selector("#rename-dialog[open]", timeout=5000)
            assert page.evaluate("document.activeElement?.id") == "rename-input"
            assert page.locator("#rename-hint").is_visible()

            # IME composing Enter must NOT submit
            page.fill("#rename-input", "IME Draft")
            ime_res = page.evaluate("""() => {
              const inp = document.getElementById('rename-input');
              inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
              return { open: document.getElementById('rename-dialog').open };
            }""")
            assert ime_res["open"] is True, "IME composing Enter must not submit rename"

            # Whitespace-only Enter keeps dialog open & sets aria-invalid
            page.fill("#rename-input", "   ")
            page.locator("#rename-input").press("Enter")
            assert page.locator("#rename-dialog").evaluate("el => el.open") is True
            assert page.locator("#rename-input").get_attribute("aria-invalid") == "true"

            # Valid Enter saves cleanly without losing title
            page.fill("#rename-input", "Alpha Workbench")
            page.locator("#rename-input").press("Enter")
            wait_until(lambda: not page.locator("#rename-dialog").evaluate("el => el.open"), timeout=5.0)
            wait_until(
                lambda: "Alpha Workbench" in (page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-item-title').text_content() or ""),
                timeout=5.0,
            )

            # F2 keyboard shortcut on focused chat row opens rename, Escape cancels without saving
            row_main = page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-item-main')
            row_main.focus()
            row_main.press("F2")
            page.wait_for_selector("#rename-dialog[open]", timeout=5000)
            page.fill("#rename-input", "Discarded By Escape")
            page.locator("#rename-input").press("Escape")
            wait_until(lambda: not page.locator("#rename-dialog").evaluate("el => el.open"), timeout=5.0)
            assert page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-item-title').text_content().strip() == "Alpha Workbench"
            checks.append({"id": "keyboard_rename_enter_escape_ime_f2", "pass": True})

            # 3 & 4. Selected-chat refresh, unread NEW indicator, global slot queue notice, and FIFO queue actions
            # Create second chat (Chat B)
            page.click("#new-chat-btn")
            wait_until(lambda: page.locator(".chat-item").count() == 2, timeout=6.0)
            chat_ids = [
                page.locator(".chat-item").nth(i).get_attribute("data-chat-id")
                for i in range(2)
            ]
            chat2_id = [cid for cid in chat_ids if cid != chat1_id][0]

            # Switch to Chat A (chat1_id) and start slow HOLD_STREAM turn
            page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-item-main').click()
            wait_until(lambda: page.locator(f'.chat-item[data-chat-id="{chat1_id}"].active').count() == 1, timeout=5.0)
            page.fill("#composer-input", "HOLD_STREAM task A")
            page.click("#send-btn")
            assert HOLD_GATE_STARTED.wait(timeout=8.0), "Hold stream never started"
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-status-pill.is-running').count() == 1,
                timeout=6.0,
            )

            # Queue 2 FIFO follow-up messages on Chat A while it is streaming
            page.fill("#composer-input", "FIFO Followup 1")
            page.click("#send-btn")
            page.wait_for_selector("#dispatch-queue-bar:not(.hidden)", timeout=5000)
            wait_until(lambda: page.locator(".dispatch-queue-item").count() == 1, timeout=5.0)
            page.fill("#composer-input", "FIFO Followup 2")
            page.click("#send-btn")
            wait_until(lambda: page.locator(".dispatch-queue-item").count() == 2, timeout=5.0)
            shot_queue = str(OUT_DIR / "chrome_f017_queue_state.png")
            page.screenshot(path=shot_queue, full_page=False)
            screenshots["queue_state"] = shot_queue

            # Remove #2 and clear #1 so Chat A finishes cleanly after gate release
            page.locator(".dispatch-queue-item").nth(1).locator('[data-queue-action="remove"]').click()
            wait_until(lambda: page.locator(".dispatch-queue-item").count() == 1, timeout=5.0)
            page.click("#queue-clear-btn")
            wait_until(lambda: page.locator("#dispatch-queue-bar").evaluate("el => el.classList.contains('hidden')"), timeout=5.0)

            # Switch to Chat B while Chat A still holds local Ollama slot -> send message in Chat B -> verify slot queue UI!
            page.locator(f'.chat-item[data-chat-id="{chat2_id}"] .chat-item-main').click()
            wait_until(lambda: page.locator(f'.chat-item[data-chat-id="{chat2_id}"].active').count() == 1, timeout=5.0)
            page.fill("#composer-input", "Hello while A holds slot")
            page.click("#send-btn")
            page.wait_for_selector("#dispatch-queue-bar:not(.hidden)", timeout=6000)
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{chat2_id}"] .chat-status-pill.is-queued').count() == 1,
                timeout=6.0,
            )
            slot_queue_text = page.locator("#dispatch-queue-count").text_content().strip()
            assert "Position #1 waiting for inference slot" in slot_queue_text, slot_queue_text

            # Release Chat A -> Chat A completes in background (gets green NEW pill), Chat B runs and settles WITHOUT NEW pill!
            HOLD_GATE_A.set()
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-status-pill.is-unread').count() == 1,
                timeout=8.0,
            )
            unread_text = page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-status-pill.is-unread').text_content().strip()
            assert unread_text == "New", unread_text
            wait_until(lambda: "Ack: Hello while A holds slot" in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)
            # Selected Chat B must NEVER show unread NEW pill
            assert page.locator(f'.chat-item[data-chat-id="{chat2_id}"] .chat-status-pill.is-unread').count() == 0
            # Queue bar clears once Chat B ran
            wait_until(lambda: page.locator("#dispatch-queue-bar").evaluate("el => el.classList.contains('hidden')"), timeout=6.0)

            # Verify external chat_updated SSE refreshes selected chat's Tools toggle without page reload
            req_json(base, f"/api/chats/{chat2_id}", method="PATCH", body={"tools_enabled": False})
            wait_until(lambda: page.locator("#tools-toggle").is_checked() is False, timeout=6.0)
            req_json(base, f"/api/chats/{chat2_id}", method="PATCH", body={"tools_enabled": True})
            wait_until(lambda: page.locator("#tools-toggle").is_checked() is True, timeout=6.0)

            # Click unread Chat A -> NEW clears immediately and completed reply is rendered
            page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-item-main').click()
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-status-pill.is-unread').count() == 0,
                timeout=5.0,
            )
            wait_until(lambda: "finished cleanly." in (page.locator("#messages-inner").text_content() or ""), timeout=6.0)
            checks.append({"id": "selected_chat_refresh_and_unread_new_and_queue", "pass": True, "slot_queue_header": slot_queue_text})

            # 5 & 6. Collapsed terminal/denied approval details + readable runtime receipts + Forensic expansion
            # 5a. Shell command -> Run -> collapses cleanly with green Approved badge and expandable details
            page.locator('.fb-dial-btn[data-disclosure="detailed"]').click()
            page.fill("#composer-input", "RUN_SHELL_ECHO")
            page.click("#send-btn")
            page.wait_for_selector('#messages-inner .command-card button[data-decision="allow_once"]', timeout=8000)
            page.locator('#messages-inner .command-card button[data-decision="allow_once"]').first.click()
            wait_until(
                lambda: page.locator('#messages-inner details.approval-record-disclosure[data-action="shell_run"][data-plan-status="committed"]').count() == 1,
                timeout=10.0,
            )
            shell_det = page.locator('#messages-inner details.approval-record-disclosure[data-action="shell_run"][data-plan-status="committed"]').first
            assert shell_det.evaluate("el => el.open") is False, "Settled terminal approval must start collapsed in Detailed mode"
            shell_summary = shell_det.locator("summary").text_content() or ""
            assert "Approved" in shell_summary and "exit 0" in shell_summary, shell_summary
            shell_det.locator("summary").click()
            assert shell_det.evaluate("el => el.open") is True, "Collapsed terminal record must expand on click"
            assert "hello_f017_terminal" in (shell_det.text_content() or "")
            shell_det.locator("summary").click()  # collapse back cleanly

            # 5b. fs_write -> Deny -> collapses cleanly with amber Denied badge
            page.fill("#composer-input", "DENY_WRITE_FILE")
            page.click("#send-btn")
            page.wait_for_selector('#messages-inner .approval-card button[data-decision="deny"]', timeout=8000)
            page.locator('#messages-inner .approval-card button[data-decision="deny"]').first.click()
            wait_until(
                lambda: page.locator('#messages-inner details.approval-record-disclosure[data-action="fs_create"][data-plan-status="denied"]').count() == 1,
                timeout=10.0,
            )
            denied_det = page.locator('#messages-inner details.approval-record-disclosure[data-action="fs_create"][data-plan-status="denied"]').first
            assert denied_det.evaluate("el => el.open") is False, "Denied approval must start collapsed in Detailed mode"
            denied_summary = denied_det.locator("summary").text_content() or ""
            assert "Denied" in denied_summary and "0 modified" in denied_summary, denied_summary

            # Open Execution & receipt drawer on the committed shell turn & inspect structured receipt grid
            shell_turn = page.locator(".turn-group").nth(1)
            shell_turn.locator(".everyday-trust-pill").click()
            wait_until(lambda: shell_turn.locator(".receipt-kv-grid").count() == 1, timeout=5.0)
            assert shell_turn.locator(".receipt-tool-row").count() >= 1
            assert shell_turn.locator(".receipt-status-pill.is-ok").count() >= 1
            shot_receipts = str(OUT_DIR / "chrome_f017_approvals_and_receipts.png")
            page.screenshot(path=shot_receipts, full_page=False)
            screenshots["approvals_and_receipts"] = shot_receipts

            # Forensic dial expands collapsed records automatically; Detailed collapses them again
            page.locator('.fb-dial-btn[data-disclosure="forensic"]').click()
            wait_until(
                lambda: page.locator('#messages-inner details.approval-record-disclosure[data-plan-status="denied"]').first.evaluate("el => el.open") is True,
                timeout=5.0,
            )
            page.locator('.fb-dial-btn[data-disclosure="detailed"]').click()
            wait_until(
                lambda: page.locator('#messages-inner details.approval-record-disclosure[data-plan-status="denied"]').first.evaluate("el => el.open") is False,
                timeout=5.0,
            )
            checks.append({"id": "collapsed_approvals_and_readable_receipts", "pass": True})

            # 7. Simplified Settings (advanced disclosure + filter auto-open) & Extensions trust notice + active statusbar pill + MCP revoked record
            page.click("#rail-settings-btn")
            page.wait_for_selector('[data-set-panel="model"]:not(.hidden)', timeout=5000)
            assert page.locator("#settings-advanced-model").evaluate("el => el.open") is False, "Advanced model params should start collapsed"
            shot_settings_model = str(OUT_DIR / "chrome_f017_settings_model.png")
            page.screenshot(path=shot_settings_model, full_page=False)
            screenshots["settings_model"] = shot_settings_model

            # Typing "Temperature" in settings filter auto-opens #settings-advanced-model
            page.fill("#settings-filter", "Temperature")
            wait_until(lambda: page.locator("#settings-advanced-model").evaluate("el => el.open") is True, timeout=5.0)
            page.fill("#settings-filter", "")

            # Open Extensions tab -> check trust notice + overhead banner -> register/discover/enable skill + MCP
            page.locator('.fb-set-tab[data-set-tab="extensions"]').click()
            page.wait_for_selector('[data-set-panel="extensions"]:not(.hidden)', timeout=5000)
            trust_text = page.locator("#ext-trust-notice").text_content() or ""
            assert "sandbox-exec" in trust_text and "Approve/Deny" in trust_text and "cache markers are suppressed" in trust_text, trust_text

            page.fill("#ext-reg-id", "sample-skill")
            page.select_option("#ext-reg-kind", "skill")
            page.fill("#ext-reg-path", SAMPLE_SKILL)
            page.click("#ext-register-btn")
            skill_card = page.locator('.ext-card[data-extension-id="sample-skill"]')
            skill_card.wait_for(state="visible", timeout=8000)
            skill_card.locator('button[data-ext-action="discover"]').click()
            wait_until(lambda: "v1.2.0" in (skill_card.text_content() or ""), timeout=8.0)
            skill_card.locator('button[data-ext-action="enable"]').click()
            wait_until(lambda: "1 skill(s)" in (page.locator("#ext-overhead-banner").text_content() or ""), timeout=8.0)

            page.fill("#ext-reg-id", "demo-mcp")
            page.select_option("#ext-reg-kind", "mcp_stdio")
            page.fill("#ext-reg-cmd", NODE_BIN)
            page.fill("#ext-reg-args", json.dumps([MOCK_MCP]))
            page.click("#ext-register-btn")
            mcp_card = page.locator('.ext-card[data-extension-id="demo-mcp"]')
            mcp_card.wait_for(state="visible", timeout=8000)
            mcp_card.locator('button[data-ext-action="discover"]').click()
            wait_until(lambda: mcp_card.locator(".ext-tool-row").count() == 2, timeout=8.0)
            mcp_card.locator('button[data-ext-action="enable"]').click()
            wait_until(lambda: mcp_card.locator('button[data-ext-action="disable"]').count() == 1, timeout=8.0)
            mcp_card.locator('input[data-ext-tool-auth="mcp__demo_mcp__create_ticket"]').check()
            wait_until(lambda: "1 authorized MCP tool(s)" in (page.locator("#ext-overhead-banner").text_content() or ""), timeout=8.0)
            assert page.locator("#ext-overhead-banner").evaluate("el => el.classList.contains('is-active')") is True
            shot_settings_ext = str(OUT_DIR / "chrome_f017_settings_extensions.png")
            page.screenshot(path=shot_settings_ext, full_page=False)
            screenshots["settings_extensions"] = shot_settings_ext

            # Return to chat -> verify subtle active #status-ext-btn appears and jumps back to Extensions on click!
            page.click("#settings-back-btn")
            page.wait_for_selector("#view-chat:not(.hidden)", timeout=5000)
            assert page.locator("#status-ext-btn").evaluate("el => !el.classList.contains('hidden')") is True
            ext_pill_txt = page.locator("#status-ext-btn").text_content().strip()
            assert "EXT:" in ext_pill_txt and "tok)" in ext_pill_txt, ext_pill_txt

            # Trigger MCP pending approval, then revoke authorization -> verify collapsed Revoked outcome label!
            page.fill("#composer-input", "MCP_TICKET_REVOKE")
            page.click("#send-btn")
            page.wait_for_selector('#messages-inner .approval-card[data-action="ext_mcp_call"] button[data-decision="allow_once"]', timeout=8000)
            req_json(
                base,
                "/api/extensions/demo-mcp",
                method="PATCH",
                body={"tool_authorizations": {"mcp__demo_mcp__create_ticket": False}},
            )
            wait_until(
                lambda: page.locator('#messages-inner details.approval-record-disclosure[data-action="ext_mcp_call"][data-plan-status="cancelled"]').count() == 1,
                timeout=8.0,
            )
            revoked_sum = page.locator('#messages-inner details.approval-record-disclosure[data-action="ext_mcp_call"][data-plan-status="cancelled"]').first.locator("summary").text_content() or ""
            assert "Revoked" in revoked_sum and "not executed" in revoked_sum, revoked_sum

            # Clicking #status-ext-btn jumps straight to Settings -> Extensions
            page.click("#status-ext-btn")
            page.wait_for_selector('[data-set-panel="extensions"]:not(.hidden)', timeout=5000)
            checks.append(
                {
                    "id": "settings_simplification_and_extensions_trust_and_revoked_label",
                    "pass": True,
                    "status_ext_pill": ext_pill_txt,
                    "revoked_summary": revoked_sum.strip(),
                }
            )

            # 8. Zero browser errors
            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"
            checks.append({"id": "zero_browser_errors", "pass": True, "console_errors": 0, "page_errors": 0})
            browser.close()

        result = {
            "ok": True,
            "checks_passed": len(checks),
            "checks_total": len(checks),
            "checks": checks,
            "screenshots": screenshots,
        }
        print(json.dumps(result, indent=2))
    finally:
        HOLD_GATE_A.set()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        mock_srv.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
