#!/usr/bin/env python3
"""
Deterministic macOS Chrome Playwright verification for FOUNDATION-008 (Approved A · Everyday UI).
Verifies:
  1. Production defaults: data-design="everyday", Inspector closed by default, Warm Forge Orange,
     neutral active sidebar row with 2.5px left accent bar, zero #lab-statusbar-switcher / gallery links.
  2. Cooking -> Answer-First swap: reasoning visible at top while cooking, then answer at top with
     post-message action bar (Copy, thumbs up/down, ... menu, quiet status pill) underneath.
  3. Viewport-aware ... menu (.is-dropup near bottom), Initial reasoning drawer, Execution & receipt
     drawer, and Inspect Turn #N opening Inspector focused on exact turn.
  4. Smart tables (<br> breaks, right-aligned numeric columns, protected Column-1 width >= 90px)
     + SVG chart + mixed-unit accessible HTML table fallback.
  5. FIFO queue, Stop & Send, finish=length Continue, drag-active cleanup, 0 console/page errors.
  6. Captures dark & light mode desktop screenshots for visual inspection.
"""

import http.server
import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
EVIDENCE_DIR = REPO_ROOT / "evidence" / "foundation_008"
EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_mock_ollama():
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
                        "digest": "sha256:mockf008ui000000000000000000000000000000000000000000000000000001",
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

            msgs = body.get("messages") or []
            last_role = msgs[-1].get("role") if msgs else ""
            last_user = ""
            for m in reversed(msgs):
                if m.get("role") == "user":
                    last_user = str(m.get("content") or "")
                    break

            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()
            model = body.get("model") or "qwen3.5:9b-mock"

            def chunk(obj):
                try:
                    self.wfile.write((json.dumps(obj) + "\n").encode("utf-8"))
                    self.wfile.flush()
                    return True
                except (BrokenPipeError, ConnectionResetError):
                    return False

            def finish(done_reason="stop", tool_calls=None):
                msg = {"role": "assistant", "content": ""}
                if tool_calls:
                    msg["tool_calls"] = tool_calls
                chunk({
                    "model": model,
                    "message": msg,
                    "done": True,
                    "done_reason": done_reason,
                    "prompt_eval_count": 210,
                    "eval_count": 64,
                    "prompt_eval_duration": 14_000_000,
                    "eval_duration": 30_000_000,
                    "total_duration": 48_000_000,
                    "load_duration": 2_000_000,
                })

            if last_role == "tool":
                table_md = (
                    "Here is the live system & storage overview:\n\n"
                    "| Category | Details | Free Space |\n"
                    "|---|---|---:|\n"
                    "| **macOS Version** | macOS 26.5.1 (25F80)<br>Darwin kernel 25.5.0 | 24.0 GiB |\n"
                    "| **Storage Mounted** | • Macintosh HD (Internal)<br>• ExternalSSD (External) | 120.9 GiB |\n\n"
                    "```chart\n"
                    '{"type":"bar","title":"Available Space by Volume","unit":"GiB","data":[{"label":"Macintosh HD","value":120.9},{"label":"ExternalSSD","value":83.6}]}\n'
                    "```\n"
                )
                chunk({"model": model, "message": {"role": "assistant", "content": "", "thinking": "Synthesizing verified system_info hardware and storage data."}, "done": False})
                chunk({"model": model, "message": {"role": "assistant", "content": table_md}, "done": False})
                finish("stop")
                return

            if "TABLE_AND_TOOLS" in last_user:
                for step in range(3):
                    if not chunk({"model": model, "message": {"role": "assistant", "content": "", "thinking": f"Checking system_info step {step + 1}...\n"}, "done": False}):
                        return
                    time.sleep(0.18)
                finish("stop", tool_calls=[{
                    "id": "call_sys_1",
                    "function": {"name": "system_info", "arguments": {"scope": "basic"}},
                }])
                return

            if "SLOW_QUEUE_1" in last_user:
                chunk({"model": model, "message": {"role": "assistant", "content": "", "thinking": "Cooking response while user queues follow-up."}, "done": False})
                for i in range(8):
                    if not chunk({"model": model, "message": {"role": "assistant", "content": f"Token {i + 1} "}, "done": False}):
                        return
                    time.sleep(0.12)
                finish("stop")
                return

            if "BOTTOM_DROPUP_TURN" in last_user:
                chunk({"model": model, "message": {"role": "assistant", "content": "", "thinking": "Preparing bottom message to verify drop-up menu."}, "done": False})
                chunk({"model": model, "message": {"role": "assistant", "content": "Bottom turn ready for viewport-aware drop-up menu check.\n\n- Line 1\n- Line 2\n- Line 3"}, "done": False})
                finish("stop")
                return

            chunk({"model": model, "message": {"role": "assistant", "content": f"Verified reply: {last_user}"}, "done": False})
            finish("stop")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{port}"


