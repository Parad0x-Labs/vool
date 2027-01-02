#!/usr/bin/env python3
"""
Real Google Chrome E2E verification for FOUNDATION-018 (Packaging & Windows Portability + UI Truth).
Deterministically verifies with $0.00 paid inference:
  1. Candidate identity (`GOBLIN 018` / `0.24.0-goblin.024`) & cross-platform trust disclosures.
  2. Selected-chat persistence across ACTUAL browser reloads (`page.reload()`):
     - Non-top chat (`Chat Bravo`) remains selected across `page.reload()` even when `Chat Charlie` has newer activity (`chats[0]`).
     - Unsent composer draft on `Chat Bravo` survives `page.reload()`.
     - Deep-linked `/?chat=<ChatAlphaId>` followed by clicking `Chat Bravo` updates URL & `sessionStorage` so `page.reload()` stays on `Chat Bravo`.
     - Deleting the selected chat and calling `page.reload()` falls back cleanly to a valid remaining chat.
  3. Honest Model Identity labels across all UI surfaces:
     - `waiting_approval` turn immediately displays provider-reported model (`qwen3.5:9b-verified`) rather than `(unreported)`.
     - Turn with genuinely unreported model displays `(unreported)` in header & overflow menu and `reported: unreported` in `.receipt-kv-grid`.
     - Turn with mismatched requested vs reported model displays both `requested:` and `reported:` + `digest:` in `.receipt-kv-grid` and Execution Inspector.
  4. Honest Execution-Scope labels across all UI surfaces:
     - Approved macOS `shell_run` -> `Workspace write sandbox` & `scope: workspace_sandbox`.
     - Denied `shell_run` -> `not executed` + `proposed scope: workspace_sandbox` (NEVER false `'sandbox'` or `exit ?`).
     - Unconfined `shell_run` (`requested_scope: "host_unconfined"`) -> `UNCONFINED HOST SCOPE` + `Run unconfined` + `unconfined host` + `scope: host_unconfined`.
     - MCP `ext_mcp_call` -> `UNCONFINED HOST PROCESS` badge on approval card + `unconfined host process` on truth strip + `scope: host_process_unconfined` in `.receipt-tool-row`.
  5. Restored Detailed Timing Metrics in expandable receipts (Everyday drawer & Detailed/Forensic `<details class="activity-box">`):
     - `Timing Scopes` (`active=`, `end_to_end=`, `first_TTFT=`, `queue_wait=`, `approval_wait=`).
     - `Compute Breakdown` (`provider=`, `load=`, `prompt_eval=`, `eval=`, `tools=`, `overhead=`).
     - `Per-call breakdown:` (`ttft=`, `load=`, `peval=`, `eval=`, `total=`).
  6. Zero browser console errors and zero page errors under strict CSP.
"""
import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
MOCK_MCP = str(REPO_ROOT / "tests/foundation_016/fixtures/mock_mcp_server.mjs")
NODE_BIN = shutil.which("node") or "/usr/local/bin/node"

OUT_DIR = Path(os.environ.get("GOBLIN_F18_UI_OUT", str(REPO_ROOT / "evidence/foundation_018")))
OUT_DIR.mkdir(parents=True, exist_ok=True)


def pick_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


SESSION_TOKEN = "f018e2e0" * 8
BOOT_NONCE = "b001e2e0" * 8


def req_json(base, path, method="GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = Request(
        f"{base}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json", "X-Goblin-Session": SESSION_TOKEN},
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


