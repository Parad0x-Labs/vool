#!/usr/bin/env python3
"""
Deterministic macOS Chrome Playwright verification for GOBLIN LAB-003.
Tests:
  1. P2 Forge Bench hierarchy (GOBLIN LAB-003 branding, prominent + New Chat button,
     right-aligned user bubble, left-aligned assistant with configured assistant_name,
     effective/native context chip, right Execution Inspector Turn #N provenance).
  2. Drag-active stuck orange dashed rectangle regression check.
  3. P1.4 live expandable Thinking panel (<=100ms render latency, stays open during
     streaming AND across turn completion).
  4. P1.3 visible FIFO dispatch queue (editable composer while busy, enqueue, Edit,
     Remove, exact FIFO order, Stop pausing queue, explicit Stop & Send cancellation
     + quiescence + replacement, cross-chat isolation, reload persistence).
  5. P1.4 finish=length Truncated (output cap) callout + Continue button appending text.
  6. P1.5 relaxed unquoted-key numeric-string SVG chart + mixed-unit accessible HTML
     table fallback (0 raw broken chart code blocks).
  7. P2 flag-gated appearance_set live SSE theme/accent update.
"""

import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
EVIDENCE_DIR = REPO_ROOT / "evidence" / "lab003"
EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class MockOllamaState:
    def __init__(self):
        self.calls = []
        self.lock = threading.Lock()


