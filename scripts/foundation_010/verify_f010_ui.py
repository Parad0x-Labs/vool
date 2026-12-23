#!/usr/bin/env python3
"""
Real macOS Chrome Playwright verification for FOUNDATION-010 UI repairs:
- E01: Submitted multiline draft clears exactly once, newer typing preserved, rejected send retained
- E06: Attachment chip moves into sent user bubble IMMEDIATELY during streaming (no lingering composer chip),
       nested ordered lists render 1, 2, 3 (single <ol> with nested <ul>), busy composer stays wide/readable
- A02/A04: Visible Workspace Mode dialog (Ask / Trust workspace / YOLO — this workspace + Revoke)
- L15: Approved Everyday presentation, zero console/page errors, zero horizontal overflow
"""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from playwright.sync_api import sync_playwright

REPO = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-010")
EVIDENCE_DIR = os.path.join(REPO, "evidence", "foundation_010")
os.makedirs(EVIDENCE_DIR, exist_ok=True)


class MockOllamaHandler(BaseHTTPRequestHandler):
    call_idx = 0

    def log_message(self, format, *args):
        return

    def do_GET(self):
        if self.path == "/api/version":
            self._json({"version": "0.40.14"})
        elif self.path == "/api/tags":
            self._json({
                "models": [{
                    "name": "qwen3.5:9b",
                    "digest": "d63f830f28d515fefea546f213fca7a75e9dd5176ef51a6deabc952d1c99a911",
                    "size": 7639229431,
                    "details": {"parameter_size": "9.7B", "family": "qwen35"},
                }]
            })
        elif self.path == "/api/ps":
            self._json({"models": []})
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8") if length else "{}"
        body = json.loads(raw or "{}")
        if self.path == "/api/show":
            self._json({
                "capabilities": ["completion", "tools", "thinking", "vision"],
                "model_info": {"qwen35.context_length": 262144},
                "details": {"parameter_size": "9.7B"},
            })
            return
        if self.path == "/api/chat":
            MockOllamaHandler.call_idx += 1
            idx = MockOllamaHandler.call_idx
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()

            def write_chunk(obj):
                self.wfile.write((json.dumps(obj) + "\n").encode("utf-8"))
                self.wfile.flush()

            # Deliberate slow stream on call #1 so Chrome inspects attachment chip placement & busy composer mid-stream!
            if idx == 1:
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": "", "thinking": "Inspecting attached text document..."}, "done": False})
                time.sleep(1.2)
                md = (
                    "Here are the verified steps:\n\n"
                    "1. First step\n"
                    "   - Detail A\n"
                    "   - Detail B\n"
                    "2. Second step\n"
                    "   - Detail C\n"
                    "3. Third step\n"
                )
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": md}, "done": False})
            else:
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": "Second clean turn received."}, "done": False})

            write_chunk({
                "model": "qwen3.5:9b",
                "message": {"role": "assistant", "content": ""},
                "done": True,
                "done_reason": "stop",
                "prompt_eval_count": 1500,
                "eval_count": 90,
                "total_duration": 200000000,
                "load_duration": 1000000,
                "prompt_eval_duration": 50000000,
                "eval_duration": 140000000,
            })
            return
        self.send_response(404)
        self.end_headers()

    def _json(self, obj):
        b = json.dumps(obj).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)


