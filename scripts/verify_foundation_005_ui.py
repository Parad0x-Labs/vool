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

REPO = Path(os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-005"))
EVIDENCE = REPO / "evidence"
EVIDENCE.mkdir(parents=True, exist_ok=True)
PORT = 41830
URL = f"http://127.0.0.1:{PORT}"


class MockOllamaF4Server:
    """Deterministic local Ollama mock exercising ALL Foundation 004 UI requirements:
    - Copy All structured export (with collapsed panels, approvals, failures, recoveries, Unicode, reload)
    - Smart scrolling & Jump to latest during live multi-chunk streaming
    - Per-chat draft isolation (never leaking or copying unsent drafts)
    - Zero horizontal overflow on long URLs, 64-hex hashes, unbroken 200-char lines, wide tables
    - Escaped Markdown, nested bold+code (**`file`**), 1-dash/escaped-pipe tables
    - Immediate post-denial processing state (replaces waiting_approval chip immediately)
    - Duplicate-answer prevention on resume & recovered_after_failures badge
    - Safe native SVG charts (donut 64/37/19=120, bar, line, progress, invalid fallback) under strict CSP
    """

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
                    return self._json({"version": "0.40.14-ui4-mock"})
                if self.path == "/api/ps":
                    return self._json({"models": []})
                if self.path == "/api/tags":
                    return self._json({"models": [{"name": "mock-f4:9b", "digest": "sha256:f49b0123456789abcdef0123456789abcdef", "size": 1000}]})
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
                        "model_info": {"mock.context_length": 24576},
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

                    # Scenario 1: Write approval -> chronological reasoning -> NO duplicate final prose!
                    if "TEST_F4_WRITE_APPROVAL" in last_user:
                        if last_role == "user":
                            emit({
                                "model": "mock-f4:9b",
                                "message": {
                                    "role": "assistant",
                                    "thinking": "Initial reasoning before write: URL https://example.org/" + ("segment-" * 24) + "report.html",
                                    "content": "PRE_TOOL_DRAFT_MUST_NOT_DUPLICATE",
                                    "tool_calls": [{"id": "w1", "function": {"name": "fs_write", "arguments": {"path": "café-notes.txt", "content": "Café Unicode Ω 100%"}}}],
                                },
                                "done": True,
                                "done_reason": "stop",
                                "prompt_eval_count": 420,
                                "eval_count": 40,
                                "prompt_eval_duration": 15_000_000,
                                "eval_duration": 25_000_000,
                                "total_duration": 42_000_000,
                            })
                            return
                        emit({
                            "model": "mock-f4:9b",
                            "message": {"role": "assistant", "thinking": "Resumed reasoning after user approval: confirmed exact write.", "content": ""},
                            "done": False,
                        })
                        time.sleep(0.15)
                        emit({
                            "model": "mock-f4:9b",
                            "message": {"role": "assistant", "content": "FINAL_WRITTEN_CLEANLY: **`café-notes.txt`** saved and _verified_ with \\*literal stars\\*."},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 510,
                            "eval_count": 30,
                            "prompt_eval_duration": 10_000_000,
                            "eval_duration": 18_000_000,
                            "total_duration": 30_000_000,
                        })
                        return

                    # Scenario 2: Recovered after failed attempt (first fs_read fails not_found, second fs_read succeeds!)
                    if "TEST_F4_RECOVERED" in last_user:
                        if last_role == "user":
                            emit({
                                "model": "mock-f4:9b",
                                "message": {
                                    "role": "assistant",
                                    "thinking": "Reading missing path first then real café-notes.txt.",
                                    "content": "",
                                    "tool_calls": [
                                        {"id": "r1", "function": {"name": "fs_read", "arguments": {"path": "missing-file.txt"}}},
                                        {"id": "r2", "function": {"name": "fs_read", "arguments": {"path": "café-notes.txt"}}},
                                    ],
                                },
                                "done": True,
                                "done_reason": "stop",
                                "prompt_eval_count": 550,
                                "eval_count": 32,
                                "total_duration": 22_000_000,
                            })
                            return
                        emit({
                            "model": "mock-f4:9b",
                            "message": {"role": "assistant", "content": "Recovered cleanly: read **`café-notes.txt`** after missing-file failed."},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 620,
                            "eval_count": 20,
                            "total_duration": 15_000_000,
                        })
                        return

                    # Scenario 3: Slow post-denial synthesis (verify immediate processing chip replacing waiting_approval!)
                    if "TEST_F4_DENY_SLOW" in last_user:
                        if last_role == "user":
                            emit({
                                "model": "mock-f4:9b",
                                "message": {
                                    "role": "assistant",
                                    "thinking": "Proposing delete of café-notes.txt for denial test.",
                                    "content": "",
                                    "tool_calls": [{"id": "d1", "function": {"name": "fs_delete", "arguments": {"path": "café-notes.txt"}}}],
                                },
                                "done": True,
                                "done_reason": "stop",
                                "prompt_eval_count": 640,
                                "eval_count": 25,
                                "total_duration": 18_000_000,
                            })
                            return
                        # Deliberately pause 1.0s so UI test verifies immediate "Denied — finishing response…" state!
                        time.sleep(1.0)
                        emit({
                            "model": "mock-f4:9b",
                            "message": {"role": "assistant", "content": "Deletion denied by user; `café-notes.txt` remains untouched."},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 680,
                            "eval_count": 20,
                            "total_duration": 14_000_000,
                        })
                        return

                    # Scenario 4: Long unbroken lines, long URL, 64-hex hash, wide table, AND native SVG charts + fallback!
                    if "TEST_F4_WRAP_AND_CHARTS" in last_user:
                        long_unbroken = "UNBROKEN_TOKEN_" + ("X" * 190) + "_END"
                        long_url = "https://official.example.org/press/releases/2026/12/monetary-policy-statement-with-very-long-slug-0123456789abcdef0123456789abcdef.html?ref=audit"
                        hash64 = "add8675da8e96d5c5308a1aa6e7fe5da0fd5eb1659de5d235b7294084dbce75c"
                        reply = "\n".join([
                            "### Overflow, Table & Chart Verification",
                            "",
                            f"Long unbroken line: {long_unbroken}",
                            "",
                            f"Long URL: {long_url}",
                            "",
                            f"Full SHA-256: **`{hash64}`**",
                            "",
                            "| File | Condition | Expr | Hash | Notes |",
                            "|-|-|-|-|-|",
                            f"| **`alpha.txt`** | Restored | `a \\| b` | `{hash64}` | OK |",
                            "| **`beta.txt`** | Absent | plain \\| pipe | `ca59aa106f51f68d615f3a7b418bc4da8ebde3e90ba0ffe78178a5a16a3fa0ae` | Archived |",
                            "",
                            "```chart",
                            json.dumps({
                                "type": "donut",
                                "title": "Material Allocation (120 Total)",
                                "unit": "units",
                                "data": [
                                    {"label": "Iron", "value": 64},
                                    {"label": "Copper", "value": 37},
                                    {"label": "Silver", "value": 19},
                                ],
                            }),
                            "```",
                            "",
                            "```chart",
                            json.dumps({
                                "type": "bar",
                                "title": "Zero & Positive Values",
                                "data": [
                                    {"label": "Zero", "value": 0},
                                    {"label": "Active", "value": 42},
                                ],
                            }),
                            "```",
                            "",
                            "```chart",
                            json.dumps({
                                "type": "invalid_chart_type",
                                "data": [{"label": "Fallback", "value": 10}],
                            }),
                            "```",
                        ])
                        emit({
                            "model": "mock-f4:9b",
                            "message": {"role": "assistant", "content": reply},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 720,
                            "eval_count": 150,
                            "total_duration": 25_000_000,
                        })
                        return

                    # Scenario 5: Multi-chunk slow streaming for Smart Scrolling + Jump to latest!
                    if "TEST_F4_LONG_STREAM" in last_user:
                        for i in range(1, 26):
                            emit({
                                "model": "mock-f4:9b",
                                "message": {"role": "assistant", "content": f"Streaming paragraph {i}: verifying that user upward scrolling stays detached while new lines arrive smoothly.\n\n"},
                                "done": False,
                            })
                            time.sleep(0.10)
                        emit({
                            "model": "mock-f4:9b",
                            "message": {"role": "assistant", "content": "STREAM_COMPLETE_MARKER"},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 780,
                            "eval_count": 180,
                            "total_duration": 40_000_000,
                        })
                        return

                    emit({
                        "model": "mock-f4:9b",
                        "message": {"role": "assistant", "content": "Plain reply ok."},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 80,
                        "eval_count": 5,
                        "total_duration": 5_000_000,
                    })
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
    tmp = Path(tempfile.mkdtemp(prefix="goblin-004-ui-"))
    mock = MockOllamaF4Server()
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
        assert wait_healthz(), "Foundation 004 server failed to start"

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, channel="chrome")
            context = browser.new_context(viewport={"width": 1360, "height": 900}, permissions=["clipboard-read", "clipboard-write"])
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(URL, wait_until="networkidle")
            expect(page.locator("#copy-all-btn")).to_be_visible(timeout=5000)
            expect(page.locator(".brand-tag")).to_have_text("GOBLIN 005")
            checks["header_copy_all_and_badge_visible"] = True

            # 1. Per-Chat Draft Isolation (across existing chats & + New chat!)
            page.locator("#composer-input").fill("UNSENT_DRAFT_CHAT_A")
            page.locator("#new-chat-btn").click()
            time.sleep(0.35)
            # New chat must start with EMPTY composer!
            assert page.locator("#composer-input").input_value() == "", "New chat inherited draft from Chat A!"
            page.locator("#composer-input").fill("UNSENT_DRAFT_CHAT_B")
            # Switch back to Chat A -> must restore exact Draft A!
            page.locator("#chat-list .chat-item").nth(1).locator(".chat-item-main").click()
            time.sleep(0.35)
            assert page.locator("#composer-input").input_value() == "UNSENT_DRAFT_CHAT_A", "Chat A draft not restored!"
            # Switch back to Chat B -> must restore exact Draft B!
            page.locator("#chat-list .chat-item").nth(0).locator(".chat-item-main").click()
            time.sleep(0.35)
            assert page.locator("#composer-input").input_value() == "UNSENT_DRAFT_CHAT_B", "Chat B draft not restored!"
            checks["per_chat_draft_isolation"] = True

            # 2. Write approval -> chronological reasoning + NO duplicate pre-tool prose + nested bold+code + escaped markdown!
            page.locator("#composer-input").fill("TEST_F4_WRITE_APPROVAL")
            page.locator("#send-btn").click()
            appr = page.locator(".approval-card[data-plan-status='pending']").first
            expect(appr).to_be_visible(timeout=8000)
            appr.locator("button[data-decision='allow_once']").click()
            expect(page.locator(".assistant-markdown").first).to_contain_text("FINAL_WRITTEN_CLEANLY", timeout=8000)
            t1_md = page.locator(".assistant-markdown").first.inner_text()
            assert "PRE_TOOL_DRAFT_MUST_NOT_DUPLICATE" not in t1_md, "Duplicate pre-tool prose leaked after approval resume!"
            assert "**" not in t1_md, f"Literal ** remained in rendered Markdown: {t1_md}"
            assert "*literal stars*" in t1_md, f"Escaped asterisks not rendered cleanly: {t1_md}"
            assert page.locator(".assistant-markdown").first.locator("strong code").text_content() == "café-notes.txt"
            checks["no_duplicate_prose_and_markdown_fixes"] = True

            # 3. Recovered after failed attempt -> distinct recovered_after_failures badge while retaining failed chip!
            page.locator("#composer-input").fill("TEST_F4_RECOVERED")
            page.locator("#send-btn").click()
            rec_strip = page.locator(".runtime-truth-strip[data-runtime-outcome='recovered_after_failures']").first
            expect(rec_strip).to_be_visible(timeout=8000)
            expect(rec_strip).to_contain_text("Recovered after failed attempt")
            expect(rec_strip).to_contain_text("FAILED fs_read missing-file.txt")
            checks["recovered_after_failures_distinguished"] = True

            # 4. Immediate post-denial processing state (replaces Approval needed chip while post-denial synthesis runs!)
            page.locator("#composer-input").fill("TEST_F4_DENY_SLOW")
            page.locator("#send-btn").click()
            deny_card = page.locator(".approval-card[data-plan-status='pending']").first
            expect(deny_card).to_be_visible(timeout=8000)
            deny_turn = page.locator(".turn-group").nth(2)
            expect(deny_turn.locator(".status-chip[data-turn-status-chip]")).to_contain_text("Approval needed")
            deny_card.locator("button[data-decision='deny']").click()
            # Immediately during the 1.0s post-denial synthesis: chip MUST show "Denied — finishing response…" and NOT "Approval needed"!
            expect(deny_turn.locator(".status-chip[data-turn-status-chip]")).to_contain_text("Denied — finishing response", timeout=800)
            # Wait for completion -> card settled denied & action_denied truth strip!
            expect(deny_turn.locator(".runtime-truth-strip[data-runtime-outcome='action_denied']")).to_be_visible(timeout=8000)
            expect(deny_turn.locator(".approval-card[data-plan-status='denied']")).to_be_visible(timeout=4000)
            checks["post_denial_immediate_processing_state"] = True

            # 5. Wrapping, zero horizontal overflow, wide table, and safe native SVG charts + fallback under strict CSP!
            page.locator("#composer-input").fill("TEST_F4_WRAP_AND_CHARTS")
            page.locator("#send-btn").click()
            expect(page.locator(".chart-card[data-chart-type='donut']").first).to_be_visible(timeout=8000)
            expect(page.locator(".chart-card[data-chart-type='bar']").first).to_be_visible(timeout=4000)
            donut_text = page.locator(".chart-card[data-chart-type='donut']").first.inner_text()
            assert "120" in donut_text and "53.3%" in donut_text and "30.8%" in donut_text and "15.8%" in donut_text, f"Donut math mismatch: {donut_text}"
            # Invalid chart fell back cleanly to a <pre> code block (total 2 chart cards, NOT 3!)
            assert page.locator(".chart-card").count() == 2, f"Expected 2 valid chart cards + 1 fallback, got {page.locator('.chart-card').count()}"
            assert page.locator(".turn-group").nth(3).locator(".md-code-block pre").count() == 1
            # Zero inline style attributes on chart cards or SVGs (strict CSP!)
            inline_chart_styles = page.evaluate("document.querySelectorAll('.chart-card [style], .chart-card[style]').length")
            assert inline_chart_styles == 0, f"Found {inline_chart_styles} inline styles in charts"
            checks["native_svg_charts_and_fallback_csp_clean"] = True

            # Capture visual screenshot of Turn 4 (wrapped long lines/URLs/table + native SVG donut & bar charts + fallback!)
            page.locator(".turn-group").nth(3).scroll_into_view_if_needed()
            time.sleep(0.15)
            page.screenshot(path=str(EVIDENCE / "overnight/foundation_005_ui_charts_and_table.png"), full_page=False)

            # Expand Thinking + Activity panels containing long URLs/hashes and verify ZERO horizontal page overflow!
            page.locator(".turn-group").nth(0).locator(".thinking-box summary").first.click()
            page.locator(".turn-group").nth(0).locator(".activity-box summary").first.click()
            time.sleep(0.2)
            overflow_info = page.evaluate("""() => ({
                docScrollW: document.documentElement.scrollWidth,
                winInnerW: window.innerWidth,
                msgScrollW: document.getElementById('messages-scroll').scrollWidth,
                msgClientW: document.getElementById('messages-scroll').clientWidth,
            })""")
            assert overflow_info["docScrollW"] <= overflow_info["winInnerW"], f"Document horizontal overflow: {overflow_info}"
            assert overflow_info["msgScrollW"] <= overflow_info["msgClientW"] + 2, f"Transcript horizontal overflow: {overflow_info}"
            checks["zero_horizontal_overflow_long_urls_hashes_lines_tables"] = True

            # Collapse all Thinking/Activity panels again & put an unsent draft in composer, then test One-Click Copy All!
            page.locator(".turn-group").nth(0).locator(".thinking-box summary").first.click()
            page.locator(".turn-group").nth(0).locator(".activity-box summary").first.click()
            page.locator("#composer-input").fill("UNSENT_DRAFT_MUST_NOT_APPEAR_IN_COPY_ALL")

            page.locator("#copy-all-btn").click()
            expect(page.locator("#copy-all-btn")).to_contain_text("Copied", timeout=4000)
            copied_md = page.evaluate("navigator.clipboard.readText()")
            assert "VOOL GOBLIN Conversation Export" in copied_md
            assert "0.5.0-goblin.005" in copied_md
            assert "Initial reasoning before write" in copied_md, "Collapsed thinking must still be included in Copy All"
            assert "Resumed reasoning after user approval" in copied_md
            assert "café-notes.txt" in copied_md
            assert "recovered_after_failures" in copied_md
            assert "missing-file.txt" in copied_md
            assert "action_denied" in copied_md
            assert "UNSENT_DRAFT_MUST_NOT_APPEAR_IN_COPY_ALL" not in copied_md, "Unsent draft leaked into Copy All!"
            assert "UNSENT_DRAFT_CHAT_A" not in copied_md, "Other chat draft leaked into Copy All!"
            checks["copy_all_structured_complete_collapsed_and_safe"] = True

            page.screenshot(path=str(EVIDENCE / "overnight/foundation_005_ui_copy_and_charts.png"), full_page=False)

            # 6. Full Page Reload -> verify settled state + Copy All still works identically after reload!
            page.reload(wait_until="networkidle")
            expect(page.locator(".chart-card[data-chart-type='donut']").first).to_be_visible(timeout=5000)
            page.locator("#copy-all-btn").click()
            expect(page.locator("#copy-all-btn")).to_contain_text("Copied", timeout=4000)
            copied_after_reload = page.evaluate("navigator.clipboard.readText()")
            assert "Initial reasoning before write" in copied_after_reload and "action_denied" in copied_after_reload
            checks["copy_all_persists_after_reload"] = True

            # 7. Smart Scrolling + Jump to latest during live multi-chunk streaming!
            page.locator("#composer-input").fill("TEST_F4_LONG_STREAM")
            page.locator("#send-btn").click()
            # Wait for first few chunks to arrive, then scroll UP to read Turn 1 while streaming continues!
            expect(page.locator(".turn-group").nth(4).locator(".assistant-markdown")).to_contain_text("Streaming paragraph 3", timeout=6000)
            page.evaluate("const s = document.getElementById('messages-scroll'); s.scrollTop = 40; s.dispatchEvent(new Event('scroll'));")
            time.sleep(0.45)
            # While more chunks arrive, user MUST stay detached near scrollTop ~40 and Jump-to-latest MUST be visible!
            mid_scroll = page.evaluate("document.getElementById('messages-scroll').scrollTop")
            assert mid_scroll < 200, f"Forced scroll to bottom occurred while user scrolled up! scrollTop={mid_scroll}"
            expect(page.locator("#jump-latest-btn")).to_be_visible(timeout=2000)
            # Wait until stream finishes -> STILL stays detached where user was reading!
            expect(page.locator(".turn-group").nth(4).locator(".assistant-markdown")).to_contain_text("STREAM_COMPLETE_MARKER", timeout=10000)
            time.sleep(0.35)
            end_scroll = page.evaluate("document.getElementById('messages-scroll').scrollTop")
            assert end_scroll < 250, f"Post-stream sync jumped scroll to bottom! scrollTop={end_scroll}"
            expect(page.locator("#jump-latest-btn")).to_be_visible(timeout=2000)

            page.screenshot(path=str(EVIDENCE / "overnight/foundation_005_ui_scroll_and_wrapping.png"), full_page=False)

            # Click Jump to latest -> smoothly re-attaches to bottom and hides button!
            page.locator("#jump-latest-btn").click()
            time.sleep(0.2)
            expect(page.locator("#jump-latest-btn")).to_be_hidden(timeout=2000)
            bottom_gap = page.evaluate("const s = document.getElementById('messages-scroll'); s.scrollHeight - s.scrollTop - s.clientHeight")
            assert bottom_gap <= 12, f"Jump to latest did not reach bottom: gap={bottom_gap}"
            checks["smart_scrolling_and_jump_latest"] = True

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
            "evidence/overnight/foundation_005_ui_copy_and_charts.png",
            "evidence/overnight/foundation_005_ui_charts_and_table.png",
            "evidence/overnight/foundation_005_ui_scroll_and_wrapping.png",
        ],
    }
    (EVIDENCE / "overnight/foundation_005_ui.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    assert report["ok"], f"Foundation 004 UI verification failed: {report}"


if __name__ == "__main__":
    main()