def start_mock_ollama():
    state = MockOllamaState()
    port = find_free_port()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _send_json(self, obj, code=200):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/api/version":
                self._send_json({"version": "0.18.0-mock"})
            elif self.path == "/api/tags":
                self._send_json({
                    "models": [{
                        "name": "qwen3.5:9b-mock",
                        "digest": "sha256:mocklab003ui0000000000000000000000000000000000000000000000000001",
                        "size": 5600000000,
                        "details": {"parameter_size": "9.7B", "quantization_level": "Q4_K_M", "family": "qwen35"},
                    }]
                })
            elif self.path == "/api/ps":
                self._send_json({"models": []})
            else:
                self._send_json({"error": "not found"}, 404)

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length).decode("utf-8") if length else "{}"
            body = json.loads(raw or "{}")

            if self.path == "/api/show":
                self._send_json({
                    "model_info": {"qwen35.context_length": 262144},
                    "capabilities": ["completion", "tools", "thinking"],
                    "details": {"parameter_size": "9.7B", "quantization_level": "Q4_K_M", "family": "qwen35"},
                })
                return

            if self.path != "/api/chat":
                self._send_json({"error": "not found"}, 404)
                return

            with state.lock:
                call_idx = len(state.calls)
                state.calls.append(body)

            msgs = body.get("messages") or []
            last_user = ""
            last_role = msgs[-1].get("role") if msgs else ""
            for m in reversed(msgs):
                if m.get("role") == "user":
                    last_user = str(m.get("content") or "")
                    break

            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()

            def write_chunk(obj):
                try:
                    self.wfile.write((json.dumps(obj) + "\n").encode("utf-8"))
                    self.wfile.flush()
                    return True
                except (BrokenPipeError, ConnectionResetError):
                    return False

            model = body.get("model") or "qwen3.5:9b-mock"

            def finish(done_reason="stop", tool_calls=None, pe=180, ev=42):
                msg = {"role": "assistant", "content": ""}
                if tool_calls:
                    msg["tool_calls"] = tool_calls
                write_chunk({
                    "model": model,
                    "message": msg,
                    "done": True,
                    "done_reason": done_reason,
                    "prompt_eval_count": pe,
                    "eval_count": ev,
                    "prompt_eval_duration": 18_000_000,
                    "eval_duration": 35_000_000,
                    "total_duration": 60_000_000,
                    "load_duration": 2_000_000,
                })

            # Continuation of finish=length
            if "reached the output token limit" in last_user:
                write_chunk({"model": model, "message": {"role": "assistant", "content": " Section 2 appended cleanly after Continue!"}, "done": False})
                finish("stop", pe=220, ev=14)
                return

            # Tool follow-up after appearance_set
            if last_role == "tool":
                write_chunk({"model": model, "message": {"role": "assistant", "content": "Applied dark theme with steel accent and compact density."}, "done": False})
                finish("stop", pe=240, ev=16)
                return

            if "SLOW_THINK" in last_user:
                for step in range(4):
                    if not write_chunk({"model": model, "message": {"role": "assistant", "content": "", "thinking": f"Live reasoning step {step + 1}: checking details cleanly.\n"}, "done": False}):
                        return
                    time.sleep(0.22)
                write_chunk({"model": model, "message": {"role": "assistant", "content": "Thinking verified live without clobbering disclosure toggle."}, "done": False})
                finish("stop")
                return

            if "SLOW_TURN_1" in last_user:
                write_chunk({"model": model, "message": {"role": "assistant", "content": "", "thinking": "Working on turn 1 while user queues follow-ups."}, "done": False})
                for i in range(10):
                    if not write_chunk({"model": model, "message": {"role": "assistant", "content": f"Step {i + 1} "}, "done": False}):
                        return
                    time.sleep(0.14)
                finish("stop")
                return

            if "SLOW_CANCEL_TARGET" in last_user:
                write_chunk({"model": model, "message": {"role": "assistant", "content": "Partial work before Stop & Send... "}, "done": False})
                for i in range(25):
                    time.sleep(0.15)
                    if not write_chunk({"model": model, "message": {"role": "assistant", "content": f"tick{i} "}, "done": False}):
                        return
                finish("stop")
                return

            if "TRUNCATE_TEST" in last_user:
                write_chunk({"model": model, "message": {"role": "assistant", "content": "Section 1 partial text reaching output cap."}, "done": False})
                finish("length", pe=190, ev=512)
                return

            if "CHART_TEST" in last_user:
                md = (
                    "Here are both requested visualizations:\n\n"
                    "```chart\n"
                    '{type: "bar", title: "Storage Available", unit: "GiB", data: [{label: "Macintosh HD", value: "110"}, {label: "WORK_SSD", value: "576.5"}]}\n'
                    "```\n\n"
                    "```chart\n"
                    '{"type": "bar", "title": "Mixed Units Spec", "data": [{"label": "Free Disk", "value": "110 GiB"}, {"label": "Budget", "value": "$450"}]}\n'
                    "```\n"
                )
                write_chunk({"model": model, "message": {"role": "assistant", "content": md}, "done": False})
                finish("stop")
                return

            if "APPEARANCE_TEST" in last_user:
                finish("stop", tool_calls=[{
                    "id": "call_ui_appear",
                    "function": {
                        "name": "appearance_set",
                        "arguments": {"theme": "dark", "accent": "steel", "density": "compact", "font_scale": 100},
                    },
                }])
                return

            write_chunk({"model": model, "message": {"role": "assistant", "content": f"Reply to: {last_user}"}, "done": False})
            finish("stop")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}", state


def wait_for_health(url, timeout=10.0):
    import urllib.request
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/settings", timeout=1.0) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"Server at {url} did not become healthy")