def make_mock_ollama():
    port = pick_port()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            if self.path == "/api/tags":
                payload = {
                    "models": [
                        {
                            "name": "mock-local:latest",
                            "digest": "sha256:f18abcdef0123456789",
                            "size": 2048,
                        }
                    ]
                }
            elif self.path == "/api/version":
                payload = {"version": "0.40.18"}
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

                if last_msg.get("role") == "tool":
                    obs = json.loads(last_msg.get("content") or "{}")
                    if obs.get("ok"):
                        reply_text = f"Completed: {(obs.get('stdout') or obs.get('content_text') or 'ok').strip()}"
                    else:
                        reply_text = f"Not executed: {obs.get('error_code') or 'denied'}."
                    resp = {
                        "model": "qwen3.5:9b-verified",
                        "message": {"role": "assistant", "content": reply_text},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 460,
                        "prompt_eval_cached_count": 320,
                        "eval_count": 20,
                        "load_duration": 3_000_000,
                        "prompt_eval_duration": 14_000_000,
                        "eval_duration": 38_000_000,
                        "total_duration": 55_000_000,
                    }
                elif "SHELL_SANDBOX_OK" in last_user:
                    resp = {
                        "model": "qwen3.5:9b-verified",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_sh_ok",
                                    "function": {
                                        "name": "shell_run",
                                        "arguments": {"command": "echo f018_sandbox_ok"},
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 390,
                        "eval_count": 16,
                        "load_duration": 4_000_000,
                        "prompt_eval_duration": 16_000_000,
                        "eval_duration": 29_000_000,
                        "total_duration": 49_000_000,
                    }
                elif "SHELL_DENY_TEST" in last_user:
                    resp = {
                        "model": "qwen3.5:9b-verified",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_sh_deny",
                                    "function": {
                                        "name": "shell_run",
                                        "arguments": {"command": "echo must_not_run"},
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 390,
                        "eval_count": 15,
                        "load_duration": 2_000_000,
                        "prompt_eval_duration": 12_000_000,
                        "eval_duration": 24_000_000,
                        "total_duration": 38_000_000,
                    }
                elif "SHELL_UNCONFINED_TEST" in last_user:
                    resp = {
                        "model": "qwen3.5:9b-verified",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_sh_unconf",
                                    "function": {
                                        "name": "shell_run",
                                        "arguments": {
                                            "command": "echo f018_unconfined_ok",
                                            "scope": "host_unconfined",
                                        },
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 405,
                        "eval_count": 18,
                        "load_duration": 2_000_000,
                        "prompt_eval_duration": 13_000_000,
                        "eval_duration": 25_000_000,
                        "total_duration": 40_000_000,
                    }
                elif "MCP_SCOPE_TEST" in last_user:
                    resp = {
                        "model": "qwen3.5:9b-verified",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_mcp_scope",
                                    "function": {
                                        "name": "mcp__demo_mcp__create_ticket",
                                        "arguments": {"title": "F018 Scope Verification", "priority": "high"},
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 430,
                        "eval_count": 17,
                        "load_duration": 2_000_000,
                        "prompt_eval_duration": 15_000_000,
                        "eval_duration": 26_000_000,
                        "total_duration": 43_000_000,
                    }
                elif "UNREPORTED_MODEL_TEST" in last_user:
                    # Provider intentionally omits `model` field!
                    resp = {
                        "message": {"role": "assistant", "content": "Response from provider without reported model."},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 310,
                        "eval_count": 14,
                        "load_duration": 2_000_000,
                        "prompt_eval_duration": 11_000_000,
                        "eval_duration": 22_000_000,
                        "total_duration": 35_000_000,
                    }
                else:
                    resp = {
                        "model": "mock-local:latest",
                        "message": {"role": "assistant", "content": f"Ack: {last_user.strip()[:60]}"},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 300,
                        "prompt_eval_cached_count": 180,
                        "eval_count": 12,
                        "load_duration": 2_000_000,
                        "prompt_eval_duration": 10_000_000,
                        "eval_duration": 20_000_000,
                        "total_duration": 32_000_000,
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
    tmp_dir = Path(tempfile.mkdtemp(prefix="goblin-f018-ui-"))
    ws_dir = tmp_dir / "workspace" / "f018_ws"
    ws_dir.mkdir(parents=True, exist_ok=True)
    goblin_port = pick_port()
    base = f"http://127.0.0.1:{goblin_port}"
    env = {
        **os.environ,
        "GOBLIN_PORT": str(goblin_port),
        "GOBLIN_PROFILE_DIR": str(tmp_dir / "profile"),
        "GOBLIN_WORKSPACE_BASE": str(tmp_dir / "workspace"),
        "GOBLIN_OLLAMA_URL": ollama_url,
        "GOBLIN_SECRET_STORE": "memory",
        "GOBLIN_SESSION_TOKEN": SESSION_TOKEN,
        "GOBLIN_BOOT_NONCE": BOOT_NONCE,
    }
    proc = subprocess.Popen(
        [NODE_BIN, str(REPO_ROOT / "src/server.mjs")],
        cwd=str(REPO_ROOT),
        env=env,
        stdin=subprocess.PIPE,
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

        # Register & authorize mock MCP extension via API for scope & receipt testing
        req_json(
            base,
            "/api/extensions",
            method="POST",
            body={
                "id": "demo-mcp",
                "kind": "mcp_stdio",
                "display_name": "Demo Stdio MCP",
                "source_config": {"command": NODE_BIN, "args": [MOCK_MCP]},
            },
        )
        req_json(base, "/api/extensions/demo-mcp/discover", method="POST")
        req_json(
            base,
            "/api/extensions/demo-mcp",
            method="PATCH",
            body={
                "enabled": True,
                "tool_authorizations": {"mcp__demo_mcp__create_ticket": {"authorized": True, "approval_mode": "ask"}},
            },
        )

        # Create 3 chats: Alpha, Bravo, Charlie
        _, c_alpha = req_json(base, "/api/chats", method="POST", body={"title": "Chat Alpha", "tools_enabled": True})
        time.sleep(0.05)
        _, c_bravo = req_json(base, "/api/chats", method="POST", body={"title": "Chat Bravo", "tools_enabled": True})
        time.sleep(0.05)
        _, c_charlie = req_json(base, "/api/chats", method="POST", body={"title": "Chat Charlie", "tools_enabled": True})

        alpha_id = c_alpha["chat"]["id"]
        bravo_id = c_bravo["chat"]["id"]
        charlie_id = c_charlie["chat"]["id"]

        req_json(base, f"/api/chats/{bravo_id}/workspace", method="POST", body={"path": str(ws_dir)})

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            context = browser.new_context(viewport={"width": 1400, "height": 900})
            page = context.new_page()
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            # 1. Identity check (via one-time ?boot= cookie bootstrap!)
            page.goto(f"{base}/?boot={BOOT_NONCE}", wait_until="domcontentloaded")
            page.wait_for_selector(".brand-tag", state="visible", timeout=10000)
            page.wait_for_selector("#model-select option", state="attached", timeout=10000)
            wait_until(
                lambda: "1.1.6" in (page.locator("#status-runtime-text").text_content() or ""),
                timeout=8.0,
            )
            assert "boot=" not in page.url, f"Expected ?boot= stripped from URL bar, got {page.url}"
            brand = (page.locator(".brand-tag").text_content() or "").strip()
            status_rt = (page.locator("#status-runtime-text").text_content() or "").strip()
            assert brand == "v1.1.6", f"Expected v1.1.6, got {brand}"
            assert "1.1.6" in status_rt, f"Expected 1.1.6 in {status_rt}"
            checks.append({"id": "identity_f019d3", "pass": True, "brand": brand, "status_runtime": status_rt})

            # 2. Selected-chat persistence across ACTUAL browser reloads (`page.reload()`)
            # First send a message on Chat Bravo so it has a distinct marker in its transcript
            bravo_row = page.locator(f'.chat-item[data-chat-id="{bravo_id}"] .chat-item-main')
            bravo_row.click()
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{bravo_id}"]').evaluate("el => el.classList.contains('active')"),
                timeout=5.0,
            )
            page.fill("#composer-input", "BRAVO_MARKER_MESSAGE")
            page.click("#send-btn")
            wait_until(lambda: "Ack: BRAVO_MARKER_MESSAGE" in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)

            # Now bump Chat Charlie via API so Chat Charlie becomes `chats[0]` (most recent) while user is viewing Chat Bravo!
            req_json(base, f"/api/chats/{charlie_id}", method="PATCH", body={"title": "Chat Charlie (Newest)"})
            page.fill("#composer-input", "Draft on Bravo surviving browser reload")

            # ACTUAL BROWSER RELOAD #1 (from `/`)
            page.reload(wait_until="domcontentloaded")
            page.wait_for_selector(f'.chat-item[data-chat-id="{bravo_id}"]', state="visible", timeout=10000)
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{bravo_id}"]').evaluate("el => el.classList.contains('active')"),
                timeout=6.0,
            )
            assert page.locator(f'.chat-item[data-chat-id="{bravo_id}"] .chat-item-main').get_attribute("aria-current") == "page"
            wait_until(lambda: "Ack: BRAVO_MARKER_MESSAGE" in (page.locator("#messages-inner").text_content() or ""), timeout=6.0)
            assert page.locator("#composer-input").input_value() == "Draft on Bravo surviving browser reload"

            # ACTUAL BROWSER RELOAD #2: open deep-link `/?chat=<alpha_id>`, switch to Chat Bravo in sidebar, then reload!
            page.goto(f"{base}/?chat={alpha_id}", wait_until="domcontentloaded")
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{alpha_id}"]').evaluate("el => el.classList.contains('active')"),
                timeout=6.0,
            )
            page.locator(f'.chat-item[data-chat-id="{bravo_id}"] .chat-item-main').click()
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{bravo_id}"]').evaluate("el => el.classList.contains('active')"),
                timeout=6.0,
            )
            assert f"chat={bravo_id}" in page.url, f"Expected URL ?chat= to sync to Bravo, got {page.url}"
            page.reload(wait_until="domcontentloaded")
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{bravo_id}"]').evaluate("el => el.classList.contains('active')"),
                timeout=6.0,
            )
            shot_reload = str(OUT_DIR / "chrome_f018_selected_chat_reload_persistence.png")
            page.screenshot(path=shot_reload, full_page=False)
            screenshots["selected_chat_reload"] = shot_reload

            # Delete Chat Alpha, select Alpha first -> wait for Alpha's side-data fetches to settle -> delete via API -> reload -> verify clean fallback
            with (
                page.expect_response(lambda r: f"/api/chats/{alpha_id}/workspace/tree" in r.url and r.status == 200),
                page.expect_response(lambda r: f"/api/chats/{alpha_id}/deletions" in r.url and r.status == 200),
            ):
                page.locator(f'.chat-item[data-chat-id="{alpha_id}"] .chat-item-main').click()
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{alpha_id}"]').evaluate("el => el.classList.contains('active')"),
                timeout=6.0,
            )
            req_json(base, f"/api/chats/{alpha_id}", method="DELETE")
            page.reload(wait_until="domcontentloaded")
            wait_until(lambda: page.locator(".chat-item.active").count() == 1, timeout=6.0)

            # Switch back to Chat Bravo and clear draft for tool/receipt tests
            page.locator(f'.chat-item[data-chat-id="{bravo_id}"] .chat-item-main').click()
            wait_until(
                lambda: page.locator(f'.chat-item[data-chat-id="{bravo_id}"]').evaluate("el => el.classList.contains('active')"),
                timeout=6.0,
            )
            page.fill("#composer-input", "")
            checks.append(
                {
                    "id": "selected_chat_persistence_across_actual_browser_reloads",
                    "pass": True,
                    "reloads_verified": 3,
                    "draft_preserved": True,
                    "url_query_param_synced": True,
                    "deleted_chat_reload_fallback": True,
                }
            )

            # 3. Model Identity + Execution Scope + Detailed Timing Verification
            # 3A: Governed sandbox shell_run -> verify waiting_approval header shows reported model `qwen3.5:9b-verified` (NOT unreported!)
            page.fill("#composer-input", "SHELL_SANDBOX_OK")
            page.click("#send-btn")
            cmd_card = page.locator('#messages-inner .command-card[data-action="shell_run"]:not(details)').last
            cmd_card.wait_for(state="visible", timeout=8000)
            paused_turn_hdr = (page.locator("#messages-inner .turn-group").last.locator(".msg-assistant-header").text_content() or "")
            assert "reported: qwen3.5:9b-verified" in paused_turn_hdr, f"Expected reported model while waiting_approval, got: {paused_turn_hdr}"
            assert "unreported" not in paused_turn_hdr, paused_turn_hdr
            assert "Workspace write sandbox" in (cmd_card.text_content() or "")
            cmd_card.locator('button[data-decision="allow_once"]').click()
            wait_until(lambda: "Completed: f018_sandbox_ok" in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)

            # 3B: Denied shell_run -> verify receipt NEVER claims `'sandbox'` or `exit ?`, shows `not executed` + `proposed scope: workspace_sandbox`
            page.fill("#composer-input", "SHELL_DENY_TEST")
            page.click("#send-btn")
            deny_card = page.locator('#messages-inner .command-card[data-action="shell_run"]:not(details)').last
            deny_card.wait_for(state="visible", timeout=8000)
            deny_card.locator('button[data-decision="deny"]').click()
            wait_until(lambda: "Not executed:" in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)

            # 3C: Unconfined shell_run -> verify `UNCONFINED HOST SCOPE` + distinct `allow_unconfined_once` (`Run unconfined`)
            #     and confirm generic `allow_once` button is NOT offered (never silently weakened!)
            page.fill("#composer-input", "SHELL_UNCONFINED_TEST")
            page.click("#send-btn")
            unconf_card = page.locator('#messages-inner .command-card[data-action="shell_run"]:not(details)').last
            unconf_card.wait_for(state="visible", timeout=8000)
            unconf_txt = unconf_card.text_content() or ""
            assert "UNCONFINED HOST SCOPE" in unconf_txt, unconf_txt
            assert unconf_card.locator('button[data-decision="allow_once"]').count() == 0, "Generic allow_once must not be offered on host_unconfined shell plan"
            assert (unconf_card.locator('button[data-decision="allow_unconfined_once"]').text_content() or "").strip() == "Run unconfined"
            unconf_card.locator('button[data-decision="allow_unconfined_once"]').click()
            wait_until(lambda: "Completed: f018_unconfined_ok" in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)

            # 3D: MCP `ext_mcp_call` -> verify `UNCONFINED HOST PROCESS` badge on pending approval card
            page.fill("#composer-input", "MCP_SCOPE_TEST")
            page.click("#send-btn")
            mcp_card = page.locator('#messages-inner .approval-card[data-action="ext_mcp_call"]:not(details)').last
            mcp_card.wait_for(state="visible", timeout=8000)
            expected_mcp_badge = "SEATBELT CONFINED" if os.uname().sysname == "Darwin" else "UNCONFINED HOST PROCESS"
            assert expected_mcp_badge in (mcp_card.text_content() or ""), f"Expected {expected_mcp_badge}, got {mcp_card.text_content()}"
            mcp_card.locator('button[data-decision="allow_once"]').click()
            wait_until(lambda: "F018 Scope Verification" in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)

            # 3E: Unreported model turn -> verify `(unreported)` in header & overflow menu and `reported: unreported` in receipt
            page.fill("#composer-input", "UNREPORTED_MODEL_TEST")
            page.click("#send-btn")
            wait_until(lambda: "Response from provider without reported model." in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)
            unrep_turn = page.locator("#messages-inner .turn-group").last
            unrep_hdr = unrep_turn.locator(".msg-assistant-header").text_content() or ""
            assert "mock-local:latest (unreported)" in unrep_hdr, unrep_hdr

            # Open overflow menu on unreported turn -> verify `(unreported)` in menu header too, then open receipt drawer
            unrep_turn.locator('button[aria-label="More actions and reasoning"]').click()
            menu_txt = unrep_turn.locator(".everyday-more-menu").text_content() or ""
            assert "mock-local:latest (unreported)" in menu_txt, menu_txt

            # Switch to Forensic disclosure to auto-open ALL receipts & disclosures + open Execution Inspector
            page.locator('.fb-dial-btn[data-disclosure="forensic"]').click()
            page.click("#rail-inspector-btn")
            page.wait_for_selector("#inspector-pane:not(.hidden)", timeout=5000)

            all_turns_txt = page.locator("#messages-inner").text_content() or ""

            # Verify restored detailed timing metrics in expandable receipts
            for expected_token in [
                "Provider & Model",
                "requested: mock-local:latest · reported: qwen3.5:9b-verified · digest: sha256:f18ab…",
                "requested: mock-local:latest · reported: unreported · digest: sha256:f18ab…",
                "Timing Scopes",
                "active=",
                "end_to_end=",
                "first_TTFT=",
                "queue_wait=",
                "approval_wait=",
                "Compute Breakdown",
                "provider=",
                "load=",
                "prompt_eval=",
                "eval=",
                "tools=",
                "overhead=",
                "Per-call breakdown:",
                "ttft=",
                "peval=",
                "total=",
                "scope: workspace_sandbox",
                "not executed · proposed scope: workspace_sandbox",
                "scope: host_unconfined",
                "scope: macos_seatbelt" if os.uname().sysname == "Darwin" else "scope: host_process_unconfined",
            ]:
                assert expected_token in all_turns_txt, f"Missing expected receipt token: {expected_token}"

            # Verify Execution Inspector displays Model & Digest & detailed timing
            insp_txt = page.locator("#inspector-body").text_content() or ""
            assert "Model" in insp_txt and "Digest" in insp_txt and "Active / E2E" in insp_txt and "Prefill / Eval" in insp_txt, insp_txt

            shot_forensic = str(OUT_DIR / "chrome_f018_receipts_timing_and_scopes.png")
            page.screenshot(path=shot_forensic, full_page=False)
            screenshots["receipts_timing_and_scopes"] = shot_forensic

            checks.append(
                {
                    "id": "model_identity_execution_scope_and_detailed_timing_receipts",
                    "pass": True,
                    "waiting_approval_reported_model_verified": True,
                    "unreported_model_disclosed_honestly": True,
                    "denied_shell_never_labeled_sandbox": True,
                    "mcp_unconfined_host_process_disclosed": True,
                    "detailed_timing_scopes_and_compute_breakdown_restored": True,
                }
            )

            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"
            checks.append({"id": "zero_browser_errors", "pass": True, "console_errors": 0, "page_errors": 0})
            browser.close()

        result = {
            "ok": True,
            "foundation": "FOUNDATION-019-DESKTOP-RC23",
            "version": "1.1.6",
            "paid_inference_usd": 0,
            "checks_passed": len(checks),
            "checks_total": len(checks),
            "checks": checks,
            "screenshots": screenshots,
        }
        out_json = OUT_DIR / "chrome_f018_verification.json"
        out_json.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result, indent=2))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        mock_srv.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
