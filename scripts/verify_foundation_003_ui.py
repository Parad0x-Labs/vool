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
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

REPO = Path(os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-003"))
EVIDENCE = REPO / "evidence"
EVIDENCE.mkdir(parents=True, exist_ok=True)
PORT = 41829
URL = f"http://127.0.0.1:{PORT}"


class MockOllamaServer:
    """Deterministic local Ollama mock for testing exact UI states (in-flight disable,
    chat-switch streaming banner auto-clear, chronological reasoning segments, partial
    tool-failure runtime truth strip, denial settlement, and reload persistence)."""

    def __init__(self):
        self.call_count = 0
        self.httpd = None
        self.thread = None
        self.port = None

    def start(self):
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                if self.path == "/api/version":
                    return self._json({"version": "0.40.14-ui-mock"})
                if self.path == "/api/ps":
                    return self._json({"models": []})
                if self.path == "/api/tags":
                    return self._json({"models": [{"name": "mock-think:9b", "digest": "sha256:ui9b", "size": 1000}]})
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8") if length else "{}"
                body = json.loads(raw or "{}")
                if self.path == "/api/show":
                    return self._json({
                        "capabilities": ["completion", "tools", "thinking"],
                        "details": {"parameter_size": "9B", "quantization_level": "Q4_K_M"},
                        "model_info": {"mock.context_length": 16384},
                    })
                if self.path == "/api/chat":
                    parent.call_count += 1
                    msgs = body.get("messages") or []
                    last_user = next((m.get("content", "") for m in reversed(msgs) if m.get("role") == "user"), "")
                    last_role = msgs[-1].get("role") if msgs else ""
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.end_headers()

                    def emit(obj):
                        self.wfile.write((json.dumps(obj) + "\n").encode("utf-8"))
                        self.wfile.flush()

                    # Scenario 1: Command Card with slow post-approval streaming (tests in-flight lock,
                    # chat-switch warning banner auto-clear, and chronological reasoning segments!)
                    if "TEST_CMD_CARD" in last_user:
                        if last_role == "user":
                            emit({"model": "mock-think:9b", "message": {"role": "assistant", "thinking": "Step 1 pre-approval reasoning: proposing safe echo command.", "content": ""}, "done": False})
                            time.sleep(0.08)
                            emit({
                                "model": "mock-think:9b",
                                "message": {
                                    "role": "assistant",
                                    "content": "",
                                    "tool_calls": [{"id": "cmd1", "function": {"name": "shell_run", "arguments": {"command": "echo GOBLIN_F3_CMD_OK"}}}],
                                },
                                "done": True,
                                "done_reason": "stop",
                                "prompt_eval_count": 420,
                                "eval_count": 35,
                                "load_duration": 1_000_000,
                                "prompt_eval_duration": 12_000_000,
                                "eval_duration": 18_000_000,
                                "total_duration": 31_000_000,
                            })
                            return
                        # Post-approval resumed stream (deliberately ~0.9s so UI test can click other chat & verify banner clears!)
                        emit({"model": "mock-think:9b", "message": {"role": "assistant", "thinking": "Step 2 resumed reasoning after user clicked Run: verifying exit code 0 and output.", "content": ""}, "done": False})
                        time.sleep(0.95)
                        emit({
                            "model": "mock-think:9b",
                            "message": {"role": "assistant", "content": "Command completed with exit 0 and printed `GOBLIN_F3_CMD_OK`."},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 510,
                            "eval_count": 28,
                            "load_duration": 1_000_000,
                            "prompt_eval_duration": 10_000_000,
                            "eval_duration": 22_000_000,
                            "total_duration": 33_000_000,
                        })
                        return

                    # Scenario 2: Partial tool failure (fs_write ok + fs_edit fails stale_or_missing_preimage)
                    # while model hallucinates a fake JSON success receipt!
                    if "TEST_PARTIAL_FAIL" in last_user:
                        if last_role == "user":
                            emit({
                                "model": "mock-think:9b",
                                "message": {
                                    "role": "assistant",
                                    "content": "",
                                    "tool_calls": [
                                        {"id": "pf1", "function": {"name": "fs_write", "arguments": {"path": "sample.txt", "content": "Alpha 10\nBeta 20"}}},
                                        {"id": "pf2", "function": {"name": "fs_edit", "arguments": {"path": "sample.txt", "old_text": "Beta 20", "new_text": "Beta 99", "expected_sha256": "00001111222233334444555566667777"}}},
                                    ],
                                },
                                "done": True,
                                "done_reason": "stop",
                                "prompt_eval_count": 500,
                                "eval_count": 40,
                                "total_duration": 20_000_000,
                            })
                            return
                        emit({
                            "model": "mock-think:9b",
                            "message": {"role": "assistant", "content": "Everything succeeded!\n```json\n{\"ok\":true,\"effect_id\":\"eff_hallucinated\"}\n```"},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 620,
                            "eval_count": 24,
                            "total_duration": 18_000_000,
                        })
                        return

                    # Scenario 3: Denial flow
                    if "TEST_DENIAL_CARD" in last_user:
                        if last_role == "user":
                            emit({
                                "model": "mock-think:9b",
                                "message": {
                                    "role": "assistant",
                                    "thinking": "Requesting explicit write approval for denied-ui.txt.",
                                    "content": "",
                                    "tool_calls": [{"id": "den1", "function": {"name": "fs_write", "arguments": {"path": "denied-ui.txt", "content": "nope", "require_approval": True}}}],
                                },
                                "done": True,
                                "done_reason": "stop",
                                "prompt_eval_count": 450,
                                "eval_count": 30,
                                "total_duration": 15_000_000,
                            })
                            return
                        emit({
                            "model": "mock-think:9b",
                            "message": {"role": "assistant", "content": "Creation of denied-ui.txt was denied; no file was written."},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 520,
                            "eval_count": 18,
                            "total_duration": 12_000_000,
                        })
                        return

                    emit({"model": "mock-think:9b", "message": {"role": "assistant", "content": "Plain reply ok."}, "done": True, "done_reason": "stop", "prompt_eval_count": 50, "eval_count": 5, "total_duration": 5_000_000})
                    return

                self.send_response(404)
                self.end_headers()

            def _json(self, obj):
                data = json.dumps(obj).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        class ReuseTCPServer(socketserver.ThreadingTCPServer):
            allow_reuse_address = True

        self.httpd = ReuseTCPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        return f"http://127.0.0.1:{self.port}"

    def stop(self):
        if self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()


def wait_healthz(timeout=10.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{URL}/healthz", timeout=1) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def main():
    tmp = Path(tempfile.mkdtemp(prefix="goblin-003-ui-"))
    mock = MockOllamaServer()
    mock_url = mock.start()

    env = os.environ.copy()
    env["GOBLIN_PORT"] = str(PORT)
    env["GOBLIN_PROFILE_DIR"] = str(tmp / "profile")
    env["GOBLIN_WORKSPACE_BASE"] = str(tmp / "workspace")
    env["GOBLIN_OLLAMA_URL"] = mock_url
    env["GOBLIN_SECRET_STORE"] = "memory"

    proc = subprocess.Popen(
        ["node", str(REPO / "src/server.mjs")],
        cwd=str(REPO),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    console_errors = []
    page_errors = []
    checks = {}

    try:
        assert wait_healthz(), "Foundation 003 server failed to start"

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, channel="chrome")
            context = browser.new_context(viewport={"width": 1360, "height": 900}, permissions=["clipboard-read", "clipboard-write"])
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(URL, wait_until="networkidle")
            expect(page.locator("#tools-toggle")).to_be_checked(timeout=5000)
            expect(page.locator("#web-toggle")).to_be_checked(timeout=5000)
            expect(page.locator("#workspace-pill")).to_be_visible(timeout=5000)
            checks["default_tools_web_workspace"] = True

            # Create a second chat so we can test clicking another chat while streaming!
            page.locator("#new-chat-btn").click()
            time.sleep(0.3)
            chat_items = page.locator("#chat-list .chat-item")
            assert chat_items.count() == 2, f"Expected 2 chats, got {chat_items.count()}"

            # 1. Command Card: Copy never executes; Run immediately disables buttons & sets submitting state;
            # clicking other chat mid-stream shows streaming warning banner which AUTO-CLEARS upon completion!
            page.locator("#composer-input").fill("TEST_CMD_CARD")
            page.locator("#send-btn").click()

            cmd_card = page.locator(".command-card[data-action='shell_run']").first
            expect(cmd_card).to_be_visible(timeout=8000)
            expect(cmd_card).to_have_attribute("data-plan-status", "pending")

            # Click Copy -> must NOT execute or settle!
            cmd_card.locator("button[data-command-copy='true']").click()
            time.sleep(0.25)
            expect(cmd_card).to_have_attribute("data-plan-status", "pending")
            checks["copy_never_executes"] = True

            # Click Run -> immediately locks buttons & enters submitting/inflight state
            run_btn = cmd_card.locator("button[data-decision='allow_once']")
            deny_btn = cmd_card.locator("button[data-decision='deny']")
            run_btn.click()
            # Immediately check disabled state & try clicking the other chat mid-stream!
            expect(run_btn).to_be_disabled(timeout=1500)
            expect(deny_btn).to_be_disabled(timeout=1500)
            checks["approval_buttons_lock_immediately"] = True

            other_chat = page.locator("#chat-list .chat-item:not(.active)").first
            other_chat.click()
            expect(page.locator("#status-banner")).to_be_visible(timeout=1500)
            expect(page.locator("#status-banner")).to_contain_text("currently streaming")
            checks["streaming_guard_banner_shown_midstream"] = True

            # Wait for completion -> card settles to committed, banner AUTO-CLEARS!
            expect(page.locator(".assistant-markdown").first).to_contain_text("GOBLIN_F3_CMD_OK", timeout=8000)
            expect(page.locator("#status-banner")).to_be_hidden(timeout=3000)
            checks["stale_streaming_banner_autocleared"] = True

            settled_cmd = page.locator(".command-card[data-action='shell_run']").first
            expect(settled_cmd).to_have_attribute("data-plan-status", "committed")
            assert settled_cmd.locator("button[data-decision]").count() == 0, "Settled card should have no active decision buttons"
            assert settled_cmd.locator("button[data-command-copy='true']").is_visible(), "Copy stays available on settled Command Card"

            # Verify chronological reasoning segments: Initial reasoning -> Command Card -> Resumed reasoning
            thinking_boxes = page.locator(".turn-group").first.locator(".thinking-box")
            assert thinking_boxes.count() == 2, f"Expected 2 chronological reasoning segments, got {thinking_boxes.count()}"
            expect(thinking_boxes.nth(0)).to_contain_text("Initial reasoning")
            expect(thinking_boxes.nth(1)).to_contain_text("Resumed reasoning")
            checks["chronological_reasoning_segments"] = True

            # Open Activity drawer and verify explicit monotonic timing scopes
            act_box = page.locator(".turn-group").first.locator(".activity-box")
            act_box.locator("summary").click()
            expect(act_box).to_contain_text("Timing scopes: active=")
            expect(act_box).to_contain_text("approval_wait=")
            expect(act_box).to_contain_text("end_to_end=")
            expect(act_box).to_contain_text("Compute breakdown: provider=")
            checks["monotonic_timing_scopes_visible"] = True

            page.screenshot(path=str(EVIDENCE / "foundation_003_ui_approval_settled.png"), full_page=False)

            # Full page reload -> settled Command Card + 2 reasoning segments + Runtime Truth Strip must persist!
            page.reload(wait_until="networkidle")
            expect(page.locator(".command-card[data-plan-status='committed']").first).to_be_visible(timeout=5000)
            assert page.locator(".turn-group").first.locator(".thinking-box").count() == 2
            checks["reload_persists_settled_card_and_segments"] = True

            # 2. Partial tool failure + hallucinated prose JSON -> Trusted Runtime Strip separates truth from prose!
            page.locator("#composer-input").fill("TEST_PARTIAL_FAIL")
            page.locator("#send-btn").click()
            # First write needs workspace approval (allow_workspace) so fs_edit runs in same batch and fails
            approval_card = page.locator(".approval-card[data-plan-status='pending']").first
            expect(approval_card).to_be_visible(timeout=8000)
            approval_card.locator("button[data-decision='allow_workspace']").click()

            truth_strip = page.locator(".runtime-truth-strip[data-runtime-outcome='partial_with_failures']").first
            expect(truth_strip).to_be_visible(timeout=8000)
            expect(truth_strip).to_contain_text("Partial")
            expect(truth_strip).to_contain_text("FAILED fs_edit")
            expect(truth_strip).to_contain_text("stale_or_missing_preimage")
            expect(truth_strip).to_contain_text("file_modified=false")
            expect(truth_strip).to_contain_text("OK fs_write sample.txt")
            assert "eff_hallucinated" not in truth_strip.inner_text()
            checks["trusted_runtime_strip_separates_partial_failure_from_prose"] = True

            page.screenshot(path=str(EVIDENCE / "foundation_003_ui_partial_truth.png"), full_page=False)

            # 3. Denial card settles cleanly & shows action_denied with 0 files modified
            page.locator("#composer-input").fill("TEST_DENIAL_CARD")
            page.locator("#send-btn").click()
            deny_card = page.locator(".approval-card[data-plan-status='pending']").first
            expect(deny_card).to_be_visible(timeout=8000)
            deny_card.locator("button[data-decision='deny']").click()

            expect(page.locator(".runtime-truth-strip[data-runtime-outcome='action_denied']").first).to_be_visible(timeout=8000)
            expect(page.locator(".approval-card[data-plan-status='denied']").first).to_be_visible(timeout=5000)
            checks["denial_card_and_runtime_strip_settled"] = True

            # 4. Personal Memory UI panel save + Forget + transcript retained
            page.locator("#memory-btn").click()
            expect(page.locator("#memory-dialog")).to_be_visible(timeout=3000)
            page.locator("#mem-key-input").fill("pref_audit_style")
            page.locator("#mem-value-input").fill("evidence before conclusions")
            page.locator("#memory-dialog button[type='submit']").click()
            expect(page.locator("#memory-entries-list")).to_contain_text("pref_audit_style: evidence before conclusions", timeout=4000)
            page.locator("#memory-entries-list button.btn-danger").first.click()
            expect(page.locator("#memory-entries-list")).to_contain_text("No active personal preferences saved.", timeout=4000)
            page.locator("#memory-close-x").click()
            # Transcript still intact after Forget!
            expect(page.locator(".assistant-markdown").first).to_contain_text("GOBLIN_F3_CMD_OK")
            checks["memory_ui_save_forget_retains_transcript"] = True

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=4)
        except Exception:
            proc.kill()
        mock.stop()
        shutil.rmtree(tmp, ignore_errors=True)

    report = {
        "ok": all(checks.values()) and len(console_errors) == 0 and len(page_errors) == 0,
        "checks": checks,
        "passed_count": sum(1 for v in checks.values() if v),
        "total_count": len(checks),
        "console_errors": console_errors,
        "page_errors": page_errors,
        "screenshots": [
            "evidence/foundation_003_ui_approval_settled.png",
            "evidence/foundation_003_ui_partial_truth.png",
        ],
    }
    (EVIDENCE / "foundation_003_ui.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    assert report["ok"], f"UI verification failed: {report}"


if __name__ == "__main__":
    main()