def run_verification():
    mock_srv, mock_ollama_url, mock_state = start_mock_ollama()
    goblin_port = find_free_port()
    goblin_url = f"http://127.0.0.1:{goblin_port}"
    tmp_root = Path(tempfile.mkdtemp(prefix="goblin-lab003-ui-"))
    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(goblin_port),
        "GOBLIN_OLLAMA_URL": mock_ollama_url,
        "GOBLIN_PROFILE_DIR": str(tmp_root / "profile"),
        "GOBLIN_WORKSPACE_BASE": str(tmp_root / "workspace"),
        "GOBLIN_SECRET_STORE": "memory",
        "GOBLIN_LAB_CONTINUITY": "1",
        "GOBLIN_LAB_SELF_AWARENESS": "1",
        "GOBLIN_LAB_EVIDENCE_LEDGER": "1",
        "GOBLIN_LAB_APPEARANCE_TOOL": "1",
    })
    proc = subprocess.Popen(
        ["node", "src/server.mjs"],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    results = {}
    console_errors = []
    page_errors = []

    try:
        wait_for_health(goblin_url)

        # Seed configured assistant_name ("lOOPSY") via continuity API
        import urllib.request
        seed_req = urllib.request.Request(
            f"{goblin_url}/api/continuity/memory",
            data=json.dumps({
                "key": "assistant_name",
                "value": "lOOPSY",
                "category": "core_preference",
                "sensitivity": "ordinary",
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(seed_req, timeout=5) as r:
            assert r.status in (200, 201)

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            page = ctx.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(goblin_url, wait_until="networkidle")
            page.wait_for_selector("#composer-input")
            page.wait_for_function("() => document.querySelector('#model-select')?.value === 'qwen3.5:9b-mock'")

            # 1. Check brand, + New Chat prominence, effective/native context chip
            brand_tag = page.locator(".brand-tag").text_content().strip()
            new_chat_text = page.locator("#new-chat-btn").text_content().strip()
            meta_pill = page.locator("#model-meta-pill").text_content().strip()
            assert "GOBLIN LAB-003" in brand_tag, f"Expected LAB-003 brand, got {brand_tag}"
            assert "New Chat" in new_chat_text, f"Expected labeled New Chat button, got {new_chat_text}"
            assert "24K eff / 256K ctx" in meta_pill, f"Expected effective/native ctx pill, got {meta_pill}"
            results["branding_and_ctx_pill"] = {"ok": True, "brand": brand_tag, "new_chat": new_chat_text, "meta_pill": meta_pill}

            # 2. Drag-active stuck orange dashed rectangle regression check
            drag_check = page.evaluate("""() => {
                const main = document.getElementById('main-pane');
                const child = document.getElementById('messages-scroll');
                const mkDrag = (type, relatedTarget = null) => {
                    const ev = new Event(type, { bubbles: true, cancelable: true });
                    ev.dataTransfer = { types: ['Files'], files: [] };
                    if (relatedTarget !== undefined) Object.defineProperty(ev, 'relatedTarget', { value: relatedTarget });
                    return ev;
                };
                main.dispatchEvent(mkDrag('dragover'));
                const afterOver = main.classList.contains('drag-active');
                // Child leave -> leaving main pane (relatedTarget = null) MUST clear drag-active!
                child.dispatchEvent(mkDrag('dragleave', null));
                const afterLeave = main.classList.contains('drag-active');
                // Re-activate and verify pointerdown also clears!
                main.dispatchEvent(mkDrag('dragover'));
                document.dispatchEvent(new Event('pointerdown', { bubbles: true }));
                const afterPointer = main.classList.contains('drag-active');
                return { afterOver, afterLeave, afterPointer };
            }""")
            assert drag_check["afterOver"] is True
            assert drag_check["afterLeave"] is False, f"Stuck drag-active after dragleave: {drag_check}"
            assert drag_check["afterPointer"] is False, f"Stuck drag-active after pointerdown: {drag_check}"
            results["drag_active_fix"] = {"ok": True, **drag_check}

            # 3. Live Expandable Thinking Panel (<=100ms render latency + stays open across completion)
            page.fill("#composer-input", "SLOW_THINK")
            page.press("#composer-input", "Enter")
            page.wait_for_selector(".thinking-box summary", timeout=4000)
            # Expand while actively streaming!
            page.locator(".thinking-box summary").first.click()
            is_open_streaming = page.locator(".thinking-box").first.evaluate("el => el.open")
            assert is_open_streaming is True, "Thinking box failed to open mid-stream!"
            # Wait for turn to finish and syncActiveChat to rebuild DOM
            page.wait_for_function("() => document.body.textContent.includes('Thinking verified live')", timeout=6000)
            page.wait_for_timeout(150)
            is_open_after_done = page.locator(".thinking-box").first.evaluate("el => el.open")
            think_perf = page.evaluate("window.__goblinThinkingPerf || null")
            assert is_open_after_done is True, "Thinking box collapsed after turn completed!"
            assert think_perf and think_perf["insertLatencyMs"] <= 100, f"Thinking latency exceeded 100ms: {think_perf}"
            results["live_thinking"] = {
                "ok": True,
                "open_streaming": is_open_streaming,
                "open_after_done": is_open_after_done,
                "insert_latency_ms": think_perf["insertLatencyMs"],
            }

            # 4. P1.4 finish=length Truncation Callout + Continue button
            page.fill("#composer-input", "TRUNCATE_TEST")
            page.press("#composer-input", "Enter")
            page.wait_for_selector('[data-continuation-reason="output_token_limit"]', timeout=5000)
            trunc_chip = page.locator(".status-chip", has_text="Truncated (output cap)").count()
            assert trunc_chip >= 1, "Missing Truncated (output cap) status chip"
            page.locator('[data-continuation-reason="output_token_limit"] button').click()
            page.wait_for_function("() => document.body.textContent.includes('Section 2 appended cleanly')", timeout=5000)
            full_trunc_text = page.locator(".turn-group").nth(1).locator(".assistant-markdown").text_content()
            assert "Section 1 partial text" in full_trunc_text and "Section 2 appended cleanly" in full_trunc_text
            results["truncation_continue"] = {"ok": True, "combined_len": len(full_trunc_text)}

            # 5. P1.5 Relaxed SVG chart + Mixed-Unit Accessible HTML Table Fallback
            page.fill("#composer-input", "CHART_TEST")
            page.press("#composer-input", "Enter")
            page.wait_for_selector("figure.chart-card svg", timeout=5000)
            svg_box = page.locator("figure.chart-card svg").first.bounding_box()
            fallback_table_cnt = page.locator('[data-chart-fallback="table"] table').count()
            raw_chart_pre_cnt = page.locator(".turn-group").nth(2).locator("pre").count()
            assert svg_box and svg_box["width"] > 100 and svg_box["height"] > 40, f"Invalid SVG chart box: {svg_box}"
            assert fallback_table_cnt == 1, f"Expected 1 accessible table fallback, got {fallback_table_cnt}"
            assert raw_chart_pre_cnt == 0, f"Unexpected raw code block in chart turn: {raw_chart_pre_cnt}"
            results["charts_and_fallback"] = {
                "ok": True,
                "svg_box": svg_box,
                "fallback_tables": fallback_table_cnt,
                "raw_pre_blocks": raw_chart_pre_cnt,
            }

            # Verify P2 visual hierarchy & Inspector Turn #N provenance right now + screenshot 1!
            hierarchy = page.evaluate("""() => {
                const lastTurn = document.querySelectorAll('.turn-group')[2];
                const userEl = lastTurn.querySelector('.msg-user');
                const asstEl = lastTurn.querySelector('.msg-assistant');
                const nameTag = lastTurn.querySelector('.assistant-name-tag')?.textContent?.trim() || null;
                const uRect = userEl.getBoundingClientRect();
                const aRect = asstEl.getBoundingClientRect();
                const inspText = document.getElementById('inspector-body')?.textContent || '';
                const overflow = document.documentElement.scrollWidth > window.innerWidth;
                return {
                    userRightAligned: uRect.left > aRect.left + 80,
                    userRightEdge: Math.round(uRect.right),
                    asstRightEdge: Math.round(aRect.right),
                    assistantNameTag: nameTag,
                    inspectorHasTurn3: inspText.includes('Turn #3'),
                    horizontalOverflow: overflow,
                };
            }""")
            assert hierarchy["userRightAligned"] is True, f"User bubble not right-aligned: {hierarchy}"
            assert hierarchy["assistantNameTag"] == "lOOPSY", f"Missing configured assistant_name: {hierarchy}"
            assert hierarchy["inspectorHasTurn3"] is True, f"Missing Turn #3 provenance in Inspector: {hierarchy}"
            assert hierarchy["horizontalOverflow"] is False
            results["visual_hierarchy_and_inspector"] = {"ok": True, **hierarchy}

            page.screenshot(path=str(EVIDENCE_DIR / "lab003_charts_hierarchy_inspector.png"), full_page=False)

            # 6. P1.3 Visible FIFO Queue (editable while busy, enqueue, Edit, Remove, FIFO drain)
            page.fill("#composer-input", "SLOW_TURN_1")
            page.press("#composer-input", "Enter")
            page.wait_for_function("() => document.querySelector('#send-btn')?.textContent?.trim() === 'Queue'", timeout=3000)

            # Composer MUST stay editable while streaming!
            assert not page.locator("#composer-input").is_disabled()
            page.fill("#composer-input", "QUEUED_ITEM_1")
            page.press("#composer-input", "Enter")
            page.wait_for_selector("#dispatch-queue-bar:not(.hidden)", timeout=2000)

            page.fill("#composer-input", "QUEUED_ITEM_2")
            page.click("#send-btn")
            page.fill("#composer-input", "QUEUED_ITEM_3_REMOVE")
            page.click("#send-btn")
            assert page.locator(".dispatch-queue-item").count() == 3

            # Remove #3
            page.locator(".dispatch-queue-item").nth(2).locator('[data-queue-action="remove"]').click()
            assert page.locator(".dispatch-queue-item").count() == 2

            # Edit #2
            page.locator(".dispatch-queue-item").nth(1).locator('[data-queue-action="edit"]').click()
            assert page.locator("#composer-input").input_value() == "QUEUED_ITEM_2"
            assert page.locator(".dispatch-queue-item").count() == 1
            page.fill("#composer-input", "QUEUED_ITEM_2_EDITED")
            page.press("#composer-input", "Enter")
            assert page.locator(".dispatch-queue-item").count() == 2

            # Capture screenshot showing active streaming + visible FIFO queue tray + Stop & Send button!
            page.fill("#composer-input", "Draft ready for Stop & Send")
            page.wait_for_selector("#stop-and-send-btn:not(.hidden)", timeout=2000)
            page.screenshot(path=str(EVIDENCE_DIR / "lab003_queue_and_stop_and_send.png"), full_page=False)
            page.fill("#composer-input", "")

            # Wait for SLOW_TURN_1 + QUEUED_ITEM_1 + QUEUED_ITEM_2_EDITED to finish in exact FIFO order!
            page.wait_for_function("() => document.body.textContent.includes('Reply to: QUEUED_ITEM_2_EDITED')", timeout=10000)
            page.wait_for_timeout(150)
            turn_user_texts = page.locator(".msg-user").all_text_contents()
            assert turn_user_texts[-3:] == ["SLOW_TURN_1", "QUEUED_ITEM_1", "QUEUED_ITEM_2_EDITED"], f"Wrong FIFO order: {turn_user_texts}"
            dispatch_log = page.evaluate("window.__goblinDispatchLog || []")
            assert any(e["event"] == "dispatched_fifo" for e in dispatch_log)
            results["fifo_queue"] = {"ok": True, "order": turn_user_texts[-3:], "events": len(dispatch_log)}

            # 7. Explicit Stop & Send (cancels active turn cleanly, preserves partial text, dispatches replacement!)
            page.fill("#composer-input", "SLOW_CANCEL_TARGET")
            page.press("#composer-input", "Enter")
            page.wait_for_function("() => document.body.textContent.includes('Partial work before Stop & Send')", timeout=4000)
            page.fill("#composer-input", "REPLACEMENT_PROMPT")
            page.wait_for_selector("#stop-and-send-btn:not(.hidden)", timeout=2000)
            page.click("#stop-and-send-btn")
            page.wait_for_function("() => document.body.textContent.includes('Reply to: REPLACEMENT_PROMPT')", timeout=8000)
            page.wait_for_timeout(150)
            all_turns_info = page.evaluate("""() => Array.from(document.querySelectorAll('.turn-group')).slice(-2).map(el => ({
                user: el.querySelector('.msg-user')?.textContent?.trim(),
                asst: el.querySelector('.assistant-markdown')?.textContent?.trim(),
                chip: el.querySelector('.status-chip')?.textContent?.trim() || null,
            }))""")
            assert all_turns_info[0]["user"] == "SLOW_CANCEL_TARGET"
            assert "Partial work before Stop & Send" in (all_turns_info[0]["asst"] or "")
            assert all_turns_info[1]["user"] == "REPLACEMENT_PROMPT"
            assert "Reply to: REPLACEMENT_PROMPT" in (all_turns_info[1]["asst"] or "")
            results["stop_and_send"] = {"ok": True, "turns": all_turns_info}

            # 8. Cross-chat queue isolation + reload persistence
            page.fill("#composer-input", "SLOW_CANCEL_TARGET")
            page.press("#composer-input", "Enter")
            page.wait_for_function("() => document.querySelector('#send-btn')?.textContent?.trim() === 'Queue'", timeout=3000)
            page.fill("#composer-input", "PERSIST_ME_CHAT_1")
            page.press("#composer-input", "Enter")
            assert page.locator(".dispatch-queue-item").count() == 1
            # Click Stop -> pauses queue without auto-dispatching!
            page.click("#stop-btn")
            page.wait_for_function("() => document.querySelector('#send-btn')?.textContent?.trim() === 'Send'", timeout=5000)
            page.wait_for_timeout(200)
            assert page.locator(".dispatch-queue-item").count() == 1, "Stop should preserve queued item in paused state"
            assert "Paused after Stop" in (page.locator("#dispatch-queue-count").text_content() or "")

            # Switch to new chat -> Chat 2 MUST NOT show Chat 1's queue!
            chat1_id = page.locator(".chat-item.active").get_attribute("data-chat-id")
            page.click("#new-chat-btn")
            page.wait_for_function("(cid) => document.querySelector('.chat-item.active')?.getAttribute('data-chat-id') !== cid", arg=chat1_id, timeout=4000)
            assert page.locator("#dispatch-queue-bar").evaluate("el => el.classList.contains('hidden')")

            # Switch back to Chat 1 & reload -> queued item persists!
            page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-item-main').click()
            page.wait_for_selector("#dispatch-queue-bar:not(.hidden)", timeout=3000)
            page.reload(wait_until="networkidle")
            page.wait_for_selector(f'.chat-item[data-chat-id="{chat1_id}"]', timeout=4000)
            page.locator(f'.chat-item[data-chat-id="{chat1_id}"] .chat-item-main').click()
            page.wait_for_selector("#dispatch-queue-bar:not(.hidden)", timeout=3000)
            assert "PERSIST_ME_CHAT_1" in (page.locator(".dispatch-queue-bar").text_content() or "")
            page.click("#queue-clear-btn")
            results["queue_isolation_and_persistence"] = {"ok": True}

            # 9. P2 Live appearance_set SSE update
            page.fill("#composer-input", "APPEARANCE_TEST")
            page.press("#composer-input", "Enter")
            page.wait_for_function("() => document.documentElement.dataset.accent === 'steel'", timeout=6000)
            applied_theme = page.evaluate("({theme: document.documentElement.dataset.theme, accent: document.documentElement.dataset.accent, density: document.documentElement.dataset.density})")
            assert applied_theme == {"theme": "dark", "accent": "steel", "density": "compact"}
            results["live_appearance_tool"] = {"ok": True, **applied_theme}

            browser.close()

        assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
        assert len(console_errors) == 0, f"Console errors: {console_errors}"
        results["console_errors"] = 0
        results["page_errors"] = 0
        results["overall_ok"] = True

        out_path = EVIDENCE_DIR / "chrome_ui_verification.json"
        out_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
        print(json.dumps(results, indent=2))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
        mock_srv.shutdown()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    run_verification()