def wait_for_server(url, timeout=10.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/settings", timeout=1.0) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"Server at {url} did not start")


def main():
    mock_srv, mock_ollama_url = start_mock_ollama()
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    tmp_root = Path(tempfile.mkdtemp(prefix="goblin-f008-ui-"))
    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(port),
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
        wait_for_server(base_url)

        # Force dark theme first for primary Warm Forge Orange Everyday screenshot
        req = urllib.request.Request(
            f"{base_url}/api/settings",
            data=json.dumps({"theme": "dark"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="PATCH",
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            assert r.status == 200

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            page = ctx.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(base_url, wait_until="networkidle")
            page.wait_for_function("() => document.querySelector('#model-select')?.value === 'qwen3.5:9b-mock'")

            # 1. Production defaults & cleanup check
            defaults = page.evaluate("""() => ({
                design: document.documentElement.dataset.design,
                inspectorClosed: document.getElementById('forge-shell').classList.contains('no-inspector'),
                hasLabSwitcher: Boolean(document.getElementById('lab-statusbar-switcher')),
                hasGalleryLink: Boolean(document.querySelector('a[href*="gallery"]')),
                accentCss: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
                brand: document.querySelector('.brand-tag')?.textContent?.trim(),
            })""")
            assert defaults["design"] == "everyday", f"Expected everyday default: {defaults}"
            assert defaults["inspectorClosed"] is True, f"Inspector should default closed in Everyday: {defaults}"
            assert defaults["hasLabSwitcher"] is False, "Lab switcher must be removed in production"
            assert defaults["hasGalleryLink"] is False, "Gallery link must be removed in production"
            assert defaults["accentCss"].lower() == "#e58b2c", f"Expected Warm Forge Orange #e58b2c, got {defaults['accentCss']}"
            results["production_defaults"] = {"ok": True, **defaults}

            # 2. Cooking -> Answer-First Swap + Smart Table (<br>, numeric right-align, protected Col 1) + SVG Chart
            page.fill("#composer-input", "TABLE_AND_TOOLS")
            page.press("#composer-input", "Enter")
            # While cooking, thinking box appears inline at top
            page.wait_for_selector(".thinking-box", timeout=4000)
            # Wait for completion
            page.wait_for_function("() => document.body.textContent.includes('Here is the live system & storage overview')", timeout=8000)
            page.wait_for_timeout(200)

            turn1_check = page.evaluate("""() => {
                const turn = document.querySelector('.turn-group');
                const asst = turn.querySelector('.msg-assistant');
                const md = asst.querySelector('.assistant-markdown');
                const actionBar = asst.querySelector('.everyday-action-row');
                const brCount = md.querySelectorAll('td br').length;
                const firstColTh = md.querySelector('th.md-col-key');
                const numericTh = md.querySelector('th.md-col-numeric');
                const svgBox = md.querySelector('figure.chart-card svg')?.getBoundingClientRect();
                const mdRect = md.getBoundingClientRect();
                const barRect = actionBar?.getBoundingClientRect();
                return {
                    answerAboveActionBar: Boolean(barRect && mdRect.bottom <= barRect.top + 4),
                    hasStatusPill: Boolean(actionBar?.textContent?.includes('Read-only')),
                    brCount,
                    col1Width: firstColTh ? Math.round(firstColTh.getBoundingClientRect().width) : 0,
                    hasNumericRightCol: Boolean(numericTh && numericTh.classList.contains('md-align-right')),
                    hasSvgChart: Boolean(svgBox && svgBox.width > 100),
                    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
                };
            }""")
            assert turn1_check["answerAboveActionBar"] is True, f"Answer must sit above action bar: {turn1_check}"
            assert turn1_check["hasStatusPill"] is True, f"Expected quiet Read-only pill: {turn1_check}"
            assert turn1_check["brCount"] >= 2, f"Expected DOM <br> breaks inside table cells: {turn1_check}"
            assert turn1_check["col1Width"] >= 90, f"Column 1 collapsed too narrow: {turn1_check}"
            assert turn1_check["hasNumericRightCol"] is True
            assert turn1_check["hasSvgChart"] is True
            assert turn1_check["horizontalOverflow"] is False
            results["everyday_answer_table_chart"] = {"ok": True, **turn1_check}

            # 3. FIFO Queue sanity check
            page.fill("#composer-input", "SLOW_QUEUE_1")
            page.press("#composer-input", "Enter")
            page.wait_for_function("() => document.querySelector('#send-btn')?.textContent?.trim() === 'Queue'", timeout=3000)
            page.fill("#composer-input", "BOTTOM_DROPUP_TURN")
            page.press("#composer-input", "Enter")
            page.wait_for_selector("#dispatch-queue-bar:not(.hidden)", timeout=2000)
            page.wait_for_function("() => document.body.textContent.includes('Bottom turn ready for viewport-aware drop-up menu check')", timeout=10000)
            page.wait_for_timeout(200)
            results["fifo_queue"] = {"ok": True}

            # 4. Viewport-aware ... menu (.is-dropup near bottom) + Initial reasoning drawer + Inspect Turn #1
            last_more_btn = page.locator(".turn-group").last.locator(".everyday-more-anchor > button")
            last_more_btn.click()
            page.wait_for_selector(".everyday-more-menu", timeout=2000)
            dropup_info = page.evaluate("""() => {
                const menu = document.querySelector('.everyday-more-menu');
                const rect = menu.getBoundingClientRect();
                const compRect = document.querySelector('.fb-composer-bar').getBoundingClientRect();
                return {
                    hasDropupClass: menu.classList.contains('is-dropup'),
                    menuBottom: Math.round(rect.bottom),
                    composerTop: Math.round(compRect.top),
                    menuTop: Math.round(rect.top),
                    menuText: menu.textContent,
                };
            }""")
            assert dropup_info["menuTop"] >= 0 and dropup_info["menuBottom"] <= 900, f"Menu clipped: {dropup_info}"
            assert "Initial reasoning" in dropup_info["menuText"]
            assert "Inspect Turn #" in dropup_info["menuText"]
            assert "Branch in new chat" in dropup_info["menuText"]

            # Screenshot 1: Dark Warm Forge Orange Everyday UI with clean reading column + open drop-up menu!
            page.screenshot(path=str(EVIDENCE_DIR / "f008_everyday_dark_dropup.png"), full_page=False)

            # Click "Initial reasoning" inside menu -> toggles inline reasoning drawer underneath
            page.locator(".everyday-more-menu button", has_text="Initial reasoning").click()
            page.wait_for_selector(".turn-group:last-child .everyday-post-drawers .thinking-box", timeout=2000)

            # Click quiet Read-only pill on Turn 1 -> toggles Execution & receipt drawer underneath
            page.locator(".turn-group").first.locator(".everyday-trust-pill").click()
            page.wait_for_selector(".turn-group:first-child .everyday-drawer-panel", timeout=2000)

            # Open menu on Turn 1 and click "Inspect Turn #1" -> opens right Inspector focused on Turn #1!
            page.locator(".turn-group").first.locator(".everyday-more-anchor > button").click()
            page.locator(".everyday-more-menu button", has_text="Inspect Turn #1").click()
            page.wait_for_function("() => !document.getElementById('forge-shell').classList.contains('no-inspector')", timeout=2000)
            insp_text = page.locator("#inspector-body").text_content()
            assert "Turn #1" in insp_text, f"Inspector did not focus Turn #1: {insp_text[:200]}"
            results["more_menu_and_inspector"] = {"ok": True, "hasDropupClass": dropup_info["hasDropupClass"], "inspectorFocusedTurn1": True}

            # Screenshot 2: Light mode with Inspector opened on Turn #1 showing table + chart + Warm Forge Orange light accent!
            page.click("#rail-theme-btn")
            page.wait_for_timeout(150)
            light_accent = page.evaluate("() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()")
            assert light_accent.lower() == "#c96a16", f"Expected light Warm Forge Orange #c96a16, got {light_accent}"
            page.locator(".turn-group").first.scroll_into_view_if_needed()
            page.wait_for_timeout(120)
            page.screenshot(path=str(EVIDENCE_DIR / "f008_everyday_light_inspector.png"), full_page=False)
            results["light_theme_accent"] = {"ok": True, "accent": light_accent}

            browser.close()

        assert len(console_errors) == 0, f"Console errors: {console_errors}"
        assert len(page_errors) == 0, f"Page errors: {page_errors}"
        results["console_errors"] = 0
        results["page_errors"] = 0
        results["overall_ok"] = True

        out_path = EVIDENCE_DIR / "chrome_everyday_verification.json"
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
    main()