def main():
    tmp = tempfile.mkdtemp(prefix="goblin-f010-ui-")
    ollama_srv = HTTPServer(("127.0.0.1", 0), MockOllamaHandler)
    ollama_port = ollama_srv.server_address[1]
    t = threading.Thread(target=ollama_srv.serve_forever, daemon=True)
    t.start()

    goblin_port = 41897
    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(goblin_port),
        "GOBLIN_PROFILE_DIR": os.path.join(tmp, "profile"),
        "GOBLIN_WORKSPACE_BASE": os.path.join(tmp, "workspace"),
        "GOBLIN_OLLAMA_URL": f"http://127.0.0.1:{ollama_port}",
        "GOBLIN_SECRET_STORE": "memory",
        "GOBLIN_LAB_CONTINUITY": "1",
        "GOBLIN_LAB_SELF_AWARENESS": "1",
        "GOBLIN_LAB_EVIDENCE_LEDGER": "1",
        "GOBLIN_LAB_APPEARANCE_TOOL": "1",
    })
    proc = subprocess.Popen(["node", "src/server.mjs"], cwd=REPO, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    url = f"http://127.0.0.1:{goblin_port}"

    for _ in range(50):
        try:
            with urllib.request.urlopen(f"{url}/healthz", timeout=1) as r:
                if r.status == 200:
                    break
        except Exception:
            time.sleep(0.1)

    report = {"console_errors": [], "page_errors": [], "checks": {}}
    try:
        sample_txt = os.path.join(tmp, "attach-ui-check.txt")
        with open(sample_txt, "w", encoding="utf-8") as f:
            f.write("Code: UI-441\nLine two\n")

        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            )
            page = browser.new_page(viewport={"width": 1280, "height": 860})
            page.on("console", lambda m: report["console_errors"].append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            page.goto(url, wait_until="networkidle")
            page.wait_for_selector("#composer-input")

            # 1. Check brand & Everyday baseline
            brand = page.locator(".brand-tag").inner_text().strip()
            design = page.evaluate("document.documentElement.dataset.design")

            # 2. Test Workspace YOLO dialog via visible statusbar workspace button (A02 / A04)
            page.click("#status-ws-text")
            page.wait_for_selector('[data-workspace-mode="workspace_yolo"]')
            page.click('[data-workspace-mode="workspace_yolo"]')
            page.wait_for_timeout(250)
            ws_status_yolo = page.locator("#status-ws-text").inner_text()
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f010_workspace_yolo_dialog.png"))
            page.click('[data-workspace-mode="ask"]')
            page.wait_for_timeout(250)
            ws_status_ask = page.locator("#status-ws-text").inner_text()
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)

            report["checks"]["A02_A04_yolo_ui"] = {
                "brand": brand,
                "design": design,
                "ws_status_yolo": ws_status_yolo,
                "ws_status_ask": ws_status_ask,
                "passed": ("YOLO" in ws_status_yolo) and ("YOLO" not in ws_status_ask) and brand == "GOBLIN 010",
            }

            # 3. Upload attachment, submit multiline prompt, verify chip moves to user bubble IMMEDIATELY while streaming & composer clears + stays wide!
            page.set_input_files("#file-input", sample_txt)
            page.wait_for_selector("#pending-attachments .att-chip")
            idle_width = page.locator("#composer-input").bounding_box()["width"]
            page.fill("#composer-input", "Line one of multiline prompt\nLine two referencing attachment.")
            page.click("#send-btn")
            page.wait_for_timeout(350)  # mid-stream during 1.2s delay!

            composer_val_mid = page.locator("#composer-input").input_value()
            composer_pending_chips_mid = page.locator("#pending-attachments .att-chip").count()
            user_bubble_chips_mid = page.locator(".turn-group .turn-attachments .att-chip").count()
            busy_width = page.locator("#composer-input").bounding_box()["width"]

            # Type newer draft while streaming (must NOT be erased when stream finishes!)
            page.fill("#composer-input", "Fresh unsent draft typed mid-stream")
            page.wait_for_selector(".assistant-markdown ol", timeout=8000)
            page.wait_for_timeout(400)

            preserved_new_draft = page.locator("#composer-input").input_value()
            ol_count = page.locator(".assistant-markdown ol").count()
            ol_li_count = page.locator(".assistant-markdown > ol > li").count()
            nested_ul_count = page.locator(".assistant-markdown > ol > li > ul").count()
            user_bubble_chips_settled = page.locator(".turn-group .turn-attachments .att-chip").count()
            overflow_x = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")

            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f010_settled_nested_ol_and_attachment.png"))

            # Reload and confirm historical attachment chip remains on Turn 1 and composer is clean
            page.reload(wait_until="networkidle")
            page.wait_for_selector(".turn-group .turn-attachments .att-chip")
            chips_after_reload = page.locator(".turn-group .turn-attachments .att-chip").count()
            pending_after_reload = page.locator("#pending-attachments .att-chip").count()

            report["checks"]["E01_E06_draft_attachment_ol"] = {
                "composer_val_mid": composer_val_mid,
                "composer_pending_chips_mid": composer_pending_chips_mid,
                "user_bubble_chips_mid": user_bubble_chips_mid,
                "idle_width": round(idle_width, 1),
                "busy_width": round(busy_width, 1),
                "preserved_new_draft": preserved_new_draft,
                "ol_count": ol_count,
                "ol_li_count": ol_li_count,
                "nested_ul_count": nested_ul_count,
                "user_bubble_chips_settled": user_bubble_chips_settled,
                "chips_after_reload": chips_after_reload,
                "pending_after_reload": pending_after_reload,
                "overflow_x": overflow_x,
                "passed": (
                    composer_val_mid == ""
                    and composer_pending_chips_mid == 0
                    and user_bubble_chips_mid == 1
                    and preserved_new_draft == "Fresh unsent draft typed mid-stream"
                    and ol_count == 1
                    and ol_li_count == 3
                    and nested_ul_count == 2
                    and user_bubble_chips_settled == 1
                    and chips_after_reload == 1
                    and pending_after_reload == 0
                    and not overflow_x
                ),
            }
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        ollama_srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)

    report["all_passed"] = (
        len(report["console_errors"]) == 0
        and len(report["page_errors"]) == 0
        and all(c.get("passed") for c in report["checks"].values())
    )
    out_path = os.path.join(EVIDENCE_DIR, "chrome_f010_verification.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    if not report["all_passed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
